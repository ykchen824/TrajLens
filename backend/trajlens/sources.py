"""Trajectory data sources: local coding agents, URLs, paste, local corpora, HF Hub, and agentpile."""

from __future__ import annotations

import http.client
import itertools
import json
import os
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any, Iterator

from .identity import allocate_unique_id, remember_source_name
from .models import TrajectoryRecord
from .parsers import (
    _is_agent_event_stream,
    _iter_jsonl_lines,
    detect_trajectory_format,
    extract_json_events,
    parse_agent_event_stream,
    parse_claude_code_session,
    parse_codebuddy_cli_session,
    parse_codex_cli_rollout,
    parse_deepseek_trajectory,
    parse_single_trajectory,
)

_GENERIC_TRACE_STEMS = {
    "solve_out", "trace", "output", "trajectory", "log", "messages", "events", "session", "rollout",
}
_SKIP_DIR_FILENAMES = {
    "readme.md", "time_taken.txt", "cli_version.txt", "system_monitor.log", "system_montior.log",
    "error.log", "solve_parsed.txt", "metrics.json", "metrics_averaged.json",
    "metrics_averaged_exact_match.json", "manifest.json", "config.json",
}
_SKIP_DIR_PREFIXES = ("judge_output", "judgement")
_SKIP_DIR_SUFFIXES = ("_judgement.txt",)


def _should_skip_corpus_file(f: Path) -> bool:
    lname = f.name.lower()
    if lname in _SKIP_DIR_FILENAMES:
        return True
    if any(lname.startswith(p) for p in _SKIP_DIR_PREFIXES):
        return True
    if any(lname.endswith(s) for s in _SKIP_DIR_SUFFIXES):
        return True
    return False


def _enrich_record_from_dir(rec: TrajectoryRecord, trace_path: Path, root: Path | None = None) -> None:
    """Attach sibling metrics/duration/judgement metadata and smart parent-based naming generically."""
    meta = rec.metadata if isinstance(rec.metadata, dict) else {}
    rec.metadata = meta
    parent = trace_path.parent
    stem_low = trace_path.stem.lower()
    if stem_low in _GENERIC_TRACE_STEMS and parent.name:
        meta["source_name"] = parent.name
        if not meta.get("instance_id") or str(meta["instance_id"]).strip().lower() in _GENERIC_TRACE_STEMS:
            meta["instance_id"] = parent.name
        if not meta.get("run_id") or str(meta["run_id"]).strip().lower() in _GENERIC_TRACE_STEMS:
            meta["run_id"] = parent.name
        if root is not None and parent.parent != parent and parent.parent.name and parent.parent != root:
            meta.setdefault("dataset_source", parent.parent.name)
    elif root is not None and root.is_dir() and parent != root and parent.name:
        meta.setdefault("dataset_source", parent.name)

    if not parent.is_dir():
        return

    # Sibling metrics.json (small flat dict of scalars)
    metrics_path = parent / "metrics.json"
    if metrics_path.is_file() and metrics_path.stat().st_size <= 32_768:
        try:
            mdata = json.loads(metrics_path.read_text(encoding="utf-8", errors="replace"))
            if isinstance(mdata, dict):
                flat = {
                    k: v for k, v in mdata.items()
                    if isinstance(v, (int, float, bool, str)) or v is None
                }
                if flat:
                    meta["metrics"] = flat
                    if not rec.ground_truth_labels:
                        rec.ground_truth_labels = [
                            {"name": k, "value": v}
                            for k, v in flat.items()
                            if isinstance(v, (int, float, bool))
                        ]
        except Exception:
            pass

    # Sibling time_taken.txt
    time_path = parent / "time_taken.txt"
    if time_path.is_file() and time_path.stat().st_size <= 256:
        try:
            dur = time_path.read_text(encoding="utf-8", errors="replace").strip()
            if dur and "\n" not in dur:
                meta["duration"] = dur
        except Exception:
            pass

    # Sibling *_judgement.txt
    judgements: dict[str, str] = {}
    for jf in sorted(parent.glob("*_judgement.txt")):
        if jf.is_file() and jf.stat().st_size <= 4096:
            try:
                val = jf.read_text(encoding="utf-8", errors="replace").strip()
                if val:
                    key = jf.stem.replace("_judgement", "")
                    judgements[key] = val.splitlines()[0][:120]
            except Exception:
                pass
    if judgements:
        meta["judgements"] = judgements


def iter_claude_code_sessions(
    path: str | Path | None = None,
    limit: int | None = None,
    redact: bool = False,
) -> Iterator[TrajectoryRecord]:
    """Auto-discover `~/.claude/projects/**/*.jsonl` or parse a given file/directory."""
    root = Path(path).expanduser() if path else Path.home() / ".claude" / "projects"
    if not root.exists():
        return
    files = [root] if root.is_file() else sorted(
        (p for p in root.rglob("*.jsonl") if "subagents" not in p.parts),
        key=lambda p: p.stat().st_mtime,
        reverse=True,
    )
    count = 0
    for f in files:
        if limit is not None and count >= limit:
            break
        rec = parse_claude_code_session(f, redact=redact)
        if rec.state:
            yield rec
            count += 1


