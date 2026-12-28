/* ==========================================================================
   TrajLens Shell Interactions (renderer/modules/shell-interactions.js)
   Implements shell interactions #1–#4:
   - #1 Draggable split pane resizers + double-click reset
   - #2 Inspector glide-in animation & maximize/restore toggle
   - #3 Topbar < > browsing history stack (Alt+Left/Right + mouse side buttons)
   - #4 Scroll-edge top/bottom fade overlay state
   ========================================================================== */
(function (global) {
  "use strict";

  const NS = global.TrajLens || (global.TrajLens = {});
  const DEFAULT_SIDE_W = 256;
  const DEFAULT_INSP_W = 348;
  const MAX_HISTORY = 50;

  let installed = false;
  let onNavigateHistory = null;
  let historyStack = [];
  let historyIdx = -1;
  let suppressingPush = false;

  function store() { return NS.store || null; }

  /* ---------- #1 Pane Resizers ---------- */
  function applyPaneWidths(sidebarW, inspectorW) {
    const app = global.document ? global.document.getElementById("app") : null;
    const sidebar = global.document ? global.document.getElementById("sidebar") : null;
    const inspector = global.document ? global.document.getElementById("inspectorPane") : null;
    if (sidebarW != null) {
      const clamped = Math.max(188, Math.min(420, Math.round(sidebarW)));
      if (app) app.style.setProperty("--side-w", `${clamped}px`);
      if (sidebar) sidebar.style.width = `${clamped}px`;
    }
    if (inspectorW != null) {
      const clamped = Math.max(280, Math.min(640, Math.round(inspectorW)));
      if (app) app.style.setProperty("--insp-w", `${clamped}px`);
      if (inspector) inspector.style.width = `${clamped}px`;
    }
  }

  function initResizer(el, side) {
    if (!el || el.dataset.tlResizerBound === "1") return;
    el.dataset.tlResizerBound = "1";

    el.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      const app = global.document.getElementById("app");
      const sidebar = global.document.getElementById("sidebar");
      const inspector = global.document.getElementById("inspectorPane");
      if (!app) return;
      if (side === "sidebar" && app.classList.contains("is-sidebar-hidden")) return;
      if (side === "inspector" && (!inspector || inspector.hidden || inspector.dataset.maximized === "true")) return;

      e.preventDefault();
      const startX = e.clientX;
      const startW = side === "sidebar"
        ? (sidebar ? sidebar.getBoundingClientRect().width : DEFAULT_SIDE_W)
        : (inspector ? inspector.getBoundingClientRect().width : DEFAULT_INSP_W);

      global.document.documentElement.dataset.resizing = "true";
      el.classList.add("is-dragging");
      try { el.setPointerCapture(e.pointerId); } catch (_e) { /* noop */ }

      let lastW = startW;
      const onMove = (ev) => {
        const dx = ev.clientX - startX;
        if (side === "sidebar") {
          lastW = Math.max(188, Math.min(420, Math.round(startW + dx)));
          applyPaneWidths(lastW, null);
        } else {
          lastW = Math.max(280, Math.min(640, Math.round(startW - dx)));
          applyPaneWidths(null, lastW);
        }
      };

      const onUp = () => {
        el.classList.remove("is-dragging");
        delete global.document.documentElement.dataset.resizing;
        global.removeEventListener("pointermove", onMove);
        global.removeEventListener("pointerup", onUp);
        global.removeEventListener("pointercancel", onUp);
        if (store()) {
          store().savePaneWidths(side === "sidebar" ? { sidebar: lastW } : { inspector: lastW });
        }
      };

      global.addEventListener("pointermove", onMove);
      global.addEventListener("pointerup", onUp);
      global.addEventListener("pointercancel", onUp);
    });

    el.addEventListener("dblclick", (e) => {
      e.preventDefault();
      const def = side === "sidebar" ? DEFAULT_SIDE_W : DEFAULT_INSP_W;
      if (side === "sidebar") applyPaneWidths(def, null);
      else applyPaneWidths(null, def);
      if (store()) {
        store().savePaneWidths(side === "sidebar" ? { sidebar: def } : { inspector: def });
      }
    });
  }

  /* ---------- #2 Inspector Glide & Maximize ---------- */
  function triggerInspectorGlide(pane) {
    if (!pane) return;
    if (global.document.documentElement.dataset.reduceMotion === "always") return;
    pane.classList.remove("is-gliding-in");
    void pane.offsetWidth; // restart animation cleanly
    pane.classList.add("is-gliding-in");
    const onEnd = () => {
      pane.classList.remove("is-gliding-in");
      pane.removeEventListener("animationend", onEnd);
    };
    pane.addEventListener("animationend", onEnd);
  }

  function applyInspectorMax(pane, maximized) {
    if (!pane) return;
    if (maximized) pane.dataset.maximized = "true";
    else delete pane.dataset.maximized;
    const resizer = global.document.getElementById("inspectorResizer");
    if (resizer) resizer.hidden = Boolean(maximized) || pane.hidden;
  }

  /* ---------- #3 Navigation History ---------- */
  function syncHistoryButtons() {
    if (!global.document) return;
    const canBack = historyIdx > 0;
    const canFwd = historyIdx >= 0 && historyIdx < historyStack.length - 1;
    global.document.querySelectorAll('[data-action="nav-back"]').forEach((btn) => { btn.disabled = !canBack; });
    global.document.querySelectorAll('[data-action="nav-forward"]').forEach((btn) => { btn.disabled = !canFwd; });
  }

  function pushHistory(runId, sid) {
    if (!runId || suppressingPush) return;
    const entry = { runId: String(runId), sid: sid != null ? String(sid) : null };
    const cur = historyStack[historyIdx];
    if (cur && cur.runId === entry.runId && cur.sid === entry.sid) {
      syncHistoryButtons();
      return;
    }
    if (historyIdx < historyStack.length - 1) {
      historyStack = historyStack.slice(0, historyIdx + 1);
    }
    historyStack.push(entry);
    if (historyStack.length > MAX_HISTORY) {
      historyStack.shift();
    }
    historyIdx = historyStack.length - 1;
    syncHistoryButtons();
  }

  function stepHistory(delta) {
    const targetIdx = historyIdx + delta;
    if (targetIdx < 0 || targetIdx >= historyStack.length) return false;
    historyIdx = targetIdx;
    const entry = historyStack[historyIdx];
    syncHistoryButtons();
    if (typeof onNavigateHistory === "function" && entry) {
      suppressingPush = true;
      try {
        onNavigateHistory(entry);
      } finally {
        suppressingPush = false;
      }
    }
    return true;
  }

  /* ---------- #4 Scroll-Edge Fade State ---------- */
  function updateFadeFor(scroller) {
    if (!scroller || !scroller.parentElement) return;
    const wrapper = scroller.id === "queueList"
      ? scroller.closest(".queue-section")
      : scroller.id === "timelineScroll"
        ? (scroller.closest(".timeline-scroll-wrap") || scroller.parentElement)
        : null;
    if (!wrapper) return;
    const topFade = scroller.scrollTop > 4;
    const botFade = (scroller.scrollTop + scroller.clientHeight) < (scroller.scrollHeight - 6);
    if (topFade) wrapper.setAttribute("data-fade-top", "true");
    else wrapper.removeAttribute("data-fade-top");
    if (botFade) wrapper.setAttribute("data-fade-bottom", "true");
    else wrapper.removeAttribute("data-fade-bottom");
  }

  function syncAllFades() {
    if (!global.document) return;
    updateFadeFor(global.document.getElementById("queueList"));
    updateFadeFor(global.document.getElementById("timelineScroll"));
  }

  /* ---------- Install ---------- */
  function install(opts) {
    if (opts && typeof opts.onNavigate === "function") onNavigateHistory = opts.onNavigate;
    const saved = store() ? store().loadPaneWidths() : { sidebar: DEFAULT_SIDE_W, inspector: DEFAULT_INSP_W };
    applyPaneWidths(saved.sidebar, saved.inspector);
    initResizer(global.document.getElementById("sidebarResizer"), "sidebar");
    initResizer(global.document.getElementById("inspectorResizer"), "inspector");
    syncHistoryButtons();
    syncAllFades();

    if (installed) return;
    installed = true;

    global.document.addEventListener("scroll", (ev) => {
      const t = ev && ev.target;
      if (t && (t.id === "queueList" || t.id === "timelineScroll")) {
        updateFadeFor(t);
      }
    }, { passive: true, capture: true });

    global.document.addEventListener("keydown", (e) => {
      const tag = (e.target && e.target.tagName) || "";
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || (e.target && e.target.isContentEditable)) return;
      if (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey) {
        if (e.key === "ArrowLeft") { e.preventDefault(); stepHistory(-1); }
        else if (e.key === "ArrowRight") { e.preventDefault(); stepHistory(1); }
      }
    });

    global.document.addEventListener("mouseup", (e) => {
      if (e.button === 3) { e.preventDefault(); stepHistory(-1); }
      else if (e.button === 4) { e.preventDefault(); stepHistory(1); }
    });

    global.addEventListener("resize", () => syncAllFades(), { passive: true });
  }

  NS.shell = {
    install,
    applyPaneWidths,
    triggerInspectorGlide,
    applyInspectorMax,
    updateFadeFor,
    syncAllFades,
    history: {
      push: pushHistory,
      back: () => stepHistory(-1),
      forward: () => stepHistory(1),
      sync: syncHistoryButtons,
      canBack: () => historyIdx > 0,
      canForward: () => historyIdx >= 0 && historyIdx < historyStack.length - 1,
    },
  };
})(window);
