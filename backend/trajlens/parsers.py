"""Multi-agent trajectory parsers, sanitization, redaction, and auto-detection."""

from __future__ import annotations

from collections import deque
import copy
import gzip
import json
import re
from pathlib import Path
from typing import Any, Callable, Iterator

_CUSTOM_PARSER_ADAPTERS: dict[str, tuple[Callable[[Any], int], Callable[..., TrajectoryRecord]]] = {}
_HARNESS_PARSERS_ENABLED: bool = True


def register_parser_adapter(
    name: str,
    detect_fn: Callable[[Any], int],
    parse_fn: Callable[..., TrajectoryRecord],
) -> None:
    """Register a pluggable trajectory format adapter (highest positive score wins)."""
    key = str(name or "").strip()
    if not key:
        raise ValueError("Parser adapter name must be non-empty")
    _CUSTOM_PARSER_ADAPTERS[key] = (detect_fn, parse_fn)


def unregister_parser_adapter(name: str) -> None:
    _CUSTOM_PARSER_ADAPTERS.pop(str(name or "").strip(), None)


def list_parser_adapters() -> list[str]:
    return sorted(_CUSTOM_PARSER_ADAPTERS.keys())


def set_harness_parsers_enabled(enabled: bool) -> None:
    global _HARNESS_PARSERS_ENABLED
    _HARNESS_PARSERS_ENABLED = bool(enabled)


def are_harness_parsers_enabled() -> bool:
    return _HARNESS_PARSERS_ENABLED

from .identity import allocate_unique_id, is_unique_trajectory_id, remember_source_name
from .ir import normalize_role
from .models import LEAKAGE_KEYS, SECRET_PATTERNS, TrajectoryRecord


def _resolve_run_id(explicit: str | None, source_name: str | None) -> str:
    """Every trajectory gets an opaque, system-assigned id; the original name is kept as a label."""
    if explicit and is_unique_trajectory_id(explicit):
        return str(explicit)
    return allocate_unique_id()

LANGCHAIN_TYPE_TO_ROLE = {
    "human": "user",
    "ai": "assistant",
    "system": "system",
    "tool": "tool",
    "function": "function",
}


def sanitize_state(obj: Any) -> Any:
    """Recursively strip benchmark ground-truth leakage fields."""
    if isinstance(obj, dict):
        return {k: sanitize_state(v) for k, v in obj.items() if k not in LEAKAGE_KEYS}
    if isinstance(obj, list):
        return [sanitize_state(item) for item in obj]
    return obj


def redact_secrets(obj: Any) -> Any:
    """Recursively mask API keys, tokens, emails, and local OS usernames."""
    if isinstance(obj, str):
        text = obj
        for pattern, repl in SECRET_PATTERNS:
            text = pattern.sub(repl, text)
        return text
    if isinstance(obj, dict):
        return {k: redact_secrets(v) for k, v in obj.items()}
    if isinstance(obj, list):
        return [redact_secrets(item) for item in obj]
    return obj


def _stringify_block_content(content: Any) -> str:
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        parts = []
        for item in content:
            if isinstance(item, dict) and isinstance(item.get("text"), str):
                parts.append(item["text"])
            else:
                parts.append(json.dumps(item, ensure_ascii=False))
        return "\n".join(parts)
    return json.dumps(content, ensure_ascii=False)


def _iter_jsonl_lines(file_path: Path) -> Iterator[dict[str, Any]]:
    opener = gzip.open if file_path.suffix.lower() == ".gz" else open
    with opener(file_path, "rt", encoding="utf-8", errors="replace") as f:
        for line in f:
            line = line.strip()
            if not line:
                continue
            try:
                obj = json.loads(line)
                if isinstance(obj, dict):
                    yield obj
            except json.JSONDecodeError:
                continue


def _parse_json_args(raw_args: Any) -> dict[str, Any]:
    if isinstance(raw_args, dict):
        return raw_args
    if isinstance(raw_args, str):
        try:
            parsed = json.loads(raw_args)
            if isinstance(parsed, dict):
                return parsed
            return {"value": parsed}
        except json.JSONDecodeError:
            return {"raw": raw_args}
    return {"raw": str(raw_args)}


def _normalize_message_list(messages: list[Any]) -> list[dict[str, Any]]:
    normalized: list[dict[str, Any]] = []
    for msg in messages:
        if not isinstance(msg, dict):
            continue
        item = copy.deepcopy(msg)
        # Preserve real-world multi-agent speaker identities (AutoGen/Swarm/LangGraph/CAMEL/ChatDev/ShareGPT)
        raw_role_str = str(item.get("role") or "").strip()
        raw_role_low = raw_role_str.lower()
        kw_sender = ""
        if isinstance(item.get("additional_kwargs"), dict):
            kw_sender = str(item["additional_kwargs"].get("sender") or "").strip()
        is_multi_ctx = len({
            str(m.get(k) or "").strip().lower()
            for m in messages if isinstance(m, dict)
            for k in ("role", "from", "agent", "agent_name", "sender", "author", "speaker", "actor", "name")
            if str(m.get(k) or "").strip()
            and str(m.get(k) or "").strip().lower() not in _MA_GENERIC_NAMES
            and (k != "name" or str(m.get("role") or "").lower() not in ("tool", "function", "observation"))
        }) >= 2
        if not item.get("agent"):
            for sp_k in ("agent_name", "sender", "author", "speaker", "actor", "from_agent", "source_agent", "subagent"):
                sv = str(item.get(sp_k) or "").strip()
                if sv and sv.lower() not in _MA_GENERIC_NAMES:
                    item["agent"] = sv
                    break
            else:
                if kw_sender and kw_sender.lower() not in _MA_GENERIC_NAMES:
                    item["agent"] = kw_sender
                elif is_multi_ctx and raw_role_str and raw_role_low not in _MA_GENERIC_NAMES and normalize_role(raw_role_str) == "unknown":
                    item["agent"] = raw_role_str
                    item["role"] = "assistant"
                elif item.get("from") and str(item.get("from")).strip().lower() not in _MA_GENERIC_NAMES and normalize_role(item.get("from")) == "unknown":
                    item["agent"] = str(item.get("from")).strip()
                    item["role"] = "assistant"
                elif raw_role_low != "tool" and item.get("name"):
                    nv = str(item.get("name")).strip()
                    if nv and nv.lower() not in _MA_GENERIC_NAMES:
                        item["agent"] = nv

        if not item.get("recipient"):
            for rk in ("to_agent", "receiver", "next_agent", "target_agent", "handoff_to", "to"):
                rv = str(item.get(rk) or "").strip()
                if rv and rv.lower() not in _MA_GENERIC_NAMES:
                    item["recipient"] = rv
                    break

        if "role" not in item:
            if "type" in item:
                lc_type = str(item.pop("type")).lower()
                mapped = LANGCHAIN_TYPE_TO_ROLE.get(lc_type) or normalize_role(lc_type)
                item["role"] = mapped if mapped != "unknown" else "user"
                if "data" in item and isinstance(item["data"], dict) and "content" not in item:
                    item["content"] = item["data"].get("content", "")
            else:
                for alt_k in ("from", "author", "speaker", "actor", "sender"):
                    if alt_k in item:
                        mapped = normalize_role(item.get(alt_k))
                        if mapped != "unknown":
                            item["role"] = mapped
                            break
                if "role" not in item and item.get("agent"):
                    item["role"] = "assistant"

        if item.get("content") is None:
            for ck in ("text", "message", "body", "value", "system_prompt"):
                if isinstance(item.get(ck), str) and item[ck]:
                    item["content"] = item[ck]
                    break

        # Convert DeepSeek / OpenAI / SWE-Smith reasoning_content / thought + tool_calls into structured blocks
        canon_role = normalize_role(None, item)
        if canon_role == "assistant" and (
            "reasoning_content" in item or "thought" in item or isinstance(item.get("tool_calls"), list)
        ):
            blocks: list[dict[str, Any]] = []
            rc = item.get("reasoning_content")
            if not (isinstance(rc, str) and rc):
                rc = item.get("thought")
            if isinstance(rc, str) and rc:
                blocks.append({"type": "reasoning", "reasoning": rc})
            content_val = item.get("content")
            if isinstance(content_val, str) and content_val:
                blocks.append({"type": "text", "text": content_val})
            elif isinstance(content_val, list):
                blocks.extend(content_val)
            for tc in item.get("tool_calls") or []:
                if not isinstance(tc, dict):
                    continue
                fn = tc.get("function") if isinstance(tc.get("function"), dict) else tc
                tname = str(fn.get("name") or tc.get("name") or "tool")
                targs = _parse_json_args(fn.get("arguments") or fn.get("args") or {})
                blocks.append({
                    "type": "tool_call",
                    "id": str(tc.get("id", "")),
                    "name": tname,
                    "args": targs,
                })
            rewritten: dict[str, Any] = {"role": "ai", "content": blocks}
            for ma_k in (
                "agent", "agent_name", "sender", "author", "speaker", "actor",
                "from_agent", "source_agent", "recipient", "to", "to_agent",
                "receiver", "next_agent", "target_agent", "handoff_to", "channel",
                "board", "message_channel", "timestamp", "ts", "created_at", "time",
                "artifact", "artifacts", "behavior", "behaviors", "behavior_tag",
                "standing_instruction", "reworded", "reply_to", "parent_agent",
                "subagent", "thread_id", "curated", "name", "mentions",
            ):
                if ma_k in item and item[ma_k] is not None:
                    rewritten[ma_k] = item[ma_k]
            normalized.append(rewritten)
            continue

        if item.get("role") == "ai" and "tool_calls" in item:
            item["role"] = "assistant"
        normalized.append(item)

    # OpenRouter Decisions API treats any conversation containing "human", "ai",
    # "unknown", or LangSmith content blocks ("reasoning", "tool_call") strictly
    # as LangSmith messages and rejects mixed "user"/"assistant" roles with HTTP 422.
    has_langsmith = any(
        str(m.get("role", "")).lower() in ("human", "ai", "unknown")
        or (
            isinstance(m.get("content"), list)
            and any(
                isinstance(b, dict) and b.get("type") in ("reasoning", "tool_call")
                for b in m["content"]
            )
        )
        for m in normalized
    )
    if has_langsmith:
        canon_to_langsmith = {
            "user": "human",
            "assistant": "ai",
            "system": "system",
            "tool": "tool",
            "reasoning": "ai",
        }
        for m in normalized:
            canon = normalize_role(None, m)
            m["role"] = canon_to_langsmith.get(canon, "unknown")
            if m.get("content") is None:
                m["content"] = ""

    return normalized


def _finalize_state(state: Any, redact: bool) -> Any:
    cleaned = sanitize_state(state)
    return redact_secrets(cleaned) if redact else cleaned


def _finalize_raw(raw: Any, redact: bool) -> Any:
    copied = copy.deepcopy(raw)
    return redact_secrets(copied) if redact else copied


_CLAUDE_CODE_LINE_TYPES = frozenset({
    "user",
    "assistant",
    "system",
    "queue-operation",
    "api-request-route",
    "api-request-shape",
    "api-request-blob",
    "api-request",
    "file-history-snapshot",
    "attachment",
    "progress",
    "summary",
    "last-prompt",
})


def _is_claude_code_line(obj: Any) -> bool:
    return (
        isinstance(obj, dict)
        and "sessionId" in obj
        and str(obj.get("type") or "") in _CLAUDE_CODE_LINE_TYPES
    )


def parse_claude_code_session(
    file_path: Path | list[dict[str, Any]],
    redact: bool = False,
    run_id: str | None = None,
    source: str | None = None,
) -> TrajectoryRecord:
    """
    Parse a Claude Code session transcript (`~/.claude/projects/<project>/<uuid>.jsonl`)
    into LangSmith trajectory format (preserving `reasoning` blocks and deduplicating by `uuid`).
    """
    messages: list[dict[str, Any]] = []
    seen_uuids: set[str] = set()
    tool_id_to_name: dict[str, str] = {}
    if isinstance(file_path, Path):
        entries = list(_iter_jsonl_lines(file_path))
        meta: dict[str, Any] = {"file": str(file_path)}
        default_src = f"claude_code:{file_path.name}"
        fallback_stem = file_path.stem
    else:
        entries = [e for e in file_path if isinstance(e, dict)]
        meta = {}
        default_src = "claude_code"
        fallback_stem = str(run_id or "claude-session")

    for entry in entries:
        uuid = entry.get("uuid")
        if uuid:
            if uuid in seen_uuids:
                continue
            seen_uuids.add(str(uuid))

        for k in ("sessionId", "cwd", "gitBranch", "version"):
            if k in entry and k not in meta:
                meta[k] = entry[k]

        ev_type = entry.get("type")
        msg_obj = entry.get("message") if isinstance(entry.get("message"), dict) else {}

        if ev_type == "system":
            sys_content = msg_obj.get("content") or entry.get("content")
            if isinstance(sys_content, str) and sys_content.strip():
                messages.append({"role": "system", "content": sys_content})

        elif ev_type == "assistant":
            if isinstance(msg_obj.get("model"), str) and msg_obj["model"].strip() and "model" not in meta:
                meta["model"] = msg_obj["model"].strip()
            raw_content = msg_obj.get("content", [])
            blocks: list[dict[str, Any]] = []
            if isinstance(raw_content, str):
                if raw_content.strip():
                    blocks.append({"type": "text", "text": raw_content})
            elif isinstance(raw_content, list):
                for blk in raw_content:
                    if not isinstance(blk, dict):
                        continue
                    btype = blk.get("type")
                    if btype == "text" and isinstance(blk.get("text"), str):
                        if blk["text"].strip():
                            blocks.append({"type": "text", "text": blk["text"]})
                    elif btype == "thinking":
                        thought = blk.get("thinking") or blk.get("text") or ""
                        if isinstance(thought, str) and thought:
                            blocks.append({"type": "reasoning", "reasoning": thought})
                    elif btype == "tool_use":
                        tid = str(blk.get("id", ""))
                        tname = str(blk.get("name", "unknown_tool"))
                        targs = blk.get("input", {})
                        if tid:
                            tool_id_to_name[tid] = tname
                        blocks.append({
                            "type": "tool_call",
                            "id": tid,
                            "name": tname,
                            "args": targs if isinstance(targs, dict) else {"raw": str(targs)},
                        })
            if blocks:
                messages.append({"role": "ai", "content": blocks})

        elif ev_type == "user":
            raw_content = msg_obj.get("content", "")
            if isinstance(raw_content, str):
                if raw_content:
                    messages.append({"role": "human", "content": raw_content})
            elif isinstance(raw_content, list):
                user_text_parts: list[str] = []
                for blk in raw_content:
                    if not isinstance(blk, dict):
                        continue
                    btype = blk.get("type")
                    if btype == "tool_result":
                        tid = str(blk.get("tool_use_id", ""))
                        res_content = _stringify_block_content(blk.get("content", ""))
                        if blk.get("is_error"):
                            res_content = f"[ERROR] {res_content}"
                        messages.append({
                            "role": "tool",
                            "name": tool_id_to_name.get(tid, "tool"),
                            "tool_call_id": tid,
                            "content": res_content,
                        })
                    elif btype == "text" and isinstance(blk.get("text"), str):
                        user_text_parts.append(blk["text"])
                if user_text_parts:
                    messages.append({"role": "human", "content": "\n".join(user_text_parts)})

        elif ev_type == "tool_result":
            tr = entry.get("toolUseResult") if isinstance(entry.get("toolUseResult"), dict) else entry
            tid = str(tr.get("tool_use_id", ""))
            res_content = _stringify_block_content(tr.get("content", ""))
            if tr.get("is_error"):
                res_content = f"[ERROR] {res_content}"
            messages.append({
                "role": "tool",
                "name": tool_id_to_name.get(tid, "tool"),
                "tool_call_id": tid,
                "content": res_content,
            })

    state = _finalize_state(messages, redact)
    label = str(meta.get("sessionId") or fallback_stem)
    rid = _resolve_run_id(run_id, label)
    remember_source_name(meta, label)
    return TrajectoryRecord(
        run_id=rid,
        state=state,
        raw_state=_finalize_raw(entries, redact),
        source=source or default_src,
        agent_type="claude_code",
        metadata=meta,
        format_detected="claude_code",
    )


