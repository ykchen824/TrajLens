/* ==========================================================================
   TrajLens Reading Interactions (renderer/modules/reading-interactions.js)
   Implements reading interactions #10–#14:
   - #10 Selection floating toolbar (Quote to Notes / Translate / Copy)
   - #11 Thread reading column symmetric width grips + dblclick reset
   - #12 Floating Jump-to-Selected / Jump-to-Bottom pill + pulse arrival
   - #13 Floating right-edge Outline / TOC rail + hover popover
   - #14 Per-trajectory scroll reading position memory
   ========================================================================== */
(function (global) {
  "use strict";

  const NS = global.TrajLens || (global.TrajLens = {});
  const DEFAULT_THREAD_W = 820;

  let installed = false;
  let callbacks = {};
  let currentRunId = null;
  let currentView = "thread";
  let currentSel = { text: "", sid: null };
  let scrollSaveTimer = null;

  function store() { return NS.store || null; }
  function esc(v) {
    return String(v == null ? "" : v).replace(/[&<>"']/g, (c) => (
      { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]
    ));
  }
  function clip(s, n) {
    const t = String(s || "").replace(/\s+/g, " ").trim();
    return t.length > n ? `${t.slice(0, n - 1)}…` : t;
  }

  /* ---------- #10 Selection Floating Toolbar ---------- */
  function hideSelectionBar() {
    const bar = global.document ? global.document.getElementById("selectionBar") : null;
    if (bar) bar.hidden = true;
    currentSel = { text: "", sid: null };
  }

  function checkSelection() {
    const bar = global.document.getElementById("selectionBar");
    const sc = global.document.getElementById("timelineScroll");
    if (!bar || !sc) return;
    const sel = global.getSelection ? global.getSelection() : null;
    if (!sel || sel.isCollapsed || !sel.rangeCount) { hideSelectionBar(); return; }
    const text = String(sel.toString() || "").trim();
    if (text.length < 2) { hideSelectionBar(); return; }
    const range = sel.getRangeAt(0);
    const anchor = range.commonAncestorContainer;
    const el = anchor && anchor.nodeType === 1 ? anchor : (anchor ? anchor.parentElement : null);
    if (!el || !sc.contains(el) || el.closest("input, textarea, select, [contenteditable]")) {
      hideSelectionBar();
      return;
    }
    const rect = range.getBoundingClientRect();
    if (!rect || (rect.width === 0 && rect.height === 0)) { hideSelectionBar(); return; }

    const stepNode = el.closest("[data-sid]");
    const sid = stepNode ? stepNode.getAttribute("data-sid") : null;
    currentSel = { text, sid };

    const canTranslate = typeof callbacks.canTranslate === "function" && callbacks.canTranslate() && Boolean(sid);
    const isEn = typeof callbacks.isEn === "function" && callbacks.isEn();
    bar.innerHTML = `
      <button type="button" class="k-sel-btn is-primary" data-sel-action="quote">${isEn ? "Quote to Notes" : "引用到笔记"}</button>
      ${canTranslate ? `<button type="button" class="k-sel-btn" data-sel-action="translate">${isEn ? "Translate" : "翻译"}</button>` : ""}
      <button type="button" class="k-sel-btn" data-sel-action="copy">${isEn ? "Copy" : "复制"}</button>
    `;
    bar.hidden = false;
    const bw = bar.offsetWidth || 180;
    const bh = bar.offsetHeight || 32;
    const left = Math.max(8, Math.min(global.innerWidth - bw - 8, rect.left + rect.width / 2 - bw / 2));
    const top = rect.top - bh - 10 > 8 ? rect.top - bh - 10 : Math.min(global.innerHeight - bh - 8, rect.bottom + 8);
    bar.style.left = `${left}px`;
    bar.style.top = `${top}px`;
  }

  /* ---------- #11 Thread Reading Column Width Grips ---------- */
  function applyThreadWidth(w) {
    const clamped = Math.max(560, Math.min(1240, Math.round(Number(w) || DEFAULT_THREAD_W)));
    global.document.documentElement.style.setProperty("--kt-thread-max-w", `${clamped}px`);
    return clamped;
  }

  function mountThreadWidthGrips() {
    const thread = global.document.querySelector(".kt-column, .kt-thread");
    if (!thread || thread.querySelector(".kt-width-grip")) return;
    thread.classList.add("has-width-grips");

    ["left", "right"].forEach((side) => {
      const grip = global.document.createElement("div");
      grip.className = `kt-width-grip is-${side}`;
      grip.setAttribute("role", "separator");
      grip.setAttribute("aria-orientation", "vertical");
      grip.title = "拖拽调节阅读列宽，双击复位";
      thread.appendChild(grip);

      grip.addEventListener("pointerdown", (e) => {
        if (e.button !== 0) return;
        e.preventDefault();
        const startX = e.clientX;
        const startW = store() ? store().loadThreadWidth() : DEFAULT_THREAD_W;
        global.document.documentElement.dataset.resizing = "true";
        grip.classList.add("is-dragging");
        try { grip.setPointerCapture(e.pointerId); } catch (_e) { /* noop */ }
        let lastW = startW;

        const onMove = (ev) => {
          const dx = ev.clientX - startX;
          const delta = side === "right" ? dx * 2 : -dx * 2;
          lastW = applyThreadWidth(startW + delta);
        };
        const onUp = () => {
          grip.classList.remove("is-dragging");
          delete global.document.documentElement.dataset.resizing;
          global.removeEventListener("pointermove", onMove);
          global.removeEventListener("pointerup", onUp);
          global.removeEventListener("pointercancel", onUp);
          if (store()) store().saveThreadWidth(lastW);
        };
        global.addEventListener("pointermove", onMove);
        global.addEventListener("pointerup", onUp);
        global.addEventListener("pointercancel", onUp);
      });

      grip.addEventListener("dblclick", (e) => {
        e.preventDefault();
        const def = applyThreadWidth(DEFAULT_THREAD_W);
        if (store()) store().saveThreadWidth(def);
      });
    });
  }

  /* ---------- #12 Floating Jump Pill ---------- */
  function updateJumpPill() {
    const auditBody = global.document.querySelector(".audit-body");
    const sc = global.document.getElementById("timelineScroll");
    if (!auditBody || !sc) return;

    let bar = auditBody.querySelector(".k-jump-pill-bar");
    if (!bar) {
      bar = global.document.createElement("div");
      bar.className = "k-jump-pill-bar";
      bar.hidden = true;
      auditBody.appendChild(bar);
      bar.addEventListener("click", (e) => {
        const btn = e.target.closest("[data-jump-action]");
        if (!btn) return;
        const act = btn.dataset.jumpAction;
        if (act === "bottom") {
          sc.scrollTo({ top: sc.scrollHeight, behavior: "smooth" });
        } else if (act === "selected") {
          const sid = btn.dataset.sid;
          const target = sc.querySelector(`[data-sid="${sid}"] .step-row, [data-sid="${sid}"] .raw-card-row, [data-sid="${sid}"]`);
          if (target) {
            target.scrollIntoView({ block: "center", behavior: "smooth" });
            if (NS.sidebar) NS.sidebar.pulseElement(target.closest(".step-item, .raw-card, .kt-tcc") || target);
          }
        }
      });
    }

    const selSid = typeof callbacks.getSelectedSid === "function" ? callbacks.getSelectedSid() : null;
    const isEn = typeof callbacks.isEn === "function" && callbacks.isEn();
    let selOffscreen = false;
    if (selSid != null) {
      const selEl = sc.querySelector(`[data-sid="${selSid}"]`);
      if (selEl) {
        const sr = sc.getBoundingClientRect();
        const er = selEl.getBoundingClientRect();
        selOffscreen = er.bottom < sr.top + 16 || er.top > sr.bottom - 16;
      }
    }
    const distToBottom = sc.scrollHeight - (sc.scrollTop + sc.clientHeight);
    const showBottom = distToBottom > 260;

    if (!selOffscreen && !showBottom) {
      bar.hidden = true;
      return;
    }
    const sidLabel = typeof callbacks.formatSid === "function" && selSid != null ? callbacks.formatSid(selSid) : `#${selSid}`;
    bar.innerHTML = [
      selOffscreen ? `<button class="k-jump-pill" type="button" data-jump-action="selected" data-sid="${esc(selSid)}">${isEn ? `Jump to ${sidLabel}` : `回到 ${sidLabel}`}</button>` : "",
      showBottom ? `<button class="k-jump-pill" type="button" data-jump-action="bottom">${isEn ? "↓ Latest" : "↓ 跳到底部"}</button>` : "",
    ].join("");
    bar.hidden = false;
  }

  /* ---------- #13 Floating Outline / TOC Rail ---------- */
  function mountOutlineRail(items) {
    const auditBody = global.document.querySelector(".audit-body");
    if (!auditBody) return;
    const old = auditBody.querySelector(".k-outline-rail");
    if (old) old.remove();
    if (!Array.isArray(items) || items.length < 3) return;

    const rail = global.document.createElement("aside");
    rail.className = "k-outline-rail";
    rail.setAttribute("aria-label", "步骤大纲");

    // Sample ticks cleanly if > 56 steps, always keeping selected & bookmarked items.
    const maxTicks = 56;
    let tickItems = items;
    if (items.length > maxTicks) {
      const stride = Math.ceil(items.length / maxTicks);
      tickItems = items.filter((it, idx) => idx === 0 || idx === items.length - 1 || it.selected || it.bookmarked || idx % stride === 0);
    }

    const ticksHtml = tickItems.map((it) => {
      const cls = [
        "k-outline-tick",
        it.kind === "human" ? "is-human" : "",
        it.selected ? "is-selected" : "",
        it.bookmarked ? "is-bookmarked" : "",
      ].filter(Boolean).join(" ");
      return `<button class="${cls}" type="button" data-outline-sid="${esc(it.sid)}" title="${esc(it.label)}" aria-label="${esc(it.label)}"></button>`;
    }).join("");

    const popHtml = items.map((it) => {
      const cls = [
        "k-outline-item",
        it.kind === "human" ? "is-human" : "",
        it.selected ? "is-selected" : "",
        it.bookmarked ? "is-bookmarked" : "",
      ].filter(Boolean).join(" ");
      return `<button class="${cls}" type="button" data-outline-sid="${esc(it.sid)}">
        <span class="koi-sid mono">${esc(it.sidLabel)}</span>
        <span class="koi-label ellipsis">${esc(it.shortLabel)}</span>
        ${it.bookmarked ? `<span class="koi-bm" aria-hidden="true">●</span>` : ""}
      </button>`;
    }).join("");

    rail.innerHTML = `<div class="k-outline-ticks">${ticksHtml}</div><div class="k-outline-popover" role="navigation">${popHtml}</div>`;
    auditBody.appendChild(rail);

    rail.addEventListener("click", (e) => {
      const btn = e.target.closest("[data-outline-sid]");
      if (!btn) return;
      const sid = btn.getAttribute("data-outline-sid");
      if (typeof callbacks.onJumpStep === "function") callbacks.onJumpStep(sid);
    });
  }

  /* ---------- #14 Per-Trajectory Reading Position Memory ---------- */
  function saveScroll(runId, view) {
    const rid = runId || currentRunId;
    const v = view || currentView;
    const sc = global.document.getElementById("timelineScroll");
    if (!rid || !sc || !store()) return;
    store().readingPositions.set(`${rid}::${v}`, Math.max(0, Math.round(sc.scrollTop)));
  }

  function restoreScroll(runId, view) {
    const sc = global.document.getElementById("timelineScroll");
    if (!runId || !sc || !store()) return false;
    const key = `${runId}::${view || currentView}`;
    if (!store().readingPositions.has(key)) return false;
    const target = store().readingPositions.get(key);
    global.requestAnimationFrame(() => {
      const el = global.document.getElementById("timelineScroll");
      if (el) {
        el.scrollTop = target;
        updateJumpPill();
        if (NS.shell) NS.shell.updateFadeFor(el);
      }
    });
    return true;
  }

  function syncAfterRender(opts) {
    const o = opts || {};
    currentRunId = o.runId || null;
    currentView = o.view || "thread";
    if (currentView === "thread") mountThreadWidthGrips();
    if (o.outlineItems) mountOutlineRail(o.outlineItems);
    updateJumpPill();
    if (NS.shell) NS.shell.syncAllFades();
  }

  function install(opts) {
    callbacks = Object.assign({}, callbacks, opts || {});
    applyThreadWidth(store() ? store().loadThreadWidth() : DEFAULT_THREAD_W);

    if (installed) return;
    installed = true;

    global.document.addEventListener("mouseup", () => {
      global.setTimeout(checkSelection, 10);
    }, { passive: true });
    global.document.addEventListener("keyup", (e) => {
      if (e.shiftKey) global.setTimeout(checkSelection, 10);
    }, { passive: true });
    global.document.addEventListener("mousedown", (e) => {
      const bar = global.document.getElementById("selectionBar");
      if (bar && !bar.hidden && !bar.contains(e.target)) hideSelectionBar();
    }, { passive: true });

    global.document.addEventListener("click", (e) => {
      const btn = e.target.closest("#selectionBar [data-sel-action]");
      if (!btn) return;
      const act = btn.dataset.selAction;
      const { text, sid } = currentSel;
      hideSelectionBar();
      if (!text) return;
      if (act === "quote" && typeof callbacks.onQuote === "function") {
        callbacks.onQuote(text, sid);
      } else if (act === "translate" && typeof callbacks.onTranslate === "function" && sid) {
        callbacks.onTranslate(sid);
      } else if (act === "copy" && typeof callbacks.onCopy === "function") {
        callbacks.onCopy(text);
      }
      try { global.getSelection().removeAllRanges(); } catch (_e) { /* noop */ }
    });

    global.document.addEventListener("scroll", (e) => {
      const t = e && e.target;
      if (t && t.id === "timelineScroll") {
        hideSelectionBar();
        updateJumpPill();
        if (scrollSaveTimer) global.clearTimeout(scrollSaveTimer);
        scrollSaveTimer = global.setTimeout(() => saveScroll(currentRunId, currentView), 120);
      }
    }, { passive: true, capture: true });
    global.addEventListener("resize", () => hideSelectionBar(), { passive: true });
  }

  function isSelectionBarOpen() {
    const bar = global.document ? global.document.getElementById("selectionBar") : null;
    return Boolean(bar && !bar.hidden);
  }

  NS.reading = {
    install,
    syncAfterRender,
    saveScroll,
    restoreScroll,
    updateJumpPill,
    hideSelectionBar,
    isSelectionBarOpen,
    applyThreadWidth,
  };
})(window);