def iter_codebuddy_cli_sessions(
    path: str | Path | None = None,
    limit: int | None = None,
    redact: bool = False,
) -> Iterator[TrajectoryRecord]:
    """Auto-discover `~/.codebuddy/projects/**/*.jsonl` or parse a given file/directory."""
    root = Path(path).expanduser() if path else Path.home() / ".codebuddy" / "projects"
    if not root.exists():
        return
    files = [root] if root.is_file() else sorted(
        (p for p in root.rglob("*.jsonl") if "subagents" not in p.parts and "tool-results" not in p.parts),
        key=lambda p: p.stat().st_mtime,
        reverse=True,
    )
    count = 0
    for f in files:
        if limit is not None and count >= limit:
            break
        rec = parse_codebuddy_cli_session(f, redact=redact)
        if rec.state:
            yield rec
            count += 1


def iter_codex_cli_sessions(
    path: str | Path | None = None,
    limit: int | None = None,
    redact: bool = False,
) -> Iterator[TrajectoryRecord]:
    """Auto-discover `~/.codex/sessions/**/rollout-*.jsonl` or parse a given file/directory."""
    root = Path(path).expanduser() if path else Path.home() / ".codex" / "sessions"
    if not root.exists():
        return
    files = [root] if root.is_file() else sorted(
        root.rglob("rollout-*.jsonl"),
        key=lambda p: p.stat().st_mtime,
        reverse=True,
    )
    count = 0
    for f in files:
        if limit is not None and count >= limit:
            break
        rec = parse_codex_cli_rollout(f, redact=redact)
        if isinstance(rec.state, dict) and rec.state.get("input"):
            yield rec
            count += 1


def iter_deepseek_sessions(
    path: str | Path,
    limit: int | None = None,
    redact: bool = False,
) -> Iterator[TrajectoryRecord]:
    """Read DeepSeek single-session `.json`/`.jsonl`/`.jsonl.gz` files from a path or directory."""
    root = Path(path).expanduser()
    files = [root] if root.is_file() else sorted(
        p for p in root.rglob("*")
        if p.is_file() and (p.suffix.lower() in (".json", ".jsonl") or p.name.lower().endswith(".jsonl.gz"))
    )
    count = 0
    for f in files:
        if limit is not None and count >= limit:
            break
        yield parse_deepseek_trajectory(f, redact=redact)
        count += 1


def iter_harness_sessions(
    path: str | Path,
    limit: int | None = None,
    redact: bool = False,
) -> Iterator[TrajectoryRecord]:
    """Auto-detect and read `.traj` (SWE-agent), OpenHands, ATIF, LangSmith, or generic harness files."""
    root = Path(path).expanduser()
    files = [root] if root.is_file() else sorted(
        p for p in root.rglob("*")
        if p.is_file()
        and (p.suffix.lower() in (".traj", ".json", ".jsonl") or p.name.lower().endswith(".jsonl.gz"))
    )
    count = 0
    for f in files:
        if limit is not None and count >= limit:
            break
        yield _allocate_local_record(parse_single_trajectory(f, agent_hint="auto", redact=redact), f.stem)
        count += 1


def _allocate_local_record(rec: TrajectoryRecord, source_name: str) -> TrajectoryRecord:
    """Give a freshly parsed record a system-assigned id and keep the file stem as its label."""
    rid = allocate_unique_id()
    rec.run_id = rid
    remember_source_name(rec.metadata, source_name)
    return rec


_ROW_TRAJ_KEYS = (
    "multi_agent_trajectory",
    "trajectory",
    "messages",
    "board_messages",
    "chat_history",
    "group_chat",
    "dialogue",
    "dialog",
    "transcript",
    "interactions",
    "agent_messages",
    "sub_agent_trajectory",
    "conversations",
    "steps",
    "trace",
    "history",
    "events",
    "traj",
    "turns",
    "original_messages",
    "state",
)


def normalize_hf_dataset_id(raw: str) -> str:
    """Normalize a Hugging Face repo id or full dataset URL into `owner/name`."""
    s = (raw or "").strip()
    if not s:
        return ""
    if s.startswith(("http://", "https://")):
        parsed = urllib.parse.urlparse(s)
        parts = [p for p in parsed.path.split("/") if p]
        if "datasets" in parts:
            idx = parts.index("datasets")
            parts = parts[idx + 1:]
        if len(parts) >= 2:
            return f"{parts[0]}/{parts[1]}"
        if len(parts) == 1:
            return parts[0]
    return s.strip("/")


def _maybe_parse_json_container(val: Any) -> Any:
    if isinstance(val, str):
        s = val.strip()
        if s.startswith(("[", "{")):
            try:
                return json.loads(s)
            except Exception:
                return val
    return val


def _looks_like_traj_container(val: Any) -> bool:
    parsed = _maybe_parse_json_container(val)
    if isinstance(parsed, list) and parsed and isinstance(parsed[0], dict):
        sample = parsed[0]
        return any(k in sample for k in ("role", "content", "thought", "action", "observation", "from", "value", "speaker", "sender", "agent", "tool_calls", "type", "text", "message"))
    if isinstance(parsed, dict) and parsed:
        if isinstance(parsed.get("subagents"), dict) and parsed["subagents"]:
            return True
        for k in ("messages", "steps", "trajectory", "events", "history", "input", "conversations", "board_messages", "dialogue"):
            sub = parsed.get(k)
            if isinstance(sub, list) and sub and isinstance(sub[0], dict):
                return True
    return False


