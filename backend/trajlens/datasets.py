"""Versioned Golden Dataset curation & JSONL/Parquet export from human annotations."""

from __future__ import annotations

import copy
import json
import tempfile
import time
import uuid
from pathlib import Path
from typing import Any

from .behavioral_diff import classify_trajectory_outcome
from .ir import _flatten_ir_items, build_conversation_ir
from .models import TrajectoryRecord


def create_dataset_record(name: str, description: str = "") -> dict[str, Any]:
    """Create a new versioned Golden Dataset dictionary."""
    clean_name = str(name or "").strip()
    if not clean_name:
        raise ValueError("Dataset name cannot be empty.")
    now = time.time()
    return {
        "id": f"ds_{uuid.uuid4().hex[:8]}",
        "name": clean_name[:80],
        "description": str(description or "").strip()[:300],
        "version": 1,
        "created_at": now,
        "updated_at": now,
        "items": [],
    }


def _sorted_bookmarks(raw_bm: Any) -> list[dict[str, Any]]:
    if not isinstance(raw_bm, dict):
        return []
    out: list[dict[str, Any]] = []
    for k, val in raw_bm.items():
        try:
            s_idx = int(k)
        except (TypeError, ValueError):
            continue
        note = str((val.get("note") if isinstance(val, dict) else val) or "").strip()
        out.append({"step_index": s_idx, "note": note})
    out.sort(key=lambda x: x["step_index"])
    return out


