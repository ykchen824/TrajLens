"""Built-in Offline plugin (#7): Multi-Agent Interaction & Emergent Behavior Analysis."""

from __future__ import annotations

from typing import Any

from .sdk import PluginContext, PluginManifest, TrajLensPlugin


class MultiAgentAnalysisPlugin(TrajLensPlugin):
    """Extracts agent roster, message-board topology, artifacts, and emergent behavior signals."""

    manifest = PluginManifest(
        id="multi_agent_analysis",
        name="多智能体分析",
        version="1.0.0",
        description="识别多智能体角色、消息板通信拓扑、交接链、产物与目标漂移等涌现行为。",
        author="TrajLens",
        kind="view",
        requires_ai=False,
        default_enabled=True,
        capabilities=["multi_agent", "analyze"],
        default_action="analyze",
        permissions={
            "network": "无（纯本地确定性计算）",
            "files": "仅读取当前轨迹内存数据",
            "env": [],
            "process": "本地 Python 宿主进程",
        },
        ui_slots={
            "primary_action": "analyze",
            "dock": False,
            "heatmap": False,
            "view_tabs": ["multiagent"],
            "inspector_tabs": [],
            "settings_tabs": [],
            "context_actions": [],
            "step_actions": [],
        },
    )

    def execute(
        self,
        action: str,
        ctx: PluginContext,
        payload: dict[str, Any],
    ) -> dict[str, Any]:
        if action not in ("analyze", "multi_agent"):
            raise ValueError(f"Unsupported action '{action}' for plugin '{self.manifest.id}'")
        rec = ctx.record
        if rec is None:
            raise ValueError("Trajectory record is required for multi-agent analysis")

        import trajlens as tl

        result = tl.analyze_multi_agent(
            rec.state,
            metadata=rec.metadata,
            raw_state=rec.raw_state,
        )
        return {"multi_agent": result}
