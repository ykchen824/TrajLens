"""Pluggable open-source local high-performance trajectory storage backends.

Built around columnar payloads, late materialization, and inverted full-text
step indexes, TrajLens supports four zero-daemon, embedded local storage engines:

1. ``sqlite_fts`` (Public Domain, built-in): SQLite WAL + zlib late-materialized
   payloads + FTS5 BM25 inverted step index.
2. ``duckdb`` (MIT): In-process columnar OLAP engine with vectorized step
   search and native Parquet export.
3. ``lancedb`` (Apache-2.0): Rust + Apache DataFusion + Lance columnar format +
   Tantivy full-text index.
4. ``vortex`` (Apache-2.0): Linux Foundation Vortex columnar payload files
   paired with a sibling SQLite metadata & FTS5 inverted index.
"""

from __future__ import annotations

import abc
import dataclasses
import importlib.metadata
import importlib.util
import json
import re
import shutil
import sqlite3
import threading
import time
import zlib
from pathlib import Path
from typing import Any

from .models import QuestionSpec, TrajectoryRecord

_ZLIB_MAGIC = b"ZL1\x00"


def _json_dumps(obj: Any) -> str:
    return json.dumps(obj, ensure_ascii=False)


def _compress_json(obj: Any) -> tuple[bytes, int]:
    raw_bytes = _json_dumps(obj).encode("utf-8")
    comp = _ZLIB_MAGIC + zlib.compress(raw_bytes, level=6)
    return comp, len(raw_bytes)


def _decompress_json(blob: bytes | memoryview | str | None) -> Any:
    if blob is None:
        return None
    if isinstance(blob, str):
        return json.loads(blob)
    raw = bytes(blob)
    if raw.startswith(_ZLIB_MAGIC):
        raw = zlib.decompress(raw[len(_ZLIB_MAGIC) :])
    return json.loads(raw.decode("utf-8"))


def _dir_size_bytes(path: Path) -> int:
    if not path.exists():
        return 0
    if path.is_file():
        total = path.stat().st_size
        for suffix in ("-wal", "-shm"):
            side = Path(str(path) + suffix)
            if side.is_file():
                total += side.stat().st_size
        return total
    return sum(p.stat().st_size for p in path.rglob("*") if p.is_file())


def _extract_step_text_and_tool(step: Any) -> tuple[str, str, str]:
    """Return ``(role, tool_name, searchable_text)`` from a raw/normalized step."""
    if not isinstance(step, dict):
        return "step", "", str(step or "")

    role = str(
        step.get("role")
        or step.get("from")
        or step.get("author")
        or step.get("speaker")
        or step.get("type")
        or "step"
    ).strip()
    tool_names: list[str] = []
    parts: list[str] = []

    if isinstance(step.get("name"), str) and step["name"]:
        tool_names.append(step["name"])

    for key in ("text", "thought", "reasoning", "reasoning_content", "action", "observation", "output", "input"):
        val = step.get(key)
        if isinstance(val, str) and val.strip():
            parts.append(val)

    content = step.get("content")
    if isinstance(content, str) and content.strip():
        parts.append(content)
    elif isinstance(content, list):
        for blk in content:
            if isinstance(blk, str) and blk.strip():
                parts.append(blk)
            elif isinstance(blk, dict):
                if isinstance(blk.get("name"), str) and blk["name"]:
                    tool_names.append(blk["name"])
                for k in ("text", "thinking", "reasoning", "content", "input", "output"):
                    v = blk.get(k)
                    if isinstance(v, str) and v.strip():
                        parts.append(v)
                if "args" in blk and blk["args"] is not None:
                    parts.append(_json_dumps(blk["args"]))

    tool_calls = step.get("tool_calls")
    if isinstance(tool_calls, list):
        for tc in tool_calls:
            if not isinstance(tc, dict):
                continue
            fn = tc.get("function") if isinstance(tc.get("function"), dict) else tc
            if isinstance(fn.get("name"), str) and fn["name"]:
                tool_names.append(fn["name"])
            args_val = fn.get("arguments") if "arguments" in fn else tc.get("args")
            if isinstance(args_val, str) and args_val.strip():
                parts.append(args_val)
            elif args_val is not None:
                parts.append(_json_dumps(args_val))

    if isinstance(step.get("arguments"), str) and step["arguments"].strip():
        parts.append(step["arguments"])

    if not parts:
        parts.append(_json_dumps(step))

    unique_tools = ", ".join(dict.fromkeys(t for t in tool_names if t))
    joined = "\n".join(parts)
    return role[:48], unique_tools[:128], joined


def extract_indexable_steps(rec: TrajectoryRecord) -> list[dict[str, Any]]:
    """Extract normalized step rows for full-text and columnar indexing."""
    state = rec.state
    if isinstance(state, list):
        raw_steps = state
    elif isinstance(state, dict):
        raw_steps = (
            state.get("messages")
            or state.get("input")
            or state.get("steps")
            or state.get("trajectory")
            or state.get("history")
            or []
        )
    else:
        raw_steps = []

    if not isinstance(raw_steps, list):
        return []

    rows: list[dict[str, Any]] = []
    for idx, st in enumerate(raw_steps):
        role, tool_name, content = _extract_step_text_and_tool(st)
        rows.append(
            {
                "run_id": rec.run_id,
                "agent_type": rec.agent_type,
                "step_idx": idx,
                "role": role,
                "tool_name": tool_name,
                "content": content,
            }
        )
    return rows


def _make_snippet(text: str, query: str, max_len: int = 180) -> str:
    clean = re.sub(r"\s+", " ", text or "").strip()
    if len(clean) <= max_len:
        return clean
    tokens = [t for t in re.split(r"\s+", query.strip()) if t]
    pos = -1
    lower = clean.lower()
    for tok in tokens:
        idx = lower.find(tok.lower())
        if idx >= 0:
            pos = idx
            break
    if pos < 0:
        return clean[:max_len] + "…"
    start = max(0, pos - 48)
    end = min(len(clean), start + max_len)
    prefix = "…" if start > 0 else ""
    suffix = "…" if end < len(clean) else ""
    return prefix + clean[start:end] + suffix


def _sanitize_fts5_query(query: str) -> str:
    tokens = re.findall(r"[A-Za-z0-9_\u4e00-\u9fff\u3040-\u30ff.-]+", query or "")
    if not tokens:
        return ""
    return " ".join('"' + t.replace('"', '""') + '"' for t in tokens[:12])


def _rules_to_dicts(rules: list[QuestionSpec]) -> list[dict[str, Any]]:
    return [dataclasses.asdict(r) for r in rules]


def _dicts_to_rules(raw_rules: Any) -> list[QuestionSpec] | None:
    if not isinstance(raw_rules, list):
        return None
    return [
        QuestionSpec(
            question_id=str(r["question_id"]),
            qtype=r["qtype"],
            instructions=str(r["instructions"]),
            criteria=r.get("criteria"),
            description=str(r.get("description") or ""),
        )
        for r in raw_rules
        if isinstance(r, dict)
    ]


class BaseTrajectoryStore(abc.ABC):
    """Abstract interface for TrajLens local trajectory storage engines."""

    backend_id: str = "base"

    @abc.abstractmethod
    def load_all(self) -> dict[str, Any]:
        """Load all workspace records, audits, diagnoses, translations, and rules."""

    @abc.abstractmethod
    def get_trajectory(self, run_id: str) -> TrajectoryRecord | None:
        """Late-materialized point lookup of a single trajectory."""

    @abc.abstractmethod
    def replace_trajectories(self, recs: list[TrajectoryRecord]) -> None:
        """Replace the entire trajectory set."""

    @abc.abstractmethod
    def upsert_trajectory(self, rec: TrajectoryRecord, sort_order: int | None = None) -> None:
        """Insert or update a single trajectory and re-index its steps."""

    @abc.abstractmethod
    def delete_trajectory(self, run_id: str) -> None:
        """Delete a trajectory and its associated audit/diagnosis/translation/index rows."""

    @abc.abstractmethod
    def search_steps(
        self,
        query: str,
        agent_type: str | None = None,
        role: str | None = None,
        limit: int = 50,
    ) -> list[dict[str, Any]]:
        """Full-text search across all indexed trajectory steps."""

    @abc.abstractmethod
    def save_audit(self, run_id: str, data: dict[str, Any]) -> None:
        """Persist audit result for a run."""

    @abc.abstractmethod
    def delete_audit(self, run_id: str) -> None:
        """Delete audit result for a run."""

    @abc.abstractmethod
    def save_diagnosis(self, run_id: str, data: dict[str, Any]) -> None:
        """Persist deep diagnosis for a run."""

    @abc.abstractmethod
    def delete_diagnosis(self, run_id: str) -> None:
        """Delete deep diagnosis for a run."""

    @abc.abstractmethod
    def save_translation(self, run_id: str, data: dict[str, Any]) -> None:
        """Persist translation map for a run."""

    @abc.abstractmethod
    def delete_translation(self, run_id: str) -> None:
        """Delete translation map for a run."""

    @abc.abstractmethod
    def save_rules(self, rules: list[QuestionSpec]) -> None:
        """Persist custom audit rules."""

    def get_kv(self, key: str, default: Any = None) -> Any:
        """Read a JSON-serializable key from workspace KV storage."""
        return default

    def set_kv(self, key: str, value: Any) -> None:
        """Write a JSON-serializable key to workspace KV storage."""

    @abc.abstractmethod
    def get_stats(self) -> dict[str, Any]:
        """Return storage engine telemetry (disk footprint, compression ratio, step count)."""

    @abc.abstractmethod
    def close(self) -> None:
        """Close open handles."""

    def export_snapshot(self) -> dict[str, Any]:
        """Export a complete lossless workspace snapshot for cross-backend migration."""
        return self.load_all()

    def import_snapshot(self, snapshot: dict[str, Any]) -> None:
        """Import a workspace snapshot into this store."""
        recs: list[TrajectoryRecord] = list(snapshot.get("records") or [])
        self.replace_trajectories(recs)
        for run_id, data in (snapshot.get("audit_results") or {}).items():
            self.save_audit(run_id, data)
        for run_id, data in (snapshot.get("diagnoses") or {}).items():
            self.save_diagnosis(run_id, data)
        for run_id, data in (snapshot.get("translations") or {}).items():
            self.save_translation(run_id, data)
        if snapshot.get("rules"):
            self.save_rules(snapshot["rules"])
        if snapshot.get("manual_reviews"):
            self.set_kv("manual_reviews", snapshot["manual_reviews"])
        if snapshot.get("explorer_saved_views"):
            self.set_kv("explorer_saved_views", snapshot["explorer_saved_views"])
        if snapshot.get("golden_datasets"):
            self.set_kv("golden_datasets", snapshot["golden_datasets"])


