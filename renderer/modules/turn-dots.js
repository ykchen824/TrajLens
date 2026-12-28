/* ==========================================================================
   TrajLens TurnDots Module (renderer/modules/turn-dots.js)
   Shared-clock 9-dot activity matrix:
   - Single shared rAF loop throttled to ~12fps (85ms frame step)
   - Automatically starts when [data-turn-dots] enters the DOM, stops at zero
   - Honors prefers-reduced-motion: reduce with calm static opacity pattern
   ========================================================================== */
(function (global) {
  "use strict";

  const NS = global.TrajLens || (global.TrajLens = {});
  const FRAME_MS = 85;
  // Spiral/diagonal wave order across 3x3 matrix for natural wave motion.
  const ORDER = [0, 1, 2, 5, 8, 7, 6, 3, 4];

  let rafId = 0;
  let lastTick = 0;
  let stepIdx = 0;
  let observer = null;

  function prefersReducedMotion() {
    try {
      return Boolean(global.matchMedia && global.matchMedia("(prefers-reduced-motion: reduce)").matches);
    } catch (_e) {
      return false;
    }
  }

  function paintNodes(nodes, phase) {
    const reduced = prefersReducedMotion();
    for (let i = 0; i < nodes.length; i += 1) {
      const dots = nodes[i].children;
      if (!dots || dots.length < 9) continue;
      if (reduced) {
        for (let d = 0; d < 9; d += 1) {
          dots[d].style.opacity = d === 4 ? "0.95" : (d % 2 === 0 ? "0.52" : "0.28");
        }
        continue;
      }
      for (let d = 0; d < 9; d += 1) {
        dots[d].style.opacity = "0.22";
      }
      const head = ORDER[phase % 9];
      const tail1 = ORDER[(phase + 8) % 9];
      const tail2 = ORDER[(phase + 7) % 9];
      dots[head].style.opacity = "1";
      dots[tail1].style.opacity = "0.62";
      dots[tail2].style.opacity = "0.38";
    }
  }

  function tick(ts) {
    const nodes = global.document ? global.document.querySelectorAll("[data-turn-dots]") : [];
    if (!nodes.length) {
      rafId = 0;
      return;
    }
    if (ts - lastTick >= FRAME_MS) {
      lastTick = ts;
      stepIdx = (stepIdx + 1) % 9;
      paintNodes(nodes, stepIdx);
    }
    rafId = global.requestAnimationFrame(tick);
  }

  function syncLoop() {
    if (!global.document) return;
    const nodes = global.document.querySelectorAll("[data-turn-dots]");
    if (!nodes.length) {
      if (rafId) {
        global.cancelAnimationFrame(rafId);
        rafId = 0;
      }
      return;
    }
    paintNodes(nodes, stepIdx);
    if (!prefersReducedMotion() && !rafId) {
      lastTick = 0;
      rafId = global.requestAnimationFrame(tick);
    }
  }

  function html(label, cls) {
    const safeLabel = String(label || "运行中").replace(/"/g, "&quot;");
    const extra = cls ? ` ${cls}` : "";
    return `<span class="k-turn-dots${extra}" data-turn-dots role="img" aria-label="${safeLabel}"><i></i><i></i><i></i><i></i><i></i><i></i><i></i><i></i><i></i></span>`;
  }

  function startObserver() {
    if (observer || !global.document || !global.MutationObserver) return;
    const target = global.document.body || global.document.documentElement;
    if (!target) return;
    observer = new global.MutationObserver(syncLoop);
    observer.observe(target, { childList: true, subtree: true });
    syncLoop();
  }

  if (global.document) {
    if (global.document.readyState === "loading") {
      global.document.addEventListener("DOMContentLoaded", startObserver, { once: true });
    } else {
      startObserver();
    }
  }

  NS.turnDots = { html, sync: syncLoop };
})(window);
