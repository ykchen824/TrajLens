"""Unique trajectory identifier allocation.

Every trajectory gets an opaque, system-assigned identifier (``trj_`` + 12 hex
chars).  Human-readable names coming from datasets or files (``instance_id``,
``id``, ``sessionId``, filename stem, ...) are kept as *labels* in
``metadata.instance_id`` / ``metadata.source_name`` and never used as the
primary key.
"""

from __future__ import annotations

import re
import uuid
from typing import Any

ID_PREFIX = "trj_"
ID_PATTERN = re.compile(r"^trj_[0-9a-f]{12}$")

# Metadata keys that may carry the human-readable original name of a record.
NAME_KEYS = ("instance_id", "source_name", "trajectory_id", "session_id")


def new_trajectory_id() -> str:
    """Return a fresh opaque trajectory id."""
    return f"{ID_PREFIX}{uuid.uuid4().hex[:12]}"


def is_unique_trajectory_id(value: Any) -> bool:
    return isinstance(value, str) and bool(ID_PATTERN.match(value))


def allocate_unique_id(taken: set[str] | None = None) -> str:
    """Allocate an id that is not present in ``taken``."""
    for _ in range(1000):
        cand = new_trajectory_id()
        if not taken or cand not in taken:
            return cand
    raise RuntimeError("无法分配唯一轨迹 ID")


def remember_source_name(metadata: dict[str, Any], name: Any) -> None:
    """Keep the original (human-readable) name of a trajectory in metadata.

    ``metadata["instance_id"]`` always mirrors the label so repo/dataset heuristics keep
    working; ``metadata["source_name"]`` only records the first label observed.
    """
    if not isinstance(metadata, dict):
        return
    text = str(name or "").strip()
    if not text or is_unique_trajectory_id(text):
        return
    meta_run_id = metadata.get("run_id")
    if not meta_run_id or is_unique_trajectory_id(meta_run_id):
        metadata["run_id"] = text
    if not metadata.get("instance_id"):
        metadata["instance_id"] = text
    if not metadata.get("source_name"):
        metadata["source_name"] = text


def display_name_of(record: Any) -> str:
    """Return the human-readable name of a trajectory record (never its id)."""
    meta = getattr(record, "metadata", None) or {}
    for key in NAME_KEYS:
        val = meta.get(key)
        if isinstance(val, str) and val.strip() and not is_unique_trajectory_id(val):
            return val.strip()
    return ""


def display_name_of_payload(metadata: Any, run_id: Any = "") -> str:
    """Same as :func:`display_name_of` but for plain dicts (summaries, detail payloads)."""
    meta = metadata if isinstance(metadata, dict) else {}
    for key in NAME_KEYS:
        val = meta.get(key)
        if isinstance(val, str) and val.strip() and not is_unique_trajectory_id(val):
            return val.strip()
    text = str(run_id or "").strip()
    if text and not is_unique_trajectory_id(text):
        return text
    return ""


def looks_like_name(value: Any) -> bool:
    """Heuristic: True when ``value`` looks like a dataset instance / filename name."""
    text = str(value or "").strip()
    if not text or is_unique_trajectory_id(text):
        return False
    # Common dataset naming shapes: owner__repo-123, owner__repo.hash.suffix__xxx, stem-001.
    return bool(re.match(r"^[A-Za-z0-9_.-]+__(.+)$", text)) or bool(re.match(r"^[A-Za-z0-9_.-]+-\d{2,}$", text))
