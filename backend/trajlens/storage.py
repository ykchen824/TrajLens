"""Local trajectory persistence layer for TrajLens.

Defaults to ``SQLiteFTSTrajectoryStore`` (SQLite WAL + zlib late-materialized
payloads + FTS5 BM25 inverted index) via ``WorkspaceStore``, while supporting
pluggable DuckDB, LanceDB, and Vortex+FTS5 backends from ``storage_backends``.
"""

from __future__ import annotations

from .storage_backends import (
    STORAGE_BACKEND_CATALOG,
    BaseTrajectoryStore,
    DuckDBTrajectoryStore,
    LanceDBTrajectoryStore,
    SQLiteFTSTrajectoryStore,
    VortexSidecarTrajectoryStore,
    benchmark_available_backends,
    create_workspace_store,
    default_path_for_backend,
    extract_indexable_steps,
    is_backend_available,
    list_storage_backends,
    migrate_workspace_store,
)


class WorkspaceStore(SQLiteFTSTrajectoryStore):
    """Default zero-dependency SQLite WAL + FTS5 + zlib workspace store."""


__all__ = [
    "BaseTrajectoryStore",
    "DuckDBTrajectoryStore",
    "LanceDBTrajectoryStore",
    "SQLiteFTSTrajectoryStore",
    "STORAGE_BACKEND_CATALOG",
    "VortexSidecarTrajectoryStore",
    "WorkspaceStore",
    "benchmark_available_backends",
    "create_workspace_store",
    "default_path_for_backend",
    "extract_indexable_steps",
    "is_backend_available",
    "list_storage_backends",
    "migrate_workspace_store",
]