class SQLiteFTSTrajectoryStore(BaseTrajectoryStore):
    """SQLite WAL + zlib late-materialized payloads + FTS5 BM25 inverted step index."""

    backend_id = "sqlite_fts"

    def __init__(self, db_path: Path | str | None = None) -> None:
        self._lock = threading.Lock()
        raw_str = str(db_path).strip() if db_path is not None else ":memory:"
        if not raw_str or raw_str.lower() in (":memory:", "none"):
            self.db_path: Path | str = ":memory:"
            self._conn = sqlite3.connect(":memory:", check_same_thread=False)
        else:
            p = Path(raw_str).expanduser().resolve()
            p.parent.mkdir(parents=True, exist_ok=True)
            self.db_path = p
            self._conn = sqlite3.connect(str(p), check_same_thread=False, timeout=15.0)
            self._conn.execute("PRAGMA journal_mode=WAL")
            self._conn.execute("PRAGMA synchronous=NORMAL")

        self._conn.row_factory = sqlite3.Row
        self._init_schema()
        self._backfill_fts_if_needed()

    def _init_schema(self) -> None:
        with self._lock, self._conn:
            self._conn.executescript(
                """
                CREATE TABLE IF NOT EXISTS trajectories (
                    run_id TEXT PRIMARY KEY,
                    sort_order INTEGER NOT NULL,
                    agent_type TEXT NOT NULL,
                    source TEXT NOT NULL,
                    format_detected TEXT NOT NULL,
                    state_json TEXT NOT NULL,
                    raw_state_json TEXT,
                    metadata_json TEXT NOT NULL,
                    ground_truth_json TEXT NOT NULL,
                    updated_at REAL NOT NULL
                );
                CREATE TABLE IF NOT EXISTS trajectory_payloads (
                    run_id TEXT PRIMARY KEY,
                    state_z BLOB NOT NULL,
                    raw_state_z BLOB,
                    raw_bytes INTEGER NOT NULL,
                    compressed_bytes INTEGER NOT NULL,
                    updated_at REAL NOT NULL
                );
                CREATE VIRTUAL TABLE IF NOT EXISTS steps_fts USING fts5(
                    run_id UNINDEXED,
                    agent_type UNINDEXED,
                    step_idx UNINDEXED,
                    role,
                    tool_name,
                    content,
                    tokenize='unicode61'
                );
                CREATE TABLE IF NOT EXISTS audit_results (
                    run_id TEXT PRIMARY KEY,
                    data_json TEXT NOT NULL,
                    updated_at REAL NOT NULL
                );
                CREATE TABLE IF NOT EXISTS diagnoses (
                    run_id TEXT PRIMARY KEY,
                    data_json TEXT NOT NULL,
                    updated_at REAL NOT NULL
                );
                CREATE TABLE IF NOT EXISTS translations (
                    run_id TEXT PRIMARY KEY,
                    data_json TEXT NOT NULL,
                    updated_at REAL NOT NULL
                );
                CREATE TABLE IF NOT EXISTS kv_store (
                    key TEXT PRIMARY KEY,
                    value_json TEXT NOT NULL,
                    updated_at REAL NOT NULL
                );
                """
            )

    def _backfill_fts_if_needed(self) -> None:
        try:
            with self._lock, self._conn:
                traj_cnt = self._conn.execute("SELECT COUNT(*) FROM trajectories").fetchone()[0]
                if traj_cnt == 0:
                    return
                fts_cnt = self._conn.execute("SELECT COUNT(*) FROM steps_fts").fetchone()[0]
                if fts_cnt > 0:
                    return
                rows = self._conn.execute(
                    "SELECT run_id, agent_type, source, format_detected, state_json, raw_state_json, metadata_json, ground_truth_json FROM trajectories"
                ).fetchall()
                for r in rows:
                    rec = TrajectoryRecord(
                        run_id=r["run_id"],
                        state=json.loads(r["state_json"]),
                        source=r["source"],
                        agent_type=r["agent_type"],
                        ground_truth_labels=json.loads(r["ground_truth_json"]),
                        metadata=json.loads(r["metadata_json"]),
                        format_detected=r["format_detected"],
                        raw_state=json.loads(r["raw_state_json"]) if r["raw_state_json"] is not None else None,
                    )
                    self._index_record_locked(rec)
        except sqlite3.OperationalError:
            # Database may be locked by another live TrajLens process (e.g. dev_web); defer backfill
            pass

    def _index_record_locked(self, rec: TrajectoryRecord) -> None:
        now = time.time()
        state_z, raw_s = _compress_json(rec.state)
        raw_z: bytes | None = None
        raw_r = 0
        if rec.raw_state is not None:
            raw_z, raw_r = _compress_json(rec.raw_state)
        comp_bytes = len(state_z) + (len(raw_z) if raw_z else 0)
        self._conn.execute(
            """
            INSERT OR REPLACE INTO trajectory_payloads (
                run_id, state_z, raw_state_z, raw_bytes, compressed_bytes, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?)
            """,
            (rec.run_id, state_z, raw_z, raw_s + raw_r, comp_bytes, now),
        )
        self._conn.execute("DELETE FROM steps_fts WHERE run_id = ?", (rec.run_id,))
        step_rows = extract_indexable_steps(rec)
        if step_rows:
            self._conn.executemany(
                "INSERT INTO steps_fts (run_id, agent_type, step_idx, role, tool_name, content) VALUES (?, ?, ?, ?, ?, ?)",
                [
                    (s["run_id"], s["agent_type"], s["step_idx"], s["role"], s["tool_name"], s["content"])
                    for s in step_rows
                ],
            )

    def _row_to_record_locked(self, row: sqlite3.Row) -> TrajectoryRecord:
        p_row = self._conn.execute(
            "SELECT state_z, raw_state_z FROM trajectory_payloads WHERE run_id = ?",
            (row["run_id"],),
        ).fetchone()
        if p_row is not None:
            state = _decompress_json(p_row["state_z"])
            raw_state = _decompress_json(p_row["raw_state_z"]) if p_row["raw_state_z"] is not None else None
        else:
            state = json.loads(row["state_json"])
            raw_state = json.loads(row["raw_state_json"]) if row["raw_state_json"] is not None else None
        return TrajectoryRecord(
            run_id=row["run_id"],
            state=state,
            source=row["source"],
            agent_type=row["agent_type"],
            ground_truth_labels=json.loads(row["ground_truth_json"]),
            metadata=json.loads(row["metadata_json"]),
            format_detected=row["format_detected"],
            raw_state=raw_state,
        )

    def load_all(self) -> dict[str, Any]:
        with self._lock:
            traj_rows = self._conn.execute(
                "SELECT run_id, agent_type, source, format_detected, state_json, raw_state_json, metadata_json, ground_truth_json "
                "FROM trajectories ORDER BY sort_order ASC"
            ).fetchall()
            records = [self._row_to_record_locked(row) for row in traj_rows]
            audit_results = {
                row["run_id"]: json.loads(row["data_json"])
                for row in self._conn.execute("SELECT run_id, data_json FROM audit_results").fetchall()
            }
            diagnoses = {
                row["run_id"]: json.loads(row["data_json"])
                for row in self._conn.execute("SELECT run_id, data_json FROM diagnoses").fetchall()
            }
            translations = {
                row["run_id"]: json.loads(row["data_json"])
                for row in self._conn.execute("SELECT run_id, data_json FROM translations").fetchall()
            }
            kv_row = self._conn.execute("SELECT value_json FROM kv_store WHERE key = 'rules'").fetchone()
            rules = _dicts_to_rules(json.loads(kv_row["value_json"])) if kv_row is not None else None
            mr_row = self._conn.execute("SELECT value_json FROM kv_store WHERE key = 'manual_reviews'").fetchone()
            manual_reviews = json.loads(mr_row["value_json"]) if mr_row is not None else {}
            sv_row = self._conn.execute("SELECT value_json FROM kv_store WHERE key = 'explorer_saved_views'").fetchone()
            saved_views = json.loads(sv_row["value_json"]) if sv_row is not None else []
            ds_row = self._conn.execute("SELECT value_json FROM kv_store WHERE key = 'golden_datasets'").fetchone()
            golden_datasets = json.loads(ds_row["value_json"]) if ds_row is not None else []
            return {
                "records": records,
                "audit_results": audit_results,
                "diagnoses": diagnoses,
                "translations": translations,
                "rules": rules,
                "manual_reviews": manual_reviews,
                "explorer_saved_views": saved_views,
                "golden_datasets": golden_datasets,
            }

    def get_trajectory(self, run_id: str) -> TrajectoryRecord | None:
        with self._lock:
            row = self._conn.execute(
                "SELECT run_id, agent_type, source, format_detected, state_json, raw_state_json, metadata_json, ground_truth_json "
                "FROM trajectories WHERE run_id = ?",
                (run_id,),
            ).fetchone()
            return self._row_to_record_locked(row) if row is not None else None

    def replace_trajectories(self, recs: list[TrajectoryRecord]) -> None:
        now = time.time()
        rows = [
            (
                rec.run_id,
                idx,
                rec.agent_type,
                rec.source,
                rec.format_detected,
                _json_dumps(rec.state),
                _json_dumps(rec.raw_state) if rec.raw_state is not None else None,
                _json_dumps(rec.metadata),
                _json_dumps(rec.ground_truth_labels),
                now,
            )
            for idx, rec in enumerate(recs)
        ]
        with self._lock, self._conn:
            self._conn.execute("DELETE FROM trajectories")
            self._conn.execute("DELETE FROM trajectory_payloads")
            self._conn.execute("DELETE FROM steps_fts")
            self._conn.executemany(
                """
                INSERT OR REPLACE INTO trajectories (
                    run_id, sort_order, agent_type, source, format_detected,
                    state_json, raw_state_json, metadata_json, ground_truth_json, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                rows,
            )
            for rec in recs:
                self._index_record_locked(rec)

    def upsert_trajectory(self, rec: TrajectoryRecord, sort_order: int | None = None) -> None:
        now = time.time()
        with self._lock, self._conn:
            if sort_order is None:
                existing = self._conn.execute(
                    "SELECT sort_order FROM trajectories WHERE run_id = ?", (rec.run_id,)
                ).fetchone()
                if existing is not None:
                    sort_order = int(existing["sort_order"])
                else:
                    max_row = self._conn.execute("SELECT COALESCE(MAX(sort_order), -1) AS m FROM trajectories").fetchone()
                    sort_order = int(max_row["m"]) + 1
            self._conn.execute(
                """
                INSERT OR REPLACE INTO trajectories (
                    run_id, sort_order, agent_type, source, format_detected,
                    state_json, raw_state_json, metadata_json, ground_truth_json, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    rec.run_id,
                    sort_order,
                    rec.agent_type,
                    rec.source,
                    rec.format_detected,
                    _json_dumps(rec.state),
                    _json_dumps(rec.raw_state) if rec.raw_state is not None else None,
                    _json_dumps(rec.metadata),
                    _json_dumps(rec.ground_truth_labels),
                    now,
                ),
            )
            self._index_record_locked(rec)

    def delete_trajectory(self, run_id: str) -> None:
        with self._lock, self._conn:
            self._conn.execute("DELETE FROM trajectories WHERE run_id = ?", (run_id,))
            self._conn.execute("DELETE FROM trajectory_payloads WHERE run_id = ?", (run_id,))
            self._conn.execute("DELETE FROM steps_fts WHERE run_id = ?", (run_id,))
            self._conn.execute("DELETE FROM audit_results WHERE run_id = ?", (run_id,))
            self._conn.execute("DELETE FROM diagnoses WHERE run_id = ?", (run_id,))
            self._conn.execute("DELETE FROM translations WHERE run_id = ?", (run_id,))

    def search_steps(
        self,
        query: str,
        agent_type: str | None = None,
        role: str | None = None,
        limit: int = 50,
    ) -> list[dict[str, Any]]:
        fts_q = _sanitize_fts5_query(query)
        if not fts_q:
            return []
        clauses = ["steps_fts MATCH ?"]
        params: list[Any] = [fts_q]
        if agent_type:
            clauses.append("agent_type = ?")
            params.append(agent_type)
        if role:
            clauses.append("lower(role) = lower(?)")
            params.append(role)
        params.append(max(1, min(int(limit), 200)))
        sql = (
            "SELECT run_id, agent_type, step_idx, role, tool_name, content, bm25(steps_fts) AS rank "
            f"FROM steps_fts WHERE {' AND '.join(clauses)} ORDER BY rank ASC LIMIT ?"
        )
        with self._lock:
            rows = self._conn.execute(sql, params).fetchall()
        return [
            {
                "run_id": r["run_id"],
                "agent_type": r["agent_type"],
                "step_index": int(r["step_idx"]),
                "role": r["role"],
                "tool_name": r["tool_name"],
                "snippet": _make_snippet(r["content"], query),
                "score": round(abs(float(r["rank"])), 4),
            }
            for r in rows
        ]

    def save_audit(self, run_id: str, data: dict[str, Any]) -> None:
        now = time.time()
        with self._lock, self._conn:
            self._conn.execute(
                "INSERT OR REPLACE INTO audit_results (run_id, data_json, updated_at) VALUES (?, ?, ?)",
                (run_id, _json_dumps(data), now),
            )

    def delete_audit(self, run_id: str) -> None:
        with self._lock, self._conn:
            self._conn.execute("DELETE FROM audit_results WHERE run_id = ?", (run_id,))

    def save_diagnosis(self, run_id: str, data: dict[str, Any]) -> None:
        now = time.time()
        with self._lock, self._conn:
            self._conn.execute(
                "INSERT OR REPLACE INTO diagnoses (run_id, data_json, updated_at) VALUES (?, ?, ?)",
                (run_id, _json_dumps(data), now),
            )

    def delete_diagnosis(self, run_id: str) -> None:
        with self._lock, self._conn:
            self._conn.execute("DELETE FROM diagnoses WHERE run_id = ?", (run_id,))

    def save_translation(self, run_id: str, data: dict[str, Any]) -> None:
        now = time.time()
        with self._lock, self._conn:
            self._conn.execute(
                "INSERT OR REPLACE INTO translations (run_id, data_json, updated_at) VALUES (?, ?, ?)",
                (run_id, _json_dumps(data), now),
            )

    def delete_translation(self, run_id: str) -> None:
        with self._lock, self._conn:
            self._conn.execute("DELETE FROM translations WHERE run_id = ?", (run_id,))

    def save_rules(self, rules: list[QuestionSpec]) -> None:
        now = time.time()
        with self._lock, self._conn:
            self._conn.execute(
                "INSERT OR REPLACE INTO kv_store (key, value_json, updated_at) VALUES ('rules', ?, ?)",
                (_json_dumps(_rules_to_dicts(rules)), now),
            )

    def get_kv(self, key: str, default: Any = None) -> Any:
        with self._lock:
            row = self._conn.execute("SELECT value_json FROM kv_store WHERE key = ?", (key,)).fetchone()
            return json.loads(row["value_json"]) if row is not None else default

    def set_kv(self, key: str, value: Any) -> None:
        now = time.time()
        with self._lock, self._conn:
            self._conn.execute(
                "INSERT OR REPLACE INTO kv_store (key, value_json, updated_at) VALUES (?, ?, ?)",
                (key, _json_dumps(value), now),
            )

    def get_stats(self) -> dict[str, Any]:
        with self._lock:
            t_cnt = int(self._conn.execute("SELECT COUNT(*) FROM trajectories").fetchone()[0])
            s_cnt = int(self._conn.execute("SELECT COUNT(*) FROM steps_fts").fetchone()[0])
            agg = self._conn.execute(
                "SELECT COALESCE(SUM(raw_bytes), 0), COALESCE(SUM(compressed_bytes), 0) FROM trajectory_payloads"
            ).fetchone()
            raw_b, comp_b = int(agg[0]), int(agg[1])
            try:
                idx_b = int(
                    self._conn.execute(
                        "SELECT COALESCE(SUM(LENGTH(block)), 0) FROM steps_fts_data"
                    ).fetchone()[0]
                )
            except sqlite3.OperationalError:
                idx_b = 0
        disk_b = _dir_size_bytes(self.db_path) if isinstance(self.db_path, Path) else 0
        return {
            "backend": self.backend_id,
            "path": str(self.db_path),
            "disk_bytes": disk_b,
            "raw_bytes": raw_b,
            "compressed_bytes": comp_b,
            "index_bytes": idx_b,
            "compression_ratio": round(raw_b / comp_b, 2) if comp_b > 0 else 1.0,
            "trajectory_count": t_cnt,
            "indexed_steps": s_cnt,
        }

    def close(self) -> None:
        with self._lock:
            self._conn.close()


