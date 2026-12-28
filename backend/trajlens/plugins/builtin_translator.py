"""Built-in AI plugin: LLM Trajectory & Step Bilingual Translation."""

from __future__ import annotations

from typing import Any

from ..translator import TrajectoryTranslator
from .sdk import PluginContext, PluginManifest, TrajLensPlugin


class AITranslatorPlugin(TrajLensPlugin):
    """Translates non-native reasoning chains, tool calls, and full runs using LLM endpoints."""

    manifest = PluginManifest(
        id="ai_translator",
        name="双语翻译",
        version="1.0.0",
        description="为单步或整条轨迹生成可切换的辅助译文。",
        author="TrajLens",
        kind="ai_translate",
        requires_ai=True,
        default_enabled=True,
        capabilities=["translate", "translate_step"],
        default_action="translate_step",
        permissions={"network": "模型推理端点（Base URL）", "files": "读取本地译文缓存", "env": ["OPENROUTER_API_KEY"], "process": "本地 Python 宿主进程"},
        ui_slots={
            "primary_action": "translate_step",
            "dock": False,
            "heatmap": False,
            "inspector_tabs": [],
            "settings_tabs": ["translate"],
            "context_actions": ["translate"],
            "step_actions": ["translate"],
        },
    )

    def execute(
        self,
        action: str,
        ctx: PluginContext,
        payload: dict[str, Any],
    ) -> dict[str, Any]:
        import trajlens as tl

        if ctx.config is None:
            raise ValueError("TranslationConfig is required in PluginContext.config")
        translator = tl.TrajectoryTranslator(ctx.config)
        steps = ctx.extra.get("steps")
        if steps is None:
            rec = ctx.record
            if rec is None:
                raise ValueError("Trajectory record or steps is required")
            steps = (
                rec.state
                if isinstance(rec.state, list)
                else (rec.state.get("messages") or rec.state.get("input") or rec.state.get("steps") or [])
            )

        if action == "translate_step":
            s_idx = int(payload["step_index"])
            res_map = translator.translate_steps(steps, indices=[s_idx])
            return {"step_index": s_idx, "translated": res_map.get(str(s_idx), "")}

        if action == "translate_batch":
            indices = list(payload.get("indices") or [])
            on_step_done = ctx.extra.get("on_step_done")
            res_map = translator.translate_steps(steps, indices=indices, on_step_done=on_step_done)
            return {"steps": res_map}

        raise ValueError(f"Unsupported action '{action}' for plugin '{self.manifest.id}'")
