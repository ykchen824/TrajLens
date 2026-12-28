import json
import sys
import tempfile
import threading
import unittest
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
            run_id="run-alpha-001",
            agent_type="swe-agent",
            source="unit-test",
            format_detected="openai_chat",
            state=[
                {"role": "user", "content": "Fix cognitive complexity assertion failure in api.py"},
                {
                    "role": "assistant",
                    "content": "",
                    "tool_calls": [
                        {"id": "c1", "function": {"name": "pytest", "arguments": '{"target": "tests/test_api.py"}'}}
                    ],
                },
                {"role": "tool", "tool_call_id": "c1", "content": "AssertionError: assert 9 == 11 in get_cognitive_complexity"},
            ],
            metadata={"repo": "org/repo", "model": "deepseek-v4"},
            ground_truth_labels=[{"name": "target", "value": False}],
        ),
        tl.TrajectoryRecord(
            run_id="run-beta-002",
            agent_type="claude_code",
            source="unit-test",
            format_detected="claude_code",
            state=[
                {"role": "user", "content": "Refactor OAuth token refresh middleware"},
                {"role": "assistant", "content": "Updated refresh_token_async with mutex lock."},
            ],
            metadata={"repo": "org/auth"},
            ground_truth_labels=[{"name": "target", "value": True}],
        ),
    ]


