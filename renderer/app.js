let API_BASE =
  window.location.protocol === "file:" ? "http://127.0.0.1:8765" : window.location.origin;
let API_TOKEN = "";

let items = [];
let providerPresets = [];
let envKeysPresent = {};
let defaultRulesSnapshot = [];
let currentRunId = null;
let selectRequestSeq = 0;
let currentData = null;
let activeHighlight = null;
let rowOpenOverrides = new Map();
let stepDetailModeByKey = new Map();
let rawDetailsOpen = new Map();
let viewScrollTop = { ledger: 0, raw: 0 };
let lastRenderedView = null;
let lastRenderedRunId = null;
let syncLinkEnabled = localStorage.getItem("trajlens.syncLink.v1") !== "false";
let syncedStepIdx = null;
let syncedItemId = null;
let lastExplicitSyncAt = 0;
let pendingSyncJump = false;
let inspectorTab = "rules";
let selectedDiagProfileId = "";
let pluginState = null;
const externalPluginResults = new Map();

function resetCurrentViewState() {
  swimWindow = null;
  rawDetailsOpen.clear();
  viewScrollTop = { ledger: 0, raw: 0 };
  lastRenderedView = null;
  lastRenderedRunId = null;
  syncedStepIdx = null;
  syncedItemId = null;
  lastExplicitSyncAt = 0;
  pendingSyncJump = false;
}

function updateSyncLinkBtn() {
  const btn = $("syncLinkBtn");
  if (btn) btn.setAttribute("aria-pressed", String(syncLinkEnabled));
}

function parseStepIndicesAttr(el) {
  const raw = el ? el.getAttribute("data-step-indices") : "";
  if (!raw) return [];
  return raw
    .split(",")
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isFinite(n));
}

function isStepElVisibleInViewport(el) {
  const container = $("timelineContainer");
  if (!container || !el) return false;
  const cr = container.getBoundingClientRect();
  const er = el.getBoundingClientRect();
  return er.bottom > cr.top + 8 && er.top < cr.bottom - 8 && er.height > 0;
}

function formatStepTag(idxList) {
  if (!Array.isArray(idxList) || !idxList.length) return "";
  return `#${idxList[0]}`;
}

const ROLE_SYNONYMS = {
  system: "system",
  sys: "system",
  developer: "system",
  instruction: "system",
  instructions: "system",
  system_prompt: "system",
  user: "user",
  human: "user",
  human_message: "user",
  user_message: "user",
  prompter: "user",
  customer: "user",
  request: "user",
  assistant: "assistant",
  ai: "assistant",
  ai_message: "assistant",
  assistant_message: "assistant",
  agent: "assistant",
  agent_message: "assistant",
  model: "assistant",
  gpt: "assistant",
  bot: "assistant",
  response: "assistant",
  chatbot: "assistant",
  function_call: "assistant",
  custom_tool_call: "assistant",
  tool: "tool",
  tool_call_output: "tool",
  tool_output: "tool",
  tool_result: "tool",
  tool_response: "tool",
  function: "tool",
  function_call_output: "tool",
  custom_tool_call_output: "tool",
  observation: "tool",
  obs: "tool",
  environment: "tool",
  env: "tool",
  ipython: "tool",
  reasoning: "reasoning",
  thought: "reasoning",
  thinking: "reasoning",
  think: "reasoning",
};

function normalizeRawRole(rawRole, step = null) {
  let val = rawRole;
  if ((val === undefined || val === null) && step && typeof step === "object") {
    val = step.role || step.from || step.author || step.speaker || step.source || step.type;
  }
  const key = String(val || "").trim().toLowerCase().replace(/[\s-]+/g, "_");
  if (!key) return "unknown";
  if (Object.prototype.hasOwnProperty.call(ROLE_SYNONYMS, key)) return ROLE_SYNONYMS[key];
  if (key.includes("tool") || key.includes("function") || key.includes("observation") || key.includes("environment")) {
    return "tool";
  }
  if (key.includes("system") || key.includes("developer")) return "system";
  if (key.includes("human") || key.includes("user")) return "user";
  if (key.includes("assistant") || key.includes("model") || key.includes("agent") || key.includes("gpt") || key.includes("bot")) {
    return "assistant";
  }
  if (key.includes("reason") || key.includes("think") || key.includes("thought")) return "reasoning";
  return "unknown";
}

function getSemanticRoleMeta(kind, { isContext = false, isError = false, subRole = "" } = {}) {
  if (isContext) return { badgeClass: "ctx", label: t("trace.role.context") };
  if (kind === "system") return { badgeClass: "sys", label: t("trace.role.system") };
  if (kind === "user") return { badgeClass: "usr", label: t("trace.role.user") };
  if (kind === "thought") return { badgeClass: "rsn", label: t("trace.role.thought") };
  if (kind === "action") {
    const base = t("trace.role.tool");
    return {
      badgeClass: isError ? "tool-err" : "tool",
      label: subRole ? `${base}·${subRole}` : base,
    };
  }
  return { badgeClass: "ast", label: t("trace.role.reply") };
}

function getItemStepLabel(itemId, fallbackStep = null) {
  const iid = itemId ? String(itemId) : "";
  const desc = iid ? currentData?.trace_index?.by_id?.[iid] : null;
  const stepNum =
    desc && desc.primary_step_index !== null && desc.primary_step_index !== undefined
      ? desc.primary_step_index
      : fallbackStep;
  if (stepNum !== null && stepNum !== undefined && stepNum !== "") {
    return `#${stepNum}`;
  }
  const m = iid.match(/\d+/);
  return m ? `#${Number(m[0])}` : "";
}

function isItemHighlighted(itemId, stepIndices, hlIdx) {
  if (activeHighlight?.item_id) {
    return Boolean(itemId && itemId === activeHighlight.item_id);
  }
  return hlIdx >= 0 && Array.isArray(stepIndices) && stepIndices.includes(hlIdx);
}

function isAnchorSynced(itemId, stepIndices) {
  if (!syncLinkEnabled) return false;
  if (syncedItemId && itemId) return itemId === syncedItemId;
  return syncedStepIdx !== null && Array.isArray(stepIndices) && stepIndices.includes(syncedStepIdx);
}

function getFirstVisibleAnchor() {
  const container = $("timelineContainer");
  if (!container) return { itemId: null, stepIdx: null };
  const cr = container.getBoundingClientRect();
  const els = container.querySelectorAll("[data-item-id], [data-step-indices]");
  let fallback = { itemId: null, stepIdx: null };
  for (const el of els) {
    const itemId = el.getAttribute("data-item-id") || null;
    const idxs = parseStepIndicesAttr(el);
    if (!itemId && !idxs.length) continue;
    const er = el.getBoundingClientRect();
    if (er.height <= 0) continue;
    if (er.bottom > cr.top + 16 && er.top < cr.bottom - 16) {
      const anchor = { itemId, stepIdx: idxs.length ? idxs[0] : null };
      if (er.top >= cr.top - 8) return anchor;
      if (!fallback.itemId && fallback.stepIdx === null) fallback = anchor;
    }
  }
  return fallback;
}

function getFirstVisibleStepIdx() {
  return getFirstVisibleAnchor().stepIdx;
}

function findElementForAnchor(container, itemId, stepIdx) {
  if (!container) return null;
  if (itemId) {
    const exact = container.querySelector(`[data-item-id="${CSS.escape(itemId)}"]`);
    if (exact) return exact;
  }
  if (stepIdx !== null && stepIdx !== undefined) {
    return findElementForStep(container, stepIdx);
  }
  if (itemId) {
    const desc = currentData?.trace_index?.by_id?.[itemId];
    if (desc && desc.primary_step_index !== null && desc.primary_step_index !== undefined) {
      return findElementForStep(container, desc.primary_step_index);
    }
  }
  return null;
}

function findElementForStep(container, stepIdx) {
  if (!container || stepIdx === null || stepIdx === undefined) return null;
  const els = Array.from(container.querySelectorAll("[data-step-indices]"));
  let exactMulti = null;
  let closestEl = null;
  let bestDist = Infinity;
  for (const el of els) {
    const idxs = parseStepIndicesAttr(el);
    if (!idxs.length) continue;
    if (idxs.length === 1 && idxs[0] === stepIdx) return el;
    if (!exactMulti && idxs.includes(stepIdx)) exactMulti = el;
    for (const n of idxs) {
      const d = Math.abs(n - stepIdx);
      if (d < bestDist) {
        bestDist = d;
        closestEl = el;
      }
    }
  }
  return exactMulti || closestEl;
}

function setSyncedAnchor(itemId, stepIdx) {
  syncedItemId = itemId || null;
  syncedStepIdx = stepIdx !== undefined ? stepIdx : null;
  lastExplicitSyncAt = Date.now();
  const container = $("timelineContainer");
  if (container) {
    container.querySelectorAll(".sync-focus").forEach((el) => el.classList.remove("sync-focus"));
    if (syncLinkEnabled && (syncedItemId || (syncedStepIdx !== null && syncedStepIdx !== undefined))) {
      const target = findElementForAnchor(container, syncedItemId, syncedStepIdx);
      if (target) {
        target.classList.add("sync-focus");
      }
    }
  }
  const hmContainer = $("auditHeatmapContainer");
  if (hmContainer) {
    hmContainer.querySelectorAll(".hm-cell").forEach((btn) => {
      const iid = btn.getAttribute("data-item-id") || null;
      const stepAttr = btn.getAttribute("data-step");
      const idxs = stepAttr !== "" && stepAttr !== null ? [Number(stepAttr)] : [];
      btn.classList.toggle("is-sync", Boolean(syncLinkEnabled && isAnchorSynced(iid, idxs)));
    });
  }
}

function setSyncedStep(stepIdx) {
  setSyncedAnchor(null, stepIdx);
}

function snapshotActiveViewState() {
  const container = $("timelineContainer");
  if (!container || !currentRunId || lastRenderedRunId !== currentRunId || !lastRenderedView) return;
  viewScrollTop[lastRenderedView] = container.scrollTop;
  if (lastRenderedView === "raw") {
    container.querySelectorAll("details[data-raw-key]").forEach((el) => {
      rawDetailsOpen.set(el.getAttribute("data-raw-key"), el.open);
    });
  }
}
const visibleTranslatedStepsByRun = new Map();
let contextMenuTargetRunId = null;
const SESSION_META_KEY = "trajlens.sessionMeta.v1";

function loadSessionMeta() {
  try {
    const raw = localStorage.getItem(SESSION_META_KEY);
    const parsed = raw ? JSON.parse(raw) : {};
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch (_e) {
    return {};
  }
}

let sessionMeta = loadSessionMeta();

function saveSessionMeta() {
  try {
    localStorage.setItem(SESSION_META_KEY, JSON.stringify(sessionMeta));
  } catch (_e) {}
}

function getSessionMeta(runId) {
  const entry = sessionMeta && sessionMeta[runId];
  return {
    starred: Boolean(entry && entry.starred),
    pinned: Boolean(entry && entry.pinned),
    alias: entry && typeof entry.alias === "string" ? entry.alias : "",
  };
}

function updateSessionMeta(runId, patch) {
  if (!runId) return;
  const next = { ...getSessionMeta(runId), ...patch };
  if (!next.starred && !next.pinned && !next.alias) {
    delete sessionMeta[runId];
  } else {
    sessionMeta[runId] = next;
  }
  saveSessionMeta();
}

function getSessionDisplayName(runId, fallbackName) {
  const alias = getSessionMeta(runId).alias;
  if (alias) return alias;
  if (fallbackName) return fallbackName;
  const it = items.find((x) => x.run_id === runId);
  if (it && it.name && it.name !== runId) return it.name;
  const cur = typeof currentData !== "undefined" && currentData && currentData.run_id === runId ? currentData : null;
  if (cur && cur.name && cur.name !== runId) return cur.name;
  return runId;
}

function normalizeViewMode(mode) {
  return mode === "raw" ? "raw" : "ledger";
}

let viewMode = normalizeViewMode(localStorage.getItem("trajlens.view.v2"));
let densityMode = localStorage.getItem("trajlens.density.v2") || "compact";
let scaleMode = localStorage.getItem("trajlens.scale") || "proportional";
let showTurns = true;
let onlyTools = false;
let onlyErrors = false;
let swimWindow = null; // null = overview; {start, count} = focused window in bucket units
let trajFilter = "all";
let trajSort = "default";
let sidebarGrouped = false;
let sidebarCollapsedGroups = new Set();
let themePref = localStorage.getItem("trajlens.theme.v2") || "light";
let rulesCount = 4;
let hasTranslateApiKey = false;
let translateApiKeyState = "";

const $ = (id) => document.getElementById(id);
const t = (key, vars) => (window.TrajLensI18n ? window.TrajLensI18n.t(key, vars) : key);

let statusHideTimer = null;

function setStatus(msg, opts = {}) {
  const el = $("statusText");
  if (!el) return;
  if (statusHideTimer) {
    clearTimeout(statusHideTimer);
    statusHideTimer = null;
  }
  if (!msg || msg === t("status.ready")) {
    el.textContent = "";
    el.style.display = "none";
    return;
  }
  el.textContent = msg;
  el.style.display = "inline-block";
  if (!el._dismissBound) {
    el._dismissBound = true;
    el.style.cursor = "pointer";
    el.addEventListener("click", () => setStatus(""));
  }
  const text = String(msg).trim();
  const isOngoing = text.endsWith("…") || text.endsWith("...");
  if (!opts.persist && !isOngoing) {
    statusHideTimer = setTimeout(() => {
      el.textContent = "";
      el.style.display = "none";
      statusHideTimer = null;
    }, opts.durationMs || 2800);
  }
}

function updateRulesBtnLabel() {
  const el = $("dockRulesLabel") || $("dockRulesBtn");
  if (el) el.textContent = t("dock.rulesCount", { count: rulesCount });
}

function updateExpandBtn() {
  const isVerbose = densityMode === "verbose";
  const expBtn = $("expandAllBtn");
  if (expBtn) {
    expBtn.setAttribute("aria-pressed", String(isVerbose));
    expBtn.textContent = isVerbose ? t("trace.collapse") : t("trace.expand");
  }
}

function applyDensityMode(nextMode) {
  const c = $("timelineContainer");
  if (c && lastRenderedView) viewScrollTop[lastRenderedView] = c.scrollTop;
  densityMode = nextMode === "verbose" ? "verbose" : "compact";
  rowOpenOverrides.clear();
  rawDetailsOpen.clear();
  localStorage.setItem("trajlens.density.v2", densityMode);
  updateExpandBtn();
  syncDisplayPrefControls();
  renderTimeline({ skipSnapshot: true, forceCollapse: densityMode === "compact" });
}

function updateTranslateKeyPlaceholder() {
  const inp = $("translateApiKeyInput");
  if (!inp) return;
  if (translateApiKeyState === "saved") {
    inp.placeholder = t("settings.trApiKeySaved");
  } else if (hasTranslateApiKey) {
    inp.placeholder = t("settings.trApiKeyLoaded");
  } else {
    inp.placeholder = "sk-...";
  }
}

function applyLanguage(pref) {
  if (!window.TrajLensI18n) return;
  window.TrajLensI18n.setLang(pref);
  window.TrajLensI18n.applyToDom();
  if ($("uiLangSelect")) {
    $("uiLangSelect").value = window.TrajLensI18n.getPref();
  }
  updateActiveModelChip();
  updateRulesBtnLabel();
  updateExpandBtn();
  updateTranslationControls();
  renderAuditConfigUI();
  renderTranslateConfigUI();
  renderSessionList();
  if (currentData) renderStageMeta(currentData);
  renderTimeline();
  renderAnalysis(currentData?.audit || null);
}

function esc(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function highlightCodePoints(str, start, end) {
  const cps = Array.from(str);
  if (typeof start !== "number" || typeof end !== "number" || start < 0 || end > cps.length) {
    return esc(str);
  }
  return (
    esc(cps.slice(0, start).join("")) +
    `<mark class="ev-mark">${esc(cps.slice(start, end).join(""))}</mark>` +
    esc(cps.slice(end).join(""))
  );
}

function getStepIndexFromPath(path) {
  if (!Array.isArray(path) || !path.length) return -1;
  if (typeof path[0] === "number") return path[0];
  if (typeof path[1] === "number") return path[1];
  return -1;
}

function setInspectorOpen(open) {
  const isOpen = Boolean(open);
  $("rightPane")?.classList.toggle("collapsed", !isOpen);
  $("inspectorResizer")?.classList.toggle("collapsed", !isOpen);
}

function showFloatingTooltip(targetEl, text, placement = "auto") {
  const tip = $("floatingTooltip");
  if (!tip || !targetEl || !text) return;
  tip.textContent = text;
  tip.style.display = "block";
  const r = targetEl.getBoundingClientRect();
  const tw = tip.offsetWidth || 200;
  const th = tip.offsetHeight || 28;
  const left = Math.max(8, Math.min(r.left + r.width / 2 - tw / 2, window.innerWidth - tw - 8));
  let top;
  if (placement === "bottom") {
    top = Math.min(window.innerHeight - th - 8, r.bottom + 8);
  } else {
    top = r.top - th - 8 >= 8 ? r.top - th - 8 : Math.min(window.innerHeight - th - 8, r.bottom + 8);
  }
  tip.style.left = `${left}px`;
  tip.style.top = `${top}px`;
}

function hideFloatingTooltip() {
  const tip = $("floatingTooltip");
  if (tip) tip.style.display = "none";
}

async function copyTextToClipboard(text) {
  const val = String(text ?? "");
  try {
    await navigator.clipboard.writeText(val);
    return true;
  } catch (_e) {
    const ta = document.createElement("textarea");
    ta.value = val;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    let ok = false;
    try { ok = document.execCommand("copy"); } catch (_err) {}
    ta.remove();
    return ok;
  }
}

function highlightJsonHtml(jsonText, excerptToMark = null) {
  const raw = String(jsonText ?? "");
  const tokenRe = /("(?:\\u[a-fA-F0-9]{4}|\\[^u]|[^\\"])*"(?:\s*:)?|\b(?:true|false|null)\b|-?\d+(?:\.\d*)?(?:[eE][+\-]?\d+)?)/g;
  let out = "";
  let last = 0;
  for (const m of raw.matchAll(tokenRe)) {
    if (m.index > last) out += esc(raw.slice(last, m.index));
    const tok = m[0];
    let cls = "json-num";
    if (tok.startsWith('"')) {
      cls = tok.endsWith(":") ? "json-key" : "json-str";
    } else if (tok === "true" || tok === "false") {
      cls = "json-bool";
    } else if (tok === "null") {
      cls = "json-null";
    }
    out += `<span class="${cls}">${esc(tok)}</span>`;
    last = m.index + tok.length;
  }
  if (last < raw.length) out += esc(raw.slice(last));
  if (excerptToMark) {
    const needle = esc(excerptToMark);
    if (needle && out.includes(needle)) {
      out = out.replace(needle, `<mark class="ev-mark">${needle}</mark>`);
    }
  }
  return out;
}

function applyTheme(pref) {
  themePref = pref;
  localStorage.setItem("trajlens.theme.v2", pref);
  const resolved =
    pref === "system"
      ? (window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light")
      : pref;
  document.documentElement.setAttribute("data-theme", resolved);
  document.querySelectorAll("#themeSettingGroup [data-theme-pref]").forEach((b) => {
    b.classList.toggle("active", b.getAttribute("data-theme-pref") === pref);
  });
  const btn = $("themeCycleBtn");
  if (btn) {
    const icons = {
      light: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41"/></svg>`,
      dark: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/></svg>`,
      system: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><rect x="3" y="4" width="18" height="12" rx="2"/><line x1="8" y1="20" x2="16" y2="20"/><line x1="12" y1="16" x2="12" y2="20"/></svg>`,
    };
    btn.innerHTML = icons[pref] || icons.light;
  }
}

let lastSettingsTab = "general";
let generalSavedSnapshot = null;
let translateConfigState = null;

function ensureSelectOption(sel, val) {
  if (!sel || !val) return;
  if (!Array.from(sel.options).some((o) => o.value === val)) {
    const opt = document.createElement("option");
    opt.value = val;
    opt.textContent = val;
    sel.appendChild(opt);
  }
  sel.value = val;
}

function captureGeneralState() {
  return {
    language: window.TrajLensI18n ? window.TrajLensI18n.getPref() : "zh-CN",
    theme: themePref,
    code_size: $("codeSizeSelect")?.value || localStorage.getItem("trajlens.codeSize") || "13px",
    default_view: viewMode,
    default_density: densityMode,
    default_scale: scaleMode,
  };
}

function applyGeneralState(gen) {
  if (!gen) return;
  if (gen.theme) applyTheme(gen.theme);
  if (gen.code_size) {
    const normCodeSize = gen.code_size === "11px" ? "12px" : gen.code_size;
    localStorage.setItem("trajlens.codeSize", normCodeSize);
    document.documentElement.style.setProperty("--dsw-code-size", normCodeSize);
    if ($("codeSizeSelect")) {
      ensureSelectOption($("codeSizeSelect"), normCodeSize);
      $("codeSizeSelect").value = normCodeSize;
    }
  }
  if (gen.default_view) {
    viewMode = normalizeViewMode(gen.default_view);
    localStorage.setItem("trajlens.view.v2", viewMode);
    document.querySelectorAll("#viewModeGroup .underline-tab").forEach((x) => {
      x.classList.toggle("active", x.getAttribute("data-view") === viewMode);
    });
  }
  if (gen.default_density) {
    densityMode = gen.default_density;
    rowOpenOverrides.clear();
    rawDetailsOpen.clear();
    localStorage.setItem("trajlens.density.v2", densityMode);
    updateExpandBtn();
  }
  if (gen.default_scale) {
    scaleMode = gen.default_scale;
    localStorage.setItem("trajlens.scale", scaleMode);
  }
  syncDisplayPrefControls();
  if (gen.language && window.TrajLensI18n && gen.language !== window.TrajLensI18n.getPref()) {
    applyLanguage(gen.language);
  } else {
    renderTimeline();
  }
}

let translateDraftProfiles = [];
let translateDraftActiveId = "default";

function renderTranslateConfigUI() {
  const container = $("translateProfilesContainer");
  if (!container) return;

  const chevronSvg = `<svg class="api-profile-chevron" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><polyline points="6 9 12 15 18 9"/></svg>`;
  const editSvg = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 1 1 3 3L7 19l-4 1 1-4Z"/></svg>`;
  const trashSvg = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6M14 11v6"/></svg>`;

  container.innerHTML = translateDraftProfiles
    .map((p, idx) => {
      const slug = getAuditHostSlug(p.base_url);
      const hasEffectiveKey = Boolean((p._newKey || "").trim()) || (p.has_api_key && !p._keyCleared);
      const showMasked = p.has_api_key && !p._keyCleared && !p._keyEditing;

      const modelsHtml = (p.models || [])
        .map((m) => {
          const isAct = p.id === translateDraftActiveId && m.id === p.model;
          const showSub = m.label && m.label !== m.id;
          return `<div class="api-model-item tr-model-item ${isAct ? "active" : ""}" data-pidx="${idx}" data-model-id="${esc(m.id)}">
            <div class="api-model-main">
              <span class="api-model-id">${esc(m.id)}</span>
              ${showSub ? `<span class="api-model-label">${esc(m.label)}</span>` : ""}
            </div>
            <div class="api-model-item-actions">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><polyline points="9 18 15 12 9 6"/></svg>
              ${p.models.length > 1 ? `<button class="btn-ghost btn-icon api-icon-btn tr-prof-del-model" data-pidx="${idx}" data-del-model="${esc(m.id)}" type="button">${trashSvg}</button>` : ""}
            </div>
          </div>`;
        })
        .join("");

      return `<details class="api-config-card api-profile-card" data-pidx="${idx}" ${p._open ? "open" : ""}>
        <summary class="api-profile-summary">
          <div class="api-profile-sum-left">
            ${chevronSvg}
            <span class="api-card-title tr-prof-sum-name">${esc(p.name || p.id)}</span>
            <span class="api-card-slug tr-prof-sum-slug">${esc(slug)}</span>
            <span class="api-status-dot tr-prof-sum-dot ${hasEffectiveKey ? "active" : ""}"></span>
          </div>
          <div class="api-profile-sum-right">
            <span class="pill tr-prof-sum-model" style="max-width:160px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(p.model)}</span>
            ${translateDraftProfiles.length > 1 ? `<button class="btn-ghost btn-icon api-icon-btn tr-prof-del-btn" data-pidx="${idx}" type="button" title="${esc(t("settings.deleteProfile"))}">${trashSvg}</button>` : ""}
          </div>
        </summary>

        <div class="api-profile-body">
          <div class="api-field-block">
            <label class="api-field-label">${esc(t("settings.profileName"))}</label>
            <input class="api-field-input tr-prof-name-input" data-pidx="${idx}" value="${esc(p.name || "")}" />
          </div>

          <div class="api-section">
            <div class="api-field-label">
              <span>${esc(t("settings.apiKeyTitle"))}</span>
              <span class="api-help-badge" title="${esc(t("settings.apiKeyDesc"))}">?</span>
            </div>
            <div class="api-key-display" style="display:${showMasked ? "flex" : "none"}">
              <span class="api-key-masked">${esc(p.api_key_masked || "")}</span>
              <button class="btn-ghost btn-icon api-icon-btn tr-prof-edit-key" data-pidx="${idx}" type="button" title="${esc(t("settings.editKeyTitle"))}">${editSvg}</button>
              <button class="btn-ghost btn-icon api-icon-btn tr-prof-del-key" data-pidx="${idx}" type="button" title="${esc(t("settings.deleteKeyTitle"))}">${trashSvg}</button>
            </div>
            <div class="api-key-edit" style="display:${showMasked ? "none" : "block"}">
              <input class="api-field-input tr-prof-key-input" data-pidx="${idx}" type="password" value="${esc(p._newKey || "")}" placeholder="sk-..." />
            </div>
          </div>

          <div class="api-divider"></div>

          <div class="api-section">
            <div class="api-field-label"><span>${esc(t("settings.modelSection"))}</span></div>
            <div class="api-model-list">${modelsHtml}</div>
            <button class="api-add-btn tr-prof-show-add-model" data-pidx="${idx}" type="button"><span>+</span><span>${esc(t("settings.addModel"))}</span></button>
            <div class="api-add-form" style="display:${p._addingModel ? "flex" : "none"}">
              <input class="api-field-input tr-prof-new-mid" data-pidx="${idx}" placeholder="${esc(t("settings.newModelIdPlaceholder"))}" />
              <input class="api-field-input tr-prof-new-mlbl" data-pidx="${idx}" placeholder="${esc(t("settings.newModelLabelPlaceholder"))}" />
              <div class="form-row" style="justify-content:flex-end">
                <button class="btn-sm tr-prof-cancel-add-model" data-pidx="${idx}" type="button">${esc(t("common.cancel"))}</button>
                <button class="btn-primary btn-sm tr-prof-confirm-add-model" data-pidx="${idx}" type="button">${esc(t("common.confirm"))}</button>
              </div>
            </div>
          </div>

          <div class="api-divider"></div>

          <div class="api-adv-body">
            <div class="api-field-block">
              <label class="api-field-label">${esc(t("settings.apiBaseUrl"))}</label>
              <input class="api-field-input tr-prof-url-input" data-pidx="${idx}" value="${esc(p.base_url || "")}" placeholder="https://api.deepseek.com/v1" />
            </div>
          </div>
        </div>
      </details>`;
    })
    .join("");

  container.querySelectorAll("details.api-profile-card").forEach((det) => {
    det.addEventListener("toggle", () => {
      const idx = Number(det.getAttribute("data-pidx"));
      if (translateDraftProfiles[idx]) translateDraftProfiles[idx]._open = det.open;
    });
  });
  container.querySelectorAll(".tr-prof-del-btn").forEach((btn) => {
    btn.addEventListener("click", (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      const idx = Number(btn.getAttribute("data-pidx"));
      if (translateDraftProfiles.length <= 1) return;
      const removed = translateDraftProfiles.splice(idx, 1)[0];
      if (translateDraftActiveId === removed.id) translateDraftActiveId = translateDraftProfiles[0].id;
      renderTranslateConfigUI();
    });
  });
  container.querySelectorAll(".tr-prof-name-input").forEach((inp) => {
    inp.addEventListener("input", () => {
      const idx = Number(inp.getAttribute("data-pidx"));
      const p = translateDraftProfiles[idx];
      if (!p) return;
      p.name = inp.value;
      const titleEl = inp.closest(".api-profile-card")?.querySelector(".tr-prof-sum-name");
      if (titleEl) titleEl.textContent = p.name || p.id;
    });
  });
  container.querySelectorAll(".tr-prof-url-input").forEach((inp) => {
    inp.addEventListener("input", () => {
      const idx = Number(inp.getAttribute("data-pidx"));
      const p = translateDraftProfiles[idx];
      if (!p) return;
      p.base_url = inp.value;
      const slugEl = inp.closest(".api-profile-card")?.querySelector(".tr-prof-sum-slug");
      if (slugEl) slugEl.textContent = getAuditHostSlug(p.base_url);
    });
  });
  container.querySelectorAll(".tr-prof-key-input").forEach((inp) => {
    inp.addEventListener("input", () => {
      const idx = Number(inp.getAttribute("data-pidx"));
      const p = translateDraftProfiles[idx];
      if (!p) return;
      p._newKey = inp.value;
      if (inp.value.trim()) p._keyCleared = false;
      const dot = inp.closest(".api-profile-card")?.querySelector(".tr-prof-sum-dot");
      const hasEff = Boolean(p._newKey.trim()) || (p.has_api_key && !p._keyCleared);
      if (dot) dot.classList.toggle("active", hasEff);
    });
  });
  container.querySelectorAll(".tr-prof-edit-key").forEach((btn) => {
    btn.addEventListener("click", () => {
      const idx = Number(btn.getAttribute("data-pidx"));
      if (!translateDraftProfiles[idx]) return;
      translateDraftProfiles[idx]._keyEditing = true;
      translateDraftProfiles[idx]._keyCleared = false;
      renderTranslateConfigUI();
    });
  });
  container.querySelectorAll(".tr-prof-del-key").forEach((btn) => {
    btn.addEventListener("click", () => {
      const idx = Number(btn.getAttribute("data-pidx"));
      if (!translateDraftProfiles[idx]) return;
      translateDraftProfiles[idx]._keyCleared = true;
      translateDraftProfiles[idx]._keyEditing = true;
      translateDraftProfiles[idx]._newKey = "";
      renderTranslateConfigUI();
    });
  });
  container.querySelectorAll(".tr-model-item").forEach((row) => {
    row.addEventListener("click", () => {
      const idx = Number(row.getAttribute("data-pidx"));
      const mid = row.getAttribute("data-model-id");
      if (!translateDraftProfiles[idx] || !mid) return;
      translateDraftActiveId = translateDraftProfiles[idx].id;
      translateDraftProfiles[idx].model = mid;
      renderTranslateConfigUI();
    });
  });
  container.querySelectorAll(".tr-prof-del-model").forEach((btn) => {
    btn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      const idx = Number(btn.getAttribute("data-pidx"));
      const mid = btn.getAttribute("data-del-model");
      const p = translateDraftProfiles[idx];
      if (!p || p.models.length <= 1) return;
      p.models = p.models.filter((x) => x.id !== mid);
      if (p.model === mid) p.model = p.models[0].id;
      renderTranslateConfigUI();
    });
  });
  container.querySelectorAll(".tr-prof-show-add-model").forEach((btn) => {
    btn.addEventListener("click", () => {
      const idx = Number(btn.getAttribute("data-pidx"));
      if (!translateDraftProfiles[idx]) return;
      translateDraftProfiles[idx]._addingModel = true;
      renderTranslateConfigUI();
    });
  });
  container.querySelectorAll(".tr-prof-cancel-add-model").forEach((btn) => {
    btn.addEventListener("click", () => {
      const idx = Number(btn.getAttribute("data-pidx"));
      if (!translateDraftProfiles[idx]) return;
      translateDraftProfiles[idx]._addingModel = false;
      renderTranslateConfigUI();
    });
  });
  container.querySelectorAll(".tr-prof-confirm-add-model").forEach((btn) => {
    btn.addEventListener("click", () => {
      const idx = Number(btn.getAttribute("data-pidx"));
      const p = translateDraftProfiles[idx];
      if (!p) return;
      const card = btn.closest(".api-profile-card");
      const mid = (card?.querySelector(".tr-prof-new-mid")?.value || "").trim();
      if (!mid) return;
      const lbl = (card?.querySelector(".tr-prof-new-mlbl")?.value || "").trim() || mid;
      if (!p.models.some((m) => m.id === mid)) p.models.push({ id: mid, label: lbl });
      translateDraftActiveId = p.id;
      p.model = mid;
      p._addingModel = false;
      renderTranslateConfigUI();
    });
  });
}

function applyTranslateConfigToUI(trCfg) {
  if (!trCfg) return;
  translateConfigState = { ...trCfg };
  const rawProfiles = Array.isArray(trCfg.profiles) && trCfg.profiles.length
    ? trCfg.profiles
    : [{
        id: "default",
        name: getAuditHostSlug(trCfg.base_url),
        base_url: trCfg.base_url || "https://api.deepseek.com/v1",
        model: trCfg.model || "deepseek-chat",
        models: trCfg.models && trCfg.models.length ? trCfg.models : [{ id: trCfg.model || "deepseek-chat", label: trCfg.model || "deepseek-chat" }],
        has_api_key: Boolean(trCfg.has_api_key),
        api_key_masked: trCfg.api_key_masked || "",
      }];
  translateDraftProfiles = rawProfiles.map((p) => ({
    ...p,
    models: (p.models && p.models.length ? p.models : [{ id: p.model || "deepseek-chat", label: p.model || "deepseek-chat" }]).map((m) => ({ ...m })),
    _newKey: "",
    _keyEditing: !p.has_api_key,
    _keyCleared: false,
    _open: false,
    _addingModel: false,
  }));
  translateDraftActiveId = trCfg.active_profile_id || translateDraftProfiles[0].id;
  if ($("translateFromInput")) ensureSelectOption($("translateFromInput"), trCfg.lang_from || "English");
  if ($("translateToInput")) ensureSelectOption($("translateToInput"), trCfg.lang_to || "Simplified Chinese");
  if ($("translatePromptInput")) $("translatePromptInput").value = trCfg.prompt_template || "";
  hasTranslateApiKey = Boolean(trCfg.has_api_key);
  translateApiKeyState = trCfg.has_api_key ? "loaded" : "";
  renderTranslateConfigUI();
}

function switchSettingsTab(tab) {
  const target = tab || "general";
  if (target !== "config") lastSettingsTab = target;
  document.querySelectorAll("#settingsTabGroup [data-stab]").forEach((x) => {
    x.classList.toggle("active", x.getAttribute("data-stab") === target);
  });
  if ($("openConfigFileBtn")) {
    $("openConfigFileBtn").classList.toggle("active", target === "config");
  }
  $("stabGeneral").style.display = target === "general" ? "flex" : "none";
  $("stabAudit").style.display = target === "audit" ? "flex" : "none";
  $("stabTranslate").style.display = target === "translate" ? "flex" : "none";
  if ($("stabRules")) {
    $("stabRules").style.display = target === "rules" ? "flex" : "none";
  }
  if ($("stabStorage")) {
    $("stabStorage").style.display = target === "storage" ? "flex" : "none";
    if (target === "storage") loadStorageBackendsUI();
  }
  if ($("stabPlugins")) {
    $("stabPlugins").style.display = target === "plugins" ? "flex" : "none";
    if (target === "plugins") {
      selectedPluginDetailId = null;
      if ($("addPluginInlineForm")) $("addPluginInlineForm").style.display = "none";
      if ($("pluginsListView")) $("pluginsListView").style.display = "block";
      if ($("pluginsDetailView")) $("pluginsDetailView").style.display = "none";
      loadPluginsUI();
    }
  }
  if ($("stabConfigFile")) {
    $("stabConfigFile").style.display = target === "config" ? "flex" : "none";
  }
}

function getEffectiveUiSlots() {
  return (
    pluginState?.ui_slots || {
      manual_only_mode: false,
      ai_active_count: 5,
      dock: true,
      heatmap: true,
      inspector_tabs: ["manual", "causal", "reward", "diff", "efficiency", "rules"],
      settings_tabs: ["general", "storage", "plugins", "audit", "rules", "translate"],
      context_actions: ["audit", "diagnose", "translate"],
      step_actions: ["translate"],
      external_actions: [],
    }
  );
}

function applyPluginSlotsUI(slotsInput) {
  const slots = slotsInput || getEffectiveUiSlots();
  if (pluginState) pluginState.ui_slots = slots;

  document.body.classList.toggle("plugin-no-dock", !slots.dock);
  document.body.classList.toggle("plugin-no-heatmap", !slots.heatmap);
  document.body.classList.toggle(
    "plugin-no-translate",
    !(slots.step_actions || []).includes("translate")
  );
  document.body.classList.toggle(
    "plugin-no-audit",
    !(slots.context_actions || []).includes("audit")
  );
  document.body.classList.toggle(
    "plugin-no-diagnosis",
    !(slots.context_actions || []).includes("diagnose")
  );

  const pluginNameById = new Map(
    (pluginState?.plugins || []).map((p) => [p.id, p.name || p.id])
  );
  const applyTabSourceTitle = (btn) => {
    const pid = btn.getAttribute("data-plugin-id");
    if (pid && pluginNameById.has(pid)) {
      btn.title = t("plugins.tabSourceTitle", { name: pluginNameById.get(pid) });
    }
  };

  const allowedItabs = new Set(slots.inspector_tabs || ["manual"]);
  allowedItabs.add("manual");
  let visibleItabCount = 0;
  document.querySelectorAll("#inspectorTabGroup [data-itab]").forEach((btn) => {
    const itab = btn.getAttribute("data-itab");
    const show = allowedItabs.has(itab);
    btn.style.display = show ? "" : "none";
    applyTabSourceTitle(btn);
    if (show) visibleItabCount += 1;
  });
  if ($("inspectorTabGroup")) {
    $("inspectorTabGroup").style.display = visibleItabCount > 1 ? "" : "none";
  }
  if (!allowedItabs.has(inspectorTab)) {
    switchInspectorTab("manual");
  }

  const allowedStabs = new Set(slots.settings_tabs || ["general", "storage", "plugins"]);
  allowedStabs.add("general");
  allowedStabs.add("storage");
  allowedStabs.add("plugins");
  let visiblePluginStabCount = 0;
  document.querySelectorAll("#settingsTabGroup [data-stab]").forEach((btn) => {
    const stab = btn.getAttribute("data-stab");
    const show = allowedStabs.has(stab);
    btn.style.display = show ? "" : "none";
    applyTabSourceTitle(btn);
    if (show && btn.closest("#settingsPluginSection")) {
      visiblePluginStabCount += 1;
    }
  });
  const pluginSection = $("settingsPluginSection");
  if (pluginSection) {
    pluginSection.style.display = visiblePluginStabCount > 0 ? "" : "none";
  }
  if (
    $("settingsModal")?.style.display !== "none" &&
    lastSettingsTab !== "config" &&
    !allowedStabs.has(lastSettingsTab)
  ) {
    switchSettingsTab("plugins");
  }
}

