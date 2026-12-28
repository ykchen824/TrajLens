"""TrajLens modular plugin system."""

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
from .manager import PluginManager, SubprocessExternalPlugin, default_plugin_dirs
from .sdk import PluginContext, PluginDisabledError, PluginManifest, TrajLensPlugin

__all__ = [
    "AIRuleAuditPlugin",
    "AITranslatorPlugin",
    "BehavioralDiffPlugin",
    "CausalAttributionPlugin",
    "ComputeEfficiencyPlugin",
    "CorpusExplorerPlugin",
    "ExtendedStorageBackendsPlugin",
    "HFDatasetConnectorPlugin",
    "HarnessParsersPackPlugin",
    "MultiAgentAnalysisPlugin",
    "PluginContext",
    "PluginDisabledError",
    "PluginManager",
    "PluginManifest",
    "ReportAndDatasetExporterPlugin",
    "RewardValidityPlugin",
    "SubprocessExternalPlugin",
    "TrajLensPlugin",
    "default_plugin_dirs",
]
