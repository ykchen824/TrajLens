/* ==========================================================================
   TrajLens Sidebar Interactions (renderer/modules/sidebar-interactions.js)
   Implements sidebar interactions #5, #7, #8, #9:
   - #5 Smooth sliding hover glide pill (.k-sidebar-glide)
   - #7 Inline rename with Fox-Orange --edit-ring
   - #8 Fixed portal Hover Card (#runHoverCard, 450ms dwell)
   - #9 Soft attention-pulse helper
   ========================================================================== */
(function (global) {
  "use strict";

  const NS = global.TrajLens || (global.TrajLens = {});
  const HOVER_DELAY_MS = 600;

  let installed = false;
  let hoverTimer = null;
  let hoverRunId = null;
  let getRunInfo = null;
  let renamingActive = false;

  function esc(v) {
    return String(v == null ? "" : v).replace(/[&<>"']/g, (c) => (
      { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]
    ));
  }

  /* ---------- #9 Attention Pulse ---------- */
  function pulseElement(el) {
    if (!el) return;
    if (global.document.documentElement.dataset.reduceMotion === "always") return;
    el.classList.remove("k-attention-pulse");
    void el.offsetWidth;
    el.classList.add("k-attention-pulse");
    global.setTimeout(() => el.classList.remove("k-attention-pulse"), 950);
  }

  /* ---------- #5 Sidebar Glide Pill ---------- */
  function ensureGlideEl(list) {
    if (!list) return null;
    let glide = list.querySelector(":scope > .k-sidebar-glide");
    if (!glide) {
      glide = global.document.createElement("div");
      glide.className = "k-sidebar-glide";
      glide.setAttribute("aria-hidden", "true");
      list.insertBefore(glide, list.firstChild);
    }
    return glide;
  }

  function moveGlideTo(list, row) {
    const glide = ensureGlideEl(list);
    if (!glide || !row || !list.contains(row)) return;
    const listRect = list.getBoundingClientRect();
    const rowRect = row.getBoundingClientRect();
    const y = Math.round(rowRect.top - listRect.top + list.scrollTop);
    const h = Math.round(rowRect.height);
    glide.style.transform = `translate3d(0, ${y}px, 0)`;
    glide.style.height = `${h}px`;
    glide.style.opacity = "1";
  }

  function hideGlide(list) {
    if (!list) return;
    const glide = list.querySelector(":scope > .k-sidebar-glide");
    if (glide) glide.style.opacity = "0";
  }

  /* ---------- #8 Hover Card Portal ---------- */
  function hideHoverCard() {
    if (hoverTimer) {
      global.clearTimeout(hoverTimer);
      hoverTimer = null;
    }
    hoverRunId = null;
    const card = global.document ? global.document.getElementById("runHoverCard") : null;
    if (card) card.hidden = true;
  }

  function showHoverCardFor(row, runId) {
    if (renamingActive || typeof getRunInfo !== "function") return;
    const info = getRunInfo(runId);
    const card = global.document.getElementById("runHoverCard");
    if (!info || !card || !global.document.contains(row)) return;

    const pills = [
      info.messages ? `<span>${esc(info.messages)}</span>` : "",
      info.tools ? `<span>${esc(info.tools)}</span>` : "",
      info.bookmarks ? `<span class="is-bm">${esc(info.bookmarks)}</span>` : "",
    ].filter(Boolean).join("");

    card.innerHTML = `
      <div class="rhc-head">
        <div class="rhc-title">${esc(info.title)}</div>
        ${info.pinned ? `<span class="rhc-pin">★</span>` : ""}
      </div>
      <div class="rhc-id mono">${esc(info.id)}</div>
      ${info.meta ? `<div class="rhc-meta">${esc(info.meta)}</div>` : ""}
      ${pills ? `<div class="rhc-pills">${pills}</div>` : ""}
      ${info.note ? `<div class="rhc-note">${esc(info.note)}</div>` : ""}
    `;
    card.hidden = false;

    const r = row.getBoundingClientRect();
    const cw = card.offsetWidth || 276;
    const ch = card.offsetHeight || 120;
    const left = Math.min(global.innerWidth - cw - 10, Math.max(8, r.right + 10));
    const top = Math.min(global.innerHeight - ch - 10, Math.max(8, r.top - 4));
    card.style.left = `${left}px`;
    card.style.top = `${top}px`;
  }

  /* ---------- #7 Inline Rename ---------- */
  function startRename(runId, currentLabel, onCommit, onCancel) {
    hideHoverCard();
    const list = global.document.getElementById("queueList");
    if (!list) return false;
    const safeId = global.CSS && CSS.escape ? CSS.escape(runId) : runId;
    const row = list.querySelector(`.queue-item[data-run-id="${safeId}"]`);
    if (!row) return false;
    const titleEl = row.querySelector(".qi-title");
    if (!titleEl) return false;

    renamingActive = true;
    const origText = titleEl.textContent || "";
    const input = global.document.createElement("input");
    input.type = "text";
    input.className = "qi-rename-input";
    input.value = currentLabel || origText;
    input.spellcheck = false;
    input.setAttribute("aria-label", "重命名轨迹");
    titleEl.replaceWith(input);

    let finished = false;
    const finish = (commit) => {
      if (finished) return;
      finished = true;
      renamingActive = false;
      const val = input.value.trim();
      if (commit && typeof onCommit === "function") onCommit(val);
      else if (typeof onCancel === "function") onCancel();
    };

    input.addEventListener("click", (e) => e.stopPropagation());
    input.addEventListener("dblclick", (e) => e.stopPropagation());
    input.addEventListener("mousedown", (e) => e.stopPropagation());
    input.addEventListener("keydown", (e) => {
      e.stopPropagation();
      if (e.key === "Enter") { e.preventDefault(); finish(true); }
      else if (e.key === "Escape") { e.preventDefault(); finish(false); }
    });
    input.addEventListener("blur", () => finish(true));

    global.requestAnimationFrame(() => {
      input.focus();
      input.select();
    });
    return true;
  }

  function install(opts) {
    if (opts && typeof opts.getRunInfo === "function") getRunInfo = opts.getRunInfo;
    if (installed) return;
    installed = true;

    global.document.addEventListener("pointermove", (e) => {
      const list = global.document.getElementById("queueList");
      if (!list || !list.contains(e.target)) return;
      const row = e.target.closest(".queue-item, .q-tree-group-h");
      if (!row || !list.contains(row)) return;
      moveGlideTo(list, row);

      if (row.classList.contains("queue-item") && !renamingActive) {
        const rid = row.dataset.runId || null;
        if (rid && rid !== hoverRunId) {
          hideHoverCard();
          hoverRunId = rid;
          hoverTimer = global.setTimeout(() => showHoverCardFor(row, rid), HOVER_DELAY_MS);
        }
      } else {
        hideHoverCard();
      }
    }, { passive: true });

    global.document.addEventListener("pointerout", (e) => {
      const list = global.document.getElementById("queueList");
      if (!list) return;
      if (list.contains(e.target) && (!e.relatedTarget || !list.contains(e.relatedTarget))) {
        hideGlide(list);
        hideHoverCard();
      }
    }, { passive: true });

    global.document.addEventListener("scroll", (e) => {
      if (e.target && e.target.id === "queueList") hideHoverCard();
    }, { passive: true, capture: true });

    global.document.addEventListener("mousedown", () => hideHoverCard(), { passive: true });
    global.document.addEventListener("contextmenu", () => hideHoverCard(), { passive: true });
    global.document.addEventListener("keydown", (e) => { if (e.key === "Escape") hideHoverCard(); }, { passive: true });
    global.addEventListener("blur", () => hideHoverCard(), { passive: true });
    global.addEventListener("resize", () => hideHoverCard(), { passive: true });
  }

  NS.sidebar = {
    install,
    ensureGlideEl,
    hideHoverCard,
    startRename,
    pulseElement,
  };
})(window);