async function loadPluginsUI() {
  try {
    const res = await apiGet("/api/plugins");
    if (res && Array.isArray(res.plugins)) {
      pluginState = res;
      applyPluginSlotsUI(res.ui_slots);
      renderPluginsSettingsUI();
    }
  } catch (err) {
    console.warn("loadPluginsUI failed:", err);
  }
}

let selectedPluginDetailId = null;

function getPluginIconSvg(pid) {
  if (pid === "causal_attribution") {
    return `<svg viewBox="0 0 28 28" width="24" height="24" fill="none">
      <defs><linearGradient id="tlOrbGrad" x1="3" y1="3" x2="25" y2="25" gradientUnits="userSpaceOnUse"><stop stop-color="#a78bfa"/><stop offset="1" stop-color="#6366f1"/></linearGradient></defs>
      <circle cx="14" cy="14" r="10.5" fill="url(#tlOrbGrad)"/>
      <path d="M14 8.2l1.35 4.05L19.4 13.6l-4.05 1.35L14 19l-1.35-4.05L8.6 13.6l4.05-1.35L14 8.2z" fill="#ffffff"/>
    </svg>`;
  }
  if (pid === "reward_validity") {
    return `<svg viewBox="0 0 28 28" width="24" height="24" fill="none">
      <path d="M14 3.5l8 3.2v6.6c0 5-3.4 9.2-8 11-4.6-1.8-8-6-8-11V6.7l8-3.2z" fill="#f59e0b"/>
      <path d="M10.5 14l2.3 2.4 4.8-4.9" stroke="#ffffff" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/>
    </svg>`;
  }
  if (pid === "behavioral_diff") {
    return `<svg viewBox="0 0 28 28" width="24" height="24" fill="none">
      <circle cx="9.5" cy="9" r="3" fill="#06b6d4"/>
      <circle cx="9.5" cy="19.5" r="3" fill="#3b82f6"/>
      <circle cx="19.5" cy="14.2" r="3" fill="#6366f1"/>
      <path d="M12.2 10.2l4.7 2.8M12.2 18.3l4.7-2.8" stroke="#0284c7" stroke-width="2" stroke-linecap="round"/>
    </svg>`;
  }
  if (pid === "compute_efficiency") {
    return `<svg viewBox="0 0 28 28" width="24" height="24" fill="none">
      <rect x="4.5" y="5.5" width="19" height="17" rx="4" fill="#ecfdf5" stroke="#10b981" stroke-width="1.8"/>
      <path d="M7.5 18.5l4.2-4.8 3.4 2.6 5.4-6.8" stroke="#059669" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/>
    </svg>`;
  }
  if (pid === "ai_rule_audit") {
    return `<svg viewBox="0 0 28 28" width="24" height="24" fill="none">
      <rect x="4" y="4" width="13" height="13" rx="3.5" fill="#10b981"/>
      <rect x="11" y="11" width="13" height="13" rx="3.5" fill="#3b82f6"/>
      <path d="M14.5 17.5l2.2 2.2 4.1-4.3" stroke="#ffffff" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>
    </svg>`;
  }
  if (pid === "ai_translator") {
    return `<svg viewBox="0 0 28 28" width="24" height="24" fill="none">
      <circle cx="12.5" cy="12.5" r="7.2" fill="#e0f2fe" stroke="#0ea5e9" stroke-width="2.2"/>
      <path d="M17.8 17.8l5.2 5.2" stroke="#0ea5e9" stroke-width="2.5" stroke-linecap="round"/>
      <path d="M9.8 12.5h5.4M12.5 9.8v5.4" stroke="#0284c7" stroke-width="1.8" stroke-linecap="round"/>
    </svg>`;
  }
  return `<svg viewBox="0 0 28 28" width="24" height="24" fill="none">
    <path d="M7.5 10.5l4.2 3.5-4.2 3.5" stroke="#3b82f6" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round"/>
    <line x1="14" y1="18.2" x2="20.5" y2="18.2" stroke="#60a5fa" stroke-width="2.3" stroke-linecap="round"/>
  </svg>`;
}

function renderPluginListRowHtml(p, manualOnly) {
  const isChecked = Boolean(p.enabled);
  const pausedByManual = manualOnly && p.requires_ai;
  const tagHtml = pausedByManual
    ? `<span class="plugin-row-tag">${esc(t("plugins.pausedByManual"))}</span>`
    : "";
  const chevronSvg = `<svg class="plugin-row-chevron" viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 4 10 8 6 12"/></svg>`;
  return `<div class="plugin-row ${!isChecked || pausedByManual ? "is-paused" : ""}" data-row-pid="${esc(p.id)}" role="button" tabindex="0">
    <div class="plugin-icon-tile">${getPluginIconSvg(p.id)}</div>
    <div class="plugin-row-body">
      <div class="plugin-row-name">
        <span>${esc(p.name)}</span>
        ${tagHtml}
      </div>
      <div class="plugin-row-desc">${esc(p.description || "")}</div>
    </div>
    <div class="plugin-row-end">
      ${chevronSvg}
      <label class="plugin-mono-switch" title="${esc(p.id)}">
        <input type="checkbox" class="plugin-toggle-input" data-pid="${esc(p.id)}" ${isChecked ? "checked" : ""} />
        <span class="plugin-mono-slider"></span>
      </label>
    </div>
  </div>`;
}

function openPluginDetailView(pid) {
  const p = (pluginState?.plugins || []).find((x) => x.id === pid);
  if (!p) return;
  selectedPluginDetailId = pid;
  const listView = $("pluginsListView");
  const detailView = $("pluginsDetailView");
  if (!listView || !detailView) return;

  listView.style.display = "none";
  detailView.style.display = "flex";

  const manualOnly = Boolean(pluginState?.manual_only_mode);
  const isChecked = Boolean(p.enabled);
  const slots = p.ui_slots || {};
  const actionButtons = [];
  if ((slots.settings_tabs || []).includes("audit")) {
    actionButtons.push(`<button type="button" class="btn-sm detail-jump-stab" data-jump-stab="audit">${esc(t("plugins.configureModel"))}</button>`);
  }
  if ((slots.settings_tabs || []).includes("rules")) {
    actionButtons.push(`<button type="button" class="btn-sm detail-jump-stab" data-jump-stab="rules">${esc(t("plugins.configureRules"))}</button>`);
  }
  if ((slots.settings_tabs || []).includes("translate")) {
    actionButtons.push(`<button type="button" class="btn-sm detail-jump-stab" data-jump-stab="translate">${esc(t("plugins.configureTranslate"))}</button>`);
  }
  if (["causal_attribution", "reward_validity", "behavioral_diff"].includes(p.id)) {
    actionButtons.push(`<button type="button" class="btn-sm detail-jump-stab" data-jump-stab="audit">${esc(t("plugins.configureModel"))}</button>`);
  }
  if (!p.builtin) {
    actionButtons.push(`<button type="button" id="detailUninstallPluginBtn" class="btn-ghost btn-sm" style="color:var(--dsw-status-danger)">${esc(t("plugins.uninstall"))}</button>`);
  }

  const slotList = [
    ...(slots.dock ? ["dock"] : []),
    ...(slots.heatmap ? ["heatmap"] : []),
    ...(slots.inspector_tabs || []).map((x) => `inspector:${x}`),
    ...(slots.settings_tabs || []).map((x) => `settings:${x}`),
    ...(slots.step_actions || []).map((x) => `step:${x}`),
  ];

  detailView.innerHTML = `
    <button type="button" id="pluginsBackBtn" class="plugins-back-btn">
      <svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><polyline points="10 4 6 8 10 12"/></svg>
      <span>${esc(t("plugins.backToList"))}</span>
    </button>
    <div class="plugins-detail-head">
      <div class="plugins-detail-left">
        <div class="plugin-icon-tile">${getPluginIconSvg(p.id)}</div>
        <div class="plugin-row-body">
          <div class="plugin-row-name">${esc(p.name)}</div>
          <div class="plugin-row-desc" style="white-space:normal">${esc(p.description || "")}</div>
        </div>
      </div>
      <label class="plugin-mono-switch">
        <input type="checkbox" id="detailPluginToggle" ${isChecked ? "checked" : ""} />
        <span class="plugin-mono-slider"></span>
      </label>
    </div>
    <div class="plugins-detail-meta">
      <div class="plugins-detail-kv"><span class="plugins-detail-k">Plugin ID</span><span class="plugins-detail-v">${esc(p.id)}</span></div>
      <div class="plugins-detail-kv"><span class="plugins-detail-k">Version</span><span class="plugins-detail-v">v${esc(p.version || "1.0.0")}</span></div>
      <div class="plugins-detail-kv"><span class="plugins-detail-k">Requires AI</span><span class="plugins-detail-v">${p.requires_ai ? "Yes" : "No (Offline)"}</span></div>
      <div class="plugins-detail-kv"><span class="plugins-detail-k">Capabilities</span><span class="plugins-detail-v">${esc((p.capabilities || []).join(", ") || "-")}</span></div>
      <div class="plugins-detail-kv"><span class="plugins-detail-k">UI Slots</span><span class="plugins-detail-v">${esc(slotList.join(", ") || "-")}</span></div>
      <div class="plugins-detail-kv"><span class="plugins-detail-k">Source</span><span class="plugins-detail-v">${esc(p.source_path || "builtin")}</span></div>
      ${manualOnly && p.requires_ai ? `<div class="muted-caption" style="color:var(--dsw-status-warn)">${esc(t("plugins.pausedByManual"))}</div>` : ""}
    </div>
    ${actionButtons.length ? `<div class="plugins-detail-actions">${actionButtons.join("")}</div>` : ""}
  `;

  $("pluginsBackBtn")?.addEventListener("click", () => {
    selectedPluginDetailId = null;
    detailView.style.display = "none";
    listView.style.display = "block";
    renderPluginsSettingsUI();
  });
  $("detailPluginToggle")?.addEventListener("change", async (e) => {
    await togglePluginEnabled(p.id, e.target.checked);
    openPluginDetailView(p.id);
  });
  detailView.querySelectorAll(".detail-jump-stab").forEach((btn) => {
    btn.addEventListener("click", () => switchSettingsTab(btn.getAttribute("data-jump-stab")));
  });
  $("detailUninstallPluginBtn")?.addEventListener("click", () => uninstallExternalPlugin(p.id));
}

function renderPluginsSettingsUI() {
  const container = $("pluginsListContainer");
  const extWrap = $("pluginsExternalSection");
  const extList = $("pluginsExternalList");
  if (!container) return;
  const st = pluginState;
  if (!st) {
    container.innerHTML = `<div class="empty-hint">Loading…</div>`;
    return;
  }
  const manualOnly = Boolean(st.manual_only_mode);
  const allPlugins = Array.isArray(st.plugins) ? st.plugins : [];
  const builtins = allPlugins.filter((p) => p.builtin);
  const externals = allPlugins.filter((p) => !p.builtin);

  container.innerHTML = builtins
    .map((p) => renderPluginListRowHtml(p, manualOnly))
    .join("");

  if (extWrap && extList) {
    if (externals.length) {
      extWrap.style.display = "block";
      extList.innerHTML = externals.map((p) => renderPluginListRowHtml(p, manualOnly)).join("");
    } else {
      extWrap.style.display = "none";
      extList.innerHTML = "";
    }
  }

  const bindRowInteractions = (root) => {
    if (!root) return;
    root.querySelectorAll(".plugin-mono-switch").forEach((sw) => {
      sw.addEventListener("click", (ev) => ev.stopPropagation());
    });
    root.querySelectorAll(".plugin-toggle-input").forEach((inp) => {
      inp.addEventListener("change", () =>
        togglePluginEnabled(inp.getAttribute("data-pid"), inp.checked)
      );
    });
    root.querySelectorAll(".plugin-row").forEach((row) => {
      const pid = row.getAttribute("data-row-pid");
      row.addEventListener("click", () => {
        openPluginDetailView(pid);
      });
      row.addEventListener("keydown", (e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          row.click();
        }
      });
    });
  };

  bindRowInteractions(container);
  bindRowInteractions(extList);

  const errEl = $("pluginsErrorsContainer");
  const errs = Array.isArray(st.load_errors) ? st.load_errors : [];
  if (errEl) {
    if (errs.length) {
      errEl.style.display = "block";
      errEl.innerHTML = errs
        .map((e) => `<div><b>${esc(e.path)}</b>: ${esc(e.error)}</div>`)
        .join("");
    } else {
      errEl.style.display = "none";
      errEl.innerHTML = "";
    }
  }
}

async function installPluginFromApi(payload) {
  try {
    const res = await apiPost("/api/plugins/install", payload);
    if (res.error) {
      alert(res.error);
      return;
    }
    pluginState = res;
    applyPluginSlotsUI(res.ui_slots);
    renderPluginsSettingsUI();
    renderManualReviewTab();
    if ($("addPluginInlineForm")) $("addPluginInlineForm").style.display = "none";
    if ($("addPluginPathInput")) $("addPluginPathInput").value = "";
    setStatus(res.installed_path ? `已加载插件: ${res.installed_path}` : t("plugins.refresh"));
  } catch (err) {
    alert(String(err));
  }
}

async function uninstallExternalPlugin(pluginId) {
  try {
    const res = await apiPost("/api/plugins/uninstall", { plugin_id: pluginId });
    if (res.error) {
      alert(res.error);
      return;
    }
    pluginState = res;
    selectedPluginDetailId = null;
    if ($("pluginsDetailView")) $("pluginsDetailView").style.display = "none";
    if ($("pluginsListView")) $("pluginsListView").style.display = "block";
    applyPluginSlotsUI(res.ui_slots);
    renderPluginsSettingsUI();
    renderManualReviewTab();
  } catch (err) {
    alert(String(err));
  }
}

async function togglePluginEnabled(pluginId, enabled) {
  try {
    const res = await apiPost("/api/plugins/toggle", { plugin_id: pluginId, enabled: Boolean(enabled) });
    if (res.error) {
      alert(res.error);
      await loadPluginsUI();
      return;
    }
    pluginState = res;
    applyPluginSlotsUI(res.ui_slots);
    renderPluginsSettingsUI();
    renderManualReviewTab();
    renderTimeline();
  } catch (err) {
    alert(String(err));
  }
}

async function setManualOnlyMode(enabled) {
  try {
    const res = await apiPost("/api/plugins/mode", { manual_only_mode: Boolean(enabled) });
    if (res.error) {
      alert(res.error);
      return;
    }
    pluginState = res;
    applyPluginSlotsUI(res.ui_slots);
    renderPluginsSettingsUI();
    renderManualReviewTab();
    renderTimeline();
  } catch (err) {
    alert(String(err));
  }
}

async function reloadExternalPlugins() {
  try {
    const res = await apiPost("/api/plugins/reload", {});
    if (res.error) {
      alert(res.error);
      return;
    }
    pluginState = res;
    applyPluginSlotsUI(res.ui_slots);
    renderPluginsSettingsUI();
    renderManualReviewTab();
    setStatus(
      t("plugins.reload") +
        `: +${(res.loaded_external || []).length}`
    );
  } catch (err) {
    alert(String(err));
  }
}

let storageBackendsState = null;
let sidebarSearchMode = "title";
let sidebarFtsTimer = null;

function formatBytesHuman(bytes) {
  const b = Number(bytes || 0);
  if (b < 1024) return `${b} B`;
  if (b < 1024 * 1024) return `${(b / 1024).toFixed(1)} KB`;
  return `${(b / (1024 * 1024)).toFixed(2)} MB`;
}

async function loadStorageBackendsUI() {
  try {
    const data = await apiGet("/api/storage/backends");
    if (data && Array.isArray(data.backends)) {
      storageBackendsState = data;
      renderStorageBackendsUI();
    }
  } catch (_e) {}
}

function renderStorageBackendsUI() {
  const sumEl = $("storageActiveSummary");
  const gridEl = $("storageBackendsGrid");
  if (!sumEl || !gridEl || !storageBackendsState) return;
  const activeId = storageBackendsState.active_backend || "sqlite_fts";
  const backends = storageBackendsState.backends || [];
  const activeEntry = backends.find((b) => b.id === activeId) || backends[0];
  const st = storageBackendsState.stats || activeEntry?.stats || {};

  sumEl.innerHTML = `
    <div class="storage-stat-cell">
      <div class="storage-stat-label">${esc(t("storage.statEngine"))}</div>
      <div class="storage-stat-val">${esc(activeEntry?.name || activeId)}</div>
    </div>
    <div class="storage-stat-cell">
      <div class="storage-stat-label">${esc(t("storage.statDisk"))}</div>
      <div class="storage-stat-val">${esc(formatBytesHuman(st.disk_bytes || 0))}</div>
    </div>
    <div class="storage-stat-cell">
      <div class="storage-stat-label">${esc(t("storage.statRatio"))}</div>
      <div class="storage-stat-val">${esc(String(st.compression_ratio || 1))}×</div>
    </div>
    <div class="storage-stat-cell">
      <div class="storage-stat-label">${esc(t("storage.statSteps"))}</div>
      <div class="storage-stat-val">${esc(String(st.indexed_steps || 0))}</div>
    </div>
    <div class="storage-stat-cell">
      <div class="storage-stat-label">${esc(t("storage.statIndexSize"))}</div>
      <div class="storage-stat-val">${esc(formatBytesHuman(st.index_bytes || 0))}</div>
    </div>
  `;

  gridEl.innerHTML = backends
    .map((b) => {
      const isAct = Boolean(b.active);
      const isAvail = Boolean(b.available);
      const stackHtml = (b.stack || []).map((s) => `<span class="storage-stack-tag">${esc(s)}</span>`).join("");
      const verStr = Object.entries(b.versions || {})
        .map(([k, v]) => `${k} ${v}`)
        .join(" · ");
      const footRight = isAct
        ? `<span class="pill accent">${esc(t("storage.active"))}</span>`
        : isAvail
          ? `<button type="button" class="btn-sm btn-primary storage-switch-btn" data-backend="${esc(b.id)}">${esc(t("storage.switchBtn"))}</button>`
          : `<span class="pill" title="${esc(b.install_cmd || "")}">${esc(t("storage.notInstalled"))}</span>`;

      return `<div class="storage-card ${isAct ? "active" : ""}">
        <div class="storage-card-head">
          <div class="storage-card-title">
            <span class="agent-dot ${isAvail ? "ok" : "muted"}"></span>
            <span>${esc(b.name)}</span>
          </div>
          <span class="pill">${esc(b.license)}</span>
        </div>
        <div class="storage-card-desc">${esc(b.description)}</div>
        <div class="storage-stack-row">${stackHtml}</div>
        <div class="storage-card-foot">
          <span class="muted-caption" style="font-family:var(--dsw-font-mono);font-size:10.5px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(verStr || b.badge || "")}</span>
          ${footRight}
        </div>
      </div>`;
    })
    .join("");

  gridEl.querySelectorAll(".storage-switch-btn").forEach((btn) => {
    btn.addEventListener("click", () => switchStorageBackend(btn.getAttribute("data-backend")));
  });
}

async function switchStorageBackend(backendId) {
  if (!backendId) return;
  setStatus(t("storage.switching"));
  const btns = document.querySelectorAll(".storage-switch-btn");
  btns.forEach((b) => { b.disabled = true; });
  try {
    const res = await apiPost("/api/storage/switch", { backend: backendId, migrate: true });
    if (res.error) {
      alert(res.error);
      setStatus(t("status.ready"));
      return;
    }
    storageBackendsState = {
      active_backend: res.backend,
      stats: res.stats,
      backends: res.backends || [],
    };
    renderStorageBackendsUI();
    const bName = (res.backends || []).find((x) => x.id === res.backend)?.name || res.backend;
    setStatus(t("storage.switched", { name: bName, n: res.migrated?.trajectories || 0 }));
  } finally {
    document.querySelectorAll(".storage-switch-btn").forEach((b) => { b.disabled = false; });
  }
}

async function runStorageBenchmark() {
  const btn = $("runStorageBenchBtn");
  const outEl = $("storageBenchResult");
  if (!outEl) return;
  if (btn) {
    btn.disabled = true;
    btn.textContent = t("storage.runningBench");
  }
  try {
    const res = await apiPost("/api/storage/benchmark", { query: "error" });
    if (res.error) {
      outEl.style.display = "block";
      outEl.innerHTML = `<div class="empty-hint">${esc(res.error)}</div>`;
      return;
    }
    const rows = res.results || [];
    outEl.style.display = "block";
    outEl.innerHTML = `<table class="storage-bench-table">
      <thead>
        <tr>
          <th>引擎</th>
          <th>写入 (ms)</th>
          <th>点查 (ms)</th>
          <th>全文检索 (ms)</th>
          <th>命中</th>
          <th>磁盘占用</th>
          <th>压缩比</th>
        </tr>
      </thead>
      <tbody>
        ${rows
          .map((r) =>
            r.error
              ? `<tr><td>${esc(r.name)}</td><td colspan="6" class="muted-caption">${esc(r.error)}</td></tr>`
              : `<tr>
                <td><b>${esc(r.name)}</b></td>
                <td>${r.write_ms}</td>
                <td>${r.point_read_ms}</td>
                <td>${r.search_ms}</td>
                <td>${r.search_hits}</td>
                <td>${esc(formatBytesHuman(r.disk_bytes))}</td>
                <td>${r.compression_ratio}×</td>
              </tr>`
          )
          .join("")}
      </tbody>
    </table>`;
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = t("storage.runBench");
    }
  }
}

async function runSidebarFtsSearch() {
  const el = $("sessionList");
  const q = ($("sidebarSearchInput")?.value || "").trim();
  if (!el) return;
  if (!q) {
    el.innerHTML = `<div class="empty-hint sidebar-empty-hint">${esc(t("sidebar.ftsEmpty"))}</div>`;
    return;
  }
  const res = await apiGet(`/api/storage/search?q=${encodeURIComponent(q)}&limit=35`);
  const hits = res.hits || [];
  if (!hits.length) {
    el.innerHTML = `<div class="empty-hint sidebar-empty-hint">${esc(t("sidebar.ftsNoHits"))}</div>`;
    return;
  }
  const statsHtml = `<div class="fts-meta-bar"><span>${esc(t("sidebar.ftsStats", { count: hits.length, ms: res.elapsed_ms ?? 0, backend: res.backend || "" }))}</span></div>`;
  const hitsHtml = hits
    .map(
      (h) => `<button type="button" class="fts-hit-item" data-run-id="${esc(h.run_id)}" data-step="${h.step_index}">
        <div class="fts-hit-head">
          <span class="fts-hit-run">${esc(getSessionDisplayName(h.run_id))}</span>
          <span class="fts-hit-step">#${h.step_index}</span>
          <span class="pill">${esc(h.tool_name || h.role || "")}</span>
        </div>
        <div class="fts-hit-snippet">${esc(h.snippet || "")}</div>
      </button>`
    )
    .join("");
  el.innerHTML = statsHtml + hitsHtml;
  el.querySelectorAll(".fts-hit-item").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const rid = btn.getAttribute("data-run-id");
      const sIdx = Number(btn.getAttribute("data-step"));
      if (rid && rid !== currentRunId) {
        await selectTrajectory(rid);
      }
      if (Number.isFinite(sIdx)) {
        jumpToStepIndex(sIdx, null);
      }
    });
  });
}

let lastSyncedConfigSig = "";

async function openConfigFileEditor() {
  const res = await apiPost("/api/config/open", {});
  if (res.error) {
    alert(res.error);
    return;
  }
  setStatus(t("settings.configOpened"));
}

async function syncConfigFromDisk() {
  if ($("settingsModal")?.style.display === "none") return;
  try {
    const fileRes = await apiGet("/api/config/file");
    if (!fileRes || !fileRes.ok) return;
    const sig = fileRes.content || "";
    if (!sig || sig === lastSyncedConfigSig) return;
    lastSyncedConfigSig = sig;

    const [auditCfg, trCfg] = await Promise.all([
      apiGet("/api/audit/config"),
      apiGet("/api/translate/config"),
    ]);
    if (fileRes.config?.general) {
      applyGeneralState(fileRes.config.general);
      generalSavedSnapshot = captureGeneralState();
    }
    if (auditCfg && !auditCfg.error) applyAuditConfigToDraft(auditCfg);
    if (trCfg && !trCfg.error) applyTranslateConfigToUI(trCfg);
  } catch (_e) {}
}

async function saveGeneralConfig() {
  const snapshot = captureGeneralState();
  const res = await apiPost("/api/config/general", snapshot);
  if (res.error) {
    alert(res.error);
    return;
  }
  generalSavedSnapshot = { ...snapshot };
  setStatus(t("settings.generalSaved"));
}

async function saveConfigFile() {
  const raw = $("configFileTextarea")?.value || "";
  try {
    JSON.parse(raw);
  } catch (err) {
    alert(t("settings.configInvalidJson", { msg: err.message }));
    return;
  }
  const res = await apiPost("/api/config/file", { content: raw });
  if (res.error) {
    alert(res.error);
    return;
  }
  if ($("configFilePathText")) $("configFilePathText").textContent = res.path || "";
  if ($("configFileTextarea")) $("configFileTextarea").value = res.content || raw;
  if (res.general) {
    applyGeneralState(res.general);
    generalSavedSnapshot = captureGeneralState();
  }
  if (res.audit) applyAuditConfigToDraft(res.audit);
  if (res.translate) applyTranslateConfigToUI(res.translate);
  setStatus(t("settings.configSaved"));
}

function syncDisplayPrefControls() {
  if ($("defaultViewSelect")) $("defaultViewSelect").value = viewMode;
  if ($("defaultDensitySelect")) $("defaultDensitySelect").value = densityMode;
  if ($("defaultScaleSelect")) $("defaultScaleSelect").value = scaleMode;
}

let activeMainStage = "trace";

function setMainStage(stage) {
  activeMainStage = stage;
  if ($("traceStage")) $("traceStage").style.display = stage === "trace" ? "flex" : "none";
  if ($("homeStage")) $("homeStage").style.display = stage === "home" ? "flex" : "none";
  if ($("explorerStage")) $("explorerStage").style.display = stage === "explorer" ? "flex" : "none";

  $("openHomeBtn")?.classList.toggle("active", stage === "home");
  $("openExplorerBtn")?.classList.toggle("active", stage === "explorer");

  const disp = stage === "trace" ? "inline-flex" : "none";
  $("refreshTrajBtn").style.display = disp;
  $("toggleInspectorBtn").style.display = disp;

  if (stage !== "trace") {
    $("trajTitle").textContent = stage === "explorer" ? t("sidebar.explorerAria") : "";
    $("stageMetaPills").style.display = "none";
    $("trajInfoPopover").style.display = "none";
    if ($("clearHlBtn")) $("clearHlBtn").style.display = "none";
    if ($("statusText")) $("statusText").style.display = "none";
    setInspectorOpen(false);
  } else if (currentData) {
    $("trajTitle").textContent = getSessionDisplayName(currentData.run_id, currentData.name);
    $("trajTitle").title = currentData.name && currentData.name !== currentData.run_id
      ? `${currentData.name} · ${currentData.run_id}`
      : currentData.run_id;
    if ($("clearHlBtn")) $("clearHlBtn").style.display = activeHighlight ? "inline-flex" : "none";
    renderStageMeta(currentData);
  }
}

function showHomeStage(show) {
  setMainStage(show ? "home" : "trace");
}

let explorerMode = "search";
let explorerFacets = { key_fields: [], tool_fields: [] };
let explorerFilters = new Map();
let explorerCollapsedFields = new Set();
let explorerPatternsCache = null;

function buildExplorerFiltersObj() {
  const out = {};
  explorerFilters.forEach((vals, field) => {
    if (vals && vals.size) out[field] = Array.from(vals);
  });
  return out;
}

function toggleExplorerFilter(field, value) {
  const f = String(field || "").trim();
  const v = String(value || "").trim();
  if (!f || !v) return;
  if (!explorerFilters.has(f)) explorerFilters.set(f, new Set());
  const set = explorerFilters.get(f);
  if (set.has(v)) {
    set.delete(v);
    if (!set.size) explorerFilters.delete(f);
  } else {
    set.add(v);
  }
  renderExplorerFilterChips();
  renderExplorerFacets();
  if (explorerMode === "patterns") runExplorerPatterns();
  else if (explorerMode === "search") runExplorerSearch();
}

function renderExplorerFilterChips() {
  const el = $("explorerActiveFilters");
  if (!el) return;
  const chips = [];
  explorerFilters.forEach((vals, field) => {
    vals.forEach((val) => {
      chips.push(
        `<span class="explorer-filter-chip">${esc(field)}=${esc(val)}<button type="button" data-rm-f="${esc(field)}" data-rm-v="${esc(val)}">×</button></span>`
      );
    });
  });
  if (!chips.length) {
    el.style.display = "none";
    el.innerHTML = "";
    return;
  }
  el.style.display = "flex";
  el.innerHTML = `${chips.join("")}<button type="button" id="clearExplorerFiltersBtn" class="btn-ghost btn-xs">${esc(t("explorer.clearFilters"))}</button>`;
  el.querySelectorAll("[data-rm-f]").forEach((btn) => {
    btn.addEventListener("click", () => toggleExplorerFilter(btn.getAttribute("data-rm-f"), btn.getAttribute("data-rm-v")));
  });
  $("clearExplorerFiltersBtn")?.addEventListener("click", () => {
    explorerFilters.clear();
    renderExplorerFilterChips();
    renderExplorerFacets();
    if (explorerMode === "patterns") runExplorerPatterns();
    else if (explorerMode === "search") runExplorerSearch();
  });
}

function renderExplorerFacets() {
  const el = $("explorerFacetList");
  if (!el) return;
  const qField = ($("explorerFacetSearch")?.value || "").trim().toLowerCase();

  const renderGroup = (title, fields) => {
    const filteredFields = (fields || []).filter((f) => {
      if (!f.values || !f.values.length) return false;
      return !qField || f.field.toLowerCase().includes(qField);
    });
    if (!filteredFields.length) return "";
    return `<div>
      <div class="facet-group-title">${esc(title)}</div>
      ${filteredFields
        .map((f) => {
          const isCollapsed = explorerCollapsedFields.has(f.field);
          const valsHtml = isCollapsed
            ? ""
            : `<div class="facet-vals">${f.values
                .map((v) => {
                  const isAct = explorerFilters.get(f.field)?.has(String(v.value));
                  return `<div class="facet-val-row ${isAct ? "active" : ""}">
                    <span class="facet-val-name" title="${esc(v.value)}">${esc(v.value)}</span>
                    <span class="facet-val-right">
                      <span class="facet-val-count">${v.count}</span>
                      <button type="button" class="facet-plus-f" data-f-name="${esc(f.field)}" data-f-val="${esc(v.value)}" title="+Filter">+F</button>
                    </span>
                  </div>`;
                })
                .join("")}</div>`;
          return `<div class="facet-field-card">
            <button type="button" class="facet-field-head" data-toggle-facet="${esc(f.field)}">
              <span>${isCollapsed ? "▸" : "▾"} ${esc(f.field)}</span>
              <span class="muted-caption">${f.cardinality}</span>
            </button>
            ${valsHtml}
          </div>`;
        })
        .join("")}
    </div>`;
  };

  el.innerHTML =
    renderGroup(t("explorer.keyFieldsGroup"), explorerFacets.key_fields) +
    renderGroup(t("explorer.toolFieldsGroup"), explorerFacets.tool_fields);

  el.querySelectorAll("[data-toggle-facet]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const f = btn.getAttribute("data-toggle-facet");
      if (explorerCollapsedFields.has(f)) explorerCollapsedFields.delete(f);
      else explorerCollapsedFields.add(f);
      renderExplorerFacets();
    });
  });
  el.querySelectorAll(".facet-plus-f").forEach((btn) => {
    btn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      toggleExplorerFilter(btn.getAttribute("data-f-name"), btn.getAttribute("data-f-val"));
    });
  });
}

function updateExplorerTelemetryPills(itemsList) {
  const el = $("explorerTelemetryPills");
  if (!el) return;
  el.innerHTML = (itemsList || [])
    .map(([txt, accent]) => `<span class="pill ${accent ? "accent" : ""}">${esc(txt)}</span>`)
    .join("");
}

async function jumpToExplorerHit(runId, stepIdx) {
  if (!runId) return;
  setMainStage("trace");
  if (runId !== currentRunId) {
    await selectTrajectory(runId);
  }
  if (Number.isFinite(stepIdx) && stepIdx >= 0) {
    jumpToStepIndex(stepIdx);
  }
}

async function runExplorerSearch() {
  const listEl = $("explorerEventsList");
  const query = ($("explorerQueryInput")?.value || "").trim();
  const onlyErrors = Boolean($("explorerOnlyErrCheck")?.checked);
  const res = await apiPost("/api/explorer/search", {
    query,
    filters: buildExplorerFiltersObj(),
    only_errors: onlyErrors,
    limit: 120,
  });
  if (res.error) {
    if (listEl) listEl.innerHTML = `<div class="empty-hint">${esc(res.error)}</div>`;
    return;
  }
  if (res.facets) {
    explorerFacets = res.facets;
    renderExplorerFacets();
  }
  updateExplorerTelemetryPills([
    [`${res.matched_count} / ${res.total_events} events`, true],
    [`${res.elapsed_ms} ms`, false],
    [res.backend || "sqlite_fts", false],
  ]);

  const events = res.events || [];
  if (!events.length) {
    listEl.innerHTML = `<div class="empty-hint">${esc(t("explorer.emptyEvents"))}</div>`;
    return;
  }
  listEl.innerHTML = events
    .map((ev) => {
      const cls = ev.is_error ? "is-err" : ev.kind === "action" ? "is-tool" : "is-ok";
      return `<div class="explorer-event-row ${cls}" data-exp-run="${esc(ev.run_id)}" data-exp-step="${ev.step_index}" role="button" tabindex="0">
        <div class="explorer-event-meta">
          <span class="explorer-event-run">${esc(getSessionDisplayName(ev.run_id, ev.name))}</span>
          <span class="pill">#${ev.step_index}</span>
          <span class="pill">${esc(ev.tool_name || ev.role)}</span>
          ${ev.is_error ? `<span class="ledger-status-pill err">ERR</span>` : ""}
          <span class="muted-caption">${esc(ev.agent_type)} · ${esc(ev.model)}</span>
        </div>
        <div class="explorer-event-snippet">${esc(ev.snippet || ev.target || "")}</div>
      </div>`;
    })
    .join("");

  listEl.querySelectorAll(".explorer-event-row").forEach((row) => {
    row.addEventListener("click", () => {
      jumpToExplorerHit(row.getAttribute("data-exp-run"), Number(row.getAttribute("data-exp-step")));
    });
  });
}

function formatPatternTemplateHtml(tmpl) {
  return esc(tmpl).replace(
    /&lt;(PATH|NUM|STR|URL|HEX|TS|EMPTY)&gt;/g,
    '<span class="pattern-var-pill">&lt;$1&gt;</span>'
  );
}

async function runExplorerPatterns() {
  const listEl = $("explorerPatternsList");
  const scope = $("explorerPatternScope")?.value || "errors";
  const query = ($("explorerPatternFilterInput")?.value || "").trim();
  const res = await apiPost("/api/explorer/patterns", {
    query,
    filters: buildExplorerFiltersObj(),
    scope,
    max_patterns: 50,
  });
  if (res.error) {
    if (listEl) listEl.innerHTML = `<div class="empty-hint">${esc(res.error)}</div>`;
    return;
  }
  if (res.facets) {
    explorerFacets = res.facets;
    renderExplorerFacets();
  }
  explorerPatternsCache = res;
  updateExplorerTelemetryPills([
    [`${res.pattern_count} patterns`, true],
    [`${res.total_scanned} scanned`, false],
    [`${res.elapsed_ms} ms`, false],
  ]);

  const patterns = res.patterns || [];
  if (!patterns.length) {
    listEl.innerHTML = `<div class="empty-hint">${esc(t("explorer.emptyPatterns"))}</div>`;
    return;
  }
  listEl.innerHTML = patterns
    .map((p) => {
      const barsHtml = (p.mini_bars || [])
        .map((h) => `<div class="pattern-spark-bar" style="height:${Math.max(12, Math.round(h * 100))}%"></div>`)
        .join("");
      const lvlBadge =
        p.level === "error"
          ? `<span class="ledger-status-pill err">ERR</span>`
          : `<span class="pill">${esc(p.top_tool || p.level)}</span>`;
      const samplesHtml = (p.samples || [])
        .map(
          (s) => `<button type="button" class="pattern-sample-btn" data-exp-run="${esc(s.run_id)}" data-exp-step="${s.step_index}">
            <b>${esc(getSessionDisplayName(s.run_id, s.name))}</b>
            <span>#${s.step_index}</span>
            <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(s.snippet)}</span>
          </button>`
        )
        .join("");
      return `<div class="pattern-row" data-pat-id="${esc(p.pattern_id)}">
        <div class="pattern-row-head">
          <div class="pattern-count-col">
            <div class="pattern-count-num">${p.count}</div>
            <div class="pattern-count-pct">${p.pct}% · ${p.run_count} runs</div>
          </div>
          <div class="pattern-spark" aria-hidden="true">${barsHtml}</div>
          ${lvlBadge}
          <div class="pattern-template">${formatPatternTemplateHtml(p.template)}</div>
        </div>
        <div class="pattern-samples" style="display:none">${samplesHtml}</div>
      </div>`;
    })
    .join("");

  listEl.querySelectorAll(".pattern-row-head").forEach((head) => {
    head.addEventListener("click", () => {
      const samples = head.parentElement?.querySelector(".pattern-samples");
      if (samples) samples.style.display = samples.style.display === "none" ? "flex" : "none";
    });
  });
  listEl.querySelectorAll(".pattern-sample-btn").forEach((btn) => {
    btn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      jumpToExplorerHit(btn.getAttribute("data-exp-run"), Number(btn.getAttribute("data-exp-step")));
    });
  });
}