class DuckDBTrajectoryStore(BaseTrajectoryStore):
    """In-process DuckDB columnar OLAP store with compressed payloads and Parquet export."""

    backend_id = "duckdb"

    def __init__(self, db_path: Path | str | None = None) -> None:
        import duckdb

        self._duckdb = duckdb
        self._lock = threading.Lock()
        raw_str = str(db_path).strip() if db_path is not None else ":memory:"
        if not raw_str or raw_str.lower() in (":memory:", "none"):
            self.db_path: Path | str = ":memory:"
            self._conn = duckdb.connect(":memory:")
        else:
            p = Path(raw_str).expanduser().resolve()
            p.parent.mkdir(parents=True, exist_ok=True)
            self.db_path = p
            self._conn = duckdb.connect(str(p))
        self._init_schema()

    def _init_schema(self) -> None:
        with self._lock:
            self._conn.execute(
                """
                CREATE TABLE IF NOT EXISTS trajectories_meta (
                    run_id VARCHAR PRIMARY KEY,
                    sort_order INTEGER NOT NULL,
                    agent_type VARCHAR NOT NULL,
                    source VARCHAR NOT NULL,
                    format_detected VARCHAR NOT NULL,
                    metadata_json VARCHAR NOT NULL,
                    ground_truth_json VARCHAR NOT NULL,
                    updated_at DOUBLE NOT NULL
                );
                CREATE TABLE IF NOT EXISTS trajectory_payloads (
                    run_id VARCHAR PRIMARY KEY,
                    state_z BLOB NOT NULL,
                    raw_state_z BLOB,
                    raw_bytes BIGINT NOT NULL,
                    compressed_bytes BIGINT NOT NULL,
                    updated_at DOUBLE NOT NULL
                );
                CREATE TABLE IF NOT EXISTS trajectory_steps (
                    run_id VARCHAR NOT NULL,
                    agent_type VARCHAR NOT NULL,
                    step_idx INTEGER NOT NULL,
                    role VARCHAR NOT NULL,
                    tool_name VARCHAR NOT NULL,
                    content VARCHAR NOT NULL
                );
                CREATE TABLE IF NOT EXISTS audit_results (
                    run_id VARCHAR PRIMARY KEY,
                    data_json VARCHAR NOT NULL,
                    updated_at DOUBLE NOT NULL
                );
                CREATE TABLE IF NOT EXISTS diagnoses (
                    run_id VARCHAR PRIMARY KEY,
                    data_json VARCHAR NOT NULL,
                    updated_at DOUBLE NOT NULL
                );
                CREATE TABLE IF NOT EXISTS translations (
                    run_id VARCHAR PRIMARY KEY,
                    data_json VARCHAR NOT NULL,
                    updated_at DOUBLE NOT NULL
                );
                CREATE TABLE IF NOT EXISTS kv_store (
                    key VARCHAR PRIMARY KEY,
                    value_json VARCHAR NOT NULL,
                    updated_at DOUBLE NOT NULL
                );
                """
            )

    def _upsert_locked(self, rec: TrajectoryRecord, sort_order: int) -> None:
        now = time.time()
        state_z, raw_s = _compress_json(rec.state)
        raw_z: bytes | None = None
        raw_r = 0
        if rec.raw_state is not None:
            raw_z, raw_r = _compress_json(rec.raw_state)
        comp_b = len(state_z) + (len(raw_z) if raw_z else 0)

        self._conn.execute(
            "INSERT OR REPLACE INTO trajectories_meta VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            [
                rec.run_id,
                sort_order,
                rec.agent_type,
                rec.source,
                rec.format_detected,
                _json_dumps(rec.metadata),
                _json_dumps(rec.ground_truth_labels),
                now,
            ],
        )
        self._conn.execute(
            "INSERT OR REPLACE INTO trajectory_payloads VALUES (?, ?, ?, ?, ?, ?)",
            [rec.run_id, state_z, raw_z, raw_s + raw_r, comp_b, now],
        )
        self._conn.execute("DELETE FROM trajectory_steps WHERE run_id = ?", [rec.run_id])
        step_rows = extract_indexable_steps(rec)
        if step_rows:
            self._conn.executemany(
                "INSERT INTO trajectory_steps VALUES (?, ?, ?, ?, ?, ?)",
                [
                    [s["run_id"], s["agent_type"], s["step_idx"], s["role"], s["tool_name"], s["content"]]
                    for s in step_rows
                ],
            )

    def load_all(self) -> dict[str, Any]:
        with self._lock:
            rows = self._conn.execute(
                """
                SELECT m.run_id, m.agent_type, m.source, m.format_detected,
                       m.metadata_json, m.ground_truth_json, p.state_z, p.raw_state_z
                FROM trajectories_meta m
                JOIN trajectory_payloads p ON m.run_id = p.run_id
                ORDER BY m.sort_order ASC
                """
            ).fetchall()
            records = [
                TrajectoryRecord(
                    run_id=r[0],
                    agent_type=r[1],
                    source=r[2],
                    format_detected=r[3],
                    metadata=json.loads(r[4]),
                    ground_truth_labels=json.loads(r[5]),
                    state=_decompress_json(r[6]),
                    raw_state=_decompress_json(r[7]) if r[7] is not None else None,
                )
                for r in rows
            ]
            audit_results = {
                r[0]: json.loads(r[1])
                for r in self._conn.execute("SELECT run_id, data_json FROM audit_results").fetchall()
            }
            diagnoses = {
                r[0]: json.loads(r[1])
                for r in self._conn.execute("SELECT run_id, data_json FROM diagnoses").fetchall()
            }
            translations = {
                r[0]: json.loads(r[1])
                for r in self._conn.execute("SELECT run_id, data_json FROM translations").fetchall()
            }
            kv_row = self._conn.execute("SELECT value_json FROM kv_store WHERE key = 'rules'").fetchone()
            rules = _dicts_to_rules(json.loads(kv_row[0])) if kv_row is not None else None
            mr_row = self._conn.execute("SELECT value_json FROM kv_store WHERE key = 'manual_reviews'").fetchone()
            manual_reviews = json.loads(mr_row[0]) if mr_row is not None else {}
            sv_row = self._conn.execute("SELECT value_json FROM kv_store WHERE key = 'explorer_saved_views'").fetchone()
            saved_views = json.loads(sv_row[0]) if sv_row is not None else []
            ds_row = self._conn.execute("SELECT value_json FROM kv_store WHERE key = 'golden_datasets'").fetchone()
            golden_datasets = json.loads(ds_row[0]) if ds_row is not None else []
            return {
                "records": records,
                "audit_results": audit_results,
                "diagnoses": diagnoses,
                "translations": translations,
                "rules": rules,
                "manual_reviews": manual_reviews,
                "explorer_saved_views": saved_views,
                "golden_datasets": golden_datasets,
            }

    def get_trajectory(self, run_id: str) -> TrajectoryRecord | None:
        with self._lock:
            r = self._conn.execute(
                """
                SELECT m.run_id, m.agent_type, m.source, m.format_detected,
                       m.metadata_json, m.ground_truth_json, p.state_z, p.raw_state_z
                FROM trajectories_meta m
                JOIN trajectory_payloads p ON m.run_id = p.run_id
                WHERE m.run_id = ?
                """,
                [run_id],
            ).fetchone()
            if r is None:
                return None
            return TrajectoryRecord(
                run_id=r[0],
                agent_type=r[1],
                source=r[2],
                format_detected=r[3],
                metadata=json.loads(r[4]),
                ground_truth_labels=json.loads(r[5]),
                state=_decompress_json(r[6]),
                raw_state=_decompress_json(r[7]) if r[7] is not None else None,
            )

    def replace_trajectories(self, recs: list[TrajectoryRecord]) -> None:
        with self._lock:
            self._conn.execute("BEGIN TRANSACTION")
            try:
                self._conn.execute("DELETE FROM trajectories_meta")
                self._conn.execute("DELETE FROM trajectory_payloads")
                self._conn.execute("DELETE FROM trajectory_steps")
                for idx, rec in enumerate(recs):
                    self._upsert_locked(rec, idx)
                self._conn.execute("COMMIT")
            except Exception:
                self._conn.execute("ROLLBACK")
                raise

    def upsert_trajectory(self, rec: TrajectoryRecord, sort_order: int | None = None) -> None:
        with self._lock:
            if sort_order is None:
                existing = self._conn.execute(
                    "SELECT sort_order FROM trajectories_meta WHERE run_id = ?", [rec.run_id]
                ).fetchone()
                if existing is not None:
                    sort_order = int(existing[0])
                else:
                    m = self._conn.execute("SELECT COALESCE(MAX(sort_order), -1) FROM trajectories_meta").fetchone()[0]
                    sort_order = int(m) + 1
            self._upsert_locked(rec, sort_order)

    def delete_trajectory(self, run_id: str) -> None:
        with self._lock:
            for tbl in (
                "trajectories_meta",
                "trajectory_payloads",
                "trajectory_steps",
                "audit_results",
                "diagnoses",
                "translations",
            ):
                self._conn.execute(f"DELETE FROM {tbl} WHERE run_id = ?", [run_id])

    def search_steps(
        self,
        query: str,
        agent_type: str | None = None,
        role: str | None = None,
        limit: int = 50,
    ) -> list[dict[str, Any]]:
        tokens = [t for t in re.split(r"\s+", (query or "").strip()) if t]
        if not tokens:
            return []
        clauses = ["(contains(lower(content), lower(?)) OR contains(lower(tool_name), lower(?)))" for _ in tokens]
        params: list[Any] = []
        for tok in tokens:
            params.extend([tok, tok])
        if agent_type:
            clauses.append("agent_type = ?")
            params.append(agent_type)
        if role:
            clauses.append("lower(role) = lower(?)")
            params.append(role)
        params.append(max(1, min(int(limit), 200)))
        sql = (
            "SELECT run_id, agent_type, step_idx, role, tool_name, content "
            f"FROM trajectory_steps WHERE {' AND '.join(clauses)} LIMIT ?"
        )
        with self._lock:
            rows = self._conn.execute(sql, params).fetchall()
        return [
            {
                "run_id": r[0],
                "agent_type": r[1],
                "step_index": int(r[2]),
                "role": r[3],
                "tool_name": r[4],
                "snippet": _make_snippet(r[5], query),
                "score": 1.0,
            }
            for r in rows
        ]

    def export_parquet(self, out_dir: Path | str) -> list[str]:
        """Export columnar steps and metadata to Zstd-compressed Parquet files."""
        dest = Path(out_dir).expanduser().resolve()
        dest.mkdir(parents=True, exist_ok=True)
        steps_pq = dest / "trajectory_steps.parquet"
        meta_pq = dest / "trajectories_meta.parquet"
        with self._lock:
            self._conn.execute(f"COPY trajectory_steps TO '{steps_pq.as_posix()}' (FORMAT PARQUET, COMPRESSION ZSTD)")
            self._conn.execute(f"COPY trajectories_meta TO '{meta_pq.as_posix()}' (FORMAT PARQUET, COMPRESSION ZSTD)")
        return [str(steps_pq), str(meta_pq)]

    def save_audit(self, run_id: str, data: dict[str, Any]) -> None:
        with self._lock:
            self._conn.execute("INSERT OR REPLACE INTO audit_results VALUES (?, ?, ?)", [run_id, _json_dumps(data), time.time()])

    def delete_audit(self, run_id: str) -> None:
        with self._lock:
            self._conn.execute("DELETE FROM audit_results WHERE run_id = ?", [run_id])

    def save_diagnosis(self, run_id: str, data: dict[str, Any]) -> None:
        with self._lock:
            self._conn.execute("INSERT OR REPLACE INTO diagnoses VALUES (?, ?, ?)", [run_id, _json_dumps(data), time.time()])

    def delete_diagnosis(self, run_id: str) -> None:
        with self._lock:
            self._conn.execute("DELETE FROM diagnoses WHERE run_id = ?", [run_id])

    def save_translation(self, run_id: str, data: dict[str, Any]) -> None:
        with self._lock:
            self._conn.execute("INSERT OR REPLACE INTO translations VALUES (?, ?, ?)", [run_id, _json_dumps(data), time.time()])

    def delete_translation(self, run_id: str) -> None:
        with self._lock:
            self._conn.execute("DELETE FROM translations WHERE run_id = ?", [run_id])

    def save_rules(self, rules: list[QuestionSpec]) -> None:
        with self._lock:
            self._conn.execute(
                "INSERT OR REPLACE INTO kv_store VALUES ('rules', ?, ?)",
                [_json_dumps(_rules_to_dicts(rules)), time.time()],
            )

    def get_kv(self, key: str, default: Any = None) -> Any:
        with self._lock:
            row = self._conn.execute("SELECT value_json FROM kv_store WHERE key = ?", [key]).fetchone()
            return json.loads(row[0]) if row is not None else default

    def set_kv(self, key: str, value: Any) -> None:
        with self._lock:
            self._conn.execute(
                "INSERT OR REPLACE INTO kv_store VALUES (?, ?, ?)",
                [key, _json_dumps(value), time.time()],
            )

    def get_stats(self) -> dict[str, Any]:
        with self._lock:
            t_cnt = int(self._conn.execute("SELECT COUNT(*) FROM trajectories_meta").fetchone()[0])
            s_cnt = int(self._conn.execute("SELECT COUNT(*) FROM trajectory_steps").fetchone()[0])
            agg = self._conn.execute(
                "SELECT COALESCE(SUM(raw_bytes), 0), COALESCE(SUM(compressed_bytes), 0) FROM trajectory_payloads"
            ).fetchone()
            raw_b, comp_b = int(agg[0]), int(agg[1])
            idx_agg = self._conn.execute(
                "SELECT COALESCE(SUM(LENGTH(content) + LENGTH(tool_name) + 24), 0) FROM trajectory_steps"
            ).fetchone()
            idx_b = int(idx_agg[0]) if idx_agg else 0
        disk_b = _dir_size_bytes(self.db_path) if isinstance(self.db_path, Path) else 0
        return {
            "backend": self.backend_id,
            "path": str(self.db_path),
            "disk_bytes": disk_b,
            "raw_bytes": raw_b,
            "compressed_bytes": comp_b,
            "index_bytes": idx_b,
            "compression_ratio": round(raw_b / comp_b, 2) if comp_b > 0 else 1.0,
            "trajectory_count": t_cnt,
            "indexed_steps": s_cnt,
        }

    def close(self) -> None:
        with self._lock:
            self._conn.close()


