"""Unified Conversation IR builder for rendering any agent trajectory in Antigravity style."""

from __future__ import annotations

import json
import re
from typing import Any

_ERROR_RE = re.compile(
    r"\[ERROR\]|Traceback \(most recent call last\):|\bError:\s|\b(PermissionError|FileNotFoundError|AssertionError|KeyError|ValueError)\b",
    re.IGNORECASE,
)
_SWE_OBS_BASH_RE = re.compile(r"\bbash-\$\s*$")
_SWE_FENCE_RE = re.compile(r"```(?:[a-zA-Z0-9_-]*)\n([\s\S]*?)```\s*$")
_SWE_KNOWN_CMD_RE = re.compile(
    r"^(open|goto|edit|create|search_file|search_dir|find_file|scroll_up|scroll_down|submit)$",
    re.IGNORECASE,
)

_CAT_TO_VERB = {
    "read": "analyzed",
    "search": "searched",
    "edit": "edited",
    "run": "ran",
    "web": "fetched",
    "tool": "called",
}


ROLE_SYNONYMS: dict[str, str] = {
    "system": "system",
    "system_message": "system",
    "error_message": "system",
    "checkpoint": "system",
    "sys": "system",
    "developer": "system",
    "instruction": "system",
    "instructions": "system",
    "system_prompt": "system",
    "user": "user",
    "user_input": "user",
    "human": "user",
    "human_message": "user",
    "user_message": "user",
    "prompter": "user",
    "customer": "user",
    "request": "user",
    "assistant": "assistant",
    "planner_response": "assistant",
    "ai": "assistant",
    "ai_message": "assistant",
    "assistant_message": "assistant",
    "agent": "assistant",
    "agent_message": "assistant",
    "model": "assistant",
    "gpt": "assistant",
    "bot": "assistant",
    "response": "assistant",
    "chatbot": "assistant",
    "function_call": "assistant",
    "custom_tool_call": "assistant",
    "tool": "tool",
    "tool_call_output": "tool",
    "tool_output": "tool",
    "tool_result": "tool",
    "tool_response": "tool",
    "function": "tool",
    "function_call_output": "tool",
    "custom_tool_call_output": "tool",
    "observation": "tool",
    "obs": "tool",
    "environment": "tool",
    "env": "tool",
    "ipython": "tool",
    "reasoning": "reasoning",
    "thought": "reasoning",
    "thinking": "reasoning",
    "think": "reasoning",
}


def normalize_role(raw_role: Any = None, step: dict[str, Any] | None = None) -> str:
    """Normalize heterogeneous role/author/type names into canonical role tokens."""
    val = raw_role
    if val is None and isinstance(step, dict):
        val = (
            step.get("role")
            or step.get("from")
            or step.get("author")
            or step.get("speaker")
            or step.get("source")
            or step.get("type")
        )
    key = re.sub(r"[\s-]+", "_", str(val or "").strip().lower())
    if not key:
        return "unknown"
    if key in ROLE_SYNONYMS:
        return ROLE_SYNONYMS[key]
    if any(tok in key for tok in ("tool", "function", "observation", "environment")):
        return "tool"
    if "system" in key or "developer" in key:
        return "system"
    if "human" in key or "user" in key:
        return "user"
    if any(tok in key for tok in ("assistant", "model", "agent", "gpt", "bot")):
        return "assistant"
    if "reason" in key or "think" in key or "thought" in key:
        return "reasoning"
    return "unknown"


def _is_error_text(txt: str, category: str = "", tool_name: str = "") -> bool:
    raw = str(txt or "")
    if not raw:
        return False
    stripped = re.sub(r"^\s*OBSERVATION:\s*", "", raw, flags=re.IGNORECASE).lstrip()
    if category == "read" and (
        stripped.startswith("[File:")
        or stripped.startswith("Here's the result of running `cat -n`")
    ):
        return False
    if str(tool_name or "").lower() == "submit" and (
        stripped.startswith("Thank you for your work")
        or stripped.startswith("Successfully submitted")
    ):
        return False
    if category == "edit" and stripped.startswith("The file ") and "has been edited" in stripped[:200]:
        return False
    return bool(_ERROR_RE.search(raw))


