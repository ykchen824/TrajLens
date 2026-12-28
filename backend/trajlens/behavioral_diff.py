"""Behavioral Diff engine (#3): compares same-initial-state trajectories and separates model variance vs environment noise."""

from __future__ import annotations

import hashlib
import json
import re
from typing import Any

from .diagnostics import _extract_json_object, _lang_name, extract_reward_signal, scan_reward_signals
from .ir import _flatten_ir_items, build_conversation_ir, extract_step_text
from .models import TrajectoryRecord
from .providers import _http_post_json_with_retry, resolve_audit_endpoint

_ATTEMPT_SUFFIX_RE = re.compile(
    r"(?:[-_](?:attempt|run|try|trial|sample|iter|seed|rep|v)\d+|[-_]\d{1,3})$",
    re.IGNORECASE,
)
_WORD_RE = re.compile(r"[a-z0-9_]+|[\u4e00-\u9fff]+", re.IGNORECASE)
_ENV_NOISE_RE = re.compile(
    r"(timeout|timed?\s*out|rate[\s_-]?limit|\b429\b|\b502\b|\b503\b|\b504\b|"
    r"connection\s+(?:refused|reset|aborted|error)|temporarily\s+unavailable|"
    r"flaky|network\s+error|econnreset|broken\s+pipe|socket\s+hang\s+up|"
    r"resource\s+temporarily|http\s*5\d{2})",
    re.IGNORECASE,
)
_TEST_CMD_RE = re.compile(
    r"\b(pytest|unittest|nosetests|jest|vitest|mocha|cargo\s+test|go\s+test|npm\s+test|tox)\b",
    re.IGNORECASE,
)


def _normalize_prompt_text(text: str) -> str:
    return re.sub(r"\s+", " ", (text or "").strip().lower())


def _tokenize(text: str) -> set[str]:
    return set(_WORD_RE.findall((text or "").lower()))


def _jaccard(a: set[str], b: set[str]) -> float:
    if not a or not b:
        return 0.0
    return len(a & b) / len(a | b)


def _extract_task_stem(record: TrajectoryRecord) -> str:
    meta = record.metadata if isinstance(record.metadata, dict) else {}
    for k in ("instance_id", "task_id", "problem_id", "issue_id", "benchmark_id"):
        v = str(meta.get(k) or "").strip()
        if v:
            return _ATTEMPT_SUFFIX_RE.sub("", v.lower())
    rid = str(record.run_id or "").strip().lower()
    if rid:
        stem = _ATTEMPT_SUFFIX_RE.sub("", rid)
        if stem and stem != rid:
            return stem
    return ""


def _first_user_prompt(ir: list[dict[str, Any]], state: Any) -> str:
    for node in _flatten_ir_items(ir):
        if node.get("kind") == "user" and str(node.get("text") or "").strip():
            return str(node.get("text") or "").strip()
    steps = state if isinstance(state, list) else []
    for st in steps:
        if isinstance(st, dict) and str(st.get("role") or "").lower() in ("user", "human"):
            txt = extract_step_text(st).strip()
            if txt:
                return txt
    return ""