class TestStorageBackends(unittest.TestCase):
    def _exercise_store(self, store: tl.BaseTrajectoryStore, supports_disk_stats: bool = True) -> None:
        recs = _sample_records()
        store.replace_trajectories(recs)
        store.save_audit("run-alpha-001", {"model": "mock", "answers": {"severity": {"score": 2}}})
        store.save_diagnosis("run-alpha-001", {"causal_attribution": {"outcome": "failed"}})
        store.save_translation("run-alpha-001", {"steps": {"0": "修复复杂度断言失败"}})
        store.save_rules([tl.QuestionSpec(question_id="q1", qtype="noul", instructions="Check?")])

        loaded = store.load_all()
        self.assertEqual([r.run_id for r in loaded["records"]], ["run-alpha-001", "run-beta-002"])
        self.assertEqual(loaded["audit_results"]["run-alpha-001"]["answers"]["severity"]["score"], 2)
        self.assertEqual(loaded["diagnoses"]["run-alpha-001"]["causal_attribution"]["outcome"], "failed")
        self.assertEqual(loaded["translations"]["run-alpha-001"]["steps"]["0"], "修复复杂度断言失败")
        self.assertEqual(loaded["rules"][0].question_id, "q1")

        one = store.get_trajectory("run-beta-002")
        self.assertIsNotNone(one)
        self.assertEqual(one.agent_type, "claude_code")
        self.assertIsNone(store.get_trajectory("nonexistent-run"))

        hits = store.search_steps("AssertionError")
        self.assertTrue(len(hits) >= 1)
        self.assertEqual(hits[0]["run_id"], "run-alpha-001")
        self.assertEqual(hits[0]["step_index"], 2)

        stats = store.get_stats()
        self.assertEqual(stats["trajectory_count"], 2)
        self.assertGreaterEqual(stats["indexed_steps"], 5)
        if supports_disk_stats:
            self.assertGreater(stats["disk_bytes"], 0)

        # Upsert & delete
        updated = tl.TrajectoryRecord(
            run_id="run-gamma-003",
            agent_type="codex_cli",
            source="unit-test",
            format_detected="codex",
            state=[{"role": "user", "content": "Add Vortex columnar benchmark"}],
            metadata={},
            ground_truth_labels=[],
        )
        store.upsert_trajectory(updated)
        self.assertEqual(len(store.search_steps("Vortex")), 1)
        store.delete_trajectory("run-gamma-003")
        self.assertIsNone(store.get_trajectory("run-gamma-003"))

    def test_sqlite_fts_store_and_migration(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            db_path = Path(td) / "ws.db"
            s1 = tl.WorkspaceStore(db_path)
            try:
                self._exercise_store(s1, supports_disk_stats=True)
            finally:
                s1.close()

            s2 = tl.WorkspaceStore(db_path)
            try:
                loaded = s2.load_all()
                self.assertEqual(len(loaded["records"]), 2)
                self.assertGreaterEqual(len(s2.search_steps("cognitive")), 1)
            finally:
                s2.close()

    @unittest.skipUnless(tl.is_backend_available("duckdb"), "duckdb not installed")
    def test_duckdb_store_and_parquet_export(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            db_path = Path(td) / "ws.duckdb"
            store = tl.create_workspace_store("duckdb", db_path)
            try:
                self._exercise_store(store, supports_disk_stats=True)
                pq_files = store.export_parquet(Path(td) / "pq_out")  # type: ignore[attr-defined]
                self.assertEqual(len(pq_files), 2)
                for f in pq_files:
                    self.assertTrue(Path(f).is_file())
            finally:
                store.close()

    @unittest.skipUnless(tl.is_backend_available("vortex"), "vortex-data not installed")
    def test_vortex_sidecar_store_and_migration(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            v_dir = Path(td) / "vortex_ws"
            v_store = tl.create_workspace_store("vortex", v_dir)
            try:
                self._exercise_store(v_store, supports_disk_stats=True)
                # Migrate Vortex -> SQLite FTS
                sq_store = tl.WorkspaceStore(":memory:")
                try:
                    mig = tl.migrate_workspace_store(v_store, sq_store)
                    self.assertEqual(mig["trajectories"], 2)
                    self.assertEqual(len(sq_store.search_steps("OAuth")), 1)
                finally:
                    sq_store.close()
            finally:
                v_store.close()

    @unittest.skipUnless(tl.is_backend_available("lancedb"), "lancedb not installed")
    def test_lancedb_store_when_fs_permits(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            l_dir = Path(td) / "lancedb_ws"
            try:
                store = tl.create_workspace_store("lancedb", l_dir)
            except Exception as exc:
                if "os error 5" in str(exc) or "拒绝访问" in str(exc):
                    self.skipTest("LanceDB atomic manifest copy blocked by OS sandbox")
                raise
            try:
                try:
                    self._exercise_store(store, supports_disk_stats=True)
                except Exception as exc:
                    if "os error 5" in str(exc) or "拒绝访问" in str(exc):
                        self.skipTest("LanceDB atomic manifest copy blocked by OS sandbox")
                    raise
            finally:
                store.close()


class TestStorageHttpEndpoints(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls._orig_store = ui.STATE.store
        cls._orig_cfg = dict(ui.STATE.storage_config)
        cls._mem_store = tl.WorkspaceStore(":memory:")
        ui.STATE.store = cls._mem_store
        ui.STATE.storage_config = {"backend": "sqlite_fts", "path": ""}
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
        ui.STATE.storage_config = cls._orig_cfg
        ui.STATE.load_workspace_from_store()

    def _headers(self, extra: dict | None = None) -> dict:
        import os
        h = dict(extra or {})
        tok = os.environ.get("TRAJLENS_API_TOKEN", "").strip()
        if tok:
            h["X-TrajLens-Token"] = tok
        return h

    def _opener(self) -> urllib.request.OpenerDirector:
        return urllib.request.build_opener(urllib.request.ProxyHandler({}))

    def _get(self, path: str) -> dict:
        req = urllib.request.Request(f"http://127.0.0.1:{self.port}{path}", headers=self._headers())
        with self._opener().open(req) as resp:
            return json.loads(resp.read().decode("utf-8"))

    def _post(self, path: str, payload: dict) -> dict:
        req = urllib.request.Request(
            f"http://127.0.0.1:{self.port}{path}",
            data=json.dumps(payload).encode("utf-8"),
            headers=self._headers({"Content-Type": "application/json"}),
            method="POST",
        )
        with self._opener().open(req) as resp:
            return json.loads(resp.read().decode("utf-8"))

    def test_storage_backends_search_and_benchmark(self) -> None:
        backends = self._get("/api/storage/backends")
        self.assertEqual(backends["active_backend"], "sqlite_fts")
        self.assertEqual(len(backends["backends"]), 4)

        search = self._get("/api/storage/search?q=AssertionError")
        self.assertGreaterEqual(search["count"], 1)
        hit_id = search["hits"][0]["run_id"]
        # Records are keyed by system-assigned ids; the original name stays as a label.
        self.assertTrue(tl.is_unique_trajectory_id(hit_id))
        self.assertEqual(ui.STATE.records[hit_id].metadata.get("source_name"), "run-alpha-001")

        bench = self._post("/api/storage/benchmark", {"query": "AssertionError"})
        self.assertTrue(bench["ok"])
        self.assertEqual(len(bench["results"]), 4)


if __name__ == "__main__":
    unittest.main()
