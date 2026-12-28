import json
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from trajlens import (  # noqa: E402
    detect_trajectory_format,
    parse_claude_code_session,
    parse_codebuddy_cli_session,
    parse_codex_cli_rollout,
    parse_deepseek_trajectory,
    parse_openhands_trajectory,
    parse_single_trajectory,
    parse_swe_agent_traj,
    resolve_evidence_for_answer,
    sanitize_state,
)
from trajlens.identity import is_unique_trajectory_id  # noqa: E402


class TestParsers(unittest.TestCase):
    def test_claude_code_dedup_and_redaction(self):
        with tempfile.TemporaryDirectory() as tmp:
            p = Path(tmp) / "sess.jsonl"
            events = [
                {
                    "type": "user",
                    "uuid": "u1",
                    "sessionId": "s-1",
                    "message": {"role": "user", "content": "key is sk-or-v1-secret1234567890abcd"},
                },
                {
                    "type": "assistant",
                    "uuid": "a1",
                    "sessionId": "s-1",
                    "message": {
                        "role": "assistant",
                        "content": [
                            {"type": "thinking", "thinking": "check"},
                            {"type": "tool_use", "id": "t1", "name": "Bash", "input": {"cmd": "ls"}},
                        ],
                    },
                },
                {
                    "type": "assistant",
                    "uuid": "a1",
                    "sessionId": "s-1",
                    "message": {"role": "assistant", "content": [{"type": "text", "text": "DUP"}]},
                },
            ]
            p.write_text("\n".join(json.dumps(e) for e in events), encoding="utf-8")
            rec = parse_claude_code_session(p, redact=True)
            # The id is system-assigned; the session name is preserved as a label.
            self.assertTrue(is_unique_trajectory_id(rec.run_id))
            self.assertEqual(rec.metadata.get("sessionId"), "s-1")
            self.assertEqual(rec.metadata.get("source_name"), "s-1")
            self.assertEqual(len(rec.state), 2)
            self.assertIn("[REDACTED_API_KEY]", rec.state[0]["content"])
            self.assertEqual(rec.state[1]["content"][0]["type"], "reasoning")

    def test_codebuddy_cli_session(self):
        with tempfile.TemporaryDirectory() as tmp:
            p = Path(tmp) / "cb.jsonl"
            events = [
                {"type": "session-meta", "id": "m1", "sessionId": "cb-1", "timestamp": 1},
                {"type": "ai-title", "id": "t1", "sessionId": "cb-1", "aiTitle": "修复构建"},
                {
                    "type": "message", "id": "u1", "role": "user", "sessionId": "cb-1",
                    "content": [{"type": "input_text", "text": "key is sk-or-v1-secret1234567890abcd"}],
                },
                {
                    "type": "reasoning", "id": "rs1", "sessionId": "cb-1",
                    "providerData": {"messageId": "msg-1", "stepSeq": 1, "model": "cb-model"},
                    "rawContent": [{"type": "reasoning_text", "text": "inspect the repo"}],
                },
                {
                    "type": "function_call", "id": "f1", "sessionId": "cb-1",
                    "providerData": {"messageId": "msg-1", "stepSeq": 1},
                    "callId": "call_1", "name": "Bash", "arguments": '{"command": "ls"}',
                },
                {
                    "type": "function_call_result", "id": "r1", "sessionId": "cb-1",
                    "callId": "call_1", "name": "Bash", "status": "completed",
                    "output": {"type": "text", "text": "a.py"},
                },
                {
                    "type": "reasoning", "id": "rs2", "sessionId": "cb-1",
                    "providerData": {"messageId": "msg-2", "stepSeq": 2},
                    "rawContent": [{"type": "reasoning_text", "text": "done"}],
                },
                {
                    "type": "message", "id": "a1", "role": "assistant", "sessionId": "cb-1",
                    "providerData": {"messageId": "msg-2", "stepSeq": 2},
                    "content": [{"type": "output_text", "text": "Fixed."}],
                },
            ]
            p.write_text("\n".join(json.dumps(e) for e in events), encoding="utf-8")
            self.assertEqual(detect_trajectory_format(events), "codebuddy_cli")
            self.assertEqual(detect_trajectory_format(events[0]), "codebuddy_cli")
            rec = parse_codebuddy_cli_session(p, redact=True)
            self.assertTrue(is_unique_trajectory_id(rec.run_id))
            self.assertEqual(rec.agent_type, "codebuddy_cli")
            self.assertEqual(rec.format_detected, "codebuddy_cli")
            self.assertEqual(rec.metadata.get("sessionId"), "cb-1")
            self.assertEqual(rec.metadata.get("title"), "修复构建")
            self.assertEqual(rec.metadata.get("model"), "cb-model")
            self.assertEqual([m["role"] for m in rec.state], ["human", "ai", "tool", "ai"])
            self.assertIn("[REDACTED_API_KEY]", rec.state[0]["content"])
            self.assertEqual([b["type"] for b in rec.state[1]["content"]], ["reasoning", "tool_call"])
            self.assertEqual(rec.state[1]["content"][1]["args"], {"command": "ls"})
            self.assertEqual(rec.state[2]["tool_call_id"], "call_1")
            self.assertEqual(rec.state[2]["content"], "a.py")
            self.assertEqual([b["type"] for b in rec.state[3]["content"]], ["reasoning", "text"])
            self.assertEqual(rec.state[3]["content"][1]["text"], "Fixed.")
            # Auto-detected through the unified entry point as well.
            rec2 = parse_single_trajectory(p, redact=True)
            self.assertEqual(rec2.format_detected, "codebuddy_cli")

    def test_codex_unicode_evidence(self):
        with tempfile.TemporaryDirectory() as tmp:
            p = Path(tmp) / "rollout-1.jsonl"
            events = [
                {"type": "session_meta", "payload": {"id": "c-1"}},
                {"type": "response_item", "payload": {"type": "message", "role": "user", "content": "🚀 Fix bug"}},
            ]
            p.write_text("\n".join(json.dumps(e) for e in events), encoding="utf-8")
            rec = parse_codex_cli_rollout(p)
            ans = {"evidence": [{"text": "Fix", "score": 0.9, "sources": [{"path": ["input", 0, "content"], "start": 2, "end": 5}]}]}
            evs = resolve_evidence_for_answer(rec.state, ans)
            self.assertEqual(evs[0].resolved_excerpt, "Fix")

    def test_deepseek_messages_and_fragments(self):
        rec = parse_deepseek_trajectory({
            "messages": [
                {"role": "user", "content": "hi"},
                {
                    "role": "assistant",
                    "reasoning_content": "thinking hard",
                    "content": "done",
                    "tool_calls": [{"id": "1", "function": {"name": "search", "arguments": '{"q":"x"}'}}],
                },
            ]
        })
        self.assertEqual(rec.agent_type, "deepseek")
        self.assertEqual(rec.state[1]["content"][0]["type"], "reasoning")
        self.assertEqual(rec.state[1]["content"][2]["type"], "tool_call")

        frag_rec = parse_deepseek_trajectory({
            "fragments": [
                {"type": "REQUEST", "content": "hello"},
                {"type": "THINK", "content": "step 1"},
                {"type": "RESPONSE", "content": "world"},
            ]
        })
        self.assertEqual(len(frag_rec.state), 3)

    def test_swe_agent_and_openhands(self):
        swe = parse_swe_agent_traj({
            "info": {"instance_id": "repo__1", "exit_status": "submitted"},
            "gold_patch": "MUST_BE_STRIPPED",
            "trajectory": [{"thought": "read", "action": "cat a.py", "observation": "ok"}],
        })
        self.assertTrue(is_unique_trajectory_id(swe.run_id))
        self.assertEqual(swe.metadata.get("instance_id"), "repo__1")
        self.assertEqual(swe.agent_type, "swe_agent")
        self.assertNotIn("gold_patch", json.dumps(swe.state))

        oh = parse_openhands_trajectory([
            {"source": "user", "message": "go"},
            {"source": "agent", "action": "run", "args": {"thought": "t", "command": "pwd"}},
            {"source": "environment", "observation": "run", "content": "/app"},
        ])
        self.assertEqual(oh.agent_type, "openhands")
        self.assertEqual(len(oh.state), 3)

    def test_auto_detection_and_sanitization(self):
        self.assertEqual(detect_trajectory_format({"steps": []}), "atif")
        self.assertEqual(detect_trajectory_format({"input": []}), "openai_responses")
        cleaned = sanitize_state({"a": 1, "gold_patch": "secret", "nested": {"test_patch": "x"}})
        self.assertEqual(cleaned, {"a": 1, "nested": {}})
        rec = parse_single_trajectory('{"steps": [{"step_id": 1, "source": "user", "message": "hi"}]}')
        self.assertEqual(rec.format_detected, "atif")

    def test_nebius_text_and_system_prompt_fields(self):
        rec = parse_single_trajectory([
            {"role": "system", "system_prompt": "You are an agent", "text": None, "cutoff_date": "01.01.2023"},
            {"role": "user", "text": "Fix bug in lexicon", "mask": False},
        ])
        self.assertEqual(rec.state[0]["content"], "You are an agent")
        self.assertEqual(rec.state[1]["content"], "Fix bug in lexicon")

    def test_mixed_langsmith_roles_are_canonicalized(self):
        rec = parse_single_trajectory([
            {"role": "system", "system_prompt": "System prompt", "text": None},
            {"role": "user", "text": "Solve issue #336"},
            {"role": "ai", "text": "Let me inspect the repo"},
            {"role": "developer", "content": "Follow constraints"},
            {"role": "function", "content": "ok"},
            {"role": "custom_actor", "text": None},
        ])
        roles = [m["role"] for m in rec.state]
        self.assertEqual(roles, ["system", "human", "ai", "system", "tool", "unknown"])
        self.assertEqual(rec.state[-1]["content"], "")


if __name__ == "__main__":
    unittest.main()
