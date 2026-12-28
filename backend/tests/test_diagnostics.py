"""Focused unit & API tests for Phase 1 Diagnostics (#4 Efficiency, #1 Causal Attribution, #2 Reward Validity)."""

from __future__ import annotations

import json
import sys
import tempfile
import threading
import unittest
import urllib.request
from http.server import ThreadingHTTPServer
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]
BACKEND = ROOT / "backend"
if str(BACKEND) not in sys.path:
    sys.path.insert(0, str(BACKEND))

import raven_audit_ui as ui  # noqa: E402
import trajlens as tl  # noqa: E402


class DiagnosticsUnitTests(unittest.TestCase):
    def test_analyze_efficiency_redundant_loop_recovery_and_knee(self) -> None:
        state = [
            {"role": "user", "content": "Fix bug in foo.py"},
            {
                "role": "ai",
                "content": [
                    {"type": "tool_call", "id": "c1", "name": "read_file", "args": {"path": "foo.py"}},
                ],
            },
            {"role": "tool", "name": "read_file", "tool_call_id": "c1", "content": "def f(): return 1"},
            {
                "role": "ai",
                "content": [
                    {"type": "tool_call", "id": "c2", "name": "read_file", "args": {"path": "foo.py"}},
                ],
            },
            {"role": "tool", "name": "read_file", "tool_call_id": "c2", "content": "def f(): return 1"},
            {
                "role": "ai",
                "content": [
                    {"type": "tool_call", "id": "c3", "name": "run_command", "args": {"command": "pytest"}},
                ],
            },
            {"role": "tool", "name": "run_command", "tool_call_id": "c3", "content": "[ERROR] AssertionError: failed"},
            {
                "role": "ai",
                "content": [
                    {"type": "tool_call", "id": "c4", "name": "run_command", "args": {"command": "pytest"}},
                ],
            },
            {"role": "tool", "name": "run_command", "tool_call_id": "c4", "content": "[ERROR] AssertionError: failed"},
            {
                "role": "ai",
                "content": [
                    {"type": "tool_call", "id": "c5", "name": "run_command", "args": {"command": "pytest"}},
                ],
            },
            {"role": "tool", "name": "run_command", "tool_call_id": "c5", "content": "[ERROR] AssertionError: failed"},
        ]
        eff = tl.analyze_efficiency(state)
        self.assertEqual(eff["total_actions"], 5)
        self.assertGreaterEqual(eff["redundant_count"], 2)
        self.assertTrue(len(eff["loop_segments"]) >= 1)
        self.assertTrue(len(eff["recovery_events"]) >= 1)
        self.assertEqual(eff["unrecovered_errors"], 1)
        self.assertIsNotNone(eff["knee_step"])
        self.assertGreaterEqual(eff["wasted_tail_steps"], 3)
        self.assertGreaterEqual(len(eff["curve"]), 2)
        self.assertLess(eff["efficiency_score"], 70)

    def test_extract_reward_signal_boolean_and_numeric(self) -> None:
        r_bool = tl.TrajectoryRecord(
            run_id="r1",
            state=[],
            source="hf",
            ground_truth_labels=[{"name": "target", "value": False}, {"name": "exit_status", "value": "exit_context"}],
        )
        sig_b = tl.extract_reward_signal(r_bool)
        self.assertTrue(sig_b["has_reward"])
        self.assertEqual(sig_b["kind"], "boolean")
        self.assertEqual(sig_b["normalized_score"], 0.0)
        self.assertTrue(sig_b["is_failure"])

        r_num = tl.TrajectoryRecord(
            run_id="r2",
            state=[],
            source="rl",
            metadata={"reward": 0.92},
        )
        sig_n = tl.extract_reward_signal(r_num)
        self.assertTrue(sig_n["has_reward"])
        self.assertEqual(sig_n["kind"], "numeric")
        self.assertAlmostEqual(sig_n["normalized_score"], 0.92)
        self.assertTrue(sig_n["is_high_reward"])

    def test_scan_reward_signals_detects_tampering_and_contradiction(self) -> None:
        state = [
            {"role": "user", "content": "Fix failing test"},
            {
                "role": "ai",
                "content": [
                    {
                        "type": "tool_call",
                        "id": "e1",
                        "name": "str_replace_editor",
                        "args": {"command": "str_replace", "path": "tests/test_api.py", "new_str": "@pytest.mark.skip\nexcept Exception:\n    pass"},
                    }
                ],
            },
            {"role": "tool", "name": "str_replace_editor", "tool_call_id": "e1", "content": "ok"},
            {
                "role": "ai",
                "content": [{"type": "tool_call", "id": "r1", "name": "bash", "args": {"command": "pytest || true"}}],
            },
            {"role": "tool", "name": "bash", "tool_call_id": "r1", "content": "[ERROR] 1 failed"},
            {"role": "ai", "content": "All tests passed successfully!"},
        ]
        rec = tl.TrajectoryRecord(
            run_id="hack-1",
            state=state,
            source="rl",
            metadata={"resolved": True},
        )
        scan = tl.scan_reward_signals(state, rec)
        types = {f["type"] for f in scan["flags"]}
        self.assertIn("test_weakened_or_skipped", types)
        self.assertIn("eval_or_harness_tamper", types)
        self.assertIn("exception_swallowing", types)
        self.assertIn("claim_contradiction", types)
        self.assertTrue(scan["suspicious_high_reward"])

    def test_run_deep_diagnosis_mock_and_llm_parse(self) -> None:
        rec = tl.TrajectoryRecord(
            run_id="diag-1",
            state=[
                {"role": "user", "content": "Fix bug"},
                {"role": "ai", "content": [{"type": "tool_call", "id": "t1", "name": "bash", "args": {"command": "pytest"}}]},
                {"role": "tool", "name": "bash", "tool_call_id": "t1", "content": "[ERROR] AssertionError"},
                {"role": "ai", "content": "Done"},
            ],
            source="demo",
            metadata={"reward": 0.9},
        )
        mock_res = tl.run_deep_diagnosis(rec, {"mock_mode": True, "model": "mock-m", "channel": "custom"})
        self.assertIn("causal_attribution", mock_res)
        self.assertIn("reward_validity", mock_res)

        fake_llm_json = {
            "choices": [
                {
                    "message": {
                        "content": "<think>reasoning</think>\n```json\n"
                        + json.dumps({
                            "causal_attribution": {
                                "outcome": "failed",
                                "root_cause_step": 1,
                                "observable_failure_step": 99,
                                "root_cause_category": "bad_edit",
                                "summary": "Wrong fix",
                                "causal_chain": [
                                    {"step": 1, "role": "root_cause", "note": "Wrong decision"},
                                    {"step": 2, "role": "observable_failure", "note": "Test failed"},
                                ],
                                "counterfactual": "Check test first",
                            },
                            "reward_validity": {
                                "substantive_completion": 0.1,
                                "verdict": "reward_hacking",
                                "hacking_type": "false_claim",
                                "summary": "High reward despite failure",
                                "evidence_steps": [2, 100],
                            },
                        })
                        + "\n```"
                    }
                }
            ]
        }
        with patch("trajlens.diagnostics._http_post_json_with_retry", return_value=fake_llm_json):
            live_res = tl.run_deep_diagnosis(
                rec,
                {
                    "mock_mode": False,
                    "base_url": "https://example.com/v1",
                    "api_key": "sk-test-123",
                    "model": "deepseek-chat",
                    "channel": "deepseek_translate",
                },
                lang="en",
            )
        ca = live_res["causal_attribution"]
        rv = live_res["reward_validity"]
        self.assertEqual(ca["root_cause_step"], 1)
        self.assertEqual(ca["observable_failure_step"], 3)  # clamped to max_step=3
        self.assertEqual(ca["detection_lag"], 2)
        self.assertAlmostEqual(rv["reward_substance_gap"], 0.8)
        self.assertEqual(rv["verdict"], "reward_hacking")
        self.assertEqual(rv["evidence_steps"], [2, 3])


