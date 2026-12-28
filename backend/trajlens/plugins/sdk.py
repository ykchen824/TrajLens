"""TrajLens Plugin SDK definitions: manifests, execution context, and base plugin class."""

from __future__ import annotations

import abc
import dataclasses
from dataclasses import dataclass, field
from typing import Any


@dataclass
class PluginManifest:
    """Declarative metadata and UI slot contributions for a TrajLens plugin."""

    id: str
    name: str
    version: str = "1.0.0"
    description: str = ""
    author: str = "TrajLens"
    kind: str = "inspector"  # "ai_audit", "ai_diagnosis", "ai_translate", "diagnostic", "view", "importer", "exporter", "storage", "workspace_app", "inspector"
    requires_ai: bool = True
    default_enabled: bool = True
    capabilities: list[str] = field(default_factory=list)
    ui_slots: dict[str, Any] = field(default_factory=dict)
    default_action: str = ""
    permissions: dict[str, Any] = field(default_factory=dict)

    def to_dict(self) -> dict[str, Any]:
        return dataclasses.asdict(self)


@dataclass
class PluginContext:
    """Execution context handed to a plugin when invoked by the host workbench."""

    record: Any = None
    analysis: dict[str, Any] = field(default_factory=dict)
    rules: list[Any] = field(default_factory=list)
    config: Any = None
    extra: dict[str, Any] = field(default_factory=dict)


class PluginDisabledError(RuntimeError):
    """Raised when an action targets a disabled or unavailable plugin."""

    def __init__(self, plugin_id: str, message: str | None = None) -> None:
        self.plugin_id = plugin_id
        super().__init__(message or f"Plugin '{plugin_id}' is disabled.")


class TrajLensPlugin(abc.ABC):
    """Abstract base class implemented by all built-in and external TrajLens plugins."""

    manifest: PluginManifest

    def on_enable(self) -> None:
        """Optional hook called when the plugin is enabled."""

    def on_disable(self) -> None:
        """Optional hook called when the plugin is disabled."""

    @abc.abstractmethod
    def execute(
        self,
        action: str,
        ctx: PluginContext,
        payload: dict[str, Any],
    ) -> dict[str, Any]:
        """Execute a named plugin action and return a JSON-serializable dict."""
