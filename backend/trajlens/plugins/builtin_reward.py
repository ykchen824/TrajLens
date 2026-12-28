"""Built-in AI plugin (#2): Reward Validity & Verifier Hacking Inspection."""

from __future__ import annotations

from typing import Any

from .sdk import PluginContext, PluginManifest, TrajLensPlugin


class RewardValidityPlugin(TrajLensPlugin):
    """Evaluates whether reported rewards reflect genuine goal completion or verifier loopholes."""

    manifest = PluginManifest(
        id="reward_validity",
        name="奖励有效性",
        version="1.0.0",
        description="核验高奖励轨迹的实质完成度，识别作弊与捷径。",
        author="TrajLens",
        kind="diagnostic",
        requires_ai=True,
        default_enabled=True,
        capabilities=["reward_validity", "diagnose"],
        default_action="reward",
        permissions={"network": "模型推理端点（取决于模拟模式）", "files": "读取本地诊断缓存", "env": ["OPENROUTER_API_KEY"], "process": "本地 Python 宿主进程"},
        ui_slots={
            "primary_action": "reward",
            "dock": False,
            "heatmap": False,
            "inspector_tabs": ["reward"],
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
        if action not in ("diagnose", "reward"):
            raise ValueError(f"Unsupported action '{action}' for plugin '{self.manifest.id}'")
        rec = ctx.record
        if rec is None:
            raise ValueError("Trajectory record is required for reward validity inspection")
        if ctx.config is None:
            raise ValueError("DiagnosisConfig is required in PluginContext.config")

        import trajlens as tl

        analysis = ctx.analysis or {}
        rscan = analysis.get("reward_scan") or tl.scan_reward_signals(
            rec.state,
            rec,
            conversation_ir=analysis.get("conversation_ir"),
        )
        lang = str(payload.get("lang") or ctx.extra.get("lang") or "zh-CN").strip()
        result = tl.run_deep_diagnosis(
            rec,
            ctx.config,
            conversation_ir=analysis.get("conversation_ir"),
            efficiency=analysis.get("efficiency"),
            reward_scan=rscan,
            trace_index=analysis.get("trace_index"),
            lang=lang,
        )
        return {
            "diagnosis": result,
            "reward_validity": result.get("reward_validity"),
            "reward_scan": rscan,
        }