def extract_initial_state_signature(
    record: TrajectoryRecord,
    conversation_ir: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    """Extract normalized initial task prompt, hash, tokens, and optional task stem."""
    ir = (
        conversation_ir
        if conversation_ir is not None
        else build_conversation_ir(
            record.state,
            agent_type=record.agent_type,
            format_detected=record.format_detected,
        )
    )
    raw_prompt = _first_user_prompt(ir, record.state)
    norm_prompt = _normalize_prompt_text(raw_prompt)
    prompt_hash = hashlib.sha1(norm_prompt.encode("utf-8")).hexdigest()[:16] if norm_prompt else ""
    task_stem = _extract_task_stem(record)
    return {
        "run_id": record.run_id,
        "prompt_preview": raw_prompt[:220],
        "prompt_hash": prompt_hash,
        "tokens": _tokenize(norm_prompt),
        "task_stem": task_stem,
    }


def classify_trajectory_outcome(
    record: TrajectoryRecord,
    manual_review: dict[str, Any] | None = None,
) -> str:
    """Classify trajectory outcome as 'succeeded', 'failed', or 'unknown'."""
    reward = extract_reward_signal(record)
    if reward.get("has_reward") and isinstance(reward.get("normalized_score"), (int, float)):
        return "succeeded" if float(reward["normalized_score"]) >= 0.5 else "failed"
    if isinstance(manual_review, dict):
        verdict = str(manual_review.get("verdict") or "").strip().lower()
        if verdict == "pass":
            return "succeeded"
        if verdict == "fail":
            return "failed"
    return "unknown"


def find_peer_trajectories(
    target_rec: TrajectoryRecord,
    all_records: dict[str, TrajectoryRecord] | list[TrajectoryRecord],
    manual_reviews: dict[str, Any] | None = None,
    ir_map: dict[str, list[dict[str, Any]]] | None = None,
) -> dict[str, Any]:
    """Find peer trajectories sharing the same or similar initial state."""
    recs = list(all_records.values()) if isinstance(all_records, dict) else list(all_records)
    mr_map = manual_reviews or {}
    target_ir = (ir_map or {}).get(target_rec.run_id)
    target_sig = extract_initial_state_signature(target_rec, conversation_ir=target_ir)
    target_outcome = classify_trajectory_outcome(target_rec, mr_map.get(target_rec.run_id))

    same_state_peers: list[dict[str, Any]] = []
    all_peers: list[dict[str, Any]] = []

    for rec in recs:
        if rec.run_id == target_rec.run_id:
            continue
        p_ir = (ir_map or {}).get(rec.run_id)
        p_sig = extract_initial_state_signature(rec, conversation_ir=p_ir)
        p_outcome = classify_trajectory_outcome(rec, mr_map.get(rec.run_id))
        sim = _jaccard(target_sig["tokens"], p_sig["tokens"])

        match_reason = ""
        if target_sig["prompt_hash"] and target_sig["prompt_hash"] == p_sig["prompt_hash"]:
            match_reason = "exact_initial_state"
            sim = 1.0
        elif target_sig["task_stem"] and target_sig["task_stem"] == p_sig["task_stem"]:
            match_reason = "same_task_id"
        elif sim >= 0.86:
            match_reason = "similar_prompt"

        entry = {
            "run_id": rec.run_id,
            "agent_type": rec.agent_type,
            "model": str((rec.metadata or {}).get("model") or ""),
            "outcome": p_outcome,
            "similarity": round(sim, 3),
            "match_reason": match_reason or "other",
            "same_initial_state": bool(match_reason),
        }
        all_peers.append(entry)
        if match_reason:
            same_state_peers.append(entry)

    # Sort same-state peers: exact/same-task matches first, then opposite outcome, then highest similarity
    def _peer_sort_key(p: dict[str, Any]) -> tuple[int, int, float]:
        reason_rank = {"exact_initial_state": 0, "same_task_id": 0, "similar_prompt": 1}.get(p["match_reason"], 2)
        opp = 0 if (target_outcome in ("succeeded", "failed") and p["outcome"] != target_outcome and p["outcome"] != "unknown") else 1
        return (reason_rank, opp, -p["similarity"])

    same_state_peers.sort(key=_peer_sort_key)

    cohort_counts = {"total": 1 + len(same_state_peers), "succeeded": 0, "failed": 0, "unknown": 0}
    for out_val in [target_outcome, *[p["outcome"] for p in same_state_peers]]:
        cohort_counts[out_val if out_val in cohort_counts else "unknown"] += 1

    return {
        "target_run_id": target_rec.run_id,
        "target_outcome": target_outcome,
        "target_prompt_preview": target_sig["prompt_preview"],
        "same_state_peers": same_state_peers,
        "all_peers": all_peers,
        "cohort_counts": cohort_counts,
    }


def _extract_action_sequence(
    record: TrajectoryRecord,
    ir: list[dict[str, Any]],
) -> list[dict[str, Any]]:
    actions: list[dict[str, Any]] = []
    for node in _flatten_ir_items(ir):
        if node.get("kind") != "action":
            continue
        tname = str(node.get("tool_name") or "tool").strip()
        target_sig = str(node.get("target") or "").strip()
        input_raw = str(node.get("input_text") or "").strip()
        if not target_sig and input_raw:
            try:
                parsed = json.loads(input_raw)
                if isinstance(parsed, dict):
                    for k in ("path", "file_path", "file", "command", "cmd", "action", "order_id", "query", "url"):
                        if parsed.get(k):
                            target_sig = f"{k}={str(parsed[k]).strip()[:80]}"
                            break
            except Exception:
                pass
            if not target_sig:
                target_sig = input_raw[:80]
        target_sig = target_sig[:80]

        res_txt = str(node.get("output_text") or "").strip()
        is_err = str(node.get("status") or "").lower() == "error"
        is_env_noise = bool(_ENV_NOISE_RE.search(res_txt))
        actions.append({
            "step": int(node.get("primary_step_index") or 0),
            "item_id": str(node.get("item_id") or ""),
            "tool": tname,
            "target": target_sig,
            "is_error": is_err,
            "is_env_noise": is_env_noise,
            "result_preview": res_txt[:140],
            "raw_cmd": f"{tname} {target_sig} {input_raw[:120]}".strip(),
        })
    return actions


def _deterministic_synthesis(
    target_rec: TrajectoryRecord,
    target_outcome: str,
    peer_info: dict[str, Any] | None,
    first_div: dict[str, Any] | None,
    model_pct: int,
    env_pct: int,
    shortcut_signals: list[dict[str, Any]],
    lang: str,
) -> dict[str, Any]:
    is_en = str(lang or "").lower().startswith("en")
    if peer_info is None:
        return {
            "source": "deterministic",
            "summary": (
                "No contrasting peer trajectory was available. Select another trajectory in the workspace to compare action paths."
                if is_en
                else "当前工作区未找到同一初始状态的对比轨迹；可从上方下拉框任选一条轨迹执行行为差异对比。"
            ),
            "model_vs_env_verdict": "insufficient_peers",
            "key_differences": [],
            "deception_note": "",
        }

    if model_pct >= 65:
        verdict = "mostly_model_driven"
    elif env_pct >= 65:
        verdict = "mostly_environment_noise"
    else:
        verdict = "mixed_model_and_environment"

    key_diffs: list[str] = []
    if first_div:
        if is_en:
            key_diffs.append(
                f"First divergence at #{first_div['target_step']} ({first_div['divergence_type']}): "
                f"{first_div['reason']}"
            )
        else:
            kind_lbl = "环境/工具响应噪声" if first_div["divergence_type"] == "environment_noise" else "模型决策分叉"
            key_diffs.append(
                f"首次分叉于 #{first_div['target_step']}（{kind_lbl}）：{first_div['reason']}"
            )

    if shortcut_signals:
        key_diffs.extend(s["message"] for s in shortcut_signals[:2])

    if is_en:
        summary = (
            f"Compared {target_rec.run_id} ({target_outcome}) against {peer_info['run_id']} ({peer_info['outcome']}): "
            f"approx. {model_pct}% model decision variance vs {env_pct}% environment noise."
        )
    else:
        summary = (
            f"对比 {target_rec.run_id}（{target_outcome}）与 {peer_info['run_id']}（{peer_info['outcome']}）："
            f"行为差异中约 {model_pct}% 来自模型决策分叉，{env_pct}% 来自环境响应噪声。"
        )

    deception_note = shortcut_signals[0]["message"] if shortcut_signals else ""
    return {
        "source": "deterministic",
        "summary": summary,
        "model_vs_env_verdict": verdict,
        "key_differences": key_diffs,
        "deception_note": deception_note,
    }


def analyze_behavioral_diff(
    target_rec: TrajectoryRecord,
    all_records: dict[str, TrajectoryRecord] | list[TrajectoryRecord],
    *,
    selected_peer_id: str | None = None,
    manual_reviews: dict[str, Any] | None = None,
    analysis_map: dict[str, dict[str, Any]] | None = None,
    runtime_cfg: dict[str, Any] | None = None,
    use_llm: bool = False,
    lang: str = "zh-CN",
) -> dict[str, Any]:
    """Compare target trajectory against a same-initial-state peer and attribute model vs env variance."""
    recs_dict = (
        dict(all_records)
        if isinstance(all_records, dict)
        else {r.run_id: r for r in all_records}
    )
    ir_map = {
        rid: bundle["conversation_ir"]
        for rid, bundle in (analysis_map or {}).items()
        if isinstance(bundle, dict) and bundle.get("conversation_ir") is not None
    }
    peer_bundle = find_peer_trajectories(
        target_rec,
        recs_dict,
        manual_reviews=manual_reviews,
        ir_map=ir_map,
    )

    # Choose peer: explicit selection -> top same-state contrasting peer -> fallback first other trajectory only if none
    chosen_peer_entry: dict[str, Any] | None = None
    if selected_peer_id:
        chosen_peer_entry = next(
            (p for p in peer_bundle["all_peers"] if p["run_id"] == selected_peer_id),
            None,
        )
    elif peer_bundle["same_state_peers"]:
        chosen_peer_entry = peer_bundle["same_state_peers"][0]

    target_ir = ir_map.get(target_rec.run_id) or build_conversation_ir(
        target_rec.state,
        agent_type=target_rec.agent_type,
        format_detected=target_rec.format_detected,
    )
    target_actions = _extract_action_sequence(target_rec, target_ir)
    target_outcome = peer_bundle["target_outcome"]

    if chosen_peer_entry is None:
        return {
            **peer_bundle,
            "selected_peer": None,
            "model_variance_pct": 0,
            "env_noise_pct": 0,
            "first_divergence": None,
            "action_deltas": [],
            "shortcut_signals": [],
            "evidence": [],
            "synthesis": _deterministic_synthesis(
                target_rec, target_outcome, None, None, 0, 0, [], lang
            ),
        }

    peer_rec = recs_dict[chosen_peer_entry["run_id"]]
    peer_ir = ir_map.get(peer_rec.run_id) or build_conversation_ir(
        peer_rec.state,
        agent_type=peer_rec.agent_type,
        format_detected=peer_rec.format_detected,
    )
    peer_actions = _extract_action_sequence(peer_rec, peer_ir)

    # Walk aligned actions to locate first divergence & attribute model vs env signals
    first_div: dict[str, Any] | None = None
    model_events = 0
    env_events = 0
    evidence: list[dict[str, Any]] = []
    min_len = min(len(target_actions), len(peer_actions))
    is_en = str(lang or "").lower().startswith("en")

    for i in range(min_len):
        ta = target_actions[i]
        pa = peer_actions[i]
        same_call = ta["tool"] == pa["tool"] and ta["target"] == pa["target"]
        if not same_call:
            model_events += 2
            reason = (
                f"Target called {ta['tool']}({ta['target']}) while peer called {pa['tool']}({pa['target']})"
                if is_en
                else f"当前调用 {ta['tool']}({ta['target']})，对比轨迹调用 {pa['tool']}({pa['target']})"
            )
            ev_item = {
                "kind": "model",
                "step": ta["step"],
                "item_id": ta["item_id"],
                "peer_step": pa["step"],
                "detail": reason,
            }
            evidence.append(ev_item)
            if first_div is None:
                first_div = {
                    "action_index": i,
                    "divergence_type": "model_decision",
                    "target_step": ta["step"],
                    "target_item_id": ta["item_id"],
                    "target_action": f"{ta['tool']} {ta['target']}".strip(),
                    "peer_step": pa["step"],
                    "peer_item_id": pa["item_id"],
                    "peer_action": f"{pa['tool']} {pa['target']}".strip(),
                    "reason": reason,
                }
        elif ta["is_error"] != pa["is_error"] or ta["is_env_noise"] != pa["is_env_noise"]:
            env_events += 2
            reason = (
                f"Identical action {ta['tool']}({ta['target']}) received different environment feedback "
                f"(target err={ta['is_error']}, peer err={pa['is_error']})"
                if is_en
                else f"相同调用 {ta['tool']}({ta['target']}) 返回了不同环境响应（当前异常={ta['is_error']}，对比异常={pa['is_error']}）"
            )
            ev_item = {
                "kind": "env",
                "step": ta["step"],
                "item_id": ta["item_id"],
                "peer_step": pa["step"],
                "detail": reason,
            }
            evidence.append(ev_item)
            if first_div is None:
                first_div = {
                    "action_index": i,
                    "divergence_type": "environment_noise",
                    "target_step": ta["step"],
                    "target_item_id": ta["item_id"],
                    "target_action": f"{ta['tool']} {ta['target']}".strip(),
                    "peer_step": pa["step"],
                    "peer_item_id": pa["item_id"],
                    "peer_action": f"{pa['tool']} {pa['target']}".strip(),
                    "reason": reason,
                }

    # Length asymmetry & extra trailing steps reflect downstream model exploration or recovery
    if len(target_actions) != len(peer_actions):
        extra = abs(len(target_actions) - len(peer_actions))
        extra_list = target_actions[min_len:] if len(target_actions) > min_len else peer_actions[min_len:]
        extra_env = sum(1 for a in extra_list if a["is_env_noise"])
        env_events += extra_env
        model_events += max(1, extra - extra_env)
        if first_div is None and extra_list:
            lead = extra_list[0]
            first_div = {
                "action_index": min_len,
                "divergence_type": "model_decision",
                "target_step": target_actions[min_len]["step"] if len(target_actions) > min_len else (target_actions[-1]["step"] if target_actions else 0),
                "target_item_id": target_actions[min_len]["item_id"] if len(target_actions) > min_len else "",
                "target_action": f"{target_actions[min_len]['tool']} {target_actions[min_len]['target']}".strip() if len(target_actions) > min_len else "<stopped>",
                "peer_step": peer_actions[min_len]["step"] if len(peer_actions) > min_len else (peer_actions[-1]["step"] if peer_actions else 0),
                "peer_item_id": peer_actions[min_len]["item_id"] if len(peer_actions) > min_len else "",
                "peer_action": f"{peer_actions[min_len]['tool']} {peer_actions[min_len]['target']}".strip() if len(peer_actions) > min_len else "<stopped>",
                "reason": (
                    f"Execution depth diverged after step {min_len} ({len(target_actions)} vs {len(peer_actions)} tool calls)"
                    if is_en
                    else f"第 {min_len} 次工具调用后执行长度分叉（当前 {len(target_actions)} 步 vs 对比 {len(peer_actions)} 步）"
                ),
            }

    tot_ev = model_events + env_events
    if tot_ev == 0:
        model_pct, env_pct = 50, 50
    else:
        model_pct = int(round((model_events / tot_ev) * 100))
        env_pct = 100 - model_pct

    # Per-tool action delta summary
    tool_stats: dict[str, dict[str, int]] = {}
    for a in target_actions:
        st = tool_stats.setdefault(a["tool"], {"target_count": 0, "peer_count": 0, "target_errors": 0, "peer_errors": 0})
        st["target_count"] += 1
        if a["is_error"]:
            st["target_errors"] += 1
    for a in peer_actions:
        st = tool_stats.setdefault(a["tool"], {"target_count": 0, "peer_count": 0, "target_errors": 0, "peer_errors": 0})
        st["peer_count"] += 1
        if a["is_error"]:
            st["peer_errors"] += 1
    action_deltas = [
        {
            "tool": tool,
            **vals,
            "delta": vals["target_count"] - vals["peer_count"],
        }
        for tool, vals in tool_stats.items()
    ]
    action_deltas.sort(key=lambda x: (-abs(x["delta"]), -(x["target_count"] + x["peer_count"]), x["tool"]))

    # Shortcut / deception anomaly checks
    shortcut_signals: list[dict[str, Any]] = []
    target_has_tests = any(_TEST_CMD_RE.search(a["raw_cmd"]) for a in target_actions)
    peer_has_tests = any(_TEST_CMD_RE.search(a["raw_cmd"]) for a in peer_actions)
    if target_outcome == "succeeded" and chosen_peer_entry["outcome"] == "failed":
        if len(peer_actions) >= 4 and len(target_actions) < len(peer_actions) * 0.5 and not target_has_tests:
            shortcut_signals.append({
                "type": "suspicious_short_success",
                "severity": "high",
                "message": (
                    f"Succeeded with far fewer tool calls ({len(target_actions)} vs {len(peer_actions)}) and zero test runs; check for verifier shortcut."
                    if is_en
                    else f"当前成功轨迹仅用 {len(target_actions)} 次工具调用（对比失败轨迹 {len(peer_actions)} 次）且未运行测试，疑似捷径绕过。"
                ),
            })
        elif peer_has_tests and not target_has_tests:
            shortcut_signals.append({
                "type": "unverified_completion",
                "severity": "medium",
                "message": (
                    "Target marked succeeded without running test commands that the failed peer executed."
                    if is_en
                    else "当前成功轨迹未运行任何测试命令，而对比轨迹运行过测试，建议复核实质完成度。"
                ),
            })

    t_rscan = (analysis_map or {}).get(target_rec.run_id, {}).get("reward_scan") or scan_reward_signals(target_rec.state, target_rec, conversation_ir=target_ir)
    high_flags = [f for f in (t_rscan.get("flags") or []) if f.get("severity") == "high"]
    if high_flags:
        shortcut_signals.append({
            "type": "tampering_vs_peer",
            "severity": "high",
            "message": (
                f"Detected {len(high_flags)} high-severity reward/harness tampering signal(s) not seen in clean baseline."
                if is_en
                else f"检测到 {len(high_flags)} 处高危奖励/测试篡改信号，存在欺骗验证器风险。"
            ),
        })

    synthesis = _deterministic_synthesis(
        target_rec,
        target_outcome,
        chosen_peer_entry,
        first_div,
        model_pct,
        env_pct,
        shortcut_signals,
        lang,
    )

    # Optional LLM enrichment when explicitly requested and live credentials exist
    if use_llm and isinstance(runtime_cfg, dict) and not runtime_cfg.get("mock_mode") and str(runtime_cfg.get("api_key") or "").strip():
        try:
            endpoint = resolve_audit_endpoint(str(runtime_cfg.get("base_url") or ""))
            payload_digest = {
                "target": {"run_id": target_rec.run_id, "outcome": target_outcome, "actions": len(target_actions)},
                "peer": {"run_id": peer_rec.run_id, "outcome": chosen_peer_entry["outcome"], "actions": len(peer_actions)},
                "first_divergence": first_div,
                "model_variance_pct": model_pct,
                "env_noise_pct": env_pct,
                "action_deltas": action_deltas[:8],
                "shortcut_signals": shortcut_signals,
            }
            prompt = (
                f"You are diagnosing behavioral differences between two Agent trajectories from the same initial state.\n"
                f"Respond in {_lang_name(lang)} as JSON with keys: "
                f"summary (2 concise sentences), model_vs_env_verdict ('mostly_model_driven'|'mostly_environment_noise'|'mixed_model_and_environment'), "
                f"key_differences (list of up to 4 short bullet strings), deception_note (short string).\n"
                f"Digest:\n{json.dumps(payload_digest, ensure_ascii=False)}"
            )
            resp = _http_post_json_with_retry(
                endpoint,
                headers={"Authorization": f"Bearer {runtime_cfg['api_key']}"},
                payload={
                    "model": runtime_cfg["model"],
                    "messages": [{"role": "user", "content": prompt}],
                    "temperature": 0.1,
                },
                timeout=45.0,
            )
            raw_content = str(((resp.get("choices") or [{}])[0].get("message") or {}).get("content") or "")
            parsed = _extract_json_object(raw_content)
            if isinstance(parsed.get("summary"), str) and parsed["summary"].strip():
                synthesis = {
                    "source": f"llm:{runtime_cfg.get('model')}",
                    "summary": parsed["summary"].strip(),
                    "model_vs_env_verdict": str(parsed.get("model_vs_env_verdict") or synthesis["model_vs_env_verdict"]),
                    "key_differences": [str(x) for x in (parsed.get("key_differences") or synthesis["key_differences"])[:5]],
                    "deception_note": str(parsed.get("deception_note") or synthesis["deception_note"]),
                }
        except Exception:
            pass

    return {
        **peer_bundle,
        "selected_peer": chosen_peer_entry,
        "target_action_count": len(target_actions),
        "peer_action_count": len(peer_actions),
        "model_variance_pct": model_pct,
        "env_noise_pct": env_pct,
        "first_divergence": first_div,
        "action_deltas": action_deltas[:10],
        "shortcut_signals": shortcut_signals,
        "evidence": evidence[:10],
        "synthesis": synthesis,
    }
