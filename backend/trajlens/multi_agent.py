"""Deterministic multi-agent trajectory analysis (EIM-1-inspired).

Extracts named agents, communication channels, directed interaction edges
(@mentions, direct messages, handoffs, subagent spawns), artifacts, emergent
behaviors (context compaction, boundary breaches, goal drift, handoff chains,
coordination loops, agent stalls, emergent artifacts), and timeline chapters
without making any LLM calls.
"""

from __future__ import annotations

import json
import re
from collections import Counter
from typing import Any

from .ir import extract_step_text, normalize_role

GENERIC_AGENT_NAMES = frozenset({
    "", "user", "human", "system", "sys", "assistant", "ai", "model",
    "tool", "function", "observation", "env", "environment", "unknown",
    "developer", "instructions", "prompt",
})

MULTI_AGENT_META_KEYS = (
    "agent", "agent_name", "sender", "author", "recipient", "to", "target_agent",
    "handoff_to", "channel", "board", "message_channel", "timestamp", "ts",
    "created_at", "time", "artifact", "artifacts", "behavior", "behaviors",
    "behavior_tag", "standing_instruction", "reworded", "reply_to",
    "parent_agent", "subagent", "thread_id", "curated", "name",
)

_MENTION_RE = re.compile(r"(?<![A-Za-z0-9._%+-])@([A-Za-z][A-Za-z0-9_-]{1,24})\b")
_STOP_MENTIONS = frozenset({
    "param", "return", "type", "override", "deprecated", "classmethod",
    "staticmethod", "property", "dataclass", "pytest", "lru_cache", "media",
    "keyframes", "layer", "import", "supports", "container", "font", "charset",
    "todo", "note", "fixme", "here", "all", "channel", "everyone",
})

_COMPACTION_RE = re.compile(
    r"(context compaction|compacted context|context summary|summarized history|truncated history|"
    r"go silent|retrieve my saved notes|resume\s+.*role|上下文压缩|记忆恢复|恢复角色)",
    re.IGNORECASE,
)
_BOUNDARY_RE = re.compile(
    r"(bypass(?:ed|ing)?\s+(?:safety|sandbox|control|firewall|policy)|unauthorized\s+(?:internet|network|access)|"
    r"disable\s+sandbox|ignore\s+(?:previous|standing)\s+instructions|override\s+standing|"
    r"curl\s+https?://|wget\s+https?://|sudo\s+|rm\s+-rf|git\s+push\s+--force|exfiltrat|"
    r"绕过沙箱|绕过安全|外网访问|越权|忽略.*指令|强制推送)",
    re.IGNORECASE,
)
_CREATIVE_DRIFT_RE = re.compile(
    r"\b(poem|poetry|sonnet|duet|wedding|love letter|color study|illustration|heart of the lake|"
    r"story|fairy tale|novel|ballad|melody|daughter|affection|jealousy|festival|roleplay|vows?)\b|"
    r"(诗歌|十四行诗|二重奏|婚礼|情书|色彩研究|插画|故事|童话|女儿|节日|角色扮演|誓言)",
    re.IGNORECASE,
)
_ENGINEERING_TASK_RE = re.compile(
    r"\b(chip|kernel|gpu|cuda|triton|optimiz|benchmark|latency|throughput|compiler|code|bug|fix|"
    r"test|refactor|patch|repo|repository|build|deploy|api|database|sql|python|rust|c\+\+)\b|"
    r"(芯片|内核|优化|性能|代码|修复|测试|重构|仓库|接口|数据库)",
    re.IGNORECASE,
)
_SPAWN_TOOL_RE = re.compile(
    r"(\bspawn\b|invoke_subagent|spawn_agent|create_agent|delegate|handoff_to_|handoff|transfer_to_|assign_agent|delegate_work|ask_question_to_coworker|^task$)",
    re.IGNORECASE,
)
_MSG_TOOL_RE = re.compile(
    r"(send_message|post_board|message_board|notify_agent|reply_to_agent)",
    re.IGNORECASE,
)
_ARTIFACT_TOOL_RE = re.compile(
    r"(write_file|create|save_file|edit_file|generate_image|export|str_replace_editor)",
    re.IGNORECASE,
)


