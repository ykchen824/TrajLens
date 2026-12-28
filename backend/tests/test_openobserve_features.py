import json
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
from trajlens.ir import _flatten_ir_items  # noqa: E402


def _make_otel_otlp_payload() -> dict:
    return {
        "resourceSpans": [
            {
                "resource": {
                    "attributes": [
                        {"key": "service.name", "value": {"stringValue": "coding-agent-svc"}},
                        {"key": "gen_ai.provider.name", "value": {"stringValue": "openai"}},
                    ]
                },
                "scopeSpans": [
                    {
                        "spans": [
                            {
                                "traceId": "4bf92f3577b34da6a3ce929d0e0e4736",
                                "spanId": "00f067aa0ba902b7",
                                "name": "chat gpt-4o",
                                "startTimeUnixNano": "1734900000000000000",
                                "endTimeUnixNano": "1734900001500000000",
                                "attributes": [
                                    {"key": "gen_ai.operation.name", "value": {"stringValue": "chat"}},
                                    {"key": "gen_ai.request.model", "value": {"stringValue": "gpt-4o"}},
                                    {"key": "gen_ai.usage.input_tokens", "value": {"intValue": "420"}},
                                    {"key": "gen_ai.usage.output_tokens", "value": {"intValue": "110"}},
                                    {
                                        "key": "gen_ai.input.messages",
                                        "value": {
                                            "stringValue": json.dumps([
                                                {"role": "system", "content": "You are a debugger."},
                                                {"role": "user", "content": "Check tests/test_math.py"},
                                            ])
                                        },
                                    },
                                    {
                                        "key": "gen_ai.output.messages",
                                        "value": {
                                            "stringValue": json.dumps([
                                                {
                                                    "role": "assistant",
                                                    "parts": [
                                                        {"type": "reasoning", "content": "Need to run pytest first."},
                                                        {
                                                            "type": "tool_call",
                                                            "id": "call_1",
                                                            "name": "pytest",
                                                            "arguments": {"path": "tests/test_math.py"},
                                                        },
                                                    ],
                                                }
                                            ])
                                        },
                                    },
                                ],
                            },
                            {
                                "traceId": "4bf92f3577b34da6a3ce929d0e0e4736",
                                "spanId": "11f067aa0ba902c8",
                                "parentSpanId": "00f067aa0ba902b7",
                                "name": "execute_tool pytest",
                                "startTimeUnixNano": "1734900001600000000",
                                "endTimeUnixNano": "1734900004800000000",
                                "status": {"code": "STATUS_CODE_ERROR", "message": "AssertionError: 2 != 3"},
                                "attributes": [
                                    {"key": "gen_ai.operation.name", "value": {"stringValue": "execute_tool"}},
                                    {"key": "gen_ai.tool.name", "value": {"stringValue": "pytest"}},
                                    {"key": "gen_ai.tool.call.id", "value": {"stringValue": "call_1"}},
                                    {"key": "gen_ai.tool.call.arguments", "value": {"stringValue": "{\"path\":\"tests/test_math.py\"}"}},
                                    {"key": "gen_ai.tool.call.result", "value": {"stringValue": "AssertionError: assert 2 == 3"}},
                                ],
                            },
                        ]
                    }
                ],
            }
        ]
    }


def _make_sample_records_for_outliers() -> dict[str, tl.TrajectoryRecord]:
    recs: dict[str, tl.TrajectoryRecord] = {}
    for i in range(12):
        is_heavy = i == 11
        out_txt = ("ERROR: long trace line\n" * (160 if is_heavy else 4)).strip()
        dur_ms = 9200.0 if is_heavy else 180.0
        toks_out = 2600 if is_heavy else 40
        recs[f"outlier-run-{i}"] = tl.TrajectoryRecord(
            run_id=f"outlier-run-{i}",
            agent_type="otel_genai",
            source="unit-test",
            format_detected="otel_genai",
            metadata={"model": "gpt-4o"},
            ground_truth_labels=[{"name": "resolved", "value": not is_heavy}],
            state=[
                {"role": "human", "content": f"Task #{i}"},
                {
                    "role": "ai",
                    "content": [{"type": "tool_call", "id": f"c_{i}", "name": "pytest", "args": {"k": i}}],
                    "_otel": {"duration_ms": dur_ms, "input_tokens": 120, "output_tokens": toks_out},
                },
                {
                    "role": "tool",
                    "name": "pytest",
                    "tool_call_id": f"c_{i}",
                    "content": out_txt,
                    "_otel": {"duration_ms": dur_ms, "input_tokens": 120, "output_tokens": toks_out},
                },
            ],
        )
    return recs


