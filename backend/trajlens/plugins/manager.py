"""Plugin lifecycle manager, external discovery, and dynamic UI slot aggregation."""

from __future__ import annotations

import hashlib
import importlib.util
import inspect
import os
import sys
import threading
from pathlib import Path
from typing import Any

from ..env import user_data_dir
from .builtin_audit import AIRuleAuditPlugin
from .builtin_behavioral_diff import BehavioralDiffPlugin
from .builtin_causal import CausalAttributionPlugin
from .builtin_efficiency import ComputeEfficiencyPlugin
from .builtin_explorer import CorpusExplorerPlugin
from .builtin_exporters import ReportAndDatasetExporterPlugin
from .builtin_importers import HFDatasetConnectorPlugin, HarnessParsersPackPlugin
from .builtin_multi_agent import MultiAgentAnalysisPlugin
from .builtin_reward import RewardValidityPlugin
from .builtin_storage import ExtendedStorageBackendsPlugin
from .builtin_translator import AITranslatorPlugin
from .sdk import PluginContext, PluginDisabledError, PluginManifest, TrajLensPlugin
from . import worker as plugin_worker


class SubprocessExternalPlugin(TrajLensPlugin):
    """Proxy that executes an external `.py` plugin inside an isolated subprocess."""

    def __init__(self, manifest: PluginManifest, source_path: str, timeout_s: float = 30.0) -> None:
        self.manifest = manifest
        self.source_path = str(source_path)
        self.timeout_s = float(timeout_s)

    def execute(
        self,
        action: str,
        ctx: PluginContext,
        payload: dict[str, Any],
    ) -> dict[str, Any]:
        extra = ctx.extra if isinstance(getattr(ctx, "extra", None), dict) else {}
        progress_cb = extra.get("emit_progress") if callable(extra.get("emit_progress")) else None
        return plugin_worker.execute_external_plugin(
            self.source_path,
            self.manifest.id,
            action,
            ctx,
            payload,
            timeout_s=self.timeout_s,
            progress_cb=progress_cb,
        )


def default_plugin_dirs() -> list[Path]:
    """Return canonical external plugin scan directories."""
    repo_plugins = Path(__file__).resolve().parents[3] / "plugins"
    user_plugins = user_data_dir() / "plugins"
    dirs = [repo_plugins, user_plugins]
    configured_plugins = os.environ.get("TRAJLENS_PLUGIN_DIR", "").strip()
    if configured_plugins:
        install_dir = Path(configured_plugins).expanduser().resolve()
        return [directory for directory in dict.fromkeys(dirs) if directory != install_dir] + [install_dir]
    return list(dict.fromkeys(dirs))