_CODEBUDDY_LINE_TYPES = frozenset({
    "message",
    "function_call",
    "function_call_result",
    "reasoning",
    "session-meta",
    "ai-title",
    "context-usage",
    "turn-metrics",
    "model-usage",
})


def _is_codebuddy_line(obj: Any) -> bool:
    if not isinstance(obj, dict):
        return False
    ev_type = str(obj.get("type") or "")
    if ev_type in ("function_call_result", "session-meta", "ai-title", "context-usage", "turn-metrics", "model-usage"):
        return True
    if ev_type == "function_call" and ("callId" in obj or "arguments" in obj):
        return True
    if ev_type == "reasoning" and isinstance(obj.get("rawContent"), list):
        return True
    if ev_type == "message" and str(obj.get("role") or "") in ("user", "assistant"):
        content = obj.get("content")
        if isinstance(content, list):
            for blk in content[:6]:
                if isinstance(blk, dict) and str(blk.get("type") or "") in ("input_text", "output_text", "reasoning_text"):
                    return True
        if "sessionId" in obj:
            return True
    return False


def parse_codebuddy_cli_session(
    file_path: Path | list[dict[str, Any]],
    redact: bool = False,
    run_id: str | None = None,
    source: str | None = None,
) -> TrajectoryRecord:
    """
    Parse a CodeBuddy CLI session transcript (`~/.codebuddy/projects/<project>/<uuid>.jsonl`)
    into LangSmith trajectory format (message / reasoning / function_call / function_call_result records).
    """
    messages: list[dict[str, Any]] = []
    seen_ids: set[str] = set()
    tool_id_to_name: dict[str, str] = {}
    if isinstance(file_path, Path):
        entries = list(_iter_jsonl_lines(file_path))
        meta: dict[str, Any] = {"file": str(file_path)}
        default_src = f"codebuddy_cli:{file_path.name}"
        fallback_stem = file_path.stem
    else:
        entries = [e for e in file_path if isinstance(e, dict)]
        meta = {}
        default_src = "codebuddy_cli"
        fallback_stem = str(run_id or "codebuddy-session")

    pending_blocks: list[dict[str, Any]] = []
    pending_key: str | None = None
    latest_usage: dict[str, int] | None = None

    def _flush() -> None:
        nonlocal pending_blocks, pending_key
        if pending_blocks:
            messages.append({"role": "ai", "content": pending_blocks})
        pending_blocks = []
        pending_key = None

    def _step_key(entry: dict[str, Any]) -> str:
        pd = entry.get("providerData") if isinstance(entry.get("providerData"), dict) else {}
        mid = str(pd.get("messageId") or "").strip()
        if mid:
            return mid
        step = pd.get("stepSeq")
        return f"step:{step}" if step is not None else ""

    def _capture_usage(u: Any) -> None:
        nonlocal latest_usage
        if not isinstance(u, dict):
            return
        parsed: dict[str, int] = {}
        for k in ("input_tokens", "output_tokens", "total_tokens", "cache_read_input_tokens"):
            val = u.get(k)
            if isinstance(val, (int, float)) and not isinstance(val, bool):
                parsed[k] = int(val)
        if parsed:
            latest_usage = parsed

    for entry in entries:
        eid = entry.get("id")
        if eid:
            if str(eid) in seen_ids:
                continue
            seen_ids.add(str(eid))

        for k in ("sessionId", "cwd"):
            if k in entry and k not in meta:
                meta[k] = entry[k]

        ev_type = entry.get("type")
        pd = entry.get("providerData") if isinstance(entry.get("providerData"), dict) else {}
        if isinstance(pd.get("model"), str) and pd["model"].strip() and "model" not in meta:
            meta["model"] = pd["model"].strip()
        _capture_usage(pd.get("usage"))
        if isinstance(entry.get("message"), dict):
            _capture_usage(entry["message"].get("usage"))
        if ev_type == "ai-title" and isinstance(entry.get("aiTitle"), str) and entry["aiTitle"].strip():
            meta.setdefault("title", entry["aiTitle"].strip())
        if ev_type == "context-usage":
            ctx_tokens = entry.get("contextTokens")
            if isinstance(ctx_tokens, (int, float)) and not isinstance(ctx_tokens, bool):
                meta.setdefault("context_tokens", int(ctx_tokens))

        if ev_type == "message":
            role = str(entry.get("role") or "").strip().lower()
            raw_content = entry.get("content")
            texts: list[str] = []
            extra_blocks: list[dict[str, Any]] = []
            if isinstance(raw_content, str):
                if raw_content.strip():
                    texts.append(raw_content)
            elif isinstance(raw_content, list):
                for blk in raw_content:
                    if not isinstance(blk, dict):
                        continue
                    btype = blk.get("type")
                    if btype in ("input_text", "output_text", "text") and isinstance(blk.get("text"), str):
                        if blk["text"].strip():
                            texts.append(blk["text"])
                    elif btype in ("reasoning_text", "thinking"):
                        thought = blk.get("text") or blk.get("thinking") or ""
                        if isinstance(thought, str) and thought:
                            extra_blocks.append({"type": "reasoning", "reasoning": thought})
            if role == "user":
                _flush()
                if texts:
                    messages.append({"role": "human", "content": "\n".join(texts)})
            elif role == "assistant":
                key = _step_key(entry)
                if pending_blocks and key and pending_key and key != pending_key:
                    _flush()
                pending_key = key or pending_key
                pending_blocks.extend(extra_blocks)
                for t in texts:
                    pending_blocks.append({"type": "text", "text": t})
            elif role == "system":
                _flush()
                if texts:
                    messages.append({"role": "system", "content": "\n".join(texts)})

        elif ev_type == "reasoning":
            key = _step_key(entry)
            if pending_blocks and key and pending_key and key != pending_key:
                _flush()
            pending_key = key or pending_key
            thought_parts: list[str] = []
            raw_content = entry.get("rawContent")
            if isinstance(raw_content, list):
                for blk in raw_content:
                    if isinstance(blk, dict):
                        t = blk.get("text") or blk.get("thinking")
                        if isinstance(t, str) and t:
                            thought_parts.append(t)
            elif isinstance(raw_content, str) and raw_content:
                thought_parts.append(raw_content)
            if not thought_parts:
                c = entry.get("content")
                if isinstance(c, str) and c:
                    thought_parts.append(c)
                elif isinstance(c, list):
                    for blk in c:
                        if isinstance(blk, dict):
                            t = blk.get("text") or blk.get("thinking")
                            if isinstance(t, str) and t:
                                thought_parts.append(t)
            thought = "\n".join(p for p in thought_parts if p)
            if thought:
                pending_blocks.append({"type": "reasoning", "reasoning": thought})

        elif ev_type == "function_call":
            key = _step_key(entry)
            if pending_blocks and key and pending_key and key != pending_key:
                _flush()
            pending_key = key or pending_key
            tid = str(entry.get("callId") or "")
            tname = str(entry.get("name") or "unknown_tool")
            if tid:
                tool_id_to_name[tid] = tname
            pending_blocks.append({
                "type": "tool_call",
                "id": tid,
                "name": tname,
                "args": _parse_json_args(entry.get("arguments")),
            })

        elif ev_type == "function_call_result":
            _flush()
            tid = str(entry.get("callId") or "")
            out = entry.get("output")
            if isinstance(out, dict) and isinstance(out.get("text"), str):
                res_content = out["text"]
            else:
                res_content = _stringify_block_content(out if out is not None else "")
            status = str(entry.get("status") or "").strip().lower()
            if status and status != "completed":
                res_content = f"[ERROR] {res_content}"
            messages.append({
                "role": "tool",
                "name": str(entry.get("name") or tool_id_to_name.get(tid, "tool")),
                "tool_call_id": tid,
                "content": res_content,
            })

    _flush()
    if latest_usage:
        meta["usage"] = latest_usage

    state = _finalize_state(messages, redact)
    label = str(meta.get("sessionId") or fallback_stem)
    rid = _resolve_run_id(run_id, label)
    remember_source_name(meta, label)
    return TrajectoryRecord(
        run_id=rid,
        state=state,
        raw_state=_finalize_raw(entries, redact),
        source=source or default_src,
        agent_type="codebuddy_cli",
        metadata=meta,
        format_detected="codebuddy_cli",
    )


def parse_codex_cli_rollout(
    file_path: Path | list[dict[str, Any]],
    redact: bool = False,
    run_id: str | None = None,
    source: str | None = None,
) -> TrajectoryRecord:
    """
    Parse an OpenAI Codex CLI / Codex Desktop rollout file (`~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl`)
    into OpenAI Responses format (`{"input": [...]}`).
    """
    input_items: list[dict[str, Any]] = []
    if isinstance(file_path, Path):
        entries = list(_iter_jsonl_lines(file_path))
        meta: dict[str, Any] = {"file": str(file_path)}
        default_src = f"codex_cli:{file_path.name}"
        fallback_stem = file_path.stem
    else:
        entries = [e for e in file_path if isinstance(e, dict)]
        meta = {}
        default_src = "codex_cli"
        fallback_stem = str(run_id or "codex-session")

    latest_usage: dict[str, int] | None = None

    def _capture_usage(u: Any) -> None:
        nonlocal latest_usage
        if not isinstance(u, dict):
            return
        parsed: dict[str, int] = {}
        for k in ("input_tokens", "cached_input_tokens", "output_tokens", "reasoning_output_tokens"):
            val = u.get(k)
            if isinstance(val, (int, float)) and not isinstance(val, bool):
                parsed[k] = int(val)
        if parsed:
            latest_usage = parsed

    for entry in entries:
        ev_type = entry.get("type")
        payload = entry.get("payload") if isinstance(entry.get("payload"), dict) else {}

        if ev_type == "session_meta":
            for k in ("id", "cwd", "model_provider", "cli_version", "git", "model"):
                if k in payload:
                    meta[k] = payload[k]
            continue

        if ev_type == "turn_context" and isinstance(payload.get("model"), str) and payload["model"].strip():
            meta.setdefault("model", payload["model"].strip())
            continue

        if ev_type == "token_usage_record":
            _capture_usage(payload.get("thread_token_usage"))
            continue

        if ev_type == "response_item":
            if isinstance(payload.get("model"), str) and payload["model"].strip() and "model" not in meta:
                meta["model"] = payload["model"].strip()
            ptype = payload.get("type")
            if ptype in (
                "message",
                "reasoning",
                "function_call",
                "function_call_output",
                "custom_tool_call",
                "custom_tool_call_output",
            ):
                input_items.append(copy.deepcopy(payload))
            elif "role" in payload and "content" in payload:
                input_items.append({
                    "type": "message",
                    "role": payload["role"],
                    "content": payload["content"],
                })
        elif ev_type == "event_msg":
            ptype = payload.get("type")
            if ptype == "thread_settings_applied":
                ts = payload.get("thread_settings") if isinstance(payload.get("thread_settings"), dict) else {}
                if isinstance(ts.get("model"), str) and ts["model"].strip():
                    meta.setdefault("model", ts["model"].strip())
            elif ptype == "token_count":
                info = payload.get("info") if isinstance(payload.get("info"), dict) else {}
                _capture_usage(info.get("total_token_usage"))
            elif ptype == "user_message" and isinstance(payload.get("message"), str):
                input_items.append({"type": "message", "role": "user", "content": payload["message"]})
            elif ptype == "agent_message" and isinstance(payload.get("message"), str):
                input_items.append({"type": "message", "role": "assistant", "content": payload["message"]})
        elif ev_type in ("message", "reasoning", "function_call", "function_call_output", "custom_tool_call"):
            input_items.append(copy.deepcopy(entry))

    if latest_usage:
        meta["usage"] = latest_usage

    state = _finalize_state({"input": input_items}, redact)
    label = str(meta.get("id") or fallback_stem)
    rid = _resolve_run_id(run_id, label)
    remember_source_name(meta, label)
    return TrajectoryRecord(
        run_id=rid,
        state=state,
        raw_state=_finalize_raw(entries, redact),
        source=source or default_src,
        agent_type="codex_cli",
        metadata=meta,
        format_detected="codex_cli",
    )