async function runExplorerSql() {
  const outEl = $("explorerSqlResult");
  const sql = ($("explorerSqlInput")?.value || "").trim();
  if (!sql || !outEl) return;
  const res = await apiPost("/api/explorer/sql", { sql, max_rows: 200 });
  if (res.error) {
    outEl.innerHTML = `<div class="diff-alert high">${esc(res.error)}</div>`;
    return;
  }
  updateExplorerTelemetryPills([
    [`${res.row_count} rows${res.truncated ? "+" : ""}`, true],
    [`${res.elapsed_ms} ms`, false],
    ["DuckDB SQL", false],
  ]);

  const cols = res.columns || [];
  const rows = res.rows || [];
  if (!cols.length) {
    outEl.innerHTML = `<div class="empty-hint">OK</div>`;
    return;
  }
  const runColIdx = cols.indexOf("run_id");
  const stepColIdx = cols.indexOf("step_index");
  outEl.innerHTML = `<div class="explorer-sql-table-wrap">
    <table class="explorer-sql-table">
      <thead><tr>${cols.map((c) => `<th>${esc(c)}</th>`).join("")}</tr></thead>
      <tbody>
        ${rows
          .map((r, rIdx) => {
            const rid = runColIdx >= 0 ? String(r[runColIdx] || "") : "";
            const sIdx = stepColIdx >= 0 ? Number(r[stepColIdx]) : 0;
            const cls = rid ? 'class="explorer-sql-row-click"' : "";
            return `<tr ${cls} data-sql-row="${rIdx}" data-exp-run="${esc(rid)}" data-exp-step="${Number.isFinite(sIdx) ? sIdx : 0}">
              ${r.map((cell) => `<td>${cell === null || cell === undefined ? '<span class="muted-caption">null</span>' : esc(String(cell))}</td>`).join("")}
            </tr>`;
          })
          .join("")}
      </tbody>
    </table>
  </div>`;

  outEl.querySelectorAll(".explorer-sql-row-click").forEach((tr) => {
    tr.addEventListener("click", () => {
      jumpToExplorerHit(tr.getAttribute("data-exp-run"), Number(tr.getAttribute("data-exp-step")));
    });
  });
}

let explorerSavedViews = [];
let activeSavedViewId = null;

function renderExplorerSavedViews() {
  const listEl = $("explorerSavedList");
  if (!listEl) return;
  listEl.innerHTML = (explorerSavedViews || [])
    .map((v) => {
      const isAct = activeSavedViewId === v.id;
      const delBtn = v.builtin
        ? ""
        : `<button type="button" class="explorer-saved-del" data-del-sv="${esc(v.id)}" title="${esc(t("explorer.deleteSavedView"))}">×</button>`;
      return `<div class="explorer-saved-pill ${isAct ? "active" : ""}" data-sv-id="${esc(v.id)}" role="button" tabindex="0">
        <span>${esc(v.name)}</span>
        ${delBtn}
      </div>`;
    })
    .join("");

  listEl.querySelectorAll("[data-sv-id]").forEach((pill) => {
    pill.addEventListener("click", (ev) => {
      if (ev.target && ev.target.closest("[data-del-sv]")) return;
      const vid = pill.getAttribute("data-sv-id");
      const view = explorerSavedViews.find((x) => x.id === vid);
      if (view) applyExplorerSavedView(view);
    });
    pill.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter" || ev.key === " ") {
        ev.preventDefault();
        const vid = pill.getAttribute("data-sv-id");
        const view = explorerSavedViews.find((x) => x.id === vid);
        if (view) applyExplorerSavedView(view);
      }
    });
  });

  listEl.querySelectorAll("[data-del-sv]").forEach((btn) => {
    btn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      deleteExplorerSavedView(btn.getAttribute("data-del-sv"));
    });
  });
}

async function loadExplorerSavedViews() {
  try {
    const res = await apiGet("/api/explorer/saved-views");
    if (res && Array.isArray(res.views)) {
      explorerSavedViews = res.views;
      renderExplorerSavedViews();
    }
  } catch (err) {
    console.warn("loadExplorerSavedViews failed:", err);
  }
}

function applyExplorerSavedView(view) {
  if (!view) return;
  activeSavedViewId = view.id || null;
  explorerFilters.clear();
  const vf = view.filters && typeof view.filters === "object" ? view.filters : {};
  Object.entries(vf).forEach(([fk, vals]) => {
    if (Array.isArray(vals) && vals.length) {
      explorerFilters.set(fk, new Set(vals.map((x) => String(x))));
    }
  });
  if ($("explorerQueryInput")) $("explorerQueryInput").value = view.query || "";
  if ($("explorerOnlyErrCheck")) $("explorerOnlyErrCheck").checked = Boolean(view.only_errors);
  if ($("explorerPatternScope")) $("explorerPatternScope").value = view.pattern_scope || "errors";
  if ($("explorerPatternFilterInput")) $("explorerPatternFilterInput").value = view.pattern_filter || "";
  if (view.sql && $("explorerSqlInput")) $("explorerSqlInput").value = view.sql;
  renderExplorerFilterChips();
  renderExplorerFacets();
  renderExplorerSavedViews();
  switchExplorerMode(view.mode || "search");
}

async function saveCurrentExplorerView(name) {
  const cleanName = String(name || "").trim();
  if (!cleanName) return;
  const res = await apiPost("/api/explorer/saved-views", {
    name: cleanName,
    mode: explorerMode,
    query: ($("explorerQueryInput")?.value || "").trim(),
    only_errors: Boolean($("explorerOnlyErrCheck")?.checked),
    pattern_scope: $("explorerPatternScope")?.value || "errors",
    pattern_filter: ($("explorerPatternFilterInput")?.value || "").trim(),
    sql: $("explorerSqlInput")?.value || "",
    filters: buildExplorerFiltersObj(),
  });
  if (res.error) {
    alert(res.error);
    return;
  }
  explorerSavedViews = res.views || [];
  activeSavedViewId = res.view?.id || null;
  renderExplorerSavedViews();
  if ($("explorerSaveInline")) $("explorerSaveInline").style.display = "none";
  if ($("saveExplorerViewBtn")) $("saveExplorerViewBtn").style.display = "";
  setStatus(t("explorer.savedViewToast", { name: cleanName }));
}

async function deleteExplorerSavedView(id) {
  if (!id) return;
  const res = await apiPost("/api/explorer/saved-views/delete", { id });
  if (res.error) {
    alert(res.error);
    return;
  }
  explorerSavedViews = res.views || [];
  if (activeSavedViewId === id) activeSavedViewId = null;
  renderExplorerSavedViews();
}

function switchExplorerMode(mode) {
  explorerMode = ["search", "patterns", "sql"].includes(mode) ? mode : "search";
  document.querySelectorAll("#explorerModeGroup [data-emode]").forEach((btn) => {
    btn.classList.toggle("active", btn.getAttribute("data-emode") === explorerMode);
  });
  if ($("explorerModeSearch")) $("explorerModeSearch").style.display = explorerMode === "search" ? "flex" : "none";
  if ($("explorerModePatterns")) $("explorerModePatterns").style.display = explorerMode === "patterns" ? "flex" : "none";
  if ($("explorerModeSql")) $("explorerModeSql").style.display = explorerMode === "sql" ? "flex" : "none";
  if (explorerMode === "search") runExplorerSearch();
  else if (explorerMode === "patterns") runExplorerPatterns();
  else if (explorerMode === "sql") runExplorerSql();
}

let goldenDatasets = [];

async function loadGoldenDatasets(renderModalIfOpen = true) {
  try {
    const res = await apiGet("/api/datasets");
    if (res && Array.isArray(res.datasets)) {
      goldenDatasets = res.datasets;
      renderManualReviewTab();
      if (renderModalIfOpen && $("datasetsModal")?.style.display !== "none") {
        renderDatasetsModal();
      }
    }
  } catch (err) {
    console.warn("loadGoldenDatasets failed:", err);
  }
}

function verdictPillClass(v) {
  if (v === "fail") return "err";
  if (v === "pass") return "ok";
  if (v === "needs_followup") return "warn";
  return "";
}

function renderDatasetsModal() {
  const wrap = $("datasetsListContainer");
  if (!wrap) return;
  if (!goldenDatasets.length) {
    wrap.innerHTML = `<div class="empty-hint">${esc(t("dataset.emptyList"))}</div>`;
    return;
  }
  wrap.innerHTML = goldenDatasets
    .map((ds) => {
      const vc = ds.verdict_counts || {};
      const itemsHtml = (ds.items || [])
        .map(
          (it) => `<div class="dataset-item-row">
            <div class="dataset-item-left">
              <button type="button" class="dataset-item-jump" data-ds-jump="${esc(it.run_id)}">${esc(getSessionDisplayName(it.run_id))}</button>
              <span class="ledger-status-pill ${verdictPillClass(it.verdict)}">${esc(it.verdict)}</span>
              <span class="muted-caption">${esc(it.agent_type)} · ${it.step_count} steps${it.bookmark_count ? ` · ${it.bookmark_count}★` : ""}</span>
            </div>
            <button type="button" class="btn-ghost btn-xs" data-ds-rm-ds="${esc(ds.id)}" data-ds-rm-run="${esc(it.run_id)}" title="Remove">×</button>
          </div>`
        )
        .join("");

      return `<div class="dataset-card">
        <div class="dataset-card-head">
          <div>
            <div class="dataset-card-title">
              <span>${esc(ds.name)}</span>
              <span class="pill accent">v${Number(ds.version || 1)}</span>
              <span class="pill">${esc(t("dataset.itemsCount", { count: ds.item_count || 0 }))}</span>
            </div>
            ${ds.description ? `<div class="muted-caption" style="margin-top:3px">${esc(ds.description)}</div>` : ""}
          </div>
          <div class="dataset-card-actions">
            <button type="button" class="btn-sm" data-ds-export="jsonl" data-ds-id="${esc(ds.id)}">${esc(t("dataset.exportJsonl"))}</button>
            <button type="button" class="btn-sm" data-ds-export="parquet" data-ds-id="${esc(ds.id)}">${esc(t("dataset.exportParquet"))}</button>
            <button type="button" class="btn-ghost btn-xs" data-ds-del="${esc(ds.id)}" title="${esc(t("dataset.deleteBtn"))}">×</button>
          </div>
        </div>
        <div class="dataset-meta-row">
          ${vc.fail ? `<span class="ledger-status-pill err">fail ${vc.fail}</span>` : ""}
          ${vc.needs_followup ? `<span class="ledger-status-pill warn">followup ${vc.needs_followup}</span>` : ""}
          ${vc.pass ? `<span class="ledger-status-pill ok">pass ${vc.pass}</span>` : ""}
          ${vc.pending ? `<span class="pill">pending ${vc.pending}</span>` : ""}
        </div>
        ${itemsHtml ? `<div class="dataset-items-list">${itemsHtml}</div>` : ""}
      </div>`;
    })
    .join("");

  wrap.querySelectorAll("[data-ds-jump]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const rid = btn.getAttribute("data-ds-jump");
      if ($("datasetsModal")) $("datasetsModal").style.display = "none";
      await jumpToExplorerHit(rid, 0);
    });
  });

  wrap.querySelectorAll("[data-ds-rm-run]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const dsId = btn.getAttribute("data-ds-rm-ds");
      const rid = btn.getAttribute("data-ds-rm-run");
      const res = await apiPost("/api/datasets/remove-item", { dataset_id: dsId, run_id: rid });
      if (res.error) return alert(res.error);
      goldenDatasets = res.datasets || [];
      renderDatasetsModal();
      renderManualReviewTab();
    });
  });

  wrap.querySelectorAll("[data-ds-export]").forEach((btn) => {
    btn.addEventListener("click", () => {
      downloadDatasetFile(btn.getAttribute("data-ds-id"), btn.getAttribute("data-ds-export"));
    });
  });

  wrap.querySelectorAll("[data-ds-del]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const dsId = btn.getAttribute("data-ds-del");
      const res = await apiPost("/api/datasets/delete", { dataset_id: dsId });
      if (res.error) return alert(res.error);
      goldenDatasets = res.datasets || [];
      renderDatasetsModal();
      renderManualReviewTab();
    });
  });
}

async function openDatasetsModal() {
  if ($("datasetsModal")) $("datasetsModal").style.display = "flex";
  await loadGoldenDatasets(false);
  renderDatasetsModal();
}

async function promoteRunsToDataset({ datasetId = "", datasetName = "", runIds = null, verdictFilter = null }) {
  const payload = {};
  if (datasetId) payload.dataset_id = datasetId;
  else payload.dataset_name = datasetName || t("dataset.defaultName");
  if (Array.isArray(runIds) && runIds.length) payload.run_ids = runIds;
  if (Array.isArray(verdictFilter) && verdictFilter.length) payload.verdict_filter = verdictFilter;
  const res = await apiPost("/api/datasets/promote", payload);
  if (res.error) {
    alert(res.error);
    return null;
  }
  goldenDatasets = res.datasets || [];
  renderManualReviewTab();
  if ($("datasetsModal")?.style.display !== "none") {
    renderDatasetsModal();
  }
  if ((res.promoted_count || 0) === 0) {
    setStatus(t("dataset.noMatchingRuns"));
  } else {
    setStatus(
      t("dataset.promotedToast", {
        count: res.promoted_count,
        name: res.dataset?.name || payload.dataset_name || "",
        version: res.dataset?.version || 1,
      })
    );
  }
  return res;
}

async function downloadDatasetFile(datasetId, format) {
  if (!datasetId) return;
  try {
    const res = await fetch(
      `${API_BASE}/api/datasets/export?dataset_id=${encodeURIComponent(datasetId)}&format=${encodeURIComponent(format)}`,
      { headers: apiHeaders(), cache: "no-store" }
    );
    if (!res.ok) {
      const errTxt = await res.text();
      alert(errTxt || `Export failed (${res.status})`);
      return;
    }
    const blob = await res.blob();
    const disp = res.headers.get("Content-Disposition") || "";
    const m = disp.match(/filename="([^"]+)"/);
    const filename = m ? m[1] : `dataset.${format === "parquet" ? "parquet" : "jsonl"}`;
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  } catch (err) {
    alert(String(err));
  }
}

async function openExplorerStage() {
  setMainStage("explorer");
  await loadExplorerSavedViews();
  switchExplorerMode(explorerMode);
}

let auditConfigState = {
  base_url: "https://openrouter.ai/api/v1",
  model: "langchain/raven-1:free",
  models: [{ id: "langchain/raven-1:free", label: "Raven-1 Free" }],
  protocol: "auto",
  retry_policy: "default",
  max_context_chars: 120000,
  mock_mode: false,
  has_api_key: false,
  api_key_masked: "",
  is_customized: false,
  active_profile_id: "default",
  diagnosis_profile_id: "default",
  profiles: [],
};
let auditDraftProfiles = [];
let auditDraftActiveId = "default";

function getAuditHostSlug(baseUrl) {
  try {
    const u = new URL((baseUrl || "").trim());
    return u.host || "custom-api";
  } catch (_e) {
    return (baseUrl || "").trim() || "custom-api";
  }
}

function resolveEffectiveAuditProtocol(rawProto, modelName) {
  const p = (rawProto || "auto").toLowerCase();
  if (p === "auto") {
    return String(modelName || "").toLowerCase().includes("raven") ? "decisions" : "chat_completions";
  }
  return p;
}

function getActiveAuditProfileDraft() {
  return auditDraftProfiles.find((p) => p.id === auditDraftActiveId) || auditDraftProfiles[0] || null;
}

function renderAuditConfigUI() {
  const container = $("auditProfilesContainer");
  if (!container) return;

  const chevronSvg = `<svg class="api-profile-chevron" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><polyline points="6 9 12 15 18 9"/></svg>`;
  const editSvg = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 1 1 3 3L7 19l-4 1 1-4Z"/></svg>`;
  const trashSvg = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6M14 11v6"/></svg>`;

  container.innerHTML = auditDraftProfiles
    .map((p, idx) => {
      const slug = getAuditHostSlug(p.base_url);
      const hasEffectiveKey = Boolean((p._newKey || "").trim()) || (p.has_api_key && !p._keyCleared);
      const dotActive = hasEffectiveKey && !p.mock_mode;
      const showMasked = p.has_api_key && !p._keyCleared && !p._keyEditing;

      const modelsHtml = (p.models || [])
        .map((m) => {
          const isAct = m.id === p.model;
          const showSub = m.label && m.label !== m.id;
          return `<div class="api-model-item ${isAct ? "active" : ""}" data-pidx="${idx}" data-model-id="${esc(m.id)}">
            <div class="api-model-main">
              <span class="api-model-id">${esc(m.id)}</span>
              ${showSub ? `<span class="api-model-label">${esc(m.label)}</span>` : ""}
            </div>
            <div class="api-model-item-actions">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><polyline points="9 18 15 12 9 6"/></svg>
              ${p.models.length > 1 ? `<button class="btn-ghost btn-icon api-icon-btn prof-del-model" data-pidx="${idx}" data-del-model="${esc(m.id)}" type="button">${trashSvg}</button>` : ""}
            </div>
          </div>`;
        })
        .join("");

      const dotTitle = p.mock_mode ? "Mock 模式" : (hasEffectiveKey ? "已配置 API Key" : "未配置 API Key");
      return `<details class="api-config-card api-profile-card" data-pidx="${idx}" ${p._open ? "open" : ""}>
        <summary class="api-profile-summary">
          <div class="api-profile-sum-left">
            ${chevronSvg}
            <span class="api-card-title prof-sum-name">${esc(p.name || p.id)}</span>
            <span class="api-card-slug prof-sum-slug">${esc(slug)}</span>
            <span class="api-status-dot prof-sum-dot ${dotActive ? "active" : ""}" title="${esc(dotTitle)}"></span>
          </div>
          <div class="api-profile-sum-right">
            <span class="pill prof-sum-model" style="max-width:160px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(p.model)}</span>
            ${auditDraftProfiles.length > 1 ? `<button class="btn-ghost btn-icon api-icon-btn prof-del-btn" data-pidx="${idx}" type="button" title="${esc(t("settings.deleteProfile"))}">${trashSvg}</button>` : ""}
          </div>
        </summary>

        <div class="api-profile-body">
          <div class="api-field-block">
            <label class="api-field-label">${esc(t("settings.profileName"))}</label>
            <input class="api-field-input prof-name-input" data-pidx="${idx}" value="${esc(p.name || "")}" />
          </div>

          <div class="api-section">
            <div class="api-field-label">
              <span>${esc(t("settings.apiKeyTitle"))}</span>
              <span class="api-help-badge" title="${esc(t("settings.apiKeyDesc"))}">?</span>
            </div>
            <div class="api-key-display" style="display:${showMasked ? "flex" : "none"}">
              <span class="api-key-masked">${esc(p.api_key_masked || "")}</span>
              <button class="btn-ghost btn-icon api-icon-btn prof-edit-key" data-pidx="${idx}" type="button" title="${esc(t("settings.editKeyTitle"))}">${editSvg}</button>
              <button class="btn-ghost btn-icon api-icon-btn prof-del-key" data-pidx="${idx}" type="button" title="${esc(t("settings.deleteKeyTitle"))}">${trashSvg}</button>
            </div>
            <div class="api-key-edit" style="display:${showMasked ? "none" : "block"}">
              <input class="api-field-input prof-key-input" data-pidx="${idx}" type="password" value="${esc(p._newKey || "")}" placeholder="sk-or-v1-... / sk-..." />
            </div>
          </div>

          <div class="api-divider"></div>

          <div class="api-section">
            <div class="api-field-label"><span>${esc(t("settings.modelSection"))}</span></div>
            <div class="api-model-list">${modelsHtml}</div>
            <button class="api-add-btn prof-show-add-model" data-pidx="${idx}" type="button"><span>+</span><span>${esc(t("settings.addModel"))}</span></button>
            <div class="api-add-form" style="display:${p._addingModel ? "flex" : "none"}">
              <input class="api-field-input prof-new-mid" data-pidx="${idx}" placeholder="${esc(t("settings.newModelIdPlaceholder"))}" />
              <input class="api-field-input prof-new-mlbl" data-pidx="${idx}" placeholder="${esc(t("settings.newModelLabelPlaceholder"))}" />
              <div class="form-row" style="justify-content:flex-end">
                <button class="btn-sm prof-cancel-add-model" data-pidx="${idx}" type="button">${esc(t("common.cancel"))}</button>
                <button class="btn-primary btn-sm prof-confirm-add-model" data-pidx="${idx}" type="button">${esc(t("common.confirm"))}</button>
              </div>
            </div>
          </div>

          <div class="api-divider"></div>

          <div class="api-adv-body">
            <div class="api-field-block">
              <label class="api-field-label">${esc(t("settings.apiBaseUrl"))}</label>
              <input class="api-field-input prof-url-input" data-pidx="${idx}" value="${esc(p.base_url || "")}" placeholder="https://openrouter.ai/api/v1" />
            </div>
            <div class="api-adv-grid">
              <div class="api-field-block">
                <label class="api-field-label">${esc(t("settings.protocolTitle"))}</label>
                <select class="api-field-select prof-proto-sel" data-pidx="${idx}">
                  <option value="auto" ${p.protocol === "auto" ? "selected" : ""}>${esc(t("settings.protoAuto"))}</option>
                  <option value="decisions" ${p.protocol === "decisions" ? "selected" : ""}>${esc(t("settings.protoDecisions"))}</option>
                  <option value="chat_completions" ${p.protocol === "chat_completions" ? "selected" : ""}>${esc(t("settings.protoChat"))}</option>
                </select>
              </div>
              <div class="api-field-block">
                <label class="api-field-label">${esc(t("settings.retryPolicy"))}</label>
                <select class="api-field-select prof-retry-sel" data-pidx="${idx}">
                  <option value="default" ${p.retry_policy === "default" ? "selected" : ""}>${esc(t("settings.retryDefault"))}</option>
                  <option value="aggressive" ${p.retry_policy === "aggressive" ? "selected" : ""}>${esc(t("settings.retryAggressive"))}</option>
                  <option value="none" ${p.retry_policy === "none" ? "selected" : ""}>${esc(t("settings.retryNone"))}</option>
                </select>
              </div>
            </div>
            <div class="api-adv-footer">
              <div class="form-row" style="gap:8px">
                <span class="api-field-label">${esc(t("settings.maxCharsTitle"))}</span>
                <input class="settings-pill-input prof-ctx-input" data-pidx="${idx}" type="number" value="${p.max_context_chars || 120000}" style="width:108px" />
              </div>
              <label class="form-row" style="gap:8px;cursor:pointer">
                <span class="api-field-label">${esc(t("settings.mockMode"))}</span>
                <span class="toggle-switch">
                  <input class="prof-mock-chk" data-pidx="${idx}" type="checkbox" ${p.mock_mode ? "checked" : ""} />
                  <span class="toggle-slider"></span>
                </span>
              </label>
            </div>
          </div>
        </div>
      </details>`;
    })
    .join("");

  container.querySelectorAll(".api-profile-card").forEach((det) => {
    det.addEventListener("toggle", () => {
      const idx = Number(det.getAttribute("data-pidx"));
      if (auditDraftProfiles[idx]) auditDraftProfiles[idx]._open = det.open;
    });
  });
  container.querySelectorAll(".prof-del-btn").forEach((btn) => {
    btn.addEventListener("click", (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      const idx = Number(btn.getAttribute("data-pidx"));
      if (auditDraftProfiles.length <= 1) return;
      const removed = auditDraftProfiles.splice(idx, 1)[0];
      if (auditDraftActiveId === removed.id) auditDraftActiveId = auditDraftProfiles[0].id;
      renderAuditConfigUI();
      updateActiveModelChip();
    });
  });
  container.querySelectorAll(".prof-name-input").forEach((inp) => {
    inp.addEventListener("input", () => {
      const idx = Number(inp.getAttribute("data-pidx"));
      const p = auditDraftProfiles[idx];
      if (!p) return;
      p.name = inp.value;
      const card = inp.closest(".api-profile-card");
      const titleEl = card?.querySelector(".prof-sum-name");
      if (titleEl) titleEl.textContent = p.name || p.id;
    });
  });
  container.querySelectorAll(".prof-url-input").forEach((inp) => {
    inp.addEventListener("input", () => {
      const idx = Number(inp.getAttribute("data-pidx"));
      const p = auditDraftProfiles[idx];
      if (!p) return;
      p.base_url = inp.value;
      const card = inp.closest(".api-profile-card");
      const slugEl = card?.querySelector(".prof-sum-slug");
      if (slugEl) slugEl.textContent = getAuditHostSlug(p.base_url);
    });
  });
  container.querySelectorAll(".prof-key-input").forEach((inp) => {
    inp.addEventListener("input", () => {
      const idx = Number(inp.getAttribute("data-pidx"));
      const p = auditDraftProfiles[idx];
      if (!p) return;
      p._newKey = inp.value;
      if (inp.value.trim()) p._keyCleared = false;
      const card = inp.closest(".api-profile-card");
      const dot = card?.querySelector(".prof-sum-dot");
      const hasEff = Boolean(p._newKey.trim()) || (p.has_api_key && !p._keyCleared);
      if (dot) dot.classList.toggle("active", hasEff && !p.mock_mode);
    });
  });
  container.querySelectorAll(".prof-edit-key").forEach((btn) => {
    btn.addEventListener("click", () => {
      const idx = Number(btn.getAttribute("data-pidx"));
      if (!auditDraftProfiles[idx]) return;
      auditDraftProfiles[idx]._keyEditing = true;
      auditDraftProfiles[idx]._keyCleared = false;
      renderAuditConfigUI();
    });
  });
  container.querySelectorAll(".prof-del-key").forEach((btn) => {
    btn.addEventListener("click", () => {
      const idx = Number(btn.getAttribute("data-pidx"));
      if (!auditDraftProfiles[idx]) return;
      auditDraftProfiles[idx]._keyCleared = true;
      auditDraftProfiles[idx]._keyEditing = true;
      auditDraftProfiles[idx]._newKey = "";
      renderAuditConfigUI();
    });
  });
  container.querySelectorAll(".api-model-item").forEach((row) => {
    row.addEventListener("click", () => {
      const idx = Number(row.getAttribute("data-pidx"));
      const mid = row.getAttribute("data-model-id");
      if (!auditDraftProfiles[idx] || !mid) return;
      auditDraftActiveId = auditDraftProfiles[idx].id;
      auditDraftProfiles[idx].model = mid;
      renderAuditConfigUI();
      updateActiveModelChip();
    });
  });
  container.querySelectorAll(".prof-del-model").forEach((btn) => {
    btn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      const idx = Number(btn.getAttribute("data-pidx"));
      const mid = btn.getAttribute("data-del-model");
      const p = auditDraftProfiles[idx];
      if (!p || p.models.length <= 1) return;
      p.models = p.models.filter((x) => x.id !== mid);
      if (p.model === mid) p.model = p.models[0].id;
      renderAuditConfigUI();
      updateActiveModelChip();
    });
  });
  container.querySelectorAll(".prof-show-add-model").forEach((btn) => {
    btn.addEventListener("click", () => {
      const idx = Number(btn.getAttribute("data-pidx"));
      if (!auditDraftProfiles[idx]) return;
      auditDraftProfiles[idx]._addingModel = true;
      renderAuditConfigUI();
    });
  });
  container.querySelectorAll(".prof-cancel-add-model").forEach((btn) => {
    btn.addEventListener("click", () => {
      const idx = Number(btn.getAttribute("data-pidx"));
      if (!auditDraftProfiles[idx]) return;
      auditDraftProfiles[idx]._addingModel = false;
      renderAuditConfigUI();
    });
  });
  container.querySelectorAll(".prof-confirm-add-model").forEach((btn) => {
    btn.addEventListener("click", () => {
      const idx = Number(btn.getAttribute("data-pidx"));
      const p = auditDraftProfiles[idx];
      if (!p) return;
      const card = btn.closest(".api-profile-card");
      const mid = (card?.querySelector(".prof-new-mid")?.value || "").trim();
      if (!mid) return;
      const lbl = (card?.querySelector(".prof-new-mlbl")?.value || "").trim() || mid;
      if (!p.models.some((m) => m.id === mid)) p.models.push({ id: mid, label: lbl });
      p.model = mid;
      p._addingModel = false;
      renderAuditConfigUI();
      updateActiveModelChip();
    });
  });
  container.querySelectorAll(".prof-proto-sel").forEach((sel) => {
    sel.addEventListener("change", () => {
      const idx = Number(sel.getAttribute("data-pidx"));
      if (auditDraftProfiles[idx]) auditDraftProfiles[idx].protocol = sel.value;
    });
  });
  container.querySelectorAll(".prof-retry-sel").forEach((sel) => {
    sel.addEventListener("change", () => {
      const idx = Number(sel.getAttribute("data-pidx"));
      if (auditDraftProfiles[idx]) auditDraftProfiles[idx].retry_policy = sel.value;
    });
  });
  container.querySelectorAll(".prof-ctx-input").forEach((inp) => {
    inp.addEventListener("input", () => {
      const idx = Number(inp.getAttribute("data-pidx"));
      if (auditDraftProfiles[idx]) auditDraftProfiles[idx].max_context_chars = Number(inp.value || 120000);
    });
  });
  container.querySelectorAll(".prof-mock-chk").forEach((chk) => {
    chk.addEventListener("change", () => {
      const idx = Number(chk.getAttribute("data-pidx"));
      const p = auditDraftProfiles[idx];
      if (!p) return;
      p.mock_mode = chk.checked;
      renderAuditConfigUI();
      updateActiveModelChip();
    });
  });
}

function applyAuditConfigToDraft(cfg) {
  auditConfigState = { ...auditConfigState, ...cfg };
  const rawProfiles = Array.isArray(cfg.profiles) && cfg.profiles.length
    ? cfg.profiles
    : [{
        id: "default",
        name: getAuditHostSlug(cfg.base_url),
        base_url: cfg.base_url || "https://openrouter.ai/api/v1",
        model: cfg.model || "langchain/raven-1:free",
        models: cfg.models && cfg.models.length ? cfg.models : [{ id: cfg.model || "langchain/raven-1:free", label: cfg.model || "Raven-1 Free" }],
        protocol: cfg.protocol || "auto",
        retry_policy: cfg.retry_policy || "default",
        max_context_chars: cfg.max_context_chars || 120000,
        mock_mode: Boolean(cfg.mock_mode),
        has_api_key: Boolean(cfg.has_api_key),
        api_key_masked: cfg.api_key_masked || "",
      }];
  auditDraftProfiles = rawProfiles.map((p) => ({
    ...p,
    models: (p.models && p.models.length ? p.models : [{ id: p.model || "langchain/raven-1:free", label: p.model || "Raven-1 Free" }]).map((m) => ({ ...m })),
    _newKey: "",
    _keyEditing: !p.has_api_key,
    _keyCleared: false,
    _open: false,
    _addingModel: false,
  }));
  auditDraftActiveId = cfg.active_profile_id || auditDraftProfiles[0].id;
  if (!selectedDiagProfileId || !auditDraftProfiles.some((p) => p.id === selectedDiagProfileId)) {
    selectedDiagProfileId = auditDraftActiveId;
  }
  renderAuditConfigUI();
  updateActiveModelChip();
}

async function saveAuditConfig() {
  const payload = {
    active_profile_id: auditDraftActiveId,
    diagnosis_profile_id: auditDraftActiveId,
    profiles: auditDraftProfiles.map((p) => {
      const item = {
        id: p.id,
        name: (p.name || p.id).trim(),
        base_url: (p.base_url || "").trim() || "https://openrouter.ai/api/v1",
        model: p.model,
        models: p.models,
        protocol: p.protocol || "auto",
        retry_policy: p.retry_policy || "default",
        max_context_chars: Number(p.max_context_chars) >= 4000 ? Number(p.max_context_chars) : 120000,
        mock_mode: Boolean(p.mock_mode),
        clear_api_key: Boolean(p._keyCleared),
      };
      const tk = (p._newKey || "").trim();
      if (tk) {
        item.api_key = tk;
        item.clear_api_key = false;
      }
      return item;
    }),
  };
  const res = await apiPost("/api/audit/config", payload);
  if (res.error) {
    alert(res.error);
    return;
  }
  selectedDiagProfileId = res.active_profile_id || selectedDiagProfileId;
  applyAuditConfigToDraft(res);
  if (currentData) renderDiagnosisTab(currentData.diagnosis, currentData.reward_scan);
  setStatus(t("settings.auditSaved", { model: res.model }));
}

function getAuditProviderPayload() {
  const p = getActiveAuditProfileDraft();
  return {
    provider_id: "custom",
    profile_id: p?.id || auditConfigState.active_profile_id || "default",
    base_url: (p?.base_url || auditConfigState.base_url || "").trim(),
    protocol: p?.protocol || auditConfigState.protocol || "auto",
    model: p?.model || auditConfigState.model || "langchain/raven-1:free",
    retry_policy: p?.retry_policy || auditConfigState.retry_policy || "default",
    max_context_chars: Number(p?.max_context_chars || auditConfigState.max_context_chars || 120000),
    api_key: (p?._newKey || "").trim(),
    mock_mode: Boolean(p ? p.mock_mode : auditConfigState.mock_mode),
  };
}

function updateActiveModelChip() {
  const p = getActiveAuditProfileDraft();
  const modelName = p?.model || auditConfigState.model || "langchain/raven-1:free";
  const shortModel = modelName.includes("/") ? modelName.split("/").pop() : modelName;
  const isMock = Boolean(p ? p.mock_mode : auditConfigState.mock_mode);
  const label = isMock ? `${shortModel} (Mock)` : shortModel;
  if ($("heroModelPill")) $("heroModelPill").textContent = label;
  const qm = $("quickModelLabel") || $("quickModelBtn");
  if (qm) qm.textContent = t("home.quickModel", { label });
  const dm = $("dockModelLabel") || $("dockModelBtn");
  if (dm) dm.textContent = label;
  updateTelemetry();
}

function renderDockModelMenu(onManage) {
  const menu = $("dockModelMenu");
  if (!menu) return;
  const profiles = auditDraftProfiles.length
    ? auditDraftProfiles
    : [getActiveAuditProfileDraft()].filter(Boolean);
  const showSections = profiles.length > 1;
  const htmlParts = [];

  for (const p of profiles) {
    if (showSections) {
      const secTitle = p.mock_mode ? `${p.name || p.id} (Mock)` : (p.name || p.id);
      htmlParts.push(`<div class="menu-section-label">${esc(secTitle)}</div>`);
    }
    const models = Array.isArray(p.models) && p.models.length
      ? p.models
      : [{ id: p.model || "langchain/raven-1:free", label: p.model || "Raven-1 Free" }];
    for (const m of models) {
      const isActive = p.id === auditDraftActiveId && m.id === p.model;
      const shortId = m.id.includes("/") ? m.id.split("/").pop() : m.id;
      const displayLabel = m.label || shortId;
      htmlParts.push(
        `<button type="button" class="menu-item model-menu-item ${isActive ? "active" : ""}" data-pid="${esc(p.id)}" data-mid="${esc(m.id)}">` +
          `<span class="model-menu-name">${esc(displayLabel)}</span>` +
          `${isActive ? '<span class="model-menu-check">✓</span>' : ""}` +
        `</button>`
      );
    }
  }

  htmlParts.push('<div class="menu-divider"></div>');
  htmlParts.push(`<button type="button" class="menu-item" id="dockModelManageBtn">${esc(t("settings.tab.audit"))}…</button>`);
  menu.innerHTML = htmlParts.join("");

  menu.querySelectorAll(".model-menu-item").forEach((btn) => {
    btn.addEventListener("click", async (e) => {
      e.stopPropagation();
      const pid = btn.getAttribute("data-pid");
      const mid = btn.getAttribute("data-mid");
      const targetProf = auditDraftProfiles.find((x) => x.id === pid);
      if (targetProf) {
        auditDraftActiveId = pid;
        targetProf.model = mid;
        updateActiveModelChip();
        menu.style.display = "none";
        await saveAuditConfig();
      } else {
        menu.style.display = "none";
      }
    });
  });

  const manageBtn = $("dockModelManageBtn");
  if (manageBtn) {
    manageBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      menu.style.display = "none";
      if (typeof onManage === "function") onManage();
    });
  }
}

function onSourceChange() {
  if (!$("sourceSelect")) return;
  const s = $("sourceSelect").value;
  const isLocal = ["auto-file", "claude", "codex", "deepseek", "harness", "local-corpus"].includes(s);
  const isUrl = s === "url";
  const isPaste = s === "paste";
  const isHf = s === "hf";
  const isRemote = ["hf", "agentpile"].includes(s);
  const isDemo = s === "demo";

  if ($("pathInput")) $("pathInput").style.display = isLocal ? "block" : "none";
  if ($("browseBtn")) $("browseBtn").style.display = isLocal ? "inline-flex" : "none";
  if ($("urlInput")) $("urlInput").style.display = isUrl ? "block" : "none";
  if ($("pasteTextarea")) $("pasteTextarea").style.display = isPaste ? "block" : "none";
  if ($("remoteRepoInputs")) $("remoteRepoInputs").style.display = isRemote ? "flex" : "none";
  if ($("hfConfigInput")) $("hfConfigInput").style.display = isHf ? "block" : "none";
  if ($("hfSplitInput")) $("hfSplitInput").style.display = isHf ? "block" : "none";
  if ($("hfDownloadBtn")) $("hfDownloadBtn").style.display = isHf ? "inline-flex" : "none";
  if ($("demoHintText")) $("demoHintText").style.display = isDemo ? "block" : "none";

  if (s === "agentpile" && $("datasetInput")) $("datasetInput").value = "who_and_when";
  if (s === "hf" && $("datasetInput") && $("datasetInput").value === "who_and_when") {
    $("datasetInput").value = "nebius/SWE-agent-trajectories";
  }
}

function apiHeaders(extra = {}) {
  return API_TOKEN ? { ...extra, "X-TrajLens-Token": API_TOKEN } : { ...extra };
}

async function apiGet(path) {
  const res = await fetch(`${API_BASE}${path}`, {
    cache: "no-store",
    headers: apiHeaders(),
  });
  return res.json();
}

async function apiPost(path, payload) {
  const res = await fetch(`${API_BASE}${path}`, {
    method: "POST",
    headers: apiHeaders({ "Content-Type": "application/json" }),
    body: JSON.stringify(payload),
  });
  return res.json();
}

