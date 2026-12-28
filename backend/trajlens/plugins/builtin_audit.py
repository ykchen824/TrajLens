"""Built-in AI plugin: LLM / Decisions API Rule Auditing & Custom Q&A."""

from __future__ import annotations

import dataclasses
from typing import Any

from ..evidence import resolve_evidence_for_answer
from ..models import QuestionSpec
from .sdk import PluginContext, PluginManifest, TrajLensPlugin


class AIRuleAuditPlugin(TrajLensPlugin):
    """Runs automated rule auditing and custom Q&A via the configured LLM/Decisions provider."""

    manifest = PluginManifest(
        id="ai_rule_audit",
        name="规则审查",
        version="1.0.0",
        description="执行自定义检查项、风险热力图打分与自由提问。",
        author="TrajLens",
        kind="ai_audit",
        requires_ai=True,
        default_enabled=True,
        capabilities=["audit", "custom_question"],
        default_action="audit",
        permissions={"network": "模型推理端点（Base URL）", "files": "读取规则配置与本地审计缓存", "env": ["OPENROUTER_API_KEY"], "process": "本地 Python 宿主进程"},
        ui_slots={
            "primary_action": "audit",
            "dock": True,
            "heatmap": True,
            "inspector_tabs": ["rules"],
            "settings_tabs": ["audit", "rules"],
            "context_actions": ["audit"],
            "step_actions": [],
        },
    )

    def execute(
        self,
        action: str,
        ctx: PluginContext,
        payload: dict[str, Any],
    ) -> dict[str, Any]:
        if action != "audit":
            raise ValueError(f"Unsupported action '{action}' for plugin '{self.manifest.id}'")
        rec = ctx.record
        if rec is None:
            raise ValueError("Trajectory record is required for audit execution")
        provider = ctx.extra.get("provider")
        if provider is None:
            raise ValueError("Audit provider is required in PluginContext.extra['provider']")

        custom_q = str(payload.get("custom_question") or "").strip()
        eval_rules = (
            [QuestionSpec(question_id="custom_question", qtype="noul", instructions=custom_q)]
            if custom_q
            else list(ctx.rules)
        )
        import trajlens as tl

        result = provider.evaluate(rec.state, eval_rules)
        trace_index = (ctx.analysis or {}).get("trace_index")
        resolved = {
            qid: [
                dataclasses.asdict(ev)
                for ev in tl.resolve_evidence_for_answer(rec.state, ans, trace_index=trace_index)
            ]
            for qid, ans in result.get("answers", {}).items()
        }

        prev_audit = ctx.extra.get("prev_audit")
        if custom_q and isinstance(prev_audit, dict):
            merged_answers = {**(prev_audit.get("answers") or {}), **(result.get("answers") or {})}
            merged_resolved = {**(prev_audit.get("resolved_evidence") or {}), **resolved}
            enriched = {
                **prev_audit,
                **result,
                "answers": merged_answers,
                "resolved_evidence": merged_resolved,
                "custom_question_text": custom_q,
            }
        else:
            enriched = {**result, "resolved_evidence": resolved}
            if custom_q:
                enriched["custom_question_text"] = custom_q
        return {"audit": enriched}