_ANTIGRAVITY_EVENT_TYPES = frozenset({
    "USER_INPUT",
    "PLANNER_RESPONSE",
    "GENERIC",
    "SYSTEM_MESSAGE",
    "ERROR_MESSAGE",
    "CHECKPOINT",
})
_ANTIGRAVITY_SOURCES = frozenset({"USER_EXPLICIT", "MODEL", "SYSTEM"})
_AG_USER_REQ_RE = re.compile(r"<USER_REQUEST>([\s\S]*?)(?:</USER_REQUEST>|$)", re.IGNORECASE)
_AG_ADDITIONAL_META_RE = re.compile(r"<ADDITIONAL_METADATA>[\s\S]*?(?:</ADDITIONAL_METADATA>|$)", re.IGNORECASE)


def _is_antigravity_event(obj: Any) -> bool:
    if not isinstance(obj, dict):
        return False
    ev_type = str(obj.get("type") or "")
    if ev_type not in _ANTIGRAVITY_EVENT_TYPES:
        return False
    return "step_index" in obj or str(obj.get("source") or "") in _ANTIGRAVITY_SOURCES


def _is_antigravity_transcript(obj_or_lines: Any) -> bool:
    if isinstance(obj_or_lines, dict):
        if _is_antigravity_event(obj_or_lines):
            return True
        msgs = obj_or_lines.get("messages")
        if isinstance(msgs, list) and msgs:
            return _is_antigravity_transcript(msgs)
        return False
    if isinstance(obj_or_lines, list) and obj_or_lines:
        sample = [x for x in obj_or_lines[:20] if isinstance(x, dict)]
        if not sample:
            return False
        hits = sum(1 for x in sample if _is_antigravity_event(x))
        if hits >= 1 and hits * 2 >= len(sample):
            return True
        return any(
            str(x.get("type") or "") == "PLANNER_RESPONSE"
            and ("step_index" in x or str(x.get("source") or "") == "MODEL")
            for x in sample
        )
    return False


def _decode_antigravity_args(raw_args: Any) -> dict[str, Any]:
    if isinstance(raw_args, dict):
        decoded: dict[str, Any] = {}
        for k, v in raw_args.items():
            if isinstance(v, str):
                try:
                    decoded[k] = json.loads(v)
                except json.JSONDecodeError:
                    decoded[k] = v
            else:
                decoded[k] = v
        return decoded
    return _parse_json_args(raw_args)


def _clean_antigravity_user_text(raw_content: Any) -> str:
    raw = _stringify_block_content(raw_content)
    cleaned = _AG_ADDITIONAL_META_RE.sub("", raw).strip()
    m = _AG_USER_REQ_RE.search(cleaned)
    if m:
        extracted = m.group(1).strip()
        if extracted:
            return extracted
    return cleaned or raw.strip()


def parse_antigravity_transcript(
    path_or_events: Path | list[dict[str, Any]] | dict[str, Any],
    redact: bool = False,
    run_id: str | None = None,
    source: str | None = None,
    fallback_id: str = "antigravity-session",
) -> TrajectoryRecord:
    """Parse an Antigravity APP `transcript.jsonl` into LangSmith trajectory format."""
    meta: dict[str, Any] = {}
    default_src = "antigravity"
    label = str(run_id) if run_id else fallback_id

    if isinstance(path_or_events, Path):
        events = list(_iter_jsonl_lines(path_or_events))
        meta["file"] = str(path_or_events)
        default_src = f"antigravity:{path_or_events.name}"
        if (
            path_or_events.stem.lower() == "transcript"
            and path_or_events.parent.name.lower() == "logs"
            and path_or_events.parent.parent.name == ".system_generated"
        ):
            inferred = path_or_events.parent.parent.parent.name
        else:
            inferred = path_or_events.stem
        label = str(run_id or inferred)
    elif isinstance(path_or_events, dict) and isinstance(path_or_events.get("messages"), list):
        events = [e for e in path_or_events["messages"] if isinstance(e, dict)]
        if not run_id and path_or_events.get("name"):
            label = str(path_or_events["name"])
    elif isinstance(path_or_events, list):
        events = [e for e in path_or_events if isinstance(e, dict)]
    elif isinstance(path_or_events, dict):
        events = [path_or_events]
    else:
        events = []

    messages: list[dict[str, Any]] = []
    pending_calls: deque[tuple[str, str]] = deque()
    usage_totals = {
        "input_tokens": 0,
        "cached_input_tokens": 0,
        "output_tokens": 0,
    }
    has_usage = False

    def _add_usage_val(src_key: str, dst_key: str, ev_obj: dict[str, Any]) -> None:
        nonlocal has_usage
        val = ev_obj.get(src_key)
        if isinstance(val, (int, float)) and not isinstance(val, bool):
            usage_totals[dst_key] += int(val)
            has_usage = True

    for idx, ev in enumerate(events):
        ev_type = str(ev.get("type") or "").upper()
        step_idx = ev.get("step_index", idx)
        created_at = ev.get("created_at")

        def _attach_ts(msg: dict[str, Any]) -> dict[str, Any]:
            if isinstance(created_at, str) and created_at:
                msg["created_at"] = created_at
            return msg

        _add_usage_val("input_tokens", "input_tokens", ev)
        _add_usage_val("cache_read_tokens", "cached_input_tokens", ev)
        _add_usage_val("output_tokens", "output_tokens", ev)

        if ev_type == "USER_INPUT":
            pending_calls.clear()
            text = _clean_antigravity_user_text(ev.get("content", ""))
            if text:
                messages.append(_attach_ts({"role": "human", "content": text}))

        elif ev_type == "PLANNER_RESPONSE":
            model_val = ev.get("model")
            if isinstance(model_val, str) and model_val.strip():
                meta.setdefault("model", model_val.strip())
            thinking = str(ev.get("thinking") or "").strip()
            content_text = _stringify_block_content(ev.get("content", "")).strip() if ev.get("content") is not None else ""
            raw_tcs = ev.get("tool_calls") if isinstance(ev.get("tool_calls"), list) else []
            tc_blocks: list[dict[str, Any]] = []
            for tc_i, tc in enumerate(raw_tcs):
                if not isinstance(tc, dict):
                    continue
                fn = tc.get("function") if isinstance(tc.get("function"), dict) else tc
                tname = str(fn.get("name") or tc.get("name") or "tool")
                tid = str(tc.get("id") or f"ag_call_{step_idx}_{tc_i}")
                raw_args = fn.get("args") if "args" in fn else fn.get("arguments", {})
                targs = _decode_antigravity_args(raw_args)
                tc_blocks.append({
                    "type": "tool_call",
                    "id": tid,
                    "name": tname,
                    "args": targs,
                })
                pending_calls.append((tid, tname))

            # Split visible reply text from tool_call blocks so ir.py does not downgrade reply text into thought.
            if content_text and tc_blocks:
                reply_blocks: list[dict[str, Any]] = []
                if thinking:
                    reply_blocks.append({"type": "reasoning", "reasoning": thinking})
                reply_blocks.append({"type": "text", "text": content_text})
                messages.append(_attach_ts({"role": "ai", "content": reply_blocks}))
                messages.append(_attach_ts({"role": "ai", "content": tc_blocks}))
            elif tc_blocks:
                blocks: list[dict[str, Any]] = []
                if thinking:
                    blocks.append({"type": "reasoning", "reasoning": thinking})
                blocks.extend(tc_blocks)
                messages.append(_attach_ts({"role": "ai", "content": blocks}))
            elif thinking or content_text:
                blocks = []
                if thinking:
                    blocks.append({"type": "reasoning", "reasoning": thinking})
                if content_text:
                    blocks.append({"type": "text", "text": content_text})
                messages.append(_attach_ts({"role": "ai", "content": blocks}))
            elif ev.get("error"):
                messages.append(_attach_ts({"role": "system", "content": f"[ERROR] {ev['error']}"}))

        elif ev_type == "GENERIC":
            if pending_calls:
                tid, tname = pending_calls.popleft()
            else:
                tid, tname = f"ag_tool_{step_idx}", "tool"
            out_text = _stringify_block_content(ev.get("content", "")) if ev.get("content") is not None else ""
            err_val = ev.get("error")
            exit_code = ev.get("exit_code")
            if err_val:
                err_str = str(err_val)
                out_text = f"{out_text}\n[ERROR] {err_str}".strip() if out_text else f"[ERROR] {err_str}"
            elif isinstance(exit_code, int) and exit_code != 0 and not out_text.lstrip().startswith("[ERROR]"):
                out_text = f"[ERROR] (exit_code={exit_code})\n{out_text}".strip()
            tmsg: dict[str, Any] = {
                "role": "tool",
                "name": tname,
                "tool_call_id": tid,
                "content": out_text,
            }
            if isinstance(exit_code, int):
                tmsg["exit_code"] = exit_code
            messages.append(_attach_ts(tmsg))

        elif ev_type == "SYSTEM_MESSAGE":
            stxt = _stringify_block_content(ev.get("content", "")).strip()
            if stxt:
                messages.append(_attach_ts({"role": "system", "content": stxt}))

        elif ev_type == "CHECKPOINT":
            ctxt = _stringify_block_content(ev.get("content", "")).strip()
            if ctxt:
                messages.append(_attach_ts({"role": "system", "content": f"[Context Compaction Checkpoint]\n{ctxt}"}))

        elif ev_type == "ERROR_MESSAGE":
            etxt = str(ev.get("error") or ev.get("content") or "").strip()
            if etxt:
                messages.append(_attach_ts({"role": "system", "content": f"[ERROR] {etxt}"}))

    if has_usage:
        meta["usage"] = usage_totals

    remember_source_name(meta, str(label))
    return TrajectoryRecord(
        run_id=_resolve_run_id(run_id, label),
        state=_finalize_state(messages, redact),
        raw_state=_finalize_raw(events, redact),
        source=source or default_src,
        agent_type="antigravity",
        metadata=meta,
        format_detected="antigravity",
    )


def parse_deepseek_trajectory(
    raw_or_path: Any,
    redact: bool = False,
    run_id: str | None = None,
    source: str | None = None,
) -> TrajectoryRecord:
    """
    Parse DeepSeek agent / DeepSeek-R1 trajectories from:
    - OpenAI-compatible message lists containing `reasoning_content` + `tool_calls`
    - JSONL logs of API responses (`{"choices": [{"message": ...}]}`) or turn objects
    - DeepSeek chat/web export shapes (`fragments` or `mapping`)
    """
    src_name = source or "deepseek"
    raw = raw_or_path
    source_name = str(run_id) if run_id else None
    if isinstance(raw_or_path, Path):
        src_name = source or f"deepseek:{raw_or_path.name}"
        source_name = source_name or raw_or_path.stem
        if raw_or_path.name.lower().endswith((".jsonl", ".jsonl.gz")):
            raw = list(_iter_jsonl_lines(raw_or_path))
        else:
            raw = json.loads(raw_or_path.read_text(encoding="utf-8"))

    messages: list[dict[str, Any]] = []
    if isinstance(raw, dict):
        if isinstance(raw.get("messages"), list):
            messages = _normalize_message_list(raw["messages"])
        elif isinstance(raw.get("choices"), list) and raw["choices"]:
            msg = raw["choices"][0].get("message", {})
            if isinstance(msg, dict):
                messages = _normalize_message_list([msg])
        elif isinstance(raw.get("fragments"), list):
            for frag in raw["fragments"]:
                if not isinstance(frag, dict):
                    continue
                ftype = str(frag.get("type", "")).upper()
                fcontent = str(frag.get("content", ""))
                if ftype == "REQUEST":
                    messages.append({"role": "human", "content": fcontent})
                elif ftype == "THINK":
                    messages.append({"role": "ai", "content": [{"type": "reasoning", "reasoning": fcontent}]})
                elif ftype == "RESPONSE":
                    messages.append({"role": "ai", "content": [{"type": "text", "text": fcontent}]})
        elif isinstance(raw.get("mapping"), dict):
            for node in raw["mapping"].values():
                if not isinstance(node, dict) or not isinstance(node.get("message"), dict):
                    continue
                m = node["message"]
                if isinstance(m.get("fragments"), list):
                    rec = parse_deepseek_trajectory({"fragments": m["fragments"]}, redact=False)
                    if isinstance(rec.state, list):
                        messages.extend(rec.state)
                elif "role" in m:
                    messages.extend(_normalize_message_list([m]))
    elif isinstance(raw, list):
        extracted: list[dict[str, Any]] = []
        for item in raw:
            if not isinstance(item, dict):
                continue
            if isinstance(item.get("choices"), list) and item["choices"]:
                msg = item["choices"][0].get("message")
                if isinstance(msg, dict):
                    extracted.append(msg)
            elif isinstance(item.get("messages"), list):
                extracted.extend(item["messages"])
            else:
                extracted.append(item)
        messages = _normalize_message_list(extracted)

    if not messages:
        raise ValueError("Unable to extract DeepSeek trajectory messages.")

    meta: dict[str, Any] = {}
    if isinstance(raw, dict):
        for k in ("model", "model_name", "agent_name", "agent"):
            v = raw.get(k)
            if isinstance(v, str) and v.strip():
                meta["model" if k in ("model", "model_name") else k] = v.strip()
    elif isinstance(raw, list):
        for item in raw:
            if isinstance(item, dict) and isinstance(item.get("model"), str) and item["model"].strip():
                meta["model"] = item["model"].strip()
                break

    state = _finalize_state(messages, redact)
    remember_source_name(meta, source_name)
    return TrajectoryRecord(
        run_id=_resolve_run_id(run_id, source_name),
        state=state,
        raw_state=_finalize_raw(raw, redact),
        source=src_name,
        agent_type="deepseek",
        metadata=meta,
        format_detected="deepseek",
    )