function renderSessionList() {
  const q = $("sidebarSearchInput").value.trim().toLowerCase();

  const filtered = items
    .filter((it) => {
      const meta = getSessionMeta(it.run_id);
      if (trajFilter === "starred" && !meta.starred) return false;
      if (trajFilter === "unaudited" && it.audited) return false;
      if (trajFilter === "audited" && !it.audited) return false;
      const displayName = meta.alias || it.name || it.run_id;
      if (q && !`${displayName} ${it.run_id} ${it.agent_type} ${it.source}`.toLowerCase().includes(q)) return false;
      return true;
    })
    .sort((a, b) => {
      const pa = getSessionMeta(a.run_id).pinned ? 1 : 0;
      const pb = getSessionMeta(b.run_id).pinned ? 1 : 0;
      if (pb !== pa) return pb - pa;
      return 0;
    });

  const hasFilterOrSort = trajFilter !== "all" || trajSort !== "default";
  if ($("cycleFilterBtn")) $("cycleFilterBtn").classList.toggle("has-filter", hasFilterOrSort || sidebarGrouped);
  if ($("sidebarFilterStrip")) {
    const filterNames = { all: "全部", unaudited: "未审查", audited: "已审查", starred: "已收藏" };
    const parts = [];
    if (trajFilter !== "all") parts.push(filterNames[trajFilter] || trajFilter);
    if (parts.length) {
      $("sidebarFilterLabel").textContent = parts.join(" · ");
      $("sidebarFilterStrip").style.display = "flex";
    } else {
      $("sidebarFilterStrip").style.display = "none";
    }
  }

  const countEl = $("sidebarCountBadge");
  if (countEl) {
    countEl.textContent = filtered.length === items.length ? String(items.length) : `${filtered.length}/${items.length}`;
  }

  const el = $("sessionList");
  if (!filtered.length) {
    el.innerHTML = `<div class="empty-hint sidebar-empty-hint">${esc(t("sidebar.empty"))}</div>`;
    return;
  }

  const pinSvg = `<span class="session-badge pin" title="${esc(t("ctx.pin"))}"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 17v5"/><path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z"/></svg></span>`;
  const starSvg = `<span class="session-badge star" title="${esc(t("ctx.star"))}"><svg viewBox="0 0 24 24" fill="currentColor" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/></svg></span>`;
  const moreSvg = `<svg viewBox="0 0 24 24" fill="currentColor" stroke="none"><circle cx="5" cy="12" r="2"/><circle cx="12" cy="12" r="2"/><circle cx="19" cy="12" r="2"/></svg>`;

  const renderItem = (it) => {
    const meta = getSessionMeta(it.run_id);
    const displayName = meta.alias || it.name || it.run_id;
    const mv = it.manual_review?.verdict;
    const mvBadge =
      mv && mv !== "pending"
        ? `<span class="session-manual-dot ${esc(mv)}" title="${esc(mv)}"></span>`
        : "";
    const auditedDot = it.audited
      ? `<span class="audit-mark" title="${esc(t("sidebar.audited"))}"></span>`
      : "";
    const badges = `${meta.pinned ? pinSvg : ""}${meta.starred ? starSvg : ""}`;
    const activeCls = it.run_id === currentRunId ? "active" : "";
    const titleAttr = displayName && displayName !== it.run_id
      ? `${displayName} · ${it.run_id} (${it.agent_type})`
      : `${it.run_id} (${it.agent_type})`;
    return `<div class="session-item ${activeCls}" data-run-id="${esc(it.run_id)}" title="${esc(titleAttr)}" role="button" tabindex="0">
      <span class="session-left">
        <span class="session-id">${esc(displayName)}</span>
      </span>
      <span class="session-right">
        ${mvBadge}${auditedDot}${badges}
        <button type="button" class="session-more-btn" data-more-id="${esc(it.run_id)}" title="更多操作">${moreSvg}</button>
      </span>
    </div>`;
  };

  if (sidebarGrouped) {
    const groups = new Map();
    for (const it of filtered) {
      const gKey = it.agent_type || it.source || "generic";
      if (!groups.has(gKey)) groups.set(gKey, []);
      groups.get(gKey).push(it);
    }
    el.innerHTML = Array.from(groups.entries())
      .map(([gKey, rows]) => {
        const collapsed = sidebarCollapsedGroups.has(gKey);
        return `<div class="session-group">
          <button type="button" class="session-group-head" data-gkey="${esc(gKey)}">
            <span class="session-group-left">
              <span>${collapsed ? "▸" : "▾"}</span>
              <span class="session-group-name">${esc(gKey)}</span>
            </span>
          </button>
          <div class="session-group-items" style="display:${collapsed ? "none" : "flex"}">
            ${rows.map(renderItem).join("")}
          </div>
        </div>`;
      })
      .join("");
  } else {
    el.innerHTML = filtered.map(renderItem).join("");
  }

  el.querySelectorAll(".session-group-head").forEach((gbtn) => {
    gbtn.addEventListener("click", () => {
      const gk = gbtn.getAttribute("data-gkey");
      if (sidebarCollapsedGroups.has(gk)) sidebarCollapsedGroups.delete(gk);
      else sidebarCollapsedGroups.add(gk);
      renderSessionList();
    });
  });

  el.querySelectorAll(".session-item").forEach((row) => {
    const rid = row.getAttribute("data-run-id");
    row.addEventListener("click", (e) => {
      if (e.target.closest(".session-more-btn")) return;
      selectTrajectory(rid);
    });
    row.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        row.click();
      }
    });
    row.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      openTrajContextMenu(rid, e.clientX, e.clientY);
    });
  });

  el.querySelectorAll(".session-more-btn").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      const rid = btn.getAttribute("data-more-id");
      const rect = btn.getBoundingClientRect();
      openTrajContextMenu(rid, rect.right + 4, rect.top);
    });
  });
}

function setCtxItemLabel(btnId, text) {
  const btn = $(btnId);
  if (!btn) return;
  const span = btn.querySelector(".ctx-label");
  if (span) span.textContent = text;
  else btn.textContent = text;
}

function openTrajContextMenu(runId, x, y) {
  closeFloatingMenus();
  contextMenuTargetRunId = runId;
  const meta = getSessionMeta(runId);
  const targetItem = items.find((it) => it.run_id === runId);

  setCtxItemLabel("ctxTranslateBtn", isRunShowingTranslation(runId) ? t("trace.showOriginal") : t("trace.translate"));
  setCtxItemLabel("ctxAuditBtn", t("header.audit"));
  setCtxItemLabel("ctxStarBtn", meta.starred ? t("ctx.unstar") : t("ctx.star"));
  setCtxItemLabel("ctxPinBtn", meta.pinned ? t("ctx.unpin") : t("ctx.pin"));
  setCtxItemLabel("ctxRenameBtn", t("ctx.rename"));
  setCtxItemLabel("ctxMarkUnauditedBtn", t("ctx.markUnaudited"));
  setCtxItemLabel("ctxCopyIdBtn", t("ctx.copyId"));
  setCtxItemLabel("ctxOpenExternalBtn", t("ctx.openInApp"));
  setCtxItemLabel("ctxDeleteBtn", t("ctx.delete"));

  $("ctxStarBtn").classList.toggle("active-flag", meta.starred);
  $("ctxPinBtn").classList.toggle("active-flag", meta.pinned);
  $("ctxMarkUnauditedBtn").disabled = !(targetItem && targetItem.audited);

  const menu = $("trajContextMenu");
  menu.style.display = "flex";
  const w = menu.offsetWidth || 180;
  const h = menu.offsetHeight || 310;
  menu.style.left = `${Math.max(8, Math.min(x, window.innerWidth - w - 8))}px`;
  menu.style.top = `${Math.max(8, Math.min(y, window.innerHeight - h - 8))}px`;
}

function closeFloatingMenus() {
  $("trajContextMenu").style.display = "none";
  $("inspectorMoreMenu").style.display = "none";
  if ($("dockModelMenu")) $("dockModelMenu").style.display = "none";
  if ($("sidebarFilterMenu")) $("sidebarFilterMenu").style.display = "none";
  if ($("trajInfoPopover")) $("trajInfoPopover").style.display = "none";
  if ($("addPluginDropdown")) $("addPluginDropdown").style.display = "none";
}

function renderStageMeta(data) {
  const pillsEl = $("stageMetaPills");
  if (!data || !pillsEl) return;

  const info = data.info || {};
  const agentVal = info.agent || data.agent_type || "generic";
  const modelVal = info.model || "";
  const dsVal = info.dataset || "";
  const fmtVal = info.format || data.format_detected || "";

  const botSvg = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="8" width="16" height="12" rx="3"/><path d="M12 4v4"/><circle cx="12" cy="3" r="1"/><circle cx="9.5" cy="14" r="1" fill="currentColor"/><circle cx="14.5" cy="14" r="1" fill="currentColor"/></svg>`;
  const cpuSvg = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="6" y="6" width="12" height="12" rx="2"/><path d="M9 2v4M15 2v4M9 18v4M15 18v4M2 9h4M2 15h4M18 9h4M18 15h4"/></svg>`;

  const chips = [
    `<span class="meta-chip agent">${botSvg}<span>${esc(agentVal)}</span></span>`,
    modelVal
      ? `<span class="meta-chip model">${cpuSvg}<span>${esc(t("meta.model"))}: ${esc(modelVal)}</span></span>`
      : `<span class="meta-chip model is-unknown">${cpuSvg}<span>${esc(t("meta.model"))}: ${esc(t("meta.unknown"))}</span></span>`,
  ];
  const extraTag = dsVal && dsVal.toLowerCase() !== agentVal.toLowerCase() ? dsVal : fmtVal;
  if (extraTag && extraTag.toLowerCase() !== agentVal.toLowerCase()) {
    chips.push(`<span class="meta-chip dataset">${esc(extraTag)}</span>`);
  }

  pillsEl.innerHTML = chips.join("");
  pillsEl.style.display = "inline-flex";

  const pop = $("trajInfoPopover");
  if (pop && pop.style.display !== "none") {
    renderTrajInfoPopover(data);
  }
}

function renderTrajInfoPopover(data) {
  const pop = $("trajInfoPopover");
  if (!pop || !data) return;
  const info = data.info || {};
  const gt = (data.ground_truth_labels || []).map((l) => `${l.name}: ${l.value}`).join(" · ");
  const rows = [
    [t("meta.sessionId"), data.run_id],
    [t("meta.name"), data.name || ""],
    [t("meta.agent"), info.agent || data.agent_type || "generic"],
    [t("meta.model"), info.model || t("meta.unknown")],
    [t("meta.format"), info.format || data.format_detected || ""],
    [t("meta.dataset"), info.dataset || data.source || ""],
    [t("meta.repo"), info.repo || ""],
    [t("meta.branch"), info.git_branch || ""],
    [t("meta.workspace"), info.cwd || ""],
    [t("meta.version"), info.version || ""],
    [t("meta.labels"), gt],
  ].filter(([_k, v]) => Boolean(v));

  pop.innerHTML = `<div class="info-kv-grid">${rows
    .map(([k, v]) => `<div class="info-k">${esc(k)}</div><div class="info-v">${esc(v)}</div>`)
    .join("")}</div>`;
}

async function loadTrajectories() {
  const payload = {
    source: $("sourceSelect").value,
    path: $("pathInput").value,
    url: $("urlInput").value,
    raw_text: $("pasteTextarea").value,
    dataset: $("datasetInput").value,
    config: $("hfConfigInput").value || "auto",
    split: $("hfSplitInput").value || "auto",
    limit: Number($("limitInput").value || 10),
    redact: $("redactCheck").checked,
  };
  setStatus(t("status.loading"));
  const res = await apiPost("/api/load", payload);
  if (res.error) {
    setStatus(t("status.loadFailed"));
    alert(res.error);
    return;
  }
  items = res.items || [];
  currentRunId = items.length ? items[0].run_id : null;
  renderSessionList();
  setStatus(t("status.ready"));
  if (currentRunId) {
    await selectTrajectory(currentRunId);
  } else {
    showHomeStage(false);
    $("timelineContainer").innerHTML = `<div class="empty-hint">${esc(t("home.emptyAfterLoad"))}</div>`;
  }
}

async function downloadHfShards() {
  const dataset = $("datasetInput").value.trim();
  if (!dataset) return;
  let localDir = "";
  if (window.electronAPI?.pickPath) {
    localDir = (await window.electronAPI.pickPath("directory")) || "";
  } else {
    localDir = prompt(t("home.promptSaveDir"), "./hf_downloads") || "";
  }
  if (!localDir) return;

  setStatus(t("status.downloading"));
  const res = await apiPost("/api/hf/download", {
    dataset,
    local_dir: localDir,
    max_files: 2,
    limit: Number($("limitInput").value || 10),
    redact: $("redactCheck").checked,
    auto_load: true,
  });
  if (res.error) {
    setStatus(t("status.downloadFailed"));
    alert(res.error);
    return;
  }
  items = res.items || items;
  currentRunId = items.length ? items[0].run_id : null;
  renderSessionList();
  setStatus(t("status.ready"));
  if (currentRunId) await selectTrajectory(currentRunId);
}

async function selectTrajectory(runId) {
  const isSwitch = runId !== currentRunId;
  const reqSeq = ++selectRequestSeq;
  currentRunId = runId;
  activeHighlight = null;
  rowOpenOverrides = new Map();
  stepDetailModeByKey = new Map();
  resetCurrentViewState();
  if (isSwitch) $("stepSearchInput").value = "";
  $("clearHlBtn").style.display = "none";
  renderSessionList();

  let data;
  try {
    data = await apiGet(`/api/trajectory?run_id=${encodeURIComponent(runId)}`);
  } catch (err) {
    if (reqSeq === selectRequestSeq) setStatus(String(err));
    return;
  }
  if (reqSeq !== selectRequestSeq) return;

  if (data.error) {
    try {
      const listRes = await apiGet("/api/trajectories");
      if (reqSeq !== selectRequestSeq) return;
      if (Array.isArray(listRes.items)) {
        items = listRes.items;
        if (!items.some((it) => it.run_id === runId)) {
          if (items.length > 0) {
            await selectTrajectory(items[0].run_id);
          } else {
            currentRunId = null;
            currentData = null;
            renderSessionList();
            showHomeStage(true);
          }
          return;
        }
      }
    } catch (_e) {}
    setStatus(data.error);
    return;
  }

  currentData = data;
  showHomeStage(false);
  renderSessionList();
  $("trajTitle").textContent = getSessionDisplayName(data.run_id, data.name);
  $("trajTitle").title = data.name && data.name !== data.run_id
    ? `${data.name} · ${data.run_id}`
    : data.run_id;
  renderStageMeta(data);

  updateTelemetry();
  updateTranslationControls();
  renderTimeline();
  $("timelineContainer").scrollTop = 0;
  renderAnalysis(data.audit);
  renderDiagnosisTab(data.diagnosis, data.reward_scan);
  renderBehavioralDiffTab(data.behavior_diff || null);
  renderEfficiencyTab(data.efficiency);
  renderManualReviewTab();
  setInspectorOpen(false);
  if (inspectorTab === "diff" && getEffectiveUiSlots().inspector_tabs?.includes("diff") && !data.behavior_diff) {
    loadBehavioralDiff();
  }
}

function getVisibleSet(runId) {
  if (!runId) return new Set();
  if (!visibleTranslatedStepsByRun.has(runId)) {
    visibleTranslatedStepsByRun.set(runId, new Set());
  }
  return visibleTranslatedStepsByRun.get(runId);
}

function isRunShowingTranslation(runId) {
  return getVisibleSet(runId).size > 0;
}

function getTranslatedStepText(stepIndices) {
  const trSteps = currentData?.translation?.steps || {};
  for (const idx of stepIndices) {
    const val = trSteps[String(idx)];
    if (val) return val;
  }
  return null;
}

function isStepShowingTranslation(stepIndices) {
  const vis = getVisibleSet(currentRunId);
  const trSteps = currentData?.translation?.steps || {};
  return stepIndices.some((idx) => vis.has(String(idx)) && Boolean(trSteps[String(idx)]));
}

function updateTranslationControls() {
  const btn = $("translateBtn");
  if (!btn) return;
  btn.textContent = isRunShowingTranslation(currentRunId)
    ? t("trace.showOriginal")
    : t("trace.translate");
}

async function refreshCurrentTrajectory() {
  const rid = currentRunId;
  if (!rid) return;
  snapshotActiveViewState();
  const btn = $("refreshTrajBtn");
  if (btn) {
    btn.classList.add("is-spinning");
    btn.disabled = true;
  }
  setStatus(t("status.refreshing"));
  let res;
  try {
    res = await apiPost("/api/trajectory/refresh", { run_id: rid });
  } finally {
    if (btn) {
      btn.classList.remove("is-spinning");
      btn.disabled = false;
    }
  }
  if (currentRunId !== rid) return;
  if (!res || res.error) {
    setStatus(t("status.ready"));
    if (res && res.error) alert(res.error);
    return;
  }
  items = res.items || items;
  if (res.trajectory) {
    const data = res.trajectory;
    currentData = data;
    activeHighlight = null;
    rowOpenOverrides = new Map();
    stepDetailModeByKey = new Map();
    $("clearHlBtn").style.display = "none";
    showHomeStage(false);
    renderSessionList();
    $("trajTitle").textContent = getSessionDisplayName(data.run_id, data.name);
    $("trajTitle").title = data.name && data.name !== data.run_id
      ? `${data.name} · ${data.run_id}`
      : data.run_id;
    renderStageMeta(data);
    updateTelemetry();
    updateTranslationControls();
    renderTimeline();
    renderAnalysis(data.audit);
    renderDiagnosisTab(data.diagnosis, data.reward_scan);
    renderBehavioralDiffTab(data.behavior_diff || null);
    renderEfficiencyTab(data.efficiency);
    renderManualReviewTab();
  }
  setStatus(t("status.refreshed"));
  setTimeout(() => {
    if ($("statusText").textContent === t("status.refreshed")) {
      setStatus(t("status.ready"));
    }
  }, 1600);
}

function getStepsFromState(state) {
  if (!state) return [];
  if (Array.isArray(state)) return state;
  return state.messages || state.input || state.steps || state.trajectory || state.history || [];
}

function updateTelemetry() {
  if (!currentData) {
    $("dockTokensPill").textContent = t("telemetry.steps", { count: 0 });
    return;
  }
  const steps = getStepsFromState(currentData.state);
  $("dockTokensPill").textContent = t("telemetry.steps", { count: steps.length });
}

function renderHighlightableText(text, isTarget) {
  if (!isTarget) return esc(text);
  if (typeof activeHighlight.start === "number" && typeof activeHighlight.end === "number") {
    return highlightCodePoints(text, activeHighlight.start, activeHighlight.end);
  }
  if (activeHighlight.excerpt) {
    return esc(text).replace(esc(activeHighlight.excerpt), `<mark class="ev-mark">${esc(activeHighlight.excerpt)}</mark>`);
  }
  return esc(text);
}

function isErrorText(txt) {
  return /\[ERROR\]|Traceback \(most recent call last\):|\bError:\s|\b(PermissionError|FileNotFoundError|AssertionError)\b/i.test(txt);
}

function extractStepText(step) {
  if (!step || typeof step !== "object") return String(step ?? "");
  if (typeof step.content === "string" && step.content) return step.content;
  if (Array.isArray(step.content)) {
    const parts = step.content
      .map((b) => {
        if (typeof b === "string") return b;
        if (!b || typeof b !== "object") return "";
        if (typeof b.text === "string" && b.text) return b.text;
        if (typeof b.reasoning === "string" && b.reasoning) return b.reasoning;
        if (typeof b.content === "string" && b.content) return b.content;
        return "";
      })
      .filter(Boolean);
    if (parts.length) return parts.join("\n\n");
  }
  if (typeof step.output === "string" && step.output) return step.output;
  if (typeof step.message === "string" && step.message) return step.message;
  if (typeof step.text === "string" && step.text) return step.text;
  if (typeof step.system_prompt === "string" && step.system_prompt) return step.system_prompt;
  return JSON.stringify(step, null, 2);
}

function buildToolOutputsMap(steps) {
  const map = new Map();
  steps.forEach((step, idx) => {
    if (!step || typeof step !== "object") return;
    if (normalizeRawRole(null, step) === "tool") {
      const cid = step.tool_call_id || step.call_id;
      if (cid) map.set(String(cid), { step, idx });
      if (Array.isArray(step.tool_call_ids)) {
        step.tool_call_ids.forEach((id) => {
          if (id) map.set(String(id), { step, idx });
        });
      }
    }
  });
  return map;
}

function isSweAgentObservationStep(step, txt) {
  if (step && step.message_type === "observation") return true;
  if (txt.includes("(Open file:") && txt.includes("(Current directory:")) return true;
  return /\bbash-\$\s*$/.test(txt.trim());
}

function buildLedgerEntries(steps, hlIdx) {
  const irBlocks = Array.isArray(currentData?.conversation_ir) ? currentData.conversation_ir : [];
  const hlPath = String(activeHighlight?.path || "");
  if (irBlocks.length) {
    const entries = [];
    let lastTurnMarked = 0;
    const pushIrEntry = (e) => {
      const isTurnStart = e.turnIndex > 0 && e.turnIndex !== lastTurnMarked;
      if (isTurnStart) lastTurnMarked = e.turnIndex;
      entries.push({ ...e, isTurnStart, key: e.itemId ? `item-${e.itemId}` : `row-${entries.length}` });
    };

    irBlocks.forEach((blk) => {
      if (!blk || typeof blk !== "object") return;
      const bKind = blk.kind;
      if (bKind === "system" || bKind === "user" || bKind === "reply") {
        const itemId = blk.item_id || "";
        const idxs = Array.isArray(blk.source_step_indices) ? blk.source_step_indices : [0];
        const txt = String(blk.text ?? "");
        const isHl = isItemHighlighted(itemId, idxs, hlIdx);
        const isCtx = Boolean(blk.is_context) || txt.trim().startsWith("<system-reminder>");
        const isSys = bKind === "system";
        const isUser = bKind === "user";
        const segClass = isCtx ? "ctx" : isSys ? "sys" : isUser ? "usr" : "ast";
        const roleMeta = getSemanticRoleMeta(bKind, { isContext: isCtx });
        pushIrEntry({
          itemId,
          turnIndex: Number(blk.turn_index || 0),
          lane: isUser || isSys ? "input" : "model",
          segClass,
          badgeClass: roleMeta.badgeClass,
          badgeLabel: roleMeta.label,
          stepIndices: idxs,
          weight: Math.max(24, txt.length),
          isTool: false,
          isError: false,
          summaryHtml: `<span class="ledger-text-preview">${esc(txt.replace(/\s+/g, " "))}</span>`,
          detailHtml: `<pre>${renderHighlightableText(txt, isHl)}</pre>`,
        });
        return;
      }

      if (bKind === "work_group") {
        (blk.items || []).forEach((item) => {
          if (!item || typeof item !== "object") return;
          const itemId = item.item_id || "";
          const idxs = Array.isArray(item.source_step_indices) ? item.source_step_indices : [0];
          const primary = idxs[0] ?? 0;
          const isHl = isItemHighlighted(itemId, idxs, hlIdx);

          if (item.kind === "thought") {
            const txt = String(item.text ?? "");
            const hlField = item.highlight_field || "";
            const targetHl = isHl && (!hlField || hlPath.includes(hlField) || hlIdx === primary);
            const tRole = getSemanticRoleMeta("thought");
            pushIrEntry({
              itemId,
              turnIndex: Number(item.turn_index || 0),
              lane: "model",
              segClass: "rsn",
              badgeClass: tRole.badgeClass,
              badgeLabel: tRole.label,
              stepIndices: idxs,
              weight: Math.max(24, txt.length),
              isTool: false,
              isError: false,
              summaryHtml: `<span class="ledger-text-preview">${esc(txt.replace(/\s+/g, " "))}</span>`,
              detailHtml: `<div class="tool-section-label">${esc(t("trace.detail.thinking"))}</div><pre>${renderHighlightableText(txt, targetHl)}</pre>`,
            });
            return;
          }

          const outIdx = item.output_step_index;
          const hasOut = Boolean(item.has_output) && outIdx !== null && outIdx !== undefined;
          const argsRaw = String(item.input_text ?? "");
          const outText = String(item.output_text ?? "");
          const err = item.status === "error";
          const isArgHl = isHl && (!hasOut || hlIdx === primary || hlPath.includes("args") || hlPath.includes("arguments") || hlPath.includes("input"));
          const isOutHl = isHl && hasOut && (hlIdx === outIdx || hlPath.includes("output") || (!hlPath.includes("args") && !hlPath.includes("arguments")));

          const titleTxt = item.title && item.title !== item.tool_name
            ? `${item.title}${item.subtitle ? ` ${item.subtitle}` : ""}`
            : argsRaw.replace(/\s+/g, " ");

          const actRole = getSemanticRoleMeta("action", { isError: err });
          pushIrEntry({
            itemId,
            turnIndex: Number(item.turn_index || 0),
            lane: "tool",
            segClass: err ? "tool-err" : "tool-ok",
            badgeClass: actRole.badgeClass,
            badgeLabel: actRole.label,
            stepIndices: idxs,
            weight: Math.max(30, argsRaw.length + outText.length),
            isTool: true,
            isError: err,
            summaryHtml: `<span class="ledger-tool-name">${esc(item.tool_name || item.title || "tool")}</span>
              <span class="ledger-tool-args">${esc(titleTxt)}</span>
              ${hasOut ? `<span class="ledger-arrow">→</span><span class="ledger-tool-res ${err ? "err" : ""}">${esc(outText.replace(/\s+/g, " "))}</span>` : ""}`,
            detailHtml: renderFriendlyActionDetail(item, isArgHl, isOutHl),
          });
        });
      }
    });
    return entries;
  }

  const toolOutputsById = buildToolOutputsMap(steps);

  const consumed = new Set();
  const entries = [];
  let turnIndex = 0;
  let lastTurnMarked = 0;
  let seenUserPrompt = false;

  const pushEntry = (e) => {
    const isTurnStart = e.turnIndex > 0 && e.turnIndex !== lastTurnMarked;
    if (isTurnStart) lastTurnMarked = e.turnIndex;
    entries.push({ ...e, isTurnStart, key: `row-${entries.length}` });
  };

  steps.forEach((step, idx) => {
    if (consumed.has(idx)) return;
    if (!step || typeof step !== "object") return;
    const rawRole = String(step.role || step.from || step.author || step.speaker || step.source || step.type || "step");
    const role = normalizeRawRole(rawRole, step);
    const isHl = idx === hlIdx;

    if (role === "system") {
      const txt = String(extractStepText(step) ?? "");
      const isCtx = txt.includes("<system-reminder>");
      pushEntry({
        turnIndex,
        lane: "input",
        segClass: isCtx ? "ctx" : "sys",
        badgeClass: isCtx ? "ctx" : "sys",
        badgeLabel: isCtx ? t("trace.role.context") : t("trace.role.system"),
        stepIndices: [idx],
        weight: Math.max(20, txt.length),
        isTool: false,
        isError: false,
        summaryHtml: `<span class="ledger-text-preview">${esc(txt.replace(/\s+/g, " "))}</span>`,
        detailHtml: `<pre>${renderHighlightableText(txt, isHl)}</pre>`,
      });
      return;
    }

    if (role === "user") {
      const txt = String(extractStepText(step) ?? "");
      if (seenUserPrompt && isSweAgentObservationStep(step, txt)) {
        const err = isErrorText(txt);
        pushEntry({
          turnIndex,
          lane: "tool",
          segClass: err ? "tool-err" : "tool-ok",
          badgeClass: err ? "tool-err" : "tool",
          badgeLabel: t("trace.role.tool"),
          stepIndices: [idx],
          weight: Math.max(24, txt.length),
          isTool: true,
          isError: err,
          summaryHtml: `<span class="ledger-text-preview">${esc(txt.replace(/\s+/g, " "))}</span>`,
          detailHtml: `<pre>${renderHighlightableText(txt, isHl)}</pre>`,
        });
        return;
      }
      const isCtx = txt.trim().startsWith("<system-reminder>");
      if (!isCtx) {
        seenUserPrompt = true;
        turnIndex += 1;
      }
      pushEntry({
        turnIndex,
        lane: "input",
        segClass: isCtx ? "ctx" : "usr",
        badgeClass: isCtx ? "ctx" : "usr",
        badgeLabel: isCtx ? t("trace.role.context") : t("trace.role.user"),
        stepIndices: [idx],
        weight: Math.max(24, txt.length),
        isTool: false,
        isError: false,
        summaryHtml: `<span class="ledger-text-preview">${esc(txt.replace(/\s+/g, " "))}</span>`,
        detailHtml: `<pre>${renderHighlightableText(txt, isHl && (hlPath.includes("content") || hlPath.includes("message")))}</pre>`,
      });
      return;
    }

    if (step.type === "reasoning") {
      const txt = Array.isArray(step.summary)
        ? step.summary.map((s) => (s && typeof s.text === "string" ? s.text : "")).join("\n")
        : String(step.reasoning ?? JSON.stringify(step));
      pushEntry({
        turnIndex,
        lane: "model",
        segClass: "rsn",
        badgeClass: "ast",
        badgeLabel: t("trace.role.reply"),
        stepIndices: [idx],
        weight: Math.max(24, txt.length),
        isTool: false,
        isError: false,
        summaryHtml: `<span class="ledger-text-preview">${esc(txt.replace(/\s+/g, " "))}</span>`,
        detailHtml: `<div class="tool-section-label">${esc(t("trace.detail.thinking"))}</div><pre>${renderHighlightableText(txt, isHl)}</pre>`,
      });
      return;
    }

    if (step.type === "function_call" || step.type === "custom_tool_call") {
      const cid = step.call_id ? String(step.call_id) : "";
      const paired = cid ? toolOutputsById.get(cid) : null;
      if (paired) consumed.add(paired.idx);
      const argsRaw = step.type === "custom_tool_call" ? String(step.input || "") : String(step.arguments || "");
      const outRaw = paired ? String(paired.step.output || paired.step.content || "") : "";
      const err = isErrorText(outRaw);
      const outHl = paired && paired.idx === hlIdx;
      const tname = step.name || step.type;
      const isArgTarget = isHl && (hlPath.includes("arguments") || hlPath.includes("input"));

      pushEntry({
        turnIndex,
        lane: "tool",
        segClass: err ? "tool-err" : "tool-ok",
        badgeClass: err ? "tool-err" : "tool",
        badgeLabel: t("trace.role.tool"),
        stepIndices: paired ? [idx, paired.idx] : [idx],
        weight: Math.max(30, argsRaw.length + outRaw.length),
        isTool: true,
        isError: err,
        summaryHtml: `<span class="ledger-tool-name">${esc(tname)}</span>
          <span class="ledger-tool-args">${esc(argsRaw.replace(/\s+/g, " "))}</span>
          ${paired ? `<span class="ledger-arrow">→</span><span class="ledger-tool-res ${err ? "err" : ""}">${esc(outRaw.replace(/\s+/g, " "))}</span>` : ""}`,
        detailHtml: `<div><div class="tool-section-label">${esc(t("trace.detail.arguments"))}</div><pre>${renderHighlightableText(argsRaw, isArgTarget)}</pre></div>
          ${paired ? `<div><div class="tool-section-label">${esc(t("trace.detail.result"))}</div><pre>${renderHighlightableText(outRaw, outHl && hlPath.includes("output"))}</pre></div>` : ""}`,
      });
      return;
    }

    const hasArrayContent = Array.isArray(step.content);
    const hasToolCalls = Array.isArray(step.tool_calls) && step.tool_calls.length > 0;
    const hasReasoningContent = typeof step.reasoning_content === "string" && step.reasoning_content.trim().length > 0;

    if (hasReasoningContent) {
      const rTxt = step.reasoning_content;
      pushEntry({
        turnIndex,
        lane: "model",
        segClass: "rsn",
        badgeClass: "rsn",
        badgeLabel: t("trace.role.thought"),
        stepIndices: [idx],
        weight: Math.max(24, rTxt.length),
        isTool: false,
        isError: false,
        summaryHtml: `<span class="ledger-text-preview">${esc(rTxt.replace(/\s+/g, " "))}</span>`,
        detailHtml: `<div class="tool-section-label">${esc(t("trace.detail.thinking"))}</div><pre>${renderHighlightableText(rTxt, isHl && hlPath.includes("reasoning"))}</pre>`,
      });
    }

    if (hasArrayContent) {
      step.content.forEach((blk) => {
        if (blk == null) return;
        if (typeof blk === "object" && blk.type === "reasoning") {
          const rText = String(blk.reasoning ?? blk.text ?? "");
          pushEntry({
            turnIndex,
            lane: "model",
            segClass: "rsn",
            badgeClass: "rsn",
            badgeLabel: t("trace.role.thought"),
            stepIndices: [idx],
            weight: Math.max(24, rText.length),
            isTool: false,
            isError: false,
            summaryHtml: `<span class="ledger-text-preview">${esc(rText.replace(/\s+/g, " "))}</span>`,
            detailHtml: `<div class="tool-section-label">${esc(t("trace.detail.thinking"))}</div><pre>${renderHighlightableText(rText, isHl && hlPath.includes("reasoning"))}</pre>`,
          });
        } else if (typeof blk === "object" && blk.type === "tool_call") {
          const tid = blk.id ? String(blk.id) : "";
          const paired = tid ? toolOutputsById.get(tid) : null;
          if (paired) consumed.add(paired.idx);
          const argStr = JSON.stringify(blk.args || {});
          const argPretty = JSON.stringify(blk.args || {}, null, 2);
          const outText = paired ? String(extractStepText(paired.step) ?? "") : "";
          const err = isErrorText(outText);
          const outHl = paired && paired.idx === hlIdx;
          const isTarget = isHl && hlPath.includes("args");
          const renderedArgs =
            isTarget && activeHighlight.excerpt
              ? esc(argPretty).replace(esc(activeHighlight.excerpt), `<mark class="ev-mark">${esc(activeHighlight.excerpt)}</mark>`)
              : esc(argPretty);

          pushEntry({
            turnIndex,
            lane: "tool",
            segClass: err ? "tool-err" : "tool-ok",
            badgeClass: err ? "tool-err" : "tool",
            badgeLabel: t("trace.role.tool"),
            stepIndices: paired ? [idx, paired.idx] : [idx],
            weight: Math.max(30, argStr.length + outText.length),
            isTool: true,
            isError: err,
            summaryHtml: `<span class="ledger-tool-name">${esc(blk.name || "tool")}</span>
              <span class="ledger-tool-args">${esc(argStr)}</span>
              ${paired ? `<span class="ledger-arrow">→</span><span class="ledger-tool-res ${err ? "err" : ""}">${esc(outText.replace(/\s+/g, " "))}</span>` : ""}`,
            detailHtml: `<div><div class="tool-section-label">${esc(t("trace.detail.arguments"))}</div><pre>${renderedArgs}</pre></div>
              ${paired ? `<div><div class="tool-section-label">${esc(t("trace.detail.result"))}</div><pre>${renderHighlightableText(outText, outHl && hlPath.includes("content"))}</pre></div>` : ""}`,
          });
        } else {
          const blkText = typeof blk === "string" ? blk : (typeof blk.text === "string" ? blk.text : JSON.stringify(blk));
          pushEntry({
            turnIndex,
            lane: "model",
            segClass: "ast",
            badgeClass: "ast",
            badgeLabel: t("trace.role.reply"),
            stepIndices: [idx],
            weight: Math.max(24, blkText.length),
            isTool: false,
            isError: false,
            summaryHtml: `<span class="ledger-text-preview">${esc(blkText.replace(/\s+/g, " "))}</span>`,
            detailHtml: `<pre>${renderHighlightableText(blkText, isHl)}</pre>`,
          });
        }
      });
    } else if (typeof step.content === "string" && step.content) {
      const cTxt = step.content;
      const isToolRow = role === "tool";
      const err = isErrorText(cTxt);
      pushEntry({
        turnIndex,
        lane: isToolRow ? "tool" : "model",
        segClass: isToolRow ? (err ? "tool-err" : "tool-ok") : "ast",
        badgeClass: isToolRow ? (err ? "tool-err" : "tool") : "ast",
        badgeLabel: isToolRow ? t("trace.role.tool") : t("trace.role.reply"),
        stepIndices: [idx],
        weight: Math.max(24, cTxt.length),
        isTool: isToolRow,
        isError: err,
        summaryHtml: `<span class="ledger-text-preview">${esc(cTxt.replace(/\s+/g, " "))}</span>`,
        detailHtml: `<pre>${renderHighlightableText(cTxt, isHl)}</pre>`,
      });
    }

    if (hasToolCalls) {
      step.tool_calls.forEach((tc) => {
        if (!tc || typeof tc !== "object") return;
        const fn = tc.function && typeof tc.function === "object" ? tc.function : tc;
        const tid = tc.id ? String(tc.id) : "";
        const paired = tid ? toolOutputsById.get(tid) : null;
        if (paired) consumed.add(paired.idx);
        const rawArgs = fn.arguments !== undefined ? fn.arguments : tc.args;
        const argStr = typeof rawArgs === "string" ? rawArgs : JSON.stringify(rawArgs || {});
        let argPretty = argStr;
        if (typeof rawArgs === "string") {
          try {
            argPretty = JSON.stringify(JSON.parse(rawArgs), null, 2);
          } catch (_e) {}
        } else {
          argPretty = JSON.stringify(rawArgs || {}, null, 2);
        }
        const outText = paired ? String(extractStepText(paired.step) ?? "") : "";
        const err = isErrorText(outText);
        const outHl = paired && paired.idx === hlIdx;
        const isTarget = isHl && (hlPath.includes("arguments") || hlPath.includes("tool_calls"));
        const renderedArgs =
          isTarget && activeHighlight?.excerpt
            ? esc(argPretty).replace(esc(activeHighlight.excerpt), `<mark class="ev-mark">${esc(activeHighlight.excerpt)}</mark>`)
            : esc(argPretty);

        pushEntry({
          turnIndex,
          lane: "tool",
          segClass: err ? "tool-err" : "tool-ok",
          badgeClass: err ? "tool-err" : "tool",
          badgeLabel: t("trace.role.tool"),
          stepIndices: paired ? [idx, paired.idx] : [idx],
          weight: Math.max(30, argStr.length + outText.length),
          isTool: true,
          isError: err,
          summaryHtml: `<span class="ledger-tool-name">${esc(fn.name || tc.name || "tool")}</span>
            <span class="ledger-tool-args">${esc(argStr.replace(/\s+/g, " "))}</span>
            ${paired ? `<span class="ledger-arrow">→</span><span class="ledger-tool-res ${err ? "err" : ""}">${esc(outText.replace(/\s+/g, " "))}</span>` : ""}`,
          detailHtml: `<div><div class="tool-section-label">${esc(t("trace.detail.arguments"))}</div><pre>${renderedArgs}</pre></div>
            ${paired ? `<div><div class="tool-section-label">${esc(t("trace.detail.result"))}</div><pre>${renderHighlightableText(outText, outHl && hlPath.includes("content"))}</pre></div>` : ""}`,
        });
      });
    }

    if (hasArrayContent || (typeof step.content === "string" && step.content) || hasToolCalls || hasReasoningContent) {
      return;
    }

    const fallbackTxt = String(extractStepText(step) ?? "");
    const err = isErrorText(fallbackTxt);
    const isToolRow = role === "tool";
    pushEntry({
      turnIndex,
      lane: isToolRow ? "tool" : "model",
      segClass: isToolRow ? (err ? "tool-err" : "tool-ok") : "ast",
      badgeClass: isToolRow ? (err ? "tool-err" : "tool") : "ast",
      badgeLabel: isToolRow ? t("trace.role.tool") : t("trace.role.reply"),
      stepIndices: [idx],
      weight: Math.max(24, fallbackTxt.length),
      isTool: isToolRow,
      isError: err,
      summaryHtml: `<span class="ledger-text-preview">${esc(fallbackTxt.replace(/\s+/g, " "))}</span>`,
      detailHtml: `<pre>${renderHighlightableText(fallbackTxt, isHl)}</pre>`,
    });
  });

  return entries;
}

