"""Built-in Offline plugin (#4): Context & Compute Efficiency Curve Analysis."""

from __future__ import annotations

from typing import Any

from .sdk import PluginContext, PluginManifest, TrajLensPlugin


class ComputeEfficiencyPlugin(TrajLensPlugin):
    """Computes effective-progress knee point, redundant calls, exploration loops, and recovery cost."""

    manifest = PluginManifest(
        id="compute_efficiency",
        name="计算效率",
        version="1.0.0",
        description="追踪进展拐点、冗余调用、重复探索与错误恢复成本。",
        author="TrajLens",
        kind="diagnostic",
        requires_ai=False,
        default_enabled=True,
        capabilities=["compute_efficiency", "analyze"],
        default_action="analyze",
        permissions={"network": "无（纯本地确定性计算）", "files": "仅读取当前轨迹内存数据", "env": [], "process": "本地 Python 宿主进程"},
        ui_slots={
            "primary_action": "analyze",
            "dock": False,
            "heatmap": False,
            "inspector_tabs": ["efficiency"],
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
        if action not in ("analyze", "efficiency"):
            raise ValueError(f"Unsupported action '{action}' for plugin '{self.manifest.id}'")
        rec = ctx.record
        if rec is None:
            raise ValueError("Trajectory record is required for efficiency analysis")

        import trajlens as tl

        analysis = ctx.analysis or {}
        eff = analysis.get("efficiency") or tl.analyze_efficiency(
            rec.state,
            conversation_ir=analysis.get("conversation_ir"),
            agent_type=rec.agent_type,
            format_detected=rec.format_detected,
        )
        return {"efficiency": eff}