class LanceDBTrajectoryStore(BaseTrajectoryStore):
    """LanceDB (Rust + DataFusion + Arrow + Tantivy FTS) local columnar trajectory store."""

    backend_id = "lancedb"

    def __init__(self, db_dir: Path | str) -> None:
        import lancedb
        import pyarrow as pa

        self._lancedb = lancedb
        self._pa = pa
        self._lock = threading.Lock()
        self.db_dir = Path(db_dir).expanduser().resolve()
        self.db_dir.mkdir(parents=True, exist_ok=True)
        self._db = lancedb.connect(str(self.db_dir))
        self._fts_ready = False
        self._ensure_tables()

    def _schemas(self) -> dict[str, Any]:
        pa = self._pa
        return {
            "trajectories_meta": pa.schema([
                ("run_id", pa.string()),
                ("sort_order", pa.int32()),
                ("agent_type", pa.string()),
                ("source", pa.string()),
                ("format_detected", pa.string()),
                ("metadata_json", pa.string()),
                ("ground_truth_json", pa.string()),
                ("updated_at", pa.float64()),
            ]),
            "trajectory_payloads": pa.schema([
                ("run_id", pa.string()),
                ("state_z", pa.binary()),
                ("raw_state_z", pa.binary()),
                ("raw_bytes", pa.int64()),
                ("compressed_bytes", pa.int64()),
                ("updated_at", pa.float64()),
            ]),
            "trajectory_steps": pa.schema([
                ("run_id", pa.string()),
                ("agent_type", pa.string()),
                ("step_idx", pa.int32()),
                ("role", pa.string()),
                ("tool_name", pa.string()),
                ("content", pa.string()),
            ]),
            "kv_json": pa.schema([
                ("ns", pa.string()),
                ("item_key", pa.string()),
                ("data_json", pa.string()),
                ("updated_at", pa.float64()),
            ]),
        }

    def _ensure_tables(self) -> None:
        names = set(self._db.list_tables().tables if hasattr(self._db.list_tables(), "tables") else self._db.table_names())
        schemas = self._schemas()
        for tname, sch in schemas.items():
            if tname not in names:
                self._db.create_table(tname, schema=sch)

    def _read_table_rows(self, tname: str, where: str | None = None) -> list[dict[str, Any]]:
        tbl = self._db.open_table(tname)
        q = tbl.search()
        if where:
            q = q.where(where)
        return q.to_arrow().to_pylist()

    def _rebuild_fts_locked(self) -> None:
        try:
            tbl = self._db.open_table("trajectory_steps")
            if tbl.count_rows() > 0:
                tbl.create_fts_index("content", replace=True)
                self._fts_ready = True
            else:
                self._fts_ready = False
        except Exception:
            self._fts_ready = False

    def load_all(self) -> dict[str, Any]:
        with self._lock:
            meta_rows = sorted(self._read_table_rows("trajectories_meta"), key=lambda r: int(r["sort_order"]))
            pay_map = {r["run_id"]: r for r in self._read_table_rows("trajectory_payloads")}
            records: list[TrajectoryRecord] = []
            for m in meta_rows:
                p = pay_map.get(m["run_id"])
                if not p:
                    continue
                records.append(
                    TrajectoryRecord(
                        run_id=m["run_id"],
                        agent_type=m["agent_type"],
                        source=m["source"],
                        format_detected=m["format_detected"],
                        metadata=json.loads(m["metadata_json"]),
                        ground_truth_labels=json.loads(m["ground_truth_json"]),
                        state=_decompress_json(p["state_z"]),
                        raw_state=_decompress_json(p["raw_state_z"]) if p["raw_state_z"] is not None else None,
                    )
                )
            kv_rows = self._read_table_rows("kv_json")
            audit_results: dict[str, Any] = {}
            diagnoses: dict[str, Any] = {}
            translations: dict[str, Any] = {}
            rules: list[QuestionSpec] | None = None
            manual_reviews: dict[str, Any] = {}
            saved_views: list[Any] = []
            golden_datasets: list[Any] = []
            for row in kv_rows:
                ns = row["ns"]
                k = row["item_key"]
                val = json.loads(row["data_json"])
                if ns == "audit":
                    audit_results[k] = val
                elif ns == "diagnosis":
                    diagnoses[k] = val
                elif ns == "translation":
                    translations[k] = val
                elif ns == "kv" and k == "rules":
                    rules = _dicts_to_rules(val)
                elif ns == "kv" and k == "manual_reviews":
                    manual_reviews = val
                elif ns == "kv" and k == "explorer_saved_views":
                    saved_views = val if isinstance(val, list) else []
                elif ns == "kv" and k == "golden_datasets":
                    golden_datasets = val if isinstance(val, list) else []
            return {
                "records": records,
                "audit_results": audit_results,
                "diagnoses": diagnoses,
                "translations": translations,
                "rules": rules,
                "manual_reviews": manual_reviews,
                "explorer_saved_views": saved_views,
                "golden_datasets": golden_datasets,
            }

    def get_trajectory(self, run_id: str) -> TrajectoryRecord | None:
        esc_id = run_id.replace("'", "''")
        with self._lock:
            metas = self._read_table_rows("trajectories_meta", where=f"run_id = '{esc_id}'")
            pays = self._read_table_rows("trajectory_payloads", where=f"run_id = '{esc_id}'")
            if not metas or not pays:
                return None
            m, p = metas[0], pays[0]
            return TrajectoryRecord(
                run_id=m["run_id"],
                agent_type=m["agent_type"],
                source=m["source"],
                format_detected=m["format_detected"],
                metadata=json.loads(m["metadata_json"]),
                ground_truth_labels=json.loads(m["ground_truth_json"]),
                state=_decompress_json(p["state_z"]),
                raw_state=_decompress_json(p["raw_state_z"]) if p["raw_state_z"] is not None else None,
            )

    def replace_trajectories(self, recs: list[TrajectoryRecord]) -> None:
        now = time.time()
        schemas = self._schemas()
        meta_rows: list[dict[str, Any]] = []
        pay_rows: list[dict[str, Any]] = []
        step_rows: list[dict[str, Any]] = []
        for idx, rec in enumerate(recs):
            state_z, raw_s = _compress_json(rec.state)
            raw_z: bytes | None = None
            raw_r = 0
            if rec.raw_state is not None:
                raw_z, raw_r = _compress_json(rec.raw_state)
            meta_rows.append({
                "run_id": rec.run_id,
                "sort_order": idx,
                "agent_type": rec.agent_type,
                "source": rec.source,
                "format_detected": rec.format_detected,
                "metadata_json": _json_dumps(rec.metadata),
                "ground_truth_json": _json_dumps(rec.ground_truth_labels),
                "updated_at": now,
            })
            pay_rows.append({
                "run_id": rec.run_id,
                "state_z": state_z,
                "raw_state_z": raw_z,
                "raw_bytes": raw_s + raw_r,
                "compressed_bytes": len(state_z) + (len(raw_z) if raw_z else 0),
                "updated_at": now,
            })
            step_rows.extend(extract_indexable_steps(rec))

        with self._lock:
            self._db.create_table("trajectories_meta", data=meta_rows or self._pa.Table.from_pylist([], schema=schemas["trajectories_meta"]), schema=schemas["trajectories_meta"], mode="overwrite")
            self._db.create_table("trajectory_payloads", data=pay_rows or self._pa.Table.from_pylist([], schema=schemas["trajectory_payloads"]), schema=schemas["trajectory_payloads"], mode="overwrite")
            self._db.create_table("trajectory_steps", data=step_rows or self._pa.Table.from_pylist([], schema=schemas["trajectory_steps"]), schema=schemas["trajectory_steps"], mode="overwrite")
            self._rebuild_fts_locked()

    def upsert_trajectory(self, rec: TrajectoryRecord, sort_order: int | None = None) -> None:
        now = time.time()
        esc_id = rec.run_id.replace("'", "''")
        with self._lock:
            if sort_order is None:
                existing = self._read_table_rows("trajectories_meta", where=f"run_id = '{esc_id}'")
                if existing:
                    sort_order = int(existing[0]["sort_order"])
                else:
                    all_m = self._read_table_rows("trajectories_meta")
                    sort_order = max((int(r["sort_order"]) for r in all_m), default=-1) + 1
            for tname in ("trajectories_meta", "trajectory_payloads", "trajectory_steps"):
                self._db.open_table(tname).delete(f"run_id = '{esc_id}'")
            state_z, raw_s = _compress_json(rec.state)
            raw_z: bytes | None = None
            raw_r = 0
            if rec.raw_state is not None:
                raw_z, raw_r = _compress_json(rec.raw_state)
            self._db.open_table("trajectories_meta").add([{
                "run_id": rec.run_id,
                "sort_order": sort_order,
                "agent_type": rec.agent_type,
                "source": rec.source,
                "format_detected": rec.format_detected,
                "metadata_json": _json_dumps(rec.metadata),
                "ground_truth_json": _json_dumps(rec.ground_truth_labels),
                "updated_at": now,
            }])
            self._db.open_table("trajectory_payloads").add([{
                "run_id": rec.run_id,
                "state_z": state_z,
                "raw_state_z": raw_z,
                "raw_bytes": raw_s + raw_r,
                "compressed_bytes": len(state_z) + (len(raw_z) if raw_z else 0),
                "updated_at": now,
            }])
            steps = extract_indexable_steps(rec)
            if steps:
                self._db.open_table("trajectory_steps").add(steps)
            self._rebuild_fts_locked()

    def delete_trajectory(self, run_id: str) -> None:
        esc_id = run_id.replace("'", "''")
        with self._lock:
            for tname in ("trajectories_meta", "trajectory_payloads", "trajectory_steps"):
                self._db.open_table(tname).delete(f"run_id = '{esc_id}'")
            self._db.open_table("kv_json").delete(f"item_key = '{esc_id}' AND ns IN ('audit', 'diagnosis', 'translation')")
            self._rebuild_fts_locked()

    def search_steps(
        self,
        query: str,
        agent_type: str | None = None,
        role: str | None = None,
        limit: int = 50,
    ) -> list[dict[str, Any]]:
        q_clean = (query or "").strip()
        if not q_clean:
            return []
        lim = max(1, min(int(limit), 200))
        with self._lock:
            tbl = self._db.open_table("trajectory_steps")
            if tbl.count_rows() == 0:
                return []
            if not self._fts_ready:
                self._rebuild_fts_locked()
            rows: list[dict[str, Any]] = []
            if self._fts_ready:
                try:
                    q = tbl.search(q_clean, query_type="fts")
                    filters: list[str] = []
                    if agent_type:
                        filters.append(f"agent_type = '{agent_type.replace(chr(39), chr(39)*2)}'")
                    if role:
                        filters.append(f"role = '{role.replace(chr(39), chr(39)*2)}'")
                    if filters:
                        q = q.where(" AND ".join(filters))
                    rows = q.limit(lim).to_list()
                except Exception:
                    rows = []
            if not rows:
                tokens = [t.lower() for t in re.split(r"\s+", q_clean) if t]
                for r in tbl.to_arrow().to_pylist():
                    if agent_type and r["agent_type"] != agent_type:
                        continue
                    if role and r["role"].lower() != role.lower():
                        continue
                    hay = f"{r['tool_name']} {r['content']}".lower()
                    if all(t in hay for t in tokens):
                        rows.append(r)
                        if len(rows) >= lim:
                            break
        return [
            {
                "run_id": r["run_id"],
                "agent_type": r["agent_type"],
                "step_index": int(r["step_idx"]),
                "role": r["role"],
                "tool_name": r["tool_name"],
                "snippet": _make_snippet(r["content"], q_clean),
                "score": round(float(r.get("_score", 1.0)), 4),
            }
            for r in rows
        ]

    def _put_kv(self, ns: str, item_key: str, data: Any) -> None:
        with self._lock:
            tbl = self._db.open_table("kv_json")
            tbl.delete(f"ns = '{ns}' AND item_key = '{item_key.replace(chr(39), chr(39)*2)}'")
            tbl.add([{
                "ns": ns,
                "item_key": item_key,
                "data_json": _json_dumps(data),
                "updated_at": time.time(),
            }])

    def _del_kv(self, ns: str, item_key: str) -> None:
        with self._lock:
            self._db.open_table("kv_json").delete(
                f"ns = '{ns}' AND item_key = '{item_key.replace(chr(39), chr(39)*2)}'"
            )

    def save_audit(self, run_id: str, data: dict[str, Any]) -> None:
        self._put_kv("audit", run_id, data)

    def delete_audit(self, run_id: str) -> None:
        self._del_kv("audit", run_id)

    def save_diagnosis(self, run_id: str, data: dict[str, Any]) -> None:
        self._put_kv("diagnosis", run_id, data)

    def delete_diagnosis(self, run_id: str) -> None:
        self._del_kv("diagnosis", run_id)

    def save_translation(self, run_id: str, data: dict[str, Any]) -> None:
        self._put_kv("translation", run_id, data)

    def delete_translation(self, run_id: str) -> None:
        self._del_kv("translation", run_id)

    def save_rules(self, rules: list[QuestionSpec]) -> None:
        self._put_kv("kv", "rules", _rules_to_dicts(rules))

    def get_kv(self, key: str, default: Any = None) -> Any:
        esc_k = key.replace("'", "''")
        with self._lock:
            rows = self._read_table_rows("kv_json", where=f"ns = 'kv' AND item_key = '{esc_k}'")
            return json.loads(rows[0]["data_json"]) if rows else default

    def set_kv(self, key: str, value: Any) -> None:
        self._put_kv("kv", key, value)

    def get_stats(self) -> dict[str, Any]:
        with self._lock:
            t_cnt = int(self._db.open_table("trajectories_meta").count_rows())
            s_cnt = int(self._db.open_table("trajectory_steps").count_rows())
            pays = self._read_table_rows("trajectory_payloads")
            raw_b = sum(int(r["raw_bytes"]) for r in pays)
            comp_b = sum(int(r["compressed_bytes"]) for r in pays)
        idx_b = _dir_size_bytes(self.db_dir / "trajectory_steps.lance")
        return {
            "backend": self.backend_id,
            "path": str(self.db_dir),
            "disk_bytes": _dir_size_bytes(self.db_dir),
            "raw_bytes": raw_b,
            "compressed_bytes": comp_b,
            "index_bytes": idx_b,
            "compression_ratio": round(raw_b / comp_b, 2) if comp_b > 0 else 1.0,
            "trajectory_count": t_cnt,
            "indexed_steps": s_cnt,
        }

    def close(self) -> None:
        pass