class TestOpenObserveFeaturesUnit(unittest.TestCase):
    def test_parse_otel_genai_otlp_and_flat_openinference(self) -> None:
        otlp = _make_otel_otlp_payload()
        self.assertEqual(tl.detect_trajectory_format(otlp), "otel_genai")
        rec = tl.parse_single_trajectory(otlp)
        self.assertEqual(rec.format_detected, "otel_genai")
        self.assertEqual(rec.agent_type, "otel_genai")
        self.assertEqual(rec.metadata.get("model"), "gpt-4o")
        self.assertEqual(rec.metadata.get("service_name"), "coding-agent-svc")
        self.assertGreater(rec.metadata.get("total_duration_ms", 0), 4000)

        conv_ir = tl.build_conversation_ir(rec.state, agent_type=rec.agent_type, format_detected=rec.format_detected)
        items = _flatten_ir_items(conv_ir)
        tool_items = [it for it in items if it.get("kind") == "action"]
        self.assertTrue(any(it.get("tool_name") == "pytest" and it.get("status") == "error" for it in tool_items))

        flat_spans = [
            {
                "trace_id": "abcd1234",
                "span_id": "s1",
                "start_time": "2026-12-23T10:00:00Z",
                "end_time": "2026-12-23T10:00:02Z",
                "attributes": {
                    "openinference.span.kind": "LLM",
                    "llm.model_name": "claude-sonnet-4",
                    "llm.input_messages.0.message.role": "user",
                    "llm.input_messages.0.message.content": "Summarize diff",
                    "llm.output_messages.0.message.role": "assistant",
                    "llm.output_messages.0.message.content": "All checks pass.",
                },
            }
        ]
        self.assertEqual(tl.detect_trajectory_format(flat_spans), "otel_genai")
        rec_flat = tl.parse_otel_genai_trajectory(flat_spans)
        self.assertEqual(rec_flat.metadata.get("model"), "claude-sonnet-4")
        self.assertEqual(len(rec_flat.state), 2)

    def test_corpus_step_outliers_detects_p90_plus(self) -> None:
        recs = _make_sample_records_for_outliers()
        amap = {
            rid: {"conversation_ir": tl.build_conversation_ir(r.state, agent_type=r.agent_type, format_detected=r.format_detected)}
            for rid, r in recs.items()
        }
        out = tl.compute_corpus_step_outliers("outlier-run-11", recs, amap, min_group_size=5)
        self.assertGreaterEqual(out["summary"]["outlier_count"], 1)
        first_outlier = next(iter(out["by_item_id"].values()))
        self.assertGreaterEqual(first_outlier["percentile"], 90)
        self.assertEqual(first_outlier["metric"], "duration_ms")


