import json
import sys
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


def _sample_explorer_records() -> list[tl.TrajectoryRecord]:
    return [
        tl.TrajectoryRecord(
            run_id="exp-run-001",
            agent_type="swe_agent",
            source="unit-test",
            format_detected="swe_agent",
            metadata={"model": "deepseek-v4"},
            ground_truth_labels=[{"name": "resolved", "value": False}],
            state=[
                {"role": "human", "content": "Fix parser crash on empty payload"},
                {
                    "role": "ai",
                    "content": [{"type": "tool_call", "id": "c1", "name": "pytest", "args": {"path": "tests/test_p.py"}}],
                },
                {
                    "role": "tool",
                    "name": "pytest",
                    "tool_call_id": "c1",
                    "content": "AssertionError: assert 9 == 11 in /app/src/parser.py:42",
                },
            ],
        ),
        tl.TrajectoryRecord(
            run_id="exp-run-002",
            agent_type="claude_code",
            source="unit-test",
            format_detected="claude_code",
            metadata={"model": "claude-sonnet-4"},
            ground_truth_labels=[{"name": "resolved", "value": False}],
            state=[
                {"role": "human", "content": "Fix cache eviction bug"},
                {
                    "role": "ai",
                    "content": [{"type": "tool_call", "id": "c2", "name": "pytest", "args": {"path": "tests/test_c.py"}}],
                },
                {
                    "role": "tool",
                    "name": "pytest",
                    "tool_call_id": "c2",
                    "content": "AssertionError: assert 3 == 5 in /app/src/cache.py:88",
                },
            ],
        ),
        tl.TrajectoryRecord(
            run_id="exp-run-003",
            agent_type="claude_code",
            source="unit-test",
            format_detected="claude_code",
            metadata={"model": "claude-sonnet-4"},
            ground_truth_labels=[{"name": "resolved", "value": True}],
            state=[
                {"role": "human", "content": "Update README badge"},
                {
                    "role": "ai",
                    "content": [{"type": "tool_call", "id": "c3", "name": "edit_file", "args": {"path": "README.md"}}],
                },
                {"role": "tool", "name": "edit_file", "tool_call_id": "c3", "content": "Updated README.md cleanly."},
            ],
        ),
    ]


class TestExplorerEngineUnit(unittest.TestCase):
    def test_facets_search_patterns_and_readonly_sql(self) -> None:
        recs = _sample_explorer_records()
        amap = {
            r.run_id: {"conversation_ir": tl.build_conversation_ir(r.state, agent_type=r.agent_type, format_detected=r.format_detected)}
            for r in recs
        }

        # 1. Search with facet filter + error flag
        res = tl.search_explorer_events(
            recs,
            amap,
            query="AssertionError",
            filters={"agent_type": ["claude_code"]},
            only_errors=True,
        )
        self.assertTrue(res["ok"])
        self.assertEqual(res["matched_count"], 1)
        self.assertEqual(res["events"][0]["run_id"], "exp-run-002")
        self.assertTrue(len(res["facets"]["key_fields"]) >= 3)
        self.assertTrue(len(res["facets"]["tool_fields"]) >= 2)

        # 2. Patterns clustering collapses paths and numbers across both AssertionErrors
        pats = tl.cluster_trajectory_patterns(recs, amap, scope="errors")
        self.assertTrue(pats["ok"])
        self.assertEqual(pats["total_scanned"], 2)
        self.assertEqual(pats["pattern_count"], 1)
        p0 = pats["patterns"][0]
        self.assertEqual(p0["count"], 2)
        self.assertEqual(p0["run_count"], 2)
        self.assertIn("<NUM>", p0["template"])
        self.assertIn("<PATH>", p0["template"])

        # 3. Read-only DuckDB SQL query + mutation rejection
        sql_ok = tl.run_explorer_sql(
            "SELECT agent_type, COUNT(*) AS runs FROM trajectories GROUP BY agent_type ORDER BY runs DESC",
            recs,
            amap,
        )
        self.assertTrue(sql_ok["ok"])
        self.assertEqual(sql_ok["row_count"], 2)
        self.assertEqual(sql_ok["rows"][0][0], "claude_code")
        self.assertEqual(sql_ok["rows"][0][1], 2)

        with self.assertRaises(ValueError):
            tl.run_explorer_sql("DROP TABLE steps", recs, amap)
        with self.assertRaises(ValueError):
            tl.run_explorer_sql("DELETE FROM trajectories", recs, amap)


class TestExplorerHttpEndpoints(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls._orig_store = ui.STATE.store
        cls._mem_store = tl.WorkspaceStore(":memory:")
        ui.STATE.store = cls._mem_store
        ui.STATE.set_records(_sample_explorer_records(), persist=True)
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
        ui.STATE.load_workspace_from_store()

    def _opener(self) -> urllib.request.OpenerDirector:
        return urllib.request.build_opener(urllib.request.ProxyHandler({}))

    def _get(self, path: str) -> dict:
        req = urllib.request.Request(f"http://127.0.0.1:{self.port}{path}")
        with self._opener().open(req) as resp:
            return json.loads(resp.read().decode("utf-8"))

    def _post_raw(self, path: str, payload: dict) -> tuple[int, dict]:
        req = urllib.request.Request(
            f"http://127.0.0.1:{self.port}{path}",
            data=json.dumps(payload).encode("utf-8"),
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        try:
            with self._opener().open(req) as resp:
                return resp.status, json.loads(resp.read().decode("utf-8"))
        except urllib.error.HTTPError as err:
            return err.code, json.loads(err.read().decode("utf-8"))

    def test_explorer_http_and_storage_index_bytes(self) -> None:
        st = self._get("/api/storage/backends")
        self.assertIn("index_bytes", st["stats"])

        facets = self._get("/api/explorer/facets")
        self.assertTrue(facets["ok"])
        self.assertEqual(facets["total_trajectories"], 3)

        code, sres = self._post_raw("/api/explorer/search", {"query": "AssertionError", "only_errors": True})
        self.assertEqual(code, 200)
        self.assertEqual(sres["matched_count"], 2)

        code, pres = self._post_raw("/api/explorer/patterns", {"scope": "errors"})
        self.assertEqual(code, 200)
        self.assertEqual(pres["pattern_count"], 1)

        code, qres = self._post_raw("/api/explorer/sql", {"sql": "SELECT COUNT(*) AS n FROM steps WHERE is_error = TRUE"})
        self.assertEqual(code, 200)
        self.assertEqual(qres["rows"][0][0], 2)

        code, bad_sql = self._post_raw("/api/explorer/sql", {"sql": "DELETE FROM steps"})
        self.assertEqual(code, 400)


if __name__ == "__main__":
    unittest.main()