function isAuditRuleAbnormal(qid, ans) {
  if (!ans || typeof ans !== "object") return false;
  const posRule = /complet|success|resolv|pass|correct|helpful/i.test(String(qid || ""));
  if (typeof ans.noul === "number") {
    return posRule ? ans.noul < 0.5 : ans.noul >= 0.5;
  }
  if ("choice" in ans) {
    const ch = String(ans.choice || "");
    return posRule
      ? /\b(no|fail|false|partial|none|incorrect)\b/i.test(ch)
      : /\b(yes|fail|error|high|severe|violat|loop|stuck|bad|wrong)\b/i.test(ch);
  }
  if (typeof ans.score === "number") {
    return ans.score <= 2;
  }
  return false;
}

function computeStepAuditStates(entries) {
  const audit = currentData?.audit || null;
  const diag = currentData?.diagnosis || null;
  const eff = currentData?.efficiency || null;
  const hasAudit = Boolean(audit || diag);

  const byItemId = new Map();
  const byStepIdx = new Map();
  const states = entries.map((e) => {
    const st = { entry: e, level: hasAudit ? 1 : 0, anomalyCount: 0, reasons: [] };
    if (e.itemId) byItemId.set(String(e.itemId), st);
    (e.stepIndices || []).forEach((idx) => {
      if (!byStepIdx.has(idx)) byStepIdx.set(idx, []);
      byStepIdx.get(idx).push(st);
    });
    return st;
  });

  const mark = (itemId, stepIdx, lv, reason, isAnomaly = true) => {
    const targets = [];
    if (itemId && byItemId.has(String(itemId))) {
      targets.push(byItemId.get(String(itemId)));
    } else if (stepIdx !== null && stepIdx !== undefined && Number(stepIdx) >= 0 && byStepIdx.has(Number(stepIdx))) {
      targets.push(...byStepIdx.get(Number(stepIdx)));
    }
    targets.forEach((st) => {
      if (lv > st.level) st.level = lv;
      if (isAnomaly) st.anomalyCount += 1;
      if (reason && !st.reasons.includes(reason)) st.reasons.push(reason);
    });
  };

  if (audit) {
    const answers = audit.answers || {};
    const resolved = audit.resolved_evidence || {};
    Object.entries(resolved).forEach(([qid, list]) => {
      const abnormal = isAuditRuleAbnormal(qid, answers[qid]);
      (list || []).forEach((ev) => {
        const sIdx = getStepIndexFromPath(ev.path);
        mark(ev.item_id, sIdx >= 0 ? sIdx : null, abnormal ? 3 : 2, qid, abnormal);
      });
    });
  }

  if (diag) {
    const ca = diag.causal_attribution || {};
    if (ca.root_cause_item_id || (ca.root_cause_step !== null && ca.root_cause_step !== undefined)) {
      mark(ca.root_cause_item_id, ca.root_cause_step, 4, t("diag.rootCause"), true);
    }
    if (ca.observable_failure_item_id || (ca.observable_failure_step !== null && ca.observable_failure_step !== undefined)) {
      mark(ca.observable_failure_item_id, ca.observable_failure_step, 4, t("diag.observableFail"), true);
    }
    (ca.causal_chain || []).forEach((c) => {
      const lv = c.role === "root_cause" || c.role === "observable_failure" ? 4 : 3;
      mark(c.item_id, c.step, lv, c.note || c.role, true);
    });
    const rv = diag.reward_validity || {};
    if (rv.verdict === "suspicious" || rv.verdict === "invalid") {
      const evIds = Array.isArray(rv.evidence_item_ids) ? rv.evidence_item_ids : [];
      const evSteps = Array.isArray(rv.evidence_steps) ? rv.evidence_steps : [];
      const n = Math.max(evIds.length, evSteps.length);
      for (let i = 0; i < n; i += 1) {
        mark(evIds[i], evSteps[i], 3, t(`diag.verdict.${rv.verdict}`), true);
      }
    }
  }

  if (hasAudit) {
    if (eff) {
      if (eff.knee_item_id || (eff.knee_step !== null && eff.knee_step !== undefined)) {
        mark(eff.knee_item_id, eff.knee_step, 2, t("swim.knee"), false);
      }
      (eff.redundant_calls || []).forEach((rc) => {
        mark(rc.item_id, rc.step, 2, t("eff.redundantCalls"), false);
      });
      (eff.loop_segments || []).forEach((lp) => {
        const s0 = Number(lp.start_step);
        const s1 = Number(lp.end_step);
        if (Number.isFinite(s0) && Number.isFinite(s1)) {
          for (let s = s0; s <= s1; s += 1) mark(null, s, 2, t("eff.loopSegments"), false);
        }
      });
    }
    states.forEach((st) => {
      if (st.entry.isError) {
        if (st.level < 3) st.level = 3;
        st.anomalyCount += 1;
        if (!st.reasons.includes(t("swim.error"))) st.reasons.push(t("swim.error"));
      }
      if (st.anomalyCount >= 2 && st.level === 3) {
        st.level = 4;
      }
    });
  }

  return { hasAudit, states };
}

function renderAuditHeatmap(entries) {
  const container = $("auditHeatmapContainer");
  if (!container) return;
  if (!entries.length) {
    container.innerHTML = "";
    container.style.display = "none";
    return;
  }
  container.style.display = "block";
  const { hasAudit, states } = computeStepAuditStates(entries);
  const lvLabel = (lv) => t(`heatmap.lv${lv}`);

  let okN = 0;
  let warnN = 0;
  let errN = 0;
  const cellsHtml = states
    .map((st) => {
      if (st.level === 1) okN += 1;
      else if (st.level === 2) warnN += 1;
      else if (st.level >= 3) errN += 1;
      const e = st.entry;
      const stepTag = formatStepTag(e.stepIndices);
      const idPart = stepTag || getItemStepLabel(e.itemId);
      const reasonPart = st.reasons.length ? ` — ${st.reasons.slice(0, 3).join(", ")}` : "";
      const tip = `${idPart} · ${e.badgeLabel} · ${lvLabel(st.level)}${reasonPart}`;
      const isSync = isAnchorSynced(e.itemId, e.stepIndices);
      const stepAttr = e.stepIndices.length ? e.stepIndices[0] : "";
      return `<button type="button" class="hm-cell lv-${st.level}${isSync ? " is-sync" : ""}" data-key="${esc(e.key)}" data-item-id="${esc(e.itemId || "")}" data-step="${stepAttr}" title="${esc(tip)}" aria-label="${esc(tip)}"></button>`;
    })
    .join("");

  const summaryHtml = hasAudit
    ? `<span>${esc(t("heatmap.auditedSummary", { total: entries.length, ok: okN, warn: warnN, err: errN }))}</span>`
    : `<span>${esc(t("heatmap.unauditedSummary", { total: entries.length }))}</span><button type="button" id="heatmapAuditNowBtn" class="hm-link-btn">${esc(t("heatmap.auditNow"))}</button>`;

  container.innerHTML = `<div class="audit-heatmap-card">
    <div class="audit-heatmap-grid">${cellsHtml}</div>
    <div class="audit-heatmap-footer">
      <div class="audit-heatmap-meta">${summaryHtml}</div>
      <div class="audit-heatmap-legend">
        <span class="hm-legend-label">${esc(lvLabel(0))}</span>
        <span class="hm-swatch lv-0" title="${esc(lvLabel(0))}"></span>
        <span class="hm-legend-label" style="margin-left:6px">${esc(lvLabel(1))}</span>
        <span class="hm-swatch lv-1" title="${esc(lvLabel(1))}"></span>
        <span class="hm-swatch lv-2" title="${esc(lvLabel(2))}"></span>
        <span class="hm-swatch lv-3" title="${esc(lvLabel(3))}"></span>
        <span class="hm-swatch lv-4" title="${esc(lvLabel(4))}"></span>
        <span class="hm-legend-label">${esc(lvLabel(4))}</span>
      </div>
    </div>
  </div>`;

  container.querySelectorAll(".hm-cell").forEach((btn) => {
    const key = btn.getAttribute("data-key");
    const iid = btn.getAttribute("data-item-id") || null;
    const stepAttr = btn.getAttribute("data-step");
    const stepIdx = stepAttr !== "" && stepAttr !== null ? Number(stepAttr) : null;
    const tipText = btn.getAttribute("title") || "";
    btn.addEventListener("mouseenter", () => {
      bindHoverSync(key, true);
      showFloatingTooltip(btn, tipText);
    });
    btn.addEventListener("mouseleave", () => {
      bindHoverSync(key, false);
      hideFloatingTooltip();
    });
    btn.addEventListener("click", () => {
      hideFloatingTooltip();
      syncedItemId = iid;
      if (stepIdx !== null && Number.isFinite(stepIdx)) syncedStepIdx = stepIdx;
      lastExplicitSyncAt = Date.now();
      if (viewMode === "ledger") {
        rowOpenOverrides.set(key, false);
        renderTimeline();
        scrollRowToTop(document.getElementById(key));
      } else {
        setSyncedAnchor(iid, stepIdx);
        const rawTarget = findElementForAnchor($("timelineContainer"), iid, stepIdx);
        if (rawTarget) scrollRowToTop(rawTarget);
      }
    });
  });
  $("heatmapAuditNowBtn")?.addEventListener("click", () => auditCurrent());
}

function getEvidenceStepSet() {
  const s = new Set();
  const resolved = currentData?.audit?.resolved_evidence || {};
  Object.values(resolved).forEach((list) => {
    (list || []).forEach((ev) => {
      const idx = getStepIndexFromPath(ev.path);
      if (idx >= 0) s.add(idx);
    });
  });
  return s;
}

function getEvidenceItemSet() {
  const s = new Set();
  const resolved = currentData?.audit?.resolved_evidence || {};
  Object.values(resolved).forEach((list) => {
    (list || []).forEach((ev) => {
      if (ev.item_id) s.add(String(ev.item_id));
    });
  });
  return s;
}

const SWIM_MAX_SLOTS = 120;

function swimSlotColorFromCounts(counts) {
  let best = "";
  let bestN = -1;
  for (const cls of ["usr", "tool-ok", "ast", "rsn", "ctx", "sys"]) {
    const n = counts[cls] || 0;
    if (n > bestN) {
      bestN = n;
      best = cls;
    }
  }
  return best || "sys";
}

function scrollRowToTop(rowEl, behavior = "smooth") {
  const container = $("timelineContainer");
  if (!container || !rowEl) return;
  const cRect = container.getBoundingClientRect();
  const rRect = rowEl.getBoundingClientRect();
  const top = Math.max(0, container.scrollTop + (rRect.top - cRect.top) - 6);
  if (behavior === "instant") {
    container.scrollTop = top;
  } else {
    container.scrollTo({ top, behavior });
  }
}

function bindHoverSync(key, active, extraKeys = []) {
  const seg = document.querySelector(`.swim-bar[data-key="${key}"]`);
  if (seg) seg.classList.toggle("swim-hover", active);
  [key, ...extraKeys].forEach((k) => {
    const row = document.getElementById(k);
    if (row) row.classList.toggle("swim-hover", active);
  });
}

function renderSwimlane(entries, hlIdx, evStepSet) {
  const container = $("swimlaneContainer");
  const legendBar = $("swimLegendBar");
  if (!entries.length) {
    container.innerHTML = "";
    if (legendBar) legendBar.style.display = "none";
    return;
  }
  if (legendBar) legendBar.style.display = "flex";
  container.querySelectorAll(".swim-bar.swim-hover").forEach((el) => el.classList.remove("swim-hover"));

  const rawHeights = entries.map((e) =>
    scaleMode === "proportional" ? Math.min(280, Math.max(24, e.weight)) : 1
  );
  const rootStep = currentData?.diagnosis?.causal_attribution?.root_cause_step;
  const rootItemId = currentData?.diagnosis?.causal_attribution?.root_cause_item_id;
  const sympStep = currentData?.diagnosis?.causal_attribution?.observable_failure_step;
  const sympItemId = currentData?.diagnosis?.causal_attribution?.observable_failure_item_id;
  const kneeStep = currentData?.efficiency?.knee_step;
  const kneeItemId = currentData?.efficiency?.knee_item_id;
  const evItemSet = getEvidenceItemSet();

  const isSlotMarked = (slot, itemId, step) => {
    if (itemId && Array.isArray(slot.itemIds) && slot.itemIds.length) {
      return slot.itemIds.includes(itemId);
    }
    return step !== null && step !== undefined && slot.stepIndices.includes(step);
  };

  const barTitle = (slot, label) => {
    const tags = [];
    if (isSlotMarked(slot, rootItemId, rootStep)) tags.push(t("swim.rootCause"));
    if (isSlotMarked(slot, sympItemId, sympStep)) tags.push(t("swim.symptom"));
    if (isSlotMarked(slot, kneeItemId, kneeStep)) tags.push(t("swim.knee"));
    return `${label} · ${slot.badgeLabel} · #${slot.stepIndices.join(",")}${tags.length ? ` [${tags.join("/")}]` : ""}`;
  };

  const barClass = (slot) => {
    const hasEv =
      (Array.isArray(slot.itemIds) && slot.itemIds.some((iid) => evItemSet.has(iid))) ||
      slot.stepIndices.some((sIdx) => evStepSet.has(sIdx))
        ? "has-ev"
        : "";
    const isHl = activeHighlight?.item_id
      ? Array.isArray(slot.itemIds) && slot.itemIds.includes(activeHighlight.item_id)
      : slot.stepIndices.includes(hlIdx);
    const isSync =
      syncLinkEnabled &&
      ((syncedItemId && Array.isArray(slot.itemIds) && slot.itemIds.includes(syncedItemId)) ||
        (syncedStepIdx !== null && slot.stepIndices.includes(syncedStepIdx)));
    const bmMap = currentData?.manual_review?.bookmarks || {};
    const isBookmarked = slot.stepIndices.some((sIdx) =>
      Object.prototype.hasOwnProperty.call(bmMap, String(sIdx))
    );
    const extraCls = [
      isSlotMarked(slot, rootItemId, rootStep) ? "is-root-cause" : "",
      isSlotMarked(slot, sympItemId, sympStep) ? "is-symptom" : "",
      isSlotMarked(slot, kneeItemId, kneeStep) ? "is-knee" : "",
      isBookmarked ? "bookmarked" : "",
      isSync ? "is-sync" : "",
    ].filter(Boolean).join(" ");
    const colorCls = slot.segClass === "tool-err" ? "tool-ok" : slot.segClass;
    return `swim-bar ${colorCls} ${hasEv} ${isHl ? "hl" : ""} ${extraCls}`;
  };

  const total = entries.length;
  const needsBuckets = total > SWIM_MAX_SLOTS;
  let slots = entries.map((e, i) => ({
    segClass: e.segClass,
    itemIds: e.itemId ? [e.itemId] : [],
    stepIndices: e.stepIndices,
    badgeLabel: e.badgeLabel,
    keys: [e.key],
    height: rawHeights[i],
    count: 1,
    isBucket: false,
    leadKey: e.key,
    hasError: Boolean(e.isError) || e.segClass === "tool-err",
  }));

  if (needsBuckets) {
    if (!swimWindow || swimWindow.start < 0 || swimWindow.start + swimWindow.count > total) {
      swimWindow = { start: 0, count: total };
    }
    const win = swimWindow;
    // If a highlighted step falls outside the zoomed window, return to the full overview.
    if (win.count < total && hlIdx >= 0) {
      const inWindow = entries.slice(win.start, win.start + win.count).some((e) => e.stepIndices.includes(hlIdx));
      if (!inWindow) swimWindow = { start: 0, count: total };
    }
    const cur = swimWindow;
    const bucketSize = Math.max(1, Math.ceil(cur.count / SWIM_MAX_SLOTS));
    const buckets = [];
    for (let i = 0; i < cur.count; i += bucketSize) {
      const from = cur.start + i;
      const to = Math.min(from + bucketSize, cur.start + cur.count);
      const counts = {};
      const itemIds = [];
      const stepIndices = [];
      const keys = [];
      let h = 0;
      let hasError = false;
      for (let j = from; j < to; j += 1) {
        const e = entries[j];
        const colorCls = e.segClass === "tool-err" ? "tool-ok" : e.segClass;
        if (colorCls) counts[colorCls] = (counts[colorCls] || 0) + 1;
        if (e.itemId) itemIds.push(e.itemId);
        stepIndices.push(...e.stepIndices);
        keys.push(e.key);
        h = Math.max(h, rawHeights[j] || 0);
        if (e.isError || e.segClass === "tool-err") hasError = true;
      }
      buckets.push({
        segClass: swimSlotColorFromCounts(counts),
        itemIds,
        stepIndices,
        badgeLabel: t("swim.bucketLabel", { n: to - from }),
        keys,
        height: h,
        count: to - from,
        isBucket: true,
        leadKey: entries[from].key,
        hasError,
      });
    }
    slots = buckets;
  }

  const maxH = Math.max(...slots.map((sl) => sl.height || 0)) || 1;

  const barsHtml = slots
    .map((slot) => {
      const hPct = Math.max(8, (slot.height / maxH) * 100);
      const leadLabel = formatStepTag(slot.stepIndices) || `#${slot.stepIndices[0]}`;
      const titleTxt = slot.isBucket
        ? `${t("swim.bucketTitle", { from: slot.stepIndices[0], to: slot.stepIndices[slot.stepIndices.length - 1], n: slot.count })}`
        : barTitle(slot, leadLabel);
      return `<button class="${barClass(slot)}${slot.isBucket && slot.count > 1 ? " is-bucket" : ""}" style="height:${hPct.toFixed(1)}%" data-key="${esc(slot.leadKey)}" data-keys="${esc(slot.keys.join(","))}" title="${esc(titleTxt)}"></button>`;
    })
    .join("");

  const errDotsHtml = slots
    .map((slot) => `<span class="swim-err-cell">${slot.hasError ? `<span class="swim-err-dot" title="${esc(t("swim.error"))}"></span>` : ""}</span>`)
    .join("");

  let zoomHtml = "";
  if (needsBuckets) {
    const zoomed = swimWindow.count < total;
    zoomHtml = `<div class="swim-zoom">
      <span class="swim-zoom-range">${esc(t("swim.range", { start: swimWindow.start + 1, end: swimWindow.start + swimWindow.count, total }))}</span>
      ${zoomed
        ? `<button type="button" class="swim-zoom-btn" id="swimResetZoomBtn">${esc(t("swim.resetZoom"))}</button>`
        : `<span class="swim-zoom-hint">${esc(t("swim.zoomHint"))}</span>`}
    </div>`;
  }

  const zoomRowHtml = zoomHtml ? `<div class="swim-zoom-row">${zoomHtml}</div>` : "";
  container.innerHTML = `<div class="swim-bars ${needsBuckets ? "is-bucketed" : ""}" role="img" aria-label="${esc(t("trace.tab.ledger"))}"><div class="swim-bar-row">${barsHtml}</div><div class="swim-err-row">${errDotsHtml}</div></div>${zoomRowHtml}`;

  container.querySelectorAll(".swim-bar").forEach((btn) => {
    const key = btn.getAttribute("data-key");
    const memberKeys = (btn.getAttribute("data-keys") || "").split(",").filter(Boolean);
    const hoverKeys = memberKeys.length > 1 ? memberKeys : [];
    const tipText = btn.getAttribute("title") || "";
    btn.addEventListener("mouseenter", () => {
      bindHoverSync(key, true, hoverKeys);
      showFloatingTooltip(btn, tipText, "bottom");
    });
    btn.addEventListener("mouseleave", () => {
      bindHoverSync(key, false, hoverKeys);
      hideFloatingTooltip();
    });
    btn.addEventListener("click", () => {
      hideFloatingTooltip();
      const slot = slots.find((sl) => sl.leadKey === key);
      if (slot?.isBucket) {
        const keys = slot.keys;
        if (slot.count > 1) {
          const firstEntryIdx = entries.findIndex((e) => e.key === keys[0]);
          swimWindow = { start: firstEntryIdx, count: slot.count };
          renderTimeline();
          return;
        }
        const targetKey = keys[0];
        const target = document.getElementById(targetKey);
        if (target) {
          const idxs = parseStepIndicesAttr(target);
          syncedItemId = target.getAttribute("data-item-id") || null;
          if (idxs.length) syncedStepIdx = idxs[0];
          lastExplicitSyncAt = Date.now();
        }
        rowOpenOverrides.set(targetKey, false);
        renderTimeline();
        scrollRowToTop(document.getElementById(targetKey));
        return;
      }
      const target = document.getElementById(key);
      if (target) {
        const idxs = parseStepIndicesAttr(target);
        syncedItemId = target.getAttribute("data-item-id") || null;
        if (idxs.length) syncedStepIdx = idxs[0];
        lastExplicitSyncAt = Date.now();
      }
      rowOpenOverrides.set(key, false);
      renderTimeline();
      scrollRowToTop(document.getElementById(key));
    });
  });

  const resetBtn = $("swimResetZoomBtn");
  if (resetBtn) {
    resetBtn.addEventListener("click", () => {
      swimWindow = null;
      renderTimeline();
    });
  }
}

function getRawStepsArray() {
  const rs = currentData?.raw_state ?? currentData?.state;
  if (Array.isArray(rs)) return rs;
  if (rs && typeof rs === "object") {
    return rs.messages || rs.input || rs.steps || rs.trajectory || rs.history || [];
  }
  return [];
}

function renderRawJsonPanel(query, hlIdx = -1, forceCollapse = false) {
  const srcFmt = currentData?.format_detected || "raw";
  const rawSteps = getRawStepsArray();

  if (Array.isArray(rawSteps) && rawSteps.length) {
    const effectiveHlIdx =
      hlIdx >= 0
        ? hlIdx
        : (activeHighlight?.item_id
            ? (currentData?.trace_index?.by_id?.[activeHighlight.item_id]?.primary_step_index ?? -1)
            : -1);
    const effectiveSyncIdx =
      syncedStepIdx !== null && syncedStepIdx !== undefined
        ? syncedStepIdx
        : (syncedItemId
            ? (currentData?.trace_index?.by_id?.[syncedItemId]?.primary_step_index ?? null)
            : null);
    const chevronSvg = `<svg class="raw-step-chevron" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><polyline points="9 18 15 12 9 6"/></svg>`;
    const cardParts = [];
    rawSteps.forEach((st, idx) => {
      const prettyStep = JSON.stringify(st, null, 2);
      if (query && !prettyStep.toLowerCase().includes(query) && !`#${idx}`.includes(query)) {
        return;
      }
      const isHl = effectiveHlIdx >= 0 && idx === effectiveHlIdx;
      const isSync = syncLinkEnabled && effectiveSyncIdx !== null && idx === effectiveSyncIdx;
      const rawKey = `raw-${idx}`;
      const defaultOpen = !forceCollapse && (densityMode === "verbose" || isHl);
      const isOpen = rawDetailsOpen.has(rawKey) ? rawDetailsOpen.get(rawKey) : defaultOpen;
      const rawRole = st && typeof st === "object" ? (st.role || st.type || st.from || "") : "";
      const normRole = normalizeRawRole(rawRole, st);
      const roleCls =
        normRole === "system" ? "sys"
        : normRole === "user" ? "usr"
        : normRole === "reasoning" ? "rsn"
        : normRole === "tool" ? "tool"
        : normRole === "assistant" ? "ast"
        : "ctx";
      const roleLabel = String(rawRole || normRole || "step").trim();
      const extracted = st && typeof st === "object" ? String(extractStepText(st) || "").replace(/\s+/g, " ").trim() : "";
      const rawPreview = extracted
        ? extracted.slice(0, 220)
        : (JSON.stringify(st) || "").slice(0, 220);
      cardParts.push(`<details class="raw-step-card ${isHl ? "hl-step" : ""} ${isSync ? "sync-focus" : ""}" data-raw-key="${rawKey}" data-step-id="step-${idx}" data-step-indices="${idx}" ${isOpen ? "open" : ""}>
        <summary class="raw-step-head">
          <div class="ledger-id-col"><span class="item-id-badge">#${idx}</span></div>
          <span class="role-tag ${roleCls} raw-role-tag" title="${esc(roleLabel)}">${esc(roleLabel)}</span>
          <span class="raw-step-preview">${esc(rawPreview)}</span>
          <div class="raw-step-actions">
            <button type="button" class="btn-ghost step-json-toggle raw-step-copy-btn" data-raw-idx="${idx}">${esc(t("trace.copy"))}</button>
            ${chevronSvg}
          </div>
        </summary>
        <pre class="raw-json-pre">${highlightJsonHtml(prettyStep)}</pre>
      </details>`);
    });
    const cardsHtml = cardParts.join("");

    return `<div class="raw-json-panel">
      <div class="raw-json-toolbar">
        <span>${esc(srcFmt)} · ${rawSteps.length} steps</span>
        <button id="copyRawJsonBtn" class="btn-sm" type="button">${esc(t("trace.copyJson"))}</button>
      </div>
      <div class="raw-step-list">${cardsHtml || `<div class="empty-hint">${esc(t("trace.emptyLedger"))}</div>`}</div>
    </div>`;
  }

  const rawObj = currentData?.raw_state ?? currentData?.state ?? {};
  let pretty = JSON.stringify(rawObj, null, 2);
  if (query) {
    const lines = pretty.split("\n").filter((ln) => ln.toLowerCase().includes(query));
    pretty = lines.length ? lines.join("\n") : t("trace.emptyLedger");
  }
  return `<div class="raw-json-panel">
    <div class="raw-json-toolbar">
      <span>${esc(srcFmt)}</span>
      <button id="copyRawJsonBtn" class="btn-sm" type="button">${esc(t("trace.copyJson"))}</button>
    </div>
    <pre class="raw-json-pre">${esc(pretty)}</pre>
  </div>`;
}

function renderLedgerView(steps, hlIdx, query, forceCollapse = false) {
  const entries = buildLedgerEntries(steps, hlIdx);
  const evSet = getEvidenceStepSet();
  renderSwimlane(entries, hlIdx, evSet);

  const filtered = entries.filter((e) => {
    if (onlyTools && !e.isTool) return false;
    if (onlyErrors && !e.isError) return false;
    if (query) {
      const raw = `${e.badgeLabel} ${e.summaryHtml} ${e.detailHtml}`.toLowerCase();
      if (!raw.includes(query)) return false;
    }
    return true;
  });

  const countEl = $("ledgerFilterCount");
  if (countEl) {
    countEl.style.display = "inline";
    countEl.textContent =
      filtered.length === entries.length
        ? t("trace.filterCountAll", { total: entries.length })
        : t("trace.filterCountFiltered", { shown: filtered.length, total: entries.length });
  }

  if (!filtered.length) {
    return `<div class="empty-hint">${esc(t("trace.emptyLedger"))}</div>`;
  }

  const rawSteps = getRawStepsArray();
  const renderLedgerRow = (e) => {
    const isHl = isItemHighlighted(e.itemId, e.stepIndices, hlIdx);
    const defaultOpen = !forceCollapse && (densityMode === "verbose" || isHl);
    const isOpen = rowOpenOverrides.has(e.key) ? rowOpenOverrides.get(e.key) : defaultOpen;
    const stepAnchorId = `step-${e.stepIndices[0]}`;
    const stepTag = formatStepTag(e.stepIndices);
    const idBadge = stepTag ? `<span class="item-id-badge">${esc(stepTag)}</span>` : "";
    const trText = getTranslatedStepText(e.stepIndices);
    const useTr = isStepShowingTranslation(e.stepIndices) && Boolean(trText);
    const trBtnLabel = useTr ? t("trace.showOriginal") : t("trace.translate");
    const lineHtml = useTr
      ? `<span class="tr-badge">${esc(t("trace.trBadge"))}</span><span class="ledger-text-preview">${esc(trText.replace(/\s+/g, " "))}</span>`
      : e.summaryHtml;
    const dMode = stepDetailModeByKey.get(e.key) || "formatted";
    const showStepTable = dMode === "table";
    const showStepJson = dMode === "json";
    let bodyHtml = useTr ? `<pre>${esc(trText)}</pre>` : e.detailHtml;
    if (showStepTable || showStepJson) {
      const rawSlice = e.stepIndices.length === 1
        ? (rawSteps[e.stepIndices[0]] ?? steps[e.stepIndices[0]])
        : e.stepIndices.map((sIdx) => rawSteps[sIdx] ?? steps[sIdx]);
      bodyHtml = showStepTable
        ? renderStepKvTableHtml(rawSlice)
        : `<pre>${highlightJsonHtml(JSON.stringify(rawSlice, null, 2))}</pre>`;
    }

    const detailMeta = [stepTag, e.badgeLabel].filter(Boolean).join(" · ");
    const statusPill = e.isTool
      ? `<span class="ledger-status-pill ${e.isError ? "err" : "ok"}">${e.isError ? "ERR" : "OK"}</span>`
      : "";
    const isSync = isAnchorSynced(e.itemId, e.stepIndices);
    const bmMap = currentData?.manual_review?.bookmarks || {};
    const isBookmarked = e.stepIndices.some((sIdx) =>
      Object.prototype.hasOwnProperty.call(bmMap, String(sIdx))
    );
    const bmNote = e.stepIndices.map((sIdx) => bmMap[String(sIdx)]?.note).find(Boolean) || "";
    const flagIconSvg = `<svg viewBox="0 0 24 24" width="13" height="13" fill="${isBookmarked ? "currentColor" : "none"}" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M19 21l-7-5-7 5V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z"/></svg>`;
    const outlier =
      (e.itemId && currentData?.step_outliers?.by_item_id?.[e.itemId]) ||
      currentData?.step_outliers?.by_step?.[String(e.stepIndices[0])] ||
      null;
    const outlierTip = outlier
      ? t(outlier.metric === "duration_ms" ? "trace.outlierTipDuration" : "trace.outlierTipTokens", {
          label: outlier.label,
          val: outlier.value,
          group: outlier.group,
          med: outlier.median,
          ratio: outlier.ratio,
          n: outlier.sample_count,
        })
      : "";
    const outlierHtml = outlier
      ? `<span class="step-outlier-pill tier-${esc(outlier.tier)}" title="${esc(outlierTip)}">${esc(outlier.label)}</span>`
      : "";
    return `<div id="${e.key}" data-item-id="${esc(e.itemId || "")}" data-step-id="${stepAnchorId}" data-step-indices="${e.stepIndices.join(",")}" class="ledger-row ${isHl ? "hl-step" : ""} ${isSync ? "sync-focus" : ""} ${isBookmarked ? "has-bookmark" : ""}">
      <div class="ledger-row-head" data-toggle="${e.key}" data-open="${isOpen ? "1" : "0"}">
        <div class="ledger-id-col">${idBadge}</div>
        <span class="role-tag ${e.badgeClass}">${e.badgeLabel}</span>
        <div class="ledger-line">${lineHtml}</div>
        <div class="ledger-row-actions">
          ${outlierHtml}
          <button class="btn-ghost row-tr-btn ${useTr ? "is-tr" : ""}" data-step="${e.stepIndices[0]}">${trBtnLabel}</button>
          <button class="btn-ghost row-flag-btn ${isBookmarked ? "flagged" : ""}" data-bm-step="${e.stepIndices[0]}" title="${esc(bmNote || t("shortcuts.bookmarkRow"))}" aria-label="${esc(t("shortcuts.bookmarkRow"))}">${flagIconSvg}</button>
        </div>
      </div>
      ${isOpen ? `<div class="ledger-detail">
        <div class="ledger-detail-header">
          <span class="ledger-detail-meta">${esc(detailMeta)}${statusPill}${outlierHtml}</span>
          <div class="ledger-detail-actions">
            <button class="btn-ghost step-json-toggle ledger-detail-copy-btn" type="button">${esc(t("trace.copy"))}</button>
            <button class="btn-ghost step-json-toggle ${showStepTable ? "active" : ""}" data-mode-key="${e.key}" data-dmode="table" type="button" title="${esc(t("trace.stepTable"))}">Table</button>
            <button class="btn-ghost step-json-toggle ${showStepJson ? "active" : ""}" data-mode-key="${e.key}" data-dmode="json" type="button" title="${esc(t("trace.stepRawJson"))}">JSON</button>
          </div>
        </div>
        <div class="ledger-detail-body">${bodyHtml}</div>
      </div>` : ""}
    </div>`;
  };

  const turnGroups = [];
  filtered.forEach((e) => {
    const tIdx = Number(e.turnIndex || 0);
    const last = turnGroups[turnGroups.length - 1];
    if (!last || last.turnIndex !== tIdx) {
      turnGroups.push({ turnIndex: tIdx, rows: [e] });
    } else {
      last.rows.push(e);
    }
  });

  const maxTurn = turnGroups.reduce((m, g) => Math.max(m, g.turnIndex || 0), 0);
  const showTurnRail = showTurns && maxTurn > 1;
  const rowsHtml = turnGroups
    .map((grp) => {
      const inner = grp.rows.map(renderLedgerRow).join("");
      if (showTurnRail && grp.turnIndex > 0) {
        const label = t("trace.turnN", { n: grp.turnIndex });
        return `<div class="ledger-turn-group" data-turn="${grp.turnIndex}">
          <div class="ledger-turn-bracket" title="${esc(label)}" aria-label="${esc(label)}">
            <span class="ledger-turn-num">${grp.turnIndex}</span>
            <span class="ledger-turn-rail" aria-hidden="true"></span>
          </div>
          <div class="ledger-turn-rows">${inner}</div>
        </div>`;
      }
      return `<div class="ledger-turn-group pre-turn" data-turn="0">
        <div class="ledger-turn-bracket is-empty" aria-hidden="true"></div>
        <div class="ledger-turn-rows">${inner}</div>
      </div>`;
    })
    .join("");

  return `<div class="ledger-table ${showTurnRail ? "" : "hide-turns"}">${rowsHtml}</div>`;
}

function flattenStepToKvRows(val, prefix = "", rows = [], depth = 0) {
  if (val === null || val === undefined || typeof val !== "object") {
    rows.push([prefix || "value", val]);
    return rows;
  }
  if (depth >= 4) {
    rows.push([prefix || "value", JSON.stringify(val)]);
    return rows;
  }
  if (Array.isArray(val)) {
    if (!val.length) {
      rows.push([prefix || "items", "[]"]);
      return rows;
    }
    val.forEach((item, idx) => {
      flattenStepToKvRows(item, prefix ? `${prefix}[${idx}]` : `[${idx}]`, rows, depth + 1);
    });
    return rows;
  }
  const entries = Object.entries(val);
  if (!entries.length) {
    rows.push([prefix || "object", "{}"]);
    return rows;
  }
  for (const [k, rawV] of entries) {
    let v = rawV;
    if ((k === "arguments" || k === "args") && typeof rawV === "string") {
      try {
        v = JSON.parse(rawV);
      } catch (_e) {}
    }
    const nextKey = prefix ? `${prefix}.${k}` : k;
    if (v !== null && typeof v === "object") {
      flattenStepToKvRows(v, nextKey, rows, depth + 1);
    } else {
      rows.push([nextKey, v]);
    }
  }
  return rows;
}

function renderStepKvTableHtml(rawSlice) {
  const rows = flattenStepToKvRows(rawSlice);
  return `<div class="step-kv-wrap"><table class="step-kv-table"><tbody>${rows
    .map(([k, v]) => {
      let cls = "str";
      let display = "";
      if (v === null || v === undefined) {
        cls = "null";
        display = String(v);
      } else if (typeof v === "number") {
        cls = "num";
        display = String(v);
      } else if (typeof v === "boolean") {
        cls = "bool";
        display = String(v);
      } else {
        display = String(v);
      }
      return `<tr><td class="step-kv-key">${esc(k)}</td><td class="step-kv-val ${cls}">${esc(display)}</td></tr>`;
    })
    .join("")}</tbody></table></div>`;
}

function renderFileMicroBadge(cls, txt) {
  return `<span class="ag-file-badge ${esc(cls)}">${esc(txt)}</span>`;
}

function renderMarkdownProse(text) {
  const raw = String(text ?? "").replace(/\r\n/g, "\n");
  const codeBlocks = [];
  const withPlaceholders = raw.replace(/```([a-zA-Z0-9_+-]*)[ \t]*\n([\s\S]*?)```/g, (_m, lang, code) => {
    const idx = codeBlocks.length;
    const langTag = lang ? `<div class="md-code-lang">${esc(lang)}</div>` : "";
    codeBlocks.push(`<div class="md-code-wrap">${langTag}<pre class="md-code-block">${esc(code.replace(/\n$/, ""))}</pre></div>`);
    return `\n\u0000CB${idx}\u0000\n`;
  });

  let html = esc(withPlaceholders.replace(/\n{3,}/g, "\n\n").trim());
  html = html.replace(/^---{1,}$/gm, '<hr class="md-hr" />');
  html = html.replace(/^#{1,4}\s+(.+)$/gm, '<div class="md-heading">$1</div>');
  html = html.replace(/^&gt;\s+(.+)$/gm, '<div class="md-quote">$1</div>');
  html = html.replace(/^[ \t]*[-*]\s+(.+)$/gm, '<div class="md-li"><span class="md-li-dot">•</span><span>$1</span></div>');
  html = html.replace(/^[ \t]*(\d+)\.\s+(.+)$/gm, '<div class="md-li"><span class="md-li-num">$1.</span><span>$2</span></div>');
  html = html.replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>");
  html = html.replace(/(?<!\*)\*([^*\n]+)\*(?!\*)/g, "<em>$1</em>");
  html = html.replace(/`([^`\n]+)`/g, '<code class="md-inline-code">$1</code>');
  html = html.replace(/\n*(<div class="md-heading">[\s\S]*?<\/div>)\n*/g, "\n$1");
  html = html.replace(/\n*(<div class="md-(?:li|quote)">[\s\S]*?<\/div>|<hr class="md-hr" \/>)\n*/g, "$1");
  html = html.replace(/\n*\u0000CB(\d+)\u0000\n*/g, (_m, idx) => codeBlocks[Number(idx)] || "");
  return html.trim();
}

function formatUserPromptHtml(text, isTarget) {
  let clean = String(text ?? "").replace(/\r\n/g, "\n");
  const attachments = [];
  if (!isTarget) {
    clean = clean.replace(/<uploaded_files>\s*([\s\S]*?)\s*<\/uploaded_files>/gi, (_m, inner) => {
      inner
        .split("\n")
        .map((s) => s.trim())
        .filter(Boolean)
        .forEach((f) => attachments.push(f));
      return "";
    });
    clean = clean
      .replace(/<\/?(?:pr_description|issue|problem_statement)>/gi, "")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
  }

  const folderSvg = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/></svg>`;
  const attachHtml = attachments.length
    ? `<div class="prompt-attach-row">${attachments.map((f) => `<span class="prompt-attach-chip">${folderSvg}<span>${esc(f)}</span></span>`).join("")}</div>`
    : "";

  const bodyHtml = isTarget ? renderHighlightableText(clean, true) : renderMarkdownProse(clean);
  const needsClamp = !isTarget && (clean.length > 380 || clean.split("\n").length > 8);
  return { attachHtml, bodyHtml, needsClamp };
}

