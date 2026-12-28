/* ==========================================================================
   TrajLens Store Module (renderer/modules/store.js)
   Centralized localStorage persistence, reading positions, pinned/aliases,
   pane geometry, UI scale, reduce motion, and active SSE stream registry.
   Classic script attached to window.TrajLens for Electron file:// & Web parity.
   ========================================================================== */
(function (global) {
  "use strict";

  const NS = global.TrajLens || (global.TrajLens = {});

  const KEYS = {
    prefs: "trajlens.audit.v3",
    extParams: "trajlens.pluginExtParams.v1",
    queueCollapsed: "trajlens.queueCollapsed.v1",
    uiLang: "trajlens.uiLang.v1",
    paneWidths: "trajlens.paneWidths.v1",
    threadWidth: "trajlens.threadWidth.v1",
    pinnedRuns: "trajlens.pinnedRuns.v1",
    runAliases: "trajlens.runAliases.v1",
  };

  function safeParse(key, fallback) {
    try {
      const raw = global.localStorage.getItem(key);
      if (!raw) return fallback;
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === "object" ? parsed : fallback;
    } catch (_e) {
      return fallback;
    }
  }

  function safeWrite(key, value) {
    try {
      global.localStorage.setItem(key, JSON.stringify(value));
    } catch (_e) {
      /* ignore quota / privacy mode errors */
    }
  }

  const activeStreams = new Map();
  const readingPositions = new Map();

  const streams = {
    register(key, controller) {
      if (!key || !controller) return;
      const prev = activeStreams.get(key);
      if (prev && prev !== controller) {
        try { prev.abort(); } catch (_e) { /* ignore */ }
      }
      activeStreams.set(key, controller);
    },
    abort(key) {
      const ctrl = activeStreams.get(key);
      if (!ctrl) return false;
      activeStreams.delete(key);
      try { ctrl.abort(); } catch (_e) { /* ignore */ }
      return true;
    },
    clear(key, controller) {
      if (!key) return;
      if (!controller || activeStreams.get(key) === controller) {
        activeStreams.delete(key);
      }
    },
    isRunning(key) {
      return activeStreams.has(key);
    },
    listKeys() {
      return Array.from(activeStreams.keys());
    },
  };

  NS.store = {
    KEYS,
    loadPrefs() { return safeParse(KEYS.prefs, null); },
    savePrefs(obj) { safeWrite(KEYS.prefs, obj || {}); },
    loadExtParams() { return safeParse(KEYS.extParams, {}); },
    saveExtParams(obj) { safeWrite(KEYS.extParams, obj || {}); },
    loadQueueCollapsed() { return safeParse(KEYS.queueCollapsed, {}); },
    saveQueueCollapsed(obj) { safeWrite(KEYS.queueCollapsed, obj || {}); },
    loadPaneWidths() {
      const d = safeParse(KEYS.paneWidths, null);
      const sidebar = d && Number.isFinite(Number(d.sidebar)) ? Math.max(188, Math.min(420, Math.round(Number(d.sidebar)))) : 248;
      const inspector = d && Number.isFinite(Number(d.inspector)) ? Math.max(280, Math.min(640, Math.round(Number(d.inspector)))) : 368;
      return { sidebar, inspector };
    },
    savePaneWidths(widths) {
      const cur = this.loadPaneWidths();
      const next = {
        sidebar: widths && Number.isFinite(Number(widths.sidebar)) ? Math.max(188, Math.min(420, Math.round(Number(widths.sidebar)))) : cur.sidebar,
        inspector: widths && Number.isFinite(Number(widths.inspector)) ? Math.max(280, Math.min(640, Math.round(Number(widths.inspector)))) : cur.inspector,
      };
      safeWrite(KEYS.paneWidths, next);
      return next;
    },
    loadThreadWidth() {
      try {
        const raw = Number(global.localStorage.getItem(KEYS.threadWidth));
        if (Number.isFinite(raw) && raw >= 560 && raw <= 1240) return Math.round(raw);
      } catch (_e) { /* ignore */ }
      return 820;
    },
    saveThreadWidth(w) {
      const clamped = Math.max(560, Math.min(1240, Math.round(Number(w) || 820)));
      try { global.localStorage.setItem(KEYS.threadWidth, String(clamped)); } catch (_e) { /* ignore */ }
      return clamped;
    },
    loadPinnedRuns() {
      try {
        const arr = JSON.parse(global.localStorage.getItem(KEYS.pinnedRuns) || "[]");
        return Array.isArray(arr) ? arr.filter((x) => typeof x === "string" && x) : [];
      } catch (_e) {
        return [];
      }
    },
    savePinnedRuns(list) {
      const clean = Array.isArray(list) ? Array.from(new Set(list.filter((x) => typeof x === "string" && x))) : [];
      safeWrite(KEYS.pinnedRuns, clean);
      return clean;
    },
    loadRunAliases() {
      const d = safeParse(KEYS.runAliases, {});
      return d && !Array.isArray(d) ? d : {};
    },
    saveRunAliases(map) {
      safeWrite(KEYS.runAliases, map && typeof map === "object" && !Array.isArray(map) ? map : {});
    },
    getUiLang() {
      try { return global.localStorage.getItem(KEYS.uiLang) === "en" ? "en" : "zh-CN"; }
      catch (_e) { return "zh-CN"; }
    },
    setUiLang(lang) {
      try { global.localStorage.setItem(KEYS.uiLang, lang === "en" ? "en" : "zh-CN"); }
      catch (_e) { /* ignore */ }
    },
    readingPositions,
    streams,
  };
})(window);