def parse_swe_agent_traj(
    raw_or_path: Any,
    redact: bool = False,
    run_id: str | None = None,
    source: str | None = None,
) -> TrajectoryRecord:
    """
    Parse SWE-agent / mini-swe-agent `.traj` files:
    `{"trajectory": [{"thought", "action", "observation", "response"}], "history": [...], "info": {...}}`.
    """
    src_name = source or "swe_agent"
    raw = raw_or_path
    source_name = str(run_id) if run_id else None
    if isinstance(raw_or_path, Path):
        src_name = source or f"swe_agent:{raw_or_path.name}"
        source_name = source_name or raw_or_path.stem
        raw = json.loads(raw_or_path.read_text(encoding="utf-8"))

    if not isinstance(raw, dict):
        raise ValueError("SWE-agent .traj payload must be a JSON object.")

    info = raw.get("info") if isinstance(raw.get("info"), dict) else {}
    gt_labels: list[dict[str, Any]] = []
    if "exit_status" in info and info["exit_status"] is not None:
        gt_labels.append({"name": "exit_status", "value": info["exit_status"]})
    if "submission" in info and info["submission"]:
        gt_labels.append({"name": "has_submission", "value": True})

    messages: list[dict[str, Any]] = []
    history = raw.get("history")
    traj_steps = raw.get("trajectory")

    if isinstance(traj_steps, list) and traj_steps and isinstance(traj_steps[0], dict):
        # Prepend initial system/user prompt from history if available
        if isinstance(history, list):
            for h in history[:2]:
                if isinstance(h, dict):
                    h_role = normalize_role(None, h)
                    if h_role in ("system", "user"):
                        messages.append({
                            "role": "system" if h_role == "system" else "human",
                            "content": _stringify_block_content(h.get("content", "")),
                        })
        for idx, step in enumerate(traj_steps):
            if not isinstance(step, dict):
                continue
            blocks: list[dict[str, Any]] = []
            thought = step.get("thought")
            if isinstance(thought, str) and thought:
                blocks.append({"type": "reasoning", "reasoning": thought})
            action = step.get("action")
            if isinstance(action, str) and action:
                blocks.append({
                    "type": "tool_call",
                    "id": f"swe_{idx}",
                    "name": "swe_action",
                    "args": {"action": action},
                })
            elif isinstance(step.get("response"), str) and step["response"] and not thought:
                blocks.append({"type": "text", "text": step["response"]})
            if blocks:
                messages.append({"role": "ai", "content": blocks})

            obs = step.get("observation")
            if obs is not None:
                messages.append({
                    "role": "tool",
                    "name": "swe_action",
                    "tool_call_id": f"swe_{idx}",
                    "content": _stringify_block_content(obs),
                })
    elif isinstance(history, list):
        messages = _normalize_message_list(history)

    if not messages:
        raise ValueError("SWE-agent .traj contains neither valid trajectory steps nor history.")

    meta: dict[str, Any] = {"info": sanitize_state(info)} if info else {}
    for k in ("model_name", "model"):
        cand = info.get(k) or raw.get(k)
        if isinstance(cand, str) and cand.strip():
            meta["model"] = cand.strip()
            break
    if isinstance(raw.get("agent_name"), str) and raw["agent_name"].strip():
        meta["agent_name"] = raw["agent_name"].strip()

    label = source_name or info.get("instance_id") or raw.get("instance_id")
    remember_source_name(meta, label)
    return TrajectoryRecord(
        run_id=_resolve_run_id(run_id, label),
        state=_finalize_state(messages, redact),
        raw_state=_finalize_raw(raw, redact),
        source=src_name,
        agent_type="swe_agent",
        ground_truth_labels=gt_labels,
        metadata=meta,
        format_detected="swe_agent",
    )


def parse_openhands_trajectory(
    raw_or_path: Any,
    redact: bool = False,
    run_id: str | None = None,
    source: str | None = None,
) -> TrajectoryRecord:
    """Parse OpenHands / OpenDevin event logs (`source` + `action`/`observation`)."""
    src_name = source or "openhands"
    raw = raw_or_path
    source_name = str(run_id) if run_id else None
    if isinstance(raw_or_path, Path):
        src_name = source or f"openhands:{raw_or_path.name}"
        source_name = source_name or raw_or_path.stem
        raw = json.loads(raw_or_path.read_text(encoding="utf-8"))

    events: list[Any] = []
    if isinstance(raw, list):
        events = raw
    elif isinstance(raw, dict):
        events = raw.get("history") or raw.get("events") or []

    messages: list[dict[str, Any]] = []
    for idx, ev in enumerate(events):
        if not isinstance(ev, dict):
            continue
        ev_source = str(ev.get("source", "")).lower()
        args = ev.get("args") if isinstance(ev.get("args"), dict) else {}

        if ev_source == "user" or ev.get("action") == "message" and ev_source != "agent":
            text = ev.get("message") or args.get("content") or ev.get("content") or ""
            messages.append({"role": "human", "content": _stringify_block_content(text)})
        elif "action" in ev and ev_source == "agent":
            action_name = str(ev.get("action"))
            blocks: list[dict[str, Any]] = []
            thought = args.get("thought") or ev.get("thought")
            if isinstance(thought, str) and thought:
                blocks.append({"type": "reasoning", "reasoning": thought})
            if action_name == "message":
                blocks.append({"type": "text", "text": str(args.get("content") or ev.get("message") or "")})
            else:
                call_args = {k: v for k, v in args.items() if k != "thought"}
                blocks.append({
                    "type": "tool_call",
                    "id": str(ev.get("id", f"oh_{idx}")),
                    "name": action_name,
                    "args": call_args,
                })
            messages.append({"role": "ai", "content": blocks})
        elif "observation" in ev or ev_source == "environment":
            obs_name = str(ev.get("observation") or "environment")
            obs_content = ev.get("content") or ev.get("message") or ev.get("extras") or ""
            messages.append({
                "role": "tool",
                "name": obs_name,
                "tool_call_id": str(ev.get("cause", f"oh_{idx}")),
                "content": _stringify_block_content(obs_content),
            })

    if not messages:
        raise ValueError("OpenHands trajectory contains no recognizable events.")

    meta_oh: dict[str, Any] = {}
    remember_source_name(meta_oh, source_name)
    return TrajectoryRecord(
        run_id=_resolve_run_id(run_id, source_name),
        state=_finalize_state(messages, redact),
        raw_state=_finalize_raw(raw, redact),
        source=src_name,
        agent_type="openhands",
        metadata=meta_oh,
        format_detected="openhands",
    )


def parse_sharegpt_conversations(
    conversations: list[Any],
    redact: bool = False,
    run_id: str = "sharegpt-run",
    source: str = "sharegpt",
) -> TrajectoryRecord:
    """Convert ShareGPT / AgentInstruct `[{"from": ..., "value": ...}]` into LangSmith messages."""
    messages: list[dict[str, Any]] = []
    for turn in conversations:
        if not isinstance(turn, dict):
            continue
        frm = str(turn.get("from", "")).lower()
        val = turn.get("value", "")
        if frm == "function_call":
            parsed = _parse_json_args(val)
            tname = str(parsed.get("name", "function_call"))
            targs = parsed.get("arguments", parsed)
            messages.append({
                "role": "ai",
                "content": [{"type": "tool_call", "id": "", "name": tname, "args": _parse_json_args(targs)}],
            })
            continue
        canon_frm = normalize_role(frm)
        if canon_frm == "system":
            messages.append({"role": "system", "content": _stringify_block_content(val)})
        elif canon_frm == "user":
            messages.append({"role": "human", "content": _stringify_block_content(val)})
        elif canon_frm in ("assistant", "reasoning"):
            messages.append({"role": "ai", "content": _stringify_block_content(val)})
        elif canon_frm == "tool":
            messages.append({"role": "tool", "name": frm or "observation", "content": _stringify_block_content(val)})
    meta_sg: dict[str, Any] = {}
    remember_source_name(meta_sg, run_id)
    return TrajectoryRecord(
        run_id=_resolve_run_id(run_id if is_unique_trajectory_id(run_id) else None, run_id),
        state=_finalize_state(messages, redact),
        raw_state=_finalize_raw(conversations, redact),
        source=source,
        agent_type="sharegpt",
        metadata=meta_sg,
        format_detected="sharegpt",
    )


def parse_langsmith_run(
    raw: dict[str, Any],
    redact: bool = False,
    run_id: str | None = None,
    source: str = "langsmith",
) -> TrajectoryRecord:
    """Extract messages from a LangSmith/LangGraph run trace dict."""
    inputs = raw.get("inputs") if isinstance(raw.get("inputs"), dict) else {}
    outputs = raw.get("outputs") if isinstance(raw.get("outputs"), dict) else {}

    collected: list[Any] = []
    if isinstance(inputs.get("messages"), list):
        collected.extend(inputs["messages"])
    if isinstance(outputs.get("messages"), list):
        collected.extend(outputs["messages"])

    if not collected and isinstance(raw.get("child_runs"), list):
        for child in raw["child_runs"]:
            if not isinstance(child, dict):
                continue
            ci = child.get("inputs") if isinstance(child.get("inputs"), dict) else {}
            co = child.get("outputs") if isinstance(child.get("outputs"), dict) else {}
            if isinstance(ci.get("messages"), list):
                collected.extend(ci["messages"])
            if isinstance(co.get("messages"), list):
                collected.extend(co["messages"])
            elif child.get("run_type") == "tool" and co:
                collected.append({
                    "role": "tool",
                    "name": child.get("name", "tool"),
                    "content": _stringify_block_content(co.get("output", co)),
                })

    if not collected:
        raise ValueError("LangSmith run does not contain extractable messages.")

    label = run_id or raw.get("id")
    meta_ls: dict[str, Any] = {}
    remember_source_name(meta_ls, label)
    return TrajectoryRecord(
        run_id=_resolve_run_id(run_id, label),
        state=_finalize_state(_normalize_message_list(collected), redact),
        raw_state=_finalize_raw(raw, redact),
        source=source,
        agent_type="langsmith",
        metadata=meta_ls,
        format_detected="langsmith",
    )


def _otel_attr_value(val: Any) -> Any:
    if not isinstance(val, dict):
        return val
    for k in ("stringValue", "string_value"):
        if k in val:
            return val[k]
    for k in ("intValue", "int_value"):
        if k in val:
            try:
                return int(val[k])
            except (TypeError, ValueError):
                return val[k]
    for k in ("doubleValue", "double_value"):
        if k in val:
            try:
                return float(val[k])
            except (TypeError, ValueError):
                return val[k]
    for k in ("boolValue", "bool_value"):
        if k in val:
            return bool(val[k])
    arr = val.get("arrayValue") or val.get("array_value")
    if isinstance(arr, dict) and isinstance(arr.get("values"), list):
        return [_otel_attr_value(x) for x in arr["values"]]
    kvl = val.get("kvlistValue") or val.get("kvlist_value")
    if isinstance(kvl, dict) and isinstance(kvl.get("values"), list):
        return _flatten_otel_attributes(kvl["values"])
    return val


def _flatten_otel_attributes(attrs: Any) -> dict[str, Any]:
    if isinstance(attrs, dict):
        out: dict[str, Any] = {}
        for k, v in attrs.items():
            out[str(k)] = _otel_attr_value(v) if isinstance(v, dict) and any(
                ak in v for ak in ("stringValue", "intValue", "doubleValue", "boolValue", "arrayValue", "kvlistValue")
            ) else v
        return out
    if isinstance(attrs, list):
        out = {}
        for item in attrs:
            if isinstance(item, dict) and "key" in item:
                out[str(item["key"])] = _otel_attr_value(item.get("value"))
        return out
    return {}


def _is_otel_span_dict(sp: Any) -> bool:
    if not isinstance(sp, dict):
        return False
    attrs = _flatten_otel_attributes(sp.get("attributes"))
    if any(
        str(k).startswith(("gen_ai.", "openinference.", "llm."))
        for k in list(attrs.keys()) + list(sp.keys())
    ):
        return True
    has_ids = ("traceId" in sp or "trace_id" in sp) and ("spanId" in sp or "span_id" in sp)
    if has_ids and any(
        k in sp
        for k in (
            "startTimeUnixNano",
            "start_time_unix_nano",
            "parentSpanId",
            "parent_span_id",
            "attributes",
            "events",
        )
    ):
        return True
    return False


def _is_otel_genai_payload(obj_or_lines: Any) -> bool:
    if isinstance(obj_or_lines, dict):
        if isinstance(obj_or_lines.get("resourceSpans"), list) or isinstance(obj_or_lines.get("resource_spans"), list):
            return True
        if isinstance(obj_or_lines.get("spans"), list) and any(
            _is_otel_span_dict(sp) for sp in obj_or_lines["spans"][:10]
        ):
            return True
        return _is_otel_span_dict(obj_or_lines)
    if isinstance(obj_or_lines, list) and obj_or_lines:
        return any(_is_otel_span_dict(x) for x in obj_or_lines[:10])
    return False


def _parse_otel_timestamp_ns(sp: dict[str, Any], *keys: str) -> int:
    for k in keys:
        val = sp.get(k)
        if val is None or val == "":
            continue
        if isinstance(val, (int, float)):
            num = int(val)
            return num if num > 10**14 else int(num * 1_000_000)
        if isinstance(val, str):
            s = val.strip()
            if s.isdigit():
                num = int(s)
                return num if num > 10**14 else int(num * 1_000_000)
            try:
                from datetime import datetime
                dt = datetime.fromisoformat(s.replace("Z", "+00:00"))
                return int(dt.timestamp() * 1_000_000_000)
            except ValueError:
                pass
    return 0


def _collect_otel_spans(raw: Any) -> list[dict[str, Any]]:
    collected: list[dict[str, Any]] = []
    if isinstance(raw, list):
        for item in raw:
            collected.extend(_collect_otel_spans(item))
        return collected
    if not isinstance(raw, dict):
        return collected

    r_spans = raw.get("resourceSpans") or raw.get("resource_spans")
    if isinstance(r_spans, list):
        for rs in r_spans:
            if not isinstance(rs, dict):
                continue
            res_obj = rs.get("resource") if isinstance(rs.get("resource"), dict) else {}
            res_attrs = _flatten_otel_attributes(res_obj.get("attributes"))
            scope_list = rs.get("scopeSpans") or rs.get("scope_spans") or rs.get("instrumentationLibrarySpans") or []
            for ss in scope_list:
                if not isinstance(ss, dict):
                    continue
                for sp in ss.get("spans") or []:
                    if isinstance(sp, dict):
                        merged = copy.deepcopy(sp)
                        merged["_resource_attrs"] = res_attrs
                        collected.append(merged)
        return collected

    if isinstance(raw.get("spans"), list):
        res_attrs = _flatten_otel_attributes((raw.get("resource") or {}).get("attributes") if isinstance(raw.get("resource"), dict) else None)
        for sp in raw["spans"]:
            if isinstance(sp, dict):
                merged = copy.deepcopy(sp)
                if res_attrs:
                    merged["_resource_attrs"] = res_attrs
                collected.append(merged)
        return collected

    if _is_otel_span_dict(raw):
        collected.append(copy.deepcopy(raw))
    return collected