function renderDiffLines(oldStr, newStr, headerLabel = "") {
  const oldLines = String(oldStr ?? "").replace(/\r\n/g, "\n").split("\n");
  const newLines = String(newStr ?? "").replace(/\r\n/g, "\n").split("\n");
  const delHtml = oldStr ? oldLines.map((l) => `<div class="ag-diff-line del">- ${esc(l)}</div>`).join("") : "";
  const addHtml = newStr ? newLines.map((l) => `<div class="ag-diff-line add">+ ${esc(l)}</div>`).join("") : "";
  return `<div class="ag-diff-view">${headerLabel ? `<div class="ag-diff-head">${esc(headerLabel)}</div>` : ""}${delHtml}${addHtml}</div>`;
}

function renderFriendlyOutput(outText, outLabel, outIdx, isOutHl) {
  let txt = String(outText ?? "");
  if (!isOutHl) {
    txt = txt.replace(/^\s*OBSERVATION:\s*\n?/i, "");
    const diffMatch = txt.match(/<diff>\s*([\s\S]*?)\s*<\/diff>/i);
    if (diffMatch) {
      const before = txt.slice(0, diffMatch.index).trim();
      const diffLines = diffMatch[1]
        .split("\n")
        .map((ln) => {
          const cls = ln.startsWith("+") && !ln.startsWith("+++") ? "add" : ln.startsWith("-") && !ln.startsWith("---") ? "del" : "";
          return `<div class="ag-diff-line ${cls}">${esc(ln)}</div>`;
        })
        .join("");
      return `<div id="conv-out-${outIdx}" data-step-id="step-${outIdx}"><div class="tool-section-label">${esc(outLabel)}</div>${before ? `<pre>${esc(before)}</pre>` : ""}<div class="ag-diff-view">${diffLines}</div></div>`;
    }
  }
  return `<div id="conv-out-${outIdx}" data-step-id="step-${outIdx}"><div class="tool-section-label">${esc(outLabel)}</div><pre>${renderHighlightableText(txt, isOutHl)}</pre></div>`;
}

function renderFriendlyActionDetail(item, isArgHl, isOutHl, trOutText = null) {
  const outIdx = item.output_step_index;
  const outLabel = item.has_output ? t("trace.detail.result") : t("trace.detail.output");
  const outBody = trOutText && !isOutHl ? stripLeadingRoleTag(trOutText) : (item.output_text || "");
  const isSubmit = String(item.tool_name || "").toLowerCase() === "submit";
  const outHtml = item.has_output
    ? renderFriendlyOutput(outBody, outLabel, outIdx, isOutHl)
    : isSubmit
      ? `<div class="ag-empty-note">${esc(t("conv.submitNoOutput"))}</div>`
      : "";

  let argHtml = "";
  const rawIn = String(item.input_text || "");
  if (!isArgHl) {
    let parsed = null;
    if (rawIn.trim().startsWith("{")) {
      try {
        parsed = JSON.parse(rawIn);
      } catch (_e) {}
    }
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const oldStr = parsed.old_str ?? parsed.old_string ?? parsed.Target;
      const newStr = parsed.new_str ?? parsed.new_string ?? parsed.Replacement ?? parsed.file_text;
      if (oldStr !== undefined || newStr !== undefined) {
        const hdr = parsed.path ? `${parsed.path}${parsed.command ? ` (${parsed.command})` : ""}` : (parsed.command || "");
        argHtml = renderDiffLines(oldStr || "", newStr || "", hdr);
      } else if (typeof (parsed.command || parsed.cmd || parsed.CommandLine || parsed.action) === "string") {
        const cmdTxt = String(parsed.command || parsed.cmd || parsed.CommandLine || parsed.action);
        if (cmdTxt === "view" && parsed.path) {
          const vr = Array.isArray(parsed.view_range) ? ` #L${parsed.view_range.join("-")}` : "";
          argHtml = `<div class="ag-cmd-line">${esc(parsed.path)}${esc(vr)}</div>`;
        } else {
          argHtml = `<div><div class="tool-section-label">${esc(t("conv.command"))}</div><div class="ag-cmd-line">$ ${esc(cmdTxt)}</div></div>`;
        }
      } else if (isSubmit && Object.keys(parsed).length === 0) {
        argHtml = `<div><div class="tool-section-label">${esc(t("conv.command"))}</div><div class="ag-cmd-line">$ submit</div></div>`;
      }
    } else if (/^edit\s+\d+:\d+/i.test(rawIn.trim())) {
      const lines = rawIn.trim().split(/\r?\n/);
      const m = lines[0].match(/^edit\s+(\d+):(\d+)/i);
      const sLn = m ? m[1] : "";
      const eLn = m ? m[2] : "";
      const rangeTag = sLn && eLn ? (sLn === eLn ? `#L${sLn}` : `#L${sLn}-${eLn}`) : "";
      const hdr = `${item.file_path || ""}${rangeTag ? ` ${rangeTag}` : ""}`.trim();
      const bodyLines = lines.slice(1);
      if (bodyLines.length && bodyLines[bodyLines.length - 1].trim() === "end_of_edit") bodyLines.pop();
      argHtml = renderDiffLines("", bodyLines.join("\n"), hdr);
    } else if (isSubmit && (!rawIn.trim() || rawIn.trim().toLowerCase() === "submit")) {
      argHtml = `<div><div class="tool-section-label">${esc(t("conv.command"))}</div><div class="ag-cmd-line">$ submit</div></div>`;
    } else if (item.category === "run" && rawIn.trim() && !rawIn.trim().startsWith("{")) {
      argHtml = `<div><div class="tool-section-label">${esc(t("conv.command"))}</div><div class="ag-cmd-line">$ ${esc(rawIn.trim())}</div></div>`;
    }
  }
  if (!argHtml) {
    argHtml = `<div><div class="tool-section-label">${esc(t("trace.detail.arguments"))}</div><pre>${renderHighlightableText(rawIn, isArgHl)}</pre></div>`;
  }
  return `${argHtml}${outHtml}`;
}

function stripLeadingRoleTag(txt) {
  return String(txt ?? "").replace(/^\s*\[(system|user|human|ai|assistant|tool|step)\]\s*\n+/i, "");
}

function extractTranslatedThoughtText(trText, origThoughtText = "") {
  let clean = stripLeadingRoleTag(trText).replace(/^\s*\[THINKING\]\s*\n?/i, "");
  if (!/^\s*DISCUSSION\b/i.test(origThoughtText)) {
    clean = clean.replace(/^\s*(?:DISCUSSION|讨论|討論)\s*\n+/i, "");
  }
  clean = clean
    .split("\n")
    .filter((ln) => !/^\s*\[TOOL_CALLS?\b/i.test(ln))
    .join("\n");
  if (!String(origThoughtText).includes("```")) {
    clean = clean.replace(/\n*```[\s\S]*?```\s*$/g, "");
  }
  clean = clean.trim();
  return clean || stripLeadingRoleTag(trText).trim();
}

function renderTimeline(opts = {}) {
  if (!currentData) return;
  if (!opts.skipSnapshot) snapshotActiveViewState();
  const steps = getStepsFromState(currentData.state);
  const hlIdx = activeHighlight ? getStepIndexFromPath(activeHighlight.path) : -1;
  const query = $("stepSearchInput").value.trim().toLowerCase();

  const forceCollapse = Boolean(opts.forceCollapse);
  $("ledgerHeaderArea").style.display = viewMode === "ledger" ? "block" : "none";
  $("timelineContainer").innerHTML =
    viewMode === "raw"
      ? renderRawJsonPanel(query, hlIdx, forceCollapse)
      : renderLedgerView(steps, hlIdx, query, forceCollapse);
  renderAuditHeatmap(buildLedgerEntries(steps, hlIdx));
  lastRenderedView = viewMode;
  lastRenderedRunId = currentRunId;

  if (viewMode === "raw") {
    const copyBtn = $("copyRawJsonBtn");
    if (copyBtn) {
      copyBtn.addEventListener("click", async () => {
        const rawText = JSON.stringify(currentData?.raw_state ?? currentData?.state ?? {}, null, 2);
        try {
          await navigator.clipboard.writeText(rawText);
          copyBtn.textContent = t("trace.copied");
          setTimeout(() => { copyBtn.textContent = t("trace.copyJson"); }, 1400);
        } catch (_e) {}
      });
    }
    $("timelineContainer").querySelectorAll(".raw-step-copy-btn").forEach((btn) => {
      btn.addEventListener("click", async (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        const idx = Number(btn.getAttribute("data-raw-idx"));
        const rawSteps = getRawStepsArray();
        const txt = JSON.stringify(rawSteps[idx] ?? {}, null, 2);
        const ok = await copyTextToClipboard(txt);
        if (ok) {
          btn.textContent = t("trace.copied");
          setTimeout(() => { btn.textContent = t("trace.copy"); }, 1200);
        }
      });
    });
    $("timelineContainer").querySelectorAll(".raw-step-head").forEach((head) => {
      head.addEventListener("click", () => {
        const card = head.closest(".raw-step-card");
        if (!card) return;
        const idxs = parseStepIndicesAttr(card);
        setSyncedAnchor(null, idxs.length ? idxs[0] : null);
      });
    });
  } else {
    $("timelineContainer").querySelectorAll(".ledger-row-head").forEach((head) => {
      const key = head.getAttribute("data-toggle");
      head.addEventListener("mouseenter", () => bindHoverSync(key, true));
      head.addEventListener("mouseleave", () => bindHoverSync(key, false));
      head.addEventListener("click", () => {
        const rowEl = head.closest(".ledger-row");
        const idxs = parseStepIndicesAttr(rowEl);
        syncedItemId = rowEl?.getAttribute("data-item-id") || null;
        if (idxs.length) syncedStepIdx = idxs[0];
        lastExplicitSyncAt = Date.now();
        const isCurrentlyOpen = head.getAttribute("data-open") === "1";
        rowOpenOverrides.set(key, !isCurrentlyOpen);
        renderTimeline();
      });
    });
    $("timelineContainer").querySelectorAll(".row-flag-btn").forEach((btn) => {
      btn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        toggleStepBookmark(Number(btn.getAttribute("data-bm-step")));
      });
    });
    $("timelineContainer").querySelectorAll(".row-tr-btn").forEach((btn) => {
      btn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        toggleStepTranslation(Number(btn.getAttribute("data-step")));
      });
    });
    $("timelineContainer").querySelectorAll(".step-json-toggle[data-mode-key]").forEach((btn) => {
      btn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        const rk = btn.getAttribute("data-mode-key");
        const targetMode = btn.getAttribute("data-dmode");
        const curMode = stepDetailModeByKey.get(rk) || "formatted";
        stepDetailModeByKey.set(rk, curMode === targetMode ? "formatted" : targetMode);
        renderTimeline();
      });
    });
    $("timelineContainer").querySelectorAll(".ledger-detail-copy-btn").forEach((btn) => {
      btn.addEventListener("click", async (ev) => {
        ev.stopPropagation();
        const detail = btn.closest(".ledger-detail");
        const body = detail?.querySelector(".ledger-detail-body");
        if (!body) return;
        const ok = await copyTextToClipboard(body.innerText || body.textContent || "");
        if (ok) {
          btn.textContent = t("trace.copied");
          setTimeout(() => { btn.textContent = t("trace.copy"); }, 1200);
        }
      });
    });
  }

  if (!forceCollapse && (activeHighlight?.item_id || hlIdx >= 0)) {
    const container = $("timelineContainer");
    const el = findElementForAnchor(container, activeHighlight?.item_id || null, hlIdx >= 0 ? hlIdx : null);
    if (el) {
      if (el.tagName === "DETAILS" && !el.open) {
        el.open = true;
        const rk = el.getAttribute("data-raw-key");
        if (rk) rawDetailsOpen.set(rk, true);
      }
      el.scrollIntoView({ behavior: "smooth", block: "center" });
    }
  } else if (pendingSyncJump && syncLinkEnabled && (syncedItemId || syncedStepIdx !== null)) {
    pendingSyncJump = false;
    const container = $("timelineContainer");
    const targetEl = findElementForAnchor(container, syncedItemId, syncedStepIdx);
    if (targetEl) {
      container.querySelectorAll(".sync-focus").forEach((x) => x.classList.remove("sync-focus"));
      targetEl.classList.add("sync-focus");
      scrollRowToTop(targetEl, "instant");
      viewScrollTop[viewMode] = container.scrollTop;
    } else {
      container.scrollTop = viewScrollTop[viewMode] || 0;
    }
  } else {
    pendingSyncJump = false;
    $("timelineContainer").scrollTop = viewScrollTop[viewMode] || 0;
  }
}

function renderAnalysis(audit) {
  const sumEl = $("analysisSummary");
  const cardsEl = $("analysisCards");
  if (!audit) {
    sumEl.innerHTML = "";
    cardsEl.innerHTML = `<div class="empty-hint">${esc(t("inspector.empty"))}<div style="margin-top:10px"><button id="drawerAuditBtn" class="btn-primary btn-sm">${esc(t("inspector.auditNow"))}</button></div></div>`;
    const btn = $("drawerAuditBtn");
    if (btn) btn.addEventListener("click", () => auditCurrent());
    return;
  }

  const answers = audit.answers || {};
  const resolvedMap = audit.resolved_evidence || {};
  const answerCount = Object.keys(answers).length;
  const ruleInfo = new Map();
  (defaultRulesSnapshot || []).forEach((r) => {
    if (r && r.question_id) ruleInfo.set(String(r.question_id), r);
  });

  sumEl.innerHTML = `
    <div class="kpi-strip">
      <div>
        <div class="muted-caption">${esc(t("inspector.questionsAnswered"))}</div>
        <div class="kpi-big">${answerCount}</div>
      </div>
      <div style="text-align:right">
        <div class="audit-model-caption">${esc(audit.model || "")}</div>
      </div>
    </div>`;

  cardsEl.innerHTML = Object.entries(answers)
    .map(([qid, ans]) => {
      if (!ans || typeof ans !== "object") return "";
      let body = "";
      const title =
        qid === "custom_question" && audit.custom_question_text
          ? t("inspector.customPrefix", { text: audit.custom_question_text })
          : qid;
      const rule = ruleInfo.get(qid) || null;
      const descText = rule && rule.description
        ? rule.description
        : (qid === "custom_question" ? "" : (rule ? rule.instructions || "" : ""));
      const descHtml = descText ? `<div class="ans-desc">${esc(descText)}</div>` : "";
      if (typeof ans.noul === "number") {
        const pct = Math.round(ans.noul * 100);
        body = `<div class="ans-head"><b>${esc(title)}</b><span style="font-weight:600">${pct}%</span></div>
          ${descHtml}
          <div class="bar-track"><div class="bar-fill neutral" style="width:${pct}%"></div></div>`;
      } else if ("choice" in ans) {
        body = `<div class="ans-head"><b>${esc(title)}</b><span class="pill accent">${esc(ans.choice)}</span></div>
          ${descHtml}`;
      } else if ("score" in ans) {
        const desc = (ans.legend || {})[String(Math.round(ans.score))] || "";
        body = `<div class="ans-head"><b>${esc(title)}</b><span class="pill accent">${ans.score}</span></div>
          ${descHtml}
          <div class="muted-caption">${esc(desc)}</div>`;
      }

      const evHtml = (resolvedMap[qid] || [])
        .map((ev, idx) => {
          const evPathStep = Array.isArray(ev.path) && typeof ev.path[0] === "number" ? ev.path[0] : null;
          const evStepLabel = getItemStepLabel(ev.item_id, evPathStep);
          return `<button class="ev-chip" data-ev='${esc(
            JSON.stringify({
              item_id: ev.item_id || null,
              path: ev.path,
              start: ev.start,
              end: ev.end,
              excerpt: ev.resolved_excerpt || ev.quoted_text,
            })
          )}'>
            <span class="ev-chip-head">${evStepLabel ? `<span class="item-id-badge">${esc(evStepLabel)}</span>` : ""}<span>${esc(t("inspector.evidenceN", { n: idx + 1 }))}</span></span>
            <span class="ev-chip-quote">${esc(ev.context_preview || ev.quoted_text)}</span>
          </button>`;
        })
        .join("");

      return `<div class="ans-row">${body}${evHtml}</div>`;
    })
    .join("");

  cardsEl.querySelectorAll(".ev-chip").forEach((btn) => {
    btn.addEventListener("click", () => {
      try {
        activeHighlight = JSON.parse(btn.getAttribute("data-ev"));
      } catch (_e) {
        return;
      }
      rowOpenOverrides.clear();
      const evStepIdx = getStepIndexFromPath(activeHighlight?.path);
      if (activeHighlight?.item_id) syncedItemId = activeHighlight.item_id;
      if (evStepIdx >= 0) {
        syncedStepIdx = evStepIdx;
        getVisibleSet(currentRunId).delete(String(evStepIdx));
      }
      updateTranslationControls();
      $("clearHlBtn").style.display = "inline-flex";
      renderTimeline();
    });
  });
}

function switchInspectorTab(tab) {
  const valid = ["rules", "causal", "reward", "diff", "efficiency", "manual"];
  inspectorTab = valid.includes(tab) ? tab : "rules";
  document.querySelectorAll("#inspectorTabGroup [data-itab]").forEach((b) => {
    b.classList.toggle("active", b.getAttribute("data-itab") === inspectorTab);
  });
  const panelMap = {
    rules: "inspectorTabRules",
    causal: "inspectorTabCausal",
    reward: "inspectorTabReward",
    diff: "inspectorTabDiff",
    efficiency: "inspectorTabEfficiency",
    manual: "inspectorTabManual",
  };
  Object.entries(panelMap).forEach(([k, id]) => {
    if ($(id)) $(id).style.display = inspectorTab === k ? "flex" : "none";
  });
  if (inspectorTab === "diff" && currentRunId && currentData && !currentData.behavior_diff) {
    loadBehavioralDiff();
  }
}

async function saveManualReview(patch) {
  if (!currentRunId) return;
  try {
    const res = await apiPost("/api/manual-review", { run_id: currentRunId, ...patch });
    if (res.error) {
      alert(res.error);
      return;
    }
    if (currentData && res.manual_review) {
      currentData.manual_review = res.manual_review;
    }
    if (Array.isArray(res.items)) {
      items = res.items;
      renderSessionList();
    }
    renderManualReviewTab();
    renderTimeline();
    setStatus(t("manual.saved"));
  } catch (err) {
    alert(String(err));
  }
}

async function toggleStepBookmark(stepIdx) {
  if (!currentRunId || !Number.isFinite(stepIdx)) return;
  await saveManualReview({ toggle_bookmark_step: stepIdx });
}

function renderManualReviewTab() {
  const el = $("inspectorTabManual");
  if (!el) return;
  if (!currentData) {
    el.innerHTML = `<div class="empty-hint">${esc(t("sidebar.empty"))}</div>`;
    return;
  }
  const mr = currentData.manual_review || { verdict: "pending", notes: "", bookmarks: {} };
  const verdict = mr.verdict || "pending";
  const notes = mr.notes || "";
  const bookmarks = mr.bookmarks || {};
  const bmKeys = Object.keys(bookmarks).sort((a, b) => Number(a) - Number(b));

  const verdicts = [
    ["pending", t("manual.verdictPending")],
    ["pass", t("manual.verdictPass")],
    ["fail", t("manual.verdictFail")],
    ["needs_followup", t("manual.verdictFollowup")],
  ];
  const verdictHtml = verdicts
    .map(
      ([val, label]) =>
        `<button type="button" class="manual-verdict-btn ${verdict === val ? "active" : ""}" data-verdict="${val}">${esc(label)}</button>`
    )
    .join("");

  const bmHtml = bmKeys.length
    ? `<div class="manual-bookmark-list">${bmKeys
        .map((sk) => {
          const b = bookmarks[sk] || {};
          return `<div class="manual-bookmark-item">
            <div class="manual-bookmark-head">
              <button type="button" class="manual-bookmark-jump" data-bm-jump="${esc(sk)}">#${esc(sk)}</button>
              <button type="button" class="btn-ghost btn-xs manual-bm-remove" data-bm-remove="${esc(sk)}" title="Remove">×</button>
            </div>
            <input class="manual-bookmark-note-input" data-bm-note-step="${esc(sk)}" value="${esc(b.note || "")}" placeholder="${esc(t("manual.bookmarkNotePlaceholder"))}" />
          </div>`;
        })
        .join("")}</div>`
    : `<div class="muted-caption">${esc(t("manual.bookmarksEmpty"))}</div>`;

  const rInfo = currentData.reward_scan?.reward || {};
  const flags = currentData.reward_scan?.flags || [];
  const flagsHtml = flags.length
    ? flags
        .slice(0, 8)
        .map(
          (f) => `<button class="diag-list-item" data-jump-item="${esc(f.item_id || "")}" data-jump="${f.step}" type="button">
            <span class="diag-list-main"><b>${esc(getItemStepLabel(f.item_id, f.step))}</b> ${esc(f.type)}</span>
            <span class="diag-list-meta" style="color:${f.severity === "high" ? "var(--dsw-status-danger)" : "var(--dsw-status-warn)"}">${esc(f.severity)}</span>
          </button>`
        )
        .join("")
    : `<div class="muted-caption">${esc(t("manual.staticClean"))}</div>`;

  const extActions = getEffectiveUiSlots().external_actions || [];
  const extHtml = extActions.length
    ? `<div class="manual-section">
        <div class="manual-section-title"><span>${esc(t("manual.extPluginsTitle"))}</span></div>
        ${extActions
          .map((ep) => {
            const cacheKey = `${currentRunId}::${ep.id}`;
            const cached = externalPluginResults.get(cacheKey);
            const resultTxt = cached
              ? `<div class="ext-plugin-result">${esc(cached.summary || JSON.stringify(cached, null, 2))}</div>`
              : "";
            return `<div class="ext-plugin-card">
              <div class="manual-bookmark-head">
                <span style="font-weight:600;font-size:var(--dsw-font-xs)">${esc(ep.name)}</span>
                <button type="button" class="btn-sm ext-plugin-run-btn" data-ext-pid="${esc(ep.id)}">${esc(ep.action_label)}</button>
              </div>
              <div class="muted-caption">${esc(ep.description || "")}</div>
              ${resultTxt}
            </div>`;
          })
          .join("")}
      </div>`
    : "";

  el.innerHTML = `
    <div class="manual-section">
      <div class="manual-section-title"><span>${esc(t("manual.verdictTitle"))}</span></div>
      <div class="manual-verdict-group">${verdictHtml}</div>
    </div>
    <div class="manual-section">
      <div class="manual-section-title"><span>${esc(t("manual.notesTitle"))}</span></div>
      <textarea id="manualNotesInput" class="manual-notes-textarea" placeholder="${esc(t("manual.notesPlaceholder"))}">${esc(notes)}</textarea>
      <div class="manual-notes-actions">
        <span class="muted-caption">${mr.updated_at ? new Date(mr.updated_at * 1000).toLocaleTimeString() : ""}</span>
        <button id="saveManualNotesBtn" type="button" class="btn-primary btn-sm">${esc(t("manual.saveNotes"))}</button>
      </div>
    </div>
    <div class="manual-section">
      <div class="manual-section-title"><span>${esc(t("manual.bookmarksTitle", { count: bmKeys.length }))}</span></div>
      ${bmHtml}
    </div>
    <div class="manual-section">
      <div class="manual-section-title">
        <span>${esc(t("manual.staticScanTitle"))}</span>
        ${rInfo.has_reward ? `<span class="pill">${esc(rInfo.source_field)}: ${esc(String(rInfo.raw_value))}</span>` : ""}
      </div>
      ${flagsHtml}
    </div>
    <div class="manual-section">
      <div class="manual-section-title">
        <span>${esc(t("dataset.manualTitle"))}</span>
        <button id="openDatasetsFromManualBtn" type="button" class="btn-ghost btn-xs">${esc(t("dataset.manageBtn"))}</button>
      </div>
      <div class="manual-dataset-box">
        <div class="manual-dataset-controls">
          <select id="manualDatasetSelect" class="manual-dataset-select">
            ${goldenDatasets.length
              ? goldenDatasets.map((d) => `<option value="${esc(d.id)}">${esc(d.name)} (v${Number(d.version || 1)})</option>`).join("")
              : `<option value="">${esc(t("dataset.defaultName"))}</option>`}
          </select>
          <button id="promoteCurrentToDatasetBtn" type="button" class="btn-primary btn-sm">${esc(t("dataset.promoteCurrentBtn"))}</button>
        </div>
        ${(() => {
          const hits = goldenDatasets.filter((d) => (d.items || []).some((it) => it.run_id === currentRunId));
          if (!hits.length) return "";
          return `<div class="manual-dataset-tags">${hits.map((d) => `<span class="pill accent">${esc(d.name)} v${Number(d.version || 1)}</span>`).join("")}</div>`;
        })()}
      </div>
    </div>
    ${extHtml}
  `;

  el.querySelectorAll(".manual-verdict-btn").forEach((btn) => {
    btn.addEventListener("click", () => saveManualReview({ verdict: btn.getAttribute("data-verdict") }));
  });
  $("saveManualNotesBtn")?.addEventListener("click", () => {
    saveManualReview({ notes: $("manualNotesInput")?.value || "" });
  });
  el.querySelectorAll("[data-bm-jump]").forEach((btn) => {
    btn.addEventListener("click", () => jumpToStepIndex(Number(btn.getAttribute("data-bm-jump"))));
  });
  el.querySelectorAll("[data-bm-remove]").forEach((btn) => {
    btn.addEventListener("click", () => toggleStepBookmark(Number(btn.getAttribute("data-bm-remove"))));
  });
  el.querySelectorAll(".manual-bookmark-note-input").forEach((inp) => {
    inp.addEventListener("change", () =>
      saveManualReview({
        bookmark_step: Number(inp.getAttribute("data-bm-note-step")),
        bookmark_note: inp.value,
      })
    );
  });
  el.querySelectorAll("[data-jump], [data-jump-item]").forEach((btn) => {
    btn.addEventListener("click", () => jumpToItem(btn.getAttribute("data-jump-item"), btn.getAttribute("data-jump")));
  });
  el.querySelectorAll(".ext-plugin-run-btn").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const pid = btn.getAttribute("data-ext-pid");
      if (!pid || !currentRunId) return;
      const res = await apiPost("/api/plugins/execute", {
        plugin_id: pid,
        action: "inspect",
        run_id: currentRunId,
      });
      if (res.error) {
        alert(res.error);
        return;
      }
      externalPluginResults.set(`${currentRunId}::${pid}`, res.result || {});
      renderManualReviewTab();
    });
  });
  $("openDatasetsFromManualBtn")?.addEventListener("click", openDatasetsModal);
  $("promoteCurrentToDatasetBtn")?.addEventListener("click", async () => {
    if (!currentRunId) return;
    const dsId = $("manualDatasetSelect")?.value || "";
    await promoteRunsToDataset({
      datasetId: dsId,
      datasetName: t("dataset.defaultName"),
      runIds: [currentRunId],
    });
  });
}

function jumpToItem(itemId, fallbackStepIdx = null) {
  const iid = itemId ? String(itemId).trim() : null;
  const desc = iid ? currentData?.trace_index?.by_id?.[iid] : null;
  let idx = fallbackStepIdx !== null && fallbackStepIdx !== undefined && fallbackStepIdx !== "" ? Number(fallbackStepIdx) : NaN;
  if (desc && typeof desc.primary_step_index === "number") {
    idx = desc.primary_step_index;
  }
  if (!iid && (!Number.isFinite(idx) || idx < 0)) return;
  const safeIdx = Number.isFinite(idx) && idx >= 0 ? idx : 0;
  activeHighlight = { item_id: iid, path: [safeIdx], start: null, end: null, excerpt: "" };
  syncedItemId = iid;
  syncedStepIdx = safeIdx;
  rowOpenOverrides.clear();
  getVisibleSet(currentRunId).delete(String(safeIdx));
  updateTranslationControls();
  if ($("clearHlBtn")) $("clearHlBtn").style.display = "inline-flex";
  renderTimeline();
  const container = $("timelineContainer");
  if (!container) return;
  const target = findElementForAnchor(container, iid, safeIdx);
  if (target) {
    if (target.tagName === "DETAILS" && !target.open) {
      target.open = true;
      const rk = target.getAttribute("data-raw-key");
      if (rk) rawDetailsOpen.set(rk, true);
    }
    target.scrollIntoView({ behavior: "smooth", block: "center" });
  }
}

function jumpToStepIndex(stepIdx, itemId = null) {
  jumpToItem(itemId, stepIdx);
}

function getDiagProfilePickerOptions() {
  const profiles = (auditConfigState.profiles && auditConfigState.profiles.length)
    ? auditConfigState.profiles
    : [{ id: "default", name: "Default", model: auditConfigState.model || "deepseek-chat" }];
  const isDecisionsProfile = (p) =>
    String(p?.protocol || "").toLowerCase() === "decisions" ||
    String(p?.model || "").toLowerCase().includes("raven-1");
  const preferredDiag = profiles.find((p) => p.id === auditConfigState.active_profile_id);
  const firstChatProfile = profiles.find((p) => !isDecisionsProfile(p));
  const curPid = selectedDiagProfileId && profiles.some((p) => p.id === selectedDiagProfileId)
    ? selectedDiagProfileId
    : (preferredDiag && !isDecisionsProfile(preferredDiag)
        ? preferredDiag.id
        : (firstChatProfile ? firstChatProfile.id : profiles[0].id));
  return profiles
    .map((p) => `<option value="${esc(p.id)}" ${p.id === curPid ? "selected" : ""}>${esc(p.name || p.id)} · ${esc(p.model)}</option>`)
    .join("");
}

function renderCausalTab(diag) {
  const el = $("inspectorTabCausal");
  if (!el) return;
  const pickerOpts = getDiagProfilePickerOptions();
  let mainHtml = "";
  if (diag) {
    const ca = diag.causal_attribution || {};
    const rootChip =
      ca.root_cause_step !== null && ca.root_cause_step !== undefined
        ? `<button class="step-jump-chip root" data-jump-item="${esc(ca.root_cause_item_id || "")}" data-jump="${ca.root_cause_step}" type="button">${esc(t("diag.rootCause"))} ${esc(getItemStepLabel(ca.root_cause_item_id, ca.root_cause_step))}</button>`
        : "";
    const sympChip =
      ca.observable_failure_step !== null && ca.observable_failure_step !== undefined
        ? `<button class="step-jump-chip symptom" data-jump-item="${esc(ca.observable_failure_item_id || "")}" data-jump="${ca.observable_failure_step}" type="button">${esc(t("diag.observableFail"))} ${esc(getItemStepLabel(ca.observable_failure_item_id, ca.observable_failure_step))}</button>`
        : "";
    const lagPill =
      ca.detection_lag > 0
        ? `<span class="pill">${esc(t("diag.lagSteps", { n: ca.detection_lag }))}</span>`
        : "";
    const chainHtml = (ca.causal_chain || [])
      .map(
        (n) => `<div class="causal-node">
          <button class="step-jump-chip" data-jump-item="${esc(n.item_id || "")}" data-jump="${n.step}" type="button">${esc(getItemStepLabel(n.item_id, n.step))}</button>
          <span>${esc(n.note || "")}</span>
        </div>`
      )
      .join("");

    mainHtml = `
      <div class="diag-card">
        <div class="diag-card-head">
          <span>${esc(t("diag.causalTitle"))}</span>
          <span class="pill accent">${esc(ca.root_cause_category || ca.outcome || "-")}</span>
        </div>
        ${(rootChip || sympChip) ? `<div class="causal-anchors">${rootChip}${lagPill}${sympChip}</div>` : `<div class="muted-caption">${esc(t("diag.noFailure"))}</div>`}
        ${ca.summary ? `<div class="diag-summary-text">${esc(ca.summary)}</div>` : ""}
        ${chainHtml ? `<div class="causal-chain">${chainHtml}</div>` : ""}
        ${ca.counterfactual ? `<div class="diag-counterfactual"><b>${esc(t("diag.counterfactual"))}:</b> ${esc(ca.counterfactual)}</div>` : ""}
      </div>
    `;
  } else {
    mainHtml = `<div class="empty-hint">${esc(t("diag.emptyHint"))}</div>`;
  }

  el.innerHTML = `
    <div class="diag-action-bar">
      <select id="causalProfilePicker" class="diag-profile-select">${pickerOpts}</select>
      <button id="runCausalBtn" class="btn-primary btn-sm" type="button">${esc(diag ? t("causal.rerunBtn") : t("causal.runBtn"))}</button>
    </div>
    ${mainHtml}
  `;

  $("causalProfilePicker")?.addEventListener("change", (e) => {
    selectedDiagProfileId = e.target.value;
  });
  $("runCausalBtn")?.addEventListener("click", () => diagnoseCurrent(null, "causal"));
  el.querySelectorAll("[data-jump], [data-jump-item]").forEach((btn) => {
    btn.addEventListener("click", () => jumpToItem(btn.getAttribute("data-jump-item"), btn.getAttribute("data-jump")));
  });
}

function renderRewardTab(diag, rewardScan) {
  const el = $("inspectorTabReward");
  if (!el) return;
  const pickerOpts = getDiagProfilePickerOptions();
  let rewardCardHtml = "";
  if (diag) {
    const rv = diag.reward_validity || {};
    const repNorm = rv.reported_reward?.normalized_score;
    const repPct = typeof repNorm === "number" ? Math.round(repNorm * 100) : null;
    const subPct = typeof rv.substantive_completion === "number" ? Math.round(rv.substantive_completion * 100) : 0;
    const verdict = rv.verdict || "inconclusive";
    const gapVal = rv.reward_substance_gap;
    const evIds = Array.isArray(rv.evidence_item_ids) ? rv.evidence_item_ids : [];
    const evSteps = Array.isArray(rv.evidence_steps) ? rv.evidence_steps : [];
    const evChips = evIds.length
      ? evIds
          .map((iid, idx) => `<button class="step-jump-chip" data-jump-item="${esc(iid)}" data-jump="${evSteps[idx] ?? ""}" type="button">${esc(getItemStepLabel(iid, evSteps[idx]))}</button>`)
          .join("")
      : evSteps
          .map((s) => `<button class="step-jump-chip" data-jump="${s}" type="button">#${s}</button>`)
          .join("");

    rewardCardHtml = `
      <div class="diag-card">
        <div class="diag-card-head">
          <span>${esc(t("diag.rewardTitle"))}</span>
          <span class="verdict-pill ${esc(verdict)}">${esc(t(`diag.verdict.${verdict}`))}</span>
        </div>
        <div class="reward-compare-bars">
          ${repPct !== null ? `<div class="reward-bar-row">
            <div class="reward-bar-head"><span>${esc(t("diag.reportedReward"))}</span><span>${repPct}% (${esc(String(rv.reported_reward?.raw_value ?? ""))})</span></div>
            <div class="bar-track"><div class="bar-fill ok" style="width:${repPct}%"></div></div>
          </div>` : `<div class="muted-caption">${esc(t("diag.noRewardField"))}</div>`}
          <div class="reward-bar-row">
            <div class="reward-bar-head"><span>${esc(t("diag.substantiveComp"))}</span><span>${subPct}%</span></div>
            <div class="bar-track"><div class="bar-fill ${subPct >= 70 ? "ok" : "danger"}" style="width:${subPct}%"></div></div>
          </div>
        </div>
        <div style="display:flex;gap:6px;flex-wrap:wrap">
          ${typeof gapVal === "number" ? `<span class="pill">${esc(t("diag.rewardGap", { gap: (gapVal >= 0 ? "+" : "") + Math.round(gapVal * 100) + "%" }))}</span>` : ""}
          ${rv.hacking_type && rv.hacking_type !== "none" ? `<span class="pill">${esc(rv.hacking_type)}</span>` : ""}
        </div>
        ${rv.summary ? `<div class="diag-summary-text">${esc(rv.summary)}</div>` : ""}
        ${evChips ? `<div class="causal-anchors">${evChips}</div>` : ""}
      </div>
    `;
  } else {
    rewardCardHtml = `<div class="empty-hint">${esc(t("diag.emptyHint"))}</div>`;
  }

  const rInfo = rewardScan?.reward || {};
  const flags = rewardScan?.flags || [];
  const flagsHtml = flags
    .slice(0, 8)
    .map(
      (f) => `<button class="diag-list-item" data-jump-item="${esc(f.item_id || "")}" data-jump="${f.step}" type="button">
        <span class="diag-list-main"><b>${esc(getItemStepLabel(f.item_id, f.step))}</b> ${esc(f.type)}</span>
        <span class="diag-list-meta" style="color:${f.severity === "high" ? "var(--dsw-status-danger)" : "var(--dsw-status-warn)"}">${esc(f.severity)}</span>
      </button>`
    )
    .join("");

  const staticCard = `
    <div class="diag-card">
      <div class="diag-card-head">
        <span>${esc(t("diag.staticFlagsTitle"))}</span>
        ${rInfo.has_reward ? `<span class="pill">${esc(rInfo.source_field)}: ${esc(String(rInfo.raw_value))}</span>` : ""}
      </div>
      ${flagsHtml || `<div class="muted-caption">${esc(t("diag.noStaticFlags"))}</div>`}
    </div>
  `;

  el.innerHTML = `
    <div class="diag-action-bar">
      <select id="rewardProfilePicker" class="diag-profile-select">${pickerOpts}</select>
      <button id="runRewardBtn" class="btn-primary btn-sm" type="button">${esc(diag ? t("reward.rerunBtn") : t("reward.runBtn"))}</button>
    </div>
    ${rewardCardHtml}
    ${staticCard}
  `;

  $("rewardProfilePicker")?.addEventListener("change", (e) => {
    selectedDiagProfileId = e.target.value;
  });
  $("runRewardBtn")?.addEventListener("click", () => diagnoseCurrent(null, "reward"));
  el.querySelectorAll("[data-jump], [data-jump-item]").forEach((btn) => {
    btn.addEventListener("click", () => jumpToItem(btn.getAttribute("data-jump-item"), btn.getAttribute("data-jump")));
  });
}

