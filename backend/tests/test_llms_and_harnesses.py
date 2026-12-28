"""Tests for unified LLM pool API and local Harness detection/import."""

from __future__ import annotations

import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

import harness_scanner  # noqa: E402


class TestHarnessScanner(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.home = Path(self._tmp.name)
        # Create realistic Claude Code session
        claude_proj = self.home / ".claude" / "projects" / "my-app"
        claude_proj.mkdir(parents=True)
        self.claude_session = claude_proj / "sess_001.jsonl"
        self.claude_session.write_text(
            "\n".join([
                json.dumps({"role": "user", "content": "Fix the timeout bug in client.py"}),
                json.dumps({"role": "assistant", "content": "I will inspect client.py and increase the timeout."}),
            ]),
            encoding="utf-8",
        )
        # Create realistic Codex CLI session
        codex_dir = self.home / ".codex" / "sessions"
        codex_dir.mkdir(parents=True)
        self.codex_session = codex_dir / "rollout-2026.jsonl"
        self.codex_session.write_text(
            json.dumps({"role": "user", "content": "Run pytest and summarize failures"}),
            encoding="utf-8",
        )
        # Create outside file for traversal check
        self.outside_file = self.home / "outside.jsonl"
        self.outside_file.write_text(json.dumps({"role": "user", "content": "secret"}), encoding="utf-8")

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def test_detect_and_list_sessions(self) -> None:
        # Also create realistic Antigravity APP transcript inside .system_generated/logs/
        agy_logs = self.home / ".gemini" / "antigravity" / "brain" / "conv-123" / ".system_generated" / "logs"
        agy_logs.mkdir(parents=True)
        (agy_logs / "transcript.jsonl").write_text(
            json.dumps({"role": "user", "content": "Review harness catalog"}),
            encoding="utf-8",
        )
        (agy_logs / "transcript_full.jsonl").write_text(
            json.dumps({"role": "user", "content": "Full duplicate should be skipped"}),
            encoding="utf-8",
        )

        # Create realistic Claude Desktop session
        cd_dir = self.home / ".claude-desktop" / "sessions"
        cd_dir.mkdir(parents=True)
        (cd_dir / "desktop_chat.jsonl").write_text(
            json.dumps({"role": "user", "content": "Hello from Claude Desktop"}),
            encoding="utf-8",
        )

        detected = harness_scanner.detect_harnesses(home_override=self.home)
        expected_ids = [
            "antigravity_app",
            "antigravity_cli",
            "gemini_cli",
            "grok_build",
            "opencode",
            "pi",
            "minimax_code",
            "kimi_code",
            "deepseek_harness",
            "zcode",
            "codex_desktop",
            "codex_cli",
            "claude_desktop",
            "claude_code",
            "codebuddy_cli",
        ]
        self.assertEqual([d["id"] for d in detected], expected_ids)
        by_id = {d["id"]: d for d in detected}
        for removed in ("cursor", "cline", "openhands", "swe_agent", "aider"):
            self.assertNotIn(removed, by_id)

        # Zero cross-detection checks for all 3 Desktop vs CLI pairs:
        self.assertTrue(by_id["antigravity_app"]["installed"])
        self.assertEqual(by_id["antigravity_app"]["kind"], "desktop")
        self.assertEqual(by_id["antigravity_app"]["session_count"], 1)
        self.assertFalse(by_id["antigravity_cli"]["installed"])
        self.assertEqual(by_id["antigravity_cli"]["kind"], "cli")

        self.assertTrue(by_id["codex_cli"]["installed"])
        self.assertEqual(by_id["codex_cli"]["session_count"], 1)
        self.assertFalse(by_id["codex_desktop"]["installed"])

        self.assertTrue(by_id["claude_code"]["installed"])
        self.assertEqual(by_id["claude_code"]["session_count"], 1)
        self.assertTrue(by_id["claude_desktop"]["installed"])
        self.assertEqual(by_id["claude_desktop"]["session_count"], 1)

        self.assertFalse(by_id["grok_build"]["installed"])
        self.assertFalse(by_id["pi"]["installed"])
        self.assertFalse(by_id["zcode"]["installed"])
        self.assertFalse(by_id["codebuddy_cli"]["installed"])

        expected_launch_cmds = {
            "antigravity_app": "",
            "antigravity_cli": "agy",
            "gemini_cli": "gemini",
            "grok_build": "grok",
            "opencode": "opencode",
            "pi": "pi",
            "minimax_code": "mcode",
            "kimi_code": "kimi",
            "deepseek_harness": "dsh web",
            "zcode": "zcode",
            "codex_desktop": "",
            "codex_cli": "codex",
            "claude_desktop": "",
            "claude_code": "claude",
            "codebuddy_cli": "codebuddy",
        }
        self.assertEqual(
            {hid: by_id[hid]["launch_cmd"] for hid in expected_ids},
            expected_launch_cmds,
        )

        sess = harness_scanner.list_harness_sessions("claude_code", home_override=self.home)
        self.assertTrue(sess["ok"])
        self.assertEqual(len(sess["sessions"]), 1)
        self.assertEqual(sess["sessions"][0]["project"], "my-app")
        self.assertIn("timeout bug", sess["sessions"][0]["preview"])

        agy_sess = harness_scanner.list_harness_sessions("antigravity_app", home_override=self.home)
        self.assertEqual(len(agy_sess["sessions"]), 1)
        self.assertEqual(agy_sess["sessions"][0]["name"], "transcript.jsonl")

    def test_validate_session_path_rejects_traversal(self) -> None:
        valid = harness_scanner.validate_harness_session_path(
            "claude_code", str(self.claude_session), home_override=self.home
        )
        self.assertEqual(valid, self.claude_session.resolve())

        with self.assertRaises(ValueError):
            harness_scanner.validate_harness_session_path(
                "claude_code", str(self.outside_file), home_override=self.home
            )

    def test_codebuddy_cli_session_detection(self) -> None:
        cb_dir = self.home / ".codebuddy" / "projects" / "my-app"
        cb_dir.mkdir(parents=True)
        cb_session = cb_dir / "cb_sess.jsonl"
        cb_session.write_text(
            "\n".join([
                json.dumps({"type": "session-meta", "id": "m1", "sessionId": "cb-1", "timestamp": 1}),
                json.dumps({
                    "type": "message", "id": "u1", "role": "user", "sessionId": "cb-1",
                    "content": [{"type": "input_text", "text": "Fix the build"}],
                }),
                json.dumps({
                    "type": "function_call", "id": "f1", "sessionId": "cb-1",
                    "callId": "call_1", "name": "Bash", "arguments": "{\"command\": \"ls\"}",
                }),
                json.dumps({
                    "type": "function_call_result", "id": "r1", "sessionId": "cb-1",
                    "callId": "call_1", "name": "Bash", "status": "completed",
                    "output": {"type": "text", "text": "ok"},
                }),
            ]),
            encoding="utf-8",
        )
        detected = harness_scanner.detect_harnesses(home_override=self.home)
        by_id = {d["id"]: d for d in detected}
        self.assertTrue(by_id["codebuddy_cli"]["installed"])
        self.assertEqual(by_id["codebuddy_cli"]["session_count"], 1)
        self.assertEqual(by_id["codebuddy_cli"]["launch_cmd"], "codebuddy")
        sess = harness_scanner.list_harness_sessions("codebuddy_cli", home_override=self.home)
        self.assertEqual(len(sess["sessions"]), 1)
        self.assertEqual(sess["sessions"][0]["project"], "my-app")
        self.assertIn("Fix the build", sess["sessions"][0]["preview"])
        valid = harness_scanner.validate_harness_session_path(
            "codebuddy_cli", str(cb_session), home_override=self.home
        )
        self.assertEqual(valid, cb_session.resolve())
        with self.assertRaises(ValueError):
            harness_scanner.validate_harness_session_path(
                "codebuddy_cli", str(self.outside_file), home_override=self.home
            )

    def test_detect_windows_msix_claude_desktop(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            win_home = Path(td)
            msix_sess_dir = (
                win_home / "AppData" / "Local" / "Packages" / "Claude_pzs8sxrjxfjjc"
                / "LocalCache" / "Roaming" / "Claude" / "local-agent-mode-sessions"
            )
            msix_sess_dir.mkdir(parents=True)
            (msix_sess_dir / "sess_win.jsonl").write_text(
                json.dumps({"role": "user", "content": "Hello from Claude for Windows MSIX"}),
                encoding="utf-8",
            )
            detected = harness_scanner.detect_harnesses(home_override=win_home)
            by_id = {d["id"]: d for d in detected}
            self.assertTrue(by_id["claude_desktop"]["installed"])
            self.assertEqual(by_id["claude_desktop"]["session_count"], 1)
            self.assertFalse(by_id["claude_code"]["installed"])
            sess = harness_scanner.list_harness_sessions("claude_desktop", home_override=win_home)
            self.assertEqual(len(sess["sessions"]), 1)
            self.assertEqual(sess["sessions"][0]["name"], "sess_win.jsonl")


class TestLlmsAndHarnessEndpoints(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory(ignore_cleanup_errors=True)
        self.tmp_dir = Path(self._tmp.name)
        self.home = self.tmp_dir / "fake_home"
        proj = self.home / ".claude" / "projects" / "demo-proj"
        proj.mkdir(parents=True)
        self.session_file = proj / "claude_demo.jsonl"
        self.session_file.write_text(
            "\n".join([
                json.dumps({"role": "user", "content": "Check auth middleware"}),
                json.dumps({"role": "assistant", "content": "Checked auth.py, looks good."}),
            ]),
            encoding="utf-8",
        )
        self.cfg_path = self.tmp_dir / "test_config.json"
        self.db_path = self.tmp_dir / "test_workspace.db"
        self._env_patch = mock.patch.dict(
            os.environ,
            {
                "TRAJLENS_HARNESS_HOME": str(self.home),
                "TRAJLENS_CONFIG_PATH": str(self.cfg_path),
                "TRAJLENS_WORKSPACE_DB": ":memory:",
                "TRAJLENS_API_TOKEN": "unit-test-token",
            },
        )
        self._env_patch.start()
        import importlib
        import raven_audit_ui
        self.ui = importlib.reload(raven_audit_ui)
        self.state = self.ui.STATE

    def tearDown(self) -> None:
        try:
            if hasattr(self, "state") and hasattr(self.state.store, "close"):
                self.state.store.close()
        except Exception:
            pass
        self._env_patch.stop()
        self._tmp.cleanup()

    def test_llm_pool_upsert_default_delete(self) -> None:
        import urllib.request
        import threading
        from http.server import ThreadingHTTPServer

        server = ThreadingHTTPServer(("127.0.0.1", 0), self.ui.AuditRequestHandler)
        port = server.server_address[1]
        t = threading.Thread(target=server.serve_forever, daemon=True)
        t.start()
        try:
            base = f"http://127.0.0.1:{port}"
            headers = {"X-TrajLens-Token": "unit-test-token", "Content-Type": "application/json"}

            opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))

            def req(method: str, path: str, body: dict | None = None) -> dict:
                data = json.dumps(body).encode("utf-8") if body is not None else None
                r = urllib.request.Request(base + path, data=data, headers=headers, method=method)
                with opener.open(r) as resp:
                    return json.loads(resp.read().decode("utf-8"))

            initial = req("GET", "/api/llms")
            self.assertTrue(initial["ok"])
            self.assertGreaterEqual(len(initial["items"]), 1)

            # Add new LLM
            added = req("POST", "/api/llms", {
                "action": "upsert",
                "name": "Test Claude",
                "model": "claude-3-7-sonnet",
                "base_url": "https://api.example.com/v1",
                "api_key": "sk-secret-1234",
                "mock_mode": True,
            })
            self.assertTrue(added["ok"])
            added_item = next(x for x in added["items"] if x["name"] == "Test Claude")
            self.assertTrue(added_item["has_api_key"])
            self.assertNotIn("sk-secret-1234", json.dumps(added_item))

            # Set default
            def_res = req("POST", "/api/llms", {"action": "set_default", "id": added_item["id"]})
            self.assertEqual(def_res["default_id"], added_item["id"])

            # Edit name while preserving api_key
            edited = req("POST", "/api/llms", {
                "action": "upsert",
                "id": added_item["id"],
                "name": "Test Claude Pro",
                "model": "claude-3-7-sonnet",
                "base_url": "https://api.example.com/v1",
                "api_key": "",
                "mock_mode": True,
            })
            edited_item = next(x for x in edited["items"] if x["id"] == added_item["id"])
            self.assertEqual(edited_item["name"], "Test Claude Pro")
            self.assertTrue(edited_item["has_api_key"])

            # Harness detect + import (default creates a local copy)
            hs = req("GET", "/api/harnesses")
            claude = next(x for x in hs["items"] if x["id"] == "claude_code")
            self.assertTrue(claude["installed"])
            imp = req("POST", "/api/harnesses/import", {
                "harness_id": "claude_code",
                "paths": [str(self.session_file)],
                "redact": True,
            })
            self.assertTrue(imp["ok"])
            self.assertEqual(imp["imported_count"], 1)
            self.assertEqual(imp["names"], ["Claude Code - claude_demo"])
            self.assertTrue(imp["copy_session"])
            self.assertEqual(len(imp["copied_paths"]), 1)
            copied = Path(imp["copied_paths"][0])
            self.assertTrue(copied.is_file())
            self.assertIn("imported_sessions", copied.parts)
            self.assertTrue(self.session_file.is_file())

            # Direct import without copying
            imp_direct = req("POST", "/api/harnesses/import", {
                "harness_id": "claude_code",
                "paths": [str(self.session_file)],
                "redact": True,
                "copy_session": False,
            })
            self.assertTrue(imp_direct["ok"])
            self.assertFalse(imp_direct["copy_session"])
            self.assertEqual(imp_direct["copied_paths"], [])

            # Delete newly added LLM
            deleted = req("POST", "/api/llms", {"action": "delete", "id": added_item["id"]})
            self.assertFalse(any(x["id"] == added_item["id"] for x in deleted["items"]))

            # Local provider discovery (read-only, omits raw secrets over GET)
            (self.home / ".claude" / "settings.json").write_text(
                json.dumps({
                    "env": {
                        "ANTHROPIC_BASE_URL": "https://proxy.example.org/v1",
                        "ANTHROPIC_AUTH_TOKEN": "sk-disc-secret-999",
                        "ANTHROPIC_MODEL": "claude-sonnet-4-20250514",
                    }
                }),
                encoding="utf-8",
            )
            codex_home = self.home / ".codex"
            codex_home.mkdir(parents=True, exist_ok=True)
            (codex_home / "config.toml").write_text(
                'model = "gpt-4.1"\nbase_url = "https://codex-proxy.example.net/v1"\n',
                encoding="utf-8",
            )
            disc = req("GET", "/api/llms/discovered")
            self.assertTrue(disc["ok"])
            self.assertEqual(len(disc["items"]), 2)
            self.assertNotIn("sk-disc-secret-999", json.dumps(disc))
            imp_p = req("POST", "/api/llms", {"action": "import_discovered"})
            self.assertTrue(imp_p["ok"])
            self.assertEqual(imp_p["imported_count"], 2)
            # Re-importing should deduplicate cleanly
            imp_p2 = req("POST", "/api/llms", {"action": "import_discovered"})
            self.assertEqual(imp_p2["imported_count"], 0)
        finally:
            server.shutdown()
            server.server_close()

    def test_antigravity_transcript_parser_and_import(self) -> None:
        import import_service
        import trajlens as tl
        from trajlens.ir import build_conversation_ir

        agy_logs = self.home / ".gemini" / "antigravity" / "brain" / "conv-ag" / ".system_generated" / "logs"
        agy_logs.mkdir(parents=True)
        transcript = agy_logs / "transcript.jsonl"
        events = [
            {
                "step_index": 0,
                "source": "USER_EXPLICIT",
                "type": "USER_INPUT",
                "status": "DONE",
                "created_at": "2026-12-26T10:00:00Z",
                "content": (
                    "<USER_REQUEST>\nInspect workspace files\n</USER_REQUEST>\n"
                    "<ADDITIONAL_METADATA>\nOS: windows\n</ADDITIONAL_METADATA>"
                ),
            },
            {
                "step_index": 1,
                "source": "MODEL",
                "type": "PLANNER_RESPONSE",
                "status": "DONE",
                "created_at": "2026-12-26T10:00:02Z",
                "model": "gemini-4-neon-high",
                "input_tokens": 1000,
                "cache_read_tokens": 200,
                "output_tokens": 150,
                "thinking": "Need to list files first.",
                "tool_calls": [
                    {
                        "name": "run_command",
                        "args": {"CommandLine": json.dumps("Get-ChildItem"), "WaitMsBeforeAsync": "5000"},
                    },
                    {
                        "name": "read_file",
                        "args": {"Path": json.dumps("README.md")},
                    },
                ],
            },
            {
                "step_index": 2,
                "source": "MODEL",
                "type": "GENERIC",
                "status": "DONE",
                "created_at": "2026-12-26T10:00:03Z",
                "content": "README.md\nsrc/",
            },
            {
                "step_index": 3,
                "source": "MODEL",
                "type": "GENERIC",
                "status": "DONE",
                "created_at": "2026-12-26T10:00:04Z",
                "exit_code": 1,
                "content": "File not found",
            },
            {
                "step_index": 4,
                "source": "MODEL",
                "type": "PLANNER_RESPONSE",
                "status": "DONE",
                "created_at": "2026-12-26T10:00:05Z",
                "model": "gemini-4-neon-high",
                "content": "Here is what I found so far.",
                "thinking": "Now share interim summary and ask user.",
                "tool_calls": [{"name": "ask_question", "args": {"question": json.dumps("Continue?")}}],
            },
            {
                "step_index": 5,
                "source": "MODEL",
                "type": "GENERIC",
                "status": "DONE",
                "created_at": "2026-12-26T10:00:06Z",
                "content": "Yes",
            },
            {
                "step_index": 6,
                "source": "SYSTEM",
                "type": "SYSTEM_MESSAGE",
                "status": "DONE",
                "created_at": "2026-12-26T10:00:07Z",
                "content": "System notice",
            },
            {
                "step_index": 7,
                "source": "SYSTEM",
                "type": "CHECKPOINT",
                "status": "DONE",
                "created_at": "2026-12-26T10:00:08Z",
                "content": "Compaction summary",
            },
            {
                "step_index": 8,
                "source": "SYSTEM",
                "type": "ERROR_MESSAGE",
                "status": "DONE",
                "created_at": "2026-12-26T10:00:09Z",
                "error": "transient EOF",
            },
            {
                "step_index": 9,
                "source": "MODEL",
                "type": "PLANNER_RESPONSE",
                "status": "DONE",
                "created_at": "2026-12-26T10:00:10Z",
                "model": "gemini-4-neon-high",
                "input_tokens": 500,
                "output_tokens": 80,
                "content": "All checks completed.",
            },
        ]
        transcript.write_text("\n".join(json.dumps(e) for e in events), encoding="utf-8")

        self.assertEqual(tl.detect_trajectory_format(events[0]), "antigravity")
        self.assertEqual(tl.detect_trajectory_format(events), "antigravity")
        self.assertEqual(tl.detect_trajectory_format({"messages": events}), "antigravity")

        res, recs = import_service.parse_import_request_with_records(
            {"mode": "local_path", "path": str(transcript), "redact": True, "limit": 10}
        )
        self.assertTrue(res["ok"])
        self.assertEqual(len(recs), 1)
        rec = recs[0]
        self.assertEqual(rec.format_detected, "antigravity")
        self.assertEqual(rec.agent_type, "antigravity")
        self.assertEqual(rec.metadata.get("model"), "gemini-4-neon-high")
        self.assertEqual(rec.metadata.get("usage"), {
            "input_tokens": 1500,
            "cached_input_tokens": 200,
            "output_tokens": 230,
        })

        # User text should have tags stripped
        self.assertEqual(rec.state[0]["role"], "human")
        self.assertEqual(rec.state[0]["content"], "Inspect workspace files")
        self.assertNotIn("<USER_REQUEST>", rec.state[0]["content"])
        self.assertNotIn("<ADDITIONAL_METADATA>", rec.state[0]["content"])

        # Tool call arguments should be decoded from JSON-encoded strings
        tc_msg = rec.state[1]
        self.assertEqual(tc_msg["role"], "ai")
        tcs = [b for b in tc_msg["content"] if b.get("type") == "tool_call"]
        self.assertEqual(tcs[0]["name"], "run_command")
        self.assertEqual(tcs[0]["args"]["CommandLine"], "Get-ChildItem")
        self.assertEqual(tcs[0]["args"]["WaitMsBeforeAsync"], 5000)

        # Tool outputs should be paired with tool_call_id and mark non-zero exit_code as error
        tool_msgs = [m for m in rec.state if m.get("role") == "tool"]
        self.assertEqual(len(tool_msgs), 3)
        self.assertEqual(tool_msgs[0]["tool_call_id"], tcs[0]["id"])
        self.assertEqual(tool_msgs[0]["name"], "run_command")
        self.assertEqual(tool_msgs[1]["tool_call_id"], tcs[1]["id"])
        self.assertTrue(tool_msgs[1]["content"].startswith("[ERROR]"))
        self.assertEqual(tool_msgs[1]["exit_code"], 1)

        ir = build_conversation_ir(rec.state, agent_type=rec.agent_type, format_detected=rec.format_detected)
        kinds = [b["kind"] for b in ir]
        self.assertIn("user", kinds)
        self.assertIn("work_group", kinds)
        self.assertIn("reply", kinds)
        self.assertIn("system", kinds)
        replies = [b["text"] for b in ir if b["kind"] == "reply"]
        self.assertIn("Here is what I found so far.", replies)
        self.assertIn("All checks completed.", replies)
        actions = [it for b in ir if b["kind"] == "work_group" for it in b["items"] if it["kind"] == "action"]
        self.assertEqual(len(actions), 3)
        self.assertTrue(all(a["has_output"] for a in actions))

    def test_codex_desktop_and_newer_claude_code_import(self) -> None:
        import import_service
        import trajlens as tl
        from trajlens.ir import build_conversation_ir

        # 1. Codex Desktop rollout imported with force_harness=True even when harness_parsers_pack is OFF
        codex_dir = self.home / ".codex" / "sessions" / "2026" / "10" / "30"
        codex_dir.mkdir(parents=True)
        codex_file = codex_dir / "rollout-desktop.jsonl"
        codex_events = [
            {"type": "session_meta", "payload": {"id": "sess-codex-1", "cwd": "C:\\proj", "model_provider": "openai"}},
            {"type": "event_msg", "payload": {"type": "thread_settings_applied", "thread_settings": {"model": "gpt-6-astra"}}},
            {
                "type": "response_item",
                "payload": {
                    "type": "message",
                    "role": "user",
                    "content": [{"type": "input_text", "text": "<environment_context>\n<cwd>C:\\proj</cwd>\n</environment_context>"}],
                },
            },
            {
                "type": "response_item",
                "payload": {
                    "type": "message",
                    "role": "user",
                    "content": [{"type": "input_text", "text": "Inspect docs"}],
                },
            },
            {
                "type": "response_item",
                "payload": {
                    "type": "reasoning",
                    "summary": [],
                    "encrypted_content": "opaque",
                },
            },
            {
                "type": "response_item",
                "payload": {
                    "type": "custom_tool_call",
                    "call_id": "call_1",
                    "name": "exec",
                    "input": "text(await tools.exec_command({cmd:'ls'}));",
                },
            },
            {
                "type": "response_item",
                "payload": {
                    "type": "custom_tool_call_output",
                    "call_id": "call_1",
                    "output": [
                        {"type": "input_text", "text": "Script completed\n"},
                        {"type": "input_text", "text": "README.md"},
                    ],
                },
            },
            {
                "type": "event_msg",
                "payload": {
                    "type": "token_count",
                    "info": {
                        "total_token_usage": {
                            "input_tokens": 1000,
                            "cached_input_tokens": 400,
                            "output_tokens": 120,
                            "reasoning_output_tokens": 30,
                        }
                    },
                },
            },
            {
                "type": "response_item",
                "payload": {
                    "type": "message",
                    "role": "assistant",
                    "content": [{"type": "output_text", "text": "Found README.md."}],
                },
            },
        ]
        codex_file.write_text("\n".join(json.dumps(e) for e in codex_events), encoding="utf-8")

        prev_enabled = tl.are_harness_parsers_enabled()
        try:
            tl.set_harness_parsers_enabled(False)
            res_c, recs_c = import_service.parse_import_request_with_records(
                {"mode": "local_path", "path": str(codex_file), "redact": True, "force_harness": True}
            )
        finally:
            tl.set_harness_parsers_enabled(prev_enabled)

        self.assertTrue(res_c["ok"])
        self.assertEqual(len(recs_c), 1)
        rec_c = recs_c[0]
        self.assertEqual(rec_c.format_detected, "codex_cli")
        self.assertEqual(rec_c.metadata.get("model"), "gpt-6-astra")
        self.assertEqual(rec_c.metadata.get("usage", {}).get("input_tokens"), 1000)
        # detail state must preserve raw OpenAI Responses items (not stripped by _normalize_message_list)
        detail_state_c = res_c["trajectories"][0]["state"]
        self.assertTrue(any(it.get("type") == "custom_tool_call" for it in detail_state_c))
        ir_c = build_conversation_ir(rec_c.state, agent_type=rec_c.agent_type, format_detected=rec_c.format_detected)
        user_blocks = [b for b in ir_c if b["kind"] == "user"]
        self.assertEqual(len(user_blocks), 2)
        self.assertTrue(user_blocks[0].get("is_context"))
        self.assertFalse(user_blocks[1].get("is_context"))
        thoughts_c = [it for b in ir_c if b["kind"] == "work_group" for it in b["items"] if it["kind"] == "thought"]
        self.assertEqual(thoughts_c, [])
        actions_c = [it for b in ir_c if b["kind"] == "work_group" for it in b["items"] if it["kind"] == "action"]
        self.assertEqual(len(actions_c), 1)
        self.assertTrue(actions_c[0]["has_output"])
        self.assertIn("Script completed", actions_c[0]["output_text"])
        self.assertIn("README.md", actions_c[0]["output_text"])
        self.assertNotIn("custom_tool_call_output", actions_c[0]["output_text"])

        # 2. Newer Claude Code JSONL starting with api-request-route / queue-operation + empty text block + system notice
        cc_dir = self.home / ".claude" / "projects" / "demo-cc"
        cc_dir.mkdir(parents=True, exist_ok=True)
        cc_file = cc_dir / "cc-new.jsonl"
        cc_events = [
            {"type": "api-request-route", "provider": "customEndpoint", "sessionId": "cc-sess-1"},
            {"type": "queue-operation", "operation": "enqueue", "sessionId": "cc-sess-1"},
            {"type": "user", "uuid": "u1", "sessionId": "cc-sess-1", "message": {"role": "user", "content": [{"type": "text", "text": "Check git"}]}},
            {"type": "assistant", "uuid": "a1", "sessionId": "cc-sess-1", "message": {"model": "claude-sonnet-5-5", "content": [{"type": "text", "text": ""}]}},
            {"type": "assistant", "uuid": "a2", "sessionId": "cc-sess-1", "message": {"model": "claude-sonnet-5-5", "content": [{"type": "tool_use", "id": "tu_1", "name": "Bash", "input": {"command": "git status"}}]}},
            {"type": "user", "uuid": "u2", "sessionId": "cc-sess-1", "message": {"role": "user", "content": [{"type": "tool_result", "tool_use_id": "tu_1", "content": "clean"}]}},
            {"type": "system", "uuid": "s1", "sessionId": "cc-sess-1", "subtype": "informational", "content": "Safeguard notice"},
            {"type": "assistant", "uuid": "a3", "sessionId": "cc-sess-1", "message": {"model": "claude-sonnet-5-5", "content": [{"type": "text", "text": "Working tree clean."}]}},
        ]
        cc_file.write_text("\n".join(json.dumps(e) for e in cc_events), encoding="utf-8")

        res_cc, recs_cc = import_service.parse_import_request_with_records(
            {"mode": "local_path", "path": str(cc_file), "redact": True, "force_harness": True}
        )
        self.assertTrue(res_cc["ok"])
        self.assertEqual(len(recs_cc), 1)
        rec_cc = recs_cc[0]
        self.assertEqual(rec_cc.format_detected, "claude_code")
        self.assertEqual(rec_cc.agent_type, "claude_code")
        self.assertEqual(rec_cc.metadata.get("model"), "claude-sonnet-5-5")
        ir_cc = build_conversation_ir(rec_cc.state, agent_type=rec_cc.agent_type, format_detected=rec_cc.format_detected)
        replies_cc = [b["text"] for b in ir_cc if b["kind"] == "reply"]
        self.assertEqual(replies_cc, ["Working tree clean."])
        sys_cc = [b["text"] for b in ir_cc if b["kind"] == "system"]
        self.assertEqual(sys_cc, ["Safeguard notice"])
        actions_cc = [it for b in ir_cc if b["kind"] == "work_group" for it in b["items"] if it["kind"] == "action"]
        self.assertEqual(len(actions_cc), 1)
        self.assertEqual(actions_cc[0]["tool_name"], "Bash")
        self.assertTrue(actions_cc[0]["has_output"])


if __name__ == "__main__":
    unittest.main()