def detect_row_trajectory_columns(row: dict[str, Any]) -> list[str]:
    """Return candidate trajectory columns in priority order for a dataset row."""
    found: list[str] = []
    for k in _ROW_TRAJ_KEYS:
        if k in row and row[k] is not None and _looks_like_traj_container(row[k]):
            found.append(k)
    for k, v in row.items():
        if k in found or v is None:
            continue
        if isinstance(v, (list, dict)) or (isinstance(v, str) and len(v) > 20 and v.lstrip().startswith(("[", "{"))):
            if _looks_like_traj_container(v):
                found.append(k)
    return found


def _extract_record_from_row(
    row: dict[str, Any],
    default_id: str,
    source_tag: str,
    redact: bool = False,
    traj_column: str | None = None,
) -> TrajectoryRecord:
    # The record id is always system-assigned; the dataset name stays as a label.
    source_name = str(
        row.get("instance_id")
        or row.get("traj_id")
        or row.get("trajectory_id")
        or row.get("id")
        or default_id
    )
    run_id = allocate_unique_id()
    avail_cols = detect_row_trajectory_columns(row)
    chosen_col = ""
    raw_traj_val: Any = None
    if traj_column and traj_column != "auto" and traj_column in row and row[traj_column] is not None:
        chosen_col = traj_column
        raw_traj_val = _maybe_parse_json_container(row[traj_column])
    elif avail_cols:
        chosen_col = avail_cols[0]
        raw_traj_val = _maybe_parse_json_container(row[chosen_col])
    elif isinstance(row.get("subagents"), dict):
        chosen_col = "subagents"
        raw_traj_val = {"subagents": row["subagents"], "coordinator": row.get("coordinator")}
    elif isinstance(row.get("input"), list):
        chosen_col = "input"
        raw_traj_val = {"input": row["input"]}

    if raw_traj_val is None:
        traj_payload: Any = row
    elif chosen_col == "steps" and isinstance(raw_traj_val, list):
        traj_payload = {"steps": raw_traj_val}
    elif chosen_col == "input" and isinstance(raw_traj_val, list):
        traj_payload = {"input": raw_traj_val}
    else:
        traj_payload = raw_traj_val

    gt_labels: list[dict[str, Any]] = []
    for k in ("target", "exit_status", "label", "labels", "failure_mode", "resolved", "reward"):
        if k in row and row[k] is not None:
            gt_labels.append({"name": k, "value": row[k]})

    rec = parse_single_trajectory(
        traj_payload,
        agent_hint="auto",
        redact=redact,
        run_id=run_id,
        source=source_tag,
    )
    rec.run_id = run_id
    remember_source_name(rec.metadata, source_name)
    if chosen_col:
        rec.metadata["trajectory_column"] = chosen_col
    if avail_cols:
        rec.metadata["available_trajectory_columns"] = avail_cols
    if isinstance(row.get("traj_id"), str) and row["traj_id"].strip():
        rec.metadata.setdefault("traj_id", row["traj_id"].strip())
    if isinstance(row.get("patch"), str) and row["patch"].strip():
        rec.metadata.setdefault("patch", row["patch"])
    agent_override = row.get("model_name") or row.get("agent_name")
    if agent_override:
        rec.agent_type = str(agent_override)
    elif rec.agent_type == "generic":
        rec.agent_type = "dataset"
    for k, dest in (
        ("model_name", "model"),
        ("model", "model"),
        ("agent_name", "agent_name"),
        ("agent", "agent_name"),
        ("source", "dataset_source"),
        ("dataset", "dataset_source"),
        ("repo", "repo"),
        ("instance_id", "instance_id"),
        ("split", "split"),
    ):
        v = row.get(k)
        if isinstance(v, str) and v.strip():
            rec.metadata.setdefault(dest, v.strip())
    if isinstance(row.get("instance_id"), str) and row["instance_id"].strip():
        rec.metadata["instance_id"] = row["instance_id"].strip()
    rec.ground_truth_labels = gt_labels or rec.ground_truth_labels
    return rec


def _iter_parquet_rows(file_path: Path, batch_size: int = 256) -> Iterator[dict[str, Any]]:
    """Stream rows from a Parquet shard without loading the whole file into memory."""
    try:
        import pyarrow.parquet as pq  # type: ignore[import-not-found]

        pf = pq.ParquetFile(file_path)
        for batch in pf.iter_batches(batch_size=batch_size):
            for row in batch.to_pylist():
                yield row
        return
    except ImportError:
        pass

    try:
        import pandas as pd  # type: ignore[import-not-found]

        df = pd.read_parquet(file_path)
        for row in df.to_dict(orient="records"):
            yield row
        return
    except ImportError as exc:
        raise RuntimeError(
            f"Cannot read Parquet file {file_path.name}: install pyarrow (`pip install pyarrow`)."
        ) from exc


