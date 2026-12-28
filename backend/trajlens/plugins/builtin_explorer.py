"""Built-in Offline Workspace App plugin: Cross-trajectory Explorer & Golden Datasets."""

from __future__ import annotations

from typing import Any

from .sdk import PluginContext, PluginManifest, TrajLensPlugin


class CorpusExplorerPlugin(TrajLensPlugin):
    """Provides cross-trajectory event search, SQL querying, failure clustering, and golden dataset curation."""

    manifest = PluginManifest(
        id="corpus_explorer",
        name="跨轨迹探索与黄金数据集",
        version="1.0.0",
        description="提供跨轨迹分面筛选、SQL 查询、失败模式聚类与版本化黄金数据集管理。",
        author="TrajLens",
        kind="workspace_app",
        requires_ai=False,
        default_enabled=True,
        capabilities=["explore", "sql", "cluster", "datasets"],
        default_action="facets",
        permissions={
            "network": "无（纯本地工作区分析）",
            "files": "仅读写本地工作区数据库",
            "env": [],
            "process": "本地 Python 宿主进程",
        },
        ui_slots={
            "workspace_apps": ["explorer", "datasets"],
            "primary_action": "facets",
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

        extra = ctx.extra or {}
        records = extra.get("records")
        if not isinstance(records, dict):
            records = {ctx.record.run_id: ctx.record} if ctx.record is not None else {}
        analysis_map = extra.get("analysis_map") or {}
        manual_reviews = extra.get("manual_reviews") or {}

        if action == "facets":
            traj_rows, step_rows = tl.build_explorer_rows(records, analysis_map, manual_reviews)
            return {
                "ok": True,
                "total_trajectories": len(traj_rows),
                "total_events": len(step_rows),
                "facets": tl.compute_facets(step_rows, traj_rows),
            }
        if action == "sql":
            sql = str((payload or {}).get("sql") or "SELECT run_id, agent_type, format_detected FROM trajectories LIMIT 20")
            return tl.run_explorer_sql(sql, records, analysis_map, manual_reviews, max_rows=int((payload or {}).get("max_rows") or 100))
        if action == "cluster":
            return tl.cluster_trajectory_patterns(
                records,
                analysis_map,
                manual_reviews,
                query=str((payload or {}).get("query") or ""),
                scope=str((payload or {}).get("scope") or "errors"),
                max_patterns=int((payload or {}).get("max_patterns") or 20),
            )
        raise ValueError(f"Unsupported action '{action}' for plugin '{self.manifest.id}'")