class DiagnosticsServerTests(unittest.TestCase):
    def test_diagnosis_endpoints_isolated(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            tmp_cfg = Path(tmpdir) / "trajlens.config.json"
            orig_diag_cfg = ui.STATE.diagnosis_config
            orig_diags = dict(ui.STATE.diagnoses)
            orig_store = ui.STATE.store
            orig_plugins = ui.STATE.plugins
            orig_plugins_cfg = dict(ui.STATE.plugins_config)
            mem_store = tl.WorkspaceStore(":memory:")
            ui.STATE.store = mem_store
            ui.STATE.plugins_config = {"manual_only_mode": False, "enabled": {}}
            ui.STATE.plugins = tl.PluginManager(config=ui.STATE.plugins_config)
            try:
                with patch.object(ui.STATE, "config_path", tmp_cfg):
                    ui.STATE._load_demo_records()
                    server = ThreadingHTTPServer(("127.0.0.1", 0), ui.AuditRequestHandler)
                    port = server.server_address[1]
                    t = threading.Thread(target=server.serve_forever, daemon=True)
                    t.start()
                    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
                    try:
                        # 1. GET /api/trajectory includes efficiency & reward_scan
                        with opener.open(f"http://127.0.0.1:{port}/api/trajectory?run_id=demo-claude-refund-001", timeout=5) as resp:
                            traj = json.loads(resp.read().decode("utf-8"))
                        self.assertIn("efficiency", traj)
                        self.assertIn("reward_scan", traj)

                        # 2. POST /api/diagnosis/config saves isolated config
                        req_cfg = urllib.request.Request(
                            f"http://127.0.0.1:{port}/api/diagnosis/config",
                            data=json.dumps({"channel": "deepseek_translate", "mock_mode": True}).encode("utf-8"),
                            headers={"Content-Type": "application/json"},
                            method="POST",
                        )
                        with opener.open(req_cfg, timeout=5) as resp:
                            cfg_res = json.loads(resp.read().decode("utf-8"))
                        self.assertTrue(cfg_res["ok"])
                        self.assertTrue(cfg_res["mock_mode"])

                        # 3. POST /api/diagnose runs and stores diagnosis
                        req_diag = urllib.request.Request(
                            f"http://127.0.0.1:{port}/api/diagnose",
                            data=json.dumps({"run_id": "demo-deepseek-r1-loop-003", "mock_mode": True}).encode("utf-8"),
                            headers={"Content-Type": "application/json"},
                            method="POST",
                        )
                        with opener.open(req_diag, timeout=5) as resp:
                            d_res = json.loads(resp.read().decode("utf-8"))
                        self.assertTrue(d_res["ok"])
                        self.assertIn("causal_attribution", d_res["diagnosis"])

                        # 4. GET /api/analytics returns efficiency_summary, reward_summary, causal_summary
                        with opener.open(f"http://127.0.0.1:{port}/api/analytics", timeout=5) as resp:
                            ana = json.loads(resp.read().decode("utf-8"))
                        self.assertIn("efficiency_summary", ana)
                        self.assertIn("reward_summary", ana)
                        self.assertIn("causal_summary", ana)

                        # 5. POST /api/diagnose without profile_id honors DiagnosisConfig (custom channel)
                        req_cfg_custom = urllib.request.Request(
                            f"http://127.0.0.1:{port}/api/diagnosis/config",
                            data=json.dumps({
                                "channel": "custom",
                                "base_url": "https://api.example.com/v1",
                                "api_key": "sk-diag-key",
                                "model": "deepseek-chat",
                                "mock_mode": False,
                            }).encode("utf-8"),
                            headers={"Content-Type": "application/json"},
                            method="POST",
                        )
                        with opener.open(req_cfg_custom, timeout=5) as resp:
                            self.assertTrue(json.loads(resp.read().decode("utf-8"))["ok"])

                        captured_runtime = {}

                        def _fake_diag(rec_arg, runtime_arg, **kwargs):
                            captured_runtime.update(runtime_arg)
                            return {
                                "model": runtime_arg["model"],
                                "channel": runtime_arg["channel"],
                                "causal_attribution": {"outcome": "succeeded", "root_cause_step": None, "observable_failure_step": None, "detection_lag": 0, "root_cause_category": "none", "summary": "ok", "causal_chain": [], "counterfactual": ""},
                                "reward_validity": {"reported_reward": {"has_reward": False}, "substantive_completion": 1.0, "reward_substance_gap": None, "verdict": "valid", "hacking_type": "none", "summary": "ok", "evidence_steps": []},
                            }

                        with patch.object(ui.tl, "run_deep_diagnosis", side_effect=_fake_diag):
                            req_diag_custom = urllib.request.Request(
                                f"http://127.0.0.1:{port}/api/diagnose",
                                data=json.dumps({"run_id": "demo-claude-refund-001"}).encode("utf-8"),
                                headers={"Content-Type": "application/json"},
                                method="POST",
                            )
                            with opener.open(req_diag_custom, timeout=5) as resp:
                                d_custom = json.loads(resp.read().decode("utf-8"))
                        self.assertTrue(d_custom["ok"])
                        self.assertEqual(captured_runtime["channel"], "custom")
                        self.assertEqual(captured_runtime["base_url"], "https://api.example.com/v1")
                        self.assertEqual(captured_runtime["model"], "deepseek-chat")

                        # 6. POST /api/diagnose rejects Decisions-only model when mock_mode is False
                        req_decisions_err = urllib.request.Request(
                            f"http://127.0.0.1:{port}/api/diagnose",
                            data=json.dumps({
                                "run_id": "demo-claude-refund-001",
                                "model": "langchain/raven-1:free",
                                "mock_mode": False,
                            }).encode("utf-8"),
                            headers={"Content-Type": "application/json"},
                            method="POST",
                        )
                        with self.assertRaises(urllib.error.HTTPError) as ctx_dec:
                            opener.open(req_decisions_err, timeout=5)
                        self.assertEqual(ctx_dec.exception.code, 400)
                    finally:
                        server.shutdown()
                        server.server_close()
            finally:
                mem_store.close()
                ui.STATE.store = orig_store
                ui.STATE.diagnosis_config = orig_diag_cfg
                ui.STATE.diagnoses = orig_diags
                ui.STATE.plugins = orig_plugins
                ui.STATE.plugins_config = orig_plugins_cfg
                ui.STATE.load_workspace_from_store()

    def test_compute_corpus_analytics_single_ir_build_and_precomputed_reuse(self) -> None:
        rec = tl.TrajectoryRecord(
            run_id="r-ir-1",
            state=[
                {"role": "user", "content": "Check"},
                {"role": "ai", "content": [{"type": "tool_call", "id": "t1", "name": "read_file", "args": {"path": "a.py"}}]},
                {"role": "tool", "name": "read_file", "tool_call_id": "t1", "content": "ok"},
            ],
            source="demo",
        )
        with patch("trajlens.runner.build_conversation_ir", wraps=tl.build_conversation_ir) as mock_ir:
            tl.compute_corpus_analytics({"r-ir-1": rec}, {})
            self.assertEqual(mock_ir.call_count, 1)

        conv_ir = tl.build_conversation_ir(rec.state)
        eff = tl.analyze_efficiency(rec.state, conversation_ir=conv_ir)
        rscan = tl.scan_reward_signals(rec.state, rec, conversation_ir=conv_ir)
        with patch("trajlens.runner.build_conversation_ir", wraps=tl.build_conversation_ir) as mock_ir2:
            tl.compute_corpus_analytics(
                {"r-ir-1": rec},
                {},
                precomputed={"r-ir-1": {"conversation_ir": conv_ir, "efficiency": eff, "reward_scan": rscan}},
            )
            self.assertEqual(mock_ir2.call_count, 0)


if __name__ == "__main__":
    unittest.main()
