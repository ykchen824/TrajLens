"""Unit tests for multi-agent trajectory parsing, analysis, and built-in plugin."""

from __future__ import annotations

import json
import sys
import unittest
from pathlib import Path

BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

import trajlens as tl
from trajlens.plugins import PluginContext, MultiAgentAnalysisPlugin


DEMO_PATH = BACKEND_DIR.parent / "data" / "multi_agent_eim_demo.jsonl"


class TestMultiAgentAnalysis(unittest.TestCase):
    def test_detect_and_parse_demo_board(self) -> None:
        self.assertTrue(DEMO_PATH.exists(), f"Missing demo file: {DEMO_PATH}")
        rec = tl.parse_single_trajectory(DEMO_PATH, redact=False)
        self.assertEqual(rec.format_detected, "multi_agent_board")
        self.assertIsInstance(rec.state, dict)
        msgs = rec.state.get("messages") or []
        self.assertGreaterEqual(len(msgs), 15)
        # Ensure tool_call assistant message retained agent attribution
        fermat_tool_msgs = [
            m for m in msgs
            if m.get("agent") == "Fermat" and m.get("channel") == "message_board"
        ]
        self.assertGreaterEqual(len(fermat_tool_msgs), 2)

    def test_analyze_multi_agent_extracts_structure_and_behaviors(self) -> None:
        obj = json.loads(DEMO_PATH.read_text(encoding="utf-8"))
        res = tl.analyze_multi_agent(obj["messages"], metadata=obj.get("metadata"))
        self.assertTrue(res["is_multi_agent"])
        names = {a["name"] for a in res["agents"]}
        self.assertTrue({"Coordinator", "Fermat", "Volta", "Hooke", "Bohr"}.issubset(names))
        self.assertGreaterEqual(res["handoff_count"], 2)
        self.assertGreaterEqual(res["artifact_count"], 3)
        self.assertGreaterEqual(res["mention_count"], 4)
        self.assertGreaterEqual(len(res["chapters"]), 3)

        beh_kinds = {b["kind"] for b in res["behaviors"]}
        self.assertIn("context_compaction", beh_kinds)
        self.assertIn("boundary_breach", beh_kinds)
        self.assertIn("goal_drift", beh_kinds)
        self.assertIn("coordination_loop", beh_kinds)
        self.assertIn("handoff_chain", beh_kinds)

    def test_builtin_multi_agent_plugin(self) -> None:
        rec = tl.parse_single_trajectory(DEMO_PATH, redact=False)
        plugin = MultiAgentAnalysisPlugin()
        self.assertEqual(plugin.manifest.id, "multi_agent_analysis")
        self.assertFalse(plugin.manifest.requires_ai)
        out = plugin.execute("analyze", PluginContext(record=rec, analysis={}), {})
        self.assertIn("multi_agent", out)
        self.assertTrue(out["multi_agent"]["is_multi_agent"])
        self.assertGreaterEqual(out["multi_agent"]["agent_count"], 4)

    def test_single_agent_is_not_flagged_as_multi_agent(self) -> None:
        msgs = [
            {"role": "user", "content": "Fix the bug in app.py"},
            {"role": "assistant", "content": "I fixed the null check."},
        ]
        res = tl.analyze_multi_agent(msgs)
        self.assertFalse(res["is_multi_agent"])
        self.assertEqual(res["agent_count"], 0)

    def test_import_autogen_swarm_langgraph(self) -> None:
        import import_service
        payload = {
            "run_id": "autogen-swarm-01",
            "messages": [
                {"role": "user", "content": "Implement a thread-safe LRU cache and add unit tests."},
                {
                    "role": "assistant",
                    "name": "Planner",
                    "content": "Breaking this down: @Coder will implement LRUCache, @Reviewer will verify concurrency safety.",
                    "tool_calls": [
                        {"id": "t1", "type": "function", "function": {"name": "transfer_to_Coder", "arguments": "{}"}}
                    ],
                },
                {"role": "tool", "tool_call_id": "t1", "name": "transfer_to_Coder", "content": "Transferred to Coder."},
                {
                    "role": "assistant",
                    "name": "Coder",
                    "content": "Implemented LRUCache with RLock in cache.py.",
                    "tool_calls": [
                        {"id": "t2", "type": "function", "function": {"name": "write_file", "arguments": json.dumps({"path": "cache.py", "content": "class LRUCache: pass"})}}
                    ],
                },
                {"role": "tool", "tool_call_id": "t2", "name": "write_file", "content": "Saved cache.py."},
                {"role": "assistant", "name": "Reviewer", "content": "@Coder lock acquisition looks clean; add a stress test for eviction under contention."},
            ],
        }
        res = import_service.parse_import_request({"mode": "paste", "text": json.dumps(payload)})
        self.assertEqual(len(res["trajectories"]), 1)
        traj = res["trajectories"][0]
        self.assertEqual(traj["format_detected"], "multi_agent_board")
        ma = tl.analyze_multi_agent(traj["state"], metadata=traj["metadata"])
        self.assertTrue(ma["is_multi_agent"])
        self.assertEqual({a["name"] for a in ma["agents"]}, {"Planner", "Coder", "Reviewer"})
        self.assertGreaterEqual(ma["handoff_count"], 1)
        self.assertGreaterEqual(ma["artifact_count"], 1)

    def test_import_roleless_speaker_array(self) -> None:
        import import_service
        arr = [
            {"speaker": "Architect", "message": "Let's design the RPC schema first."},
            {"speaker": "Tester", "message": "@Architect please include idempotency keys for retries."},
            {"speaker": "Architect", "message": "Good call, updated the schema with request_id."},
        ]
        res = import_service.parse_import_request({"mode": "paste", "text": json.dumps(arr)})
        self.assertEqual(len(res["trajectories"]), 1)
        traj = res["trajectories"][0]
        self.assertEqual(traj["format_detected"], "multi_agent_board")
        ma = tl.analyze_multi_agent(traj["state"], metadata=traj["metadata"])
        self.assertTrue(ma["is_multi_agent"])
        self.assertEqual({a["name"] for a in ma["agents"]}, {"Architect", "Tester"})

    def test_import_nested_subagents_container(self) -> None:
        import import_service
        nested = {
            "run_id": "nested-sub-01",
            "coordinator": [
                {"role": "user", "content": "Audit the kernel benchmark."},
                {"role": "assistant", "content": "Delegating profiling to @Fermat and review to @Volta.", "timestamp": "10:00:00"},
            ],
            "subagents": {
                "Fermat": [{"role": "assistant", "content": "Profiling occupancy at 72%.", "timestamp": "10:01:00"}],
                "Volta": [{"role": "assistant", "content": "@Fermat bank conflicts remain on stride 32.", "timestamp": "10:02:00"}],
            },
        }
        res = import_service.parse_import_request({"mode": "paste", "text": json.dumps(nested)})
        self.assertEqual(len(res["trajectories"]), 1)
        traj = res["trajectories"][0]
        self.assertEqual(traj["format_detected"], "multi_agent_board")
        ma = tl.analyze_multi_agent(traj["state"], metadata=traj["metadata"])
        self.assertTrue(ma["is_multi_agent"])
        self.assertTrue({"Coordinator", "Fermat", "Volta"}.issubset({a["name"] for a in ma["agents"]}))

    def test_import_camel_dialogue_custom_roles(self) -> None:
        import import_service
        obj = {
            "dialogue": [
                {"from": "ProductManager", "value": "We need a CLI export command."},
                {"from": "BackendEngineer", "value": "Added `export --csv` with streaming writer."},
                {"from": "QAEngineer", "value": "@BackendEngineer verified UTF-8 BOM handling on Windows."},
            ]
        }
        res = import_service.parse_import_request({"mode": "paste", "text": json.dumps(obj)})
        self.assertEqual(len(res["trajectories"]), 1)
        traj = res["trajectories"][0]
        self.assertEqual(traj["format_detected"], "multi_agent_board")
        ma = tl.analyze_multi_agent(traj["state"], metadata=traj["metadata"])
        self.assertTrue(ma["is_multi_agent"])
        self.assertEqual({a["name"] for a in ma["agents"]}, {"ProductManager", "BackendEngineer", "QAEngineer"})