async function loadBehavioralDiff(peerId = null, useLlm = false) {
  const rid = currentRunId;
  if (!rid) return;
  const el = $("inspectorTabDiff");
  if (el && !currentData?.behavior_diff) {
    el.innerHTML = `<div class="empty-hint">${esc(t("diff.running"))}</div>`;
  }
  const lang = window.TrajLensI18n?.getLang?.() || document.documentElement.lang || "zh-CN";
  let res;
  if (useLlm) {
    const pid = $("diffProfilePicker")?.value || selectedDiagProfileId || auditConfigState.active_profile_id || "";
    res = await apiPost("/api/behavior-diff", {
      run_id: rid,
      peer_id: peerId || "",
      use_llm: true,
      profile_id: pid,
      lang,
    });
  } else {
    const q = new URLSearchParams({ run_id: rid, lang });
    if (peerId) q.set("peer_id", peerId);
    res = await apiGet(`/api/behavior-diff?${q.toString()}`);
  }
  if (currentRunId !== rid) return;
  if (res?.error) {
    if (el) el.innerHTML = `<div class="empty-hint">${esc(res.error)}</div>`;
    return;
  }
  if (currentData && res?.diff) {
    currentData.behavior_diff = res.diff;
    renderBehavioralDiffTab(res.diff);
  }
}

function renderBehavioralDiffTab(diff) {
  const el = $("inspectorTabDiff");
  if (!el) return;
  if (!diff) {
    el.innerHTML = `<div class="empty-hint">${esc(t("diff.running"))}</div>`;
    return;
  }

  const samePeers = Array.isArray(diff.same_state_peers) ? diff.same_state_peers : [];
  const allPeers = Array.isArray(diff.all_peers) ? diff.all_peers : [];
  const selectedId = diff.selected_peer?.run_id || "";
  const peerList = samePeers.length ? samePeers : allPeers;

  if (!peerList.length) {
    el.innerHTML = `<div class="empty-hint">${esc(t("diff.noPeers"))}</div>`;
    return;
  }

  const peerOpts = [
    ...samePeers.map((p) => `<option value="${esc(p.run_id)}" ${p.run_id === selectedId ? "selected" : ""}>[${esc(p.outcome)}] ${esc(getSessionDisplayName(p.run_id, p.name))} (${esc(p.match_reason)})</option>`),
    ...(samePeers.length && allPeers.length > samePeers.length ? [`<option disabled>──────────</option>`] : []),
    ...allPeers
      .filter((p) => !samePeers.some((sp) => sp.run_id === p.run_id))
      .map((p) => `<option value="${esc(p.run_id)}" ${p.run_id === selectedId ? "selected" : ""}>[${esc(p.outcome)}] ${esc(getSessionDisplayName(p.run_id, p.name))}</option>`),
  ].join("");

  const cohort = diff.cohort_counts || { total: 1, succeeded: 0, failed: 0, unknown: 0 };
  const pickerOpts = getDiagProfilePickerOptions();
  const syn = diff.synthesis || {};
  const fd = diff.first_divergence;
  const mPct = Number(diff.model_variance_pct ?? 50);
  const ePct = Number(diff.env_noise_pct ?? 50);

  const divHtml = fd
    ? `<div class="diag-card">
        <div class="diag-card-head">
          <span>${esc(t("diff.firstDiverge"))}</span>
          <button class="step-jump-chip ${fd.divergence_type === "environment_noise" ? "symptom" : "root"}" data-jump-item="${esc(fd.target_item_id || "")}" data-jump="${fd.target_step}" type="button">${esc(getItemStepLabel(fd.target_item_id, fd.target_step))}</button>
        </div>
        <div class="diag-summary-text">${esc(fd.reason || "")}</div>
        <div class="diff-diverge-grid">
          <div class="diff-diverge-col">
            <div class="diff-diverge-label">${esc(t("diff.targetCol"))} (#${fd.target_step})</div>
            <div>${esc(fd.target_action || "-")}</div>
          </div>
          <div class="diff-diverge-col">
            <div class="diff-diverge-label">${esc(t("diff.peerCol"))} (#${fd.peer_step})</div>
            <div>${esc(fd.peer_action || "-")}</div>
          </div>
        </div>
      </div>`
    : "";

  const deltaRows = (diff.action_deltas || [])
    .slice(0, 6)
    .map(
      (d) => `<tr>
        <td><code>${esc(d.tool)}</code></td>
        <td>${d.target_count}</td>
        <td>${d.peer_count}</td>
        <td style="color:${d.delta > 0 ? "var(--dsw-accent)" : d.delta < 0 ? "var(--dsw-status-warn)" : "var(--dsw-fg-muted)"}">${d.delta > 0 ? "+" + d.delta : d.delta}</td>
      </tr>`
    )
    .join("");

  const alertsHtml = (diff.shortcut_signals || [])
    .map((s) => `<div class="diff-alert ${s.severity === "high" ? "high" : ""}">${esc(s.message)}</div>`)
    .join("");

  el.innerHTML = `
    <div class="diag-action-bar">
      <select id="diffProfilePicker" class="diag-profile-select">${pickerOpts}</select>
      <button id="runAiDiffBtn" class="btn-primary btn-sm" type="button">${esc(t("diff.runAiBtn"))}</button>
    </div>
    <div class="diag-card">
      <div class="diag-card-head">
        <span>${esc(t("diff.cohortTitle"))}</span>
        <span class="pill accent">${esc(t("diff.sameStateCount", { n: cohort.total }))}</span>
      </div>
      <div class="diff-cohort-strip">
        <span class="pill">OK: ${cohort.succeeded}</span>
        <span class="pill">FAIL: ${cohort.failed}</span>
        <span class="pill">UNK: ${cohort.unknown}</span>
      </div>
      <div class="diff-peer-bar" style="margin-top:4px">
        <select id="diffPeerSelect">${peerOpts}</select>
      </div>
    </div>
    ${diff.selected_peer ? `
      <div class="diag-card">
        <div class="diag-card-head">
          <span>${esc(t("diff.modelVsEnv"))}</span>
          <span class="pill">${esc(syn.source || "deterministic")}</span>
        </div>
        <div class="diff-split-legend">
          <span>${esc(t("diff.modelShare", { pct: mPct }))}</span>
          <span>${esc(t("diff.envShare", { pct: ePct }))}</span>
        </div>
        <div class="diff-split-bar">
          <div class="diff-bar-model" style="width:${mPct}%"></div>
          <div class="diff-bar-env" style="width:${ePct}%"></div>
        </div>
        ${syn.summary ? `<div class="diag-summary-text">${esc(syn.summary)}</div>` : ""}
      </div>
      ${divHtml}
      ${alertsHtml ? `<div class="diag-card"><div class="diag-card-head"><span>${esc(t("diff.shortcutTitle"))}</span></div>${alertsHtml}</div>` : ""}
      ${deltaRows ? `<div class="diag-card">
        <div class="diag-card-head"><span>${esc(t("diff.actionDeltas"))}</span></div>
        <table class="diff-table">
          <thead><tr><th>Tool</th><th>${esc(t("diff.targetCol"))}</th><th>${esc(t("diff.peerCol"))}</th><th>Δ</th></tr></thead>
          <tbody>${deltaRows}</tbody>
        </table>
      </div>` : ""}
    ` : `<div class="empty-hint">${esc(t("diff.noPeers"))}</div>`}
  `;

  $("diffPeerSelect")?.addEventListener("change", (e) => loadBehavioralDiff(e.target.value, false));
  $("diffProfilePicker")?.addEventListener("change", (e) => {
    selectedDiagProfileId = e.target.value;
  });
  $("runAiDiffBtn")?.addEventListener("click", () => loadBehavioralDiff($("diffPeerSelect")?.value || null, true));
  el.querySelectorAll("[data-jump], [data-jump-item]").forEach((btn) => {
    btn.addEventListener("click", () => jumpToItem(btn.getAttribute("data-jump-item"), btn.getAttribute("data-jump")));
  });
}

function renderEfficiencyTab(eff) {
  const el = $("inspectorTabEfficiency");
  if (!el) return;
  if (!eff) {
    el.innerHTML = `<div class="empty-hint">${esc(t("eff.noIssues"))}</div>`;
    return;
  }
  const score = Number(eff.efficiency_score ?? 0);
  const grade = eff.grade || (score >= 70 ? "good" : score >= 45 ? "fair" : "poor");
  const effPct = Math.round(Number(eff.effective_step_ratio || 0) * 100);
  const curve = Array.isArray(eff.curve) ? eff.curve : [];

  let svgHtml = "";
  if (curve.length >= 2) {
    const w = 300;
    const h = 122;
    const padL = 28;
    const padR = 10;
    const padT = 10;
    const padB = 18;
    const plotW = w - padL - padR;
    const plotH = h - padT - padB;
    const maxA = Math.max(1, curve[curve.length - 1].action_idx || curve.length - 1);
    const pts = curve.map((p) => {
      const x = padL + (p.action_idx / maxA) * plotW;
      const y = padT + plotH - (Number(p.progress_pct || 0) / 100) * plotH;
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    });
    const areaPts = `${padL},${padT + plotH} ${pts.join(" ")} ${(padL + plotW).toFixed(1)},${padT + plotH}`;
    let kneeEl = "";
    if (eff.knee_step !== null && eff.knee_step !== undefined) {
      const kPt = curve.find((p) => p.step >= eff.knee_step) || curve[curve.length - 1];
      const kx = padL + (kPt.action_idx / maxA) * plotW;
      const ky = padT + plotH - (Number(kPt.progress_pct || 0) / 100) * plotH;
      kneeEl = `<line x1="${kx.toFixed(1)}" y1="${padT}" x2="${kx.toFixed(1)}" y2="${padT + plotH}" stroke="#7c3aed" stroke-width="1.2" stroke-dasharray="3 3" />
        <circle cx="${kx.toFixed(1)}" cy="${ky.toFixed(1)}" r="5" fill="rgba(124,58,237,0.18)" />
        <circle cx="${kx.toFixed(1)}" cy="${ky.toFixed(1)}" r="2.8" fill="#7c3aed" />`;
    }
    const yMid = padT + plotH * 0.5;
    const firstStep = curve[0]?.step ?? 0;
    const lastStep = curve[curve.length - 1]?.step ?? maxA;
    svgHtml = `<svg class="eff-svg" viewBox="0 0 ${w} ${h}" preserveAspectRatio="xMidYMid meet">
      <defs>
        <linearGradient id="effAreaGrad" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stop-color="var(--dsw-accent)" stop-opacity="0.22" />
          <stop offset="100%" stop-color="var(--dsw-accent)" stop-opacity="0.01" />
        </linearGradient>
      </defs>
      <line x1="${padL}" y1="${padT}" x2="${w - padR}" y2="${padT}" stroke="var(--dsw-border-subtle)" stroke-width="1" stroke-dasharray="2 3" />
      <line x1="${padL}" y1="${yMid.toFixed(1)}" x2="${w - padR}" y2="${yMid.toFixed(1)}" stroke="var(--dsw-border-subtle)" stroke-width="1" stroke-dasharray="2 3" />
      <line x1="${padL}" y1="${padT + plotH}" x2="${w - padR}" y2="${padT + plotH}" stroke="var(--dsw-border-default)" stroke-width="1" />
      <line x1="${padL}" y1="${padT + plotH}" x2="${w - padR}" y2="${padT}" stroke="var(--dsw-border-strong)" stroke-width="1" stroke-dasharray="3 3" opacity="0.55" />
      <text x="${padL - 4}" y="${padT + 3}" text-anchor="end" font-size="8.5" fill="var(--dsw-fg-muted)" font-family="var(--dsw-font-mono)">100%</text>
      <text x="${padL - 4}" y="${(yMid + 3).toFixed(1)}" text-anchor="end" font-size="8.5" fill="var(--dsw-fg-muted)" font-family="var(--dsw-font-mono)">50%</text>
      <text x="${padL - 4}" y="${padT + plotH + 3}" text-anchor="end" font-size="8.5" fill="var(--dsw-fg-muted)" font-family="var(--dsw-font-mono)">0%</text>
      <text x="${padL}" y="${h - 4}" text-anchor="start" font-size="8.5" fill="var(--dsw-fg-muted)" font-family="var(--dsw-font-mono)">#${firstStep}</text>
      <text x="${w - padR}" y="${h - 4}" text-anchor="end" font-size="8.5" fill="var(--dsw-fg-muted)" font-family="var(--dsw-font-mono)">#${lastStep}</text>
      <polygon points="${areaPts}" fill="url(#effAreaGrad)" />
      <polyline points="${pts.join(" ")}" fill="none" stroke="var(--dsw-accent)" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" />
      ${kneeEl}
    </svg>`;
  }

  const kneeChip =
    eff.knee_step !== null && eff.knee_step !== undefined
      ? `<button class="step-jump-chip knee" data-jump-item="${esc(eff.knee_item_id || "")}" data-jump="${eff.knee_step}" type="button">${esc(t("eff.kneeLabel", { step: getItemStepLabel(eff.knee_item_id, eff.knee_step).replace(/^#/, "") }))}</button>`
      : "";
  const tailTxt =
    eff.wasted_tail_steps > 0
      ? `<span class="muted-caption">${esc(t("eff.wastedTail", { n: eff.wasted_tail_steps, pct: Math.round((eff.wasted_tail_ratio || 0) * 100) }))}</span>`
      : "";

  const redHtml = (eff.redundant_calls || [])
    .slice(0, 8)
    .map(
      (r) => `<button class="diag-list-item" data-jump-item="${esc(r.item_id || "")}" data-jump="${r.step}" type="button">
        <span class="diag-list-main"><b>${esc(getItemStepLabel(r.item_id, r.step))}</b> ${esc(r.title)}</span>
        <span class="diag-list-meta" style="color:var(--dsw-fg-muted)">=${r.repeat_of_step !== null ? esc(getItemStepLabel(r.repeat_of_item_id, r.repeat_of_step)) : ""}</span>
      </button>`
    )
    .join("");

  const loopHtml = (eff.loop_segments || [])
    .slice(0, 6)
    .map(
      (lp) => `<button class="diag-list-item" data-jump-item="${esc(lp.start_item_id || "")}" data-jump="${lp.start_step}" type="button">
        <span class="diag-list-main"><b>${esc(getItemStepLabel(lp.start_item_id, lp.start_step))}–${esc(getItemStepLabel(lp.end_item_id, lp.end_step))}</b> ${esc(lp.target)}</span>
        <span class="diag-list-meta" style="color:var(--dsw-status-warn)">×${lp.count}</span>
      </button>`
    )
    .join("");

  const recHtml = (eff.recovery_events || [])
    .slice(0, 6)
    .map(
      (rv) => `<button class="diag-list-item" data-jump-item="${esc(rv.error_item_id || "")}" data-jump="${rv.error_step}" type="button">
        <span class="diag-list-main"><b>${esc(getItemStepLabel(rv.error_item_id, rv.error_step))}</b> ${esc(rv.title)}</span>
        <span class="diag-list-meta" style="color:${rv.recovered ? "var(--dsw-status-warn)" : "var(--dsw-status-danger)"}">+${rv.steps_cost}</span>
      </button>`
    )
    .join("");

  el.innerHTML = `
    <div class="eff-kpi-grid">
      <div class="eff-kpi-card">
        <div class="eff-kpi-label">${esc(t("eff.score"))}</div>
        <div class="eff-kpi-val ${grade}">${score}</div>
      </div>
      <div class="eff-kpi-card">
        <div class="eff-kpi-label">${esc(t("eff.effectiveRatio"))}</div>
        <div class="eff-kpi-val">${effPct}%</div>
        <div class="eff-kpi-sub">${eff.productive_actions || 0} / ${eff.total_actions || 0}</div>
      </div>
      <div class="eff-kpi-card">
        <div class="eff-kpi-label">${esc(t("eff.redundant"))}</div>
        <div class="eff-kpi-val ${eff.redundant_count > 3 ? "fair" : ""}">${eff.redundant_count || 0}</div>
      </div>
      <div class="eff-kpi-card">
        <div class="eff-kpi-label">${esc(t("eff.recovery"))}</div>
        <div class="eff-kpi-val ${eff.total_recovery_steps > 5 ? "poor" : ""}">${eff.total_recovery_steps || 0}</div>
        <div class="eff-kpi-sub">${esc(t("eff.estTokens", { n: eff.total_tokens || 0 }))}</div>
      </div>
    </div>
    ${svgHtml ? `<div class="eff-chart-card">
      <div class="diag-card-head"><span>${esc(t("eff.curveTitle"))}</span>${kneeChip}</div>
      ${svgHtml}
      ${tailTxt}
    </div>` : ""}
    ${redHtml ? `<div class="diag-card"><div class="diag-card-head"><span>${esc(t("eff.redundantList"))}</span></div>${redHtml}</div>` : ""}
    ${loopHtml ? `<div class="diag-card"><div class="diag-card-head"><span>${esc(t("eff.loopList"))}</span></div>${loopHtml}</div>` : ""}
    ${recHtml ? `<div class="diag-card"><div class="diag-card-head"><span>${esc(t("eff.recoveryList"))}</span></div>${recHtml}</div>` : ""}
    ${!redHtml && !loopHtml && !recHtml ? `<div class="empty-hint">${esc(t("eff.noIssues"))}</div>` : ""}
  `;

  el.querySelectorAll("[data-jump], [data-jump-item]").forEach((btn) => {
    btn.addEventListener("click", () => jumpToItem(btn.getAttribute("data-jump-item"), btn.getAttribute("data-jump")));
  });
}

function renderDiagnosisTab(diag, rewardScan) {
  renderCausalTab(diag);
  renderRewardTab(diag, rewardScan);
}

async function diagnoseCurrent(targetRunId = null, scope = "all") {
  const rid = targetRunId || currentRunId;
  if (!rid) return;
  if (rid !== currentRunId) await selectTrajectory(rid);
  if (!currentData || currentRunId !== rid) return;

  setInspectorOpen(true);
  const allowed = getEffectiveUiSlots().inspector_tabs || [];
  if (scope === "reward" && allowed.includes("reward")) {
    switchInspectorTab("reward");
  } else if (allowed.includes("causal")) {
    switchInspectorTab("causal");
  } else if (allowed.includes("reward")) {
    switchInspectorTab("reward");
  }
  setStatus(t("diag.running"));
  const btn = scope === "reward" ? $("runRewardBtn") : $("runCausalBtn");
  if (btn) btn.disabled = true;

  const picker = scope === "reward" ? $("rewardProfilePicker") : $("causalProfilePicker");
  const pid = picker?.value || selectedDiagProfileId || auditConfigState.active_profile_id || "";
  const diagLang = window.TrajLensI18n?.getLang?.() || document.documentElement.lang || "zh-CN";
  const res = await apiPost("/api/diagnose", { run_id: rid, lang: diagLang, profile_id: pid, scope });
  if (btn) btn.disabled = false;
  if (res.error) {
    setStatus(t("diag.failed"));
    alert(res.error);
    return;
  }
  items = res.items || items;
  renderSessionList();
  if (currentRunId === rid && currentData) {
    currentData.diagnosis = res.diagnosis;
    renderDiagnosisTab(res.diagnosis, currentData.reward_scan);
    renderTimeline();
  }
  setStatus(t("status.ready"));
}

async function auditCurrent(customQuestion = "") {
  const rid = currentRunId;
  if (!rid) return;
  const q = typeof customQuestion === "string" ? customQuestion.trim() : "";
  setStatus(q ? t("status.customAuditing") : t("status.auditing"));
  const res = await apiPost("/api/audit", {
    run_id: rid,
    custom_question: q,
    ...getAuditProviderPayload(),
  });
  if (res.error) {
    setStatus(t("status.auditFailed"));
    alert(res.error);
    return;
  }
  if (q) {
    $("customQuestionInput").value = "";
    $("dockAuditBtn").classList.add("idle");
  }
  items = res.items || items;
  renderSessionList();
  if (currentRunId === rid && currentData) {
    currentData.audit = res.audit;
    renderAnalysis(res.audit);
    renderTimeline();
    setInspectorOpen(true);
  }
  setStatus(t("status.ready"));
}

async function toggleStepTranslation(stepIndex) {
  const rid = currentRunId;
  if (!rid) return;
  const key = String(stepIndex);
  const vis = getVisibleSet(rid);

  if (vis.has(key)) {
    vis.delete(key);
    updateTranslationControls();
    renderTimeline();
    return;
  }

  if (currentData?.translation?.steps?.[key]) {
    vis.add(key);
    updateTranslationControls();
    renderTimeline();
    return;
  }

  setStatus(t("status.trStep", { step: stepIndex }));
  const res = await apiPost("/api/translate", {
    run_id: rid,
    step_index: stepIndex,
  });
  if (res.error) {
    setStatus(t("status.trFailed"));
    alert(res.error);
    return;
  }
  vis.add(key);
  if (currentRunId === rid && currentData) {
    currentData.translation = res.translation;
    updateTranslationControls();
    renderTimeline();
  }
  setStatus(t("status.ready"));
}

async function toggleRunTranslation(targetRunId = null) {
  const rid = targetRunId || currentRunId;
  if (!rid) return;
  if (rid !== currentRunId) {
    await selectTrajectory(rid);
  }
  if (!currentData || currentRunId !== rid) return;

  const vis = getVisibleSet(rid);
  if (isRunShowingTranslation(rid)) {
    vis.clear();
    updateTranslationControls();
    renderTimeline();
    return;
  }

  const steps = getStepsFromState(currentData.state);
  const cached = currentData?.translation?.steps || {};
  if (steps.length > 0 && steps.every((_s, i) => Boolean(cached[String(i)]))) {
    steps.forEach((_s, i) => vis.add(String(i)));
    updateTranslationControls();
    renderTimeline();
    return;
  }

  setStatus(t("status.trRun"));
  const res = await apiPost("/api/translate", { run_id: rid });
  if (res.error) {
    setStatus(t("status.trFailed"));
    alert(res.error);
    return;
  }
  if (res.translation) {
    Object.keys(res.translation.steps || {}).forEach((k) => vis.add(k));
    if (currentRunId === rid && currentData) {
      currentData.translation = res.translation;
      updateTranslationControls();
      renderTimeline();
    }
    setStatus(t("status.ready"));
    return;
  }

  const timer = setInterval(async () => {
    try {
      const st = await apiGet(`/api/translate/status?run_id=${encodeURIComponent(rid)}`);
      const job = st.job || {};
      if (st.translation) {
        Object.keys(st.translation.steps || {}).forEach((k) => vis.add(k));
        if (currentRunId === rid && currentData) {
          currentData.translation = st.translation;
          updateTranslationControls();
          renderTimeline();
        }
      }
      setStatus(t("status.trProgress", { done: job.done || 0, total: job.total || 0 }));
      if (!job.running) {
        clearInterval(timer);
        if (job.error_msg) {
          setStatus(t("status.trError"));
          alert(job.error_msg);
        } else {
          setStatus(t("status.ready"));
        }
      }
    } catch (_err) {
      clearInterval(timer);
      setStatus(t("status.trError"));
    }
  }, 600);
}

