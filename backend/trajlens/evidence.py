"""Unicode-safe evidence path resolution and substring locator."""

from __future__ import annotations

import json
from typing import Any, Iterator

from .ir import build_conversation_ir, build_trace_index, resolve_item_id_for_path
from .models import ResolvedEvidence


def _walk_path(root: Any, path: list[Any]) -> Any:
    cur = root
    for seg in path:
        if isinstance(cur, list) and isinstance(seg, int) and 0 <= seg < len(cur):
            cur = cur[seg]
        elif isinstance(cur, dict) and seg in cur:
            cur = cur[seg]
        else:
            return None
    return cur


def iter_string_leaves(obj: Any, prefix: list[Any] | None = None) -> Iterator[tuple[list[Any], str]]:
    """Yield `(path, string_value)` for every string leaf in a nested trajectory state."""
    base = [] if prefix is None else prefix
    if isinstance(obj, str):
        yield base, obj
    elif isinstance(obj, dict):
        for k, v in obj.items():
            yield from iter_string_leaves(v, [*base, k])
    elif isinstance(obj, list):
        for idx, item in enumerate(obj):
            yield from iter_string_leaves(item, [*base, idx])


def _find_substring_span(text: str, quote: str) -> tuple[int, int] | None:
    if not quote:
        return None
    idx = text.find(quote)
    if idx >= 0:
        return idx, idx + len(quote)
    idx_lower = text.lower().find(quote.lower())
    if idx_lower >= 0:
        return idx_lower, idx_lower + len(quote)
    return None


def locate_quote_in_state(
    state: Any,
    quote: str,
    preferred_path: list[Any] | None = None,
) -> tuple[list[Any], int, int] | None:
    """
    Locate `quote` inside `state` and return `(path, start, end)` using Unicode code-point offsets.
    Checks `preferred_path` (or its subtree) first, then falls back to scanning all string leaves.
    """
    if not quote or not isinstance(quote, str):
        return None

    if preferred_path:
        target = _walk_path(state, preferred_path)
        if isinstance(target, str):
            span = _find_substring_span(target, quote)
            if span is not None:
                return list(preferred_path), span[0], span[1]
        elif target is not None:
            for sub_path, leaf_text in iter_string_leaves(target, list(preferred_path)):
                span = _find_substring_span(leaf_text, quote)
                if span is not None:
                    return sub_path, span[0], span[1]

    for leaf_path, leaf_text in iter_string_leaves(state):
        span = _find_substring_span(leaf_text, quote)
        if span is not None:
            return leaf_path, span[0], span[1]

    return None


def resolve_evidence_for_answer(
    state: dict[str, Any] | list[dict[str, Any]],
    answer_obj: dict[str, Any],
    context_chars: int = 36,
    trace_index: dict[str, Any] | None = None,
) -> list[ResolvedEvidence]:
    """Walk `evidence[].sources[].path` and slice by Unicode code points, attaching `item_id`."""
    passages = answer_obj.get("evidence", []) or []
    if not passages:
        return []
    t_idx = trace_index if trace_index is not None else build_trace_index(state, build_conversation_ir(state))
    by_id = t_idx.get("by_id") or {}

    resolved: list[ResolvedEvidence] = []
    for passage in passages:
        quoted_text = str(passage.get("text", ""))
        score = float(passage.get("score", 0.0))
        sources = passage.get("sources", []) or []

        if not sources and quoted_text:
            located = locate_quote_in_state(state, quoted_text)
            if located is not None:
                sources = [{"path": located[0], "start": located[1], "end": located[2]}]

        for src in sources:
            if "path" in src and "message" in src:
                path = [src["message"], *src["path"]]
            elif "path" in src:
                path = list(src["path"])
            elif "message" in src:
                path = [src["message"], "content"]
            else:
                path = []

            start = src.get("start")
            end = src.get("end")
            target_val = _walk_path(state, path)

            excerpt: str | None = None
            preview: str | None = None
            if isinstance(target_val, str) and isinstance(start, int) and isinstance(end, int):
                excerpt = target_val[start:end]
                left = max(0, start - context_chars)
                right = min(len(target_val), end + context_chars)
                preview = (
                    f"{'…' if left > 0 else ''}"
                    f"{target_val[left:start]}[[{excerpt}]]{target_val[end:right]}"
                    f"{'…' if right < len(target_val) else ''}"
                )
            elif target_val is not None:
                excerpt = json.dumps(target_val, ensure_ascii=False)
                preview = excerpt[: 2 * context_chars]

            raw_iid = str(src.get("item_id") or "").strip()
            if raw_iid and raw_iid in by_id:
                item_id: str | None = raw_iid
                step_indices = list(by_id[raw_iid].get("source_step_indices") or [])
            else:
                item_id, step_indices = resolve_item_id_for_path(
                    t_idx,
                    path,
                    quote=excerpt or quoted_text,
                )

            resolved.append(
                ResolvedEvidence(
                    quoted_text=quoted_text,
                    score=score,
                    path=path,
                    start=start,
                    end=end,
                    resolved_excerpt=excerpt,
                    context_preview=preview,
                    item_id=item_id,
                    step_indices=step_indices,
                )
            )
    return resolved