def iter_local_corpus(
    path: str | Path,
    limit: int | None = None,
    redact: bool = False,
    force_harness: bool = False,
) -> Iterator[TrajectoryRecord]:
    """
    Stream trajectories from a local file or large downloaded Hugging Face directory
    containing sharded `.parquet`, `.jsonl`, `.jsonl.gz`, `.json`, or `.traj` files.
    """
    root = Path(path).expanduser()
    if root.is_file():
        files = [root]
    else:
        supported = {".parquet", ".jsonl", ".gz", ".json", ".traj", ".txt", ".log"}
        files = sorted(
            p for p in root.rglob("*")
            if p.is_file()
            and ".cache" not in p.parts
            and (p.suffix.lower() in supported or p.name.lower().endswith(".jsonl.gz"))
            and not _should_skip_corpus_file(p)
        )

    yielded = 0
    for f in files:
        if limit is not None and yielded >= limit:
            break

        lname = f.name.lower()
        if lname.endswith(".parquet"):
            for idx, row in enumerate(_iter_parquet_rows(f)):
                if limit is not None and yielded >= limit:
                    break
                rec = _extract_record_from_row(row, f"{f.stem}#{idx}", f"parquet:{f.name}", redact)
                _enrich_record_from_dir(rec, f, root)
                yield rec
                yielded += 1

        elif lname.endswith(".jsonl") or lname.endswith(".jsonl.gz"):
            sample_objs = list(itertools.islice(_iter_jsonl_lines(f), 15))
            if not sample_objs:
                continue
            first_obj = sample_objs[0]
            has_row_containers = any(k in first_obj for k in ("trajectory", "messages", "conversations"))
            fmt = detect_trajectory_format(sample_objs, force_harness=force_harness)
            if fmt == "generic":
                fmt = detect_trajectory_format(first_obj, force_harness=force_harness)
            if not has_row_containers and fmt in ("codex_cli", "codebuddy_cli", "claude_code", "antigravity"):
                rec = _allocate_local_record(
                    parse_single_trajectory(f, agent_hint=fmt, redact=redact, force_harness=force_harness),
                    f.stem,
                )
                _enrich_record_from_dir(rec, f, root)
                yield rec
                yielded += 1
            elif fmt == "deepseek" and "choices" not in first_obj and "messages" not in first_obj:
                rec = _allocate_local_record(parse_deepseek_trajectory(f, redact=redact), f.stem)
                _enrich_record_from_dir(rec, f, root)
                yield rec
                yielded += 1
            else:
                events = extract_json_events(f)
                if _is_agent_event_stream(events):
                    rec = _allocate_local_record(
                        parse_agent_event_stream(events, redact=redact, source=f"stream:{f.name}", fallback_id=f.stem),
                        f.stem,
                    )
                    _enrich_record_from_dir(rec, f, root)
                    yield rec
                    yielded += 1
                else:
                    for idx, row in enumerate(_iter_jsonl_lines(f)):
                        if limit is not None and yielded >= limit:
                            break
                        rec = _extract_record_from_row(row, f"{f.stem}#{idx}", f"jsonl:{f.name}", redact)
                        _enrich_record_from_dir(rec, f, root)
                        yield rec
                        yielded += 1

        elif lname.endswith(".txt") or lname.endswith(".log"):
            events = extract_json_events(f)
            if not events or not _is_agent_event_stream(events):
                continue
            try:
                rec = _allocate_local_record(
                    parse_agent_event_stream(events, redact=redact, source=f"stream:{f.name}", fallback_id=f.stem),
                    f.stem,
                )
            except ValueError:
                continue
            _enrich_record_from_dir(rec, f, root)
            yield rec
            yielded += 1

        elif lname.endswith(".traj"):
            rec = _allocate_local_record(parse_single_trajectory(f, agent_hint="swe_agent", redact=redact), f.stem)
            _enrich_record_from_dir(rec, f, root)
            yield rec
            yielded += 1

        elif lname.endswith(".json"):
            try:
                obj = json.loads(f.read_text(encoding="utf-8", errors="replace"))
            except Exception:
                if root.is_file():
                    raise
                continue
            if (
                isinstance(obj, list)
                and obj
                and isinstance(obj[0], dict)
                and any(k in obj[0] for k in ("steps", "messages", "trajectory", "conversations", "history"))
            ):
                for idx, row in enumerate(obj):
                    if limit is not None and yielded >= limit:
                        break
                    rec = _extract_record_from_row(row, f"{f.stem}#{idx}", f"json:{f.name}", redact)
                    _enrich_record_from_dir(rec, f, root)
                    yield rec
                    yielded += 1
            else:
                try:
                    rec = _allocate_local_record(parse_single_trajectory(obj, agent_hint="auto", redact=redact, source=f"json:{f.name}"), f.stem)
                except ValueError:
                    if root.is_file():
                        raise
                    continue
                _enrich_record_from_dir(rec, f, root)
                yield rec
                yielded += 1


def normalize_remote_url(url: str) -> str:
    """Validate HTTP(S) URL and rewrite GitHub/HuggingFace `blob` URLs to raw download URLs."""
    parsed = urllib.parse.urlparse(url.strip())
    if parsed.scheme not in ("http", "https") or not parsed.netloc:
        raise ValueError(f"Invalid URL (must be http:// or https://): {url}")

    # github.com/<owner>/<repo>/blob/<branch>/<path> -> raw.githubusercontent.com/<owner>/<repo>/<branch>/<path>
    if parsed.netloc.lower() == "github.com":
        parts = parsed.path.strip("/").split("/")
        if len(parts) >= 5 and parts[2] == "blob":
            raw_path = "/".join([parts[0], parts[1], *parts[3:]])
            return f"https://raw.githubusercontent.com/{raw_path}"

    # huggingface.co/datasets/<repo>/blob/<rev>/<path> -> .../resolve/<rev>/<path>
    if parsed.netloc.lower() == "huggingface.co" and "/blob/" in parsed.path:
        return parsed._replace(path=parsed.path.replace("/blob/", "/resolve/", 1)).geturl()

    return parsed.geturl()


