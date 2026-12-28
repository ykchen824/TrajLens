"""OpenObserve-inspired offline Explorer engine: Facets, Pattern Clustering, and Read-Only SQL."""

from __future__ import annotations

import math
import re
import time
from collections import Counter
from typing import Any

from .behavioral_diff import classify_trajectory_outcome
from .ir import _flatten_ir_items, build_conversation_ir
from .models import TrajectoryRecord

_RE_URL = re.compile(r"https?://[^\s'\"<>]+", re.IGNORECASE)
_RE_HEX = re.compile(r"\b(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{12,64})\b", re.IGNORECASE)
_RE_TS = re.compile(r"\b\d{4}-\d{2}-\d{2}[T\s]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?\b")
_RE_PATH = re.compile(r"(?:[A-Za-z]:\\|/)[\w.\-\\/]+(?::\d+)?|\b[\w\-]+(?:/[\w.\-]+)+(?::\d+)?")
_RE_QUOTED = re.compile(r'"[^"\n]{2,80}"|\'[^\'\n]{2,80}\'')
_RE_NUM = re.compile(r"\b\d+(?:\.\d+)?\b")
_RE_SPACE = re.compile(r"\s+")

_DISALLOWED_SQL_RE = re.compile(
    r"\b(INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|REPLACE|TRUNCATE|ATTACH|DETACH|COPY|EXPORT|IMPORT|PRAGMA|CALL|INSTALL|LOAD)\b",
    re.IGNORECASE,
)


def _norm_manual_verdict(mr: Any) -> str:
    if isinstance(mr, dict):
        v = str(mr.get("verdict") or "").strip().lower()
        if v in ("pending", "pass", "fail", "needs_followup"):
            return v
    return "pending"


def _step_target_str(node: dict[str, Any]) -> str:
    tgt = str(node.get("target") or "").strip()
    if tgt:
        return tgt
    return str(node.get("title") or "").strip()


