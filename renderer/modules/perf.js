/* ==========================================================================
   TrajLens Performance & Smart Scrollbar Runtime (renderer/modules/perf.js)
   Scrollbars and non-inherited shell width sync:
   - Single passive capture scroll listener toggles [data-scrolling="true"]
     for 650ms so scrollbars stay invisible at rest and appear while scrolling.
   - Syncs non-inherited --side-w / --insp-w on #app without restyling children.
   ========================================================================== */
(function (global) {
  "use strict";

  const NS = global.TrajLens || (global.TrajLens = {});
  const scrollTimers = new WeakMap();
  const HIDE_DELAY_MS = 650;
  let installed = false;

  function onScroll(ev) {
    const target = ev && ev.target;
    if (!target || target === global.document || target.nodeType !== 1) return;
    if (target.getAttribute("data-scrolling") !== "true") {
      target.setAttribute("data-scrolling", "true");
    }
    const prev = scrollTimers.get(target);
    if (prev) global.clearTimeout(prev);
    const id = global.setTimeout(() => {
      target.removeAttribute("data-scrolling");
      scrollTimers.delete(target);
    }, HIDE_DELAY_MS);
    scrollTimers.set(target, id);
  }

  function installScrollListener() {
    if (installed || !global.document) return;
    installed = true;
    global.document.addEventListener("scroll", onScroll, { passive: true, capture: true });
  }

  function syncShellVars(sidebarVisible, inspectorVisible) {
    const app = global.document ? global.document.getElementById("app") : null;
    if (!app) return;
    app.style.setProperty("--side-w", sidebarVisible ? "248px" : "0px");
    app.style.setProperty("--insp-w", inspectorVisible ? "368px" : "0px");
  }

  if (global.document) {
    if (global.document.readyState === "loading") {
      global.document.addEventListener("DOMContentLoaded", installScrollListener, { once: true });
    } else {
      installScrollListener();
    }
  }

  NS.perf = {
    installScrollListener,
    syncShellVars,
  };
})(window);