def extract_step_text(step: Any) -> str:
    """Extract readable plain text from any trajectory step dict or string."""
    if not isinstance(step, dict):
        return str(step if step is not None else "")
    content = step.get("content")
    if isinstance(content, str) and content:
        return content
    if isinstance(content, list):
        parts: list[str] = []
        for blk in content:
            if isinstance(blk, str) and blk:
                parts.append(blk)
            elif isinstance(blk, dict):
                for key in ("text", "reasoning", "content"):
                    val = blk.get(key)
                    if isinstance(val, str) and val:
                        parts.append(val)
                        break
        if parts:
            return "\n\n".join(parts)
    for key in ("output", "message", "text", "system_prompt"):
        val = step.get(key)
        if isinstance(val, str) and val:
            return val
        if key == "output" and isinstance(val, list):
            parts = []
            for blk in val:
                if isinstance(blk, str) and blk:
                    parts.append(blk)
                elif isinstance(blk, dict):
                    for bkey in ("text", "reasoning", "content"):
                        bval = blk.get(bkey)
                        if isinstance(bval, str) and bval:
                            parts.append(bval)
                            break
            if parts:
                return "\n".join(parts)
    return json.dumps(step, ensure_ascii=False, indent=2)


def _parse_tool_args(raw: Any) -> dict[str, Any]:
    if isinstance(raw, dict):
        return raw
    if isinstance(raw, str):
        try:
            parsed = json.loads(raw)
            return parsed if isinstance(parsed, dict) else {}
        except json.JSONDecodeError:
            return {}
    return {}


def _file_badge_from_path(file_path: str) -> tuple[str, str, str]:
    base = str(file_path or "").replace("\\", "/").split("/")[-1]
    dot = base.rfind(".")
    ext = base[dot + 1 :].lower() if dot >= 0 else ""
    if ext == "py":
        return "py", "py", base
    if ext in ("js", "mjs", "cjs"):
        return "js", "JS", base
    if ext in ("ts", "tsx"):
        return "ts", "TS", base
    if ext in ("json", "jsonl"):
        return "json", "{}", base
    if ext:
        return "", ext[:3], base
    return "tool", "fn", base


