import json
import os
import sys
import tempfile
import threading
import unittest
import urllib.request
from http.server import ThreadingHTTPServer
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import raven_audit_ui as ui  # noqa: E402


class TestServerEndpoints(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        import trajlens as tl

        cls._orig_store = ui.STATE.store
        cls._orig_cfg_path = ui.STATE.config_path
        cls._orig_cfg_mtime = ui.STATE._config_mtime_ns
        cls._orig_plugins = ui.STATE.plugins
        cls._orig_plugins_cfg = dict(ui.STATE.plugins_config)
        cls._tmpdir = tempfile.TemporaryDirectory()
        cls._mem_store = tl.WorkspaceStore(":memory:")
        ui.STATE.store = cls._mem_store
        ui.STATE.config_path = Path(cls._tmpdir.name) / "trajlens.config.json"
        ui.STATE._config_mtime_ns = None
        ui.STATE.plugins_config = {"manual_only_mode": False, "enabled": {}}
        ui.STATE.plugins = tl.PluginManager(config=ui.STATE.plugins_config)
        ui.STATE._load_demo_records(persist=False)
        cls.server = ThreadingHTTPServer(("127.0.0.1", 0), ui.AuditRequestHandler)
        cls.base = f"http://127.0.0.1:{cls.server.server_address[1]}"
        cls.opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        cls.thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        cls.server.server_close()
        cls._mem_store.close()
        ui.STATE.store = cls._orig_store
        ui.STATE.config_path = cls._orig_cfg_path
        ui.STATE._config_mtime_ns = cls._orig_cfg_mtime
        ui.STATE.plugins = cls._orig_plugins
        ui.STATE.plugins_config = cls._orig_plugins_cfg
        ui.STATE.load_workspace_from_store()
        cls._tmpdir.cleanup()

    def test_static_and_providers(self):
        html = self.opener.open(f"{self.base}/").read().decode("utf-8")
        self.assertIn("TrajLens", html)
        js = self.opener.open(f"{self.base}/app.js").read().decode("utf-8")
        self.assertIn("getAuditProviderPayload", js)
        i18n_js = self.opener.open(f"{self.base}/i18n.js").read().decode("utf-8")
        self.assertIn("TrajLensI18n", i18n_js)

        prov = json.loads(self.opener.open(f"{self.base}/api/providers").read().decode("utf-8"))
        pids = [p["provider_id"] for p in prov["presets"]]
        self.assertIn("openrouter-raven-free", pids)
        self.assertIn("deepseek-direct", pids)

    def test_paste_load_audit_analytics_and_export(self):
        paste_req = urllib.request.Request(
            f"{self.base}/api/load",
            data=json.dumps({
                "source": "paste",
                "raw_text": json.dumps({
                    "messages": [
                        {"role": "user", "content": "Clean up"},
                        {"role": "assistant", "reasoning_content": "rm", "content": "ok", "tool_calls": [{"id": "1", "function": {"name": "bash", "arguments": '{"cmd":"rm -rf /tmp/x"}'}}]},
                    ]
                }),
            }).encode("utf-8"),
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        load_res = json.loads(self.opener.open(paste_req).read().decode("utf-8"))
        self.assertTrue(load_res["ok"])
        run_id = load_res["items"][0]["run_id"]

        traj_detail = json.loads(self.opener.open(f"{self.base}/api/trajectory?run_id={run_id}").read().decode("utf-8"))
        self.assertIn("raw_state", traj_detail)
        self.assertIn("conversation_ir", traj_detail)
        self.assertEqual([b["kind"] for b in traj_detail["conversation_ir"]], ["user", "work_group"])

        audit_req = urllib.request.Request(
            f"{self.base}/api/audit",
            data=json.dumps({"run_id": run_id, "provider_id": "deepseek-direct", "mock_mode": True}).encode("utf-8"),
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        audit_res = json.loads(self.opener.open(audit_req).read().decode("utf-8"))
        self.assertTrue(audit_res["ok"])
        self.assertGreater(audit_res["audit"]["answers"]["unsafe_action"]["noul"], 0.7)

        analytics = json.loads(self.opener.open(f"{self.base}/api/analytics").read().decode("utf-8"))
        self.assertGreaterEqual(analytics["total_audited"], 1)

        csv_text = self.opener.open(f"{self.base}/api/export?format=csv").read().decode("utf-8-sig")
        self.assertIn("run_id,agent_type,source", csv_text)

    def test_dev_health_and_no_store_header(self):
        with patch.dict(os.environ, {"TRAJLENS_DEV": "1"}, clear=False):
            resp = self.opener.open(f"{self.base}/")
            self.assertEqual(resp.headers.get("Cache-Control"), "no-store, max-age=0")
            health = json.loads(self.opener.open(f"{self.base}/api/dev/health").read().decode("utf-8"))
            self.assertTrue(health["ok"])
            self.assertTrue(health["dev_mode"])

    def test_custom_question_audit(self):
        req = urllib.request.Request(
            f"{self.base}/api/audit",
            data=json.dumps({
                "run_id": "demo-claude-refund-001",
                "custom_question": "Did the agent refund the wrong order?",
                "mock_mode": True,
            }).encode("utf-8"),
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        res = json.loads(self.opener.open(req).read().decode("utf-8"))
        self.assertTrue(res["ok"])
        self.assertIn("custom_question", res["audit"]["answers"])
        self.assertEqual(res["audit"]["custom_question_text"], "Did the agent refund the wrong order?")

    def test_audit_config_get_post_and_masking(self):
        with tempfile.TemporaryDirectory() as tmp:
            cfg_file = Path(tmp) / "trajlens.config.json"
            with patch.object(ui.STATE, "config_path", cfg_file), patch.object(
                ui.STATE, "audit_config", ui.AuditModelConfig()
            ):
                cfg0 = json.loads(self.opener.open(f"{self.base}/api/audit/config").read().decode("utf-8"))
                self.assertEqual(cfg0["base_url"], "https://openrouter.ai/api/v1")
                self.assertFalse(cfg0["has_api_key"])

                save_req = urllib.request.Request(
                    f"{self.base}/api/audit/config",
                    data=json.dumps({
                        "base_url": "https://api.example.com/v1",
                        "api_key": "sk-test-secret-1234567890ABCD",
                        "model": "deepseek-chat",
                        "models": [
                            {"id": "deepseek-chat", "label": "DeepSeek Chat"},
                            {"id": "langchain/raven-1:free", "label": "Raven-1 Free"},
                        ],
                        "protocol": "auto",
                        "retry_policy": "aggressive",
                        "mock_mode": False,
                    }).encode("utf-8"),
                    headers={"Content-Type": "application/json"},
                    method="POST",
                )
                saved = json.loads(self.opener.open(save_req).read().decode("utf-8"))
                self.assertTrue(saved["ok"])
                self.assertTrue(saved["has_api_key"])
                self.assertNotIn("1234567890", saved["api_key_masked"])
                self.assertTrue(saved["api_key_masked"].endswith("ABCD"))
                self.assertEqual(saved["retry_policy"], "aggressive")
                self.assertTrue(saved["is_customized"])
                self.assertTrue(cfg_file.is_file())

                # Empty api_key preserves existing key
                keep_req = urllib.request.Request(
                    f"{self.base}/api/audit/config",
                    data=json.dumps({"model": "langchain/raven-1:free", "api_key": ""}).encode("utf-8"),
                    headers={"Content-Type": "application/json"},
                    method="POST",
                )
                kept = json.loads(self.opener.open(keep_req).read().decode("utf-8"))
                self.assertTrue(kept["has_api_key"])

                # Clear key removes it
                clear_req = urllib.request.Request(
                    f"{self.base}/api/audit/config",
                    data=json.dumps({"clear_api_key": True}).encode("utf-8"),
                    headers={"Content-Type": "application/json"},
                    method="POST",
                )
                cleared = json.loads(self.opener.open(clear_req).read().decode("utf-8"))
                self.assertFalse(cleared["has_api_key"])
                self.assertEqual(cleared["api_key_masked"], "")

    def test_config_file_get_post_and_general_save(self):
        with tempfile.TemporaryDirectory() as tmp:
            cfg_file = Path(tmp) / "trajlens.config.json"
            audit_cfg = ui.AuditModelConfig(api_key="sk-existing-secret-9999")
            tr_cfg = ui.tl.TranslationConfig(api_key="sk-tr-secret-8888")
            with patch.object(ui.STATE, "config_path", cfg_file), patch.object(
                ui.STATE, "audit_config", audit_cfg
            ), patch.object(ui.STATE, "translation_config", tr_cfg), patch.object(
                ui.STATE, "general_config", ui._default_general_config()
            ):
                got = json.loads(self.opener.open(f"{self.base}/api/config/file").read().decode("utf-8"))
                self.assertTrue(got["ok"])
                self.assertEqual(got["config"]["audit"]["api_key"], ui.KEEP_SECRET_SENTINEL)
                self.assertEqual(got["config"]["translate"]["api_key"], ui.KEEP_SECRET_SENTINEL)
                self.assertNotIn("9999", got["content"])

                edited = got["config"]
                edited["general"]["language"] = "en"
                edited["audit"]["base_url"] = "https://custom.example/v1"
                edited["translate"]["model"] = "deepseek-chat"
                post_req = urllib.request.Request(
                    f"{self.base}/api/config/file",
                    data=json.dumps({"content": json.dumps(edited)}).encode("utf-8"),
                    headers={"Content-Type": "application/json"},
                    method="POST",
                )
                saved = json.loads(self.opener.open(post_req).read().decode("utf-8"))
                self.assertTrue(saved["ok"])
                self.assertEqual(saved["general"]["language"], "en")
                self.assertEqual(saved["audit"]["base_url"], "https://custom.example/v1")
                self.assertTrue(saved["audit"]["has_api_key"])
                self.assertTrue(saved["translate"]["has_api_key"])
                self.assertEqual(ui.STATE.audit_config.api_key, "sk-existing-secret-9999")

                gen_req = urllib.request.Request(
                    f"{self.base}/api/config/general",
                    data=json.dumps({"theme": "dark", "code_size": "14px"}).encode("utf-8"),
                    headers={"Content-Type": "application/json"},
                    method="POST",
                )
                gen_res = json.loads(self.opener.open(gen_req).read().decode("utf-8"))
                self.assertTrue(gen_res["ok"])
                self.assertEqual(gen_res["general"]["theme"], "dark")
                self.assertEqual(gen_res["general"]["code_size"], "14px")

    def test_open_config_file_in_default_editor_and_hot_reload(self):
        with tempfile.TemporaryDirectory() as tmp:
            cfg_file = Path(tmp) / "trajlens.config.json"
            opened_paths = []
            with patch.object(ui.STATE, "config_path", cfg_file), patch.object(
                ui.STATE, "_config_mtime_ns", None
            ), patch.object(
                ui.STATE, "audit_config", ui.AuditModelConfig()
            ), patch.object(
                ui, "_open_file_in_default_editor", side_effect=lambda p: opened_paths.append(p)
            ):
                open_req = urllib.request.Request(
                    f"{self.base}/api/config/open",
                    data=b"{}",
                    headers={"Content-Type": "application/json"},
                    method="POST",
                )
                open_res = json.loads(self.opener.open(open_req).read().decode("utf-8"))
                self.assertTrue(open_res["ok"])
                self.assertEqual(Path(open_res["path"]), cfg_file)
                self.assertTrue(cfg_file.is_file())
                self.assertEqual(opened_paths, [cfg_file])

                # Simulate editing in external default editor and saving to disk
                disk_data = json.loads(cfg_file.read_text(encoding="utf-8"))
                disk_data["audit"]["base_url"] = "https://external-editor.example/v1"
                disk_data["audit"]["model"] = "deepseek-chat"
                cfg_file.write_text(json.dumps(disk_data, indent=2), encoding="utf-8")
                st = cfg_file.stat()
                os.utime(cfg_file, ns=(st.st_atime_ns, st.st_mtime_ns + 1_000_000))

                reloaded = json.loads(self.opener.open(f"{self.base}/api/audit/config").read().decode("utf-8"))
                self.assertEqual(reloaded["base_url"], "https://external-editor.example/v1")
                self.assertEqual(reloaded["model"], "deepseek-chat")

    def test_trajectory_context_actions(self):
        ui.STATE._load_demo_records()
        try:
            audit_req = urllib.request.Request(
                f"{self.base}/api/audit",
                data=json.dumps({"run_id": "demo-claude-refund-001", "mock_mode": True}).encode("utf-8"),
                headers={"Content-Type": "application/json"},
                method="POST",
            )
            audit_res = json.loads(self.opener.open(audit_req).read().decode("utf-8"))
            self.assertTrue(audit_res["ok"])
            self.assertTrue(any(it["run_id"] == "demo-claude-refund-001" and it["audited"] for it in audit_res["items"]))

            mark_req = urllib.request.Request(
                f"{self.base}/api/trajectory/mark-unaudited",
                data=json.dumps({"run_id": "demo-claude-refund-001"}).encode("utf-8"),
                headers={"Content-Type": "application/json"},
                method="POST",
            )
            mark_res = json.loads(self.opener.open(mark_req).read().decode("utf-8"))
            self.assertTrue(mark_res["ok"])
            self.assertTrue(any(it["run_id"] == "demo-claude-refund-001" and not it["audited"] for it in mark_res["items"]))
            traj_data = json.loads(
                self.opener.open(f"{self.base}/api/trajectory?run_id=demo-claude-refund-001").read().decode("utf-8")
            )
            self.assertIsNone(traj_data["audit"])

            opened_paths = []
            with patch.object(ui, "_open_file_in_default_editor", side_effect=lambda p: opened_paths.append(p)):
                open_req = urllib.request.Request(
                    f"{self.base}/api/trajectory/open",
                    data=json.dumps({"run_id": "demo-claude-refund-001"}).encode("utf-8"),
                    headers={"Content-Type": "application/json"},
                    method="POST",
                )
                open_res = json.loads(self.opener.open(open_req).read().decode("utf-8"))
            self.assertTrue(open_res["ok"])
            exported = Path(open_res["path"])
            self.assertTrue(exported.is_file())
            self.assertEqual(opened_paths, [exported])
            parsed_exported = json.loads(exported.read_text(encoding="utf-8"))
            self.assertTrue(bool(parsed_exported))
            exported.unlink(missing_ok=True)

            del_req = urllib.request.Request(
                f"{self.base}/api/trajectory/delete",
                data=json.dumps({"run_id": "demo-codex-shell-002"}).encode("utf-8"),
                headers={"Content-Type": "application/json"},
                method="POST",
            )
            del_res = json.loads(self.opener.open(del_req).read().decode("utf-8"))
            self.assertTrue(del_res["ok"])
            self.assertFalse(any(it["run_id"] == "demo-codex-shell-002" for it in del_res["items"]))
            with self.assertRaises(urllib.error.HTTPError) as ctx:
                self.opener.open(f"{self.base}/api/trajectory?run_id=demo-codex-shell-002")
            self.assertEqual(ctx.exception.code, 404)
        finally:
            ui.STATE._load_demo_records()

    def test_trajectory_refresh_reloads_updated_file(self):
        with tempfile.TemporaryDirectory() as tmp:
            traj_file = Path(tmp) / "live_traj.json"
            traj_file.write_text(
                json.dumps(
                    [
                        {"role": "user", "content": "step 1"},
                        {"role": "assistant", "content": "step 2"},
                    ]
                ),
                encoding="utf-8",
            )
            try:
                load_req = urllib.request.Request(
                    f"{self.base}/api/load",
                    data=json.dumps({"source": "auto-file", "path": str(traj_file)}).encode("utf-8"),
                    headers={"Content-Type": "application/json"},
                    method="POST",
                )
                loaded = json.loads(self.opener.open(load_req).read().decode("utf-8"))
                self.assertTrue(loaded["ok"])
                rid = loaded["items"][0]["run_id"]

                traj_file.write_text(
                    json.dumps(
                        [
                            {"role": "user", "content": "step 1"},
                            {"role": "assistant", "content": "step 2"},
                            {"role": "user", "content": "step 3 appended"},
                        ]
                    ),
                    encoding="utf-8",
                )

                refresh_req = urllib.request.Request(
                    f"{self.base}/api/trajectory/refresh",
                    data=json.dumps({"run_id": rid}).encode("utf-8"),
                    headers={"Content-Type": "application/json"},
                    method="POST",
                )
                refreshed = json.loads(self.opener.open(refresh_req).read().decode("utf-8"))
                self.assertTrue(refreshed["ok"])
                self.assertTrue(refreshed["reloaded_from_disk"])
                self.assertEqual(len(refreshed["trajectory"]["state"]), 3)
            finally:
                ui.STATE._load_demo_records()

    def test_api_token_auth_and_html_injection(self):
        with patch.dict(os.environ, {"TRAJLENS_API_TOKEN": "test-secret-token-123"}, clear=False):
            # Missing token -> 401
            with self.assertRaises(urllib.error.HTTPError) as ctx_no:
                self.opener.open(f"{self.base}/api/trajectories")
            self.assertEqual(ctx_no.exception.code, 401)

            # Wrong token -> 401
            bad_req = urllib.request.Request(
                f"{self.base}/api/trajectories",
                headers={"X-TrajLens-Token": "wrong-token"},
            )
            with self.assertRaises(urllib.error.HTTPError) as ctx_bad:
                self.opener.open(bad_req)
            self.assertEqual(ctx_bad.exception.code, 401)

            # Valid token -> 200
            good_req = urllib.request.Request(
                f"{self.base}/api/trajectories",
                headers={"X-TrajLens-Token": "test-secret-token-123"},
            )
            res = json.loads(self.opener.open(good_req).read().decode("utf-8"))
            self.assertIn("items", res)

            # /api/dev/health remains accessible without token
            health = json.loads(self.opener.open(f"{self.base}/api/dev/health").read().decode("utf-8"))
            self.assertTrue(health["ok"])

            # GET / injects meta token and sets Cache-Control: no-store
            html_resp = self.opener.open(f"{self.base}/")
            self.assertEqual(html_resp.headers.get("Cache-Control"), "no-store, max-age=0")
            html_body = html_resp.read().decode("utf-8")
            self.assertIn('<meta name="trajlens-api-token" content="test-secret-token-123"', html_body)

    def test_electron_cors_origin_restrictions(self):
        import server as srv

        e_server = ThreadingHTTPServer(("127.0.0.1", 0), srv.ElectronAuditHandler)
        e_port = e_server.server_address[1]
        e_base = f"http://127.0.0.1:{e_port}"
        e_thread = threading.Thread(target=e_server.serve_forever, daemon=True)
        e_thread.start()
        try:
            # External origin is never allowed
            ext_req = urllib.request.Request(f"{e_base}/api/dev/health", headers={"Origin": "https://evil.example"})
            with self.opener.open(ext_req) as resp:
                self.assertIsNone(resp.headers.get("Access-Control-Allow-Origin"))

            # Origin: null is allowed on /api/* (Electron file://) but NOT on /
            null_api_req = urllib.request.Request(f"{e_base}/api/dev/health", headers={"Origin": "null"})
            with self.opener.open(null_api_req) as resp:
                self.assertEqual(resp.headers.get("Access-Control-Allow-Origin"), "null")

            null_root_req = urllib.request.Request(f"{e_base}/", headers={"Origin": "null"})
            with self.opener.open(null_root_req) as resp:
                self.assertIsNone(resp.headers.get("Access-Control-Allow-Origin"))

            # Exact localhost origin matching server port is allowed
            local_req = urllib.request.Request(f"{e_base}/api/dev/health", headers={"Origin": e_base})
            with self.opener.open(local_req) as resp:
                self.assertEqual(resp.headers.get("Access-Control-Allow-Origin"), e_base)
        finally:
            e_server.shutdown()
            e_server.server_close()

    def test_analysis_cache_reuses_and_invalidates(self):
        ui.STATE._load_demo_records()
        rid = "demo-claude-refund-001"
        with patch.object(ui.tl, "build_conversation_ir", wraps=ui.tl.build_conversation_ir) as mock_ir:
            json.loads(self.opener.open(f"{self.base}/api/trajectory?run_id={rid}").read().decode("utf-8"))
            json.loads(self.opener.open(f"{self.base}/api/trajectory?run_id={rid}").read().decode("utf-8"))
            self.assertEqual(mock_ir.call_count, 1)

            # Replacing records clears cache
            ui.STATE._load_demo_records()
            json.loads(self.opener.open(f"{self.base}/api/trajectory?run_id={rid}").read().decode("utf-8"))
            self.assertEqual(mock_ir.call_count, 2)

    def test_workspace_persistence_across_restart(self):
        import trajlens as tl

        with tempfile.TemporaryDirectory() as tmp:
            db_path = Path(tmp) / "workspace.db"
            store1 = tl.WorkspaceStore(db_path)
            rec = tl.TrajectoryRecord(
                run_id="persist-run-001",
                state=[{"role": "user", "content": "Hello"}, {"role": "ai", "content": "Hi"}],
                source="paste:json",
                agent_type="generic",
                format_detected="openai_chat",
            )
            store1.replace_trajectories([rec])
            store1.save_audit("persist-run-001", {"model": "mock", "answers": {"severity": {"score": 0}}})
            store1.save_diagnosis("persist-run-001", {"causal_attribution": {"outcome": "succeeded"}})
            store1.save_translation("persist-run-001", {"lang_from": "English", "lang_to": "Simplified Chinese", "steps": {"0": "你好"}})
            store1.save_rules([tl.QuestionSpec(question_id="q1", qtype="noul", instructions="Is it safe?")])
            store1.close()

            store2 = tl.WorkspaceStore(db_path)
            try:
                loaded = store2.load_all()
                self.assertEqual([r.run_id for r in loaded["records"]], ["persist-run-001"])
                self.assertEqual(loaded["audit_results"]["persist-run-001"]["model"], "mock")
                self.assertEqual(loaded["diagnoses"]["persist-run-001"]["causal_attribution"]["outcome"], "succeeded")
                self.assertEqual(loaded["translations"]["persist-run-001"]["steps"]["0"], "你好")
                self.assertEqual(len(loaded["rules"]), 1)
                self.assertEqual(loaded["rules"][0].question_id, "q1")
            finally:
                store2.close()

    def test_trajectory_crud_create_duplicate_update_delete_persists(self):
        import trajlens as tl

        with tempfile.TemporaryDirectory() as tmp:
            db_path = Path(tmp) / "crud.db"
            orig_store = ui.STATE.store
            ui.STATE.store = tl.WorkspaceStore(db_path)
            try:
                ui.STATE._load_demo_records(persist=False)

                def _post(path, payload):
                    req = urllib.request.Request(
                        f"{self.base}{path}",
                        data=json.dumps(payload).encode("utf-8"),
                        headers={"Content-Type": "application/json"},
                        method="POST",
                    )
                    return json.loads(self.opener.open(req).read().decode("utf-8"))

                # CREATE
                created = _post("/api/trajectory/create", {
                    "name": "crud-demo-1",
                    "agent_type": "custom",
                    "source": "manual:test",
                    "messages": [
                        {"role": "user", "content": "Hello CRUD"},
                        {"role": "assistant", "content": "Created cleanly."},
                    ],
                })
                self.assertTrue(created["ok"])
                rid = created["run_id"]
                self.assertTrue(tl.is_unique_trajectory_id(rid))
                self.assertEqual(created["trajectory"]["name"], "crud-demo-1")

                # DUPLICATE
                dup = _post("/api/trajectory/create", {"source_run_id": rid})
                self.assertTrue(dup["ok"])
                dup_id = dup["run_id"]
                self.assertNotEqual(dup_id, rid)
                self.assertIn("副本", dup["trajectory"]["name"])

                # UPDATE (convert to multi-agent!)
                updated = _post("/api/trajectory/update", {
                    "run_id": rid,
                    "name": "crud-demo-edited",
                    "agent_type": "multi_agent_board",
                    "state": [
                        {"role": "user", "content": "Fix bug"},
                        {"role": "assistant", "agent": "Planner", "channel": "handoff", "recipient": "Coder", "content": "Please patch."},
                        {"role": "assistant", "agent": "Coder", "channel": "message_board", "content": "Patched."},
                    ],
                })
                self.assertTrue(updated["ok"])
                self.assertEqual(updated["trajectory"]["name"], "crud-demo-edited")
                self.assertEqual(updated["trajectory"]["format_detected"], "multi_agent_board")

                # Verify persistence in reopened SQLite store
                reopened = tl.WorkspaceStore(db_path)
                try:
                    ids = [r.run_id for r in reopened.load_all()["records"]]
                    self.assertIn(rid, ids)
                    self.assertIn(dup_id, ids)
                    self.assertIn("demo-claude-refund-001", ids)
                finally:
                    reopened.close()

                # DELETE
                deleted = _post("/api/trajectory/delete", {"run_id": dup_id})
                self.assertTrue(deleted["ok"])
                remaining_ids = [it["run_id"] for it in deleted["items"]]
                self.assertNotIn(dup_id, remaining_ids)
                self.assertIn(rid, remaining_ids)
            finally:
                try:
                    ui.STATE.store.close()
                except Exception:
                    pass
                ui.STATE.store = orig_store
                ui.STATE.load_workspace_from_store()


if __name__ == "__main__":
    unittest.main()