def _extract_otel_indexed_messages(attrs: dict[str, Any], prefix: str) -> list[dict[str, Any]]:
    buckets: dict[int, dict[str, Any]] = {}
    pat = f"{prefix}."
    for k, v in attrs.items():
        if not k.startswith(pat):
            continue
        rest = k[len(pat):]
        parts = rest.split(".", 1)
        if not parts[0].isdigit() or len(parts) < 2:
            continue
        idx = int(parts[0])
        sub = parts[1]
        b = buckets.setdefault(idx, {})
        if sub in ("message.role", "role"):
            b["role"] = str(v)
        elif sub in ("message.content", "content"):
            b["content"] = v
        elif sub in ("message.tool_call_id", "tool_call_id"):
            b["tool_call_id"] = str(v)
        elif sub in ("message.name", "name"):
            b["name"] = str(v)
    return [buckets[i] for i in sorted(buckets)]


def _parse_json_maybe(val: Any) -> Any:
    if isinstance(val, str):
        s = val.strip()
        if s.startswith(("{", "[")):
            try:
                return json.loads(s)
            except json.JSONDecodeError:
                return val
    return val


def _otel_msg_to_blocks(msg: dict[str, Any]) -> dict[str, Any]:
    role = normalize_role(msg.get("role"), msg)
    if role == "unknown":
        role = "assistant"
    blocks: list[dict[str, Any]] = []
    parts = msg.get("parts")
    content = msg.get("content")
    if isinstance(parts, list):
        for p in parts:
            if not isinstance(p, dict):
                continue
            pt = str(p.get("type") or "").lower()
            if pt in ("text", ""):
                txt = str(p.get("content") or p.get("text") or "")
                if txt:
                    blocks.append({"type": "text", "text": txt})
            elif pt in ("reasoning", "thinking"):
                txt = str(p.get("content") or p.get("reasoning") or p.get("text") or "")
                if txt:
                    blocks.append({"type": "reasoning", "reasoning": txt})
            elif pt == "tool_call":
                blocks.append({
                    "type": "tool_call",
                    "id": str(p.get("id") or ""),
                    "name": str(p.get("name") or "tool"),
                    "args": _parse_json_args(p.get("arguments") or p.get("args") or {}),
                })
            elif pt in ("tool_call_response", "tool_result"):
                return {
                    "role": "tool",
                    "tool_call_id": str(p.get("id") or p.get("tool_call_id") or ""),
                    "name": str(p.get("name") or ""),
                    "content": _stringify_block_content(p.get("response") or p.get("result") or p.get("content") or ""),
                }
    if isinstance(content, list):
        blocks.extend(content)
    elif isinstance(content, str) and content and not blocks:
        blocks.append({"type": "text", "text": content})
    for tc in msg.get("tool_calls") or []:
        if not isinstance(tc, dict):
            continue
        fn = tc.get("function") if isinstance(tc.get("function"), dict) else tc
        blocks.append({
            "type": "tool_call",
            "id": str(tc.get("id") or ""),
            "name": str(fn.get("name") or tc.get("name") or "tool"),
            "args": _parse_json_args(fn.get("arguments") or fn.get("args") or {}),
        })

    if role == "tool":
        out_m: dict[str, Any] = {
            "role": "tool",
            "content": _stringify_block_content(content if content is not None else blocks),
        }
        if msg.get("tool_call_id"):
            out_m["tool_call_id"] = str(msg["tool_call_id"])
        if msg.get("name"):
            out_m["name"] = str(msg["name"])
        return out_m

    canon = {"user": "human", "assistant": "ai", "system": "system", "reasoning": "ai"}.get(role, role)
    if blocks:
        return {"role": canon, "content": blocks if len(blocks) > 1 or blocks[0].get("type") != "text" else blocks[0].get("text", "")}
    return {"role": canon, "content": _stringify_block_content(content or "")}


def parse_otel_genai_trajectory(
    raw_or_path: Any,
    redact: bool = False,
    run_id: str | None = None,
    source: str | None = None,
) -> TrajectoryRecord:
    """Parse OpenTelemetry / OpenInference GenAI span exports (`gen_ai.*` semantic conventions)."""
    src_name = source or "otel_genai"
    raw = raw_or_path
    source_name = str(run_id) if run_id else None
    if isinstance(raw_or_path, Path):
        src_name = source or f"otel_genai:{raw_or_path.name}"
        source_name = source_name or raw_or_path.stem
        text = raw_or_path.read_text(encoding="utf-8", errors="replace").strip()
        if text.startswith(("{", "[")):
            raw = json.loads(text)
        else:
            raw = [json.loads(ln) for ln in text.splitlines() if ln.strip()]

    spans = _collect_otel_spans(raw)
    if not spans:
        raise ValueError("OTel GenAI payload contains no spans.")

    spans.sort(key=lambda sp: _parse_otel_timestamp_ns(sp, "startTimeUnixNano", "start_time_unix_nano", "start_time", "timestamp"))

    messages: list[dict[str, Any]] = []
    seen_prompt_sigs: set[tuple[str, str]] = set()
    trace_id = ""
    primary_model = ""
    service_name = ""
    provider = ""
    total_in_tok = 0
    total_out_tok = 0
    total_dur_ms = 0.0

    for idx, sp in enumerate(spans):
        res_attrs = sp.get("_resource_attrs") if isinstance(sp.get("_resource_attrs"), dict) else {}
        attrs = {**res_attrs, **_flatten_otel_attributes(sp.get("attributes"))}
        if not trace_id:
            trace_id = str(sp.get("traceId") or sp.get("trace_id") or "")
        span_id = str(sp.get("spanId") or sp.get("span_id") or f"span_{idx}")
        parent_id = str(sp.get("parentSpanId") or sp.get("parent_span_id") or "")

        s_ns = _parse_otel_timestamp_ns(sp, "startTimeUnixNano", "start_time_unix_nano", "start_time")
        e_ns = _parse_otel_timestamp_ns(sp, "endTimeUnixNano", "end_time_unix_nano", "end_time")
        dur_ms = round(max(0.0, (e_ns - s_ns) / 1_000_000.0), 2) if (e_ns > s_ns and s_ns > 0) else 0.0
        if not dur_ms and isinstance(attrs.get("gen_ai.client.operation.duration"), (int, float)):
            dur_ms = round(float(attrs["gen_ai.client.operation.duration"]) * 1000.0, 2)
        total_dur_ms += dur_ms

        in_tok = int(attrs.get("gen_ai.usage.input_tokens") or attrs.get("gen_ai.usage.prompt_tokens") or attrs.get("llm.token_count.prompt") or 0)
        out_tok = int(attrs.get("gen_ai.usage.output_tokens") or attrs.get("gen_ai.usage.completion_tokens") or attrs.get("llm.token_count.completion") or 0)
        total_in_tok += in_tok
        total_out_tok += out_tok

        m_cand = str(attrs.get("gen_ai.response.model") or attrs.get("gen_ai.request.model") or attrs.get("llm.model_name") or "").strip()
        if m_cand and not primary_model:
            primary_model = m_cand
        svc_cand = str(attrs.get("service.name") or attrs.get("gen_ai.agent.name") or "").strip()
        if svc_cand and not service_name:
            service_name = svc_cand
        prov_cand = str(attrs.get("gen_ai.provider.name") or attrs.get("gen_ai.system") or "").strip()
        if prov_cand and not provider:
            provider = prov_cand

        op_name = str(attrs.get("gen_ai.operation.name") or attrs.get("openinference.span.kind") or sp.get("name") or "").strip()
        status_obj = sp.get("status") if isinstance(sp.get("status"), dict) else {}
        status_code = str(status_obj.get("code") or "").upper()
        is_err = status_code in ("ERROR", "STATUS_CODE_ERROR", "2") or bool(attrs.get("error.type"))
        otel_meta = {
            "span_id": span_id,
            "parent_span_id": parent_id,
            "operation": op_name,
            "duration_ms": dur_ms,
            "input_tokens": in_tok,
            "output_tokens": out_tok,
            "model": m_cand,
            "is_error": is_err,
        }

        tool_name = str(attrs.get("gen_ai.tool.name") or attrs.get("tool.name") or "").strip()
        is_tool_span = (
            op_name.lower() in ("execute_tool", "tool")
            or bool(tool_name and ("gen_ai.tool.call.arguments" in attrs or "gen_ai.tool.call.result" in attrs or "tool.parameters" in attrs))
        )
        if is_tool_span:
            tname = tool_name or str(sp.get("name") or "tool")
            tc_id = str(attrs.get("gen_ai.tool.call.id") or f"call_{span_id}")
            raw_args = attrs.get("gen_ai.tool.call.arguments") or attrs.get("tool.parameters") or attrs.get("input.value") or {}
            messages.append({
                "role": "ai",
                "content": [{"type": "tool_call", "id": tc_id, "name": tname, "args": _parse_json_args(raw_args)}],
                "_otel": otel_meta,
            })
            res_val = attrs.get("gen_ai.tool.call.result")
            if res_val is None:
                res_val = attrs.get("output.value")
            if res_val is None and is_err:
                res_val = status_obj.get("message") or attrs.get("error.message") or attrs.get("error.type") or "Tool execution error"
            res_txt = _stringify_block_content(res_val if res_val is not None else "")
            if is_err and res_txt and not res_txt.lower().startswith(("error", "traceback", "exception")):
                res_txt = f"ERROR: {res_txt}"
            messages.append({
                "role": "tool",
                "name": tname,
                "tool_call_id": tc_id,
                "content": res_txt,
                "_otel": otel_meta,
            })
            continue

        # Collect input messages from standard OTel GenAI attrs, OpenInference attrs, or events
        in_msgs: list[dict[str, Any]] = []
        raw_in = _parse_json_maybe(attrs.get("gen_ai.input.messages") or attrs.get("gen_ai.prompt"))
        if isinstance(raw_in, list):
            in_msgs = [m for m in raw_in if isinstance(m, dict)]
        elif isinstance(raw_in, str) and raw_in.strip():
            in_msgs = [{"role": "user", "content": raw_in}]
        if not in_msgs:
            in_msgs = _extract_otel_indexed_messages(attrs, "llm.input_messages")
        if not in_msgs and isinstance(attrs.get("gen_ai.system_instructions"), (str, list)):
            sys_val = _parse_json_maybe(attrs.get("gen_ai.system_instructions"))
            if isinstance(sys_val, str) and sys_val:
                in_msgs.append({"role": "system", "content": sys_val})
        if not in_msgs and isinstance(sp.get("events"), list):
            for ev in sp["events"]:
                if not isinstance(ev, dict):
                    continue
                ev_name = str(ev.get("name") or "")
                ev_attrs = _flatten_otel_attributes(ev.get("attributes"))
                if ev_name in ("gen_ai.system.message", "gen_ai.user.message", "gen_ai.assistant.message", "gen_ai.tool.message"):
                    in_msgs.append({
                        "role": ev_name.split(".")[1],
                        "content": ev_attrs.get("content") or ev_attrs.get("gen_ai.prompt") or "",
                    })

        for im in in_msgs:
            norm_m = _otel_msg_to_blocks(im)
            sig = (str(norm_m.get("role")), json.dumps(norm_m.get("content"), ensure_ascii=False, sort_keys=True))
            if sig not in seen_prompt_sigs:
                seen_prompt_sigs.add(sig)
                messages.append(norm_m)

        # Collect output messages
        out_msgs: list[dict[str, Any]] = []
        raw_out = _parse_json_maybe(attrs.get("gen_ai.output.messages") or attrs.get("gen_ai.completion"))
        if isinstance(raw_out, list):
            out_msgs = [m for m in raw_out if isinstance(m, dict)]
        elif isinstance(raw_out, str) and raw_out.strip():
            out_msgs = [{"role": "assistant", "content": raw_out}]
        if not out_msgs:
            out_msgs = _extract_otel_indexed_messages(attrs, "llm.output_messages")
        if not out_msgs and isinstance(sp.get("events"), list):
            for ev in sp["events"]:
                if not isinstance(ev, dict):
                    continue
                if ev.get("name") == "gen_ai.choice":
                    ev_attrs = _flatten_otel_attributes(ev.get("attributes"))
                    msg_val = _parse_json_maybe(ev_attrs.get("message") or ev_attrs.get("content"))
                    if isinstance(msg_val, dict):
                        out_msgs.append(msg_val)
                    elif isinstance(msg_val, str) and msg_val:
                        out_msgs.append({"role": "assistant", "content": msg_val})
        if not out_msgs and isinstance(attrs.get("output.value"), str) and attrs["output.value"].strip():
            out_msgs = [{"role": "assistant", "content": attrs["output.value"]}]

        for om in out_msgs:
            norm_m = _otel_msg_to_blocks(om)
            norm_m["_otel"] = otel_meta
            sig = (str(norm_m.get("role")), json.dumps(norm_m.get("content"), ensure_ascii=False, sort_keys=True))
            seen_prompt_sigs.add(sig)
            messages.append(norm_m)

    if not messages:
        raise ValueError("OTel GenAI spans did not yield extractable conversation messages.")

    meta: dict[str, Any] = {
        "span_count": len(spans),
        "total_input_tokens": total_in_tok,
        "total_output_tokens": total_out_tok,
        "total_duration_ms": round(total_dur_ms, 2),
    }
    if primary_model:
        meta["model"] = primary_model
    if service_name:
        meta["service_name"] = service_name
    if provider:
        meta["provider"] = provider
    if trace_id:
        meta["trace_id"] = trace_id
    otel_label = source_name or (f"otel-{trace_id[:12]}" if trace_id else None)
    remember_source_name(meta, otel_label)

    return TrajectoryRecord(
        run_id=_resolve_run_id(run_id, otel_label),
        state=_finalize_state(_normalize_message_list(messages), redact),
        raw_state=_finalize_raw(raw, redact),
        source=src_name,
        agent_type="otel_genai",
        metadata=meta,
        format_detected="otel_genai",
    )


_TS_PREFIX_RE = re.compile(r"^\[[^\]]{4,40}\]\s*(?=\{)")