def build_dataset_entry(
    rec: TrajectoryRecord,
    manual_review: dict[str, Any] | None = None,
    analysis: dict[str, Any] | None = None,
    audit: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Build a self-contained evaluation record combining trajectory state and human annotations."""
    mr = manual_review if isinstance(manual_review, dict) else {}
    verdict = str(mr.get("verdict") or "pending").strip().lower()
    if verdict not in ("pending", "pass", "fail", "needs_followup"):
        verdict = "pending"
    notes = str(mr.get("notes") or "").strip()
    bookmarks = _sorted_bookmarks(mr.get("bookmarks"))

    an = analysis or {}
    conv_ir = an.get("conversation_ir")
    if conv_ir is None:
        conv_ir = build_conversation_ir(
            rec.state,
            agent_type=rec.agent_type,
            format_detected=rec.format_detected,
        )
    flat_items = _flatten_ir_items(conv_ir)
    meta = rec.metadata if isinstance(rec.metadata, dict) else {}
    model = str(meta.get("model") or meta.get("model_name") or "").strip() or "unknown"

    rscan = an.get("reward_scan") if isinstance(an.get("reward_scan"), dict) else {}
    static_flags = [
        {
            "step": int(f.get("step") or 0),
            "type": str(f.get("type") or ""),
            "severity": str(f.get("severity") or ""),
        }
        for f in (rscan.get("flags") or [])[:12]
        if isinstance(f, dict)
    ]

    audit_summary: dict[str, Any] = {}
    if isinstance(audit, dict) and isinstance(audit.get("answers"), dict):
        for qid, ans in audit["answers"].items():
            if not isinstance(ans, dict):
                continue
            if isinstance(ans.get("noul"), (int, float)):
                audit_summary[str(qid)] = round(float(ans["noul"]), 4)
            elif "choice" in ans:
                audit_summary[str(qid)] = ans["choice"]
            elif "score" in ans:
                audit_summary[str(qid)] = ans["score"]

    return {
        "run_id": rec.run_id,
        "verdict": verdict,
        "notes": notes,
        "bookmarks": bookmarks,
        "agent_type": rec.agent_type or "generic",
        "model": model,
        "format_detected": rec.format_detected or "",
        "source": rec.source or "",
        "outcome": classify_trajectory_outcome(rec, mr),
        "step_count": len(flat_items),
        "static_flags": static_flags,
        "audit_summary": audit_summary,
        "state": copy.deepcopy(rec.state),
        "added_at": time.time(),
    }


def promote_runs_into_dataset(
    dataset: dict[str, Any],
    run_ids: list[str],
    records: dict[str, TrajectoryRecord],
    manual_reviews: dict[str, dict[str, Any]] | None = None,
    analysis_map: dict[str, dict[str, Any]] | None = None,
    audit_results: dict[str, dict[str, Any]] | None = None,
) -> tuple[dict[str, Any], int]:
    """Upsert trajectory records into `dataset`, bumping its version when modified."""
    mr_map = manual_reviews or {}
    amap = analysis_map or {}
    aud_map = audit_results or {}
    items: list[dict[str, Any]] = list(dataset.get("items") or [])
    by_run = {str(it.get("run_id") or ""): idx for idx, it in enumerate(items)}

    promoted = 0
    for rid in run_ids:
        rec = records.get(rid)
        if rec is None:
            continue
        entry = build_dataset_entry(
            rec,
            manual_review=mr_map.get(rid),
            analysis=amap.get(rid),
            audit=aud_map.get(rid),
        )
        if rid in by_run:
            items[by_run[rid]] = entry
        else:
            by_run[rid] = len(items)
            items.append(entry)
        promoted += 1

    if promoted > 0:
        dataset["items"] = items
        dataset["version"] = int(dataset.get("version") or 1) + 1
        dataset["updated_at"] = time.time()
    return dataset, promoted


def summarize_dataset(dataset: dict[str, Any]) -> dict[str, Any]:
    """Return lightweight Golden Dataset metadata for UI rendering (without heavy `state`)."""
    items = list(dataset.get("items") or [])
    verdict_counts = {"pending": 0, "pass": 0, "fail": 0, "needs_followup": 0}
    light_items: list[dict[str, Any]] = []
    for it in items:
        if not isinstance(it, dict):
            continue
        v = str(it.get("verdict") or "pending")
        if v not in verdict_counts:
            v = "pending"
        verdict_counts[v] += 1
        light_items.append({
            "run_id": str(it.get("run_id") or ""),
            "verdict": v,
            "notes": str(it.get("notes") or ""),
            "bookmark_count": len(it.get("bookmarks") or []),
            "agent_type": str(it.get("agent_type") or ""),
            "model": str(it.get("model") or ""),
            "step_count": int(it.get("step_count") or 0),
            "outcome": str(it.get("outcome") or "unknown"),
            "added_at": it.get("added_at"),
        })
    return {
        "id": str(dataset.get("id") or ""),
        "name": str(dataset.get("name") or ""),
        "description": str(dataset.get("description") or ""),
        "version": int(dataset.get("version") or 1),
        "created_at": dataset.get("created_at"),
        "updated_at": dataset.get("updated_at"),
        "item_count": len(light_items),
        "verdict_counts": verdict_counts,
        "items": light_items,
    }


def export_dataset_jsonl(dataset: dict[str, Any]) -> bytes:
    """Serialize a Golden Dataset as UTF-8 JSONL lines."""
    ds_id = str(dataset.get("id") or "")
    ds_name = str(dataset.get("name") or "")
    ds_ver = int(dataset.get("version") or 1)
    lines: list[str] = []
    for it in dataset.get("items") or []:
        if not isinstance(it, dict):
            continue
        row = {
            "dataset_id": ds_id,
            "dataset_name": ds_name,
            "dataset_version": ds_ver,
            **it,
        }
        lines.append(json.dumps(row, ensure_ascii=False))
    text = ("\n".join(lines) + "\n") if lines else ""
    return text.encode("utf-8")


def export_dataset_parquet(dataset: dict[str, Any]) -> bytes:
    """Export a Golden Dataset to a Zstd-compressed Parquet file using DuckDB."""
    try:
        import duckdb  # type: ignore
    except ImportError as exc:
        raise RuntimeError("DuckDB is required to export Parquet datasets.") from exc

    ds_id = str(dataset.get("id") or "")
    ds_name = str(dataset.get("name") or "")
    ds_ver = int(dataset.get("version") or 1)
    rows_to_write: list[tuple[Any, ...]] = []
    for it in dataset.get("items") or []:
        if not isinstance(it, dict):
            continue
        rows_to_write.append((
            ds_id,
            ds_name,
            ds_ver,
            str(it.get("run_id") or ""),
            str(it.get("verdict") or "pending"),
            str(it.get("notes") or ""),
            json.dumps(it.get("bookmarks") or [], ensure_ascii=False),
            str(it.get("agent_type") or ""),
            str(it.get("model") or ""),
            str(it.get("format_detected") or ""),
            str(it.get("source") or ""),
            str(it.get("outcome") or ""),
            int(it.get("step_count") or 0),
            json.dumps(it.get("static_flags") or [], ensure_ascii=False),
            json.dumps(it.get("audit_summary") or {}, ensure_ascii=False),
            json.dumps(it.get("state") or {}, ensure_ascii=False),
            float(it.get("added_at") or 0.0),
        ))

    with tempfile.TemporaryDirectory(prefix="trajlens_ds_") as tmp_dir:
        pq_path = Path(tmp_dir) / "dataset.parquet"
        con = duckdb.connect(":memory:")
        try:
            con.execute(
                """
                CREATE TABLE golden_items (
                    dataset_id VARCHAR,
                    dataset_name VARCHAR,
                    dataset_version INTEGER,
                    run_id VARCHAR,
                    verdict VARCHAR,
                    notes VARCHAR,
                    bookmarks_json VARCHAR,
                    agent_type VARCHAR,
                    model VARCHAR,
                    format_detected VARCHAR,
                    source VARCHAR,
                    outcome VARCHAR,
                    step_count INTEGER,
                    static_flags_json VARCHAR,
                    audit_summary_json VARCHAR,
                    state_json VARCHAR,
                    added_at DOUBLE
                )
                """
            )
            if rows_to_write:
                con.executemany(
                    "INSERT INTO golden_items VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                    rows_to_write,
                )
            esc_path = str(pq_path).replace("'", "''")
            con.execute(f"COPY golden_items TO '{esc_path}' (FORMAT PARQUET, COMPRESSION ZSTD)")
        finally:
            con.close()
        return pq_path.read_bytes()