def iter_url_trajectories(
    url: str,
    limit: int | None = None,
    redact: bool = False,
    headers: dict[str, str] | None = None,
    timeout_s: float = 30.0,
    max_bytes: int = 100 * 1024 * 1024,
) -> Iterator[TrajectoryRecord]:
    """Fetch trajectory JSON/JSONL/JSONL.GZ/TRAJ/Parquet from a remote URL and stream-parse it."""
    norm_url = normalize_remote_url(url)
    req_headers = {"User-Agent": "TrajLens/0.2"}
    if headers:
        req_headers.update(headers)

    req = urllib.request.Request(norm_url, headers=req_headers, method="GET")
    with urllib.request.urlopen(req, timeout=timeout_s) as resp:
        chunks: list[bytes] = []
        total = 0
        while True:
            chunk = resp.read(65536)
            if not chunk:
                break
            total += len(chunk)
            if total > max_bytes:
                raise ValueError(f"Remote file exceeded max size ({max_bytes} bytes).")
            chunks.append(chunk)
        raw_bytes = b"".join(chunks)

    url_path = urllib.parse.urlparse(norm_url).path.lower()
    if url_path.endswith(".jsonl.gz"):
        suffix = ".jsonl.gz"
    elif url_path.endswith(".jsonl"):
        suffix = ".jsonl"
    elif url_path.endswith(".parquet"):
        suffix = ".parquet"
    elif url_path.endswith(".traj"):
        suffix = ".traj"
    elif url_path.endswith(".json"):
        suffix = ".json"
    else:
        # Guess JSON vs JSONL from content
        text_head = raw_bytes[:2048].decode("utf-8", errors="ignore").lstrip()
        suffix = ".json" if text_head.startswith("[") else ".jsonl"

    with tempfile.TemporaryDirectory() as tmp:
        tmp_file = Path(tmp) / f"remote_trace{suffix}"
        tmp_file.write_bytes(raw_bytes)
        for rec in iter_local_corpus(tmp_file, limit=limit, redact=redact):
            rec.source = f"url:{norm_url}"
            yield rec


def iter_pasted_trajectories(
    raw_text: str,
    limit: int | None = None,
    redact: bool = False,
    run_id_prefix: str = "paste",
) -> Iterator[TrajectoryRecord]:
    """Parse pasted JSON object, JSON array, or multi-line JSONL directly in memory."""
    text = raw_text.strip()
    if not text:
        return

    if text.startswith("{") or text.startswith("["):
        try:
            obj = json.loads(text)
            if (
                isinstance(obj, list)
                and obj
                and isinstance(obj[0], dict)
                and any(k in obj[0] for k in ("steps", "messages", "trajectory", "conversations", "history"))
            ):
                for idx, row in enumerate(obj):
                    if limit is not None and idx >= limit:
                        break
                    yield _extract_record_from_row(row, f"{run_id_prefix}#{idx}", "paste:json", redact)
                return
            yield _allocate_local_record(parse_single_trajectory(obj, agent_hint="auto", redact=redact, source="paste:json"), f"{run_id_prefix}-001")
            return
        except json.JSONDecodeError:
            pass

    lines = [json.loads(ln) for ln in text.splitlines() if ln.strip()]
    if not lines:
        return
    fmt = detect_trajectory_format(lines)
    if fmt in ("codex_cli", "codebuddy_cli", "claude_code", "openhands"):
        yield _allocate_local_record(parse_single_trajectory(lines, agent_hint=fmt, redact=redact, source="paste:jsonl"), f"{run_id_prefix}-001")
    elif fmt == "deepseek" and not any(k in lines[0] for k in ("trajectory", "messages", "steps")):
        yield _allocate_local_record(parse_deepseek_trajectory(lines, redact=redact, source="paste:jsonl"), f"{run_id_prefix}-001")
    else:
        for idx, row in enumerate(lines):
            if limit is not None and idx >= limit:
                break
            yield _extract_record_from_row(row, f"{run_id_prefix}#{idx}", "paste:jsonl", redact)


def _discover_hf_repo_tree_dirs(dataset_repo: str, hf_token: str | None = None) -> list[dict[str, str]]:
    """Fallback for HF dataset repos without Parquet splits: list top-level directories via Hub API."""
    url = f"https://huggingface.co/api/datasets/{dataset_repo}/tree/main"
    headers = {"Accept": "application/json", "User-Agent": "TrajLens/0.2"}
    if hf_token:
        headers["Authorization"] = f"Bearer {hf_token}"
    req = urllib.request.Request(url, headers=headers, method="GET")
    with urllib.request.urlopen(req, timeout=25) as resp:
        items = json.loads(resp.read().decode("utf-8"))
    out: list[dict[str, str]] = []
    for x in items if isinstance(items, list) else []:
        if not isinstance(x, dict) or x.get("type") != "directory":
            continue
        name = str(x.get("path") or "").strip()
        if not name or name.startswith(".") or name in ("viewer_data",):
            continue
        out.append({"config": name, "split": "files", "kind": "repo_tree"})
    return out