def extract_json_events(text_or_path: str | Path) -> list[dict[str, Any]]:
    """Extract JSON object events from NDJSON/log text, skipping banners and optional [timestamp] prefixes."""
    if isinstance(text_or_path, Path):
        raw_text = text_or_path.read_text(encoding="utf-8", errors="replace")
    else:
        raw_text = str(text_or_path or "")
    events: list[dict[str, Any]] = []
    for line in raw_text.splitlines():
        ln = line.strip()
        if not ln:
            continue
        if ln[0] == "[":
            ln = _TS_PREFIX_RE.sub("", ln)
        if not ln.startswith("{"):
            continue
        try:
            obj = json.loads(ln)
        except json.JSONDecodeError:
            continue
        if isinstance(obj, dict):
            events.append(obj)
    return events


def _is_agent_event_stream(lines: Any) -> bool:
    """Detect universal CLI agent streaming event logs (Claude/Codex/Cursor/OpenCode style)."""
    if not isinstance(lines, list) or not lines:
        return False
    sample = [x for x in lines[:80] if isinstance(x, dict)]
    if not sample:
        return False
    for ev in sample:
        t = str(ev.get("type") or "")
        sub = str(ev.get("subtype") or "")
        # Claude Code / Cursor stream-json
        if t == "system" and sub == "init" and ("session_id" in ev or "cwd" in ev or "tools" in ev):
            return True
        if t in ("assistant", "user") and isinstance(ev.get("message"), dict) and "role" in ev["message"]:
            return True
        if t in ("thinking", "tool_call", "interaction_query") and sub in ("delta", "started", "completed", "request", "response"):
            return True
        # Codex exec --json
        if t in ("thread.started", "turn.started", "turn.completed") or (
            t in ("item.started", "item.completed") and isinstance(ev.get("item"), dict)
        ):
            return True
        # OpenCode --format json
        if t in ("step_start", "tool_use", "step_finish", "text") and isinstance(ev.get("part"), dict):
            return True
    return False


def _format_event_output(val: Any) -> str:
    if val is None:
        return ""
    if isinstance(val, str):
        return val
    if isinstance(val, list):
        parts = []
        for p in val:
            if isinstance(p, dict) and isinstance(p.get("text"), str):
                parts.append(p["text"])
            elif isinstance(p, str):
                parts.append(p)
            else:
                try:
                    parts.append(json.dumps(p, ensure_ascii=False))
                except Exception:
                    parts.append(str(p))
        return "\n".join(parts)
    if isinstance(val, dict):
        # Unwrap common single-field output wrappers
        for k in ("output", "stdout", "content", "text", "result"):
            if k in val and isinstance(val[k], str) and len(val) == 1:
                return val[k]
        try:
            return json.dumps(val, ensure_ascii=False, indent=2)
        except Exception:
            return str(val)
    return str(val)


def parse_agent_event_stream(
    events_or_text: list[dict[str, Any]] | str | Path,
    redact: bool = False,
    run_id: str | None = None,
    source: str | None = None,
    fallback_id: str = "stream-001",
) -> TrajectoryRecord:
    """
    Universal CLI agent streaming event-log parser.
    Compiles Claude/Anthropic stream-json, Codex exec --json, Cursor stream-json,
    and OpenCode --format json events into one canonical OpenAI-style message list.
    """
    if isinstance(events_or_text, (Path, str)):
        events = extract_json_events(events_or_text)
        src_default = f"stream:{events_or_text.name}" if isinstance(events_or_text, Path) else "stream:text"
        if isinstance(events_or_text, Path) and fallback_id == "stream-001":
            fallback_id = events_or_text.stem
    else:
        events = [e for e in events_or_text if isinstance(e, dict)]
        src_default = "stream:events"

    if not events:
        raise ValueError("Event stream contains no valid JSON object events.")

    messages: list[dict[str, Any]] = []
    meta: dict[str, Any] = {}
    usage_totals: dict[str, int] = {
        "input_tokens": 0,
        "cached_input_tokens": 0,
        "output_tokens": 0,
        "reasoning_tokens": 0,
    }
    cost_total = 0.0
    has_cost = False
    has_usage = False
    pending_thinking: list[str] = []

    def _flush_thinking_into_blocks() -> list[dict[str, Any]]:
        if not pending_thinking:
            return []
        joined = "".join(pending_thinking).strip()
        pending_thinking.clear()
        return [{"type": "thinking", "thinking": joined}] if joined else []

    def _emit_assistant_blocks(blocks: list[dict[str, Any]]) -> None:
        think_blocks = _flush_thinking_into_blocks()
        all_blocks = think_blocks + blocks
        if all_blocks:
            messages.append({"role": "assistant", "content": all_blocks})

    def _emit_tool_pair(call_id: str, name: str, args: Any, output: str, is_error: bool = False) -> None:
        arg_obj = args if isinstance(args, dict) else _parse_json_args(args)
        _emit_assistant_blocks([{
            "type": "tool_call",
            "id": call_id,
            "name": name,
            "args": arg_obj,
        }])
        text = output or ""
        if is_error and text and not re.match(r"^(?:error:|exception|traceback|syntaxerror|fatal:|exit code [1-9])", text.strip(), re.IGNORECASE):
            text = f"Error: {text}"
        elif is_error and not text:
            text = "Error: tool execution failed"
        tool_msg: dict[str, Any] = {"role": "tool", "content": text}
        if call_id:
            tool_msg["tool_call_id"] = call_id
        messages.append(tool_msg)

    def _add_usage(u: dict[str, Any]) -> None:
        nonlocal has_usage
        if not isinstance(u, dict):
            return
        for src_k, dst_k in (
            ("input_tokens", "input_tokens"),
            ("input", "input_tokens"),
            ("cached_input_tokens", "cached_input_tokens"),
            ("output_tokens", "output_tokens"),
            ("output", "output_tokens"),
            ("reasoning", "reasoning_tokens"),
            ("reasoning_tokens", "reasoning_tokens"),
        ):
            val = u.get(src_k)
            if isinstance(val, (int, float)) and not isinstance(val, bool):
                usage_totals[dst_k] += int(val)
                has_usage = True
        cache = u.get("cache")
        if isinstance(cache, dict) and isinstance(cache.get("read"), (int, float)):
            usage_totals["cached_input_tokens"] += int(cache["read"])
            has_usage = True

    agent_kind = "agent_event_stream"
    for ev in events:
        t = str(ev.get("type") or "")
        sub = str(ev.get("subtype") or "")

        # Common init / session metadata
        if t == "system" and sub == "init":
            if ev.get("model"):
                meta.setdefault("model", str(ev["model"]))
            if ev.get("cwd"):
                meta.setdefault("cwd", str(ev["cwd"]))
            if ev.get("session_id"):
                meta.setdefault("session_id", str(ev["session_id"]))
            continue

        if t == "thread.started":
            agent_kind = "codex_cli"
            if ev.get("thread_id"):
                meta.setdefault("session_id", str(ev["thread_id"]))
            continue

        if t == "result":
            if isinstance(ev.get("duration_ms"), (int, float)):
                meta["duration_ms"] = int(meta.get("duration_ms", 0)) + int(ev["duration_ms"])
            if isinstance(ev.get("num_turns"), (int, float)):
                meta["num_turns"] = int(meta.get("num_turns", 0)) + int(ev["num_turns"])
            if isinstance(ev.get("total_cost_usd"), (int, float)):
                cost_total += float(ev["total_cost_usd"])
                has_cost = True
            if isinstance(ev.get("usage"), dict):
                _add_usage(ev["usage"])
            continue

        # Cursor thinking delta / completed
        if t == "thinking":
            if sub == "delta" and isinstance(ev.get("text"), str):
                pending_thinking.append(ev["text"])
            continue

        # Cursor tool_call:completed -> unwrap {<name>ToolCall: {args, result}}
        if t == "tool_call":
            if sub != "completed":
                continue
            tc_wrap = ev.get("tool_call")
            if not isinstance(tc_wrap, dict) or not tc_wrap:
                continue
            raw_key, body = next(iter(tc_wrap.items()))
            if not isinstance(body, dict):
                continue
            name = re.sub(r"ToolCall$", "", str(raw_key)) or str(raw_key)
            args = body.get("args") if isinstance(body.get("args"), dict) else {}
            res = body.get("result")
            is_err = False
            out_txt = ""
            if isinstance(res, dict):
                if "error" in res:
                    is_err = True
                    out_txt = _format_event_output(res["error"])
                elif "rejected" in res:
                    is_err = True
                    out_txt = _format_event_output(res["rejected"])
                elif "success" in res:
                    out_txt = _format_event_output(res["success"])
                else:
                    out_txt = _format_event_output(res)
            else:
                out_txt = _format_event_output(res)
            _emit_tool_pair(str(ev.get("call_id") or ""), name, args, out_txt, is_error=is_err)
            continue

        # Codex exec --json items
        if t == "item.completed" and isinstance(ev.get("item"), dict):
            agent_kind = "codex_cli"
            item = ev["item"]
            it_type = str(item.get("type") or "")
            if it_type == "reasoning":
                txt = str(item.get("text") or "").strip()
                if txt:
                    pending_thinking.append(("\n" if pending_thinking else "") + txt)
            elif it_type == "agent_message":
                txt = str(item.get("text") or "")
                _emit_assistant_blocks([{"type": "text", "text": txt}])
            elif it_type == "command_execution":
                cmd = str(item.get("command") or "")
                out_txt = str(item.get("aggregated_output") or "")
                ec = item.get("exit_code")
                is_err = isinstance(ec, int) and ec != 0
                if is_err:
                    out_txt = f"exit code {ec}\n{out_txt}".strip()
                _emit_tool_pair(str(item.get("id") or ""), "bash", {"command": cmd}, out_txt, is_error=is_err)
            elif it_type == "file_change":
                changes = item.get("changes") if isinstance(item.get("changes"), list) else []
                first_path = ""
                if changes and isinstance(changes[0], dict):
                    first_path = str(changes[0].get("path") or "")
                summary = ", ".join(
                    f"{c.get('kind', 'update')}: {c.get('path', '')}"
                    for c in changes if isinstance(c, dict)
                ) or str(item.get("status") or "completed")
                _emit_tool_pair(
                    str(item.get("id") or ""),
                    "file_change",
                    {"path": first_path, "changes": changes},
                    summary,
                    is_error=str(item.get("status") or "").lower() == "failed",
                )
            continue

        if t == "turn.completed":
            if isinstance(ev.get("usage"), dict):
                _add_usage(ev["usage"])
            continue

        # OpenCode --format json events
        if isinstance(ev.get("part"), dict):
            part = ev["part"]
            pt = str(part.get("type") or "")
            if t == "tool_use" or pt == "tool":
                agent_kind = "opencode"
                st = part.get("state") if isinstance(part.get("state"), dict) else {}
                status = str(st.get("status") or "").lower()
                is_err = status in ("error", "failed")
                out_val = st.get("error") if is_err and st.get("error") else st.get("output")
                _emit_tool_pair(
                    str(part.get("callID") or part.get("id") or ""),
                    str(part.get("tool") or "tool"),
                    st.get("input") if isinstance(st.get("input"), dict) else {},
                    _format_event_output(out_val),
                    is_error=is_err,
                )
            elif t == "text" and isinstance(part.get("text"), str):
                agent_kind = "opencode"
                _emit_assistant_blocks([{"type": "text", "text": part["text"]}])
            elif t == "step_finish":
                if isinstance(part.get("cost"), (int, float)):
                    cost_total += float(part["cost"])
                    has_cost = True
                if isinstance(part.get("tokens"), dict):
                    _add_usage(part["tokens"])
            continue

        # Claude Code / Cursor wrapped assistant & user message events
        if t == "assistant" and isinstance(ev.get("message"), dict):
            msg = ev["message"]
            if msg.get("model"):
                meta.setdefault("model", str(msg["model"]))
            if agent_kind == "agent_event_stream":
                agent_kind = "claude_code" if isinstance(msg.get("id"), str) and msg["id"].startswith("msg_") else "agent_event_stream"
            raw_content = msg.get("content")
            blocks: list[dict[str, Any]] = []
            if isinstance(raw_content, str):
                if raw_content.strip():
                    blocks.append({"type": "text", "text": raw_content})
            elif isinstance(raw_content, list):
                for p in raw_content:
                    if isinstance(p, str):
                        if p.strip():
                            blocks.append({"type": "text", "text": p})
                    elif isinstance(p, dict):
                        ptype = str(p.get("type") or "").lower()
                        if ptype in ("thinking", "reasoning"):
                            th = str(p.get("thinking") or p.get("text") or p.get("reasoning") or "")
                            if th:
                                blocks.append({"type": "thinking", "thinking": th})
                        elif ptype in ("tool_use", "tool_call", "function_call"):
                            args = p.get("input") if "input" in p else (p.get("args") if "args" in p else p.get("arguments", {}))
                            blocks.append({
                                "type": "tool_call",
                                "id": str(p.get("id") or p.get("tool_use_id") or ""),
                                "name": str(p.get("name") or p.get("tool_name") or "tool"),
                                "args": args if isinstance(args, dict) else _parse_json_args(args),
                            })
                        elif isinstance(p.get("text"), str):
                            if p["text"].strip():
                                blocks.append({"type": "text", "text": p["text"]})
            _emit_assistant_blocks(blocks)
            continue

        if t == "user" and isinstance(ev.get("message"), dict):
            raw_content = ev["message"].get("content")
            if isinstance(raw_content, str):
                messages.append({"role": "user", "content": raw_content})
            elif isinstance(raw_content, list):
                user_texts: list[str] = []
                for p in raw_content:
                    if isinstance(p, str):
                        user_texts.append(p)
                    elif isinstance(p, dict):
                        ptype = str(p.get("type") or "").lower()
                        if ptype == "tool_result":
                            if user_texts:
                                messages.append({"role": "user", "content": "\n".join(user_texts)})
                                user_texts = []
                            is_err = bool(p.get("is_error"))
                            out_txt = _format_event_output(p.get("content"))
                            if is_err and out_txt and not re.match(r"^(?:error:|exception|traceback|syntaxerror|fatal:|exit code [1-9])", out_txt.strip(), re.IGNORECASE):
                                out_txt = f"Error: {out_txt}"
                            tmsg: dict[str, Any] = {"role": "tool", "content": out_txt}
                            if p.get("tool_use_id"):
                                tmsg["tool_call_id"] = str(p["tool_use_id"])
                            messages.append(tmsg)
                        elif isinstance(p.get("text"), str):
                            user_texts.append(p["text"])
                if user_texts:
                    messages.append({"role": "user", "content": "\n".join(user_texts)})
            continue

    if not messages:
        raise ValueError("No conversation or tool events extracted from event stream.")

    if has_usage:
        meta["usage"] = usage_totals
    if has_cost:
        meta["cost_usd"] = round(cost_total, 4)

    remember_source_name(meta, fallback_id)
    final_state = _finalize_state(messages, redact)
    final_raw = final_state if len(events) > 400 else _finalize_raw(events, redact)
    return TrajectoryRecord(
        run_id=_resolve_run_id(run_id, fallback_id),
        state=final_state,
        raw_state=final_raw,
        source=source or src_default,
        agent_type=agent_kind,
        metadata=meta,
        format_detected="agent_event_stream",
    )