def build_explorer_rows(
    records: dict[str, TrajectoryRecord] | list[TrajectoryRecord],
    analysis_map: dict[str, dict[str, Any]] | None = None,
    manual_reviews: dict[str, Any] | None = None,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """Flatten workspace trajectories & steps into normalized Explorer rows."""
    recs = list(records.values()) if isinstance(records, dict) else list(records)
    amap = analysis_map or {}
    mr_map = manual_reviews or {}

    traj_rows: list[dict[str, Any]] = []
    step_rows: list[dict[str, Any]] = []

    for traj_ord, rec in enumerate(recs):
        bundle = amap.get(rec.run_id) or {}
        conv_ir = bundle.get("conversation_ir")
        if conv_ir is None:
            conv_ir = build_conversation_ir(
                rec.state,
                agent_type=rec.agent_type,
                format_detected=rec.format_detected,
            )
        eff = bundle.get("efficiency") or {}
        meta = rec.metadata if isinstance(rec.metadata, dict) else {}
        model = str(meta.get("model") or meta.get("model_name") or "").strip() or "unknown"
        mr = mr_map.get(rec.run_id)
        outcome = classify_trajectory_outcome(rec, mr)
        manual_verdict = _norm_manual_verdict(mr)

        flat_items = _flatten_ir_items(conv_ir)
        err_cnt = 0
        tool_cnt = 0
        for item in flat_items:
            kind = str(item.get("kind") or "item")
            is_err = str(item.get("status") or "").lower() == "error"
            if kind == "action":
                tool_cnt += 1
            if is_err:
                err_cnt += 1
            role = "tool" if kind == "action" else ("assistant" if kind in ("thought", "reply") else kind)
            tool_name = str(item.get("tool_name") or "").strip()
            target = _step_target_str(item)
            if kind == "action":
                in_txt = str(item.get("input_text") or "").strip()
                out_txt = str(item.get("output_text") or "").strip()
                content = f"{tool_name} {in_txt}\n{out_txt}".strip()
                preview = out_txt or in_txt or target
            else:
                content = str(item.get("text") or item.get("preview") or "").strip()
                preview = content

            step_rows.append({
                "traj_ord": traj_ord,
                "run_id": rec.run_id,
                "agent_type": rec.agent_type or "generic",
                "model": model,
                "format": rec.format_detected or "",
                "outcome": outcome,
                "manual_verdict": manual_verdict,
                "step_index": int(item.get("primary_step_index") or 0),
                "item_id": str(item.get("item_id") or ""),
                "kind": kind,
                "role": role,
                "tool_name": tool_name,
                "target": target,
                "is_error": is_err,
                "content": content,
                "output_preview": preview[:240],
            })

        traj_rows.append({
            "run_id": rec.run_id,
            "agent_type": rec.agent_type or "generic",
            "model": model,
            "format": rec.format_detected or "",
            "source": rec.source or "",
            "step_count": len(flat_items),
            "outcome": outcome,
            "manual_verdict": manual_verdict,
            "error_count": err_cnt,
            "tool_count": tool_cnt,
            "efficiency_score": int(eff.get("efficiency_score") or 0),
        })

    return traj_rows, step_rows


def _build_facet_group(
    rows: list[dict[str, Any]],
    fields: list[tuple[str, str]],
) -> list[dict[str, Any]]:
    total = len(rows)
    out: list[dict[str, Any]] = []
    for field, scope in fields:
        counts: Counter[str] = Counter()
        for r in rows:
            val = r.get(field)
            if isinstance(val, bool):
                key = "true" if val else "false"
            else:
                key = str(val or "").strip()
            if not key:
                continue
            counts[key] += 1
        vals = [
            {
                "value": k,
                "count": c,
                "pct": round((c / total) * 100, 1) if total > 0 else 0.0,
            }
            for k, c in counts.most_common(12)
        ]
        out.append({
            "field": field,
            "scope": scope,
            "cardinality": len(counts),
            "values": vals,
        })
    return out


def compute_facets(
    step_rows: list[dict[str, Any]],
    traj_rows: list[dict[str, Any]],
) -> dict[str, list[dict[str, Any]]]:
    """Compute Key Fields (trajectory-level) and Tool Fields (step-level) facet distributions."""
    return {
        "key_fields": _build_facet_group(
            traj_rows,
            [
                ("agent_type", "trajectory"),
                ("model", "trajectory"),
                ("outcome", "trajectory"),
                ("manual_verdict", "trajectory"),
                ("format", "trajectory"),
            ],
        ),
        "tool_fields": _build_facet_group(
            step_rows,
            [
                ("role", "step"),
                ("tool_name", "step"),
                ("is_error", "step"),
            ],
        ),
    }


def _normalize_filters(raw_filters: dict[str, Any] | None) -> dict[str, set[str]]:
    out: dict[str, set[str]] = {}
    if not isinstance(raw_filters, dict):
        return out
    for k, v in raw_filters.items():
        field = str(k or "").strip()
        if not field:
            continue
        if isinstance(v, list):
            vals = {str(x).strip().lower() for x in v if str(x).strip()}
        else:
            s = str(v or "").strip().lower()
            vals = {s} if s else set()
        if vals:
            out[field] = vals
    return out


def _row_matches_filters(
    row: dict[str, Any],
    filters: dict[str, set[str]],
    only_errors: bool = False,
) -> bool:
    if only_errors and not row.get("is_error"):
        return False
    for field, allowed in filters.items():
        val = row.get(field)
        sval = ("true" if val else "false") if isinstance(val, bool) else str(val or "").strip().lower()
        if sval not in allowed:
            return False
    return True


def search_explorer_events(
    records: dict[str, TrajectoryRecord] | list[TrajectoryRecord],
    analysis_map: dict[str, dict[str, Any]] | None = None,
    manual_reviews: dict[str, Any] | None = None,
    *,
    query: str = "",
    filters: dict[str, Any] | None = None,
    only_errors: bool = False,
    limit: int = 100,
    store: Any = None,
) -> dict[str, Any]:
    """Search flattened step events with structured facets and optional full-text store prefiltering."""
    t0 = time.perf_counter()
    traj_rows, step_rows = build_explorer_rows(records, analysis_map, manual_reviews)
    facets = compute_facets(step_rows, traj_rows)

    norm_filters = _normalize_filters(filters)
    q_clean = (query or "").strip()
    q_low = q_clean.lower()

    store_hits: set[tuple[str, int]] | None = None
    backend_id = getattr(store, "backend_id", "memory") if store is not None else "memory"
    if q_clean and store is not None and hasattr(store, "search_steps"):
        try:
            raw_hits = store.search_steps(q_clean, limit=200)
            if raw_hits:
                store_hits = {(str(h["run_id"]), int(h["step_index"])) for h in raw_hits}
        except Exception:
            store_hits = None

    matched: list[dict[str, Any]] = []
    for row in step_rows:
        if not _row_matches_filters(row, norm_filters, only_errors=only_errors):
            continue
        if q_low:
            in_store = store_hits is not None and (row["run_id"], row["step_index"]) in store_hits
            if not in_store:
                hay = f"{row['run_id']} {row['tool_name']} {row['target']} {row['content']}".lower()
                if q_low not in hay:
                    continue
        matched.append({
            "run_id": row["run_id"],
            "agent_type": row["agent_type"],
            "model": row["model"],
            "outcome": row["outcome"],
            "manual_verdict": row["manual_verdict"],
            "step_index": row["step_index"],
            "item_id": row["item_id"],
            "kind": row["kind"],
            "role": row["role"],
            "tool_name": row["tool_name"],
            "target": row["target"],
            "is_error": row["is_error"],
            "snippet": row["output_preview"],
        })

    cap = max(1, min(int(limit or 100), 300))
    elapsed_ms = round((time.perf_counter() - t0) * 1000, 2)
    return {
        "ok": True,
        "elapsed_ms": elapsed_ms,
        "backend": backend_id,
        "total_trajectories": len(traj_rows),
        "total_events": len(step_rows),
        "matched_count": len(matched),
        "events": matched[:cap],
        "facets": facets,
        "applied_filters": {k: sorted(v) for k, v in norm_filters.items()},
    }


def _templateize_message(text: str, tool_name: str = "") -> str:
    """Replace dynamic tokens with typed placeholders cleanly (Drain-inspired masking)."""
    lines = [ln.strip() for ln in (text or "").splitlines() if ln.strip()]
    head = " ".join(lines[:2])[:260]
    if not head and tool_name:
        head = f"{tool_name}()"
    s = _RE_URL.sub("<URL>", head)
    s = _RE_TS.sub("<TS>", s)
    s = _RE_HEX.sub("<HEX>", s)
    s = _RE_PATH.sub("<PATH>", s)
    s = _RE_QUOTED.sub("<STR>", s)
    s = _RE_NUM.sub("<NUM>", s)
    s = _RE_SPACE.sub(" ", s).strip()
    return s[:180] or "<EMPTY>"


def cluster_trajectory_patterns(
    records: dict[str, TrajectoryRecord] | list[TrajectoryRecord],
    analysis_map: dict[str, dict[str, Any]] | None = None,
    manual_reviews: dict[str, Any] | None = None,
    *,
    query: str = "",
    filters: dict[str, Any] | None = None,
    scope: str = "errors",
    max_patterns: int = 40,
) -> dict[str, Any]:
    """Deterministically cluster step outputs/errors into recurring structural templates."""
    t0 = time.perf_counter()
    traj_rows, step_rows = build_explorer_rows(records, analysis_map, manual_reviews)
    facets = compute_facets(step_rows, traj_rows)

    norm_filters = _normalize_filters(filters)
    q_low = (query or "").strip().lower()
    scope_clean = (scope or "errors").strip().lower()
    if scope_clean not in ("errors", "tools", "all"):
        scope_clean = "errors"

    filtered: list[dict[str, Any]] = []
    for row in step_rows:
        if not _row_matches_filters(row, norm_filters, only_errors=False):
            continue
        if scope_clean == "errors" and not row["is_error"]:
            continue
        if scope_clean == "tools" and row["kind"] != "action":
            continue
        if q_low:
            hay = f"{row['tool_name']} {row['target']} {row['content']}".lower()
            if q_low not in hay:
                continue
        filtered.append(row)

    total_scanned = len(filtered)
    total_trajs = max(1, len(traj_rows))
    bins = 8
    clusters: dict[tuple[str, str], dict[str, Any]] = {}

    for row in filtered:
        raw_txt = row["output_preview"] or row["content"]
        tmpl = _templateize_message(raw_txt, tool_name=row["tool_name"])
        level = "error" if row["is_error"] else ("tool" if row["kind"] == "action" else "info")
        sig = (level, tmpl)
        grp = clusters.get(sig)
        if grp is None:
            grp = {
                "pattern_id": f"pat-{len(clusters) + 1:03d}",
                "level": level,
                "template": tmpl,
                "count": 0,
                "run_ids": set(),
                "tools": Counter(),
                "bins": [0] * bins,
                "samples": [],
            }
            clusters[sig] = grp
        grp["count"] += 1
        grp["run_ids"].add(row["run_id"])
        if row["tool_name"]:
            grp["tools"][row["tool_name"]] += 1
        b_idx = min(bins - 1, int((row["traj_ord"] / total_trajs) * bins))
        grp["bins"][b_idx] += 1
        if len(grp["samples"]) < 10:
            grp["samples"].append({
                "run_id": row["run_id"],
                "step_index": row["step_index"],
                "item_id": row["item_id"],
                "tool_name": row["tool_name"],
                "snippet": row["output_preview"][:160],
            })

    patterns_out: list[dict[str, Any]] = []
    for grp in sorted(clusters.values(), key=lambda g: (-g["count"], -len(g["run_ids"]), g["template"])):
        max_b = max(1, max(grp["bins"]))
        norm_bars = [round(b / max_b, 2) for b in grp["bins"]]
        top_tool = grp["tools"].most_common(1)[0][0] if grp["tools"] else ""
        patterns_out.append({
            "pattern_id": grp["pattern_id"],
            "level": grp["level"],
            "template": grp["template"],
            "count": grp["count"],
            "pct": round((grp["count"] / total_scanned) * 100, 1) if total_scanned > 0 else 0.0,
            "run_count": len(grp["run_ids"]),
            "top_tool": top_tool,
            "mini_bars": norm_bars,
            "samples": grp["samples"],
        })

    cap = max(1, min(int(max_patterns or 40), 100))
    elapsed_ms = round((time.perf_counter() - t0) * 1000, 2)
    return {
        "ok": True,
        "elapsed_ms": elapsed_ms,
        "scope": scope_clean,
        "total_scanned": total_scanned,
        "pattern_count": len(patterns_out),
        "patterns": patterns_out[:cap],
        "facets": facets,
    }


def _strip_leading_sql_comments(sql: str) -> str:
    s = (sql or "").strip()
    while True:
        if s.startswith("--"):
            nl = s.find("\n")
            s = s[nl + 1 :].lstrip() if nl >= 0 else ""
        elif s.startswith("/*"):
            end = s.find("*/")
            s = s[end + 2 :].lstrip() if end >= 0 else ""
        else:
            break
    return s


def run_explorer_sql(
    sql: str,
    records: dict[str, TrajectoryRecord] | list[TrajectoryRecord],
    analysis_map: dict[str, dict[str, Any]] | None = None,
    manual_reviews: dict[str, Any] | None = None,
    *,
    max_rows: int = 200,
) -> dict[str, Any]:
    """Execute a read-only SQL query over workspace trajectories and steps via in-memory DuckDB."""
    clean = _strip_leading_sql_comments(sql)
    if not clean:
        raise ValueError("SQL query cannot be empty")
    if ";" in clean.rstrip(";"):
        raise ValueError("Only a single read-only SQL statement is allowed")
    clean = clean.rstrip(";").strip()
    first_kw = clean.split(None, 1)[0].upper()
    if first_kw not in ("SELECT", "WITH", "EXPLAIN", "DESCRIBE", "SHOW"):
        raise ValueError(f"Only read-only SELECT/WITH/DESCRIBE/SHOW queries are allowed (got {first_kw})")
    if _DISALLOWED_SQL_RE.search(clean):
        raise ValueError("Mutating or filesystem SQL keywords are not permitted in Explorer")

    import duckdb

    t0 = time.perf_counter()
    traj_rows, step_rows = build_explorer_rows(records, analysis_map, manual_reviews)
    conn = duckdb.connect(":memory:")
    try:
        conn.execute(
            """
            CREATE TABLE trajectories (
                run_id VARCHAR,
                agent_type VARCHAR,
                model VARCHAR,
                format VARCHAR,
                source VARCHAR,
                step_count INTEGER,
                outcome VARCHAR,
                manual_verdict VARCHAR,
                error_count INTEGER,
                tool_count INTEGER,
                efficiency_score INTEGER
            )
            """
        )
        if traj_rows:
            conn.executemany(
                "INSERT INTO trajectories VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                [
                    [
                        r["run_id"],
                        r["agent_type"],
                        r["model"],
                        r["format"],
                        r["source"],
                        r["step_count"],
                        r["outcome"],
                        r["manual_verdict"],
                        r["error_count"],
                        r["tool_count"],
                        r["efficiency_score"],
                    ]
                    for r in traj_rows
                ],
            )

        conn.execute(
            """
            CREATE TABLE steps (
                run_id VARCHAR,
                agent_type VARCHAR,
                model VARCHAR,
                outcome VARCHAR,
                manual_verdict VARCHAR,
                step_index INTEGER,
                item_id VARCHAR,
                kind VARCHAR,
                role VARCHAR,
                tool_name VARCHAR,
                target VARCHAR,
                is_error BOOLEAN,
                content VARCHAR
            )
            """
        )
        if step_rows:
            conn.executemany(
                "INSERT INTO steps VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                [
                    [
                        r["run_id"],
                        r["agent_type"],
                        r["model"],
                        r["outcome"],
                        r["manual_verdict"],
                        r["step_index"],
                        r["item_id"],
                        r["kind"],
                        r["role"],
                        r["tool_name"],
                        r["target"],
                        r["is_error"],
                        r["content"][:4000],
                    ]
                    for r in step_rows
                ],
            )

        cur = conn.execute(clean)
        cols = [d[0] for d in (cur.description or [])]
        cap = max(1, min(int(max_rows or 200), 500))
        fetched = cur.fetchmany(cap + 1)
        truncated = len(fetched) > cap
        rows_out: list[list[Any]] = []
        for tup in fetched[:cap]:
            row_vals: list[Any] = []
            for v in tup:
                if v is None or isinstance(v, (bool, int, str)):
                    row_vals.append(v)
                elif isinstance(v, float):
                    row_vals.append(None if math.isnan(v) or math.isinf(v) else round(v, 4))
                else:
                    row_vals.append(str(v))
            rows_out.append(row_vals)
        elapsed_ms = round((time.perf_counter() - t0) * 1000, 2)
        return {
            "ok": True,
            "elapsed_ms": elapsed_ms,
            "columns": cols,
            "rows": rows_out,
            "row_count": len(rows_out),
            "truncated": truncated,
        }
    finally:
        conn.close()