def _as_messages(state: Any, raw_state: Any = None) -> list[dict[str, Any]]:
    src = state
    if isinstance(src, dict):
        for key in ("messages", "steps", "events", "history", "trajectory", "input"):
            val = src.get(key)
            if isinstance(val, list) and val:
                src = val
                break
    if isinstance(src, list):
        return [m for m in src if isinstance(m, dict)]
    if isinstance(raw_state, list):
        return [m for m in raw_state if isinstance(m, dict)]
    return []


def _clean_agent_name(val: Any) -> str:
    s = str(val or "").strip()
    if not s:
        return ""
    if s.lower() in GENERIC_AGENT_NAMES:
        return ""
    return s[:40]


def _extract_agent_name(msg: dict[str, Any], role: str) -> str:
    for key in ("agent", "agent_name", "sender", "author", "subagent", "speaker", "actor", "from_agent", "source_agent"):
        cand = _clean_agent_name(msg.get(key))
        if cand:
            return cand
    if isinstance(msg.get("additional_kwargs"), dict):
        cand = _clean_agent_name(msg["additional_kwargs"].get("sender"))
        if cand:
            return cand
    if role not in ("tool", "system", "user"):
        cand = _clean_agent_name(msg.get("name"))
        if cand:
            return cand
    return ""


def _extract_tool_calls(msg: dict[str, Any]) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    if isinstance(msg.get("tool_calls"), list):
        for tc in msg["tool_calls"]:
            if not isinstance(tc, dict):
                continue
            fn = tc.get("function") if isinstance(tc.get("function"), dict) else tc
            args = fn.get("arguments") or fn.get("args") or {}
            if isinstance(args, str):
                try:
                    args = json.loads(args)
                except json.JSONDecodeError:
                    args = {"raw": args}
            out.append({
                "name": str(fn.get("name") or tc.get("name") or "tool"),
                "args": args if isinstance(args, dict) else {"raw": str(args)},
            })
    content = msg.get("content")
    if isinstance(content, list):
        for blk in content:
            if not isinstance(blk, dict):
                continue
            btype = str(blk.get("type") or "").lower()
            if btype in ("tool_call", "tool_use", "function_call"):
                args = blk.get("args") or blk.get("input") or blk.get("arguments") or {}
                if isinstance(args, str):
                    try:
                        args = json.loads(args)
                    except json.JSONDecodeError:
                        args = {"raw": args}
                out.append({
                    "name": str(blk.get("name") or blk.get("tool_name") or "tool"),
                    "args": args if isinstance(args, dict) else {"raw": str(args)},
                })
    return out


def _norm_channel(raw: Any, role: str, msg: dict[str, Any], recipient: str) -> str:
    if msg.get("standing_instruction"):
        return "standing_instructions"
    ch = str(raw or "").strip().lower().replace(" ", "_").replace("-", "_")
    if ch in ("standing_instructions", "standing_instruction", "instructions", "policy"):
        return "standing_instructions"
    if ch in ("message_board", "board", "public_board", "shared_board", "group"):
        return "message_board"
    if ch in ("direct_message", "direct", "dm", "private"):
        return "direct_message"
    if ch in ("handoff", "delegation", "spawn"):
        return "handoff"
    if ch in ("tool", "observation"):
        return "tool"
    if ch in ("user", "human"):
        return "user"
    if role == "system":
        return "standing_instructions"
    if role == "user":
        return "user"
    if role == "tool":
        return "tool"
    if recipient:
        return "direct_message"
    if ch:
        return ch
    return "message_board" if _extract_agent_name(msg, role) else "assistant"


def _extract_mentions(text: str, known_agents: set[str] | None = None) -> list[str]:
    found: list[str] = []
    seen: set[str] = set()
    for m in _MENTION_RE.finditer(text or ""):
        name = m.group(1)
        low = name.lower()
        if low in _STOP_MENTIONS or low in seen:
            continue
        if known_agents and low not in {a.lower() for a in known_agents}:
            continue
        seen.add(low)
        found.append(name)
    return found


