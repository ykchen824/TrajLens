"""Built-in AI plugin (#1): Causal Attribution (locating root-cause decision steps despite detection lag)."""

from __future__ import annotations

from typing import Any

from .sdk import PluginContext, PluginManifest, TrajLensPlugin


class CausalAttributionPlugin(TrajLensPlugin):
    """Identifies the upstream decision step that caused failure after observable detection lag."""

    manifest = PluginManifest(
        id="causal_attribution",
        name="因果归因",
        version="1.0.0",
        description="回溯定位导致轨迹失败的关键决策步骤与因果链。",
        author="TrajLens",
        kind="diagnostic",
        requires_ai=True,
        default_enabled=True,
        capabilities=["causal_attribution", "diagnose"],
        default_action="causal",
        permissions={"network": "模型推理端点（取决于模拟模式）", "files": "读取本地诊断缓存", "env": ["OPENROUTER_API_KEY"], "process": "本地 Python 宿主进程"},
        ui_slots={
            "primary_action": "causal",
            "dock": False,
            "heatmap": False,
            "inspector_tabs": ["causal"],
            "settings_tabs": [],
            "context_actions": ["diagnose"],
            "step_actions": [],
        },
    )

    def execute(
        self,
        action: str,
        ctx: PluginContext,
        payload: dict[str, Any],
    ) -> dict[str, Any]:
        if action not in ("diagnose", "causal"):
            raise ValueError(f"Unsupported action '{action}' for plugin '{self.manifest.id}'")
        rec = ctx.record
        if rec is None:
            raise ValueError("Trajectory record is required for causal attribution")
        if ctx.config is None:
            raise ValueError("DiagnosisConfig is required in PluginContext.config")

        import trajlens as tl

        analysis = ctx.analysis or {}
        lang = str(payload.get("lang") or ctx.extra.get("lang") or "zh-CN").strip()
        result = tl.run_deep_diagnosis(
            rec,
            ctx.config,
            conversation_ir=analysis.get("conversation_ir"),
            efficiency=analysis.get("efficiency"),
            reward_scan=analysis.get("reward_scan"),
            trace_index=analysis.get("trace_index"),
            lang=lang,
        )
        return {
            "diagnosis": result,
            "causal_attribution": result.get("causal_attribution"),
        }