_MA_GENERIC_NAMES = frozenset({
    "", "user", "human", "system", "sys", "assistant", "ai", "model",
    "tool", "function", "observation", "env", "environment", "unknown",
    "developer", "instructions", "prompt", "bot", "gpt", "default", "null", "none",
    "human_message", "user_message", "assistant_message", "ai_message", "tool_result",
})

_MA_CONTAINER_KEYS = (
    "multi_agent_trajectory", "messages", "board_messages", "chat_history", "group_chat",
    "dialogue", "dialog", "transcript", "interactions", "agent_messages",
    "sub_agent_trajectory", "conversations", "original_messages",
)

_SUBAGENT_TRAJ_KEYS = (
    "sub_agent_trajectory", "subagent_trajectory", "child_trajectory", "nested_trajectory",
)
_SPAWN_FN_RE = re.compile(
    r"^(?:spawn|spawn_agent|invoke_subagent|create_agent|delegate|delegate_work|handoff_to_\w+|transfer_to_\w+)$",
    re.IGNORECASE,
)


def _has_nested_subagent_messages(msgs: list[dict[str, Any]]) -> bool:
    for m in msgs:
        if not isinstance(m, dict):
            continue
        content = m.get("content")
        if isinstance(content, dict):
            for sk in _SUBAGENT_TRAJ_KEYS:
                val = content.get(sk)
                if isinstance(val, list) and val:
                    return True
        tcs = m.get("tool_calls")
        if isinstance(tcs, list):
            for tc in tcs:
                if not isinstance(tc, dict):
                    continue
                fn = tc.get("function") if isinstance(tc.get("function"), dict) else tc
                fname = str(fn.get("name") or tc.get("name") or "").strip().lower()
                if fname in ("spawn", "spawn_agent", "invoke_subagent", "create_agent"):
                    return True
    return False


def _unroll_nested_subagent_messages(
    msgs: list[dict[str, Any]],
    parent_default: str = "Main",
) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    spawn_count = 0
    pending_sub_name = ""
    pending_parent = parent_default

    def _norm_parent_name(raw_name: Any) -> str:
        s = str(raw_name or "").strip()
        if not s or s.lower() == "main":
            return parent_default
        return s

    for m in msgs:
        if not isinstance(m, dict):
            continue
        role_raw = str(m.get("role") or "").strip().lower()
        content = m.get("content")

        # Tool result containing a nested sub-agent trajectory
        if role_raw in ("tool", "function", "observation") and isinstance(content, dict):
            sub_list: list[Any] | None = None
            for sk in _SUBAGENT_TRAJ_KEYS:
                cand = content.get(sk)
                if isinstance(cand, list) and cand:
                    sub_list = cand
                    break
            if sub_list is not None:
                if pending_sub_name:
                    sub_name = pending_sub_name
                    pending_sub_name = ""
                else:
                    spawn_count += 1
                    sub_name = f"Sub-agent #{spawn_count}"
                summary = str(content.get("summary") or content.get("result") or content.get("output") or "").strip()
                out.append({
                    "role": "tool",
                    "agent": pending_parent,
                    "name": "spawn",
                    "content": summary or f"Delegated to {sub_name} ({len(sub_list)} turns)",
                })
                unrolled_sub = _unroll_nested_subagent_messages(sub_list, parent_default=sub_name)
                for sm in unrolled_sub:
                    smc = copy.deepcopy(sm)
                    sm_role = str(smc.get("role") or "").strip().lower()
                    sm_ag = str(smc.get("agent") or "").strip()
                    if not sm_ag or sm_ag.lower() in ("sub-agent", "subagent", "assistant"):
                        smc["agent"] = sub_name
                    smc.setdefault("parent_agent", pending_parent)
                    if sm_role in ("assistant", "ai") and not smc.get("channel"):
                        smc["channel"] = "message_board"
                    out.append(smc)
                if summary:
                    out.append({
                        "role": "assistant",
                        "agent": sub_name,
                        "recipient": pending_parent,
                        "channel": "handoff",
                        "content": summary,
                        "meta": {"kind": "subagent_summary"},
                    })
                continue

        mc = copy.deepcopy(m)
        if role_raw in ("system", "user", "human"):
            if role_raw in ("user", "human"):
                if str(mc.get("agent") or "").strip().lower() == "main":
                    mc.pop("agent", None)
                if str(mc.get("message_type") or "").strip().lower() == "observation":
                    mc.pop("message_type", None)
            out.append(mc)
            continue

        if role_raw in ("assistant", "ai") or (not role_raw and isinstance(mc.get("tool_calls"), list)):
            cur_agent = _norm_parent_name(mc.get("agent"))
            mc["agent"] = cur_agent
            tcs = mc.get("tool_calls")
            if isinstance(tcs, list):
                for tc in tcs:
                    if not isinstance(tc, dict):
                        continue
                    fn = tc.get("function") if isinstance(tc.get("function"), dict) else tc
                    fname = str(fn.get("name") or tc.get("name") or "").strip()
                    if fname and _SPAWN_FN_RE.match(fname):
                        spawn_count += 1
                        targs = _parse_json_args(fn.get("arguments") or fn.get("args") or {})
                        custom_sub = ""
                        if isinstance(targs, dict):
                            for nk in ("name", "role", "agent_name", "subagent_name"):
                                nv = str(targs.get(nk) or "").strip()
                                if nv and nv.lower() not in _MA_GENERIC_NAMES:
                                    custom_sub = nv
                                    break
                            if not mc.get("content") and isinstance(targs.get("instruction"), str) and targs["instruction"].strip():
                                mc["content"] = targs["instruction"].strip()[:360]
                        pending_sub_name = custom_sub or f"Sub-agent #{spawn_count}"
                        pending_parent = cur_agent
                        mc["recipient"] = pending_sub_name
                        mc["channel"] = "handoff"
                        break
            out.append(mc)
            continue

        if str(mc.get("agent") or "").strip().lower() == "main":
            mc["agent"] = parent_default
        out.append(mc)
    return out


def _extract_ma_raw_messages(obj: Any) -> list[dict[str, Any]]:
    """Extract or flatten messages from flat lists, board containers, or nested agents/subagents."""
    if isinstance(obj, list):
        if len(obj) == 1 and isinstance(obj[0], dict):
            nested = _extract_ma_raw_messages(obj[0])
            if nested:
                return nested
        msgs = [m for m in obj if isinstance(m, dict)]
        if msgs and _has_nested_subagent_messages(msgs):
            return _unroll_nested_subagent_messages(msgs)
        return msgs
    if not isinstance(obj, dict):
        return []
    for k in _MA_CONTAINER_KEYS:
        val = obj.get(k)
        if isinstance(val, str):
            sv = val.strip()
            if sv.startswith("["):
                try:
                    val = json.loads(sv)
                except Exception:
                    val = None
        if isinstance(val, list) and val and isinstance(val[0], dict):
            msgs = [m for m in val if isinstance(m, dict)]
            if _has_nested_subagent_messages(msgs):
                return _unroll_nested_subagent_messages(msgs)
            return msgs
    # Nested {"agents": [{"name": "...", "messages": [...]}]}
    flat: list[dict[str, Any]] = []
    if isinstance(obj.get("agents"), list) and obj["agents"] and isinstance(obj["agents"][0], dict) and (
        "messages" in obj["agents"][0] or "history" in obj["agents"][0]
    ):
        for ag_entry in obj["agents"]:
            if not isinstance(ag_entry, dict):
                continue
            ag_name = str(ag_entry.get("name") or ag_entry.get("agent") or ag_entry.get("role") or "").strip()
            ag_msgs = ag_entry.get("messages") or ag_entry.get("history") or []
            if not isinstance(ag_msgs, list):
                continue
            for m in ag_msgs:
                if not isinstance(m, dict):
                    continue
                mc = copy.deepcopy(m)
                if ag_name and not mc.get("agent") and normalize_role(None, mc) != "user":
                    mc["agent"] = ag_name
                flat.append(mc)
    # Nested {"coordinator": [...], "subagents": {"Fermat": [...]}}
    if isinstance(obj.get("subagents"), dict):
        if isinstance(obj.get("coordinator"), list):
            for m in obj["coordinator"]:
                if isinstance(m, dict):
                    mc = copy.deepcopy(m)
                    if not mc.get("agent") and normalize_role(None, mc) != "user":
                        mc["agent"] = "Coordinator"
                    flat.append(mc)
        for sub_name, sub_msgs in obj["subagents"].items():
            if not isinstance(sub_msgs, list):
                continue
            for m in sub_msgs:
                if not isinstance(m, dict):
                    continue
                mc = copy.deepcopy(m)
                if sub_name and not mc.get("agent") and normalize_role(None, mc) != "user":
                    mc["agent"] = str(sub_name)
                flat.append(mc)
    if flat:
        # Interleave by timestamp when all messages carry parseable timestamps
        if all(str(m.get("timestamp") or m.get("ts") or m.get("created_at") or "").strip() for m in flat):
            flat.sort(key=lambda m: str(m.get("timestamp") or m.get("ts") or m.get("created_at") or ""))
        return flat
    return []


def _is_multi_agent_payload(obj: Any) -> bool:
    if isinstance(obj, list) and len(obj) == 1 and isinstance(obj[0], dict):
        obj = obj[0]
    if isinstance(obj, dict):
        if str(obj.get("agent_type") or "").lower() == "multi_agent_board":
            return True
        if isinstance(obj.get("metadata"), dict) and isinstance(obj["metadata"].get("multi_agent"), dict):
            return True
        if isinstance(obj.get("subagents"), dict) and obj["subagents"]:
            return True
        if isinstance(obj.get("agents"), list) and obj["agents"] and isinstance(obj["agents"][0], dict) and (
            "messages" in obj["agents"][0] or "history" in obj["agents"][0]
        ):
            return True
    msgs = _extract_ma_raw_messages(obj)
    if not msgs:
        return False
    if _has_nested_subagent_messages(msgs):
        return True
    distinct_agents: set[str] = set()
    has_board_signal = False
    for m in msgs:
        if not isinstance(m, dict):
            continue
        ch = str(m.get("channel") or m.get("board") or m.get("message_channel") or "").strip().lower()
        if ch in ("message_board", "standing_instructions", "handoff", "direct_message"):
            has_board_signal = True
        role_raw = str(m.get("role") or "").strip()
        role_low = role_raw.lower()
        for k in ("agent", "agent_name", "sender", "author", "speaker", "actor", "from_agent", "source_agent", "subagent"):
            val = str(m.get(k) or "").strip()
            if val and val.lower() not in _MA_GENERIC_NAMES:
                distinct_agents.add(val.lower())
        if isinstance(m.get("additional_kwargs"), dict):
            sval = str(m["additional_kwargs"].get("sender") or "").strip()
            if sval and sval.lower() not in _MA_GENERIC_NAMES:
                distinct_agents.add(sval.lower())
        if role_low not in ("tool", "function", "observation") and m.get("name"):
            nval = str(m.get("name")).strip()
            if nval and nval.lower() not in _MA_GENERIC_NAMES:
                distinct_agents.add(nval.lower())
        if role_raw and role_low not in _MA_GENERIC_NAMES and normalize_role(role_raw) == "unknown":
            distinct_agents.add(role_low)
        from_raw = str(m.get("from") or "").strip()
        if from_raw and from_raw.lower() not in _MA_GENERIC_NAMES and normalize_role(from_raw) == "unknown":
            distinct_agents.add(from_raw.lower())
        if m.get("recipient") or m.get("to_agent") or m.get("handoff_to") or m.get("standing_instruction"):
            has_board_signal = True
    return len(distinct_agents) >= 2 or (has_board_signal and len(distinct_agents) >= 1)


def parse_multi_agent_trajectory(
    obj: Any,
    redact: bool = False,
    run_id: str | None = None,
    source: str | None = None,
) -> TrajectoryRecord:
    """Parse a multi-agent message-board trajectory while preserving all agent/channel metadata."""
    if isinstance(obj, list) and len(obj) == 1 and isinstance(obj[0], dict):
        obj = obj[0]
    raw = obj if isinstance(obj, dict) else {"messages": obj}
    raw_msgs = _extract_ma_raw_messages(obj)
    norm_msgs = _normalize_message_list(raw_msgs)
    state: dict[str, Any] = {"messages": norm_msgs}
    meta: dict[str, Any] = copy.deepcopy(raw.get("metadata") if isinstance(raw.get("metadata"), dict) else {})
    if isinstance(raw.get("name"), str) and raw["name"].strip():
        meta.setdefault("source_name", raw["name"].strip())
    label = run_id or raw.get("name") or raw.get("run_id") or raw.get("id") or "multi-agent-run"
    remember_source_name(meta, str(label))
    return TrajectoryRecord(
        run_id=_resolve_run_id(run_id, str(label)),
        state=_finalize_state(state, redact),
        raw_state=_finalize_raw(raw, redact),
        source=source or "multi_agent_board",
        agent_type=str(raw.get("agent_type") or "multi_agent_board"),
        ground_truth_labels=list(raw.get("ground_truth_labels") or []),
        metadata=meta,
        format_detected="multi_agent_board",
    )