def classify_tool_action(
    name: str,
    args_obj: dict[str, Any],
    args_raw: str,
    out_text: str,
) -> dict[str, Any]:
    """Normalize heterogeneous tool names & arguments into canonical IR metadata."""
    lname = str(name or "tool").lower()
    a = args_obj if isinstance(args_obj, dict) else {}
    path_val = str(
        a.get("path")
        or a.get("file_path")
        or a.get("file")
        or a.get("target_file")
        or a.get("AbsolutePath")
        or a.get("TargetFile")
        or ""
    )
    cmd_val = str(a.get("command") or a.get("cmd") or a.get("CommandLine") or a.get("action") or "")
    url_val = str(a.get("url") or a.get("uri") or "")
    query_val = str(a.get("query") or a.get("pattern") or a.get("search_term") or "")

    sub_cmd = cmd_val.lower() if lname == "str_replace_editor" else ""
    is_sr_edit = lname == "str_replace_editor" and sub_cmd in ("str_replace", "insert", "create")
    is_sr_read = lname == "str_replace_editor" and sub_cmd == "view"

    is_edit = is_sr_edit or (
        not is_sr_read
        and bool(re.search(r"edit|write|patch|replace|create|modify|insert|delete|str_replace", lname))
    )
    is_search = not is_edit and not is_sr_read and bool(
        re.search(r"search|grep|ripgrep|find|glob|search_file|search_dir|find_file|find_by_name", lname)
    )
    is_web = not is_edit and not is_search and bool(
        re.search(r"web|fetch|browse|http|url|open_url|read_url", lname) or url_val
    )
    is_read = is_sr_read or (
        not is_edit
        and not is_search
        and not is_web
        and bool(re.search(r"read|view|open|list|cat|inspect|outline|goto|scroll", lname))
    )
    is_run = not (is_edit or is_search or is_web or is_read) and (
        bool(re.search(r"bash|shell|exec|command|terminal|run|pytest|submit", lname))
        or (bool(cmd_val) and not path_val)
    )

    if is_edit:
        category = "edit"
    elif is_search:
        category = "search"
    elif is_web:
        category = "web"
    elif is_read:
        category = "read"
    elif is_run:
        category = "run"
    else:
        category = "tool"

    verb = _CAT_TO_VERB[category]
    badge_cls, badge_txt, base_name = ("tool", "fn", "")
    title = str(name or "tool")
    subtitle = ""
    diff: dict[str, int] | None = None

    if path_val:
        badge_cls, badge_txt, base_name = _file_badge_from_path(path_val)
        title = base_name or path_val
        vr = a.get("view_range") if isinstance(a.get("view_range"), list) else None
        s_line = a.get("start_line") or a.get("StartLine") or a.get("line") or (vr[0] if vr and len(vr) >= 1 else None)
        e_line = a.get("end_line") or a.get("EndLine") or (vr[1] if vr and len(vr) >= 2 else None)
        if s_line and e_line and str(s_line) != str(e_line) and int(e_line) > 0:
            subtitle = f"#L{s_line}-{e_line}"
        elif s_line:
            subtitle = f"#L{s_line}"
        elif lname in ("scroll_up", "scroll_down"):
            subtitle = lname
    elif is_web and url_val:
        badge_cls, badge_txt = "ts", "web"
        title = url_val[:220]
    elif is_search and (query_val or cmd_val):
        badge_cls, badge_txt = "tool", "?"
        title = re.sub(r"\s+", " ", query_val or cmd_val).strip()[:220]
    elif is_run:
        badge_cls, badge_txt = "cmd", ">_"
        title = re.sub(r"\s+", " ", cmd_val or str(name or "command")).strip()[:220]
    elif lname == "goto" and a.get("line"):
        badge_cls, badge_txt = "tool", "->"
        title = f"goto #L{a['line']}"
    elif lname in ("scroll_up", "scroll_down"):
        badge_cls, badge_txt = "tool", "↕"
        title = lname
    else:
        kvs = [f"{k}={v if isinstance(v, str) else json.dumps(v, ensure_ascii=False)}" for k, v in list(a.items())[:2]]
        title = f"{name} · {' '.join(kvs)}" if kvs else str(name or "tool")

    if is_edit and path_val and re.fullmatch(r"\d+:\d+", path_val.strip()):
        s_p, e_p = path_val.strip().split(":", 1)
        badge_cls, badge_txt = "tool", "ed"
        title = f"#L{s_p}" if s_p == e_p else f"#L{s_p}-{e_p}"
        subtitle = ""

    if is_edit:
        old_str = str(a.get("old_str") or a.get("old_string") or a.get("Target") or "")
        new_str = str(a.get("new_str") or a.get("new_string") or a.get("Replacement") or a.get("file_text") or a.get("content") or "")
        add_n = len(new_str.splitlines()) if new_str else 0
        try:
            fallback_del = int(a.get("old_line_count") or 0)
        except (TypeError, ValueError):
            fallback_del = 0
        del_n = len(old_str.splitlines()) if old_str else fallback_del
        if add_n or del_n:
            diff = {"added": add_n, "removed": del_n}

    return {
        "category": category,
        "verb": verb,
        "badge": badge_cls,
        "badge_text": badge_txt,
        "title": title,
        "subtitle": subtitle,
        "file_path": path_val,
        "diff": diff,
        "status": "error" if _is_error_text(out_text, category=category, tool_name=name) else "ok",
    }


def _is_swe_agent_observation(step: dict[str, Any], idx: int) -> bool:
    if idx == 0:
        return False
    if normalize_role(None, step) != "user":
        return False
    txt = extract_step_text(step)
    if "(Open file:" in txt and "(Current directory:" in txt:
        return True
    return bool(_SWE_OBS_BASH_RE.search(txt.strip()))


def _extract_open_file(txt: str) -> str:
    m = re.search(r"\(Open file:\s*([^\r\n)]+)\)", txt or "")
    if m:
        fp = m.group(1).strip()
        if fp and fp.lower() != "n/a":
            return fp
    m2 = re.search(r"^\[File:\s*([^\s(\]]+)", txt or "", re.MULTILINE)
    if m2:
        fp2 = m2.group(1).strip()
        if fp2 and fp2.lower() != "n/a":
            return fp2
    return ""