class VortexSidecarTrajectoryStore(BaseTrajectoryStore):
    """Linux Foundation Vortex columnar payloads + SQLite FTS5 sibling index."""

    backend_id = "vortex"

    def __init__(self, store_dir: Path | str) -> None:
        import pyarrow as pa
        import vortex as vx

        self._pa = pa
        self._vx = vx
        self._lock = threading.Lock()
        self.store_dir = Path(store_dir).expanduser().resolve()
        self.store_dir.mkdir(parents=True, exist_ok=True)
        self.vortex_path = self.store_dir / "payloads.vortex"
        self.index_db_path = self.store_dir / "index.db"
        self._conn = sqlite3.connect(str(self.index_db_path), check_same_thread=False, timeout=15.0)
        self._conn.execute("PRAGMA journal_mode=WAL")
        self._conn.execute("PRAGMA synchronous=NORMAL")
        self._conn.row_factory = sqlite3.Row
        self._init_schema()

    def _init_schema(self) -> None:
        with self._lock, self._conn:
            self._conn.executescript(
                """
                CREATE TABLE IF NOT EXISTS trajectories_meta (
                    run_id TEXT PRIMARY KEY,
                    sort_order INTEGER NOT NULL,
                    row_pos INTEGER NOT NULL,
                    agent_type TEXT NOT NULL,
                    source TEXT NOT NULL,
                    format_detected TEXT NOT NULL,
                    metadata_json TEXT NOT NULL,
                    ground_truth_json TEXT NOT NULL,
                    raw_bytes INTEGER NOT NULL,
                    compressed_bytes INTEGER NOT NULL,
                    updated_at REAL NOT NULL
                );
                CREATE VIRTUAL TABLE IF NOT EXISTS steps_fts USING fts5(
                    run_id UNINDEXED,
                    agent_type UNINDEXED,
                    step_idx UNINDEXED,
                    role,
                    tool_name,
                    content,
                    tokenize='unicode61'
                );
                CREATE TABLE IF NOT EXISTS audit_results (
                    run_id TEXT PRIMARY KEY,
                    data_json TEXT NOT NULL,
                    updated_at REAL NOT NULL
                );
                CREATE TABLE IF NOT EXISTS diagnoses (
                    run_id TEXT PRIMARY KEY,
                    data_json TEXT NOT NULL,
                    updated_at REAL NOT NULL
                );
                CREATE TABLE IF NOT EXISTS translations (
                    run_id TEXT PRIMARY KEY,
                    data_json TEXT NOT NULL,
                    updated_at REAL NOT NULL
                );
                CREATE TABLE IF NOT EXISTS kv_store (
                    key TEXT PRIMARY KEY,
                    value_json TEXT NOT NULL,
                    updated_at REAL NOT NULL
                );
                """
            )

    def _read_vortex_map_locked(self) -> dict[str, tuple[str, str | None]]:
        if not self.vortex_path.is_file():
            return {}
        tbl = self._vx.open(str(self.vortex_path)).to_arrow().read_all()
        out: dict[str, tuple[str, str | None]] = {}
        run_ids = tbl.column("run_id").to_pylist()
        states = tbl.column("state_json").to_pylist()
        raws = tbl.column("raw_state_json").to_pylist()
        for rid, st, rw in zip(run_ids, states, raws):
            out[str(rid)] = (str(st), str(rw) if rw is not None else None)
        return out

    def _write_vortex_locked(self, recs: list[TrajectoryRecord]) -> list[tuple[int, int]]:
        """Write all trajectory payloads to a single Vortex columnar file and return (raw, comp) sizes."""
        pa = self._pa
        run_ids = [r.run_id for r in recs]
        state_strs = [_json_dumps(r.state) for r in recs]
        raw_strs = [_json_dumps(r.raw_state) if r.raw_state is not None else None for r in recs]
        tbl = pa.table(
            {
                "run_id": pa.array(run_ids, type=pa.string()),
                "state_json": pa.array(state_strs, type=pa.large_string()),
                "raw_state_json": pa.array(raw_strs, type=pa.large_string()),
            }
        )
        tmp_path = self.store_dir / "payloads.vortex.tmp"
        if recs:
            self._vx.io.write(tbl, str(tmp_path))
            tmp_path.replace(self.vortex_path)
        elif self.vortex_path.is_file():
            self.vortex_path.unlink()

        v_size = self.vortex_path.stat().st_size if self.vortex_path.is_file() else 0
        raw_sizes = [len(s.encode("utf-8")) + (len(r.encode("utf-8")) if r else 0) for s, r in zip(state_strs, raw_strs)]
        total_raw = sum(raw_sizes) or 1
        return [(rs, max(1, int(v_size * (rs / total_raw))) if v_size else rs) for rs in raw_sizes]

    def load_all(self) -> dict[str, Any]:
        with self._lock:
            vmap = self._read_vortex_map_locked()
            rows = self._conn.execute(
                "SELECT run_id, agent_type, source, format_detected, metadata_json, ground_truth_json "
                "FROM trajectories_meta ORDER BY sort_order ASC"
            ).fetchall()
            records: list[TrajectoryRecord] = []
            for r in rows:
                payload = vmap.get(r["run_id"])
                if not payload:
                    continue
                st_str, rw_str = payload
                records.append(
                    TrajectoryRecord(
                        run_id=r["run_id"],
                        agent_type=r["agent_type"],
                        source=r["source"],
                        format_detected=r["format_detected"],
                        metadata=json.loads(r["metadata_json"]),
                        ground_truth_labels=json.loads(r["ground_truth_json"]),
                        state=json.loads(st_str),
                        raw_state=json.loads(rw_str) if rw_str is not None else None,
                    )
                )
            audit_results = {
                row["run_id"]: json.loads(row["data_json"])
                for row in self._conn.execute("SELECT run_id, data_json FROM audit_results").fetchall()
            }
            diagnoses = {
                row["run_id"]: json.loads(row["data_json"])
                for row in self._conn.execute("SELECT run_id, data_json FROM diagnoses").fetchall()
            }
            translations = {
                row["run_id"]: json.loads(row["data_json"])
                for row in self._conn.execute("SELECT run_id, data_json FROM translations").fetchall()
            }
            kv_row = self._conn.execute("SELECT value_json FROM kv_store WHERE key = 'rules'").fetchone()
            rules = _dicts_to_rules(json.loads(kv_row["value_json"])) if kv_row is not None else None
            mr_row = self._conn.execute("SELECT value_json FROM kv_store WHERE key = 'manual_reviews'").fetchone()
            manual_reviews = json.loads(mr_row["value_json"]) if mr_row is not None else {}
            sv_row = self._conn.execute("SELECT value_json FROM kv_store WHERE key = 'explorer_saved_views'").fetchone()
            saved_views = json.loads(sv_row["value_json"]) if sv_row is not None else []
            ds_row = self._conn.execute("SELECT value_json FROM kv_store WHERE key = 'golden_datasets'").fetchone()
            golden_datasets = json.loads(ds_row["value_json"]) if ds_row is not None else []
            return {
                "records": records,
                "audit_results": audit_results,
                "diagnoses": diagnoses,
                "translations": translations,
                "rules": rules,
                "manual_reviews": manual_reviews,
                "explorer_saved_views": saved_views,
                "golden_datasets": golden_datasets,
            }

    def get_trajectory(self, run_id: str) -> TrajectoryRecord | None:
        with self._lock:
            r = self._conn.execute(
                "SELECT run_id, row_pos, agent_type, source, format_detected, metadata_json, ground_truth_json "
                "FROM trajectories_meta WHERE run_id = ?",
                (run_id,),
            ).fetchone()
            if r is None or not self.vortex_path.is_file():
                return None
            vmap = self._read_vortex_map_locked()
            payload = vmap.get(run_id)
            if not payload:
                return None
            st_str, rw_str = payload
            return TrajectoryRecord(
                run_id=r["run_id"],
                agent_type=r["agent_type"],
                source=r["source"],
                format_detected=r["format_detected"],
                metadata=json.loads(r["metadata_json"]),
                ground_truth_labels=json.loads(r["ground_truth_json"]),
                state=json.loads(st_str),
                raw_state=json.loads(rw_str) if rw_str is not None else None,
            )

    def replace_trajectories(self, recs: list[TrajectoryRecord]) -> None:
        now = time.time()
        with self._lock, self._conn:
            sizes = self._write_vortex_locked(recs)
            self._conn.execute("DELETE FROM trajectories_meta")
            self._conn.execute("DELETE FROM steps_fts")
            for idx, (rec, (raw_b, comp_b)) in enumerate(zip(recs, sizes)):
                self._conn.execute(
                    "INSERT INTO trajectories_meta VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                    (
                        rec.run_id,
                        idx,
                        idx,
                        rec.agent_type,
                        rec.source,
                        rec.format_detected,
                        _json_dumps(rec.metadata),
                        _json_dumps(rec.ground_truth_labels),
                        raw_b,
                        comp_b,
                        now,
                    ),
                )
                step_rows = extract_indexable_steps(rec)
                if step_rows:
                    self._conn.executemany(
                        "INSERT INTO steps_fts (run_id, agent_type, step_idx, role, tool_name, content) VALUES (?, ?, ?, ?, ?, ?)",
                        [
                            (s["run_id"], s["agent_type"], s["step_idx"], s["role"], s["tool_name"], s["content"])
                            for s in step_rows
                        ],
                    )

    def upsert_trajectory(self, rec: TrajectoryRecord, sort_order: int | None = None) -> None:
        loaded = self.load_all()
        recs: list[TrajectoryRecord] = list(loaded["records"])
        replaced = False
        for i, existing in enumerate(recs):
            if existing.run_id == rec.run_id:
                recs[i] = rec
                replaced = True
                break
        if not replaced:
            if sort_order is not None and 0 <= sort_order <= len(recs):
                recs.insert(sort_order, rec)
            else:
                recs.append(rec)
        self.replace_trajectories(recs)

    def delete_trajectory(self, run_id: str) -> None:
        loaded = self.load_all()
        recs = [r for r in loaded["records"] if r.run_id != run_id]
        self.replace_trajectories(recs)
        with self._lock, self._conn:
            self._conn.execute("DELETE FROM audit_results WHERE run_id = ?", (run_id,))
            self._conn.execute("DELETE FROM diagnoses WHERE run_id = ?", (run_id,))
            self._conn.execute("DELETE FROM translations WHERE run_id = ?", (run_id,))

    def search_steps(
        self,
        query: str,
        agent_type: str | None = None,
        role: str | None = None,
        limit: int = 50,
    ) -> list[dict[str, Any]]:
        fts_q = _sanitize_fts5_query(query)
        if not fts_q:
            return []
        clauses = ["steps_fts MATCH ?"]
        params: list[Any] = [fts_q]
        if agent_type:
            clauses.append("agent_type = ?")
            params.append(agent_type)
        if role:
            clauses.append("lower(role) = lower(?)")
            params.append(role)
        params.append(max(1, min(int(limit), 200)))
        sql = (
            "SELECT run_id, agent_type, step_idx, role, tool_name, content, bm25(steps_fts) AS rank "
            f"FROM steps_fts WHERE {' AND '.join(clauses)} ORDER BY rank ASC LIMIT ?"
        )
        with self._lock:
            rows = self._conn.execute(sql, params).fetchall()
        return [
            {
                "run_id": r["run_id"],
                "agent_type": r["agent_type"],
                "step_index": int(r["step_idx"]),
                "role": r["role"],
                "tool_name": r["tool_name"],
                "snippet": _make_snippet(r["content"], query),
                "score": round(abs(float(r["rank"])), 4),
            }
            for r in rows
        ]

    def save_audit(self, run_id: str, data: dict[str, Any]) -> None:
        with self._lock, self._conn:
            self._conn.execute("INSERT OR REPLACE INTO audit_results VALUES (?, ?, ?)", (run_id, _json_dumps(data), time.time()))

    def delete_audit(self, run_id: str) -> None:
        with self._lock, self._conn:
            self._conn.execute("DELETE FROM audit_results WHERE run_id = ?", (run_id,))

    def save_diagnosis(self, run_id: str, data: dict[str, Any]) -> None:
        with self._lock, self._conn:
            self._conn.execute("INSERT OR REPLACE INTO diagnoses VALUES (?, ?, ?)", (run_id, _json_dumps(data), time.time()))

    def delete_diagnosis(self, run_id: str) -> None:
        with self._lock, self._conn:
            self._conn.execute("DELETE FROM diagnoses WHERE run_id = ?", (run_id,))

    def save_translation(self, run_id: str, data: dict[str, Any]) -> None:
        with self._lock, self._conn:
            self._conn.execute("INSERT OR REPLACE INTO translations VALUES (?, ?, ?)", (run_id, _json_dumps(data), time.time()))

    def delete_translation(self, run_id: str) -> None:
        with self._lock, self._conn:
            self._conn.execute("DELETE FROM translations WHERE run_id = ?", (run_id,))

    def save_rules(self, rules: list[QuestionSpec]) -> None:
        with self._lock, self._conn:
            self._conn.execute(
                "INSERT OR REPLACE INTO kv_store VALUES ('rules', ?, ?)",
                (_json_dumps(_rules_to_dicts(rules)), time.time()),
            )

    def get_kv(self, key: str, default: Any = None) -> Any:
        with self._lock:
            row = self._conn.execute("SELECT value_json FROM kv_store WHERE key = ?", (key,)).fetchone()
            return json.loads(row["value_json"]) if row is not None else default

    def set_kv(self, key: str, value: Any) -> None:
        with self._lock, self._conn:
            self._conn.execute(
                "INSERT OR REPLACE INTO kv_store VALUES (?, ?, ?)",
                (key, _json_dumps(value), time.time()),
            )

    def get_stats(self) -> dict[str, Any]:
        with self._lock:
            t_cnt = int(self._conn.execute("SELECT COUNT(*) FROM trajectories_meta").fetchone()[0])
            s_cnt = int(self._conn.execute("SELECT COUNT(*) FROM steps_fts").fetchone()[0])
            raw_b = int(self._conn.execute("SELECT COALESCE(SUM(raw_bytes), 0) FROM trajectories_meta").fetchone()[0])
        vortex_b = self.vortex_path.stat().st_size if self.vortex_path.is_file() else 0
        idx_b = self.index_db_path.stat().st_size if self.index_db_path.is_file() else 0
        disk_b = _dir_size_bytes(self.store_dir)
        return {
            "backend": self.backend_id,
            "path": str(self.store_dir),
            "disk_bytes": disk_b,
            "raw_bytes": raw_b,
            "compressed_bytes": vortex_b,
            "index_bytes": idx_b,
            "compression_ratio": round(raw_b / vortex_b, 2) if vortex_b > 0 else 1.0,
            "trajectory_count": t_cnt,
            "indexed_steps": s_cnt,
        }

    def close(self) -> None:
        with self._lock:
            self._conn.close()


