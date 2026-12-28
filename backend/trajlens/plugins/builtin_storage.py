"""Built-in Offline Storage plugin: Optional DuckDB / LanceDB / Vortex Sidecar backends."""

from __future__ import annotations

from typing import Any

from .sdk import PluginContext, PluginManifest, TrajLensPlugin


class ExtendedStorageBackendsPlugin(TrajLensPlugin):
    """Exposes optional high-scale storage backends beyond the built-in SQLite FTS workspace."""

    manifest = PluginManifest(
        id="extended_storage_backends",
        name="扩展存储引擎 (DuckDB / LanceDB)",
        version="1.0.0",
        description="除核心 SQLite FTS 外，提供可选的 DuckDB、LanceDB 与 Vortex Sidecar 存储后端。",
        author="TrajLens",
        kind="storage",
        requires_ai=False,
        default_enabled=True,
        capabilities=["storage"],
        default_action="list_backends",
        permissions={
            "network": "无",
            "files": "按用户配置读写本地数据库目录",
            "env": [],
            "process": "本地 Python 宿主进程",
        },
        ui_slots={
            "storage_backends": ["duckdb", "lancedb", "vortex_sidecar"],
            "primary_action": "list_backends",
            "dock": False,
            "heatmap": False,
            "inspector_tabs": [],
            "settings_tabs": [],
            "context_actions": [],
            "step_actions": [],
        },
    )

    def execute(self, action: str, ctx: PluginContext, payload: dict[str, Any]) -> dict[str, Any]:
        import trajlens as tl

        if action != "list_backends":
            raise ValueError(f"Unsupported action '{action}' for plugin '{self.manifest.id}'")
        return {"ok": True, "backends": tl.list_storage_backends()}
