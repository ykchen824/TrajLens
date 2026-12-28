"""Built-in Offline Exporter plugin: Markdown audit reports, JSON/JSONL, CSV, and Parquet."""

from __future__ import annotations

import re
from typing import Any

from .sdk import PluginContext, PluginManifest, TrajLensPlugin


class ReportAndDatasetExporterPlugin(TrajLensPlugin):
    """Exports individual trajectory reports (Markdown/JSON) and structured datasets."""

    manifest = PluginManifest(
        id="report_and_dataset_exporter",
        name="报告与数据集导出",
        version="1.0.0",
        description="将轨迹与人工/多智能体审阅结果导出为 Markdown 报告、JSON、JSONL、CSV 或 Parquet。",
        author="TrajLens",
        kind="exporter",
        requires_ai=False,
        default_enabled=True,
        capabilities=["export", "report"],
        default_action="export_markdown",
        permissions={
            "network": "无（纯本地生成）",
            "files": "无（返回内容由工作台触发下载）",
            "env": [],
            "process": "本地 Python 宿主进程",
        },
        ui_slots={
            "exporters": ["markdown", "csv", "jsonl", "parquet"],
            "primary_action": "export_markdown",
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

        rec = ctx.record
        if rec is None:
            raise ValueError("Trajectory record is required for export")

        name = tl.display_name_of(rec)
        safe_id = re.sub(r"[^A-Za-z0-9._-]+", "_", str(rec.run_id or name)).strip("_")[:64] or "trajectory"

        if action == "export_json":
            return {
                "ok": True,
                "format": "json",
                "filename": f"{safe_id}.json",
                "data": {
                    "run_id": rec.run_id,
                    "name": name,
                    "format_detected": rec.format_detected,
                    "agent_type": rec.agent_type,
                    "source": rec.source,
                    "metadata": rec.metadata,
                    "ground_truth_labels": rec.ground_truth_labels,
                    "state": rec.state,
                },
            }

        if action != "export_markdown":
            raise ValueError(f"Unsupported action '{action}' for plugin '{self.manifest.id}'")

        msgs = rec.state.get("messages") if isinstance(rec.state, dict) else rec.state
        msgs = msgs if isinstance(msgs, list) else []
        ma = tl.analyze_multi_agent(rec.state, metadata=rec.metadata, raw_state=rec.raw_state)
        mr = (ctx.extra or {}).get("manual_review") or {}

        lines = [
            f"# 轨迹审阅报告：{name}",
            "",
            f"- **轨迹 ID**: `{rec.run_id}`",
            f"- **格式**: `{rec.format_detected}`",
            f"- **来源**: `{rec.source}`",
            f"- **消息数**: {len(msgs)}",
        ]
        if rec.ground_truth_labels:
            gt = ", ".join(f"{x.get('name')}={x.get('value')}" for x in rec.ground_truth_labels if isinstance(x, dict))
            if gt:
                lines.append(f"- **外部标签**: {gt}")
        if mr:
            lines.append(f"- **人工判定**: {mr.get('verdict') or 'pending'}")
        lines.append("")

        if ma.get("is_multi_agent"):
            lines.extend([
                "## 多智能体协同概览",
                "",
                f"- **智能体数量**: {ma.get('agent_count', 0)}（{', '.join(a['name'] for a in ma.get('agents', []))}）",
                f"- **任务交接次数**: {ma.get('handoff_count', 0)}",
                f"- **产物数量**: {ma.get('artifact_count', 0)}",
                f"- **行为信号**: {len(ma.get('behaviors', []))}",
                "",
            ])
            if ma.get("artifacts"):
                lines.append("### 产物清单")
                lines.append("")
                for a in ma["artifacts"][:20]:
                    lines.append(f"- **{a.get('title')}**（{a.get('agent')} · {a.get('kind')} · #{int(a.get('step_index', 0)) + 1}）")
                lines.append("")

        if mr and str(mr.get("notes") or "").strip():
            lines.extend(["## 人工笔记", "", str(mr.get("notes")).strip(), ""])

        lines.extend(["## 消息摘要", ""])
        for idx, m in enumerate(msgs[:40]):
            if not isinstance(m, dict):
                continue
            role = str(m.get("agent") or m.get("role") or "msg")
            raw_c = m.get("content")
            if isinstance(raw_c, list):
                txt = " ".join(
                    str(p.get("text") or f"[tool_call:{p.get('name')}]")
                    for p in raw_c if isinstance(p, dict)
                )
            else:
                txt = str(raw_c or "")
            snippet = " ".join(txt.split())[:220]
            lines.append(f"{idx + 1}. **{role}**: {snippet}")
        if len(msgs) > 40:
            lines.append(f"\n*（共 {len(msgs)} 条消息，仅展示前 40 条）*")

        return {
            "ok": True,
            "format": "markdown",
            "filename": f"{safe_id}_report.md",
            "content": "\n".join(lines) + "\n",
        }
