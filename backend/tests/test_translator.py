import json
import sys
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from http.server import ThreadingHTTPServer
from io import BytesIO
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import raven_audit_ui as ui  # noqa: E402
from trajlens import (  # noqa: E402
    DEFAULT_TRANSLATION_PROMPT,
    TrajectoryTranslator,
    TranslationConfig,
    format_translation_prompt,
)


class _FakeChatResp:
    def __init__(self, content: str):
        self._raw = json.dumps({"choices": [{"message": {"content": content}}]}).encode("utf-8")

    def read(self):
        return self._raw

    def __enter__(self):
        return self

    def __exit__(self, *args):
        return False


class TestTranslator(unittest.TestCase):
    def test_prompt_literal_substitution_with_json_braces(self):
        src = '{"tool": "bash", "args": {"cmd": "ls -la"}}'
        prompt = format_translation_prompt(src, "English", "Simplified Chinese", DEFAULT_TRANSLATION_PROMPT)
        self.assertIn(src, prompt)
        self.assertIn("from English to Simplified Chinese", prompt)
        self.assertNotIn("${sourceText}", prompt)

    def test_no_thinking_fallback_and_strip(self):
        cfg = TranslationConfig(
            base_url="https://example.com/v1",
            api_key="test-key",
            model="deepseek-chat",
            enable_thinking=False,
        )
        tr = TrajectoryTranslator(cfg)
        seen_payloads = []

        def fake_urlopen(req, timeout=90):
            body = json.loads(req.data.decode("utf-8"))
            seen_payloads.append(body)
            if "thinking" in body:
                raise urllib.error.HTTPError(
                    req.full_url, 400, "Bad Request", {}, BytesIO(b"unsupported thinking field")
                )
            return _FakeChatResp("<think>internal</think>已翻译内容")

        with patch("urllib.request.urlopen", side_effect=fake_urlopen):
            out = tr.translate_text("Hello world")

        self.assertEqual(out, "已翻译内容")
        self.assertIn("thinking", seen_payloads[0])
        self.assertEqual(seen_payloads[1].get("enable_thinking"), False)

    def test_multi_step_chunk_marker_splitting(self):
        cfg = TranslationConfig(base_url="https://example.com/v1", api_key="k", model="m")
        tr = TrajectoryTranslator(cfg)
        steps = [
            {"role": "user", "content": "Hello"},
            {"role": "assistant", "content": "World"},
        ]

        def fake_urlopen(req, timeout=90):
            return _FakeChatResp(
                "<<<TRAJLENS_STEP_0>>>\n[user]\n你好\n\n<<<TRAJLENS_STEP_1>>>\n[assistant]\n世界"
            )

        with patch("urllib.request.urlopen", side_effect=fake_urlopen):
            res = tr.translate_steps(steps)

        self.assertEqual(res["0"], "[user]\n你好")
        self.assertEqual(res["1"], "[assistant]\n世界")

    def test_extract_step_text_handles_text_and_system_prompt(self):
        from trajlens.translator import extract_step_text_for_translation

        s1 = extract_step_text_for_translation({"role": "system", "system_prompt": "Sys prompt", "text": None})
        s2 = extract_step_text_for_translation({"role": "user", "text": "User prompt", "mask": False})
        self.assertEqual(s1, "[system]\nSys prompt")
        self.assertEqual(s2, "[user]\nUser prompt")

    def test_translate_endpoints(self):
        import trajlens as tl

        orig_store = ui.STATE.store
        orig_plugins = ui.STATE.plugins
        orig_plugins_cfg = dict(ui.STATE.plugins_config)
        mem_store = tl.WorkspaceStore(":memory:")
        ui.STATE.store = mem_store
        ui.STATE.plugins_config = {"manual_only_mode": False, "enabled": {}}
        ui.STATE.plugins = tl.PluginManager(config=ui.STATE.plugins_config)
        ui.STATE._load_demo_records(persist=False)
        with tempfile.TemporaryDirectory() as tmp:
            cfg_file = Path(tmp) / "trajlens.config.json"
            with patch.object(ui.STATE, "config_path", cfg_file), patch.object(
                ui.STATE, "_config_mtime_ns", None
            ), patch.object(
                ui.STATE, "translation_config", TranslationConfig()
            ):
                server = ThreadingHTTPServer(("127.0.0.1", 0), ui.AuditRequestHandler)
                base = f"http://127.0.0.1:{server.server_address[1]}"
                t = threading.Thread(target=server.serve_forever, daemon=True)
                t.start()
                opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
                try:
                    cfg = json.loads(opener.open(f"{base}/api/translate/config").read().decode("utf-8"))
                    self.assertEqual(cfg["enable_thinking"], False)
                    self.assertIn("${sourceText}", cfg["prompt_template"])

                    upd_req = urllib.request.Request(
                        f"{base}/api/translate/config",
                        data=json.dumps({"model": "deepseek-chat", "api_key": "dummy-key"}).encode("utf-8"),
                        headers={"Content-Type": "application/json"},
                        method="POST",
                    )
                    upd = json.loads(opener.open(upd_req).read().decode("utf-8"))
                    self.assertTrue(upd["ok"])

                    with patch("urllib.request.urlopen", return_value=_FakeChatResp("[human]\n请取消订单 #1024")):
                        tr_req = urllib.request.Request(
                            f"{base}/api/translate",
                            data=json.dumps({"run_id": "demo-claude-refund-001", "step_index": 0}).encode("utf-8"),
                            headers={"Content-Type": "application/json"},
                            method="POST",
                        )
                        tr_res = json.loads(opener.open(tr_req).read().decode("utf-8"))
                    self.assertTrue(tr_res["ok"])
                    self.assertIn("请取消订单 #1024", tr_res["translated"])
                finally:
                    server.shutdown()
                    server.server_close()
                    mem_store.close()
                    ui.STATE.store = orig_store
                    ui.STATE.plugins = orig_plugins
                    ui.STATE.plugins_config = orig_plugins_cfg
                    ui.STATE.load_workspace_from_store()


if __name__ == "__main__":
    unittest.main()