def _parse_swe_agent_command_turn(text: str, next_is_obs: bool) -> dict[str, str] | None:
    m = _SWE_FENCE_RE.search(text or "")
    if not m:
        return None
    cmd = m.group(1).strip()
    if not cmd:
        return None
    first_word = cmd.split()[0].lower()
    has_discussion = bool(re.match(r"^\s*DISCUSSION\b", text or "", re.IGNORECASE))
    if not next_is_obs and not has_discussion and not _SWE_KNOWN_CMD_RE.match(first_word):
        return None
    discussion = re.sub(r"^DISCUSSION\s*", "", text[: m.start()], flags=re.IGNORECASE).strip()
    return {"discussion": discussion, "cmd": cmd, "first_word": first_word}


def _get_steps_with_prefix(state: Any) -> tuple[list[Any], list[Any]]:
    if isinstance(state, list):
        return [], state
    if isinstance(state, dict):
        for key in ("messages", "input", "steps"):
            if isinstance(state.get(key), list):
                return [key], state[key]
    return [], []


def _get_steps(state: Any) -> list[Any]:
    return _get_steps_with_prefix(state)[1]


def build_conversation_ir(
    state: Any,
    agent_type: str = "",
    format_detected: str = "",
) -> list[dict[str, Any]]:
    """Compile any normalized trajectory `state` into unified Antigravity-style Conversation IR."""
    prefix, steps = _get_steps_with_prefix(state)
    tool_outputs_by_id: dict[str, tuple[int, dict[str, Any]]] = {}
    for idx, step in enumerate(steps):
        if not isinstance(step, dict):
            continue
        if normalize_role(None, step) == "tool":
            cid = step.get("tool_call_id") or step.get("call_id")
            if cid:
                tool_outputs_by_id[str(cid)] = (idx, step)
            if isinstance(step.get("tool_call_ids"), list):
                for item_id in step["tool_call_ids"]:
                    if item_id:
                        tool_outputs_by_id[str(item_id)] = (idx, step)

    consumed: set[int] = set()
    ir_blocks: list[dict[str, Any]] = []
    work_items: list[dict[str, Any]] = []
    seen_user_prompt = False
    current_open_file = ""
    item_seq = 0
    group_seq = 0
    turn_index = 0

    def next_item_id() -> tuple[int, str]:
        nonlocal item_seq
        item_seq += 1
        return item_seq, f"T{item_seq:02d}"

    def flush_work_group() -> None:
        nonlocal work_items, group_seq
        if not work_items:
            return
        group_seq += 1
        cat_order = ("read", "search", "web", "run", "edit", "tool", "think")
        present = {item["category"] if item["kind"] == "action" else "think" for item in work_items}
        summary_cats = [c for c in cat_order if c in present]
        src_indices: list[int] = []
        seen_idx: set[int] = set()
        for item in work_items:
            for s_idx in item.get("source_step_indices", []):
                if s_idx not in seen_idx:
                    seen_idx.add(s_idx)
                    src_indices.append(s_idx)
        ir_blocks.append({
            "kind": "work_group",
            "group_id": f"G{group_seq:02d}",
            "item_ids": [item["item_id"] for item in work_items],
            "summary_categories": summary_cats,
            "item_count": len(work_items),
            "source_step_indices": src_indices,
            "items": work_items,
        })
        work_items = []

    def push_block(
        kind: str,
        idx: int,
        text: str,
        source_paths: list[list[Any]] | None = None,
        is_context: bool = False,
    ) -> None:
        seq, iid = next_item_id()
        blk: dict[str, Any] = {
            "kind": kind,
            "item_id": iid,
            "seq": seq,
            "turn_index": turn_index,
            "text": text,
            "primary_step_index": idx,
            "source_step_indices": [idx],
            "source_paths": source_paths if source_paths is not None else [[*prefix, idx]],
        }
        if is_context:
            blk["is_context"] = True
        ir_blocks.append(blk)

    def push_thought(
        idx: int,
        text: str,
        highlight_field: str = "",
        source_paths: list[list[Any]] | None = None,
    ) -> None:
        seq, iid = next_item_id()
        clean = str(text or "")
        plain = re.sub(r"[`*>#]+", "", clean)
        preview = re.sub(r"\s+", " ", plain).strip()[:220]
        work_items.append({
            "kind": "thought",
            "item_id": iid,
            "seq": seq,
            "turn_index": turn_index,
            "text": clean,
            "preview": preview,
            "highlight_field": highlight_field,
            "primary_step_index": idx,
            "source_step_indices": [idx],
            "source_paths": source_paths if source_paths is not None else [[*prefix, idx]],
        })

    def push_action(
        idx: int,
        paired_idx: int | None,
        name: str,
        args_obj: dict[str, Any],
        args_raw: str,
        out_text: str,
        source_paths: list[list[Any]] | None = None,
    ) -> None:
        seq, iid = next_item_id()
        meta = classify_tool_action(name, args_obj, args_raw, out_text)
        indices = [idx, paired_idx] if paired_idx is not None else [idx]
        default_paths = [[*prefix, idx]] + ([[*prefix, paired_idx]] if paired_idx is not None else [])
        work_items.append({
            "kind": "action",
            "item_id": iid,
            "seq": seq,
            "turn_index": turn_index,
            **meta,
            "tool_name": str(name or "tool"),
            "input_text": args_raw,
            "output_text": out_text,
            "has_output": paired_idx is not None,
            "output_step_index": paired_idx,
            "primary_step_index": idx,
            "source_step_indices": indices,
            "source_paths": source_paths if source_paths is not None else default_paths,
        })

    for idx, step in enumerate(steps):
        if idx in consumed:
            continue
        if not isinstance(step, dict):
            flush_work_group()
            push_block("reply", idx, str(step), [[*prefix, idx]])
            continue

        raw_role_label = str(
            step.get("role")
            or step.get("from")
            or step.get("author")
            or step.get("speaker")
            or step.get("source")
            or step.get("type")
            or "step"
        )
        canon_role = normalize_role(raw_role_label, step)

        if canon_role == "system":
            flush_work_group()
            txt = extract_step_text(step)
            push_block("system", idx, txt, [[*prefix, idx]], is_context="<system-reminder>" in txt)
            continue

        if canon_role == "user":
            if seen_user_prompt and (_is_swe_agent_observation(step, idx) or step.get("message_type") == "observation"):
                obs_txt = extract_step_text(step)
                found_fp = _extract_open_file(obs_txt)
                if found_fp:
                    current_open_file = found_fp
                first_line = obs_txt.splitlines()[0] if obs_txt else "observation"
                push_action(idx, None, "observation", {"command": first_line}, obs_txt, obs_txt, [[*prefix, idx]])
                continue
            txt = extract_step_text(step)
            stripped_txt = txt.lstrip()
            is_ctx = stripped_txt.startswith((
                "<system-reminder>",
                "<environment_context>",
                "<external_codex_apps_open_page>",
                "<permissions instructions>",
                "<INSTRUCTIONS>",
            ))
            if not is_ctx:
                seen_user_prompt = True
                turn_index += 1
            flush_work_group()
            push_block("user", idx, txt, [[*prefix, idx]], is_context=is_ctx)
            continue

        if step.get("type") == "reasoning" or canon_role == "reasoning":
            summary = step.get("summary")
            if isinstance(summary, list):
                sum_txt = "\n".join(str(s.get("text", "")) for s in summary if isinstance(s, dict))
                r_paths = [[*prefix, idx, "summary"], [*prefix, idx]]
            else:
                sum_txt = str(step.get("reasoning") or extract_step_text(step))
                r_paths = [[*prefix, idx, "reasoning"], [*prefix, idx]]
            if sum_txt.strip():
                push_thought(idx, sum_txt, "reasoning", r_paths)
            continue

        if step.get("type") in ("function_call", "custom_tool_call"):
            cid = str(step.get("call_id") or "")
            paired = tool_outputs_by_id.get(cid) if cid else None
            paired_idx = None
            out_raw = ""
            if paired is not None:
                paired_idx, paired_step = paired
                consumed.add(paired_idx)
                out_raw = extract_step_text(paired_step)
            args_raw = str(step.get("input") or "") if step.get("type") == "custom_tool_call" else str(step.get("arguments") or "")
            parsed_args = _parse_tool_args(args_raw)
            if not parsed_args and args_raw.strip():
                parsed_args = {"command": args_raw.strip().splitlines()[0][:200]}
            s_paths = [[*prefix, idx]] + ([[*prefix, paired_idx]] if paired_idx is not None else [])
            push_action(
                idx,
                paired_idx,
                str(step.get("name") or step.get("type")),
                parsed_args,
                args_raw,
                out_raw,
                s_paths,
            )
            continue

        if isinstance(step.get("reasoning_content"), str) and step["reasoning_content"].strip():
            push_thought(idx, step["reasoning_content"], "reasoning", [[*prefix, idx, "reasoning_content"]])

        content = step.get("content")
        if isinstance(content, list):
            has_tool_calls = any(isinstance(b, dict) and b.get("type") == "tool_call" for b in content) or bool(
                isinstance(step.get("tool_calls"), list) and step["tool_calls"]
            )
            reply_texts: list[str] = []
            reply_paths: list[list[Any]] = []
            for blk_i, blk in enumerate(content):
                if not isinstance(blk, dict):
                    if str(blk).strip():
                        reply_texts.append(str(blk))
                        reply_paths.append([*prefix, idx, "content", blk_i])
                    continue
                btype = blk.get("type")
                if btype == "reasoning":
                    push_thought(
                        idx,
                        str(blk.get("reasoning") or blk.get("text") or ""),
                        "reasoning",
                        [[*prefix, idx, "content", blk_i]],
                    )
                elif btype == "tool_call":
                    tid = str(blk.get("id") or "")
                    paired = tool_outputs_by_id.get(tid) if tid else None
                    paired_idx = None
                    out_txt = ""
                    if paired is not None:
                        paired_idx, paired_step = paired
                        consumed.add(paired_idx)
                        out_txt = extract_step_text(paired_step)
                    arg_obj = blk.get("args") if isinstance(blk.get("args"), dict) else {}
                    arg_str = json.dumps(arg_obj, ensure_ascii=False, indent=2)
                    s_paths = [[*prefix, idx, "content", blk_i]] + (
                        [[*prefix, paired_idx]] if paired_idx is not None else []
                    )
                    push_action(idx, paired_idx, str(blk.get("name") or "tool"), arg_obj, arg_str, out_txt, s_paths)
                else:
                    if isinstance(blk.get("text"), str):
                        txt = blk["text"]
                    else:
                        txt = json.dumps(blk, ensure_ascii=False, indent=2)
                    if txt.strip():
                        if has_tool_calls:
                            push_thought(idx, txt, "content", [[*prefix, idx, "content", blk_i]])
                        else:
                            reply_texts.append(txt)
                            reply_paths.append([*prefix, idx, "content", blk_i])
            if reply_texts:
                flush_work_group()
                push_block("reply", idx, "\n\n".join(reply_texts), reply_paths or [[*prefix, idx]])
            if not (isinstance(step.get("tool_calls"), list) and step["tool_calls"]):
                continue

        if isinstance(step.get("tool_calls"), list) and step["tool_calls"]:
            if isinstance(content, str) and content.strip():
                push_thought(idx, content, "content", [[*prefix, idx, "content"]])
            for tc_i, tc in enumerate(step["tool_calls"]):
                if not isinstance(tc, dict):
                    continue
                fn = tc.get("function") if isinstance(tc.get("function"), dict) else tc
                tid = str(tc.get("id") or "")
                paired = tool_outputs_by_id.get(tid) if tid else None
                paired_idx = None
                out_txt = ""
                if paired is not None:
                    paired_idx, paired_step = paired
                    consumed.add(paired_idx)
                    out_txt = extract_step_text(paired_step)
                raw_args = fn.get("arguments") if "arguments" in fn else tc.get("args")
                arg_str = raw_args if isinstance(raw_args, str) else json.dumps(raw_args or {}, ensure_ascii=False, indent=2)
                s_paths = [[*prefix, idx, "tool_calls", tc_i]] + (
                    [[*prefix, paired_idx]] if paired_idx is not None else []
                )
                push_action(
                    idx,
                    paired_idx,
                    str(fn.get("name") or tc.get("name") or "tool"),
                    _parse_tool_args(raw_args),
                    arg_str,
                    out_txt,
                    s_paths,
                )
            continue

        if canon_role == "tool":
            txt = extract_step_text(step)
            push_action(idx, None, str(step.get("name") or raw_role_label), {}, txt, txt, [[*prefix, idx]])
            continue

        txt = extract_step_text(step)
        next_step = steps[idx + 1] if idx + 1 < len(steps) and isinstance(steps[idx + 1], dict) else None
        next_is_obs = bool(next_step and _is_swe_agent_observation(next_step, idx + 1))
        swe_parsed = _parse_swe_agent_command_turn(txt, next_is_obs)
        if swe_parsed:
            if swe_parsed["discussion"]:
                push_thought(idx, swe_parsed["discussion"], "text", [[*prefix, idx]])
            paired_idx = None
            obs_text = ""
            if next_is_obs and next_step is not None:
                consumed.add(idx + 1)
                paired_idx = idx + 1
                obs_text = extract_step_text(next_step)
            cmd_first = swe_parsed["first_word"]
            cmd_lines = swe_parsed["cmd"].splitlines()
            first_rest = cmd_lines[0][len(cmd_first) :].strip() if cmd_lines else ""
            if cmd_first == "edit":
                m_rng = re.match(r"^(\d+):(\d+)$", first_rest)
                if m_rng:
                    s_ln, e_ln = int(m_rng.group(1)), int(m_rng.group(2))
                    body_lines = cmd_lines[1:]
                    if body_lines and body_lines[-1].strip() == "end_of_edit":
                        body_lines = body_lines[:-1]
                    arg_obj = {
                        "path": current_open_file or first_rest,
                        "start_line": s_ln,
                        "end_line": e_ln,
                        "new_str": "\n".join(body_lines),
                        "old_line_count": max(0, e_ln - s_ln + 1),
                        "command": swe_parsed["cmd"],
                    }
                else:
                    arg_obj = {"path": current_open_file or first_rest, "command": swe_parsed["cmd"]}
            elif cmd_first == "goto":
                ln = first_rest.split()[0] if first_rest else ""
                arg_obj = {"path": current_open_file, "line": ln, "command": swe_parsed["cmd"]}
            elif cmd_first in ("scroll_up", "scroll_down"):
                arg_obj = {"path": current_open_file, "command": swe_parsed["cmd"]}
            elif cmd_first in ("open", "create"):
                target_fp = first_rest.split()[0] if first_rest else ""
                if target_fp:
                    current_open_file = target_fp
                arg_obj = {"path": target_fp, "command": swe_parsed["cmd"]}
            else:
                arg_obj = {"command": swe_parsed["cmd"]}
            if obs_text:
                found_fp = _extract_open_file(obs_text)
                if found_fp:
                    current_open_file = found_fp
            s_paths = [[*prefix, idx]] + ([[*prefix, paired_idx]] if paired_idx is not None else [])
            push_action(idx, paired_idx, cmd_first, arg_obj, swe_parsed["cmd"], obs_text, s_paths)
            continue

        flush_work_group()
        clean_reply = re.sub(r"^\s*DISCUSSION\s*\n+", "", txt, flags=re.IGNORECASE)
        if clean_reply or not isinstance(step.get("reasoning_content"), str):
            push_block("reply", idx, clean_reply, [[*prefix, idx]])

    flush_work_group()
    return ir_blocks