def _iter_hf_repo_tree(
    dataset_repo: str,
    config: str | None = None,
    limit: int | None = 10,
    offset: int = 0,
    redact: bool = False,
    hf_token: str | None = None,
) -> Iterator[TrajectoryRecord]:
    """Generic fallback streamer for file-tree HF dataset repos (without datasets-server splits)."""
    headers = {"Accept": "application/json", "User-Agent": "TrajLens/0.2"}
    if hf_token:
        headers["Authorization"] = f"Bearer {hf_token}"
    if not config or config == "auto":
        dirs = _discover_hf_repo_tree_dirs(dataset_repo, hf_token=hf_token)
        if not dirs:
            return
        config = dirs[0]["config"]

    tree_url = f"https://huggingface.co/api/datasets/{dataset_repo}/tree/main/{urllib.parse.quote(config)}"
    top_entries = _get_json_with_retry(tree_url, headers)
    if not isinstance(top_entries, list):
        return
    sub_dirs = [str(x["path"]) for x in top_entries if isinstance(x, dict) and x.get("type") == "directory"]
    if not sub_dirs:
        sub_dirs = [config]

    resolve_root = f"https://huggingface.co/datasets/{dataset_repo}/resolve/main"
    skipped = 0
    yielded = 0
    for sd in sub_dirs:
        if limit is not None and yielded >= limit:
            break
        if skipped < offset:
            skipped += 1
            continue
        try:
            listing = _get_json_with_retry(
                f"https://huggingface.co/api/datasets/{dataset_repo}/tree/main/{urllib.parse.quote(sd)}",
                headers,
            )
        except Exception:
            continue
        if not isinstance(listing, list):
            continue
        file_names = {Path(str(x["path"])).name: str(x["path"]) for x in listing if isinstance(x, dict) and x.get("type") == "file"}
        trace_rel = file_names.get("solve_out.txt")
        if not trace_rel:
            for nm, rel in sorted(file_names.items()):
                if not _should_skip_corpus_file(Path(nm)) and nm.lower().endswith((".jsonl", ".traj", ".txt", ".log", ".json")):
                    trace_rel = rel
                    break
        if not trace_rel:
            continue
        req = urllib.request.Request(f"{resolve_root}/{urllib.parse.quote(trace_rel)}", headers=headers, method="GET")
        try:
            with urllib.request.urlopen(req, timeout=60) as resp:
                raw_text = resp.read().decode("utf-8", errors="replace")
        except Exception:
            continue
        events = extract_json_events(raw_text)
        if _is_agent_event_stream(events):
            rec = _allocate_local_record(
                parse_agent_event_stream(events, redact=redact, source=f"hf-tree:{dataset_repo}", fallback_id=Path(sd).name),
                Path(sd).name,
            )
        else:
            try:
                rec = _allocate_local_record(parse_single_trajectory(raw_text, agent_hint="auto", redact=redact, source=f"hf-tree:{dataset_repo}"), Path(sd).name)
            except Exception:
                continue
        rec.metadata["dataset_source"] = f"{dataset_repo}/{config}"
        if "metrics.json" in file_names:
            try:
                mreq = urllib.request.Request(f"{resolve_root}/{urllib.parse.quote(file_names['metrics.json'])}", headers=headers, method="GET")
                with urllib.request.urlopen(mreq, timeout=20) as resp:
                    mdata = json.loads(resp.read().decode("utf-8", errors="replace"))
                if isinstance(mdata, dict):
                    rec.metadata["metrics"] = mdata
                    if not rec.ground_truth_labels:
                        rec.ground_truth_labels = [{"name": k, "value": v} for k, v in mdata.items() if isinstance(v, (int, float, bool))]
            except Exception:
                pass
        if "time_taken.txt" in file_names:
            try:
                treq = urllib.request.Request(f"{resolve_root}/{urllib.parse.quote(file_names['time_taken.txt'])}", headers=headers, method="GET")
                with urllib.request.urlopen(treq, timeout=15) as resp:
                    dur = resp.read().decode("utf-8", errors="replace").strip()
                if dur:
                    rec.metadata["duration"] = dur
            except Exception:
                pass
        yield rec
        yielded += 1


def discover_hf_splits(dataset_repo: str, hf_token: str | None = None, base_url: str | None = None) -> list[dict[str, str]]:
    """Query Hugging Face Datasets Server `/splits`, falling back to repo file-tree dirs when splits are absent."""
    dataset_repo = normalize_hf_dataset_id(dataset_repo)
    token = hf_token or os.environ.get("HF_TOKEN")
    params = urllib.parse.urlencode({"dataset": dataset_repo})
    root = (base_url or "https://datasets-server.huggingface.co").rstrip("/")
    url = f"{root}/splits?{params}"
    headers = {"Accept": "application/json"}
    if token:
        headers["Authorization"] = f"Bearer {token}"

    try:
        req = urllib.request.Request(url, headers=headers, method="GET")
        with urllib.request.urlopen(req, timeout=20) as resp:
            data = json.loads(resp.read().decode("utf-8"))
        splits = [
            {"config": str(s.get("config", "default")), "split": str(s.get("split", "train"))}
            for s in (data.get("splits") or [])
            if isinstance(s, dict)
        ]
        if splits:
            return splits
    except urllib.error.HTTPError:
        pass
    return _discover_hf_repo_tree_dirs(dataset_repo, hf_token=token)