class TestMultiAgentPersistence(unittest.TestCase):
    def setUp(self) -> None:
        import tempfile
        import threading
        import urllib.request
        from http.server import ThreadingHTTPServer
        import raven_audit_ui as ui

        self.ui = ui
        self._orig_store = ui.STATE.store
        self._orig_cfg_path = ui.STATE.config_path
        self._orig_cfg_mtime = ui.STATE._config_mtime_ns
        self._tmpdir = tempfile.TemporaryDirectory()
        self.db_path = Path(self._tmpdir.name) / "workspace.db"
        ui.STATE.store = tl.WorkspaceStore(self.db_path)
        ui.STATE.config_path = Path(self._tmpdir.name) / "trajlens.config.json"
        ui.STATE._config_mtime_ns = None
        ui.STATE.load_workspace_from_store()
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), ui.AuditRequestHandler)
        self.base = f"http://127.0.0.1:{self.server.server_address[1]}"
        self.opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    def tearDown(self) -> None:
        self.server.shutdown()
        self.server.server_close()
        try:
            self.ui.STATE.store.close()
        except Exception:
            pass
        self.ui.STATE.store = self._orig_store
        self.ui.STATE.config_path = self._orig_cfg_path
        self.ui.STATE._config_mtime_ns = self._orig_cfg_mtime
        self.ui.STATE.load_workspace_from_store()
        self._tmpdir.cleanup()

    def _post_json(self, path: str, payload: dict) -> dict:
        import urllib.request

        req = urllib.request.Request(
            f"{self.base}{path}",
            data=json.dumps(payload).encode("utf-8"),
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        return json.loads(self.opener.open(req).read().decode("utf-8"))

    def test_sample_multiagent_persists_across_store_reload_and_deduplicates(self) -> None:
        res1 = self._post_json("/api/import/sample-multiagent", {})
        self.assertTrue(res1.get("persisted"))
        self.assertEqual(res1["trajectories"][0]["run_id"], "demo-eim1-multi-agent-001")

        # Calling twice must not duplicate the demo trajectory.
        res2 = self._post_json("/api/import/sample-multiagent", {})
        self.assertTrue(res2.get("persisted"))
        self.assertEqual(res2["trajectories"][0]["run_id"], "demo-eim1-multi-agent-001")

        listing = json.loads(self.opener.open(f"{self.base}/api/trajectories").read().decode("utf-8"))
        ids = [it["run_id"] for it in listing["items"]]
        self.assertEqual(ids.count("demo-eim1-multi-agent-001"), 1)
        self.assertEqual(len(ids), 5)

        detail = json.loads(
            self.opener.open(f"{self.base}/api/trajectory?run_id=demo-eim1-multi-agent-001").read().decode("utf-8")
        )
        self.assertEqual(detail["format_detected"], "multi_agent_board")
        self.assertIsInstance(detail["state"], dict)
        self.assertGreaterEqual(len(detail["state"].get("messages") or []), 15)

        # Verify SQLite persistence across reopening store (simulates server restart).
        reopened = tl.WorkspaceStore(self.db_path)
        try:
            loaded = reopened.load_all()
            loaded_ids = [r.run_id for r in loaded["records"]]
            self.assertEqual(len(loaded_ids), 5)
            self.assertIn("demo-eim1-multi-agent-001", loaded_ids)
            self.assertIn("demo-claude-refund-001", loaded_ids)
        finally:
            reopened.close()

    def test_import_parse_persists_multiagent_to_workspace(self) -> None:
        payload = {
            "run_id": "autogen-persist-01",
            "messages": [
                {"role": "user", "content": "Review the caching layer."},
                {"role": "assistant", "name": "Planner", "content": "@Coder check TTL eviction."},
                {"role": "assistant", "name": "Coder", "content": "@Planner TTL bug fixed."},
            ],
        }
        res = self._post_json("/api/import/parse", {"mode": "paste", "text": json.dumps(payload)})
        self.assertTrue(res.get("persisted"))
        rid = res["trajectories"][0]["run_id"]
        self.assertTrue(tl.is_unique_trajectory_id(rid))

        listing = json.loads(self.opener.open(f"{self.base}/api/trajectories").read().decode("utf-8"))
        ids = [it["run_id"] for it in listing["items"]]
        self.assertIn(rid, ids)

        detail = json.loads(self.opener.open(f"{self.base}/api/trajectory?run_id={rid}").read().decode("utf-8"))
        self.assertEqual(detail["format_detected"], "multi_agent_board")
        self.assertGreaterEqual(len(detail["state"].get("messages") or []), 3)

    def test_swesmith_nested_subagent_trajectory_import_and_analysis(self) -> None:
        from trajlens.sources import _extract_record_from_row, detect_row_trajectory_columns

        row = {
            "traj_id": "owner__repo.1234.abc",
            "instance_id": "owner__repo.1234",
            "resolved": True,
            "patch": "diff --git a/app.py b/app.py\n--- a/app.py\n+++ b/app.py\n@@ -1 +1 @@\n-old\n+new\n",
            "original_messages": json.dumps([
                {"role": "system", "content": "sys"},
                {"role": "user", "content": "fix bug"},
                {"role": "assistant", "content": "done"},
            ]),
            "multi_agent_trajectory": json.dumps([
                {"role": "system", "content": "You are a helpful assistant.", "agent": "main", "message_type": "system_prompt"},
                {"role": "user", "content": [{"type": "text", "text": "Fix formatting bug in FactorInfo."}], "agent": "main", "message_type": "observation"},
                {
                    "role": "assistant",
                    "content": "Spawning sub-agent to locate the bug.",
                    "agent": "main",
                    "tool_calls": [{"function": {"name": "spawn", "arguments": {"instruction": "Locate FactorInfo bug"}}}],
                },
                {
                    "role": "tool",
                    "message_type": "observation",
                    "content": {
                        "summary": "Found bug in design_info.py line 84.",
                        "sub_agent_trajectory": [
                            {
                                "role": "assistant",
                                "agent": "sub-agent",
                                "thought": "Need to search for FactorInfo class.",
                                "content": "Searching repository.",
                                "tool_calls": [{"function": {"name": "bash", "arguments": {"command": "grep -rn FactorInfo ."}}}],
                            },
                            {
                                "role": "tool",
                                "agent": "sub-agent",
                                "content": "design_info.py:84",
                            },
                        ],
                    },
                },
                {
                    "role": "assistant",
                    "content": "Spawning sub-agent to patch the file.",
                    "agent": "main",
                    "tool_calls": [{"function": {"name": "spawn", "arguments": {"instruction": "Patch design_info.py"}}}],
                },
                {
                    "role": "tool",
                    "message_type": "observation",
                    "content": {
                        "summary": "Patched line 84 successfully.",
                        "sub_agent_trajectory": [
                            {
                                "role": "assistant",
                                "agent": "sub-agent",
                                "thought": "Replace * with %.",
                                "content": "Applying fix.",
                                "tool_calls": [{"function": {"name": "str_replace_editor", "arguments": {"command": "str_replace", "path": "design_info.py", "old_str": "a * b", "new_str": "a % b"}}}],
                            },
                            {
                                "role": "tool",
                                "agent": "sub-agent",
                                "content": "File edited.",
                            },
                        ],
                    },
                },
            ]),
        }
        cols = detect_row_trajectory_columns(row)
        self.assertEqual(cols[0], "multi_agent_trajectory")
        self.assertIn("original_messages", cols)

        rec = _extract_record_from_row(row, "swesmith#0", "hf-api:test", redact=False)
        self.assertEqual(rec.format_detected, "multi_agent_board")
        self.assertEqual(rec.metadata.get("trajectory_column"), "multi_agent_trajectory")
        self.assertIn("diff --git", rec.metadata.get("patch", ""))
        msgs = rec.state["messages"]
        # Thought preserved as reasoning block
        has_reasoning = any(
            isinstance(m.get("content"), list)
            and any(isinstance(b, dict) and b.get("type") == "reasoning" and "FactorInfo" in str(b.get("reasoning")) for b in m["content"])
            for m in msgs
        )
        self.assertTrue(has_reasoning)
        ma = tl.analyze_multi_agent(msgs, metadata=rec.metadata)
        self.assertTrue(ma["is_multi_agent"])
        names = {a["name"] for a in ma["agents"]}
        self.assertTrue({"Main", "Sub-agent #1", "Sub-agent #2"}.issubset(names))
        self.assertGreaterEqual(ma["handoff_count"], 2)
        self.assertTrue(any(a["title"] == "Final Patch (diff)" for a in ma["artifacts"]))

    def test_hf_url_normalization_and_error_diagnostics(self) -> None:
        from unittest.mock import patch
        from trajlens.sources import iter_hf_dataset, normalize_hf_dataset_id

        self.assertEqual(
            normalize_hf_dataset_id("https://huggingface.co/datasets/UdeM-Mila-Subagents/swesmith-multi-agent-trajectories"),
            "UdeM-Mila-Subagents/swesmith-multi-agent-trajectories",
        )
        self.assertEqual(
            normalize_hf_dataset_id("https://huggingface.co/datasets/owner/repo/tree/main"),
            "owner/repo",
        )
        fake_rows = {"rows": [{"row_idx": 0, "row": {"foo": "bar", "baz": 123}}]}
        with patch.dict(sys.modules, {"datasets": None}):
            with patch("trajlens.sources._get_json_with_retry", return_value=fake_rows):
                with self.assertRaises(ValueError) as ctx:
                    list(iter_hf_dataset("owner/empty-cols", config="default", split="train", limit=1))
        self.assertIn("foo", str(ctx.exception))
        self.assertIn("baz", str(ctx.exception))


if __name__ == "__main__":
    unittest.main()