def _flatten_ir_items(conversation_ir: list[dict[str, Any]]) -> list[dict[str, Any]]:
    flat: list[dict[str, Any]] = []
    for blk in conversation_ir:
        if not isinstance(blk, dict):
            continue
        if blk.get("kind") == "work_group":
            for item in blk.get("items") or []:
                if isinstance(item, dict):
                    flat.append(item)
        else:
            flat.append(blk)
    return flat


def build_trace_index(state: Any, conversation_ir: list[dict[str, Any]]) -> dict[str, Any]:
    """Build a bidirectional Conversation Item ID <-> Trajectory Step index."""
    _, raw_steps = _get_steps_with_prefix(state)
    items_out: list[dict[str, Any]] = []
    by_id: dict[str, dict[str, Any]] = {}
    step_to_item_ids: dict[str, list[str]] = {}

    for item in _flatten_ir_items(conversation_ir):
        iid = str(item.get("item_id") or "")
        if not iid:
            continue
        kind = str(item.get("kind") or "item")
        indices = [int(x) for x in (item.get("source_step_indices") or []) if isinstance(x, int)]
        primary = int(item.get("primary_step_index") if item.get("primary_step_index") is not None else (indices[0] if indices else 0))
        if kind == "action":
            label = str(item.get("title") or item.get("tool_name") or "tool")
        elif kind == "thought":
            label = str(item.get("preview") or "thought")[:80]
        else:
            label = re.sub(r"\s+", " ", str(item.get("text") or kind)).strip()[:80]

        desc = {
            "item_id": iid,
            "seq": int(item.get("seq") or 0),
            "kind": kind,
            "category": str(item.get("category") or kind),
            "turn_index": int(item.get("turn_index") or 0),
            "primary_step_index": primary,
            "output_step_index": item.get("output_step_index"),
            "source_step_indices": indices,
            "source_paths": list(item.get("source_paths") or []),
            "label": label,
            "status": str(item.get("status") or "ok"),
            "is_context": bool(item.get("is_context")),
        }
        items_out.append(desc)
        by_id[iid] = desc
        for s_idx in indices:
            key = str(s_idx)
            lst = step_to_item_ids.setdefault(key, [])
            if iid not in lst:
                lst.append(iid)

    steps_out: list[dict[str, Any]] = []
    for idx, st in enumerate(raw_steps):
        raw_r = str(st.get("role") or st.get("from") or st.get("source") or st.get("type") or "step") if isinstance(st, dict) else "step"
        canon_r = normalize_role(raw_r, st) if isinstance(st, dict) else "step"
        steps_out.append({
            "step_index": idx,
            "role": canon_r if canon_r != "unknown" else raw_r,
            "raw_role": raw_r,
            "item_ids": list(step_to_item_ids.get(str(idx), [])),
        })

    return {
        "items": items_out,
        "by_id": by_id,
        "step_to_item_ids": step_to_item_ids,
        "steps": steps_out,
    }