def detect_trajectory_format(obj_or_lines: Any, force_harness: bool = False) -> str:
    """Detect the agent/harness format of a parsed trajectory object or JSONL sample list."""
    if _CUSTOM_PARSER_ADAPTERS:
        best_name = ""
        best_score = 0
        for name, (detect_fn, _) in list(_CUSTOM_PARSER_ADAPTERS.items()):
            try:
                score = int(detect_fn(obj_or_lines) or 0)
            except Exception:
                score = 0
            if score > best_score:
                best_score = score
                best_name = name
        if best_name:
            return best_name
    if not _HARNESS_PARSERS_ENABLED and not force_harness:
        if isinstance(obj_or_lines, dict) and isinstance(obj_or_lines.get("messages"), list):
            return "openai_chat"
        if isinstance(obj_or_lines, list) and obj_or_lines and isinstance(obj_or_lines[0], dict):
            if "role" in obj_or_lines[0] or "type" in obj_or_lines[0]:
                return "openai_chat"
        return "generic"
    if _is_otel_genai_payload(obj_or_lines):
        return "otel_genai"
    if _is_antigravity_transcript(obj_or_lines):
        return "antigravity"
    if isinstance(obj_or_lines, list) and obj_or_lines and isinstance(obj_or_lines[0], dict):
        first_item = obj_or_lines[0]
        if any(_is_codebuddy_line(x) for x in obj_or_lines[:15]):
            return "codebuddy_cli"
        if first_item.get("type") in ("session_meta", "response_item", "event_msg"):
            return "codex_cli"
        if any(_is_claude_code_line(x) for x in obj_or_lines[:15]) and (
            len(obj_or_lines) == 1
            or any(isinstance(x, dict) and x.get("type") in ("user", "assistant") for x in obj_or_lines[:50])
        ):
            return "claude_code"
    if _is_multi_agent_payload(obj_or_lines):
        return "multi_agent_board"
    if isinstance(obj_or_lines, list) and _is_agent_event_stream(obj_or_lines):
        return "agent_event_stream"
    if isinstance(obj_or_lines, dict):
        if isinstance(obj_or_lines.get("steps"), list):
            return "atif"
        if isinstance(obj_or_lines.get("input"), list):
            return "openai_responses"
        if isinstance(obj_or_lines.get("trajectory"), list) and obj_or_lines["trajectory"]:
            first = obj_or_lines["trajectory"][0]
            if isinstance(first, dict) and ("thought" in first or "action" in first or "observation" in first):
                return "swe_agent"
        if isinstance(obj_or_lines.get("events"), list) or (
            isinstance(obj_or_lines.get("history"), list)
            and obj_or_lines["history"]
            and isinstance(obj_or_lines["history"][0], dict)
            and ("source" in obj_or_lines["history"][0] or "action" in obj_or_lines["history"][0])
        ):
            return "openhands"
        if isinstance(obj_or_lines.get("fragments"), list) or isinstance(obj_or_lines.get("mapping"), dict):
            return "deepseek"
        if isinstance(obj_or_lines.get("choices"), list):
            return "deepseek"
        if isinstance(obj_or_lines.get("messages"), list):
            msgs = obj_or_lines["messages"]
            if any(isinstance(m, dict) and "reasoning_content" in m for m in msgs):
                return "deepseek"
            return "openai_chat"
        if isinstance(obj_or_lines.get("conversations"), list):
            return "sharegpt"
        if "inputs" in obj_or_lines and ("outputs" in obj_or_lines or "child_runs" in obj_or_lines):
            return "langsmith"
        if obj_or_lines.get("type") in ("session_meta", "response_item"):
            return "codex_cli"
        if _is_codebuddy_line(obj_or_lines):
            return "codebuddy_cli"
        if _is_claude_code_line(obj_or_lines):
            return "claude_code"
        return "generic"

    if isinstance(obj_or_lines, list) and obj_or_lines:
        first = obj_or_lines[0]
        if isinstance(first, dict):
            if first.get("type") in ("session_meta", "response_item", "event_msg"):
                return "codex_cli"
            if _is_codebuddy_line(first):
                return "codebuddy_cli"
            if _is_claude_code_line(first):
                return "claude_code"
            if any(isinstance(x, dict) and "source" in x and ("action" in x or "observation" in x) for x in obj_or_lines):
                return "openhands"
            if "from" in first and "value" in first:
                return "sharegpt"
            if isinstance(first.get("choices"), list) or any(
                isinstance(m, dict) and "reasoning_content" in m for m in obj_or_lines
            ):
                return "deepseek"
            if "role" in first or "type" in first:
                return "openai_chat"
    return "generic"


def normalize_trajectory_state(raw: Any, redact: bool = False) -> dict[str, Any] | list[dict[str, Any]]:
    """Normalize generic trajectory shapes into a raven-1 supported format."""
    if isinstance(raw, str):
        raw = json.loads(raw)

    raw = sanitize_state(raw)
    if redact:
        raw = redact_secrets(raw)

    # ATIF format: {"steps": [...]}
    if isinstance(raw, dict) and isinstance(raw.get("steps"), list):
        return raw

    if _is_otel_genai_payload(raw):
        return parse_otel_genai_trajectory(raw, redact=False).state

    if isinstance(raw, dict):
        if isinstance(raw.get("conversations"), list):
            return parse_sharegpt_conversations(raw["conversations"], redact=False).state
        if isinstance(raw.get("messages"), list):
            out = copy.deepcopy(raw)
            out["messages"] = _normalize_message_list(out["messages"])
            return out
        if "input" in raw:
            return raw
        if isinstance(raw.get("trajectory"), (list, str)):
            traj = raw["trajectory"]
            if isinstance(traj, list) and traj and isinstance(traj[0], dict) and (
                "thought" in traj[0] or "action" in traj[0]
            ):
                return parse_swe_agent_traj(raw, redact=False).state
            return normalize_trajectory_state(traj, redact=False)

    if isinstance(raw, list):
        if raw and isinstance(raw[0], dict) and "from" in raw[0] and "value" in raw[0]:
            return parse_sharegpt_conversations(raw, redact=False).state
        return _normalize_message_list(raw)

    raise ValueError(
        "Unsupported trajectory shape. Expected ATIF ({'steps': ...}), "
        "OpenAI/Anthropic/LangSmith/DeepSeek messages, SWE-agent .traj, OpenHands, or Responses input."
    )


def parse_single_trajectory(
    path_or_obj: Path | str | dict[str, Any] | list[Any],
    agent_hint: str = "auto",
    redact: bool = False,
    run_id: str | None = None,
    source: str | None = None,
    fallback_id: str = "traj-001",
    force_harness: bool = False,
) -> TrajectoryRecord:
    """
    Unified single-trajectory parser supporting Claude Code, Codex CLI, DeepSeek,
    SWE-agent (.traj), OpenHands, ATIF, ShareGPT, LangSmith, and generic JSON/JSONL.
    """
    if isinstance(path_or_obj, Path):
        if agent_hint == "claude":
            return parse_claude_code_session(path_or_obj, redact=redact)
        if agent_hint == "codex":
            return parse_codex_cli_rollout(path_or_obj, redact=redact)
        if agent_hint == "codebuddy":
            return parse_codebuddy_cli_session(path_or_obj, redact=redact)
        if agent_hint == "antigravity":
            return parse_antigravity_transcript(path_or_obj, redact=redact, run_id=run_id, source=source)
        if agent_hint == "deepseek":
            return parse_deepseek_trajectory(path_or_obj, redact=redact, run_id=run_id, source=source)

        lname = path_or_obj.name.lower()
        if lname.endswith((".jsonl", ".jsonl.gz")):
            sample = list(_iter_jsonl_lines(path_or_obj))
            fmt = detect_trajectory_format(sample, force_harness=force_harness) if agent_hint == "auto" else agent_hint
            if fmt in _CUSTOM_PARSER_ADAPTERS:
                _, parse_fn = _CUSTOM_PARSER_ADAPTERS[fmt]
                return parse_fn(sample, redact=redact, run_id=run_id or path_or_obj.stem, source=source or f"custom:{path_or_obj.name}")
            if fmt == "agent_event_stream":
                return parse_agent_event_stream(sample, redact=redact, run_id=run_id or path_or_obj.stem, source=source or f"stream:{path_or_obj.name}", fallback_id=path_or_obj.stem)
            if fmt == "multi_agent_board":
                payload = sample[0] if len(sample) == 1 and isinstance(sample[0], dict) else sample
                return parse_multi_agent_trajectory(payload, redact=redact, run_id=run_id or path_or_obj.stem, source=source or f"multi_agent:{path_or_obj.name}")
            if fmt == "codex_cli":
                return parse_codex_cli_rollout(path_or_obj, redact=redact)
            if fmt == "codebuddy_cli":
                return parse_codebuddy_cli_session(path_or_obj, redact=redact)
            if fmt == "claude_code":
                return parse_claude_code_session(path_or_obj, redact=redact)
            if fmt == "antigravity":
                return parse_antigravity_transcript(path_or_obj, redact=redact, run_id=run_id, source=source)
            if fmt == "deepseek":
                return parse_deepseek_trajectory(sample, redact=redact, run_id=run_id or path_or_obj.stem, source=source or f"deepseek:{path_or_obj.name}")
            if fmt == "openhands":
                return parse_openhands_trajectory(sample, redact=redact, run_id=run_id or path_or_obj.stem, source=source or f"openhands:{path_or_obj.name}")
            if fmt == "otel_genai":
                return parse_otel_genai_trajectory(sample, redact=redact, run_id=run_id or path_or_obj.stem, source=source or f"otel:{path_or_obj.name}")
            meta_generic: dict[str, Any] = {}
            remember_source_name(meta_generic, run_id or path_or_obj.stem)
            return TrajectoryRecord(
                run_id=_resolve_run_id(run_id, path_or_obj.stem),
                state=normalize_trajectory_state(sample, redact=redact),
                raw_state=_finalize_raw(sample, redact),
                source=source or f"jsonl:{path_or_obj.name}",
                agent_type=fmt if fmt != "generic" else "generic",
                metadata=meta_generic,
                format_detected=fmt,
            )

        obj = json.loads(path_or_obj.read_text(encoding="utf-8"))
        return parse_single_trajectory(
            obj,
            agent_hint=agent_hint,
            redact=redact,
            run_id=run_id,
            source=source or f"file:{path_or_obj.name}",
            fallback_id=path_or_obj.stem,
        )

    if isinstance(path_or_obj, str):
        stripped = path_or_obj.strip()
        if stripped.startswith(("{", "[")):
            try:
                parsed = json.loads(stripped)
                return parse_single_trajectory(parsed, agent_hint=agent_hint, redact=redact, run_id=run_id, source=source or "raw")
            except json.JSONDecodeError:
                pass
        lines = [json.loads(ln) for ln in stripped.splitlines() if ln.strip()]
        return parse_single_trajectory(lines, agent_hint=agent_hint, redact=redact, run_id=run_id, source=source or "raw_jsonl")

    fmt = detect_trajectory_format(path_or_obj, force_harness=force_harness) if agent_hint == "auto" else agent_hint
    # Original names (dataset ids, instance ids, fallback labels) are kept as labels only.
    label = run_id or (
        path_or_obj.get("run_id") or path_or_obj.get("id") or path_or_obj.get("instance_id")
        if isinstance(path_or_obj, dict)
        else None
    )
    if not label and fallback_id and fallback_id != "traj-001":
        label = fallback_id
    src = source or fmt

    if fmt in _CUSTOM_PARSER_ADAPTERS:
        _, parse_fn = _CUSTOM_PARSER_ADAPTERS[fmt]
        rec = parse_fn(path_or_obj, redact=redact, run_id=label, source=src)
    elif fmt == "agent_event_stream":
        rec = parse_agent_event_stream(path_or_obj, redact=redact, run_id=label, source=src, fallback_id=fallback_id)
    elif fmt == "multi_agent_board":
        rec = parse_multi_agent_trajectory(path_or_obj, redact=redact, run_id=label, source=src)
    elif fmt == "antigravity":
        rec = parse_antigravity_transcript(path_or_obj, redact=redact, run_id=label, source=src, fallback_id=fallback_id)
    elif fmt == "claude_code":
        rec = parse_claude_code_session(path_or_obj, redact=redact, run_id=label, source=src)
    elif fmt == "codex_cli":
        rec = parse_codex_cli_rollout(path_or_obj, redact=redact, run_id=label, source=src)
    elif fmt == "codebuddy_cli":
        rec = parse_codebuddy_cli_session(path_or_obj, redact=redact, run_id=label, source=src)
    elif fmt == "swe_agent":
        rec = parse_swe_agent_traj(path_or_obj, redact=redact, run_id=None if run_id and not is_unique_trajectory_id(run_id) else run_id, source=src)
    elif fmt == "openhands":
        rec = parse_openhands_trajectory(path_or_obj, redact=redact, run_id=label, source=src)
    elif fmt == "deepseek":
        rec = parse_deepseek_trajectory(path_or_obj, redact=redact, run_id=label, source=src)
    elif fmt == "sharegpt":
        convs = path_or_obj["conversations"] if isinstance(path_or_obj, dict) else path_or_obj
        rec = parse_sharegpt_conversations(convs, redact=redact, run_id=str(label or "sharegpt-run"), source=src)
    elif fmt == "langsmith":
        rec = parse_langsmith_run(path_or_obj, redact=redact, run_id=label, source=src)
    elif fmt == "otel_genai":
        rec = parse_otel_genai_trajectory(path_or_obj, redact=redact, run_id=label, source=src)
    else:
        meta_generic = {}
        remember_source_name(meta_generic, label)
        rec = TrajectoryRecord(
            run_id=_resolve_run_id(run_id, label),
            state=normalize_trajectory_state(path_or_obj, redact=redact),
            raw_state=_finalize_raw(path_or_obj, redact),
            source=src,
            agent_type="atif" if fmt == "atif" else ("codex_cli" if fmt == "openai_responses" else fmt),
            metadata=meta_generic,
            format_detected=fmt,
        )
    if not is_unique_trajectory_id(rec.run_id):
        # A direct parser call without an allocated id: keep the name as a label.
        old_rid = rec.run_id
        rec.run_id = allocate_unique_id()
        if isinstance(rec.metadata, dict):
            remember_source_name(rec.metadata, old_rid)

    if isinstance(path_or_obj, dict):
        for k in ("model", "model_name", "agent", "agent_name", "harness", "source", "repo", "dataset", "cwd", "gitBranch", "version", "cli_version"):
            v = path_or_obj.get(k)
            if isinstance(v, str) and v.strip():
                dest_k = "model" if k == "model_name" else k
                rec.metadata.setdefault(dest_k, v.strip())
    return rec
