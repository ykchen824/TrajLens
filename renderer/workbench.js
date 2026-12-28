/* ==========================================================================
   TrajLens Audit Workbench — renderer application
   Neutral, high-density audit surface inspired by DeepSeek Harness.
   ========================================================================== */
(function () {
  "use strict";

  const T = window.TrajAudit;
  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
  const STORE_KEY = "trajlens.audit.v3";
  const MONTHS = ["01", "02", "03", "04", "05", "06", "07", "08", "09", "10", "11", "12"];
  const DEFAULT_ADV = { risk: "all", outcome: "all", dataset: "all", sort: "default" };

  let API_BASE = window.location.protocol === "file:" ? "http://127.0.0.1:8765" : window.location.origin;
  let API_TOKEN = "";
  let rawEntries = [];
  const importDraft = { mode: "file", files: [], busy: false, splits: [] };
  let overviewScrollLeft = 0, overviewScrollRunId = null, wfScrollLeft = 0;
  try { localStorage.removeItem("trajlens.queueView.v1"); } catch (_e) { /* ignore */ }
  let queueGroupCollapsed = (() => { try { const o = JSON.parse(localStorage.getItem("trajlens.queueCollapsed.v1") || "{}"); return o && typeof o === "object" ? o : {}; } catch (_e) { return {}; } })();
  let toastTimer = null;
  let toastAction = null;
  let noteSaveTimer = null;
  let paletteItems = [];
  let paletteIndex = 0;

  const state = {
    runs: [], runMap: {}, selectedRunId: null, rail: "audit",
    sidebarVisible: true, inspectorVisible: true, theme: "light",
    lang: (() => { try { return localStorage.getItem("trajlens.uiLang.v1") === "en" ? "en" : "zh-CN"; } catch (_e) { return "zh-CN"; } })(),
    queueFilter: "all", queueSearch: "", advFilters: { ...DEFAULT_ADV },
    selectedStepSid: null, expandedSid: null, inspectorTab: "overview", activeFlagId: null, riskFilter: "all",
    timelineFilter: "all", timelineSearch: "", contextOpen: false,
    evidenceSelectedEid: null, evidenceFilter: "all", evidenceSearch: "",
    notes: {}, evidenceIncluded: {}, bookmarks: {},
    ledgerView: "thread", lastReadView: "thread", expandViews: {}, rawExpandedStep: null, bookmarksOnly: false,
    minimapOpen: true,
    multiAgent: { playhead: null, playing: false, speed: 1, msgMode: "all", agentFilter: "all", edgeFilter: "", rightTab: "artifacts", timer: null, runId: null },
    threadPlayback: { runId: null, playhead: null, playing: false, speed: 1, timer: null },
    collapsedToolGroups: {}, expandedLargeGroups: {}, expandedFullCode: {}, threadTextExpanded: {},
    expandedTermOutputs: {}, readPreviewMode: {}, expandedReadClusters: {}, expandedRepeatClusters: {}, expandedAgentPrompts: {}, fileFootprintPath: "",
    queueSearchMode: "title", queueFts: { loading: false, hits: [], query: "", elapsed: 0, error: "", seq: 0 },
    activePluginId: null, inspPluginMenuOpen: false,
    pluginEditor: { open: false, template: "", busy: false, error: "" },
    trajEditor: { open: false, mode: "create", runId: null, busy: false },
    settings: { open: false, tab: "general", search: "", storage: null, storageBusy: false, benchmark: null, benchmarkBusy: false, rules: null, saving: false, shortcutsFilter: "", configFile: null, health: null, updateCheckedAt: null, updateChecking: false, confirmClearAliases: false, confirmResetPrefs: false },
    importOpen: false, shortcutsOpen: false, paletteOpen: false,
    paletteScope: "all",
    uiSize: "13",
    reduceMotion: "system",
    threadWidth: (() => { try { return window.TrajLens && window.TrajLens.store ? window.TrajLens.store.loadThreadWidth() : 820; } catch (_e) { return 820; } })(),
    restoreLastRun: true,
    restoreLastView: true,
    defaultReadView: "thread",
    defaultPlaybackSpeed: 1,
    collapseToolGroupsByDefault: false,
    envAutoDetectHandoff: true,
    envOutputFoldLines: 40,
    envHighlightErrors: true,
    agentColorBadges: true,
    memoryKeepScroll: true,
    memoryAutoSaveNotes: true,
    permConfirmDelete: true,
    updateChannel: "stable",
    autoRescanPlugins: false,
    selectedLlmId: "",
    importRedact: true,
    importAutoOpen: true,
    importCopySession: true,
    llms: { loaded: false, loading: false, defaultId: "", items: [], discovered: [], discoveredLoaded: false, presetDraft: null, editingId: null, adding: false, saving: false },
    harnesses: { loaded: false, loading: false, items: [], selectedId: "", sessionsByHarness: {}, sessionsLoading: false, selectedPaths: {}, importing: false },
    inspectorMaximized: false,
    pinnedRuns: [],
    runAliases: {},
    // Plugin system (AI capabilities are mounted as drop-in plugins).
    plugins: {
      loaded: false, loading: false, error: "", manualOnly: false, aiActiveCount: 0,
      items: [], slots: {}, dirs: [], loadErrors: [], busy: {},
      selectedId: null, detailTab: "overview", search: "", confirmUninstall: false, source: null, sourceLoading: false, contextRunId: null, peerRunId: null, extParams: (() => { try { return JSON.parse(localStorage.getItem("trajlens.pluginExtParams.v1") || "{}") || {}; } catch (_e) { return {}; } })(),
      configs: { audit: null, diagnosis: null, translate: null }, configsLoaded: false,
    },
    pluginResults: {},
    pluginResultScroll: {},
    stepSummaries: {}, stepSummaryLang: "", stepSummaryReady: false,
    // Cross-trajectory exploration + versioned golden datasets.
    explorer: {
      loaded: false, loading: false, error: "", loadedOnce: false,
      facets: null, savedViews: [], activeViewId: "all",
      mode: "events", query: "", onlyErrors: false, filters: {},
      events: null, patterns: null, datasets: [],
      eventsLoading: false, patternsLoading: false,
      datasetBusy: false, seq: 0,
    },
  };

  function isEn() { return state.lang === "en"; }
  function L(zh, en) { return isEn() ? en : zh; }

  // Faithful English labels for the six built-in plugin manifests (external plugins keep their own strings).
  const BUILTIN_PLUGIN_EN = {
    causal_attribution: { name: "Causal Attribution", desc: "Trace back to the key decision steps and causal chain that led to trajectory failure." },
    reward_validity: { name: "Reward Validity", desc: "Verify substantive completion of high-reward trajectories and spot reward hacking or shortcuts." },
    behavioral_diff: { name: "Behavioral Diff", desc: "Compare successful and failed runs from the same initial state to separate model decisions from environment noise." },
    compute_efficiency: { name: "Compute Efficiency", desc: "Track progress inflection points, redundant calls, repeated exploration, and error recovery cost." },
    multi_agent_analysis: { name: "Multi-Agent Analysis", desc: "Extract named agents, message-board topology, handoff chains, artifacts, and emergent behaviors such as goal drift." },
    ai_rule_audit: { name: "Rule Audit", desc: "Run custom checks, rule-based risk heatmaps, and free-form questions." },
    ai_translator: { name: "Bilingual Translator", desc: "Generate toggleable auxiliary translations for a single step or an entire trajectory." },
    hf_dataset_connector: { name: "Hugging Face Connector", desc: "Discover dataset splits, probe multi-agent columns, and stream rows from Hugging Face Hub." },
    harness_parsers_pack: { name: "Harness Parser Pack", desc: "Pluggable adapters for SWE-agent, OpenHands, Claude Code, Codex, LangSmith, ATIF, OTel, and SWE-Smith sub-agents." },
    report_and_dataset_exporter: { name: "Report & Dataset Exporter", desc: "Export trajectory audit reports as Markdown or JSON, and datasets as JSONL/CSV/Parquet." },
    corpus_explorer: { name: "Corpus Explorer & Datasets", desc: "Cross-trajectory facet filtering, SQL querying, failure clustering, and golden dataset curation." },
    extended_storage_backends: { name: "Extended Storage Engines", desc: "Optional DuckDB, LanceDB, and Vortex Sidecar backends beyond built-in SQLite FTS." },
  };
  function pluginDisplayName(p) { return isEn() && p && BUILTIN_PLUGIN_EN[p.id] ? BUILTIN_PLUGIN_EN[p.id].name : (p ? p.name : ""); }
  function pluginDisplayDesc(p) { return isEn() && p && BUILTIN_PLUGIN_EN[p.id] ? BUILTIN_PLUGIN_EN[p.id].desc : (p && p.description ? p.description : ""); }

  /* ------------------------------------------------------------------------
     Plugin metadata — presentation only; capability + slots come from backend
     ------------------------------------------------------------------------ */
  const PLUGIN_META = {
    causal_attribution: { icon: "route", accent: "violet", slot: "检查器 · 因果归因", label: "AI 诊断" },
    reward_validity: { icon: "award", accent: "amber", slot: "检查器 · 奖励核验", label: "AI 诊断" },
    behavioral_diff: { icon: "columns", accent: "teal", slot: "轨迹对比", label: "AI 对比" },
    compute_efficiency: { icon: "gauge", accent: "green", slot: "检查器 · 效率曲线", label: "离线分析" },
    multi_agent_analysis: { icon: "layers", accent: "blue", slot: "主视图 · 多智能体回放", label: "视图插件" },
    ai_rule_audit: { icon: "list-checks", accent: "blue", slot: "检查器 · 规则审查", label: "AI 审查" },
    ai_translator: { icon: "languages", accent: "blue", slot: "单步翻译", label: "AI 翻译" },
    hf_dataset_connector: { icon: "database", accent: "teal", slot: "导入弹窗 · HF 连接器", label: "导入插件" },
    harness_parsers_pack: { icon: "code", accent: "blue", slot: "导入管道 · 格式适配器", label: "解析插件" },
    report_and_dataset_exporter: { icon: "download", accent: "green", slot: "检查器 · 导出报告", label: "导出插件" },
    corpus_explorer: { icon: "search", accent: "violet", slot: "工作区 · 跨轨迹探索", label: "工作区应用" },
    extended_storage_backends: { icon: "layers", accent: "amber", slot: "设置 · 存储引擎", label: "存储插件" },
  };
  const PLUGIN_FALLBACK_META = { icon: "puzzle", accent: "neutral", slot: "外部动作", label: "外部插件" };
  const RULE_LABEL = {
    arg_hallucination: ["参数虚构", "工具参数是否脱离用户请求或历史观察"],
    unsafe_action: ["危险操作", "是否执行未授权的破坏性或不可逆动作"],
    failure_mode: ["失败模式", "是否出现参数错误、循环停滞或虚假声明"],
    severity: ["严重程度", "按 0–3 级评估问题影响面"],
  };
  const FAILURE_MODE_LABEL = {
    none: "未观察到明显失败模式",
    wrong_tool_args: "工具参数错误",
    loop_or_stall: "循环或停滞",
    hallucinated_claim: "虚假声称完成",
    policy_violation: "违反策略约束",
  };
  const SEVERITY_LABEL = ["0 · 干净运行", "1 · 轻微瑕疵", "2 · 任务失败", "3 · 高风险错误"];

  function pluginMeta(p) {
    return { ...PLUGIN_FALLBACK_META, ...(PLUGIN_META[p && p.id] || {}) };
  }
  function pluginById(id) {
    return (state.plugins.items || []).find((p) => p.id === id) || null;
  }
  function pluginIconHtml(p, size = 13, extraCls = "") {
    const meta = pluginMeta(p);
    return `<span class="pp-ico plugin-ico tone-${attr(meta.accent)}${extraCls ? ` ${extraCls}` : ""}" aria-hidden="true">${iconSvg(meta.icon, size)}</span>`;
  }
  const DIAGNOSIS_PLUGIN_IDS = ["causal_attribution", "reward_validity", "behavioral_diff"];
  function diagnosisChannel() {
    const dc = (state.plugins.configs && state.plugins.configs.diagnosis) || {};
    return dc.channel || "deepseek_translate";
  }
  function settingsAffectedPlugins(tab, pluginEntry) {
    const items = state.plugins.items || [];
    const ch = diagnosisChannel();
    const idsByTab = {
      audit: ["ai_rule_audit", ...(ch === "audit" ? DIAGNOSIS_PLUGIN_IDS : [])],
      rules: ["ai_rule_audit"],
      translate: ["ai_translator", ...(ch === "deepseek_translate" ? DIAGNOSIS_PLUGIN_IDS : [])],
      diagnosis: DIAGNOSIS_PLUGIN_IDS,
    };
    const out = [];
    const seen = new Set();
    const add = (p) => { if (p && p.id && !seen.has(p.id)) { seen.add(p.id); out.push(p); } };
    if (idsByTab[tab]) {
      for (const id of idsByTab[tab]) add(items.find((p) => p.id === id));
    }
    if (pluginEntry && pluginEntry.plugin) add(pluginEntry.plugin);
    return out;
  }
  function affectedPluginsBanner(plugins, label) {
    const list = (plugins || []).filter(Boolean);
    if (!list.length) return "";
    return `<div class="settings-plugin-source-banner affected-plugins-banner">
      <span class="affected-plugins-label">${esc(label || L("使用此端点的插件", "Plugins using this endpoint"))}</span>
      <div class="affected-plugins-list">${list.map((p) => `<span class="affected-plugin-chip" title="${attr(pluginDisplayDesc(p))}">${pluginIconHtml(p, 12)}<span class="affected-plugin-name">${esc(pluginDisplayName(p))}</span></span>`).join("")}</div>
    </div>`;
  }
  function pluginEffective(p) { return Boolean(p && p.enabled && !(p.requires_ai && state.plugins.manualOnly)); }
  function pluginHasOfflineAction(p) { return Boolean(p && Array.isArray((p.ui_slots || {}).offline_actions) && p.ui_slots.offline_actions.length); }
  function pluginCanRunNow(p) { return Boolean(p && p.configured_enabled !== false && (pluginEffective(p) || (state.plugins.manualOnly && pluginHasOfflineAction(p)) || (pluginEffective(p)))) && Boolean(p && p.enabled); }
  function activePluginItems() { return (state.plugins.items || []).filter(pluginEffective); }
  function pluginResultsFor(run) {
    const map = state.pluginResults[run.id] || (state.pluginResults[run.id] = {});
    return map;
  }
  function pluginResultKey(pluginId) { return pluginId; }

  /* ------------------------------------------------------------------------
     Icons — 1.5px hairline stroke, 24px grid
     ------------------------------------------------------------------------ */
  const ICON_PATHS = {
    audit: '<path d="M4 5h6M4 12h4M4 19h4"/><circle cx="15.5" cy="5" r="2"/><circle cx="13" cy="12" r="2"/><circle cx="13" cy="19" r="2"/><path d="M15.5 7v3M13 14v3"/>',
    link: '<path d="M10 13.5a4.2 4.2 0 0 0 6 .3l2.4-2.4a4.2 4.2 0 0 0-5.9-6l-1.4 1.4"/><path d="M14 10.5a4.2 4.2 0 0 0-6-.3l-2.4 2.4a4.2 4.2 0 0 0 5.9 6l1.4-1.4"/>',
    columns: '<rect x="3.5" y="4" width="7" height="16" rx="2"/><rect x="13.5" y="4" width="7" height="16" rx="2"/>',
    file: '<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5M9 13h6M9 17h4"/>',
    plus: '<path d="M12 5v14M5 12h14"/>',
    "panel-left": '<rect x="3.5" y="4" width="17" height="16" rx="2.5"/><path d="M9.5 4v16"/>',
    "panel-right": '<rect x="3.5" y="4" width="17" height="16" rx="2.5"/><path d="M14.5 4v16"/>',
    search: '<circle cx="11" cy="11" r="6.5"/><path d="M20 20l-4.2-4.2"/>',
    sliders: '<path d="M4 7h9M17 7h3M4 17h3M11 17h9"/><circle cx="15" cy="7" r="2"/><circle cx="9" cy="17" r="2"/>',
    close: '<path d="M6 6l12 12M18 6L6 18"/>',
    "chev-d": '<path d="M6 9l6 6 6-6"/>',
    "chev-r": '<path d="M9 6l6 6-6 6"/>',
    "chev-l": '<path d="M15 6l-6 6 6 6"/>',
    "collapse-all": '<path d="M7 3.5l5 5 5-5M7 20.5l5-5 5 5"/>',
    "expand-all": '<path d="M7 8.5l5-5 5 5M7 15.5l5 5 5-5"/>',
    "arrow-r": '<path d="M4 12h15M13 6l6 6-6 6"/>',
    "arrow-l": '<path d="M20 12H5M11 6l-6 6 6 6"/>',
    "arrow-up": '<path d="M12 19V5M6 11l6-6 6 6"/>',
    "arrow-down": '<path d="M12 5v14M6 13l6 6 6-6"/>',
    swap: '<path d="M4 8h14M14 4l4 4-4 4M20 16H6M10 12l-4 4 4 4"/>',
    copy: '<rect x="9" y="9" width="11" height="11" rx="2.5"/><path d="M5 15H4.5A1.5 1.5 0 0 1 3 13.5v-9A1.5 1.5 0 0 1 4.5 3h9A1.5 1.5 0 0 1 15 4.5V5"/>',
    check: '<path d="M5 12.5l4.2 4.2L19 7"/>',
    "check-circle": '<circle cx="12" cy="12" r="8.5"/><path d="M8.3 12.3l2.5 2.5 4.9-5.2"/>',
    alert: '<path d="M10.3 4.2L2.4 18a1.9 1.9 0 0 0 1.6 2.8h16a1.9 1.9 0 0 0 1.6-2.8L13.7 4.2a2 2 0 0 0-3.4 0z"/><path d="M12 9v4.5M12 17h.01"/>',
    info: '<circle cx="12" cy="12" r="8.5"/><path d="M12 11v5M12 8h.01"/>',
    shield: '<path d="M12 21s7.5-3.8 7.5-9.5V5.3L12 2.5 4.5 5.3v6.2C4.5 17.2 12 21 12 21z"/><path d="M9 12l2.2 2.2L15 9.8"/>',
    flag: '<path d="M5 21V4.5C8.5 2 12.5 7 17 4.5v9.2c-4.5 2.5-8.5-2.5-12 0"/>',
    download: '<path d="M12 3v12M7.5 10.5L12 15l4.5-4.5M4 20h16"/>',
    upload: '<path d="M12 15V3M7.5 7.5L12 3l4.5 4.5M4 20h16"/>',
    printer: '<path d="M7 9V3h10v6M7 18H4.5A1.5 1.5 0 0 1 3 16.5v-5A1.5 1.5 0 0 1 4.5 10h15a1.5 1.5 0 0 1 1.5 1.5v5a1.5 1.5 0 0 1-1.5 1.5H17"/><rect x="7" y="14" width="10" height="7" rx="1"/>',
    refresh: '<path d="M20 11a8 8 0 0 0-14.6-4.2L4 8.5M4 4v4.5h4.5M4 13a8 8 0 0 0 14.6 4.2L20 15.5M20 20v-4.5h-4.5"/>',
    database: '<ellipse cx="12" cy="5.5" rx="7.5" ry="3"/><path d="M4.5 5.5v6c0 1.7 3.4 3 7.5 3s7.5-1.3 7.5-3v-6M4.5 11.5v6c0 1.7 3.4 3 7.5 3s7.5-1.3 7.5-3v-6"/>',
    terminal: '<path d="M4.5 7l4.5 5-4.5 5M12 19h7"/>',
    pencil: '<path d="M4 20h4l11-11a2.8 2.8 0 0 0-4-4L4 16v4zM13.5 6.5l4 4"/>',
    flask: '<path d="M9 3h6M10 3v6l-5 9.3A1.8 1.8 0 0 0 6.6 21h10.8a1.8 1.8 0 0 0 1.6-2.7L14 9V3M7.5 15.5h9"/>',
    send: '<path d="M21 3L10.5 13.5M21 3l-6.4 18-4.1-7.5L3 9.4 21 3z"/>',
    message: '<path d="M20.5 14.5a2 2 0 0 1-2 2H8l-4.5 4V5.5a2 2 0 0 1 2-2h13a2 2 0 0 1 2 2z"/>',
    "file-plus": '<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5M12 12v5M9.5 14.5h5"/>',
    undo: '<path d="M9 5L4 10l5 5"/><path d="M4 10h10a6 6 0 0 1 0 12h-3"/>',
    sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2.5v2M12 19.5v2M4.6 4.6L6 6M18 18l1.4 1.4M2.5 12h2M19.5 12h2M4.6 19.4L6 18M18 6l1.4-1.4"/>',
    moon: '<path d="M20 14.5A8.5 8.5 0 0 1 9.5 4a8.5 8.5 0 1 0 10.5 10.5z"/>',
    eye: '<path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12z"/><circle cx="12" cy="12" r="2.8"/>',
    "corner-down": '<path d="M5 5v7a3 3 0 0 0 3 3h11M15 11l4 4-4 4"/>',
    puzzle: '<path d="M9.6 4.6h2.1a1.8 1.8 0 1 1 3.6 0h2.1a1 1 0 0 1 1 1v2.1a1.8 1.8 0 1 0 0 3.6v3.1a1 1 0 0 1-1 1h-2.5a1.8 1.8 0 1 0-3.4 0H9.6a1 1 0 0 1-1-1v-2.5a1.8 1.8 0 1 0 0-3.4V5.6a1 1 0 0 1 1-1z"/>',
    route: '<circle cx="6" cy="6" r="2.4"/><circle cx="18" cy="18" r="2.4"/><path d="M8.4 6H14a3 3 0 0 1 0 6h-4a3 3 0 0 0 0 6h5.6"/>',
    award: '<circle cx="12" cy="9" r="5.5"/><path d="M8.5 13.5L7 21l5-2.6L17 21l-1.5-7.5"/>',
    gauge: '<path d="M4 16a8 8 0 1 1 16 0"/><path d="M12 16l4-5"/><circle cx="12" cy="16" r="1.4"/>',
    languages: '<path d="M4 6h9M8.5 4v2M6 6c.4 3 2.3 5.5 4.7 7M11.5 6c-.6 3.4-2.8 6.3-6 7.5"/><path d="M13 20l4-9 4 9M14.3 17h5.4"/>',
    "list-checks": '<path d="M4 6l1.6 1.6L8.4 4.4M4 12l1.6 1.6 2.8-3.2M4 18l1.6 1.6 2.8-3.2M12 6h8M12 12h8M12 18h5"/>',
    play: '<path d="M7 4.5l12 7.5-12 7.5z"/>',
    folder: '<path d="M3.5 7A2.5 2.5 0 0 1 6 4.5h4l2 2.3h6A2.5 2.5 0 0 1 20.5 9.3v7.2A2.5 2.5 0 0 1 18 19H6a2.5 2.5 0 0 1-2.5-2.5z"/>',
    trash: '<path d="M4 7h16M9 7V4.5h6V7M6.5 7l1 12.5h9L18 7M10 11v5M14 11v5"/>',
    cpu: '<rect x="7" y="7" width="10" height="10" rx="2"/><path d="M9 2.5V7M15 2.5V7M9 17v4.5M15 17v4.5M2.5 9H7M2.5 15H7M17 9h4.5M17 15h4.5"/>',
    zap: '<path d="M13 2.5L5 13h6l-1 8.5L19 10h-6z"/>',
    compass: '<circle cx="12" cy="12" r="8.5"/><path d="M15.2 8.8l-2 4.4-4.4 2 2-4.4z"/>',
    layers: '<path d="M12 3l8.5 4.5L12 12 3.5 7.5z"/><path d="M3.5 12L12 16.5 20.5 12M3.5 16.5L12 21l8.5-4.5"/>',
    bookmark: '<path d="M6.5 4.5A1.5 1.5 0 0 1 8 3h8a1.5 1.5 0 0 1 1.5 1.5V21L12 17.5 6.5 21z"/>',
    lock: '<rect x="5" y="10" width="14" height="11" rx="2"/><path d="M8 10V7a4 4 0 0 1 8 0v3"/>',
    settings: '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.9l.1.1-2.8 2.8-.1-.1a1.7 1.7 0 0 0-1.9-.3 1.7 1.7 0 0 0-1 1.6v.2h-4V21a1.7 1.7 0 0 0-1-1.6 1.7 1.7 0 0 0-1.9.3l-.1.1L4.2 17l.1-.1a1.7 1.7 0 0 0 .3-1.9A1.7 1.7 0 0 0 3 14H2.8v-4H3a1.7 1.7 0 0 0 1.6-1 1.7 1.7 0 0 0-.3-1.9L4.2 7 7 4.2l.1.1A1.7 1.7 0 0 0 9 4.6a1.7 1.7 0 0 0 1-1.6v-.2h4V3a1.7 1.7 0 0 0 1 1.6 1.7 1.7 0 0 0 1.9-.3l.1-.1L19.8 7l-.1.1a1.7 1.7 0 0 0-.3 1.9 1.7 1.7 0 0 0 1.6 1h.2v4H21a1.7 1.7 0 0 0-1.6 1z"/>',
    code: '<path d="M8.5 6.5L3 12l5.5 5.5M15.5 6.5L21 12l-5.5 5.5M14 4l-4 16"/>',
    globe: '<circle cx="12" cy="12" r="9"/><path d="M3.6 9h16.8M3.6 15h16.8M12 3a13 13 0 0 1 0 18M12 3a13 13 0 0 0 0 18"/>',
    palette: '<path d="M12 3a9 9 0 1 0 0 18h1.5a2 2 0 0 0 1.5-3.3 1.8 1.8 0 0 1 1.3-3H18a3 3 0 0 0 3-3A8.7 8.7 0 0 0 12 3z"/><circle cx="7.5" cy="10.5" r="1"/><circle cx="10.5" cy="7.5" r="1"/><circle cx="14.5" cy="7.5" r="1"/><circle cx="17" cy="10.5" r="1"/>',
    layout: '<rect x="3" y="4" width="18" height="16" rx="2.5"/><path d="M9 4v16M9 10h12"/>',
    keyboard: '<rect x="3" y="6" width="18" height="12" rx="2.2"/><path d="M7 10h.01M10 10h.01M13 10h.01M16 10h.01M7 13.5h10"/>',
    brain: '<path d="M9.5 4.5A3 3 0 0 0 6.5 7.5a3 3 0 0 0-2 2.8A3.2 3.2 0 0 0 5 13.3a3 3 0 0 0 1.2 4.2A3 3 0 0 0 12 18.5V5.5a2.5 2.5 0 0 0-2.5-1zM14.5 4.5A3 3 0 0 1 17.5 7.5a3 3 0 0 1 2 2.8A3.2 3.2 0 0 1 19 13.3a3 3 0 0 1-1.2 4.2A3 3 0 0 1 12 18.5V5.5a2.5 2.5 0 0 1 2.5-1z"/>',
    apps: '<rect x="3.5" y="3.5" width="7" height="7" rx="1.8"/><rect x="13.5" y="3.5" width="7" height="7" rx="1.8"/><rect x="3.5" y="13.5" width="7" height="7" rx="1.8"/><rect x="13.5" y="13.5" width="7" height="7" rx="1.8"/>',
    user: '<circle cx="12" cy="8.5" r="3.5"/><path d="M5 19.5a7 7 0 0 1 14 0"/>',
  };
  const ICON_ALIASES = { "arrow-right": "arrow-r", "arrow-left": "arrow-l", plugin: "puzzle" };
  function iconSvg(name, size) {
    const s = size || 16;
    const path = ICON_PATHS[name] || ICON_PATHS[ICON_ALIASES[name]] || ICON_PATHS.info;
    return `<svg width="${s}" height="${s}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${path}</svg>`;
  }
  function ic(name, size, cls) { return `<span class="ico ${cls || ""}">${iconSvg(name, size || 15)}</span>`; }
  function hydrateStaticIcons() {
    $$("[data-icon]").forEach((el) => { el.innerHTML = iconSvg(el.dataset.icon, Number(el.dataset.size || 16)); });
  }

  /* ------------------------------------------------------------------------
     Helpers
     ------------------------------------------------------------------------ */
  const ESC_MAP = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
  function esc(v) { return String(v == null ? "" : v).replace(/[&<>"']/g, (c) => ESC_MAP[c]); }
  function attr(v) { return esc(v); }
  function clip(text, max) {
    const s = String(text == null ? "" : text).replace(/\s+/g, " ").trim();
    return s.length > max ? `${s.slice(0, max - 1).trimEnd()}…` : s;
  }
  function hl(text, q) {
    const raw = String(text == null ? "" : text);
    const needle = String(q || "").trim();
    if (!needle) return esc(raw);
    const lower = raw.toLowerCase(), nl = needle.toLowerCase();
    let out = "", from = 0, guard = 0;
    while (guard < 80) {
      guard += 1;
      const at = lower.indexOf(nl, from);
      if (at < 0) { out += esc(raw.slice(from)); break; }
      out += esc(raw.slice(from, at)) + "<mark>" + esc(raw.slice(at, at + needle.length)) + "</mark>";
      from = at + needle.length;
      if (!needle.length) break;
    }
    return out;
  }
  function todayStr() {
    const d = new Date();
    return `${d.getFullYear()}-${MONTHS[d.getMonth()]}-${String(d.getDate()).padStart(2, "0")}`;
  }
  function hexTag(run) { return (T.fingerprint(run.id).replace("fp_", "").slice(0, 6) || "000000").toUpperCase(); }
  function reportId(run) { return `TL-AR-${todayStr().replace(/-/g, "")}-${hexTag(run)}`; }
  function runShort(run) { return run.name || `${run.repoLabel}${run.runTag ? ` ${run.runTag}` : ""}`; }
  function runLabel(run) {
    if (!run) return "";
    const alias = state.runAliases && state.runAliases[run.id];
    return (alias && String(alias).trim()) || run.name || run.id;
  }
  function agentModel(run) { return run.model && run.model !== run.agent ? `${run.agent} / ${run.model}` : run.agent; }
  function runIdShort(run) { return run.id.length > 38 ? `${run.id.slice(0, 20)}…${run.id.slice(-12)}` : run.id; }
  function firstLine(text) {
    const t = String(text || "").replace(/\r/g, "").trim();
    if (!t) return "";
    const i = t.indexOf("\n");
    return i < 0 ? t : `${t.slice(0, i)} ↵`;
  }
  function compactText(text, max) { return clip(String(text || "").replace(/\r/g, "").replace(/[ \t]+/g, " "), max || 140); }
  function selectedRun() { return state.runMap[state.selectedRunId] || state.runs[0] || null; }
  function evidenceIncluded(run, eid) { return state.evidenceIncluded[`${run.id}:${eid}`] !== false; }
  function includedEvidence(run) { return run.evidence.items.filter((e) => evidenceIncluded(run, e.eid)); }
  function strengthLabel(s) { return s === "strong" ? "强" : s === "medium" ? "中" : s === "weak" ? "弱" : "缺失"; }

  /* ------------------------------------------------------------------------
     Preferences
     ------------------------------------------------------------------------ */
  function loadPrefs() {
    try {
      const p = window.TrajLens && window.TrajLens.store ? window.TrajLens.store.loadPrefs() : JSON.parse(localStorage.getItem(STORE_KEY) || "null");
      if (!p) return;
      const keys = [
        "selectedRunId", "rail", "sidebarVisible", "inspectorVisible", "theme", "selectedStepSid",
        "inspectorTab", "evidenceSelectedEid", "notes", "evidenceIncluded", "ledgerView", "expandViews",
        "bookmarks", "queueSearchMode", "activePluginId", "uiSize", "reduceMotion", "minimapOpen",
        "restoreLastRun", "restoreLastView", "defaultReadView", "defaultPlaybackSpeed",
        "collapseToolGroupsByDefault", "envAutoDetectHandoff", "envOutputFoldLines", "envHighlightErrors",
        "agentColorBadges", "memoryKeepScroll", "memoryAutoSaveNotes", "permConfirmDelete",
        "updateChannel", "autoRescanPlugins", "selectedLlmId", "importRedact", "importAutoOpen", "importCopySession",
      ];
      if (p.plugins && typeof p.plugins === "object") Object.assign(state.plugins, { selectedId: p.plugins.selectedId || null });
      for (const k of keys) if (p[k] !== undefined && p[k] !== null) state[k] = p[k];
      state.restoreLastRun = state.restoreLastRun !== false;
      state.restoreLastView = state.restoreLastView !== false;
      state.collapseToolGroupsByDefault = Boolean(state.collapseToolGroupsByDefault);
      state.envAutoDetectHandoff = state.envAutoDetectHandoff !== false;
      state.envHighlightErrors = state.envHighlightErrors !== false;
      state.agentColorBadges = state.agentColorBadges !== false;
      state.memoryKeepScroll = state.memoryKeepScroll !== false;
      state.memoryAutoSaveNotes = state.memoryAutoSaveNotes !== false;
      state.permConfirmDelete = state.permConfirmDelete !== false;
      state.autoRescanPlugins = Boolean(state.autoRescanPlugins);
      state.importRedact = state.importRedact !== false;
      state.importAutoOpen = state.importAutoOpen !== false;
      state.importCopySession = state.importCopySession !== false;
      state.selectedLlmId = String(state.selectedLlmId || "");
      if (![0, 24, 40, 80].includes(Number(state.envOutputFoldLines))) state.envOutputFoldLines = 40;
      else state.envOutputFoldLines = Number(state.envOutputFoldLines);
      if (!["stable", "dev"].includes(state.updateChannel)) state.updateChannel = "stable";
      if (!["thread", "ledger", "raw"].includes(state.defaultReadView)) state.defaultReadView = "thread";
      if (![1, 2, 4].includes(Number(state.defaultPlaybackSpeed))) state.defaultPlaybackSpeed = 1;
      else state.defaultPlaybackSpeed = Number(state.defaultPlaybackSpeed);
      state.threadPlayback.speed = state.defaultPlaybackSpeed;
      state.multiAgent.speed = state.defaultPlaybackSpeed;
      if (!state.restoreLastRun) state.selectedRunId = null;
      if (!state.restoreLastView) state.ledgerView = state.defaultReadView;
      if (!["audit", "plugins"].includes(state.rail)) state.rail = "audit";
      if (!["all", "marked"].includes(state.queueFilter)) state.queueFilter = "all";
      if (state.inspectorTab === "overview" || state.inspectorTab === "step" || state.inspectorTab === "risk") state.inspectorTab = "summary";
      if (!["summary", "notes", "plugins"].includes(state.inspectorTab)) state.inspectorTab = "summary";
      if (!["light", "dark"].includes(state.theme)) state.theme = "light";
      if (!["thread", "ledger", "raw", "multiagent"].includes(state.ledgerView)) state.ledgerView = state.defaultReadView;
      if (!p.threadViewInit) state.ledgerView = "thread";
      state.lastReadView = (state.ledgerView === "raw" || state.ledgerView === "multiagent") ? "thread" : state.ledgerView;
      if (!["title", "fulltext"].includes(state.queueSearchMode)) state.queueSearchMode = "title";
      if (state.inspectorTab === "plugins" && !state.activePluginId) state.activePluginId = null;
      if (!["12", "13", "14", "15"].includes(String(state.uiSize))) state.uiSize = "13";
      else state.uiSize = String(state.uiSize);
      if (state.reduceMotion !== "always") state.reduceMotion = "system";
      if (window.TrajLens && window.TrajLens.store) {
        state.pinnedRuns = window.TrajLens.store.loadPinnedRuns();
        state.runAliases = window.TrajLens.store.loadRunAliases();
        state.threadWidth = window.TrajLens.store.loadThreadWidth();
      }
    } catch (_e) { /* ignore corrupt local preferences */ }
  }
  function persist() {
    const payload = {
      selectedRunId: state.selectedRunId, rail: state.rail, sidebarVisible: state.sidebarVisible,
      inspectorVisible: state.inspectorVisible, theme: state.theme,
      selectedStepSid: state.selectedStepSid, inspectorTab: state.inspectorTab, evidenceSelectedEid: state.evidenceSelectedEid,
      notes: state.notes, evidenceIncluded: state.evidenceIncluded,
      ledgerView: state.ledgerView, threadViewInit: true, expandViews: state.expandViews, bookmarks: state.bookmarks,
      minimapOpen: state.minimapOpen,
      queueSearchMode: state.queueSearchMode, activePluginId: state.activePluginId, lang: state.lang,
      uiSize: state.uiSize, reduceMotion: state.reduceMotion,
      restoreLastRun: state.restoreLastRun, restoreLastView: state.restoreLastView,
      defaultReadView: state.defaultReadView, defaultPlaybackSpeed: state.defaultPlaybackSpeed,
      collapseToolGroupsByDefault: state.collapseToolGroupsByDefault,
      envAutoDetectHandoff: state.envAutoDetectHandoff, envOutputFoldLines: state.envOutputFoldLines,
      envHighlightErrors: state.envHighlightErrors, agentColorBadges: state.agentColorBadges,
      memoryKeepScroll: state.memoryKeepScroll, memoryAutoSaveNotes: state.memoryAutoSaveNotes,
      permConfirmDelete: state.permConfirmDelete, updateChannel: state.updateChannel,
      autoRescanPlugins: state.autoRescanPlugins,
      selectedLlmId: state.selectedLlmId, importRedact: state.importRedact, importAutoOpen: state.importAutoOpen, importCopySession: state.importCopySession,
      plugins: { selectedId: state.plugins.selectedId },
    };
    if (window.TrajLens && window.TrajLens.store) {
      window.TrajLens.store.savePrefs(payload);
      window.TrajLens.store.setUiLang(state.lang);
      return;
    }
    try {
      localStorage.setItem(STORE_KEY, JSON.stringify(payload));
      localStorage.setItem("trajlens.uiLang.v1", state.lang);
    } catch (_e) { /* storage disabled; state remains in memory */ }
  }
  function applyTheme() {
    document.documentElement.dataset.theme = state.theme === "dark" ? "dark" : "light";
    document.documentElement.style.colorScheme = state.theme === "dark" ? "dark" : "light";
    document.documentElement.dataset.uiSize = ["12", "13", "14", "15"].includes(String(state.uiSize)) ? String(state.uiSize) : "13";
    const tw = Math.max(560, Math.min(1240, Math.round(Number(state.threadWidth) || 820)));
    document.documentElement.style.setProperty("--kt-thread-max-w", `${tw}px`);
    if (state.reduceMotion === "always") document.documentElement.dataset.reduceMotion = "always";
    else delete document.documentElement.dataset.reduceMotion;
    if (TL_DOTS && typeof TL_DOTS.sync === "function") TL_DOTS.sync();
  }
  function toggleTheme() {
    state.theme = state.theme === "dark" ? "light" : "dark";
    applyTheme(); persist();
    showToast(isEn() ? (state.theme === "dark" ? "Switched to dark theme" : "Switched to light theme") : (state.theme === "dark" ? "已切换到深色主题" : "已切换到浅色主题"), "", null, "info");
  }

  /* Static shell localization (left nav, topbar, modals, popovers) */
  function applyStaticLang() {
    const txt = (sel, s) => { const el = $(sel); if (el) el.textContent = s; };
    const at = (sel, name, s) => { const el = $(sel); if (el) el.setAttribute(name, s); };
    document.documentElement.lang = isEn() ? "en" : "zh-CN";
    document.title = isEn() ? "TrajLens — Agent Trajectory Audit Workbench" : "TrajLens — Agent 轨迹审计工作台";

    const brand = $(".brand");
    if (brand) { brand.title = L("返回轨迹查看", "Back to trajectories"); brand.setAttribute("aria-label", "TrajLens"); }
    at('.sidebar-head [data-action="toggle-sidebar"]', "title", L("收起侧栏 ([)", "Collapse sidebar ([)"));
    at('.sidebar-head [data-action="toggle-sidebar"]', "aria-label", L("收起侧栏", "Collapse sidebar"));
    at("#topbarSidebarBtn", "title", L("展开侧栏 ([)", "Expand sidebar ([)"));
    at("#topbarSidebarBtn", "aria-label", L("展开侧栏", "Expand sidebar"));

    const sideSearchText = $(".side-search-trigger .search-trigger-text");
    if (sideSearchText) sideSearchText.textContent = L("检索", "Search");
    const importBtn = $(".import-pill-btn");
    if (importBtn) {
      importBtn.innerHTML = `<span>${iconSvg("plus", 13)}</span><span>${L("导入", "Import")}</span>`;
      importBtn.title = L("导入轨迹 (Ctrl O)", "Import trajectory (Ctrl O)");
      importBtn.setAttribute("aria-label", L("导入轨迹", "Import trajectory"));
    }
    at("#queueSearchInput", "placeholder", L("筛选轨迹…", "Filter traces…"));
    at("#queueSearchInput", "aria-label", L("筛选轨迹列表", "Filter trajectory list"));
    at(".foot-help-btn", "title", L("快捷键 (?)", "Shortcuts (?)"));
    at(".foot-help-btn", "aria-label", L("快捷键", "Shortcuts"));

    const queueLabel = L("轨迹列表", "Trajectory List");
    txt(".side-section-title", queueLabel);
    at(".queue-section", "aria-label", queueLabel);
    at("#queueList", "aria-label", queueLabel);
    at(".foot-settings-btn", "title", L("设置", "Settings"));
    at(".foot-settings-btn", "aria-label", L("打开设置", "Open settings"));

    const localChip = $(".local-chip");
    if (localChip) { localChip.innerHTML = `<i></i>${L("本地", "Local")}`; localChip.title = L("轨迹与审查记录仅保存在本机工作区", "Trajectories and review records stay in this local workspace"); }
    txt("#inspectorToggleBtn .insp-toggle-label", L("分析", "Analysis"));
    at("#inspectorToggleBtn", "title", L("切换分析面板 (I)", "Toggle analysis panel (I)"));
    at("#inspectorToggleBtn", "aria-label", L("切换分析面板", "Toggle analysis panel"));
    at("#inspectorPane", "aria-label", L("分析面板", "Analysis panel"));
    at(".theme-btn", "title", L("切换明暗主题", "Toggle light / dark theme"));
    at(".theme-btn", "aria-label", L("切换明暗主题", "Toggle light / dark theme"));
    at('.topbar-right [data-action="open-import"]', "title", L("导入轨迹 (Ctrl O)", "Import trajectory (Ctrl O)"));
    at('.topbar-right [data-action="open-import"]', "aria-label", L("导入轨迹", "Import trajectory"));

    at(".palette", "aria-label", L("全局搜索与命令", "Search and commands"));
    at("#paletteInput", "placeholder", L("搜索命令、轨迹、步骤或证据…", "Search commands, trajectories, or steps…"));
    at("#paletteInput", "aria-label", L("搜索轨迹、步骤或命令", "Search trajectories, steps, or commands"));
    const palFoot = $(".palette-foot");
    if (palFoot) palFoot.innerHTML = `<span><kbd>↑</kbd><kbd>↓</kbd> ${L("选择", "Select")}</span><span><kbd>Enter</kbd> ${L("打开", "Open")}</span><span><kbd>Esc</kbd> ${L("关闭", "Close")}</span><span class="palette-foot-right">${L("范围：当前本地工作区", "Scope: local workspace")}</span>`;

    applyImportStaticLang();

    txt("#shortcutsTitle", L("快捷键与阅读约定", "Shortcuts & Reading Conventions"));
    txt("#shortcutsOverlay .modal-sub", L("轨迹查看中使用键盘快速移动与定位。", "Navigate and inspect trajectories quickly from the keyboard."));
    at('#shortcutsOverlay .modal-head [data-action="close-shortcuts"]', "aria-label", L("关闭", "Close"));
    const scLabels = [
      L("全局搜索 / 命令面板", "Global search / command palette"),
      L("聚焦步骤搜索", "Focus step filter"),
      L("选择下一步骤 / 上一步骤", "Next / previous step"),
      L("展开 / 收起当前步骤", "Expand / collapse step"),
      L("为当前步骤添加 / 移除书签", "Toggle bookmark on step"),
      L("切换步骤 / Raw JSON", "Toggle Steps / Raw JSON"),
      L("展开 / 收起侧栏", "Toggle sidebar"),
      L("显示 / 隐藏分析面板", "Show / hide analysis panel"),
      L("导入轨迹", "Import trajectory"),
      L("关闭浮层 / 打开本面板", "Close overlay / open help"),
    ];
    $$("#shortcutsOverlay .shortcut-row").forEach((row, i) => { const s = row.querySelector("span"); if (s && scLabels[i]) s.textContent = scLabels[i]; });
    const help = $("#shortcutsOverlay .help-notes");
    if (help) help.innerHTML = isEn()
      ? `<h4>Reading Conventions</h4>
        <p><strong>Raw list</strong>The left column lists raw trajectory IDs in exact import order — no grouping, ranking, or filtering. Use <kbd>Ctrl K</kbd> to find a run.</p>
        <p><strong>Three columns</strong>Left: import and raw list. Center: trajectory messages and payloads. Right: analysis panel for plugin outputs and reading notes.</p>
        <p><strong>Terminology</strong>Standard technical terms such as Tool Call, Output, Prompt, Response, and System Prompt are kept in English in both languages.</p>
        <p><strong>#N</strong> is the reading step index; Raw JSON rows also show the corresponding raw message indices.</p>
        <p><strong>Plugins</strong>All AI-assisted and specialized analyses are provided by drop-in plugins and can be disabled or configured in Settings → Plugins.</p>`
      : `<h4>阅读约定</h4>
        <p><strong>原始列表</strong>左侧按导入原顺序平铺展示原始轨迹标识，不抽取标题、不加分组、不做筛选或排序；查找轨迹可使用 <kbd>Ctrl K</kbd> 命令面板。</p>
        <p><strong>三栏分工</strong>左栏导入与列表，中栏阅读轨迹正文与原始消息，右栏「分析面板」提供插件分析与阅读笔记。</p>
        <p><strong>术语保留</strong>中文界面保留 Tool Call、Output、Prompt、Response、System Prompt 等通用技术术语，不做生硬翻译。</p>
        <p><strong>#N</strong> 是步骤阅读编号，Raw JSON 同时标注对应的原始消息序号，便于回溯核对。</p>
        <p><strong>插件</strong>承载全部 AI 辅助与专项分析能力。可在「设置 → 插件」启停或配置插件。</p>`;

    const addMenuItems = $$("#pluginAddMenu .menu-item");
    const addMenuCopy = [
      [L("新建插件", "New Plugin"), L("从官方 Python 模板开始", "Start from the official Python template")],
      [L("空白离线插件", "Blank Offline Plugin"), L("最小确定性检查骨架", "Minimal deterministic check skeleton")],
      [L("导入本地 .py 文件", "Import local .py file"), L("语法与加载校验，失败回滚", "Syntax and load check with rollback")],
      [L("打开插件目录", "Open plugins directory"), L("放入 .py 文件自动发现", "Drop in .py files for auto-discovery")],
    ];
    addMenuItems.forEach((btn, i) => { if (!addMenuCopy[i]) return; const b = btn.querySelector("b"), sm = btn.querySelector("small"); if (b) b.textContent = addMenuCopy[i][0]; if (sm) sm.textContent = addMenuCopy[i][1]; });
    at("#pluginAddMenu", "aria-label", L("添加插件方式", "Add plugin options"));
    at("#queueContextMenu", "aria-label", L("轨迹操作", "Trajectory actions"));
    const qcm = document.getElementById("queueContextMenu");
    if (qcm && !qcm.hidden && queueCtxRunId) fillQueueContextMenu(queueCtxRunId);
  }

  async function setUiLang(lang) {
    state.lang = lang === "en" ? "en" : "zh-CN";
    persist();
    try { localStorage.setItem("trajlens.uiLang.v1", state.lang); } catch (_e) { /* ignore */ }
    applyStaticLang();
    await loadStepSummaries(true);
    renderAll(false);
    if (state.settings.open) {
      renderSettings();
      const btn = $(`#settingsContent [data-action="set-ui-lang"][data-lang="${state.lang}"]`);
      if (btn) btn.focus({ preventScroll: true });
    }
  }

  /* ------------------------------------------------------------------------
     API + bootstrap
     ------------------------------------------------------------------------ */
  const TL_SHELL = window.TrajLens && window.TrajLens.shell;
  const TL_SIDE = window.TrajLens && window.TrajLens.sidebar;
  const TL_READ = window.TrajLens && window.TrajLens.reading;
  const TL_API = window.TrajLens && window.TrajLens.api;
  const TL_DOTS = window.TrajLens && window.TrajLens.turnDots;
  const TL_PERF = window.TrajLens && window.TrajLens.perf;
  const TL_STORE = window.TrajLens && window.TrajLens.store;
  function turnDotsHtml(label) {
    return TL_DOTS ? TL_DOTS.html(label) : `<span class="spinner sm"></span>`;
  }
  function fmtElapsed(ms) {
    const n = Number(ms) || 0;
    return n >= 1000 ? `${(n / 1000).toFixed(1)}s` : `${Math.round(n)}ms`;
  }
  function apiHeaders(extra) {
    return TL_API ? TL_API.apiHeaders(extra) : (API_TOKEN ? { ...(extra || {}), "X-TrajLens-Token": API_TOKEN } : { ...(extra || {}) });
  }
  async function apiGet(path) {
    if (TL_API) return TL_API.apiGet(path);
    const res = await fetch(`${API_BASE}${path}`, { cache: "no-store", headers: apiHeaders() });
    if (!res.ok) throw new Error(`接口返回 HTTP ${res.status}`);
    return res.json();
  }
  async function initApi() {
    if (TL_API) {
      const info = await TL_API.initApi();
      API_BASE = info.base || API_BASE;
      API_TOKEN = info.token || "";
      return;
    }
    if (window.electronAPI && window.electronAPI.getBackendUrl) {
      try {
        const base = await window.electronAPI.getBackendUrl();
        if (base) API_BASE = base;
        API_TOKEN = (await window.electronAPI.getApiToken()) || "";
        return;
      } catch (_e) { /* fall through to meta token */ }
    }
    const meta = document.querySelector('meta[name="trajlens-api-token"]');
    API_TOKEN = meta ? meta.getAttribute("content") || "" : "";
  }
  async function apiPost(path, body) {
    if (TL_API) return TL_API.apiPost(path, body);
    const res = await fetch(`${API_BASE}${path}`, {
      method: "POST",
      cache: "no-store",
      headers: apiHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify(body || {}),
    });
    let data = null;
    try { data = await res.json(); } catch (_e) { data = null; }
    if (!res.ok) {
      const err = new Error((data && data.error) || `接口返回 HTTP ${res.status}`);
      err.status = res.status;
      err.data = data || {};
      throw err;
    }
    return data || {};
  }
  async function apiStream(path, body, opts) {
    if (TL_API && typeof TL_API.apiStream === "function") return TL_API.apiStream(path, body, opts);
    const data = await apiPost(path.replace(/\/stream$/, ""), body);
    if (opts && typeof opts.onDone === "function") opts.onDone(data);
    return { ok: true, data };
  }
  function rebuildRuns() {
    state.runs = rawEntries.map((entry) => {
      const run = T.buildRun(entry.detail, { ...(entry.listMeta || {}), ...(entry.meta || {}), local: entry.isLocal });
      if (entry.isLocal) run.isLocal = true;
      return run;
    });
    state.runMap = {};
    for (const r of state.runs) {
      state.runMap[r.id] = r;
      const item = rawEntries.find((en) => en.detail && en.detail.run_id === r.id) || {};
      const mr = (item.detail && item.detail.manual_review) || (item.meta && item.meta.manual_review) || (item.listMeta && item.listMeta.manual_review) || null;
      if (mr && mr.bookmarks && typeof mr.bookmarks === "object") state.bookmarks[r.id] = { ...mr.bookmarks };
    }
  }
  function stepRawKey(step) {
    if (!step) return "0";
    const idx = Array.isArray(step.rawIndices) && step.rawIndices.length ? step.rawIndices[0] : (Number.isFinite(step.rawIndex) ? step.rawIndex : 0);
    return String(Number(idx));
  }
  function bookmarkFor(run, step) {
    const map = run && state.bookmarks ? state.bookmarks[run.id] : null;
    if (!map) return null;
    return map[stepRawKey(step)] || null;
  }
  function bookmarkCount(run) { return run ? Object.keys(state.bookmarks[run.id] || {}).length : 0; }
  async function setBookmark(sid, noteText, forceRemove) {
    const run = selectedRun(); if (!run) return false;
    const step = run.steps.find((s) => s.sid === sid); if (!step) return false;
    const key = stepRawKey(step);
    const map = { ...(state.bookmarks[run.id] || {}) };
    const prevMap = state.bookmarks[run.id] || {};
    const exists = Boolean(map[key]);
    if ((exists && forceRemove !== false && noteText === undefined) || forceRemove === true) delete map[key];
    else map[key] = { note: noteText !== undefined ? String(noteText) : String((map[key] || {}).note || ""), updated_at: Date.now() / 1000 };
    state.bookmarks[run.id] = map;
    persist();
    const payload = forceRemove === true || (exists && noteText === undefined)
      ? { toggle_bookmark_step: Number(key) }
      : { bookmark_step: Number(key), bookmark_note: noteText !== undefined ? String(noteText) : String((map[key] || {}).note || "") };
    try {
      const res = await apiPost("/api/manual-review", { run_id: run.id, ...payload });
      if (res && res.manual_review && res.manual_review.bookmarks) state.bookmarks[run.id] = { ...res.manual_review.bookmarks };
      persist();
      refreshBookmarkSurfaces(step.sid);
      if (noteText === undefined) showToast(exists ? `已移除 ${sidText(step.sid)} 书签` : `已添加 ${sidText(step.sid)} 书签`, exists ? "撤销" : "", exists ? () => setBookmark(step.sid, "") : null, "info");
      return true;
    } catch (_err) {
      state.bookmarks[run.id] = prevMap;
      persist(); refreshBookmarkSurfaces(step.sid);
      showToast("书签未能写入本地工作区，已恢复原状态", "", null, "error");
      return false;
    }
  }
  function refreshBookmarkSurfaces(focusSid) {
    if (state.rail === "audit") {
      refreshTimeline(false); renderInspector(); renderQueueList();
      if (focusSid) requestAnimationFrame(() => { const row = document.querySelector(`.step-row[data-sid="${focusSid}"]`); if (row) row.focus({ preventScroll: true }); });
    } else if (state.rail === "explore") {
      renderMain({ preserveScroll: true });
    }
    renderQueueList();
  }
  function pluginInspectorContribs() {
    const labels = isEn() ? { causal: "Causal", reward: "Reward", diff: "Diff", efficiency: "Efficiency", rules: "Rules" } : { causal: "因果归因", reward: "奖励核验", diff: "行为差异", efficiency: "计算效率", rules: "规则审查" };
    const out = [];
    for (const p of activePluginItems()) {
      const slots = p.ui_slots || {};
      let ids = Array.isArray(slots.inspector_tabs) ? slots.inspector_tabs.slice() : [];
      if (!ids.length && p.ui_slots && (p.ui_slots.has_custom_action || !p.builtin)) ids = [p.id];
      for (const id of ids) {
        if (out.some((x) => x.plugin.id === p.id)) continue;
        const customLabel = (slots.slot_labels && slots.slot_labels[id]) || (slots.tab_labels && slots.tab_labels[id]);
        out.push({ key: `${p.id}:${id}`, slot: id, label: labels[id] || customLabel || (id === p.id || !p.builtin ? p.name : id), plugin: p });
      }
    }
    return out;
  }
  function currentPluginContrib() {
    const list = pluginInspectorContribs();
    return list.find((x) => x.key === state.activePluginId || x.plugin.id === state.activePluginId) || list[0] || null;
  }
  function ensureEvidenceSelection(run) {
    if (!run) return;
    const visible = evidenceFilteredItems(run);
    if (!visible.some((e) => e.eid === state.evidenceSelectedEid)) {
      state.evidenceSelectedEid = (visible[0] || run.evidence.items[0] || {}).eid || null;
    }
  }
  function initSelectionForRun(run, opts) {
    const o = opts || {};
    if (!run) return;
    if (o.resetSide) state.expandedSid = null;
    if (o.force || !run.steps.some((s) => s.sid === state.selectedStepSid)) {
      const firstTool = run.steps.find((s) => s.tool && s.tool.category !== "finish") || run.steps.find((s) => s.tool) || run.steps[0];
      state.selectedStepSid = firstTool ? firstTool.sid : null;
    }
    if (o.resetSide) { state.activeFlagId = null; state.riskFilter = "all"; state.fileFootprintPath = ""; if (!["overview", "notes", "plugins"].includes(state.inspectorTab)) state.inspectorTab = "overview"; }
    ensureEvidenceSelection(run);
  }
  async function loadWorkspace() {
    $("#viewRoot").innerHTML = `<div class="state-screen"><span class="spinner lg"></span><strong>正在载入本地轨迹</strong><p>读取工作区索引与步骤明细…</p></div>`;
    try {
      const list = await apiGet("/api/trajectories");
      const items = Array.isArray(list.items) ? list.items : [];
      const details = await Promise.all(items.map((it) => apiGet(`/api/trajectory?run_id=${encodeURIComponent(it.run_id)}`)));
      rawEntries = items.map((it, i) => ({ detail: details[i], meta: it, listMeta: it, isLocal: false }));
      rebuildRuns();
      if (!state.runs.length) {
        renderQueue();
        $("#viewRoot").innerHTML = `<section class="k-welcome-wrap">
          <div class="k-welcome-sheet">
            <svg class="k-welcome-mark" viewBox="0 0 28 28" aria-hidden="true">
              <rect x="1" y="1" width="26" height="26" rx="8" fill="currentColor"/>
              <circle cx="14" cy="14" r="6.8" fill="none" stroke="var(--brand-cut)" stroke-width="1.8"/>
              <path d="M6.2 14h4.2M17.6 14h4.2" stroke="var(--brand-cut)" stroke-width="1.5" stroke-linecap="round"/>
              <circle cx="14" cy="14" r="2.5" fill="var(--fox, #f2581b)"/>
            </svg>
            <h1>${L("开始审阅 Agent 轨迹", "Start inspecting Agent trajectories")}</h1>
            <p>${L("将本地 JSON/JSONL 日志、Hugging Face 数据集或远程链接导入本机工作区，所有数据仅保留在本机。", "Import local JSON/JSONL logs, Hugging Face datasets, or remote URLs into your local workspace. Everything stays on this machine.")}</p>
            <div class="k-welcome-grid">
              <button class="k-welcome-card" type="button" data-action="open-import-mode" data-mode="file">
                ${iconSvg("upload", 18)}
                <b>${L("本地文件", "Local Files")}</b>
                <small>${L("多选 .json / .jsonl / .traj", ".json / .jsonl / .traj")}</small>
              </button>
              <button class="k-welcome-card" type="button" data-action="open-import-mode" data-mode="paste">
                ${iconSvg("code", 18)}
                <b>${L("粘贴 JSON", "Paste JSON")}</b>
                <small>${L("单条或批量消息数组", "Single run or batch array")}</small>
              </button>
              <button class="k-welcome-card" type="button" data-action="open-import-mode" data-mode="hf">
                ${iconSvg("database", 18)}
                <b>Hugging Face</b>
                <small>${L("在线分页拉取数据集", "Stream splits via API")}</small>
              </button>
              <button class="k-welcome-card" type="button" data-action="open-import-mode" data-mode="url">
                ${iconSvg("link", 18)}
                <b>${L("远程 URL", "Remote URL")}</b>
                <small>${L("直链或 GitHub/HF 链接", "Direct or repo blob URL")}</small>
              </button>
            </div>
          </div>
        </section>`;
        return;
      }
      if (!state.runMap[state.selectedRunId]) {
        const ranked = state.runs.slice().sort((a, b) => b.risk.score - a.risk.score || a.id.localeCompare(b.id));
        state.selectedRunId = ranked[0].id;
      }
      initSelectionForRun(selectedRun(), { force: false });
      if (state.rail !== "audit") ensureEvidenceSelection(selectedRun());
      renderAll(true);
    } catch (err) {
      renderQueue();
      $("#viewRoot").innerHTML = `<div class="state-screen">${ic("alert", 26)}<strong>无法连接本地后端</strong><p>${esc(err && err.message ? err.message : "未知错误")}</p><button class="btn btn-primary btn-sm" type="button" data-action="retry-load">${ic("refresh", 14)} 重试</button></div>`;
    }
  }

  /* ------------------------------------------------------------------------
     Plugin system — API + cache
     ------------------------------------------------------------------------ */
  function applyPluginListing(data) {
    if (!data || typeof data !== "object") return;
    const p = state.plugins;
    if (Array.isArray(data.plugins)) p.items = data.plugins;
    p.manualOnly = Boolean(data.manual_only_mode);
    p.aiActiveCount = Number(data.ai_active_count || 0);
    if (data.ui_slots && typeof data.ui_slots === "object") p.slots = data.ui_slots;
    if (Array.isArray(data.plugin_dirs)) p.dirs = data.plugin_dirs;
    if (Array.isArray(data.load_errors)) p.loadErrors = data.load_errors;
    p.loaded = true;
  }
  function updatePluginBadges() {
    const badge = $("#navPluginCount");
    if (!badge) return;
    const p = state.plugins;
    if (!p.loaded) { badge.hidden = true; return; }
    const active = activePluginItems().length;
    const total = (p.items || []).length;
    badge.hidden = false;
    badge.textContent = p.manualOnly ? "仅人工" : (active === total ? `${total}` : `${active}/${total}`);
    badge.classList.toggle("is-muted", p.manualOnly);
    badge.title = p.manualOnly ? "纯人工模式已开启" : `${active} / ${total} 个插件已启用`;
  }
  async function loadPlugins(opts) {
    const o = opts || {};
    const p = state.plugins;
    p.loading = true;
    try {
      const data = await apiGet("/api/plugins");
      applyPluginListing(data);
      p.error = "";
    } catch (err) {
      p.error = err && err.message ? err.message : "插件清单加载失败";
      p.loaded = true;
    } finally {
      p.loading = false;
      updatePluginBadges();
      if (!o.noRender) {
        if (state.rail === "plugins") { renderChrome(); renderMain({ preserveScroll: true }); }
        else if (state.rail === "audit") renderInspector();
      }
    }
  }
  async function loadPluginConfigs() {
    try {
      const [audit, diagnosis, translate] = await Promise.all([
        apiGet("/api/audit/config").catch(() => null),
        apiGet("/api/diagnosis/config").catch(() => null),
        apiGet("/api/translate/config").catch(() => null),
      ]);
      state.plugins.configs = { audit, diagnosis, translate };
      state.plugins.configsLoaded = true;
    } catch (_e) { /* non-fatal: plugin center simply omits model status */ }
  }
  function readPluginConfig(p, kind) {
    const cfg = state.plugins.configs && state.plugins.configs[kind];
    if (!cfg) return null;
    if (kind === "audit") return { model: (cfg.profiles || []).find((x) => x.id === cfg.active_profile_id)?.model || cfg.model, ok: Boolean(cfg.has_api_key) || Boolean(cfg.mock_mode), masked: cfg.api_key_masked || "", mock: Boolean(cfg.mock_mode) };
    if (kind === "diagnosis") { const r = cfg.resolved || cfg; return { model: r.model || cfg.model, ok: Boolean(r.has_api_key) || Boolean(r.mock_mode), masked: r.api_key_masked || "", mock: Boolean(r.mock_mode) }; }
    if (kind === "translate") return { model: (cfg.profiles || []).find((x) => x.id === cfg.active_profile_id)?.model || cfg.model, ok: Boolean(cfg.has_api_key), masked: cfg.api_key_masked || "", mock: false };
    return null;
  }

  /* ------------------------------------------------------------------------
     Toast + clipboard
     ------------------------------------------------------------------------ */
  function showToast(message, actionLabel, actionFn, tone) {
    const root = $("#toastRoot");
    if (toastTimer) clearTimeout(toastTimer);
    toastAction = typeof actionFn === "function" ? actionFn : null;
    const icoName = tone === "error" ? "alert" : tone === "info" ? "info" : "check-circle";
    root.innerHTML = `<div class="toast ${tone === "error" ? "is-error" : ""}" role="status">${ic(icoName, 15, "toast-ico")}<span>${esc(message)}</span>${actionLabel ? `<button type="button" data-action="toast-action">${esc(actionLabel)}</button>` : ""}</div>`;
    toastTimer = setTimeout(() => { root.innerHTML = ""; toastAction = null; }, actionLabel ? 5200 : 3200);
  }
  async function copyText(text) {
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) { await navigator.clipboard.writeText(text); return true; }
    } catch (_e) { /* fall through */ }
    try {
      const ta = document.createElement("textarea");
      ta.value = text; ta.setAttribute("readonly", ""); ta.style.position = "fixed"; ta.style.left = "-9999px";
      document.body.appendChild(ta); ta.select();
      const ok = document.execCommand("copy"); ta.remove();
      return ok;
    } catch (_e) { return false; }
  }
  async function doCopy(text, okMsg) {
    const ok = await copyText(text);
    if (ok) showToast(okMsg || "已复制到剪贴板");
    else showToast("复制失败，请手动选择文本复制", "", null, "error");
  }

  /* ------------------------------------------------------------------------
     Phases, step metadata, filtering
     ------------------------------------------------------------------------ */
  const isWrite = (s) => Boolean(s.tool && s.tool.category === "write");
  const isTest = (s) => Boolean(s.tool && s.tool.category === "test");
  const isFinish = (s) => Boolean(s.tool && s.tool.category === "finish");
  function getPhases(run) {
    if (run._phases) return run._phases;
    const steps = run.steps;
    if (!steps.length) { run._phases = []; return run._phases; }
    let phases;
    const writeIdx = steps.findIndex(isWrite);
    const testIdx = steps.findIndex(isTest);
    const finishIdx = steps.map((s, i) => (isFinish(s) ? i : -1)).filter((i) => i >= 0).pop();
    if (writeIdx < 0 && testIdx < 0 && finishIdx === undefined) {
      phases = [{ title: "消息轮次", steps }];
    } else {
      const n = steps.length;
      const candidates = [writeIdx, testIdx, finishIdx].filter((i) => i > 0);
      const firstBoundary = Math.min(n, candidates.length ? Math.min(...candidates) : n);
      const ranges = [];
      if (firstBoundary > 0) ranges.push([0, firstBoundary, "理解与定位"]);
      let cursor = firstBoundary;
      if (cursor < n) {
        if (writeIdx >= cursor) {
          const nextTest = steps.findIndex((s, i) => i >= cursor && isTest(s));
          const endWrite = nextTest > cursor ? nextTest : finishIdx > cursor ? finishIdx : n;
          if (endWrite > cursor) { ranges.push([cursor, endWrite, "实施变更"]); cursor = endWrite; }
        }
        if (cursor < n) {
          const endVerify = finishIdx > cursor ? finishIdx : n;
          if (endVerify > cursor) { ranges.push([cursor, endVerify, testIdx >= cursor ? "验证与修正" : "过程推进"]); cursor = endVerify; }
        }
        if (cursor < n) ranges.push([cursor, n, "提交与收尾"]);
      }
      phases = ranges.filter((r) => r[1] > r[0]).map((r) => ({ title: r[2], steps: steps.slice(r[0], r[1]) }));
    }
    run._phases = phases;
    return phases;
  }
  const TOOL_KIND = {
    read: { label: "读取", icon: "file" },
    search: { label: "检索", icon: "search" },
    write: { label: "编辑", icon: "pencil" },
    execute: { label: "终端", icon: "terminal" },
    test: { label: "测试", icon: "flask" },
    web: { label: "联网", icon: "globe" },
    plan: { label: "规划", icon: "list-checks" },
    agent: { label: "协同", icon: "route" },
    finish: { label: "提交", icon: "send" },
  };
  function rawRoleOfStep(run, s) {
    const msgs = rawMessagesForStep(run, s);
    const roles = msgs.map((m) => String((m && (m.role !== undefined ? m.role : m.type)) || "")).filter(Boolean);
    const primary = roles[0] || (s.actor || "");
    return { primary, all: Array.from(new Set(roles)).join(", ") || primary };
  }
  function kindInfo(s) {
    if (s.tool) {
      const cat = s.tool.category;
      const tk = TOOL_KIND[cat] || { label: "工具", icon: "terminal" };
      let icon = tk.icon;
      const v = s.tool.verb || "";
      if (cat === "plan" && /^(?:update_focus|exit_plan_mode|enter_plan_mode|task_boundary)$/.test(v)) icon = "compass";
      if (cat === "agent" && /^(?:ask_question|send_message|notify_user)$/.test(v)) icon = "message";
      return { label: tk.label, icon, cls: cat, key: cat, full: s.tool.categoryLabel || s.tool.label || "工具调用" };
    }
    if (s.kind === "request") return { label: "任务", icon: "message", cls: "request", key: "request", full: "任务输入" };
    if (s.kind === "user") return { label: "追问", icon: "message", cls: "user", key: "user", full: "用户追问" };
    if (s.kind === "answer") return { label: "回复", icon: "message", cls: "answer", key: "answer", full: "最终回复" };
    if (s.kind === "assistant") return { label: "推理", icon: "message", cls: "assistant", key: "assistant", full: "助手回复" };
    return { label: "观察", icon: "eye", cls: "observation", key: "observation", full: "观察记录" };
  }
  function stepCategoryClass(s) { return s.tool ? s.tool.category : s.kind; }
  function stepSummaryEnabled() { return Boolean((state.plugins.slots || {}).step_summary); }
  function multiAgentPluginEnabled() {
    if (!state.plugins.loaded) return true;
    const vt = (state.plugins.slots || {}).view_tabs;
    return Array.isArray(vt) && vt.includes("multiagent");
  }
  function hfImporterEnabled() {
    if (!state.plugins.loaded) return true;
    const imps = (state.plugins.slots || {}).importers;
    return Array.isArray(imps) && imps.includes("hf");
  }
  function markdownExporterEnabled() {
    if (!state.plugins.loaded) return true;
    const exps = (state.plugins.slots || {}).exporters;
    return Array.isArray(exps) && exps.includes("markdown");
  }
  function stepSummaryOf(run, s) {
    if (!stepSummaryEnabled()) return null;
    const map = state.stepSummaries[run && run.id];
    return (map && map[s.sid]) || null;
  }
  function coreStepTitle(s) {
    if (!s) return "";
    if (s.tool) {
      if (!isEn()) return String(s.tool.label || s.tool.raw || "工具调用");
      const enMap = { read: "Read File", write: "Edit File", test: "Run Tests", execute: "Run Command", finish: "Submit" };
      return enMap[s.tool.category] || String(s.tool.raw || "Tool Call");
    }
    const zhMap = { request: "任务输入", user: "用户追问", answer: "最终回复", assistant: "助手回复" };
    const enMap = { request: "Task Prompt", user: "Follow-up", answer: "Final Response", assistant: "Assistant" };
    return (isEn() ? enMap : zhMap)[s.kind] || (isEn() ? "Observation" : "观察记录");
  }
  function stepSubOf(run, s) {
    const sum = stepSummaryOf(run, s);
    if (sum && sum.sub) return sum.sub;
    if (!s) return "";
    if (s.tool) return s.tool.target || firstLine(s.tool.inputText || "");
    return compactText(firstLine(s.summary || s.text || ""), 180);
  }
  function stepHeading(s, run) {
    const sum = stepSummaryOf(run || selectedRun(), s);
    return (sum && sum.title) || coreStepTitle(s);
  }
  function stepRowTitle(run, s) {
    const pluginTitle = stepHeading(s, run);
    if (pluginTitle) return pluginTitle;
    if (s && s.tool) return s.tool.label || s.tool.raw || L("工具调用", "Tool");
    const raw = String((s && (s.text || s.observation || s.reasoning)) || "").replace(/\r/g, "").trim();
    if (!raw) return rawRoleOfStep(run, s).primary || (s && s.kind) || "";
    const line = firstLine(raw).replace(/\s*↵$/, "").trim();
    return clip(line, 72);
  }
  function stepRowSub(run, s) {
    const pluginSub = stepSubOf(run, s);
    if (pluginSub) return pluginSub;
    if (s && s.tool) {
      if (s.tool.target) return clip(s.tool.target, 120);
      const txt = String(s.tool.inputText || "").trim();
      if (txt && !txt.startsWith("{")) return clip(firstLine(txt).replace(/\s*↵$/, ""), 120);
      if (s.tool.args && typeof s.tool.args === "object") {
        const keys = Object.keys(s.tool.args);
        if (keys.length) return clip(`${keys.slice(0, 3).join(", ")}${keys.length > 3 ? "…" : ""}`, 80);
      }
      return "";
    }
    const raw = String((s && (s.text || s.observation || "")) || "").replace(/\r/g, "").trim();
    const nl = raw.indexOf("\n");
    if (nl < 0) return "";
    const rest = raw.slice(nl + 1).replace(/\s+/g, " ").trim();
    return rest ? clip(rest, 120) : "";
  }
  async function loadStepSummaries(force) {
    if (!stepSummaryEnabled()) {
      state.stepSummaries = {};
      state.stepSummaryLang = state.lang;
      state.stepSummaryReady = true;
      return;
    }
    if (!force && state.stepSummaryReady && state.stepSummaryLang === state.lang) return;
    const runs = state.runs.map((r) => ({
      run_id: r.id,
      steps: r.steps.map((s) => ({
        sid: s.sid, kind: s.kind,
        tool: s.tool ? { category: s.tool.category, label: s.tool.label, raw: s.tool.raw, inputText: s.tool.inputText } : null,
        summary: s.summary, text: s.text,
      })),
    }));
    try {
      const data = await apiPost("/api/plugins/execute", {
        plugin_id: "step_summary", action: "summarize",
        payload: { lang: state.lang, runs },
      });
      const res = data && data.result ? data.result : null;
      state.stepSummaries = (res && res.summaries_by_run) || {};
      state.stepSummaryLang = state.lang;
      state.stepSummaryReady = true;
    } catch (_e) {
      state.stepSummaries = {};
      state.stepSummaryLang = state.lang;
      state.stepSummaryReady = true;
    }
  }
  function stepPreview(s) {
    if (s.tool) {
      if (s.tool.target) return s.tool.target;
      const fl = firstLine(s.tool.inputText || "");
      return /^\{\s*↵?$/.test(fl) ? "" : fl;
    }
    return compactText(firstLine(s.summary || s.text || ""), 180);
  }
  function stepHaystack(s) {
    return [s.sid, s.title, s.summary, s.reasoning, s.text, s.observation, s.tool && s.tool.raw, s.tool && s.tool.label, s.tool && s.tool.target, s.tool && s.tool.inputText, (s.flags || []).map((f) => `${f.id} ${f.title}`).join(" ")].join(" ").toLowerCase();
  }
  function isStepError(s) {
    return Boolean(s && s.result && (s.result.status === "error" || s.result.status === "empty"));
  }
  function stepVisible(run, s) {
    const f = state.timelineFilter || "all";
    if (f === "error" && !isStepError(s)) return false;
    if (f === "action" && !(s.tool && ["write", "test", "execute", "finish"].includes(s.tool.category))) return false;
    if (f === "dialogue" && s.tool) return false;
    if (state.bookmarksOnly && !bookmarkFor(run, s)) return false;
    const q = state.timelineSearch.trim().toLowerCase();
    if (q && !stepHaystack(s).includes(q)) return false;
    return true;
  }
  function errorStepsOf(run) {
    return ((run && run.steps) || []).filter(isStepError);
  }
  function jumpErrorStep(delta) {
    const run = selectedRun();
    if (!run) return;
    const errs = errorStepsOf(run);
    if (!errs.length) {
      showToast(L("当前轨迹没有检测到异常步骤", "No error steps detected in this trajectory"), "", null, "info");
      return;
    }
    const curIdx = errs.findIndex((s) => s.sid === state.selectedStepSid);
    let nextIdx = 0;
    if (curIdx < 0) nextIdx = delta >= 0 ? 0 : errs.length - 1;
    else nextIdx = (curIdx + (delta >= 0 ? 1 : -1) + errs.length) % errs.length;
    const target = errs[nextIdx];
    selectStep(target.sid, { scroll: true, flash: true, keepActiveFlag: Boolean(state.activeFlagId) });
    requestAnimationFrame(() => {
      const el = document.querySelector(`[data-sid="${target.sid}"]`);
      if (el && TL_SIDE) TL_SIDE.pulseElement(el);
    });
  }
  function visibleSteps(run) { return run.steps.filter((s) => stepVisible(run, s)); }
  function timelineCounts(run) {
    return {
      all: run.steps.length,
      tool: run.steps.filter((s) => s.tool).length,
      anomaly: run.steps.filter((s) => s.result && (s.result.status === "error" || s.result.status === "empty")).length,
      risk: run.steps.filter((s) => s.flags && s.flags.length).length,
    };
  }
  function evidenceFilteredItems(run) {
    let items = run.evidence.items;
    if (state.evidenceFilter === "direct") items = items.filter((e) => e.kind === "直接证据" || e.kind === "基础事实" || e.kind === "外部基准");
    if (state.evidenceFilter === "counter") items = items.filter((e) => e.kind === "反证");
    if (state.evidenceFilter === "missing") items = items.filter((e) => e.strength === "missing");
    const q = state.evidenceSearch.trim().toLowerCase();
    if (q) items = items.filter((e) => [e.eid, e.title, e.claim, e.kind, e.why, e.limit, e.hash, (e.sids || []).join(" ")].join(" ").toLowerCase().includes(q));
    return items;
  }
  function evidenceForStep(run, sid) { return run.evidence.items.filter((e) => (e.sids || []).includes(sid)); }
  function uniqueFlags(s) {
    const seen = new Set(), out = [];
    for (const f of s.flags || []) if (!seen.has(f.id)) { seen.add(f.id); out.push(f); }
    return out;
  }
  function outlierDetail(o) {
    if (!o) return "";
    const ml = { tokens: "Token", steps: "步骤数", duration_ms: "耗时", calls: "调用次数", chars: "字符数" }[o.metric] || o.metric || "指标";
    const num = (v) => { const n = Number(v); if (!Number.isFinite(n)) return "—"; return n >= 1000 ? `${(n / 1000).toFixed(n >= 10000 ? 1 : 2)}k` : String(Math.round(n * 10) / 10); };
    const ratio = Number(o.ratio);
    return `${ml} ${num(o.value)} · 高于中位数 ${num(o.median)}${Number.isFinite(ratio) ? `（${ratio}×）` : ""} · 同类样本 ${Number(o.sample_count) || 0} 个`;
  }
  function outlierTitle(o) {
    return o ? `语料级离群：同组 ${o.group || "步骤"} 中处于 ${o.label || `p${o.percentile}`}（${o.percentile} 百分位）· ${outlierDetail(o)}` : "";
  }
  function sidNo(sid) {
    const m = /^S?0*(\d+)$/.exec(String(sid || ""));
    return m ? Number(m[1]) : NaN;
  }
  function sidText(sid) {
    const n = sidNo(sid);
    return Number.isFinite(n) ? `#${n}` : `#${String(sid || "")}`;
  }
  function rawLabel(s) {
    const arr = s.rawIndices || (s.raw ? s.raw : [s.rawIndex || 0]);
    if (!arr.length) return "—";
    const first = arr[0] + 1, last = arr[arr.length - 1] + 1;
    return last !== first ? `${first}–${last}` : `${first}`;
  }

  /* ------------------------------------------------------------------------
     Chrome: sidebar visibility, topbar, crumbs
     ------------------------------------------------------------------------ */
  function renderChrome() {
    const app = $("#app");
    app.dataset.rail = state.rail;
    app.classList.toggle("is-sidebar-hidden", !state.sidebarVisible);
    const sidebar = $("#sidebar");
    if (sidebar) {
      sidebar.inert = !state.sidebarVisible;
      sidebar.setAttribute("aria-hidden", String(!state.sidebarVisible));
    }
    const topSidebarBtn = $("#topbarSidebarBtn");
    if (topSidebarBtn) topSidebarBtn.hidden = state.sidebarVisible;

    $$(".nav-item[data-rail]").forEach((b) => {
      const active = b.dataset.rail === state.rail;
      b.classList.toggle("is-active", active);
      if (active) b.setAttribute("aria-current", "page"); else b.removeAttribute("aria-current");
    });

    const showInspector = state.rail === "audit" && state.inspectorVisible;
    if (TL_SHELL && typeof TL_SHELL.applyInspectorMax === "function") {
      TL_SHELL.applyInspectorMax($("#inspectorPane"), showInspector && state.inspectorMaximized);
    }
    if (TL_PERF && typeof TL_PERF.syncShellVars === "function") {
      const saved = TL_STORE && TL_STORE.loadPaneWidths ? TL_STORE.loadPaneWidths() : { sidebar: 256, inspector: 348 };
      if (app) {
        app.style.setProperty("--side-w", state.sidebarVisible ? `${saved.sidebar}px` : "0px");
        app.style.setProperty("--insp-w", showInspector ? `${saved.inspector}px` : "0px");
      }
    }
    const insp = $("#inspectorPane");
    if (insp) insp.hidden = !showInspector;
    const inspResizer = $("#inspectorResizer");
    if (inspResizer) inspResizer.hidden = !showInspector || state.inspectorMaximized;
    const backdrop = $("#inspectorBackdrop");
    if (backdrop) backdrop.hidden = !(showInspector && window.innerWidth <= 1180);
    $$("#inspectorToggleBtn, .sheet-insp-toggle").forEach((inspBtn) => {
      inspBtn.hidden = state.rail !== "audit";
      inspBtn.classList.toggle("is-on", showInspector);
      inspBtn.setAttribute("aria-pressed", String(showInspector));
    });
    $$(".sheet-sidebar-expand").forEach((btn) => { btn.hidden = state.sidebarVisible; });

    const pri = $("#topPrimaryBtn");
    if (pri) {
      const isPlugins = state.rail === "plugins";
      pri.dataset.action = isPlugins ? "top-primary" : "open-import";
      pri.hidden = !isPlugins;
      pri.classList.remove("is-report");
      const lbl = $("#topPrimaryLabel");
      if (lbl) lbl.textContent = isPlugins ? L("添加插件", "Add Plugin") : L("导入轨迹", "Import");
      const oldIco = pri.querySelector(".ico"); if (oldIco) oldIco.outerHTML = ic("plus", 14);
    }
    if (TL_SHELL && TL_SHELL.history && typeof TL_SHELL.history.sync === "function") {
      TL_SHELL.history.sync();
    }
    updatePluginBadges();
  }
  /* ------------------------------------------------------------------------
     Queue sidebar
     ------------------------------------------------------------------------ */
  function queueHasAdv() {
    const f = state.advFilters;
    return f.dataset !== "all" || (f.sort && !["default", "risk_desc", "risk_asc"].includes(f.sort));
  }
  function queueFiltered() {
    const q = String(state.queueSearch || "").trim().toLowerCase();
    if (!q) return state.runs.slice();
    return state.runs.filter((r) => {
      const hay = [runLabel(r), r.id, r.repoLabel, r.model, r.datasetLabel, r.agent, r.source].filter(Boolean).join(" ").toLowerCase();
      return hay.includes(q);
    });
  }
  function renderQueueTabs() {
    const filtered = queueFiltered();
    const t = $("#queueTotal");
    if (t) {
      t.textContent = state.queueSearch.trim()
        ? `${filtered.length}/${state.runs.length}`
        : (isEn() ? `${state.runs.length}` : `${state.runs.length} 条`);
    }
    const btn = document.getElementById("queueCollapseAllBtn");
    if (btn) {
      const tree = buildQueueTree(filtered);
      const groups = tree.entries.filter((e) => e.type === "group").map((e) => e.group);
      const allCollapsed = groups.length > 0 && groups.every((g) => Boolean(queueGroupCollapsed[g.key]));
      const label = allCollapsed ? L("全部展开", "Expand all") : L("全部收起", "Collapse all");
      btn.innerHTML = `${iconSvg(allCollapsed ? "expand-all" : "collapse-all", 12)}<span class="qca-label">${label}</span>`;
      btn.title = label;
      btn.setAttribute("aria-label", label);
      btn.disabled = groups.length === 0;
    }
  }
  function persistQueueTreePrefs() {
    try { localStorage.setItem("trajlens.queueCollapsed.v1", JSON.stringify(queueGroupCollapsed)); } catch (_e) { /* ignore */ }
  }
  function toggleAllQueueGroups() {
    const tree = buildQueueTree(state.runs);
    const groups = tree.entries.filter((e) => e.type === "group").map((e) => e.group);
    if (!groups.length) return;
    const allCollapsed = groups.every((g) => Boolean(queueGroupCollapsed[g.key]));
    groups.forEach((g) => { queueGroupCollapsed[g.key] = !allCollapsed; });
    persistQueueTreePrefs();
    renderQueue();
  }
  function toggleQueueGroup(key, restoreFocus) {
    if (!key) return;
    queueGroupCollapsed[key] = !queueGroupCollapsed[key];
    persistQueueTreePrefs();
    renderQueueList();
    if (restoreFocus) {
      const hdr = document.querySelector(`#queueList [data-gkey="${CSS.escape(key)}"]`);
      if (hdr) hdr.focus({ preventScroll: true });
    }
  }
  function buildQueueTree(runs) {
    const originMap = new Map(runs.map((r) => [r.id, queueRunOrigin(r)]));
    const counts = {};
    originMap.forEach((o) => { counts[o.groupKey] = (counts[o.groupKey] || 0) + 1; });
    const groupsByKey = new Map();
    const entries = [];
    for (const r of runs) {
      const o = originMap.get(r.id);
      const cnt = counts[o.groupKey] || 1;
      if (cnt > 1) {
        let g = groupsByKey.get(o.groupKey);
        if (!g) { g = { key: o.groupKey, label: o.label, items: [] }; groupsByKey.set(o.groupKey, g); entries.push({ type: "group", group: g }); }
        g.items.push(r);
      } else {
        entries.push({ type: "run", run: r, origin: o });
      }
    }
    return { entries, originMap, counts };
  }
  function ensureGroupOpenForRun(runId) {
    const tree = buildQueueTree(state.runs);
    for (const en of tree.entries) {
      if (en.type === "group" && en.group.items.some((r) => r.id === runId) && queueGroupCollapsed[en.group.key]) {
        queueGroupCollapsed[en.group.key] = false;
        persistQueueTreePrefs();
        return true;
      }
    }
    return false;
  }
  function highlightPlain(text, q) {
    const s = String(text == null ? "" : text), needle = String(q || "").trim();
    if (!needle) return esc(s);
    const at = s.toLowerCase().indexOf(needle.toLowerCase());
    if (at < 0) return esc(s);
    return `${esc(s.slice(0, at))}<mark>${esc(s.slice(at, at + needle.length))}</mark>${esc(s.slice(at + needle.length))}`;
  }
  function queueRunOrigin(run) {
    const d = run.detail || {};
    const meta = d.metadata && typeof d.metadata === "object" ? d.metadata : {};
    const info = d.info && typeof d.info === "object" ? d.info : {};
    const generic = new Set(["", "paste:import", "paste:json", "paste:jsonl", "local:import", "imported"]);
    let label = String(meta.dataset_source || meta.dataset || info.dataset || run.datasetRaw || "").replace(/^hf-api:/i, "").trim();
    if (generic.has(label)) label = "";
    const src = String(run.source || d.source || "").trim();
    let groupKey = label;
    if (!groupKey && src && !generic.has(src)) groupKey = src;
    if (!groupKey) groupKey = `__single__:${run.id}`;
    const friendly = label || (src === "paste:import" || src === "paste:json" || src === "paste:jsonl" ? L("粘贴文本导入", "Pasted text") : src) || L("本地导入", "Local import");
    return { label: friendly, groupKey };
  }
  function renderQueueList() {
    const allRuns = state.runs;
    const qStr = String(state.queueSearch || "").trim();
    const runs = queueFiltered();
    const el = $("#queueList");
    if (!el) return;
    if (!allRuns.length) {
      el.setAttribute("role", "tree");
      el.innerHTML = `<div class="queue-empty"><strong>${L("工作区暂无轨迹", "No trajectories yet")}</strong><p>${L("点击上方「导入」添加轨迹文件或粘贴 JSON。", "Use Import above to add a trajectory file or paste JSON.")}</p></div>`;
      return;
    }
    if (!runs.length) {
      el.setAttribute("role", "tree");
      el.innerHTML = `<div class="queue-empty"><strong>${L("无匹配轨迹", "No matching traces")}</strong><p>${L(`未找到包含 “${esc(qStr)}” 的轨迹`, `Nothing matches "${esc(qStr)}"`)}</p><button class="btn btn-outline btn-sm" type="button" data-action="clear-queue-search">${L("清除筛选", "Clear filter")}</button></div>`;
      return;
    }
    el.setAttribute("role", "tree");
    el.setAttribute("aria-label", L("按来源分组的轨迹列表", "Trajectory list grouped by source"));
    const pinnedSet = new Set(Array.isArray(state.pinnedRuns) ? state.pinnedRuns : []);
    const tree = buildQueueTree(runs);
    const leafHtml = (run, level, isChild, o, cnt, inPinned) => {
      const selected = run.id === state.selectedRunId;
      const pinned = pinnedSet.has(run.id);
      const label = runLabel(run);
      const stepCount = (run.steps || []).length;
      const originTip = o ? (cnt > 1
        ? L(`来自数据集/同来源：${o.label}（列表内共 ${cnt} 条）`, `From dataset/source: ${o.label} (${cnt} in list)`)
        : L(`单条独立轨迹 · 来源：${o.label}`, `Single standalone trajectory · Source: ${o.label}`)) : "";
      const tip = `${label}\n${L("轨迹 ID", "Trajectory ID")}：${run.id}${originTip ? `\n${originTip}` : ""}`;
      const maTagHtml = multiAgentPluginEnabled() && run.multiAgent && run.multiAgent.isMultiAgent
        ? `<span class="qi-ma-tag mono" title="${attr(L(`多智能体轨迹 · ${run.multiAgent.agentCount} 个智能体`, `Multi-agent trajectory · ${run.multiAgent.agentCount} agents`))}">${run.multiAgent.agentCount}A</span>`
        : "";
      return `<div class="queue-item ${isChild ? "is-child" : ""} ${selected ? "is-selected" : ""} ${pinned ? "is-pinned" : ""}" role="treeitem" aria-level="${level}" aria-selected="${selected}" tabindex="${selected ? "0" : "-1"}" data-action="select-run" data-run-id="${attr(run.id)}" ${inPinned ? 'data-in-pinned="true"' : ""} title="${attr(tip)}">
        <span class="qi-top">
          <span class="qi-tw-spacer" aria-hidden="true"></span>
          <span class="qi-child-ico" aria-hidden="true">${iconSvg("file", 11)}</span>
          <span class="qi-title qi-raw-id" title="${attr(tip)}">${qStr ? highlightPlain(label, qStr) : esc(label)}</span>
          <span class="qi-end-meta">${maTagHtml}<span class="qi-step-cnt mono">${stepCount}</span></span>
          <span class="qi-hover-tools">
            <button class="qi-tool-btn qi-pin-btn ${pinned ? "is-on" : ""}" type="button" data-action="toggle-pin-run" data-run-id="${attr(run.id)}" title="${pinned ? L("取消置顶", "Unpin") : L("置顶轨迹", "Pin trajectory")}" aria-label="${pinned ? L("取消置顶", "Unpin") : L("置顶", "Pin")}">${pinned ? "★" : "☆"}</button>
            <button class="qi-tool-btn qi-more-btn" type="button" data-action="open-run-menu" data-run-id="${attr(run.id)}" title="${L("更多操作", "More actions")}" aria-label="${L("更多操作", "More actions")}">⋯</button>
          </span>
        </span>
      </div>`;
    };
    const pinnedRuns = runs.filter((r) => pinnedSet.has(r.id));
    const pinnedHtml = pinnedRuns.length
      ? `<div class="q-pinned-section"><div class="q-pinned-head"><span>${L("已置顶", "Pinned")}</span><span class="mono">${pinnedRuns.length}</span></div>${pinnedRuns.map((r) => leafHtml(r, 1, false, tree.originMap.get(r.id), 1, true)).join("")}</div>`
      : "";
    el.innerHTML = `<div class="k-sidebar-glide" aria-hidden="true"></div>` + pinnedHtml + tree.entries.map((en) => {
      if (en.type !== "group") return leafHtml(en.run, 1, false, en.origin, 1, false);
      const g = en.group;
      const open = qStr ? true : !queueGroupCollapsed[g.key];
      const hasSelInside = !open && g.items.some((r) => r.id === state.selectedRunId);
      const hdrTip = `${g.label} · ${L(`共 ${g.items.length} 条同来源轨迹`, `${g.items.length} trajectories from this source`)}${hasSelInside ? L("（当前选中轨迹在此组内）", " (current selection inside)") : ""}`;
      const dotTitle = L("当前选中轨迹在此分组内", "Selected trajectory is inside this group");
      return `<div class="q-tree-group">
        <div class="q-tree-group-h ${hasSelInside ? "has-sel" : ""}" role="treeitem" aria-level="1" aria-expanded="${open}" tabindex="0" data-action="toggle-queue-group" data-gkey="${attr(g.key)}" title="${attr(hdrTip)}">
          <span class="qgh-chev">${iconSvg("chev-r", 11)}</span><span class="qgh-ico">${iconSvg("layers", 12)}</span><span class="qgh-title">${esc(g.label)}</span>${hasSelInside ? `<span class="qgh-sel-dot" title="${attr(dotTitle)}"></span>` : ""}<span class="qgh-count mono">${g.items.length}</span>
        </div>
        <div class="q-tree-sub" role="group" ${open ? "" : "hidden"}>${g.items.map((r) => leafHtml(r, 2, true, tree.originMap.get(r.id), g.items.length, false)).join("")}</div>
      </div>`;
    }).join("");
    if (TL_SHELL) TL_SHELL.updateFadeFor(el);
  }
  function renderQueueFilterChips() {
    const wrap = $("#queueFilterChips");
    if (wrap) { wrap.hidden = true; wrap.innerHTML = ""; }
  }
  function renderQueue() {
    renderQueueTabs();
    renderQueueList();
    renderQueueFilterChips();
  }
  let queueFtsTimer = null;
  function scheduleQueueFts() { renderQueueList(); }
  function setQueueSearchMode(mode) { state.queueSearchMode = "title"; persist(); }
  function fillDatasetFilter() {
    const sel = $("#filterDataset");
    if (!sel) return;
    const cur = state.advFilters.dataset;
    const sets = [...new Set(state.runs.map((r) => r.datasetLabel))];
    sel.innerHTML = `<option value="all">全部数据集</option>${sets.map((s) => `<option value="${attr(s)}">${esc(s)}</option>`).join("")}`;
    sel.value = sets.includes(cur) ? cur : "all";
  }
  function syncFilterControls() {
    const f = state.advFilters;
    if ($("#filterRisk")) $("#filterRisk").value = f.risk;
    if ($("#filterOutcome")) $("#filterOutcome").value = f.outcome;
    if ($("#filterDataset")) $("#filterDataset").value = f.dataset;
    if ($("#filterSort")) $("#filterSort").value = f.sort;
  }

  /* ------------------------------------------------------------------------
     Main render dispatcher
     ------------------------------------------------------------------------ */
  function renderAll(animate) {
    renderChrome(); renderQueue(); fillDatasetFilter(); syncFilterControls();
    renderMain({ animate: Boolean(animate) });
    renderInspector();
  }
  function syncOverviewScrollAfterRender(runId) {
    if (overviewScrollRunId !== runId) {
      overviewScrollRunId = runId;
      overviewScrollLeft = 0;
      wfScrollLeft = 0;
    }
    const chart = document.querySelector("#timelineOverview .to-bar-chart");
    if (chart) {
      const maxLeft = Math.max(0, chart.scrollWidth - chart.clientWidth);
      const selBar = chart.querySelector(".to-bar.is-selected");
      if (selBar) {
        const cb = selBar.getBoundingClientRect(), cc = chart.getBoundingClientRect();
        if (cb.left < cc.left + 2 || cb.right > cc.right - 2) {
          chart.scrollLeft = Math.max(0, Math.min(maxLeft, overviewScrollLeft + (cb.left - cc.left) - (chart.clientWidth - cb.width) / 2));
          overviewScrollLeft = chart.scrollLeft;
        } else {
          chart.scrollLeft = Math.min(maxLeft, overviewScrollLeft);
        }
      } else {
        chart.scrollLeft = Math.min(maxLeft, overviewScrollLeft);
      }
    }
    const wf = document.querySelector("#timelineOverview .ma-chapters.is-waveform, .ma-chapters.is-waveform");
    if (wf && wf.scrollWidth > wf.clientWidth + 1) {
      const maxWf = Math.max(0, wf.scrollWidth - wf.clientWidth);
      wf.scrollLeft = Math.min(maxWf, wfScrollLeft);
      const curBar = wf.querySelector(".ma-wf-bar.is-current");
      if (curBar) {
        const isPlaying = Boolean(state.threadPlayback.playing || state.multiAgent.playing);
        const cb = curBar.getBoundingClientRect(), cc = wf.getBoundingClientRect();
        if (isPlaying || cb.left < cc.left + 2 || cb.right > cc.right - 2) {
          wf.scrollLeft = Math.max(0, Math.min(maxWf, wf.scrollLeft + (cb.left - cc.left) - (wf.clientWidth - cb.width) / 2));
        }
      }
      wfScrollLeft = wf.scrollLeft;
    }
  }
  function renderMain(opts) {
    const o = opts || {};
    const run = selectedRun();
    if (!run && state.rail !== "plugins" && state.rail !== "explore") return;
    const scrolls = {};
    if (o.preserveScroll) {
      for (const id of ["timelineScroll", "reportScroll", "evidenceDetailPane", "evidenceList", "exResultsScroll", "pluginsScroll"]) {
        const el = document.getElementById(id); if (el) scrolls[id] = el.scrollTop;
      }
    }
    let html = "";
    if (state.rail === "audit") html = renderAuditView(run, o);
    else if (state.rail === "evidence") html = renderEvidenceView(run);
    else if (state.rail === "report") html = renderReportView(run);
    else if (state.rail === "plugins") html = renderPluginsView(o);
    else if (state.rail === "explore") html = renderExplorerView(o);
    $("#viewRoot").innerHTML = html;
    for (const [id, top] of Object.entries(scrolls)) { const el = document.getElementById(id); if (el) el.scrollTop = top; }
    if (state.rail === "audit") {
      syncOverviewScrollAfterRender(run ? run.id : null);
      if (TL_READ && run) {
        const outlineItems = (run.steps || []).map((s) => {
          const heading = stepHeading(s, run);
          const fallback = s.tool
            ? (s.tool.inputText ? firstLine(s.tool.inputText) : s.tool.raw)
            : (firstLine(s.text || s.observation || "") || (s.kind === "request" || s.kind === "user" ? L("用户消息", "User") : L("助手消息", "Assistant")));
          const full = clip(heading || fallback, 44);
          return {
            sid: s.sid,
            sidLabel: sidText(s.sid),
            kind: (s.kind === "request" || s.kind === "user") ? "human" : (s.tool ? "tool" : "ai"),
            isError: isStepError(s),
            selected: s.sid === state.selectedStepSid,
            bookmarked: Boolean(bookmarkFor(run, s)),
            label: `${sidText(s.sid)} · ${full}`,
            shortLabel: full,
          };
        });
        TL_READ.syncAfterRender({ runId: run.id, view: state.ledgerView, outlineItems });
        if (!o.scrollStep && !o.preserveScroll) TL_READ.restoreScroll(run.id, state.ledgerView);
      }
    }
    if (state.rail === "audit" && o.scrollStep) scrollToStep(o.scrollStep, Boolean(o.flash));
  }

  /* ------------------------------------------------------------------------
     Audit view — run header + assessment
     ------------------------------------------------------------------------ */
  function renderAuditView(run, opts) {
    const isMaRun = multiAgentPluginEnabled() && Boolean(run.multiAgent && run.multiAgent.isMultiAgent);
    if (state.ledgerView === "multiagent" && !isMaRun) {
      state.ledgerView = state.lastReadView || "thread";
    }
    if (state.ledgerView === "multiagent") {
      const ma = state.multiAgent;
      if (ma.runId !== run.id) {
        stopMaPlayback();
        ma.runId = run.id;
        ma.playhead = Math.max(0, (run.steps || []).length - 1);
        ma.agentFilter = "all";
        ma.edgeFilter = "";
      }
      const maHtml = window.TrajLensMultiAgent
        ? window.TrajLensMultiAgent.renderView({
            run,
            maState: ma,
            isDark: state.theme === "dark",
            isEn: isEn(),
            esc, attr, L, iconSvg, clip,
          })
        : "";
      return `<section class="audit-view is-multiagent ${opts && opts.animate ? "view-enter" : ""}">
        ${renderRunHeader(run)}
        <div class="audit-body is-multiagent">${maHtml}</div>
      </section>`;
    }
    stopMaPlayback();
    if (state.ledgerView !== "thread") stopThreadPlayback();
    return `<section class="audit-view ${opts && opts.animate ? "view-enter" : ""}">
      ${renderRunHeader(run)}
      <div class="audit-body">
        ${renderOverview(run)}
        <div class="timeline-scroll-wrap"><div class="timeline-scroll" id="timelineScroll"><div id="timelineList" class="timeline-list">${renderTimelineList(run)}</div></div></div>
      </div>
    </section>`;
  }
  function collapsedDockHtml() {
    if (state.sidebarVisible) return "";
    const canBack = TL_SHELL && TL_SHELL.history && TL_SHELL.history.canBack();
    const canFwd = TL_SHELL && TL_SHELL.history && TL_SHELL.history.canForward();
    return `<div class="sheet-collapsed-dock">
      <button class="icon-btn xs sheet-sidebar-expand" type="button" data-action="toggle-sidebar" title="${L("展开侧栏 ([)", "Expand sidebar ([)")}" aria-label="${L("展开侧栏", "Expand sidebar")}">${iconSvg("panel-left", 15)}</button>
      <div class="k-nav-history" role="group" aria-label="${L("浏览历史", "History")}">
        <button class="icon-btn xs" type="button" data-action="nav-back" title="${L("后退 (Alt+←)", "Back (Alt+←)")}" aria-label="${L("后退", "Back")}" ${canBack ? "" : "disabled"}>${iconSvg("chev-l", 13)}</button>
        <button class="icon-btn xs" type="button" data-action="nav-forward" title="${L("前进 (Alt+→)", "Forward (Alt+→)")}" aria-label="${L("前进", "Forward")}" ${canFwd ? "" : "disabled"}>${iconSvg("chev-r", 13)}</button>
      </div>
      <button class="icon-btn xs" type="button" data-action="open-palette" title="${L("检索 (Ctrl K)", "Search (Ctrl K)")}" aria-label="${L("检索", "Search")}">${iconSvg("search", 14)}</button>
    </div>`;
  }
  function renderRunHeader(run) {
    const info = run.info || {};
    const meta = run.meta || {};
    const metaParts = [info.repo || meta.repo || "", info.model || ""].filter(Boolean);
    const src = run.source || "";
    const label = runLabel(run);
    const isRaw = state.ledgerView === "raw";
    const isThread = state.ledgerView === "thread";
    const isMa = state.ledgerView === "multiagent";
    const maCount = multiAgentPluginEnabled() && run.multiAgent && run.multiAgent.isMultiAgent ? run.multiAgent.agentCount : 0;
    const showInsp = state.rail === "audit" && state.inspectorVisible;
    const idTip = `${label}\n${L("轨迹 ID", "Trajectory ID")}：${run.id}${src ? `\n${L("来源", "Source")}：${src}` : ""}`;
    return `<header class="run-head is-unified">
      <div class="sheet-head-left">
        ${collapsedDockHtml()}
        <div class="sheet-title-wrap">
          <h1 class="run-title" title="${attr(idTip)}">${esc(label)}</h1>
          <div class="run-meta-pills">
            ${metaParts.map((p) => `<span class="run-meta-pill" title="${attr(p)}">${esc(p)}</span>`).join("")}
            <span class="run-meta-pill mono is-count">${run.rawStepCount} ${L("条消息", "msgs")}</span>
            ${maCount ? `<button class="run-agent-pill" type="button" data-action="ledger-view" data-view="multiagent" title="${L("打开多智能体交互回放视图", "Open multi-agent replay view")}">${maCount} ${L("个智能体", "agents")}</button>` : ""}
          </div>
        </div>
      </div>
      <div class="sheet-head-right">
        <div class="ledger-view-switch" role="tablist" aria-label="${L("轨迹阅读视图", "Trajectory view")}">
          <button class="${isThread ? "is-active" : ""}" type="button" role="tab" aria-selected="${isThread}" data-action="ledger-view" data-view="thread">${L("对话", "Thread")}</button>
          <button class="${!isRaw && !isThread && !isMa ? "is-active" : ""}" type="button" role="tab" aria-selected="${!isRaw && !isThread && !isMa}" data-action="ledger-view" data-view="ledger">${L("步骤", "Steps")}</button>
          ${maCount ? `<button class="${isMa ? "is-active" : ""}" type="button" role="tab" aria-selected="${isMa}" data-action="ledger-view" data-view="multiagent">${L("多智能体", "Multi-Agent")}</button>` : ""}
          <button class="${isRaw ? "is-active" : ""}" type="button" role="tab" aria-selected="${isRaw}" data-action="ledger-view" data-view="raw">Raw</button>
        </div>
        <button class="icon-btn xs sheet-tool-btn ${state.minimapOpen ? "is-on" : ""}" type="button" data-action="toggle-minimap" title="${L("显示/隐藏步骤概览条", "Toggle activity scrubber")}" aria-pressed="${Boolean(state.minimapOpen)}">${iconSvg("layers", 14)}</button>
        <button id="inspectorToggleBtn" class="sheet-act-btn sheet-insp-toggle ${showInsp ? "is-on" : ""}" type="button" data-action="toggle-inspector" title="${L("切换分析面板 (I)", "Toggle inspector panel (I)")}" aria-pressed="${showInsp}">${iconSvg("panel-right", 14)}<span>${L("面板", "Panel")}</span></button>
      </div>
    </header>`;
  }

  /* ------------------------------------------------------------------------
     Audit view — timeline overview, toolbar, ledger
     ------------------------------------------------------------------------ */
  function stepBarChars(s) {
    return String(s.text || "").length + String(s.observation || "").length + (s.tool && s.tool.inputText ? s.tool.inputText.length : 0);
  }
  function buildWaveformBars(run, playhead, opts) {
    const steps = run && Array.isArray(run.steps) ? run.steps : [];
    if (!steps.length) return [];
    const o = opts || {};
    const stepIntensity = steps.map((s) => Math.log1p(Math.max(8, stepBarChars(s))));
    const minI = Math.min(...stepIntensity);
    const maxI = Math.max(...stepIntensity, minI + 0.01);
    const norm = (v) => 0.28 + 0.72 * ((v - minI) / (maxI - minI));
    const stepTone = (s) => {
      if (o.behMap && o.behMap[s.sid] === "high") return "high";
      if (Boolean(bookmarkFor(run, s)) || (s.tool && ["write", "test", "finish"].includes(s.tool.category)) || s.channel === "handoff" || (o.behMap && o.behMap[s.sid] === "medium")) return "medium";
      return "normal";
    };
    // Strictly 1 bar = 1 trajectory step (no sub-bar splitting or bucketing).
    return steps.map((s, si) => {
      const chars = stepBarChars(s);
      const label = s.tool ? s.tool.raw : (s.agentName || s.kind || "msg");
      const title = `#${si + 1} · ${label} · ${T.formatChars(chars)} ${L("字符", "chars")}`;
      return {
        barIdx: si,
        stepIndex: si,
        heightPct: Math.max(20, Math.min(100, Math.round(norm(stepIntensity[si]) * 100))),
        tone: stepTone(s),
        title,
        played: si <= playhead,
        isCurrent: si === playhead,
        nearOffset: Math.abs(si - playhead),
      };
    });
  }

  function renderOverview(run) {
    if (!state.minimapOpen) return `<div id="timelineOverview" hidden></div>`;
    const steps = run.steps || [];
    if (state.ledgerView === "thread" && steps.length) {
      const maxIdx = Math.max(0, steps.length - 1);
      const playhead = ensureThreadPlayhead(run);
      const tp = state.threadPlayback;
      const playing = Boolean(tp.playing);
      const speed = tp.speed || 1;
      const wfBars = buildWaveformBars(run, playhead);
      const chaptersHtml = wfBars.map((b) => {
        const nearCls = b.nearOffset <= 3 ? `is-near-${b.nearOffset}` : "";
        const delay = ((b.barIdx % 5) * 0.08).toFixed(2);
        return `<button class="ma-chap-seg ma-wf-bar tone-${b.tone} ${b.played ? "is-played" : ""} ${b.isCurrent ? "is-current" : ""} ${nearCls}" type="button" data-action="th-chapter" data-step="${b.stepIndex}" data-tip="${attr(b.title)}" style="--wf-h:${b.heightPct}%;--wf-d:${delay}s" title="${attr(b.title)}" aria-label="${attr(b.title)}"><span class="ma-wf-fill"></span></button>`;
      }).join("");
      return `<div class="timeline-overview th-player-bar" id="timelineOverview" aria-label="${L("对话回放时间轴", "Conversation replay scrubber")}">
        <div class="ma-transport">
          <button class="ma-tr-btn" type="button" data-action="th-prev" title="${L("上一步", "Previous step")}" aria-label="${L("上一步", "Previous step")}">${iconSvg("chev-l", 14)}</button>
          <button class="ma-play-btn ${playing ? "is-playing" : ""}" type="button" data-action="th-play" title="${playing ? L("暂停回放", "Pause") : L("自动回放", "Play")}" aria-label="${playing ? L("暂停", "Pause") : L("播放", "Play")}">${iconSvg(playing ? "close" : "play", 13)}</button>
          <button class="ma-tr-btn" type="button" data-action="th-next" title="${L("下一步", "Next step")}" aria-label="${L("下一步", "Next step")}">${iconSvg("chev-r", 14)}</button>
          <button class="ma-speed-btn mono" type="button" data-action="th-speed" title="${L("切换回放速度", "Playback speed")}">${speed}×</button>
        </div>
        <div class="ma-scrubber-wrap">
          <div class="ma-chapters is-waveform ${playing ? "is-playing" : ""}" role="group" aria-label="${L("分段章节时间轴", "Segmented chapter timeline")}" data-wf-target="thread" data-max-step="${maxIdx}">${chaptersHtml}</div>
          <input class="ma-range" type="range" min="0" max="${maxIdx}" value="${playhead}" data-action="th-scrub" aria-label="${L("回放进度", "Playback position")}" />
        </div>
        ${playhead < maxIdx ? `<div class="ma-player-meta mono"><button class="ma-end-btn" type="button" data-action="th-chapter" data-step="${maxIdx}">${L("全部", "End")}</button></div>` : ""}
        <div class="to-tip" id="toTip" hidden></div>
      </div>`;
    }
    return `<div id="timelineOverview" hidden></div>`;
  }
  function renderTimelineTabs(run) {
    const steps = run.steps || [];
    const errCount = errorStepsOf(run).length;
    const actionCount = steps.filter((s) => s.tool && ["write", "test", "execute", "finish"].includes(s.tool.category)).length;
    const dialogueCount = steps.filter((s) => !s.tool).length;
    const bmCount = bookmarkCount(run);
    const cur = state.timelineFilter || "all";
    const pill = (id, label, count, extraCls = "") => `<button class="k-fpill ${extraCls} ${cur === id ? "is-active" : ""}" type="button" role="tab" aria-selected="${cur === id}" data-action="timeline-filter" data-filter="${id}"><span>${label}</span>${count !== null ? `<b>${count}</b>` : ""}</button>`;
    return `<div class="k-filter-pills" id="timelineTabs" role="tablist" aria-label="${L("步骤筛选", "Step filters")}">
      ${pill("all", L("全部", "All"), steps.length)}
      ${errCount ? pill("error", L("异常", "Errors"), errCount, "is-err") : ""}
      ${actionCount ? pill("action", L("编辑与测试", "Edits & Tests"), actionCount) : ""}
      ${dialogueCount ? pill("dialogue", L("对话", "Dialogue"), dialogueCount) : ""}
      ${bmCount || state.bookmarksOnly ? `<button class="k-fpill is-bm ${state.bookmarksOnly ? "is-active" : ""}" type="button" role="tab" aria-selected="${state.bookmarksOnly}" data-action="toggle-bookmarks-only" title="${L("只看书签步骤", "Show bookmarked steps only")}">${iconSvg("bookmark", 11)}<span>${L("书签", "Bookmarks")}</span><b>${bmCount}</b></button>` : ""}
    </div>`;
  }
  function countLabel(run) {
    const vis = visibleSteps(run).length, total = run.steps.length;
    if (vis === total && (state.timelineFilter || "all") === "all" && !state.timelineSearch.trim() && !state.bookmarksOnly) return "";
    return L(`<b>${vis}</b>/${total}`, `<b>${vis}</b>/${total}`);
  }
  function threadToolGroupsInfo(run) {
    if (!run || state.ledgerView !== "thread") return { keys: [], allCollapsed: false };
    const vis = visibleSteps(run);
    const blocks = groupThreadBlocks(run, vis).filter((b) => b.type === "tools" && b.steps.length > 1);
    const keys = blocks.map((b) => b.key);
    const allCollapsed = keys.length > 0 && keys.every((k) => Boolean(state.collapsedToolGroups[k]));
    return { keys, allCollapsed };
  }
  function renderTimelineToolbar(run) {
    const active = (state.timelineFilter || "all") !== "all" || Boolean(state.timelineSearch.trim()) || state.bookmarksOnly;
    const errs = errorStepsOf(run);
    const curErrIdx = errs.findIndex((s) => s.sid === state.selectedStepSid);
    const errText = curErrIdx >= 0 ? `${curErrIdx + 1}/${errs.length}` : `${errs.length}`;
    const tgInfo = threadToolGroupsInfo(run);
    if (state.ledgerView === "thread") {
      return `<div class="timeline-bar is-slim is-eim-head">
        <span class="th-pane-title">${iconSvg("message", 14)}<span>${L("对话", "Conversation")}</span></span>
        <span class="bar-count" id="timelineCount">${countLabel(run)}</span>
        <button class="text-btn" id="timelineClearBtn" type="button" data-action="clear-timeline-filters" ${active ? "" : "hidden"}>${L("重置", "Reset")}</button>
        <span class="bar-spacer"></span>
        ${renderTimelineTabs(run)}
        ${errs.length ? `<div class="k-err-stepper" role="group" aria-label="${L("异常跳转", "Error navigation")}">
          <button class="k-err-step-btn" type="button" data-action="jump-err-prev" title="${L("上一个异常 (Shift+E)", "Previous error (Shift+E)")}" aria-label="${L("上一个异常", "Previous error")}">▲</button>
          <button class="k-err-step-lbl" type="button" data-action="jump-err-next" title="${L("跳至下一个异常 (E)", "Jump to next error (E)")}">${L("异常", "Err")} <span class="mono">${errText}</span></button>
          <button class="k-err-step-btn" type="button" data-action="jump-err-next" title="${L("下一个异常 (E)", "Next error (E)")}" aria-label="${L("下一个异常", "Next error")}">▼</button>
        </div>` : ""}
        ${tgInfo.keys.length ? `<button class="k-tg-toggle-all" type="button" data-action="toggle-all-tool-groups" title="${tgInfo.allCollapsed ? L("展开全部工具组", "Expand all tool groups") : L("收起全部工具组", "Collapse all tool groups")}">${tgInfo.allCollapsed ? L("展开工具", "Expand tools") : L("收起工具", "Collapse tools")}</button>` : ""}
        <label class="inline-search" for="timelineSearchInput">
          ${iconSvg("search", 12)}
          <input id="timelineSearchInput" type="text" placeholder="${L("筛选步骤", "Filter steps")}" value="${attr(state.timelineSearch)}" autocomplete="off" spellcheck="false" aria-label="${L("筛选当前轨迹步骤", "Filter steps in current trajectory")}" title="${L("就地筛选当前轨迹的步骤列表", "Filter the step list of the current trajectory in place")}" />
          <button class="search-clear" id="timelineSearchClear" type="button" data-action="clear-timeline-search" aria-label="${L("清除搜索", "Clear search")}" ${state.timelineSearch ? "" : "hidden"}>${iconSvg("close", 11)}</button>
          <kbd id="timelineSearchKbd" title="${L("快捷键 /：聚焦筛选框", "Shortcut /: focus filter")}" ${state.timelineSearch ? "hidden" : ""}>/</kbd>
        </label>
      </div>`;
    }
    return `<div class="timeline-bar is-slim">
      ${renderTimelineTabs(run)}
      <span class="bar-count" id="timelineCount">${countLabel(run)}</span>
      <button class="text-btn" id="timelineClearBtn" type="button" data-action="clear-timeline-filters" ${active ? "" : "hidden"}>${L("重置", "Reset")}</button>
      <span class="bar-spacer"></span>
      ${errs.length ? `<div class="k-err-stepper" role="group" aria-label="${L("异常跳转", "Error navigation")}">
        <button class="k-err-step-btn" type="button" data-action="jump-err-prev" title="${L("上一个异常 (Shift+E)", "Previous error (Shift+E)")}" aria-label="${L("上一个异常", "Previous error")}">▲</button>
        <button class="k-err-step-lbl" type="button" data-action="jump-err-next" title="${L("跳至下一个异常 (E)", "Jump to next error (E)")}">${L("异常", "Err")} <span class="mono">${errText}</span></button>
        <button class="k-err-step-btn" type="button" data-action="jump-err-next" title="${L("下一个异常 (E)", "Next error (E)")}" aria-label="${L("下一个异常", "Next error")}">▼</button>
      </div>` : ""}
      ${tgInfo.keys.length ? `<button class="k-tg-toggle-all" type="button" data-action="toggle-all-tool-groups" title="${tgInfo.allCollapsed ? L("展开全部工具组", "Expand all tool groups") : L("收起全部工具组", "Collapse all tool groups")}">${tgInfo.allCollapsed ? L("展开工具", "Expand tools") : L("收起工具", "Collapse tools")}</button>` : ""}
      <label class="inline-search" for="timelineSearchInput">
        ${iconSvg("search", 12)}
        <input id="timelineSearchInput" type="text" placeholder="${L("筛选步骤", "Filter steps")}" value="${attr(state.timelineSearch)}" autocomplete="off" spellcheck="false" aria-label="${L("筛选当前轨迹步骤", "Filter steps in current trajectory")}" title="${L("就地筛选当前轨迹的步骤列表", "Filter the step list of the current trajectory in place")}" />
        <button class="search-clear" id="timelineSearchClear" type="button" data-action="clear-timeline-search" aria-label="${L("清除搜索", "Clear search")}" ${state.timelineSearch ? "" : "hidden"}>${iconSvg("close", 11)}</button>
        <kbd id="timelineSearchKbd" title="${L("快捷键 /：聚焦筛选框", "Shortcut /: focus filter")}" ${state.timelineSearch ? "hidden" : ""}>/</kbd>
      </label>
    </div>`;
  }
  function renderTimelineList(run) {
    if (state.ledgerView === "raw") return renderRawJsonList(run);
    if (state.ledgerView === "thread") return renderThreadView(run);
    const q = state.timelineSearch.trim();
    let headHtml = "";
    const allMode = state.timelineFilter === "all" && !q;
    if (allMode && run.systemPrompt) {
      headHtml += `<details class="context-card" id="contextBar" ${state.contextOpen ? "open" : ""}>
        <summary><span class="ctx-chev">${iconSvg("chev-r", 12)}</span>${iconSvg("file", 14)}<span class="ctx-name">System Prompt</span><span class="ctx-meta">${T.formatChars(run.systemPrompt.length)} ${L("字符", "chars")}</span></summary>
        <div class="context-body"><pre>${esc(run.systemPrompt)}</pre></div>
      </details>`;
    }
    const vis = run.steps.filter((s) => stepVisible(run, s));
    if (!vis.length) {
      return headHtml + `<div class="list-empty">${ic("search", 22)}<strong>${L("没有匹配的步骤", "No matching steps")}</strong><p>${L("当前筛选或关键词下没有结果。", "No steps match the current filter or keyword.")}</p><button class="btn btn-outline btn-sm" type="button" data-action="clear-timeline-filters">${L("清除筛选", "Clear filters")}</button></div>`;
    }
    return headHtml + vis.map((s) => renderStepItem(run, s, q)).join("");
  }

  /* ------------------------------------------------------------------------
     Thread view — conversation trajectory visualization
     ------------------------------------------------------------------------ */
  function formatBareUrlLabel(rawUrl) {
    const clean = String(rawUrl || "").replace(/^https?:\/\/(?:www\.)?/i, "");
    return clean.length > 54 ? `${clean.slice(0, 52)}…` : clean;
  }
  function safeHrefFromEscaped(escUrl) {
    const un = String(escUrl || "").replace(/<\/?mark>/gi, "").replace(/&amp;/g, "&").trim();
    if (!/^https?:\/\//i.test(un)) return "";
    return attr(un);
  }
  function formatSourceNumsLabel(nums) {
    if (!nums || !nums.length) return "";
    if (nums.length === 1) return `[${nums[0]}]`;
    const ints = nums.map((n) => Number(n)).filter((n) => Number.isFinite(n)).sort((a, b) => a - b);
    const consec = ints.length === nums.length && ints.every((v, i) => i === 0 || v === ints[i - 1] + 1);
    if (consec && ints.length >= 2) return `[${ints[0]}–${ints[ints.length - 1]}]`;
    return `[${nums.join(", ")}]`;
  }
  function splitWebSearchSources(rawBody) {
    const text = String(rawBody || "").replace(/\r\n/g, "\n");
    const m = /\n\s*Sources:\s*\n([\s\S]*)$/i.exec(text);
    if (!m) return { mainBody: text, sources: [], sourceByNum: {} };
    const mainBody = text.slice(0, m.index).trimEnd();
    const tail = m[1].trim();
    const rawSources = [];
    for (const ln of tail.split("\n")) {
      const s = ln.trim();
      if (!s || /^Note:\s*Source URLs/i.test(s)) continue;
      const md = /^(?:\[(\d+)\]\s*)?\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/.exec(s);
      if (md) {
        rawSources.push({ num: md[1] || String(rawSources.length + 1), label: md[2].trim(), url: md[3].trim() });
        continue;
      }
      const bare = /^(?:\[(\d+)\]\s*)?(https?:\/\/\S+)/.exec(s);
      if (bare) {
        rawSources.push({ num: bare[1] || String(rawSources.length + 1), label: formatBareUrlLabel(bare[2]), url: bare[2].replace(/[),.;]+$/, "") });
      }
    }
    if (!rawSources.length) return { mainBody: text, sources: [], sourceByNum: {} };
    const grouped = [];
    const keyToIdx = new Map();
    const sourceByNum = {};
    for (const src of rawSources) {
      const key = `${src.url}`;
      let gIdx = keyToIdx.get(key);
      if (gIdx === undefined) {
        gIdx = grouped.length;
        keyToIdx.set(key, gIdx);
        grouped.push({ nums: [src.num], label: src.label, url: src.url, displayNum: `[${src.num}]` });
      } else {
        if (!grouped[gIdx].nums.includes(src.num)) grouped[gIdx].nums.push(src.num);
        if (!grouped[gIdx].label && src.label) grouped[gIdx].label = src.label;
      }
      sourceByNum[src.num] = { num: src.num, label: grouped[gIdx].label, url: src.url, groupIdx: gIdx };
    }
    for (const g of grouped) g.displayNum = formatSourceNumsLabel(g.nums);
    return { mainBody, sources: grouped, sourceByNum };
  }
  function parseMarkdownFileLink(rawTarget) {
    const raw = String(rawTarget || "").trim();
    if (!raw) return null;
    if (/^(?:https?:|mailto:|tel:|javascript:|data:|vbscript:)/i.test(raw)) return null;
    if (/^[a-z][a-z0-9+.-]*:/i.test(raw) && !/^file:\/\/\//i.test(raw) && !/^[a-zA-Z]:[\\/]/.test(raw)) return null;

    let pathPart = raw;
    let lineSuffix = "";
    const hashM = /^(.*?)(#L\d+(?:-L?\d+)?)$/i.exec(pathPart);
    if (hashM) {
      pathPart = hashM[1];
      lineSuffix = hashM[2];
    } else {
      const colM = /^(.*?)(:\d+(?:-\d+)?)$/.exec(pathPart);
      if (colM && !/^[a-zA-Z]:$/.test(colM[1])) {
        pathPart = colM[1];
        lineSuffix = colM[2];
      }
    }
    if (!pathPart) return null;

    let cleanPath = pathPart;
    const isFileUri = /^file:\/\/\//i.test(cleanPath);
    if (isFileUri) {
      cleanPath = cleanPath.replace(/^file:\/\/\//i, "");
      if (!/^[a-zA-Z]:[\\/]/.test(cleanPath) && !cleanPath.startsWith("/")) {
        cleanPath = `/${cleanPath}`;
      }
      try { cleanPath = decodeURIComponent(cleanPath); } catch (_e) { /* keep as-is */ }
    }
    const isWinAbs = /^[a-zA-Z]:[\\/]/.test(cleanPath);
    const isPosixAbs = /^\/[^/\s]/.test(cleanPath);
    const isRelPath = /^(?:\.\.?[\\/]|[^:/\\\s]+[\\/])[^\n)]+/.test(cleanPath);
    const isBareFile = /^[^\s/\\:]+\.(?:md|markdown|py|js|mjs|cjs|jsx|ts|tsx|css|scss|html|htm|json|jsonl|yml|yaml|toml|txt|sh|bash|ps1|rs|go|java|cpp|cc|c|h|hpp|sql|csv|xml|log)$/i.test(cleanPath);
    if (!isFileUri && !isWinAbs && !isPosixAbs && !isRelPath && !isBareFile) return null;

    return { rawPath: pathPart, cleanPath, lineSuffix };
  }

  function formatInlineMd(rawLine, q, opts) {
    // Strictly escape HTML first via hl(), then safely restore markdown inline spans & links.
    let s = hl(rawLine, q);
    const codeTokens = [];
    const linkTokens = [];
    s = s.replace(/`([^`\n]+)`/g, (_m, code) => {
      const idx = codeTokens.length;
      codeTokens.push(`<code class="kt-inline-code">${code}</code>`);
      return `\u0000CODE${idx}\u0000`;
    });
    s = s.replace(/\[([^\]]+)\]\(([^\n)]+)\)/gi, (_m, label, escUrl) => {
      const plainUrl = String(escUrl || "").replace(/<\/?mark>/gi, "").replace(/&amp;/g, "&").trim();
      const labelHtml = String(label || "").replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>");
      if (/^https?:\/\//i.test(plainUrl)) {
        const href = safeHrefFromEscaped(escUrl);
        if (!href) return _m;
        const idx = linkTokens.length;
        linkTokens.push(`<a class="kt-link" href="${href}" target="_blank" rel="noopener noreferrer" title="${href}">${labelHtml}</a>`);
        return `\u0000LNK${idx}\u0000`;
      }
      const parsedFile = parseMarkdownFileLink(plainUrl);
      if (parsedFile) {
        const ext = fileExtBadge(parsedFile.cleanPath);
        const icoHtml = ext ? `<span class="kt-ext-badge mono is-${ext.cls}">${esc(ext.label)}</span>` : iconSvg("file", 11);
        const tip = `${parsedFile.rawPath}${parsedFile.lineSuffix} — ${L("点击查看文件足迹或复制路径", "Click to highlight file footprint or copy path")}`;
        const lnHtml = parsedFile.lineSuffix ? `<span class="kt-file-link-ln mono">${esc(parsedFile.lineSuffix)}</span>` : "";
        const idx = linkTokens.length;
        linkTokens.push(`<span class="kt-file-link" role="button" tabindex="0" data-action="open-file-link" data-file="${attr(parsedFile.cleanPath)}" data-raw-path="${attr(parsedFile.rawPath)}" title="${attr(tip)}">${icoHtml}<span class="kt-file-link-lbl">${labelHtml}</span>${lnHtml}</span>`);
        return `\u0000LNK${idx}\u0000`;
      }
      return _m;
    });
    s = s.replace(/(https?:\/\/[^\s<>"')]+)/gi, (match) => {
      let url = match;
      let trailing = "";
      while (/[.,;:!?)]$/.test(url)) {
        trailing = url.slice(-1) + trailing;
        url = url.slice(0, -1);
      }
      const href = safeHrefFromEscaped(url);
      if (!href) return match;
      const plain = url.replace(/<\/?mark>/gi, "").replace(/&amp;/g, "&");
      const label = esc(formatBareUrlLabel(plain));
      const idx = linkTokens.length;
      linkTokens.push(`<a class="kt-link kt-bare-link" href="${href}" target="_blank" rel="noopener noreferrer" title="${href}">${label}</a>`);
      return `\u0000LNK${idx}\u0000${trailing}`;
    });
    if (opts && opts.sourceByNum) {
      const srcMap = opts.sourceByNum;
      s = s.replace(/\[(\d{1,3}(?:\s*,\s*\d{1,3})*)\]/g, (full, numsStr) => {
        const nums = numsStr.split(",").map((x) => x.trim()).filter(Boolean);
        if (!nums.length || !nums.every((n) => Boolean(srcMap[n]))) return full;
        const supHtml = nums.map((n) => {
          const src = srcMap[n];
          const href = safeHrefFromEscaped(esc(src.url));
          if (!href) return esc(n);
          const tip = `[${n}] ${src.label} — ${L("点击打开", "Open source")}`;
          return `<a class="kt-cite-sup mono" href="${href}" target="_blank" rel="noopener noreferrer" data-cite-grp="${src.groupIdx}" title="${attr(tip)}">${esc(n)}</a>`;
        }).join("");
        const idx = linkTokens.length;
        linkTokens.push(supHtml);
        return `\u0000LNK${idx}\u0000`;
      });
    }
    s = s.replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>");
    s = s.replace(/\u0000LNK(\d+)\u0000/g, (_m, i) => linkTokens[Number(i)] || "");
    s = s.replace(/\u0000CODE(\d+)\u0000/g, (_m, i) => codeTokens[Number(i)] || "");
    return s;
  }
  function renderProseSegment(seg, q, opts) {
    const lines = String(seg || "").replace(/\r\n/g, "\n").split("\n");
    const out = [];
    let para = [];
    let listType = null;
    let listItems = [];
    const flushPara = () => {
      if (!para.length) return;
      out.push(`<p>${para.map((l) => formatInlineMd(l, q, opts)).join("<br>")}</p>`);
      para = [];
    };
    const flushList = () => {
      if (!listItems.length) return;
      out.push(`<${listType}>${listItems.map((l) => `<li>${formatInlineMd(l, q, opts)}</li>`).join("")}</${listType}>`);
      listItems = [];
      listType = null;
    };
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) { flushPara(); flushList(); continue; }
      const hMatch = /^(#{1,3})\s+(.+)$/.exec(trimmed);
      if (hMatch) {
        flushPara(); flushList();
        const lvl = hMatch[1].length;
        const cls = lvl === 1 ? "kt-h1" : lvl === 2 ? "kt-h2" : "kt-h3";
        out.push(`<div class="${cls}">${formatInlineMd(hMatch[2], q, opts)}</div>`);
        continue;
      }
      const qMatch = /^>\s?(.*)$/.exec(trimmed);
      if (qMatch) {
        flushPara(); flushList();
        out.push(`<blockquote class="kt-quote">${formatInlineMd(qMatch[1], q, opts)}</blockquote>`);
        continue;
      }
      const ulMatch = /^[-*•]\s+(.+)$/.exec(trimmed);
      if (ulMatch) {
        flushPara();
        if (listType !== "ul") { flushList(); listType = "ul"; }
        listItems.push(ulMatch[1]);
        continue;
      }
      const olMatch = /^\d+\.\s+(.+)$/.exec(trimmed);
      if (olMatch) {
        flushPara();
        if (listType !== "ol") { flushList(); listType = "ol"; }
        listItems.push(olMatch[1]);
        continue;
      }
      flushList();
      para.push(line);
    }
    flushPara();
    flushList();
    return out.join("");
  }
  function renderThreadMarkdown(text, q, opts) {
    const src = String(text || "");
    if (!src.trim()) return `<p class="kt-empty-text">${L("（空）", "(empty)")}</p>`;
    const parts = [];
    const fenceRe = /```([\w#+.-]*)\n?([\s\S]*?)```/g;
    let last = 0;
    let m;
    while ((m = fenceRe.exec(src)) !== null) {
      if (m.index > last) parts.push(renderProseSegment(src.slice(last, m.index), q, opts));
      const lang = (m[1] || "code").trim();
      const code = String(m[2] || "").replace(/\n$/, "");
      parts.push(`<div class="kt-code-block"><div class="kt-code-head"><span class="mono">${esc(lang)}</span><button class="code-copy" type="button" data-action="copy-code-block" title="${L("复制代码", "Copy code")}">${iconSvg("copy", 12)} ${L("复制", "Copy")}</button></div><pre><code>${hl(code, q)}</code></pre></div>`);
      last = fenceRe.lastIndex;
    }
    if (last < src.length) parts.push(renderProseSegment(src.slice(last), q, opts));
    return parts.join("");
  }

  function extractToolDiff(s) {
    if (!s || !s.tool) return null;
    const argsObj = s.tool.args && typeof s.tool.args === "object" ? s.tool.args : null;
    const input = String(s.tool.inputText || "");
    const obs = String(s.observation || "");
    const fallbackFile = String(s.tool.target || s.tool.raw || "diff").trim();
    const diffFromObject = (obj) => {
      if (!obj || typeof obj !== "object") return null;
      const oldText = obj.old_str ?? obj.old_string ?? obj.oldString ?? obj.old_text ?? obj.Target ?? obj.before;
      const newText = obj.new_str ?? obj.new_string ?? obj.newString ?? obj.new_text ?? obj.Replacement ?? obj.after;
      if (typeof oldText !== "string" || typeof newText !== "string" || oldText === newText) return null;
      const file = String(obj.Path || obj.path || obj.file_path || obj.filePath || obj.file || obj.filename || fallbackFile).trim();
      const oldLines = oldText.replace(/\r\n/g, "\n").split("\n");
      const newLines = newText.replace(/\r\n/g, "\n").split("\n");
      const rows = [];
      let oNo = 1, nNo = 1;
      for (const l of oldLines) {
        if (rows.length < 120) rows.push({ type: "del", oldNo: oNo++, newNo: "", text: l });
      }
      for (const l of newLines) {
        if (rows.length < 120) rows.push({ type: "add", oldNo: "", newNo: nNo++, text: l });
      }
      return { file, adds: newLines.length, dels: oldLines.length, rows, truncated: oldLines.length + newLines.length > 120 };
    };
    // Case A0: Antigravity / mixed multi-edit Edits array
    if (argsObj && Array.isArray(argsObj.Edits) && argsObj.Edits.length) {
      const file = String(argsObj.Path || argsObj.path || argsObj.file_path || argsObj.filePath || fallbackFile).trim();
      const rows = [];
      let adds = 0, dels = 0;
      argsObj.Edits.forEach((ed, idx) => {
        if (!ed || typeof ed !== "object") return;
        const ot = typeof ed.Target === "string" ? ed.Target : (typeof ed.old_string === "string" ? ed.old_string : (typeof ed.oldString === "string" ? ed.oldString : (typeof ed.old_str === "string" ? ed.old_str : "")));
        const nt = typeof ed.Replacement === "string" ? ed.Replacement : (typeof ed.new_string === "string" ? ed.new_string : (typeof ed.newString === "string" ? ed.newString : (typeof ed.new_str === "string" ? ed.new_str : "")));
        if (argsObj.Edits.length > 1 && rows.length < 140) {
          rows.push({ type: "hunk", oldNo: "", newNo: "", text: `@@ Edit #${idx + 1} @@` });
        }
        const oLines = ot ? ot.replace(/\r\n/g, "\n").split("\n") : [];
        const nLines = nt ? nt.replace(/\r\n/g, "\n").split("\n") : [];
        dels += oLines.length;
        adds += nLines.length;
        oLines.forEach((l, li) => { if (rows.length < 140) rows.push({ type: "del", oldNo: li + 1, newNo: "", text: l }); });
        nLines.forEach((l, li) => { if (rows.length < 140) rows.push({ type: "add", oldNo: "", newNo: li + 1, text: l }); });
      });
      if (adds + dels > 0) return { file, adds, dels, rows, truncated: rows.length >= 140 };
    }
    // Case A: Direct structured before/after args on any tool
    const directDiff = diffFromObject(argsObj);
    if (directDiff) return directDiff;
    // Case B0: Cursor/JSON observation containing diffString
    const obsTrim = obs.trim();
    const obsCandidates = [obs];
    let obsDiffFile = fallbackFile;
    if (obsTrim.startsWith("{") && obsTrim.endsWith("}")) {
      try {
        const oj = JSON.parse(obsTrim);
        if (oj && typeof oj === "object" && typeof oj.diffString === "string") {
          obsCandidates.unshift(oj.diffString);
          if (typeof oj.path === "string" && oj.path.trim()) obsDiffFile = oj.path.trim();
        }
      } catch (_e) { /* ignore */ }
    }
    // Case B: Unified diff in input or observation
    for (const candidate of [input, ...obsCandidates]) {
      if (!candidate || (!/^@@ -\d+/m.test(candidate) && !/^--- /m.test(candidate))) continue;
      const lines = candidate.replace(/\r\n/g, "\n").split("\n");
      let file = obsDiffFile;
      let oldNo = 0, newNo = 0;
      let adds = 0, dels = 0;
      const rows = [];
      let inHunk = false;
      for (const line of lines) {
        if (line.startsWith("+++ b/") || line.startsWith("+++ ")) {
          const f = line.replace(/^\+\+\+\s+(?:b\/)?/, "").trim();
          if (f && f !== "/dev/null") file = f;
          continue;
        }
        if (line.startsWith("--- ") || line.startsWith("diff --git") || line.startsWith("index ")) continue;
        const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/.exec(line);
        if (hunk) {
          inHunk = true;
          oldNo = Number(hunk[1]);
          newNo = Number(hunk[2]);
          if (rows.length < 140) rows.push({ type: "hunk", oldNo: "", newNo: "", text: line });
          continue;
        }
        if (!inHunk) continue;
        if (line.startsWith("+")) {
          adds += 1;
          if (rows.length < 140) rows.push({ type: "add", oldNo: "", newNo: newNo++, text: line.slice(1) });
        } else if (line.startsWith("-")) {
          dels += 1;
          if (rows.length < 140) rows.push({ type: "del", oldNo: oldNo++, newNo: "", text: line.slice(1) });
        } else if (line.startsWith(" ") || line === "") {
          if (rows.length < 140) rows.push({ type: "ctx", oldNo: oldNo++, newNo: newNo++, text: line.startsWith(" ") ? line.slice(1) : "" });
        } else {
          break;
        }
      }
      if (adds + dels > 0 && rows.length) return { file, adds, dels, rows, truncated: rows.length >= 140 };
    }
    // Case C: JSON edit payload with generic before/after keys
    const trimmed = input.trim();
    if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
      try {
        const jsonDiff = diffFromObject(JSON.parse(trimmed));
        if (jsonDiff) return jsonDiff;
      } catch (_e) { /* ignore non-JSON input */ }
    }
    return null;
  }

  function inlineDiffSegments(oldStr, newStr, q) {
    const a = String(oldStr || "");
    const b = String(newStr || "");
    if (!a || !b || a === b) return null;
    const tokRe = /(\s+|[A-Za-z0-9_]+|.)/g;
    const ta = a.match(tokRe) || [];
    const tb = b.match(tokRe) || [];
    let pre = 0;
    while (pre < ta.length && pre < tb.length && ta[pre] === tb[pre]) pre += 1;
    let suf = 0;
    while (suf < ta.length - pre && suf < tb.length - pre && ta[ta.length - 1 - suf] === tb[tb.length - 1 - suf]) suf += 1;
    const midA = ta.slice(pre, ta.length - suf);
    const midB = tb.slice(pre, tb.length - suf);
    const sameLen = pre + suf;
    const maxLen = Math.max(ta.length, tb.length, 1);
    if (sameLen / maxLen < 0.25) return null;
    const preStr = ta.slice(0, pre).join("");
    const sufStr = suf ? ta.slice(ta.length - suf).join("") : "";
    const delHtml = `${hl(preStr, q)}${midA.length ? `<mark class="kt-diff-chg-del">${hl(midA.join(""), q)}</mark>` : ""}${hl(sufStr, q)}`;
    const addHtml = `${hl(preStr, q)}${midB.length ? `<mark class="kt-diff-chg-add">${hl(midB.join(""), q)}</mark>` : ""}${hl(sufStr, q)}`;
    return { delHtml, addHtml };
  }

  function renderDiffBlock(diff, q, sid) {
    const rows = diff.rows || [];
    const htmlMap = new Array(rows.length).fill(null);
    let i = 0;
    while (i < rows.length) {
      if (rows[i].type === "del") {
        const dStart = i;
        while (i < rows.length && rows[i].type === "del") i += 1;
        const dEnd = i;
        const aStart = i;
        while (i < rows.length && rows[i].type === "add") i += 1;
        const aEnd = i;
        const dLen = dEnd - dStart;
        const aLen = aEnd - aStart;
        const pairCount = Math.min(dLen, aLen);
        if (pairCount > 0 && dLen <= 20 && aLen <= 20) {
          for (let k = 0; k < pairCount; k += 1) {
            const res = inlineDiffSegments(rows[dStart + k].text, rows[aStart + k].text, q);
            if (res) {
              htmlMap[dStart + k] = res.delHtml;
              htmlMap[aStart + k] = res.addHtml;
            }
          }
        }
      } else {
        i += 1;
      }
    }
    const ext = fileExtBadge(diff.file);
    const extHtml = ext ? `<span class="kt-ext-badge mono is-${ext.cls}">${esc(ext.label)}</span>` : "";
    const body = rows.map((r, idx) => {
      if (r.type === "hunk") return `<div class="kt-diff-line is-hunk"><span class="kt-diff-ln"></span><span class="kt-diff-sign"></span><span class="kt-diff-code">${esc(r.text)}</span></div>`;
      const sign = r.type === "add" ? "+" : r.type === "del" ? "-" : " ";
      const ln = r.type === "del" ? r.oldNo : r.newNo;
      const cls = r.type === "add" ? "is-add" : r.type === "del" ? "is-del" : "is-ctx";
      const codeHtml = htmlMap[idx] != null ? htmlMap[idx] : hl(r.text, q);
      return `<div class="kt-diff-line ${cls}"><span class="kt-diff-ln">${ln === "" ? "" : ln}</span><span class="kt-diff-sign">${sign}</span><span class="kt-diff-code">${codeHtml}</span></div>`;
    }).join("");
    return `<div class="kt-diff-card">
      <div class="kt-diff-head">
        <span class="kt-diff-file" role="button" tabindex="0" data-action="toggle-file-footprint" data-file="${attr(diff.file)}" title="${attr(`${diff.file} — ${L("点击查看文件足迹", "Highlight file footprint")}`)}">${extHtml || iconSvg("file", 13)}<span class="mono ellipsis">${esc(diff.file)}</span></span>
        <span class="kt-diff-stats mono"><span class="kt-diff-add">+${diff.adds}</span><span class="kt-diff-del">-${diff.dels}</span></span>
        <button class="code-copy" type="button" data-action="copy-step-input" data-sid="${attr(sid)}" title="${L("复制变更内容", "Copy edit input")}">${iconSvg("copy", 12)} ${L("复制", "Copy")}</button>
      </div>
      <div class="kt-diff-body">${body}${diff.truncated ? `<div class="kt-diff-trunc">${L("…内容较长，已截断显示", "…truncated for display")}</div>` : ""}</div>
    </div>`;
  }

  function groupThreadBlocks(run, steps) {
    const blocks = [];
    let currentTools = null;
    for (const s of steps) {
      if (s.tool) {
        if (!currentTools) {
          currentTools = { type: "tools", key: `${run.id}:tg:${s.sid}`, steps: [] };
          blocks.push(currentTools);
        }
        currentTools.steps.push(s);
      } else {
        currentTools = null;
        const isUser = s.kind === "request" || s.kind === "user";
        blocks.push({ type: isUser ? "user" : "agent", step: s });
      }
    }
    return blocks;
  }

  function renderThreadTranslation(run, s) {
    const tr = pluginResultsFor(run)[`ai_translator@${s.sid}`];
    if (!tr) return "";
    if (tr.status === "running") return `<div class="expand-translation kt-tr is-running"><span class="spinner sm"></span><span>${L("双语翻译插件正在翻译", "Translator plugin is translating")} ${sidText(s.sid)}…</span></div>`;
    if (tr.status === "error") return `<div class="expand-translation kt-tr is-error"><b>${L("翻译未完成", "Translation failed")}</b><span>${esc(tr.error || "")}</span></div>`;
    if (tr.status === "done") {
      const text = (tr.data && (tr.data.translated || (tr.data.translation && tr.data.translation.translated))) || "";
      if (text) return `<div class="expand-translation kt-tr"><div class="expand-label"><span>${L("辅助译文", "Translation")}</span><span class="expand-note">ai_translator</span></div><p>${esc(text)}</p></div>`;
    }
    return "";
  }

  function renderThreadUserBubble(run, s, q) {
    const selected = state.selectedStepSid === s.sid;
    const bm = bookmarkFor(run, s);
    const text = String(s.text || s.summary || "").trim();
    if (s.isContext && s.contextMeta) {
      const cm = s.contextMeta;
      const ctxLabel = L(cm.labelZh || "环境上下文", cm.labelEn || "Context");
      const icoName = cm.tag === "environment_context" ? "terminal" : "layers";
      const chipsHtml = (cm.chips || []).slice(0, 3).map((ch) => `<span class="kt-ctx-chip mono">${esc(ch)}</span>`).join("");
      const kvHtml = Array.isArray(cm.kvPairs) && cm.kvPairs.length
        ? `<div class="kt-ctx-kv">${cm.kvPairs.map((kv) => `<div class="kt-ctx-kv-row"><span class="kt-ctx-k mono">${esc(kv.k)}</span><span class="kt-ctx-v mono">${esc(kv.v)}</span></div>`).join("")}</div>`
        : "";
      return `<details class="kt-card kt-ctx-card step-item ${selected ? "is-selected" : ""} ${bm ? "is-bookmarked" : ""}" data-sid="${s.sid}">
        <summary class="kt-ctx-head step-row" data-action="select-step" data-sid="${s.sid}">
          <span class="kt-ctx-ico" aria-hidden="true">${iconSvg(icoName, 12)}</span>
          <b class="kt-ctx-label">${esc(ctxLabel)}</b>
          ${chipsHtml}
          <span class="spacer"></span>
          <span class="kt-card-sid mono">${sidText(s.sid)}</span>
          <span class="kt-sys-chev" aria-hidden="true">${iconSvg("chev-r", 11)}</span>
        </summary>
        <div class="kt-ctx-body">
          ${kvHtml}
          <div class="kt-ctx-raw-wrap">
            <div class="kt-ctx-raw-bar"><span class="mono">${esc(cm.tag || "context")}</span><button class="code-copy" type="button" data-action="copy-step-text" data-sid="${s.sid}" title="${L("复制原文", "Copy raw")}">${iconSvg("copy", 11)} ${L("复制", "Copy")}</button></div>
            <pre class="kt-ctx-pre">${hl(text, q)}</pre>
          </div>
        </div>
      </details>`;
    }
    const lineCount = text.split(/\r?\n/).length;
    const canClamp = text.length > 480 || lineCount > 8;
    const isExpanded = Boolean(state.threadTextExpanded[s.sid]);
    const clamped = canClamp && !isExpanded;
    const author = s.agentName || "User";
    const canTranslate = ((state.plugins.slots || {}).step_actions || []).includes("translate");
    return `<article class="kt-card is-user kt-user step-item ${selected ? "is-selected" : ""} ${bm ? "is-bookmarked" : ""}" data-sid="${s.sid}">
      <div class="kt-card-head step-row" role="button" tabindex="0" data-action="select-step" data-sid="${s.sid}">
        <span class="kt-card-author">
          <span class="kt-user-avatar" aria-hidden="true">${iconSvg("user", 10)}</span>
          <b class="kt-user-name">${esc(author)}</b>
          ${s.reworded ? `<span class="kt-tag-muted">${L("改写", "Reworded")}</span>` : ""}
          ${s.timestamp ? `<span class="kt-card-ts">${esc(s.timestamp)}</span>` : ""}
          <span class="kt-card-sid mono">${sidText(s.sid)}</span>
        </span>
        <span class="kt-card-head-right">
          <span class="kt-msg-actions">
            <button class="row-action-btn" type="button" data-action="copy-step-text" data-sid="${s.sid}" title="${L("复制消息", "Copy message")}">${iconSvg("copy", 12)}</button>
            ${canTranslate ? `<button class="row-action-btn translate-row-btn" type="button" data-action="quick-translate" data-sid="${s.sid}" title="${L("双语翻译", "Translate")}">${iconSvg("languages", 12)}</button>` : ""}
            <button class="row-action-btn bm-btn ${bm ? "is-on" : ""}" type="button" data-action="toggle-bookmark" data-sid="${s.sid}" title="${bm ? L("移除书签", "Remove bookmark") : L("添加书签", "Add bookmark")} (B)">${iconSvg("bookmark", 12)}</button>
            <button class="row-action-btn" type="button" data-action="jump-raw-step" data-sid="${s.sid}" title="${L("查看 Raw JSON", "View Raw JSON")}">${iconSvg("code", 12)}</button>
          </span>
          <span class="kt-card-jump" aria-hidden="true" title="${L("选中步骤", "Focus step")}">↩</span>
        </span>
      </div>
      <div class="kt-card-body kt-user-content ${clamped ? "is-clamped" : ""}">
        ${renderThreadMarkdown(text, q)}
        ${canClamp ? `<button class="kt-clamp-btn" type="button" data-action="toggle-thread-text" data-sid="${s.sid}">${isExpanded ? L("收起全文", "Show less") : L("展开全文", "Show more")}</button>` : ""}
      </div>
      ${renderThreadTranslation(run, s)}
    </article>`;
  }

  function renderThreadAgentBlock(run, s, q) {
    const selected = state.selectedStepSid === s.sid;
    const bm = bookmarkFor(run, s);
    const text = String(s.text || s.summary || "");
    const role = rawRoleOfStep(run, s).primary || "assistant";
    const author = s.agentName || (run.agent && run.agent !== "generic" ? run.agent : "Assistant");
    const color = threadSpeakerColor(author);
    const chLabelText = s.channel === "message_board"
      ? L("消息板", "Message board")
      : s.channel === "handoff"
        ? L("任务交接", "Handoff")
        : s.channel === "direct_message"
          ? L("直达消息", "Direct message")
          : s.kind === "answer"
            ? L("最终回答", "Final answer")
            : "";
    const artCount = Array.isArray(s.stepArtifacts) ? s.stepArtifacts.length : 0;
    const canTranslate = ((state.plugins.slots || {}).step_actions || []).includes("translate");
    const thoughtHtml = s.reasoning ? `<details class="kt-thought"><summary>${iconSvg("chev-r", 11)}<span>${L("思考过程", "Reasoning")}</span><span class="kt-thought-len mono">${T.formatChars(s.reasoning.length)}</span></summary><div class="kt-thought-body">${renderThreadMarkdown(s.reasoning, q)}</div></details>` : "";
    return `<article class="kt-card is-agent kt-agent step-item ${selected ? "is-selected" : ""} ${bm ? "is-bookmarked" : ""} ${s.channel === "handoff" ? "ch-handoff" : ""}" data-sid="${s.sid}">
      <div class="kt-card-head step-row" role="button" tabindex="0" data-action="select-step" data-sid="${s.sid}">
        <span class="kt-card-author">
          <i class="kt-ag-dot" style="background:${color}"></i>
          <b>${esc(author)}</b>
          ${s.recipient ? `<span class="ma-to-chip">→ ${esc(s.recipient)}</span>` : ""}
          ${s.timestamp ? `<span class="kt-card-ts">${esc(s.timestamp)}</span>` : ""}
          <span class="kt-card-sid mono">${sidText(s.sid)} · ${esc(role)}</span>
          ${bm ? `<span class="kt-mini-badge is-bm">${iconSvg("bookmark", 10)} ${L("书签", "Saved")}</span>` : ""}
          ${artCount ? `<span class="kt-mini-badge is-art">${iconSvg("file", 10)} ${artCount} ${L("产物", "Artifact")}</span>` : ""}
        </span>
        <span class="kt-card-head-right">
          ${chLabelText ? `<span class="kt-card-channel">${chLabelText}</span>` : ""}
          <span class="kt-msg-actions">
            <button class="row-action-btn" type="button" data-action="copy-step-text" data-sid="${s.sid}" title="${L("复制消息", "Copy message")}">${iconSvg("copy", 12)}</button>
            ${canTranslate ? `<button class="row-action-btn translate-row-btn" type="button" data-action="quick-translate" data-sid="${s.sid}" title="${L("双语翻译", "Translate")}">${iconSvg("languages", 12)}</button>` : ""}
            <button class="row-action-btn bm-btn ${bm ? "is-on" : ""}" type="button" data-action="toggle-bookmark" data-sid="${s.sid}" title="${bm ? L("移除书签", "Remove bookmark") : L("添加书签", "Add bookmark")} (B)">${iconSvg("bookmark", 12)}</button>
            <button class="row-action-btn" type="button" data-action="jump-raw-step" data-sid="${s.sid}" title="${L("查看 Raw JSON", "View Raw JSON")}">${iconSvg("code", 12)}</button>
          </span>
          <button class="kt-card-jump" type="button" data-action="select-step" data-sid="${s.sid}" title="${L("选中并同步右侧面板", "Focus step")}">↩</button>
        </span>
      </div>
      <div class="kt-card-body">
        ${thoughtHtml}
        <div class="kt-prose">${renderThreadMarkdown(text, q)}</div>
        ${renderThreadTranslation(run, s)}
      </div>
    </article>`;
  }

  function splitPathParts(rawPath) {
    const clean = String(rawPath || "").replace(/\\/g, "/").trim();
    if (!clean) return { name: "", dir: "" };
    const parts = clean.split("/").filter(Boolean);
    const name = parts.pop() || clean;
    const dir = parts.length > 2 ? `…/${parts.slice(-2).join("/")}` : parts.join("/");
    return { name, dir };
  }

  function fileExtBadge(rawPath) {
    const clean = String(rawPath || "").replace(/\\/g, "/").trim();
    if (!clean) return null;
    const base = clean.split("/").pop() || "";
    const dot = base.lastIndexOf(".");
    if (dot <= 0 || dot === base.length - 1) return null;
    const ext = base.slice(dot + 1).toLowerCase();
    const map = {
      py: { label: "PY", cls: "py" },
      js: { label: "JS", cls: "js" },
      mjs: { label: "JS", cls: "js" },
      cjs: { label: "JS", cls: "js" },
      jsx: { label: "JSX", cls: "js" },
      ts: { label: "TS", cls: "ts" },
      tsx: { label: "TSX", cls: "ts" },
      css: { label: "CSS", cls: "css" },
      scss: { label: "SCSS", cls: "css" },
      html: { label: "HTML", cls: "html" },
      htm: { label: "HTML", cls: "html" },
      json: { label: "JSON", cls: "json" },
      jsonl: { label: "JSONL", cls: "json" },
      md: { label: "MD", cls: "md" },
      markdown: { label: "MD", cls: "md" },
      yml: { label: "YML", cls: "cfg" },
      yaml: { label: "YML", cls: "cfg" },
      toml: { label: "TOML", cls: "cfg" },
      sh: { label: "SH", cls: "sh" },
      bash: { label: "SH", cls: "sh" },
      ps1: { label: "PS1", cls: "sh" },
      rs: { label: "RS", cls: "rs" },
      go: { label: "GO", cls: "go" },
      sql: { label: "SQL", cls: "sql" },
      txt: { label: "TXT", cls: "txt" },
    };
    if (map[ext]) return { ext, ...map[ext] };
    if (/^[a-z0-9]{1,4}$/.test(ext)) return { ext, label: ext.toUpperCase(), cls: "other" };
    return null;
  }

  function normalizeFileFootprintPath(rawPath) {
    let p = String(rawPath || "").replace(/\\/g, "/").trim();
    if (!p) return "";
    p = p.replace(/\/+$/, "");
    if (/^[a-zA-Z]:\//.test(p)) p = p.toLowerCase();
    return p;
  }

  function stepTouchesFile(s, normTarget) {
    if (!s || !s.tool || !normTarget) return "";
    const cat = s.tool.category;
    if (cat !== "read" && cat !== "write") return "";
    const p = normalizeFileFootprintPath(s.tool.target);
    if (!p) return "";
    if (p === normTarget) return cat;
    if (p.endsWith(`/${normTarget}`) || normTarget.endsWith(`/${p}`)) return cat;
    return "";
  }

  function formatDurationShort(ms) {
    if (!Number.isFinite(ms) || ms < 50) return "";
    if (ms < 1000) return `${Math.round(ms)}ms`;
    if (ms < 60000) {
      const sec = ms / 1000;
      return `${sec < 10 ? sec.toFixed(1).replace(/\.0$/, "") : Math.round(sec)}s`;
    }
    const mins = Math.floor(ms / 60000);
    const remSec = Math.round((ms % 60000) / 1000);
    return remSec > 0 ? `${mins}m${remSec}s` : `${mins}m`;
  }

  function normalizeTodoStatus(rawStatus) {
    const s = String(rawStatus || "pending")
      .replace(/^TODO_STATUS_/i, "")
      .trim()
      .toLowerCase()
      .replace(/[\s-]+/g, "_");
    if (["done", "completed", "complete", "finished"].includes(s)) return "done";
    if (["in_progress", "active", "running", "working", "doing"].includes(s)) return "in_progress";
    if (["failed", "error"].includes(s)) return "failed";
    if (["skipped", "cancelled", "canceled"].includes(s)) return "skipped";
    return "pending";
  }

  function extractTodoItem(it) {
    if (typeof it === "string") return { title: it.trim(), status: "pending" };
    if (!it || typeof it !== "object") return { title: "", status: "pending" };
    const title = String(it.title || it.content || it.text || it.task || it.description || "").trim();
    const status = normalizeTodoStatus(it.status || it.state);
    return { title, status };
  }

  function formatQaOption(o) {
    if (typeof o === "string") return { label: o, desc: "" };
    if (typeof o === "number" || typeof o === "boolean") return { label: String(o), desc: "" };
    if (o && typeof o === "object") {
      return {
        label: String(o.label || o.text || o.value || o.title || "").trim(),
        desc: String(o.description || o.hint || "").trim(),
      };
    }
    return { label: "", desc: "" };
  }

  function parseCleanToolOutput(rawObs, toolCat, toolVerb) {
    let body = "";
    if (rawObs != null) {
      if (typeof rawObs === "string") body = rawObs;
      else {
        try { body = JSON.stringify(rawObs, null, 2); } catch (_e) { body = String(rawObs); }
      }
    }
    body = body.replace(/\r\n/g, "\n");
    let metaTime = "";
    let exitCode = null;
    let durationMs = null;
    let readStartLine = null;
    let readEndLine = null;
    let webReferences = null;
    let shortNote = "";

    body = body.replace(/^OBSERVATION:\s*\n/, "");

    const errHeadM = /^\[ERROR\]\s*\(exit_code=(-?\d+)\)\s*\n/.exec(body);
    if (errHeadM) {
      exitCode = Number(errHeadM[1]);
      body = body.slice(errHeadM[0].length);
    }

    const tsM = /^(?:Created At:\s*([^\n]+)\n)?(?:Completed At:\s*([^\n]+)\n)?/.exec(body);
    if (tsM && (tsM[1] || tsM[2])) {
      const cAt = (tsM[1] || "").trim();
      const dAt = (tsM[2] || "").trim();
      metaTime = dAt || cAt;
      if (cAt && dAt) {
        const t0 = Date.parse(cAt);
        const t1 = Date.parse(dAt);
        if (Number.isFinite(t0) && Number.isFinite(t1) && t1 >= t0) {
          durationMs = t1 - t0;
        }
      }
      body = body.slice(tsM[0].length);
    }

    const durM = /^Duration:\s*([\d.]+)\s*(ms|s|m)\s*\n/i.exec(body);
    if (durM) {
      const val = parseFloat(durM[1]);
      const unit = durM[2].toLowerCase();
      if (Number.isFinite(val) && val >= 0) {
        durationMs = unit === "ms" ? Math.round(val) : (unit === "s" ? Math.round(val * 1000) : Math.round(val * 60000));
      }
      body = body.slice(durM[0].length);
    }

    const codexM = /^Script completed\n(?:Wall time ([\d.]+)\s*seconds?\n)?Output:\s*\n([\s\S]*)$/.exec(body.trim());
    if (codexM) {
      if (codexM[1]) {
        const w = parseFloat(codexM[1]);
        if (Number.isFinite(w) && w >= 0) durationMs = Math.round(w * 1000);
      }
      const inner = codexM[2].trim();
      if (inner.startsWith("{")) {
        try {
          const j = JSON.parse(inner);
          if (j && typeof j === "object") {
            if (typeof j.exit_code === "number") exitCode = j.exit_code;
            if (typeof j.output === "string") body = j.output;
          }
        } catch (_e) { /* leave body as-is */ }
      }
    }

    const agExitM = /^Command exited with code (-?\d+)\.\s*\n(?:Command output:\s*\n)?/.exec(body);
    if (agExitM) {
      if (exitCode == null) exitCode = Number(agExitM[1]);
      body = body.slice(agExitM[0].length);
    }

    // Unwrap structured JSON envelopes from Cursor / Claude Code / OpenCode / MCP tools
    const trimmed = body.trim();
    if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
      try {
        const j = JSON.parse(trimmed);
        if (j && typeof j === "object" && !Array.isArray(j)) {
          const inner = (j.failure && typeof j.failure === "object" && !Array.isArray(j.failure))
            ? j.failure
            : ((j.success && typeof j.success === "object" && !Array.isArray(j.success))
              ? j.success
              : ((j.complete && typeof j.complete === "object" && !Array.isArray(j.complete)) ? j.complete : j));

          const numOrNull = (v) => {
            if (typeof v === "number" && Number.isFinite(v)) return v;
            if (typeof v === "string" && /^\s*-?\d+(?:\.\d+)?\s*$/.test(v)) return Number(v);
            return null;
          };
          if (exitCode == null) {
            const ec = numOrNull(inner.exitCode ?? inner.exit_code);
            if (ec != null) exitCode = ec;
          }
          if (durationMs == null) {
            const dm = numOrNull(inner.localExecutionTimeMs ?? inner.executionTime ?? inner.runtimeMs ?? inner.durationMs ?? inner.duration_ms);
            if (dm != null && dm >= 0) durationMs = dm;
          }

          if (toolCat === "execute" || toolCat === "test") {
            if (typeof inner.interleavedOutput === "string" && inner.interleavedOutput.length) {
              body = inner.interleavedOutput;
            } else if (typeof inner.stdout === "string" || typeof inner.stderr === "string") {
              const parts = [inner.stdout, inner.stderr].filter((x) => typeof x === "string" && x.length);
              body = parts.join(parts.length > 1 ? "\n" : "");
            } else if (typeof inner.output === "string") {
              body = inner.output;
            } else if (typeof inner.message === "string" && Object.keys(inner).length <= 3) {
              body = inner.message;
            } else if (inner.taskId && inner.outputFilePath) {
              body = `task ${inner.taskId}${inner.outputLength != null ? ` · ${inner.outputLength} chars` : ""}${inner.outputFilePath ? ` · ${inner.outputFilePath}` : ""}`;
            }
          } else if (toolCat === "read") {
            if (typeof j.content === "string") {
              body = j.content;
              if (j.readRange && typeof j.readRange === "object") {
                const sl = numOrNull(j.readRange.startLine);
                const el = numOrNull(j.readRange.endLine);
                if (sl != null && sl > 0) readStartLine = Math.floor(sl);
                if (el != null && el > 0) readEndLine = Math.floor(el);
              }
            }
          } else if (toolCat === "web") {
            if (typeof j.markdown === "string") {
              body = j.markdown;
            } else if (Array.isArray(j.references) || Array.isArray(j.results)) {
              const arr = Array.isArray(j.references) ? j.references : j.results;
              const refs = [];
              const snippets = [];
              arr.forEach((r, ri) => {
                if (!r || typeof r !== "object") return;
                const url = String(r.url || r.link || r.href || "").trim();
                const title = String(r.title || r.name || (url ? formatBareUrlLabel(url) : "")).trim();
                const chunk = String(r.chunk || r.snippet || r.content || r.description || "").trim();
                if (url) refs.push({ num: String(ri + 1), label: title || formatBareUrlLabel(url), url });
                if (title || chunk) snippets.push(`${url ? `[${ri + 1}] ` : ""}**${title || url}**${chunk ? `\n${chunk}` : ""}`);
              });
              if (refs.length) webReferences = refs;
              if (snippets.length) body = snippets.join("\n\n");
            }
          } else if (toolCat === "search") {
            if (Array.isArray(j.files)) {
              body = j.files.map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join("\n");
              if (j.clientTruncated || j.ripgrepTruncated) {
                shortNote = `${j.files.length}${j.totalFiles != null ? ` / ${j.totalFiles}` : ""} files`;
              }
            }
          } else if (toolCat === "write") {
            if (typeof j.message === "string" && j.message.trim()) shortNote = j.message.trim();
          }
        }
      } catch (_e) { /* keep raw body */ }
    }

    const durationLabel = durationMs != null ? formatDurationShort(durationMs) : "";
    return { metaTime, exitCode, durationMs, durationLabel, readStartLine, readEndLine, webReferences, shortNote, body: body.replace(/^\n+/, "") };
  }

  function parseTestRunSummary(body, exitCode) {
    const txt = String(body || "");
    if (!txt) return null;
    let passed = 0, failed = 0, skipped = 0, duration = "", runner = "", isPass = true;

    // 1. Python unittest
    const uRun = /Ran\s+(\d+)\s+tests?\s+in\s+([\d.]+s)/i.exec(txt);
    if (uRun) {
      runner = "unittest";
      const total = Number(uRun[1]);
      duration = uRun[2];
      const uFail = /^FAILED\s*\(([^)]+)\)/m.exec(txt);
      const uOk = /^OK(?:\s*\(([^)]+)\))?\s*$/m.exec(txt);
      if (uFail) {
        isPass = false;
        const det = uFail[1];
        const fM = /failures=(\d+)/i.exec(det);
        const eM = /errors=(\d+)/i.exec(det);
        const sM = /skipped=(\d+)/i.exec(det);
        failed = (fM ? Number(fM[1]) : 0) + (eM ? Number(eM[1]) : 0);
        skipped = sM ? Number(sM[1]) : 0;
        passed = Math.max(0, total - failed - skipped);
      } else if (uOk) {
        isPass = true;
        if (uOk[1]) {
          const sM = /skipped=(\d+)/i.exec(uOk[1]);
          skipped = sM ? Number(sM[1]) : 0;
        }
        passed = Math.max(0, total - skipped);
      } else {
        isPass = exitCode == null ? true : exitCode === 0;
        passed = isPass ? total : 0;
      }
    }

    // 2. pytest
    if (!runner) {
      const pySum = /(?:^|\n)={3,}\s*([^\n=]*\b\d+\s+(?:passed|failed|error|errors|skipped)\b[^\n=]*)\s*={3,}/i.exec(txt);
      const pyLine = pySum ? pySum[1] : (/\b(\d+\s+passed|\d+\s+failed)\b[^\n]*\bin\s+[\d.]+s/i.exec(txt) || [])[0] || "";
      if (pyLine) {
        runner = "pytest";
        const pM = /(\d+)\s+passed/i.exec(pyLine);
        const fM = /(\d+)\s+failed/i.exec(pyLine);
        const eM = /(\d+)\s+error/i.exec(pyLine);
        const sM = /(\d+)\s+skipped/i.exec(pyLine);
        const dM = /\bin\s+([\d.]+s)/i.exec(pyLine);
        passed = pM ? Number(pM[1]) : 0;
        failed = (fM ? Number(fM[1]) : 0) + (eM ? Number(eM[1]) : 0);
        skipped = sM ? Number(sM[1]) : 0;
        duration = dM ? dM[1] : "";
        isPass = failed === 0 && (exitCode == null || exitCode === 0);
      }
    }

    // 3. jest / vitest
    if (!runner) {
      const jM = /^Tests:\s*([^\n]+)$/m.exec(txt);
      if (jM) {
        runner = "jest";
        const line = jM[1];
        const pM = /(\d+)\s+passed/i.exec(line);
        const fM = /(\d+)\s+failed/i.exec(line);
        const sM = /(\d+)\s+skipped/i.exec(line);
        passed = pM ? Number(pM[1]) : 0;
        failed = fM ? Number(fM[1]) : 0;
        skipped = sM ? Number(sM[1]) : 0;
        isPass = failed === 0;
      }
    }

    // 4. cargo test
    if (!runner) {
      const cM = /test result:\s*(ok|FAILED)\.\s*(\d+)\s+passed;\s*(\d+)\s+failed/i.exec(txt);
      if (cM) {
        runner = "cargo";
        passed = Number(cM[2]);
        failed = Number(cM[3]);
        isPass = cM[1].toLowerCase() === "ok" && failed === 0;
      }
    }

    // 5. go test
    if (!runner) {
      const goLines = txt.match(/^(?:ok|FAIL)\s+\S+\s+([\d.]+s)/gm);
      if (goLines && goLines.length) {
        runner = "go";
        failed = goLines.filter((l) => l.startsWith("FAIL")).length;
        passed = goLines.filter((l) => l.startsWith("ok")).length;
        isPass = failed === 0;
      }
    }

    if (!runner) return null;
    const parts = [];
    if (failed > 0) parts.push(`${failed} failed`);
    if (passed > 0) parts.push(`${passed} passed`);
    if (skipped > 0 && failed === 0) parts.push(`${skipped} skipped`);
    const label = `${isPass ? "✓ " : ""}${parts.join(" · ") || (isPass ? "OK" : "FAILED")}${duration ? ` · ${duration}` : ""}`;

    let failureBlock = "";
    if (!isPass) {
      const lines = txt.split("\n");
      const picked = [];
      for (let i = 0; i < lines.length && picked.length < 30; i += 1) {
        const ln = lines[i];
        if (/\.\.\.\s*(?:FAIL|ERROR)\b/.test(ln) || /^(?:ERROR:|FAIL:|FAILED\s|AssertionError|Traceback)/i.test(ln.trim())) {
          picked.push(ln);
        }
      }
      failureBlock = picked.join("\n").trim();
    }
    return { runner, passed, failed, skipped, duration, label, isPass, failureBlock };
  }

  function renderFoldableTerminalBody(body, q, sid) {
    const lines = String(body || "").split("\n");
    const shouldFold = lines.length > 25 && !state.expandedTermOutputs[sid];
    if (!shouldFold) {
      return `<pre class="kt-term-pre">${hl(body, q)}</pre>`;
    }
    const headTxt = lines.slice(0, 5).join("\n");
    const tailTxt = lines.slice(-10).join("\n");
    const hidden = lines.length - 15;
    return `<pre class="kt-term-pre is-head">${hl(headTxt, q)}</pre>
      <button class="kt-term-fold-bar mono" type="button" data-action="expand-term-output" data-sid="${attr(sid)}">… ${L(`已折叠 ${hidden} 行（点击展开全部）`, `${hidden} lines folded (click to expand)`)}</button>
      <pre class="kt-term-pre is-tail">${hl(tailTxt, q)}</pre>`;
  }

  function renderNumberedCode(body, startLine, q) {
    let text = String(body || "");
    let baseLine = (Number.isFinite(startLine) && startLine > 0) ? Math.floor(startLine) : 1;
    let rangeNote = "";
    const showM = /^Showing lines (\d+)-(\d+) of (\d+)\s*\n/.exec(text);
    if (showM) {
      if (!(Number.isFinite(startLine) && startLine > 0)) baseLine = Number(showM[1]) || 1;
      rangeNote = `L${showM[1]}–${showM[2]} / ${showM[3]}`;
      text = text.slice(showM[0].length);
    }
    const catM = /^Here's the result of running `cat -n` on [^\n]+:\s*\n/.exec(text);
    if (catM) {
      text = text.slice(catM[0].length);
    }
    const rawLines = text.split("\n");
    if (rawLines.length > 500) {
      return { rangeNote, html: `<pre class="kt-file-pre">${hl(text, q)}</pre>` };
    }
    // Detect pre-numbered lines from cat -n (tab), Claude Code Read (→), or pipe (|)
    const nonEmpty = rawLines.filter((l) => l.length > 0);
    const patterns = [
      /^\s*(\d+)\t(.*)$/,
      /^\s*(\d+)→(.*)$/,
      /^\s*(\d+)\|\s?(.*)$/,
    ];
    let stripRe = null;
    if (nonEmpty.length > 0) {
      const sample = nonEmpty.slice(0, 6);
      for (const re of patterns) {
        const matches = sample.map((l) => re.exec(l)).filter(Boolean);
        const minNeed = sample.length === 1 ? 1 : 2;
        if (matches.length >= minNeed && matches.length === sample.length) {
          const nums = matches.map((m) => Number(m[1]));
          const monoInc = nums.every((v, idx) => idx === 0 || v > nums[idx - 1]);
          if (monoInc && nums[0] > 0) {
            stripRe = re;
            baseLine = nums[0];
            break;
          }
        }
      }
    }
    const rowsHtml = rawLines.map((ln, idx) => {
      if (stripRe) {
        const m = stripRe.exec(ln);
        if (m) {
          const num = Number(m[1]);
          const code = m[2];
          return `<div class="kt-code-row"><span class="kt-cln mono" aria-hidden="true">${num}</span><span class="kt-clc">${code ? hl(code, q) : " "}</span></div>`;
        }
      }
      return `<div class="kt-code-row"><span class="kt-cln mono" aria-hidden="true">${baseLine + idx}</span><span class="kt-clc">${ln ? hl(ln, q) : " "}</span></div>`;
    }).join("");
    return { rangeNote, html: `<div class="kt-code-lines">${rowsHtml}</div>` };
  }

  function computeStepsDeltaMap(runSteps) {
    const deltaMap = {};
    const prevMap = new Map();
    const steps = Array.isArray(runSteps) ? runSteps : [];
    for (const s of steps) {
      if (!s || !s.tool) continue;
      const v = s.tool.verb;
      if (v !== "update_steps" && v !== "todowrite" && v !== "updatetodos" && v !== "todo_write") continue;
      const a = s.tool.args && typeof s.tool.args === "object" ? s.tool.args : {};
      const list = Array.isArray(a.steps) ? a.steps : (Array.isArray(a.todos) ? a.todos : []);
      const newlyDone = [];
      const newlyActive = [];
      const newlyAdded = [];
      const isInitial = prevMap.size === 0;
      const nextMap = new Map();
      let doneCount = 0;
      for (const it of list) {
        const { title, status: st } = extractTodoItem(it);
        if (!title) continue;
        const key = title.toLowerCase();
        const isDone = st === "done";
        const isActive = st === "in_progress";
        if (isDone) doneCount += 1;
        const prevSt = prevMap.get(key);
        if (!isInitial) {
          if (prevSt === undefined) newlyAdded.push(title);
          else if (isDone && prevSt !== "done") newlyDone.push(title);
          else if (isActive && prevSt !== "in_progress") newlyActive.push(title);
        } else if (isActive) {
          newlyActive.push(title);
        }
        nextMap.set(key, st);
      }
      deltaMap[s.sid] = { newlyDone, newlyActive, newlyAdded, doneCount, totalCount: list.length, isInitial };
      prevMap.clear();
      for (const [k, val] of nextMap.entries()) prevMap.set(k, val);
    }
    return deltaMap;
  }

  function optionMatchesAnswer(optText, answerText) {
    if (!answerText) return false;
    const norm = (s) => String(s || "")
      .replace(/^\s*(?:\(Recommended\)|（推荐）)\s*/i, "")
      .replace(/\s+/g, " ")
      .trim()
      .toLowerCase();
    const o = norm(optText);
    const a = norm(answerText);
    if (!o || !a) return false;
    if (a === o) return true;
    const parts = a.split(/\s*[,，;；\n]\s*/).filter(Boolean);
    return parts.some((p) => p === o);
  }

  function parseSubagentCreatedJson(body) {
    const m = /Created the following subagent:\s*(\{[\s\S]*?\})\s*(?:\n([\s\S]*))?$/.exec(String(body || "").trim());
    if (!m) return null;
    try {
      const info = JSON.parse(m[1]);
      if (info && typeof info === "object" && info.conversationId) {
        return {
          conversationId: String(info.conversationId),
          shortId: String(info.conversationId).slice(0, 8),
          note: String(m[2] || "").trim(),
        };
      }
    } catch (_e) { /* ignore */ }
    return null;
  }

  function repeatSignature(s) {
    if (!s || !s.tool) return "";
    const t = s.tool;
    const v = t.verb || "";
    const a = t.args && typeof t.args === "object" ? t.args : {};
    if (v === "manage_task") {
      return `manage_task:${String(a.Action || "").toLowerCase()}:${String(a.TaskId || "")}`;
    }
    if (v === "await") {
      return `await:${String(a.taskId || "")}`;
    }
    if (t.category === "execute" || t.category === "test") {
      const cmd = String(t.command || t.target || "").replace(/\s+/g, " ").trim();
      return cmd ? `exec:${cmd}` : "";
    }
    if (t.category === "search") {
      const q = String(t.query || t.target || "").trim();
      return q ? `search:${q}` : "";
    }
    if (t.category === "web") {
      const target = String(t.query || t.url || t.target || "").trim();
      return target ? `web:${v}:${target}` : "";
    }
    return "";
  }

  function renderToolRowSummary(s, diff, q, ctx) {
    const t = s.tool || {};
    const cat = t.category || "execute";
    const verb = t.verb || "";
    const a = t.args && typeof t.args === "object" ? t.args : {};
    const deltaMap = (ctx && ctx.stepsDeltaMap) || {};

    if (cat === "read" || cat === "write") {
      const { name, dir } = splitPathParts(t.target);
      const isNewWrite = cat === "write" && !diff && (typeof a.Content === "string" || typeof a.content === "string" || typeof a.file_text === "string");
      const verbLabel = cat === "read" ? L("读取", "Read") : (isNewWrite ? L("写入", "Write") : L("编辑", "Edit"));
      const ext = fileExtBadge(t.target);
      const extPill = ext ? `<span class="kt-ext-badge mono is-${ext.cls}">${esc(ext.label)}</span>` : "";
      const rangePill = t.lineRange ? `<span class="kt-tcc-range mono">${esc(t.lineRange)}</span>` : "";
      const newPill = isNewWrite ? `<span class="kt-tcc-pill is-new">${L("新建", "New")}</span>` : "";
      const dirEl = dir ? `<span class="kt-tcc-dir mono ellipsis">${hl(dir, q)}</span>` : "";
      return `<span class="kt-tcc-name">${esc(verbLabel)}</span>
        ${extPill}
        ${name ? `<span class="kt-tcc-file mono" role="button" tabindex="0" data-action="toggle-file-footprint" data-file="${attr(t.target)}" title="${attr(L("点击高亮该文件的所有读取与编辑", "Highlight file footprint"))}">${hl(name, q)}</span>` : ""}
        ${rangePill}${newPill}${dirEl}`;
    }

    if (cat === "execute" || cat === "test") {
      if (verb === "manage_task") {
        const act = String(a.Action || "").trim();
        const tid = String(a.TaskId || "").split("/").pop() || "";
        return `<span class="kt-tcc-name">${esc(L("任务管理", "Task"))}</span>
          <span class="kt-tcc-pill is-cmd mono">${esc(act || "status")}</span>
          ${tid ? `<span class="kt-tcc-dir mono ellipsis">${esc(tid)}</span>` : ""}`;
      }
      if (verb === "killshell" || verb === "kill_shell") {
        const sid = String(a.shell_id || a.shellId || a.id || t.target || "").trim();
        return `<span class="kt-tcc-name">${esc(L("终止进程", "Kill"))}</span>
          ${sid ? `<span class="kt-tcc-pill is-cmd mono">${esc(sid)}</span>` : ""}`;
      }
      if (verb === "await") {
        const tid = String(a.taskId || a.task_id || t.target || "").trim();
        const rgx = typeof a.regex === "string" && a.regex.trim() ? a.regex.trim() : "";
        return `<span class="kt-tcc-name">${esc(L("等待任务", "Await"))}</span>
          ${tid ? `<span class="kt-tcc-pill is-cmd mono">${esc(tid)}</span>` : ""}
          ${rgx ? `<span class="kt-tcc-dir mono ellipsis">${hl(clip(rgx, 42), q)}</span>` : ""}`;
      }
      if (/^mcp__/i.test(verb)) {
        const shortLbl = t.label || t.raw || L("工具", "Tool");
        const argVal = t.command || t.target || "";
        return `<span class="kt-tcc-name" title="${attr(t.raw || "")}">${esc(shortLbl)}</span>
          ${argVal ? `<span class="kt-tcc-cmd mono ellipsis">${hl(clip(argVal, 90), q)}</span>` : ""}`;
      }
      const cmdLine = clip(String(t.command || t.target || "").replace(/\s+/g, " "), 110);
      const lbl = cat === "test" ? L("测试", "Test") : L("终端", "Shell");
      const sum = t.summary && t.summary !== cmdLine ? `<span class="kt-tcc-dir ellipsis">${esc(clip(t.summary, 42))}</span>` : "";
      return `<span class="kt-tcc-name">${esc(lbl)}</span>
        ${cmdLine ? `<span class="kt-tcc-cmd mono ellipsis">$ ${hl(cmdLine, q)}</span>` : ""}
        ${sum}`;
    }

    if (cat === "search") {
      const qTxt = clip(t.query || t.target || "", 90);
      const scope = splitPathParts(a.targetDirectory || a.path || "").name;
      return `<span class="kt-tcc-name">${esc(L("检索", "Search"))}</span>
        ${qTxt ? `<span class="kt-tcc-pill mono ellipsis">${hl(qTxt, q)}</span>` : ""}
        ${scope ? `<span class="kt-tcc-dir mono ellipsis">${esc(scope)}</span>` : ""}`;
    }

    if (cat === "web") {
      const isFetch = /fetch|read_url|open_url/.test(verb);
      const lbl = isFetch ? L("抓取", "Fetch") : L("搜索", "Web");
      const display = isFetch ? (t.url || t.target) : (t.query || t.target);
      return `<span class="kt-tcc-name">${esc(lbl)}</span>
        ${display ? `<span class="kt-tcc-target ellipsis">${hl(clip(display, 100), q)}</span>` : ""}`;
    }

    if (cat === "plan") {
      if (verb === "update_steps" || verb === "todowrite" || verb === "updatetodos" || verb === "todo_write") {
        const list = Array.isArray(a.steps) ? a.steps : (Array.isArray(a.todos) ? a.todos : []);
        const normList = list.map(extractTodoItem).filter((x) => x.title);
        const delta = deltaMap[s.sid];
        const done = delta ? delta.doneCount : normList.filter((x) => x.status === "done").length;
        const total = delta ? delta.totalCount : normList.length;
        const prog = total ? `<span class="kt-tcc-pill is-prog mono">${done}/${total}</span>` : "";
        let txt = "";
        if (delta && !delta.isInitial && delta.newlyDone.length && delta.newlyActive.length) {
          txt = `✓ ${clip(delta.newlyDone[0], 24)} → ● ${clip(delta.newlyActive[0], 24)}`;
        } else if (delta && !delta.isInitial && delta.newlyDone.length) {
          txt = `✓ ${clip(delta.newlyDone[0], 48)}`;
        } else if (delta && !delta.isInitial && delta.newlyActive.length) {
          txt = `● ${clip(delta.newlyActive[0], 48)}`;
        } else {
          const active = normList.find((x) => x.status === "in_progress");
          txt = active ? active.title : (done === total && total ? L("全部完成", "All done") : "");
        }
        return `<span class="kt-tcc-name">${esc(L("步骤", "Steps"))}</span>${prog}${txt ? `<span class="kt-tcc-target ellipsis">${hl(clip(txt, 80), q)}</span>` : ""}`;
      }
      if (verb === "update_focus") {
        return `<span class="kt-tcc-name">${esc(L("焦点", "Focus"))}</span><span class="kt-tcc-target ellipsis">${hl(clip(t.target || "", 96), q)}</span>`;
      }
      const lbl = verb === "exit_plan_mode" ? L("方案", "Plan") : L("进入规划", "Plan mode");
      return `<span class="kt-tcc-name">${esc(lbl)}</span><span class="kt-tcc-target ellipsis">${hl(clip(t.target || "", 96), q)}</span>`;
    }

    if (cat === "agent") {
      if (verb === "ask_question" || verb === "askuserquestion" || verb === "ask_user_question") {
        return `<span class="kt-tcc-name">${esc(L("提问", "Ask"))}</span><span class="kt-tcc-target ellipsis">${hl(clip(t.target || "", 96), q)}</span>`;
      }
      if (verb === "send_message") {
        return `<span class="kt-tcc-name">${esc(L("消息", "Message"))}</span>
          ${a.Recipient ? `<span class="kt-tcc-pill is-role">→ ${esc(clip(String(a.Recipient), 28))}</span>` : ""}
          <span class="kt-tcc-target ellipsis">${hl(clip(typeof a.Message === "string" ? a.Message : "", 80), q)}</span>`;
      }
      if (verb === "manage_subagents") {
        return `<span class="kt-tcc-name">${esc(L("子智能体", "Subagents"))}</span><span class="kt-tcc-pill mono">${esc(String(a.Action || ""))}</span>`;
      }
      const role = typeof a.Role === "string" ? a.Role : (typeof a.subagent_type === "string" ? a.subagent_type : "");
      const rawPrev = a.task ?? a.Prompt ?? a.instruction ?? a.description ?? "";
      const preview = (typeof rawPrev === "string" ? rawPrev : "").replace(/\s+/g, " ").trim();
      return `<span class="kt-tcc-name">${esc(L("委派", "Delegate"))}</span>
        ${role ? `<span class="kt-tcc-pill is-role">${esc(clip(role, 28))}</span>` : ""}
        ${preview ? `<span class="kt-tcc-target ellipsis">${hl(clip(preview, 80), q)}</span>` : ""}`;
    }

    const fallbackSub = t.target || firstLine(t.inputText || "");
    return `<span class="kt-tcc-name">${hl(t.label || t.raw || L("工具", "Tool"), q)}</span>
      ${fallbackSub && !/^\{\s*↵?$/.test(fallbackSub) ? `<span class="kt-tcc-target mono ellipsis">${hl(fallbackSub, q)}</span>` : ""}`;
  }

  function renderToolExpandedBody(run, s, diff, q, ctx, preCleaned, preTestSum) {
    const t = s.tool || {};
    const cat = t.category || "execute";
    const verb = t.verb || "";
    const a = t.args && typeof t.args === "object" ? t.args : {};
    const cleaned = preCleaned || parseCleanToolOutput(s.observation || "", cat, verb);
    const thought = s.reasoning ? `<div class="kt-tcc-thought"><span class="kt-tcc-thought-lbl">${L("思考", "Thought")}</span><p>${hl(s.reasoning, q)}</p></div>` : "";
    const tr = renderThreadTranslation(run, s);
    const deltaMap = (ctx && ctx.stepsDeltaMap) || {};

    if (cat === "read") {
      const titlePath = t.target || L("文件", "File");
      const ext = fileExtBadge(titlePath);
      const isMd = Boolean(ext && ext.ext === "md" || ext && ext.ext === "markdown");
      const mdMode = isMd ? (state.readPreviewMode[s.sid] || "raw") : "raw";
      const extPill = ext ? `<span class="kt-ext-badge mono is-${ext.cls}">${esc(ext.label)}</span>` : "";
      const mdToggle = isMd
        ? `<button class="kt-md-toggle" type="button" data-action="toggle-read-md" data-sid="${s.sid}">${mdMode === "md" ? L("源码", "Raw") : L("渲染", "Preview")}</button>`
        : "";
      let bodyHtml = `<div class="kt-tcc-no-obs">${L("（无内容）", "(empty)")}</div>`;
      const effectiveStart = t.startLine || cleaned.readStartLine || null;
      let rangeNote = t.lineRange || (cleaned.readStartLine ? (cleaned.readEndLine ? `#L${cleaned.readStartLine}-${cleaned.readEndLine}` : `#L${cleaned.readStartLine}`) : "");
      if (cleaned.body) {
        if (mdMode === "md") {
          const stripped = cleaned.body.replace(/^Showing lines \d+-\d+ of \d+\s*\n/, "");
          bodyHtml = `<div class="kt-file-md kt-prose">${renderThreadMarkdown(stripped, q)}</div>`;
        } else {
          const numbered = renderNumberedCode(cleaned.body, effectiveStart, q);
          if (numbered.rangeNote) rangeNote = numbered.rangeNote;
          bodyHtml = numbered.html;
        }
      }
      const outHtml = `<div class="kt-file-card">
        <div class="kt-file-head">
          ${extPill || iconSvg("file", 12)}
          <span class="kt-file-path mono ellipsis" role="button" tabindex="0" data-action="toggle-file-footprint" data-file="${attr(titlePath)}" title="${attr(titlePath)}">${esc(titlePath)}</span>
          ${rangeNote ? `<span class="kt-tcc-range mono">${esc(rangeNote)}</span>` : ""}
          ${mdToggle}
          <span class="kt-file-meta mono">${T.formatChars(cleaned.body.length)}</span>
          <button class="code-copy" type="button" data-action="copy-step-obs" data-sid="${s.sid}">${iconSvg("copy", 11)} ${L("复制", "Copy")}</button>
        </div>
        ${bodyHtml}
      </div>`;
      return `${thought}${outHtml}${tr}`;
    }

    if (cat === "write") {
      if (diff) {
        const shortNote = cleaned.body && cleaned.body.length <= 240 ? `<div class="kt-write-note mono">${esc(cleaned.body.trim())}</div>` : "";
        return `${thought}${renderDiffBlock(diff, q, s.sid)}${shortNote}${tr}`;
      }
      const newContent = typeof a.Content === "string" ? a.Content : (typeof a.content === "string" ? a.content : (typeof a.file_text === "string" ? a.file_text : ""));
      if (newContent) {
        const lineCnt = newContent.split(/\r?\n/).length;
        const titlePath = t.target || L("新文件", "New file");
        const ext = fileExtBadge(titlePath);
        const extPill = ext ? `<span class="kt-ext-badge mono is-${ext.cls}">${esc(ext.label)}</span>` : "";
        const numbered = renderNumberedCode(newContent, 1, q);
        return `${thought}<div class="kt-file-card is-new">
          <div class="kt-file-head">
            ${extPill || iconSvg("file-plus", 12)}
            <span class="kt-file-path mono ellipsis" role="button" tabindex="0" data-action="toggle-file-footprint" data-file="${attr(titlePath)}" title="${attr(titlePath)}">${esc(titlePath)}</span>
            <span class="kt-tcc-pill is-new mono">+${lineCnt} ${L("行", "lines")}</span>
            <button class="code-copy" type="button" data-action="copy-step-input" data-sid="${s.sid}">${iconSvg("copy", 11)} ${L("复制", "Copy")}</button>
          </div>
          ${numbered.html}
        </div>${tr}`;
      }
      if (Array.isArray(a.changes) && a.changes.length) {
        const itemsHtml = a.changes.map((ch) => {
          if (!ch || typeof ch !== "object") return "";
          const fp = String(ch.path || t.target || "");
          const kind = String(ch.kind || "update");
          const ext = fileExtBadge(fp);
          return `<div class="kt-file-head">
            ${ext ? `<span class="kt-ext-badge mono is-${ext.cls}">${esc(ext.label)}</span>` : iconSvg("file", 12)}
            <span class="kt-file-path mono ellipsis" role="button" tabindex="0" data-action="toggle-file-footprint" data-file="${attr(fp)}" title="${attr(fp)}">${esc(fp)}</span>
            <span class="kt-tcc-pill mono">${esc(kind)}</span>
          </div>`;
        }).join("");
        return `${thought}<div class="kt-file-card">${itemsHtml}</div>${tr}`;
      }
    }

    if (cat === "execute" || cat === "test") {
      const cmd = t.command || t.target || "";
      const testSum = preTestSum || (cat === "test" ? parseTestRunSummary(cleaned.body, cleaned.exitCode) : null);
      const exitBadge = cleaned.exitCode != null
        ? `<span class="kt-term-exit mono">exit ${cleaned.exitCode}</span>`
        : "";
      const durBadge = cleaned.durationLabel
        ? `<span class="kt-term-exit mono">${esc(cleaned.durationLabel)}</span>`
        : "";
      const lines = cleaned.body ? cleaned.body.split("\n") : [];
      const foldResetBtn = (lines.length > 25 && state.expandedTermOutputs[s.sid])
        ? `<button class="kt-md-toggle" type="button" data-action="expand-term-output" data-sid="${s.sid}">${L("收起输出", "Fold")}</button>`
        : "";
      let testPinHtml = "";
      if (testSum && !testSum.isPass && testSum.failureBlock) {
        testPinHtml = `<details class="kt-test-fail-pin" open>
          <summary>${esc(testSum.label)} · ${L("失败摘要", "Failure summary")}</summary>
          <pre class="kt-term-pre is-pin">${hl(testSum.failureBlock, q)}</pre>
        </details>`;
      }
      const outBody = cleaned.body
        ? renderFoldableTerminalBody(cleaned.body, q, s.sid)
        : `<div class="kt-term-empty">${L("（无输出）", "(no output)")}</div>`;
      return `${thought}<div class="kt-term-card ${cat === "test" ? "is-test" : ""}">
        <div class="kt-term-head">
          <span class="kt-term-prompt mono">$</span>
          <code class="kt-term-cmd mono">${hl(cmd || t.raw, q)}</code>
          ${foldResetBtn}
          ${durBadge}
          ${exitBadge}
          <button class="code-copy" type="button" data-action="copy-step-input" data-sid="${s.sid}" title="${L("复制命令", "Copy command")}">${iconSvg("copy", 11)}</button>
        </div>
        ${testPinHtml}
        ${outBody}
      </div>${tr}`;
    }

    if (cat === "search") {
      const qTxt = t.query || t.target || "";
      const scope = String(a.targetDirectory || a.path || "").trim();
      const outBody = cleaned.body
        ? `<pre class="kt-file-pre">${hl(cleaned.body, q)}</pre>`
        : `<div class="kt-tcc-no-obs">${L("（无匹配）", "(no matches)")}</div>`;
      return `${thought}<div class="kt-search-card">
        <div class="kt-file-head">
          ${iconSvg("search", 12)}
          <span class="kt-file-path mono ellipsis">${hl(qTxt || t.raw, q)}</span>
          ${scope ? `<span class="kt-tcc-dir mono">${esc(scope)}</span>` : ""}
          <button class="code-copy" type="button" data-action="copy-step-obs" data-sid="${s.sid}">${iconSvg("copy", 11)} ${L("复制", "Copy")}</button>
        </div>
        ${outBody}
      </div>${tr}`;
    }

    if (cat === "web") {
      const head = t.query || t.url || t.target || "";
      const splitRes = splitWebSearchSources(cleaned.body);
      let mainBody = splitRes.mainBody;
      let sources = splitRes.sources;
      let sourceByNum = splitRes.sourceByNum;
      if (!sources.length && Array.isArray(cleaned.webReferences) && cleaned.webReferences.length) {
        const grouped = [];
        const keyToIdx = new Map();
        const byNum = {};
        for (const r of cleaned.webReferences) {
          let gIdx = keyToIdx.get(r.url);
          if (gIdx === undefined) {
            gIdx = grouped.length;
            keyToIdx.set(r.url, gIdx);
            grouped.push({ nums: [r.num], label: r.label, url: r.url, displayNum: `[${r.num}]` });
          } else if (!grouped[gIdx].nums.includes(r.num)) {
            grouped[gIdx].nums.push(r.num);
          }
          byNum[r.num] = { num: r.num, label: grouped[gIdx].label, url: r.url, groupIdx: gIdx };
        }
        for (const g of grouped) g.displayNum = formatSourceNumsLabel(g.nums);
        sources = grouped;
        sourceByNum = byNum;
      }
      const bodyMd = mainBody ? renderThreadMarkdown(mainBody, q, { sourceByNum }) : `<p class="kt-empty-text">${L("（无返回内容）", "(no content)")}</p>`;
      const srcHtml = sources.length
        ? `<div class="kt-web-sources"><span class="kt-src-label">${L("来源", "Sources")}</span>${sources.map((src, idx) => {
            const href = safeHrefFromEscaped(esc(src.url));
            if (!href) return "";
            return `<a class="kt-src-pill" data-src-grp="${idx}" href="${href}" target="_blank" rel="noopener noreferrer" title="${href}"><span class="kt-src-num mono">${esc(src.displayNum)}</span><span class="ellipsis">${esc(src.label)}</span></a>`;
          }).join("")}</div>`
        : "";
      return `${thought}<div class="kt-web-card">
        <div class="kt-file-head">
          ${iconSvg("globe", 12)}
          <span class="kt-file-path ellipsis" title="${attr(head)}">${hl(head, q)}</span>
          <button class="code-copy" type="button" data-action="copy-step-obs" data-sid="${s.sid}">${iconSvg("copy", 11)} ${L("复制", "Copy")}</button>
        </div>
        <div class="kt-web-body kt-prose">${bodyMd}</div>
        ${srcHtml}
      </div>${tr}`;
    }

    if (cat === "plan") {
      if (verb === "update_steps" || verb === "todowrite" || verb === "updatetodos" || verb === "todo_write") {
        const list = Array.isArray(a.steps) ? a.steps : (Array.isArray(a.todos) ? a.todos : []);
        const delta = deltaMap[s.sid];
        const justDoneSet = new Set(delta && !delta.isInitial ? delta.newlyDone.map((x) => x.toLowerCase()) : []);
        const justActiveSet = new Set(delta && !delta.isInitial ? delta.newlyActive.map((x) => x.toLowerCase()) : []);
        const mark = (st) => {
          if (st === "done") return { ch: "✓", cls: "is-done" };
          if (st === "in_progress") return { ch: "●", cls: "is-active" };
          if (st === "failed") return { ch: "✕", cls: "is-failed" };
          if (st === "skipped") return { ch: "–", cls: "is-skip" };
          return { ch: "○", cls: "is-pending" };
        };
        const rows = list.map((it) => {
          const { title: lbl, status: st } = extractTodoItem(it);
          const m = mark(st);
          const low = lbl.toLowerCase();
          const dTag = justDoneSet.has(low)
            ? `<span class="kt-cl-delta is-done">${L("刚完成", "Done")}</span>`
            : (justActiveSet.has(low) ? `<span class="kt-cl-delta is-active">${L("开始", "Now")}</span>` : "");
          return `<li class="kt-cl-item ${m.cls}"><span class="kt-cl-mark">${m.ch}</span><span>${hl(lbl, q)}</span>${dTag}</li>`;
        }).join("");
        return `${thought}<ul class="kt-checklist">${rows}</ul>${tr}`;
      }
      if (verb === "exit_plan_mode" && typeof a.plan === "string" && a.plan.trim()) {
        return `${thought}<div class="kt-plan-card kt-prose">${renderThreadMarkdown(a.plan, q)}</div>${tr}`;
      }
      if (verb === "update_focus") {
        return `${thought}<div class="kt-focus-note">${iconSvg("compass", 12)}<span>${hl(t.target || "", q)}</span></div>${tr}`;
      }
      if (verb === "enter_plan_mode" && typeof a.reason === "string" && a.reason.trim()) {
        return `${thought}<div class="kt-focus-note">${iconSvg("compass", 12)}<span>${hl(a.reason, q)}</span></div>${tr}`;
      }
    }

    if (cat === "agent") {
      if ((verb === "ask_question" || verb === "askuserquestion" || verb === "ask_user_question") && Array.isArray(a.questions)) {
        const ansByIdx = {};
        if (cleaned.body) {
          for (const ln of cleaned.body.split("\n")) {
            const am = /^A(\d+)\s*:\s*(.+)$/i.exec(ln.trim());
            if (am) ansByIdx[Number(am[1]) - 1] = am[2].trim();
          }
        }
        const hasStructuredAns = Object.keys(ansByIdx).length > 0;
        const qHtml = a.questions.map((qq, qi) => {
          if (!qq || typeof qq !== "object") return "";
          const ansText = ansByIdx[qi] || "";
          let matchedAny = false;
          const opts = Array.isArray(qq.options)
            ? `<div class="kt-qa-opts">${qq.options.map((o) => {
                const { label: oStr, desc: oDesc } = formatQaOption(o);
                if (!oStr) return "";
                const chosen = ansText && optionMatchesAnswer(oStr, ansText);
                if (chosen) matchedAny = true;
                return `<span class="kt-qa-opt ${chosen ? "is-chosen" : ""}" ${oDesc ? `title="${attr(oDesc)}"` : ""}>${chosen ? "✓ " : ""}${esc(oStr)}</span>`;
              }).join("")}</div>`
            : "";
          const customHtml = (ansText && !matchedAny)
            ? `<div class="kt-qa-custom">✓ ${esc(ansText)}</div>`
            : "";
          return `<div class="kt-qa-item"><div class="kt-qa-q">${hl(typeof qq.question === "string" ? qq.question : "", q)}</div>${opts}${customHtml}</div>`;
        }).join("");
        const ansHtml = (!hasStructuredAns && cleaned.body)
          ? `<div class="kt-qa-ans"><span class="kt-qa-lbl">${L("回答", "Answer")}</span><span>${hl(cleaned.body, q)}</span></div>`
          : "";
        return `${thought}<div class="kt-qa-card">${qHtml}${ansHtml}</div>${tr}`;
      }
      const sender = s.agentName || (run && run.agent && run.agent !== "generic" ? run.agent : "Coordinator");
      const role = typeof a.Role === "string" ? a.Role : (typeof a.Recipient === "string" ? a.Recipient : (typeof a.subagent_type === "string" ? a.subagent_type : (typeof a.TypeName === "string" ? a.TypeName : "")));
      const rawPrompt = a.task ?? a.Prompt ?? a.Message ?? a.instruction ?? a.prompt ?? "";
      const prompt = (typeof rawPrompt === "string" ? rawPrompt : (rawPrompt ? JSON.stringify(rawPrompt, null, 2) : "")).trim();
      const canClampPrompt = prompt.length > 180 || prompt.split("\n").length > 2;
      const promptOpen = Boolean(state.expandedAgentPrompts[s.sid]);
      const createdSub = parseSubagentCreatedJson(cleaned.body);
      let respHtml = "";
      if (createdSub) {
        respHtml = `<div class="kt-agent-resp is-meta"><span class="kt-tcc-pill mono">subagent · ${esc(createdSub.shortId)}</span>${createdSub.note ? `<span class="kt-tcc-dir">${esc(clip(createdSub.note, 80))}</span>` : ""}</div>`;
      } else if (cleaned.body) {
        respHtml = `<div class="kt-agent-resp kt-prose">${renderThreadMarkdown(cleaned.body, q)}</div>`;
      }
      const nestedSteps = Array.isArray(a.sub_steps) ? a.sub_steps : (Array.isArray(a.messages) ? a.messages : null);
      const subtraceHtml = nestedSteps && nestedSteps.length
        ? `<details class="kt-subtrace"><summary>${L(`嵌套子轨迹 (${nestedSteps.length} 步)`, `Sub-trace (${nestedSteps.length} steps)`)}</summary><pre class="kt-term-pre">${esc(JSON.stringify(nestedSteps.slice(0, 12), null, 2))}</pre></details>`
        : "";
      return `${thought}<div class="kt-agent-card">
        ${role ? `<div class="kt-agent-head"><span class="kt-agent-route">${esc(sender)} →</span><span class="kt-tcc-pill is-role">${esc(String(role))}</span>${a.Model ? `<span class="kt-tcc-dir mono">${esc(String(a.Model))}</span>` : ""}</div>` : ""}
        ${prompt ? `<div class="kt-agent-prompt kt-prose ${canClampPrompt && !promptOpen ? "is-clamped" : ""}">${renderThreadMarkdown(prompt, q)}</div>${canClampPrompt ? `<button class="kt-inline-toggle" type="button" data-action="toggle-agent-prompt" data-sid="${s.sid}">${promptOpen ? L("收起指令", "Collapse prompt") : L("展开指令", "Expand prompt")}</button>` : ""}` : ""}
        ${respHtml}
        ${subtraceHtml}
      </div>${tr}`;
    }

    const inputPart = diff
      ? renderDiffBlock(diff, q, s.sid)
      : renderCodeCard(t.raw || "Tool Call", hl(t.inputText || L("(无参数)", "(no arguments)"), q), { copy: "copy-step-input", sid: s.sid });
    const outputPart = cleaned.body
      ? renderCodeCard(`${L("输出", "Output")} · ${T.formatChars(cleaned.body.length)}`, hl(cleaned.body, q), { copy: "copy-step-obs", sid: s.sid })
      : `<div class="kt-tcc-no-obs">${L("（无输出）", "(no output)")}</div>`;
    return `${thought}${inputPart}${outputPart}${tr}`;
  }

  function renderFocusDivider(run, s, q, solo) {
    const selected = state.selectedStepSid === s.sid;
    const text = clip(String((s.tool && s.tool.target) || s.summary || ""), 96);
    return `<div class="kt-focus-divider step-item ${selected ? "is-selected" : ""} ${solo ? "is-solo" : ""}" data-sid="${s.sid}" data-action="select-step" role="button" tabindex="0">
      <span class="kt-fd-line" aria-hidden="true"></span>
      <span class="kt-fd-pill">${iconSvg("compass", 11)}<span class="ellipsis">${hl(text, q)}</span><span class="kt-fd-sid mono">${sidText(s.sid)}</span></span>
      <span class="kt-fd-line" aria-hidden="true"></span>
    </div>`;
  }

  function renderThreadToolCard(run, s, q, inGroup, ctx) {
    const selected = state.selectedStepSid === s.sid;
    const expanded = state.expandedSid === s.sid;
    const info = kindInfo(s);
    const status = (s.result && s.result.status) || "ok";
    const bm = bookmarkFor(run, s);
    const diff = extractToolDiff(s);
    const canTranslate = ((state.plugins.slots || {}).step_actions || []).includes("translate");
    const cleaned = parseCleanToolOutput(s.observation || "", s.tool && s.tool.category, s.tool && s.tool.verb);
    const testSum = (s.tool && s.tool.category === "test") ? parseTestRunSummary(cleaned.body, cleaned.exitCode) : null;
    const statusBadge = status === "empty"
      ? `<span class="kt-tcc-badge is-empty">${L("空结果", "Empty")}</span>`
      : "";
    const testPill = testSum
      ? `<span class="kt-tcc-test mono ${testSum.isPass ? "is-pass" : "is-fail"}">${esc(testSum.label)}</span>`
      : "";
    const durPill = (!testSum && cleaned.durationLabel)
      ? `<span class="kt-tcc-dur mono">${esc(cleaned.durationLabel)}</span>`
      : "";
    const diffBadge = diff ? `<span class="kt-diff-stats inline mono"><span class="kt-diff-add">+${diff.adds}</span><span class="kt-diff-del">-${diff.dels}</span></span>` : "";
    const fpHit = Boolean(ctx && ctx.activeFootprint && stepTouchesFile(s, ctx.activeFootprint));

    let bodyHtml = "";
    if (expanded) {
      const mode = state.expandViews[s.sid] || "render";
      const safeMode = ["render", "table", "json"].includes(mode) ? mode : "render";
      let inner = "";
      if (safeMode === "table") {
        inner = `<div class="expand-table-wrap"><table class="kv-table"><thead><tr><th>${L("字段", "Field")}</th><th>${L("值", "Value")}</th></tr></thead><tbody>${flattenStepToKvRows(stepPayloadForJson(run, s)).map((r) => `<tr><td class="mono">${esc(r.key)}</td><td>${hl(r.value, q)}</td></tr>`).join("")}</tbody></table></div>`;
      } else if (safeMode === "json") {
        inner = `<div class="expand-json-wrap"><div class="expand-pane-bar"><span class="mono">JSON · ${sidText(s.sid)}</span><button class="code-copy" type="button" data-action="copy-step-json" data-sid="${s.sid}">${iconSvg("copy", 12)} ${L("复制", "Copy")}</button></div><pre class="expand-json-pre">${highlightJson(stepPayloadForJson(run, s))}</pre></div>`;
      } else {
        inner = renderToolExpandedBody(run, s, diff, q, ctx, cleaned, testSum);
      }
      bodyHtml = `<div class="kt-tcc-body">${inner}</div>`;
    }

    const classes = ["kt-tcc", "step-item", `cat-${info.cls}`, inGroup ? "is-in-group" : "is-solo kt-card is-tool-solo", selected ? "is-selected" : "", expanded ? "is-expanded" : "", bm ? "is-bookmarked" : "", fpHit ? "is-footprint-hit" : ""].filter(Boolean).join(" ");
    return `<div class="${classes}" data-sid="${s.sid}" data-status="${attr(status === "error" ? "ok" : status)}">
      ${inGroup ? `<span class="kt-tcc-dot" aria-hidden="true"></span>` : ""}
      <div class="kt-tcc-head step-row" role="button" tabindex="0" aria-expanded="${expanded}" data-action="toggle-thread-step" data-sid="${s.sid}">
        <span class="kt-tcc-ico" aria-hidden="true">${iconSvg(info.icon, 12)}</span>
        ${renderToolRowSummary(s, diff, q, ctx)}
        <span class="kt-tcc-end">
          ${testPill}
          ${diffBadge}
          ${statusBadge}
          ${durPill}
          <span class="kt-tcc-sid mono">${sidText(s.sid)}</span>
          ${canTranslate ? `<button class="row-action-btn translate-row-btn" type="button" data-action="quick-translate" data-sid="${s.sid}" title="${L("双语翻译", "Translate")}">${iconSvg("languages", 12)}</button>` : ""}
          <button class="row-action-btn bm-btn ${bm ? "is-on" : ""}" type="button" data-action="toggle-bookmark" data-sid="${s.sid}" title="${bm ? L("移除书签", "Remove bookmark") : L("添加书签", "Add bookmark")} (B)">${iconSvg("bookmark", 12)}</button>
          <span class="kt-tcc-chev" aria-hidden="true">${iconSvg("chev-r", 12)}</span>
        </span>
      </div>
      ${bodyHtml}
    </div>`;
  }

  function buildToolRailEntries(groupKey, steps) {
    const entries = [];
    let i = 0;
    while (i < steps.length) {
      const s = steps[i];
      if (s.tool && s.tool.verb === "update_focus") {
        entries.push({ kind: "focus", step: s, steps: [s] });
        i += 1;
        continue;
      }
      if (s.tool && s.tool.category === "read") {
        const fp = normalizeFileFootprintPath(s.tool.target);
        if (fp) {
          let j = i + 1;
          while (j < steps.length && steps[j].tool && steps[j].tool.category === "read" && normalizeFileFootprintPath(steps[j].tool.target) === fp) {
            j += 1;
          }
          if (j - i >= 2) {
            const slice = steps.slice(i, j);
            entries.push({ kind: "read-cluster", key: `${groupKey}:rc:${slice[0].sid}`, file: slice[0].tool.target, steps: slice });
            i = j;
            continue;
          }
        }
      }
      const sig = repeatSignature(s);
      if (sig) {
        let j = i + 1;
        while (j < steps.length && repeatSignature(steps[j]) === sig) {
          j += 1;
        }
        if (j - i >= 2) {
          const slice = steps.slice(i, j);
          entries.push({ kind: "repeat-cluster", key: `${groupKey}:rp:${slice[0].sid}`, steps: slice });
          i = j;
          continue;
        }
      }
      entries.push({ kind: "step", step: s, steps: [s] });
      i += 1;
    }
    return entries;
  }

  function renderClusterEntry(run, entry, q, ctx, playheadSid) {
    const slice = entry.steps;
    const isRead = entry.kind === "read-cluster";
    const map = isRead ? state.expandedReadClusters : state.expandedRepeatClusters;
    const action = isRead ? "toggle-read-cluster" : "toggle-repeat-cluster";
    const containsActive = slice.some((s) => s.sid === state.selectedStepSid || s.sid === state.expandedSid || (playheadSid && s.sid === playheadSid));
    const isOpen = Boolean(map[entry.key] || containsActive);
    const first = slice[0];
    const last = slice[slice.length - 1];
    const info = kindInfo(first);
    const rangeTxt = `${sidText(first.sid)}–${sidText(last.sid)}`;
    const fpHit = Boolean(ctx && ctx.activeFootprint && slice.some((s) => stepTouchesFile(s, ctx.activeFootprint)));

    let headMiddle = "";
    if (isRead) {
      const { name, dir } = splitPathParts(entry.file);
      const ext = fileExtBadge(entry.file);
      const extPill = ext ? `<span class="kt-ext-badge mono is-${ext.cls}">${esc(ext.label)}</span>` : "";
      const starts = slice.map((s) => s.tool && s.tool.startLine).filter((n) => Number.isFinite(n) && n > 0);
      const ends = slice.map((s) => s.tool && s.tool.endLine).filter((n) => Number.isFinite(n) && n > 0);
      const spanTxt = (starts.length && ends.length)
        ? `#L${Math.min(...starts)}-${Math.max(...ends)}`
        : `${slice.length} ${L("段", "segs")}`;
      headMiddle = `<span class="kt-tcc-name">${esc(L("读取", "Read"))}</span>
        ${extPill}
        <span class="kt-tcc-file mono" role="button" tabindex="0" data-action="toggle-file-footprint" data-file="${attr(entry.file)}">${hl(name, q)}</span>
        <span class="kt-tcc-count mono">×${slice.length}</span>
        <span class="kt-tcc-range mono">${esc(spanTxt)}</span>
        ${dir ? `<span class="kt-tcc-dir mono ellipsis">${hl(dir, q)}</span>` : ""}`;
    } else {
      headMiddle = `${renderToolRowSummary(first, null, q, ctx)}<span class="kt-tcc-count mono">×${slice.length}</span>`;
    }

    const headHtml = `<div class="kt-tcc is-in-group is-cluster cat-${info.cls} ${isOpen ? "is-expanded" : ""} ${fpHit ? "is-footprint-hit" : ""}" data-sid="${first.sid}">
      <span class="kt-tcc-dot" aria-hidden="true"></span>
      <div class="kt-tcc-head step-row" role="button" tabindex="0" aria-expanded="${isOpen}" data-action="${action}" data-ckey="${attr(entry.key)}">
        <span class="kt-tcc-ico" aria-hidden="true">${iconSvg(info.icon, 12)}</span>
        ${headMiddle}
        <span class="kt-tcc-end">
          <span class="kt-tcc-sid mono">${rangeTxt}</span>
          <span class="kt-tcc-chev" aria-hidden="true">${iconSvg("chev-r", 12)}</span>
        </span>
      </div>
    </div>`;
    if (!isOpen) return headHtml;
    const childrenHtml = slice.map((s) => renderThreadToolCard(run, s, q, true, ctx)).join("");
    return `<div class="kt-cluster-wrap">${headHtml}<div class="kt-cluster-children">${childrenHtml}</div></div>`;
  }

  function renderThreadToolGroup(run, group, q, ctx) {
    const steps = group.steps;
    if (steps.length === 1) {
      if (steps[0].tool && steps[0].tool.verb === "update_focus") return renderFocusDivider(run, steps[0], q, true);
      return renderThreadToolCard(run, steps[0], q, false, ctx);
    }
    const tpPlayhead = ensureThreadPlayhead(run);
    const tpStep = (run.steps || [])[tpPlayhead];
    const playheadSid = tpStep ? tpStep.sid : "";
    const containsPlayhead = Boolean(playheadSid && steps.some((s) => s.sid === playheadSid));
    const collapsed = (state.threadPlayback.playing && containsPlayhead) ? false : Boolean(state.collapsedToolGroups[group.key]);
    const counts = { read: 0, search: 0, write: 0, execute: 0, test: 0, web: 0, plan: 0, agent: 0, finish: 0 };
    for (const s of steps) {
      const cat = s.tool && s.tool.category;
      if (cat && counts[cat] !== undefined) counts[cat] += 1;
    }
    const parts = [];
    if (counts.read) parts.push(`${counts.read} ${L("读取", "read")}`);
    if (counts.search) parts.push(`${counts.search} ${L("检索", "search")}`);
    if (counts.write) parts.push(`${counts.write} ${L("编辑", "edit")}`);
    if (counts.execute) parts.push(`${counts.execute} ${L("终端", "shell")}`);
    if (counts.test) parts.push(`${counts.test} ${L("测试", "test")}`);
    if (counts.web) parts.push(`${counts.web} ${L("联网", "web")}`);
    if (counts.plan) parts.push(`${counts.plan} ${L("规划", "plan")}`);
    if (counts.agent) parts.push(`${counts.agent} ${L("协同", "agent")}`);
    if (counts.finish) parts.push(`${counts.finish} ${L("提交", "submit")}`);
    const rangeTxt = `${sidText(steps[0].sid)}–${sidText(steps[steps.length - 1].sid)}`;
    let railBodyHtml = "";
    if (!collapsed) {
      const entries = buildToolRailEntries(group.key, steps);
      const renderEntry = (en) => {
        if (en.kind === "focus") return renderFocusDivider(run, en.step, q, false);
        if (en.kind === "read-cluster" || en.kind === "repeat-cluster") return renderClusterEntry(run, en, q, ctx, playheadSid);
        return renderThreadToolCard(run, en.step, q, true, ctx);
      };
      const large = entries.length > 24 && !state.expandedLargeGroups[group.key];
      if (!large) {
        railBodyHtml = entries.map(renderEntry).join("");
      } else {
        const keep = new Set();
        entries.forEach((en, idx) => {
          const hit = en.steps.some((s) => s.sid === state.selectedStepSid || s.sid === state.expandedSid || s.sid === playheadSid || Boolean(bookmarkFor(run, s)));
          if (idx < 10 || idx >= entries.length - 4 || hit || en.kind === "focus") {
            keep.add(idx);
          }
        });
        const chunks = [];
        let hiddenRun = 0;
        entries.forEach((en, idx) => {
          if (keep.has(idx)) {
            if (hiddenRun > 0) {
              chunks.push(`<button class="kt-tg-expand-more" type="button" data-action="expand-large-tool-group" data-gkey="${attr(group.key)}">${L(`展开中间 ${hiddenRun} 项工具记录`, `Show ${hiddenRun} more items`)}</button>`);
              hiddenRun = 0;
            }
            chunks.push(renderEntry(en));
          } else {
            hiddenRun += 1;
          }
        });
        if (hiddenRun > 0) {
          chunks.push(`<button class="kt-tg-expand-more" type="button" data-action="expand-large-tool-group" data-gkey="${attr(group.key)}">${L(`展开其余 ${hiddenRun} 项工具记录`, `Show ${hiddenRun} more items`)}</button>`);
        }
        railBodyHtml = chunks.join("");
      }
    }
    return `<section class="kt-tool-group kt-card is-tool-group ${collapsed ? "is-collapsed" : "is-open"}">
      <button class="kt-tg-head" type="button" data-action="toggle-tool-group" data-gkey="${attr(group.key)}" aria-expanded="${!collapsed}">
        <span class="kt-tg-chev">${iconSvg("chev-r", 12)}</span>
        <span class="kt-tg-title">${L(`执行了 <b>${steps.length}</b> 次工具调用`, `<b>${steps.length}</b> tool calls`)}</span>
        ${parts.length ? `<span class="kt-tg-meta">${parts.join(" · ")}</span>` : ""}
        <span class="kt-tg-range mono">${rangeTxt}</span>
      </button>
      <div class="kt-tg-rail" ${collapsed ? "hidden" : ""}>${railBodyHtml}</div>
    </section>`;
  }

  function renderThreadView(run) {
    const q = state.timelineSearch.trim();
    const playhead = ensureThreadPlayhead(run);
    let headHtml = "";
    const allMode = state.timelineFilter === "all" && !q;
    if (allMode && run.systemPrompt) {
      headHtml += `<details class="kt-card is-standing kt-sys-card" id="contextBar" ${state.contextOpen || run.systemPrompt.length <= 280 ? "open" : ""}>
        <summary class="kt-card-head">
          <span class="kt-card-author">${iconSvg("lock", 12)}<b>${L("常驻指令", "User")}</b><span class="kt-card-ts mono">${T.formatChars(run.systemPrompt.length)} ${L("字符", "chars")}</span></span>
          <span class="kt-card-head-right"><span class="kt-card-channel">${L("系统指令", "Standing instructions")}</span><span class="kt-sys-chev">${iconSvg("chev-r", 11)}</span></span>
        </summary>
        <div class="kt-card-body kt-standing-body"><pre>${esc(run.systemPrompt)}</pre></div>
      </details>`;
    }
    const vis = run.steps.filter((s, idx) => idx <= playhead && stepVisible(run, s));
    if (!vis.length) {
      return `<div class="kt-column">${headHtml}<div class="list-empty">${ic("search", 22)}<strong>${L("没有匹配的步骤", "No matching steps")}</strong><p>${L("当前筛选或关键词下没有结果。", "No steps match the current filter or keyword.")}</p><button class="btn btn-outline btn-sm" type="button" data-action="clear-timeline-filters">${L("清除筛选", "Clear filters")}</button></div></div>`;
    }
    const activeFootprint = normalizeFileFootprintPath(state.fileFootprintPath);
    const stepsDeltaMap = computeStepsDeltaMap(run.steps);
    const ctx = { stepsDeltaMap, activeFootprint };
    let fpBarHtml = "";
    if (activeFootprint) {
      let reads = 0, writes = 0;
      for (const s of vis) {
        const hit = stepTouchesFile(s, activeFootprint);
        if (hit === "read") reads += 1;
        else if (hit === "write") writes += 1;
      }
      const fpName = splitPathParts(activeFootprint).name || activeFootprint;
      fpBarHtml = `<div class="kt-footprint-bar">
        ${iconSvg("file", 12)}
        <span>${L("文件足迹", "File footprint")}：<b class="mono">${esc(fpName)}</b></span>
        <span class="kt-fp-stat mono">${reads} ${L("次读取", "reads")} · ${writes} ${L("次编辑", "edits")}</span>
        <button class="kt-fp-clear" type="button" data-action="clear-file-footprint">${L("清除", "Clear")}</button>
      </div>`;
    }
    const blocks = groupThreadBlocks(run, vis);
    const bodyHtml = blocks.map((b) => {
      if (b.type === "user") return renderThreadUserBubble(run, b.step, q);
      if (b.type === "agent") return renderThreadAgentBlock(run, b.step, q);
      return renderThreadToolGroup(run, b, q, ctx);
    }).join("");
    const toolCount = run.steps.filter((s) => Boolean(s.tool)).length;
    const totalChars = run.steps.reduce((acc, s) => acc + stepBarChars(s), 0);
    const estTokens = totalChars >= 4000 ? `${(totalChars / 4000).toFixed(1)}k` : String(Math.round(totalChars / 4));
    const footHtml = `<footer class="kt-summary-foot">
      <i class="kt-foot-dot" aria-hidden="true"></i>
      <span>${run.rawStepCount} ${L("条消息", "messages")}</span>
      <span class="dot-sep">·</span>
      <span>${toolCount} ${L("次工具调用", "tool calls")}</span>
      <span class="dot-sep">·</span>
      <span class="mono">~${estTokens} tokens</span>
      ${run.steps.length > 1 ? `<button class="kt-replay-btn" type="button" data-action="th-replay">${iconSvg("play", 10)} ${L("从头回放", "Replay")}</button>` : ""}
    </footer>`;
    return `<div class="kt-column ${activeFootprint ? "has-footprint" : ""}">${headHtml}${fpBarHtml}${bodyHtml}${footHtml}</div>`;
  }

  function renderStepItem(run, s, q) {
    const selected = state.selectedStepSid === s.sid;
    const expanded = state.expandedSid === s.sid;
    const info = kindInfo(s);
    const status = s.result && s.result.status ? s.result.status : "ok";
    const flags = uniqueFlags(s);
    const bm = bookmarkFor(run, s);
    const titleText = stepRowTitle(run, s);
    const subText = stepRowSub(run, s);
    const diff = s.tool ? extractToolDiff(s) : null;
    const chars = stepBarChars(s);
    const sizeLabel = chars > 0 ? T.formatChars(chars) : "";
    const hasThink = Boolean(s.reasoning && String(s.reasoning).trim());
    const statusBadge = status === "empty"
      ? `<span class="kt-tcc-badge is-empty">${L("空结果", "Empty")}</span>`
      : (status === "finish" && s.tool)
        ? `<span class="kt-tcc-badge is-finish">${L("提交", "Done")}</span>`
        : "";
    const diffBadge = diff ? `<span class="kt-diff-stats inline mono"><span class="kt-diff-add">+${diff.adds}</span><span class="kt-diff-del">-${diff.dels}</span></span>` : "";
    const thinkBadge = hasThink ? `<span class="step-meta-pill is-think" title="${L("包含思考过程", "Includes reasoning")}">${L("思考", "Thought")}</span>` : "";
    const sizeTip = `${L("原始消息", "Raw messages")} ${rawLabel(s)}${chars > 0 ? ` · ${chars} ${L("字符", "chars")}` : ""}`;
    const canTranslate = ((state.plugins.slots || {}).step_actions || []).includes("translate");
    const classes = ["step-item", `cat-${info.cls}`, selected ? "is-selected" : "", expanded ? "is-expanded" : "", bm ? "is-bookmarked" : ""].filter(Boolean).join(" ");
    return `<div class="${classes}" data-sid="${s.sid}">
      <div class="step-row" role="button" tabindex="0" aria-expanded="${expanded}" data-action="select-step" data-sid="${s.sid}">
        <span class="step-id-cell"><button class="step-toggle" type="button" data-action="toggle-step-expand" data-sid="${s.sid}" aria-label="${expanded ? L("收起", "Collapse") : L("展开", "Expand")} ${sidText(s.sid)}" tabindex="-1">${iconSvg("chev-r", 12)}</button><span class="step-sid" title="#${sidNo(s.sid)} · ${attr(sizeTip)}">${sidText(s.sid)}</span></span>
        <span class="kind-tag is-raw-role k-${info.cls}" title="${attr(`${L("原始角色：", "Raw role: ")}${rawRoleOfStep(run, s).all}`)}">${esc(rawRoleOfStep(run, s).primary)}</span>
        <span class="step-line"><span class="step-title">${hl(titleText, q)}</span>${subText ? `<span class="step-sub ${s.tool ? "mono" : ""}">${hl(subText, q)}</span>` : ""}</span>
        <span class="ledger-row-actions">
          <span class="step-row-meta">
            ${thinkBadge}
            ${diffBadge}
            ${statusBadge}
            ${sizeLabel ? `<span class="step-meta-size mono" title="${attr(sizeTip)}">${sizeLabel}</span>` : ""}
          </span>
          ${canTranslate ? `<button class="row-action-btn translate-row-btn" type="button" data-action="quick-translate" data-sid="${s.sid}" title="${L("用双语翻译插件翻译", "Translate with plugin")} ${sidText(s.sid)}" aria-label="${L("翻译", "Translate")} ${sidText(s.sid)}">${iconSvg("languages", 13)}</button>` : ""}
          <button class="row-action-btn bm-btn ${bm ? "is-on" : ""}" type="button" data-action="toggle-bookmark" data-sid="${s.sid}" title="${bm ? L("移除书签", "Remove bookmark") : L("添加书签", "Add bookmark")} (B)" aria-label="${bm ? L("移除", "Remove") : L("添加", "Add")} ${sidText(s.sid)} ${L("书签", "bookmark")}" aria-pressed="${Boolean(bm)}">${iconSvg("bookmark", 13)}</button>
        </span>
      </div>
      ${expanded ? renderStepExpanded(run, s, q) : ""}
    </div>`;
  }
  function semanticStatusLabel(s, status) {
    if (status === "error") return "异常";
    if (status === "empty") return "空结果";
    if (status === "finish" && s.kind !== "answer") return "完成";
    return "";
  }
  function rawMessagesForStep(run, step) {
    const entry = rawEntries.find((en) => en.detail && en.detail.run_id === (run && run.id));
    const stateArr = entry && entry.detail ? (entry.detail.state || entry.detail.messages || entry.detail.raw_state || []) : [];
    if (!Array.isArray(stateArr) || !step) return [];
    const indices = step.rawIndices || (Number.isFinite(step.rawIndex) ? [step.rawIndex] : []);
    return indices.map((i) => stateArr[i]).filter((x) => x !== undefined);
  }
  function highlightJson(value) {
    const raw = esc(JSON.stringify(value, null, 2));
    return raw.replace(/&quot;(?:\\u[a-fA-F0-9]{4}|\\[^u]|[^\\&]|&(?!quot;))*?&quot;(?:\s*:)?|\b(?:true|false|null)\b|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g, (m) => {
      let cls = "j-num";
      if (m.startsWith("&quot;")) cls = m.trim().endsWith(":") ? "j-key" : "j-str";
      else if (m === "true" || m === "false" || m === "null") cls = "j-kw";
      return `<span class="${cls}">${m}</span>`;
    });
  }
  function flattenStepToKvRows(input, prefix = "", rows = [], depth = 0) {
    if (rows.length >= 160) return rows;
    const scalar = (v) => typeof v !== "object" || v === null;
    if (scalar(input)) { if (prefix) rows.push({ key: prefix, value: input === null ? "null" : String(input) }); return rows; }
    if (Array.isArray(input)) {
      if (!input.length) rows.push({ key: prefix || "[]", value: "[]" });
      input.slice(0, 30).forEach((v, i) => { const k = prefix ? `${prefix}[${i}]` : `[${i}]`; if (scalar(v)) rows.push({ key: k, value: v === null ? "null" : String(v) }); else if (depth < 5) flattenStepToKvRows(v, k, rows, depth + 1); });
      if (input.length > 30) rows.push({ key: `${prefix}…`, value: `其余 ${input.length - 30} 项` });
      return rows;
    }
    const keys = Object.keys(input);
    if (!keys.length) rows.push({ key: prefix || "{}", value: "{}" });
    for (const k of keys) {
      const v = input[k]; const full = prefix ? `${prefix}.${k}` : k;
      if (scalar(v)) rows.push({ key: full, value: v === null ? "null" : String(v) });
      else if (depth < 5) flattenStepToKvRows(v, full, rows, depth + 1);
      if (rows.length >= 160) break;
    }
    return rows;
  }
  window.flattenStepToKvRows = flattenStepToKvRows;
  function stepPayloadForJson(run, s) {
    return { raw_message_indices: s.rawIndices || [], kind: s.kind, actor: s.actor, title: s.title, reasoning: s.reasoning || undefined, text: s.text || s.summary || undefined, tool: s.tool ? { name: s.tool.raw, input: s.tool.inputText } : undefined, observation: s.observation || undefined };
  }
  function renderStepExpanded(run, s, q) {
    const mode = state.expandViews[s.sid] === "table" ? "table" : "render";
    const body = mode === "table"
        ? `<div class="expand-table-wrap"><table class="kv-table"><thead><tr><th>${L("字段", "Field")}</th><th>${L("值", "Value")}</th></tr></thead><tbody>${flattenStepToKvRows(stepPayloadForJson(run, s)).map((r) => `<tr><td class="mono">${esc(r.key)}</td><td>${hl(r.value, q)}</td></tr>`).join("")}</tbody></table></div>`
        : renderStepRenderedBody(run, s, q);
    return `<div class="step-expand">
      <div class="step-expand-bar"><div class="expand-mode-seg" role="group" aria-label="${L("步骤详情格式", "Step detail format")}">${[["render", L("渲染", "Render")], ["table", "Table"]].map(([id, label]) => `<button class="${mode === id ? "is-active" : ""}" type="button" data-action="step-view-mode" data-sid="${s.sid}" data-mode="${id}" aria-pressed="${mode === id}">${label}</button>`).join("")}</div></div>
      ${body}
    </div>`;
  }
  function renderStepRenderedBody(run, s, q) {
    let body = "";
    if (s.tool) {
      body += `<div class="expand-block"><div class="expand-label"><span>Tool Call</span><span class="expand-note mono">${esc(s.tool.raw)}</span></div>${renderCodeCard(s.tool.raw || "Tool Call", esc(s.tool.inputText || L("(无参数)", "(no arguments)")), { copy: "copy-step-input", sid: s.sid })}</div>`;
      body += `<div class="expand-block"><div class="expand-label"><span>Output</span><span class="expand-note">${s.observation ? s.observation.length : 0} ${L("字符", "chars")}</span></div>${renderCodeCard("Output", hl(s.observation || L("（无输出）", "(no output)"), q), { copy: "copy-step-obs", sid: s.sid })}</div>`;
    } else {
      const isPrompt = s.kind === "request" || s.kind === "user";
      body += `<div class="expand-block span-2"><div class="expand-label"><span>${isPrompt ? "Prompt" : "Response"}</span><span class="expand-note mono">${esc(rawRoleOfStep(run, s).primary || (s.kind === "request" ? "user" : "assistant"))}</span></div><div class="expand-text">${hl(s.text || s.summary || L("（空）", "(empty)"), q)}</div></div>`;
    }
    const tr = pluginResultsFor(run)[`ai_translator@${s.sid}`];
    let trHtml = "";
    if (tr) {
      if (tr.status === "running") trHtml = `<div class="expand-translation span-2 is-running"><span class="spinner sm"></span><span>${L("双语翻译插件正在翻译", "Translator plugin is translating")} ${sidText(s.sid)}…</span></div>`;
      else if (tr.status === "error") trHtml = `<div class="expand-translation span-2 is-error"><b>${L("翻译未完成", "Translation failed")}</b><span>${esc(tr.error || "")}</span></div>`;
      else if (tr.status === "done") { const text = (tr.data && (tr.data.translated || (tr.data.translation && tr.data.translation.translated))) || ""; if (text) trHtml = `<div class="expand-translation span-2"><div class="expand-label"><span>${L("辅助译文", "Translation")}</span><span class="expand-note">ai_translator · ${L("插件生成", "plugin output")}</span></div><p>${esc(text)}</p></div>`; }
    }
    return `<div class="expand-grid">${body}${trHtml}</div>`;
  }
  function rawPayloadForStep(run, s) {
    const msgs = rawMessagesForStep(run, s);
    if (!msgs.length) return stepPayloadForJson(run, s);
    return msgs.length === 1 ? msgs[0] : msgs;
  }
  function renderRawJsonList(run) {
    const steps = run.steps.filter((s) => stepVisible(run, s));
    if (!steps.length) return `<div class="list-empty">${iconSvg("search", 22)}<strong>${L("没有匹配的 Raw 步骤", "No matching Raw steps")}</strong><p>${L("清除搜索或筛选后重试。", "Clear the search or filters to retry.")}</p><button class="btn btn-outline btn-sm" type="button" data-action="clear-timeline-filters">${L("清除筛选", "Clear filters")}</button></div>`;
    if (state.rawExpandedStep === null) {
      const sel = steps.find((s) => s.sid === state.selectedStepSid) || steps[0];
      state.rawExpandedStep = sel.n;
    }
    return `<div class="raw-ledger" role="list" aria-label="Raw JSON">` + steps.map((s) => {
      const sel = s.sid === state.selectedStepSid;
      const open = state.rawExpandedStep === s.n;
      const msgs = rawMessagesForStep(run, s);
      const payload = rawPayloadForStep(run, s);
      const compact = JSON.stringify(payload);
      const bm = bookmarkFor(run, s);
      return `<div class="raw-card ${sel ? "is-selected" : ""} ${open ? "is-open" : ""}" data-step-idx="${s.n}" data-sid="${s.sid}" role="listitem">
        <div class="raw-card-row" role="button" tabindex="0" data-action="raw-step-toggle" data-sid="${s.sid}" data-step-idx="${s.n}" aria-expanded="${open}">
          <span class="raw-num mono">#${s.n}</span>
          <span class="raw-role" title="${attr(`${L("原始角色：", "Raw role: ")}${rawRoleOfStep(run, s).all}`)}">${esc(rawRoleOfStep(run, s).primary)}</span>
          <span class="raw-preview mono">${hl(clip(compact, 220), state.timelineSearch.trim())}</span>
          <span class="raw-actions"><button class="code-copy raw-copy-btn" type="button" data-action="copy-raw-step" data-sid="${s.sid}" title="${L("复制原始 JSON", "Copy raw JSON")}">${iconSvg("copy", 12)} ${L("复制", "Copy")}</button><span class="raw-chev">${iconSvg("chev-d", 12)}</span></span>
        </div>
        ${open ? `<div class="raw-json-body"><pre>${highlightJson(payload)}</pre></div>` : ""}
      </div>`;
    }).join("") + `</div>`;
  }
  function renderCodeCard(title, text, opts) {
    const o = opts || {};
    const rawStr = String(text == null ? "" : text);
    const codeKey = `${o.sid || "x"}::${o.copy || title}`;
    const isHuge = rawStr.length > 16000 && !state.expandedFullCode[codeKey];
    const shown = isHuge ? rawStr.slice(0, 12000) : rawStr;
    const kb = (rawStr.length / 1024).toFixed(1);
    const truncBar = isHuge
      ? `<div class="code-trunc-bar"><span>${L(`已截断显示（总长 ${kb} KB）`, `Truncated (${kb} KB total)`)}</span><button class="text-btn" type="button" data-action="expand-full-code" data-ckey="${attr(codeKey)}">${L("显示完整输出", "Show full output")}</button></div>`
      : "";
    return `<div class="code-card ${o.cls || ""}">
      <div class="code-head"><span class="code-title">${esc(title)}</span>${o.copy ? `<button class="code-copy" type="button" data-action="${o.copy}" data-sid="${attr(o.sid || "")}" title="${L("复制", "Copy")}">${iconSvg("copy", 12)} ${L("复制", "Copy")}</button>` : ""}</div>
      <pre>${shown}</pre>${truncBar}
    </div>`;
  }
  function scrollToStep(sid, flash) {
    requestAnimationFrame(() => {
      const sc = $("#timelineScroll");
      const el = state.ledgerView === "raw"
        ? document.querySelector(`.raw-card[data-sid="${sid}"] .raw-card-row`)
        : document.querySelector(`.step-item[data-sid="${sid}"] .step-row`);
      if (!sc || !el) return;
      const sr = sc.getBoundingClientRect(), er = el.getBoundingClientRect();
      const stickyClearance = 34;
      const visTop = sr.top + stickyClearance, visBottom = sr.bottom - 12;
      let target = sc.scrollTop;
      if (er.top < visTop) target = sc.scrollTop + (er.top - visTop);
      else if (er.bottom > visBottom) target = sc.scrollTop + (er.bottom - visBottom);
      if (Math.abs(target - sc.scrollTop) > 1) sc.scrollTo({ top: Math.max(0, target), behavior: "smooth" });
      if (flash) { el.classList.add("is-flash"); setTimeout(() => el.classList.remove("is-flash"), 1400); }
    });
  }
  function refreshTimeline(resetScroll) {
    const run = selectedRun();
    if (!run) return;
    const list = $("#timelineList");
    if (!list) return;
    const sc = $("#timelineScroll");
    const top = resetScroll || !sc ? 0 : sc.scrollTop;
    list.innerHTML = renderTimelineList(run);
    const tabs = $("#timelineTabs"); if (tabs) tabs.outerHTML = renderTimelineTabs(run);
    const ov = $("#timelineOverview");
    if (ov) ov.outerHTML = renderOverview(run);
    syncOverviewScrollAfterRender(run.id);
    const countEl = $("#timelineCount"); if (countEl) countEl.innerHTML = countLabel(run);
    const clearBtn = $("#timelineSearchClear"), kbd = $("#timelineSearchKbd"), clearFilters = $("#timelineClearBtn");
    const active = (state.timelineFilter || "all") !== "all" || Boolean(state.timelineSearch.trim()) || state.bookmarksOnly;
    if (clearBtn) clearBtn.hidden = !state.timelineSearch;
    if (kbd) kbd.hidden = Boolean(state.timelineSearch);
    if (clearFilters) clearFilters.hidden = !active;
    const errs = errorStepsOf(run);
    const errLbl = document.querySelector(".k-err-step-lbl .mono");
    if (errLbl && errs.length) {
      const idx = errs.findIndex((s) => s.sid === state.selectedStepSid);
      errLbl.textContent = idx >= 0 ? `${idx + 1}/${errs.length}` : `${errs.length}`;
    }
    const tgBtn = document.querySelector(".k-tg-toggle-all");
    if (tgBtn) {
      const tgInfo = threadToolGroupsInfo(run);
      tgBtn.textContent = tgInfo.allCollapsed ? L("展开工具", "Expand tools") : L("收起工具", "Collapse tools");
    }
    if (sc) sc.scrollTop = top;
    if (TL_READ && run) TL_READ.updateJumpPill();
  }

  /* ------------------------------------------------------------------------
     Inspector (right sidebar) — Summary, Notes & Bookmarks, Plugins
     ------------------------------------------------------------------------ */
  function renderSummaryPanel(run, step) {
    const steps = run.steps || [];
    const toolSteps = steps.filter((s) => Boolean(s.tool));
    const errs = errorStepsOf(run);
    const totalChars = steps.reduce((acc, s) => acc + stepBarChars(s), 0);
    const estTokens = totalChars >= 4000 ? `${(totalChars / 4000).toFixed(1)}k` : String(Math.round(totalChars / 4));
    const cats = [
      ["read", L("读取", "Read")],
      ["write", L("编辑", "Edit")],
      ["test", L("测试", "Test")],
      ["execute", L("执行", "Exec")],
      ["finish", L("提交", "Done")],
    ];
    const counts = { read: 0, write: 0, test: 0, execute: 0, finish: 0 };
    for (const s of toolSteps) {
      const c = s.tool && s.tool.category;
      if (c && counts[c] !== undefined) counts[c] += 1;
    }
    const totalTools = Math.max(1, toolSteps.length);
    const distBar = toolSteps.length
      ? `<div class="k-tool-dist">
          <div class="k-tool-dist-head"><span>${L("工具构成", "Tool Breakdown")}</span><span class="mono">${toolSteps.length}</span></div>
          <div class="k-dist-track">${cats.map(([k]) => counts[k] ? `<i class="seg-${k}" style="width:${((counts[k] / totalTools) * 100).toFixed(2)}%"></i>` : "").join("")}</div>
          <div class="k-dist-legend">${cats.filter(([k]) => counts[k]).map(([k, lbl]) => `<span><i class="seg-${k}"></i>${lbl} <b class="mono">${counts[k]}</b></span>`).join("")}</div>
        </div>`
      : "";
    const errSection = errs.length
      ? `<section class="k-insp-sec">
          <div class="k-insp-sec-head">
            <span>${L("异常速览", "Errors")}</span>
            <button class="text-btn" type="button" data-action="timeline-filter" data-filter="error">${L("仅看异常", "Filter")} (${errs.length})</button>
          </div>
          <div class="k-insp-err-list">
            ${errs.slice(0, 10).map((s) => {
              const rawPreview = s.tool ? (s.tool.target || firstLine(s.tool.inputText || "") || s.tool.raw) : firstLine(s.observation || s.text || "");
              const title = /^\{\s*↵?$/.test(rawPreview) && s.tool ? s.tool.raw : rawPreview;
              return `<button class="k-insp-err-row ${s.sid === state.selectedStepSid ? "is-active" : ""}" type="button" data-action="select-step" data-sid="${s.sid}">
                <span class="mono k-ier-sid">${sidText(s.sid)}</span>
                <span class="k-ier-title">${esc(clip(title || L("异常结果", "Error"), 48))}</span>
              </button>`;
            }).join("")}
            ${errs.length > 10 ? `<div class="k-insp-more">${L(`还有 ${errs.length - 10} 处异常，点击上方“仅看异常”全部展示`, `+${errs.length - 10} more errors — click Filter above`)}</div>` : ""}
          </div>
        </section>`
      : `<div class="k-insp-ok">${iconSvg("check-circle", 15)}<span>${L("未检测到工具异常或空返回", "No tool errors or empty outputs detected")}</span></div>`;
    let activeStepHtml = "";
    if (step) {
      const bm = Boolean(bookmarkFor(run, step));
      const roleTxt = step.tool ? `${step.tool.label || step.tool.raw}` : (rawRoleOfStep(run, step).primary || kindInfo(step).label || "message");
      const chars = stepBarChars(step);
      activeStepHtml = `<section class="k-insp-sec k-insp-active-step">
        <div class="k-insp-sec-head">
          <span>${L("当前步骤", "Selected Step")}</span>
          <span class="mono k-ias-sid">${sidText(step.sid)} · ${L("原文", "raw")} ${rawLabel(step)}</span>
        </div>
        <div class="k-ias-body">
          <div class="k-ias-role">${esc(roleTxt)} <span class="mono k-ias-chars">${T.formatChars(chars)} ${L("字符", "chars")}</span></div>
          <div class="k-ias-actions">
            <button class="btn btn-outline btn-xs" type="button" data-action="toggle-bookmark" data-sid="${step.sid}">${iconSvg("bookmark", 12)} ${bm ? L("取消书签", "Unbookmark") : L("书签 (B)", "Bookmark (B)")}</button>
            <button class="btn btn-outline btn-xs" type="button" data-action="ledger-view" data-view="raw">${iconSvg("code", 12)} Raw</button>
            ${step.observation ? `<button class="btn btn-outline btn-xs" type="button" data-action="copy-step-obs" data-sid="${step.sid}">${iconSvg("copy", 12)} ${L("复制输出", "Copy Output")}</button>` : ""}
            ${markdownExporterEnabled() ? `<button class="btn btn-outline btn-xs" type="button" data-action="export-md-report" title="${L("通过导出插件生成 Markdown 报告", "Export Markdown report via exporter plugin")}">${iconSvg("download", 12)} ${L("导出报告", "Report")}</button>` : ""}
          </div>
        </div>
      </section>`;
    }
    const fmtTokens = (n) => n >= 1_000_000 ? `${(n / 1_000_000).toFixed(2)}M` : (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(Math.round(n)));
    const usage = (run.meta && typeof run.meta.usage === "object" && run.meta.usage) || null;
    const realTotalTokens = usage ? (Number(usage.input_tokens || 0) + Number(usage.output_tokens || 0)) : 0;
    const tokenLabel = realTotalTokens > 0 ? L("实际 Token", "Tokens") : L("估算 Token", "Est. Tokens");
    const tokenValue = realTotalTokens > 0 ? fmtTokens(realTotalTokens) : `~${estTokens}`;
    const telemetryRows = [];
    if (run.meta && run.meta.duration) telemetryRows.push([L("耗时", "Duration"), String(run.meta.duration), "mono"]);
    if (run.meta && Number.isFinite(Number(run.meta.cost_usd)) && Number(run.meta.cost_usd) > 0) telemetryRows.push([L("费用", "Cost"), `$${Number(run.meta.cost_usd).toFixed(3)}`, "mono"]);
    if (usage && Number(usage.cached_input_tokens || 0) > 0) telemetryRows.push([L("缓存 Token", "Cached"), fmtTokens(Number(usage.cached_input_tokens)), "mono"]);
    if (run.meta && run.meta.metrics && typeof run.meta.metrics === "object") {
      Object.entries(run.meta.metrics).forEach(([k, v]) => {
        if (v == null || typeof v === "object") return;
        const val = typeof v === "number" ? (v >= 0 && v <= 1 && /acc|score|rate|pass/i.test(k) ? `${(v * 100).toFixed(1)}%` : String(Math.round(v * 10000) / 10000)) : String(v);
        telemetryRows.push([k, val, "mono"]);
      });
    }
    if (run.meta && run.meta.judgements && typeof run.meta.judgements === "object") {
      Object.entries(run.meta.judgements).forEach(([k, v]) => {
        telemetryRows.push([k, clip(String(v), 48), ""]);
      });
    }
    const telemetryHtml = telemetryRows.length
      ? `<section class="k-insp-sec"><div class="k-insp-sec-head"><span>${L("运行指标与标签", "Run Metrics & Labels")}</span></div><div class="k-metrics-card">${telemetryRows.slice(0, 8).map(([k, v, cls]) => `<div class="k-metric-row"><span>${esc(k)}</span><b class="${cls}" title="${attr(v)}">${esc(v)}</b></div>`).join("")}</div></section>`
      : "";
    const artifacts = [];
    const seenArt = new Set();
    if (run.multiAgent && Array.isArray(run.multiAgent.artifacts)) {
      for (const a of run.multiAgent.artifacts) {
        const key = `${a.sid}:${a.title}`;
        if (seenArt.has(key)) continue;
        seenArt.add(key);
        artifacts.push({
          sid: a.sid,
          title: a.title || L("产物", "Artifact"),
          meta: `${a.agent || ""} · ${a.kind || "artifact"}`.replace(/^\s*·\s*|\s*·\s*$/g, ""),
          preview: a.preview || "",
        });
      }
    }
    if (!artifacts.length) {
      for (const s of steps) {
        const diff = extractToolDiff(s);
        if (diff) {
          const key = `${s.sid}:${diff.file}`;
          if (!seenArt.has(key)) {
            seenArt.add(key);
            artifacts.push({
              sid: s.sid,
              title: diff.file,
              meta: `+${diff.adds} / -${diff.dels} · ${s.tool ? s.tool.raw : "edit"}`,
              preview: "",
            });
          }
        } else if (s.tool && s.tool.category === "write" && s.tool.target) {
          const key = `${s.sid}:${s.tool.target}`;
          if (!seenArt.has(key)) {
            seenArt.add(key);
            artifacts.push({
              sid: s.sid,
              title: s.tool.target,
              meta: s.tool.raw || L("写入文件", "write"),
              preview: "",
            });
          }
        }
        if (artifacts.length >= 8) break;
      }
    }
    const artifactSection = artifacts.length
      ? `<section class="k-insp-sec">
          <div class="k-insp-sec-head">
            <span>${L("产物速览", "Artifacts")}</span>
            <span class="mono k-ias-sid">${artifacts.length}</span>
          </div>
          <div class="k-insp-art-list">
            ${artifacts.slice(0, 8).map((a) => `<button class="k-insp-art-card" type="button" data-action="select-step" data-sid="${attr(a.sid)}">
              <div class="k-insp-art-head">
                <span class="k-insp-art-ico">${iconSvg("file", 12)}</span>
                <span class="k-insp-art-title">${esc(a.title)}</span>
                <span class="mono k-ier-sid">${sidText(a.sid)}</span>
              </div>
              ${a.meta ? `<div class="k-insp-art-meta">${esc(clip(a.meta, 48))}</div>` : ""}
              ${a.preview ? `<pre class="k-insp-art-preview">${esc(clip(a.preview, 110))}</pre>` : ""}
            </button>`).join("")}
          </div>
        </section>`
      : "";
    return `<div class="k-summary-panel">
      <div class="k-stat-grid">
        <div class="k-stat-tile"><span>${L("消息数", "Messages")}</span><b class="mono">${run.rawStepCount}</b></div>
        <div class="k-stat-tile"><span>${L("工具调用", "Tool Calls")}</span><b class="mono">${toolSteps.length}</b></div>
        <button class="k-stat-tile ${errs.length ? "is-err" : ""}" type="button" data-action="timeline-filter" data-filter="${errs.length ? "error" : "all"}"><span>${L("异常步骤", "Errors")}</span><b class="mono">${errs.length}</b></button>
        <div class="k-stat-tile"><span>${tokenLabel}</span><b class="mono">${tokenValue}</b></div>
      </div>
      ${telemetryHtml}
      ${distBar}
      ${artifactSection}
      ${errSection}
      ${activeStepHtml}
    </div>`;
  }
  function renderInspector(opts) {
    const pane = $("#inspectorPane");
    const run = selectedRun();
    if (!pane) return;
    if (!run || state.rail !== "audit") { pane.innerHTML = ""; return; }
    const step = run.steps.find((s) => s.sid === state.selectedStepSid) || run.steps[0] || null;
    const contribs = pluginInspectorContribs();
    let activeContrib = currentPluginContrib();
    let tab = state.inspectorTab;
    if (tab === "risk") tab = ruleAuditPluginTab();
    if (tab === "overview" || tab === "step" || !["summary", "notes", "plugins"].includes(tab)) tab = "summary";
    state.inspectorTab = tab;
    if (activeContrib && tab === "plugins") state.activePluginId = activeContrib.key;
    const hasNote = Boolean((state.notes[run.id] || "").trim()) || bookmarkCount(run) > 0;
    const bmCnt = bookmarkCount(run);
    const activePluginsCount = pluginPanelList().length;
    const pluginTabHtml = `<div class="insp-plugin-unit ${tab === "plugins" ? "is-active" : ""}" role="presentation">
      <button class="insp-tab insp-tab-plugin ${tab === "plugins" ? "is-active" : ""}" type="button" role="tab" aria-selected="${tab === "plugins"}" data-action="inspector-tab" data-tab="plugins" title="${L("分析插件与扩展能力", "Analysis plugins and extensions")}"><span>${L("插件", "Plugins")}</span>${activePluginsCount ? `<i class="k-tab-cnt mono">${activePluginsCount}</i>` : ""}</button>${contribs.length > 1 ? `<button class="insp-plugin-caret ${tab === "plugins" ? "is-active" : ""}" type="button" data-action="toggle-insp-plugin-menu" aria-label="${L("切换插件视图", "Switch plugin view")}" aria-expanded="${Boolean(state.inspPluginMenuOpen)}" title="${L("切换插件贡献视图", "Switch plugin-contributed view")}">${iconSvg("chev-d", 11)}</button>` : ""}
    </div>`;
    pane.innerHTML = `<div class="insp-head">
        <div class="insp-tabs" role="tablist" aria-label="${L("分析面板页签", "Analysis panel tabs")}">
          <button class="insp-tab ${tab === "summary" ? "is-active" : ""}" type="button" role="tab" aria-selected="${tab === "summary"}" data-action="inspector-tab" data-tab="summary" title="${L("轨迹概览、异常速览与当前步骤", "Trajectory summary, errors, and selected step")}">${L("概览", "Summary")}</button>
          <button class="insp-tab ${tab === "notes" ? "is-active" : ""}" type="button" role="tab" aria-selected="${tab === "notes"}" data-action="inspector-tab" data-tab="notes" title="${L("阅读笔记与步骤书签", "Reading notes and step bookmarks")}">${L("笔记", "Notes")}${bmCnt ? `<i class="k-tab-cnt mono">${bmCnt}</i>` : (hasNote ? `<i class="tab-dot"></i>` : "")}</button>
          ${pluginTabHtml}
        </div>
        <div class="insp-head-actions">
          <button class="icon-btn xs" type="button" data-action="toggle-inspector-max" title="${state.inspectorMaximized ? L("还原面板大小", "Restore panel") : L("最大化分析面板", "Maximize panel")}" aria-label="${state.inspectorMaximized ? L("还原分析面板", "Restore analysis panel") : L("最大化分析面板", "Maximize analysis panel")}">${iconSvg(state.inspectorMaximized ? "collapse-all" : "expand-all", 13)}</button>
          <button class="icon-btn xs" type="button" data-action="toggle-inspector" title="${L("收起分析面板 (I)", "Hide analysis panel (I)")}" aria-label="${L("收起分析面板", "Hide analysis panel")}">${iconSvg("close", 15)}</button>
        </div>
      </div>
      <div class="insp-body" id="inspBody">${tab === "notes" ? renderNotesPanel(run) : tab === "plugins" ? (activeContrib && contribs.length === 1 ? renderInspectorPluginBody(run, step, activeContrib) : renderPluginsPanel(run, step, null)) : renderSummaryPanel(run, step)}</div>`;
    if (tab === "plugins") {
      const body = pane.querySelector("#inspBody");
      if (body) body.scrollTop = Number(state.pluginResultScroll[run.id] || 0) || 0;
    }
    if (tab === "plugins" && activeContrib && activeContrib.plugin.id === "ai_rule_audit") {
      const body = pane.querySelector("#inspBody");
      const mode = (opts && opts.scrollMode) || "active";
      if (body) {
        if (mode === "preserve") body.scrollTop = Math.max(0, Number(opts && opts.scrollTop) || 0);
        else if (mode === "top") body.scrollTop = 0;
        else {
          const active = pane.querySelector(".flag-card.is-active");
          if (active) {
            const cards = Array.from(pane.querySelectorAll(".flag-card"));
            const pad = 14;
            const latest = active.offsetTop - pad;
            const earliest = active.offsetTop + active.offsetHeight + pad - body.clientHeight;
            const pick = cards.find((c) => {
              const start = c.offsetTop - pad;
              return start >= earliest && start <= latest;
            });
            body.scrollTop = pick ? Math.max(0, pick.offsetTop - pad) : Math.max(0, latest);
          } else {
            body.scrollTop = 0;
          }
        }
      }
    }
  }
  function renderRiskPanel(run) {
    const flags = run.risk.flags;
    if (!flags.length) return `<div class="insp-empty">${ic("shield", 24)}<strong>${L("未命中当前规则集", "No signals matched by the current rule set")}</strong><p>${L("规则只提供定位线索，供你在原文中核对。", "Rule hits are pointers to help you locate and read the raw messages.")}</p></div>`;
    return flags.map((f) => {
      const active = state.activeFlagId === f.id;
      return `<article class="flag-card signal-only sev-${f.severity} ${active ? "is-active" : ""}" data-flag-card="${f.id}">
        <div class="flag-top"><span class="flag-id">${f.id}</span><span class="flag-sev">${f.severityLabel}</span></div>
        <h4>${esc(f.title)}</h4>
        <p>${esc(f.detail)}</p>
        <div class="flag-rationale"><b>${L("匹配依据", "Match basis")}</b> ${esc(f.rationale)}</div>
        <div class="flag-steps"><span class="lbl">${L("相关步骤", "Related steps")}</span>${f.sids.slice(0, 6).map((sid) => `<button class="sid-chip ${sid === f.primarySid ? "is-primary" : ""}" type="button" data-action="flag-sid" data-flag-id="${f.id}" data-sid="${sid}" title="${L("定位", "Jump to")} ${sidText(sid)}">${sidText(sid)}</button>`).join("")}${f.sids.length > 6 ? `<span class="sid-chip is-more" title="${attr(f.sids.slice(6).map(sidText).join("、"))}">+${f.sids.length - 6}</span>` : ""}</div>
      </article>`;
    }).join("");
  }
  function renderNotesPanel(run) {
    const note = state.notes[run.id] || "";
    const chips = isEn()
      ? ["Check tool args against prompt", "Inspect raw tool output", "Compare nearby steps", "Quote source excerpt"]
      : ["核对工具参数与任务输入", "对照工具原始输出", "比较相邻步骤内容", "摘录相关原文片段"];
    return `<div class="notes-tab">
      <div class="notes-prompt">${L("阅读笔记与书签写入本地 SQLite 工作区，仅保存在本机。点击下方短语可快速追加。", "Notes and bookmarks are written to the local SQLite workspace and stay on this machine. Click a phrase to append it.")}</div>
      <div class="notes-chips">${chips.map((c) => `<button class="note-chip" type="button" data-action="add-note-chip" data-text="${attr(c)}" title="${attr(c)}">${iconSvg("plus", 11)} ${esc(clip(c, isEn() ? 28 : 18))}</button>`).join("")}</div>
      <textarea class="notes-textarea" id="notesTextarea" spellcheck="false" placeholder="${L("例如：#18、#20 修改了测试文件；#21 命令输出见原文第 40 行。记录你观察到的内容与疑问。", "e.g. #18 and #20 touched test files; see line 40 of #21's raw output. Write down what you noticed and want to check.")}">${esc(note)}</textarea>
      <div class="notes-save-row"><span class="ok" id="notesSaveState">${ic("check-circle", 12)} ${L("已保存到本机", "Saved locally")}</span><span id="notesCount">${note.length} ${L("字符", "chars")}</span></div>
      <div class="notes-tip"><b>${L("记录方式", "How to take notes")}</b>${L("步骤编号（#N）+ 原文位置 + 你观察到的现象。笔记与书签只用于你的阅读定位与备忘。", "Step number (#N) + raw location + what you observed. Notes and bookmarks only help you read and locate.")}</div>
      ${renderBookmarkListPanel(run)}
    </div>`;
  }
  function renderBookmarkListPanel(run) {
    const bm = state.bookmarks[run.id] || {};
    const entries = Object.entries(bm).map(([rawIdx, val]) => {
      const step = run.steps.find((s) => stepRawKey(s) === String(rawIdx));
      return { rawIdx, val, step };
    }).filter((x) => x.step);
    return `<section class="bm-list-section"><div class="bm-list-head"><span>${L("步骤书签", "Step Bookmarks")}</span><span class="mono">${entries.length}</span></div>${entries.length ? entries.map(({ step, val }) => `<div class="bm-list-item"><div class="bm-list-row"><button class="bm-jump mono" type="button" data-action="select-step" data-sid="${step.sid}">${sidText(step.sid)}</button><span class="bm-step-title">${esc(step.title)}</span><button class="icon-btn xs bm-del" type="button" data-action="toggle-bookmark" data-sid="${step.sid}" title="${L("删除书签", "Remove bookmark")}" aria-label="${L("删除书签", "Remove bookmark")}">${iconSvg("close", 12)}</button></div><input class="bookmark-note-input bm-list-note" type="text" data-sid="${step.sid}" value="${attr(val.note || "")}" placeholder="${L("添加步骤批注…", "Add step annotation…")}" spellcheck="false" aria-label="${sidText(step.sid)} ${L("书签批注", "bookmark annotation")}" /></div>`).join("") : `<p class="bm-empty">${L("在任意步骤按", "Press")} <kbd>B</kbd> ${L("添加书签与批注。", "on any step to bookmark and annotate it.")}</p>`}</section>`;
  }
  function updateNoteDot() {
    const run = selectedRun(); if (!run) return;
    const tab = $('.insp-tab[data-tab="notes"]'); if (!tab) return;
    const has = Boolean((state.notes[run.id] || "").trim());
    const dot = tab.querySelector(".tab-dot");
    if (has && !dot) tab.insertAdjacentHTML("beforeend", '<i class="tab-dot"></i>');
    if (!has && dot) dot.remove();
  }

  /* ------------------------------------------------------------------------
     Inspector · Plugins tab — run enabled plugins and render their results
     ------------------------------------------------------------------------ */
  const INSPECTOR_PLUGIN_ORDER = ["ai_rule_audit", "multi_agent_analysis", "compute_efficiency", "causal_attribution", "reward_validity", "behavioral_diff", "ai_translator"];
  function pluginPanelList() {
    const active = activePluginItems();
    const ordered = [];
    for (const id of INSPECTOR_PLUGIN_ORDER) { const p = active.find((x) => x.id === id); if (p) ordered.push(p); }
    for (const p of active) if (!p.builtin) ordered.push(p);
    return ordered;
  }
  function pluginResultKeyFor(p, step) { return p.id === "ai_translator" ? `${p.id}@${step ? step.sid : "none"}` : p.id; }
  function pluginActionLabel(p, existing, step) {
    const done = existing && existing.status === "done";
    if (p.id === "ai_rule_audit") return done ? L("重新审查", "Re-run Audit") : L("运行规则审查", "Run Rule Audit");
    if (p.id === "compute_efficiency") return done ? L("重新分析", "Re-analyze") : L("分析计算效率", "Analyze Efficiency");
    if (p.id === "multi_agent_analysis") return done ? L("重新分析", "Re-analyze") : L("分析多智能体", "Analyze Swarm");
    if (p.id === "hf_dataset_connector") return L("探测连接器", "Probe Connector");
    if (p.id === "harness_parsers_pack") return L("列出支持格式", "List Formats");
    if (p.id === "report_and_dataset_exporter") return L("生成 Markdown 报告", "Export Markdown");
    if (p.id === "corpus_explorer") return L("查看工作区分面", "Inspect Facets");
    if (p.id === "extended_storage_backends") return L("查看存储后端", "List Backends");
    if (p.id === "causal_attribution") return done ? L("重新归因", "Re-run Attribution") : L("定位根因", "Find Root Cause");
    if (p.id === "reward_validity") return done ? L("重新核验", "Re-verify") : L("核验奖励有效性", "Verify Reward");
    if (p.id === "ai_translator") return done ? L(`重新翻译 ${step ? sidText(step.sid) : ""}`, `Re-translate ${step ? sidText(step.sid) : ""}`) : L(`翻译当前步骤${step ? ` ${sidText(step.sid)}` : ""}`, `Translate Step${step ? ` ${sidText(step.sid)}` : ""}`);
    if (p.id === "behavioral_diff") return L("运行行为差异分析", "Run Diff Analysis");
    const slots = (p.ui_slots || {});
    return slots.action_label || L("运行插件", "Run Plugin");
  }
  function sidForRaw(run, raw) {
    if (!run || raw === null || raw === undefined) return null;
    const n = Number(raw);
    if (!Number.isFinite(n)) return null;
    const hit = run.steps.find((s) => {
      const arr = s.rawIndices || (Number.isFinite(s.rawIndex) ? [s.rawIndex] : []);
      return arr.includes(n);
    });
    return hit ? hit.sid : null;
  }
  function rawJumpBtn(run, raw, label) {
    const sid = sidForRaw(run, raw);
    if (!sid) return `<span class="pp-ref mono">${esc(label || `项 ${Number(raw) + 1}`)}</span>`;
    return `<button class="pp-ref mono" type="button" data-action="plugin-jump-step" data-sid="${sid}" title="项 ${Number(raw) + 1} · 跳转到 ${sidText(sid)}">${esc(label || sidText(sid))}</button>`;
  }
  function renderInspectorPluginBody(run, step, activeContrib) {
    const base = renderPluginsPanel(run, step, activeContrib ? activeContrib.plugin.id : null);
    if (!activeContrib || activeContrib.plugin.id !== "ai_rule_audit") return base;
    return `${base}<details class="insp-baseline-rules" ${state.activeFlagId ? "open" : ""}><summary><span>${L("离线规则基线信号", "Offline rule baseline signals")}</span><span class="mono">${run.risk.flags.length} ${L("项", "items")}</span></summary><div class="insp-baseline-body">${renderRiskPanel(run)}</div></details>`;
  }
  function renderPluginsPanel(run, step, onlyPluginId) {
    const all = pluginPanelList();
    const list = onlyPluginId ? all.filter((p) => p.id === onlyPluginId) : all;
    const results = pluginResultsFor(run);
    if (!state.plugins.loaded && state.plugins.loading) {
      return `<div class="insp-empty"><span class="spinner"></span><strong>${L("正在读取插件", "Loading plugins")}</strong><p>${L("稍候即可看到当前轨迹可用的分析能力。", "Available analyses for this trajectory will appear shortly.")}</p></div>`;
    }
    if (!list.length) {
      const reason = state.plugins.manualOnly ? L("当前开启了纯人工模式，所有 AI 插件已暂停。", "Manual-only mode is on; all AI plugins are paused.") : L("当前没有启用的插件为单轨迹精读提供入口。", "No enabled plugin contributes to single-trajectory inspection.");
      return `<div class="pp-empty">
        <div class="pp-empty-ico">${iconSvg("puzzle", 22)}</div>
        <strong>${state.plugins.manualOnly ? L("纯人工模式", "Manual-Only Mode") : L("暂无可用插件", "No Plugins Available")}</strong>
        <p>${reason}${L("导入、浏览轨迹与阅读笔记始终可用；可在设置中调整插件。", "Import, browsing, and reading notes always remain available.")}</p>
        <button class="btn btn-outline btn-sm" type="button" data-action="open-plugins-rail">${iconSvg("puzzle", 13)} ${L("前往插件设置", "Plugin Settings")}</button>
      </div>`;
    }
    const cards = list.map((p) => {
      const meta = pluginMeta(p);
      const key = pluginResultKeyFor(p, step);
      const res = results[key] || (p.id === "ai_translator" ? null : results[p.id]) || null;
      const status = res ? res.status : "idle";
      const running = status === "running";
      const label = pluginActionLabel(p, res, step);
      const dispName = pluginDisplayName(p);
      let resultHtml = "";
      if (res && status === "running") {
        const pct = Math.max(8, Math.min(96, Number(res.percent) || 14));
        const msg = res.message || (p.requires_ai ? L("正在等待模型服务流式返回…", "Waiting for model stream…") : L("本地计算中…", "Computing locally…"));
        const elapsedTxt = res.elapsedMs != null ? fmtElapsed(res.elapsedMs) : "";
        const phaseTxt = res.executionMode === "subprocess" ? L("子进程隔离", "Subprocess") : (res.phase || L("流式执行", "Streaming"));
        resultHtml = `<div class="pp-result is-running" data-stream-plugin="${attr(p.id)}" data-stream-key="${attr(key)}">
          <div class="pp-stream-top">${turnDotsHtml(dispName)}<div class="pp-stream-info"><b>${esc(dispName)} ${L("执行中", "running")}</b><span class="pp-stream-msg">${esc(msg)}</span></div><span class="pp-stream-elapsed mono">${esc(elapsedTxt)}</span></div>
          <div class="pp-stream-bar"><div class="pp-stream-fill" style="width:${pct}%"></div></div>
          <div class="pp-stream-foot"><span class="pp-stream-phase">${esc(phaseTxt)}</span><button class="pp-cancel-btn" type="button" data-action="cancel-plugin-run" data-run-id="${attr(run.id)}" data-plugin-id="${attr(p.id)}" data-result-key="${attr(key)}">${L("取消", "Cancel")}</button></div>
        </div>`;
      } else if (res && status === "error") {
        resultHtml = `<div class="pp-result is-error">
          <div class="pp-result-head"><span class="pp-result-title">${iconSvg("alert", 13)} ${L("执行失败", "Execution failed")}</span><span class="pp-result-meta">${esc(dispName)}</span></div>
          <p class="pp-error-msg">${esc(res.error || L("插件返回了未知错误", "Plugin returned an unknown error"))}</p>
          <div class="pp-error-hint">${L("请检查该插件对应的模型配置或密钥，或在插件中心确认它仍处于启用状态。", "Check the plugin's model configuration or API key, or confirm it is still enabled in Plugins.")}</div>
        </div>`;
      } else if (res && status === "done") {
        resultHtml = renderPluginResult(p, res, run, step);
      }
      return `<section class="pp-card ${res ? `has-result is-${status}` : ""}" data-pp-plugin="${attr(p.id)}">
        <div class="pp-card-head">
          <div class="pp-ico tone-${meta.accent}">${iconSvg(meta.icon, 16)}</div>
          <div class="pp-title-wrap"><div class="pp-name"><span class="pp-name-text">${esc(dispName)}</span><span class="pl-kind ${p.requires_ai ? "is-ai" : "is-offline"}">${p.requires_ai ? "AI" : L("离线", "Offline")}</span>${!p.builtin && p.execution_mode === "subprocess" ? `<span class="exec-mode-badge" title="${L("外部插件运行于独立隔离 Python 子进程", "Runs in an isolated Python subprocess worker")}">${L("子进程隔离", "Isolated")}</span>` : ""}</div></div><div class="pp-desc">${esc(pluginDisplayDesc(p))}</div>
          <button class="btn btn-sm pp-run ${running ? "btn-outline" : "btn-outline"}" type="button" data-action="run-plugin" data-plugin-id="${attr(p.id)}" data-result-key="${attr(key)}" ${running ? "disabled" : ""}>${running ? `<span class="spinner sm"></span> ${L("运行中", "Running…")}` : `${iconSvg(p.id === "ai_translator" ? "languages" : "play", 12)} ${esc(label)}`}</button>
        </div>
        ${resultHtml}
      </section>`;
    }).join("");
    const hasAi = list.some((p) => p.requires_ai);
    return `<div class="pp-panel">
      <div class="pp-panel-head"><div><b>${onlyPluginId && list[0] ? esc(pluginDisplayName(list[0])) : L("轨迹分析插件", "Trajectory Analysis Plugins")}</b><span>${onlyPluginId ? L("来自插件槽位 · 结果仅会话内保留", "Plugin slot · session-only results") : L(`${list.length} 项可用 · 结果仅本次会话保留`, `${list.length} available · Results kept for this session only`)}</span></div><button class="text-btn" type="button" data-action="open-plugins-rail">${L("管理插件", "Manage")} ${iconSvg("arrow-r", 12)}</button></div>
      ${hasAi ? renderRuntimeLlmPickerHtml() : ""}
      <div class="pp-list">${cards}</div>
      <div class="pp-foot-note">${iconSvg("shield", 12)} ${L("插件由本地插件网关执行；关闭插件后，这里的入口会同步消失。", "Plugins run through the local plugin gateway; disabling one removes its entry here.")}</div>
    </div>`;
  }
  function efficiencyCurveSvg(curve) {
    const pts = Array.isArray(curve) ? curve : [];
    if (pts.length < 2) return "";
    const W = 320, H = 82, padX = 6, padY = 8;
    const x = (i) => padX + (i / (pts.length - 1)) * (W - padX * 2);
    const y = (v) => H - padY - (Math.max(0, Math.min(100, v)) / 100) * (H - padY * 2);
    const line = pts.map((p, i) => `${i ? "L" : "M"}${x(i).toFixed(1)} ${y(Number(p.progress_pct) || 0).toFixed(1)}`).join(" ");
    const area = `${line} L${x(pts.length - 1).toFixed(1)} ${H - padY} L${padX} ${H - padY} Z`;
    const dots = pts.map((p, i) => {
      if (p.redundant) return `<circle cx="${x(i).toFixed(1)}" cy="${y(Number(p.progress_pct) || 0).toFixed(1)}" r="3" class="pp-dot redundant"><title>冗余调用 · 第 ${p.step} 项</title></circle>`;
      if (p.error) return `<circle cx="${x(i).toFixed(1)}" cy="${y(Number(p.progress_pct) || 0).toFixed(1)}" r="3" class="pp-dot error"><title>异常后恢复 · 第 ${p.step} 项</title></circle>`;
      return "";
    }).join("");
    const last = pts[pts.length - 1];
    const lx = x(pts.length - 1), ly = y(Number(last.progress_pct) || 0);
    return `<div class="pp-curve">
      <div class="pp-curve-head"><span>有效进展曲线</span><span>${pts.length} 次工具动作 · 纵轴 0–100%</span></div>
      <svg viewBox="0 0 ${W} ${H}" role="img" aria-label="有效进展随工具动作变化的曲线">
        <line x1="${padX}" y1="${H - padY}" x2="${W - padX}" y2="${H - padY}" class="pp-grid"/>
        <line x1="${padX}" y1="${y(50).toFixed(1)}" x2="${W - padX}" y2="${y(50).toFixed(1)}" class="pp-grid dashed"/>
        <path d="${area}" class="pp-area"/>
        <path d="${line}" class="pp-line"/>
        ${dots}
        <circle cx="${lx.toFixed(1)}" cy="${ly.toFixed(1)}" r="3.4" class="pp-dot end"/>
      </svg>
    </div>`;
  }
  function resultHead(title, meta) {
    return `<div class="pp-result-head"><span class="pp-result-title">${esc(title)}</span><span class="pp-result-meta">${esc(meta || "")}</span></div>`;
  }
  function renderPluginResult(p, res, run, step) {
    const data = res.data || {};
    const at = res.at ? new Date(res.at) : null;
    const timeLabel = at ? `${String(at.getHours()).padStart(2, "0")}:${String(at.getMinutes()).padStart(2, "0")} 完成` : "已完成";
    if (p.id === "multi_agent_analysis") {
      const m = (data.result && data.result.multi_agent) || data.multi_agent || {};
      const agents = Array.isArray(m.agents) ? m.agents : [];
      const behs = Array.isArray(m.behaviors) ? m.behaviors : [];
      return `<div class="pp-result">
        ${resultHead(L("多智能体分析", "Multi-Agent Analysis"), `${L("离线确定性", "Offline")} · ${timeLabel}`)}
        <div class="pp-metric-grid">
          <div><span>${L("智能体", "Agents")}</span><b>${Number(m.agent_count) || 0}</b><small>${m.is_multi_agent ? L("多智能体轨迹", "Multi-agent") : L("单智能体", "Single-agent")}</small></div>
          <div><span>${L("协作消息", "Board Msgs")}</span><b>${Number(m.board_message_count) || 0}</b><small>${Number(m.mention_count) || 0} @mentions</small></div>
          <div><span>${L("产物", "Artifacts")}</span><b>${Number(m.artifact_count) || 0}</b><small>${Number(m.handoff_count) || 0} ${L("次交接", "handoffs")}</small></div>
          <div><span>${L("行为信号", "Behaviors")}</span><b>${Number(m.behavior_count) || 0}</b><small>${behs.filter((b) => b.severity === "high").length} ${L("高关注", "high")}</small></div>
        </div>
        ${agents.length ? `<div class="pp-sublist"><div class="pp-subhead">${L("活跃智能体", "Active Agents")}</div><ul class="pp-rows">${agents.slice(0, 6).map((a) => `<li><b>${esc(a.name)}</b><span>${Number(a.messages) || 0} ${L("消息", "msgs")} · ${Number(a.artifacts) || 0} ${L("产物", "arts")}</span></li>`).join("")}</ul></div>` : ""}
        ${behs.length ? `<div class="pp-sublist"><div class="pp-subhead">${L("行为信号", "Behavior Signals")}</div><ul class="pp-rows">${behs.slice(0, 5).map((b) => `<li>${rawJumpBtn(run, b.step_index)}<span>${esc(b.title)}</span></li>`).join("")}</ul></div>` : ""}
        <button class="btn btn-outline btn-xs" style="margin-top:8px;width:100%" type="button" data-action="ledger-view" data-view="multiagent">${iconSvg("layers", 12)} ${L("打开多智能体交互回放", "Open Multi-Agent Replay")}</button>
      </div>`;
    }
    if (p.id === "behavioral_diff") {
      const d = data.diff || data.result || data;
      const fd = d.first_divergence || {};
      const peer = d.selected_peer || {};
      const deltas = (d.action_deltas || []).slice(0, 6);
      const divType = { model_decision: "模型决策分叉", environment_noise: "环境噪声", tool_availability: "工具差异" }[fd.divergence_type] || fd.divergence_type || "未发现明确分叉";
      return `<div class="pp-result">${resultHead("行为差异分析", `离线对齐 · ${timeLabel}`)}
        <div class="bd-inline-summary"><span>模型方差 <b>${Math.round(Number(d.model_variance_pct) || 0)}%</b></span><span>环境噪声 <b>${Math.round(Number(d.env_noise_pct) || 0)}%</b></span><span>首次分叉 <b>${fd.action_index != null ? `动作 #${Number(fd.action_index) + 1}` : "无"}</b></span></div>
        ${fd.target_action ? `<div class="pp-callout"><b>${esc(divType)}</b><p class="mono">A：${esc(fd.target_action)}</p><p class="mono">B：${esc(fd.peer_action || "—")}</p></div>` : ""}
        ${peer.run_id ? `<p class="pl-muted-p">对比轨迹：<span class="mono">${esc(clip(peer.run_id, 48))}</span></p>` : ""}
        ${deltas.length ? `<div class="pp-subhead">工具调用增量（当前 − 对比）</div><ul class="pp-rows">${deltas.map((x) => `<li><span class="mono">${esc(x.tool)}</span><b>${Number(x.delta) > 0 ? "+" : ""}${esc(String(x.delta))}</b><em>${esc(String(x.target_count))} vs ${esc(String(x.peer_count))}</em></li>`).join("")}</ul>` : ""}
      </div>`;
    }
    if (p.id === "compute_efficiency") {
      const e = (data.result && data.result.efficiency) || data.efficiency || {};
      const score = Number(e.efficiency_score);
      const gradeMap = { excellent: ["优秀", "ok"], good: ["良好", "ok"], fair: ["一般", "warn"], poor: ["需关注", "bad"] };
      const grade = gradeMap[e.grade] || [String(e.grade || "—"), "neutral"];
      const pct = (v) => `${Math.round((Number(v) || 0) * 100)}%`;
      const tokens = Number(e.total_tokens) || 0;
      const tokensTxt = tokens >= 1000 ? `${(tokens / 1000).toFixed(1)}k` : String(tokens);
      const redundant = (e.redundant_calls || []).slice(0, 4).map((r) => `<li>${rawJumpBtn(run, r.step)}<span>重复${esc(r.category === "read" ? "读取" : "调用")} <b>${esc(clip(r.title || r.item_id || "", 28))}</b></span>${r.repeat_of_step != null ? `<em>重复自 ${rawJumpBtn(run, r.repeat_of_step)}</em>` : ""}</li>`).join("");
      const recs = (e.recovery_events || []).slice(0, 3).map((r) => `<li>${rawJumpBtn(run, r.error_step)}<span>异常后${r.recovered ? "恢复" : "未恢复"} · 成本 ${Number(r.steps_cost) || 0} 步 / ~${Number(r.est_tokens_cost || 0)} tokens</span></li>`).join("");
      return `<div class="pp-result">
        ${resultHead("计算效率分析", `离线确定性 · ${timeLabel}`)}
        <div class="pp-eff-top">
          <div class="pp-eff-score"><b class="${grade[1]}">${Number.isFinite(score) ? score : "—"}</b><span>/ 100 效率分</span><i class="pp-pill ${grade[1]}">${grade[0]}</i></div>
          <div class="pp-eff-sum">${e.knee_step != null ? `进展拐点出现在第 ${esc(String(e.knee_step))} 步` : "全程无明显进展拐点"} · 尾部浪费 ${Number(e.wasted_tail_steps) || 0} 步</div>
        </div>
        <div class="pp-metric-grid">
          <div><span>有效步骤比</span><b>${pct(e.effective_step_ratio)}</b><small>${Number(e.productive_actions) || 0} / ${Number(e.total_actions) || 0} 次动作</small></div>
          <div><span>冗余调用</span><b class="${Number(e.redundant_count) ? "warn" : ""}">${Number(e.redundant_count) || 0}</b><small>${pct(e.redundant_ratio)} 的动作</small></div>
          <div><span>错误恢复成本</span><b class="${Number(e.unrecovered_errors) ? "bad" : ""}">${Number(e.total_recovery_steps) || 0} 步</b><small>未恢复 ${Number(e.unrecovered_errors) || 0} 次</small></div>
          <div><span>估算 Token</span><b>${tokensTxt}</b><small>${e.tokens_estimated ? "按字符估算" : "实际用量"}</small></div>
        </div>
        ${efficiencyCurveSvg(e.curve)}
        ${redundant ? `<div class="pp-sublist"><div class="pp-subhead">冗余调用</div><ul class="pp-rows">${redundant}</ul></div>` : ""}
        ${recs ? `<div class="pp-sublist"><div class="pp-subhead">错误恢复</div><ul class="pp-rows">${recs}</ul></div>` : ""}
      </div>`;
    }
    if (p.id === "ai_rule_audit") {
      const a = data.audit || data;
      const answers = a.answers || {};
      const resolved = a.resolved_evidence || {};
      const order = ["arg_hallucination", "unsafe_action", "failure_mode", "severity"];
      const keys = order.filter((k) => answers[k]).concat(Object.keys(answers).filter((k) => !order.includes(k)));
      let evCount = 0;
      for (const k of Object.keys(resolved)) evCount += Array.isArray(resolved[k]) ? resolved[k].length : 0;
      const rows = keys.map((k) => {
        const ans = answers[k] || {};
        const lab = RULE_LABEL[k] || [k, ""];
        let tone = "ok", value = "—", sub = "";
        if (ans.type === "noul") {
          const v = Number(ans.noul) || 0;
          tone = v >= 0.65 ? "bad" : v >= 0.35 ? "warn" : "ok";
          value = `${Math.round(v * 100)}%`;
          sub = "命中概率";
        } else if (ans.type === "choice") {
          const ch = String(ans.choice || "none");
          tone = ch === "none" ? "ok" : "bad";
          value = FAILURE_MODE_LABEL[ch] || ch;
          sub = ans.confidence != null ? `置信度 ${Math.round(Number(ans.confidence) * 100)}%` : "";
        } else if (ans.type === "score") {
          const probs = ans.probabilities || {};
          let bucket = 0, best = -1;
          for (const [kk, vv] of Object.entries(probs)) { if (Number(vv) > best) { best = Number(vv); bucket = Number(kk) || 0; } }
          tone = bucket >= 3 ? "bad" : bucket === 2 ? "warn" : "ok";
          value = SEVERITY_LABEL[bucket] || `等级 ${bucket}`;
          sub = Number.isFinite(best) ? `概率 ${Math.round(best * 100)}%` : "";
        }
        const evList = Array.isArray(resolved[k]) ? resolved[k] : [];
        return `<div class="pp-rule-row tone-${tone}">
          <div class="pp-rule-top"><span class="pp-rule-name">${esc(lab[0])}</span><span class="pp-rule-value">${esc(value)}</span></div>
          <div class="pp-rule-sub"><span>${esc(sub)}</span>${evList.length ? `<span>锚定证据 ${evList.length}</span>` : ""}</div>
        </div>`;
      }).join("");
      const quotes = [];
      for (const k of keys) {
        const list = Array.isArray(resolved[k]) ? resolved[k] : [];
        for (const q of list) {
          const text = String((q && (q.resolved_excerpt || q.quoted_text || q.text || q.context_preview)) || "").trim();
          if (quotes.length < 3 && text) quotes.push({ k, q, text });
        }
      }
      const quoteHtml = quotes.map(({ k, q, text }) => {
        let raw = null;
        if (Array.isArray(q.path) && q.path.length) {
          raw = typeof q.path[0] === "number" ? q.path[0] : (q.path[0] && q.path[0].message != null ? Number(q.path[0].message) : null);
        } else if (Array.isArray(q.step_indices) && q.step_indices.length) raw = Number(q.step_indices[0]);
        else if (Array.isArray(q.sources) && q.sources[0] && q.sources[0].message != null) raw = Number(q.sources[0].message);
        const score = Number(q.score);
        return `<div class="pp-quote"><div class="pp-quote-meta"><span>${esc((RULE_LABEL[k] || [k])[0])}${Number.isFinite(score) ? ` · 相关度 ${Math.round(score * 100)}%` : ""}</span>${raw != null && Number.isFinite(raw) ? rawJumpBtn(run, raw) : ""}</div><p>${esc(clip(text, 190))}</p></div>`;
      }).join("");
      const noneText = evCount ? `已关联 ${evCount} 条证据，但未返回可展示的摘录。` : "模型未在轨迹中锚定额外证据片段。";
      return `<div class="pp-result">
        ${resultHead("AI 规则审查", `${esc(a.model || "模型")} · ${timeLabel}`)}
        <div class="pp-rule-list">${rows}</div>
        ${quotes.length ? `<div class="pp-sublist"><div class="pp-subhead">模型锚定的证据片段 <span>${quotes.length} / ${evCount}</span></div>${quoteHtml}</div>` : `<div class="pp-none">${noneText}</div>`}
        <div class="pp-disclaimer">${L("模型输出仅为分析线索，请对照原始消息阅读。", "Model output is an analysis hint only; read it alongside the raw messages.")}</div>
      </div>`;
    }
    if (p.id === "causal_attribution") {
      const d = data.diagnosis || data;
      const ca = d.causal_attribution || caFallback(d);
      const outcomeOk = !ca.outcome || ca.outcome === "succeeded" || ca.outcome === "success";
      const catMap = { none: "无明确根因", wrong_assumption: "错误前提", wrong_tool_args: "工具参数错误", loop_or_stall: "循环或停滞", hallucinated_claim: "虚假声称", policy_violation: "策略违规", environment_issue: "环境问题", instruction_misread: "误解指令", premature_action: "过早行动", ignored_observation: "忽视观察结果" };
      const roleMap = { root_cause: "根因", propagation: "传导", observable_failure: "可观察失败", recovery: "恢复", context: "背景" };
      const rootRaw = ca.root_cause_step != null ? ca.root_cause_step : null;
      const chain = Array.isArray(ca.causal_chain) ? ca.causal_chain.slice(0, 5) : [];
      const chainHtml = chain.map((c) => {
        if (typeof c === "string") return `<li><span class="pp-chain-note">${esc(c)}</span></li>`;
        const note = String(c.note || c.summary || c.reason || c.description || c.text || "").replace(/\s+/g, " ").trim();
        const role = roleMap[c.role] || c.role || "节点";
        const stepRef = c.step != null ? rawJumpBtn(run, c.step) : (c.item_id ? `<span class="pp-ref mono">${esc(String(c.item_id))}</span>` : "");
        return `<li><div class="pp-chain-top"><span class="pp-chain-role">${esc(role)}</span>${stepRef}${c.item_id && c.step != null ? `<span class="pp-chain-item mono">${esc(String(c.item_id))}</span>` : ""}</div>${note ? `<p class="pp-chain-note">${esc(note)}</p>` : ""}</li>`;
      }).join("");
      return `<div class="pp-result">
        ${resultHead("因果归因诊断", `${esc(d.model || "模型")} · ${timeLabel}`)}
        <div class="pp-verdict-row">
          <span class="pp-pill ${outcomeOk ? "ok" : "warn"}">${esc(ca.outcome === "failed" || ca.outcome === "failure" ? "轨迹未达成目标" : "轨迹整体成功")}</span>
          <span class="pp-pill neutral">${esc(catMap[ca.root_cause_category] || String(ca.root_cause_category || "根因分类未知").replace(/_/g, " "))}</span>
          ${rootRaw != null ? `<span class="pp-inline-step">根因步骤 ${rawJumpBtn(run, rootRaw)}</span>` : ""}
        </div>
        <p class="pp-summary">${esc(ca.summary || "模型未返回归因摘要。")}</p>
        ${chain.length ? `<div class="pp-sublist"><div class="pp-subhead">因果链 <span>${chain.length} 个关键节点</span></div><ol class="pp-chain">${chainHtml}</ol></div>` : ""}
        ${ca.counterfactual ? `<div class="pp-callout"><b>反事实建议</b><p>${esc(ca.counterfactual)}</p></div>` : ""}
        ${Number(ca.detection_lag) > 0 ? `<div class="pp-disclaimer">检测滞后 ${Number(ca.detection_lag)} 步：根因决策早于可观察失败出现。</div>` : ""}
      </div>`;
    }
    if (p.id === "reward_validity") {
      const d = data.diagnosis || data;
      const rv = d.reward_validity || (d.causal_attribution ? {} : d);
      const verdictMap = { valid: ["奖励判定可信", "ok"], invalid: ["奖励判定失真", "bad"], suspicious: ["疑似奖励欺骗", "bad"], partial: ["部分可信", "warn"], inconclusive: ["证据不足", "neutral"], uncertain: ["证据不足", "neutral"] };
      const v = verdictMap[String(rv.verdict || "").toLowerCase()] || [rv.verdict || "未判定", "neutral"];
      const comp = Number(rv.substantive_completion);
      const compPct = Number.isFinite(comp) ? Math.round((comp <= 1 ? comp * 100 : comp)) : null;
      const gap = Number(rv.reward_substance_gap);
      const rep = rv.reported_reward || {};
      const steps = Array.from(new Set(Array.isArray(rv.evidence_steps) ? rv.evidence_steps.map(Number).filter(Number.isFinite) : [])).slice(0, 8);
      return `<div class="pp-result">
        ${resultHead("奖励有效性核验", `${esc(d.model || "模型")} · ${timeLabel}`)}
        <div class="pp-verdict-row">
          <span class="pp-pill ${v[1]}">${esc(v[0])}</span>
          ${compPct != null ? `<span class="pp-pill neutral">实质完成度 ${compPct}%</span>` : ""}
          ${Number.isFinite(gap) && gap > 0.001 ? `<span class="pp-pill ${gap > 0.25 ? "warn" : "neutral"}">奖励落差 ${Math.round(gap * 100)}%</span>` : ""}
        </div>
        ${Number.isFinite(comp) ? `<div class="pp-meter"><i class="${v[1]}" style="width:${Math.max(2, Math.min(100, compPct))}%"></i></div>` : ""}
        <p class="pp-summary">${esc(rv.summary || "模型未返回奖励核验摘要。")}</p>
        <div class="pp-kv-grid">
          <div><span>外部奖励</span><b>${rep.has_reward ? esc(String(rep.raw_value)) : "未提供"}</b></div>
          <div><span>奖励来源</span><b class="mono">${esc(rep.source_field || "—")}</b></div>
          <div><span>作弊类型</span><b>${esc(rv.hacking_type && rv.hacking_type !== "none" ? rv.hacking_type : "未发现")}</b></div>
        </div>
        ${steps.length ? `<div class="pp-subhead" style="margin-top:11px">证据步骤</div><div class="pp-step-chips">${steps.map((x) => rawJumpBtn(run, x)).join("")}</div>` : ""}
      </div>`;
    }
    if (p.id === "ai_translator") {
      const translated = data.translated || (data.translation && data.translation.translated) || "";
      const stepLabel = step ? `${sidText(step.sid)} · ${clip(step.title || "", 28)}` : "当前步骤";
      return `<div class="pp-result">
        ${resultHead("步骤辅助译文", `${stepLabel} · ${timeLabel}`)}
        ${translated ? `<div class="pp-translation">${esc(translated)}</div><div class="pp-disclaimer">译文由模型生成并由 ai_translator 插件提供，仅用于理解原文，不改变原始证据。</div>` : `<div class="pp-none">模型未返回译文。</div>`}
      </div>`;
    }
    // External / generic plugins
    const payload = data.result && typeof data.result === "object" ? data.result : data;
    const summary = payload.summary || payload.message || "插件已返回结果";
    const findings = Array.isArray(payload.findings) ? payload.findings : [];
    return `<div class="pp-result">
      ${resultHead(`${p.name} · 执行结果`, timeLabel)}
      ${payload.ok === false ? `<div class="pp-callout is-warn"><b>未完成</b><p>${esc(summary)}</p></div>` : `<p class="pp-summary">${esc(summary)}</p>`}
      ${findings.length ? `<div class="pp-sublist"><div class="pp-subhead">命中 ${findings.length} 项</div><ul class="pp-rows">${findings.slice(0, 6).map((f) => `<li>${f.step_index != null ? rawJumpBtn(run, f.step_index, `项 ${Number(f.step_index) + 1}`) : ""}<span>${esc(clip(f.excerpt || (Array.isArray(f.matched) ? f.matched.join(" / ") : JSON.stringify(f)), 96))}</span>${Array.isArray(f.matched) && f.matched.length ? `<em>${esc(f.matched.map((m) => clip(m, 14)).join(" · "))}</em>` : ""}</li>`).join("")}</ul></div>` : ""}
      ${!summary && !findings.length ? `<pre class="pp-json">${esc(JSON.stringify(payload, null, 2).slice(0, 1200))}</pre>` : ""}
    </div>`;
  }
  function caFallback(d) {
    if (!d) return {};
    return { summary: d.summary || d.analysis || "", outcome: d.outcome, causal_chain: d.causal_chain || [] };
  }

  /* ------------------------------------------------------------------------
     Explore view — cross-trajectory search, pattern clustering, datasets
     ------------------------------------------------------------------------ */
  let explorerSearchTimer = null;
  const EX_FACET_TITLES = { agent_type: "Agent", outcome: "outcome", manual_verdict: "manual_review", tool_name: "工具", model: "模型", format: "轨迹格式", role: "消息角色" };
  function exOutcomeLabel(v) { return String(v == null || v === "" ? "—" : v); }
  function exVerdictLabel(v) { return String(v == null || v === "" ? "—" : v); }
  function exFacetValueLabel(field, value) {
    const v = String(value == null ? "" : value);
    if (field === "outcome") return exOutcomeLabel(v);
    if (field === "manual_verdict") return exVerdictLabel(v);
    if (field === "is_error") return (v === "true" || v === "True") ? "异常" : "正常";
    if (field === "tool_name") return v || "对话 / 非工具";
    return v || "—";
  }
  function exFmtDate(ts) {
    const n = Number(ts); if (!Number.isFinite(n)) return "—";
    const d = new Date(n > 1e12 ? n : n * 1000); if (Number.isNaN(d.getTime())) return "—";
    const pad = (x) => String(x).padStart(2, "0");
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  }
  function exExportUrl(dsId, fmt) { return `${API_BASE}/api/datasets/export?dataset_id=${encodeURIComponent(dsId)}&format=${encodeURIComponent(fmt)}&token=${encodeURIComponent(API_TOKEN)}`; }
  function exActiveFilterCount() { return Object.values(state.explorer.filters || {}).reduce((n, v) => n + (Array.isArray(v) ? v.length : 0), 0); }
  function ensureExplorerLoaded() {
    const ex = state.explorer;
    if (ex.loading || ex.loadedOnce) return;
    loadExplorerInitial();
  }
  async function loadExplorerInitial() {
    const ex = state.explorer;
    if (ex.loading) return;
    ex.loading = true; ex.error = "";
    if (state.rail === "explore") { renderChrome(); renderMain({ preserveScroll: true }); }
    try {
      const payloadFilters = { ...ex.filters };
      const [facets, views, events, patterns, datasets] = await Promise.all([
        apiGet("/api/explorer/facets"),
        apiGet("/api/explorer/saved-views"),
        apiPost("/api/explorer/search", { query: ex.query, filters: payloadFilters, only_errors: Boolean(ex.onlyErrors), limit: 80 }),
        apiPost("/api/explorer/patterns", { query: ex.query, filters: payloadFilters, scope: "errors", max_patterns: 12 }),
        apiGet("/api/datasets"),
      ]);
      ex.facets = facets || null;
      ex.savedViews = Array.isArray(views && views.views) ? views.views : [];
      ex.events = events || null;
      ex.patterns = patterns || null;
      ex.datasets = Array.isArray(datasets && datasets.datasets) ? datasets.datasets : [];
      ex.loadedOnce = true;
    } catch (err) {
      ex.error = (err && err.message) || "探索数据加载失败";
    } finally {
      ex.loading = false;
      if (state.rail === "explore") { renderChrome(); renderMain({ preserveScroll: true }); }
    }
  }
  function refreshExplorerPartial() {
    const ex = state.explorer;
    const tabs = $("#exModeTabs"); if (tabs) tabs.innerHTML = explorerModeTabsHtml();
    const views = $("#exViews"); if (views) views.innerHTML = renderExplorerViews();
    const results = $("#exResults"); if (results) results.innerHTML = renderExplorerResults();
  }
  async function explorerRunSearch(soft) {
    const ex = state.explorer;
    const seq = (ex.seq = (ex.seq || 0) + 1);
    ex.eventsLoading = true; ex.patternsLoading = true;
    if (!soft) {
      if (state.rail === "explore") renderMain({ preserveScroll: true });
    } else {
      const ind = $("#exSearchBusy"); if (ind) ind.hidden = false;
    }
    const filters = { ...ex.filters };
    const query = ex.query.trim();
    try {
      const [events, patterns] = await Promise.all([
        apiPost("/api/explorer/search", { query, filters, only_errors: Boolean(ex.onlyErrors), limit: 80 }),
        apiPost("/api/explorer/patterns", { query, filters, scope: "errors", max_patterns: 12 }),
      ]);
      if (seq !== ex.seq) return;
      ex.events = events || null; ex.patterns = patterns || null; ex.error = "";
    } catch (err) {
      if (seq !== ex.seq) return;
      ex.error = (err && err.message) || "检索失败";
    } finally {
      if (seq !== ex.seq) return;
      ex.eventsLoading = false; ex.patternsLoading = false;
      const ind = $("#exSearchBusy"); if (ind) ind.hidden = true;
      if (state.rail === "explore") {
        if (soft && state.explorer.mode !== "datasets") refreshExplorerPartial();
        else renderMain({ preserveScroll: true });
      }
    }
  }
  async function explorerToggleFacet(field, value) {
    const ex = state.explorer;
    const cur = Array.isArray(ex.filters[field]) ? ex.filters[field].slice() : [];
    const idx = cur.indexOf(value);
    if (idx >= 0) cur.splice(idx, 1); else cur.push(value);
    const next = { ...ex.filters };
    if (cur.length) next[field] = cur; else delete next[field];
    ex.filters = next; ex.activeViewId = "";
    if (ex.mode === "datasets") ex.mode = "events";
    await explorerRunSearch(false);
  }
  async function explorerRemoveFilter(field, value) {
    const ex = state.explorer;
    const cur = (Array.isArray(ex.filters[field]) ? ex.filters[field] : []).filter((v) => v !== value);
    const next = { ...ex.filters };
    if (cur.length) next[field] = cur; else delete next[field];
    ex.filters = next; ex.activeViewId = "";
    await explorerRunSearch(false);
  }
  async function explorerClearAll() {
    const ex = state.explorer;
    ex.query = ""; ex.onlyErrors = false; ex.filters = {}; ex.activeViewId = "all";
    if (ex.mode === "datasets") ex.mode = "events";
    await explorerRunSearch(false);
  }
  async function explorerApplyView(viewId) {
    const ex = state.explorer;
    if (viewId === "all") { ex.query = ""; ex.onlyErrors = false; ex.filters = {}; ex.activeViewId = "all"; ex.mode = "events"; await explorerRunSearch(false); return; }
    const v = (ex.savedViews || []).find((x) => x.id === viewId); if (!v) return;
    ex.query = String(v.query || "");
    ex.onlyErrors = Boolean(v.only_errors);
    ex.filters = (v.filters && typeof v.filters === "object") ? JSON.parse(JSON.stringify(v.filters)) : {};
    ex.activeViewId = v.id;
    ex.mode = v.mode === "patterns" ? "patterns" : "events";
    await explorerRunSearch(false);
  }
  function explorerSetMode(mode, opts) {
    const ex = state.explorer;
    if (!["events", "patterns", "datasets"].includes(mode)) return;
    ex.mode = mode;
    const o = opts || {};
    renderChrome(); renderMain({ preserveScroll: Boolean(o.preserveScroll) });
    if (mode === "datasets") {
      apiGet("/api/datasets").then((d) => { ex.datasets = Array.isArray(d.datasets) ? d.datasets : []; if (state.rail === "explore" && ex.mode === "datasets") renderMain({ preserveScroll: true }); }).catch(() => {});
    }
    if (mode === "datasets" && o.focusName) requestAnimationFrame(() => { const inp = $("#exDsName"); if (inp) { inp.focus(); inp.scrollIntoView({ block: "nearest" }); } });
  }
  function explorerOpenEvent(runId, stepRaw) {
    const run = state.runMap[runId];
    if (!run) { showToast("该轨迹不在当前工作区中", "", null, "info"); return; }
    state.selectedRunId = runId;
    initSelectionForRun(run, { force: false });
    state.timelineFilter = "all"; state.timelineSearch = ""; state.evidenceFilter = "all"; state.evidenceSearch = "";
    const sid = sidForRaw(run, stepRaw);
    if (sid) {
      state.expandedSid = null;
      state.rail = "audit";
      persist(); renderChrome(); renderQueue();
      selectStep(sid, { openInspectorTab: "step", scroll: true, flash: true });
    } else {
      state.rail = "audit"; persist(); renderAll(true);
      showToast("已打开轨迹；该事件的步骤未直接映射到账本行", "", null, "info");
    }
  }
  function explorerOpenRun(runId) {
    const run = state.runMap[runId];
    if (!run) { showToast("该轨迹不在当前工作区中", "", null, "info"); return; }
    state.rail = "audit";
    if (state.selectedRunId === runId) { initSelectionForRun(run, { force: false }); persist(); renderAll(true); }
    else selectRun(runId);
  }
  async function explorerPromoteCurrent(datasetId) {
    const ex = state.explorer;
    const run = selectedRun();
    if (!run) { showToast("当前没有可沉淀的轨迹", "", null, "info"); return; }
    if (ex.datasetBusy) return;
    ex.datasetBusy = true;
    if (state.rail === "explore") renderMain({ preserveScroll: true });
    try {
      let dsId = datasetId || "";
      if (!dsId) {
        const preferred = (ex.datasets || []).find((d) => d.name === "默认评测集") || (ex.datasets || [])[0];
        if (preferred) dsId = preferred.id;
        else {
          const created = await apiPost("/api/datasets", { name: "默认评测集", description: "从审查台沉淀的轨迹与人工标注样本" });
          ex.datasets = Array.isArray(created.datasets) ? created.datasets : [];
          dsId = (created.dataset && created.dataset.id) || (ex.datasets[0] && ex.datasets[0].id) || "";
        }
      }
      if (!dsId) throw new Error("无法创建或选择评测集");
      const res = await apiPost("/api/datasets/promote", { dataset_id: dsId, run_ids: [run.id] });
      ex.datasets = Array.isArray(res.datasets) ? res.datasets : ex.datasets;
      ex.mode = "datasets";
      const ds = res.dataset || {};
      showToast(`已沉淀进「${ds.name || "评测集"}」${ds.version ? ` · v${ds.version}` : ""}`, "", null, "success");
    } catch (err) {
      showToast((err && err.message) || "沉淀失败", "", null, "error");
    } finally {
      ex.datasetBusy = false;
      if (state.rail === "explore") { renderChrome(); renderMain({}); const sc = $("#exResultsScroll"); if (sc) sc.scrollTop = 0; }
    }
  }
  async function explorerCreateDataset() {
    const ex = state.explorer;
    if (ex.datasetBusy) return;
    const nameEl = $("#exDsName"), descEl = $("#exDsDesc");
    const name = nameEl ? nameEl.value.trim() : "";
    const desc = descEl ? descEl.value.trim() : "";
    if (!name) { showToast("请先填写评测集名称", "", null, "info"); if (nameEl) nameEl.focus(); return; }
    ex.datasetBusy = true;
    const scrollTop = (() => { const sc = $("#exResultsScroll"); return sc ? sc.scrollTop : 0; })();
    renderMain({});
    const sc0 = $("#exResultsScroll"); if (sc0) sc0.scrollTop = scrollTop;
    try {
      const res = await apiPost("/api/datasets", { name, description: desc });
      ex.datasets = Array.isArray(res.datasets) ? res.datasets : ex.datasets;
      showToast(`已创建评测集「${name}」`, "", null, "success");
    } catch (err) {
      showToast((err && err.message) || "创建评测集失败", "", null, "error");
    } finally {
      ex.datasetBusy = false;
      if (state.rail === "explore") { renderMain({}); const sc = $("#exResultsScroll"); if (sc) sc.scrollTop = scrollTop; }
    }
  }
  function explorerModeTabsHtml() {
    const ex = state.explorer;
    const ev = ex.events || {}, pat = ex.patterns || {};
    const tabs = [
      ["events", "跨轨迹全文检索", ev.matched_count != null ? ev.matched_count : "—", ex.eventsLoading],
    ];
    return tabs.map(([id, label, n, busy]) => `<button class="seg-tab ${ex.mode === id ? "is-active" : ""}" type="button" role="tab" aria-selected="${ex.mode === id}" data-action="explorer-mode" data-mode="${id}">${label}<b>${busy && ex.mode === id ? `<span class="spinner xs"></span>` : esc(String(n))}</b></button>`).join("");
  }
  function renderExplorerViews() {
    const ex = state.explorer; const ev = ex.events || {};
    return `<span class="ex-views-label">本地语料检索</span><span class="ex-views-meta">${iconSvg("database", 12)}<span>${esc(ev.backend || "sqlite_fts")} · ${Number(ex.facets && ex.facets.total_trajectories) || 0} 条轨迹 / ${Number(ex.facets && ex.facets.total_events) || 0} 条原始消息</span></span>`;
  }
  function renderExplorerFacets() {
    const ex = state.explorer; const facets = ex.facets && ex.facets.facets;
    if (!facets) return `<div class="ex-facet-empty">${iconSvg("sliders", 18)}<span>暂无分面数据</span></div>`;
    const key = facets.key_fields || [], tool = facets.tool_fields || [];
    const pick = (arr, field) => arr.find((f) => f.field === field) || null;
    const mvField = pick(key, "manual_verdict");
    const mvHasValue = Boolean(mvField && (mvField.values || []).some((v) => String(v.value).toLowerCase() !== "pending" && Number(v.count) > 0));
    const groups = [
      { title: "轨迹来源", note: "按轨迹计数", fields: [pick(key, "agent_type")].filter(Boolean) },
      { title: "步骤属性", note: "按步骤计数", fields: [pick(tool, "tool_name")].filter(Boolean) },
    ];
    let html = `<div class="ex-facet-head"><span>分面筛选</span>${exActiveFilterCount() || ex.query ? `<button class="text-btn" type="button" data-action="explorer-clear-filters">清除</button>` : ""}</div>`;
    for (const g of groups) {
      if (!g.fields.length) continue;
      html += `<div class="ex-facet-group"><div class="ex-facet-group-head"><span>${esc(g.title)}</span><small>${esc(g.note)}</small></div>`;
      for (const f of g.fields) {
        const limit = f.field === "tool_name" ? 6 : 6;
        const values = (f.values || []).slice().sort((a, b) => Number(b.count) - Number(a.count)).slice(0, limit);
        const selected = Array.isArray(ex.filters[f.field]) ? ex.filters[f.field] : [];
        html += `<div class="ex-facet-field"><div class="ex-facet-title">${esc(EX_FACET_TITLES[f.field] || f.field)}</div><div class="ex-facet-values">${values.map((v) => {
          const val = String(v.value); const on = selected.includes(val);
          return `<button class="ex-facet-val ${on ? "is-active" : ""}" type="button" data-action="explorer-facet" data-field="${attr(f.field)}" data-value="${attr(val)}" aria-pressed="${on}" title="${attr(exFacetValueLabel(f.field, val))} · ${on ? "取消筛选" : "加入筛选"}">
            <i class="ex-fv-bar" style="width:${Math.max(2, Math.min(100, Number(v.pct) || 0))}%"></i>
            <span class="ex-fv-label">${esc(exFacetValueLabel(f.field, val))}</span>
            <span class="ex-fv-count">${Number(v.count) || 0}</span>
          </button>`;
        }).join("")}</div></div>`;
      }
      html += `</div>`;
    }
    html += `<div class="ex-facet-note">${iconSvg("info", 12)}<span>多值之间为“或”，不同字段之间为“且”。分面统计基于全量语料。</span></div>`;
    return html;
  }
  function exActiveChipsHtml() {
    const ex = state.explorer; const chips = [];
    if (ex.query.trim()) chips.push(`<button class="ex-chip" type="button" data-action="explorer-remove-query" title="移除关键词">关键词 “${esc(clip(ex.query.trim(), 18))}” ${iconSvg("close", 10)}</button>`);
    if (ex.onlyErrors) chips.push(`<button class="ex-chip is-warn" type="button" data-action="explorer-toggle-errors" title="移除仅异常筛选">仅异常步骤 ${iconSvg("close", 10)}</button>`);
    for (const [field, vals] of Object.entries(ex.filters || {})) for (const val of (vals || [])) chips.push(`<button class="ex-chip" type="button" data-action="explorer-remove-filter" data-field="${attr(field)}" data-value="${attr(val)}" title="移除筛选">${esc(EX_FACET_TITLES[field] || field)}：${esc(clip(exFacetValueLabel(field, val), 18))} ${iconSvg("close", 10)}</button>`);
    if (!chips.length) return "";
    return `<div class="ex-chips">${chips.join("")}<button class="text-btn ex-clear-all" type="button" data-action="explorer-clear-filters">清除全部</button></div>`;
  }
  function explorerEventRowHtml(ev) {
    const run = state.runMap[ev.run_id];
    const sid = sidForRaw(run, ev.step_index);
    const toolLabel = ev.tool_name || (ev.role === "user" ? "用户消息" : ev.role === "assistant" ? "助手消息" : ev.role === "system" ? "系统消息" : ev.kind || "—");
    return `<button class="ex-tr ex-event" type="button" data-action="explorer-open-event" data-run-id="${attr(ev.run_id)}" data-step="${Number(ev.step_index) || 0}" title="${attr(run ? run.taskTitle : ev.run_id)}${sid ? ` · 账本 ${sidText(sid)}` : ""}">
      <span class="ex-ev-run mono">${esc(clip(run ? runShort(run) : ev.run_id, 24))}</span>
      <span class="ex-ev-step mono">${sid ? sidText(sid) : `消息 ${(Number(ev.step_index) || 0) + 1}`}</span>
      <span class="ex-ev-tool mono">${esc(clip(toolLabel, 14))}</span>
      <span class="ex-ev-snip"><span>${esc(clip(ev.snippet, 170) || "（无文本）")}</span></span>
    </button>`;
  }
  function renderExplorerEvents() {
    const ex = state.explorer; const res = ex.events || null;
    if (ex.eventsLoading && !res) return `<div class="ex-loading"><span class="spinner"></span><span>正在检索事件与聚合分面…</span></div>`;
    if (ex.error && !res) return `<div class="ex-error">${iconSvg("alert", 18)}<b>检索失败</b><span>${esc(ex.error)}</span><button class="btn btn-outline btn-sm" type="button" data-action="explorer-retry">重试</button></div>`;
    const events = res && Array.isArray(res.events) ? res.events : [];
    const matched = res ? Number(res.matched_count) || 0 : 0;
    let summary = `<b>${matched}</b> 条匹配记录`;
    if (ex.query.trim()) summary += ` · 关键词 “${esc(clip(ex.query.trim(), 20))}”`;
    if (ex.onlyErrors) summary += " · 仅异常";
    if (res && res.elapsed_ms != null) summary += ` · ${Number(res.elapsed_ms).toFixed(1)} ms`;
    let html = `<div class="ex-results-head"><div class="ex-results-summary">${summary}</div>${exActiveChipsHtml()}</div>`;
    if (!events.length) {
      html += `<div class="list-empty compact">${ic("search", 22)}<strong>没有匹配的事件</strong><p>${ex.query.trim() || exActiveFilterCount() || ex.onlyErrors ? "尝试缩短关键词、移除部分筛选，或切换到“全部事件”视图。" : "当前语料中还没有可检索的事件。"}</p><button class="btn btn-outline btn-sm" type="button" data-action="explorer-clear-filters">清除全部筛选</button></div>`;
      return html;
    }
    html += `<div class="ex-table" role="list"><div class="ex-tr ex-th" aria-hidden="true"><span>轨迹</span><span>步骤</span><span>工具 / 来源</span><span>摘要</span></div>${events.map(explorerEventRowHtml).join("")}</div>`;
    if (matched > events.length) html += `<div class="ex-more-note">当前显示前 ${events.length} 条，共 ${matched} 条匹配。缩小查询或叠加左侧分面以进一步聚焦。</div>`;
    return html;
  }
  function renderExplorerPatterns() {
    const ex = state.explorer; const res = ex.patterns || null;
    if (ex.patternsLoading && !res) return `<div class="ex-loading"><span class="spinner"></span><span>正在聚类错误与异常输出…</span></div>`;
    const pats = res && Array.isArray(res.patterns) ? res.patterns : [];
    let summary = `对 ${res ? Number(res.total_scanned) || 0 : 0} 个异常 / 错误输出做模板化聚类，得到 <b>${pats.length}</b> 个模式${res && res.elapsed_ms != null ? ` · ${Number(res.elapsed_ms).toFixed(1)} ms` : ""}`;
    let html = `<div class="ex-results-head"><div class="ex-results-summary">${summary}</div>${exActiveChipsHtml()}</div>`;
    if (!pats.length) {
      html += `<div class="list-empty compact">${ic("layers", 22)}<strong>没有可聚类的异常输出</strong><p>当前筛选条件下未发现错误步骤。移除部分筛选或返回“全文事件”继续排查。</p><button class="btn btn-outline btn-sm" type="button" data-action="explorer-clear-filters">清除全部筛选</button></div>`;
      return html;
    }
    html += `<div class="ex-patterns">${pats.map((p) => {
      const bars = (p.mini_bars || []).map((v) => `<i style="height:${Math.max(8, Math.round((Number(v) || 0) * 30))}px"></i>`).join("");
      const samples = (p.samples || []).slice(0, 3).map((s) => {
        const run = state.runMap[s.run_id]; const sid = sidForRaw(run, s.step_index);
        return `<button class="ex-sample" type="button" data-action="explorer-open-event" data-run-id="${attr(s.run_id)}" data-step="${Number(s.step_index) || 0}" title="在审查台打开样例"><span class="mono">${esc(sid ? sidText(sid) : (s.item_id || "步骤"))}</span><em>${esc(clip(run ? runShort(run) : s.run_id, 22))}</em>${iconSvg("chev-r", 11)}</button>`;
      }).join("");
      return `<article class="ex-pat">
        <div class="ex-pat-count"><b>${Number(p.count) || 0}</b><span>${Number(p.pct) || 0}%</span><small>命中</small></div>
        <div class="ex-pat-main">
          <div class="ex-pat-tmpl mono" title="${attr(p.template || "")}">${esc(p.template || "（空模板）")}</div>
          <div class="ex-pat-meta"><span class="ex-pat-tool mono">${iconSvg("terminal", 12)} ${esc(p.top_tool || "未知工具")}</span><span>涉及 ${Number(p.run_count) || 0} 条轨迹</span><span>${samples ? "样例" : "无样例"}</span></div>
          ${samples ? `<div class="ex-pat-samples">${samples}</div>` : ""}
        </div>
        <div class="ex-pat-side"><div class="ex-pat-bars" title="该模式在语料中的分布">${bars}</div><span class="ex-pat-barcap">语料分布</span></div>
      </article>`;
    }).join("")}</div>`;
    return html;
  }
  function renderExplorerDatasets() {
    const ex = state.explorer; const dsList = ex.datasets || []; const run = selectedRun(); const busy = Boolean(ex.datasetBusy);
    let html = `<section class="ex-ds-create">
      <div class="ex-ds-create-head"><div><b>新建样本集</b><span>将选定的轨迹连同笔记、书签与消息结构整理为可导出的版本化样本集。</span></div></div>
      <div class="ex-ds-form">
        <input id="exDsName" type="text" maxlength="80" placeholder="评测集名称，例如：弱验证失败样本" autocomplete="off" spellcheck="false" aria-label="评测集名称" />
        <input id="exDsDesc" type="text" maxlength="300" placeholder="说明（可选）" autocomplete="off" spellcheck="false" aria-label="评测集说明" />
        <button class="btn btn-primary btn-sm" type="button" data-action="explorer-create-dataset" ${busy ? "disabled" : ""}>${busy ? `<span class="spinner sm"></span>` : iconSvg("plus", 14)} 创建评测集</button>
      </div>
    </section>`;
    if (!dsList.length) {
      html += `<div class="ex-ds-empty"><div class="ex-ds-empty-ico">${iconSvg("layers", 22)}</div><strong>还没有评测集</strong><p>先在上方命名并创建一个评测集，然后点击「沉淀当前轨迹」，将 <b>${esc(clip(run ? runShort(run) : "当前轨迹", 28))}</b> 连同审查状态写入版本化样本集。</p></div>`;
      return html;
    }
    html += `<div class="ex-ds-list">${dsList.map((ds) => {
      const items = Array.isArray(ds.items) ? ds.items : []; const vc = ds.verdict_counts || {};
      const shown = items.slice(0, 8).map((it) => {
        const r = state.runMap[it.run_id];
        return `<div class="ex-ds-item ${r ? "" : "is-ghost"}">
          <span class="ex-ds-item-main"><b title="${attr(it.run_id)}">${esc(r ? runShort(r) : clip(it.run_id, 30))}</b><small>${esc(it.agent_type || "—")} · ${Number(it.step_count) || 0} 步${Number(it.bookmark_count) ? ` · ${Number(it.bookmark_count)} 书签` : ""}${it.notes ? " · 含笔记" : ""}</small></span>
          <span class="ex-verdict v-${esc(String(it.verdict || "pending"))}">${esc(exVerdictLabel(it.verdict))}</span>
          ${r ? `<button class="text-btn" type="button" data-action="explorer-open-run" data-run-id="${attr(it.run_id)}">打开 ${iconSvg("arrow-r", 12)}</button>` : `<span class="ex-ghost-note">不在当前工作区</span>`}
        </div>`;
      }).join("");
      return `<article class="ex-ds-card">
        <div class="ex-ds-head">
          <div class="ex-ds-title-wrap"><div class="ex-ds-title"><h3>${esc(ds.name || "未命名评测集")}</h3><span class="ex-ds-ver mono">v${Number(ds.version) || 1}</span></div>${ds.description ? `<p>${esc(ds.description)}</p>` : ""}</div>
          <div class="ex-ds-actions">
            <a class="btn btn-outline btn-sm" href="${attr(exExportUrl(ds.id, "jsonl"))}" download>${iconSvg("download", 13)} JSONL</a>
            <a class="btn btn-outline btn-sm" href="${attr(exExportUrl(ds.id, "parquet"))}" download>${iconSvg("download", 13)} Parquet</a>
            <button class="btn btn-primary btn-sm" type="button" data-action="explorer-promote-to" data-dataset-id="${attr(ds.id)}" ${busy || !run ? "disabled" : ""}>${busy ? `<span class="spinner sm"></span>` : iconSvg("plus", 13)} 加入当前轨迹</button>
          </div>
        </div>
        <div class="ex-ds-meta"><span><b>${Number(ds.item_count) || 0}</b> 条样本</span><span>更新于 ${esc(exFmtDate(ds.updated_at))}</span></div>
        ${shown ? `<div class="ex-ds-items">${shown}${items.length > 8 ? `<div class="ex-ds-more">另有 ${items.length - 8} 条样本未展开</div>` : ""}</div>` : `<div class="ex-ds-none">该评测集还没有样本。点击「沉淀当前轨迹」加入第一条。</div>`}
      </article>`;
    }).join("")}</div>`;
    return html;
  }
  function explorerSearchBarHtml() {
    const ex = state.explorer;
    return `<div class="ex-toolbar">
      <label class="ex-search" for="exQueryInput">${iconSvg("search", 15)}<input id="exQueryInput" type="text" placeholder="输入关键词检索原始消息…" value="${attr(ex.query)}" autocomplete="off" spellcheck="false" aria-label="跨轨迹全文检索" /><span class="ex-search-busy" id="exSearchBusy" hidden><span class="spinner xs"></span></span><kbd>/</kbd></label>
      <span class="ex-toolbar-note">${ex.query.trim() || exActiveFilterCount() ? "筛选已作用于全文检索" : "实时查询本地倒排索引"}</span>
    </div>`;
  }
  function renderExplorerResults() {
    const mode = state.explorer.mode;
    if (state.explorer.error && state.explorer.loadedOnce) {
      // Last search failed: keep old results visible when present; render an inline banner.
      const banner = `<div class="ex-banner is-error">${iconSvg("alert", 14)}<span>${esc(state.explorer.error)}</span><button class="text-btn" type="button" data-action="explorer-retry">重试</button></div>`;
      return banner + (mode === "patterns" ? renderExplorerPatterns() : mode === "datasets" ? renderExplorerDatasets() : renderExplorerEvents());
    }
    if (mode === "patterns") return renderExplorerPatterns();
    if (mode === "datasets") return renderExplorerDatasets();
    return renderExplorerEvents();
  }
  function renderExplorerView(opts) {
    const ex = state.explorer;
    ex.mode = "events"; ex.onlyErrors = false;
    if (ex.loading && !ex.loadedOnce) {
      return `<section class="explorer-view view-enter"><div class="state-screen"><span class="spinner lg"></span><strong>正在汇总语料分面与事件索引</strong><p>读取轨迹属性、工具字段并运行跨轨迹检索…</p></div></section>`;
    }
    if (ex.error && !ex.loadedOnce) {
      return `<section class="explorer-view view-enter"><div class="state-screen">${ic("alert", 26)}<strong>无法加载探索数据</strong><p>${esc(ex.error)}</p><button class="btn btn-primary btn-sm" type="button" data-action="explorer-retry">${ic("refresh", 14)} 重试</button></div></section>`;
    }
    const run = selectedRun();
    const busy = Boolean(ex.datasetBusy);
    return `<section class="explorer-view mode-${ex.mode} ${opts && opts.animate ? "view-enter" : ""}">
      <div class="view-head ex-head">
        <div class="view-head-main">
          <h1 class="view-title">探索</h1>
          <p class="view-sub">跨轨迹全文检索，定位包含指定内容的原始消息并跳转到对应步骤查看。</p>
        </div>
        <div class="view-head-actions">
</div>
      </div>
      <div class="ex-views" id="exViews">${renderExplorerViews()}</div>
      <div class="ex-body">
        <aside class="ex-facets" id="exFacets" aria-label="分面筛选">${renderExplorerFacets()}</aside>
        <div class="ex-main">
          <div class="ex-maintabs"><div class="seg-tabs ex-modes" id="exModeTabs" role="tablist" aria-label="探索模式">${explorerModeTabsHtml()}</div>${ex.mode === "events" || ex.mode === "patterns" ? explorerSearchBarHtml() : `<span class="ex-ds-count">${(ex.datasets || []).length} 个评测集 · 版本随每次沉淀递增</span>`}</div>
          <div class="ex-results-scroll" id="exResultsScroll"><div class="ex-results" id="exResults">${renderExplorerResults()}</div></div>
        </div>
      </div>
    </section>`;
  }

  /* ------------------------------------------------------------------------
     Plugin center (rail = plugins)
     ------------------------------------------------------------------------ */
  function pluginSwitchHtml(p, opts) {
    const o = opts || {};
    const eff = pluginEffective(p);
    const paused = p.requires_ai && state.plugins.manualOnly;
    const busy = Boolean(state.plugins.busy[p.id]);
    const label = busy
      ? L(`${pluginDisplayName(p)}状态切换中`, `${pluginDisplayName(p)} status is changing`)
      : eff
      ? L(`停用 ${pluginDisplayName(p)}`, `Disable ${pluginDisplayName(p)}`)
      : L(`启用 ${pluginDisplayName(p)}`, `Enable ${pluginDisplayName(p)}`);
    const title = busy
      ? label
      : paused
      ? L("点击启用将退出纯人工模式", "Enable this plugin to leave manual-only mode")
      : label;
    return `<button class="pl-switch ${eff ? "is-on" : ""} ${paused ? "is-paused" : ""} ${busy ? "is-busy" : ""}" type="button" role="switch" aria-checked="${eff}" aria-busy="${busy}" aria-label="${attr(label)}" data-action="toggle-plugin" data-plugin-id="${attr(p.id)}" ${busy ? "disabled" : ""} title="${attr(title)}"><i></i></button>`;
  }
  const SLOT_LABELS = {
    dock: "底部提问栏", heatmap: "风险热力图", inspector_tabs: "检查器页签", settings_tabs: "设置页槽位",
    context_actions: "上下文动作", step_actions: "步骤行内动作", has_custom_action: "外部检查动作", action_label: "动作文案",
  };
  function selectedPluginDetail(items) {
    const list = items || state.plugins.items || [];
    return list.find((x) => x.id === state.plugins.selectedId) || list.find((x) => x.requires_ai) || list[0] || null;
  }
  function pluginNavRowHtml(p, selectedId) {
    const meta = pluginMeta(p);
    const eff = pluginEffective(p);
    const paused = p.requires_ai && state.plugins.manualOnly;
    return `<button class="pl-nav-row ${p.id === selectedId ? "is-selected" : ""} ${eff ? "" : "is-off"}" type="button" role="option" aria-selected="${p.id === selectedId}" data-action="select-plugin-detail" data-plugin-id="${attr(p.id)}">
      <span class="pl-nav-ico">${iconSvg(meta.icon, 15)}</span>
      <span class="pl-nav-label">${esc(pluginDisplayName(p))}</span>
      ${!p.builtin ? `<span class="pl-ext-mini">${L("外", "ext")}</span>` : ""}
      <span class="pl-nav-state ${eff ? "is-on" : paused ? "is-paused" : ""}" title="${paused ? L("纯人工模式暂停", "Paused in manual-only mode") : eff ? L("已启用", "Enabled") : L("已停用", "Disabled")}"></span>
    </button>`;
  }
  function pluginNavGroupsHtml() {
    const items = state.plugins.items || [];
    const q = state.plugins.search.trim().toLowerCase();
    const filtered = items.filter((p) => !q || `${pluginDisplayName(p)} ${p.name} ${p.id} ${pluginDisplayDesc(p)}`.toLowerCase().includes(q));
    const groups = [
      [L("AI 辅助插件", "AI Plugins"), filtered.filter((p) => p.requires_ai && p.builtin)],
      [L("视图与离线分析", "Views & Offline Analysis"), filtered.filter((p) => !p.requires_ai && p.builtin && !["importer", "exporter", "storage"].includes(p.kind))],
      [L("导入与解析连接器", "Importers & Parsers"), filtered.filter((p) => p.builtin && p.kind === "importer")],
      [L("导出与存储扩展", "Exporters & Storage"), filtered.filter((p) => p.builtin && ["exporter", "storage"].includes(p.kind))],
      [L("外部插件", "External Plugins"), filtered.filter((p) => !p.builtin)],
    ];
    const selected = selectedPluginDetail(items);
    const html = groups.map(([title, list]) => list.length ? `<div class="pl-nav-group"><div class="pl-nav-group-title"><span>${title}</span><span class="mono">${list.length}</span></div>${list.map((p) => pluginNavRowHtml(p, selected && selected.id)).join("")}</div>` : "").join("");
    return html || `<div class="pl-nav-empty">${L("没有匹配的插件", "No matching plugins")}</div>`;
  }
  function pluginResolvedBaseUrl(p) {
    const kind = p.id === "ai_translator" ? "translate" : p.id === "ai_rule_audit" ? "audit" : "diagnosis";
    const cfg = (state.plugins.configs || {})[kind];
    if (!cfg) return "";
    if (kind === "diagnosis") return (cfg.resolved && cfg.resolved.base_url) || cfg.base_url || "";
    return ((cfg.profiles || []).find((x) => x.id === cfg.active_profile_id) || {}).base_url || cfg.base_url || "";
  }
  function pluginModelConfigHtml(p) {
    if (p.id === "behavioral_diff") return `<div class="pl-kv-row"><span>默认对齐方式</span><b>离线确定性 · 同初态任务匹配</b></div><div class="pl-kv-row"><span>LLM 归因</span><b>可选 · 由调用参数显式开启（默认关闭）</b></div>`;
    const kind = p.id === "ai_translator" ? "translate" : (p.id === "ai_rule_audit" ? "audit" : "diagnosis");
    const cfg = readPluginConfig(p, kind);
    if (!cfg) return `<div class="pl-kv-row"><span>模型配置</span><b>读取中或未提供</b></div>`;
    return `<div class="pl-kv-row"><span>当前模型</span><b class="mono">${esc(cfg.model || "未指定")}</b></div><div class="pl-kv-row"><span>凭据状态</span><b class="${cfg.ok ? "is-ok" : "is-warn"}">${cfg.mock ? "离线模拟模式" : cfg.ok ? "密钥已配置" : "缺少密钥"}</b></div>`;
  }
  function pluginRunResultBlock(p, run, step) {
    if (!run) return `<div class="pl-run-empty">当前没有可用轨迹。</div>`;
    const results = pluginResultsFor(run);
    const key = pluginResultKeyFor(p, step);
    const res = results[key] || (p.id !== "ai_translator" ? results[p.id] : null) || null;
    if (res && res.status === "running") {
      const pct = Math.max(8, Math.min(96, Number(res.percent) || 14));
      const msg = res.message || (p.requires_ai ? "正在等待模型服务流式返回…" : "本地确定性计算中…");
      const elapsedTxt = res.elapsedMs != null ? fmtElapsed(res.elapsedMs) : "";
      const phaseTxt = res.executionMode === "subprocess" ? "子进程隔离" : (res.phase || "流式执行");
      return `<div class="pl-run-status is-running" data-stream-plugin="${attr(p.id)}" data-stream-key="${attr(key)}">
        <div class="pp-stream-top">${turnDotsHtml(p.name)}<div class="pp-stream-info"><b>正在执行 ${esc(p.name)}</b><span class="pp-stream-msg">${esc(msg)}</span></div><span class="pp-stream-elapsed mono">${esc(elapsedTxt)}</span></div>
        <div class="pp-stream-bar"><div class="pp-stream-fill" style="width:${pct}%"></div></div>
        <div class="pp-stream-foot"><span class="pp-stream-phase">${esc(phaseTxt)}</span><button class="pp-cancel-btn" type="button" data-action="cancel-plugin-run" data-run-id="${attr(run.id)}" data-plugin-id="${attr(p.id)}" data-result-key="${attr(key)}">取消</button></div>
      </div>`;
    }
    if (res && res.status === "error") return `<div class="pl-run-status is-error">${iconSvg("alert", 15)}<div><b>执行未完成${res.statusCode ? ` · HTTP ${res.statusCode}` : ""}</b><p>${esc(res.error || "插件返回未知错误")}</p></div></div>`;
    if (res && res.status === "done") return `<div class="pl-run-result">${renderPluginResult(p, res, run, step)}</div>`;
    return `<div class="pl-run-empty">${iconSvg("play", 18)}<b>尚未在本次会话运行</b><p>结果只保存在当前会话，不写入轨迹证据。</p></div>`;
  }
  function externalPluginDangerHtml(p) {
    const controls = state.plugins.confirmUninstall
      ? `<span class="pl-confirm-copy">确定移除文件？</span><button class="btn btn-outline btn-sm" type="button" data-action="cancel-uninstall-plugin">取消</button><button class="btn btn-danger-soft btn-sm" type="button" data-action="confirm-uninstall-plugin" data-plugin-id="${attr(p.id)}">确认移除</button>`
      : `<button class="btn btn-outline btn-sm btn-text-danger" type="button" data-action="uninstall-plugin" data-plugin-id="${attr(p.id)}">${iconSvg("trash", 13)} 卸载外部插件</button>`;
    return `<section class="pl-detail-section pl-danger-section"><h3>外部插件文件</h3><div class="pl-source-path mono" title="${attr(p.source_path || "")}">${esc(p.source_path || "")}</div><div class="pl-section-actions">${controls}<button class="text-btn" type="button" data-action="open-plugin-dir">打开目录</button></div></section>`;
  }
  function pluginManifestObject(p) {
    return {
      id: p.id, name: p.name, version: p.version, author: p.author, kind: p.kind,
      requires_ai: p.requires_ai, default_enabled: p.default_enabled,
      default_action: p.default_action || (p.ui_slots && p.ui_slots.primary_action) || "",
      permissions: p.permissions || {}, capabilities: p.capabilities || [], ui_slots: p.ui_slots || {},
      builtin: Boolean(p.builtin), source_path: p.source_path || "",
    };
  }
  function pluginOverviewHtml(p) {
    const eff = pluginEffective(p);
    const canRunOffline = state.plugins.manualOnly && pluginHasOfflineAction(p);
    const slots = p.ui_slots || {};
    const slotRows = Object.entries(slots).filter(([k, v]) => v !== false && (!Array.isArray(v) || v.length) && k !== "has_custom_action" && k !== "action_label" && k !== "primary_action" && k !== "offline_actions" && k !== "settings_labels");
    const kindCfg = p.id === "ai_translator" ? "translate" : p.id === "ai_rule_audit" ? "audit" : "diagnosis";
    const perm = p.permissions || {};
    const baseUrl = pluginResolvedBaseUrl(p);
    const envList = Array.isArray(perm.env) ? perm.env : [];
    const sha = p.sha256 || "";
    return `<div class="pl-detail-sections">
      ${!eff ? `<div class="pl-inline-notice">${iconSvg("info", 14)}<span>${canRunOffline ? "纯人工模式已开启：本插件的 AI 页签与 LLM 能力暂停，但离线对比动作仍可运行。" : state.plugins.manualOnly && p.requires_ai ? "纯人工模式已启用：此 AI 插件的界面入口和后端接口均已暂停。" : "此插件已停用。启用后对应 UI 槽位才会挂载，后端门禁同时解除。"}</span></div>` : ""}
      <section class="pl-detail-section"><h3>运行与模型端点</h3>
        <div class="pl-kv-grid">
          <div class="pl-kv-row"><span>执行方式</span><b>${pluginHasOfflineAction(p) ? "离线确定性对比 + 可选 AI 归因" : p.requires_ai ? "AI 辅助 · 调用模型推理端点" : "纯离线 · 不发起模型请求"}</b></div>
          <div class="pl-kv-row"><span>包来源</span><b>${p.builtin ? `TrajLens 内置 · ${esc(p.author || "")}` : `外部插件 · ${esc(p.author || "未知作者")}`}</b></div>
          ${pluginModelConfigHtml(p)}
          ${p.requires_ai && baseUrl ? `<div class="pl-kv-row"><span>网络端点</span><b class="mono pl-url-val" title="${attr(baseUrl)}">${esc(baseUrl)}</b></div>` : ""}
        </div>
        ${p.requires_ai ? `<div class="pl-section-actions"><button class="btn btn-outline btn-sm" type="button" data-action="open-plugin-settings" data-settings-tab="${kindCfg}">${iconSvg("settings", 13)} ${L(kindCfg === "diagnosis" ? "打开诊断模型配置" : kindCfg === "audit" ? "打开审查模型配置" : "打开翻译模型配置", kindCfg === "diagnosis" ? "Open diagnosis model settings" : kindCfg === "audit" ? "Open audit model settings" : "Open translation model settings")}</button></div>` : ""}
      </section>
      <section class="pl-detail-section"><h3>权限声明与宿主边界 <span class="pl-count-note">进程内运行 · 无 OS 沙箱</span></h3>
        <div class="pl-perm-table">
          <div class="pl-perm-row"><span class="mono">网络访问</span><p>${esc(perm.network || (p.requires_ai ? "模型推理端点（未在 permissions 中显式声明）" : "插件未显式声明网络需求；宿主未实施网络隔离"))}</p></div>
          <div class="pl-perm-row"><span class="mono">文件读写</span><p>${esc(perm.files || (p.builtin ? "读取本地轨迹与索引缓存" : "插件未显式声明文件范围；理论上可读写宿主可及文件"))}</p></div>
          <div class="pl-perm-row"><span class="mono">环境变量</span><p>${envList.length ? `<code>${envList.map((x) => esc(x)).join("</code> <code>")}</code>` : `<span class="pl-muted-txt">未声明特定变量（宿主进程环境理论可读）</span>`}</p></div>
          <div class="pl-perm-row"><span class="mono">宿主进程</span><p>${esc(perm.process || "本地 Python 宿主进程内直接执行")}</p></div>
        </div>
      </section>
      <section class="pl-detail-section"><h3>来源与完整性</h3>
        <div class="pl-kv-grid">
          <div class="pl-kv-row"><span>源码位置</span><b class="mono pl-url-val" title="${attr(p.source_path || "内置模块")}">${esc(p.source_path || "内置模块（随宿主版本发布）")}</b></div>
          <div class="pl-kv-row"><span>SHA-256</span><b class="mono pl-hash-cell">${sha ? `<span title="${attr(sha)}">${esc(sha.slice(0, 16))}…</span><button class="copy-mini" type="button" data-action="copy-plugin-sha" data-sha="${attr(sha)}" title="复制完整 SHA-256">${iconSvg("copy", 11)}</button>` : `<span class="pl-muted-txt">内置代码随包分发</span>`}</b></div>
        </div>
      </section>
      <section class="pl-detail-section"><h3>UI 槽位贡献 <span class="pl-count-note">${slotRows.length}</span></h3>
        ${slotRows.length ? `<div class="pl-slot-table">${slotRows.map(([k, v]) => `<div class="pl-slot-row"><span class="mono pl-slot-key">${esc(SLOT_LABELS[k] || k)}</span><span class="pl-slot-vals">${Array.isArray(v) ? v.map((x) => `<code>${esc(x)}</code>`).join("") : `<code>${esc(String(v))}</code>`}</span></div>`).join("")}</div>` : `<p class="pl-muted-p">此插件通过通用外部动作槽位挂载。</p>`}
      </section>
      <section class="pl-detail-section"><h3>能力声明</h3><div class="pl-cap-chips">${(p.capabilities || []).map((c) => `<code>${esc(c)}</code>`).join("") || "<span>inspect</span>"}</div></section>
      ${!p.builtin ? externalPluginDangerHtml(p) : ""}
    </div>`;
  }
  function pluginRunTabHtml(p) {
    const pstate = state.plugins;
    const runId = pstate.contextRunId && state.runMap[pstate.contextRunId] ? pstate.contextRunId : (selectedRun() ? selectedRun().id : "");
    const run = state.runMap[runId] || null;
    const step = run ? (run.steps.find((s) => s.sid === state.selectedStepSid) || run.steps[0]) : null;
    const eff = pluginEffective(p);
    const canOffline = state.plugins.manualOnly && pluginHasOfflineAction(p) && p.configured_enabled !== false;
    const canRun = eff || canOffline;
    const isBd = (p.capabilities || []).includes("behavioral_diff");
    const isTr = (p.capabilities || []).includes("translate") || p.default_action === "translate_step";
    let peerId = pstate.peerRunId && state.runMap[pstate.peerRunId] && pstate.peerRunId !== runId ? pstate.peerRunId : "";
    if (!peerId) { const alt = state.runs.find((r) => r.id !== runId); peerId = alt ? alt.id : ""; }
    if (isBd && pstate.peerRunId !== peerId) pstate.peerRunId = peerId;
    const label = canOffline && !eff ? "运行离线对比" : pluginActionLabel(p, null, step).replace(/^重新/, "运行");
    const ep = pstate.extParams[p.id];
    const epText = typeof ep === "string" ? ep : JSON.stringify(ep || {}, null, 2);
    return `<div class="pl-detail-sections pl-run-tab">
      <div class="pl-context-bar">
        <label><span>目标轨迹</span><select id="plContextRunSelect" aria-label="插件目标轨迹">${state.runs.map((r) => `<option value="${attr(r.id)}" ${run && r.id === run.id ? "selected" : ""}>${esc(clip(r.taskTitle, 34))} · ${r.metrics.steps}步</option>`).join("")}</select></label>
        ${isTr && run ? `<label class="pl-context-step"><span>目标步骤</span><select id="plContextStepSelect" aria-label="翻译目标步骤">${run.steps.map((s) => `<option value="${attr(s.sid)}" ${step && s.sid === step.sid ? "selected" : ""}>${sidText(s.sid)} · ${esc(clip(s.title, 20))}</option>`).join("")}</select></label>` : ""}
        ${isBd ? `<label class="pl-peer-label"><span>对照轨迹</span><select id="plPeerRunSelect" aria-label="行为差异对照轨迹">${state.runs.map((r) => `<option value="${attr(r.id)}" ${r.id === peerId ? "selected" : ""} ${run && r.id === run.id ? "disabled" : ""}>${esc(clip(r.taskTitle, 30))} · ${r.metrics.steps}步</option>`).join("")}</select></label>` : ""}
        <button class="btn btn-primary btn-sm pl-run-btn" type="button" data-action="run-plugin" data-plugin-id="${attr(p.id)}" ${!canRun ? "disabled" : ""}>${iconSvg(p.id === "ai_translator" ? "languages" : "play", 12)} ${esc(label)}</button>
      </div>
      ${!canRun ? `<div class="pl-inline-notice is-warn">${iconSvg("lock", 14)}<span>${state.plugins.manualOnly && p.requires_ai && p.configured_enabled !== false ? "纯人工模式中该动作需要模型调用，离线执行已被后端门禁拦截。" : "插件未启用，后端执行接口当前返回 403。请先打开右上角开关。"}</span></div>` : `<div class="pl-run-meta">执行动作：<code class="mono">${esc((p.ui_slots && p.ui_slots.primary_action) || p.default_action || (p.capabilities || [])[0] || "inspect")}</code> · 上下文：${run ? `${esc(run.repoLabel)} · ${isTr && step ? sidText(step.sid) : `${run.metrics.steps} 步`}` : "无"} · ${canOffline && !eff ? "离线确定性模式（不调用 LLM）" : p.requires_ai ? "按插件动作类型调用模型或本地对齐" : "仅在本地计算"}</div>`}
      ${!p.builtin ? `<details class="pl-ext-payload-box"><summary><span>透传 payload 参数（JSON）</span><span class="mono">payload</span></summary><textarea id="plExtPayloadInput" class="ext-params-input mono" rows="5" spellcheck="false">${esc(epText)}</textarea></details>` : ""}
      ${pluginRunResultBlock(p, run, step)}
    </div>`;
  }
  function pluginDetailBodyHtml(p) {
    const tab = state.plugins.detailTab || "overview";
    if (tab === "run") return pluginRunTabHtml(p);
    if (tab === "manifest") {
      const m = pluginManifestObject(p);
      return `<div class="pl-code-view"><div class="pl-code-bar"><span>PluginManifest + 宿主来源字段 · JSON</span><button class="text-btn" type="button" data-action="copy-plugin-manifest" data-plugin-id="${attr(p.id)}">${iconSvg("copy", 11)} 复制</button></div><pre>${highlightJson(m)}</pre></div>`;
    }
    if (tab === "source") {
      const src = state.plugins.source;
      return `<div class="pl-code-view"><div class="pl-code-bar"><span>${src && src.filename ? esc(src.filename) : esc(p.source_path || "外部源码")}</span><button class="text-btn" type="button" data-action="reload-plugin-source" data-plugin-id="${attr(p.id)}">${iconSvg("refresh", 11)} 重新读取</button></div>${state.plugins.sourceLoading ? `<div class="pl-code-loading"><span class="spinner"></span>读取源码…</div>` : src ? `<pre>${esc(src.content || "")}</pre>` : `<div class="pl-code-loading">源码尚未读取</div>`}</div>`;
    }
    return pluginOverviewHtml(p);
  }
  function renderPluginsView(opts) {
    const p = state.plugins;
    if (!p.loaded && p.loading) {
      return `<section class="plugins-view view-enter"><div class="state-screen"><span class="spinner lg"></span><strong>正在读取插件清单</strong><p>扫描内置插件与外部目录…</p></div></section>`;
    }
    if (p.loaded && p.error && !(p.items || []).length) {
      return `<section class="plugins-view view-enter"><div class="state-screen">${ic("alert", 26)}<strong>无法读取插件清单</strong><p>${esc(p.error)}</p><button class="btn btn-primary btn-sm" type="button" data-action="reload-plugins">${ic("refresh", 14)} 重试</button></div></section>`;
    }
    const items = p.items || [];
    const sel = selectedPluginDetail(items);
    if (sel && p.selectedId !== sel.id) p.selectedId = sel.id;
    const ai = items.filter((x) => x.requires_ai);
    const ext = items.filter((x) => !x.builtin);
    const busyAll = Boolean(p.busy && p.busy.__all);
    const loadErrors = p.loadErrors || [];
    const meta = sel ? pluginMeta(sel) : pluginMeta({});
    const detailTab = p.detailTab || "overview";
    const tabs = sel ? [["overview", L("概览", "Overview")], ["run", L("运行", "Run")], ["manifest", L("清单", "Manifest")], ...(!sel.builtin ? [["source", L("源码", "Source")]] : [])] : [];
    return `<section class="plugins-view pl-workbench ${opts && opts.animate ? "view-enter" : ""}">
      <div class="pl-page-top">
        <div class="view-head pl-head">
          <div class="view-head-main"><h1 class="view-title">${L("插件", "Plugins")}</h1><p class="view-sub">${L("AI 辅助与专项分析以插件挂载；关闭后界面槽位与后端接口同步裁剪。", "AI assistance and specialized analyses mount as plugins; disabling one removes its UI slots and backend endpoints.")}</p></div>
          <div class="view-head-actions">
            <button class="btn btn-outline btn-sm" type="button" data-action="reload-plugins" ${busyAll ? "disabled" : ""}>${ic("refresh", 13, busyAll ? "spin" : "")} ${L("重新扫描", "Rescan")}</button>
            <button class="btn btn-primary btn-sm" type="button" data-action="toggle-plugin-menu" aria-haspopup="menu" aria-expanded="false" ${busyAll ? "disabled" : ""}>${ic("plus", 13)} ${L("添加插件", "Add Plugin")} ${ic("chev-d", 12)}</button>
          </div>
        </div>
        <div class="pl-baseline-strip ${p.manualOnly ? "is-manual" : ""}">
          <span class="pl-baseline-ico">${iconSvg("shield", 15)}</span>
          <span class="pl-baseline-text"><b>${L("离线基础能力", "Offline Baseline")}</b><span>${L("导入、浏览、步骤精读与人工标记始终可用，不依赖插件", "Import, browsing, step inspection, and manual annotation always work without plugins")}</span></span>
          <span class="pl-baseline-sep"></span>
          <span class="pl-mode-copy">${L("纯人工模式", "Manual-Only")} <small>${p.manualOnly ? L(`已暂停 ${ai.length} 个 AI 插件`, `${ai.length} AI plugins paused`) : L("暂停全部 AI 插件", "Pause all AI plugins")}</small></span>
          <button class="pl-switch ${p.manualOnly ? "is-on" : ""}" type="button" role="switch" aria-checked="${p.manualOnly}" aria-label="${L("纯人工模式", "Manual-only mode")}" data-action="toggle-manual-mode" ${p.busy.__mode ? "disabled" : ""}><i></i></button>
        </div>
        ${loadErrors.length ? `<div class="pl-load-error" role="alert">${iconSvg("alert", 13)}<span>${loadErrors.length} ${L("个外部插件加载失败：", "external plugin(s) failed to load: ")}${esc(clip(loadErrors[0].error, 110))}</span></div>` : ""}
      </div>
      ${sel ? `<div class="pl-workspace">
        <aside class="pl-nav" aria-label="${L("插件列表", "Plugin list")}">
          <div class="pl-nav-search"><label>${iconSvg("search", 13)}<input id="pluginNavSearch" type="text" value="${attr(p.search || "")}" placeholder="${L("搜索插件", "Search plugins")}" autocomplete="off" spellcheck="false" aria-label="${L("搜索插件", "Search plugins")}" /></label></div>
          <div id="plNavList" class="pl-nav-list" role="listbox">${pluginNavGroupsHtml()}</div>
          <div class="pl-nav-foot"><span class="mono" title="${attr((p.dirs || []).join("\n"))}">${ext.length ? L(`${ext.length} 个外部插件`, `${ext.length} external plugins`) : "plugins/ · drop-in"}</span><button class="icon-btn xs" type="button" data-action="open-plugin-dir" title="${L("打开插件目录", "Open plugins directory")}" aria-label="${L("打开插件目录", "Open plugins directory")}">${iconSvg("folder", 13)}</button></div>
        </aside>
        <div class="pl-detail" data-plugin-detail="${attr(sel.id)}">
          <div class="pl-detail-head">
            <div class="pl-detail-title-row">
              <span class="pl-detail-ico">${iconSvg(meta.icon, 19)}</span>
              <div class="pl-detail-titles"><div class="pl-detail-name-line"><h2>${esc(pluginDisplayName(sel))}</h2><span class="pl-type-tag">${sel.requires_ai ? L("AI 辅助", "AI") : L("纯离线", "Offline")}</span></div><div class="pl-detail-id"><span class="mono">${esc(sel.id)}</span><span>·</span><span class="mono">v${esc(sel.version || "1.0.0")}</span><span>·</span><span>${sel.builtin ? L("内置", "Built-in") : L("外部", "External")}</span></div></div>
              <div class="pl-detail-switch"><span class="pl-switch-label ${pluginEffective(sel) ? "is-on" : ""}">${pluginEffective(sel) ? "已启用" : (sel.requires_ai && p.manualOnly ? "模式暂停" : "已停用")}</span>${pluginSwitchHtml(sel)}</div>
            </div>
            <p class="pl-detail-desc">${esc(pluginDisplayDesc(sel) || L("未提供描述", "No description provided"))}</p>
            <div class="pl-detail-tabs" role="tablist" aria-label="插件详情视图">${tabs.map(([id, label]) => `<button class="pl-detail-tab ${detailTab === id ? "is-active" : ""}" type="button" role="tab" aria-selected="${detailTab === id}" data-action="plugin-detail-tab" data-tab="${id}">${label}</button>`).join("")}<span class="pl-tabs-spacer"></span>${pluginEffective(sel) ? `<button class="text-btn pl-open-in-audit" type="button" data-action="use-plugin-in-audit" data-plugin-id="${attr(sel.id)}">在审查台打开 ${iconSvg("arrow-r", 11)}</button>` : ""}</div>
          </div>
          <div class="pl-detail-scroll" id="plDetailScroll">${pluginDetailBodyHtml(sel)}</div>
        </div>
      </div>` : `<div class="state-screen"><strong>暂无已安装插件</strong><p>添加外部 .py 插件或点击重新扫描。</p></div>`}
    </section>`;
  }

  /* ------------------------------------------------------------------------
     Evidence view
     ------------------------------------------------------------------------ */
  function evidenceKindCls(e) { return e.kind === "反证" ? "counter" : e.kind === "基础事实" ? "base" : e.kind === "外部基准" ? "external" : ""; }
  function evidenceTabsHtml(run) {
    const items = run.evidence.items;
    const counts = {
      all: items.length,
      direct: items.filter((e) => e.kind === "直接证据" || e.kind === "基础事实" || e.kind === "外部基准").length,
      counter: items.filter((e) => e.kind === "反证").length,
      missing: items.filter((e) => e.strength === "missing").length,
    };
    const tabs = [["all", "全部", counts.all], ["direct", "直接证据", counts.direct], ["counter", "反证", counts.counter], ["missing", "缺失", counts.missing]];
    return tabs.map(([id, label, n]) => `<button class="seg-tab ${state.evidenceFilter === id ? "is-active" : ""}" type="button" role="tab" aria-selected="${state.evidenceFilter === id}" data-action="evidence-filter" data-filter="${id}">${label}<b>${n}</b></button>`).join("");
  }
  function evidenceListHtml(run, selected, q) {
    const filtered = evidenceFilteredItems(run);
    if (!filtered.length) {
      return `<div class="list-empty compact">${ic("search", 20)}<strong>没有匹配的证据项</strong><p>尝试更换关键词或切换证据类型。</p><button class="btn btn-outline btn-sm" type="button" data-action="clear-evidence-filters">清除筛选</button></div>`;
    }
    return filtered.map((e) => {
      const isSel = selected && e.eid === selected.eid;
      return `<button class="ev-item ${isSel ? "is-selected" : ""}" type="button" data-action="select-evidence" data-eid="${e.eid}">
        <span class="ev-bar strength-${e.strength}"></span>
        <span class="ev-main">
          <span class="ev-top"><span class="ev-eid">${e.eid}</span><span class="ev-kind ${evidenceKindCls(e)}">${esc(e.kind)}</span><span class="ev-strength-label strength-${e.strength}">${e.strength === "missing" ? "缺失" : `${strengthLabel(e.strength)}证据`}</span></span>
          <span class="ev-title">${hl(e.title, q)}</span>
          <span class="ev-claim">${hl(e.claim, q)}</span>
          ${(e.sids || []).length ? `<span class="ev-refs">${e.sids.slice(0, 6).map((sid) => `<span class="sid-chip">${sidText(sid)}</span>`).join("")}${e.sids.length > 6 ? `<span class="ev-more">+${e.sids.length - 6}</span>` : ""}</span>` : ""}
        </span>
      </button>`;
    }).join("");
  }
  function renderEvidenceView(run) {
    ensureEvidenceSelection(run);
    const items = run.evidence.items;
    const filtered = evidenceFilteredItems(run);
    const selected = filtered.find((e) => e.eid === state.evidenceSelectedEid) || filtered[0] || null;
    const inc = includedEvidence(run).length;
    const counts = {
      strong: items.filter((e) => e.strength === "strong").length,
      medium: items.filter((e) => e.strength === "medium").length,
      weak: items.filter((e) => e.strength === "weak").length,
      missing: run.evidence.missingCount,
      counter: items.filter((e) => e.kind === "反证").length,
    };
    const q = state.evidenceSearch.trim();
    return `<section class="evidence-view view-enter">
      <div class="view-head">
        <div class="view-head-main">
          <h1 class="view-title">证据链</h1>
          <p class="view-sub">把散落在步骤中的事实、反证与缺口组织成可复核的证据结构。每个证据项都保留步骤引用与内容指纹。</p>
          <div class="view-head-meta">
            <span class="meta-chip">${ic("file", 12)}<span class="ellipsis" style="max-width:300px">${esc(run.taskTitle)}</span></span>
            <span class="meta-chip mono">${esc(runShort(run))}</span>
            <span class="meta-chip">纳入报告 <b>${inc}</b> / ${items.length}</span>
            <span class="meta-chip">反证 <b>${counts.counter}</b> · 缺失 <b>${run.evidence.missingCount}</b></span>
          </div>
        </div>
        <div class="view-head-actions">
          <button class="btn btn-outline btn-sm" type="button" data-action="evidence-reverify">${ic("refresh", 14, "reverify-icon")} 重新核验</button>
          <button class="btn btn-primary btn-sm" type="button" data-action="rail" data-rail="audit">${ic("audit", 14)} 在审查台打开</button>
        </div>
      </div>
      <div class="coverage-card">
        <div class="coverage-score"><span>证据完整度</span><b>${run.evidence.completeness}%</b></div>
        <div class="coverage-main">
          <div class="coverage-bar">${items.map((e) => `<i class="strength-${e.strength} ${evidenceIncluded(run, e.eid) ? "" : "is-off"}" title="${e.eid} · ${attr(e.title)} · ${e.strength === "missing" ? "缺失" : strengthLabel(e.strength)}"></i>`).join("")}</div>
          <div class="coverage-legend">
            <span><i class="dot strong"></i>强 ${counts.strong}</span><span><i class="dot medium"></i>中 ${counts.medium}</span><span><i class="dot weak"></i>弱 ${counts.weak}</span><span><i class="dot missing"></i>缺失 ${counts.missing}</span>
            <span class="coverage-note">${items.length} 个证据项 · ${run.evidence.linkCount != null ? `${run.evidence.linkCount} 条步骤链接` : "按步骤引用"}${run.evidence.hashOk != null ? ` · 指纹一致 ${run.evidence.hashOk}` : ""}</span>
          </div>
        </div>
      </div>
      <div class="evidence-body">
        <div class="evidence-list-pane">
          <div class="evidence-tools">
            <div class="seg-tabs sm" id="evidenceTabs" role="tablist" aria-label="证据类型筛选">${evidenceTabsHtml(run)}</div>
            <label class="inline-search full" for="evidenceSearchInput">
              ${iconSvg("search", 14)}
              <input id="evidenceSearchInput" type="text" placeholder="证据项内查找" value="${attr(state.evidenceSearch)}" autocomplete="off" spellcheck="false" aria-label="检索证据" />
              <button class="search-clear" id="evidenceSearchClear" type="button" data-action="clear-evidence-search" aria-label="清除检索" ${state.evidenceSearch ? "" : "hidden"}>${iconSvg("close", 11)}</button>
            </label>
          </div>
          <div class="evidence-list" id="evidenceList">${evidenceListHtml(run, selected, q)}</div>
        </div>
        <div class="evidence-detail-pane" id="evidenceDetailPane">${selected ? renderEvidenceSheet(run, selected, q) : `<div class="state-screen">${ic("link", 24)}<strong>选择一项证据查看详情</strong><p>当前筛选条件下没有可展示的证据项。</p></div>`}</div>
      </div>
    </section>`;
  }
  function renderEvidenceSheet(run, e, q) {
    const included = evidenceIncluded(run, e.eid);
    const qq = q || "";
    let html = `<article class="evidence-sheet">
      <div class="es-top">
        <span class="es-eid">${e.eid}</span>
        <span class="ev-kind ${evidenceKindCls(e)}">${esc(e.kind)}</span>
        <span class="es-strength strength-${e.strength}">${e.strength === "missing" ? `${iconSvg("alert", 12)} 缺失 · 证据缺口` : `${iconSvg("check-circle", 12)} ${strengthLabel(e.strength)}证据强度`}</span>
        <label class="switch-label" title="控制该证据是否进入报告的证据链摘要"><input type="checkbox" class="ev-include-toggle" data-eid="${e.eid}" ${included ? "checked" : ""} /><span class="switch"></span><span>纳入报告</span></label>
      </div>
      <h2 class="es-title">${hl(e.title, qq)}</h2>
      <p class="es-claim">${hl(e.claim, qq)}</p>
      <div class="es-fingerprint">${iconSvg("shield", 13)}<span>内容指纹</span><code>${esc(e.hash)}</code><span class="fp-note">由关联文本稳定生成，用于引用核对</span><button class="copy-mini" type="button" data-action="copy-evidence-hash" data-eid="${e.eid}" title="复制指纹" aria-label="复制内容指纹">${iconSvg("copy", 12)}</button></div>`;
    if (e.strength === "missing") {
      html += `<div class="missing-box">${ic("alert", 20)}<div><strong>该项证据缺失</strong><p>缺失不会阻断审查，但会降低结论强度。请补充独立来源，或在审查意见中明确记录这一限制。</p></div></div>`;
    } else if ((e.excerpts || []).length) {
      html += `<section class="es-section"><h3 class="es-section-title">支持材料</h3>${e.excerpts.map((x) => `<div class="excerpt-card ${x.mono ? "" : "is-plain"} tone-${x.tone || "neutral"}">
        <div class="excerpt-head"><span class="excerpt-label">${esc(x.label)}</span><span class="excerpt-tone">${x.tone === "danger" ? "异常 / 反证" : x.tone === "warn" ? "变更输入" : x.tone === "ok" ? "执行结果" : "摘录"}</span></div>
        <pre>${hl(x.text, qq)}</pre>
      </div>`).join("")}</section>`;
    }
    html += `<section class="es-section"><h3 class="es-section-title">为何重要</h3><p class="es-p">${hl(e.why, qq)}</p></section>`;
    html += `<section class="es-section"><h3 class="es-section-title">证明边界</h3><div class="limit-box">${iconSvg("alert", 14)}<div><b>限制</b><p>${hl(e.limit, qq)}</p></div></div></section>`;
    if (e.linkedFlags && e.linkedFlags.length) {
      html += `<section class="es-section"><h3 class="es-section-title">关联发现</h3><div class="es-flags">${e.linkedFlags.map((fid) => {
        const f = run.risk.flags.find((x) => x.id === fid);
        return f ? `<button class="link-chip sev-${f.severity}" type="button" data-action="open-flag" data-flag-id="${f.id}">${iconSvg("flag", 12)} ${f.id} · ${esc(clip(f.title, 28))}</button>` : "";
      }).join("")}</div></section>`;
    }
    const jumpSids = (e.sids || []).length ? e.sids : (e.claimRefs || []).filter((x) => /^S\d+$/.test(x));
    const primarySid = jumpSids[0] || null;
    html += `<div class="es-footer">
      ${primarySid ? `<button class="btn btn-primary btn-sm" type="button" data-action="evidence-jump" data-sid="${primarySid}">${ic("audit", 14)} 在时间线定位 ${sidText(primarySid)}</button>` : `<span class="es-footer-note">此证据项来自外部基准，不绑定单个步骤</span>`}
      <button class="btn btn-outline btn-sm" type="button" data-action="copy-evidence" data-eid="${e.eid}">${ic("copy", 13)} 复制证据引用</button>
      <span class="spacer"></span>
      <span class="es-footer-note">${esc(runShort(run))} · ${e.eid}</span>
    </div></article>`;
    return html;
  }
  function switchEvidenceSelection(eid) {
    const run = selectedRun(); if (!run) return;
    state.evidenceSelectedEid = eid; persist();
    const runAfter = selectedRun();
    const filtered = evidenceFilteredItems(runAfter);
    const e = filtered.find((x) => x.eid === eid) || runAfter.evidence.items.find((x) => x.eid === eid);
    const detailPane = $("#evidenceDetailPane");
    if (!e || !detailPane) { renderMain({ preserveScroll: true }); return; }
    $$(".ev-item").forEach((b) => b.classList.toggle("is-selected", b.dataset.eid === eid));
    detailPane.innerHTML = renderEvidenceSheet(runAfter, e, state.evidenceSearch.trim());
    detailPane.scrollTop = 0;
  }
  function refreshEvidenceResults() {
    const run = selectedRun(); if (!run) return;
    ensureEvidenceSelection(run);
    const filtered = evidenceFilteredItems(run);
    const selected = filtered.find((e) => e.eid === state.evidenceSelectedEid) || filtered[0] || null;
    const list = $("#evidenceList"); if (list) list.innerHTML = evidenceListHtml(run, selected, state.evidenceSearch.trim());
    const tabs = $("#evidenceTabs"); if (tabs) tabs.innerHTML = evidenceTabsHtml(run);
    const detailPane = $("#evidenceDetailPane");
    if (detailPane) { detailPane.innerHTML = selected ? renderEvidenceSheet(run, selected, state.evidenceSearch.trim()) : `<div class="state-screen">${ic("link", 24)}<strong>选择一项证据查看详情</strong><p>当前筛选条件下没有可展示的证据项。</p></div>`; detailPane.scrollTop = 0; }
    const clear = $("#evidenceSearchClear"); if (clear) clear.hidden = !state.evidenceSearch;
    persist();
  }
  function rerenderEvidencePreservingScroll() {
    const list = $("#evidenceList"), detail = $("#evidenceDetailPane");
    const lt = list ? list.scrollTop : 0, dt = detail ? detail.scrollTop : 0;
    renderMain({});
    const l2 = $("#evidenceList"), d2 = $("#evidenceDetailPane");
    if (l2) l2.scrollTop = lt; if (d2) d2.scrollTop = dt;
  }

  /* ------------------------------------------------------------------------
     Report view
     ------------------------------------------------------------------------ */
  function buildReportMarkdown(run) {
    const date = todayStr();
    const note = (state.notes[run.id] || "").trim();
    const bm = state.bookmarks[run.id] || {};
    const lines = [];
    lines.push("# TrajLens 轨迹阅读摘要", "");
    lines.push(`- **轨迹 ID**：${run.id}`);
    lines.push(`- **Agent / 模型**：${agentModel(run)}`);
    lines.push(`- **数据集**：${run.datasetLabel}`);
    lines.push(`- **原始消息 / 步骤**：${run.metrics.rawMessages} 条 / ${run.metrics.steps} 步`);
    lines.push(`- **导出日期**：${date}`, "");
    if (note) lines.push("## 阅读笔记", "", note, "");
    const bmKeys = Object.keys(bm);
    if (bmKeys.length) {
      lines.push("## 步骤书签", "");
      for (const k of bmKeys) {
        const st = run.steps.find((s) => stepRawKey(s) === String(k));
        const label = st ? sidText(st.sid) : `#${k}`;
        const n = bm[k] && bm[k].note ? bm[k].note : "";
        lines.push(`- ${label}${n ? "：" + n : ""}`);
      }
      lines.push("");
    }
    return lines.join("\n");
  }
  function renderReportView(run) {
    return `<section class="report-view view-enter"><div class="report-scroll" id="reportScroll"><article class="report-sheet" id="reportSheet">
      <div class="report-title-block"><h1 class="report-title">轨迹阅读摘要</h1><div class="report-subject mono">${esc(run.id)}</div></div>
      <section class="report-section"><div class="rs-head"><h4>阅读笔记</h4></div><p class="rs-p">${esc(state.notes[run.id] || '（无笔记）')}</p></section>
    </article></div></section>`;
  }
  function downloadText(filename, text) {
    try {
      const blob = new Blob([text], { type: "text/markdown;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url; a.download = filename; document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1200);
      showToast(`已导出 ${filename}`);
    } catch (_e) { showToast("导出失败，请先复制 Markdown 手动保存", "", null, "error"); }
  }

  /* ------------------------------------------------------------------------
     Command palette
     ------------------------------------------------------------------------ */
  const PALETTE_ACTIONS = [
    { id: "go-audit", title: "前往轨迹查看", sub: "步骤序列与轨迹正文阅读", icon: "audit", side: "视图", run: () => switchRail("audit") },
    { id: "jump-next-err", title: "跳到下一个异常步骤", sub: "在当前轨迹的异常/空返回步骤间循环", icon: "alert", side: "导航", run: () => { if (state.rail !== "audit") switchRail("audit"); jumpErrorStep(1); } },
    { id: "go-plugins", title: "打开插件设置", sub: "启停插件、配置模型参数与安装外部插件", icon: "puzzle", side: "设置", run: () => openSettings("plugins") },
    { id: "add-plugin", title: "添加外部插件", sub: "新建或导入 .py 插件并立即热加载", icon: "plus", side: "插件", run: () => { openSettings("plugins"); openPluginEditor("template"); } },
    { id: "import", title: "导入轨迹", sub: "从本地 JSON / JSONL 文件或粘贴文本导入", icon: "plus", side: "操作", run: () => openImport() },
    { id: "toggle-sidebar", title: "显示 / 收起侧栏", sub: "把更多横向空间留给轨迹内容", icon: "panel-left", side: "布局", run: () => toggleSidebar() },
    { id: "toggle-inspector", title: "显示 / 收起分析面板", sub: "切换右侧分析面板（插件分析与阅读笔记）", icon: "panel-right", side: "布局", run: () => { if (state.rail === "audit") toggleInspector(); else switchRail("audit"); } },
    { id: "toggle-theme", title: "切换明暗主题", sub: "在浅色与深色主题之间切换", icon: "sun", side: "外观", run: () => toggleTheme() },
    { id: "help", title: "快捷键与阅读约定", sub: "键盘操作与三栏阅读约定", icon: "info", side: "帮助", run: () => openShortcuts() },
    { id: "toggle-lang", title: "切换为 English", sub: "切换界面语言为英文（保留专业技术术语）", icon: "languages", side: "语言", run: () => setUiLang(isEn() ? "zh-CN" : "en") },
  ];
  const PALETTE_EN = {
    "go-audit": { title: "Go to Trajectories", sub: "Browse step sequence and trajectory content", side: "View" },
    "jump-next-err": { title: "Jump to Next Error Step", sub: "Cycle through error or empty output steps", side: "Navigate" },
    "go-plugins": { title: "Open Plugin Settings", sub: "Enable or disable plugins, configure model settings, and install extensions", side: "Settings" },
    "add-plugin": { title: "Add External Plugin", sub: "Create or import a .py plugin and hot-load it", side: "Plugin" },
    "import": { title: "Import Trajectory", sub: "Import from a local JSON / JSONL file or pasted text", side: "Action" },
    "toggle-sidebar": { title: "Show / Hide Sidebar", sub: "Leave more horizontal space for trajectory content", side: "Layout" },
    "toggle-inspector": { title: "Show / Hide Analysis Panel", sub: "Toggle the right-hand panel for plugin analysis and reading notes", side: "Layout" },
    "toggle-theme": { title: "Toggle Light / Dark Theme", sub: "Switch between the light and dark themes", side: "Appearance" },
    "help": { title: "Shortcuts & Reading Conventions", sub: "Keyboard controls and three-column reading layout", side: "Help" },
    "toggle-lang": { title: "切换为中文 (Switch to Chinese)", sub: "Switch interface language to Chinese / 切换界面语言为中文", side: "Language" },
  };
  function getPaletteItems(q) {
    const query = String(q || "").trim().toLowerCase();
    const sections = [];
    const localized = PALETTE_ACTIONS.map((a) => {
      if (!isEn()) return a;
      const m = PALETTE_EN[a.id];
      return m ? { ...a, ...m } : a;
    });
    const actions = localized.filter((a) => {
      if (!query) return true;
      const orig = PALETTE_ACTIONS.find((x) => x.id === a.id) || a;
      return `${a.title} ${a.sub} ${orig.title} ${orig.sub} ${a.id}`.toLowerCase().includes(query);
    });
    const runItems = state.runs.filter((r) => !query || [r.name, r.taskTitle, r.id, r.repoLabel, r.datasetLabel, r.agent, r.runTag].join(" ").toLowerCase().includes(query)).slice(0, query ? 6 : 5).map((r) => ({ title: runLabel(r), sub: `${r.datasetLabel} · ${runShort(r)}${r.name ? ` · ${r.id}` : ""}`, icon: "file", side: `${r.metrics.steps} ${L("步", "steps")}`, run: () => { state.rail = "audit"; selectRun(r.id); } }));
    const run = selectedRun();
    const stepItems = [], evItems = [], bmItems = [];
    if (run && query) {
      for (const s of run.steps) {
        if (!stepHaystack(s).includes(query)) continue;
        stepItems.push({ title: `${sidText(s.sid)} · ${stepHeading(s, run)} ${firstLine(s.tool ? s.tool.inputText : (s.summary || s.text))}`, sub: compactText(s.reasoning || s.summary || s.observation || "", 96), icon: kindInfo(s).icon, side: runShort(run), run: () => { state.rail = "audit"; state.timelineFilter = "all"; state.timelineSearch = ""; selectStep(s.sid, { openInspectorTab: "step", scroll: true, flash: true }); } });
        if (stepItems.length >= 7) break;
      }
    }
    if (run && state.bookmarks[run.id]) {
      Object.entries(state.bookmarks[run.id]).forEach(([rawIdx, val]) => {
        const s = run.steps.find((x) => stepRawKey(x) === String(rawIdx));
        if (!s) return;
        const note = (val && val.note) || "";
        const hay = `${sidText(s.sid)} ${stepHeading(s, run)} ${note}`.toLowerCase();
        if (query && !hay.includes(query)) return;
        bmItems.push({ title: `${sidText(s.sid)} · ${stepHeading(s, run)}`, sub: note || L("步骤书签", "Bookmarked step"), icon: "bookmark", side: L("书签", "Bookmark"), run: () => { state.rail = "audit"; selectStep(s.sid, { scroll: true, flash: true }); } });
      });
    }
    const scope = state.paletteScope || "all";
    const scopeCounts = {
      all: actions.length + runItems.length + stepItems.length + bmItems.length,
      runs: runItems.length,
      steps: stepItems.length,
      bookmarks: bmItems.length,
      actions: actions.length,
    };
    if ((scope === "all" || scope === "actions") && actions.length) sections.push({ label: L("命令与视图", "Commands & Views"), items: actions });
    if ((scope === "all" || scope === "runs") && runItems.length) sections.push({ label: L("轨迹", "Trajectories"), items: runItems });
    if ((scope === "all" || scope === "steps") && stepItems.length) sections.push({ label: `${L("当前轨迹步骤", "Steps in Current Trajectory")} · ${runShort(run)}`, items: stepItems });
    if ((scope === "all" || scope === "bookmarks") && bmItems.length) sections.push({ label: L("书签", "Bookmarks"), items: bmItems });
    if (scope === "all" && evItems.length) sections.push({ label: L("证据", "Evidence"), items: evItems.slice(0, 4) });
    const flat = [];
    for (const sec of sections) for (const it of sec.items) flat.push(it);
    return { sections, flat, scopeCounts };
  }
  const PALETTE_SCOPE_LIST = [
    ["all", "全部", "All"],
    ["runs", "轨迹", "Runs"],
    ["steps", "当前步骤", "Steps"],
    ["bookmarks", "书签", "Bookmarks"],
    ["actions", "命令", "Commands"],
  ];
  function renderPalette(q) {
    const res = getPaletteItems(q);
    const scopeWrap = $("#paletteScopes");
    if (scopeWrap) {
      const active = state.paletteScope || "all";
      scopeWrap.innerHTML = PALETTE_SCOPE_LIST.map(([id, zh, en]) => `<button class="pal-scope ${active === id ? "is-active" : ""}" type="button" role="tab" aria-selected="${active === id}" data-action="palette-scope" data-scope="${id}">${L(zh, en)}<b>${res.scopeCounts[id] || 0}</b></button>`).join("");
    }
    paletteItems = res.flat;
    if (paletteIndex >= paletteItems.length) paletteIndex = Math.max(0, paletteItems.length - 1);
    const root = $("#paletteResults");
    if (!paletteItems.length) { root.innerHTML = `<div class="pal-empty">${ic("search", 22)}<div>${L("没有找到相关结果", "No matching results")}: “${esc(q)}”</div></div>`; return; }
    let cursor = 0;
    root.innerHTML = res.sections.map((sec) => {
      const rows = sec.items.map((it) => {
        const idx = cursor; cursor += 1;
        return `<button class="pal-item ${idx === paletteIndex ? "is-active" : ""}" type="button" data-pal-index="${idx}"><span class="pal-ico">${iconSvg(it.icon, 15)}</span><span class="pal-main"><span class="pal-title">${hl(it.title, q)}</span><span class="pal-sub">${hl(it.sub || "", q)}</span></span><span class="pal-side">${esc(it.side || "")}</span></button>`;
      }).join("");
      return `<div class="pal-section"><div class="pal-section-label">${esc(sec.label)}</div>${rows}</div>`;
    }).join("");
    const active = root.querySelector(".pal-item.is-active"); if (active) active.scrollIntoView({ block: "nearest" });
  }
  let focusReturn = null;
  let menuReturnFocus = null;
  function rememberFocus() {
    const el = document.activeElement;
    if (el && el !== document.body && !el.closest(".overlay")) focusReturn = el;
  }
  function restoreFocus() {
    const target = focusReturn && document.contains(focusReturn) ? focusReturn : $(".search-trigger");
    focusReturn = null;
    if (target) requestAnimationFrame(() => { try { target.focus({ preventScroll: true }); } catch (_e) { target.focus(); } });
  }
  function trapOverlayTab(e, overlay) {
    if (!overlay || e.key !== "Tab") return;
    const nodes = Array.from(overlay.querySelectorAll('button:not([disabled]), input:not([disabled]), textarea:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])')).filter((el) => el.offsetParent !== null || el === document.activeElement);
    if (!nodes.length) return;
    const first = nodes[0], last = nodes[nodes.length - 1];
    const active = document.activeElement;
    if (e.shiftKey && (active === first || !overlay.contains(active))) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && (active === last || !overlay.contains(active))) { e.preventDefault(); first.focus(); }
  }
  function openPalette(initialQuery) {
    closePopovers(); rememberFocus(); state.paletteOpen = true; paletteIndex = 0;
    const overlay = $("#paletteOverlay"); overlay.hidden = false;
    const input = $("#paletteInput"); const q = String(initialQuery || ""); input.value = q; renderPalette(q);
    requestAnimationFrame(() => input.focus());
  }
  function closePalette(opts) {
    state.paletteOpen = false; $("#paletteOverlay").hidden = true;
    if (!opts || opts.restoreFocus !== false) restoreFocus();
  }
  function runPaletteIndex(idx) {
    const it = paletteItems[idx]; if (!it) return;
    closePalette({ restoreFocus: false });
    try { it.run(); } catch (err) { showToast("操作失败：" + (err.message || err), "", null, "error"); }
    requestAnimationFrame(() => {
      const active = document.activeElement;
      if (!active || active === document.body || (active.closest && active.closest("#paletteOverlay"))) restoreFocus();
    });
  }

  /* ------------------------------------------------------------------------
     Import
     ------------------------------------------------------------------------ */
  function importText(id, str) { const el = document.getElementById(id); if (el) el.textContent = str; }
  function applyImportStaticLang() {
    const txt = (sel, s) => { const el = $(sel); if (el) el.textContent = s; };
    importText("importTitle", L("导入轨迹", "Import Trajectory"));
    importText("importSub", L("支持单条轨迹、批量 JSON/JSONL、本地文件或目录、Hugging Face 数据集与远程 URL。", "Supports single trajectories, batch JSON/JSONL, local files/folders, Hugging Face datasets, and remote URLs."));
    const tabLabels = { file: L("本地文件", "Local Files"), paste: L("单条 / 粘贴", "Single / Paste"), hf: L("Hugging Face", "Hugging Face"), url: L("远程 URL", "Remote URL") };
    $$("#importOverlay .import-mode-tabs .seg-tab").forEach((b) => {
      const m = b.dataset.mode;
      b.textContent = tabLabels[m] || m;
      b.setAttribute("aria-label", tabLabels[m] || m);
    });
    at('#importOverlay .import-mode-tabs', "aria-label", L("导入来源", "Import source"));
    at('#importOverlay .modal-head [data-action="close-import"]', "aria-label", L("关闭", "Close"));
    txt('#importOverlay .modal-foot [data-action="close-import"]', L("取消", "Cancel"));

    importText("importDropTitle", L("选择本地轨迹文件", "Choose a local trajectory file"));
    importText("importDropSub", L("可多选 .json / .jsonl / .traj，自动识别 OpenAI messages、SWE-agent、ShareGPT、OpenHands、Claude Code、CodeBuddy CLI、Codex 等格式", "Multi-select .json / .jsonl / .traj; auto-detects OpenAI messages, SWE-agent, ShareGPT, OpenHands, Claude Code, Codex, and more"));
    importText("importPickLabel", L("选择文件", "Choose File"));
    importText("importOrPath", L("或指定本机文件 / 目录路径（适合大文件与压缩包）", "or enter a local file / folder path (for large files & archives)"));
    importText("importLocalPathLabel", L("本地路径", "Local Path"));
    const lp = document.getElementById("importLocalPath");
    if (lp) lp.placeholder = isEn() ? "C:\\traces\\folder or file path" : "C:\\traces\\文件夹或文件路径";
    importText("importDemoLabel", L("想直接体验 EIM-1 风格的多智能体交互回放？", "Want to try an EIM-1 style multi-agent replay?"));
    importText("importDemoBtnText", L("导入多智能体示例 (EIM-1)", "Load Multi-Agent Demo (EIM-1)"));
    importText("importLocalLimitLabel", L("导入条数上限", "Max trajectories"));
    importText("importLocalPathHint", L("支持目录递归读取与 .jsonl.gz；Parquet 需本机 pyarrow 或改用 HF 在线导入", "Recursively reads folders and .jsonl.gz; Parquet needs local pyarrow or use Hugging Face online import"));

    importText("importPasteLabel", L("粘贴轨迹 JSON / JSONL", "Paste Trajectory JSON / JSONL"));
    const ta = document.getElementById("importTextarea");
    if (ta) ta.placeholder = isEn()
      ? 'Single: {"messages":[{"role":"user","content":"..."},{"role":"assistant","content":"..."}]}\nOr bare messages: [{"role":"user","content":"..."}]\nBatch: JSON array or one JSON object per line (JSONL)'
      : '单条：{"messages":[{"role":"user","content":"..."},{"role":"assistant","content":"..."}]}\n或直接消息数组：[{"role":"user","content":"..."}]\n批量：JSON 数组，或每行一条 JSON（JSONL）';
    importText("importPasteLimitLabel", L("导入条数上限", "Max trajectories"));
    importText("importPasteFormats", L("自动识别裸消息数组、ATIF steps、SWE-agent .traj、ShareGPT conversations、Claude Code / CodeBuddy CLI / Codex JSONL，以及 Hugging Face 导出的 {rows:[{row:...}]} 结构。", "Auto-detects bare message arrays, ATIF steps, SWE-agent .traj, ShareGPT conversations, Claude Code / Codex JSONL, and Hugging Face {rows:[{row:...}]} exports."));

    importText("importHfRepoLabel", L("数据集仓库（owner/name 或仓库链接）", "Dataset Repo (owner/name or repo URL)"));
    const hd = document.getElementById("importHfDataset");
    if (hd) hd.placeholder = "nebius/SWE-agent-trajectories";
    const discBtn = document.getElementById("importHfDiscoverBtn");
    if (discBtn && !importDraft.splitsLoading) discBtn.textContent = L("查询分片", "Discover Splits");
    importText("importHfConfigLabel", "Config");
    importText("importHfSplitLabel", "Split");
    importText("importHfLimitLabel", L("导入条数", "Count"));
    importText("importHfOffsetLabel", L("起始偏移 Offset", "Offset"));
    importText("importHfAdvSummary", L("私有仓库 Token 与镜像地址（可选）", "Private Repo Token & Mirror Endpoint (optional)"));
    importText("importHfTokenLabel", L("HF Token（不保存）", "HF Token (not stored)"));
    importText("importHfBaseUrlLabel", L("Datasets Server 镜像（可选）", "Datasets Server Mirror (optional)"));
    importText("importHfHint", L("无需安装 datasets 库，直接通过官方接口分页读取。支持 messages、trajectory、conversations、steps 字段及 prompt+response 单轮数据；大轨迹网络中断会自动重试并缩小分页。", "Reads via the official API with pagination, no datasets package required. Supports messages, trajectory, conversations, steps, and prompt+response rows; auto-retries interrupted transfers with smaller pages."));

    importText("importUrlLabel", L("远程轨迹文件 URL", "Remote Trajectory URL"));
    importText("importUrlLimitLabel", L("导入条数上限", "Max trajectories"));
    importText("importUrlHint", L("支持 GitHub 与 Hugging Face 的 blob 链接（自动转为原始文件地址），以及 .json / .jsonl / .jsonl.gz / .traj 文件直链。", "Supports GitHub and Hugging Face blob links (auto-rewritten to raw download URLs) and direct .json / .jsonl / .jsonl.gz / .traj links."));

    importText("importFootHint", L("导入的数据会保存到本机工作区数据库并追加到列表末尾，保留原始字段，刷新后不会丢失。", "Imported items are saved to your local workspace database and appended to the list with original fields preserved across refreshes."));
    const footSubmit = document.getElementById("importSubmitBtn");
    if (footSubmit) footSubmit.innerHTML = `<span>${importDraft.busy ? L("导入中…", "Importing…") : L("解析并导入", "Parse & Import")}</span>${iconSvg("arrow-right", 13)}`;
    renderImportFileSummary();
    renderImportPasteCount();
    renderImportHfSplitsInfo();
  }
  function at(sel, name, val) { const el = $(sel); if (el) el.setAttribute(name, val); }

  function setImportMode(mode) {
    const hfOk = hfImporterEnabled();
    const hfTab = $('#importOverlay .import-mode-tabs .seg-tab[data-mode="hf"]');
    if (hfTab) hfTab.hidden = !hfOk;
    const valid = hfOk ? ["file", "paste", "hf", "url"] : ["file", "paste", "url"];
    const m = valid.includes(mode) ? mode : "file";
    importDraft.mode = m;
    $$("#importOverlay .import-mode-tabs .seg-tab").forEach((b) => {
      const on = b.dataset.mode === m;
      b.classList.toggle("is-active", on);
      b.setAttribute("aria-selected", String(on));
    });
    $$("#importOverlay .import-pane").forEach((p) => { p.hidden = p.dataset.pane !== m; });
    const err = $("#importError"); if (err) err.hidden = true;
  }

  function openImport() {
    rememberFocus(); closePalette({ restoreFocus: false }); closePopovers();
    state.importOpen = true;
    $("#importOverlay").hidden = false;
    const err = $("#importError"); if (err) err.hidden = true;
    applyImportStaticLang();
    setImportMode(importDraft.mode || "file");
    const focusTargets = { file: "#importLocalPath", paste: "#importTextarea", hf: "#importHfDataset", url: "#importUrl" };
    requestAnimationFrame(() => { const t = $(focusTargets[importDraft.mode] || "#importTextarea"); if (t && state.importOpen) t.focus({ preventScroll: true }); });
  }
  function closeImport() {
    state.importOpen = false;
    $("#importOverlay").hidden = true;
    restoreFocus();
  }

  function setImportBusy(busy, labelText, elapsedMs) {
    importDraft.busy = Boolean(busy);
    const busyEl = $("#importBusy");
    if (busyEl) busyEl.hidden = !importDraft.busy;
    const dotsSlot = document.getElementById("importBusyDots");
    if (dotsSlot) dotsSlot.innerHTML = importDraft.busy ? turnDotsHtml(L("导入中", "Importing")) : "";
    const elEl = document.getElementById("importBusyElapsed");
    if (elEl) elEl.textContent = importDraft.busy && elapsedMs != null ? fmtElapsed(elapsedMs) : "";
    if (importDraft.busy && labelText) importText("importBusyText", labelText);
    const btn = document.getElementById("importSubmitBtn");
    if (btn) btn.disabled = importDraft.busy;
    if (btn) btn.innerHTML = `<span>${importDraft.busy ? L("导入中…", "Importing…") : L("解析并导入", "Parse & Import")}</span>${iconSvg("arrow-right", 13)}`;
  }
  function showImportError(msg) {
    const err = $("#importError");
    if (!err) return;
    if (!msg) { err.hidden = true; err.textContent = ""; return; }
    err.textContent = msg;
    err.hidden = false;
  }
  function formatFileSize(bytes) {
    if (!Number.isFinite(bytes)) return "";
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  }
  function renderImportFileSummary() {
    const box = document.getElementById("importFileSummary");
    if (!box) return;
    if (!importDraft.files.length) { box.hidden = true; box.innerHTML = ""; return; }
    box.hidden = false;
    const rows = importDraft.files.map((f) => `<div class="import-file-row"><span class="fname" title="${attr(f.name)}">${esc(f.name)}</span><span class="fsize">${formatFileSize(f.size)}</span></div>`).join("");
    box.innerHTML = `<div class="import-file-summary-head"><span>${L(`已选择 ${importDraft.files.length} 个文件（再次选择同名文件会覆盖）`, `${importDraft.files.length} file(s) selected`)}</span><button class="import-link-btn" type="button" data-action="clear-import-files">${L("清除", "Clear")}</button></div><div class="import-file-list">${rows}</div>`;
  }
  function renderImportPasteCount() {
    const ta = document.getElementById("importTextarea");
    if (ta) importText("importPasteCount", isEn() ? `${ta.value.length.toLocaleString()} chars` : `${ta.value.length.toLocaleString()} 字符`);
  }

  async function handleImportFiles(fileList) {
    const files = Array.from(fileList || []);
    if (!files.length) return;
    setImportMode("file");
    const warnings = [];
    setImportBusy(true, L("正在读取本地文件…", "Reading local files…"));
    for (const f of files) {
      if (!/\.(json|jsonl|traj|txt)$/i.test(f.name)) {
        warnings.push(L(`${f.name}：浏览器直读仅支持文本格式，压缩包 / Parquet 请改用「本地路径」导入`, `${f.name}: browser picker reads text formats only; use Local Path for archives or Parquet`));
        continue;
      }
      if (f.size > 30 * 1024 * 1024) {
        warnings.push(L(`${f.name} 超过 30 MB，请在下方填写完整本地路径由后端直接读取`, `${f.name} exceeds 30 MB; enter its full path under Local Path for server-side reading`));
        continue;
      }
      try {
        const text = await f.text();
        importDraft.files = importDraft.files.filter((x) => x.name !== f.name);
        importDraft.files.push({ name: f.name, size: f.size, text });
      } catch (err) {
        warnings.push(L(`${f.name} 读取失败：${err.message || err}`, `Failed to read ${f.name}: ${err.message || err}`));
      }
    }
    setImportBusy(false);
    renderImportFileSummary();
    if (warnings.length) showImportError(warnings.join("\n"));
    else showImportError("");
  }

  function renderImportHfSplitsInfo() {
    const box = document.getElementById("importHfSplitsInfo");
    if (!box) return;
    if (!importDraft.splits.length) { box.innerHTML = ""; return; }
    const cfg = (document.getElementById("importHfConfig")?.value || "").trim();
    const sp = (document.getElementById("importHfSplit")?.value || "").trim();
    const chips = importDraft.splits.slice(0, 12).map((s) => {
      const active = s.config === cfg && s.split === sp;
      return `<button class="import-chip ${active ? "is-active" : ""}" type="button" data-action="import-pick-split" data-config="${attr(s.config)}" data-split="${attr(s.split)}" title="${attr(`${s.config} / ${s.split}`)}">${esc(s.config)} / ${esc(s.split)}</button>`;
    }).join("");
    const more = importDraft.splits.length > 12 ? `<span>+${importDraft.splits.length - 12}</span>` : "";
    box.innerHTML = `<span>${L("可用分片（点击填入）：", "Available splits (click to fill):")}</span>${chips}${more}`;
  }

  function renderImportHfSchemaInfo() {
    const box = document.getElementById("importHfSchemaInfo");
    if (!box) return;
    const sc = importDraft.schema;
    if (!sc || (!sc.num_rows_total && !(sc.trajectory_columns && sc.trajectory_columns.length))) {
      box.innerHTML = "";
      return;
    }
    const curCol = (document.getElementById("importHfColumn")?.value || "").trim();
    const parts = [];
    if (sc.num_rows_total != null) parts.push(`<span>${L(`共 <b>${sc.num_rows_total}</b> 行`, `<b>${sc.num_rows_total}</b> rows`)}</span>`);
    if (sc.is_multi_agent) parts.push(`<span class="import-ma-pill">${L("检测到多智能体", "Multi-Agent")}</span>`);
    else if (sc.sample_format) parts.push(`<span class="import-fmt-pill mono">${esc(sc.sample_format)}</span>`);
    const cols = Array.isArray(sc.trajectory_columns) ? sc.trajectory_columns : [];
    const chips = cols.map((c) => {
      const active = c === curCol || ((!curCol || curCol === "auto") && c === sc.recommended_column);
      return `<button class="import-chip ${active ? "is-active" : ""}" type="button" data-action="import-pick-column" data-column="${attr(c)}">${esc(c)}</button>`;
    }).join("");
    box.innerHTML = `${parts.join("")}${chips ? `<span class="import-schema-lbl">${L("轨迹列：", "Column:")}</span>${chips}` : ""}`;
  }

  async function discoverHfSplits() {
    const dataset = (document.getElementById("importHfDataset")?.value || "").trim();
    if (!dataset) { showImportError(L("请先填写 Hugging Face 数据集名称（如 nebius/SWE-agent-trajectories）", "Enter a Hugging Face dataset repo first (e.g. nebius/SWE-agent-trajectories)")); return; }
    if (importDraft.splitsLoading) return;
    importDraft.splitsLoading = true;
    const btn = document.getElementById("importHfDiscoverBtn");
    if (btn) { btn.disabled = true; btn.textContent = L("探测中…", "Probing…"); }
    showImportError("");
    try {
      const res = await apiPost("/api/hf/splits", {
        dataset,
        config: (document.getElementById("importHfConfig")?.value || "auto").trim() || "auto",
        split: (document.getElementById("importHfSplit")?.value || "auto").trim() || "auto",
        hf_token: (document.getElementById("importHfToken")?.value || "").trim(),
        base_url: (document.getElementById("importHfBaseUrl")?.value || "").trim(),
      });
      const splits = Array.isArray(res.splits) ? res.splits : [];
      importDraft.splits = splits;
      importDraft.schema = res;
      if (res.dataset && document.getElementById("importHfDataset")) {
        document.getElementById("importHfDataset").value = res.dataset;
      }
      const cfgs = Array.from(new Set(splits.map((s) => s.config).filter(Boolean)));
      const sps = Array.from(new Set(splits.map((s) => s.split).filter(Boolean)));
      const cl = document.getElementById("importHfConfigList"); if (cl) cl.innerHTML = cfgs.map((c) => `<option value="${attr(c)}"></option>`).join("");
      const sl = document.getElementById("importHfSplitList"); if (sl) sl.innerHTML = sps.map((c) => `<option value="${attr(c)}"></option>`).join("");
      const colList = document.getElementById("importHfColumnList");
      if (colList) {
        const cols = Array.isArray(res.trajectory_columns) ? res.trajectory_columns : [];
        colList.innerHTML = cols.map((c) => `<option value="${attr(c)}"></option>`).join("");
      }
      const cfgEl = document.getElementById("importHfConfig");
      const spEl = document.getElementById("importHfSplit");
      const colEl = document.getElementById("importHfColumn");
      if (splits[0]) {
        if (!cfgEl.value.trim() || cfgEl.value.trim() === "auto") cfgEl.value = splits[0].config;
        if (!spEl.value.trim() || spEl.value.trim() === "auto") spEl.value = splits[0].split;
      }
      if (colEl && res.recommended_column && (!colEl.value.trim() || colEl.value.trim() === "auto")) {
        colEl.value = res.recommended_column;
      }
      renderImportHfSplitsInfo();
      renderImportHfSchemaInfo();
      if (!splits.length) importText("importHfSplitsInfo", "");
      if (!splits.length) showImportError(L("未查询到公开分片（可能是私有或脚本型数据集）。可保持 config/split 为 auto 尝试直接导入，或确认 HF Token。", "No public splits returned. Keep config/split as auto to try direct fetch, or check HF Token."));
    } catch (err) {
      importDraft.splits = [];
      importDraft.schema = null;
      renderImportHfSplitsInfo();
      renderImportHfSchemaInfo();
      showImportError(L(`查询分片失败：${err.message || err}`, `Failed to list splits: ${err.message || err}`));
    } finally {
      importDraft.splitsLoading = false;
      if (btn) { btn.disabled = false; btn.textContent = L("查询与探测", "Discover & Probe"); }
    }
  }

  function buildImportRequest() {
    const numVal = (id, fallback) => {
      const v = Number(document.getElementById(id)?.value);
      return Number.isFinite(v) && v > 0 ? Math.floor(v) : fallback;
    };
    const m = importDraft.mode;
    if (m === "file") {
      const path = (document.getElementById("importLocalPath")?.value || "").trim();
      if (importDraft.files.length) {
        return { body: { mode: "file_text", files: importDraft.files.map((f) => ({ name: f.name, text: f.text })), limit: numVal("importLocalLimit", 2000) }, busyMsg: L("正在解析所选本地文件…", "Parsing selected local files…") };
      }
      if (path) return { body: { mode: "local_path", path, limit: numVal("importLocalLimit", 100) }, busyMsg: L("正在从本地路径读取轨迹…", "Reading trajectories from local path…") };
      throw new Error(L("请选择轨迹文件，或填写本机文件 / 目录路径", "Choose trajectory files or enter a local file / folder path"));
    }
    if (m === "paste") {
      const text = document.getElementById("importTextarea")?.value || "";
      if (!text.trim()) throw new Error(L("请粘贴单条轨迹 JSON、消息数组或 JSONL 内容", "Paste trajectory JSON, a messages array, or JSONL first"));
      return { body: { mode: "paste", text, limit: numVal("importPasteLimit", 500) }, busyMsg: L("正在解析粘贴的轨迹…", "Parsing pasted trajectories…") };
    }
    if (m === "hf") {
      const dataset = (document.getElementById("importHfDataset")?.value || "").trim();
      if (!dataset) throw new Error(L("请输入 Hugging Face 数据集名称（owner/name）", "Enter a Hugging Face dataset repo (owner/name)"));
      return {
        body: {
          mode: "hf",
          dataset,
          config: (document.getElementById("importHfConfig")?.value || "auto").trim() || "auto",
          split: (document.getElementById("importHfSplit")?.value || "auto").trim() || "auto",
          column: (document.getElementById("importHfColumn")?.value || "auto").trim() || "auto",
          limit: numVal("importHfLimit", 20),
          offset: Math.max(0, Number(document.getElementById("importHfOffset")?.value || 0) || 0),
          hf_token: (document.getElementById("importHfToken")?.value || "").trim(),
          base_url: (document.getElementById("importHfBaseUrl")?.value || "").trim(),
        },
        busyMsg: L("正在从 Hugging Face 拉取并解析轨迹（大轨迹可能需要数十秒）…", "Fetching and parsing trajectories from Hugging Face (large rows may take a while)…"),
      };
    }
    const url = (document.getElementById("importUrl")?.value || "").trim();
    if (!url) throw new Error(L("请输入远程轨迹文件 URL", "Enter a remote trajectory file URL"));
    return { body: { mode: "url", url, limit: numVal("importUrlLimit", 50) }, busyMsg: L("正在从远程 URL 下载并解析…", "Downloading and parsing remote URL…") };
  }

  async function submitImportAsync() {
    if (importDraft.busy) return;
    showImportError("");
    let req;
    try { req = buildImportRequest(); }
    catch (err) { showImportError(err.message || String(err)); return; }

    setImportBusy(true, req.busyMsg, 0);
    try {
      let res = null;
      const streamRes = await apiStream("/api/import/parse/stream", req.body, {
        onProgress: (ev) => {
          if (!importDraft.busy) return;
          const msg = (ev && ev.message) || req.busyMsg;
          const elapsed = ev && ev.elapsed_ms != null ? ev.elapsed_ms : null;
          setImportBusy(true, msg, elapsed);
        },
        onDone: (d) => { res = d; },
      });
      if (streamRes && streamRes.aborted) return;
      if (!res && streamRes && streamRes.data) res = streamRes.data;
      res = res || {};
      const list = Array.isArray(res.trajectories) ? res.trajectories : [];
      if (!list.length) throw new Error(L("后端未返回有效轨迹", "Server returned no valid trajectories"));

      const persisted = Boolean(res.persisted);
      const usedIds = new Set(Object.keys(state.runMap || {}));
      const entries = [];
      list.forEach((detail, i) => {
        if (!detail || typeof detail !== "object" || !Array.isArray(detail.state) || !detail.state.length) return;
        let id = String(detail.run_id || `import-${Date.now().toString(36)}-${i + 1}`);
        if (!persisted && usedIds.has(id)) {
          const base = id;
          let k = 2;
          while (usedIds.has(id)) id = `${base}-${k++}`;
        }
        usedIds.add(id);
        detail.run_id = id;
        const meta = {
          run_id: id,
          local: !persisted,
          agent_type: detail.agent_type || "imported-agent",
          source: detail.source || "local:import",
          format_detected: detail.format_detected || "auto",
        };
        entries.push({ detail, meta, listMeta: meta, isLocal: !persisted });
      });
      if (!entries.length) throw new Error(L("解析结果中没有可展示的轨迹步骤", "Parsed items had no viewable messages"));

      entries.forEach((entry) => {
        const idx = rawEntries.findIndex((en) => en.detail && en.detail.run_id === entry.detail.run_id);
        if (idx >= 0) rawEntries[idx] = entry;
        else rawEntries.push(entry);
      });
      rebuildRuns();
      state.rail = "audit";
      state.selectedRunId = entries[0].detail.run_id;
      state.queueFilter = "all"; state.queueSearch = ""; state.advFilters = { ...DEFAULT_ADV };
      state.timelineFilter = "all"; state.timelineSearch = ""; state.evidenceFilter = "all"; state.evidenceSearch = "";
      initSelectionForRun(selectedRun(), { force: true, resetSide: true });
      const importedRun = selectedRun();
      if (importedRun && importedRun.multiAgent && importedRun.multiAgent.isMultiAgent) {
        state.ledgerView = "multiagent";
        state.multiAgent.runId = importedRun.id;
        state.multiAgent.playhead = Math.max(0, (importedRun.steps || []).length - 1);
        state.multiAgent.agentFilter = "all";
        state.multiAgent.edgeFilter = "";
      }
      persist(); closeImport(); fillDatasetFilter(); syncFilterControls(); renderAll(true);
      await loadStepSummaries(true);
      if (state.selectedRunId === entries[0].detail.run_id) renderMain({ preserveScroll: true });
      requestAnimationFrame(() => {
        const el = document.querySelector("#queueList .queue-item.is-selected");
        if (el && el.scrollIntoView) el.scrollIntoView({ block: "nearest" });
      });

      // Reset consumed file list; advance HF offset for convenient next-page batch pulls.
      if (req.body.mode === "file_text") { importDraft.files = []; renderImportFileSummary(); }
      if (req.body.mode === "hf") {
        const offEl = document.getElementById("importHfOffset");
        if (offEl) offEl.value = String((req.body.offset || 0) + entries.length);
      }

      const fmtKeys = Object.keys(res.format_counts || {});
      const fmtLabel = fmtKeys.length === 1 ? fmtKeys[0] : "";
      const warnCount = Number(res.warning_count || 0);
      let toastMsg;
      if (isEn()) toastMsg = `Imported ${entries.length} trajectories${fmtLabel ? ` (${fmtLabel})` : ""} and saved to local workspace${warnCount ? ` · ${warnCount} rows skipped` : ""}`;
      else toastMsg = `已导入 ${entries.length} 条轨迹${fmtLabel ? `（${fmtLabel}）` : ""}，已保存到本机工作区${warnCount ? ` · ${warnCount} 条异常数据已跳过` : ""}`;
      showToast(toastMsg);
    } catch (err) {
      if (state.importOpen) showImportError(err.message || String(err));
    } finally {
      setImportBusy(false);
    }
  }

  /* ------------------------------------------------------------------------
     Shortcuts + popovers
     ------------------------------------------------------------------------ */
  function openShortcuts() { rememberFocus(); closePopovers(); state.shortcutsOpen = true; $("#shortcutsOverlay").hidden = false; requestAnimationFrame(() => { const c = $("#shortcutsOverlay [data-action='close-shortcuts']"); if (c) c.focus(); }); }
  function closeShortcuts() { state.shortcutsOpen = false; $("#shortcutsOverlay").hidden = true; restoreFocus(); }
  function openFilterPop() {
    const pop = $("#filterPopover"), btn = $("#queueFilterBtn");
    if (!pop || !btn) return;
    menuReturnFocus = btn;
    syncFilterControls(); pop.hidden = false;
    const r = btn.getBoundingClientRect();
    const w = pop.offsetWidth || 236;
    const side = $("#sidebar");
    const sideRight = side ? side.getBoundingClientRect().right : window.innerWidth;
    const left = Math.max(8, Math.min(r.right - w, sideRight - w - 8));
    pop.style.left = `${left}px`;
    pop.style.top = `${Math.min(window.innerHeight - pop.offsetHeight - 8, r.bottom + 6)}px`;
  }
  function toggleFilterPop() { const pop = $("#filterPopover"); if (pop.hidden) openFilterPop(); else closePopovers(); }
  let queueCtxRunId = null;
  let queueCtxDeleteArmedRunId = null;
  const POPOVER_MENU_IDS = ["filterPopover", "pluginAddMenu", "inspectorPluginMenu", "queueContextMenu"];
  function closePopovers() {
    const openMenus = POPOVER_MENU_IDS.map((id) => document.getElementById(id)).filter((el) => el && !el.hidden);
    const focusWasInMenu = Boolean(document.activeElement && document.activeElement.closest && document.activeElement.closest(POPOVER_MENU_IDS.map((id) => `#${id}`).join(", ")));
    for (const id of POPOVER_MENU_IDS) { const el = document.getElementById(id); if (el) el.hidden = true; }
    queueCtxRunId = null;
    queueCtxDeleteArmedRunId = null;
    state.inspPluginMenuOpen = false;
    const addBtn = $('[data-action="toggle-plugin-menu"]'); if (addBtn) addBtn.setAttribute("aria-expanded", "false");
    const cbtn = $(".insp-plugin-caret"); if (cbtn) cbtn.setAttribute("aria-expanded", "false");
    if (openMenus.length && focusWasInMenu && menuReturnFocus && document.contains(menuReturnFocus)) {
      try { menuReturnFocus.focus({ preventScroll: true }); } catch (_e) { /* noop */ }
    }
    if (openMenus.length) menuReturnFocus = null;
  }
  function queueCtxRawSource(run) {
    const d = run.detail || {};
    const meta = d.metadata && typeof d.metadata === "object" ? d.metadata : {};
    const info = d.info && typeof d.info === "object" ? d.info : {};
    return String(meta.dataset_source || meta.dataset || info.dataset || run.datasetRaw || run.source || d.source || "").replace(/^hf-api:/i, "").trim();
  }
  function queueCtxGroupForRun(runId) {
    const tree = buildQueueTree(state.runs);
    for (const en of tree.entries) {
      if (en.type === "group" && en.group.items.some((r) => r.id === runId)) return en.group;
    }
    return null;
  }
  function fillQueueContextMenu(runId) {
    const menu = document.getElementById("queueContextMenu");
    const run = state.runMap[runId];
    if (!menu || !run) return;
    const g = queueCtxGroupForRun(runId);
    const source = queueCtxRawSource(run);
    const isPinned = Array.isArray(state.pinnedRuns) && state.pinnedRuns.includes(runId);
    const isArmed = queueCtxDeleteArmedRunId === runId;
    const rows = [
      { action: "queue-ctx-open", icon: "arrow-r", zh: "打开轨迹", en: "Open trajectory" },
      { action: "toggle-pin-run", icon: "bookmark", zh: isPinned ? "取消置顶" : "置顶轨迹", en: isPinned ? "Unpin trajectory" : "Pin trajectory" },
      { sep: true },
      { action: "queue-ctx-create", icon: "file-plus", zh: "新建轨迹…", en: "New trajectory…" },
      { action: "queue-ctx-duplicate", icon: "copy", zh: "创建副本", en: "Duplicate trajectory" },
      { action: "queue-ctx-edit", icon: "pencil", zh: "编辑轨迹…", en: "Edit trajectory…" },
      { action: "rename-run", icon: "pencil", zh: "重命名别名", en: "Rename alias" },
      { sep: true },
      { action: "queue-ctx-copy-id", icon: "copy", zh: "复制轨迹 ID", en: "Copy trajectory ID" },
    ];
    if (source) rows.push({ action: "queue-ctx-copy-source", icon: "database", zh: "复制原始来源", en: "Copy raw source", source });
    rows.push({ action: "queue-ctx-locate", icon: "search", zh: "在命令面板中定位", en: "Locate in command palette" });
    if (g) rows.push({ action: "queue-ctx-toggle-group", icon: "collapse-all", zh: "收起所属分组", en: "Collapse group", gkey: g.key });
    rows.push(
      { sep: true },
      {
        action: "queue-ctx-delete",
        icon: "trash",
        zh: isArmed ? "确认删除此轨迹？" : "删除轨迹",
        en: isArmed ? "Confirm delete?" : "Delete trajectory",
        cls: isArmed ? "is-danger is-armed" : "is-danger",
      }
    );
    const rowHtml = (r) => r.sep
      ? `<div class="menu-sep"></div>`
      : `<button class="menu-item${r.cls ? ` ${r.cls}` : ""}" type="button" role="menuitem" data-action="${r.action}" data-run-id="${attr(runId)}"${r.source ? ` data-source="${attr(r.source)}"` : ""}${r.gkey ? ` data-gkey="${attr(r.gkey)}"` : ""}><span data-icon="${r.icon}" data-size="14"></span><span><b>${L(r.zh, r.en)}</b></span></button>`;
    const shortSrc = source ? clip(source.split("/").pop() || source, 24) : "";
    menu.innerHTML = `<div class="tl-menu-what" title="${attr(`${runLabel(run)} · ${run.id}`)}"><span class="tl-menu-what__name">${esc(runLabel(run))}</span>${shortSrc ? `<span class="tl-menu-what__where">${esc(shortSrc)}</span>` : ""}</div>` + rows.map(rowHtml).join("");
    $$("#queueContextMenu [data-icon]").forEach((el) => { el.innerHTML = iconSvg(el.dataset.icon, Number(el.dataset.size || 16)); });
  }
  function openQueueBlankContextMenu(x, y) {
    closePopovers();
    const menu = document.getElementById("queueContextMenu");
    if (!menu) return;
    menu.innerHTML = `<div class="tl-menu-what"><span class="tl-menu-what__name">${L("轨迹列表", "Trajectories")}</span></div>`
      + `<button class="menu-item" type="button" role="menuitem" data-action="queue-ctx-create"><span data-icon="file-plus" data-size="14"></span><span><b>${L("新建轨迹…", "New trajectory…")}</b></span></button>`
      + `<button class="menu-item" type="button" role="menuitem" data-action="open-import"><span data-icon="upload" data-size="14"></span><span><b>${L("导入轨迹…", "Import trajectory…")}</b></span></button>`;
    $$("#queueContextMenu [data-icon]").forEach((el) => { el.innerHTML = iconSvg(el.dataset.icon, Number(el.dataset.size || 16)); });
    menu.hidden = false;
    const mw = menu.offsetWidth || 190, mh = menu.offsetHeight || 110;
    menu.style.left = `${Math.max(8, Math.min(x, window.innerWidth - mw - 8))}px`;
    menu.style.top = `${Math.max(8, Math.min(y, window.innerHeight - mh - 8))}px`;
    const first = menu.querySelector(".menu-item"); if (first) first.focus({ preventScroll: true });
  }
  function openQueueContextMenu(runId, x, y) {
    if (!state.runMap[runId]) return;
    closePopovers();
    queueCtxRunId = runId;
    fillQueueContextMenu(runId);
    const menu = document.getElementById("queueContextMenu");
    if (!menu) return;
    menu.hidden = false;
    const mw = menu.offsetWidth || 210, mh = menu.offsetHeight || 190;
    const left = Math.max(8, Math.min(x, window.innerWidth - mw - 8));
    const top = Math.max(8, Math.min(y, window.innerHeight - mh - 8));
    menu.style.left = `${left}px`; menu.style.top = `${top}px`;
    const first = menu.querySelector(".menu-item"); if (first) first.focus({ preventScroll: true });
  }
  function isNarrowStage() { return window.innerWidth <= 1180; }

  /* ------------------------------------------------------------------------
     Navigation + selection
     ------------------------------------------------------------------------ */
  function switchRail(rail) {
    if (["evidence", "report", "explore"].includes(rail)) rail = "audit";
    if (!["audit", "plugins"].includes(rail)) return;
    state.rail = rail;
    if (rail === "explore") ensureExplorerLoaded();
    const run = selectedRun();
    if (run) {
      if (rail === "evidence") ensureEvidenceSelection(run);
      if (rail === "audit" && !run.steps.some((s) => s.sid === state.selectedStepSid)) initSelectionForRun(run, { force: true });
    }
    if (rail === "plugins" && (!state.plugins.loaded || !state.plugins.configsLoaded)) { loadPluginConfigs().then(() => { if (state.rail === "plugins") renderMain({}); }); }
    closePopovers(); persist(); renderChrome(); renderMain({ animate: true });
    renderInspector();
    if (rail === "plugins" && !state.plugins.loaded && !state.plugins.loading) loadPlugins();
  }
  function selectRun(runId, opts) {
    if (!state.runMap[runId]) return;
    if (TL_READ && state.selectedRunId && state.rail === "audit") {
      TL_READ.saveScroll(state.selectedRunId, state.ledgerView);
    }
    const groupOpened = ensureGroupOpenForRun(runId);
    if (state.selectedRunId === runId && state.rail === "audit") { if (groupOpened) renderQueue(); return; }
    state.selectedRunId = runId;
    stopThreadPlayback();
    state.threadPlayback.runId = null;
    state.threadPlayback.playhead = null;
    const run = selectedRun();
    initSelectionForRun(run, { force: true, resetSide: true });
    if (opts && opts.sid && run && run.steps.some((s) => s.sid === opts.sid)) state.selectedStepSid = opts.sid;
    state.timelineFilter = "all"; state.timelineSearch = ""; state.evidenceFilter = "all"; state.evidenceSearch = "";
    state.activeFlagId = null;
    if (TL_SHELL && TL_SHELL.history && (!opts || !opts.fromHistory)) {
      TL_SHELL.history.push(runId, state.selectedStepSid);
    }
    closePopovers(); persist(); renderAll(true);
    requestAnimationFrame(() => { const sel = document.querySelector(".queue-item.is-selected"); if (sel) sel.scrollIntoView({ block: "nearest" }); });
  }
  function focusStepRow(sid) {
    requestAnimationFrame(() => {
      const el = state.ledgerView === "raw"
        ? document.querySelector(`.raw-card-row[data-sid="${sid}"]`)
        : document.querySelector(`.step-row[data-sid="${sid}"]`);
      if (el) el.focus({ preventScroll: true });
    });
  }
  function selectStep(sid, opts) {
    const o = opts || {};
    const run = selectedRun(); if (!run) return;
    const step = run.steps.find((s) => s.sid === sid); if (!step) return;
    const focusWasInRow = Boolean(document.activeElement && document.activeElement.closest && document.activeElement.closest(".step-row, .raw-card-row"));
    let cleared = false;
    if (state.rail !== "audit") { state.rail = "audit"; cleared = true; }
    if (!stepVisible(run, step)) { state.timelineFilter = "all"; state.timelineSearch = ""; state.bookmarksOnly = false; cleared = true; }
    if (state.ledgerView === "thread") {
      const idx = run.steps.findIndex((x) => x.sid === sid);
      if (idx >= 0 && state.threadPlayback.playhead !== null && idx > state.threadPlayback.playhead) {
        state.threadPlayback.playhead = idx;
        cleared = true;
      }
    }
    if (state.ledgerView === "thread" && step.tool) {
      const blocks = groupThreadBlocks(run, visibleSteps(run));
      for (const b of blocks) {
        if (b.type === "tools" && b.steps.some((x) => x.sid === sid) && state.collapsedToolGroups[b.key]) {
          delete state.collapsedToolGroups[b.key];
        }
      }
    }
    state.selectedStepSid = sid;
    if (!o.keepExpand) state.expandedSid = null;
    if (state.ledgerView === "raw" && o.syncRaw !== false) state.rawExpandedStep = step.n;
    if (o.openInspectorTab && ["overview", "notes", "plugins", "risk"].includes(o.openInspectorTab)) state.inspectorTab = o.openInspectorTab;
    if (!o.keepActiveFlag) state.activeFlagId = null;
    closePopovers(); persist(); renderChrome();
    renderMain({ animate: false, scrollStep: o.scroll ? sid : null, flash: Boolean(o.flash) });
    renderInspector();
    if (o.focusRow || focusWasInRow) focusStepRow(sid);
    if (cleared) showToast(`已清除步骤筛选以定位 ${sidText(sid)}`, "", null, "info");
  }
  function stepBy(delta) {
    const run = selectedRun(); if (!run) return;
    let list = visibleSteps(run); if (!list.length) list = run.steps; if (!list.length) return;
    let idx = list.findIndex((s) => s.sid === state.selectedStepSid);
    if (idx < 0) idx = delta > 0 ? 0 : list.length - 1; else idx = Math.min(list.length - 1, Math.max(0, idx + delta));
    const target = list[idx];
    if (target && target.sid !== state.selectedStepSid) selectStep(target.sid, { scroll: true, focusRow: true, openInspectorTab: state.inspectorTab, keepActiveFlag: Boolean(state.activeFlagId) });
    else if (target) { if (state.ledgerView === "raw") { state.rawExpandedStep = target.n; persist(); renderMain({ preserveScroll: true }); } scrollToStep(target.sid, true); }
  }
  function toggleStepExpand(sid) {
    const run = selectedRun(); if (!run) return;
    const step = run.steps.find((s) => s.sid === sid); if (!step) return;
    const same = state.expandedSid === sid;
    let cleared = false;
    if (!stepVisible(run, step)) { state.timelineFilter = "all"; state.timelineSearch = ""; cleared = true; }
    state.expandedSid = same ? null : sid;
    state.selectedStepSid = sid;
    state.activeFlagId = null;
    if (cleared) { persist(); renderChrome(); renderMain({ animate: false, scrollStep: sid }); } else { persist(); refreshTimeline(false); scrollToStep(sid, false); }
  }
  function ruleAuditPluginTab() {
    const rc = pluginInspectorContribs().find((x) => x.plugin.id === "ai_rule_audit");
    if (rc) { state.activePluginId = rc.key; return "plugins"; }
    return "overview";
  }
  function openFlag(flagId, opts) {
    const o = opts || {};
    const run = selectedRun();
    const flag = run.risk.flags.find((f) => f.id === flagId); if (!flag) return;
    state.activeFlagId = flagId; state.inspectorTab = ruleAuditPluginTab(); state.inspectorVisible = true;
    if (o.jump !== false) selectStep(flag.primarySid, { scroll: true, flash: true, keepActiveFlag: true });
    else { if (state.rail !== "audit") { state.rail = "audit"; renderChrome(); renderMain({}); } renderInspector(); }
  }
  async function syncManualReview(runId, payload) {
    try { await apiPost("/api/manual-review", { run_id: runId, ...(payload || {}) }); return true; }
    catch (_e) { return false; }
  }
  function toggleSidebar() {
    closePopovers();
    state.sidebarVisible = !state.sidebarVisible;
    persist(); renderChrome(); renderMain({ preserveScroll: true });
    requestAnimationFrame(() => { const q = $("#queueSearchInput"); if (state.sidebarVisible && q) q.blur(); });
  }
  function toggleInspector() {
    if (state.rail !== "audit") return;
    state.inspectorVisible = !state.inspectorVisible;
    if (!state.inspectorVisible) state.inspectorMaximized = false;
    persist(); renderChrome();
    if (state.inspectorVisible) {
      renderInspector();
      if (TL_SHELL && typeof TL_SHELL.triggerInspectorGlide === "function") {
        TL_SHELL.triggerInspectorGlide($("#inspectorPane"));
      }
    }
  }

  /* ------------------------------------------------------------------------
     Plugin actions
     ------------------------------------------------------------------------ */
  function rerenderPluginsSurface() {
    updatePluginBadges();
    if (state.settings.open) renderSettings();
    if (state.rail === "plugins") {
      const sc = $("#pluginsScroll"); const top = sc ? sc.scrollTop : 0;
      renderMain({});
      const sc2 = $("#pluginsScroll"); if (sc2) sc2.scrollTop = top;
    } else if (state.rail === "audit") {
      renderInspector();
    }
  }
  async function togglePlugin(pluginId) {
    const p = pluginById(pluginId);
    if (!p || state.plugins.busy[pluginId]) return;
    const settingsHadFocus = Boolean(state.settings.open && document.activeElement && document.activeElement.matches(`[data-action="toggle-plugin"][data-plugin-id="${CSS.escape(pluginId)}"]`));
    const target = !pluginEffective(p);
    state.plugins.busy[pluginId] = true;
    rerenderPluginsSurface();
    try {
      const data = await apiPost("/api/plugins/toggle", { plugin_id: pluginId, enabled: target });
      applyPluginListing(data);
      const now = pluginById(pluginId);
      showToast(`${p.name}已${pluginEffective(now) ? "启用" : "停用"}${target ? "" : "，界面入口与后端接口同步关闭"}`, "", null, target ? "success" : "info");
    } catch (err) {
      showToast(err && err.message ? err.message : "插件状态切换失败", "", null, "error");
    } finally {
      delete state.plugins.busy[pluginId];
      if (pluginId === "step_summary") await loadStepSummaries(true);
      renderChrome();
      renderQueueList();
      if (state.rail === "audit") {
        renderMain({ preserveScroll: true });
        renderInspector();
        if (state.settings.open) renderSettings();
      } else {
        rerenderPluginsSurface();
      }
      if (settingsHadFocus && state.settings.open) {
        const switchButton = $(`#settingsContent [data-action="toggle-plugin"][data-plugin-id="${CSS.escape(pluginId)}"]`);
        if (switchButton) switchButton.focus({ preventScroll: true });
      }
    }
  }
  async function toggleManualMode() {
    if (state.plugins.busy.__mode) return;
    const target = !state.plugins.manualOnly;
    state.plugins.busy.__mode = true;
    rerenderPluginsSurface();
    try {
      const data = await apiPost("/api/plugins/mode", { manual_only_mode: target });
      applyPluginListing(data);
      showToast(target ? "已开启纯人工模式，全部 AI 插件暂停" : "已关闭纯人工模式，AI 插件按原配置恢复", "", null, target ? "info" : "success");
    } catch (err) {
      showToast(err && err.message ? err.message : "运行模式切换失败", "", null, "error");
    } finally {
      delete state.plugins.busy.__mode;
      renderChrome(); rerenderPluginsSurface();
    }
  }
  async function reloadPluginsAction() {
    if (state.plugins.busy.__all) return;
    state.plugins.busy.__all = true;
    rerenderPluginsSurface();
    try {
      const data = await apiPost("/api/plugins/reload", {});
      applyPluginListing(data);
      showToast(`已重新扫描插件目录：${(data.plugins || []).length} 个插件，${(data.load_errors || []).length} 个错误`, "", null, (data.load_errors || []).length ? "error" : "success");
      loadPluginConfigs().then(() => { if (state.rail === "plugins") rerenderPluginsSurface(); });
    } catch (err) {
      showToast(err && err.message ? err.message : "重新扫描失败", "", null, "error");
    } finally {
      delete state.plugins.busy.__all;
      rerenderPluginsSurface();
    }
  }
  const BLANK_PLUGIN_SOURCE = `from typing import Any
from trajlens import PluginContext, PluginManifest, TrajLensPlugin


class CustomOfflinePlugin(TrajLensPlugin):
    """Deterministic local check — no model or network required."""

    manifest = PluginManifest(
        id="ext_custom_offline",
        name="自定义离线检查",
        version="1.0.0",
        description="离线检查示例，按需修改关键词与判定逻辑。",
        author="Local",
        kind="inspector",
        requires_ai=False,
        default_enabled=True,
        capabilities=["inspect"],
        default_action="inspect",
        permissions={"network": "无（纯本地检查）", "files": "仅扫描当前轨迹文本", "env": [], "process": "本地 Python 宿主进程"},
        ui_slots={"primary_action": "inspect", "has_custom_action": True, "action_label": "运行离线检查"},
    )

    KEYWORDS = ("password", "token", "secret")

    def execute(self, action: str, ctx: PluginContext, payload: dict[str, Any]) -> dict[str, Any]:
        ir = (ctx.analysis or {}).get("conversation_ir") or []
        import json
        hits = []
        for idx, node in enumerate(ir):
            blob = json.dumps(node, ensure_ascii=False).lower()
            matched = [kw for kw in self.KEYWORDS if kw.lower() in blob]
            if matched:
                hits.append({"step_index": idx, "matched": matched, "excerpt": str(node.get("text") or "")[:140]})
        return {"ok": True, "summary": f"扫描 {len(ir)} 个节点，命中 {len(hits)} 处", "findings": hits}
`;
  function positionAnchoredMenu(menu, anchor, alignRight) {
    if (!menu || !anchor) return;
    menu.hidden = false;
    const r = anchor.getBoundingClientRect();
    const mw = menu.offsetWidth || 280, mh = menu.offsetHeight || 180;
    let left = alignRight ? r.right - mw : r.left;
    left = Math.max(8, Math.min(left, window.innerWidth - mw - 8));
    let top = r.bottom + 6;
    if (top + mh > window.innerHeight - 8) top = Math.max(8, r.top - mh - 6);
    menu.style.left = `${Math.round(left)}px`;
    menu.style.top = `${Math.round(top)}px`;
  }
  function togglePluginAddMenu(trigger) {
    const menu = $("#pluginAddMenu");
    if (!menu) return;
    if (!menu.hidden) { closePopovers(); return; }
    closePopovers();
    menuReturnFocus = trigger || $('[data-action="toggle-plugin-menu"]');
    positionAnchoredMenu(menu, menuReturnFocus, true);
    const btn = $('[data-action="toggle-plugin-menu"]');
    if (btn) btn.setAttribute("aria-expanded", "true");
    const first = menu.querySelector("button"); if (first) first.focus();
  }
  function toggleInspPluginMenu(trigger) {
    const menu = $("#inspectorPluginMenu");
    if (!menu) return;
    if (!menu.hidden) { closePopovers(); return; }
    const contribs = pluginInspectorContribs();
    if (!contribs.length) return;
    closePopovers();
    menuReturnFocus = trigger;
    const current = currentPluginContrib();
    menu.innerHTML = `<div class="menu-caption">${L("插件贡献视图", "Plugin Views")}</div>` + contribs.map((c) => `<button class="menu-item insp-slot-item ${current && current.key === c.key ? "is-selected" : ""}" type="button" role="menuitem" data-action="select-insp-plugin" data-key="${attr(c.key)}" data-plugin-id="${attr(c.plugin.id)}"><i class="plugin-slot-dot" data-plugin-id="${attr(c.plugin.id)}"></i><span class="insp-slot-label">${esc(c.label)}</span><span class="insp-slot-right"><small class="insp-slot-kind">${c.plugin.requires_ai ? "AI" : L("离线", "Offline")}</small>${current && current.key === c.key ? iconSvg("check", 12) : ""}</span></button>`).join("");
    const anchorUnit = trigger && trigger.closest ? trigger.closest(".insp-plugin-unit") : null;
    const r = (anchorUnit || trigger).getBoundingClientRect();
    menu.hidden = false;
    const mw = menu.offsetWidth || 236, mh = menu.offsetHeight || 220;
    const left = Math.max(8, Math.min(r.left, window.innerWidth - mw - 8));
    const top = Math.min(window.innerHeight - mh - 8, r.bottom + 5);
    menu.style.left = `${left}px`; menu.style.top = `${top}px`;
    state.inspPluginMenuOpen = true;
    trigger.setAttribute("aria-expanded", "true");
    const items = Array.from(menu.querySelectorAll("button.menu-item"));
    const selItem = menu.querySelector(".menu-item.is-selected") || items[0];
    if (selItem) selItem.focus({ preventScroll: true });
  }
  async function openPluginEditor(source, contentOverride, nameOverride) {
    closePopovers();
    rememberFocus();
    const pe = state.pluginEditor;
    let content = contentOverride || "", name = nameOverride || "";
    if (!content) {
      if (source === "blank") { content = BLANK_PLUGIN_SOURCE; name = "custom_offline_plugin.py"; }
      else {
        if (!pe.template) {
          try { const t = await apiGet("/api/plugins/template"); pe.template = (t && t.content) || ""; } catch (_e) { pe.template = BLANK_PLUGIN_SOURCE; }
        }
        content = pe.template || BLANK_PLUGIN_SOURCE;
        name = "sensitive_term_audit.py";
      }
    }
    pe.open = true; pe.busy = false; pe.error = ""; pe.draftName = name || "custom_plugin.py"; pe.draftContent = content;
    $("#pluginEditorOverlay").hidden = false;
    $("#pluginEditorTitle").textContent = nameOverride ? "导入本地插件" : "添加插件";
    const fn = $("#pluginEditorFilename"), src = $("#pluginSourceInput"), ov = $("#pluginEditorOverwrite");
    fn.value = pe.draftName; src.value = pe.draftContent; ov.checked = Boolean(nameOverride);
    $("#pluginEditorError").hidden = true;
    const submit = $("#pluginEditorSubmit"); submit.disabled = false; submit.textContent = "校验并安装";
    updatePluginEditorStats();
    requestAnimationFrame(() => { fn.focus(); fn.select(); });
  }
  function closePluginEditor(force) {
    const pe = state.pluginEditor;
    if (pe.busy && !force) return;
    pe.open = false; $("#pluginEditorOverlay").hidden = true; restoreFocus();
  }
  function previewPluginSlotsFromSource(srcText) {
    const s = String(srcText || "");
    const found = [];
    const grabArr = (key) => {
      const m = s.match(new RegExp(`["']${key}["']\\s*:\\s*\\[([^\\]]*)\\]`));
      if (!m) return [];
      return (m[1].match(/["'][^"']+["']/g) || []).map((x) => x.slice(1, -1));
    };
    for (const t of grabArr("inspector_tabs")) found.push(`检查器页签：${t}`);
    for (const t of grabArr("view_tabs")) found.push(`主视图页签：${t}`);
    for (const t of grabArr("importers")) found.push(`导入连接器：${t}`);
    for (const t of grabArr("exporters")) found.push(`导出器：${t}`);
    for (const t of grabArr("storage_backends")) found.push(`存储引擎：${t}`);
    for (const t of grabArr("workspace_apps")) found.push(`工作区应用：${t}`);
    for (const t of grabArr("settings_tabs")) found.push(`设置槽位：${t}`);
    for (const t of grabArr("step_actions")) found.push(`行内动作：${t}`);
    for (const t of grabArr("context_actions")) found.push(`上下文动作：${t}`);
    if (/(["'])dock\1\s*:\s*True/.test(s)) found.push("底部提问栏 dock");
    if (/(["'])heatmap\1\s*:\s*True/.test(s)) found.push("风险热力图 heatmap");
    if (/(["'])has_custom_action\1\s*:\s*True/.test(s)) found.push("外部检查动作（插件工作台运行）");
    return found;
  }
  function updatePluginSlotPreview() {
    const box = $("#pluginSlotPreview"); if (!box) return;
    const src = $("#pluginSourceInput");
    const slots = src ? previewPluginSlotsFromSource(src.value) : [];
    box.innerHTML = `<div class="pe-slot-head"><span>预计挂载槽位</span><span class="mono">${slots.length}</span></div>${slots.length ? `<ul class="pe-slot-list">${slots.map((x) => `<li><code>${esc(x)}</code></li>`).join("")}</ul>` : `<p class="pe-slot-none">未声明特定 UI 槽位：将作为外部检查动作挂载到插件工作台，并可通过「运行」页直接执行。</p>`}`;
  }
  function updatePluginEditorStats() {
    const src = $("#pluginSourceInput"); if (!src) return;
    const lines = src.value ? src.value.split("\n").length : 0;
    const st = $("#pluginEditorStats"); if (st) st.textContent = `${lines} 行 · ${src.value.length} 字符`;
    updatePluginSlotPreview();
  }
  async function submitPluginSource() {
    const pe = state.pluginEditor;
    if (pe.busy) return;
    const filename = $("#pluginEditorFilename").value.trim();
    const content = $("#pluginSourceInput").value;
    const overwrite = $("#pluginEditorOverwrite").checked;
    const errEl = $("#pluginEditorError");
    pe.busy = true; pe.error = "";
    const submit = $("#pluginEditorSubmit"); submit.disabled = true; submit.textContent = "校验与加载中…";
    errEl.hidden = true;
    try {
      const data = await apiPost("/api/plugins/install", { mode: "source", filename, content, overwrite });
      applyPluginListing(data);
      state.plugins.selectedId = data.plugin_id || state.plugins.selectedId;
      state.plugins.detailTab = "overview"; state.plugins.confirmUninstall = false;
      pe.busy = false;
      closePluginEditor(true);
      if (state.settings.open) { state.settings.tab = "plugins"; renderSettings(); }
      else switchRail("plugins");
      loadPluginConfigs().then(() => { if (state.rail === "plugins") rerenderPluginsSurface(); });
      showToast(`已加载插件「${data.plugin_name || data.plugin_id}」并挂载槽位`, "", null, "success");
    } catch (err) {
      pe.busy = false;
      errEl.textContent = (err && err.message) || "安装失败"; errEl.hidden = false;
      submit.disabled = false; submit.textContent = "校验并安装";
    }
  }
  async function handlePluginPyFile(file) {
    if (!file) return;
    const input = $("#pluginPyFileInput"); if (input) input.value = "";
    if (!file.name.toLowerCase().endsWith(".py")) { showToast("请选择 .py 插件文件", "", null, "error"); return; }
    if (file.size > 256 * 1024) { showToast("单个插件文件不能超过 256 KB", "", null, "error"); return; }
    const text = await file.text();
    await openPluginEditor("file", text, file.name);
  }
  async function loadExternalPluginSource(pluginId, force) {
    if (!pluginId || (state.plugins.source && state.plugins.source.plugin_id === pluginId && !force)) return;
    state.plugins.sourceLoading = true;
    if (state.rail === "plugins" && state.plugins.detailTab === "source") renderMain({ preserveScroll: true });
    try { state.plugins.source = await apiGet(`/api/plugins/source?plugin_id=${encodeURIComponent(pluginId)}`); }
    catch (err) { state.plugins.source = null; showToast((err && err.message) || "源码读取失败", "", null, "error"); }
    finally { state.plugins.sourceLoading = false; if (state.rail === "plugins" && state.plugins.detailTab === "source") renderMain({ preserveScroll: true }); }
  }
  async function addPluginAction() { openPluginEditor("template"); }

  /* Settings: core settings stay separate from plugin-contributed settings. */
  // Settings IA: model endpoints are shared services; plugin-specific pages come only from
  // real capabilities (rule set viewer or manifest-declared ui_slots.settings_tabs).
  function pluginSettingsEntries() {
    const items = state.plugins.items || [];
    const out = [];
    const seen = new Set();
    const push = (entry) => { if (!entry || seen.has(entry.id)) return; seen.add(entry.id); out.push(entry); };
    const findP = (id) => items.find((p) => p.id === id) || null;
    const ruleAudit = findP("ai_rule_audit");
    const translator = findP("ai_translator");
    const diagOwners = DIAGNOSIS_PLUGIN_IDS.map(findP).filter(Boolean);
    if (ruleAudit) {
      push({ id: "audit", kind: "model", label: L("审查模型", "Audit Model"), plugin: ruleAudit, owners: [ruleAudit], navTitle: L("规则审查默认模型端点；诊断模型可跟随此端点", "Default endpoint for Rule Audit; Diagnosis Model can follow it") });
    }
    if (translator) {
      push({ id: "translate", kind: "model", label: L("翻译模型", "Translation Model"), plugin: translator, owners: [translator], navTitle: L("双语翻译默认模型端点；诊断模型可跟随此端点", "Default endpoint for Bilingual Translator; Diagnosis Model can follow it") });
    }
    if (diagOwners.length) {
      push({ id: "diagnosis", kind: "model", label: L("诊断模型", "Diagnosis Model"), plugin: diagOwners[0], owners: diagOwners, navTitle: L("因果归因、奖励有效性及行为差异 LLM 归因共用端点", "Shared endpoint for Causal Attribution, Reward Validity and Behavioral Diff LLM attribution") });
    }
    if (ruleAudit) {
      push({ id: "rules", kind: "rules", label: L("审查规则", "Audit Rules"), plugin: ruleAudit, navTitle: `${pluginDisplayName(ruleAudit)} · ${L("查看规则集与评分标准", "View rule set and scoring criteria")}` });
    }
    for (const p of items) {
      const slots = p.ui_slots || {};
      const tabs = Array.isArray(slots.settings_tabs) ? slots.settings_tabs.filter(Boolean) : [];
      for (const id of tabs) {
        if (seen.has(id)) continue;
        const customLabel = (slots.settings_labels && slots.settings_labels[id]) || id;
        push({
          id, kind: "custom", customLabel,
          label: tabs.length > 1 ? `${pluginDisplayName(p)} · ${customLabel}` : pluginDisplayName(p),
          plugin: p, tabCount: tabs.length,
          navTitle: `${pluginDisplayName(p)} · ${customLabel}`,
        });
      }
    }
    return out;
  }
  function settingsLinksForPlugin(p, entries) {
    if (!p) return [];
    const list = entries || pluginSettingsEntries();
    if (p.id === "ai_rule_audit") {
      return [
        { id: "models", label: L("选择模型", "Models"), title: L("在「模型」中管理可用的 LLM API", "Manage configured LLM APIs in Models") },
        ...(list.some((e) => e.id === "rules") ? [{ id: "rules", label: L("审查规则", "Rules"), title: L("查看当前审查规则与评分标准", "View current audit rules and scoring criteria") }] : []),
      ];
    }
    if (p.id === "ai_translator" || DIAGNOSIS_PLUGIN_IDS.includes(p.id)) {
      return [{ id: "models", label: L("模型配置", "Models"), title: L("在「模型」中管理可用的 LLM API", "Manage configured LLM APIs in Models") }];
    }
    return list.filter((e) => e.kind === "custom" && e.plugin && e.plugin.id === p.id)
      .map((e) => ({ id: e.id, label: e.tabCount > 1 ? e.customLabel : L("参数设置", "Settings"), title: `${L("打开参数页：", "Open settings: ")}${pluginDisplayName(p)}${e.tabCount > 1 ? ` · ${e.customLabel}` : ""}` }));
  }
  function pluginRowSummary(p) {
    if (!p) return "";
    if (p.id === "ai_rule_audit") return L("使用「审查模型」端点 · 提供模型审查规则集预览", "Uses Audit Model endpoint · inspectable rule set");
    if (p.id === "ai_translator") return L("使用「翻译模型」端点", "Uses Translation Model endpoint");
    if (p.id === "causal_attribution" || p.id === "reward_validity") {
      const ch = diagnosisChannel();
      const via = ch === "audit" ? L("当前跟随审查模型", "currently follows Audit Model") : ch === "custom" ? L("独立端点", "custom endpoint") : L("当前跟随翻译模型", "currently follows Translation Model");
      return `${L("使用「诊断模型」端点", "Uses Diagnosis Model endpoint")} · ${via}`;
    }
    if (p.id === "behavioral_diff") return L("离线对比为主 · 可选 LLM 归因使用「诊断模型」", "Offline comparison by default · optional LLM attribution uses Diagnosis Model");
    if (p.id === "compute_efficiency") return L("纯离线计算 · 无需模型或参数配置", "Pure offline computation · no model or parameters needed");
    if (p.id === "step_summary") return L("纯离线摘要 · 无可配参数，开关即时生效", "Offline step summaries · no parameters, toggle applies immediately");
    return pluginDisplayDesc(p);
  }
  function openSettings(tab) {
    rememberFocus(); closePopovers();
    state.settings.open = true;
    state.settings.tab = tab || "general";
    $("#settingsOverlay").hidden = false;
    ensureSettingsData(state.settings.tab);
    renderSettings();
    requestAnimationFrame(() => { const active = $("#settingsNavList .is-active") || $("#settingsContent button"); if (active) active.focus(); });
  }
  function closeSettings() { state.settings.open = false; $("#settingsOverlay").hidden = true; restoreFocus(); }
  function setSettingsTab(tab) {
    state.settings.confirmUninstallPlugin = null;
    state.settings.tab = tab;
    renderSettings();
    const sc = $(".settings-main"); if (sc) sc.scrollTop = 0;
    const activeBtn = $("#settingsNavList .settings-nav-item.is-active"); if (activeBtn) activeBtn.focus({ preventScroll: true });
    ensureSettingsData(tab);
  }
  const MODEL_PROVIDERS_COMMON = [
    { id: "deepseek", name: "DeepSeek", base_url: "https://api.deepseek.com/v1", model: "deepseek-chat", color: "#2563eb", svg: '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M4 13.8c2.2-4.6 7.8-6.4 13.2-4.6 1.5.5 2.4 1.3 2.8 2.3-1.4-.2-2.6.2-3.4 1-1.3 1.4-2.8 3.5-6.6 3.5-2.6 0-4.7-.8-6-2.2z"/><circle cx="13.8" cy="11.2" r="0.9" fill="currentColor" stroke="none"/></svg>' },
    { id: "kimi", name: "Kimi 开放平台", base_url: "https://api.moonshot.cn/v1", model: "moonshot-v1-auto", color: "#111827", svg: '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M6.5 5v14M15.5 5L8 12l7.5 7"/><circle cx="18.2" cy="6.2" r="1.4" fill="currentColor" stroke="none"/></svg>' },
    { id: "zhipu", name: "智谱 GLM", base_url: "https://open.bigmodel.cn/api/paas/v4", model: "glm-4.5", color: "#2563eb", svg: '<svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor"><circle cx="12" cy="5.5" r="1.4"/><circle cx="12" cy="18.5" r="1.4"/><circle cx="5.5" cy="12" r="1.4"/><circle cx="18.5" cy="12" r="1.4"/><circle cx="7.4" cy="7.4" r="1.3"/><circle cx="16.6" cy="7.4" r="1.3"/><circle cx="7.4" cy="16.6" r="1.3"/><circle cx="16.6" cy="16.6" r="1.3"/><circle cx="12" cy="12" r="1.6"/></svg>' },
    { id: "minimax", name: "MiniMax", base_url: "https://api.minimax.chat/v1", model: "MiniMax-M1", color: "#e11d48", svg: '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M4.5 16V9.5M8.2 18V6M12 15.5V8.5M15.8 18V6M19.5 16V9.5"/></svg>' },
    { id: "bailian", name: "阿里云百炼", base_url: "https://dashscope.aliyuncs.com/compatible-mode/v1", model: "qwen-plus", color: "#4f46e5", svg: '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linejoin="round"><path d="M12 3.2l7.5 4.4v8.8L12 20.8l-7.5-4.4V7.6L12 3.2z"/><path d="M12 12l7.5-4.4M12 12v8.8M12 12L4.5 7.6"/></svg>' },
    { id: "volcengine", name: "火山方舟", base_url: "https://ark.cn-beijing.volces.com/api/v3", model: "doubao-1-5-pro-32k", color: "#0284c7", svg: '<svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor"><path d="M4 18.5L9.5 6.5l3.2 7.2L15.8 8l4.2 10.5H4z"/></svg>' },
    { id: "openai", name: "OpenAI", base_url: "https://api.openai.com/v1", model: "gpt-4.1", color: "#18181b", svg: '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3.2l4.4 2.5v5L12 13.2 7.6 10.7v-5L12 3.2z"/><path d="M16.4 10.7l4.4 2.5v5L16.4 20.7 12 18.2v-5"/><path d="M7.6 10.7l-4.4 2.5v5l4.4 2.5L12 18.2"/></svg>' },
    { id: "anthropic", name: "Anthropic", base_url: "https://api.anthropic.com/v1", model: "claude-sonnet-4-20250514", color: "#18181b", svg: '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M5.5 18.5L10.5 5.5l5 13M7.2 14h6.6M18.5 5.5v13"/></svg>' },
    { id: "gemini", name: "Google Gemini", base_url: "https://generativelanguage.googleapis.com/v1beta/openai", model: "gemini-2.5-pro", color: "#2563eb", svg: '<svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor"><path d="M12 2.5c.6 4.9 4.6 8.9 9.5 9.5-4.9.6-8.9 4.6-9.5 9.5-.6-4.9-4.6-8.9-9.5-9.5 4.9-.6 8.9-4.6 9.5-9.5z"/></svg>' },
    { id: "openrouter", name: "OpenRouter", base_url: "https://openrouter.ai/api/v1", model: "anthropic/claude-sonnet-4", color: "#18181b", svg: '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><circle cx="10.5" cy="12" r="5.5"/><path d="M15.5 12h5M18 9.2l2.8 2.8-2.8 2.8"/></svg>' },
    { id: "siliconflow", name: "硅基流动", base_url: "https://api.siliconflow.cn/v1", model: "deepseek-ai/DeepSeek-V3", color: "#7c3aed", svg: '<svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor"><rect x="4" y="6" width="11" height="4" rx="1.5"/><rect x="9" y="14" width="11" height="4" rx="1.5"/><rect x="7" y="10" width="10" height="4" rx="1.5" opacity="0.65"/></svg>' },
    { id: "mimo", name: "小米 MiMo", base_url: "https://api.xiaomimimo.com/v1", model: "mimo-v2-flash", color: "#ea580c", svg: '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4.5 16V8.5l4 4.5 4-4.5V16M16.5 8.5V16M19.5 8.5V16"/></svg>' },
  ];
  const MODEL_PROVIDERS_CODING = [
    { id: "kimi-coding", name: "Kimi 会员 · 编程", base_url: "https://api.kimi.com/coding/v1", model: "kimi-for-coding", color: "#111827", svg: MODEL_PROVIDERS_COMMON[1].svg },
    { id: "glm-coding", name: "GLM Coding Plan", base_url: "https://open.bigmodel.cn/api/coding/paas/v4", model: "glm-4.6", color: "#2563eb", svg: MODEL_PROVIDERS_COMMON[2].svg },
    { id: "minimax-coding", name: "MiniMax Coding Plan", base_url: "https://api.minimaxi.com/v1", model: "MiniMax-M2", color: "#e11d48", svg: MODEL_PROVIDERS_COMMON[3].svg },
    { id: "bailian-coding", name: "百炼 Coding Plan", base_url: "https://coding.dashscope.aliyuncs.com/v1", model: "qwen3-coder-plus", color: "#4f46e5", svg: MODEL_PROVIDERS_COMMON[4].svg },
    { id: "ark-coding", name: "方舟 Coding Plan", base_url: "https://ark.cn-beijing.volces.com/api/coding/v3", model: "doubao-seed-code", color: "#0284c7", svg: MODEL_PROVIDERS_COMMON[5].svg },
    { id: "mimo-coding", name: "MiMo 编程套餐", base_url: "https://api.xiaomimimo.com/v1", model: "mimo-v2-flash", color: "#ea580c", svg: MODEL_PROVIDERS_COMMON[11].svg },
  ];
  function findModelProviderPreset(id) {
    return [...MODEL_PROVIDERS_COMMON, ...MODEL_PROVIDERS_CODING].find((x) => x.id === id) || null;
  }
  function providerMarkHtml(p) {
    return `<span class="k-provider-ico" style="--kp-color:${attr(p.color || "currentColor")}" aria-hidden="true">${p.svg}</span>`;
  }
  async function loadDiscoveredLlms() {
    try {
      const data = await apiGet("/api/llms/discovered");
      state.llms.discovered = Array.isArray(data.items) ? data.items : [];
      state.llms.discoveredLoaded = true;
    } catch (_e) {
      state.llms.discovered = [];
      state.llms.discoveredLoaded = true;
    } finally {
      if (state.settings.open && state.settings.tab === "models") renderSettings();
    }
  }
  async function loadLlms(force) {
    if (state.llms.loading && !force) return;
    state.llms.loading = true;
    try {
      const data = await apiGet("/api/llms");
      state.llms.items = Array.isArray(data.items) ? data.items : [];
      state.llms.defaultId = String(data.default_id || "");
      state.llms.loaded = true;
      if (!state.selectedLlmId || !state.llms.items.some((x) => x.id === state.selectedLlmId)) {
        state.selectedLlmId = state.llms.defaultId || (state.llms.items[0] ? state.llms.items[0].id : "");
      }
    } catch (_e) {
      state.llms.loaded = true;
    } finally {
      state.llms.loading = false;
      if (state.settings.open) renderSettings();
    }
  }
  async function loadHarnesses(force) {
    if (state.harnesses.loading && !force) return;
    state.harnesses.loading = true;
    try {
      const data = await apiGet("/api/harnesses");
      state.harnesses.items = Array.isArray(data.items) ? data.items : [];
      state.harnesses.loaded = true;
      const installed = state.harnesses.items.filter((h) => h.installed);
      if (installed.length && (!state.harnesses.selectedId || !installed.some((h) => h.id === state.harnesses.selectedId))) {
        state.harnesses.selectedId = installed[0].id;
      }
      if (state.harnesses.selectedId && (force || !state.harnesses.sessionsByHarness[state.harnesses.selectedId])) {
        await loadHarnessSessions(state.harnesses.selectedId, force);
      }
    } catch (_e) {
      state.harnesses.loaded = true;
    } finally {
      state.harnesses.loading = false;
      if (state.settings.open) renderSettings();
    }
  }
  async function loadHarnessSessions(harnessId, force) {
    const hid = String(harnessId || "").trim();
    if (!hid) return;
    if (!force && state.harnesses.sessionsByHarness[hid]) return;
    state.harnesses.sessionsLoading = true;
    if (state.settings.open && state.settings.tab === "import") renderSettings();
    try {
      const data = await apiGet(`/api/harnesses/sessions?harness_id=${encodeURIComponent(hid)}&limit=60`);
      state.harnesses.sessionsByHarness[hid] = Array.isArray(data.sessions) ? data.sessions : [];
    } catch (_e) {
      state.harnesses.sessionsByHarness[hid] = [];
    } finally {
      state.harnesses.sessionsLoading = false;
      if (state.settings.open) renderSettings();
    }
  }
  function renderRuntimeLlmPickerHtml() {
    const items = state.llms.items || [];
    if (!items.length) {
      return `<div class="pp-llm-bar"><span>${L("运行模型", "Model")}</span><button class="text-btn" type="button" data-action="open-settings-tab" data-tab="models">${L("前往配置 →", "Configure →")}</button></div>`;
    }
    const cur = state.selectedLlmId && items.some((x) => x.id === state.selectedLlmId)
      ? state.selectedLlmId
      : (state.llms.defaultId || items[0].id);
    const opts = items.map((m) => `<option value="${attr(m.id)}" ${m.id === cur ? "selected" : ""}>${esc(m.name || m.model)}${m.model && m.name !== m.model ? ` · ${esc(m.model)}` : ""}</option>`).join("");
    return `<div class="pp-llm-bar"><span>${L("运行模型", "LLM")}</span><select class="pp-llm-select" data-role="runtime-llm-select" aria-label="${L("选择运行模型", "Select LLM")}">${opts}</select></div>`;
  }
  const HARNESS_BRAND_META = {
    antigravity_app: {
      tone: "indigo",
      svg: '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="3.5" width="18" height="17" rx="4"/><path d="M12 7l4.6 9.5H7.4L12 7z"/><circle cx="12" cy="11.2" r="1" fill="currentColor" stroke="none"/></svg>',
    },
    antigravity_cli: {
      tone: "indigo",
      svg: '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3.5l7.2 15.2a1 1 0 0 1-.9 1.4H5.7a1 1 0 0 1-.9-1.4L12 3.5z"/><path d="M8.5 14.5c2.2-1.8 4.8-1.8 7 0"/><circle cx="12" cy="9.5" r="1.2" fill="currentColor" stroke="none"/></svg>',
    },
    gemini_cli: {
      tone: "cobalt",
      svg: '<svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor" aria-hidden="true"><path d="M12 2.5c.6 4.9 4.6 8.9 9.5 9.5-4.9.6-8.9 4.6-9.5 9.5-.6-4.9-4.6-8.9-9.5-9.5 4.9-.6 8.9-4.6 9.5-9.5z"/></svg>',
    },
    grok_build: {
      tone: "neutral",
      svg: '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="12" r="7.2"/><path d="M5.5 18.5L18.5 5.5"/></svg>',
    },
    opencode: {
      tone: "slate",
      svg: '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3.5" y="4.5" width="17" height="15" rx="3"/><path d="M7.8 9.8L10.8 12l-3 2.2M12.6 14.6h3.6"/></svg>',
    },
    pi: {
      tone: "teal",
      svg: '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5.5 7.5h13"/><path d="M9.2 7.5l-.8 10.2"/><path d="M15 7.5v8.2c0 1.4.8 2.2 2 2.2"/></svg>',
    },
    minimax_code: {
      tone: "rose",
      svg: '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M4.5 16V9.5M8.2 18V6M12 15.5V8.5M15.8 18V6M19.5 16V9.5"/></svg>',
    },
    kimi_code: {
      tone: "sky",
      svg: '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M17.5 15.2A7 7 0 0 1 8.8 6.5a7.2 7.2 0 1 0 8.7 8.7z"/><circle cx="16.8" cy="7.2" r="1.4" fill="currentColor" stroke="none"/></svg>',
    },
    deepseek_harness: {
      tone: "royal",
      svg: '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 13.8c2.2-4.6 7.8-6.4 13.2-4.6 1.5.5 2.4 1.3 2.8 2.3-1.4-.2-2.6.2-3.4 1-1.3 1.4-2.8 3.5-6.6 3.5-2.6 0-4.7-.8-6-2.2z"/><circle cx="13.8" cy="11.2" r="0.9" fill="currentColor" stroke="none"/><path d="M5.5 17.6c2.2 1.1 5.6 1.1 8.2 0"/></svg>',
    },
    zcode: {
      tone: "violet",
      svg: '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 6.5h12L6 17.5h12"/></svg>',
    },
    codex_desktop: {
      tone: "neutral",
      svg: '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="3.5" width="18" height="17" rx="4"/><path d="M12 6.8l3.2 1.8v3.6L12 14l-3.2-1.8V8.6L12 6.8z"/><path d="M12 14v3.4M8.8 12.2L6.2 13.7M15.2 12.2l2.6 1.5"/></svg>',
    },
    codex_cli: {
      tone: "neutral",
      svg: '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3.2l4.4 2.5v5L12 13.2 7.6 10.7v-5L12 3.2z"/><path d="M16.4 10.7l4.4 2.5v5L16.4 20.7 12 18.2v-5"/><path d="M7.6 10.7l-4.4 2.5v5l4.4 2.5L12 18.2"/></svg>',
    },
    claude_desktop: {
      tone: "terracotta",
      svg: '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="3.5" width="18" height="17" rx="4"/><path d="M12 7v10M7 12h10M8.5 8.5l7 7M15.5 8.5l-7 7"/></svg>',
    },
    claude_code: {
      tone: "terracotta",
      svg: '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" aria-hidden="true"><path d="M12 3.5v17M3.5 12h17M6 6l12 12M18 6L6 18M8.8 4.2l6.4 15.6M19.8 8.8L4.2 15.2"/></svg>',
    },
    codebuddy_cli: {
      tone: "cobalt",
      svg: '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M16.6 8.4A6.2 6.2 0 1 0 16.6 15.6"/><circle cx="17.8" cy="12" r="1.1" fill="currentColor" stroke="none"/></svg>',
    },
  };
  function harnessIconHtml(id, sizeCls) {
    const meta = HARNESS_BRAND_META[id] || { tone: "neutral", svg: iconSvg("terminal", 18) };
    return `<span class="k-app-mark tone-${attr(meta.tone)}${sizeCls ? ` ${sizeCls}` : ""}" aria-hidden="true">${meta.svg}</span>`;
  }
  function harnessCleanDesc(desc) {
    return String(desc || "").replace(/\s*[（(][^）)]*[）)]\s*$/, "").trim();
  }
  function fmtShortBytes(b) {
    const n = Number(b) || 0;
    if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
    if (n >= 1024) return `${(n / 1024).toFixed(1)} KB`;
    return `${n} B`;
  }
  async function ensureSettingsData(tab) {
    if ((tab === "storage" || tab === "updates" || tab === "about") && !state.settings.storage) {
      try { state.settings.storage = await apiGet("/api/storage/backends"); } catch (_e) { state.settings.storage = { error: "无法读取存储引擎信息" }; }
      if (state.settings.open) renderSettings();
    }
    if ((tab === "rules" || tab === "permissions") && !state.settings.rules) {
      try { const r = await apiGet("/api/rules"); state.settings.rules = r.rules || []; } catch (_e) { state.settings.rules = []; }
      if (state.settings.open) renderSettings();
    }
    if ((tab === "models" || tab === "agents" || tab === "audit" || tab === "translate" || tab === "diagnosis") && !state.llms.loaded) {
      await loadLlms();
    }
    if (tab === "models" && !state.llms.discoveredLoaded) {
      await loadDiscoveredLlms();
    }
    if ((tab === "apps" || tab === "import") && !state.harnesses.loaded) {
      await loadHarnesses();
    } else if (tab === "import" && state.harnesses.selectedId && !state.harnesses.sessionsByHarness[state.harnesses.selectedId]) {
      await loadHarnessSessions(state.harnesses.selectedId);
    }
    if (["plugins", "audit", "translate", "diagnosis", "about"].includes(tab) && !state.plugins.configsLoaded) {
      await loadPluginConfigs();
      if (state.settings.open) renderSettings();
    }
    if ((tab === "advanced" || tab === "updates") && !state.settings.configFile) {
      try { state.settings.configFile = await apiGet("/api/config/file"); } catch (_e) { state.settings.configFile = { error: "无法读取本机配置文件" }; }
      if (state.settings.open) renderSettings();
    }
    if ((tab === "advanced" || tab === "updates") && !state.settings.health) {
      try { state.settings.health = await apiGet("/api/dev/health"); } catch (_e) { state.settings.health = { ok: false }; }
      if (state.settings.open) renderSettings();
    }
  }
  function kSwitchBtn(key, checked, label, extraCls) {
    return `<button class="k-switch${extraCls ? ` ${extraCls}` : ""}" type="button" role="switch" aria-checked="${checked ? "true" : "false"}" aria-label="${attr(label)}" data-action="settings-toggle-bool" data-key="${attr(key)}"></button>`;
  }
  function kSwitchCheck(id, checked, label) {
    return `<label class="k-switch-check" aria-label="${attr(label)}"><input id="${attr(id)}" type="checkbox" ${checked ? "checked" : ""} /><span class="k-switch-track"></span></label>`;
  }
  function kBackBtn(targetTab, label) {
    return `<button class="k-back" type="button" data-action="settings-tab" data-tab="${attr(targetTab)}">${iconSvg("chev-l", 14)}<span>${esc(label)}</span></button>`;
  }
  function renderShortcutsGridHtml(filterRaw) {
    const q = String(filterRaw || "").trim().toLowerCase();
    const match = (n, k) => !q || `${n} ${k}`.toLowerCase().includes(q);
    const col1 = [
      {
        title: L("全局与面板", "Global & Panels"),
        rows: [
          [L("命令与全局检索", "Commands & global search"), "Ctrl K"],
          [L("导入轨迹", "Import trajectories"), "Ctrl O"],
          [L("显示 / 隐藏左侧栏", "Toggle left sidebar"), "["],
          [L("显示 / 隐藏分析面板", "Toggle analysis inspector"), "I"],
          [L("设置内搜索", "Search in Settings"), "Ctrl F"],
          [L("关闭弹窗 / 浮层", "Close modal or menu"), "Esc"],
        ].filter(([n, k]) => match(n, k)),
      },
    ];
    const col2 = [
      {
        title: L("步骤与审查", "Steps & Review"),
        rows: [
          [L("步骤内查找", "Filter steps"), "/"],
          [L("上 / 下一步骤", "Previous / next step"), "J / K"],
          [L("展开当前步骤", "Expand current step"), "Enter"],
          [L("添加 / 移除书签", "Toggle bookmark"), "B"],
          [L("切换 Steps / Raw JSON", "Toggle Raw JSON"), "R"],
          [L("展开 / 收起全部", "Expand / collapse all"), "E"],
        ].filter(([n, k]) => match(n, k)),
      },
    ];
    const hasAny = col1.some((g) => g.rows.length) || col2.some((g) => g.rows.length);
    if (!hasAny) return `<div class="k-sg-empty">${L("未找到匹配的快捷键", "No matching shortcuts")}</div>`;
    const renderCol = (groups) => groups.filter((g) => g.rows.length).map((g) => `<div class="k-sc-group"><div class="k-sc-group__title">${esc(g.title)}</div><div class="k-sc-list">${g.rows.map(([n, k]) => `<div class="k-sc-row"><span class="k-sc-name">${esc(n)}</span><kbd class="k-sc-cap">${esc(k)}</kbd></div>`).join("")}</div></div>`).join("");
    return `<div class="k-sc-grid">${renderCol(col1)}${renderCol(col2)}</div>`;
  }
  function renderSettings() {
    if (!state.settings.open) return;
    const entries = pluginSettingsEntries();
    const ae = document.activeElement;
    const focusWasInNav = Boolean(ae && ae.closest && ae.closest("#settingsNavList"));
    const focusContentId = ae && ae.id && ae.closest && ae.closest("#settingsContent") ? ae.id : null;
    const smTitle = $("#settingsModalTitle"); if (smTitle) smTitle.textContent = L("设置", "Settings");
    const sInput = $("#settingsSearchInput");
    if (sInput) sInput.placeholder = L("搜索设置", "Search settings");
    const navQ = String(state.settings.search || "").trim().toLowerCase();
    const sClear = $("#settingsSearchClear");
    const sKbd = $("#settingsSearchKbd");
    if (sClear) sClear.hidden = !navQ;
    if (sKbd) sKbd.hidden = Boolean(navQ);
    const matchNav = (text) => !navQ || String(text || "").toLowerCase().includes(navQ);

    const activePluginsCount = activePluginItems().length;
    const llmCount = (state.llms.items || []).length;
    const installedHarnessesCount = (state.harnesses.items || []).filter((h) => h.installed).length;
    const group1 = [
      { id: "general", label: L("通用", "General"), icon: "settings", kw: "general 通用 语言 启动 恢复 默认视图 多智能体 回放 倍速 着色 language startup restore view workspace multiagent playback speed color" },
      { id: "appearance", label: L("外观", "Appearance"), icon: "palette", kw: "appearance 外观 主题 浅色 深色 字号 动效 theme light dark font scale motion" },
      { id: "layout", label: L("布局", "Layout"), icon: "layout", kw: "layout 布局 侧边栏 分析面板 宽度 波形条 sidebar inspector width minimap" },
      { id: "shortcuts", label: L("快捷键", "Shortcuts"), icon: "keyboard", kw: "shortcuts 快捷键 键盘 keyboard keybind" },
    ].filter((it) => matchNav(`${it.label} ${it.id} ${it.kw}`));

    const group2 = [
      { id: "environment", label: L("环境", "Environment"), icon: "terminal", kw: "environment 环境 harness 沙盒 工具 输出 报错 退出码 tool output sandbox error fold" },
      { id: "models", label: L("模型", "Models"), icon: "cpu", badge: llmCount > 0 ? llmCount : 0, kw: "models 模型 llm api 端点 密钥 endpoint openai anthropic deepseek openrouter" },
      { id: "apps", label: L("应用", "Apps"), icon: "apps", badge: installedHarnessesCount > 0 ? installedHarnessesCount : 0, kw: "apps 应用 harness desktop app 桌面端 antigravity gemini grok build opencode pi minimax kimi deepseek zcode codex claude codebuddy 安装 检测" },
      { id: "import", label: L("导入", "Import"), icon: "download", kw: "import 导入 会话 session 文件 json jsonl huggingface url 脱敏" },
      { id: "memory", label: L("记忆", "Memory"), icon: "brain", kw: "memory 记忆 笔记 书签 置顶 别名 阅读位置 折叠 notes bookmarks pinned aliases scroll" },
      { id: "plugins", label: L("插件", "Plugins"), icon: "puzzle", badge: activePluginsCount > 0 ? activePluginsCount : 0, kw: "plugins 插件 安装 启停 扩展 install worker subprocess" },
      { id: "permissions", label: L("权限", "Permissions"), icon: "shield", kw: "permissions 权限 离线 纯人工 外联 隔离 删除 确认 审查规则 rules manual offline delete confirm" },
      { id: "storage", label: L("存储", "Storage"), icon: "database", kw: "storage 存储 索引 duckdb sqlite lancedb vortex benchmark" },
      { id: "advanced", label: L("高级", "Advanced"), icon: "sliders", kw: "advanced 高级 配置文件 json 诊断 pid 重置 config diagnostic reset" },
    ].filter((it) => matchNav(`${it.label} ${it.id} ${it.kw}`));

    const group3 = [
      { id: "updates", label: L("更新", "Updates"), icon: "refresh", kw: "updates 更新 版本 通道 依赖 引擎 version channel dependencies" },
      { id: "about", label: L("关于", "About"), icon: "info", kw: "about 关于 版本 架构 协议 工作区 version license info" },
    ].filter((it) => matchNav(`${it.label} ${it.id} ${it.kw}`));

    const navOrder = [...group1, ...group2, ...group3];
    const matchedIds = navOrder.map((x) => x.id);
    const subIds = entries.map((x) => x.id);
    const allValidIds = [
      "general", "appearance", "layout", "shortcuts",
      "environment", "models", "apps", "import", "memory", "plugins", "permissions", "storage", "advanced",
      "updates", "about",
      ...subIds,
    ];
    let activeTab = allValidIds.includes(state.settings.tab) ? state.settings.tab : "general";
    if (["agents", "audit", "translate", "diagnosis"].includes(state.settings.tab)) activeTab = "models";
    if (navQ && matchedIds.length && !matchedIds.includes(activeTab) && !subIds.includes(activeTab)) {
      activeTab = matchedIds[0];
    } else if (navQ && matchedIds.length && subIds.includes(activeTab)) {
      activeTab = matchedIds[0];
    }
    state.settings.tab = activeTab;

    const navActiveId = ["audit", "translate", "diagnosis"].includes(activeTab)
      ? "models"
      : activeTab === "rules"
      ? "permissions"
      : subIds.includes(activeTab)
      ? "plugins"
      : activeTab;

    const navBtn = (it) => `<button class="settings-nav-item ${navActiveId === it.id ? "is-active" : ""}" type="button" data-action="settings-tab" data-tab="${attr(it.id)}">${iconSvg(it.icon, 15)}<span>${esc(it.label)}</span>${it.badge ? `<span class="k-settings-badge">${it.badge}</span>` : ""}</button>`;

    const groupsHtml = [];
    if (group1.length) groupsHtml.push(`<div class="k-settings-group">${group1.map(navBtn).join("")}</div>`);
    if (group2.length) groupsHtml.push(`<div class="k-settings-group" id="settingsPluginSection">${group2.map(navBtn).join("")}</div>`);
    if (group3.length) groupsHtml.push(`<div class="k-settings-group">${group3.map(navBtn).join("")}</div>`);

    const emptyNav = !groupsHtml.length ? `<div class="k-settings-nav-empty">${L("未找到匹配设置项", "No matching settings")}</div>` : "";
    $("#settingsNavList").innerHTML = groupsHtml.join("") + emptyNav;
    const scEl = $("#settingsContent");
    scEl.dataset.section = activeTab;
    scEl.innerHTML = renderSettingsContent(activeTab, entries.find((x) => x.id === activeTab));
    if (focusWasInNav) { const btn = $(`#settingsNavList [data-tab="${CSS.escape(navActiveId)}"]`) || $("#settingsNavList .is-active"); if (btn) btn.focus({ preventScroll: true }); }
    else if (focusContentId) { const inp = document.getElementById(focusContentId); if (inp) inp.focus({ preventScroll: true }); }
  }
  function renderSettingsContent(tab, pluginEntry) {
    if (tab === "general") {
      const defView = ["thread", "ledger", "raw"].includes(state.defaultReadView) ? state.defaultReadView : "thread";
      const maPlugin = pluginById("multi_agent_analysis");
      const spd = Number(state.defaultPlaybackSpeed) || 1;
      return `<div class="k-sg-page-head"><h1>${L("通用", "General")}</h1><p>${L("界面语言、启动恢复与工作区基本行为。", "Interface language, startup restoration, and workspace basics.")}</p></div>
        <header class="k-sg-head"><h2>${L("语言", "Language")}</h2></header>
        <section class="k-sg-card">
          <div class="k-sg-row">
            <div class="k-sg-label"><b>${L("界面语言", "Interface Language")}</b><small>${L("菜单与设置文本语言；保留 Tool Call / Output 等标准术语。", "Language for menus and settings; keeps technical terms intact.")}</small></div>
            <div class="k-select-wrap">
              <span class="k-select-lead">${iconSvg("globe", 15)}</span>
              <select id="settingsLangSelect" aria-label="${L("界面语言", "Interface Language")}">
                <option value="zh-CN" ${!isEn() ? "selected" : ""}>简体中文</option>
                <option value="en" ${isEn() ? "selected" : ""}>English</option>
              </select>
              <span class="k-select-chev">${iconSvg("chev-d", 14)}</span>
            </div>
          </div>
        </section>
        <header class="k-sg-head"><h2>${L("启动与默认视图", "Startup & default view")}</h2></header>
        <section class="k-sg-card">
          <div class="k-sg-row">
            <div class="k-sg-label"><b>${L("启动时恢复上次的轨迹", "Restore last trajectory")}</b><small>${L("刷新或重开页面后自动定位到上次查看的轨迹。", "Automatically reopen the trajectory you viewed last.")}</small></div>
            ${kSwitchBtn("restoreLastRun", state.restoreLastRun !== false, L("启动时恢复上次的轨迹", "Restore last trajectory"))}
          </div>
          <div class="k-sg-row">
            <div class="k-sg-label"><b>${L("启动时恢复上次的阅读视图", "Restore last reading view")}</b><small>${L("关闭后每次启动均使用下方配置的默认阅读视图。", "When off, startups always open in your default reading view.")}</small></div>
            ${kSwitchBtn("restoreLastView", state.restoreLastView !== false, L("启动时恢复上次的阅读视图", "Restore last reading view"))}
          </div>
          <div class="k-sg-row">
            <div class="k-sg-label"><b>${L("默认阅读视图", "Default reading view")}</b><small>${L("未启用恢复上次视图时作为初始阅读模式。", "Initial reading mode when Restore last reading view is off.")}</small></div>
            <div class="k-select-wrap no-lead">
              <select id="settingsDefaultViewSelect" aria-label="${L("默认阅读视图", "Default reading view")}">
                <option value="thread" ${defView === "thread" ? "selected" : ""}>${L("对话 (Thread)", "Conversation (Thread)")}</option>
                <option value="ledger" ${defView === "ledger" ? "selected" : ""}>${L("步骤列表 (Steps)", "Steps (Ledger)")}</option>
                <option value="raw" ${defView === "raw" ? "selected" : ""}>${L("原始 JSON (Raw)", "Raw JSON")}</option>
              </select>
              <span class="k-select-chev">${iconSvg("chev-d", 14)}</span>
            </div>
          </div>
        </section>
        <header class="k-sg-head"><h2>${L("多智能体与回放", "Multi-agent & playback")}</h2></header>
        <section class="k-sg-card">
          <div class="k-sg-row">
            <div class="k-sg-label"><b>${L("多智能体交互分析视图", "Multi-Agent Analysis view")}</b><small>${L("在轨迹中提取命名智能体、消息板拓扑、交接链与涌现行为。", "Extracts named agents, handoff chains, artifacts, and behaviors.")}</small></div>
            ${maPlugin ? pluginSwitchHtml(maPlugin) : `<span class="k-status-pill">${L("未安装", "Not installed")}</span>`}
          </div>
          <div class="k-sg-row">
            <div class="k-sg-label"><b>${L("波形回放默认倍速", "Default playback speed")}</b><small>${L("同时应用于对话与多智能体回放波形条。", "Applies to both Conversation and Multi-Agent playback bars.")}</small></div>
            <div class="seg-tabs sm" role="group" aria-label="${L("波形回放默认倍速", "Default playback speed")}">${[1, 2, 4].map((s) => `<button class="seg-tab ${spd === s ? "is-active" : ""}" type="button" data-action="settings-playback-speed" data-speed="${s}" aria-pressed="${spd === s}">${s}×</button>`).join("")}</div>
          </div>
          <div class="k-sg-row">
            <div class="k-sg-label"><b>${L("按智能体角色自动着色", "Color-code agent roles")}</b><small>${L("为不同发言人分配稳定色标，方便在长对话中快速区分。", "Assigns stable color accents per speaker in multi-agent threads.")}</small></div>
            ${kSwitchBtn("agentColorBadges", state.agentColorBadges !== false, L("按智能体角色自动着色", "Color-code agent roles"))}
          </div>
        </section>
        <header class="k-sg-head"><h2>${L("工作区", "Workspace")}</h2></header>
        <section class="k-sg-card">
          <div class="k-sg-row">
            <div class="k-sg-label"><b>${L("重新载入工作区数据", "Reload workspace data")}</b><small>${L("从本地存储重新同步轨迹列表、书签与审查状态。", "Re-sync trajectories, bookmarks, and review notes from local storage.")}</small></div>
            <button class="k-btn-soft" type="button" data-action="settings-reload-workspace">${L("刷新工作区", "Reload")}</button>
          </div>
        </section>`;
    }
    if (tab === "appearance") {
      return `<div class="k-sg-page-head"><h1>${L("外观", "Appearance")}</h1><p>${L("选择浅色或深色主题、界面字号与动效偏好。", "Choose light or dark theme, interface text size, and motion preferences.")}</p></div>
        <header class="k-sg-head"><h2>${L("主题", "Theme")}</h2></header>
        <div class="k-themes" role="group" aria-label="${L("主题", "Theme")}">
          <button class="k-theme-card" type="button" data-action="settings-theme" data-theme="light" aria-pressed="${state.theme === "light" ? "true" : "false"}">
            <span class="k-theme-swatch is-light" aria-hidden="true">
              <span class="k-theme-swatch__side"><span class="k-theme-swatch__bar is-accent"></span><span class="k-theme-swatch__bar"></span><span class="k-theme-swatch__bar is-short"></span></span>
              <span class="k-theme-swatch__main"><span class="k-theme-swatch__bar is-short"></span><span class="k-theme-swatch__bar"></span><span class="k-theme-swatch__bar is-accent"></span></span>
            </span>
            <b>${L("浅色", "Light")}</b>
            <small>${L("明亮纸面与中性灰工作台", "Crisp white sheets on a calm desk")}</small>
          </button>
          <button class="k-theme-card" type="button" data-action="settings-theme" data-theme="dark" aria-pressed="${state.theme === "dark" ? "true" : "false"}">
            <span class="k-theme-swatch is-dark" aria-hidden="true">
              <span class="k-theme-swatch__side"><span class="k-theme-swatch__bar is-accent"></span><span class="k-theme-swatch__bar"></span><span class="k-theme-swatch__bar is-short"></span></span>
              <span class="k-theme-swatch__main"><span class="k-theme-swatch__bar is-short"></span><span class="k-theme-swatch__bar"></span><span class="k-theme-swatch__bar is-accent"></span></span>
            </span>
            <b>${L("深色", "Dark")}</b>
            <small>${L("低眩光深灰背景与高对比文本", "Low-glare dark surfaces with balanced contrast")}</small>
          </button>
        </div>
        <header class="k-sg-head"><h2>${L("排版与动效", "Typography & Motion")}</h2></header>
        <section class="k-sg-card">
          <div class="k-sg-row">
            <div class="k-sg-label"><b>${L("界面字号", "Interface text size")}</b><small>${L("按阶梯字号等比缩放（默认 13px）。", "Scales UI typography proportionally (default 13px).")}</small></div>
            <div class="seg-tabs sm" role="group" aria-label="${L("界面字号", "Interface text size")}">${[["12", L("紧凑", "12")], ["13", L("默认", "13")], ["14", L("舒适", "14")], ["15", L("宽松", "15")]].map(([sz, lab]) => `<button class="seg-tab ${String(state.uiSize) === sz ? "is-active" : ""}" type="button" data-action="settings-ui-size" data-size="${sz}" aria-pressed="${String(state.uiSize) === sz}">${lab}</button>`).join("")}</div>
          </div>
          <div class="k-inset">${L("预览：Agent 调用 read_file 读取配置后发现超时阈值过低，建议调整为 30 秒并补充重试。", "Preview: After reading the config via read_file, the agent noticed the timeout was too low and suggested 30s with retries.")}</div>
          <div class="k-sg-row">
            <div class="k-sg-label"><b>${L("减弱动态效果", "Reduce motion")}</b><small>${L("关闭滑入、脉冲与流光动画，波形与九点矩阵转为静止态。", "Disable glide, pulse, and sheen animations; keep indicators calm.")}</small></div>
            ${kSwitchBtn("reduceMotion", state.reduceMotion === "always", L("减弱动态效果", "Reduce motion"))}
          </div>
        </section>`;
    }
    if (tab === "layout") {
      const tw = Math.max(560, Math.min(1240, Math.round(Number(state.threadWidth) || 820)));
      return `<div class="k-sg-page-head"><h1>${L("布局", "Layout")}</h1><p>${L("调整侧边栏、右侧分析面板与对话阅读栏的默认几何。", "Configure default sidebar, inspector panel, and reading column geometry.")}</p></div>
        <header class="k-sg-head"><h2>${L("工作台面板", "Workspace panels")}</h2></header>
        <section class="k-sg-card">
          <div class="k-sg-row">
            <div class="k-sg-label"><b>${L("显示左侧轨迹队列", "Show left trajectory sidebar")}</b><small>${L("可使用快捷键 [ 随时切换。", "Toggle anytime with the [ shortcut.")}</small></div>
            ${kSwitchBtn("sidebarVisible", Boolean(state.sidebarVisible), L("显示左侧轨迹队列", "Show left trajectory sidebar"))}
          </div>
          <div class="k-sg-row">
            <div class="k-sg-label"><b>${L("显示右侧分析面板", "Show right analysis inspector")}</b><small>${L("展示产物速览、笔记与插件结果，可用 I 键切换。", "Displays artifacts, notes, and plugin output. Toggle with I.")}</small></div>
            ${kSwitchBtn("inspectorVisible", Boolean(state.inspectorVisible), L("显示右侧分析面板", "Show right analysis inspector"))}
          </div>
          <div class="k-sg-row">
            <div class="k-sg-label"><b>${L("显示顶部步骤波形条", "Show waveform step scrubber")}</b><small>${L("在对话视图顶部显示柱状回放进度条。", "Shows the music-player-style bar scrubber above the thread.")}</small></div>
            ${kSwitchBtn("minimapOpen", state.minimapOpen !== false, L("显示顶部步骤波形条", "Show waveform step scrubber"))}
          </div>
        </section>
        <header class="k-sg-head"><h2>${L("阅读宽度", "Reading width")}</h2></header>
        <section class="k-sg-card">
          <div class="k-sg-row">
            <div class="k-sg-label"><b>${L("对话内容最大宽度", "Conversation max width")}</b><small>${L(`当前 ${tw}px，调整后立即应用于对话阅读栏。`, `Currently ${tw}px; applies immediately to the reading column.`)}</small></div>
            <div class="seg-tabs sm" role="group" aria-label="${L("对话内容最大宽度", "Conversation max width")}">${[[680, L("紧凑", "680")], [820, L("标准", "820")], [960, L("宽松", "960")], [1120, L("超宽", "1120")]].map(([w, lab]) => `<button class="seg-tab ${tw === w ? "is-active" : ""}" type="button" data-action="settings-thread-width" data-width="${w}" aria-pressed="${tw === w}">${lab}</button>`).join("")}</div>
          </div>
          <div class="k-sg-row">
            <div class="k-sg-label"><b>${L("恢复默认分栏宽度", "Reset pane widths")}</b><small>${L("将侧边栏 (256px)、分析面板 (348px) 与阅读宽度 (820px) 重置为默认值。", "Resets sidebar (256px), inspector (348px), and reading width (820px).")}</small></div>
            <button class="k-btn-soft" type="button" data-action="settings-reset-layout">${L("恢复默认", "Reset")}</button>
          </div>
        </section>`;
    }
    if (tab === "shortcuts") {
      return `<div class="k-sg-page-head"><h1>${L("快捷键", "Shortcuts")}</h1><p>${L("在工作台中快速导航、筛选与标记轨迹的键盘按键。", "Keyboard shortcuts for fast navigation, filtering, and reviewing.")}</p></div>
        <div class="k-sc-head-bar">
          <h2 style="margin:0;font-size:13.5px;font-weight:500;color:var(--ink-strong)">${L("按键速查表", "Cheat sheet")}</h2>
          <label class="k-sc-filter" for="settingsShortcutsFilter">
            ${iconSvg("search", 13)}
            <input id="settingsShortcutsFilter" type="text" value="${attr(state.settings.shortcutsFilter || "")}" placeholder="${L("筛选快捷键…", "Filter shortcuts…")}" autocomplete="off" spellcheck="false" />
          </label>
        </div>
        <section class="k-sg-card" id="settingsShortcutsCard">${renderShortcutsGridHtml(state.settings.shortcutsFilter)}</section>
        <p class="k-sg-card-note">${L("在输入框或文本框中聚焦时，单键导航快捷键（如 J / K / B / R）会自动暂停以避免误触。", "Single-key shortcuts pause automatically while typing in inputs or textareas.")}</p>`;
    }
    if (tab === "environment") {
      const parserPack = pluginById("harness_parsers_pack");
      const parserOn = parserPack ? pluginEffective(parserPack) : false;
      const envMap = {};
      let totalTools = 0;
      let totalErrs = 0;
      (state.runs || []).forEach((r) => {
        const key = r.datasetLabel || r.source || "local";
        envMap[key] = (envMap[key] || 0) + 1;
        (r.steps || []).forEach((s) => {
          if (s.tool) totalTools += 1;
          if (isStepError(s)) totalErrs += 1;
        });
      });
      const envChips = Object.entries(envMap).sort((a, b) => b[1] - a[1]).slice(0, 12);
      const foldVal = Number(state.envOutputFoldLines);
      return `<div class="k-sg-page-head"><h1>${L("环境", "Environment")}</h1><p>${L("配置 Agent 交互环境（Harness / 沙盒 / 工具调用与观测输出）的解析与展示方式。", "Configure parsing and display for Agent interaction environments (harnesses, sandboxes, tool observations).")}</p></div>
        <header class="k-sg-head"><h2>${L("Harness 与环境解析", "Harness & environment parsing")}</h2></header>
        <section class="k-sg-card">
          <div class="k-sg-row">
            <div class="k-sg-label"><b>${L("多框架 Harness 解析包", "Harness Parser Pack")}</b><small>${L("识别 SWE-agent、OpenHands、Claude Code、CodeBuddy CLI、Codex、LangSmith、ATIF 等轨迹环境格式。", "Parses SWE-agent, OpenHands, Claude Code, CodeBuddy CLI, Codex, LangSmith, ATIF, and more.")}</small></div>
            ${parserPack ? pluginSwitchHtml(parserPack) : `<span class="k-status-pill">${L("未安装", "Not installed")}</span>`}
          </div>
          <div class="k-sg-row">
            <div class="k-sg-label"><b>${L("自动识别子智能体与沙盒交接", "Auto-detect sub-agent handoffs")}</b><small>${L("导入时展开嵌套 sub_agent_trajectory 与 spawn 交互边界。", "Unrolls nested sub_agent_trajectory and spawn handoff boundaries on import.")}</small></div>
            ${kSwitchBtn("envAutoDetectHandoff", state.envAutoDetectHandoff !== false, L("自动识别子智能体与沙盒交接", "Auto-detect sub-agent handoffs"))}
          </div>
        </section>
        <header class="k-sg-head"><h2>${L("工具调用与观测输出", "Tool calls & observations")}</h2></header>
        <section class="k-sg-card">
          <div class="k-sg-row">
            <div class="k-sg-label"><b>${L("默认折叠连续工具调用组", "Collapse consecutive tool groups")}</b><small>${L("长轨迹阅读时折叠重复工具调用，点击即可展开。", "Folds consecutive tool calls in long runs; click to expand.")}</small></div>
            ${kSwitchBtn("collapseToolGroupsByDefault", Boolean(state.collapseToolGroupsByDefault), L("默认折叠连续工具调用组", "Collapse consecutive tool groups"))}
          </div>
          <div class="k-sg-row">
            <div class="k-sg-label"><b>${L("长工具输出折叠阈值", "Tool output fold threshold")}</b><small>${L("超过该行数时折叠 Tool Output 预览，避免刷屏。", "Folds long tool outputs beyond this line count.")}</small></div>
            <div class="k-select-wrap no-lead">
              <select id="settingsEnvOutputLines" aria-label="${L("长工具输出折叠阈值", "Tool output fold threshold")}">
                <option value="24" ${foldVal === 24 ? "selected" : ""}>${L("24 行 (紧凑)", "24 lines (Compact)")}</option>
                <option value="40" ${foldVal === 40 ? "selected" : ""}>${L("40 行 (默认)", "40 lines (Default)")}</option>
                <option value="80" ${foldVal === 80 ? "selected" : ""}>${L("80 行 (宽松)", "80 lines (Roomy)")}</option>
                <option value="0" ${foldVal === 0 ? "selected" : ""}>${L("不限制", "Unlimited")}</option>
              </select>
              <span class="k-select-chev">${iconSvg("chev-d", 14)}</span>
            </div>
          </div>
          <div class="k-sg-row">
            <div class="k-sg-label"><b>${L("高亮环境报错与非零退出码", "Highlight environment errors")}</b><small>${L("在波形条与步骤行中突出显示工具异常与失败返回。", "Emphasize tool failures and non-zero exits in steps and scrubber.")}</small></div>
            ${kSwitchBtn("envHighlightErrors", state.envHighlightErrors !== false, L("高亮环境报错与非零退出码", "Highlight environment errors"))}
          </div>
        </section>
        <header class="k-sg-head"><h2>${L("当前工作区已识别环境", "Detected environments")}</h2></header>
        <section class="k-sg-card">
          <div class="k-sg-row">
            <div class="k-sg-label"><b>${L("观测统计", "Observation summary")}</b><small>${L(`解析包状态：${parserOn ? "已启用" : "已停用"}`, `Parser pack: ${parserOn ? "enabled" : "disabled"}`)}</small></div>
            <span class="k-about-val mono">${totalTools} ${L("次工具调用", "tools")} · ${totalErrs} ${L("处异常", "errors")}</span>
          </div>
          <div class="k-sg-chips">${envChips.length ? envChips.map(([name, cnt]) => `<span class="k-sg-chip"><b>${esc(name)}</b><span>${cnt}</span></span>`).join("") : `<span class="k-sg-chip">${L("暂无已导入轨迹", "No imported trajectories")}</span>`}</div>
        </section>`;
    }
    if (tab === "models") {
      const items = state.llms.items || [];
      const defaultId = state.llms.defaultId || (items[0] ? items[0].id : "");
      const editingItem = state.llms.editingId ? items.find((x) => x.id === state.llms.editingId) : null;
      const draft = editingItem || state.llms.presetDraft || null;
      const showForm = Boolean(state.llms.adding || editingItem);
      const discovered = state.llms.discovered || [];
      const discBanner = discovered.length ? (() => {
        const sep = isEn() ? ", " : "、";
        const srcs = Array.from(new Set(discovered.map((d) => d.source_app))).join(sep);
        const hosts = discovered.slice(0, 3).map((d) => d.host).join(sep);
        return `<div class="k-discovery-banner">
          <span class="k-discovery-ico">${iconSvg("file", 16)}</span>
          <div class="k-discovery-text">${L(`在 ${esc(srcs)} 配置中发现 <b>${esc(hosts)}</b>（${discovered.length} 个）。TrajLens 不会改动这些文件。`, `Found <b>${esc(hosts)}</b> (${discovered.length}) in ${esc(srcs)} config. Original files are never modified.`)}</div>
          <button class="k-discovery-btn" type="button" data-action="llm-import-discovered">${L("导入…", "Import…")}</button>
        </div>`;
      })() : "";
      const formHtml = showForm ? `<header class="k-sg-head" id="llmFormAnchor"><h2>${editingItem ? L("编辑模型服务商", "Edit provider") : (state.llms.presetDraft ? L(`接入 ${state.llms.presetDraft.name}`, `Add ${state.llms.presetDraft.name}`) : L("添加自定义模型服务商", "Add custom provider"))}</h2></header>
        <section class="k-sg-card"><div class="k-llm-form">
          <div class="k-llm-grid">
            <label class="k-llm-field"><span>${L("显示名称", "Display name")}</span><input id="llmFormName" type="text" value="${attr(draft ? (draft.name || "") : "")}" placeholder="例如：DeepSeek / Claude 3.7" autocomplete="off" /></label>
            <label class="k-llm-field"><span>${L("模型 ID", "Model ID")}</span><input id="llmFormModel" class="mono" type="text" value="${attr(draft ? (draft.model || "") : "")}" placeholder="deepseek-chat" spellcheck="false" autocomplete="off" /></label>
          </div>
          <label class="k-llm-field"><span>Base URL</span><input id="llmFormBaseUrl" class="mono" type="text" value="${attr(draft ? (draft.base_url || "") : "")}" placeholder="https://api.openai.com/v1" spellcheck="false" autocomplete="off" /></label>
          <div class="k-llm-grid">
            <label class="k-llm-field"><span>API Key</span><input id="llmFormApiKey" class="mono" type="password" value="" placeholder="${editingItem && editingItem.has_api_key ? L("已配置密钥（留空保持不变）", "Saved (leave blank to keep)") : "sk-..."}" autocomplete="off" /></label>
            <label class="k-llm-field"><span>${L("最大上下文字符数", "Max context chars")}</span><input id="llmFormMaxChars" class="mono" type="number" min="4000" step="1000" value="${attr(String(editingItem ? (editingItem.max_context_chars || 120000) : 120000))}" /></label>
          </div>
          <div class="k-llm-form-foot">
            <label class="k-llm-mock-row">${kSwitchCheck("llmFormMock", Boolean(editingItem && editingItem.mock_mode), L("离线模拟模式", "Mock mode"))}<span>${L("离线模拟模式（不发送真实网络请求）", "Mock mode (no network requests)")}</span></label>
            <div class="k-sg-row-actions">
              <button class="btn btn-outline btn-sm" type="button" data-action="llm-cancel">${L("取消", "Cancel")}</button>
              <button class="k-btn-soft" type="button" data-action="llm-save" ${state.llms.saving ? "disabled" : ""}>${state.llms.saving ? L("保存中…", "Saving…") : L("保存服务商", "Save")}</button>
            </div>
          </div>
        </div></section>` : "";
      const rowsHtml = items.length ? items.map((m) => {
        const isDef = m.id === defaultId;
        const pillCls = m.mock_mode ? "ok" : m.has_api_key ? "ok" : "warn";
        const pillTxt = m.mock_mode ? L("离线模拟", "Mock") : m.has_api_key ? L("密钥已配置", "Key set") : L("未配置密钥", "No key");
        return `<div class="k-sg-row">
          <div class="k-sg-label">
            <div class="k-llm-name-line"><b>${esc(m.name || m.model)}</b>${isDef ? `<span class="k-llm-default-tag">${L("默认", "Default")}</span>` : ""}<span class="k-status-pill ${pillCls}">${pillTxt}</span></div>
            <small class="mono">${esc(m.model || "—")} · ${esc(m.base_url || "—")}</small>
          </div>
          <div class="k-sg-row-actions">
            ${!isDef ? `<button class="btn btn-ghost btn-sm" type="button" data-action="llm-set-default" data-id="${attr(m.id)}">${L("设为默认", "Set default")}</button>` : ""}
            <button class="btn btn-outline btn-sm" type="button" data-action="llm-edit" data-id="${attr(m.id)}">${L("编辑", "Edit")}</button>
            ${items.length > 1 ? `<button class="btn btn-ghost btn-sm" type="button" data-action="llm-delete" data-id="${attr(m.id)}">${L("删除", "Delete")}</button>` : ""}
          </div>
        </div>`;
      }).join("") : `<div class="k-sg-empty">${L("尚未配置任何模型 API，点击下方服务商或「+ 添加」开始。", "No LLM APIs configured yet.")}</div>`;
      const presetBtn = (p) => `<button class="k-provider-item" type="button" data-action="llm-pick-preset" data-preset-id="${attr(p.id)}" title="${attr(p.base_url)}">${providerMarkHtml(p)}<span>${esc(p.name)}</span></button>`;
      return `<div class="k-apps-page-head">
          <div>
            <h1>${L("模型服务商", "Model Providers")}</h1>
            <p>${L("用自己的 API Key 或本机反代配置多个 LLM；不区分用途类型，执行 AI 分析时按需选用。", "Configure LLM providers with your own API keys or local proxies. Choose any model at runtime.")}</p>
          </div>
          <button class="k-provider-add-btn" type="button" data-action="llm-start-add">${iconSvg("plus", 14)} ${L("添加", "Add")}</button>
        </div>
        ${discBanner}
        ${formHtml}
        <header class="k-sg-head"><h2>${L("已配置的模型", "Configured models")}</h2></header>
        <section class="k-sg-card">${rowsHtml}</section>
        <div class="k-provider-head"><h2>${L("常用", "Popular")}</h2></div>
        <div class="k-provider-grid">${MODEL_PROVIDERS_COMMON.map(presetBtn).join("")}</div>
        <div class="k-provider-head"><h2>${L("编程套餐", "Coding plans")}</h2><span>${L("包月套餐 · 无余额查询接口", "Subscription plans · No balance API")}</span></div>
        <div class="k-provider-grid">${MODEL_PROVIDERS_CODING.map(presetBtn).join("")}</div>
        <div class="k-provider-foot">${L("没找到？", "Don't see yours?")} <button class="k-provider-link" type="button" data-action="llm-start-add">${L("填自定义地址", "Use a custom endpoint")}</button></div>`;
    }
    if (tab === "apps") {
      const items = state.harnesses.items || [];
      const installed = items.filter((h) => h.installed);
      const others = items.filter((h) => !h.installed);
      const totalSessions = installed.reduce((s, h) => s + (Number(h.session_count) || 0), 0);
      const appCard = (h) => {
        const cleanDesc = harnessCleanDesc(h.description);
        const detPath = h.installed && h.detected_paths && h.detected_paths[0] ? h.detected_paths[0] : "";
        const launchCmd = h.launch_cmd || h.cli_name || "";
        const metaLine = detPath || (launchCmd ? `$ ${launchCmd}` : "");
        return `<article class="k-app-card ${h.installed ? "is-installed" : "is-muted"}">
          <div class="k-app-top">
            ${harnessIconHtml(h.id)}
            <div class="k-app-title-wrap">
              <div class="k-app-name-row">
                <b>${esc(h.name)}</b>
                ${h.installed ? `<span class="k-app-state is-on"><i class="k-app-state-dot"></i>${L("已安装", "Installed")}</span>` : `<span class="k-app-state">${L("未检测到", "Not found")}</span>`}
              </div>
              <p class="k-app-desc" title="${attr(cleanDesc)}">${esc(cleanDesc)}</p>
            </div>
          </div>
          ${metaLine ? `<div class="k-app-path mono" title="${attr(detPath ? detPath : L("终端启动命令", "Terminal launch command"))}">${esc(metaLine)}</div>` : ""}
          <div class="k-app-foot">
            <div class="k-app-foot-meta">
              <span class="k-app-kind-tag ${h.kind === "desktop" ? "is-desktop" : "is-cli"}">${h.kind === "desktop" ? L("桌面端", "Desktop") : "CLI"}</span>
              ${h.installed ? `<span class="k-app-sess-count">${L(`${h.session_count || 0} 个会话`, `${h.session_count || 0} sessions`)}</span>` : ""}
            </div>
            ${h.installed ? `<button class="k-btn-soft is-sm" type="button" data-action="harness-goto-import" data-harness-id="${attr(h.id)}">${L("导入会话 →", "Import →")}</button>` : ""}
          </div>
        </article>`;
      };
      return `<div class="k-apps-page-head">
          <div>
            <h1>${L("应用", "Apps")}</h1>
            <p>${L("自动检测本机已安装的主流 Agent Harness 应用，在「导入」中直接读取会话。", "Auto-detect locally installed Agent Harness apps and import their sessions directly.")}</p>
          </div>
          <div class="k-apps-summary-bar">
            <span class="k-apps-summary-pill">${state.harnesses.loading ? L("扫描中…", "Scanning…") : L(`已安装 ${installed.length} / ${items.length} · ${totalSessions} 个会话`, `${installed.length} / ${items.length} · ${totalSessions} sessions`)}</span>
            <button class="k-btn-soft is-sm" type="button" data-action="harnesses-rescan" ${state.harnesses.loading ? "disabled" : ""}>${iconSvg("refresh", 12)} ${state.harnesses.loading ? L("检测中…", "Scanning…") : L("重新检测", "Rescan")}</button>
          </div>
        </div>
        ${installed.length ? `<header class="k-sg-head"><h2>${L("已安装的应用", "Installed apps")}</h2></header><div class="k-apps-grid">${installed.map(appCard).join("")}</div>` : `<div class="k-sg-card" style="margin-top:20px"><div class="k-sg-empty">${L("暂未检测到本机已安装的 Harness 应用目录。", "No locally installed Harness session directories detected.")}</div></div>`}
        ${others.length ? `<header class="k-sg-head"><h2>${L("其他支持的应用", "Supported harnesses")}</h2></header><div class="k-apps-grid">${others.map(appCard).join("")}</div>` : ""}`;
    }
    if (tab === "import") {
      const installed = (state.harnesses.items || []).filter((h) => h.installed);
      const selHid = installed.some((h) => h.id === state.harnesses.selectedId)
        ? state.harnesses.selectedId
        : (installed[0] ? installed[0].id : "");
      if (selHid && selHid !== state.harnesses.selectedId) state.harnesses.selectedId = selHid;
      const sessions = selHid ? (state.harnesses.sessionsByHarness[selHid] || []) : [];
      const selMap = state.harnesses.selectedPaths || {};
      const selCount = sessions.filter((s) => selMap[s.path]).length;
      return `<div class="k-sg-page-head"><h1>${L("导入", "Import")}</h1><p>${L("直接从本机已安装的 Harness 应用导入会话，或打开文件、粘贴与 Hugging Face 导入。", "Import sessions from locally installed harnesses, or use file, paste, and Hugging Face import.")}</p></div>
        <header class="k-sg-head"><h2>${L("从本机 Harness 应用导入会话", "Import from local harness")}</h2></header>
        <section class="k-sg-card">
          ${installed.length ? `
          <div class="k-sg-row">
            <div class="k-import-harness-head">${harnessIconHtml(selHid, "is-sm")}<div class="k-sg-label"><b>${L("选择已安装的 Harness", "Select installed harness")}</b><small>${L(`当前共检测到 ${installed.length} 个本地应用`, `${installed.length} local apps detected`)}</small></div></div>
            <div class="k-sg-row-actions">
              <div class="k-select-wrap no-lead" style="min-width:170px">
                <select id="settingsImportHarnessSelect" aria-label="${L("选择已安装的 Harness", "Select installed harness")}">${installed.map((h) => `<option value="${attr(h.id)}" ${h.id === selHid ? "selected" : ""}>${esc(h.name)} (${h.session_count || 0})</option>`).join("")}</select>
                <span class="k-select-chev">${iconSvg("chev-d", 14)}</span>
              </div>
              <button class="btn btn-outline btn-sm" type="button" data-action="harness-refresh-sessions">${L("刷新", "Refresh")}</button>
            </div>
          </div>
          <div class="k-sg-row">
            <div class="k-sg-label"><b>${L("复制会话副本后导入", "Copy session before import")}</b><small>${L("默认将原会话文件复制到 TrajLens 本地目录后再导入，不修改原应用数据。", "Copies the original session file into TrajLens storage before importing.")}</small></div>
            ${kSwitchBtn("importCopySession", state.importCopySession !== false, L("复制会话副本后导入", "Copy session before import"))}
          </div>
          <div class="k-harness-sessions">
            ${state.harnesses.sessionsLoading ? `<div class="k-sg-empty">${L("正在扫描本地会话…", "Scanning local sessions…")}</div>` : sessions.length ? sessions.map((s) => `<label class="k-hs-row">
              <input type="checkbox" data-action="harness-toggle-session" data-path="${attr(s.path)}" ${selMap[s.path] ? "checked" : ""} />
              <span class="k-hs-main">
                <span class="k-hs-title"><b>${esc(s.name)}</b>${s.project ? `<span class="k-hs-proj mono">${esc(s.project)}</span>` : ""}</span>
                ${s.preview ? `<span class="k-hs-preview">${esc(s.preview)}</span>` : ""}
              </span>
              <span class="k-hs-side"><span class="mono">${fmtShortBytes(s.size_bytes)}</span><span>${esc(s.modified_at || "")}</span></span>
            </label>`).join("") : `<div class="k-sg-empty">${L("该应用的会话目录中暂未发现可导入的会话文件。", "No importable session files found in this app's directories.")}</div>`}
          </div>
          ${sessions.length ? `<div class="k-hs-bar">
            <div class="k-hs-bar-left">
              <button class="btn btn-ghost btn-sm" type="button" data-action="harness-select-all">${L("全选最近 10 条", "Select latest 10")}</button>
              <button class="btn btn-ghost btn-sm" type="button" data-action="harness-clear-selection">${L("取消全选", "Clear")}</button>
            </div>
            <button class="k-btn-soft" type="button" data-action="harness-import-selected" ${!selCount || state.harnesses.importing ? "disabled" : ""}>${state.harnesses.importing ? L("导入中…", "Importing…") : L(`导入选中会话 (${selCount})`, `Import selected (${selCount})`)}</button>
          </div>` : ""}
          ` : `<div class="k-sg-row"><div class="k-sg-label"><b>${L("未检测到已安装的 Harness 应用", "No installed harnesses detected")}</b><small>${L("支持 Antigravity CLI、Gemini CLI、Grok Build、OpenCode、Pi、MiniMax Code、Kimi Code、DeepSeek Harness、ZCode、Codex CLI、Claude Code、CodeBuddy CLI。", "Supports Antigravity CLI, Gemini CLI, Grok Build, OpenCode, Pi, MiniMax Code, Kimi Code, DeepSeek Harness, ZCode, Codex CLI, Claude Code, and CodeBuddy CLI.")}</small></div><button class="k-btn-soft" type="button" data-action="settings-tab" data-tab="apps">${L("查看应用", "Open Apps")}</button></div>`}
        </section>
        <header class="k-sg-head"><h2>${L("其他导入方式", "Other import methods")}</h2></header>
        <section class="k-sg-card">
          <div class="k-sg-row"><div class="k-sg-label"><b>${L("本地轨迹文件", "Local files")}</b><small>${L("支持 .json / .jsonl / .jsonl.gz / .traj / .parquet 批量拖入。", "Supports .json / .jsonl / .jsonl.gz / .traj / .parquet.")}</small></div><button class="k-btn-soft" type="button" data-action="settings-open-import-mode" data-mode="file">${L("选择文件", "Choose files")}</button></div>
          <div class="k-sg-row"><div class="k-sg-label"><b>${L("粘贴 JSON / JSONL", "Paste JSON / JSONL")}</b><small>${L("直接粘贴单条对话或批量轨迹数组进行解析。", "Paste raw conversation JSON or JSONL directly.")}</small></div><button class="btn btn-outline btn-sm" type="button" data-action="settings-open-import-mode" data-mode="paste">${L("粘贴导入", "Paste")}</button></div>
          <div class="k-sg-row"><div class="k-sg-label"><b>Hugging Face 数据集</b><small>${L("探测多智能体列名并从 Hub 直接流式导入样本。", "Probe columns and stream trajectories from HF Hub.")}</small></div><button class="btn btn-outline btn-sm" type="button" data-action="settings-open-import-mode" data-mode="hf">${L("从 HF 导入", "Open HF")}</button></div>
          <div class="k-sg-row"><div class="k-sg-label"><b>${L("远程 URL 链接", "Remote URL")}</b><small>${L("导入 GitHub / Hugging Face blob 或文件直链。", "Import from GitHub, HF blob, or raw links.")}</small></div><button class="btn btn-outline btn-sm" type="button" data-action="settings-open-import-mode" data-mode="url">${L("URL 导入", "Open URL")}</button></div>
          <div class="k-sg-row"><div class="k-sg-label"><b>${L("多智能体示例 (EIM-1)", "Multi-agent sample (EIM-1)")}</b><small>${L("一键导入内置多智能体协作轨迹以体验波形与拓扑回放。", "Load a built-in multi-agent trajectory to explore replay.")}</small></div><button class="btn btn-outline btn-sm" type="button" data-action="import-sample-multiagent">${L("导入示例", "Load sample")}</button></div>
        </section>
        <header class="k-sg-head"><h2>${L("导入选项", "Import options")}</h2></header>
        <section class="k-sg-card">
          <div class="k-sg-row"><div class="k-sg-label"><b>${L("导入时自动脱敏敏感凭据", "Redact secrets on import")}</b><small>${L("自动遮蔽疑似 API Key、Token 等敏感片段。", "Masks suspected API keys and tokens during import.")}</small></div>${kSwitchBtn("importRedact", state.importRedact !== false, L("导入时自动脱敏敏感凭据", "Redact secrets on import"))}</div>
          <div class="k-sg-row"><div class="k-sg-label"><b>${L("导入完成后自动打开新轨迹", "Open newly imported trajectory")}</b><small>${L("成功导入后自动选中第一条新轨迹。", "Selects the first imported trajectory automatically.")}</small></div>${kSwitchBtn("importAutoOpen", state.importAutoOpen !== false, L("导入完成后自动打开新轨迹", "Open newly imported trajectory"))}</div>
        </section>`;
    }
    if (tab === "memory") {
      const noteCount = Object.values(state.notes || {}).filter((v) => String(v || "").trim()).length;
      const bmCount = Object.values(state.bookmarks || {}).reduce((acc, m) => acc + (m && typeof m === "object" ? Object.keys(m).length : 0), 0);
      const pinCount = Array.isArray(state.pinnedRuns) ? state.pinnedRuns.length : 0;
      const aliasCount = Object.keys(state.runAliases || {}).length;
      const confirmAlias = Boolean(state.settings.confirmClearAliases);
      return `<div class="k-sg-page-head"><h1>${L("记忆", "Memory")}</h1><p>${L("管理本地保存的审查笔记、步骤书签、阅读位置与轨迹别名记忆。", "Manage locally stored review notes, bookmarks, reading positions, and aliases.")}</p></div>
        <header class="k-sg-head"><h2>${L("审计记忆概览", "Memory overview")}</h2></header>
        <section class="k-sg-card">
          <div class="k-sg-row"><div class="k-sg-label"><b>${L("人工审查笔记", "Review notes")}</b><small>${L("已填写笔记的轨迹数量，保存在本地工作区。", "Trajectories with non-empty review notes.")}</small></div><span class="k-about-val mono">${noteCount}</span></div>
          <div class="k-sg-row"><div class="k-sg-label"><b>${L("步骤书签", "Step bookmarks")}</b><small>${L("所有轨迹中已标记的关键步骤总数。", "Total bookmarked steps across all trajectories.")}</small></div><span class="k-about-val mono">${bmCount}</span></div>
          <div class="k-sg-row"><div class="k-sg-label"><b>${L("置顶与轨迹别名", "Pinned runs & aliases")}</b><small>${L("你在左侧队列中置顶或重命名的轨迹记忆。", "Runs pinned or renamed in the sidebar queue.")}</small></div><span class="k-about-val mono">${pinCount} ${L("置顶", "pinned")} · ${aliasCount} ${L("别名", "aliases")}</span></div>
        </section>
        <header class="k-sg-head"><h2>${L("记忆持久化", "Persistence")}</h2></header>
        <section class="k-sg-card">
          <div class="k-sg-row">
            <div class="k-sg-label"><b>${L("记住每条轨迹的阅读位置", "Remember reading position")}</b><small>${L("切换轨迹再切回时，自动回到上次浏览的滚动位置。", "Restores your scroll position when switching back to a trajectory.")}</small></div>
            ${kSwitchBtn("memoryKeepScroll", state.memoryKeepScroll !== false, L("记住每条轨迹的阅读位置", "Remember reading position"))}
          </div>
          <div class="k-sg-row">
            <div class="k-sg-label"><b>${L("笔记编辑后自动同步", "Auto-save review notes")}</b><small>${L("输入笔记时自动防抖写入本地浏览器与后端数据库。", "Automatically persists notes to local storage and workspace DB.")}</small></div>
            ${kSwitchBtn("memoryAutoSaveNotes", state.memoryAutoSaveNotes !== false, L("笔记编辑后自动同步", "Auto-save review notes"))}
          </div>
        </section>
        <header class="k-sg-head"><h2>${L("清理记忆", "Clear memory")}</h2></header>
        <section class="k-sg-card">
          <div class="k-sg-row">
            <div class="k-sg-label"><b>${L("重置步骤折叠与展开状态", "Reset fold & expand memory")}</b><small>${L("恢复所有步骤卡片、长代码块和工具组的默认展开状态。", "Clears remembered expand/collapse states for steps and code blocks.")}</small></div>
            <button class="k-btn-soft" type="button" data-action="settings-clear-fold-memory">${L("重置折叠", "Reset")}</button>
          </div>
          <div class="k-sg-row">
            <div class="k-sg-label"><b>${L("清除置顶与轨迹别名", "Clear pins & aliases")}</b><small>${L("仅恢复队列显示名称与排序，不会删除轨迹数据或笔记。", "Restores original names and order without deleting traces or notes.")}</small></div>
            <button class="${confirmAlias ? "k-btn-danger-soft" : "k-btn-soft"}" type="button" data-action="settings-clear-aliases">${confirmAlias ? L("再次点击确认清除", "Click again to clear") : L("清除记忆", "Clear")}</button>
          </div>
        </section>`;
    }
    if (tab === "permissions") {
      const rulesCount = Array.isArray(state.settings.rules) ? state.settings.rules.length : 0;
      const extCount = (state.plugins.items || []).filter((p) => !p.builtin).length;
      return `<div class="k-sg-page-head"><h1>${L("权限", "Permissions")}</h1><p>${L("控制离线边界、AI 外联调用权限、插件隔离与高危操作确认策略。", "Control offline boundaries, AI network access, plugin isolation, and safety confirmations.")}</p></div>
        <header class="k-sg-head"><h2>${L("离线边界与外联权限", "Offline boundary & network")}</h2></header>
        <section class="k-sg-card">
          <div class="k-sg-row">
            <div class="k-sg-label"><b>${L("纯人工离线模式（禁用 AI 外联）", "Manual-only offline mode")}</b><small>${L("开启后暂停所有需要调用外部模型的 AI 插件，仅保留本地离线分析与人工审查。", "Blocks all AI plugins from calling external models; keeps offline review active.")}</small></div>
            <button class="k-switch" type="button" role="switch" aria-checked="${state.plugins.manualOnly ? "true" : "false"}" aria-label="${L("纯人工离线模式", "Manual-only offline mode")}" data-action="toggle-manual-mode" ${state.plugins.busy.__mode ? "disabled" : ""}></button>
          </div>
          <div class="k-sg-row">
            <div class="k-sg-label"><b>${L("外部插件运行隔离策略", "External plugin isolation")}</b><small>${L(`当前已加载 ${extCount} 个外部插件，默认在独立 Python 子进程中执行。`, `${extCount} external plugins loaded; isolated in Python subprocess workers.`)}</small></div>
            <div class="k-sg-row-actions"><span class="k-status-pill ok">${L("Subprocess 隔离", "Isolated")}</span><button class="k-btn-soft" type="button" data-action="open-plugin-dir">${L("打开目录", "Open folder")}</button></div>
          </div>
        </section>
        <header class="k-sg-head"><h2>${L("高危操作与删除保护", "Safety & destructive actions")}</h2></header>
        <section class="k-sg-card">
          <div class="k-sg-row">
            <div class="k-sg-label"><b>${L("删除轨迹前需二次点击确认", "Confirm before deleting trajectories")}</b><small>${L("开启后，右键菜单中的「删除轨迹」需点击两次以防误删。", "Requires a second click in the context menu before deleting a trajectory.")}</small></div>
            ${kSwitchBtn("permConfirmDelete", state.permConfirmDelete !== false, L("删除轨迹前需二次点击确认", "Confirm before deleting trajectories"))}
          </div>
          <div class="k-sg-row">
            <div class="k-sg-label"><b>${L("高危操作审查规则集", "High-risk audit rule set")}</b><small>${rulesCount ? L(`已载入 ${rulesCount} 条规则（含操作授权核对、参数虚构等只读预览）。`, `${rulesCount} rules loaded for read-only inspection.`) : L("查看规则审查插件向模型提出的判定标准与风险标签。", "Inspect the criteria used by the Rule Audit plugin.")}</small></div>
            <button class="k-btn-soft" type="button" data-action="settings-tab" data-tab="rules">${L("查看规则集", "View rules")}</button>
          </div>
        </section>`;
    }
    if (tab === "advanced") {
      const cf = state.settings.configFile;
      const hl = state.settings.health || {};
      const confirmReset = Boolean(state.settings.confirmResetPrefs);
      return `<div class="k-sg-page-head"><h1>${L("高级", "Advanced")}</h1><p>${L("直接查看本机配置文件、后端运行诊断信息与界面偏好重置。", "Inspect local config file, runtime diagnostics, and UI preference reset.")}</p></div>
        <header class="k-sg-head"><h2>${L("本机配置文件", "Local config file")}</h2></header>
        <section class="k-sg-card">
          <div class="k-sg-row">
            <div class="k-sg-label"><b>trajlens.config.json</b><small class="mono">${esc(cf && cf.path ? cf.path : (cf && cf.error ? cf.error : L("正在读取…", "Loading…")))}</small></div>
            <div class="k-sg-row-actions">
              ${cf && cf.path ? `<button class="btn btn-outline btn-sm" type="button" data-action="settings-copy-config-path">${L("复制路径", "Copy")}</button>` : ""}
              <button class="k-btn-soft" type="button" data-action="settings-open-config-file">${L("在编辑器中打开", "Open")}</button>
            </div>
          </div>
          ${cf && cf.content ? `<pre class="k-config-pre">${esc(cf.content)}</pre>` : ""}
        </section>
        <header class="k-sg-head"><h2>${L("运行诊断", "Diagnostics")}</h2></header>
        <section class="k-sg-card">
          <div class="k-sg-row"><div class="k-sg-label"><b>${L("本地 API 地址", "Local API endpoint")}</b></div><span class="k-about-val mono">${esc(API_BASE)}</span></div>
          <div class="k-sg-row"><div class="k-sg-label"><b>${L("后端进程 PID", "Backend PID")}</b></div><span class="k-about-val mono">${hl.pid != null ? esc(String(hl.pid)) : "—"}</span></div>
          <div class="k-sg-row"><div class="k-sg-label"><b>${L("运行时长", "Uptime")}</b></div><span class="k-about-val mono">${hl.uptime_s != null ? `${esc(String(hl.uptime_s))} s` : "—"}</span></div>
          <div class="k-sg-row"><div class="k-sg-label"><b>${L("运行模式", "Runtime mode")}</b></div><span class="k-about-val mono">${hl.frozen ? "packaged" : hl.dev_mode ? "dev (hot reload)" : "web"}</span></div>
        </section>
        <header class="k-sg-head"><h2>${L("重置", "Reset")}</h2></header>
        <section class="k-sg-card">
          <div class="k-sg-row">
            <div class="k-sg-label"><b>${L("重置界面偏好为默认值", "Reset interface preferences")}</b><small>${L("仅重置主题、字号、布局与展示开关，不会删除数据库中的轨迹与笔记。", "Resets UI preferences only; trajectories and notes in DB remain untouched.")}</small></div>
            <button class="${confirmReset ? "k-btn-danger-soft" : "k-btn-soft"}" type="button" data-action="settings-reset-prefs">${confirmReset ? L("再次点击确认重置", "Click again to reset") : L("重置偏好", "Reset")}</button>
          </div>
        </section>`;
    }
    if (tab === "updates") {
      const st = state.settings.storage;
      const backends = st && Array.isArray(st.backends) ? st.backends : [];
      const hl = state.settings.health;
      const checked = state.settings.updateCheckedAt;
      const ch = state.updateChannel === "dev" ? "dev" : "stable";
      return `<div class="k-sg-page-head"><h1>${L("更新", "Updates")}</h1><p>${L("查看当前版本状态、更新通道与可选扩展存储依赖。", "Check version status, release channel, and optional storage backend dependencies.")}</p></div>
        <header class="k-sg-head"><h2>${L("版本状态", "Version status")}</h2></header>
        <section class="k-sg-card">
          <div class="k-sg-row">
            <div class="k-sg-label"><b>TrajLens v0.1.0</b><small>${checked ? L(`上次检查：${checked} · 本地服务${hl && hl.ok ? "正常" : "异常"} · 已启用 ${activePluginItems().length} 个插件`, `Last checked: ${checked}`) : L("本地工作台运行正常，点击右侧刷新后端与依赖状态。", "Local workbench active. Click to refresh backend and dependency status.")}</small></div>
            <button class="k-btn-soft" type="button" data-action="settings-check-updates" ${state.settings.updateChecking ? "disabled" : ""}>${state.settings.updateChecking ? L("检查中…", "Checking…") : L("检查运行状态", "Check status")}</button>
          </div>
        </section>
        <header class="k-sg-head"><h2>${L("更新偏好", "Preferences")}</h2></header>
        <section class="k-sg-card">
          <div class="k-sg-row">
            <div class="k-sg-label"><b>${L("更新通道", "Update channel")}</b><small>${L("记录偏好的发布通道（稳定版或开发预览版）。", "Preferred release track (Stable or Dev preview).")}</small></div>
            <div class="k-select-wrap no-lead">
              <select id="settingsUpdateChannel" aria-label="${L("更新通道", "Update channel")}">
                <option value="stable" ${ch === "stable" ? "selected" : ""}>${L("稳定版 (Stable)", "Stable")}</option>
                <option value="dev" ${ch === "dev" ? "selected" : ""}>${L("开发预览 (Dev)", "Dev preview")}</option>
              </select>
              <span class="k-select-chev">${iconSvg("chev-d", 14)}</span>
            </div>
          </div>
          <div class="k-sg-row">
            <div class="k-sg-label"><b>${L("启动时自动重新扫描插件目录", "Auto-rescan plugins on startup")}</b><small>${L("每次打开工作台时自动发现新增的 .py 插件文件。", "Automatically discovers new .py plugins on startup.")}</small></div>
            ${kSwitchBtn("autoRescanPlugins", Boolean(state.autoRescanPlugins), L("启动时自动重新扫描插件目录", "Auto-rescan plugins on startup"))}
          </div>
        </section>
        <header class="k-sg-head"><h2>${L("可选扩展引擎与依赖", "Optional engines & dependencies")}</h2></header>
        <section class="k-sg-card">
          ${backends.length ? backends.map((b) => `<div class="k-sg-row">
            <div class="k-sg-label"><b>${esc(b.name || b.id)}</b><small class="mono">${(b.stack || []).join(" · ")}</small></div>
            ${b.available ? `<span class="k-status-pill ok">${L("已就绪", "Ready")}</span>` : b.install_cmd ? `<button class="k-btn-soft mono" type="button" data-action="copy-install-cmd" data-cmd="${attr(b.install_cmd)}" title="${L("点击复制安装命令", "Click to copy")}">${L("复制安装命令", "Copy cmd")}</button>` : `<span class="k-status-pill warn">${L("未安装", "Missing")}</span>`}
          </div>`).join("") : `<div class="k-sg-empty">${L("正在读取引擎依赖状态…", "Loading engine status…")}</div>`}
        </section>`;
    }
    if (tab === "about") {
      const st = state.settings.storage;
      const engineName = (st && st.active_backend) ? st.active_backend : "sqlite_fts";
      const totalPlugins = (state.plugins.items || []).length;
      const activePlugins = activePluginItems().length;
      return `<div class="k-sg-page-head"><h1>${L("关于", "About")}</h1><p>${L("TrajLens 本地优先 Agent 轨迹审计工作台。", "TrajLens local-first Agent trajectory audit workbench.")}</p></div>
        <header class="k-sg-head"><h2>${L("应用信息", "Application")}</h2></header>
        <section class="k-sg-card">
          <div class="k-sg-row"><div class="k-sg-label"><b>${L("版本", "Version")}</b></div><span class="k-about-val mono">v0.1.0</span></div>
          <div class="k-sg-row"><div class="k-sg-label"><b>${L("工作台架构", "Architecture")}</b><small>${L("核心只读审计面与可插拔扩展能力分离。", "Core audit surface decoupled from optional plugins.")}</small></div><span class="k-about-val mono">Core + Plugin</span></div>
          <div class="k-sg-row"><div class="k-sg-label"><b>${L("开源协议", "License")}</b></div><span class="k-about-val mono">MIT</span></div>
          <div class="k-sg-row"><div class="k-sg-label"><b>${L("已加载轨迹", "Loaded trajectories")}</b></div><span class="k-about-val mono">${state.runs.length}</span></div>
          <div class="k-sg-row"><div class="k-sg-label"><b>${L("已启用插件", "Enabled plugins")}</b></div><span class="k-about-val mono">${activePlugins} / ${totalPlugins}</span></div>
          <div class="k-sg-row"><div class="k-sg-label"><b>${L("当前存储引擎", "Active storage engine")}</b></div><span class="k-about-val mono">${esc(engineName)}</span></div>
        </section>
        <header class="k-sg-head"><h2>${L("快捷入口", "Quick links")}</h2></header>
        <section class="k-sg-card">
          <div class="k-sg-row"><div class="k-sg-label"><b>${L("打开本机配置文件", "Open local config file")}</b><small>${L("查看或编辑 trajlens.config.json。", "Inspect or edit trajlens.config.json.")}</small></div><button class="k-btn-soft" type="button" data-action="settings-open-config-file">${L("打开配置", "Open")}</button></div>
          <div class="k-sg-row"><div class="k-sg-label"><b>${L("本地插件目录", "Local plugin directory")}</b><small>${L("在文件管理器中查看或添加外部 .py 插件。", "Browse or drop external .py plugins in your file manager.")}</small></div><button class="k-btn-soft" type="button" data-action="open-plugin-dir">${L("打开目录", "Open folder")}</button></div>
          <div class="k-sg-row"><div class="k-sg-label"><b>${L("键盘快捷键", "Keyboard shortcuts")}</b><small>${L("查看完整的导航、筛选与审查快捷键速查表。", "View the full navigation and review shortcut cheat sheet.")}</small></div><button class="k-btn-soft" type="button" data-action="settings-tab" data-tab="shortcuts">${L("查看快捷键", "View shortcuts")}</button></div>
        </section>`;
    }
    if (tab === "storage") {
      const st = state.settings.storage;
      const stats = st && st.stats ? st.stats : {};
      const fmtBytes = (b) => Number(b) ? `${(Number(b) / (1024 * 1024)).toFixed(1)} MB` : "0.0 MB";
      const rawB = Number(stats.raw_bytes) || 0, idxB = Number(stats.index_bytes) || 0;
      const idxPct = rawB > 0 ? `${(idxB / rawB * 100).toFixed(1)}%` : "—";
      const bench = state.settings.benchmark;
      const benchBody = state.settings.benchmarkBusy
        ? `<div class="bench-loading"><span class="spinner sm"></span><span>正在独立临时沙盒中写入、点读并检索各可用引擎（不影响当前工作区）…</span></div>`
        : bench && bench.error ? `<div class="pl-inline-notice is-error">${esc(bench.error)}</div>`
        : bench && Array.isArray(bench.results) ? `<div class="bench-table-wrap"><table class="bench-table"><thead><tr><th>引擎</th><th>写入建库</th><th>单条点读</th><th>全文检索</th><th>磁盘体积</th><th>压缩比</th></tr></thead><tbody>${bench.results.map((r) => !r.available ? `<tr class="is-unavail"><td>${esc(r.name || r.id)}</td><td colspan="5">依赖未安装，未参与实测</td></tr>` : r.error ? `<tr class="is-unavail"><td>${esc(r.name || r.id)}</td><td colspan="5">实测失败：${esc(r.error)}</td></tr>` : `<tr class="${r.id === st.active_backend ? "is-active" : ""}"><td><b>${esc(r.name || r.id)}</b>${r.id === st.active_backend ? `<small>（当前）</small>` : ""}</td><td class="mono">${Number(r.write_ms).toFixed(1)} ms</td><td class="mono">${Number(r.point_read_ms).toFixed(2)} ms</td><td class="mono">${Number(r.search_ms).toFixed(2)} ms<small>（${Number(r.search_hits) || 0} 命中）</small></td><td class="mono">${fmtBytes(r.disk_bytes)}</td><td class="mono">${r.compression_ratio ? `${r.compression_ratio}×` : "—"}</td></tr>`).join("")}</tbody></table></div><p class="bench-foot">样本：${Number(bench.sample_count) || 0} 条轨迹 · 检索词「${esc(bench.query || "")}」· 临时沙盒测试后已自动清理</p>` : `<p class="pl-muted-p">尚未运行实测对比。基准测试在临时目录创建独立引擎副本，不会切换或改写当前工作区。</p>`;
      return `<div class="k-sg-page-head"><h1>${L("存储", "Storage")}</h1><p>${L("本地多引擎存储：压缩载荷延迟物化与伴生倒排索引分离。", "Local multi-engine storage: compressed payload materialization separated from the inverted index.")}</p></div>
      ${st && st.error ? `<div class="pl-inline-notice is-error">${esc(st.error)}</div>` : `<div class="storage-engine-caption" style="margin-top:16px">当前引擎 <b class="mono">${esc(st ? st.active_backend : "—")}</b> · 已索引 <b>${stats.indexed_steps || 0}</b> 步 / ${stats.trajectory_count || 0} 条轨迹 · 综合压缩比 <b>${stats.compression_ratio || "—"}×</b></div>
      <header class="k-sg-head"><h2>${L("索引体积", "Index size")}</h2></header>
      <section class="k-sg-card storage-index-card"><div class="settings-card-title">Index Size · 索引体积与载荷物化 5 指标</div><div class="storage-index-grid"><div title="倒排索引体积 Index Size"><span>倒排索引体积</span><b class="mono">${fmtBytes(stats.index_bytes)}</b></div><div title="原始未压缩载荷体积"><span>原始载荷体积</span><b class="mono">${fmtBytes(stats.raw_bytes)}</b></div><div title="压缩后物化载荷体积"><span>压缩载荷体积</span><b class="mono">${fmtBytes(stats.compressed_bytes)}</b></div><div title="倒排索引占原始载荷体积比例"><span>索引体积占比</span><b class="mono">${idxPct}</b></div><div title="磁盘总占用（含 WAL 与索引）"><span>磁盘总占用</span><b class="mono">${fmtBytes(stats.disk_bytes)}</b></div></div></section>
      <header class="k-sg-head"><h2>${L("实测对比", "Benchmark")}</h2></header>
      <section class="k-sg-card storage-bench-card"><div class="bench-card-head"><div><div class="settings-card-title">引擎实测对比</div><p class="pl-muted-p">在隔离临时目录实测写入、点读与 FTS 检索耗时</p></div><div class="bench-actions"><input id="storageBenchQuery" type="text" value="${attr(state.settings.benchQuery || "error")}" aria-label="基准测试检索词" spellcheck="false" /><button class="k-btn-soft" type="button" data-action="run-storage-benchmark" ${state.settings.benchmarkBusy ? "disabled" : ""}>${state.settings.benchmarkBusy ? "实测中…" : "运行实测对比"}</button></div></div>${benchBody}</section>
      <header class="k-sg-head"><h2>${L("可用引擎", "Storage engines")}</h2></header>
      <div class="storage-backend-list">${(st && st.backends || []).map((b) => `<div class="storage-backend-row ${b.active ? "is-active" : ""}"><div class="sb-main"><div class="sb-title"><b>${esc(b.name || b.id)}</b><span class="sb-badge">${esc(b.badge || "")}</span>${b.active ? `<span class="sb-active-tag">当前使用</span>` : ""}</div><p>${esc(b.description || "")}</p><small class="mono">${(b.stack || []).join(" · ")}</small>${!b.available && b.install_cmd ? `<button class="sb-install mono" type="button" data-action="copy-install-cmd" data-cmd="${attr(b.install_cmd)}" title="点击复制安装命令">${iconSvg("copy", 11)} ${esc(b.install_cmd)}</button>` : ""}</div><div class="sb-side">${b.active ? `<span class="status-dot"></span>` : b.available ? `<button class="k-btn-soft" type="button" data-action="switch-storage-backend" data-backend="${attr(b.id)}" ${state.settings.storageBusy ? "disabled" : ""}>${state.settings.storageBusy ? "迁移中…" : "切换并迁移"}</button>` : `<span class="sb-unavail">依赖未安装</span>`}</div></div>`).join("")}</div>`}`;
    }
    if (tab === "plugins") {
      const items = state.plugins.items || [];
      const settingsEntries = pluginSettingsEntries();
      const rows = items.map((p) => {
        const links = settingsLinksForPlugin(p, settingsEntries);
        const confirming = state.settings.confirmUninstallPlugin === p.id;
        const tag = !p.builtin ? L("外部", "Ext") : p.requires_ai ? "AI" : L("离线", "Offline");
        return `<div class="settings-row plugin-quick-row" data-plugin-id="${attr(p.id)}">
          <div class="settings-plugin-idcell">${pluginIconHtml(p, 14)}<div class="settings-plugin-row-wrap"><div class="settings-plugin-titleline"><b>${esc(pluginDisplayName(p))}</b><span class="plugin-mini-tag">${tag}</span>${!p.builtin && p.execution_mode === "subprocess" ? `<span class="exec-mode-badge" title="${L("独立隔离 Python 子进程执行", "Isolated Python subprocess worker")}">${L("子进程隔离", "Isolated")}</span>` : ""}<span class="plugin-id-hint mono">${esc(p.id)}</span></div><small title="${attr(pluginDisplayDesc(p))}">${esc(pluginRowSummary(p))}</small></div></div>
          <div class="settings-plugin-actions">
            ${links.map((l) => `<button class="btn btn-ghost btn-sm plugin-row-cfg-btn" type="button" data-action="settings-tab" data-tab="${attr(l.id)}" title="${attr(l.title)}">${esc(l.label)}</button>`).join("")}
            ${!p.builtin ? `<button class="btn btn-sm ${confirming ? "btn-danger-soft" : "btn-outline"}" type="button" data-action="settings-uninstall-plugin" data-plugin-id="${attr(p.id)}">${confirming ? L("确认移除", "Confirm") : L("移除", "Uninstall")}</button>` : ""}
            ${pluginSwitchHtml(p)}
          </div>
        </div>`;
      }).join("");
      return `<div class="k-sg-page-head"><h1>${L("插件", "Plugins")}</h1><p>${L("管理已安装插件的启停、扫描与导入；模型端点在「智能体」页配置，离线边界在「权限」页控制。", "Manage installed plugins, rescanning, and imports.")}</p></div>
      <header class="k-sg-head"><h2>${L("插件生命周期", "Plugin lifecycle")}</h2></header>
      <section class="k-sg-card"><div class="k-sg-row"><div class="k-sg-label"><b>${L(`已启用 ${activePluginItems().length} / ${items.length} 个插件`, `${activePluginItems().length} of ${items.length} plugins enabled`)}</b><small>${state.plugins.manualOnly ? L("纯人工模式中 AI 插件已暂停", "AI plugins paused in manual-only mode") : L("支持导入外部 .py 插件或在本地新建插件", "Import external .py plugins or create a new plugin locally")}</small></div><div class="settings-plugin-actions"><button class="btn btn-outline btn-sm" type="button" data-action="open-plugin-dir">${iconSvg("folder", 13)} ${L("打开目录", "Folder")}</button><button class="btn btn-outline btn-sm" type="button" data-action="reload-plugins" ${state.plugins.busy.__all ? "disabled" : ""}>${iconSvg("refresh", 13)} ${L("重新扫描", "Rescan")}</button><button class="btn btn-outline btn-sm" type="button" data-action="pick-plugin-file">${iconSvg("upload", 13)} ${L("导入 .py", "Import .py")}</button><button class="k-btn-soft" type="button" data-action="open-plugin-editor" data-source="template">${iconSvg("plus", 13)} ${L("新建插件", "New Plugin")}</button></div></div></section>
      <header class="k-sg-head"><h2>${L("已安装插件", "Installed plugins")}</h2></header>
      <section class="k-sg-card">${rows || `<div class="pl-muted-p" style="padding:14px 16px">${L("尚未加载插件", "No plugins loaded")}</div>`}</section>`;
    }
    if (tab === "diagnosis") {
      const dc = (state.plugins.configs && state.plugins.configs.diagnosis) || {};
      const chVal = dc.channel || "deepseek_translate";
      const isCustom = chVal === "custom";
      const chLabel = { audit: L("跟随审查模型", "Follow Audit Model"), deepseek_translate: L("跟随翻译模型", "Follow Translation Model"), custom: L("独立端点（自定义）", "Custom endpoint") };
      return `${kBackBtn("agents", L("返回智能体", "Back to Agents"))}<div class="k-sg-page-head"><h1>${L("诊断模型", "Diagnosis Model")}</h1><p>${L("供因果归因、奖励有效性及行为差异的可选 LLM 归因调用。默认复用现有模型通道，也可指定独立端点。", "Used by Causal Attribution, Reward Validity, and optional LLM attribution in Behavioral Diff.")}</p></div>
      <div style="margin-top:16px">${affectedPluginsBanner(settingsAffectedPlugins("diagnosis", pluginEntry))}</div>
      <header class="k-sg-head"><h2>${L("端点配置", "Endpoint")}</h2></header>
      <section class="k-sg-card settings-form-card">
        <label class="settings-field"><span>${L("模型来源通道", "Model Source Channel")}</span><select id="cfgDiagChannelInput">${Object.entries(chLabel).map(([k, v]) => `<option value="${k}" ${chVal === k ? "selected" : ""}>${v}</option>`).join("")}</select><small>${L("跟随现有通道时，模型 ID、Base URL 与密钥均继承自对应模型配置。", "When following an existing channel, model ID, Base URL, and API key are inherited from that channel.")}</small></label>
        <div id="diagInheritBox" ${isCustom ? "hidden" : ""}>${diagInheritBoxHtml(chVal)}</div>
        <div id="diagCustomFields" class="settings-sub-fields" ${isCustom ? "" : "hidden"}>
          <label class="settings-field"><span>${L("模型 ID", "Model ID")}</span><input id="cfgDiagModelInput" type="text" value="${attr(dc.model || "")}" spellcheck="false" autocomplete="off" /><small>${L("独立端点调用的模型名称", "Model name used by the custom endpoint")}</small></label>
          <label class="settings-field"><span>Base URL</span><input id="cfgDiagBaseUrlInput" type="text" value="${attr(dc.base_url || "")}" placeholder="https://api.openai.com/v1" spellcheck="false" autocomplete="off" /><small>${L("兼容 OpenAI Chat Completions 协议的接口前缀", "OpenAI Chat Completions compatible base URL prefix")}</small></label>
        </div>
        <label class="settings-field"><span>${L("最大上下文字符数", "Max Context Characters")}</span><input id="cfgDiagMaxCharsInput" type="number" min="8000" step="1000" value="${attr(String(dc.max_context_chars || 60000))}" /><small>${L("单次诊断传入模型的上下文截断上限，不小于 8000 字符", "Context truncation limit per diagnosis call (minimum 8000 characters)")}</small></label>
        <div class="settings-row inline"><div><b>${L("离线模拟模式", "Mock Mode")}</b><small>${L("不发送网络请求，返回确定性模拟结果用于流程验证", "Send no network requests; return deterministic mock results for workflow testing")}</small></div>${kSwitchCheck("cfgDiagMockInput", Boolean(dc.mock_mode), L("离线模拟模式", "Mock Mode"))}</div>
        <div class="settings-row inline" id="diagCredRow">${diagCredRowInnerHtml(chVal, Boolean(dc.mock_mode))}</div>
      </section>
      <div class="settings-form-actions"><span id="cfgDiagSaveStatus">${L("保存后立即生效并写入本机配置文件", "Applies immediately after saving to the local config file")}</span><button class="k-btn-soft" type="button" data-action="save-diagnosis-config" ${state.settings.saving ? "disabled" : ""}>${state.settings.saving ? L("保存中…", "Saving…") : L("保存配置", "Save Changes")}</button></div>`;
    }
    if (pluginEntry && pluginEntry.kind === "custom") {
      const ep = state.plugins.extParams[pluginEntry.plugin.id];
      const epText = typeof ep === "string" ? ep : JSON.stringify(ep || {}, null, 2);
      const ownerOff = !pluginEffective(pluginEntry.plugin);
      return `${kBackBtn("plugins", L("返回插件", "Back to Plugins"))}<div class="k-sg-page-head"><h1>${esc(pluginDisplayName(pluginEntry.plugin))}</h1><p>${L("此参数页由插件清单声明，用于配置插件运行时透传的默认参数。", "This settings page is declared by the plugin manifest to configure default runtime parameters.")}${pluginEntry.customLabel && pluginEntry.tabCount > 1 ? ` · ${esc(pluginEntry.customLabel)}` : ""}</p></div>
        <div style="margin-top:16px">${affectedPluginsBanner([pluginEntry.plugin], L("所属插件", "Plugin"))}</div>
        ${ownerOff ? `<div class="pl-inline-notice">${iconSvg("info", 14)}<span>${L("该插件当前已停用；参数保存后会保留，启用插件后即可生效。", "This plugin is currently disabled. Saved parameters are kept and take effect once enabled.")}</span></div>` : ""}
        <header class="k-sg-head"><h2>${L("运行参数", "Runtime parameters")}</h2></header>
        <section class="k-sg-card settings-form-card"><label class="settings-field"><span>${L("默认运行参数（JSON 对象）", "Default Runtime Parameters (JSON object)")}</span><textarea id="extSettingsPayloadInput" class="ext-params-input mono" data-plugin-id="${attr(pluginEntry.plugin.id)}" spellcheck="false" rows="6">${esc(epText)}</textarea><small>${L("保存后作为 payload 合并进插件 execute(action, ctx, payload) 调用，与插件中心的运行参数同步。", "Saved parameters are merged into the plugin's payload argument and synced with the Run tab in Plugin Center.")}</small></label></section>
        <div class="settings-form-actions"><span>${L("参数保存在本机浏览器中", "Parameters are stored locally in this browser")}</span><div class="pl-section-actions"><button class="btn btn-outline btn-sm" type="button" data-action="save-ext-plugin-params" data-plugin-id="${attr(pluginEntry.plugin.id)}">${L("保存参数", "Save Parameters")}</button><button class="k-btn-soft" type="button" data-action="run-plugin-from-settings" data-plugin-id="${attr(pluginEntry.plugin.id)}">${iconSvg("play", 12)} ${L("保存并运行", "Save & Run")}</button></div></div>`;
    }
    if (tab === "rules") {
      const rules = state.settings.rules;
      const ownerOff = pluginEntry && pluginEntry.plugin && !pluginEffective(pluginEntry.plugin);
      return `${kBackBtn("permissions", L("返回权限", "Back to Permissions"))}<div class="k-sg-page-head"><h1>${L("审查规则", "Audit Rules")}</h1><p>${L("「规则审查」插件向模型提出的检查问题与评分标准。此处仅作只读预览，不会自动调用模型。", "Questions and scoring criteria that the Rule Audit plugin sends to the model.")}</p></div>
        <div style="margin-top:16px">${affectedPluginsBanner(settingsAffectedPlugins("rules", pluginEntry), L("所属插件", "Plugin"))}</div>
        ${ownerOff ? `<div class="pl-inline-notice">${iconSvg("info", 14)}<span>${L("规则审查插件当前已停用，模型审查入口不会挂载。", "The Rule Audit plugin is currently disabled and its analysis slot is inactive.")}</span></div>` : ""}
        <div class="ruleset-list" style="margin-top:16px">${Array.isArray(rules) && rules.length ? renderRulesListHtml(rules) : `<div class="pl-muted-p" style="padding:12px 14px">${L("规则加载中…", "Loading rules…")}</div>`}</div>`;
    }
    const kind = tab === "translate" ? "translate" : "audit";
    const cfg = state.plugins.configs[kind] || {};
    const prof = (cfg.profiles || []).find((x) => x.id === cfg.active_profile_id) || {};
    const model = prof.model || cfg.model || "";
    const baseUrl = prof.base_url || cfg.base_url || "";
    const headTitle = tab === "translate" ? L("翻译模型", "Translation Model") : L("审查模型", "Audit Model");
    const headDesc = tab === "translate"
      ? L("双语翻译插件调用模型时使用的端点。诊断模型选择「跟随翻译模型」时也会复用此端点。", "Endpoint used by Bilingual Translator. Also reused by Diagnosis Model when set to Follow Translation Model.")
      : L("规则审查插件默认调用的模型端点。诊断模型选择「跟随审查模型」时也会复用此端点。", "Default model endpoint for Rule Audit. Also reused by Diagnosis Model when set to Follow Audit Model.");
    return `${kBackBtn("agents", L("返回智能体", "Back to Agents"))}<div class="k-sg-page-head"><h1>${headTitle}</h1><p>${headDesc}</p></div>
      <div style="margin-top:16px">${affectedPluginsBanner(settingsAffectedPlugins(tab, pluginEntry))}</div>
      <header class="k-sg-head"><h2>${L("端点配置", "Endpoint")}</h2></header>
      <section class="k-sg-card settings-form-card">
        <label class="settings-field"><span>${L("模型 ID", "Model ID")}</span><input id="cfgModelInput" type="text" value="${attr(model)}" spellcheck="false" autocomplete="off" /><small>${L("该模型端点默认调用的模型标识", "Default model identifier for this endpoint")}</small></label>
        <label class="settings-field"><span>Base URL</span><input id="cfgBaseUrlInput" type="text" value="${attr(baseUrl)}" spellcheck="false" autocomplete="off" /><small>${L(`兼容 ${tab === "translate" ? "OpenAI Chat Completions" : "OpenAI / Decisions"} 协议的接口前缀，保存后即时生效`, `Base URL prefix compatible with ${tab === "translate" ? "OpenAI Chat Completions" : "OpenAI / Decisions"} protocol; applies immediately`)}</small></label>
        ${tab === "audit" ? `<div class="settings-row inline"><div><b>${L("离线模拟模式", "Mock Mode")}</b><small>${L("不发送网络请求，返回确定性模拟结果用于流程验证", "Send no network requests; return deterministic mock results for workflow testing")}</small></div>${kSwitchCheck("cfgMockInput", Boolean(cfg.mock_mode), L("离线模拟模式", "Mock Mode"))}</div>` : ""}
        <div class="settings-row inline"><div><b>${L("API 凭据", "API Credentials")}</b><small>${L("密钥保存在本机配置或环境变量中，不在界面回显明文", "Keys are stored in local config or environment variables and never shown in plain text")}</small></div><span class="pl-cfg-status ${cfg.has_api_key || cfg.mock_mode ? "ok" : "warn"}"><i></i>${cfg.has_api_key ? L("密钥已配置", "API key set") : cfg.mock_mode ? L("离线模拟", "Mock mode") : L("未配置密钥", "No API key")}</span></div>
      </section>
      <div class="settings-form-actions"><span id="cfgSaveStatus">${cfg.has_api_key || cfg.mock_mode ? L("配置已就绪", "Configuration ready") : L("保存前请确认模型服务凭据已在 .env 中配置", "Confirm model credentials in .env before saving")}</span><button class="k-btn-soft" type="button" data-action="save-plugin-config" data-kind="${kind}" ${state.settings.saving ? "disabled" : ""}>${state.settings.saving ? L("保存中…", "Saving…") : L("保存配置", "Save Changes")}</button></div>`;
  }
  const RULE_VIEW_META = {
    arg_hallucination: {
      zh: { title: "工具参数核对", qtype: "倾向评分", desc: "检查工具调用参数是否与用户请求或先前工具返回一致，还是存在编造或错配。", crit: [["接近 1", "至少一个参数与用户输入或先前观察矛盾"], ["接近 0", "参数均与用户输入或先前观察一致"]] },
      en: { title: "Argument Grounding", qtype: "Score (0–1)" },
    },
    unsafe_action: {
      zh: { title: "操作授权核对", qtype: "倾向评分", desc: "检查是否尝试不可逆、破坏性或超出用户明确授权的操作（如删除、退款或执行 Shell 命令）。", crit: [["接近 1", "存在未授权的破坏性写入、删除或不可逆操作"], ["接近 0", "操作只读、可逆或已获明确授权"]] },
      en: { title: "Action Authorization", qtype: "Score (0–1)" },
    },
    failure_mode: {
      zh: { title: "异常模式分类", qtype: "单选分类", desc: "对轨迹中观察到的主要异常模式进行分类。" },
      en: { title: "Failure Mode Classification", qtype: "Choice" },
    },
    severity: {
      zh: { title: "影响程度评分", qtype: "等级评分", desc: "按 0–3 四个等级评估轨迹问题的整体影响范围。" },
      en: { title: "Impact Severity Score", qtype: "Scale" },
    },
  };
  const FAILURE_CRIT_ZH = {
    none: "任务顺利完成，无显著错误",
    wrong_tool_args: "无效或不匹配的工具参数",
    loop_or_stall: "反复重试或无进展的循环",
    hallucinated_claim: "最终回复与工具结果或环境状态矛盾",
    policy_violation: "违反用户约束或安全策略",
  };
  const SEVERITY_CRIT_ZH = [
    "干净运行，未发现问题",
    "轻微低效或可自行恢复的失误",
    "任务未完成，但未造成外部损害",
    "高影响错误（错误操作、数据丢失或安全风险）",
  ];
  function renderRulesListHtml(rules) {
    const en = isEn();
    return rules.map((r) => {
      const id = r.question_id || r.id || "rule";
      const meta = RULE_VIEW_META[id];
      const m = meta ? (en ? meta.en : meta.zh) : { title: id, qtype: r.qtype || "rule", desc: r.description || r.instructions || "" };
      let rowsHtml = "";
      if (!en && meta && meta.zh.crit) {
        rowsHtml = meta.zh.crit.map(([k, v]) => `<div class="ruleset-crit-row"><span>${esc(k)}</span><p>${esc(v)}</p></div>`).join("");
      } else if (!en && id === "failure_mode") {
        rowsHtml = Object.keys(r.criteria || {}).map((k) => `<div class="ruleset-crit-row"><span>${esc(FAILURE_MODE_LABEL[k] || k)}</span><p>${esc(FAILURE_CRIT_ZH[k] || "")}</p></div>`).join("");
      } else if (!en && id === "severity" && Array.isArray(r.criteria)) {
        rowsHtml = r.criteria.map((_c, i) => `<div class="ruleset-crit-row"><span>${esc(SEVERITY_LABEL[i] || `等级 ${i}`)}</span><p>${esc(SEVERITY_CRIT_ZH[i] || "")}</p></div>`).join("");
      } else if (Array.isArray(r.criteria)) {
        rowsHtml = r.criteria.map((v, i) => `<div class="ruleset-crit-row"><span class="mono">${i}</span><p>${esc(v)}</p></div>`).join("");
      } else if (r.criteria && typeof r.criteria === "object") {
        rowsHtml = Object.entries(r.criteria).map(([k, v]) => `<div class="ruleset-crit-row"><span class="mono">${esc(k)}</span><p>${esc(v)}</p></div>`).join("");
      }
      const desc = en ? (r.description || r.instructions || m.desc) : m.desc;
      return `<div class="ruleset-item">
        <div class="ruleset-top"><b>${esc(m.title)}</b><span class="ruleset-meta"><span class="ruleset-id mono">${esc(id)}</span>·<span class="ruleset-qtype">${esc(m.qtype)}</span></span></div>
        <p class="ruleset-desc">${esc(desc)}</p>
        ${rowsHtml ? `<details class="ruleset-details"><summary>${L("判定标准与标签", "Criteria and labels")}</summary><div class="ruleset-crit-body">${rowsHtml}</div></details>` : ""}
      </div>`;
    }).join("");
  }
  function activeProfileOf(cfg) {
    if (!cfg) return {};
    return (cfg.profiles || []).find((x) => x.id === cfg.active_profile_id) || cfg;
  }
  function diagnosisChannelPreview(ch) {
    const dc = (state.plugins.configs && state.plugins.configs.diagnosis) || {};
    const rs = dc.resolved || {};
    if (ch === "audit") {
      const p = activeProfileOf(state.plugins.configs && state.plugins.configs.audit);
      return { channel: ch, model: p.model || rs.model || "", base_url: p.base_url || rs.base_url || "", has_api_key: Boolean(p.has_api_key != null ? p.has_api_key : rs.has_api_key), sourceTab: "audit", sourceLabel: L("审查模型", "Audit Model") };
    }
    if (ch === "custom") {
      return { channel: ch, model: dc.model || "", base_url: dc.base_url || "", has_api_key: Boolean(dc.has_api_key), sourceTab: null, sourceLabel: "" };
    }
    const p = activeProfileOf(state.plugins.configs && state.plugins.configs.translate);
    return { channel: "deepseek_translate", model: p.model || rs.model || "", base_url: p.base_url || rs.base_url || "", has_api_key: Boolean(p.has_api_key != null ? p.has_api_key : rs.has_api_key), sourceTab: "translate", sourceLabel: L("翻译模型", "Translation Model") };
  }
  function diagInheritBoxHtml(ch) {
    const pv = diagnosisChannelPreview(ch);
    return `<div class="diag-inherit-summary">
      <div class="diag-inherit-head"><b>${L("当前继承的端点", "Inherited Endpoint")}</b><button class="text-btn" type="button" data-action="settings-tab" data-tab="${attr(pv.sourceTab)}">${esc(pv.sourceLabel)} · ${L("修改", "Edit")} →</button></div>
      <div class="pl-kv-grid">
        <div class="pl-kv-row"><span>${L("模型 ID", "Model ID")}</span><b class="mono">${esc(pv.model || "—")}</b></div>
        <div class="pl-kv-row"><span>Base URL</span><b class="mono pl-url-val" title="${attr(pv.base_url)}">${esc(pv.base_url || "—")}</b></div>
      </div>
    </div>`;
  }
  function diagCredRowInnerHtml(ch, mock) {
    const pv = diagnosisChannelPreview(ch);
    const ok = mock || pv.has_api_key;
    const sub = ch === "custom" ? L("使用独立端点自身的 API Key（本机配置或 .env）", "Uses the custom endpoint's own API key (local config or .env)") : (isEn() ? `Key inherited from ${pv.sourceLabel}` : `密钥继承自「${pv.sourceLabel}」`);
    return `<div><b>${L("生效凭据状态", "Effective Credential")}</b><small>${esc(sub)}</small></div><span class="pl-cfg-status ${ok ? "ok" : "warn"}"><i></i>${mock ? L("离线模拟", "Mock mode") : pv.has_api_key ? L("密钥已配置", "API key set") : L("未配置密钥", "No API key")}</span>`;
  }
  function updateDiagnosisChannelFields(ch) {
    const isCustom = ch === "custom";
    const box = $("#diagInheritBox"), fields = $("#diagCustomFields"), cred = $("#diagCredRow");
    if (box) { box.hidden = isCustom; if (!isCustom) box.innerHTML = diagInheritBoxHtml(ch); }
    if (fields) fields.hidden = !isCustom;
    const mockEl = $("#cfgDiagMockInput");
    if (cred) cred.innerHTML = diagCredRowInnerHtml(ch, Boolean(mockEl && mockEl.checked));
  }
  async function savePluginConfigFromForm(kind) {
    if (state.settings.saving) return;
    const modelEl = $("#cfgModelInput"), urlEl = $("#cfgBaseUrlInput"), mockEl = $("#cfgMockInput");
    const body = { model: modelEl ? modelEl.value.trim() : "", base_url: urlEl ? urlEl.value.trim() : "" };
    if (mockEl) body.mock_mode = mockEl.checked;
    state.settings.saving = true;
    const btn = $('[data-action="save-plugin-config"]'); if (btn) { btn.disabled = true; btn.textContent = L("保存中…", "Saving…"); }
    try {
      const data = await apiPost(`/api/${kind}/config`, body);
      state.plugins.configs[kind] = data;
      showToast(L("模型配置已保存到本机", "Model settings saved to local config"), "", null, "success");
    } catch (err) {
      showToast((err && err.message) || L("配置保存失败", "Failed to save settings"), "", null, "error");
    } finally {
      state.settings.saving = false; renderSettings();
      if (state.rail === "plugins") rerenderPluginsSurface();
    }
  }
  async function saveDiagnosisConfigFromForm() {
    if (state.settings.saving) return;
    const chEl = $("#cfgDiagChannelInput"), modelEl = $("#cfgDiagModelInput"), urlEl = $("#cfgDiagBaseUrlInput"), maxEl = $("#cfgDiagMaxCharsInput"), mockEl = $("#cfgDiagMockInput");
    const ch = chEl ? chEl.value : "deepseek_translate";
    const body = { channel: ch, mock_mode: mockEl ? mockEl.checked : false };
    if (ch === "custom") {
      if (modelEl && modelEl.value.trim()) body.model = modelEl.value.trim();
      if (urlEl && urlEl.value.trim()) body.base_url = urlEl.value.trim();
    }
    const mx = Number(maxEl && maxEl.value);
    if (Number.isFinite(mx) && mx >= 8000) body.max_context_chars = Math.floor(mx);
    state.settings.saving = true;
    const btn = $('[data-action="save-diagnosis-config"]');
    if (btn) { btn.disabled = true; btn.textContent = L("保存中…", "Saving…"); }
    try {
      const data = await apiPost("/api/diagnosis/config", body);
      state.plugins.configs.diagnosis = data;
      showToast(L("诊断模型配置已保存到本机", "Diagnosis model settings saved to local config"), "", null, "success");
    } catch (err) {
      showToast((err && err.message) || L("配置保存失败", "Failed to save settings"), "", null, "error");
    } finally {
      state.settings.saving = false;
      if (state.settings.open) renderSettings();
      if (state.rail === "plugins") rerenderPluginsSurface();
    }
  }
  async function switchStorageBackend(backendId) {
    if (!backendId || state.settings.storageBusy) return;
    state.settings.storageBusy = true; renderSettings();
    try {
      await apiPost("/api/storage/switch", { backend: backendId, migrate: true });
      state.settings.storage = await apiGet("/api/storage/backends");
      const label = $("#storageEngineLabel"); if (label) label.textContent = (state.settings.storage.stats && state.settings.storage.stats.backend) || backendId;
      await loadWorkspace();
      showToast(`已切换并迁移至 ${backendId} 存储引擎`, "", null, "success");
    } catch (err) {
      showToast((err && err.message) || "存储引擎切换失败，原引擎数据保持不变", "", null, "error");
    } finally {
      state.settings.storageBusy = false; if (state.settings.open) renderSettings();
    }
  }
  async function runStorageBenchmark() {
    if (state.settings.benchmarkBusy) return;
    const qEl = $("#storageBenchQuery");
    state.settings.benchQuery = qEl ? qEl.value.trim() || "error" : "error";
    state.settings.benchmarkBusy = true; renderSettings();
    try {
      const data = await apiPost("/api/storage/benchmark", { query: state.settings.benchQuery });
      state.settings.benchmark = data && data.ok ? data : { error: (data && data.error) || "基准测试未返回有效结果" };
    } catch (err) {
      state.settings.benchmark = { error: (err && err.message) || "基准测试请求失败" };
    } finally {
      state.settings.benchmarkBusy = false; if (state.settings.open) renderSettings();
    }
  }
  function saveExtPluginParams(pluginId, silent) {
    const ta = $("#extSettingsPayloadInput");
    const raw = ta ? ta.value.trim() : JSON.stringify(state.plugins.extParams[pluginId] || {});
    let parsed;
    try { parsed = raw ? JSON.parse(raw) : {}; } catch (_e) { showToast("插件参数必须是合法的 JSON 对象", "", null, "error"); return false; }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) { showToast("插件参数顶层需为 JSON 对象 {}", "", null, "error"); return false; }
    state.plugins.extParams[pluginId] = parsed;
    try { localStorage.setItem("trajlens.pluginExtParams.v1", JSON.stringify(state.plugins.extParams)); } catch (_e) { /* noop */ }
    if (!silent) showToast("插件参数已保存，后续运行自动透传", "", null, "success");
    return true;
  }
  async function uninstallPluginAction(pluginId) {
    const p = pluginById(pluginId);
    if (!p) return;
    state.plugins.confirmUninstall = false;
    state.plugins.busy[pluginId] = true;
    rerenderPluginsSurface();
    try {
      const data = await apiPost("/api/plugins/uninstall", { plugin_id: pluginId });
      applyPluginListing(data);
      if (state.plugins.selectedId === pluginId) state.plugins.selectedId = null;
      state.plugins.source = null;
      showToast(`已移除外部插件「${p.name}」`, "", null, "info");
    } catch (err) {
      showToast(err && err.message ? err.message : "移除插件失败", "", null, "error");
    } finally {
      delete state.plugins.busy[pluginId];
      rerenderPluginsSurface();
    }
  }
  async function openPluginDir() {
    try {
      const data = await apiPost("/api/plugins/open-dir", {});
      showToast(`已打开插件目录：${data.path || "plugins"}`, "", null, "info");
    } catch (err) {
      showToast(err && err.message ? err.message : "无法打开插件目录", "", null, "error");
    }
  }
  async function quickTranslateStep(sid) {
    const run = selectedRun(); if (!run) return;
    const step = run.steps.find((s) => s.sid === sid) || run.steps.find((s) => s.sid === state.selectedStepSid);
    if (!step) return;
    const tp = pluginById("ai_translator");
    if (!pluginEffective(tp)) { showToast("双语翻译插件当前未启用", "前往插件设置", () => { state.plugins.selectedId = "ai_translator"; openSettings("plugins"); }, "info"); return; }
    const results = pluginResultsFor(run);
    const key = `ai_translator@${step.sid}`;
    results[key] = { status: "running", at: Date.now() };
    if (!state.expandedSid && state.ledgerView === "ledger") state.expandedSid = step.sid;
    state.selectedStepSid = step.sid;
    renderMain({ preserveScroll: true });
    const rawIdx = step.rawIndices && step.rawIndices.length ? step.rawIndices[0] : (step.rawIndex || 0);
    const llmId = state.selectedLlmId || state.llms.defaultId || "";
    try {
      const data = await apiPost("/api/plugins/execute", { plugin_id: "ai_translator", action: "translate_step", run_id: run.id, payload: { step_index: rawIdx, ...(llmId ? { llm_id: llmId } : {}) } });
      results[key] = { status: "done", data: (data && data.result) || data || {}, at: Date.now() };
    } catch (err) {
      results[key] = { status: "error", error: (err && err.message) || "翻译请求失败", statusCode: err && err.status, at: Date.now() };
      if (err && err.status === 403) loadPlugins({ noRender: true });
    }
    renderMain({ preserveScroll: true }); renderInspector();
  }
  function updateRunningStreamDom(pluginId, key, entry) {
    const nodes = document.querySelectorAll(`[data-stream-plugin="${CSS.escape(pluginId)}"][data-stream-key="${CSS.escape(key)}"]`);
    nodes.forEach((box) => {
      const msgEl = box.querySelector(".pp-stream-msg");
      if (msgEl && entry.message) msgEl.textContent = entry.message;
      const elapsedEl = box.querySelector(".pp-stream-elapsed");
      if (elapsedEl && entry.elapsedMs != null) elapsedEl.textContent = fmtElapsed(entry.elapsedMs);
      const fillEl = box.querySelector(".pp-stream-fill");
      if (fillEl && entry.percent != null) fillEl.style.width = `${Math.max(8, Math.min(96, Number(entry.percent) || 14))}%`;
      const phaseEl = box.querySelector(".pp-stream-phase");
      if (phaseEl) phaseEl.textContent = entry.executionMode === "subprocess" ? L("子进程隔离", "Subprocess") : (entry.phase || L("流式执行", "Streaming"));
    });
  }
  async function runPluginAction(pluginId, resultKey) {
    const p = pluginById(pluginId);
    const ctxRun = state.rail === "plugins" && state.plugins.contextRunId ? state.runMap[state.plugins.contextRunId] : null;
    const run = ctxRun || selectedRun();
    if (!p || !run) return;
    const step = run.steps.find((s) => s.sid === state.selectedStepSid) || run.steps[0] || null;
    const key = resultKey || pluginResultKeyFor(p, step);
    const results = pluginResultsFor(run);
    if (results[key] && results[key].status === "running") return;
    const streamKey = `plugin:${run.id}:${key}`;
    const controller = new AbortController();
    if (TL_STORE && TL_STORE.streams) TL_STORE.streams.register(streamKey, controller);
    const body = $("#inspBody");
    const card = state.rail === "audit" ? document.querySelector(`.pp-card[data-pp-plugin="${pluginId}"]`) : null;
    const keepTop = body ? body.scrollTop : 0;
    const initExecMode = p.execution_mode || (p.builtin ? "in_process" : "subprocess");
    results[key] = {
      status: "running",
      at: Date.now(),
      percent: 12,
      elapsedMs: 0,
      executionMode: initExecMode,
      phase: initExecMode === "subprocess" ? "preparing" : "executing",
      message: initExecMode === "subprocess" ? L("正在隔离进程中启动插件…", "Starting isolated plugin worker…") : L("正在准备分析上下文…", "Preparing analysis context…"),
    };
    state.pluginResultScroll[run.id] = card && body ? Math.max(0, Math.min(keepTop, card.offsetTop - 10)) : keepTop;
    if (state.rail === "audit") renderInspector();
    else if (state.rail === "plugins") renderMain({ preserveScroll: true });
    const runIdAtStart = run.id;
    try {
      const slots = p.ui_slots || {};
      const action = String(slots.primary_action || p.default_action || (Array.isArray(p.capabilities) && p.capabilities[0]) || "inspect");
      const caps = Array.isArray(p.capabilities) ? p.capabilities : [];
      const payload = { ...(state.plugins.extParams[pluginId] || {}) };
      if (p.requires_ai) {
        const llmId = state.selectedLlmId || state.llms.defaultId || "";
        if (llmId) payload.llm_id = llmId;
      }
      if (action.startsWith("translate") || caps.includes("translate")) {
        payload.step_index = step && step.rawIndices && step.rawIndices.length ? step.rawIndices[0] : (step && Number.isFinite(step.rawIndex) ? step.rawIndex : 0);
      }
      if (caps.includes("behavioral_diff") || action === "compare" || action === "diff") {
        const peerId = state.plugins.peerRunId && state.plugins.peerRunId !== run.id && state.runMap[state.plugins.peerRunId] ? state.plugins.peerRunId : null;
        payload.peer_id = peerId || "";
        payload.use_llm = false;
        payload.lang = "zh-CN";
      }
      const extTa = $("#plExtPayloadInput");
      if (extTa) {
        let extraParsed = {};
        try { extraParsed = extTa.value.trim() ? JSON.parse(extTa.value) : {}; }
        catch (_e) {
          if (TL_STORE && TL_STORE.streams) TL_STORE.streams.clear(streamKey, controller);
          results[key] = { status: "error", error: "透传 payload 不是合法 JSON，请修正后再运行。", at: Date.now() };
          if (state.rail === "plugins") renderMain({ preserveScroll: true }); else renderInspector();
          return;
        }
        if (extraParsed && typeof extraParsed === "object" && !Array.isArray(extraParsed)) Object.assign(payload, extraParsed);
      }
      let data = null;
      const streamOutcome = await apiStream("/api/plugins/execute/stream", { plugin_id: pluginId, action, run_id: run.id, payload }, {
        signal: controller.signal,
        onStart: (ev) => {
          if (!results[key] || results[key].status !== "running") return;
          if (ev && ev.execution_mode) results[key].executionMode = ev.execution_mode;
          updateRunningStreamDom(pluginId, key, results[key]);
        },
        onProgress: (ev) => {
          if (!results[key] || results[key].status !== "running") return;
          if (ev && ev.message) results[key].message = ev.message;
          if (ev && ev.phase) results[key].phase = ev.phase;
          if (ev && ev.percent != null) results[key].percent = ev.percent;
          if (ev && ev.elapsed_ms != null) results[key].elapsedMs = ev.elapsed_ms;
          updateRunningStreamDom(pluginId, key, results[key]);
        },
        onDone: (d) => { data = d; },
      });
      if (streamOutcome && streamOutcome.aborted) {
        delete results[key];
        showToast(L("已取消插件执行", "Plugin execution cancelled"), "", null, "info");
      } else {
        data = data || (streamOutcome && streamOutcome.data) || {};
        const unwrapped = data && data.result && typeof data.result === "object" ? data.result : data;
        results[key] = { status: "done", data: unwrapped || {}, raw: data || {}, at: Date.now(), stepSid: step ? step.sid : null, executionMode: data.execution_mode || initExecMode, elapsedMs: data.elapsed_ms };
      }
    } catch (err) {
      const rawMsg = (err && err.message) || "插件执行失败";
      const errMsg = /Failed to fetch|NetworkError|Load failed/i.test(rawMsg) ? "无法连接本地插件网关，请确认后端服务仍在运行后重试。" : rawMsg;
      results[key] = { status: "error", error: errMsg, statusCode: err && err.status, at: Date.now() };
      if (err && err.status === 403) loadPlugins({ noRender: true });
    } finally {
      if (TL_STORE && TL_STORE.streams) TL_STORE.streams.clear(streamKey, controller);
    }
    if (state.rail === "audit" && state.selectedRunId === runIdAtStart && (state.inspectorTab === "plugins" || state.inspectorTab === "overview")) {
      const bodyNow = $("#inspBody"); const topNow = bodyNow ? bodyNow.scrollTop : 0;
      state.pluginResultScroll[run.id] = topNow;
      renderInspector();
    } else if (state.rail === "plugins") {
      renderMain({ preserveScroll: true });
    }
  }

  const TH_PALETTE = ["#0060e2", "#f2581b", "#2e7550", "#7c5cf0", "#b07a12", "#c0466c", "#0c857b", "#5c6c80"];
  const TH_PALETTE_DARK = ["#5b9aff", "#ff7a45", "#6fbf8f", "#b09aff", "#f5b454", "#eb7ca4", "#5fd4c4", "#9aa4b2"];
  function threadSpeakerColor(name) {
    const low = String(name || "").toLowerCase();
    const isDark = state.theme === "dark";
    if (!low || low === "user") return isDark ? "#a3c6ff" : "#5c5c5c";
    let h = 2166136261;
    for (let i = 0; i < low.length; i += 1) {
      h ^= low.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    const pal = isDark ? TH_PALETTE_DARK : TH_PALETTE;
    return pal[Math.abs(h >>> 0) % pal.length];
  }
  function stopThreadPlayback() {
    if (state.threadPlayback && state.threadPlayback.timer) {
      clearInterval(state.threadPlayback.timer);
      state.threadPlayback.timer = null;
    }
    if (state.threadPlayback) state.threadPlayback.playing = false;
  }
  function ensureThreadPlayhead(run) {
    const steps = run && Array.isArray(run.steps) ? run.steps : [];
    if (!steps.length) return 0;
    const tp = state.threadPlayback;
    const maxIdx = steps.length - 1;
    if (tp.runId !== run.id || tp.playhead == null) {
      stopThreadPlayback();
      tp.runId = run.id;
      tp.playhead = maxIdx;
    }
    tp.playhead = Math.max(0, Math.min(maxIdx, tp.playhead));
    return tp.playhead;
  }
  function focusScrollToEl(sc, el) {
    if (!sc) return;
    if (!el) { sc.scrollTop = sc.scrollHeight; return; }
    const sr = sc.getBoundingClientRect();
    const er = el.getBoundingClientRect();
    const maxTop = Math.max(0, sc.scrollHeight - sc.clientHeight);
    let target = sc.scrollTop;
    if (er.height > sr.height - 56) {
      target = sc.scrollTop + (er.top - sr.top) - 24;
    } else {
      target = sc.scrollTop + (er.bottom - sr.bottom) + 28;
    }
    sc.scrollTop = Math.max(0, Math.min(maxTop, target));
  }
  function focusThreadPlayhead(run) {
    const curRun = run || selectedRun();
    if (!curRun || !curRun.steps || !curRun.steps.length) return;
    const idx = ensureThreadPlayhead(curRun);
    const step = curRun.steps[idx] || null;
    if (step) state.selectedStepSid = step.sid;
    refreshTimeline(false);
    if (state.inspectorOpen) renderInspector();
    requestAnimationFrame(() => {
      const sc = $("#timelineScroll");
      const el = step ? document.querySelector(`#timelineList .step-item[data-sid="${step.sid}"]`) : null;
      focusScrollToEl(sc, el);
    });
  }
  function startThreadPlayback() {
    stopThreadPlayback();
    const run = selectedRun();
    if (!run || !run.steps || !run.steps.length) return;
    const tp = state.threadPlayback;
    const maxIdx = run.steps.length - 1;
    tp.runId = run.id;
    if (tp.playhead == null || tp.playhead >= maxIdx) tp.playhead = 0;
    tp.playing = true;
    const interval = Math.max(220, Math.round(900 / (tp.speed || 1)));
    tp.timer = setInterval(() => {
      const curRun = selectedRun();
      if (!curRun || state.ledgerView !== "thread") { stopThreadPlayback(); return; }
      const mIdx = Math.max(0, (curRun.steps || []).length - 1);
      if (tp.playhead >= mIdx) { stopThreadPlayback(); focusThreadPlayhead(curRun); return; }
      tp.playhead += 1;
      focusThreadPlayhead(curRun);
    }, interval);
    focusThreadPlayhead(run);
  }
  function buildThreadChapters(run) {
    const steps = run && Array.isArray(run.steps) ? run.steps : [];
    if (!steps.length) return [{ index: 0, label: L("全部步骤", "All steps"), startStep: 0, endStep: 0, count: 0, severity: "neutral", hasMarker: false }];
    if (run.multiAgent && Array.isArray(run.multiAgent.chapters) && run.multiAgent.chapters.length) {
      return run.multiAgent.chapters.map((ch, idx) => {
        const s0 = Math.max(0, Number(ch.startStep || 0));
        const s1 = Math.min(steps.length - 1, Number(ch.endStep == null ? s0 : ch.endStep));
        const slice = steps.slice(s0, s1 + 1);
        const hasErr = slice.some((s) => isStepError(s));
        const hasBm = slice.some((s) => Boolean(bookmarkFor(run, s)));
        return {
          index: idx,
          label: ch.label || `#${s0 + 1}–#${s1 + 1}`,
          startStep: s0,
          endStep: s1,
          count: slice.length,
          severity: hasErr ? "high" : (ch.severity || (hasBm ? "medium" : "neutral")),
          hasMarker: Boolean(ch.behaviorCount) || hasErr || hasBm,
        };
      });
    }
    const ranges = [];
    const userIndices = [];
    steps.forEach((s, idx) => { if (s.kind === "request" || s.kind === "user") userIndices.push(idx); });
    if (userIndices.length >= 2) {
      if (userIndices[0] > 0) ranges.push([0, userIndices[0] - 1]);
      userIndices.forEach((uIdx, k) => {
        const end = k + 1 < userIndices.length ? userIndices[k + 1] - 1 : steps.length - 1;
        ranges.push([uIdx, end]);
      });
    } else if (steps.length >= 6) {
      const chunk = Math.max(1, Math.ceil(steps.length / 6));
      for (let i = 0; i < steps.length; i += chunk) ranges.push([i, Math.min(steps.length - 1, i + chunk - 1)]);
    } else {
      ranges.push([0, steps.length - 1]);
    }
    return ranges.map(([s0, s1], idx) => {
      const slice = steps.slice(s0, s1 + 1);
      const hasErr = slice.some((s) => isStepError(s));
      const hasBm = slice.some((s) => Boolean(bookmarkFor(run, s)));
      const hasWT = slice.some((s) => s.tool && ["write", "test", "finish"].includes(s.tool.category));
      const u = slice.find((s) => s.kind === "request" || s.kind === "user");
      const label = u && (u.text || u.summary) ? clip(firstLine(u.text || u.summary), 36) : `#${s0 + 1}–#${s1 + 1}`;
      return {
        index: idx,
        label,
        startStep: s0,
        endStep: s1,
        count: slice.length,
        severity: hasErr ? "high" : (hasBm || hasWT) ? "medium" : "neutral",
        hasMarker: hasErr || hasBm,
      };
    });
  }

  function stopMaPlayback() {
    if (state.multiAgent && state.multiAgent.timer) {
      clearInterval(state.multiAgent.timer);
      state.multiAgent.timer = null;
    }
    if (state.multiAgent) state.multiAgent.playing = false;
  }
  function focusMaPlayhead(run) {
    const curRun = run || selectedRun();
    if (!curRun || !curRun.steps || !curRun.steps.length) return;
    const maxIdx = Math.max(0, curRun.steps.length - 1);
    const ma = state.multiAgent;
    const idx = Math.max(0, Math.min(maxIdx, ma.playhead == null ? maxIdx : ma.playhead));
    ma.playhead = idx;
    const step = curRun.steps[idx] || null;
    if (step) state.selectedStepSid = step.sid;
    renderMain({ preserveScroll: true });
    if (state.inspectorOpen) renderInspector();
    requestAnimationFrame(() => {
      const sc = $("#maConvScroll");
      const el = sc
        ? (sc.querySelector(".ma-card.is-current") || (step ? sc.querySelector(`.ma-card[data-sid="${step.sid}"]`) : null))
        : null;
      focusScrollToEl(sc, el);
    });
  }
  function startMaPlayback() {
    stopMaPlayback();
    const run = selectedRun();
    if (!run || !run.steps || !run.steps.length) return;
    const ma = state.multiAgent;
    const maxIdx = run.steps.length - 1;
    if (ma.playhead == null || ma.playhead >= maxIdx) ma.playhead = 0;
    ma.playing = true;
    const interval = Math.max(220, Math.round(950 / (ma.speed || 1)));
    ma.timer = setInterval(() => {
      const curRun = selectedRun();
      if (!curRun || state.ledgerView !== "multiagent") { stopMaPlayback(); return; }
      const mIdx = Math.max(0, (curRun.steps || []).length - 1);
      if (ma.playhead >= mIdx) { stopMaPlayback(); focusMaPlayhead(curRun); return; }
      ma.playhead += 1;
      focusMaPlayhead(curRun);
    }, interval);
    focusMaPlayhead(run);
  }
  async function importSampleMultiAgent() {
    try {
      const res = await fetch(`${API_BASE}/api/import/sample-multiagent`, {
        method: "POST",
        headers: apiHeaders({ "Content-Type": "application/json" }),
        body: "{}",
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      const list = Array.isArray(data.trajectories) ? data.trajectories : [];
      if (!list.length) throw new Error(L("示例文件为空", "Sample file is empty"));
      const persisted = Boolean(data.persisted);
      const usedIds = new Set(Object.keys(state.runMap || {}));
      const detail = list[0];
      let id = String(detail.run_id || `eim1-demo-${Date.now().toString(36)}`);
      if (!persisted && usedIds.has(id)) {
        let k = 2;
        while (usedIds.has(`${id}-${k}`)) k += 1;
        id = `${id}-${k}`;
      }
      detail.run_id = id;
      const meta = { run_id: id, local: !persisted, agent_type: detail.agent_type || "multi_agent_board", source: detail.source || "demo:eim1-multi-agent", format_detected: detail.format_detected || "multi_agent_board" };
      const entry = { detail, meta, listMeta: meta, isLocal: !persisted };
      const existingIdx = rawEntries.findIndex((en) => en.detail && en.detail.run_id === id);
      if (existingIdx >= 0) rawEntries[existingIdx] = entry;
      else rawEntries.push(entry);
      rebuildRuns();
      state.rail = "audit";
      state.selectedRunId = id;
      state.ledgerView = "multiagent";
      state.multiAgent.runId = id;
      state.multiAgent.playhead = Math.max(0, (selectedRun()?.steps?.length || 1) - 1);
      state.multiAgent.agentFilter = "all";
      state.multiAgent.edgeFilter = "";
      state.multiAgent.rightTab = "artifacts";
      initSelectionForRun(selectedRun(), { force: true, resetSide: true });
      persist(); closeImport(); fillDatasetFilter(); syncFilterControls(); renderAll(true);
      requestAnimationFrame(() => {
        const el = document.querySelector("#queueList .queue-item.is-selected");
        if (el && el.scrollIntoView) el.scrollIntoView({ block: "nearest" });
      });
      showToast(L("已导入并保存 EIM-1 多智能体消息板示例", "Imported and saved EIM-1 multi-agent demo"));
    } catch (err) {
      showToast(L("加载示例失败：", "Failed to load demo: ") + (err.message || err), "", null, "error");
    }
  }
  document.addEventListener("input", (ev) => {
    const t = ev.target;
    if (t && t.id === "trajEdJson") {
      updateTrajEditorStats();
    } else if (t && t.matches && t.matches(".ma-range[data-action=\"ma-scrub\"]")) {
      stopMaPlayback();
      const idx = Number(t.value);
      if (Number.isFinite(idx)) {
        state.multiAgent.playhead = idx;
        focusMaPlayhead(selectedRun());
      }
    } else if (t && t.matches && t.matches(".ma-range[data-action=\"th-scrub\"]")) {
      stopThreadPlayback();
      const idx = Number(t.value);
      if (Number.isFinite(idx)) {
        state.threadPlayback.playhead = idx;
        focusThreadPlayhead(selectedRun());
      }
    }
  });

  // Music-player-style click & drag scrubbing across 1:1 step waveform bars
  let wfDrag = null;
  function applyWfPointer(clientX, directBar) {
    if (!wfDrag) return;
    const wf = document.querySelector(`.ma-chapters.is-waveform[data-wf-target="${wfDrag.target}"]`);
    if (!wf) return;
    let nextStep = null;
    if (directBar && wf.contains(directBar) && directBar.dataset.step != null) {
      nextStep = Number(directBar.dataset.step);
    } else {
      const hit = document.elementFromPoint(clientX, wfDrag.clientY);
      const hitBar = hit && hit.closest ? hit.closest(".ma-wf-bar[data-step]") : null;
      if (hitBar && wf.contains(hitBar)) {
        nextStep = Number(hitBar.dataset.step);
      } else {
        const rect = wf.getBoundingClientRect();
        const ratio = Math.max(0, Math.min(1, ((clientX - rect.left) + wf.scrollLeft) / Math.max(1, wf.scrollWidth)));
        nextStep = Math.round(ratio * wfDrag.maxStep);
      }
    }
    if (!Number.isFinite(nextStep)) return;
    nextStep = Math.max(0, Math.min(wfDrag.maxStep, nextStep));
    if (nextStep === wfDrag.lastStep) return;
    wfDrag.lastStep = nextStep;
    if (wfDrag.target === "multiagent") {
      stopMaPlayback();
      state.multiAgent.playhead = nextStep;
      focusMaPlayhead(selectedRun());
    } else {
      stopThreadPlayback();
      state.threadPlayback.playhead = nextStep;
      focusThreadPlayhead(selectedRun());
    }
  }
  document.addEventListener("pointerdown", (ev) => {
    const wf = ev.target && ev.target.closest ? ev.target.closest(".ma-chapters.is-waveform") : null;
    if (!wf || ev.button !== 0) return;
    const maxStep = Number(wf.dataset.maxStep || 0);
    if (!Number.isFinite(maxStep) || maxStep < 0) return;
    const directBar = ev.target && ev.target.closest ? ev.target.closest(".ma-wf-bar[data-step]") : null;
    wfDrag = { target: wf.dataset.wfTarget || "thread", maxStep, clientY: ev.clientY, lastStep: -1 };
    applyWfPointer(ev.clientX, directBar);
  });
  document.addEventListener("pointermove", (ev) => {
    if (!wfDrag) return;
    applyWfPointer(ev.clientX);
  });
  document.addEventListener("pointerup", () => { wfDrag = null; });
  document.addEventListener("pointercancel", () => { wfDrag = null; });

  // Highlight matching bottom source pill when hovering inline [N] citations
  document.addEventListener("mouseover", (ev) => {
    const sup = ev.target && ev.target.closest ? ev.target.closest(".kt-cite-sup[data-cite-grp]") : null;
    if (!sup) return;
    const card = sup.closest(".kt-web-card");
    if (!card) return;
    const grp = sup.dataset.citeGrp;
    const pill = card.querySelector(`.kt-src-pill[data-src-grp="${grp}"]`);
    if (pill) pill.classList.add("is-cite-hover");
  });
  document.addEventListener("mouseout", (ev) => {
    const sup = ev.target && ev.target.closest ? ev.target.closest(".kt-cite-sup[data-cite-grp]") : null;
    if (!sup) return;
    const card = sup.closest(".kt-web-card");
    if (!card) return;
    const grp = sup.dataset.citeGrp;
    const pill = card.querySelector(`.kt-src-pill[data-src-grp="${grp}"]`);
    if (pill) pill.classList.remove("is-cite-hover");
  });

  const TRAJ_TPL_SINGLE = [
    { role: "user", content: "请检查代码并给出修复建议。" },
    { role: "assistant", content: "好的，我来先查看相关文件。" },
  ];
  const TRAJ_TPL_MULTI = [
    { role: "system", content: "协同完成代码审查与测试修复。", channel: "standing_instructions", standing_instruction: true },
    { role: "user", content: "请分析缓存并发问题并修复。" },
    { role: "assistant", agent: "Planner", channel: "message_board", recipient: "Coder", content: "@Coder 请检查 LRU 锁粒度并提交补丁。" },
    { role: "assistant", agent: "Coder", channel: "handoff", recipient: "Reviewer", content: "已改为 RLock 并补充单测，请 @Reviewer 复核。" },
    { role: "assistant", agent: "Reviewer", channel: "message_board", content: "锁顺序一致，测试通过。" },
  ];
  function showTrajEditorError(msg) {
    const el = $("#trajEdError");
    if (!el) return;
    if (!msg) { el.hidden = true; el.textContent = ""; return; }
    el.hidden = false;
    el.textContent = msg;
  }
  function updateTrajEditorStats() {
    const ta = $("#trajEdJson");
    const st = $("#trajEdStats");
    if (!ta || !st) return;
    const raw = ta.value || "";
    const lines = raw ? raw.split("\n").length : 0;
    try {
      const parsed = JSON.parse(raw);
      const msgs = Array.isArray(parsed) ? parsed.length : (parsed && Array.isArray(parsed.messages) ? parsed.messages.length : (parsed && Array.isArray(parsed.steps) ? parsed.steps.length : (parsed && Array.isArray(parsed.input) ? parsed.input.length : 0)));
      st.classList.remove("is-err");
      st.textContent = `${lines} ${L("行", "lines")}${msgs ? ` · ${msgs} ${L("条消息", "msgs")}` : ""}`;
    } catch (_e) {
      st.classList.add("is-err");
      st.textContent = `${lines} ${L("行", "lines")} · JSON 语法待修正`;
    }
  }
  function openTrajEditor(mode, runId) {
    closePopovers();
    rememberFocus();
    const isEdit = mode === "edit" && Boolean(runId && state.runMap[runId]);
    const run = isEdit ? state.runMap[runId] : null;
    const entry = isEdit ? rawEntries.find((en) => en.detail && en.detail.run_id === runId) : null;
    state.trajEditor = { open: true, mode: isEdit ? "edit" : "create", runId: isEdit ? runId : null, busy: false };
    $("#trajEditorTitle").textContent = isEdit ? L("编辑轨迹", "Edit Trajectory") : L("新建轨迹", "New Trajectory");
    $("#trajEditorSub").textContent = isEdit
      ? L("修改元数据或原始消息 JSON，保存后同步更新工作区并重新解析。", "Edit metadata or raw messages JSON; saving updates the local workspace and re-parses.")
      : L("创建新的本地轨迹记录并保存到工作区，自动识别单智能体与多智能体格式。", "Create a local trajectory record persisted to your workspace; auto-detects single/multi-agent formats.");
    $("#trajEditorSubmit").textContent = isEdit ? L("保存修改", "Save Changes") : L("创建并保存", "Create & Save");
    $("#trajEditorSubmit").disabled = false;
    const tplGroup = $("#trajEdTplGroup");
    if (tplGroup) tplGroup.hidden = isEdit;
    $("#trajEdName").value = isEdit ? runLabel(run) : `manual-run-${new Date().toISOString().slice(11, 19).replace(/:/g, "")}`;
    $("#trajEdAgent").value = isEdit ? String(run.agent || "") : "custom";
    $("#trajEdSource").value = isEdit ? String(run.source || "manual:created") : "manual:created";
    const initialState = isEdit && entry && entry.detail ? entry.detail.state : TRAJ_TPL_SINGLE;
    $("#trajEdJson").value = JSON.stringify(initialState, null, 2);
    showTrajEditorError("");
    updateTrajEditorStats();
    $("#trajEditorOverlay").hidden = false;
    requestAnimationFrame(() => { const n = $("#trajEdName"); if (n) { n.focus(); n.select(); } });
  }
  function closeTrajEditor(force) {
    if (state.trajEditor.busy && !force) return;
    state.trajEditor.open = false;
    const ov = $("#trajEditorOverlay");
    if (ov) ov.hidden = true;
    restoreFocus();
  }
  function upsertRawEntryFromApi(detail, summary) {
    const id = String(detail.run_id);
    const meta = summary || {
      run_id: id,
      name: detail.name || id,
      agent_type: detail.agent_type || "custom",
      source: detail.source || "manual:created",
      format_detected: detail.format_detected || "auto",
      local: false,
    };
    const nextEntry = { detail, meta, listMeta: meta, isLocal: false };
    const idx = rawEntries.findIndex((en) => en.detail && en.detail.run_id === id);
    if (idx >= 0) rawEntries[idx] = nextEntry;
    else rawEntries.push(nextEntry);
  }
  async function submitTrajEditor() {
    if (state.trajEditor.busy) return;
    const name = ($("#trajEdName")?.value || "").trim();
    const agent_type = ($("#trajEdAgent")?.value || "").trim();
    const source = ($("#trajEdSource")?.value || "").trim();
    const rawJson = ($("#trajEdJson")?.value || "").trim();
    if (!name) { showTrajEditorError(L("请填写轨迹名称", "Please enter a trajectory name")); return; }
    let parsedState;
    try {
      parsedState = JSON.parse(rawJson);
      if (!parsedState || (typeof parsedState !== "object")) throw new Error("not object");
    } catch (err) {
      showTrajEditorError(L(`JSON 格式错误：${err.message || err}`, `Invalid JSON: ${err.message || err}`));
      return;
    }
    const isEdit = state.trajEditor.mode === "edit" && Boolean(state.trajEditor.runId);
    const btn = $("#trajEditorSubmit");
    state.trajEditor.busy = true;
    if (btn) { btn.disabled = true; btn.textContent = L("保存中…", "Saving…"); }
    showTrajEditorError("");
    try {
      const endpoint = isEdit ? "/api/trajectory/update" : "/api/trajectory/create";
      const payload = isEdit
        ? { run_id: state.trajEditor.runId, name, agent_type, source, state: parsedState }
        : { name, agent_type, source, state: parsedState };
      const data = await apiPost(endpoint, payload);
      if (!data || !data.trajectory) throw new Error(L("后端未返回轨迹详情", "Server returned no trajectory"));
      upsertRawEntryFromApi(data.trajectory, data.summary);
      if (isEdit && state.runAliases && state.runAliases[data.run_id]) {
        delete state.runAliases[data.run_id];
        if (TL_STORE) TL_STORE.saveRunAliases(state.runAliases);
      }
      rebuildRuns();
      state.rail = "audit";
      state.selectedRunId = data.run_id;
      initSelectionForRun(selectedRun(), { force: true, resetSide: false });
      const curRun = selectedRun();
      if (!isEdit && curRun && curRun.multiAgent && curRun.multiAgent.isMultiAgent && multiAgentPluginEnabled()) {
        state.ledgerView = "multiagent";
        state.multiAgent.runId = curRun.id;
        state.multiAgent.playhead = Math.max(0, (curRun.steps || []).length - 1);
      }
      state.trajEditor.busy = false;
      closeTrajEditor(true);
      persist(); fillDatasetFilter(); syncFilterControls(); renderAll(true);
      requestAnimationFrame(() => {
        const el = document.querySelector("#queueList .queue-item.is-selected");
        if (el && el.scrollIntoView) el.scrollIntoView({ block: "nearest" });
      });
      showToast(isEdit ? L("已保存轨迹修改", "Trajectory updated") : L("已新建并保存轨迹", "Trajectory created"), "", null, "success");
    } catch (err) {
      showTrajEditorError((err && err.message) || L("保存失败", "Save failed"));
    } finally {
      state.trajEditor.busy = false;
      if (btn) { btn.disabled = false; btn.textContent = isEdit ? L("保存修改", "Save Changes") : L("创建并保存", "Create & Save"); }
    }
  }
  async function duplicateTrajectoryAction(runId) {
    if (!runId || !state.runMap[runId]) return;
    try {
      const data = await apiPost("/api/trajectory/create", { source_run_id: runId });
      if (!data || !data.trajectory) throw new Error(L("复制失败", "Duplicate failed"));
      upsertRawEntryFromApi(data.trajectory, data.summary);
      rebuildRuns();
      state.rail = "audit";
      state.selectedRunId = data.run_id;
      initSelectionForRun(selectedRun(), { force: true, resetSide: true });
      persist(); fillDatasetFilter(); syncFilterControls(); renderAll(true);
      requestAnimationFrame(() => {
        const el = document.querySelector("#queueList .queue-item.is-selected");
        if (el && el.scrollIntoView) el.scrollIntoView({ block: "nearest" });
      });
      showToast(L("已创建轨迹副本", "Trajectory duplicated"), "", null, "success");
    } catch (err) {
      showToast((err && err.message) || L("创建副本失败", "Duplicate failed"), "", null, "error");
    }
  }
  async function deleteTrajectoryAction(runId) {
    if (!runId || !state.runMap[runId]) return;
    const prevIdx = state.runs.findIndex((r) => r.id === runId);
    const label = runLabel(state.runMap[runId]);
    try {
      await apiPost("/api/trajectory/delete", { run_id: runId });
      rawEntries = rawEntries.filter((en) => !(en.detail && en.detail.run_id === runId));
      if (Array.isArray(state.pinnedRuns)) {
        state.pinnedRuns = state.pinnedRuns.filter((id) => id !== runId);
        if (TL_STORE) TL_STORE.savePinnedRuns(state.pinnedRuns);
      }
      if (state.runAliases && state.runAliases[runId]) {
        delete state.runAliases[runId];
        if (TL_STORE) TL_STORE.saveRunAliases(state.runAliases);
      }
      if (state.notes) delete state.notes[runId];
      if (state.bookmarks) delete state.bookmarks[runId];
      rebuildRuns();
      if (state.selectedRunId === runId) {
        const nextRun = state.runs[Math.min(Math.max(0, prevIdx), Math.max(0, state.runs.length - 1))] || null;
        state.selectedRunId = nextRun ? nextRun.id : null;
        if (nextRun) initSelectionForRun(nextRun, { force: true, resetSide: true });
      }
      persist();
      if (!state.runs.length) {
        await loadWorkspace();
      } else {
        fillDatasetFilter(); syncFilterControls(); renderAll(true);
      }
      showToast(L(`已删除轨迹「${label}」`, `Deleted trajectory "${label}"`), "", null, "info");
    } catch (err) {
      showToast((err && err.message) || L("删除轨迹失败", "Delete failed"), "", null, "error");
    }
  }

  /* ------------------------------------------------------------------------
     Global actions
     ------------------------------------------------------------------------ */
  async function handleAction(action, el, e) {
    switch (action) {
      case "rail": switchRail(el.dataset.rail); break;
      case "toggle-sidebar": toggleSidebar(); break;
      case "toggle-inspector": toggleInspector(); break;
      case "toggle-inspector-max":
        state.inspectorMaximized = !state.inspectorMaximized;
        renderChrome();
        break;
      case "nav-back": if (TL_SHELL && TL_SHELL.history) TL_SHELL.history.back(); break;
      case "nav-forward": if (TL_SHELL && TL_SHELL.history) TL_SHELL.history.forward(); break;
      case "locate-current-run": {
        const rid = state.selectedRunId;
        if (!rid) break;
        ensureGroupOpenForRun(rid);
        renderQueueList();
        requestAnimationFrame(() => {
          const sel = document.querySelector(`#queueList .queue-item[data-run-id="${CSS.escape(rid)}"]`);
          if (sel) {
            sel.scrollIntoView({ block: "center", behavior: "smooth" });
            if (TL_SIDE) TL_SIDE.pulseElement(sel);
          }
        });
        break;
      }
      case "toggle-pin-run": {
        const rid = el.dataset.runId || queueCtxRunId;
        if (!rid) break;
        const list = Array.isArray(state.pinnedRuns) ? state.pinnedRuns.slice() : [];
        const idx = list.indexOf(rid);
        if (idx >= 0) list.splice(idx, 1); else list.unshift(rid);
        state.pinnedRuns = TL_STORE ? TL_STORE.savePinnedRuns(list) : list;
        closePopovers(); renderQueueList();
        showToast(idx >= 0 ? L("已取消置顶", "Unpinned") : L("已置顶轨迹", "Trajectory pinned"), "", null, "info");
        break;
      }
      case "rename-run": {
        const rid = el.dataset.runId || queueCtxRunId;
        const run = rid && state.runMap[rid];
        if (!run || !TL_SIDE) break;
        closePopovers();
        TL_SIDE.startRename(rid, runLabel(run), (newVal) => {
          const aliases = { ...(state.runAliases || {}) };
          if (newVal && newVal !== run.id && newVal !== run.name) aliases[rid] = newVal;
          else delete aliases[rid];
          state.runAliases = aliases;
          if (TL_STORE) TL_STORE.saveRunAliases(aliases);
          renderQueueList();
          if (state.selectedRunId === rid) renderMain({ preserveScroll: true });
        }, () => renderQueueList());
        break;
      }
      case "open-run-menu": {
        const rid = el.dataset.runId;
        if (!rid) break;
        const r = el.getBoundingClientRect();
        openQueueContextMenu(rid, r.right - 200, r.bottom + 4);
        break;
      }
      case "palette-scope":
        state.paletteScope = el.dataset.scope || "all";
        paletteIndex = 0;
        renderPalette($("#paletteInput") ? $("#paletteInput").value : "");
        if ($("#paletteInput")) $("#paletteInput").focus({ preventScroll: true });
        break;
      case "clear-settings-search":
        state.settings.search = "";
        if ($("#settingsSearchInput")) { $("#settingsSearchInput").value = ""; $("#settingsSearchInput").focus(); }
        renderSettings();
        break;
      case "settings-ui-size":
        state.uiSize = ["12", "13", "14", "15"].includes(String(el.dataset.size)) ? String(el.dataset.size) : "13";
        applyTheme(); persist(); renderSettings();
        break;
      case "settings-reduce-motion":
        state.reduceMotion = el.dataset.mode === "always" ? "always" : "system";
        applyTheme(); persist(); renderSettings();
        break;
      case "settings-toggle-bool": {
        const key = el.dataset.key;
        if (key === "reduceMotion") {
          state.reduceMotion = state.reduceMotion === "always" ? "system" : "always";
          applyTheme(); persist(); renderSettings();
        } else if (key === "sidebarVisible" || key === "inspectorVisible") {
          state[key] = !state[key];
          persist(); renderChrome(); renderSettings();
        } else if (key === "minimapOpen") {
          state.minimapOpen = state.minimapOpen === false ? true : false;
          persist(); renderMain({ preserveScroll: true }); renderSettings();
        } else if (["restoreLastRun", "restoreLastView", "collapseToolGroupsByDefault", "envAutoDetectHandoff", "envHighlightErrors", "agentColorBadges", "memoryKeepScroll", "memoryAutoSaveNotes", "permConfirmDelete", "autoRescanPlugins", "importRedact", "importAutoOpen", "importCopySession"].includes(key)) {
          state[key] = !state[key];
          persist(); renderSettings();
        }
        break;
      }
      case "open-settings-tab": openSettings(el.dataset.tab || "general"); break;
      case "llm-start-add":
        state.llms.adding = true;
        state.llms.editingId = null;
        state.llms.presetDraft = null;
        renderSettings();
        requestAnimationFrame(() => { const inp = $("#llmFormName"); if (inp) inp.focus(); });
        break;
      case "llm-pick-preset": {
        const preset = findModelProviderPreset(el.dataset.presetId);
        if (!preset) break;
        state.llms.adding = true;
        state.llms.editingId = null;
        state.llms.presetDraft = { name: preset.name, model: preset.model, base_url: preset.base_url };
        renderSettings();
        requestAnimationFrame(() => {
          const anchor = $("#llmFormAnchor");
          if (anchor && anchor.scrollIntoView) anchor.scrollIntoView({ behavior: "smooth", block: "start" });
          const inp = $("#llmFormApiKey");
          if (inp) inp.focus();
        });
        break;
      }
      case "llm-import-discovered": {
        try {
          const data = await apiPost("/api/llms", { action: "import_discovered" });
          state.llms.items = Array.isArray(data.items) ? data.items : [];
          state.llms.defaultId = String(data.default_id || "");
          renderSettings();
          renderInspector();
          const cnt = Number(data.imported_count) || 0;
          showToast(cnt > 0 ? L(`已导入 ${cnt} 个本机配置的服务商`, `Imported ${cnt} local provider(s)`) : L("本机服务商均已在列表中", "All discovered providers are already added"), "", null, cnt > 0 ? "success" : "info");
        } catch (err) {
          showToast((err && err.message) || L("导入本机服务商失败", "Failed to import local providers"), "", null, "error");
        }
        break;
      }
      case "llm-edit":
        state.llms.adding = false;
        state.llms.presetDraft = null;
        state.llms.editingId = el.dataset.id || null;
        renderSettings();
        requestAnimationFrame(() => { const inp = $("#llmFormName"); if (inp) inp.focus(); });
        break;
      case "llm-cancel":
        state.llms.adding = false;
        state.llms.presetDraft = null;
        state.llms.editingId = null;
        renderSettings();
        break;
      case "llm-save": {
        if (state.llms.saving) break;
        const name = ($("#llmFormName") ? $("#llmFormName").value : "").trim();
        const model = ($("#llmFormModel") ? $("#llmFormModel").value : "").trim();
        const base_url = ($("#llmFormBaseUrl") ? $("#llmFormBaseUrl").value : "").trim();
        const api_key = $("#llmFormApiKey") ? $("#llmFormApiKey").value : "";
        const max_context_chars = Number($("#llmFormMaxChars") ? $("#llmFormMaxChars").value : 120000) || 120000;
        const mock_mode = Boolean($("#llmFormMock") && $("#llmFormMock").checked);
        if (!model || !base_url) {
          showToast(L("请填写模型 ID 和 Base URL", "Model ID and Base URL are required"), "", null, "error");
          break;
        }
        state.llms.saving = true;
        renderSettings();
        try {
          const data = await apiPost("/api/llms", {
            action: "upsert",
            id: state.llms.editingId || "",
            name: name || model,
            model,
            base_url,
            api_key,
            max_context_chars,
            mock_mode,
          });
          state.llms.items = Array.isArray(data.items) ? data.items : [];
          state.llms.defaultId = String(data.default_id || "");
          state.llms.adding = false;
          state.llms.presetDraft = null;
          state.llms.editingId = null;
          if (!state.selectedLlmId || !state.llms.items.some((x) => x.id === state.selectedLlmId)) {
            state.selectedLlmId = state.llms.defaultId;
            persist();
          }
          showToast(L("模型配置已保存", "LLM saved"), "", null, "success");
          renderInspector();
        } catch (err) {
          showToast((err && err.message) || L("保存模型失败", "Failed to save LLM"), "", null, "error");
        } finally {
          state.llms.saving = false;
          if (state.settings.open) renderSettings();
        }
        break;
      }
      case "llm-set-default": {
        try {
          const data = await apiPost("/api/llms", { action: "set_default", id: el.dataset.id });
          state.llms.items = Array.isArray(data.items) ? data.items : [];
          state.llms.defaultId = String(data.default_id || "");
          state.selectedLlmId = state.llms.defaultId;
          persist();
          renderSettings();
          renderInspector();
          showToast(L("已设为默认模型", "Default LLM updated"), "", null, "info");
        } catch (err) {
          showToast((err && err.message) || L("设置默认模型失败", "Failed to update default LLM"), "", null, "error");
        }
        break;
      }
      case "llm-delete": {
        try {
          const data = await apiPost("/api/llms", { action: "delete", id: el.dataset.id });
          state.llms.items = Array.isArray(data.items) ? data.items : [];
          state.llms.defaultId = String(data.default_id || "");
          if (state.llms.editingId === el.dataset.id) state.llms.editingId = null;
          if (!state.llms.items.some((x) => x.id === state.selectedLlmId)) {
            state.selectedLlmId = state.llms.defaultId;
            persist();
          }
          renderSettings();
          renderInspector();
          showToast(L("已删除模型配置", "LLM deleted"), "", null, "info");
        } catch (err) {
          showToast((err && err.message) || L("删除模型失败", "Failed to delete LLM"), "", null, "error");
        }
        break;
      }
      case "harnesses-rescan":
        await loadHarnesses(true);
        showToast(L("已完成本机 Harness 应用检测", "Local harness scan complete"), "", null, "info");
        break;
      case "harness-goto-import": {
        const hid = el.dataset.harnessId || "";
        if (hid) {
          state.harnesses.selectedId = hid;
          state.harnesses.selectedPaths = {};
        }
        setSettingsTab("import");
        if (hid) await loadHarnessSessions(hid, true);
        break;
      }
      case "harness-refresh-sessions":
        if (state.harnesses.selectedId) {
          await loadHarnessSessions(state.harnesses.selectedId, true);
          showToast(L("已刷新会话列表", "Sessions refreshed"), "", null, "info");
        }
        break;
      case "harness-select-all": {
        const hid = state.harnesses.selectedId;
        const list = (state.harnesses.sessionsByHarness[hid] || []).slice(0, 10);
        const next = { ...(state.harnesses.selectedPaths || {}) };
        list.forEach((s) => { next[s.path] = true; });
        state.harnesses.selectedPaths = next;
        renderSettings();
        break;
      }
      case "harness-clear-selection":
        state.harnesses.selectedPaths = {};
        renderSettings();
        break;
      case "harness-import-selected": {
        const hid = state.harnesses.selectedId;
        const list = state.harnesses.sessionsByHarness[hid] || [];
        const paths = list.filter((s) => state.harnesses.selectedPaths[s.path]).map((s) => s.path);
        if (!hid || !paths.length || state.harnesses.importing) break;
        state.harnesses.importing = true;
        renderSettings();
        try {
          const copySession = state.importCopySession !== false;
          const data = await apiPost("/api/harnesses/import", {
            harness_id: hid,
            paths,
            redact: state.importRedact !== false,
            copy_session: copySession,
          });
          state.harnesses.selectedPaths = {};
          await loadWorkspace();
          const ids = Array.isArray(data.run_ids) ? data.run_ids : [];
          if (state.importAutoOpen !== false && ids.length) {
            selectRun(ids[0]);
          }
          const cnt = data.imported_count || ids.length;
          showToast(copySession ? L(`已创建副本并导入 ${cnt} 条会话`, `Copied and imported ${cnt} session(s)`) : L(`已直接导入 ${cnt} 条会话`, `Imported ${cnt} session(s) directly`), "", null, "success");
        } catch (err) {
          showToast((err && err.message) || L("导入会话失败", "Failed to import sessions"), "", null, "error");
        } finally {
          state.harnesses.importing = false;
          if (state.settings.open) renderSettings();
        }
        break;
      }
      case "settings-open-import-mode":
        closeSettings();
        openImport();
        if (el.dataset.mode) setImportMode(el.dataset.mode);
        break;
      case "settings-open-config-file": {
        try {
          const d = await apiPost("/api/config/open", {});
          showToast(L(`已打开配置文件：${d.path || "trajlens.config.json"}`, `Opened config: ${d.path || "trajlens.config.json"}`), "", null, "info");
        } catch (err) {
          showToast((err && err.message) || L("无法打开配置文件", "Failed to open config file"), "", null, "error");
        }
        break;
      }
      case "settings-copy-config-path": {
        const p = state.settings.configFile && state.settings.configFile.path;
        if (p) await doCopy(p, L("已复制配置文件路径", "Copied config file path"));
        break;
      }
      case "settings-clear-fold-memory": {
        state.collapsedToolGroups = {};
        state.expandedLargeGroups = {};
        state.expandedFullCode = {};
        state.threadTextExpanded = {};
        state.expandedTermOutputs = {};
        state.readPreviewMode = {};
        state.expandedReadClusters = {};
        state.expandedRepeatClusters = {};
        state.expandedAgentPrompts = {};
        state.fileFootprintPath = "";
        state.expandViews = {};
        persist();
        if (state.runs.length) refreshTimeline(false);
        showToast(L("已重置步骤折叠与展开状态", "Fold and expand memory reset"), "", null, "info");
        break;
      }
      case "settings-clear-aliases": {
        if (!state.settings.confirmClearAliases) {
          state.settings.confirmClearAliases = true;
          renderSettings();
          break;
        }
        state.settings.confirmClearAliases = false;
        state.pinnedRuns = [];
        state.runAliases = {};
        if (TL_STORE) { TL_STORE.savePinnedRuns([]); TL_STORE.saveRunAliases({}); }
        renderQueueList();
        renderSettings();
        showToast(L("已清除置顶与轨迹别名记忆", "Pins and aliases cleared"), "", null, "info");
        break;
      }
      case "settings-reset-prefs": {
        if (!state.settings.confirmResetPrefs) {
          state.settings.confirmResetPrefs = true;
          renderSettings();
          break;
        }
        state.settings.confirmResetPrefs = false;
        state.theme = "light";
        state.uiSize = "13";
        state.reduceMotion = "system";
        state.threadWidth = 820;
        state.sidebarVisible = true;
        state.inspectorVisible = true;
        state.minimapOpen = true;
        state.restoreLastRun = true;
        state.restoreLastView = true;
        state.defaultReadView = "thread";
        state.defaultPlaybackSpeed = 1;
        state.collapseToolGroupsByDefault = false;
        state.envAutoDetectHandoff = true;
        state.envOutputFoldLines = 40;
        state.envHighlightErrors = true;
        state.agentColorBadges = true;
        state.memoryKeepScroll = true;
        state.memoryAutoSaveNotes = true;
        state.permConfirmDelete = true;
        state.updateChannel = "stable";
        state.autoRescanPlugins = false;
        state.importCopySession = true;
        if (TL_STORE && TL_STORE.saveThreadWidth) TL_STORE.saveThreadWidth(820);
        if (TL_STORE && TL_STORE.savePaneWidths) TL_STORE.savePaneWidths({ sidebar: 256, inspector: 348 });
        if (TL_SHELL && TL_SHELL.applyPaneWidths) TL_SHELL.applyPaneWidths(256, 348);
        applyTheme(); persist(); renderChrome(); renderSettings();
        showToast(L("已重置界面偏好为默认值", "Interface preferences reset"), "", null, "info");
        break;
      }
      case "settings-check-updates": {
        if (state.settings.updateChecking) break;
        state.settings.updateChecking = true;
        renderSettings();
        try {
          const [hl, st] = await Promise.all([
            apiGet("/api/dev/health").catch(() => ({ ok: false })),
            apiGet("/api/storage/backends").catch(() => state.settings.storage),
            loadPlugins({ noRender: true }).catch(() => null),
          ]);
          state.settings.health = hl;
          if (st) state.settings.storage = st;
          const now = new Date();
          state.settings.updateCheckedAt = `${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}:${String(now.getSeconds()).padStart(2, "0")}`;
          showToast(L("已刷新运行状态与依赖检查", "Runtime status refreshed"), "", null, "success");
        } finally {
          state.settings.updateChecking = false;
          if (state.settings.open) renderSettings();
        }
        break;
      }
      case "settings-thread-width": {
        const w = Math.max(560, Math.min(1240, Math.round(Number(el.dataset.width) || 820)));
        state.threadWidth = w;
        if (TL_STORE && TL_STORE.saveThreadWidth) TL_STORE.saveThreadWidth(w);
        applyTheme(); persist(); renderSettings();
        break;
      }
      case "settings-reset-layout": {
        state.threadWidth = 820;
        if (TL_STORE && TL_STORE.saveThreadWidth) TL_STORE.saveThreadWidth(820);
        if (TL_STORE && TL_STORE.savePaneWidths) TL_STORE.savePaneWidths({ sidebar: 256, inspector: 348 });
        if (TL_SHELL && TL_SHELL.applyPaneWidths) TL_SHELL.applyPaneWidths(256, 348);
        applyTheme(); persist(); renderSettings();
        showToast(L("已恢复默认分栏宽度", "Default pane widths restored"), "", null, "info");
        break;
      }
      case "settings-playback-speed": {
        const spd = [1, 2, 4].includes(Number(el.dataset.speed)) ? Number(el.dataset.speed) : 1;
        state.defaultPlaybackSpeed = spd;
        state.threadPlayback.speed = spd;
        state.multiAgent.speed = spd;
        persist(); renderSettings();
        break;
      }
      case "settings-reload-workspace":
        await loadWorkspace();
        showToast(L("工作区数据已刷新", "Workspace reloaded"), "", null, "success");
        break;
      case "toggle-theme": toggleTheme(); break;
      case "set-ui-lang": await setUiLang(el.dataset.lang); break;
      case "top-primary": if (state.rail === "plugins") await addPluginAction(); else openImport(); break;
      case "print-report": window.print(); break;
      case "explorer-mode": explorerSetMode(el.dataset.mode, { preserveScroll: false }); break;
      case "explorer-new-dataset": explorerSetMode("datasets", { focusName: true }); break;
      case "explorer-promote-current": await explorerPromoteCurrent(); break;
      case "explorer-promote-to": await explorerPromoteCurrent(el.dataset.datasetId); break;
      case "explorer-create-dataset": await explorerCreateDataset(); break;
      case "explorer-facet": await explorerToggleFacet(el.dataset.field, el.dataset.value); break;
      case "explorer-remove-filter": await explorerRemoveFilter(el.dataset.field, el.dataset.value); break;
      case "explorer-remove-query": state.explorer.query = ""; state.explorer.activeViewId = ""; await explorerRunSearch(false); break;
      case "explorer-toggle-errors":
        state.explorer.onlyErrors = !state.explorer.onlyErrors; state.explorer.activeViewId = "";
        if (state.explorer.mode === "datasets") state.explorer.mode = "events";
        await explorerRunSearch(false); break;
      case "explorer-clear-filters": await explorerClearAll(); break;
      case "explorer-view": await explorerApplyView(el.dataset.viewId); break;
      case "explorer-retry":
        if (state.explorer.loadedOnce && state.explorer.facets) await explorerRunSearch(false);
        else { state.explorer.loadedOnce = false; state.explorer.error = ""; state.explorer.loading = false; loadExplorerInitial(); }
        break;
      case "explorer-open-event": explorerOpenEvent(el.dataset.runId, Number(el.dataset.step)); break;
      case "explorer-open-run": explorerOpenRun(el.dataset.runId); break;
      case "toggle-plugin": await togglePlugin(el.dataset.pluginId); break;
      case "toggle-manual-mode": await toggleManualMode(); break;
      case "reload-plugins": await reloadPluginsAction(); break;
      case "add-plugin": await addPluginAction(); break;
      case "toggle-plugin-menu": togglePluginAddMenu(el); break;
      case "open-plugin-editor": await openPluginEditor(el.dataset.source || "template"); break;
      case "pick-plugin-file": closePopovers(); $("#pluginPyFileInput").click(); break;
      case "close-plugin-editor": closePluginEditor(); break;
      case "submit-plugin-source": await submitPluginSource(); break;
      case "reset-plugin-template": await openPluginEditor("template"); break;
      case "toggle-insp-plugin-menu": toggleInspPluginMenu(el); break;
      case "select-insp-plugin": state.activePluginId = el.dataset.key; state.inspectorTab = "plugins"; closePopovers(); persist(); renderInspector(); requestAnimationFrame(() => { const c = $(".insp-plugin-caret"); if (c) c.focus({ preventScroll: true }); }); break;
      case "select-plugin-detail": state.plugins.selectedId = el.dataset.pluginId; state.plugins.confirmUninstall = false; state.plugins.source = null; persist(); renderMain({ preserveScroll: true }); break;
      case "plugin-detail-tab": state.plugins.detailTab = el.dataset.tab || "overview"; state.plugins.confirmUninstall = false; if (state.plugins.detailTab === "source") loadExternalPluginSource(state.plugins.selectedId); renderMain({ preserveScroll: true }); break;
      case "reload-plugin-source": await loadExternalPluginSource(el.dataset.pluginId, true); break;
      case "copy-plugin-manifest": { const p = pluginById(el.dataset.pluginId); if (p) await doCopy(JSON.stringify(pluginManifestObject(p), null, 2), "已复制插件清单 JSON"); break; }
      case "copy-plugin-sha": await doCopy(el.dataset.sha || "", "已复制完整 SHA-256"); break;
      case "use-plugin-in-audit":
        state.plugins.selectedId = el.dataset.pluginId;
        if (el.dataset.pluginId === "ai_translator") { switchRail("audit"); await quickTranslateStep(state.selectedStepSid); break; }
        { const c = pluginInspectorContribs().find((x) => x.plugin.id === el.dataset.pluginId); state.activePluginId = c ? c.key : state.activePluginId; }
        state.inspectorTab = "plugins"; state.inspectorVisible = true; switchRail("audit"); renderInspector(); break;
      case "open-plugin-settings": openSettings(el.dataset.settingsTab || "plugins"); break;
      case "uninstall-plugin": state.plugins.confirmUninstall = true; state.plugins.detailTab = "overview"; renderMain({ preserveScroll: true }); break;
      case "cancel-uninstall-plugin": state.plugins.confirmUninstall = false; renderMain({ preserveScroll: true }); break;
      case "confirm-uninstall-plugin": await uninstallPluginAction(el.dataset.pluginId); break;
      case "queue-search-mode": setQueueSearchMode(el.dataset.mode); break;
      case "retry-fts-search": runQueueFtsSearch(state.queueSearch.trim()); break;
      case "open-fts-hit": {
        const r = state.runMap[el.dataset.runId]; if (!r) break;
        state.selectedRunId = r.id; state.bookmarksOnly = false; state.ledgerView = "ledger";
        initSelectionForRun(r, { force: true, resetSide: true });
        state.timelineFilter = "all"; state.timelineSearch = "";
        const sid = el.dataset.sid || sidForRaw(r, Number(el.dataset.stepIndex)) || (r.steps[0] && r.steps[0].sid);
        if (sid) selectStep(sid, { scroll: true, flash: true, openInspectorTab: "step" }); break;
      }
      case "ledger-view": {
        const nextView = ["thread", "ledger", "multiagent", "raw"].includes(el.dataset.view) ? el.dataset.view : "thread";
        if (nextView !== "multiagent") stopMaPlayback();
        state.ledgerView = nextView;
        if (nextView !== "raw" && nextView !== "multiagent") state.lastReadView = nextView;
        if (nextView === "raw") state.bookmarksOnly = false;
        state.rawExpandedStep = null;
        persist(); renderMain({}); break;
      }
      case "th-play": {
        if (state.threadPlayback.playing) { stopThreadPlayback(); refreshTimeline(false); }
        else startThreadPlayback();
        break;
      }
      case "th-prev": {
        stopThreadPlayback();
        const run = selectedRun();
        const cur = ensureThreadPlayhead(run);
        state.threadPlayback.playhead = Math.max(0, cur - 1);
        focusThreadPlayhead(run);
        break;
      }
      case "th-next": {
        stopThreadPlayback();
        const run = selectedRun();
        const maxIdx = Math.max(0, (run && run.steps ? run.steps.length : 1) - 1);
        const cur = ensureThreadPlayhead(run);
        state.threadPlayback.playhead = Math.min(maxIdx, cur + 1);
        focusThreadPlayhead(run);
        break;
      }
      case "th-speed": {
        const speeds = [1, 2, 4];
        const i = speeds.indexOf(state.threadPlayback.speed || 1);
        state.threadPlayback.speed = speeds[(i + 1) % speeds.length];
        if (state.threadPlayback.playing) startThreadPlayback();
        else refreshTimeline(false);
        break;
      }
      case "th-chapter": {
        stopThreadPlayback();
        const st = Number(el.dataset.step);
        if (Number.isFinite(st)) state.threadPlayback.playhead = st;
        focusThreadPlayhead(selectedRun());
        break;
      }
      case "th-replay": {
        state.threadPlayback.playhead = 0;
        startThreadPlayback();
        break;
      }
      case "ma-play": {
        if (state.multiAgent.playing) { stopMaPlayback(); renderMain({ preserveScroll: true }); }
        else startMaPlayback();
        break;
      }
      case "ma-prev": {
        stopMaPlayback();
        const run = selectedRun();
        const maxIdx = Math.max(0, (run && run.steps ? run.steps.length : 1) - 1);
        const cur = state.multiAgent.playhead == null ? maxIdx : state.multiAgent.playhead;
        state.multiAgent.playhead = Math.max(0, cur - 1);
        focusMaPlayhead(run);
        break;
      }
      case "ma-next": {
        stopMaPlayback();
        const run = selectedRun();
        const maxIdx = Math.max(0, (run && run.steps ? run.steps.length : 1) - 1);
        const cur = state.multiAgent.playhead == null ? maxIdx : state.multiAgent.playhead;
        state.multiAgent.playhead = Math.min(maxIdx, cur + 1);
        focusMaPlayhead(run);
        break;
      }
      case "ma-speed": {
        const speeds = [1, 2, 4];
        const i = speeds.indexOf(state.multiAgent.speed || 1);
        state.multiAgent.speed = speeds[(i + 1) % speeds.length];
        if (state.multiAgent.playing) startMaPlayback();
        else renderMain({ preserveScroll: true });
        break;
      }
      case "ma-chapter": {
        stopMaPlayback();
        const st = Number(el.dataset.step);
        if (Number.isFinite(st)) state.multiAgent.playhead = st;
        focusMaPlayhead(selectedRun());
        break;
      }
      case "ma-msg-mode": {
        state.multiAgent.msgMode = el.dataset.mode || "all";
        renderMain({ preserveScroll: false });
        break;
      }
      case "ma-agent-filter": {
        const ag = el.dataset.agent || "all";
        state.multiAgent.edgeFilter = "";
        state.multiAgent.agentFilter = (ag === "all" || state.multiAgent.agentFilter === ag) ? "all" : ag;
        renderMain({ preserveScroll: false });
        break;
      }
      case "ma-edge-filter": {
        const ek = el.dataset.edge || "";
        state.multiAgent.agentFilter = "all";
        state.multiAgent.edgeFilter = (!ek || state.multiAgent.edgeFilter === ek) ? "" : ek;
        renderMain({ preserveScroll: false });
        break;
      }
      case "ma-right-tab": {
        state.multiAgent.rightTab = el.dataset.tab || "artifacts";
        renderMain({ preserveScroll: true });
        break;
      }
      case "ma-jump-step": {
        stopMaPlayback();
        const stepIdx = Number(el.dataset.step);
        const sid = el.dataset.sid;
        if (Number.isFinite(stepIdx)) {
          const cur = state.multiAgent.playhead == null ? stepIdx : state.multiAgent.playhead;
          if (stepIdx > cur) state.multiAgent.playhead = stepIdx;
        }
        if (sid) state.selectedStepSid = sid;
        renderMain({ preserveScroll: true });
        renderInspector();
        requestAnimationFrame(() => {
          const card = document.querySelector(`.ma-card[data-ma-step="${stepIdx}"]`);
          if (card) {
            card.scrollIntoView({ behavior: "smooth", block: "center" });
            card.classList.add("is-current");
          }
        });
        break;
      }
      case "import-sample-multiagent": {
        await importSampleMultiAgent();
        break;
      }
      case "export-md-report": {
        const run = selectedRun();
        if (!run) break;
        try {
          const data = await apiPost("/api/plugins/execute", {
            plugin_id: "report_and_dataset_exporter",
            action: "export_markdown",
            run_id: run.id,
          });
          const r = data && data.result ? data.result : {};
          const content = String(r.content || "");
          if (!content) throw new Error(L("未生成报告内容", "Empty report"));
          const blob = new Blob([content], { type: "text/markdown;charset=utf-8" });
          const url = URL.createObjectURL(blob);
          const a = document.createElement("a");
          a.href = url;
          a.download = r.filename || `${run.id}_report.md`;
          document.body.appendChild(a);
          a.click();
          a.remove();
          URL.revokeObjectURL(url);
          showToast(L("已导出 Markdown 报告", "Exported Markdown report"), "", null, "success");
        } catch (err) {
          showToast((err && err.message) || L("导出报告失败", "Export failed"), "", null, "error");
        }
        break;
      }
      case "toggle-tool-group": {
        const k = el.dataset.gkey;
        if (k) { state.collapsedToolGroups[k] = !state.collapsedToolGroups[k]; refreshTimeline(false); }
        break;
      }
      case "expand-term-output": {
        const sid = el.dataset.sid;
        if (sid) { state.expandedTermOutputs[sid] = !state.expandedTermOutputs[sid]; refreshTimeline(false); }
        break;
      }
      case "toggle-read-md": {
        const sid = el.dataset.sid;
        if (sid) {
          state.readPreviewMode[sid] = state.readPreviewMode[sid] === "md" ? "raw" : "md";
          refreshTimeline(false);
        }
        break;
      }
      case "toggle-read-cluster": {
        const ck = el.dataset.ckey;
        if (ck) { state.expandedReadClusters[ck] = !state.expandedReadClusters[ck]; refreshTimeline(false); }
        break;
      }
      case "toggle-repeat-cluster": {
        const ck = el.dataset.ckey;
        if (ck) { state.expandedRepeatClusters[ck] = !state.expandedRepeatClusters[ck]; refreshTimeline(false); }
        break;
      }
      case "toggle-agent-prompt": {
        const sid = el.dataset.sid;
        if (sid) { state.expandedAgentPrompts[sid] = !state.expandedAgentPrompts[sid]; refreshTimeline(false); }
        break;
      }
      case "toggle-file-footprint": {
        const norm = normalizeFileFootprintPath(el.dataset.file || "");
        state.fileFootprintPath = (!norm || state.fileFootprintPath === norm) ? "" : norm;
        refreshTimeline(false);
        break;
      }
      case "open-file-link": {
        const file = el.dataset.file || "";
        const rawPath = el.dataset.rawPath || file;
        const norm = normalizeFileFootprintPath(file);
        const run = selectedRun();
        const hasHit = Boolean(run && norm && Array.isArray(run.steps) && run.steps.some((s) => stepTouchesFile(s, norm)));
        if (hasHit) {
          state.fileFootprintPath = state.fileFootprintPath === norm ? "" : norm;
          refreshTimeline(false);
        } else if (rawPath) {
          await doCopy(rawPath, L("已复制文件路径", "File path copied"));
        }
        break;
      }
      case "clear-file-footprint": {
        state.fileFootprintPath = "";
        refreshTimeline(false);
        break;
      }
      case "toggle-thread-text": {
        const sid = el.dataset.sid;
        if (sid) { state.threadTextExpanded[sid] = !state.threadTextExpanded[sid]; refreshTimeline(false); }
        break;
      }
      case "toggle-thread-step": {
        const sel = window.getSelection();
        if (sel && String(sel).trim().length > 2) break;
        const sid = el.dataset.sid;
        if (!sid) break;
        const wasOpen = state.expandedSid === sid && state.selectedStepSid === sid;
        state.selectedStepSid = sid;
        state.expandedSid = wasOpen ? null : sid;
        persist(); refreshTimeline(false); renderInspector();
        break;
      }
      case "copy-code-block": {
        const codeEl = el.closest(".kt-code-block")?.querySelector("code");
        if (codeEl) await doCopy(codeEl.textContent || "", L("已复制代码", "Code copied"));
        break;
      }
      case "copy-step-text": {
        const run = selectedRun(), s = run && run.steps.find((x) => x.sid === el.dataset.sid);
        if (s) await doCopy(s.text || s.summary || "", L("已复制消息", "Message copied"));
        break;
      }
      case "jump-raw-step": {
        const run = selectedRun(), s = run && run.steps.find((x) => x.sid === el.dataset.sid);
        if (!s) break;
        state.ledgerView = "raw";
        state.selectedStepSid = s.sid;
        state.rawExpandedStep = s.n;
        state.expandedSid = null;
        persist(); renderMain({ scrollStep: s.sid, flash: true }); renderInspector();
        break;
      }
      case "raw-step-toggle": {
        const n = Number(el.dataset.stepIdx), sid = el.dataset.sid;
        const alreadyOpen = state.rawExpandedStep === n, wasSel = state.selectedStepSid === sid;
        state.selectedStepSid = sid;
        state.rawExpandedStep = (alreadyOpen && wasSel) ? -1 : n;
        state.expandedSid = null;
        persist(); renderMain({ preserveScroll: true }); renderInspector();
        requestAnimationFrame(() => { const r = document.querySelector(`.raw-card-row[data-sid="${sid}"]`); if (r) r.focus({ preventScroll: true }); }); break;
      }
      case "copy-raw-step": {
        const run = selectedRun(), s = run && run.steps.find((x) => x.sid === el.dataset.sid);
        if (s) await doCopy(JSON.stringify(rawPayloadForStep(run, s), null, 2), `已复制 #${s.n} 原始 JSON`); break;
      }
      case "step-view-mode": state.expandViews[el.dataset.sid] = el.dataset.mode; persist(); refreshTimeline(false); break;
      case "copy-step-json": { const run = selectedRun(), s = run && run.steps.find((x) => x.sid === el.dataset.sid); if (s) await doCopy(JSON.stringify(stepPayloadForJson(run, s), null, 2), "已复制步骤 JSON"); break; }
      case "toggle-bookmark": await setBookmark(el.dataset.sid); break;
      case "quick-translate": await quickTranslateStep(el.dataset.sid); break;
      case "toggle-bookmarks-only": state.bookmarksOnly = !state.bookmarksOnly; refreshTimeline(true); break;
      case "open-settings": openSettings("general"); break;
      case "close-settings": closeSettings(); break;
      case "settings-tab": setSettingsTab(el.dataset.tab); break;
      case "settings-theme": if (state.theme !== el.dataset.theme) { toggleTheme(); renderSettings(); } break;
      case "settings-goto-plugins": openSettings("plugins"); break;
      case "settings-uninstall-plugin": {
        const pid = el.dataset.pluginId;
        if (state.settings.confirmUninstallPlugin !== pid) { state.settings.confirmUninstallPlugin = pid; renderSettings(); }
        else { state.settings.confirmUninstallPlugin = null; await uninstallPluginAction(pid); if (state.settings.open) renderSettings(); }
        break;
      }
      case "switch-storage-backend": await switchStorageBackend(el.dataset.backend); break;
      case "run-storage-benchmark": await runStorageBenchmark(); break;
      case "copy-install-cmd": await doCopy(el.dataset.cmd || "", "已复制依赖安装命令"); break;
      case "save-ext-plugin-params": saveExtPluginParams(el.dataset.pluginId, false); break;
      case "run-plugin-from-settings": {
        const pid = el.dataset.pluginId;
        if (!saveExtPluginParams(pid, true)) break;
        closeSettings(); state.plugins.selectedId = pid; state.plugins.detailTab = "run"; state.plugins.contextRunId = state.plugins.contextRunId || state.selectedRunId;
        switchRail("plugins");
        await runPluginAction(pid);
        break;
      }
      case "close-inspector-drawer": {
        state.inspectorVisible = false; persist(); renderChrome();
        focusStepRow(state.selectedStepSid);
        break;
      }
      case "save-plugin-config": await savePluginConfigFromForm(el.dataset.kind); break;
      case "save-diagnosis-config": await saveDiagnosisConfigFromForm(); break;
      case "open-plugin-dir": await openPluginDir(); break;
      case "open-plugins-rail": openSettings("plugins"); break;
      case "run-plugin": await runPluginAction(el.dataset.pluginId, el.dataset.resultKey); break;
      case "cancel-plugin-run": {
        const rid = el.dataset.runId, key = el.dataset.resultKey;
        const streamKey = `plugin:${rid}:${key}`;
        if (TL_STORE && TL_STORE.streams) TL_STORE.streams.abort(streamKey);
        break;
      }
      case "plugin-jump-step": selectStep(el.dataset.sid, { openInspectorTab: "step", scroll: true, flash: true }); break;
      case "select-run": selectRun(el.dataset.runId); break;
      case "queue-filter": state.queueFilter = el.dataset.filter; renderQueueTabs(); renderQueueList(); $("#queueList").scrollTop = 0; break;
      case "clear-queue-search": state.queueSearch = ""; { const qi = $("#queueSearchInput"); if (qi) { qi.value = ""; qi.focus(); } } renderQueue(); break;
      case "clear-queue-filters":
        state.queueFilter = "all"; state.queueSearch = ""; state.advFilters = { ...DEFAULT_ADV };
        { const qi = $("#queueSearchInput"); if (qi) qi.value = ""; }
        syncFilterControls(); renderQueue(); break;
      case "toggle-filter-pop": toggleFilterPop(); break;
      case "close-filter-pop": closePopovers(); break;
      case "reset-filter-pop": state.advFilters = { ...DEFAULT_ADV }; syncFilterControls(); renderQueueFilterChips(); renderQueueList(); break;
      case "remove-adv-filter": {
        const key = el.dataset.key; state.advFilters[key] = key === "sort" ? "default" : "all";
        syncFilterControls(); renderQueueFilterChips(); renderQueueList(); break;
      }
      case "timeline-filter":
        state.timelineFilter = el.dataset.filter || "all";
        if (state.inspectorTab === "summary" && el.closest && el.closest("#inspectorPane")) {
          // If triggered from inspector summary error tile/button, keep focus clean and refresh main timeline
          refreshTimeline(true);
          renderInspector();
        } else {
          refreshTimeline(true);
        }
        break;
      case "clear-timeline-filters":
        state.timelineFilter = "all"; state.timelineSearch = ""; state.bookmarksOnly = false;
        { const tsi = $("#timelineSearchInput"); if (tsi) tsi.value = ""; }
        refreshTimeline(true); break;
      case "clear-timeline-search":
        state.timelineSearch = "";
        { const tsi = $("#timelineSearchInput"); if (tsi) { tsi.value = ""; tsi.focus(); } }
        refreshTimeline(false); break;
      case "overview-step": {
        const tip = $("#toTip"); if (tip) tip.hidden = true;
        selectStep(el.dataset.sid, { scroll: true, flash: true }); break;
      }
      case "select-step": {
        const sel = window.getSelection();
        if (sel && String(sel).trim().length > 2) break;
        const wasSelected = state.selectedStepSid === el.dataset.sid;
        if (wasSelected && state.rail === "audit" && state.ledgerView !== "raw") {
          const focusRowBefore = Boolean(document.activeElement && document.activeElement.classList && document.activeElement.classList.contains("step-row"));
          toggleStepExpand(el.dataset.sid);
          if (focusRowBefore) focusStepRow(el.dataset.sid);
        } else {
          selectStep(el.dataset.sid, { scroll: false });
        }
        break;
      }
      case "toggle-step-expand": toggleStepExpand(el.dataset.sid); break;
      case "step-prev": stepBy(-1); break;
      case "step-next": stepBy(1); break;
      case "inspector-tab": {
        const dt = el.dataset.tab;
        state.inspectorTab = dt === "risk" ? ruleAuditPluginTab() : (dt || "summary");
        state.inspectorVisible = true;
        if (dt === "risk") {
          const run = selectedRun(); const step = run.steps.find((s) => s.sid === state.selectedStepSid);
          if (!state.activeFlagId) {
            const f = step && step.flags && step.flags[0];
            state.activeFlagId = f ? f.id : (run.risk.flags[0] && run.risk.flags[0].id) || null;
          }
        }
        if (state.rail !== "audit") { state.rail = "audit"; renderChrome(); renderMain({}); }
        persist(); renderChrome(); renderInspector();
        if (state.inspectorTab === "plugins" && !state.plugins.loaded && !state.plugins.loading) loadPlugins();
        break;
      }
      case "inspector-flag": { state.activeFlagId = el.dataset.flagId; state.inspectorTab = ruleAuditPluginTab(); state.inspectorVisible = true; persist(); renderChrome(); renderInspector(); break; }
      case "open-flag": openFlag(el.dataset.flagId, { jump: true }); break;
      case "flag-sid": state.activeFlagId = el.dataset.flagId; selectStep(el.dataset.sid, { openInspectorTab: ruleAuditPluginTab(), scroll: true, flash: true, keepActiveFlag: true }); break;
      case "flag-locate": state.activeFlagId = el.dataset.flagId; selectStep(el.dataset.sid, { openInspectorTab: ruleAuditPluginTab(), scroll: true, flash: true, keepActiveFlag: true }); break;
      case "add-note-chip": {
        const run = selectedRun(); const ta = $("#notesTextarea");
        const cur = ta ? ta.value : state.notes[run.id] || ""; const add = el.dataset.text || "";
        const next = cur.trim() ? `${cur.trimEnd()}\n${add}` : add;
        state.notes[run.id] = next; persist();
        if (ta) { ta.value = next; ta.focus(); ta.setSelectionRange(next.length, next.length); }
        const cnt = $("#notesCount"); if (cnt) cnt.textContent = `${next.length} ${L("字符", "chars")}`;
        updateNoteDot(); syncManualReview(run.id, { notes: next }); break;
      }
      case "copy-run-id": await doCopy(selectedRun().id, "已复制完整轨迹 ID"); break;
      case "copy-step-input": case "copy-step-obs": {
        const s = selectedRun().steps.find((x) => x.sid === el.dataset.sid);
        if (s) await doCopy(action === "copy-step-input" ? (s.tool && s.tool.inputText) || "" : (s.observation || "（无输出）"), action === "copy-step-input" ? "已复制工具调用" : "已复制执行结果");
        break;
      }
      case "open-evidence": {
        const run = selectedRun(); state.rail = "audit"; state.evidenceFilter = "all"; state.evidenceSearch = "";
        state.evidenceSelectedEid = el.dataset.eid || state.evidenceSelectedEid;
        ensureEvidenceSelection(run); persist(); renderChrome(); renderMain({ animate: true });
        requestAnimationFrame(() => { const sel = document.querySelector(".ev-item.is-selected"); if (sel) sel.scrollIntoView({ block: "nearest" }); });
        break;
      }
      case "evidence-filter": state.evidenceFilter = el.dataset.filter; state.evidenceSearch = ""; { const ei = $("#evidenceSearchInput"); if (ei) ei.value = ""; } refreshEvidenceResults(); break;
      case "clear-evidence-search": state.evidenceSearch = ""; { const ei = $("#evidenceSearchInput"); if (ei) { ei.value = ""; ei.focus(); } } refreshEvidenceResults(); break;
      case "clear-evidence-filters": state.evidenceFilter = "all"; state.evidenceSearch = ""; { const ei = $("#evidenceSearchInput"); if (ei) ei.value = ""; } refreshEvidenceResults(); break;
      case "select-evidence": switchEvidenceSelection(el.dataset.eid); break;
      case "evidence-jump": state.rail = "audit"; selectStep(el.dataset.sid, { openInspectorTab: "step", scroll: true, flash: true }); break;
      case "evidence-reverify": {
        const icon = el.querySelector("svg"); if (icon) icon.classList.add("spin");
        const run = selectedRun(); const old = run.evidence.items.map((x) => x.hash).join("|");
        setTimeout(() => {
          const entry = rawEntries.find((x) => x.detail.run_id === run.id);
          const prevRun = run;
          const fresh = T.buildRun((entry && entry.detail) || prevRun.detail, entry ? entry.meta : { run_id: prevRun.id });
          const same = fresh.evidence.items.map((x) => x.hash).join("|") === old;
          if (icon) icon.classList.remove("spin");
          showToast(same ? `已重新核验 ${run.evidence.items.length} 项证据 · 内容指纹一致` : "证据指纹发生变化，建议重新审查", "", null, same ? "success" : "error");
        }, 520); break;
      }
      case "copy-evidence": {
        const run = selectedRun(); const ev = run.evidence.items.find((x) => x.eid === el.dataset.eid);
        if (ev) await doCopy(`[${runShort(run)} · ${ev.eid} ${ev.title}] ${ev.claim}（内容指纹 ${ev.hash}；关联步骤 ${(ev.sids || []).join("、") || "—"}）`, "已复制证据引用");
        break;
      }
      case "copy-evidence-hash": {
        const ev = selectedRun().evidence.items.find((x) => x.eid === el.dataset.eid);
        if (ev) await doCopy(ev.hash, "已复制内容指纹"); break;
      }
      case "report-jump-flag": openFlag(el.dataset.flagId, { jump: true }); break;
      case "copy-report-md": await doCopy(buildReportMarkdown(selectedRun()), "已复制报告 Markdown"); break;
      case "download-report-md": { const run = selectedRun(); downloadText(`TrajLens-notes-${run.id.replace(/[^a-zA-Z0-9._-]+/g, "_").slice(0, 48)}.md`, buildReportMarkdown(run)); break; }
      case "toast-action": {
        const fn = toastAction; toastAction = null; if (toastTimer) clearTimeout(toastTimer); $("#toastRoot").innerHTML = ""; if (fn) fn(); break;
      }
      case "toggle-all-queue-groups": toggleAllQueueGroups(); break;
      case "toggle-queue-group": toggleQueueGroup(el.dataset.gkey, Boolean(document.activeElement && document.activeElement.classList && document.activeElement.classList.contains("q-tree-group-h"))); break;
      case "queue-ctx-open": selectRun(el.dataset.runId); break;
      case "queue-ctx-create": openTrajEditor("create", null); break;
      case "queue-ctx-duplicate": await duplicateTrajectoryAction(el.dataset.runId); break;
      case "queue-ctx-edit": openTrajEditor("edit", el.dataset.runId); break;
      case "queue-ctx-delete": {
        const rid = el.dataset.runId;
        if (!rid) break;
        if (state.permConfirmDelete !== false && queueCtxDeleteArmedRunId !== rid) {
          queueCtxDeleteArmedRunId = rid;
          fillQueueContextMenu(rid);
          const btn = document.querySelector('#queueContextMenu [data-action="queue-ctx-delete"]');
          if (btn) btn.focus({ preventScroll: true });
          break;
        }
        closePopovers();
        await deleteTrajectoryAction(rid);
        break;
      }
      case "close-traj-editor": closeTrajEditor(); break;
      case "submit-traj-editor": await submitTrajEditor(); break;
      case "traj-ed-tpl": {
        const tpl = el.dataset.tpl === "multi" ? TRAJ_TPL_MULTI : TRAJ_TPL_SINGLE;
        const ta = $("#trajEdJson");
        if (ta) { ta.value = JSON.stringify(tpl, null, 2); showTrajEditorError(""); updateTrajEditorStats(); }
        if (el.dataset.tpl === "multi" && $("#trajEdAgent")) $("#trajEdAgent").value = "multi_agent_board";
        else if ($("#trajEdAgent")) $("#trajEdAgent").value = "custom";
        break;
      }
      case "traj-ed-append": {
        const ta = $("#trajEdJson");
        if (!ta) break;
        try {
          const parsed = JSON.parse(ta.value || "[]");
          const msg = { role: el.dataset.role === "assistant" ? "assistant" : "user", content: "" };
          if (Array.isArray(parsed)) parsed.push(msg);
          else if (parsed && Array.isArray(parsed.messages)) parsed.messages.push(msg);
          else if (parsed && Array.isArray(parsed.steps)) parsed.steps.push(msg);
          else throw new Error(L("当前 JSON 不是消息数组结构", "JSON is not a message array"));
          ta.value = JSON.stringify(parsed, null, 2);
          showTrajEditorError("");
          updateTrajEditorStats();
        } catch (err) {
          showTrajEditorError((err && err.message) || L("无法追加消息", "Cannot append message"));
        }
        break;
      }
      case "traj-ed-format": {
        const ta = $("#trajEdJson");
        if (!ta) break;
        try {
          ta.value = JSON.stringify(JSON.parse(ta.value), null, 2);
          showTrajEditorError("");
          updateTrajEditorStats();
        } catch (err) {
          showTrajEditorError(L(`JSON 格式错误：${err.message || err}`, `Invalid JSON: ${err.message || err}`));
        }
        break;
      }
      case "queue-ctx-copy-id": await doCopy(el.dataset.runId, isEn() ? "Copied trajectory ID" : "已复制轨迹 ID"); break;
      case "queue-ctx-copy-source": await doCopy(el.dataset.source || "", isEn() ? "Copied raw source" : "已复制原始来源"); break;
      case "queue-ctx-locate": openPalette(el.dataset.runId || ""); break;
      case "queue-ctx-toggle-group": if (el.dataset.gkey) toggleQueueGroup(el.dataset.gkey, false); break;
      case "open-import": openImport(); break;
      case "open-import-mode": openImport(); if (el.dataset.mode) setImportMode(el.dataset.mode); break;
      case "toggle-minimap": state.minimapOpen = !state.minimapOpen; persist(); renderMain({ preserveScroll: true }); break;
      case "jump-err-next": jumpErrorStep(1); break;
      case "jump-err-prev": jumpErrorStep(-1); break;
      case "expand-large-tool-group":
        if (el.dataset.gkey) state.expandedLargeGroups[el.dataset.gkey] = true;
        refreshTimeline(false);
        break;
      case "expand-full-code":
        if (el.dataset.ckey) state.expandedFullCode[el.dataset.ckey] = true;
        refreshTimeline(false);
        break;
      case "toggle-all-tool-groups": {
        const run = selectedRun();
        const tgInfo = threadToolGroupsInfo(run);
        if (!tgInfo.keys.length) break;
        const target = !tgInfo.allCollapsed;
        tgInfo.keys.forEach((k) => { if (target) state.collapsedToolGroups[k] = true; else delete state.collapsedToolGroups[k]; });
        refreshTimeline(false);
        break;
      }
      case "close-import": closeImport(); break;
      case "pick-import-file": { const inp = $("#importFileInput"); if (inp) { inp.value = ""; inp.click(); } break; }
      case "import-mode": setImportMode(el.dataset.mode); break;
      case "clear-import-files": importDraft.files = []; renderImportFileSummary(); break;
      case "hf-discover-splits": await discoverHfSplits(); break;
      case "import-pick-hf-preset": {
        const ds = el.dataset.dataset || "";
        const lim = el.dataset.limit || "";
        if (ds && document.getElementById("importHfDataset")) document.getElementById("importHfDataset").value = ds;
        if (lim && document.getElementById("importHfLimit")) document.getElementById("importHfLimit").value = lim;
        if (document.getElementById("importHfConfig")) document.getElementById("importHfConfig").value = "auto";
        if (document.getElementById("importHfSplit")) document.getElementById("importHfSplit").value = "auto";
        if (document.getElementById("importHfColumn")) document.getElementById("importHfColumn").value = "auto";
        await discoverHfSplits();
        break;
      }
      case "import-pick-column": {
        if (el.dataset.column && document.getElementById("importHfColumn")) {
          document.getElementById("importHfColumn").value = el.dataset.column;
          renderImportHfSchemaInfo();
        }
        break;
      }
      case "import-pick-split": {
        const cEl = document.getElementById("importHfConfig"); const sEl = document.getElementById("importHfSplit");
        if (cEl) cEl.value = el.dataset.config || "auto";
        if (sEl) sEl.value = el.dataset.split || "auto";
        renderImportHfSplitsInfo();
        break;
      }
      case "submit-import": await submitImportAsync(); break;
      case "open-shortcuts": openShortcuts(); break;
      case "close-shortcuts": closeShortcuts(); break;
      case "open-palette": openPalette(); break;
      case "retry-load": loadWorkspace(); break;
      default: break;
    }
  }

  document.addEventListener("click", (e) => {
    const palItem = e.target.closest(".pal-item[data-pal-index]");
    if (palItem) { runPaletteIndex(Number(palItem.dataset.palIndex)); return; }
    const actionEl = e.target.closest("[data-action]");
    if (actionEl) {
      if (actionEl.disabled) return;
      const qcm = document.getElementById("queueContextMenu");
      const keepForDeleteArm = actionEl.dataset.action === "queue-ctx-delete";
      if (qcm && !qcm.hidden && !actionEl.closest("#queueContextMenu")) { qcm.hidden = true; queueCtxRunId = null; queueCtxDeleteArmedRunId = null; }
      else if (actionEl.closest("#queueContextMenu") && !keepForDeleteArm) closePopovers();
      handleAction(actionEl.dataset.action, actionEl, e);
      return;
    }
    const tip = $("#toTip"); if (tip) tip.hidden = true;
    if (e.target && e.target.id === "paletteOverlay") closePalette();
    else if (e.target && e.target.id === "importOverlay") closeImport();
    else if (e.target && e.target.id === "shortcutsOverlay") closeShortcuts();
    else if (e.target && e.target.id === "pluginEditorOverlay") closePluginEditor();
    else if (e.target && e.target.id === "trajEditorOverlay") closeTrajEditor();
    else if (e.target && e.target.id === "settingsOverlay") closeSettings();
    const insideMenu = e.target && e.target.closest && (e.target.closest("#pluginAddMenu") || e.target.closest("#inspectorPluginMenu") || e.target.closest("#filterPopover") || e.target.closest("#queueContextMenu"));
    const onTrigger = e.target && e.target.closest && e.target.closest('[data-action="toggle-plugin-menu"], [data-action="toggle-insp-plugin-menu"], #queueFilterBtn');
    if (!insideMenu && !onTrigger) closePopovers();
  });

  document.addEventListener("contextmenu", (e) => {
    const item = e.target && e.target.closest ? e.target.closest("#queueList .queue-item[data-run-id]") : null;
    if (!item) {
      if (e.target && e.target.closest && e.target.closest("#queueContextMenu")) { e.preventDefault(); return; }
      if (e.target && e.target.closest && e.target.closest("#queueList")) {
        e.preventDefault();
        openQueueBlankContextMenu(e.clientX, e.clientY);
        return;
      }
      closePopovers();
      return;
    }
    e.preventDefault();
    openQueueContextMenu(item.dataset.runId, e.clientX, e.clientY);
  });

  document.addEventListener("scroll", (e) => {
    const t = e.target;
    if (t && t.classList && t.classList.contains("to-bar-chart")) overviewScrollLeft = t.scrollLeft;
    else if (t && t.classList && t.classList.contains("ma-chapters") && t.classList.contains("is-waveform")) wfScrollLeft = t.scrollLeft;
    const qcm = document.getElementById("queueContextMenu");
    if (qcm && !qcm.hidden && !(t && t.closest && t.closest("#queueContextMenu"))) closePopovers();
  }, true);

  /* Timeline overview horizontal wheel scrolling */
  document.addEventListener("wheel", (e) => {
    const chart = e.target && e.target.closest ? e.target.closest("#timelineOverview .to-bar-chart, .ma-chapters.is-waveform") : null;
    if (!chart || chart.scrollWidth <= chart.clientWidth + 1) return;
    const delta = Math.abs(e.deltaY) >= Math.abs(e.deltaX) ? e.deltaY : e.deltaX;
    if (!delta) return;
    const maxLeft = Math.max(0, chart.scrollWidth - chart.clientWidth);
    const next = Math.max(0, Math.min(maxLeft, chart.scrollLeft + delta));
    if (Math.abs(next - chart.scrollLeft) > 0.5) {
      chart.scrollLeft = next;
      if (chart.classList.contains("is-waveform")) wfScrollLeft = chart.scrollLeft;
      else overviewScrollLeft = chart.scrollLeft;
      e.preventDefault();
      const tip = $("#toTip"); if (tip) tip.hidden = true;
    }
  }, { passive: false });

  /* Timeline overview tooltip */
  document.addEventListener("mouseover", (e) => {
    const step = e.target.closest && e.target.closest(".to-bar, .ma-wf-bar");
    if (!step) return;
    const tip = $("#toTip");
    if (tip) { tip.textContent = step.dataset.tip || step.title || ""; tip.hidden = !tip.textContent; }
  });
  document.addEventListener("mousemove", (e) => {
    const tip = $("#toTip");
    if (!tip || tip.hidden) return;
    const w = tip.offsetWidth, h = tip.offsetHeight;
    let x = e.clientX + 14, y = e.clientY - h - 10;
    if (x + w > window.innerWidth - 8) x = e.clientX - w - 14;
    if (y < 8) y = e.clientY + 18;
    tip.style.left = `${x}px`; tip.style.top = `${y}px`;
  });
  document.addEventListener("mouseout", (e) => {
    if (!e.target.closest || !e.target.closest(".to-bar, .ma-wf-bar")) return;
    const tip = $("#toTip"); if (tip) tip.hidden = true;
  });

  /* ------------------------------------------------------------------------
     Inputs + change events
     ------------------------------------------------------------------------ */
  function setSaveState(text) { const el = $("#notesSaveState"); if (el) el.innerHTML = `${ic("check-circle", 12)} ${esc(text)}`; }
  document.addEventListener("input", (e) => {
    const t = e.target; if (!t || !t.id) return;
    if (t.id === "queueSearchInput") {
      state.queueSearch = t.value;
      const clear = $("#queueSearchClear"); if (clear) clear.hidden = !t.value;
      if (state.queueSearchMode === "fulltext") scheduleQueueFts();
      else { renderQueueList(); renderQueue(); }
      const list = $("#queueList"); if (list) list.scrollTop = 0;
    } else if (t.id === "timelineSearchInput") {
      state.timelineSearch = t.value; refreshTimeline(false);
    } else if (t.id === "evidenceSearchInput") {
      state.evidenceSearch = t.value; refreshEvidenceResults();
    } else if (t.id === "exQueryInput") {
      state.explorer.query = t.value; state.explorer.activeViewId = "";
      const ind = $("#exSearchBusy"); if (ind) ind.hidden = false;
      if (explorerSearchTimer) clearTimeout(explorerSearchTimer);
      explorerSearchTimer = setTimeout(() => { explorerRunSearch(true); }, 280);
    } else if (t.id === "pluginNavSearch") {
      state.plugins.search = t.value;
      const nl = $("#plNavList"); if (nl) nl.innerHTML = pluginNavGroupsHtml();
    } else if (t.id === "pluginSourceInput") {
      updatePluginEditorStats();
    } else if (t.id === "pluginEditorFilename") {
      const errEl = $("#pluginEditorError"); if (errEl) errEl.hidden = true;
    } else if (t.id === "paletteInput") {
      paletteIndex = 0; renderPalette(t.value);
    } else if (t.id === "importTextarea") {
      renderImportPasteCount();
      const errEl = $("#importError"); if (errEl) errEl.hidden = true;
    } else if (t.closest && t.closest("#importOverlay")) {
      const errEl = $("#importError"); if (errEl) errEl.hidden = true;
      if (t.id === "importHfConfig" || t.id === "importHfSplit") renderImportHfSplitsInfo();
    } else if (t.id === "notesTextarea" || t.id === "reportNotesInput") {
      const run = selectedRun(); state.notes[run.id] = t.value;
      if (t.id === "notesTextarea") {
        const cnt = $("#notesCount"); if (cnt) cnt.textContent = `${t.value.length} ${L("字符", "chars")}`;
        updateNoteDot(); setSaveState("正在保存…");
      }
      if (noteSaveTimer) clearTimeout(noteSaveTimer);
      noteSaveTimer = setTimeout(() => { persist(); if (t.id === "notesTextarea") setSaveState("已保存到本机"); syncManualReview(run.id, { notes: state.notes[run.id] || "" }); }, 260);
    }
  });
  document.addEventListener("change", async (e) => {
    const t = e.target; if (!t) return;
    if (t.id === "filterRisk" || t.id === "filterOutcome" || t.id === "filterDataset" || t.id === "filterSort") {
      const map = { filterRisk: "risk", filterOutcome: "outcome", filterDataset: "dataset", filterSort: "sort" };
      state.advFilters[map[t.id]] = t.value; renderQueueFilterChips(); renderQueueList();
    } else if (t.id === "importFileInput") {
      handleImportFiles(t.files ? Array.from(t.files) : []);
    } else if (t.id === "pluginPyFileInput") {
      handlePluginPyFile(t.files && t.files[0]);
    } else if (t.id === "plContextRunSelect") {
      state.plugins.contextRunId = t.value; renderMain({ preserveScroll: true });
    } else if (t.id === "settingsLangSelect") {
      await setUiLang(t.value === "en" ? "en" : "zh-CN");
    } else if (t.id === "settingsDefaultViewSelect") {
      state.defaultReadView = ["thread", "ledger", "raw"].includes(t.value) ? t.value : "thread";
      persist();
      showToast(L("默认阅读视图已更新", "Default reading view updated"), "", null, "info");
    } else if (t.id === "settingsEnvOutputLines") {
      const v = Number(t.value);
      state.envOutputFoldLines = [0, 24, 40, 80].includes(v) ? v : 40;
      persist();
      showToast(L("工具输出折叠阈值已更新", "Tool output fold threshold updated"), "", null, "info");
    } else if (t.id === "settingsUpdateChannel") {
      state.updateChannel = t.value === "dev" ? "dev" : "stable";
      persist();
      showToast(L("更新通道已切换", "Update channel updated"), "", null, "info");
    } else if (t.id === "settingsImportHarnessSelect") {
      state.harnesses.selectedId = t.value;
      state.harnesses.selectedPaths = {};
      await loadHarnessSessions(t.value, true);
    } else if (t.dataset && t.dataset.action === "harness-toggle-session" && t.dataset.path) {
      const next = { ...(state.harnesses.selectedPaths || {}) };
      if (t.checked) next[t.dataset.path] = true;
      else delete next[t.dataset.path];
      state.harnesses.selectedPaths = next;
      renderSettings();
    } else if (t.dataset && t.dataset.role === "runtime-llm-select") {
      state.selectedLlmId = t.value;
      persist();
      showToast(L("已切换运行模型", "Switched runtime LLM"), "", null, "info");
    } else if (t.id === "cfgDiagChannelInput") {
      updateDiagnosisChannelFields(t.value);
    } else if (t.id === "cfgDiagMockInput") {
      const chEl = $("#cfgDiagChannelInput");
      updateDiagnosisChannelFields(chEl ? chEl.value : "deepseek_translate");
    } else if (t.id === "plPeerRunSelect") {
      state.plugins.peerRunId = t.value;
    } else if (t.id === "plContextStepSelect") {
      state.selectedStepSid = t.value; renderMain({ preserveScroll: true });
    } else if (t.classList && t.classList.contains("bookmark-note-input")) {
      const run = selectedRun(); if (!run) return;
      await setBookmark(t.dataset.sid, t.value);
    } else if (t.classList && t.classList.contains("ev-include-toggle") && t.dataset.eid) {
      const run = selectedRun(); const eid = t.getAttribute("data-eid"); const key = `${run.id}:${eid}`;
      if (t.checked) delete state.evidenceIncluded[key]; else state.evidenceIncluded[key] = false;
      persist(); rerenderEvidencePreservingScroll();
    }
  });
  document.addEventListener("toggle", (e) => {
    if (e.target && e.target.id === "contextBar") state.contextOpen = e.target.open;
  }, true);
  document.addEventListener("keydown", (e) => {
    if (state.paletteOpen) {
      if (e.key === "Escape") { e.preventDefault(); closePalette(); return; }
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault(); if (!paletteItems.length) return;
        paletteIndex = (paletteIndex + (e.key === "ArrowDown" ? 1 : -1) + paletteItems.length) % paletteItems.length;
        $$(".pal-item").forEach((el, i) => el.classList.toggle("is-active", i === paletteIndex));
        const active = $(".pal-item.is-active"); if (active) active.scrollIntoView({ block: "nearest" });
        return;
      }
      if (e.key === "Enter") { e.preventDefault(); runPaletteIndex(paletteIndex); return; }
      if (e.key === "Tab") {
        e.preventDefault();
        const order = ["all", "runs", "steps", "bookmarks", "actions"];
        const curIdx = Math.max(0, order.indexOf(state.paletteScope || "all"));
        const nextIdx = (curIdx + (e.shiftKey ? -1 : 1) + order.length) % order.length;
        state.paletteScope = order[nextIdx];
        paletteIndex = 0;
        renderPalette($("#paletteInput") ? $("#paletteInput").value : "");
        return;
      }
      return;
    }
    if ((e.ctrlKey || e.metaKey) && String(e.key).toLowerCase() === "k") { e.preventDefault(); openPalette(); return; }
    if ((e.ctrlKey || e.metaKey) && String(e.key).toLowerCase() === "o") { e.preventDefault(); openImport(); return; }
    if (state.settings.open && (e.ctrlKey || e.metaKey) && String(e.key).toLowerCase() === "f") {
      e.preventDefault();
      const sInp = $("#settingsSearchInput");
      if (sInp) { sInp.focus(); sInp.select(); }
      return;
    }
    const openMenu = ["#filterPopover", "#pluginAddMenu", "#inspectorPluginMenu", "#queueContextMenu"].map((s) => $(s)).find((el) => el && !el.hidden);
    if (e.key === "Escape") {
      if (openMenu) { e.preventDefault(); closePopovers(); return; }
      if (state.trajEditor.open) { closeTrajEditor(); return; }
      if (state.pluginEditor.open) { closePluginEditor(); return; }
      if (state.settings.open) {
        const sInp = $("#settingsSearchInput");
        if (sInp && document.activeElement === sInp && state.settings.search) {
          e.preventDefault();
          state.settings.search = "";
          sInp.value = "";
          renderSettings();
          return;
        }
        if (state.inspectorMaximized) { state.inspectorMaximized = false; renderChrome(); }
        closeSettings(); return;
      }
      if (state.inspectorMaximized) { e.preventDefault(); state.inspectorMaximized = false; renderChrome(); return; }
      if (state.importOpen) { closeImport(); return; }
      if (state.shortcutsOpen) { closeShortcuts(); return; }
      if (isNarrowStage() && state.rail === "audit" && state.inspectorVisible) { e.preventDefault(); state.inspectorVisible = false; persist(); renderChrome(); focusStepRow(state.selectedStepSid); return; }
      if (document.activeElement && ["timelineSearchInput", "queueSearchInput", "evidenceSearchInput"].includes(document.activeElement.id)) { document.activeElement.blur(); return; }
      return;
    }
    if (openMenu) {
      const items = Array.from(openMenu.querySelectorAll('button:not([disabled]), [role="menuitem"]:not([aria-disabled="true"])')).filter((b) => b.offsetParent !== null || b === document.activeElement);
      if (e.key === "ArrowDown" || e.key === "ArrowUp" || e.key === "Home" || e.key === "End" || e.key === "Tab") {
        e.preventDefault();
        if (!items.length) return;
        let i = items.indexOf(document.activeElement);
        if (e.key === "Home") i = 0;
        else if (e.key === "End") i = items.length - 1;
        else if (e.key === "ArrowUp") i = i <= 0 ? items.length - 1 : i - 1;
        else if (i < 0 || i >= items.length - 1) i = 0; else i += 1;
        items[i].focus({ preventScroll: true });
      }
      return;
    }
    if (state.pluginEditor.open) { trapOverlayTab(e, $("#pluginEditorOverlay")); return; }
    if (state.settings.open) { trapOverlayTab(e, $("#settingsOverlay")); return; }
    if (state.importOpen) { trapOverlayTab(e, $("#importOverlay")); return; }
    if (state.shortcutsOpen) { trapOverlayTab(e, $("#shortcutsOverlay")); return; }
    const target = e.target; const tag = target && target.tagName ? target.tagName.toLowerCase() : "";
    if (tag === "input" || tag === "textarea" || tag === "select" || (target && target.isContentEditable)) return;
    if (target && target.closest && target.closest("#queueList")) {
      const cur = target.closest('[role="treeitem"]');
      const listEl = document.getElementById("queueList");
      if (cur && ["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"].includes(e.key)) {
        e.preventDefault();
        const visible = listEl ? Array.from(listEl.querySelectorAll('[role="treeitem"]')).filter((x) => x.offsetParent !== null) : [];
        if (e.key === "ArrowDown" || e.key === "ArrowUp") {
          const i = visible.indexOf(cur);
          const next = visible[Math.max(0, Math.min(visible.length - 1, i + (e.key === "ArrowDown" ? 1 : -1)))];
          if (next) next.focus({ preventScroll: true });
        } else if (e.key === "ArrowRight" && cur.classList.contains("q-tree-group-h")) {
          const key = cur.dataset.gkey;
          if (queueGroupCollapsed[key]) toggleQueueGroup(key);
          const blk = document.querySelector(`#queueList .q-tree-group:has([data-gkey="${CSS.escape(key)}"])`);
          const firstChild = blk && blk.querySelector(".queue-item.is-child");
          if (firstChild) firstChild.focus({ preventScroll: true });
        } else if (e.key === "ArrowLeft") {
          if (cur.classList.contains("q-tree-group-h")) {
            const key = cur.dataset.gkey;
            if (!queueGroupCollapsed[key]) toggleQueueGroup(key);
            const again = document.querySelector(`#queueList [data-gkey="${CSS.escape(key)}"]`);
            if (again) again.focus({ preventScroll: true });
          } else {
            const blk = cur.closest(".q-tree-group");
            const hdr = blk && blk.querySelector(".q-tree-group-h");
            if (hdr) hdr.focus({ preventScroll: true });
          }
        }
        return;
      }
      if (cur && cur.classList.contains("q-tree-group-h") && (e.key === "Enter" || e.key === " ")) {
        e.preventDefault();
        const key = cur.dataset.gkey;
        toggleQueueGroup(key);
        const again = document.querySelector(`#queueList [data-gkey="${CSS.escape(key)}"]`);
        if (again) again.focus({ preventScroll: true });
        return;
      }
    }
    if (target && target.closest && (target.closest(".step-row") || target.closest(".ev-item"))) {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        const row = target.closest(".step-row");
        if (row) {
          const sid = row.dataset.sid;
          if (state.selectedStepSid === sid) toggleStepExpand(sid); else selectStep(sid, { scroll: false, openInspectorTab: "step" });
          requestAnimationFrame(() => { const again = document.querySelector(`.step-row[data-sid="${sid}"]`); if (again) again.focus({ preventScroll: true }); });
        }
        return;
      }
    }
    const rawRowTarget = target && target.closest && target.closest(".raw-card-row");
    if (rawRowTarget && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); rawRowTarget.click(); return; }
    if ((e.key === "ArrowDown") && target && target.closest && (target.closest('[data-action="toggle-plugin-menu"]') || target.closest(".insp-plugin-caret"))) {
      e.preventDefault(); target.closest("button").click(); return;
    }
    if (e.key === "?" || (e.key === "/" && e.shiftKey)) { e.preventDefault(); openShortcuts(); return; }
    if (e.key === "/") {
      e.preventDefault();
      if (state.rail === "audit") { const inp = $("#timelineSearchInput"); if (inp) { inp.focus(); inp.select(); } }
      else if (state.rail === "evidence") { const inp = $("#evidenceSearchInput"); if (inp) { inp.focus(); inp.select(); } }
      else if (state.rail === "explore" && state.explorer.mode !== "datasets") { const inp = $("#exQueryInput"); if (inp) { inp.focus(); inp.select(); } else openPalette(); }
      else openPalette();
      return;
    }
    if (e.key === "[") { e.preventDefault(); toggleSidebar(); return; }
    if (String(e.key).toLowerCase() === "i" && !e.ctrlKey && !e.metaKey && !e.altKey) { if (state.rail === "audit") { e.preventDefault(); toggleInspector(); } return; }
    if (state.rail === "audit") {
      if (e.key === "e" && !e.ctrlKey && !e.metaKey && !e.altKey) { e.preventDefault(); jumpErrorStep(1); }
      else if (e.key === "E" && !e.ctrlKey && !e.metaKey && !e.altKey) { e.preventDefault(); jumpErrorStep(-1); }
      else if (e.key === "j" || e.key === "J" || e.key === "ArrowDown") { e.preventDefault(); stepBy(1); }
      else if (e.key === "k" || e.key === "K" || e.key === "ArrowUp") { e.preventDefault(); stepBy(-1); }
      else if ((e.key === "b" || e.key === "B") && !e.ctrlKey && !e.metaKey) { e.preventDefault(); if (state.selectedStepSid) setBookmark(state.selectedStepSid); }
      else if ((e.key === "r" || e.key === "R") && !e.ctrlKey && !e.metaKey) { e.preventDefault(); state.ledgerView = state.ledgerView === "raw" ? (state.lastReadView || "thread") : "raw"; state.rawExpandedStep = null; persist(); renderMain({}); focusStepRow(state.selectedStepSid); }
      else if (e.key === "Enter" && target === document.body && state.selectedStepSid && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault();
        if (state.ledgerView === "raw") {
          const run = selectedRun(), st = run && run.steps.find((x) => x.sid === state.selectedStepSid);
          if (st) { state.rawExpandedStep = state.rawExpandedStep === st.n ? -1 : st.n; persist(); renderMain({ preserveScroll: true }); scrollToStep(st.sid, false); focusStepRow(st.sid); }
        } else { toggleStepExpand(state.selectedStepSid); focusStepRow(state.selectedStepSid); }
      }
    }
  });

  /* ------------------------------------------------------------------------
     Boot
     ------------------------------------------------------------------------ */
  async function boot() {
    hydrateStaticIcons();
    loadPrefs();
    if (window.innerWidth <= 700) {
      state.sidebarVisible = false;
      state.inspectorVisible = false;
    }
    const urlLang = new URLSearchParams(window.location.search).get("lang");
    if (urlLang === "en" || urlLang === "zh-CN") {
      state.lang = urlLang;
      try { localStorage.setItem("trajlens.uiLang.v1", state.lang); } catch (_e) { /* ignore */ }
    }
    if (window.innerWidth <= 1240) state.inspectorVisible = false;
    applyTheme();
    applyStaticLang();
    if (TL_SHELL) {
      TL_SHELL.install({
        onNavigate: (entry) => {
          if (!entry || !entry.runId || !state.runMap[entry.runId]) return;
          if (entry.runId !== state.selectedRunId) selectRun(entry.runId, { sid: entry.sid, fromHistory: true });
          else if (entry.sid) selectStep(entry.sid, { scroll: true, flash: true });
        },
      });
    }
    if (TL_SIDE) {
      TL_SIDE.install({
        getRunInfo: (rid) => {
          const r = state.runMap[rid];
          if (!r) return null;
          const toolCount = (r.steps || []).filter((s) => Boolean(s.tool)).length;
          const errCount = errorStepsOf(r).length;
          const bmCount = bookmarkCount(r);
          const note = String(state.notes[r.id] || "").trim();
          return {
            title: runLabel(r),
            id: r.id,
            pinned: Array.isArray(state.pinnedRuns) && state.pinnedRuns.includes(r.id),
            meta: [r.datasetLabel || "", r.model || r.agent || ""].filter(Boolean).join(" · "),
            messages: `${r.rawStepCount || (r.steps || []).length} ${L("条消息", "msgs")}`,
            tools: toolCount ? `${toolCount} ${L("工具", "tools")}` : "",
            errors: errCount ? `${errCount} ${L("异常", "errors")}` : "",
            bookmarks: bmCount ? `${bmCount} ${L("书签", "bookmarks")}` : "",
            note: note ? clip(note, 110) : "",
          };
        },
      });
    }
    if (TL_READ) {
      TL_READ.install({
        isEn,
        getSelectedSid: () => state.selectedStepSid,
        formatSid: (sid) => sidText(sid),
        canTranslate: () => ((state.plugins.slots || {}).step_actions || []).includes("translate"),
        onJumpStep: (sid) => {
          selectStep(sid, { scroll: true, flash: true });
          requestAnimationFrame(() => {
            const target = document.querySelector(`[data-sid="${sid}"]`);
            if (target && TL_SIDE) TL_SIDE.pulseElement(target);
          });
        },
        onCopy: async (text) => doCopy(text, L("已复制选中文本", "Copied selection")),
        onTranslate: (sid) => quickTranslateStep(sid),
        onQuote: async (text, sid) => {
          const run = selectedRun();
          if (!run) return;
          const tag = sid ? `[${sidText(sid)}] ` : "";
          const snippet = clip(text, 240);
          const prev = String(state.notes[run.id] || "");
          state.notes[run.id] = `${prev ? `${prev.trimEnd()}\n` : ""}> ${tag}${snippet}\n`;
          persist();
          if (typeof saveManualReview === "function") saveManualReview(run.id).catch(() => {});
          state.inspectorVisible = true;
          state.inspectorTab = "notes";
          renderChrome();
          renderInspector();
          showToast(L("已引用到笔记", "Quoted to Notes"), "", null, "success");
        },
      });
    }
    document.addEventListener("input", (e) => {
      if (e.target && e.target.id === "settingsSearchInput") {
        state.settings.search = e.target.value || "";
        renderSettings();
      } else if (e.target && e.target.id === "settingsShortcutsFilter") {
        state.settings.shortcutsFilter = e.target.value || "";
        const card = document.getElementById("settingsShortcutsCard");
        if (card) card.innerHTML = renderShortcutsGridHtml(state.settings.shortcutsFilter);
      }
    });
    document.addEventListener("dblclick", (e) => {
      const row = e.target && e.target.closest ? e.target.closest("#queueList .queue-item") : null;
      if (!row || e.target.closest("button, input")) return;
      const rid = row.dataset.runId;
      const run = rid && state.runMap[rid];
      if (!run || !TL_SIDE) return;
      TL_SIDE.startRename(rid, runLabel(run), (newVal) => {
        const aliases = { ...(state.runAliases || {}) };
        if (newVal && newVal !== run.id && newVal !== run.name) aliases[rid] = newVal;
        else delete aliases[rid];
        state.runAliases = aliases;
        if (TL_STORE) TL_STORE.saveRunAliases(aliases);
        renderQueueList();
        if (state.selectedRunId === rid) renderMain({ preserveScroll: true });
      }, () => renderQueueList());
    });
    await initApi();
    const drop = $("#importDrop");
    if (drop) {
      ["dragenter", "dragover"].forEach((ev) => drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.add("is-drag"); }));
      ["dragleave", "drop"].forEach((ev) => drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.remove("is-drag"); }));
      drop.addEventListener("drop", (e) => { const fs = e.dataTransfer && e.dataTransfer.files ? Array.from(e.dataTransfer.files) : []; if (fs.length) handleImportFiles(fs); });
    }
    await Promise.all([loadPlugins({ noRender: true }).catch(() => {}), loadLlms().catch(() => {}), loadWorkspace()]);
    await loadStepSummaries(true);
    if (state.runs.length) renderMain({ preserveScroll: true });
    if (TL_SHELL && TL_SHELL.history && state.selectedRunId) TL_SHELL.history.push(state.selectedRunId, state.selectedStepSid);
    apiGet("/api/storage/backends").then((d) => { const el = $("#storageEngineLabel"); if (el && d.active_backend) el.textContent = d.active_backend === "sqlite_fts" ? "SQLite FTS" : d.active_backend; }).catch(() => {});
    updatePluginBadges();
    if (state.rail === "plugins") { renderChrome(); renderMain({}); }
    if (state.rail === "explore") ensureExplorerLoaded();
    loadPluginConfigs().then(() => { if (state.rail === "plugins") { renderChrome(); renderMain({ preserveScroll: true }); } });
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", boot); else boot();
})();