def inspect_hf_dataset(
    dataset_repo: str,
    config: str | None = "auto",
    split: str | None = "auto",
    hf_token: str | None = None,
    base_url: str | None = None,
) -> dict[str, Any]:
    """Discover splits and preview 1 row to report row count, columns, and multi-agent format."""
    repo = normalize_hf_dataset_id(dataset_repo)
    token = hf_token or os.environ.get("HF_TOKEN")
    root = (base_url or "https://datasets-server.huggingface.co").rstrip("/")
    splits = discover_hf_splits(repo, hf_token=token, base_url=base_url)
    info: dict[str, Any] = {
        "dataset": repo,
        "splits": splits,
        "num_rows_total": None,
        "columns": [],
        "trajectory_columns": [],
        "recommended_column": "",
        "sample_format": "",
        "is_multi_agent": False,
    }
    if not splits:
        return info
    eff_cfg = splits[0]["config"] if not config or config == "auto" else config
    eff_sp = splits[0]["split"] if not split or split == "auto" else split
    if eff_sp == "files":
        return info
    try:
        params = urllib.parse.urlencode({
            "dataset": repo,
            "config": eff_cfg,
            "split": eff_sp,
            "offset": 0,
            "length": 1,
        })
        headers = {"Accept": "application/json", "User-Agent": "TrajLens/0.2"}
        if token:
            headers["Authorization"] = f"Bearer {token}"
        data = _get_json_with_retry(f"{root}/rows?{params}", headers, max_retries=2)
        if data.get("num_rows_total") is not None:
            info["num_rows_total"] = int(data["num_rows_total"])
        rows = data.get("rows") or []
        if rows and isinstance(rows[0], dict) and isinstance(rows[0].get("row"), dict):
            sample_row = rows[0]["row"]
            info["columns"] = list(sample_row.keys())
            traj_cols = detect_row_trajectory_columns(sample_row)
            info["trajectory_columns"] = traj_cols
            if traj_cols:
                info["recommended_column"] = traj_cols[0]
                parsed_sample = _maybe_parse_json_container(sample_row[traj_cols[0]])
                fmt = detect_trajectory_format(parsed_sample)
                info["sample_format"] = fmt
                info["is_multi_agent"] = (fmt == "multi_agent_board")
    except Exception:
        pass
    return info