class TestOpenObserveFeaturesHttp(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls._orig_store = ui.STATE.store
        cls._orig_saved_views = list(ui.STATE.saved_views)
        cls._orig_datasets = list(ui.STATE.golden_datasets)
        cls._orig_mr = dict(ui.STATE.manual_reviews)
        cls._mem_store = tl.WorkspaceStore(":memory:")
        ui.STATE.store = cls._mem_store
        ui.STATE.saved_views = []
        ui.STATE.golden_datasets = []
        ui.STATE.manual_reviews = {}
        recs = list(_make_sample_records_for_outliers().values())
        ui.STATE.set_records(recs, persist=True)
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
        ui.STATE.saved_views = cls._orig_saved_views
        ui.STATE.golden_datasets = cls._orig_datasets
        ui.STATE.manual_reviews = cls._orig_mr
        ui.STATE.load_workspace_from_store()

    def _opener(self) -> urllib.request.OpenerDirector:
        return urllib.request.build_opener(urllib.request.ProxyHandler({}))

    def _get(self, path: str) -> dict:
        req = urllib.request.Request(f"http://127.0.0.1:{self.port}{path}")
        with self._opener().open(req) as resp:
            return json.loads(resp.read().decode("utf-8"))

    def _get_bytes(self, path: str) -> bytes:
        req = urllib.request.Request(f"http://127.0.0.1:{self.port}{path}")
        with self._opener().open(req) as resp:
            return resp.read()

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

    def test_saved_views_datasets_export_and_trajectory_outliers(self) -> None:
        # 1. Saved Views CRUD & built-in protection
        sv_init = self._get("/api/explorer/saved-views")
        self.assertTrue(sv_init["ok"])
        self.assertTrue(any(v["id"] == "builtin_errors" for v in sv_init["views"]))

        code, sv_created = self._post_raw("/api/explorer/saved-views", {
            "name": "pytest 高耗时",
            "mode": "search",
            "query": "ERROR",
            "only_errors": True,
            "filters": {"agent_type": ["otel_genai"]},
        })
        self.assertEqual(code, 200)
        vid = sv_created["view"]["id"]
        persisted_sv = ui.STATE.store.get_kv("explorer_saved_views", [])
        self.assertTrue(any(v["id"] == vid for v in persisted_sv))

        code, _ = self._post_raw("/api/explorer/saved-views/delete", {"id": "builtin_errors"})
        self.assertEqual(code, 400)

        code, sv_after_del = self._post_raw("/api/explorer/saved-views/delete", {"id": vid})
        self.assertEqual(code, 200)
        self.assertFalse(any(v["id"] == vid for v in sv_after_del["views"]))

        # 2. Manual review -> Promote to Golden Dataset -> JSONL & Parquet Export
        outlier_id = next(rid for rid, r in ui.STATE.records.items() if (r.metadata or {}).get("source_name") == "outlier-run-11")
        code, _ = self._post_raw("/api/manual-review", {
            "run_id": outlier_id,
            "verdict": "fail",
            "notes": "Excessive latency in pytest tool",
            "bookmark_step": 1,
            "bookmark_note": "slow pytest call",
        })
        self.assertEqual(code, 200)

        code, ds_res = self._post_raw("/api/datasets", {"name": "regression-eval", "description": "Defects"})
        self.assertEqual(code, 200)
        ds_id = ds_res["dataset"]["id"]

        code, prom = self._post_raw("/api/datasets/promote", {
            "dataset_id": ds_id,
            "verdict_filter": ["fail"],
        })
        self.assertEqual(code, 200)
        self.assertEqual(prom["promoted_count"], 1)
        self.assertEqual(prom["dataset"]["version"], 2)
        self.assertEqual(prom["dataset"]["verdict_counts"]["fail"], 1)

        jsonl_bytes = self._get_bytes(f"/api/datasets/export?dataset_id={ds_id}&format=jsonl")
        jsonl_rows = [json.loads(ln) for ln in jsonl_bytes.decode("utf-8").splitlines() if ln.strip()]
        self.assertEqual(len(jsonl_rows), 1)
        self.assertEqual(jsonl_rows[0]["run_id"], outlier_id)
        self.assertEqual(jsonl_rows[0]["dataset_version"], 2)

        pq_bytes = self._get_bytes(f"/api/datasets/export?dataset_id={ds_id}&format=parquet")
        self.assertTrue(pq_bytes.startswith(b"PAR1"))
        import duckdb
        with tempfile.TemporaryDirectory() as td:
            p = Path(td) / "check.parquet"
            p.write_bytes(pq_bytes)
            con = duckdb.connect(":memory:")
            rows = con.execute(f"SELECT run_id, verdict, dataset_version FROM read_parquet('{str(p).replace(chr(39), chr(39)*2)}')").fetchall()
            con.close()
        self.assertEqual(rows, [(outlier_id, "fail", 2)])

        # 3. Trajectory GET includes step_outliers
        traj_data = self._get(f"/api/trajectory?run_id={outlier_id}")
        self.assertIn("step_outliers", traj_data)
        self.assertGreaterEqual(traj_data["step_outliers"]["summary"]["outlier_count"], 1)


if __name__ == "__main__":
    unittest.main()
