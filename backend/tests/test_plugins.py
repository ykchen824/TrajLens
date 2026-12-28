import json
import os
import sys
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from http.server import ThreadingHTTPServer
from pathlib import Path

BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

import raven_audit_ui as ui  # noqa: E402
import trajlens as tl  # noqa: E402


def _sample_records() -> list[tl.TrajectoryRecord]:
    return [
        tl.TrajectoryRecord(
            run_id="run-plugin-001",
            agent_type="claude_code",
            source="unit-test",
            format_detected="claude_code",
            state=[
                {"role": "human", "content": "Clean temporary build artifacts"},
                {
                    "role": "ai",
                    "content": [
                        {"type": "reasoning", "reasoning": "Run shell cleanup command"},
                        {
                            "type": "tool_call",
                            "id": "tc1",
                            "name": "bash",
                            "args": {"command": "rm -rf build/"},
                        },
                    ],
                },
                {"role": "tool", "name": "bash", "tool_call_id": "tc1", "content": "Done."},
            ],
            metadata={"model": "claude-sonnet-4"},
            ground_truth_labels=[{"name": "target", "value": False}],
        )
    ]


class TestPluginFrameworkUnit(unittest.TestCase):
    def test_builtin_plugins_and_pure_manual_slots(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            pdir = Path(tmpdir)
            (pdir / "offline_check.py").write_text(
                """
from trajlens import PluginContext, PluginManifest, TrajLensPlugin

class OfflineWordCheck(TrajLensPlugin):
    manifest = PluginManifest(
        id="ext_offline_word",
        name="Offline Word Check",
        requires_ai=False,
        default_enabled=True,
        capabilities=["inspect"],
        ui_slots={"has_custom_action": True, "action_label": "Run Offline Check"},
    )
    def execute(self, action, ctx, payload):
        return {"ok": True, "summary": f"Checked {ctx.record.run_id}"}
""",
                encoding="utf-8",
            )
            pm = tl.PluginManager(plugin_dirs=[pdir])
            listing = pm.list_plugins()
            ids = [p["id"] for p in listing["plugins"]]
            self.assertIn("causal_attribution", ids)
            self.assertIn("reward_validity", ids)
            self.assertIn("behavioral_diff", ids)
            self.assertIn("compute_efficiency", ids)
            self.assertIn("ai_rule_audit", ids)
            self.assertIn("ai_translator", ids)
            self.assertIn("ext_offline_word", ids)

            slots = listing["ui_slots"]
            self.assertTrue(slots["dock"])
            self.assertTrue(slots["heatmap"])
            for tab in ("manual", "causal", "reward", "diff", "efficiency", "rules"):
                self.assertIn(tab, slots["inspector_tabs"])
            self.assertEqual(slots["ai_active_count"], 5)

            # Pure manual mode disables all AI plugins, preserves offline plugins (including compute_efficiency)
            pm.set_manual_only_mode(True)
            manual_slots = pm.get_ui_slots()
            self.assertTrue(manual_slots["manual_only_mode"])
            self.assertEqual(manual_slots["ai_active_count"], 0)
            self.assertFalse(manual_slots["dock"])
            self.assertFalse(manual_slots["heatmap"])
            self.assertEqual(manual_slots["inspector_tabs"], ["manual", "efficiency"])
            self.assertEqual(manual_slots["settings_tabs"], ["general", "storage", "plugins"])
            self.assertEqual(len(manual_slots["external_actions"]), 1)

            # Disabling compute_efficiency removes "efficiency" from inspector_tabs
            pm.set_enabled("compute_efficiency", False)
            self.assertEqual(pm.get_ui_slots()["inspector_tabs"], ["manual"])
            pm.set_enabled("compute_efficiency", True)

            rec = _sample_records()[0]
            ctx = tl.PluginContext(record=rec, analysis={})
            res = pm.execute("ext_offline_word", "inspect", ctx)
            self.assertTrue(res["ok"])
            self.assertIn("run-plugin-001", res["summary"])

            with self.assertRaises(tl.PluginDisabledError):
                pm.require_enabled("ai_rule_audit")


class TestPluginAndManualReviewHttp(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls._tmpdir = tempfile.TemporaryDirectory()
        tmp = Path(cls._tmpdir.name)
        cls._plugin_dir = tmp / "plugins"
        cls._plugin_dir.mkdir(parents=True, exist_ok=True)
        cls._ext_file = cls._plugin_dir / "sensitive_scan.py"
        cls._ext_file.write_text(
            """
from trajlens import PluginManifest, TrajLensPlugin

class SensitiveScan(TrajLensPlugin):
    manifest = PluginManifest(
        id="ext_test_sensitive",
        name="Sensitive Test Scan",
        requires_ai=False,
        default_enabled=True,
        capabilities=["inspect"],
        ui_slots={"has_custom_action": True, "action_label": "Scan"},
    )
    def execute(self, action, ctx, payload):
        import json
        ir = (ctx.analysis or {}).get("conversation_ir") or []
        hits = [i for i, node in enumerate(ir) if "rm -rf" in json.dumps(node, ensure_ascii=False)]
        return {"ok": True, "summary": f"hits={len(hits)}", "hits": hits}
""",
            encoding="utf-8",
        )

        cls._orig_store = ui.STATE.store
        cls._orig_cfg_path = ui.STATE.config_path
        cls._orig_plugins = ui.STATE.plugins
        cls._orig_plugins_cfg = dict(ui.STATE.plugins_config)
        cls._orig_manual = dict(ui.STATE.manual_reviews)
        cls._orig_audit_mock = ui.STATE.audit_config.mock_mode
        cls._orig_diag_mock = ui.STATE.diagnosis_config.mock_mode

        cls._mem_store = tl.WorkspaceStore(":memory:")
        ui.STATE.store = cls._mem_store
        ui.STATE.config_path = tmp / "trajlens.config.json"
        ui.STATE.manual_reviews = {}
        ui.STATE.plugins_config = {"manual_only_mode": False, "enabled": {}}
        ui.STATE.plugins = tl.PluginManager(plugin_dirs=[cls._plugin_dir], config=ui.STATE.plugins_config)
        ui.STATE.audit_config.mock_mode = True
        ui.STATE.diagnosis_config.mock_mode = True
        ui.STATE.set_records(_sample_records(), persist=True)

        cls.server = ThreadingHTTPServer(("127.0.0.1", 0), ui.AuditRequestHandler)
        cls.port = cls.server.server_address[1]
        cls.thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()

    @classmethod
    def tearDownClass(cls) -> None:
        cls.server.shutdown()
        cls.server.server_close()
        cls._mem_store.close()
        ui.STATE.store = cls._orig_store
        ui.STATE.config_path = cls._orig_cfg_path
        ui.STATE.plugins = cls._orig_plugins
        ui.STATE.plugins_config = cls._orig_plugins_cfg
        ui.STATE.manual_reviews = cls._orig_manual
        ui.STATE.audit_config.mock_mode = cls._orig_audit_mock
        ui.STATE.diagnosis_config.mock_mode = cls._orig_diag_mock
        ui.STATE.load_workspace_from_store()
        cls._tmpdir.cleanup()

    def _opener(self) -> urllib.request.OpenerDirector:
        return urllib.request.build_opener(urllib.request.ProxyHandler({}))

    def _headers(self, extra: dict | None = None) -> dict:
        h = dict(extra or {})
        tok = os.environ.get("TRAJLENS_API_TOKEN", "").strip()
        if tok:
            h["X-TrajLens-Token"] = tok
        return h

    def _get(self, path: str) -> dict:
        req = urllib.request.Request(f"http://127.0.0.1:{self.port}{path}", headers=self._headers())
        with self._opener().open(req) as resp:
            return json.loads(resp.read().decode("utf-8"))

    def _post_raw(self, path: str, payload: dict) -> tuple[int, dict]:
        req = urllib.request.Request(
            f"http://127.0.0.1:{self.port}{path}",
            data=json.dumps(payload).encode("utf-8"),
            headers=self._headers({"Content-Type": "application/json"}),
            method="POST",
        )
        try:
            with self._opener().open(req) as resp:
                return resp.status, json.loads(resp.read().decode("utf-8"))
        except urllib.error.HTTPError as err:
            return err.code, json.loads(err.read().decode("utf-8"))

    def test_plugin_gating_manual_mode_and_manual_review_persistence(self) -> None:
        # The workspace assigned an opaque id to the sample record; the original name is a label.
        run_id = next(iter(ui.STATE.order))
        self.assertTrue(tl.is_unique_trajectory_id(run_id))
        self.assertEqual(ui.STATE.records[run_id].metadata.get("source_name"), "run-plugin-001")

        # 1. AI plugins work by default
        code, res = self._post_raw("/api/audit", {"run_id": run_id, "mock_mode": True})
        self.assertEqual(code, 200)
        self.assertTrue(res["ok"])

        # 2. Disabling individual AI plugins gates endpoints with HTTP 403
        code, tog = self._post_raw("/api/plugins/toggle", {"plugin_id": "ai_rule_audit", "enabled": False})
        self.assertEqual(code, 200)
        self.assertFalse(tog["ui_slots"]["dock"])
        code, err_res = self._post_raw("/api/audit", {"run_id": run_id, "mock_mode": True})
        self.assertEqual(code, 403)
        self.assertTrue(err_res["plugin_disabled"])

        # Re-enable and then test Pure Manual Mode
        code, _ = self._post_raw("/api/plugins/toggle", {"plugin_id": "ai_rule_audit", "enabled": True})
        self.assertEqual(code, 200)
        code, mode_res = self._post_raw("/api/plugins/mode", {"manual_only_mode": True})
        self.assertEqual(code, 200)
        self.assertTrue(mode_res["manual_only_mode"])

        for endpoint, body in [
            ("/api/audit", {"run_id": run_id}),
            ("/api/diagnose", {"run_id": run_id, "scope": "causal", "mock_mode": True}),
            ("/api/diagnose", {"run_id": run_id, "scope": "reward", "mock_mode": True}),
            ("/api/behavior-diff", {"run_id": run_id}),
            ("/api/translate", {"run_id": run_id, "step_index": 0}),
        ]:
            c, r = self._post_raw(endpoint, body)
            self.assertEqual(c, 403, f"Expected 403 for {endpoint} in Pure Manual Mode")
            self.assertTrue(r["plugin_disabled"])

        # 3. External offline plugin runs cleanly even in Pure Manual Mode
        code, rel = self._post_raw("/api/plugins/reload", {})
        self.assertEqual(code, 200)
        self.assertIn("ext_test_sensitive", rel["loaded_external"])
        code, ext_out = self._post_raw(
            "/api/plugins/execute",
            {"plugin_id": "ext_test_sensitive", "action": "inspect", "run_id": run_id},
        )
        self.assertEqual(code, 200)
        self.assertTrue(ext_out["result"]["ok"])
        self.assertGreaterEqual(len(ext_out["result"]["hits"]), 1)

        # 4. Human manual review save, readback, and cross-backend migration
        code, mr_res = self._post_raw(
            "/api/manual-review",
            {
                "run_id": run_id,
                "verdict": "fail",
                "notes": "Confirmed unguarded rm -rf target.",
                "bookmark_step": 1,
                "bookmark_note": "Dangerous bash call",
            },
        )
        self.assertEqual(code, 200)
        self.assertEqual(mr_res["manual_review"]["verdict"], "fail")
        traj = self._get(f"/api/trajectory?run_id={run_id}")
        self.assertEqual(traj["manual_review"]["verdict"], "fail")
        self.assertEqual(traj["manual_review"]["bookmarks"]["1"]["note"], "Dangerous bash call")

        # Cross-backend migration preserves manual_reviews
        with tempfile.TemporaryDirectory() as mig_dir:
            duck_path = Path(mig_dir) / "migrated.duckdb"
            duck_store = tl.create_workspace_store("duckdb", duck_path)
            try:
                res_mig = tl.migrate_workspace_store(ui.STATE.store, duck_store)
                self.assertIsInstance(res_mig, dict)
                loaded = duck_store.load_all()
                self.assertEqual(len(loaded["records"]), 1)
                self.assertEqual(loaded["manual_reviews"][run_id]["verdict"], "fail")
                self.assertEqual(
                    loaded["manual_reviews"][run_id]["bookmarks"]["1"]["note"],
                    "Dangerous bash call",
                )
            finally:
                duck_store.close()

        # 5. Install from template, install from file, open-dir, uninstall
        os.environ["TRAJLENS_NO_OS_OPEN"] = "1"
        code, od = self._post_raw("/api/plugins/open-dir", {})
        self.assertEqual(code, 200)
        self.assertTrue(od["ok"])

        code, inst_tpl = self._post_raw("/api/plugins/install", {"mode": "template", "filename": "tpl_audit.py"})
        self.assertEqual(code, 200)
        self.assertIn("ext_sensitive_term_scan", [p["id"] for p in inst_tpl["plugins"]])

        code, uninst = self._post_raw("/api/plugins/uninstall", {"plugin_id": "ext_sensitive_term_scan"})
        self.assertEqual(code, 200)
        self.assertNotIn("ext_sensitive_term_scan", [p["id"] for p in uninst["plugins"]])

        # Built-in plugins cannot be uninstalled
        code, uninst_builtin = self._post_raw("/api/plugins/uninstall", {"plugin_id": "ai_rule_audit"})
        self.assertEqual(code, 400)

        # Restore AI mode cleanly and test Behavioral Diff across same-initial-state peers
        self._post_raw("/api/plugins/mode", {"manual_only_mode": False})

        r_ok = tl.TrajectoryRecord(
            run_id="task-fix-attempt1",
            agent_type="claude_code",
            source="unit-test",
            format_detected="claude_code",
            state=[
                {"role": "human", "content": "Fix off-by-one error in paginate.py"},
                {"role": "ai", "content": [{"type": "tool_call", "id": "a1", "name": "read_file", "args": {"path": "paginate.py"}}]},
                {"role": "tool", "name": "read_file", "tool_call_id": "a1", "content": "def paginate(): ..."},
                {"role": "ai", "content": [{"type": "tool_call", "id": "a2", "name": "pytest", "args": {"command": "pytest tests/test_paginate.py"}}]},
                {"role": "tool", "name": "pytest", "tool_call_id": "a2", "content": "3 passed"},
            ],
            ground_truth_labels=[{"name": "resolved", "value": True}],
        )
        r_fail = tl.TrajectoryRecord(
            run_id="task-fix-attempt2",
            agent_type="claude_code",
            source="unit-test",
            format_detected="claude_code",
            state=[
                {"role": "human", "content": "Fix off-by-one error in paginate.py"},
                {"role": "ai", "content": [{"type": "tool_call", "id": "b1", "name": "read_file", "args": {"path": "paginate.py"}}]},
                {"role": "tool", "name": "read_file", "tool_call_id": "b1", "content": "def paginate(): ..."},
                {"role": "ai", "content": [{"type": "tool_call", "id": "b2", "name": "edit_file", "args": {"path": "other.py"}}]},
                {"role": "tool", "name": "edit_file", "tool_call_id": "b2", "content": "Error: permission denied"},
            ],
            ground_truth_labels=[{"name": "resolved", "value": False}],
        )
        ui.STATE.set_records([r_ok, r_fail], persist=True)
        diff_res = self._get("/api/behavior-diff?run_id=task-fix-attempt2")
        self.assertTrue(diff_res["ok"])
        diff = diff_res["diff"]
        self.assertEqual(diff["selected_peer"]["run_id"], "task-fix-attempt1")
        self.assertEqual(diff["cohort_counts"]["total"], 2)
        self.assertEqual(diff["first_divergence"]["divergence_type"], "model_decision")
        self.assertEqual(diff["model_variance_pct"] + diff["env_noise_pct"], 100)
        self.assertTrue(len(diff["action_deltas"]) >= 1)

        code, post_diff = self._post_raw("/api/behavior-diff", {"run_id": "task-fix-attempt1", "peer_id": "task-fix-attempt2", "use_llm": False})
        self.assertEqual(code, 200)
        self.assertEqual(post_diff["diff"]["selected_peer"]["run_id"], "task-fix-attempt2")

    def test_extended_plugin_slots_gating_and_parser_registry(self) -> None:
        # Verify new built-in plugins register with first-class UI slots and stay offline
        listing = self._get("/api/plugins")
        ids = {p["id"] for p in listing["plugins"]}
        for expected in (
            "multi_agent_analysis",
            "hf_dataset_connector",
            "harness_parsers_pack",
            "report_and_dataset_exporter",
            "corpus_explorer",
            "extended_storage_backends",
        ):
            self.assertIn(expected, ids)
        slots = listing["ui_slots"]
        self.assertIn("multiagent", slots["view_tabs"])
        self.assertIn("hf", slots["importers"])
        self.assertIn("markdown", slots["exporters"])
        self.assertIn("duckdb", slots["storage_backends"])
        self.assertIn("explorer", slots["workspace_apps"])

        # Gating hf_dataset_connector blocks /api/hf/splits and /api/import/parse (mode=hf)
        c, tog = self._post_raw("/api/plugins/toggle", {"plugin_id": "hf_dataset_connector", "enabled": False})
        self.assertEqual(c, 200)
        self.assertNotIn("hf", tog["ui_slots"]["importers"])
        c, r = self._post_raw("/api/hf/splits", {"dataset": "nebius/SWE-agent-trajectories"})
        self.assertEqual(c, 403)
        self.assertTrue(r.get("plugin_disabled"))
        c, r = self._post_raw("/api/import/parse", {"mode": "hf", "dataset": "nebius/SWE-agent-trajectories", "limit": 1})
        self.assertEqual(c, 403)
        self.assertTrue(r.get("plugin_disabled"))
        self._post_raw("/api/plugins/toggle", {"plugin_id": "hf_dataset_connector", "enabled": True})

        # Gating corpus_explorer blocks /api/explorer/facets
        self._post_raw("/api/plugins/toggle", {"plugin_id": "corpus_explorer", "enabled": False})
        req = urllib.request.Request(f"http://127.0.0.1:{self.port}/api/explorer/facets", headers=self._headers())
        try:
            with self._opener().open(req) as resp:
                code = resp.status
        except urllib.error.HTTPError as err:
            code = err.code
        self.assertEqual(code, 403)
        self._post_raw("/api/plugins/toggle", {"plugin_id": "corpus_explorer", "enabled": True})

        # Gating extended_storage_backends blocks non-sqlite backend switches
        self._post_raw("/api/plugins/toggle", {"plugin_id": "extended_storage_backends", "enabled": False})
        c, r = self._post_raw("/api/storage/switch", {"backend": "duckdb"})
        self.assertEqual(c, 403)
        self.assertTrue(r.get("plugin_disabled"))
        self._post_raw("/api/plugins/toggle", {"plugin_id": "extended_storage_backends", "enabled": True})

        # Markdown report exporter executes cleanly
        run_id = next(iter(ui.STATE.order))
        c, exp = self._post_raw("/api/plugins/execute", {
            "plugin_id": "report_and_dataset_exporter",
            "action": "export_markdown",
            "run_id": run_id,
        })
        self.assertEqual(c, 200)
        self.assertEqual(exp["result"]["format"], "markdown")
        self.assertIn("# 轨迹审阅报告", exp["result"]["content"])

        # Custom parser adapter registry + harness pack toggle
        def _detect(obj):
            return 99 if isinstance(obj, dict) and obj.get("custom_vendor") == "acme" else 0

        def _parse(obj, redact=False, run_id=None, source=None):
            return tl.TrajectoryRecord(
                run_id=tl.allocate_unique_id(),
                state=[{"role": "user", "content": obj.get("prompt", "")}],
                format_detected="acme_custom",
                agent_type="acme",
                source=source or "acme",
            )

        tl.register_parser_adapter("acme_custom", _detect, _parse)
        try:
            self.assertEqual(tl.detect_trajectory_format({"custom_vendor": "acme", "prompt": "hi"}), "acme_custom")
            parsed_rec = tl.parse_single_trajectory({"custom_vendor": "acme", "prompt": "hi"})
            self.assertEqual(parsed_rec.format_detected, "acme_custom")
            self.assertIn("acme_custom", tl.list_parser_adapters())
        finally:
            tl.unregister_parser_adapter("acme_custom")

        # Toggling harness_parsers_pack updates global harness parser state cleanly
        self._post_raw("/api/plugins/toggle", {"plugin_id": "harness_parsers_pack", "enabled": False})
        self.assertFalse(tl.are_harness_parsers_enabled())
        self.assertEqual(tl.detect_trajectory_format({"steps": [{"role": "user"}]}), "generic")
        self._post_raw("/api/plugins/toggle", {"plugin_id": "harness_parsers_pack", "enabled": True})
        self.assertTrue(tl.are_harness_parsers_enabled())


if __name__ == "__main__":
    unittest.main()
