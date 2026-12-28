import json
import os
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import trajlens as tl  # noqa: E402


class TestEventStreams(unittest.TestCase):
    def test_extract_json_events_strips_banners_and_timestamps(self):
        raw = "\n".join([
            "WARNING: something benign",
            "✓ CUDA available",
            '[2026-07-21T08:42:12Z] {"type":"system","subtype":"init","session_id":"s1","model":"m1"}',
            'not json at all',
            '{"type":"turn.started"}',
        ])
        evs = tl.extract_json_events(raw)
        self.assertEqual(len(evs), 2)
        self.assertEqual(evs[0]["model"], "m1")
        self.assertEqual(evs[1]["type"], "turn.started")

    def test_claude_stream_json_normalizes_tool_use_and_result(self):
        evs = [
            {"type": "system", "subtype": "init", "session_id": "s1", "model": "claude-opus", "cwd": "/work"},
            {"type": "user", "message": {"role": "user", "content": [{"type": "text", "text": "Inspect repo"}]}},
            {"type": "assistant", "message": {"role": "assistant", "model": "claude-opus", "content": [
                {"type": "text", "text": "Checking files."},
                {"type": "tool_use", "id": "tu_1", "name": "Bash", "input": {"command": "ls -la"}},
            ]}},
            {"type": "user", "message": {"role": "user", "content": [
                {"type": "tool_result", "tool_use_id": "tu_1", "content": "README.md", "is_error": False},
            ]}},
            {"type": "result", "subtype": "success", "duration_ms": 1200, "num_turns": 2, "total_cost_usd": 0.42},
        ]
        rec = tl.parse_agent_event_stream(evs)
        self.assertEqual(rec.format_detected, "agent_event_stream")
        self.assertEqual(rec.metadata.get("model"), "claude-opus")
        self.assertEqual(rec.metadata.get("duration_ms"), 1200)
        self.assertAlmostEqual(rec.metadata.get("cost_usd"), 0.42)
        self.assertEqual([m["role"] for m in rec.state], ["user", "assistant", "tool"])
        self.assertEqual(rec.state[2]["tool_call_id"], "tu_1")

    def test_codex_stream_coalesces_reasoning_and_tracks_usage(self):
        evs = [
            {"type": "thread.started", "thread_id": "th_1"},
            {"type": "turn.started"},
            {"type": "item.completed", "item": {"id": "i0", "type": "reasoning", "text": "Step A"}},
            {"type": "item.started", "item": {"id": "i1", "type": "command_execution", "command": "rg foo"}},
            {"type": "item.completed", "item": {"id": "i1", "type": "command_execution", "command": "rg foo", "aggregated_output": "rg: not found", "exit_code": 127}},
            {"type": "turn.completed", "usage": {"input_tokens": 1000, "cached_input_tokens": 800, "output_tokens": 50}},
        ]
        rec = tl.parse_agent_event_stream(evs)
        self.assertEqual(len(rec.state), 2)
        self.assertEqual(rec.state[0]["role"], "assistant")
        self.assertEqual(rec.state[0]["content"][0]["type"], "thinking")
        self.assertEqual(rec.state[0]["content"][1]["type"], "tool_call")
        self.assertTrue(rec.state[1]["content"].startswith("exit code 127"))
        self.assertEqual(rec.metadata["usage"]["input_tokens"], 1000)

    def test_cursor_delta_thinking_coalescing_and_tool_unwrap(self):
        evs = [
            {"type": "system", "subtype": "init", "session_id": "c1", "model": "Cursor Grok"},
            {"type": "thinking", "subtype": "delta", "text": "Let me "},
            {"type": "thinking", "subtype": "delta", "text": "check."},
            {"type": "thinking", "subtype": "completed"},
            {"type": "tool_call", "subtype": "completed", "call_id": "k1", "tool_call": {
                "globToolCall": {"args": {"globPattern": "*.py"}, "result": {"success": {"files": ["a.py"]}}}
            }},
        ]
        rec = tl.parse_agent_event_stream(evs)
        self.assertEqual(rec.state[0]["content"][0], {"type": "thinking", "thinking": "Let me check."})
        self.assertEqual(rec.state[0]["content"][1]["name"], "glob")
        self.assertIn("a.py", rec.state[1]["content"])

    def test_opencode_stream_and_sibling_metadata_enrichment(self):
        with tempfile.TemporaryDirectory() as td:
            run_dir = Path(td) / "opencode_demo_run" / "task_foo_123"
            run_dir.mkdir(parents=True)
            (run_dir / "metrics.json").write_text(json.dumps({"accuracy": 0.25, "stderr": 0.05}), encoding="utf-8")
            (run_dir / "time_taken.txt").write_text("01:23:45\n", encoding="utf-8")
            (run_dir / "contamination_judgement.txt").write_text("no contamination detected\n", encoding="utf-8")
            lines = [
                json.dumps({"type": "tool_use", "part": {"type": "tool", "callID": "oc1", "tool": "bash", "state": {"status": "completed", "input": {"command": "ls"}, "output": "ok"}}}),
                json.dumps({"type": "step_finish", "part": {"type": "step-finish", "cost": 0.03, "tokens": {"input": 500, "output": 20, "reasoning": 100}}}),
                json.dumps({"type": "text", "part": {"type": "text", "text": "Done!"}}),
            ]
            (run_dir / "solve_out.txt").write_text("\n".join(lines), encoding="utf-8")
            recs = list(tl.iter_local_corpus(Path(td), limit=10))
            self.assertEqual(len(recs), 1)
            r = recs[0]
            self.assertEqual(r.metadata["source_name"], "task_foo_123")
            self.assertEqual(r.metadata["dataset_source"], "opencode_demo_run")
            self.assertEqual(r.metadata["duration"], "01:23:45")
            self.assertEqual(r.metadata["metrics"]["accuracy"], 0.25)
            self.assertEqual(r.metadata["judgements"]["contamination"], "no contamination detected")
            self.assertEqual(r.metadata["usage"]["input_tokens"], 500)
            self.assertAlmostEqual(r.metadata["cost_usd"], 0.03)

    def test_real_posttrainbench_samples_parse_uniformly(self):
        sample_dir = os.environ.get("TRAJLENS_POSTTRAINBENCH_SAMPLES", "").strip()
        if not sample_dir:
            self.skipTest("Set TRAJLENS_POSTTRAINBENCH_SAMPLES to a directory with PostTrainBench samples")
        ptb_dir = Path(sample_dir).expanduser()
        recs = list(tl.iter_local_corpus(ptb_dir, limit=10))
        self.assertGreaterEqual(len(recs), 4)
        for r in recs:
            self.assertEqual(r.format_detected, "agent_event_stream")
            self.assertTrue(isinstance(r.state, list) and len(r.state) > 0)
            self.assertTrue(r.metadata.get("metrics"))
            self.assertTrue(r.metadata.get("duration"))


if __name__ == "__main__":
    unittest.main()
