"""Built-in AI plugin (#3): Behavioral Diff across same-initial-state trajectories."""

from __future__ import annotations

from typing import Any

from .sdk import PluginContext, PluginManifest, TrajLensPlugin


class BehavioralDiffPlugin(TrajLensPlugin):
    """Compares same-initial-state runs to isolate model decision variance from environment noise."""

    manifest = PluginManifest(
        id="behavioral_diff",
        name="行为差异",
        version="1.0.0",
        description="对比同初态成功与失败轨迹，拆分模型决策与环境噪声。",
        author="TrajLens",
        kind="diagnostic",
        requires_ai=True,
        default_enabled=True,
        capabilities=["behavioral_diff", "compare"],
        default_action="compare",
        permissions={"network": "仅开启 LLM 归因时访问模型端点；默认离线对比无网络", "files": "读取本地轨迹索引", "env": [], "process": "本地 Python 宿主进程"},
        ui_slots={
            "primary_action": "compare",
            "offline_actions": ["compare", "diff"],
            "dock": False,
            "heatmap": False,
            "inspector_tabs": ["diff"],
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
        if action not in ("compare", "diff"):
            raise ValueError(f"Unsupported action '{action}' for plugin '{self.manifest.id}'")
        rec = ctx.record
        if rec is None:
            raise ValueError("Target trajectory record is required for behavioral diff")

        import trajlens as tl

        all_records = ctx.extra.get("records") or [rec]
        manual_reviews = ctx.extra.get("manual_reviews") or {}
        analysis_map = ctx.extra.get("analysis_map") or {}
        peer_id = str(payload.get("peer_id") or "").strip() or None
        use_llm = bool(payload.get("use_llm", False))
        lang = str(payload.get("lang") or ctx.extra.get("lang") or "zh-CN").strip()

        diff = tl.analyze_behavioral_diff(
            rec,
            all_records,
            selected_peer_id=peer_id,
            manual_reviews=manual_reviews,
            analysis_map=analysis_map,
            runtime_cfg=ctx.config if isinstance(ctx.config, dict) else None,
            use_llm=use_llm,
            lang=lang,
        )
        return {"diff": diff}
