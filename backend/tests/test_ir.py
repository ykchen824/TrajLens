import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from trajlens import build_conversation_ir, parse_single_trajectory  # noqa: E402


class TestConversationIR(unittest.TestCase):
    def test_swe_agent_react_groups_thoughts_commands_and_keeps_first_user(self):
        rec = parse_single_trajectory([
            {"role": "system", "system_prompt": "You are an autonomous programmer."},
            {"role": "user", "text": "Solve issue #336\n(Open file: n/a)\n(Current directory: /lexicon)\nbash-$"},
            {"role": "ai", "text": "DISCUSSION\nLet's open the file.\n```\nopen lexicon/providers/memset.py 10\n```"},
            {"role": "user", "text": "[File: /lexicon/lexicon/providers/memset.py (50 lines total)]\n(Open file: /lexicon/lexicon/providers/memset.py)\n(Current directory: /lexicon)\nbash-$"},
            {"role": "ai", "text": "DISCUSSION\nAll fixed.\n```\nsubmit\n```"},
            {"role": "user", "text": "Submitted.\n(Open file: n/a)\n(Current directory: /lexicon)\nbash-$"},
            {"role": "ai", "text": "I have fixed the bug in memset.py."},
        ])
        ir = build_conversation_ir(rec.state, agent_type=rec.agent_type, format_detected=rec.format_detected)
        kinds = [b["kind"] for b in ir]
        self.assertEqual(kinds, ["system", "user", "work_group", "reply"])
        wg = ir[2]
        self.assertEqual(wg["item_count"], 4)
        actions = [it for it in wg["items"] if it["kind"] == "action"]
        self.assertEqual(len(actions), 2)
        self.assertEqual(actions[0]["category"], "read")
        self.assertEqual(actions[0]["title"], "memset.py")
        self.assertTrue(actions[0]["has_output"])
        self.assertEqual(actions[0]["source_step_indices"], [2, 3])
        self.assertEqual(actions[1]["category"], "run")
        self.assertEqual(actions[1]["title"], "submit")
        self.assertIsNotNone(rec.raw_state)

    def test_openai_chat_plural_tool_call_ids_and_str_replace_editor(self):
        rec = parse_single_trajectory([
            {"role": "system", "content": "sys"},
            {"role": "user", "content": [{"type": "text", "text": "Fix filters.py"}], "message_type": "observation"},
            {
                "role": "ai",
                "content": [
                    {"type": "text", "text": "Let me view filters.py first."},
                    {"type": "tool_call", "id": "call_1", "name": "str_replace_editor", "args": {"command": "view", "path": "/testbed/src/jinja2/filters.py", "view_range": [10, 40]}},
                ],
            },
            {"role": "tool", "tool_call_ids": ["call_1"], "content": [{"type": "text", "text": "OBSERVATION: file contents"}]},
            {
                "role": "ai",
                "content": [
                    {"type": "tool_call", "id": "call_2", "name": "str_replace_editor", "args": {"command": "str_replace", "path": "/testbed/src/jinja2/filters.py", "old_str": "a", "new_str": "b\nc"}},
                ],
            },
            {"role": "tool", "tool_call_ids": ["call_2"], "content": [{"type": "text", "text": "Edited"}]},
        ])
        ir = build_conversation_ir(rec.state)
        self.assertEqual([b["kind"] for b in ir], ["system", "user", "work_group"])
        self.assertEqual(ir[1]["text"], "Fix filters.py")
        actions = [it for it in ir[2]["items"] if it["kind"] == "action"]
        self.assertEqual(len(actions), 2)
        self.assertEqual(actions[0]["category"], "read")
        self.assertEqual(actions[0]["subtitle"], "#L10-40")
        self.assertEqual(actions[0]["output_text"], "OBSERVATION: file contents")
        self.assertEqual(actions[1]["category"], "edit")
        self.assertEqual(actions[1]["diff"], {"added": 2, "removed": 1})

    def test_codex_atif_and_sharegpt_normalize_uniformly(self):
        codex = parse_single_trajectory({
            "input": [
                {"type": "message", "role": "user", "content": "Run tests"},
                {"type": "reasoning", "summary": [{"type": "summary_text", "text": "Run pytest"}]},
                {"type": "function_call", "call_id": "c1", "name": "shell_command", "arguments": '{"cmd": "pytest -q"}'},
                {"type": "function_call_output", "call_id": "c1", "output": "2 passed"},
                {"type": "message", "role": "assistant", "content": "All tests pass."},
            ]
        })
        ir_codex = build_conversation_ir(codex.state)
        self.assertEqual([b["kind"] for b in ir_codex], ["user", "work_group", "reply"])
        self.assertEqual(ir_codex[1]["items"][1]["category"], "run")
        self.assertEqual(ir_codex[1]["items"][1]["output_text"], "2 passed")

        atif = parse_single_trajectory({
            "steps": [
                {"step_id": 1, "source": "user", "message": "Hello"},
                {"step_id": 2, "source": "agent", "message": "Hi there!"},
            ]
        })
        ir_atif = build_conversation_ir(atif.state)
        self.assertEqual([b["kind"] for b in ir_atif], ["user", "reply"])

        sharegpt = parse_single_trajectory([
            {"from": "human", "value": "Explain this"},
            {"from": "gpt", "value": "Here is the explanation."},
        ])
        ir_sg = build_conversation_ir(sharegpt.state)
        self.assertEqual([b["kind"] for b in ir_sg], ["user", "reply"])


if __name__ == "__main__":
    unittest.main()