class PluginManager:
    """Manages built-in AI plugins, external drop-in plugins, and Pure Manual Mode."""

    def __init__(
        self,
        plugin_dirs: list[Path | str] | None = None,
        config: dict[str, Any] | None = None,
        isolate_external: bool | None = None,
        external_timeout_s: float = 30.0,
    ) -> None:
        self._lock = threading.RLock()
        self.plugin_dirs: list[Path] = (
            [Path(p).expanduser().resolve() for p in plugin_dirs]
            if plugin_dirs is not None
            else default_plugin_dirs()
        )
        if plugin_dirs is None:
            self.install_dir = self.plugin_dirs[-1]
        elif self.plugin_dirs:
            self.install_dir = self.plugin_dirs[0]
        else:
            self.install_dir = user_data_dir() / "plugins"
        self.isolate_external: bool = (
            (not bool(getattr(sys, "frozen", False)))
            if isolate_external is None
            else bool(isolate_external)
        )
        self.external_timeout_s: float = float(external_timeout_s)
        self._builtin_ids: list[str] = []
        self._plugins: dict[str, TrajLensPlugin] = {}
        self._plugin_meta: dict[str, dict[str, Any]] = {}
        self._load_errors: list[dict[str, str]] = []
        self.manual_only_mode: bool = False
        self.enabled_overrides: dict[str, bool] = {}

        self._register_builtins()
        if config:
            self.apply_config(config)
        self.reload_external_plugins()

    def _register_builtins(self) -> None:
        builtins: list[TrajLensPlugin] = [
            CausalAttributionPlugin(),
            RewardValidityPlugin(),
            BehavioralDiffPlugin(),
            ComputeEfficiencyPlugin(),
            MultiAgentAnalysisPlugin(),
            AIRuleAuditPlugin(),
            AITranslatorPlugin(),
            CorpusExplorerPlugin(),
            HFDatasetConnectorPlugin(),
            HarnessParsersPackPlugin(),
            ReportAndDatasetExporterPlugin(),
            ExtendedStorageBackendsPlugin(),
        ]
        for plugin in builtins:
            pid = plugin.manifest.id
            self._builtin_ids.append(pid)
            self._plugins[pid] = plugin
            self._plugin_meta[pid] = {"builtin": True, "source_path": "builtin", "execution_mode": "in_process"}

    def apply_config(self, cfg: dict[str, Any] | None) -> None:
        if not isinstance(cfg, dict):
            return
        with self._lock:
            if "manual_only_mode" in cfg:
                self.manual_only_mode = bool(cfg["manual_only_mode"])
            enabled_map = cfg.get("enabled")
            if isinstance(enabled_map, dict):
                self.enabled_overrides = {
                    str(k): bool(v) for k, v in enabled_map.items() if str(k).strip()
                }
            # Keep parser registry synced when harness_parsers_pack override changes
            hp = self._plugins.get("harness_parsers_pack")
            if hp is not None:
                try:
                    if self.is_enabled("harness_parsers_pack"):
                        hp.on_enable()
                    else:
                        hp.on_disable()
                except Exception:
                    pass

    def export_config(self) -> dict[str, Any]:
        with self._lock:
            return {
                "manual_only_mode": self.manual_only_mode,
                "enabled": dict(self.enabled_overrides),
            }

    def is_enabled(self, plugin_id: str) -> bool:
        with self._lock:
            plugin = self._plugins.get(plugin_id)
            if plugin is None:
                return False
            if self.manual_only_mode and plugin.manifest.requires_ai:
                return False
            if plugin_id in self.enabled_overrides:
                return bool(self.enabled_overrides[plugin_id])
            return bool(plugin.manifest.default_enabled)

    def set_enabled(self, plugin_id: str, enabled: bool) -> dict[str, Any]:
        with self._lock:
            plugin = self._plugins.get(plugin_id)
            if plugin is None:
                raise KeyError(f"Unknown plugin: {plugin_id}")
            target = bool(enabled)
            # Turning an AI plugin ON explicitly exits pure manual mode so the user action takes effect.
            if target and plugin.manifest.requires_ai and self.manual_only_mode:
                self.manual_only_mode = False
            self.enabled_overrides[plugin_id] = target
            try:
                if target:
                    plugin.on_enable()
                else:
                    plugin.on_disable()
            except Exception:
                pass
            return {
                "plugin_id": plugin_id,
                "enabled": self.is_enabled(plugin_id),
                "manual_only_mode": self.manual_only_mode,
            }

    def set_manual_only_mode(self, enabled: bool) -> dict[str, Any]:
        with self._lock:
            self.manual_only_mode = bool(enabled)
            return {
                "manual_only_mode": self.manual_only_mode,
                "ui_slots": self.get_ui_slots(),
            }

    def require_enabled(self, plugin_id: str) -> TrajLensPlugin:
        with self._lock:
            plugin = self._plugins.get(plugin_id)
            if plugin is None:
                raise PluginDisabledError(plugin_id, f"插件 '{plugin_id}' 未安装或已被移除。")
            if self.manual_only_mode and plugin.manifest.requires_ai:
                raise PluginDisabledError(
                    plugin_id,
                    f"当前处于纯人工审查模式，已停用 AI 插件 '{plugin.manifest.name}' ({plugin_id})。",
                )
            if not self.is_enabled(plugin_id):
                raise PluginDisabledError(
                    plugin_id,
                    f"插件 '{plugin.manifest.name}' ({plugin_id}) 已关闭，请在「插件」页中启用。",
                )
            return plugin

    def require_action_allowed(self, plugin_id: str, action: str, payload: dict[str, Any] | None = None) -> TrajLensPlugin:
        """Action-level gate: manifest ui_slots.offline_actions stay runnable in pure-manual mode when not using LLM."""
        with self._lock:
            plugin = self._plugins.get(plugin_id)
            if plugin is None:
                raise PluginDisabledError(plugin_id, f"插件 '{plugin_id}' 未安装或已被移除。")
            offline_actions = (plugin.manifest.ui_slots or {}).get("offline_actions") or []
            offline_ok = (
                isinstance(offline_actions, (list, tuple))
                and action in offline_actions
                and not (payload or {}).get("use_llm")
            )
            if self.manual_only_mode and plugin.manifest.requires_ai and not offline_ok:
                raise PluginDisabledError(
                    plugin_id,
                    f"当前处于纯人工审查模式，已停用 AI 插件 '{plugin.manifest.name}' ({plugin_id})。",
                )
            configured = self.enabled_overrides.get(plugin_id, plugin.manifest.default_enabled)
            if not configured:
                raise PluginDisabledError(
                    plugin_id,
                    f"插件 '{plugin.manifest.name}' ({plugin_id}) 已关闭，请在「插件」页中启用。",
                )
            return plugin

    def execute(
        self,
        plugin_id: str,
        action: str,
        ctx: PluginContext,
        payload: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        plugin = self.require_action_allowed(plugin_id, action, payload)
        return plugin.execute(action, ctx, payload or {})

    def _instantiate_from_module(self, module: Any) -> list[TrajLensPlugin]:
        found: list[TrajLensPlugin] = []
        if hasattr(module, "create_plugin") and callable(module.create_plugin):
            obj = module.create_plugin()
            if isinstance(obj, TrajLensPlugin):
                found.append(obj)
                return found
        if hasattr(module, "PLUGIN") and isinstance(module.PLUGIN, TrajLensPlugin):
            found.append(module.PLUGIN)
            return found
        for _, attr in inspect.getmembers(module, inspect.isclass):
            if issubclass(attr, TrajLensPlugin) and attr is not TrajLensPlugin and not inspect.isabstract(attr):
                if attr.__module__ == module.__name__:
                    found.append(attr())
        return found

    def reload_external_plugins(self) -> dict[str, Any]:
        with self._lock:
            for pid in list(self._plugins.keys()):
                if pid not in self._builtin_ids:
                    self._plugins.pop(pid, None)
                    self._plugin_meta.pop(pid, None)
            self._load_errors = []

            loaded_ids: list[str] = []
            loaded_external_ids: set[str] = set()
            for directory in self.plugin_dirs:
                if not directory.is_dir():
                    continue
                for path in sorted(directory.glob("*.py")):
                    if path.name.startswith("_"):
                        continue
                    try:
                        if self.isolate_external:
                            raw_manifests = plugin_worker.inspect_external_plugin(path, timeout_s=8.0)
                            if not raw_manifests:
                                raise ValueError("No TrajLensPlugin subclass, PLUGIN, or create_plugin() exported")
                            valid_fields = {f.name for f in __import__("dataclasses").fields(PluginManifest)}
                            for mdict in raw_manifests:
                                filtered = {k: v for k, v in mdict.items() if k in valid_fields}
                                manifest = PluginManifest(**filtered)
                                if not manifest.id:
                                    raise ValueError("Plugin missing valid PluginManifest(id=...)")
                                pid = manifest.id
                                if pid in self._builtin_ids:
                                    raise ValueError(f"External plugin cannot override built-in id '{pid}'")
                                if pid in loaded_external_ids or pid in self._plugins:
                                    raise ValueError(
                                        f"Duplicate external plugin id '{pid}' in {path.name}; "
                                        "the first plugin with this id remains active"
                                    )
                                self._plugins[pid] = SubprocessExternalPlugin(
                                    manifest=manifest,
                                    source_path=str(path),
                                    timeout_s=self.external_timeout_s,
                                )
                                self._plugin_meta[pid] = {
                                    "builtin": False,
                                    "source_path": str(path),
                                    "execution_mode": "subprocess",
                                }
                                loaded_ids.append(pid)
                                loaded_external_ids.add(pid)
                        else:
                            digest = hashlib.sha1(str(path).encode("utf-8")).hexdigest()[:10]
                            mod_name = f"trajlens_ext_plugin_{digest}_{path.stem}"
                            sys.modules.pop(mod_name, None)
                            spec = importlib.util.spec_from_file_location(mod_name, str(path))
                            if spec is None or spec.loader is None:
                                raise ImportError(f"Cannot load module spec for {path}")
                            module = importlib.util.module_from_spec(spec)
                            spec.loader.exec_module(module)
                            instances = self._instantiate_from_module(module)
                            if not instances:
                                raise ValueError("No TrajLensPlugin subclass, PLUGIN, or create_plugin() exported")
                            for inst in instances:
                                manifest = getattr(inst, "manifest", None)
                                if not isinstance(manifest, PluginManifest) or not manifest.id:
                                    raise ValueError("Plugin missing valid PluginManifest(id=...)")
                                pid = manifest.id
                                if pid in self._builtin_ids:
                                    raise ValueError(f"External plugin cannot override built-in id '{pid}'")
                                if pid in loaded_external_ids or pid in self._plugins:
                                    raise ValueError(
                                        f"Duplicate external plugin id '{pid}' in {path.name}; "
                                        "the first plugin with this id remains active"
                                    )
                                self._plugins[pid] = inst
                                self._plugin_meta[pid] = {
                                    "builtin": False,
                                    "source_path": str(path),
                                    "execution_mode": "in_process",
                                }
                                loaded_ids.append(pid)
                                loaded_external_ids.add(pid)
                    except Exception as exc:
                        self._load_errors.append({"path": str(path), "error": f"{type(exc).__name__}: {exc}"})

            return {
                "loaded_external": loaded_ids,
                "load_errors": list(self._load_errors),
            }

    def get_ui_slots(self) -> dict[str, Any]:
        with self._lock:
            dock = False
            heatmap = False
            inspector_tabs: list[str] = ["manual"]
            settings_tabs: list[str] = ["general", "storage", "plugins"]
            context_actions: list[str] = []
            step_actions: list[str] = []
            external_actions: list[dict[str, Any]] = []
            view_tabs: list[str] = []
            importers: list[str] = []
            exporters: list[str] = []
            storage_backends: list[str] = []
            workspace_apps: list[str] = []
            step_summary = False
            ai_active_count = 0

            for pid, plugin in self._plugins.items():
                if not self.is_enabled(pid):
                    continue
                m = plugin.manifest
                if m.requires_ai:
                    ai_active_count += 1
                slots = m.ui_slots or {}
                if slots.get("dock"):
                    dock = True
                if slots.get("heatmap"):
                    heatmap = True
                if slots.get("step_summary"):
                    step_summary = True
                for tab in slots.get("inspector_tabs") or []:
                    if tab not in inspector_tabs:
                        inspector_tabs.append(tab)
                for stab in slots.get("settings_tabs") or []:
                    if stab not in settings_tabs:
                        settings_tabs.append(stab)
                for ca in slots.get("context_actions") or []:
                    if ca not in context_actions:
                        context_actions.append(ca)
                for sa in slots.get("step_actions") or []:
                    if sa not in step_actions:
                        step_actions.append(sa)
                for vt in slots.get("view_tabs") or []:
                    if vt not in view_tabs:
                        view_tabs.append(vt)
                for imp in slots.get("importers") or []:
                    if imp not in importers:
                        importers.append(imp)
                for exp in slots.get("exporters") or []:
                    if exp not in exporters:
                        exporters.append(exp)
                for sb in slots.get("storage_backends") or []:
                    if sb not in storage_backends:
                        storage_backends.append(sb)
                for wa in slots.get("workspace_apps") or []:
                    if wa not in workspace_apps:
                        workspace_apps.append(wa)

                is_builtin = self._plugin_meta.get(pid, {}).get("builtin", False)
                if not is_builtin and ("inspect" in m.capabilities or slots.get("has_custom_action")):
                    external_actions.append({
                        "id": pid,
                        "name": m.name,
                        "description": m.description,
                        "version": m.version,
                        "author": m.author,
                        "requires_ai": m.requires_ai,
                        "action_label": str(slots.get("action_label") or "运行插件检查"),
                    })

            return {
                "manual_only_mode": self.manual_only_mode,
                "ai_active_count": ai_active_count,
                "dock": dock,
                "heatmap": heatmap,
                "inspector_tabs": inspector_tabs,
                "settings_tabs": settings_tabs,
                "context_actions": context_actions,
                "step_actions": step_actions,
                "external_actions": external_actions,
                "view_tabs": view_tabs,
                "importers": importers,
                "exporters": exporters,
                "storage_backends": storage_backends,
                "workspace_apps": workspace_apps,
                "step_summary": step_summary,
            }

    def list_importers(self) -> list[dict[str, Any]]:
        return [p for p in self.list_plugins()["plugins"] if p["kind"] == "importer" and p["enabled"]]

    def list_exporters(self) -> list[dict[str, Any]]:
        return [p for p in self.list_plugins()["plugins"] if p["kind"] == "exporter" and p["enabled"]]

    def list_storage_plugins(self) -> list[dict[str, Any]]:
        return [p for p in self.list_plugins()["plugins"] if p["kind"] == "storage" and p["enabled"]]

    def list_plugins(self) -> dict[str, Any]:
        with self._lock:
            items: list[dict[str, Any]] = []
            for pid, plugin in self._plugins.items():
                meta = self._plugin_meta.get(pid, {})
                m = plugin.manifest.to_dict()
                configured = self.enabled_overrides.get(pid, plugin.manifest.default_enabled)
                source_path = str(meta.get("source_path") or "")
                sha256 = ""
                if source_path and not meta.get("builtin"):
                    try:
                        fp = Path(source_path)
                        if fp.is_file() and fp.stat().st_size <= 1024 * 1024:
                            sha256 = hashlib.sha256(fp.read_bytes()).hexdigest()
                    except Exception:
                        sha256 = ""
                items.append({
                    **m,
                    "builtin": bool(meta.get("builtin", False)),
                    "source_path": source_path,
                    "execution_mode": str(meta.get("execution_mode") or ("in_process" if meta.get("builtin") else "subprocess")),
                    "sha256": sha256,
                    "configured_enabled": bool(configured),
                    "enabled": self.is_enabled(pid),
                })
            slots = self.get_ui_slots()
            return {
                "manual_only_mode": self.manual_only_mode,
                "ai_active_count": slots["ai_active_count"],
                "plugins": items,
                "load_errors": list(self._load_errors),
                "plugin_dirs": [str(d) for d in self.plugin_dirs],
                "ui_slots": slots,
            }
