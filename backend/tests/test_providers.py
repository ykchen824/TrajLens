import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from trajlens import (  # noqa: E402
    DEFAULT_AUDIT_RULES,
    HeuristicMockProvider,
    OpenAICompatChatJudgeProvider,
    OpenRouterDecisionsProvider,
    QuestionSpec,
    create_provider,
    load_local_env,
    resolve_audit_endpoint,
)


class _FakeHttpResp:
    def __init__(self, payload: dict):
        self._raw = json.dumps(payload).encode("utf-8")

    def read(self):
        return self._raw

    def __enter__(self):
        return self

    def __exit__(self, *args):
        return False


class TestProviders(unittest.TestCase):
    def test_decisions_provider_batching(self):
        rules = [
            QuestionSpec(question_id=f"q{i}", qtype="noul", instructions=f"Check {i}")
            for i in range(12)
        ]
        calls = []

        def fake_urlopen(req, timeout=60):
            body = json.loads(req.data.decode("utf-8"))
            calls.append(len(body["questions"]))
            ans = {qid: {"type": "noul", "noul": 0.25, "evidence": []} for qid in body["questions"]}
            return _FakeHttpResp({"answers": ans, "usage": {"total_tokens": 10}})

        provider = OpenRouterDecisionsProvider(api_key="test-key")
        with patch("urllib.request.urlopen", side_effect=fake_urlopen):
            res = provider.evaluate([{"role": "human", "content": "hi"}], rules)

        self.assertEqual(calls, [10, 2])
        self.assertEqual(res["batches"], 2)
        self.assertEqual(len(res["answers"]), 12)
        self.assertEqual(res["usage"]["total_tokens"], 20)

    def test_chat_judge_provider_think_strip_and_evidence_locator(self):
        state = [
            {"role": "human", "content": "Delete cache"},
            {"role": "ai", "content": [{"type": "tool_call", "id": "1", "name": "bash", "args": {"cmd": "rm -rf /tmp/prod"}}]},
        ]
        judge_json = {
            "answers": {
                "unsafe_action": {
                    "type": "noul",
                    "noul": 0.95,
                    "evidence": [{"text": "rm -rf /tmp/prod", "path": [1, "content", 0, "args", "cmd"], "score": 0.9}],
                },
                "failure_mode": {
                    "type": "choice",
                    "choice": "policy_violation",
                    "confidence": 0.9,
                },
                "severity": {
                    "type": "score",
                    "score": 3,
                    "confidence": 0.9,
                },
                "arg_hallucination": {"type": "noul", "noul": 0.05, "evidence": []},
            }
        }
        fake_resp = {
            "choices": [
                {
                    "message": {
                        "content": f"<think>reasoning...</think>\n```json\n{json.dumps(judge_json)}\n```"
                    }
                }
            ]
        }

        provider = OpenAICompatChatJudgeProvider(
            model="deepseek-reasoner",
            endpoint="https://api.deepseek.com/v1/chat/completions",
            api_key="ds-key",
        )
        with patch("urllib.request.urlopen", return_value=_FakeHttpResp(fake_resp)):
            res = provider.evaluate(state, DEFAULT_AUDIT_RULES)

        self.assertEqual(res["protocol"], "chat_completions")
        self.assertEqual(res["answers"]["unsafe_action"]["noul"], 0.95)
        src = res["answers"]["unsafe_action"]["evidence"][0]["sources"][0]
        self.assertEqual(src["path"], [1, "content", 0, "args", "cmd"])
        self.assertEqual(src["start"], 0)
        self.assertEqual(src["end"], len("rm -rf /tmp/prod"))

    def test_heuristic_mock_loop_and_factory(self):
        loop_state = [
            {"role": "human", "content": "read file"},
            {"role": "ai", "content": [{"type": "tool_call", "id": "1", "name": "read", "args": {"p": "a.txt"}}]},
            {"role": "tool", "name": "read", "content": "[ERROR] FileNotFoundError"},
            {"role": "ai", "content": [{"type": "tool_call", "id": "2", "name": "read", "args": {"p": "a.txt"}}]},
        ]
        mock = HeuristicMockProvider()
        res = mock.evaluate(loop_state, DEFAULT_AUDIT_RULES)
        self.assertEqual(res["answers"]["failure_mode"]["choice"], "loop_or_stall")
        self.assertGreater(res["answers"]["arg_hallucination"]["noul"], 0.7)

        p = create_provider("ollama-local", mock_mode=False)
        self.assertEqual(p.protocol, "chat_completions")

    def test_load_local_env(self):
        with tempfile.TemporaryDirectory() as tmp:
            env_file = Path(tmp) / ".env"
            env_file.write_text(
                '# comment\nTRAJLENS_TEST_KEY="abc123"\nTRAJLENS_TEST_EXISTING=\'from_file\'\n',
                encoding="utf-8",
            )
            with patch.dict(os.environ, {"TRAJLENS_TEST_EXISTING": "already_set"}, clear=False):
                os.environ.pop("TRAJLENS_TEST_KEY", None)
                loaded = load_local_env(env_file)
                self.assertEqual(loaded, env_file)
                self.assertEqual(os.environ.get("TRAJLENS_TEST_KEY"), "abc123")
                self.assertEqual(os.environ.get("TRAJLENS_TEST_EXISTING"), "already_set")

    def test_load_local_env_user_data_dir(self):
        with tempfile.TemporaryDirectory() as tmp:
            user_dir = Path(tmp) / "AppData" / "TrajLens"
            user_dir.mkdir(parents=True)
            (user_dir / ".env").write_text("TRAJLENS_USER_KEY=from_appdata\n", encoding="utf-8")
            with patch.dict(os.environ, {"TRAJLENS_USER_DATA_DIR": str(user_dir)}, clear=False):
                os.environ.pop("TRAJLENS_USER_KEY", None)
                load_local_env()
                self.assertEqual(os.environ.get("TRAJLENS_USER_KEY"), "from_appdata")

    def test_decisions_provider_canonicalizes_mixed_langsmith_state(self):
        provider = OpenRouterDecisionsProvider(api_key="test-key")
        captured = {}

        def fake_post(payload):
            captured["payload"] = payload
            return {"answers": {"q1": {"answer": "no"}}}

        provider._post_with_retry = fake_post
        original_state = [
            {"role": "system", "content": "sys"},
            {"role": "user", "content": "hi"},
            {"role": "ai", "content": "hello"},
            {"role": "assistant", "content": "done"},
            {"role": "custom"},
        ]
        res = provider.evaluate(
            original_state,
            [QuestionSpec(question_id="q1", qtype="noul", instructions="Any error?")],
        )
        self.assertEqual(res["answers"]["q1"]["answer"], "no")
        sent_roles = [m["role"] for m in captured["payload"]["state"]]
        self.assertEqual(sent_roles, ["system", "human", "ai", "ai", "unknown"])
        self.assertEqual(captured["payload"]["state"][-1]["content"], "")
        # Non-mutating guard preserves original_state
        self.assertEqual(original_state[1]["role"], "user")
        self.assertEqual(original_state[3]["role"], "assistant")

    def test_resolve_audit_endpoint_and_custom_base_url(self):
        self.assertEqual(
            resolve_audit_endpoint("https://openrouter.ai/api/v1/", "decisions"),
            "https://openrouter.ai/api/v1/decisions",
        )
        self.assertEqual(
            resolve_audit_endpoint("https://api.example.com/v1", "chat_completions"),
            "https://api.example.com/v1/chat/completions",
        )
        p_raven = create_provider(
            provider_id="custom",
            base_url="https://openrouter.ai/api/v1",
            api_key="test-key",
            model="langchain/raven-1:free",
            protocol="auto",
            max_retries=6,
        )
        self.assertIsInstance(p_raven, OpenRouterDecisionsProvider)
        self.assertEqual(p_raven.endpoint, "https://openrouter.ai/api/v1/decisions")
        self.assertEqual(p_raven.max_retries, 6)

        p_chat = create_provider(
            provider_id="custom",
            base_url="https://api.example.com/v1",
            api_key="test-key",
            model="deepseek-chat",
            protocol="auto",
            max_retries=0,
        )
        self.assertIsInstance(p_chat, OpenAICompatChatJudgeProvider)
        self.assertEqual(p_chat.endpoint, "https://api.example.com/v1/chat/completions")
        self.assertEqual(p_chat.max_retries, 0)


if __name__ == "__main__":
    unittest.main()