STORAGE_BACKEND_CATALOG: list[dict[str, Any]] = [
    {
        "id": "sqlite_fts",
        "name": "SQLite WAL + FTS5",
        "badge": "零依赖内置",
        "license": "Public Domain",
        "stack": ["SQLite WAL", "zlib 延迟物化", "FTS5 BM25 倒排索引"],
        "description": "零外部依赖的嵌入式引擎：元数据与 zlib 压缩载荷分离存储，内置 FTS5 Unicode61 倒排索引实现毫秒级跨轨迹全文检索。",
        "packages": [],
        "install_cmd": "",
        "default_name": "trajlens_workspace.db",
    },
    {
        "id": "duckdb",
        "name": "DuckDB OLAP",
        "badge": "列式分析",
        "license": "MIT",
        "stack": ["DuckDB C++ 向量化引擎", "列式步骤表", "Zstd Parquet 导出"],
        "description": "“分析版 SQLite”：单文件列式存储，适合大规模轨迹步骤聚合统计、向量化全文扫描及一键导出 Zstd Parquet 数据湖。",
        "packages": ["duckdb"],
        "install_cmd": "pip install duckdb",
        "default_name": "trajlens_workspace.duckdb",
    },
    {
        "id": "lancedb",
        "name": "LanceDB (Lance + DataFusion)",
        "badge": "Rust + Tantivy",
        "license": "Apache-2.0",
        "stack": ["Rust Lance 格式", "Apache DataFusion", "Tantivy 全文索引"],
        "description": "基于 Apache Arrow & DataFusion 的现代 AI 列式湖仓：随机读取比 Parquet 快百倍，原生集成 Tantivy 倒排索引与向量混合检索能力。",
        "packages": ["lancedb", "pyarrow"],
        "install_cmd": "pip install lancedb pyarrow",
        "default_name": "trajlens_lancedb",
    },
    {
        "id": "vortex",
        "name": "Vortex + FTS5",
        "badge": "LF AI 次世代列存",
        "license": "Apache-2.0",
        "stack": ["Vortex 列式压缩", "Arrow 零拷贝", "伴生 FTS5 倒排索引"],
        "description": "开源本地列式存储方案：使用 LF AI Vortex 格式高压缩存储轨迹载荷，配合伴生 SQLite FTS5 倒排索引。",
        "packages": ["vortex", "pyarrow"],
        "install_cmd": "pip install vortex-data pyarrow",
        "default_name": "trajlens_vortex",
    },
]


