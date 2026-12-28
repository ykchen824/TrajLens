"""Built-in Offline Importer plugins: Hugging Face connector & multi-harness parser pack."""

from __future__ import annotations

from typing import Any

from .sdk import PluginContext, PluginManifest, TrajLensPlugin


class HFDatasetConnectorPlugin(TrajLensPlugin):
    """Connects to Hugging Face Datasets Server / Hub to discover splits, probe columns, and stream rows."""

    manifest = PluginManifest(
        id="hf_dataset_connector",
        name="Hugging Face 数据集连接器",
        version="1.0.0",
        description="从 Hugging Face Hub 在线发现分片、探测多智能体轨迹列并流式分页导入。",
        author="TrajLens",
        kind="importer",
        requires_ai=False,
        default_enabled=True,
        capabilities=["import", "inspect_source", "fetch_source"],
        default_action="inspect",
        permissions={
            "network": "按需访问 huggingface.co / datasets-server.huggingface.co",
            "files": "无",
            "env": ["HF_TOKEN"],
            "process": "本地 Python 宿主进程",
        },
        ui_slots={
            "importers": ["hf"],
            "primary_action": "inspect",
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

        dataset = str((payload or {}).get("dataset") or "").strip()
        if not dataset:
            return {"ok": True, "hint": "提供 dataset（owner/name 或完整 HF URL）即可探测分片与轨迹列。"}
        if action in ("inspect", "splits"):
            info = tl.inspect_hf_dataset(
                dataset,
                config=str(payload.get("config") or "auto"),
                split=str(payload.get("split") or "auto"),
                hf_token=str(payload.get("hf_token") or "").strip() or None,
                base_url=str(payload.get("base_url") or "").strip() or None,
            )
            return {"ok": True, **info}
        if action == "fetch":
            limit = max(1, min(20, int(payload.get("limit") or 2)))
            offset = max(0, int(payload.get("offset") or 0))
            recs = list(tl.iter_hf_dataset(
                dataset,
                config=str(payload.get("config") or "auto"),
                split=str(payload.get("split") or "auto"),
                limit=limit,
                offset=offset,
                hf_token=str(payload.get("hf_token") or "").strip() or None,
                base_url=str(payload.get("base_url") or "").strip() or None,
                traj_column=str(payload.get("column") or "").strip() or None,
            ))
            return {
                "ok": True,
                "count": len(recs),
                "summaries": [
                    {"run_id": r.run_id, "name": tl.display_name_of(r), "format_detected": r.format_detected}
                    for r in recs
                ],
            }
        raise ValueError(f"Unsupported action '{action}' for plugin '{self.manifest.id}'")


class HarnessParsersPackPlugin(TrajLensPlugin):
    """Pluggable adapter pack for SWE-agent, OpenHands, Claude Code, Codex CLI, CodeBuddy CLI, LangSmith, ATIF, OTel, and SWE-Smith."""

    BUILTIN_FORMATS = [
        "swe_agent", "openhands", "claude_code", "codebuddy_cli", "codex_cli", "deepseek",
        "langsmith", "atif", "otel_genai", "sharegpt", "multi_agent_board",
        "agent_event_stream", "swesmith_subagents",
    ]

    manifest = PluginManifest(
        id="harness_parsers_pack",
        name="多框架轨迹解析包",
        version="1.0.0",
        description="提供 SWE-agent、OpenHands、Claude Code、CodeBuddy CLI、Codex、LangSmith、ATIF、OTel 与嵌套子智能体等格式适配器。",
        author="TrajLens",
        kind="importer",
        requires_ai=False,
        default_enabled=True,
        capabilities=["parse", "formats"],
        default_action="list_formats",
        permissions={
            "network": "无（纯本地确定性解析）",
            "files": "无",
            "env": [],
            "process": "本地 Python 宿主进程",
        },
        ui_slots={
            "importers": ["harness_parsers"],
            "primary_action": "list_formats",
            "dock": False,
            "heatmap": False,
            "inspector_tabs": [],
            "settings_tabs": [],
            "context_actions": [],
            "step_actions": [],
        },
    )

    def on_enable(self) -> None:
        import trajlens as tl
        tl.set_harness_parsers_enabled(True)

    def on_disable(self) -> None:
        import trajlens as tl
        tl.set_harness_parsers_enabled(False)

    def execute(self, action: str, ctx: PluginContext, payload: dict[str, Any]) -> dict[str, Any]:
        import trajlens as tl

        if action not in ("list_formats", "formats"):
            raise ValueError(f"Unsupported action '{action}' for plugin '{self.manifest.id}'")
        return {
            "ok": True,
            "enabled": tl.parsers.are_harness_parsers_enabled(),
            "builtin_formats": list(self.BUILTIN_FORMATS),
            "custom_adapters": tl.list_parser_adapters(),
        }