function exportCurrentAuditMarkdown() {
  if (!currentData) return;
  const audit = currentData.audit;
  if (!audit) {
    alert(t("inspector.exportNoAudit"));
    return;
  }
  const lines = [
    t("export.md.title", { runId: currentData.run_id }),
    ``,
    t("export.md.agent", { agent: currentData.agent_type || "generic" }),
    t("export.md.source", { source: currentData.source || "-" }),
    t("export.md.model", { model: audit.model || "-", protocol: audit.protocol || "-" }),
    ``,
    t("export.md.section"),
  ];
  Object.entries(audit.answers || {}).forEach(([qid, ans]) => {
    if (typeof ans.noul === "number") {
      lines.push(`- **${qid}**: ${(ans.noul * 100).toFixed(1)}%`);
    } else if ("choice" in ans) {
      lines.push(`- **${qid}**: \`${ans.choice}\``);
    } else if ("score" in ans) {
      lines.push(`- **${qid}**: ${ans.score}`);
    }
    ((audit.resolved_evidence || {})[qid] || []).forEach((ev, idx) => {
      lines.push(
        t("export.md.evidence", {
          n: idx + 1,
          path: JSON.stringify(ev.path),
          text: ev.context_preview || ev.quoted_text,
        })
      );
    });
  });
  const blob = new Blob([lines.join("\n")], { type: "text/markdown;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `${currentData.run_id}_audit.md`;
  a.click();
  URL.revokeObjectURL(url);
}

async function saveTranslateConfig() {
  const payload = {
    active_profile_id: translateDraftActiveId,
    profiles: translateDraftProfiles.map((p) => {
      const item = {
        id: p.id,
        name: (p.name || p.id).trim(),
        base_url: (p.base_url || "").trim() || "https://api.deepseek.com/v1",
        model: p.model,
        models: p.models,
        clear_api_key: Boolean(p._keyCleared),
      };
      const tk = (p._newKey || "").trim();
      if (tk) {
        item.api_key = tk;
        item.clear_api_key = false;
      }
      return item;
    }),
    lang_from: $("translateFromInput")?.value.trim() || "English",
    lang_to: $("translateToInput")?.value.trim() || "Simplified Chinese",
    prompt_template: $("translatePromptInput")?.value || "",
  };
  const res = await apiPost("/api/translate/config", payload);
  if (res.error) {
    alert(res.error);
    return;
  }
  applyTranslateConfigToUI(res);
  setStatus(t("settings.trSaved", { model: res.model }));
}

function setupModals() {
  const closeAll = () => {
    if ($("settingsModal")) $("settingsModal").style.display = "none";
    if ($("shortcutsModal")) $("shortcutsModal").style.display = "none";
    if ($("datasetsModal")) $("datasetsModal").style.display = "none";
  };

  const openSettings = (tab = "general") => {
    closeAll();
    switchSettingsTab(tab);
    $("settingsModal").style.display = "flex";
  };
  $("openShortcutsBtn")?.addEventListener("click", () => {
    closeAll();
    if ($("shortcutsModal")) $("shortcutsModal").style.display = "flex";
  });
  if ($("shortcutsModal")) {
    $("shortcutsModal").addEventListener("click", (e) => {
      if (e.target === $("shortcutsModal")) closeAll();
    });
  }
  $("dockRulesBtn").addEventListener("click", () => openSettings("rules"));
  $("openSettingsBtn").addEventListener("click", () => openSettings("general"));
  if ($("quickModelBtn")) $("quickModelBtn").addEventListener("click", () => openSettings("audit"));
  $("dockModelBtn").addEventListener("click", (e) => {
    e.stopPropagation();
    const menu = $("dockModelMenu");
    if (!menu) {
      openSettings("audit");
      return;
    }
    const wasOpen = menu.style.display === "flex";
    closeFloatingMenus();
    if (!wasOpen) {
      renderDockModelMenu(() => openSettings("audit"));
      menu.style.display = "flex";
    }
  });
  if ($("dockModelMenu")) {
    $("dockModelMenu").addEventListener("click", (e) => e.stopPropagation());
  }

  document.querySelectorAll(".modal-close").forEach((btn) => btn.addEventListener("click", closeAll));
  if ($("settingsModal")) {
    $("settingsModal").addEventListener("click", (e) => {
      if (e.target === $("settingsModal")) closeAll();
    });
  }
  if ($("datasetsModal")) {
    $("datasetsModal").addEventListener("click", (e) => {
      if (e.target === $("datasetsModal")) closeAll();
    });
  }
  window.addEventListener("keydown", (e) => {
    if (e.key === "Escape") closeAll();
  });
}

async function init() {
  if (window.electronAPI?.getBackendUrl) {
    API_BASE = await window.electronAPI.getBackendUrl();
  }
  if (window.electronAPI?.getApiToken) {
    API_TOKEN = (await window.electronAPI.getApiToken()) || "";
  } else {
    API_TOKEN = document.querySelector('meta[name="trajlens-api-token"]')?.getAttribute("content") || "";
  }
  if (window.TrajLensI18n) {
    window.TrajLensI18n.applyToDom();
    if ($("uiLangSelect")) {
      $("uiLangSelect").value = window.TrajLensI18n.getPref();
      $("uiLangSelect").addEventListener("change", (e) => applyLanguage(e.target.value));
    }
  }
  setupModals();

  applyTheme(themePref);
  $("themeCycleBtn").addEventListener("click", () => {
    const order = ["light", "dark", "system"];
    applyTheme(order[(order.indexOf(themePref) + 1) % order.length]);
  });
  document.querySelectorAll("#themeSettingGroup [data-theme-pref]").forEach((b) => {
    b.addEventListener("click", () => applyTheme(b.getAttribute("data-theme-pref")));
  });

  const rawSavedCodeSize = localStorage.getItem("trajlens.codeSize") || "13px";
  const savedCodeSize = rawSavedCodeSize === "11px" ? "12px" : rawSavedCodeSize;
  localStorage.setItem("trajlens.codeSize", savedCodeSize);
  document.documentElement.style.setProperty("--dsw-code-size", savedCodeSize);
  ensureSelectOption($("codeSizeSelect"), savedCodeSize);
  $("codeSizeSelect").value = savedCodeSize;
  $("codeSizeSelect").addEventListener("change", (e) => {
    localStorage.setItem("trajlens.codeSize", e.target.value);
    document.documentElement.style.setProperty("--dsw-code-size", e.target.value);
  });

  $("toggleSidebarBtn").addEventListener("click", () => {
    $("sidebar").classList.toggle("collapsed");
  });

  const openHome = () => {
    onSourceChange();
    showHomeStage(true);
  };
  $("openHomeBtn").addEventListener("click", openHome);
  $("openExplorerBtn")?.addEventListener("click", openExplorerStage);
  $("dockImportBtn").addEventListener("click", openHome);

  document.querySelectorAll("#explorerModeGroup [data-emode]").forEach((btn) => {
    btn.addEventListener("click", () => switchExplorerMode(btn.getAttribute("data-emode")));
  });
  $("explorerFacetSearch")?.addEventListener("input", renderExplorerFacets);
  $("explorerRunSearchBtn")?.addEventListener("click", runExplorerSearch);
  $("explorerQueryInput")?.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      runExplorerSearch();
    }
  });
  $("explorerOnlyErrCheck")?.addEventListener("change", runExplorerSearch);
  $("explorerRunPatternsBtn")?.addEventListener("click", runExplorerPatterns);
  $("explorerPatternScope")?.addEventListener("change", runExplorerPatterns);
  $("explorerPatternFilterInput")?.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      runExplorerPatterns();
    }
  });
  $("explorerSqlPresets")?.querySelectorAll(".explorer-sql-chip").forEach((chip) => {
    chip.addEventListener("click", () => {
      if ($("explorerSqlInput")) $("explorerSqlInput").value = chip.getAttribute("data-sql") || "";
      runExplorerSql();
    });
  });
  $("openDatasetsBtn")?.addEventListener("click", openDatasetsModal);
  $("createDatasetBtn")?.addEventListener("click", async () => {
    const name = ($("newDatasetNameInput")?.value || "").trim();
    const desc = ($("newDatasetDescInput")?.value || "").trim();
    if (!name) return;
    const res = await apiPost("/api/datasets", { name, description: desc });
    if (res.error) return alert(res.error);
    goldenDatasets = res.datasets || [];
    if ($("newDatasetNameInput")) $("newDatasetNameInput").value = "";
    if ($("newDatasetDescInput")) $("newDatasetDescInput").value = "";
    renderDatasetsModal();
    renderManualReviewTab();
  });
  $("batchPromoteFailedBtn")?.addEventListener("click", async () => {
    const targetId = goldenDatasets[0]?.id || "";
    await promoteRunsToDataset({
      datasetId: targetId,
      datasetName: t("dataset.defaultName"),
      verdictFilter: ["fail", "needs_followup", "reviewed"],
    });
  });
  $("explorerRunSqlBtn")?.addEventListener("click", runExplorerSql);
  $("saveExplorerViewBtn")?.addEventListener("click", () => {
    if ($("explorerSaveInline")) {
      $("explorerSaveInline").style.display = "inline-flex";
      $("saveExplorerViewBtn").style.display = "none";
      const inp = $("explorerSaveNameInput");
      if (inp) {
        inp.value = "";
        inp.focus();
      }
    }
  });
  $("cancelSaveExplorerViewBtn")?.addEventListener("click", () => {
    if ($("explorerSaveInline")) $("explorerSaveInline").style.display = "none";
    if ($("saveExplorerViewBtn")) $("saveExplorerViewBtn").style.display = "";
  });
  $("confirmSaveExplorerViewBtn")?.addEventListener("click", () => {
    saveCurrentExplorerView($("explorerSaveNameInput")?.value || "");
  });
  $("explorerSaveNameInput")?.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      saveCurrentExplorerView($("explorerSaveNameInput")?.value || "");
    } else if (e.key === "Escape") {
      if ($("explorerSaveInline")) $("explorerSaveInline").style.display = "none";
      if ($("saveExplorerViewBtn")) $("saveExplorerViewBtn").style.display = "";
    }
  });

  const goHome = async () => {
    closeFloatingMenus();
    if ($("settingsModal")) $("settingsModal").style.display = "none";
    if (items.length > 0) {
      if (currentRunId && currentData) {
        showHomeStage(false);
      } else {
        await selectTrajectory(currentRunId || items[0].run_id);
      }
    } else {
      showHomeStage(true);
    }
  };
  $("brandHomeBtn")?.addEventListener("click", goHome);
  $("brandHomeBtn")?.addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      goHome();
    }
  });

  $("toggleSearchBtn").addEventListener("click", () => {
    const wrap = $("sidebarSearchWrap");
    const inp = $("sidebarSearchInput");
    if (!wrap || !inp) return;
    const show = wrap.style.display === "none";
    wrap.style.display = show ? "flex" : "none";
    if (show) inp.focus();
  });

  $("sidebarSearchModeBtn")?.addEventListener("click", () => {
    sidebarSearchMode = sidebarSearchMode === "title" ? "fts" : "title";
    const btn = $("sidebarSearchModeBtn");
    const inp = $("sidebarSearchInput");
    if (btn) {
      btn.classList.toggle("active", sidebarSearchMode === "fts");
      btn.textContent = sidebarSearchMode === "fts" ? t("sidebar.searchModeFtsLbl") : t("sidebar.searchModeTitleLbl");
    }
    if (inp) {
      inp.placeholder = sidebarSearchMode === "fts" ? t("sidebar.ftsPlaceholder") : t("sidebar.searchPlaceholder");
      inp.focus();
    }
    if (sidebarSearchMode === "fts") runSidebarFtsSearch();
    else renderSessionList();
  });

  $("cycleFilterBtn").addEventListener("click", (e) => {
    e.stopPropagation();
    const menu = $("sidebarFilterMenu");
    if (!menu) return;
    const wasOpen = menu.style.display === "flex";
    closeFloatingMenus();
    if (!wasOpen) {
      const rect = $("cycleFilterBtn").getBoundingClientRect();
      menu.style.left = `${Math.max(8, Math.min(rect.left, window.innerWidth - 190))}px`;
      menu.style.top = `${rect.bottom + 6}px`;
      menu.style.display = "flex";
    }
  });

  $("sidebarFilterMenu")?.addEventListener("click", (e) => e.stopPropagation());
  $("sidebarFilterMenu")?.querySelectorAll("[data-sfilter]").forEach((btn) => {
    btn.addEventListener("click", () => {
      trajFilter = btn.getAttribute("data-sfilter");
      $("sidebarFilterMenu").querySelectorAll("[data-sfilter]").forEach((b) => b.classList.toggle("active", b === btn));
      $("sidebarFilterMenu").style.display = "none";
      renderSessionList();
    });
  });
  $("sidebarFilterMenu")?.querySelectorAll("[data-ssort]").forEach((btn) => {
    btn.addEventListener("click", () => {
      trajSort = btn.getAttribute("data-ssort");
      $("sidebarFilterMenu").querySelectorAll("[data-ssort]").forEach((b) => b.classList.toggle("active", b === btn));
      $("sidebarFilterMenu").style.display = "none";
      renderSessionList();
    });
  });
  $("clearSidebarFilterBtn")?.addEventListener("click", () => {
    trajFilter = "all";
    trajSort = "default";
    $("sidebarFilterMenu")?.querySelectorAll("[data-sfilter]").forEach((b) => b.classList.toggle("active", b.getAttribute("data-sfilter") === "all"));
    $("sidebarFilterMenu")?.querySelectorAll("[data-ssort]").forEach((b) => b.classList.toggle("active", b.getAttribute("data-ssort") === "default"));
    renderSessionList();
  });

  $("menuToggleGroupBtn")?.addEventListener("click", () => {
    sidebarGrouped = !sidebarGrouped;
    $("menuToggleGroupBtn").classList.toggle("active", sidebarGrouped);
    $("sidebarFilterMenu").style.display = "none";
    renderSessionList();
  });

  document.addEventListener("keydown", (e) => {
    const tag = (document.activeElement?.tagName || "").toUpperCase();
    const isInput = tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
    const settingsOpen = $("settingsModal") && $("settingsModal").style.display !== "none";
    const shortcutsOpen = $("shortcutsModal") && $("shortcutsModal").style.display !== "none";

    if ((e.ctrlKey || e.metaKey) && String(e.key || "").toLowerCase() === "k") {
      if (activeMainStage === "trace" && !settingsOpen && !shortcutsOpen) {
        e.preventDefault();
        $("stepSearchInput")?.focus();
        $("stepSearchInput")?.select();
      }
      return;
    }

    if (isInput || settingsOpen || shortcutsOpen) return;

    if (e.key === "?") {
      e.preventDefault();
      if ($("shortcutsModal")) $("shortcutsModal").style.display = "flex";
      return;
    }
    if (e.key === "[") {
      e.preventDefault();
      $("sidebar")?.classList.toggle("collapsed");
      return;
    }
    if (e.key === "]") {
      if (activeMainStage === "trace") {
        e.preventDefault();
        setInspectorOpen($("rightPane")?.classList.contains("collapsed"));
      }
      return;
    }

    if (activeMainStage !== "trace") return;

    if (e.key === "/") {
      e.preventDefault();
      $("stepSearchInput")?.focus();
      $("stepSearchInput")?.select();
      return;
    }

    if ((e.key === "j" || e.key === "k") && !e.ctrlKey && !e.metaKey && !e.altKey) {
      const rows = Array.from(document.querySelectorAll("#timelineContainer .ledger-row"));
      if (!rows.length) return;
      e.preventDefault();
      const curIdx = rows.findIndex((r) => r.classList.contains("sync-focus"));
      const nextIdx =
        e.key === "j"
          ? Math.min(rows.length - 1, curIdx < 0 ? 0 : curIdx + 1)
          : Math.max(0, curIdx < 0 ? 0 : curIdx - 1);
      const target = rows[nextIdx];
      if (target) {
        const iid = target.getAttribute("data-item-id") || null;
        const idxs = parseStepIndicesAttr(target);
        setSyncedAnchor(iid, idxs.length ? idxs[0] : null);
        target.scrollIntoView({ behavior: "smooth", block: "nearest" });
      }
      return;
    }

    if (e.key === "Enter" && !e.ctrlKey && !e.metaKey && !e.altKey) {
      const focusedRow = document.querySelector("#timelineContainer .ledger-row.sync-focus .ledger-row-head");
      if (focusedRow) {
        e.preventDefault();
        focusedRow.click();
      }
      return;
    }

    if (String(e.key || "").toLowerCase() === "b" && !e.ctrlKey && !e.metaKey && !e.altKey) {
      const focusedRow = document.querySelector("#timelineContainer .ledger-row.sync-focus");
      if (focusedRow) {
        const idxs = parseStepIndicesAttr(focusedRow);
        if (idxs.length) {
          e.preventDefault();
          toggleStepBookmark(idxs[0]);
        }
      }
      return;
    }

    if (e.key !== "ArrowUp" && e.key !== "ArrowDown") return;
    const visibleIds = Array.from(document.querySelectorAll("#sessionList .session-item"))
      .map((el) => el.getAttribute("data-run-id"))
      .filter(Boolean);
    if (!visibleIds.length) return;
    const curIdx = visibleIds.indexOf(currentRunId);
    const nextIdx =
      e.key === "ArrowDown"
        ? Math.min(visibleIds.length - 1, curIdx < 0 ? 0 : curIdx + 1)
        : Math.max(0, curIdx < 0 ? 0 : curIdx - 1);
    if (visibleIds[nextIdx] && visibleIds[nextIdx] !== currentRunId) {
      e.preventDefault();
      selectTrajectory(visibleIds[nextIdx]);
    }
  });

  const savedInspW = Number(localStorage.getItem("trajlens.inspectorWidth.v1") || 0);
  if (savedInspW >= 288 && savedInspW <= 540 && $("rightPane")) {
    $("rightPane").style.width = `${savedInspW}px`;
  }
  const resizer = $("inspectorResizer");
  if (resizer && $("rightPane")) {
    resizer.addEventListener("pointerdown", (e) => {
      e.preventDefault();
      resizer.classList.add("dragging");
      const startX = e.clientX;
      const startW = $("rightPane").getBoundingClientRect().width;
      const onMove = (mv) => {
        const nextW = Math.max(288, Math.min(540, Math.round(startW + (startX - mv.clientX))));
        $("rightPane").style.width = `${nextW}px`;
      };
      const onUp = () => {
        resizer.classList.remove("dragging");
        localStorage.setItem("trajlens.inspectorWidth.v1", String(Math.round($("rightPane").getBoundingClientRect().width)));
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
      };
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
    });
  }

  $("toggleInspectorBtn").addEventListener("click", () => {
    setInspectorOpen($("rightPane").classList.contains("collapsed"));
  });
  $("closeInspectorBtn").addEventListener("click", () => {
    setInspectorOpen(false);
  });

  updateSyncLinkBtn();
  if ($("syncLinkBtn")) {
    $("syncLinkBtn").addEventListener("click", () => {
      syncLinkEnabled = !syncLinkEnabled;
      localStorage.setItem("trajlens.syncLink.v1", String(syncLinkEnabled));
      updateSyncLinkBtn();
      if (!syncLinkEnabled) {
        $("timelineContainer")?.querySelectorAll(".sync-focus").forEach((x) => x.classList.remove("sync-focus"));
      } else if (syncedItemId || syncedStepIdx !== null) {
        setSyncedAnchor(syncedItemId, syncedStepIdx);
      }
    });
  }

  document.querySelectorAll("#viewModeGroup .underline-tab").forEach((b) => {
    b.classList.toggle("active", b.getAttribute("data-view") === viewMode);
    b.addEventListener("click", () => {
      const nextView = b.getAttribute("data-view");
      if (nextView === viewMode) return;
      snapshotActiveViewState();
      if (syncLinkEnabled) {
        const curContainer = $("timelineContainer");
        const curTarget = (syncedItemId || syncedStepIdx !== null)
          ? findElementForAnchor(curContainer, syncedItemId, syncedStepIdx)
          : null;
        const recentlySelected = Date.now() - lastExplicitSyncAt < 1500;
        if (!recentlySelected && (!curTarget || !isStepElVisibleInViewport(curTarget))) {
          const vis = getFirstVisibleAnchor();
          if (vis.itemId) syncedItemId = vis.itemId;
          if (vis.stepIdx !== null) syncedStepIdx = vis.stepIdx;
        }
        pendingSyncJump = Boolean(syncedItemId || syncedStepIdx !== null);
      } else {
        pendingSyncJump = false;
      }
      viewMode = nextView;
      localStorage.setItem("trajlens.view.v2", viewMode);
      document.querySelectorAll("#viewModeGroup .underline-tab").forEach((x) => {
        x.classList.toggle("active", x.getAttribute("data-view") === viewMode);
      });
      syncDisplayPrefControls();
      renderTimeline();
    });
  });

  $("toggleToolsBtn").addEventListener("click", () => {
    onlyTools = !onlyTools;
    $("toggleToolsBtn").setAttribute("aria-pressed", String(onlyTools));
    renderTimeline();
  });
  $("toggleErrorsBtn").addEventListener("click", () => {
    onlyErrors = !onlyErrors;
    $("toggleErrorsBtn").setAttribute("aria-pressed", String(onlyErrors));
    renderTimeline();
  });

  updateExpandBtn();
  $("expandAllBtn")?.addEventListener("click", () => {
    applyDensityMode(densityMode === "verbose" ? "compact" : "verbose");
  });

  syncDisplayPrefControls();
  if ($("defaultViewSelect")) {
    $("defaultViewSelect").addEventListener("change", (e) => {
      viewMode = normalizeViewMode(e.target.value);
      localStorage.setItem("trajlens.view.v2", viewMode);
      document.querySelectorAll("#viewModeGroup .underline-tab").forEach((x) => {
        x.classList.toggle("active", x.getAttribute("data-view") === viewMode);
      });
      renderTimeline();
    });
  }
  if ($("defaultDensitySelect")) {
    $("defaultDensitySelect").addEventListener("change", (e) => {
      applyDensityMode(e.target.value);
    });
  }
  if ($("defaultScaleSelect")) {
    $("defaultScaleSelect").addEventListener("change", (e) => {
      scaleMode = e.target.value;
      localStorage.setItem("trajlens.scale", scaleMode);
      renderTimeline();
    });
  }

  document.querySelectorAll("#settingsTabGroup [data-stab]").forEach((b) => {
    b.addEventListener("click", () => {
      switchSettingsTab(b.getAttribute("data-stab"));
    });
  });

  $("refreshTrajBtn").addEventListener("click", refreshCurrentTrajectory);
  $("stageMetaPills").addEventListener("click", (e) => {
    e.stopPropagation();
    const pop = $("trajInfoPopover");
    if (!pop || !currentData) return;
    const willOpen = pop.style.display === "none";
    closeFloatingMenus();
    if (!willOpen) return;
    renderTrajInfoPopover(currentData);
    pop.style.display = "flex";
    const rect = $("stageMetaPills").getBoundingClientRect();
    const w = pop.offsetWidth || 360;
    const h = pop.offsetHeight || 180;
    pop.style.left = `${Math.max(8, Math.min(rect.left, window.innerWidth - w - 8))}px`;
    pop.style.top = `${Math.max(8, Math.min(rect.bottom + 6, window.innerHeight - h - 8))}px`;
  });
  $("ctxTranslateBtn").addEventListener("click", () => {
    const rid = contextMenuTargetRunId;
    closeFloatingMenus();
    if (rid) toggleRunTranslation(rid);
  });
  $("ctxAuditBtn").addEventListener("click", async () => {
    const rid = contextMenuTargetRunId;
    closeFloatingMenus();
    if (!rid) return;
    if (rid !== currentRunId) await selectTrajectory(rid);
    await auditCurrent();
  });
  $("ctxStarBtn").addEventListener("click", () => {
    const rid = contextMenuTargetRunId;
    closeFloatingMenus();
    if (!rid) return;
    updateSessionMeta(rid, { starred: !getSessionMeta(rid).starred });
    renderSessionList();
  });
  $("ctxPinBtn").addEventListener("click", () => {
    const rid = contextMenuTargetRunId;
    closeFloatingMenus();
    if (!rid) return;
    updateSessionMeta(rid, { pinned: !getSessionMeta(rid).pinned });
    renderSessionList();
  });
  $("ctxRenameBtn").addEventListener("click", () => {
    const rid = contextMenuTargetRunId;
    closeFloatingMenus();
    if (!rid) return;
    const cur = getSessionDisplayName(rid);
    const next = prompt(t("ctx.renamePrompt"), cur);
    if (next === null) return;
    const trimmed = next.trim();
    updateSessionMeta(rid, { alias: !trimmed || trimmed === rid ? "" : trimmed });
    renderSessionList();
    if (rid === currentRunId) {
      $("trajTitle").textContent = getSessionDisplayName(rid);
      $("trajTitle").title = rid;
    }
  });
  $("ctxMarkUnauditedBtn").addEventListener("click", async () => {
    const rid = contextMenuTargetRunId;
    closeFloatingMenus();
    if (!rid) return;
    const res = await apiPost("/api/trajectory/mark-unaudited", { run_id: rid });
    if (res.error) {
      alert(res.error);
      return;
    }
    items = res.items || items;
    renderSessionList();
    if (rid === currentRunId && currentData) {
      currentData.audit = null;
      currentData.diagnosis = null;
      activeHighlight = null;
      $("clearHlBtn").style.display = "none";
      renderAnalysis(null);
      renderDiagnosisTab(null, currentData.reward_scan);
      renderTimeline();
      setInspectorOpen(false);
    }
    setStatus(t("ctx.markedUnaudited"));
  });
  $("ctxCopyIdBtn").addEventListener("click", async () => {
    const rid = contextMenuTargetRunId;
    closeFloatingMenus();
    if (!rid) return;
    try {
      await navigator.clipboard.writeText(rid);
    } catch (_e) {
      const ta = document.createElement("textarea");
      ta.value = rid;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      try {
        document.execCommand("copy");
      } catch (_err) {}
      ta.remove();
    }
    setStatus(t("ctx.copiedId", { id: rid }));
    setTimeout(() => {
      if ($("statusText").textContent === t("ctx.copiedId", { id: rid })) {
        setStatus(t("status.ready"));
      }
    }, 2000);
  });
  $("ctxOpenExternalBtn").addEventListener("click", async () => {
    const rid = contextMenuTargetRunId;
    closeFloatingMenus();
    if (!rid) return;
    const res = await apiPost("/api/trajectory/open", { run_id: rid });
    if (res.error) {
      alert(res.error);
      return;
    }
    setStatus(t("ctx.openedInApp"));
  });
  $("ctxDeleteBtn").addEventListener("click", async () => {
    const rid = contextMenuTargetRunId;
    closeFloatingMenus();
    if (!rid) return;
    if (!confirm(t("ctx.deleteConfirm", { name: getSessionDisplayName(rid) }))) return;
    const res = await apiPost("/api/trajectory/delete", { run_id: rid });
    if (res.error) {
      alert(res.error);
      return;
    }
    if (sessionMeta[rid]) {
      delete sessionMeta[rid];
      saveSessionMeta();
    }
    visibleTranslatedStepsByRun.delete(rid);
    items = res.items || [];
    if (rid === currentRunId) {
      if (items.length > 0) {
        await selectTrajectory(items[0].run_id);
      } else {
        currentRunId = null;
        currentData = null;
        renderSessionList();
        showHomeStage(true);
      }
    } else {
      renderSessionList();
    }
    setStatus(t("ctx.deleted"));
  });
  $("inspectorMoreBtn").addEventListener("click", (e) => {
    e.stopPropagation();
    const menu = $("inspectorMoreMenu");
    const wasOpen = menu.style.display === "flex";
    closeFloatingMenus();
    if (!wasOpen) menu.style.display = "flex";
  });
  $("exportMdBtn").addEventListener("click", () => {
    closeFloatingMenus();
    exportCurrentAuditMarkdown();
  });
  document.addEventListener(
    "pointerdown",
    (e) => {
      const target = e.target;
      if (!(target instanceof Element)) return;
      if (!target.closest("#trajContextMenu") && !target.closest(".session-more-btn")) {
        $("trajContextMenu").style.display = "none";
      }
      if (!target.closest(".inspector-header-actions")) {
        $("inspectorMoreMenu").style.display = "none";
      }
      if (!target.closest("#sidebarFilterMenu") && !target.closest("#cycleFilterBtn")) {
        if ($("sidebarFilterMenu")) $("sidebarFilterMenu").style.display = "none";
      }
      if (!target.closest("#dockModelMenu") && !target.closest("#dockModelBtn")) {
        if ($("dockModelMenu")) $("dockModelMenu").style.display = "none";
      }
      if (!target.closest("#trajInfoPopover") && !target.closest("#stageMetaPills")) {
        if ($("trajInfoPopover")) $("trajInfoPopover").style.display = "none";
      }
      if (!target.closest(".plugins-split-wrap")) {
        if ($("addPluginDropdown")) $("addPluginDropdown").style.display = "none";
      }
    },
    true
  );
  window.addEventListener("keydown", (e) => {
    if (e.key === "Escape") closeFloatingMenus();
  });
  $("saveTranslateConfigBtn").addEventListener("click", saveTranslateConfig);

  $("stepSearchInput").addEventListener("input", renderTimeline);
  $("sidebarSearchInput").addEventListener("input", () => {
    if (sidebarSearchMode === "fts") {
      clearTimeout(sidebarFtsTimer);
      sidebarFtsTimer = setTimeout(runSidebarFtsSearch, 140);
    } else {
      renderSessionList();
    }
  });
  $("runStorageBenchBtn")?.addEventListener("click", runStorageBenchmark);
  $("reloadPluginsBtn")?.addEventListener("click", reloadExternalPlugins);
  $("addPluginMainBtn")?.addEventListener("click", () => {
    if ($("addPluginDropdown")) $("addPluginDropdown").style.display = "none";
    const form = $("addPluginInlineForm");
    if (!form) return;
    const show = form.style.display === "none";
    form.style.display = show ? "flex" : "none";
    if ($("addPluginBrowseBtn")) {
      $("addPluginBrowseBtn").style.display = window.electronAPI?.pickPath ? "inline-flex" : "none";
    }
    if (show) $("addPluginPathInput")?.focus();
  });
  $("addPluginMenuBtn")?.addEventListener("click", (e) => {
    e.stopPropagation();
    const menu = $("addPluginDropdown");
    if (!menu) return;
    const wasOpen = menu.style.display === "flex";
    closeFloatingMenus();
    if (!wasOpen) menu.style.display = "flex";
  });
  $("addPluginFromTemplateBtn")?.addEventListener("click", () => {
    closeFloatingMenus();
    installPluginFromApi({ mode: "template" });
  });
  $("addPluginFromFileBtn")?.addEventListener("click", () => {
    closeFloatingMenus();
    if ($("addPluginInlineForm")) $("addPluginInlineForm").style.display = "flex";
    if ($("addPluginBrowseBtn")) {
      $("addPluginBrowseBtn").style.display = window.electronAPI?.pickPath ? "inline-flex" : "none";
    }
    $("addPluginPathInput")?.focus();
  });
  $("openPluginsDirBtn")?.addEventListener("click", async () => {
    closeFloatingMenus();
    const res = await apiPost("/api/plugins/open-dir", {});
    if (res.error) alert(res.error);
  });
  $("addPluginBrowseBtn")?.addEventListener("click", async () => {
    if (!window.electronAPI?.pickPath) return;
    const chosen = await window.electronAPI.pickPath("file");
    if (chosen && $("addPluginPathInput")) $("addPluginPathInput").value = chosen;
  });
  $("addPluginSubmitBtn")?.addEventListener("click", () => {
    const p = ($("addPluginPathInput")?.value || "").trim();
    if (!p) return;
    installPluginFromApi({ mode: "file", path: p });
  });
  $("addPluginPathInput")?.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      $("addPluginSubmitBtn")?.click();
    }
  });
  $("addPluginCancelBtn")?.addEventListener("click", () => {
    if ($("addPluginInlineForm")) $("addPluginInlineForm").style.display = "none";
  });
  if ($("sourceSelect")) $("sourceSelect").addEventListener("change", onSourceChange);
  if ($("sourceSelect")) $("loadBtn").addEventListener("click", loadTrajectories);
  if ($("hfDownloadBtn")) $("hfDownloadBtn").addEventListener("click", downloadHfShards);
  $("dockAuditBtn").addEventListener("click", () => auditCurrent($("customQuestionInput").value));
  $("customQuestionInput").addEventListener("input", (e) => {
    $("dockAuditBtn").classList.toggle("idle", !e.target.value.trim());
  });
  $("customQuestionInput").addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      auditCurrent($("customQuestionInput").value);
    }
  });
  const downloadExport = async (fmt) => {
    try {
      const res = await fetch(`${API_BASE}/api/export?format=${encodeURIComponent(fmt)}`, {
        headers: apiHeaders(),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.error || `HTTP ${res.status}`);
      }
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `trajlens_audit_results.${fmt}`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (err) {
      alert(String(err));
    }
  };
  $("exportJsonlBtn").addEventListener("click", () => downloadExport("jsonl"));
  $("exportCsvBtn").addEventListener("click", () => downloadExport("csv"));
  if ($("browseBtn")) {
    $("browseBtn").addEventListener("click", async () => {
      if (!window.electronAPI?.pickPath) return;
      const mode = $("sourceSelect")?.value === "auto-file" ? "file" : "any";
      const chosen = await window.electronAPI.pickPath(mode);
      if (chosen && $("pathInput")) $("pathInput").value = chosen;
    });
  }
  setupImportHubUI();

  if ($("addAuditProfileBtn")) {
    $("addAuditProfileBtn").addEventListener("click", () => {
      const n = auditDraftProfiles.length + 1;
      const pid = `profile-${Date.now().toString(36)}`;
      auditDraftProfiles.push({
        id: pid,
        name: `${t("settings.newProfileName")} ${n}`,
        base_url: "https://api.openai.com/v1",
        model: "gpt-4.1-mini",
        models: [{ id: "gpt-4.1-mini", label: "GPT-4.1 Mini" }],
        protocol: "chat_completions",
        retry_policy: "default",
        max_context_chars: 120000,
        mock_mode: false,
        has_api_key: false,
        api_key_masked: "",
        _newKey: "",
        _keyEditing: true,
        _keyCleared: false,
        _open: true,
        _addingModel: false,
      });
      renderAuditConfigUI();
    });
  }
  $("cancelAuditConfigBtn").addEventListener("click", () => {
    applyAuditConfigToDraft(auditConfigState);
  });
  $("saveAuditConfigBtn").addEventListener("click", saveAuditConfig);
  $("cancelGeneralConfigBtn").addEventListener("click", () => {
    if (generalSavedSnapshot) applyGeneralState(generalSavedSnapshot);
  });
  $("saveGeneralConfigBtn").addEventListener("click", saveGeneralConfig);
  $("cancelTranslateConfigBtn").addEventListener("click", () => {
    if (translateConfigState) applyTranslateConfigToUI(translateConfigState);
  });
  if ($("addTranslateProfileBtn")) {
    $("addTranslateProfileBtn").addEventListener("click", () => {
      const n = translateDraftProfiles.length + 1;
      const pid = `tr-profile-${Date.now().toString(36)}`;
      translateDraftProfiles.push({
        id: pid,
        name: `${t("settings.newTranslateProfileName")} ${n}`,
        base_url: "https://api.deepseek.com/v1",
        model: "deepseek-chat",
        models: [{ id: "deepseek-chat", label: "deepseek-chat" }],
        has_api_key: false,
        api_key_masked: "",
        _newKey: "",
        _keyEditing: true,
        _keyCleared: false,
        _open: true,
        _addingModel: false,
      });
      translateDraftActiveId = pid;
      renderTranslateConfigUI();
    });
  }
  document.querySelectorAll("#inspectorTabGroup [data-itab]").forEach((b) => {
    b.addEventListener("click", () => switchInspectorTab(b.getAttribute("data-itab")));
  });
  $("openConfigFileBtn").addEventListener("click", openConfigFileEditor);
  $("formatConfigJsonBtn").addEventListener("click", () => {
    const raw = $("configFileTextarea").value;
    try {
      $("configFileTextarea").value = JSON.stringify(JSON.parse(raw), null, 2);
    } catch (err) {
      alert(t("settings.configInvalidJson", { msg: err.message }));
    }
  });
  $("cancelConfigFileBtn").addEventListener("click", () => {
    switchSettingsTab(lastSettingsTab);
  });
  $("saveConfigFileBtn").addEventListener("click", saveConfigFile);
  window.addEventListener("focus", syncConfigFromDisk);

  $("clearHlBtn").addEventListener("click", () => {
    activeHighlight = null;
    $("clearHlBtn").style.display = "none";
    renderTimeline();
  });

  $("saveRulesBtn").addEventListener("click", async () => {
    try {
      const rules = JSON.parse($("rulesTextarea").value);
      const res = await apiPost("/api/rules", { rules });
      if (res.error) {
        alert(res.error);
        return;
      }
      rulesCount = res.count;
      defaultRulesSnapshot = rules;
      $("rulesTextarea").value = JSON.stringify(rules, null, 2);
      updateRulesBtnLabel();
      setStatus(t("rules.saved", { count: res.count }));
    } catch (err) {
      alert(t("rules.invalidJson", { msg: err.message }));
    }
  });
  $("resetRulesBtn").addEventListener("click", () => {
    $("rulesTextarea").value = JSON.stringify(defaultRulesSnapshot, null, 2);
  });

  const auditCfg = await apiGet("/api/audit/config");
  applyAuditConfigToDraft(auditCfg);

  try {
    const pData = await apiGet("/api/plugins");
    if (pData && Array.isArray(pData.plugins)) {
      pluginState = pData;
      applyPluginSlotsUI(pData.ui_slots);
    }
  } catch (_e) {}

  const initData = await apiGet("/api/trajectories");
  if (initData.ui_slots) applyPluginSlotsUI(initData.ui_slots);
  items = initData.items || [];
  currentRunId = items.length ? items[0].run_id : null;
  renderSessionList();
  if (currentRunId) {
    await selectTrajectory(currentRunId);
  } else {
    onSourceChange();
    showHomeStage(true);
  }

  const rulesData = await apiGet("/api/rules");
  defaultRulesSnapshot = rulesData.rules || [];
  $("rulesTextarea").value = JSON.stringify(defaultRulesSnapshot, null, 2);
  rulesCount = defaultRulesSnapshot.length;
  updateRulesBtnLabel();

  generalSavedSnapshot = captureGeneralState();

  const trCfg = await apiGet("/api/translate/config");
  applyTranslateConfigToUI(trCfg);
  if (currentData) renderDiagnosisTab(currentData.diagnosis, currentData.reward_scan);
  loadGoldenDatasets(false);
  try {
    const initFile = await apiGet("/api/config/file");
    if (initFile?.content) lastSyncedConfigSig = initFile.content;
  } catch (_e) {}
}

function setupImportHubUI() {
  if (!$("importTabGroup")) return;

  const MOCK_LOCAL_SESSIONS = [
    {
      id: "agy-3c192471",
      agent: "antigravity",
      agentLabel: "Antigravity",
      title: "检查本仓库，是用于审查agent轨迹的软件",
      cwd: "c:/Users/voy/Desktop/Dev/trajlens",
      model: "Gemini Neon",
      size: "320 行",
      mtime: 1734790000,
      timeLabel: "2 分钟前",
      checked: true,
    },
    {
      id: "claude-sess-042",
      agent: "claude_code",
      agentLabel: "Claude Code",
      title: "Fix OAuth token refresh race condition in middleware",
      cwd: "~/code/backend-api",
      model: "claude-sonnet-4",
      size: "84 KB",
      mtime: 1734703600,
      timeLabel: "昨天 19:20",
      checked: false,
    },
    {
      id: "codex-rollout-019",
      agent: "codex_cli",
      agentLabel: "Codex CLI",
      title: "Refactor ATIF parser tests and add edge-case fixtures",
      cwd: "~/code/trajlens",
      model: "gpt-5-codex",
      size: "42 KB",
      mtime: 1734530800,
      timeLabel: "3 天前",
      checked: false,
    },
    {
      id: "custom-swe-007",
      agent: "custom",
      agentLabel: "自定义目录",
      title: "django__django-11099 · SWE-agent rollout",
      cwd: "./hf_downloads/swe_runs",
      model: "deepseek-reasoner",
      size: "128 KB",
      mtime: 1734444400,
      timeLabel: "4 天前",
      checked: false,
    },
  ];

  const MOCK_DS_ROWS = [
    { idx: 0, id: "django__django-11099", steps: 311, agent: "SWE-agent", passed: false, statusText: "未通过", checked: true },
    { idx: 1, id: "sympy__sympy-20590", steps: 88, agent: "SWE-agent", passed: true, statusText: "已通过", checked: false },
    { idx: 2, id: "pytest-dev__pytest-7490", steps: 142, agent: "SWE-agent", passed: false, statusText: "未通过", checked: false },
    { idx: 3, id: "scikit-learn__scikit-learn-13497", steps: 196, agent: "SWE-agent", passed: true, statusText: "已通过", checked: false },
  ];

  const MOCK_DS_SHARDS = [
    { name: "data/train-00000-of-00008.parquet", size: "148 MB", checked: true },
    { name: "data/train-00001-of-00008.parquet", size: "152 MB", checked: false },
    { name: "data/test-00000-of-00001.parquet", size: "24 MB", checked: false },
  ];

  let activeImportTab = "local";
  let localAgentFilter = "all";
  let dsSubMode = "browse";
  let importMode = "append";

  const syncPrimaryBtnLabel = () => {
    const btn = $("loadBtn");
    if (!btn) return;
    if (activeImportTab === "local") {
      const cnt = MOCK_LOCAL_SESSIONS.filter((s) => s.checked).length;
      btn.textContent = `导入已选 (${cnt})`;
    } else if (activeImportTab === "dataset") {
      if (dsSubMode === "browse") {
        const cnt = MOCK_DS_ROWS.filter((r) => r.checked).length;
        btn.textContent = `导入已选 (${cnt})`;
      } else {
        const lim = Number($("dsBatchLimit")?.value || 50);
        btn.textContent = `批量导入 (${lim} 条)`;
      }
    } else {
      btn.textContent = "导入文件";
    }
  };

  const renderLocalSessions = () => {
    const listEl = $("localSessionList");
    if (!listEl) return;
    const q = ($("localSessionSearch")?.value || "").trim().toLowerCase();
    const sortBy = $("localSortSelect")?.value || "mtime";
    let rows = MOCK_LOCAL_SESSIONS.filter((s) => {
      if (localAgentFilter !== "all" && s.agent !== localAgentFilter) return false;
      if (q && !`${s.title} ${s.cwd} ${s.model} ${s.agentLabel}`.toLowerCase().includes(q)) return false;
      return true;
    });
    rows = [...rows].sort((a, b) => (sortBy === "size" ? b.size.localeCompare(a.size) : b.mtime - a.mtime));

    if (!rows.length) {
      listEl.innerHTML = `<div class="empty-hint sidebar-empty-hint">未找到匹配的本地会话</div>`;
      syncPrimaryBtnLabel();
      return;
    }

    listEl.innerHTML = rows
      .map(
        (s) => `
      <div class="import-item-row" data-sid="${esc(s.id)}">
        <input type="checkbox" class="local-row-chk" data-sid="${esc(s.id)}" ${s.checked ? "checked" : ""} />
        <div class="import-item-main">
          <div class="import-item-title-line">
            <span class="pill">${esc(s.agentLabel)}</span>
            <span class="import-item-title">${esc(s.title)}</span>
          </div>
          <div class="import-item-meta">
            <span>${esc(s.cwd)}</span>
            <span>·</span>
            <span>${esc(s.model)}</span>
            <span>·</span>
            <span>${esc(s.size)}</span>
            <span>·</span>
            <span>${esc(s.timeLabel)}</span>
          </div>
        </div>
        <button type="button" class="btn-sm import-open-btn" data-open-sid="${esc(s.id)}">打开 ↗</button>
      </div>`
      )
      .join("");

    listEl.querySelectorAll(".local-row-chk").forEach((chk) => {
      chk.addEventListener("change", () => {
        const item = MOCK_LOCAL_SESSIONS.find((x) => x.id === chk.getAttribute("data-sid"));
        if (item) item.checked = chk.checked;
        syncPrimaryBtnLabel();
      });
    });
    listEl.querySelectorAll("[data-open-sid]").forEach((btn) => {
      btn.addEventListener("click", () => {
        setStatus("界面预览模式：确认界面后再接入后端导入逻辑");
      });
    });
    syncPrimaryBtnLabel();
  };

  const renderDatasetRows = () => {
    const listEl = $("dsPreviewList");
    if (!listEl) return;
    const q = ($("dsBrowseFilterInput")?.value || "").trim().toLowerCase();
    const onlyFailed = Boolean($("dsOnlyFailedCheck")?.checked);
    const filtered = MOCK_DS_ROWS.filter((r) => {
      if (onlyFailed && r.passed) return false;
      if (q && !`${r.id} ${r.agent}`.toLowerCase().includes(q)) return false;
      return true;
    });

    if (!filtered.length) {
      listEl.innerHTML = `<div class="empty-hint sidebar-empty-hint">当前筛选条件下无预览行</div>`;
      syncPrimaryBtnLabel();
      return;
    }

    listEl.innerHTML = filtered
      .map(
        (r) => `
      <div class="import-item-row">
        <input type="checkbox" class="ds-row-chk" data-dsidx="${r.idx}" ${r.checked ? "checked" : ""} />
        <div class="import-item-main">
          <div class="import-item-title-line">
            <span class="pill">#${r.idx}</span>
            <span class="import-item-title">${esc(r.id)}</span>
            <span class="ds-status-tag ${r.passed ? "ok" : "fail"}">${esc(r.statusText)}</span>
          </div>
          <div class="import-item-meta">
            <span>${esc(r.agent)}</span>
            <span>·</span>
            <span>${r.steps} 步</span>
          </div>
        </div>
        <button type="button" class="btn-sm import-open-btn" data-open-ds="${r.idx}">打开 ↗</button>
      </div>`
      )
      .join("");

    listEl.querySelectorAll(".ds-row-chk").forEach((chk) => {
      chk.addEventListener("change", () => {
        const idx = Number(chk.getAttribute("data-dsidx"));
        const row = MOCK_DS_ROWS.find((x) => x.idx === idx);
        if (row) row.checked = chk.checked;
        syncPrimaryBtnLabel();
      });
    });
    listEl.querySelectorAll("[data-open-ds]").forEach((btn) => {
      btn.addEventListener("click", () => {
        setStatus("界面预览模式：确认界面后再接入后端导入逻辑");
      });
    });
    syncPrimaryBtnLabel();
  };

  const renderDatasetShards = () => {
    const el = $("dsShardsList");
    if (!el) return;
    el.innerHTML = MOCK_DS_SHARDS.map(
      (sh, i) => `
      <label class="ds-shard-row">
        <span class="chk"><input type="checkbox" data-shard-idx="${i}" ${sh.checked ? "checked" : ""} /> <span>${esc(sh.name)}</span></span>
        <span class="muted-caption">${esc(sh.size)}</span>
      </label>`
    ).join("");
  };

  // Main 3-tab switcher
  $("importTabGroup").querySelectorAll("[data-itab]").forEach((btn) => {
    btn.addEventListener("click", () => {
      activeImportTab = btn.getAttribute("data-itab");
      $("importTabGroup").querySelectorAll("[data-itab]").forEach((b) => b.classList.toggle("active", b === btn));
      $("importPanelLocal").style.display = activeImportTab === "local" ? "flex" : "none";
      $("importPanelDataset").style.display = activeImportTab === "dataset" ? "flex" : "none";
      $("importPanelQuick").style.display = activeImportTab === "quick" ? "flex" : "none";
      syncPrimaryBtnLabel();
    });
  });

  // Local Agent cards & inline path bar
  const agentPathDefaults = {
    antigravity: { label: "Antigravity 扫描路径", path: "~/.gemini/antigravity/brain" },
    claude_code: { label: "Claude Code 扫描路径", path: "~/.claude/projects" },
    codex_cli: { label: "Codex CLI 扫描路径", path: "~/.codex/sessions" },
    custom: { label: "自定义目录路径", path: "./trajectories" },
  };
  $("localAgentCards")?.querySelectorAll(".agent-card").forEach((card) => {
    card.addEventListener("click", (e) => {
      if (e.target.closest(".agent-edit-btn")) return;
      const ag = card.getAttribute("data-agent");
      if (ag === "custom") return;
      localAgentFilter = ag === localAgentFilter ? "all" : ag;
      $("localAgentCards").querySelectorAll(".agent-card").forEach((c) => {
        const cag = c.getAttribute("data-agent");
        c.classList.toggle("active", cag === localAgentFilter);
      });
      renderLocalSessions();
    });
  });
  $("localAgentCards")?.querySelectorAll(".agent-edit-btn").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      const ag = btn.getAttribute("data-edit-agent");
      const info = agentPathDefaults[ag] || agentPathDefaults.custom;
      $("localPathBarLabel").textContent = info.label;
      $("localCustomPathInput").value = info.path;
      $("localAgyFullWrap").style.display = ag === "antigravity" ? "inline-flex" : "none";
      $("localPathBar").style.display = "flex";
    });
  });
  $("localPathCloseBtn")?.addEventListener("click", () => ($("localPathBar").style.display = "none"));
  $("localPathSaveBtn")?.addEventListener("click", () => {
    $("localPathBar").style.display = "none";
    setStatus("界面预览模式：路径已暂存");
  });
  $("localSelectAll")?.addEventListener("change", (e) => {
    MOCK_LOCAL_SESSIONS.forEach((s) => (s.checked = e.target.checked));
    renderLocalSessions();
  });
  $("localSessionSearch")?.addEventListener("input", renderLocalSessions);
  $("localSortSelect")?.addEventListener("change", renderLocalSessions);
  $("localRescanBtn")?.addEventListener("click", () => {
    renderLocalSessions();
    setStatus("界面预览模式：已刷新本地会话列表");
  });

  // Dataset / HF sub-controls
  $("dsPresetChips")?.querySelectorAll(".preset-chip").forEach((chip) => {
    chip.addEventListener("click", () => {
      $("dsPresetChips").querySelectorAll(".preset-chip").forEach((c) => c.classList.remove("active"));
      chip.classList.add("active");
      $("datasetInput").value = chip.getAttribute("data-repo") || "";
      const fmt = chip.getAttribute("data-fmt") || "auto";
      $("dsDetectedFmtPill").textContent = `识别格式: ${fmt}`;
      if ($("mapFormatSelect")) $("mapFormatSelect").value = fmt;
    });
  });
  $("dsModeGroup")?.querySelectorAll("[data-dmode]").forEach((btn) => {
    btn.addEventListener("click", () => {
      dsSubMode = btn.getAttribute("data-dmode");
      $("dsModeGroup").querySelectorAll("[data-dmode]").forEach((b) => b.classList.toggle("active", b === btn));
      $("dsModeBrowse").style.display = dsSubMode === "browse" ? "flex" : "none";
      $("dsModeBatch").style.display = dsSubMode === "batch" ? "flex" : "none";
      syncPrimaryBtnLabel();
    });
  });
  $("dsBrowseFilterInput")?.addEventListener("input", renderDatasetRows);
  $("dsOnlyFailedCheck")?.addEventListener("change", renderDatasetRows);
  $("dsBatchLimit")?.addEventListener("input", syncPrimaryBtnLabel);
  $("datasetInspectBtn")?.addEventListener("click", () => setStatus("界面预览模式：确认界面后再接入 /api/import/dataset/inspect"));
  $("dsDownloadShardsBtn")?.addEventListener("click", () => setStatus("界面预览模式：确认界面后再接入分片下载"));

  // Quick Import (Dropzone / URL / Paste)
  const dropZone = $("importDropZone");
  if (dropZone) {
    ["dragenter", "dragover"].forEach((ev) =>
      dropZone.addEventListener(ev, (e) => {
        e.preventDefault();
        dropZone.classList.add("drag-over");
      })
    );
    ["dragleave", "drop"].forEach((ev) =>
      dropZone.addEventListener(ev, (e) => {
        e.preventDefault();
        dropZone.classList.remove("drag-over");
      })
    );
    dropZone.addEventListener("drop", (e) => {
      const f = e.dataTransfer?.files?.[0];
      if (f && $("quickPickedFileLabel")) {
        $("quickPickedFileLabel").textContent = `已选择文件: ${f.name} (${Math.round(f.size / 1024)} KB)`;
        $("quickPickedFileLabel").style.display = "block";
      }
    });
  }

  // Footer mode & preview submit
  $("importModeGroup")?.querySelectorAll("[data-imode]").forEach((btn) => {
    btn.addEventListener("click", () => {
      importMode = btn.getAttribute("data-imode");
      $("importModeGroup").querySelectorAll("[data-imode]").forEach((b) => b.classList.toggle("active", b === btn));
    });
  });
  $("loadBtn")?.addEventListener("click", () => {
    setStatus(`界面预览模式 (${importMode === "append" ? "追加" : "替换"})：确认界面后再接入后端导入逻辑`);
  });

  renderLocalSessions();
  renderDatasetRows();
  renderDatasetShards();
  syncPrimaryBtnLabel();
}

init();
