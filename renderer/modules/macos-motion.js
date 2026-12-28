/* ==========================================================================
   TrajLens — macOS Tahoe (macOS 26) Dynamic Motion Module
   - Pointer-tracked specular glass sheen on interactive chrome controls
   - Sliding Liquid Glass thumb with lens-swell & tactile press compression
   - Scroll-edge reactivity (data-scrolled-top / data-scrolled-bottom)
   - Window active/inactive dimming (html[data-window-inactive="true"])
   - Spring entrance animation replay when overlays/menus reopen
   Strictly honors prefers-reduced-motion and data-reduce-motion="always".
   ========================================================================== */
(function (global) {
  "use strict";

  const NS = global.TrajLens || (global.TrajLens = {});
  const SPECULAR_SEL = "[data-macos-glass], .btn, .import-pill-btn, .search-trigger, .ma-play-btn, .ma-speed-btn, .kt-replay-btn, .k-selection-bar, .k-select-wrap, .ma-tr-btn, .k-settings-close, .kt-footprint-bar, .k-sg-chip";
  const SEG_CONTAINER_SEL = ".seg-tabs:not(.ledger-filter-tabs), .insp-tabs, .ma-mode-seg, .ma-side-tabs, .ma-msg-seg";
  const POP_OVERLAY_SEL = ".popover.menu-surface, #queueContextMenu, #runHoverCard, #selectionBar";
  const SCROLL_MAP = [
    ["#timelineScroll", ".main-pane"],
    [".ma-scroll", ".main-pane"],
    ["#queueList", ".sidebar"],
    ["#inspBody", ".inspector-pane"],
    [".settings-content", ".settings-main"],
  ];

  let activeSpecEl = null;
  let specRaf = 0;
  let pendingSpecEvent = null;
  let thumbRaf = 0;
  let scrollRaf = 0;
  let resizeObserver = null;
  const firstMeasured = new WeakSet();
  const lastThumbPos = new WeakMap();
  const thumbGlideTimers = new WeakMap();
  const dirtyScrollEls = new Set();

  function isReducedMotion() {
    if (!global.document) return true;
    if (global.document.documentElement.dataset.reduceMotion === "always") return true;
    try {
      return Boolean(global.matchMedia && global.matchMedia("(prefers-reduced-motion: reduce)").matches);
    } catch (_e) {
      return false;
    }
  }

  /* 1. Specular pointer highlight (rAF-throttled, zero layout thrash) */
  function clearSpecular() {
    if (activeSpecEl) {
      delete activeSpecEl.dataset.specular;
      activeSpecEl = null;
    }
  }

  function flushSpecular() {
    specRaf = 0;
    const ev = pendingSpecEvent;
    pendingSpecEvent = null;
    if (!ev || isReducedMotion() || global.document.documentElement.dataset.resizing === "true") {
      clearSpecular();
      return;
    }
    const target = ev.target && ev.target.closest ? ev.target.closest(SPECULAR_SEL) : null;
    if (!target || target.disabled) {
      clearSpecular();
      return;
    }
    if (activeSpecEl && activeSpecEl !== target) {
      delete activeSpecEl.dataset.specular;
    }
    activeSpecEl = target;
    const rect = target.getBoundingClientRect();
    const x = Math.round(ev.clientX - rect.left);
    const y = Math.round(ev.clientY - rect.top);
    target.style.setProperty("--mx", `${x}px`);
    target.style.setProperty("--my", `${y}px`);
    target.dataset.specular = "on";
  }

  /* 2. Sliding Liquid Glass segmented control thumb + lens swell */
  function findActiveTab(container) {
    return container.querySelector(".seg-tab.is-active, .ma-mode-btn.is-active, .insp-tab.is-active, .ma-side-tab.is-active, .ma-msg-seg button.is-active, [role=\"tab\"][aria-selected=\"true\"]");
  }

  function triggerThumbGlide(thumb) {
    if (!thumb || isReducedMotion()) return;
    thumb.classList.add("is-gliding");
    const prevTimer = thumbGlideTimers.get(thumb);
    if (prevTimer) global.clearTimeout(prevTimer);
    const timer = global.setTimeout(() => {
      thumb.classList.remove("is-gliding");
      thumbGlideTimers.delete(thumb);
    }, 240);
    thumbGlideTimers.set(thumb, timer);
  }

  function updateThumb(container) {
    if (!container || !container.isConnected) return;
    const active = findActiveTab(container);
    if (!active || active.offsetWidth <= 0 || container.clientWidth <= 0) {
      container.classList.remove("has-macos-thumb");
      return;
    }
    const kids = Array.from(container.children).filter((el) => !el.classList.contains("macos-seg-thumb") && el.offsetWidth > 0);
    if (kids.length > 1) {
      const top0 = kids[0].offsetTop;
      if (kids.some((el) => Math.abs(el.offsetTop - top0) > 6)) {
        container.classList.remove("has-macos-thumb");
        return;
      }
    }

    let thumb = container.querySelector(":scope > .macos-seg-thumb");
    if (!thumb) {
      thumb = global.document.createElement("span");
      thumb.className = "macos-seg-thumb";
      thumb.setAttribute("aria-hidden", "true");
      container.insertBefore(thumb, container.firstChild);
    }
    container.classList.add("has-macos-thumb");

    const x = active.offsetLeft;
    const w = active.offsetWidth;
    const snap = !firstMeasured.has(thumb) || isReducedMotion();
    const prev = lastThumbPos.get(thumb);
    if (snap) thumb.classList.add("is-instant");
    thumb.style.transform = `translate3d(${x}px, 0, 0)`;
    thumb.style.width = `${w}px`;
    if (!snap && prev && (Math.abs(x - prev.x) > 1 || Math.abs(w - prev.w) > 1)) {
      triggerThumbGlide(thumb);
    }
    lastThumbPos.set(thumb, { x, w });
    if (snap) {
      firstMeasured.add(thumb);
      void thumb.offsetWidth;
      thumb.classList.remove("is-instant");
    }
  }

  function syncSegmentedThumbs() {
    if (!global.document) return;
    global.document.querySelectorAll(SEG_CONTAINER_SEL).forEach(updateThumb);
  }

  function scheduleThumbs() {
    if (thumbRaf) return;
    thumbRaf = global.requestAnimationFrame(() => {
      thumbRaf = 0;
      syncSegmentedThumbs();
    });
  }

  /* 3. Scroll-edge reactivity (data-scrolled-top / data-scrolled-bottom) */
  function hostForScroller(el) {
    if (!el || !el.matches) return null;
    for (const [scrollSel, hostSel] of SCROLL_MAP) {
      if (el.matches(scrollSel)) {
        return el.closest ? el.closest(hostSel) : null;
      }
    }
    return null;
  }

  function applyScrollEdge(el) {
    if (!el || !el.isConnected) return;
    const host = hostForScroller(el);
    if (!host) return;
    const top = el.scrollTop > 4 ? "true" : "false";
    const rem = (el.scrollHeight || 0) - (el.clientHeight || 0) - (el.scrollTop || 0);
    const bot = rem > 6 ? "true" : "false";
    if (host.dataset.scrolledTop !== top) host.dataset.scrolledTop = top;
    if (host.dataset.scrolledBottom !== bot) host.dataset.scrolledBottom = bot;
  }

  function flushScrollEdges() {
    scrollRaf = 0;
    const batch = Array.from(dirtyScrollEls);
    dirtyScrollEls.clear();
    batch.forEach(applyScrollEdge);
  }

  function scheduleScrollSync() {
    if (!global.document) return;
    for (const [scrollSel] of SCROLL_MAP) {
      const nodes = global.document.querySelectorAll(scrollSel);
      nodes.forEach((n) => dirtyScrollEls.add(n));
    }
    if (!scrollRaf && dirtyScrollEls.size) {
      scrollRaf = global.requestAnimationFrame(flushScrollEdges);
    }
  }

  function onScrollCapture(ev) {
    const t = ev && ev.target;
    if (!t || !t.matches) return;
    if (!hostForScroller(t)) return;
    dirtyScrollEls.add(t);
    if (!scrollRaf) {
      scrollRaf = global.requestAnimationFrame(flushScrollEdges);
    }
  }

  /* 4. Window active / inactive dimming */
  function setWindowInactive(inactive) {
    if (!global.document || !global.document.documentElement) return;
    if (inactive) global.document.documentElement.dataset.windowInactive = "true";
    else delete global.document.documentElement.dataset.windowInactive;
  }

  /* 5. Tactile segmented thumb press compression */
  let pressingThumb = null;
  function clearThumbPress() {
    if (pressingThumb) {
      pressingThumb.classList.remove("is-pressing");
      pressingThumb = null;
    }
  }
  function onSegPointerDown(ev) {
    if (isReducedMotion()) return;
    const seg = ev.target && ev.target.closest ? ev.target.closest(SEG_CONTAINER_SEL) : null;
    if (!seg) return;
    const thumb = seg.querySelector(":scope > .macos-seg-thumb");
    if (!thumb) return;
    clearThumbPress();
    pressingThumb = thumb;
    thumb.classList.add("is-pressing");
  }

  /* 6. Replay spring entrance when popovers/menus reopen */
  function replayPopEnter(el) {
    if (!el || isReducedMotion()) return;
    el.classList.remove("macos-enter-replay");
    void el.offsetWidth;
    el.classList.add("macos-enter-replay");
    const onEnd = () => {
      el.classList.remove("macos-enter-replay");
      el.removeEventListener("animationend", onEnd);
    };
    el.addEventListener("animationend", onEnd);
  }

  function initObservers() {
    if (!global.document || !global.MutationObserver) return;
    const docObs = new MutationObserver((mutations) => {
      let needThumbs = false;
      let needScroll = false;
      for (const m of mutations) {
        if (m.type === "attributes" && m.attributeName === "hidden") {
          const t = m.target;
          if (t && t.matches && t.matches(POP_OVERLAY_SEL) && !t.hidden) {
            replayPopEnter(t);
          }
          needThumbs = true;
          needScroll = true;
        } else if (m.type === "childList" || (m.type === "attributes" && (m.attributeName === "class" || m.attributeName === "aria-selected"))) {
          const t = m.target;
          if (t && t.closest && t.closest(SEG_CONTAINER_SEL)) needThumbs = true;
          else if (m.type === "childList") {
            needThumbs = true;
            needScroll = true;
          }
        }
      }
      if (needThumbs) scheduleThumbs();
      if (needScroll) scheduleScrollSync();
    });
    docObs.observe(global.document.body, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ["hidden", "class", "aria-selected"],
    });

    if (global.ResizeObserver) {
      resizeObserver = new ResizeObserver(() => {
        scheduleThumbs();
        scheduleScrollSync();
      });
      const app = global.document.getElementById("app");
      if (app) resizeObserver.observe(app);
    }
  }

  function init() {
    if (!global.document || !global.document.body) return;
    global.document.addEventListener("pointermove", (ev) => {
      pendingSpecEvent = ev;
      if (!specRaf) specRaf = global.requestAnimationFrame(flushSpecular);
    }, { passive: true });
    global.document.addEventListener("pointerleave", clearSpecular, { passive: true });
    global.document.addEventListener("pointerdown", onSegPointerDown, { passive: true });
    global.document.addEventListener("pointerup", clearThumbPress, { passive: true });
    global.document.addEventListener("pointercancel", clearThumbPress, { passive: true });
    global.document.addEventListener("scroll", onScrollCapture, { capture: true, passive: true });
    global.document.addEventListener("click", () => { scheduleThumbs(); }, true);
    global.addEventListener("resize", () => { scheduleThumbs(); scheduleScrollSync(); }, { passive: true });
    global.addEventListener("blur", () => setWindowInactive(true), { passive: true });
    global.addEventListener("focus", () => setWindowInactive(false), { passive: true });
    global.document.addEventListener("visibilitychange", () => {
      setWindowInactive(Boolean(global.document.hidden));
    }, { passive: true });
    initObservers();
    scheduleThumbs();
    scheduleScrollSync();
  }

  NS.macosMotion = { syncSegmentedThumbs: scheduleThumbs, syncScrollEdges: scheduleScrollSync };

  if (global.document) {
    if (global.document.readyState === "loading") {
      global.document.addEventListener("DOMContentLoaded", init, { once: true });
    } else {
      init();
    }
  }
})(typeof window !== "undefined" ? window : globalThis);