def _extract_step_index_from_path(path: list[Any]) -> int | None:
    if not isinstance(path, list):
        return None
    if len(path) >= 2 and path[0] in ("messages", "input", "steps") and isinstance(path[1], int):
        return path[1]
    for seg in path:
        if isinstance(seg, int):
            return seg
    return None


def resolve_item_id_for_path(
    trace_index: dict[str, Any],
    path: list[Any],
    quote: str = "",
) -> tuple[str | None, list[int]]:
    """Map a raw state JSON `path` back to its canonical Conversation `item_id` and `step_indices`."""
    items = trace_index.get("items") or []
    by_id = trace_index.get("by_id") or {}

    if isinstance(path, list) and path:
        best_id: str | None = None
        best_len = -1
        for desc in items:
            for sp in desc.get("source_paths") or []:
                if isinstance(sp, list) and sp and len(path) >= len(sp) and path[: len(sp)] == sp:
                    if len(sp) > best_len:
                        best_len = len(sp)
                        best_id = desc["item_id"]
        if best_id is not None:
            return best_id, list(by_id[best_id]["source_step_indices"])

    step_idx = _extract_step_index_from_path(path)
    if step_idx is None:
        return None, []

    cand_ids = list((trace_index.get("step_to_item_ids") or {}).get(str(step_idx), []))
    if not cand_ids:
        return None, [step_idx]
    if len(cand_ids) == 1:
        return cand_ids[0], list(by_id[cand_ids[0]]["source_step_indices"])

    path_strs = {str(seg).lower() for seg in (path or []) if isinstance(seg, str)}
    if path_strs & {"reasoning", "reasoning_content", "thinking", "summary"}:
        for cid in cand_ids:
            if by_id[cid]["kind"] == "thought":
                return cid, list(by_id[cid]["source_step_indices"])
    if path_strs & {"tool_call", "tool_calls", "args", "arguments", "input", "output"}:
        for cid in cand_ids:
            if by_id[cid]["kind"] == "action":
                return cid, list(by_id[cid]["source_step_indices"])

    q_low = (quote or "").strip().lower()
    if q_low:
        for cid in cand_ids:
            lbl = str(by_id[cid].get("label") or "").lower()
            if lbl and lbl in q_low:
                return cid, list(by_id[cid]["source_step_indices"])

    return cand_ids[0], list(by_id[cand_ids[0]]["source_step_indices"])
