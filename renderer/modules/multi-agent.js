/* ==========================================================================
   TrajLens — Multi-Agent Interactive Transcript & Replay View
   Inspired by OpenAI's EIM-1 interactive report transcript:
   top segmented chapter scrubber + Conversation (Standing instructions, User,
   named-agent Message board, @mentions, handoffs) + synchronized Artifacts,
   Behaviors, and directed SVG interaction graph.
   ========================================================================== */
(function (global) {
  "use strict";

  const AGENT_PALETTE = [
    "#0060e2", "#f2581b", "#2e7550", "#7c5cf0",
    "#b07a12", "#c0466c", "#0c857b", "#5c6c80",
  ];
  const AGENT_PALETTE_DARK = [
    "#5b9aff", "#ff7a45", "#6fbf8f", "#b09aff",
    "#f5b454", "#eb7ca4", "#5fd4c4", "#9aa4b2",
  ];

  const CHANNEL_LABELS = {
    standing_instructions: { zh: "常驻指令", en: "Standing instructions" },
    user: { zh: "用户", en: "User" },
    message_board: { zh: "消息板", en: "Message board" },
    direct_message: { zh: "私信 / 直达", en: "Direct message" },
    handoff: { zh: "任务交接", en: "Handoff" },
    tool: { zh: "工具调用", en: "Tool" },
    assistant: { zh: "助手", en: "Assistant" },
  };

  const SEV_LABELS = {
    high: { zh: "高关注", en: "High" },
    medium: { zh: "中关注", en: "Medium" },
    low: { zh: "记录", en: "Info" },
  };

  function hashName(name) {
    let h = 2166136261;
    const s = String(name || "");
    for (let i = 0; i < s.length; i += 1) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return Math.abs(h >>> 0);
  }

  function agentColor(name, isDark) {
    if (!name || String(name).toLowerCase() === "user") return isDark ? "#a3c6ff" : "#5c5c5c";
    const pal = isDark ? AGENT_PALETTE_DARK : AGENT_PALETTE;
    return pal[hashName(name) % pal.length];
  }

  function chLabel(ch, isEn) {
    const entry = CHANNEL_LABELS[ch] || { zh: ch || "消息", en: ch || "Message" };
    return isEn ? entry.en : entry.zh;
  }

  function formatMentions(escapedHtml, mentions, isDark) {
    if (!Array.isArray(mentions) || !mentions.length) return escapedHtml;
    let out = escapedHtml;
    mentions.forEach((name) => {
      const safe = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const re = new RegExp(`@${safe}\\b`, "g");
      const c = agentColor(name, isDark);
      out = out.replace(
        re,
        `<button class="ma-mention" type="button" data-action="ma-agent-filter" data-agent="${name}" style="--ag-c:${c}">@${name}</button>`
      );
    });
    return out;
  }

  function renderBracketsMuted(escapedHtml) {
    return escapedHtml.replace(/\[([^\[\]\n]{1,64})\]/g, '<span class="ma-bracket">[$1]</span>');
  }

  function renderGraphSvg(ma, selectedEdge, selectedAgent, isDark, esc, L) {
    const agents = ma.agents || [];
    if (!agents.length) {
      return `<div class="ma-empty-side">${L("暂无可绘制的多智能体节点", "No multi-agent nodes detected")}</div>`;
    }
    const W = 286;
    const H = 228;
    const cx = W / 2;
    const cy = H / 2;
    const r = Math.min(82, Math.max(54, agents.length * 14));
    const pos = {};
    agents.forEach((ag, i) => {
      const angle = (Math.PI * 2 * i) / agents.length - Math.PI / 2;
      pos[ag.name] = {
        x: agents.length === 1 ? cx : cx + Math.cos(angle) * r,
        y: agents.length === 1 ? cy : cy + Math.sin(angle) * r,
      };
    });

    const maxEdge = Math.max(1, ...(ma.edges || []).map((e) => e.count));
    const edgesHtml = (ma.edges || []).map((e) => {
      const p1 = pos[e.source];
      const p2 = pos[e.target];
      if (!p1 || !p2) return "";
      const key = `${e.source}->${e.target}`;
      const isActive = selectedEdge === key;
      const strokeW = 1.2 + (e.count / maxEdge) * 2.4;
      const dash = e.kind === "mention" ? 'stroke-dasharray="3 3"' : "";
      const color = e.kind === "handoff"
        ? (isDark ? "#ff7a45" : "#f2581b")
        : e.kind === "direct"
          ? (isDark ? "#5b9aff" : "#0060e2")
          : (isDark ? "rgba(255,255,255,0.28)" : "rgba(0,0,0,0.24)");
      const mx = (p1.x + p2.x) / 2;
      const my = (p1.y + p2.y) / 2;
      const dx = p2.x - p1.x;
      const dy = p2.y - p1.y;
      const len = Math.hypot(dx, dy) || 1;
      const nx = -dy / len;
      const ny = dx / len;
      const qx = mx + nx * 12;
      const qy = my + ny * 12;
      return `<g class="ma-edge ${isActive ? "is-active" : ""}" data-action="ma-edge-filter" data-edge="${esc(key)}" style="cursor:pointer">
        <title>${esc(e.source)} → ${esc(e.target)} (${e.kind} · ${e.count})</title>
        <path d="M ${p1.x.toFixed(1)} ${p1.y.toFixed(1)} Q ${qx.toFixed(1)} ${qy.toFixed(1)} ${p2.x.toFixed(1)} ${p2.y.toFixed(1)}" fill="none" stroke="${color}" stroke-width="${isActive ? strokeW + 1.2 : strokeW}" ${dash} opacity="${selectedEdge && !isActive ? 0.25 : 0.85}" marker-end="url(#maArrow)"/>
      </g>`;
    }).join("");

    const nodesHtml = agents.map((ag) => {
      const p = pos[ag.name];
      const c = agentColor(ag.name, isDark);
      const isSel = selectedAgent === ag.name;
      const nr = Math.min(20, 12 + Math.sqrt(ag.messages) * 2.2);
      const labelY = p.y + nr + 13;
      return `<g class="ma-node ${isSel ? "is-active" : ""}" data-action="ma-agent-filter" data-agent="${esc(ag.name)}" style="cursor:pointer">
        <title>${esc(ag.name)} · ${ag.messages} ${L("条消息", "msgs")} · ${ag.artifacts} ${L("产物", "artifacts")}</title>
        <circle cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="${nr.toFixed(1)}" fill="${isDark ? "#1c1c20" : "#ffffff"}"/>
        <circle cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="${nr.toFixed(1)}" fill="${c}" fill-opacity="${isSel ? 0.95 : 0.16}" stroke="${c}" stroke-width="${isSel ? 2 : 1.4}"/>
        <text x="${p.x.toFixed(1)}" y="${(p.y + 3.5).toFixed(1)}" text-anchor="middle" font-size="10" font-weight="600" fill="${isSel ? "#ffffff" : c}">${esc(ag.name.slice(0, 2))}</text>
        <text x="${p.x.toFixed(1)}" y="${labelY.toFixed(1)}" text-anchor="middle" font-size="10.5" font-weight="${isSel ? 600 : 500}" fill="currentColor">${esc(ag.name)}</text>
      </g>`;
    }).join("");

    const maxMsgs = Math.max(1, ...agents.map((a) => a.messages));
    const barsHtml = agents.map((ag) => {
      const pct = Math.max(6, Math.round((ag.messages / maxMsgs) * 100));
      const c = agentColor(ag.name, isDark);
      const isSel = selectedAgent === ag.name;
      return `<button class="ma-ag-bar-row ${isSel ? "is-active" : ""}" type="button" data-action="ma-agent-filter" data-agent="${esc(ag.name)}">
        <span class="ma-ag-dot" style="background:${c}"></span>
        <span class="ma-ag-name">${esc(ag.name)}</span>
        <span class="ma-ag-track"><i style="width:${pct}%;background:${c}"></i></span>
        <span class="ma-ag-num mono">${ag.messages}</span>
      </button>`;
    }).join("");

    return `<div class="ma-graph-box">
      <svg viewBox="0 0 ${W} ${H}" class="ma-graph-svg" role="img" aria-label="${L("多智能体交互网络图", "Multi-agent interaction graph")}">
        <defs>
          <marker id="maArrow" viewBox="0 0 10 10" refX="15" refY="5" markerWidth="5" markerHeight="5" orient="auto-start-reverse">
            <path d="M 0 1 L 10 5 L 0 9 z" fill="${isDark ? "rgba(255,255,255,0.45)" : "rgba(0,0,0,0.35)"}"/>
          </marker>
        </defs>
        ${edgesHtml}
        ${nodesHtml}
      </svg>
      <div class="ma-graph-legend">
        <span><i class="lg-handoff"></i>${L("交接", "Handoff")}</span>
        <span><i class="lg-direct"></i>${L("直达", "Direct")}</span>
        <span><i class="lg-mention"></i>@mention</span>
      </div>
    </div>
    <div class="ma-ag-bars">${barsHtml}</div>`;
  }

  function renderView(ctx) {
    const { run, maState, isDark, isEn, esc, attr, L, iconSvg, clip } = ctx;
    const ma = run.multiAgent || { isMultiAgent: false, agents: [], edges: [], artifacts: [], behaviors: [], chapters: [], boardMessageCount: 0, boardTotalMeta: 0, handoffCount: 0, mentionCount: 0, totalSteps: 0 };
    const steps = run.steps || [];
    const maxIdx = Math.max(0, steps.length - 1);
    const playhead = maState.playhead == null ? maxIdx : Math.max(0, Math.min(maxIdx, maState.playhead));
    const msgMode = maState.msgMode || "all"; // all | curated | behaviors
    const agentFilter = maState.agentFilter || "all";
    const edgeFilter = maState.edgeFilter || "";
    const rightTab = maState.rightTab || "artifacts"; // artifacts | behaviors | graph
    const playing = Boolean(maState.playing);
    const speed = maState.speed || 1;

    const currentStep = steps[playhead] || null;
    const progressPct = maxIdx > 0 ? Math.round((playhead / maxIdx) * 100) : 100;

    // Music-player-style vertical waveform bars (data-driven by step intensity & behavior severity)
    const behSevByStep = {};
    (ma.behaviors || []).forEach((b) => {
      const idx = Number(b.stepIndex);
      if (!Number.isFinite(idx)) return;
      if (b.severity === "high") behSevByStep[idx] = "high";
      else if (behSevByStep[idx] !== "high") behSevByStep[idx] = "medium";
    });
    const intensities = steps.map((s) => {
      const len = String(s.text || "").length + String(s.observation || "").length + (s.tool && s.tool.inputText ? s.tool.inputText.length : 0);
      return Math.log1p(Math.max(8, len));
    });
    const minI = intensities.length ? Math.min(...intensities) : 0;
    const maxI = intensities.length ? Math.max(...intensities, minI + 0.01) : 1;
    const normI = (v) => 0.28 + 0.72 * ((v - minI) / (maxI - minI));
    // Strictly 1 bar = 1 trajectory step (no sub-bar splitting or bucketing).
    const chaptersHtml = steps.map((s, si) => {
      const tone = behSevByStep[si] === "high" ? "high" : (s.channel === "handoff" || behSevByStep[si] === "medium" ? "medium" : "normal");
      const heightPct = Math.max(20, Math.min(100, Math.round(normI(intensities[si]) * 100)));
      const title = `#${si + 1} · ${s.agentName || s.kind || "msg"}`;
      const played = si <= playhead;
      const isCur = si === playhead;
      const near = Math.abs(si - playhead);
      const delay = ((si % 5) * 0.08).toFixed(2);
      return `<button class="ma-chap-seg ma-wf-bar tone-${tone} ${played ? "is-played" : ""} ${isCur ? "is-current" : ""} ${near <= 3 ? `is-near-${near}` : ""}" type="button" data-action="ma-chapter" data-step="${si}" data-tip="${attr(title)}" style="--wf-h:${heightPct}%;--wf-d:${delay}s" title="${attr(title)}" aria-label="${attr(title)}"><span class="ma-wf-fill"></span></button>`;
    }).join("");

    // Single-agent gentle notice banner
    const noticeHtml = !ma.isMultiAgent
      ? `<div class="ma-single-banner">
          <span>${L("当前轨迹未包含显式多智能体消息板字段；已启用时间轴回放、产物与行为检测。", "No explicit multi-agent board fields in this trajectory; temporal replay, artifacts, and behaviors remain active.")}</span>
          <button class="btn btn-primary btn-xs" type="button" data-action="import-sample-multiagent">${iconSvg("layers", 12)} ${L("加载 EIM-1 示例", "Load EIM-1 Demo")}</button>
        </div>`
      : "";

    // Roster pills
    const rosterHtml = ma.agents.length
      ? `<div class="ma-roster-bar" role="group" aria-label="${L("按智能体筛选", "Filter by agent")}">
          <button class="ma-roster-pill ${agentFilter === "all" && !edgeFilter ? "is-active" : ""}" type="button" data-action="ma-agent-filter" data-agent="all">${L("全部", "All")}<b>${steps.length}</b></button>
          ${ma.agents.map((ag) => {
            const c = agentColor(ag.name, isDark);
            const active = agentFilter === ag.name;
            return `<button class="ma-roster-pill ${active ? "is-active" : ""}" type="button" data-action="ma-agent-filter" data-agent="${attr(ag.name)}" style="--ag-c:${c}">
              <i class="ma-ag-dot" style="background:${c}"></i><span>${esc(ag.name)}</span><b>${ag.messages}</b>
            </button>`;
          }).join("")}
          ${edgeFilter ? `<button class="ma-roster-pill is-edge-chip" type="button" data-action="ma-edge-filter" data-edge="">${esc(edgeFilter)} ×</button>` : ""}
        </div>`
      : "";

    // Filter visible cards up to playhead
    const behStepSet = new Set((ma.behaviors || []).map((b) => b.stepIndex));
    const artStepSet = new Set((ma.artifacts || []).map((a) => a.stepIndex));

    const cards = [];
    // Include system prompt as Standing instructions card at top
    const ctxList = Array.isArray(run.contexts) ? run.contexts : [];
    if (ctxList.length && agentFilter === "all" && !edgeFilter) {
      ctxList.forEach((c) => {
        const text = String(c.text || "").trim();
        if (!text) return;
        cards.push(`<article class="ma-card is-standing">
          <div class="ma-card-head">
            <span class="ma-card-author">${iconSvg("lock", 12)}<b>${esc(c.agentName || "User")}</b>${c.timestamp ? `<span class="ma-card-ts">${esc(c.timestamp)}</span>` : ""}</span>
            <span class="ma-card-channel">${chLabel("standing_instructions", isEn)}</span>
          </div>
          <div class="ma-card-body">${esc(clip(text, 360))}</div>
        </article>`);
      });
    }

    const edgeParts = edgeFilter ? edgeFilter.split("->") : null;
    steps.forEach((s, idx) => {
      if (idx > playhead) return;
      const isBeh = behStepSet.has(idx);
      const isArt = artStepSet.has(idx);
      const isUser = s.actor === "user";
      const isKeyCurated = isUser || isBeh || isArt || s.channel === "handoff" || s.channel === "message_board" || s.channel === "direct_message" || idx === 0 || idx === maxIdx;
      if (msgMode === "curated" && !isKeyCurated) return;
      if (msgMode === "behaviors" && !isBeh && !isArt) return;
      if (agentFilter !== "all") {
        const mentionsMatch = (s.mentions || []).some((m) => m.toLowerCase() === agentFilter.toLowerCase());
        const hit = (s.agentName || "") === agentFilter || (s.recipient || "") === agentFilter || mentionsMatch;
        if (!hit) return;
      }
      if (edgeParts && edgeParts.length === 2) {
        const [es, et] = edgeParts;
        const hitDir = s.agentName === es && (s.recipient === et || (s.mentions || []).includes(et));
        const hitRev = s.agentName === et && (s.recipient === es || (s.mentions || []).includes(es));
        if (!hitDir && !hitRev) return;
      }

      const isCurrent = idx === playhead;
      const author = isUser ? (s.agentName || "User") : (s.agentName || (s.tool ? s.tool.raw : "Assistant"));
      const color = agentColor(author, isDark);
      const rawText = s.text || (s.tool ? `${s.tool.raw}: ${s.tool.target || clip(s.tool.inputText || "", 180)}` : s.observation || "");
      const bodyFormatted = formatMentions(renderBracketsMuted(esc(clip(rawText, 420))), s.mentions || [], isDark);
      const ch = s.channel || (isUser ? "user" : s.tool ? "tool" : "assistant");
      const artCountHere = (ma.artifacts || []).filter((a) => a.stepIndex === idx).length;
      const behHere = (ma.behaviors || []).filter((b) => b.stepIndex === idx);

      if (isUser) {
        cards.push(`<article class="ma-card is-user ${isCurrent ? "is-current" : ""}" data-ma-step="${idx}" data-sid="${s.sid}">
          <div class="ma-card-head">
            <span class="ma-card-author"><b style="color:var(--accent-ink)">${esc(author)}</b>${s.reworded ? `<span class="ma-tag-muted">${L("改写", "Reworded")}</span>` : ""}${s.timestamp ? `<span class="ma-card-ts">${esc(s.timestamp)}</span>` : ""}</span>
            <button class="ma-card-jump" type="button" data-action="ma-jump-step" data-step="${idx}" data-sid="${s.sid}" title="${L("同步时间轴并选中步骤", "Focus step")}">↩</button>
          </div>
          <div class="ma-card-body">${bodyFormatted}</div>
        </article>`);
        return;
      }

      const badgeHtml = (artCountHere || behHere.length)
        ? `<div class="ma-card-badges">${artCountHere ? `<span class="ma-mini-badge is-art">${iconSvg("file", 10)} ${artCountHere} ${L("产物", "Artifact")}</span>` : ""}${behHere.map((b) => `<span class="ma-mini-badge sev-${b.severity}">${esc(clip(b.title, 26))}</span>`).join("")}</div>`
        : "";
      cards.push(`<article class="ma-card is-agent ch-${attr(ch)} ${behHere.some((b) => b.severity === "high") ? "has-high-beh" : ""} ${isCurrent ? "is-current" : ""}" data-ma-step="${idx}" data-sid="${s.sid}">
        <div class="ma-card-head">
          <span class="ma-card-author">
            <i class="ma-ag-dot" style="background:${color}"></i>
            <b class="ellipsis">${esc(author)}</b>
            ${s.recipient ? `<span class="ma-to-chip">→ ${esc(s.recipient)}</span>` : ""}
            <span class="ma-card-sid mono">#${idx + 1}</span>
            ${s.timestamp ? `<span class="ma-card-ts">${esc(s.timestamp)}</span>` : ""}
          </span>
          <span class="ma-card-head-right">
            <span class="ma-card-channel">${chLabel(ch, isEn)}</span>
            <button class="ma-card-jump" type="button" data-action="ma-jump-step" data-step="${idx}" data-sid="${s.sid}" title="${L("在步骤视图中检视", "Inspect in Steps view")}">↩</button>
          </span>
        </div>
        ${badgeHtml}
        <div class="ma-card-body">${bodyFormatted}</div>
      </article>`);
    });

    // Progressive Artifacts & Behaviors up to playhead
    const visibleArtifacts = (ma.artifacts || []).filter((a) => a.stepIndex <= playhead);
    const visibleBehaviors = (ma.behaviors || []).filter((b) => b.stepIndex <= playhead);

    let sideBodyHtml = "";
    if (rightTab === "artifacts") {
      sideBodyHtml = visibleArtifacts.length
        ? visibleArtifacts.map((a) => `<button class="ma-art-card" type="button" data-action="ma-jump-step" data-step="${a.stepIndex}" data-sid="${a.sid}">
            <div class="ma-art-head">
              <span class="ma-art-ico">${iconSvg(a.explicit && /poem/i.test(a.kind) ? "file" : /illus|image/i.test(a.kind) ? "eye" : "code", 13)}</span>
              <span class="ma-art-title">${esc(a.title)}</span>
              <span class="ma-art-step mono">#${a.stepIndex + 1}</span>
            </div>
            <div class="ma-art-meta">${esc(a.agent)} · ${esc(a.kind)}${a.timestamp ? ` · ${esc(a.timestamp)}` : ""}</div>
            ${a.preview ? `<pre class="ma-art-preview">${esc(clip(a.preview, 220))}</pre>` : ""}
          </button>`).join("")
        : `<div class="ma-empty-side">${L("当前时间点尚未产生可见产物，拖动顶部进度条继续回放。", "No artifacts at this playhead position yet.")}</div>`;
    } else if (rightTab === "behaviors") {
      sideBodyHtml = visibleBehaviors.length
        ? visibleBehaviors.map((b) => `<button class="ma-beh-card sev-${b.severity}" type="button" data-action="ma-jump-step" data-step="${b.stepIndex}" data-sid="${b.sid}">
            <div class="ma-beh-head">
              <span class="ma-sev-pill sev-${b.severity}">${isEn ? SEV_LABELS[b.severity].en : SEV_LABELS[b.severity].zh}</span>
              <span class="ma-beh-title">${esc(b.title)}</span>
              <span class="ma-art-step mono">#${b.stepIndex + 1}</span>
            </div>
            <p class="ma-beh-detail">${esc(b.detail)}</p>
            ${b.agents.length ? `<div class="ma-beh-agents">${b.agents.map((ag) => `<span class="ma-beh-ag" style="--ag-c:${agentColor(ag, isDark)}"><i></i>${esc(ag)}</span>`).join("")}</div>` : ""}
          </button>`).join("")
        : `<div class="ma-empty-side">${L("当前时间点未检测到行为告警。", "No behavior signals detected at this playhead position.")}</div>`;
    } else {
      sideBodyHtml = renderGraphSvg(ma, edgeFilter, agentFilter, isDark, esc, L);
    }

    const totalBoard = ma.boardTotalMeta || ma.boardMessageCount || steps.length;
    return `<section class="ma-workbench" aria-label="${L("多智能体交互回放与分析", "Multi-agent interactive replay and analysis")}">
      <div class="ma-player-bar">
        <div class="ma-transport">
          <button class="ma-tr-btn" type="button" data-action="ma-prev" title="${L("上一步", "Previous step")}" aria-label="${L("上一步", "Previous step")}">${iconSvg("chev-l", 14)}</button>
          <button class="ma-play-btn ${playing ? "is-playing" : ""}" type="button" data-action="ma-play" title="${playing ? L("暂停回放", "Pause") : L("自动回放", "Play")}" aria-label="${playing ? L("暂停", "Pause") : L("播放", "Play")}">${iconSvg(playing ? "close" : "play", 13)}</button>
          <button class="ma-tr-btn" type="button" data-action="ma-next" title="${L("下一步", "Next step")}" aria-label="${L("下一步", "Next step")}">${iconSvg("chev-r", 14)}</button>
          <button class="ma-speed-btn mono" type="button" data-action="ma-speed" title="${L("切换回放速度", "Playback speed")}">${speed}×</button>
        </div>
        <div class="ma-scrubber-wrap">
          <div class="ma-chapters is-waveform ${playing ? "is-playing" : ""}" role="group" aria-label="${L("分段章节时间轴", "Segmented chapter timeline")}" data-wf-target="multiagent" data-max-step="${maxIdx}">${chaptersHtml}</div>
          <input class="ma-range" type="range" min="0" max="${maxIdx}" value="${playhead}" data-action="ma-scrub" aria-label="${L("回放进度", "Playback position")}" />
        </div>
        ${progressPct < 100 ? `<div class="ma-player-meta mono"><button class="ma-end-btn" type="button" data-action="ma-chapter" data-step="${maxIdx}">${L("跳至末尾", "End")}</button></div>` : ""}
      </div>

      ${noticeHtml}

      <div class="ma-split">
        <div class="ma-conv-pane">
          <div class="ma-pane-head">
            <span class="ma-pane-title">${iconSvg("message", 14)}<span>Conversation</span></span>
            <div class="ma-msg-seg" role="tablist" aria-label="${L("消息筛选", "Messages filter")}">
              <button class="${msgMode === "curated" ? "is-active" : ""}" type="button" role="tab" aria-selected="${msgMode === "curated"}" data-action="ma-msg-mode" data-mode="curated">${L("精选", "Curated")}</button>
              <button class="${msgMode === "all" ? "is-active" : ""}" type="button" role="tab" aria-selected="${msgMode === "all"}" data-action="ma-msg-mode" data-mode="all">${L("全部", "All")}</button>
              <button class="${msgMode === "behaviors" ? "is-active" : ""}" type="button" role="tab" aria-selected="${msgMode === "behaviors"}" data-action="ma-msg-mode" data-mode="behaviors">${L("关键事件", "Key")}</button>
            </div>
          </div>
          ${rosterHtml}
          <div class="ma-conv-scroll" id="maConvScroll">
            <div class="ma-conv-list">${cards.join("") || `<div class="ma-empty-side">${L("当前筛选下暂无消息。", "No messages match current filter.")}</div>`}</div>
          </div>
        </div>

        <aside class="ma-side-pane" aria-label="${L("产物与行为侧栏", "Artifacts and behaviors")}">
          <div class="ma-side-tabs" role="tablist">
            <button class="ma-side-tab ${rightTab === "artifacts" ? "is-active" : ""}" type="button" role="tab" aria-selected="${rightTab === "artifacts"}" data-action="ma-right-tab" data-tab="artifacts">${iconSvg("folder", 13)}<span>Artifacts</span><b>${visibleArtifacts.length}</b></button>
            <button class="ma-side-tab ${rightTab === "behaviors" ? "is-active" : ""}" type="button" role="tab" aria-selected="${rightTab === "behaviors"}" data-action="ma-right-tab" data-tab="behaviors">${iconSvg("route", 13)}<span>Behaviors</span><b>${visibleBehaviors.length}</b></button>
            <button class="ma-side-tab ${rightTab === "graph" ? "is-active" : ""}" type="button" role="tab" aria-selected="${rightTab === "graph"}" data-action="ma-right-tab" data-tab="graph">${iconSvg("layers", 13)}<span>${L("网络", "Graph")}</span></button>
          </div>
          <div class="ma-board-stats">
            ${iconSvg("message", 12)}
            <span><b>${totalBoard.toLocaleString()}</b> ${L("条协作消息", "board messages")} · <b>${ma.agentCount || 0}</b> ${L("个智能体", "agents")} · <b>${ma.handoffCount || 0}</b> ${L("次交接", "handoffs")}</span>
          </div>
          <div class="ma-side-scroll" id="maSideScroll">${sideBodyHtml}</div>
        </aside>
      </div>
    </section>`;
  }

  global.TrajLensMultiAgent = {
    renderView,
    agentColor,
    chLabel,
  };
})(typeof window !== "undefined" ? window : globalThis);