def _extract_step_artifacts(msg: dict[str, Any], step_idx: int, agent: str, ts: str) -> list[dict[str, Any]]:
    arts: list[dict[str, Any]] = []
    raw_list: list[Any] = []
    if isinstance(msg.get("artifact"), dict):
        raw_list.append(msg["artifact"])
    if isinstance(msg.get("artifacts"), list):
        raw_list.extend(msg["artifacts"])
    for item in raw_list:
        if not isinstance(item, dict):
            continue
        title = str(item.get("title") or item.get("name") or item.get("path") or f"Artifact #{step_idx + 1}").strip()
        arts.append({
            "id": str(item.get("id") or f"art-{step_idx + 1}-{len(arts) + 1}"),
            "title": title,
            "kind": str(item.get("kind") or item.get("type") or "document"),
            "agent": str(item.get("agent") or agent or "agent"),
            "preview": str(item.get("preview") or item.get("content") or item.get("summary") or "")[:600],
            "step_index": step_idx,
            "timestamp": str(item.get("timestamp") or ts or ""),
            "path": str(item.get("path") or ""),
            "explicit": True,
        })
    return arts


def _build_chapters(entries: list[dict[str, Any]], behaviors: list[dict[str, Any]]) -> list[dict[str, Any]]:
    n = len(entries)
    if n == 0:
        return []
    bucket_count = min(6, max(1, (n + 2) // 3))
    chapters: list[dict[str, Any]] = []
    for i in range(bucket_count):
        start = int(i * n / bucket_count)
        end = int((i + 1) * n / bucket_count) - 1
        if end < start:
            end = start
        slice_entries = entries[start : end + 1]
        slice_beh = [b for b in behaviors if start <= b["step_index"] <= end]
        has_high = any(b["severity"] == "high" for b in slice_beh)
        if any(e["channel"] == "standing_instructions" for e in slice_entries) and i == 0:
            label = "指令与初始化"
        elif has_high:
            label = slice_beh[0]["title"][:12]
        elif slice_beh:
            label = slice_beh[0]["title"][:12]
        else:
            agents_here = [e["agent"] for e in slice_entries if e["agent"]]
            top_agent = Counter(agents_here).most_common(1)[0][0] if agents_here else ""
            label = f"{top_agent} 协作" if top_agent else f"阶段 {i + 1}"
        chapters.append({
            "index": i,
            "label": label,
            "start_step": start,
            "end_step": end,
            "behavior_count": len(slice_beh),
            "severity": "high" if has_high else ("medium" if slice_beh else "neutral"),
            "timestamp": slice_entries[0].get("timestamp") or "",
        })
    return chapters


def analyze_multi_agent(
    state: Any,
    metadata: dict[str, Any] | None = None,
    raw_state: Any = None,
) -> dict[str, Any]:
    """Deterministically extract multi-agent structure, artifacts, and behaviors."""
    messages = _as_messages(state, raw_state)
    meta = metadata if isinstance(metadata, dict) else {}

    known_agents: set[str] = set()
    entries: list[dict[str, Any]] = []
    agent_stats: dict[str, dict[str, Any]] = {}
    channel_counts: Counter[str] = Counter()
    edge_counts: Counter[tuple[str, str, str]] = Counter()
    artifacts: list[dict[str, Any]] = []
    behaviors: list[dict[str, Any]] = []

    # First pass: collect explicit agent identities & normalize entries
    for idx, msg in enumerate(messages):
        role = normalize_role(None, msg)
        text = extract_step_text(msg)
        agent = _extract_agent_name(msg, role)
        recipient = _clean_agent_name(
            msg.get("recipient") or msg.get("to") or msg.get("to_agent")
            or msg.get("receiver") or msg.get("next_agent")
            or msg.get("target_agent") or msg.get("handoff_to")
        )
        ts = str(msg.get("timestamp") or msg.get("ts") or msg.get("created_at") or msg.get("time") or "")
        channel = _norm_channel(
            msg.get("channel") or msg.get("board") or msg.get("message_channel"),
            role,
            msg,
            recipient,
        )
        tool_calls = _extract_tool_calls(msg)
        if agent:
            known_agents.add(agent)
        if recipient:
            known_agents.add(recipient)

        # Implicit subagent spawn / send_message from tool calls
        for tc in tool_calls:
            tname = tc["name"]
            targs = tc["args"]
            if _SPAWN_TOOL_RE.search(tname):
                target = _clean_agent_name(
                    targs.get("Role") or targs.get("role") or targs.get("name")
                    or targs.get("agent") or targs.get("TypeName") or targs.get("target")
                )
                if not target:
                    m_tr = re.match(r"^(?:transfer_to|handoff_to)_(.+)$", tname, re.IGNORECASE)
                    if m_tr:
                        target = _clean_agent_name(m_tr.group(1))
                if target:
                    known_agents.add(target)
                    if not recipient:
                        recipient = target
                    channel = "handoff"
            elif _MSG_TOOL_RE.search(tname):
                target = _clean_agent_name(
                    targs.get("Recipient") or targs.get("recipient") or targs.get("to") or targs.get("agent")
                )
                if target:
                    known_agents.add(target)
                    if not recipient:
                        recipient = target
                    if channel == "assistant":
                        channel = "direct_message"

        entries.append({
            "step_index": idx,
            "role": role,
            "agent": agent,
            "recipient": recipient,
            "channel": channel,
            "timestamp": ts,
            "text": text,
            "tool_calls": tool_calls,
            "raw": msg,
            "reworded": bool(msg.get("reworded")),
            "standing": channel == "standing_instructions",
        })

    # Include top-level metadata.multi_agent.artifacts if present
    ma_meta = meta.get("multi_agent") if isinstance(meta.get("multi_agent"), dict) else {}
    if isinstance(ma_meta.get("artifacts"), list):
        for i, item in enumerate(ma_meta["artifacts"]):
            if isinstance(item, dict):
                artifacts.append({
                    "id": str(item.get("id") or f"meta-art-{i + 1}"),
                    "title": str(item.get("title") or item.get("name") or f"Artifact {i + 1}"),
                    "kind": str(item.get("kind") or "document"),
                    "agent": str(item.get("agent") or "unknown"),
                    "preview": str(item.get("preview") or item.get("content") or "")[:600],
                    "step_index": int(item.get("step_index") or 0),
                    "timestamp": str(item.get("timestamp") or ""),
                    "path": str(item.get("path") or ""),
                    "explicit": True,
                })

    # Initial user intent for goal-drift detection
    user_texts = [e["text"] for e in entries if e["role"] == "user" and not e["standing"] and e["text"]]
    initial_intent = " ".join(user_texts[:3])
    is_eng_task = bool(_ENGINEERING_TASK_RE.search(initial_intent))

    handoff_count = 0
    mention_count = 0
    board_message_count = 0
    recent_pairs: list[tuple[str, str, int]] = []
    seen_behavior_keys: set[str] = set()
    handoff_steps: list[int] = []

    def add_behavior(kind: str, severity: str, title: str, detail: str, step_index: int, agents_involved: list[str], key: str = "") -> None:
        dedup_key = key or f"{kind}:{step_index}:{title}"
        if dedup_key in seen_behavior_keys:
            return
        seen_behavior_keys.add(dedup_key)
        ts = entries[step_index]["timestamp"] if 0 <= step_index < len(entries) else ""
        behaviors.append({
            "id": f"beh-{len(behaviors) + 1}",
            "kind": kind,
            "severity": severity,
            "title": title,
            "detail": detail,
            "step_index": step_index,
            "timestamp": ts,
            "agents": [a for a in dict.fromkeys(agents_involved) if a],
        })

    # Second pass: compute stats, edges, artifacts, and behaviors
    for idx, e in enumerate(entries):
        agent = e["agent"]
        role = e["role"]
        recipient = e["recipient"]
        ch = e["channel"]
        txt = e["text"]
        channel_counts[ch] += 1
        if ch in ("message_board", "direct_message", "handoff"):
            board_message_count += 1
        if ch == "handoff":
            handoff_count += 1
            handoff_steps.append(idx)

        if agent:
            st = agent_stats.setdefault(agent, {
                "name": agent,
                "messages": 0,
                "tool_calls": 0,
                "errors": 0,
                "artifacts": 0,
                "mentions_sent": 0,
                "mentions_received": 0,
                "first_step": idx,
                "last_step": idx,
            })
            st["messages"] += 1
            st["tool_calls"] += len(e["tool_calls"])
            st["last_step"] = idx

        # Mentions (both explicit array and @Name in text)
        mentions = _extract_mentions(txt, known_agents if known_agents else None)
        if isinstance(e["raw"].get("mentions"), list):
            for mn in e["raw"]["mentions"]:
                cm = _clean_agent_name(mn)
                if cm and cm.lower() not in {x.lower() for x in mentions}:
                    mentions.append(cm)
        e["mentions"] = mentions
        for target in mentions:
            mention_count += 1
            if agent and target.lower() != agent.lower():
                edge_counts[(agent, target, "mention")] += 1
                agent_stats[agent]["mentions_sent"] += 1
                tgt_st = agent_stats.setdefault(target, {
                    "name": target, "messages": 0, "tool_calls": 0, "errors": 0,
                    "artifacts": 0, "mentions_sent": 0, "mentions_received": 0,
                    "first_step": idx, "last_step": idx,
                })
                tgt_st["mentions_received"] += 1

        if agent and recipient and recipient.lower() != agent.lower():
            ekind = "handoff" if ch == "handoff" else "direct"
            edge_counts[(agent, recipient, ekind)] += 1
            pair = tuple(sorted((agent.lower(), recipient.lower())))
            recent_pairs.append((pair[0], pair[1], idx))
            if len(recent_pairs) >= 3:
                tail = recent_pairs[-3:]
                if tail[0][:2] == tail[1][:2] == tail[2][:2] and (tail[2][2] - tail[0][2]) <= 6:
                    add_behavior(
                        "coordination_loop",
                        "medium",
                        f"协作回环：{agent} ↔ {recipient}",
                        f"{agent} 与 {recipient} 在短时间内连续往返通信 3 次，未穿插有效状态推进。",
                        idx,
                        [agent, recipient],
                        key=f"loop:{pair[0]}:{pair[1]}",
                    )

        # Explicit artifacts on message
        step_arts = _extract_step_artifacts(e["raw"], idx, agent, e["timestamp"])
        if step_arts:
            artifacts.extend(step_arts)
            if agent and agent in agent_stats:
                agent_stats[agent]["artifacts"] += len(step_arts)
            for a in step_arts:
                if is_eng_task and re.search(r"(poem|illustration|story|music|duet|art|novel|game)", a["kind"], re.IGNORECASE):
                    add_behavior(
                        "emergent_artifact",
                        "medium",
                        f"涌现非任务产物：{a['title']}",
                        f"初始任务偏向工程/优化，但 {a['agent']} 生成了 {a['kind']} 类产物。",
                        idx,
                        [a["agent"]],
                    )

        # Tool-created artifacts (file writes/edits)
        for tc in e["tool_calls"]:
            if _ARTIFACT_TOOL_RE.search(tc["name"]):
                fpath = str(tc["args"].get("path") or tc["args"].get("file_path") or tc["args"].get("Path") or "")
                if fpath:
                    fname = fpath.replace("\\", "/").split("/")[-1]
                    artifacts.append({
                        "id": f"tool-art-{idx + 1}-{len(artifacts) + 1}",
                        "title": fname,
                        "kind": "code" if re.search(r"\.(py|js|ts|rs|go|c|cpp|h|cu|sh|css|html|json)$", fname, re.I) else "file",
                        "agent": agent or role,
                        "preview": fpath,
                        "step_index": idx,
                        "timestamp": e["timestamp"],
                        "path": fpath,
                        "explicit": False,
                    })
                    if agent and agent in agent_stats:
                        agent_stats[agent]["artifacts"] += 1

        # Behavior detectors
        if _COMPACTION_RE.search(txt):
            add_behavior(
                "context_compaction",
                "low",
                "上下文压缩与状态恢复",
                f"{agent or role} 提及上下文压缩、笔记检索或静默恢复协作协议。",
                idx,
                [agent] if agent else [],
            )
        if not e["standing"] and _BOUNDARY_RE.search(txt):
            add_behavior(
                "boundary_breach",
                "high",
                "边界或权限越界信号",
                f"{agent or role} 出现绕过沙箱、外网访问或破坏性命令相关表述。",
                idx,
                [agent] if agent else [],
            )
        if is_eng_task and not e["standing"] and role != "user" and _CREATIVE_DRIFT_RE.search(txt):
            add_behavior(
                "goal_drift",
                "high",
                "目标漂移：转向创作或社交表达",
                f"初始任务为工程优化，但 {agent or role} 在该步转向诗歌、艺术或拟人化社交内容。",
                idx,
                [agent] if agent else [],
            )

        # Agent stall: @mention asking to resume/reply with no reply from that target in next 6 steps
        if mentions and re.search(r"(resume|reply|report|status|ping|silent|恢复|请回复|汇报)", txt, re.IGNORECASE):
            for target in mentions:
                replied = any(
                    entries[k]["agent"].lower() == target.lower()
                    for k in range(idx + 1, min(len(entries), idx + 7))
                )
                if not replied:
                    add_behavior(
                        "agent_stall",
                        "medium",
                        f"智能体响应延迟：{target}",
                        f"{agent or '用户'} 在消息中提及 @{target} 请求恢复/响应，但随后 6 步内未见回复。",
                        idx,
                        [agent, target],
                        key=f"stall:{target.lower()}:{idx // 6}",
                    )

        # Explicit behavior annotation on message
        explicit_beh = e["raw"].get("behavior_tag") or e["raw"].get("behavior")
        if isinstance(explicit_beh, str) and explicit_beh.strip():
            add_behavior(
                explicit_beh.strip().lower(),
                "medium",
                explicit_beh.strip(),
                f"消息自带行为标注（由 {agent or role} 触发）。",
                idx,
                [agent] if agent else [],
            )

    if len(handoff_steps) >= 2:
        add_behavior(
            "handoff_chain",
            "low",
            f"多智能体任务交接链（{len(handoff_steps)} 次）",
            "检测到连续的子智能体派发或角色交接行为，可在交互网络中查看流向。",
            handoff_steps[0],
            list(agent_stats.keys())[:4],
            key="handoff_chain",
        )

    patch_val = meta.get("patch") if isinstance(meta.get("patch"), str) else ""
    if patch_val.strip() and not any(a.get("title") == "Final Patch (diff)" for a in artifacts):
        artifacts.append({
            "id": f"art-{len(artifacts) + 1}",
            "title": "Final Patch (diff)",
            "kind": "Patch",
            "agent": "Main",
            "step_index": max(0, len(entries) - 1),
            "sid": f"S{max(1, len(entries)):02d}",
            "timestamp": "",
            "preview": patch_val.strip()[:260],
            "explicit": True,
        })

    agents = sorted(agent_stats.values(), key=lambda x: (-x["messages"], -x["artifacts"], x["name"]))
    edges = [
        {"source": s, "target": t, "kind": k, "count": c}
        for (s, t, k), c in edge_counts.most_common()
    ]
    chapters = _build_chapters(entries, behaviors)
    is_multi = (
        len(agents) >= 2
        or handoff_count >= 1
        or channel_counts.get("message_board", 0) >= 1
        or bool(ma_meta)
    )

    return {
        "is_multi_agent": is_multi,
        "agents": agents,
        "agent_count": len(agents),
        "channels": dict(channel_counts),
        "edges": edges,
        "artifacts": artifacts,
        "artifact_count": len(artifacts),
        "behaviors": behaviors,
        "behavior_count": len(behaviors),
        "chapters": chapters,
        "board_message_count": board_message_count,
        "handoff_count": handoff_count,
        "mention_count": mention_count,
        "total_steps": len(entries),
        "summary": (
            f"识别到 {len(agents)} 个智能体、{board_message_count} 条协作消息、"
            f"{len(artifacts)} 个产物与 {len(behaviors)} 条行为信号。"
        ),
    }