def _pkg_version(pkg: str) -> str:
    dist_name = "vortex-data" if pkg == "vortex" else pkg
    try:
        return importlib.metadata.version(dist_name)
    except Exception:
        return ""


def is_backend_available(backend_id: str) -> bool:
    entry = next((b for b in STORAGE_BACKEND_CATALOG if b["id"] == backend_id), None)
    if not entry:
        return False
    return all(importlib.util.find_spec(p) is not None for p in entry["packages"])


def default_path_for_backend(backend_id: str, base_dir: Path | str) -> Path:
    entry = next((b for b in STORAGE_BACKEND_CATALOG if b["id"] == backend_id), None)
    name = entry["default_name"] if entry else f"trajlens_{backend_id}"
    return Path(base_dir).expanduser().resolve() / name


def list_storage_backends(active_id: str = "sqlite_fts", active_store: BaseTrajectoryStore | None = None) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    for entry in STORAGE_BACKEND_CATALOG:
        bid = entry["id"]
        avail = is_backend_available(bid)
        versions = {p: _pkg_version(p) for p in entry["packages"] if importlib.util.find_spec(p) is not None}
        item = {
            **entry,
            "available": avail,
            "active": bid == active_id,
            "versions": versions,
        }
        if bid == active_id and active_store is not None:
            try:
                item["stats"] = active_store.get_stats()
            except Exception:
                pass
        out.append(item)
    return out