def iter_hf_dataset(
    dataset_repo: str,
    config: str | None = "default",
    split: str | None = "train",
    limit: int | None = 10,
    offset: int = 0,
    redact: bool = False,
    hf_token: str | None = None,
    base_url: str | None = None,
    traj_column: str | None = None,
) -> Iterator[TrajectoryRecord]:
    """
    Stream trajectories from Hugging Face Hub:
    1. Prefers `datasets.load_dataset(..., streaming=True)` if installed.
    2. Falls back to Hugging Face Datasets Server REST API with auto-split discovery and retry.
    """
    dataset_repo = normalize_hf_dataset_id(dataset_repo)
    token = hf_token or os.environ.get("HF_TOKEN")
    eff_config = None if not config or config == "auto" else config
    eff_split = None if not split or split == "auto" else split

    try:
        from datasets import load_dataset  # type: ignore[import-not-found]

        ds = load_dataset(
            dataset_repo,
            name=None if eff_config in (None, "default") else eff_config,
            split=eff_split or "train",
            streaming=True,
            token=token,
        )
        yielded = 0
        for idx, row in enumerate(ds):
            if idx < offset:
                continue
            if limit is not None and yielded >= limit:
                break
            yield _extract_record_from_row(
                dict(row),
                f"{dataset_repo}#{idx}",
                f"hf:{dataset_repo}",
                redact,
                traj_column=traj_column,
            )
            yielded += 1
        return
    except ImportError:
        pass

    root = (base_url or "https://datasets-server.huggingface.co").rstrip("/")

    if eff_split == "files":
        yield from _iter_hf_repo_tree(dataset_repo, config=eff_config, limit=limit, offset=offset, redact=redact, hf_token=token)
        return

    if not eff_config or not eff_split:
        splits = discover_hf_splits(dataset_repo, hf_token=token, base_url=base_url)
        if not splits:
            raise RuntimeError(f"No splits or trajectory directories found for Hugging Face dataset: {dataset_repo}")
        eff_config = eff_config or splits[0]["config"]
        eff_split = eff_split or splits[0]["split"]
        if eff_split == "files":
            yield from _iter_hf_repo_tree(dataset_repo, config=eff_config, limit=limit, offset=offset, redact=redact, hf_token=token)
            return

    # Trajectory rows can be hundreds of KB each; small pages reduce mid-transfer drops.
    page_size = min(20, limit - offset if limit and limit > offset else 20) or 1
    cur_offset = offset
    yielded = 0
    rows_seen = 0
    observed_cols: list[str] = []
    first_errors: list[str] = []
    retried_split_discovery = False

    while limit is None or yielded < limit:
        fetch_len = page_size if limit is None else min(page_size, limit - yielded)
        params = urllib.parse.urlencode({
            "dataset": dataset_repo,
            "config": eff_config,
            "split": eff_split,
            "offset": cur_offset,
            "length": fetch_len,
        })
        url = f"{root}/rows?{params}"
        headers = {"Accept": "application/json", "User-Agent": "TrajLens/0.2"}
        if token:
            headers["Authorization"] = f"Bearer {token}"

        try:
            data = _get_json_with_retry(url, headers)
        except urllib.error.HTTPError as exc:
            if exc.code in (400, 404) and not retried_split_discovery:
                retried_split_discovery = True
                splits = discover_hf_splits(dataset_repo, hf_token=token, base_url=base_url)
                if splits:
                    eff_config = splits[0]["config"]
                    eff_split = splits[0]["split"]
                    continue
            raise
        except (http.client.HTTPException, urllib.error.URLError, TimeoutError, ConnectionError):
            if page_size > 1:
                page_size = max(1, page_size // 2)
                continue
            raise

        rows = data.get("rows", [])
        if not rows:
            break
        for entry in rows:
            if not isinstance(entry, dict):
                continue
            row = entry.get("row", {})
            if not isinstance(row, dict):
                continue
            rows_seen += 1
            if not observed_cols:
                observed_cols = list(row.keys())[:16]
            row_idx = entry.get("row_idx", cur_offset)
            try:
                rec = _extract_record_from_row(
                    row,
                    f"{dataset_repo}#{row_idx}",
                    f"hf-api:{dataset_repo}",
                    redact,
                    traj_column=traj_column,
                )
            except Exception as exc:
                if len(first_errors) < 3:
                    first_errors.append(str(exc)[:180])
                continue
            yield rec
            yielded += 1
        cur_offset += len(rows)
        if data.get("num_rows_total") is not None and cur_offset >= int(data["num_rows_total"]):
            break
        if len(rows) < fetch_len:
            break
        if yielded == 0 and rows_seen >= max(fetch_len, 1):
            break

    if rows_seen > 0 and yielded == 0:
        cols_txt = ", ".join(observed_cols) if observed_cols else "none"
        err_txt = first_errors[0] if first_errors else "unknown parse error"
        raise ValueError(
            f"Fetched {rows_seen} rows from {dataset_repo} (columns: [{cols_txt}]), but none could be parsed as a trajectory: {err_txt}"
        )


def _get_json_with_retry(url: str, headers: dict[str, str], max_retries: int = 6) -> dict[str, Any]:
    last_exc: Exception | None = None
    for attempt in range(max_retries + 1):
        req = urllib.request.Request(url, headers=headers, method="GET")
        try:
            with urllib.request.urlopen(req, timeout=45) as resp:
                return json.loads(resp.read().decode("utf-8"))
        except urllib.error.HTTPError as exc:
            if exc.code in (429, 500, 502, 503, 504) and attempt < max_retries:
                last_exc = exc
                time.sleep(1.5 * (attempt + 1))
                continue
            raise
        except (http.client.HTTPException, urllib.error.URLError, TimeoutError, ConnectionError) as exc:
            last_exc = exc
            if attempt < max_retries:
                time.sleep(1.0 * (attempt + 1))
                continue
            raise
    if last_exc:
        raise last_exc
    return {}


def download_hf_dataset(
    dataset_repo: str,
    local_dir: str | Path,
    allow_patterns: list[str] | None = None,
    max_files: int | None = None,
    hf_token: str | None = None,
) -> dict[str, Any]:
    """
    Download Parquet/JSONL/JSON/TRAJ shards from a Hugging Face dataset repo into `local_dir`
    using `huggingface_hub` so large datasets can be audited offline at scale.
    """
    try:
        from huggingface_hub import HfApi, hf_hub_download  # type: ignore[import-not-found]
    except ImportError as exc:
        raise RuntimeError("huggingface_hub is not installed. Run: pip install huggingface_hub") from exc

    token = hf_token or os.environ.get("HF_TOKEN")
    dest = Path(local_dir).expanduser().resolve()
    dest.mkdir(parents=True, exist_ok=True)

    api = HfApi(token=token)
    all_files = api.list_repo_files(repo_id=dataset_repo, repo_type="dataset")
    exts = (".parquet", ".jsonl", ".jsonl.gz", ".json", ".traj")
    candidates = [f for f in all_files if f.lower().endswith(exts)]
    if allow_patterns:
        candidates = [f for f in candidates if any(pat in f for pat in allow_patterns)]

    selected = candidates[:max_files] if max_files is not None and max_files > 0 else candidates
    downloaded: list[str] = []
    for rel_path in selected:
        out_path = hf_hub_download(
            repo_id=dataset_repo,
            filename=rel_path,
            repo_type="dataset",
            local_dir=str(dest),
            token=token,
        )
        downloaded.append(str(out_path))

    return {
        "repo": dataset_repo,
        "local_dir": str(dest),
        "total_files_found": len(candidates),
        "downloaded_files": downloaded,
    }


def iter_agentpile(
    dataset_name: str,
    limit: int | None = 10,
    redact: bool = False,
) -> Iterator[TrajectoryRecord]:
    """Stream normalized ATIF v1.7 runs via `agentpile` (`pip install 'agentpile[hf]'`)."""
    try:
        import agentpile as ap  # type: ignore[import-not-found]
    except ImportError as exc:
        raise RuntimeError("agentpile is not installed. Run: pip install 'agentpile[hf]'") from exc

    for idx, run in enumerate(ap.load(dataset_name, limit=limit)):
        atif_raw = run.to_json()
        atif_obj = json.loads(atif_raw) if isinstance(atif_raw, str) else atif_raw
        run_id = allocate_unique_id()
        name = str(getattr(run, "id", "") or f"{dataset_name}#{idx}")
        rec = parse_single_trajectory(
            atif_obj,
            agent_hint="atif",
            redact=redact,
            run_id=run_id,
            source=f"agentpile:{dataset_name}",
        )
        rec.run_id = run_id
        remember_source_name(rec.metadata, name)
        rec.ground_truth_labels = list(getattr(run, "labels", []) or [])
        yield rec