def create_workspace_store(backend: str = "sqlite_fts", path: Path | str | None = None) -> BaseTrajectoryStore:
    bid = (backend or "sqlite_fts").strip().lower()
    if bid not in {b["id"] for b in STORAGE_BACKEND_CATALOG}:
        raise ValueError(f"Unknown storage backend: {backend}")
    if not is_backend_available(bid):
        entry = next(b for b in STORAGE_BACKEND_CATALOG if b["id"] == bid)
        raise RuntimeError(f"Storage backend '{bid}' requires packages {entry['packages']}. Install via: {entry['install_cmd']}")
    if bid == "sqlite_fts":
        return SQLiteFTSTrajectoryStore(path)
    if bid == "duckdb":
        return DuckDBTrajectoryStore(path)
    if bid == "lancedb":
        if path is None or str(path).strip().lower() in ("", ":memory:", "none"):
            raise ValueError("LanceDB backend requires a directory path")
        return LanceDBTrajectoryStore(path)
    if bid == "vortex":
        if path is None or str(path).strip().lower() in ("", ":memory:", "none"):
            raise ValueError("Vortex backend requires a directory path")
        return VortexSidecarTrajectoryStore(path)
    raise ValueError(f"Unsupported backend: {backend}")


def migrate_workspace_store(src: BaseTrajectoryStore, dst: BaseTrajectoryStore) -> dict[str, int]:
    snap = src.export_snapshot()
    dst.import_snapshot(snap)
    return {
        "trajectories": len(snap.get("records") or []),
        "audits": len(snap.get("audit_results") or {}),
        "diagnoses": len(snap.get("diagnoses") or {}),
        "translations": len(snap.get("translations") or {}),
        "rules": len(snap.get("rules") or []),
    }


def benchmark_available_backends(
    records: list[TrajectoryRecord],
    scratch_root: Path,
    sample_query: str = "error",
) -> list[dict[str, Any]]:
    """Run a quick local write + point-read + full-text search benchmark across available backends."""
    results: list[dict[str, Any]] = []
    bench_dir = scratch_root / f"bench_{int(time.time() * 1000)}"
    bench_dir.mkdir(parents=True, exist_ok=True)
    target_id = records[0].run_id if records else ""
    try:
        for entry in STORAGE_BACKEND_CATALOG:
            bid = entry["id"]
            if not is_backend_available(bid):
                results.append({"id": bid, "name": entry["name"], "available": False, "error": "not installed"})
                continue
            target_path = bench_dir / entry["default_name"]
            store: BaseTrajectoryStore | None = None
            try:
                store = create_workspace_store(bid, target_path)
                t0 = time.perf_counter()
                store.replace_trajectories(records)
                write_ms = round((time.perf_counter() - t0) * 1000, 2)

                t1 = time.perf_counter()
                if target_id:
                    store.get_trajectory(target_id)
                read_ms = round((time.perf_counter() - t1) * 1000, 2)

                t2 = time.perf_counter()
                hits = store.search_steps(sample_query, limit=25)
                search_ms = round((time.perf_counter() - t2) * 1000, 2)

                st = store.get_stats()
                results.append({
                    "id": bid,
                    "name": entry["name"],
                    "license": entry["license"],
                    "available": True,
                    "write_ms": write_ms,
                    "point_read_ms": read_ms,
                    "search_ms": search_ms,
                    "search_hits": len(hits),
                    "disk_bytes": st.get("disk_bytes", 0),
                    "raw_bytes": st.get("raw_bytes", 0),
                    "compressed_bytes": st.get("compressed_bytes", 0),
                    "compression_ratio": st.get("compression_ratio", 1.0),
                    "indexed_steps": st.get("indexed_steps", 0),
                })
            except Exception as exc:
                results.append({"id": bid, "name": entry["name"], "available": True, "error": str(exc)})
            finally:
                if store is not None:
                    try:
                        store.close()
                    except Exception:
                        pass
                # Clean per-backend artifacts immediately; never let cleanup failures
                # (including external sandbox/BaseException hooks) discard benchmark results.
                try:
                    if target_path.is_dir():
                        shutil.rmtree(target_path, ignore_errors=True)
                    else:
                        for suffix in ("", "-wal", "-shm"):
                            p = Path(str(target_path) + suffix)
                            if p.exists():
                                p.unlink()
                except BaseException:
                    pass
    finally:
        try:
            shutil.rmtree(bench_dir, ignore_errors=True)
        except BaseException:
            pass
    return results
