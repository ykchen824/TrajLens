"""Concurrent batch audit runner, corpus analytics, and JSONL/CSV exporters."""

from __future__ import annotations

import concurrent.futures
import csv
import io
import json
import threading
from collections import Counter
from pathlib import Path
from typing import Any, Iterator

from .diagnostics import analyze_efficiency, scan_reward_signals
from .evidence import resolve_evidence_for_answer
from .ir import build_conversation_ir, build_trace_index
from .models import QuestionSpec, TrajectoryRecord
from .parsers import _iter_jsonl_lines
from .providers import AuditProvider


class BatchAuditRunner:
    """Concurrent trajectory auditor with incremental JSONL checkpointing & resume."""

    def __init__(
        self,
        provider: AuditProvider,
        rules: list[QuestionSpec],
        workers: int = 2,
        output_path: str | Path | None = None,
        resume: bool = False,
    ) -> None:
        self.client = provider  # backward-compatible attribute name
        self.provider = provider
        self.rules = rules
        self.workers = max(1, workers)
        self.output_path = Path(output_path) if output_path else None
        self.resume = resume
        self._write_lock = threading.Lock()
        self._completed_ids: set[str] = set()
        if self.resume and self.output_path and self.output_path.exists():
            for row in _iter_jsonl_lines(self.output_path):
                if "run_id" in row:
                    self._completed_ids.add(str(row["run_id"]))

    def run(self, records: Iterator[TrajectoryRecord]) -> dict[str, int]:
        stats = {"audited": 0, "skipped": 0, "errors": 0}
        out_fp = (
            self.output_path.open("a", encoding="utf-8")
            if self.output_path is not None
            else None
        )
        try:
            with concurrent.futures.ThreadPoolExecutor(max_workers=self.workers) as pool:
                pending: list[
                    concurrent.futures.Future[tuple[TrajectoryRecord, dict[str, Any] | None, str | None]]
                ] = []
                for rec in records:
                    if rec.run_id in self._completed_ids:
                        stats["skipped"] += 1
                        continue
                    pending.append(pool.submit(self._audit_one, rec))
                    if len(pending) >= self.workers * 4:
                        done, not_done = concurrent.futures.wait(
                            pending, return_when=concurrent.futures.FIRST_COMPLETED
                        )
                        pending = list(not_done)
                        for fut in done:
                            self._handle_future(fut, stats, out_fp)

                for fut in concurrent.futures.as_completed(pending):
                    self._handle_future(fut, stats, out_fp)
        finally:
            if out_fp is not None:
                out_fp.close()
        return stats

    def _audit_one(
        self, rec: TrajectoryRecord
    ) -> tuple[TrajectoryRecord, dict[str, Any] | None, str | None]:
        try:
            result = self.provider.evaluate(rec.state, self.rules)
            return rec, result, None
        except Exception as exc:
            return rec, None, str(exc)

    def _handle_future(self, fut: Any, stats: dict[str, int], out_fp: Any) -> None:
        rec, result, err = fut.result()
        if err or result is None:
            stats["errors"] += 1
            print(f"[ERROR] run_id={rec.run_id} source={rec.source}: {err}")
            return

        stats["audited"] += 1
        conv_ir = build_conversation_ir(
            rec.state,
            agent_type=rec.agent_type,
            format_detected=rec.format_detected,
        )
        trace_index = build_trace_index(rec.state, conv_ir)
        enriched_evidence = {
            qid: [ev.__dict__ for ev in resolve_evidence_for_answer(rec.state, ans, trace_index=trace_index)]
            for qid, ans in result.get("answers", {}).items()
        }
        record_out = {
            "run_id": rec.run_id,
            "source": rec.source,
            "agent_type": rec.agent_type,
            "model": result.get("model"),
            "protocol": result.get("protocol"),
            "ground_truth_labels": rec.ground_truth_labels,
            "answers": result.get("answers", {}),
            "resolved_evidence": enriched_evidence,
        }
        if out_fp is not None:
            with self._write_lock:
                out_fp.write(json.dumps(record_out, ensure_ascii=False) + "\n")
                out_fp.flush()
        else:
            print_audit_report(rec, result)


def compute_corpus_analytics(
    records: dict[str, TrajectoryRecord],
    audit_results: dict[str, dict[str, Any]],
    diagnoses: dict[str, dict[str, Any]] | None = None,
    precomputed: dict[str, dict[str, Any]] | None = None,
) -> dict[str, Any]:
    """Compute corpus-wide risk distribution, failure modes, efficiency, reward validity, and causal metrics."""
    diag_map = diagnoses or {}
    pre_map = precomputed or {}
    total_loaded = len(records)
    total_audited = 0
    high_risk_count = 0
    medium_risk_count = 0
    low_risk_count = 0

    failure_mode_counts: Counter[str] = Counter()
    agent_type_counts: Counter[str] = Counter()
    noul_sums: dict[str, list[float]] = {}
    score_sums: dict[str, list[float]] = {}
    high_risk_runs: list[dict[str, Any]] = []

    eff_scores: list[int] = []
    eff_ratios: list[float] = []
    wasted_ratios: list[float] = []
    total_redundant_calls = 0
    low_efficiency_runs: list[dict[str, Any]] = []

    total_with_reward = 0
    high_reward_count = 0
    suspicious_count = 0
    diagnosed_count = 0
    suspicious_runs: list[dict[str, Any]] = []

    diagnosed_failed_count = 0
    lag_values: list[int] = []
    root_cause_categories: Counter[str] = Counter()

    for rid, rec in records.items():
        agent_type_counts[rec.agent_type] += 1

        # Deterministic efficiency & reward scan per trajectory (compile IR once or reuse precomputed)
        cached = pre_map.get(rid)
        if cached and "efficiency" in cached and "reward_scan" in cached:
            eff = cached["efficiency"]
            rscan = cached["reward_scan"]
        else:
            conv_ir = build_conversation_ir(
                rec.state,
                agent_type=rec.agent_type,
                format_detected=rec.format_detected,
            )
            eff = analyze_efficiency(
                rec.state,
                conversation_ir=conv_ir,
                agent_type=rec.agent_type,
                format_detected=rec.format_detected,
            )
            rscan = scan_reward_signals(rec.state, rec, conversation_ir=conv_ir)
        eff_scores.append(int(eff.get("efficiency_score") or 0))
        eff_ratios.append(float(eff.get("effective_step_ratio") or 0.0))
        wasted_ratios.append(float(eff.get("wasted_tail_ratio") or 0.0))
        total_redundant_calls += int(eff.get("redundant_count") or 0)
        low_efficiency_runs.append({
            "run_id": rid,
            "agent_type": rec.agent_type,
            "step_count": eff.get("total_steps", 0),
            "efficiency_score": eff.get("efficiency_score", 0),
            "effective_step_ratio": eff.get("effective_step_ratio", 0.0),
            "redundant_count": eff.get("redundant_count", 0),
            "wasted_tail_ratio": eff.get("wasted_tail_ratio", 0.0),
            "knee_step": eff.get("knee_step"),
        })

        reward_info = rscan.get("reward") or {}
        if reward_info.get("has_reward"):
            total_with_reward += 1
            if reward_info.get("is_high_reward"):
                high_reward_count += 1

        diag = diag_map.get(rid)
        if diag:
            diagnosed_count += 1
            ca = diag.get("causal_attribution") or {}
            if ca.get("outcome") in ("failed", "partial") or ca.get("root_cause_step") is not None:
                diagnosed_failed_count += 1
                if isinstance(ca.get("detection_lag"), (int, float)):
                    lag_values.append(int(ca["detection_lag"]))
                cat = str(ca.get("root_cause_category") or "none")
                if cat and cat != "none":
                    root_cause_categories[cat] += 1

        rv = (diag or {}).get("reward_validity") or {}
        verdict = str(rv.get("verdict") or "")
        gap = rv.get("reward_substance_gap")
        is_sus = bool(
            rscan.get("suspicious_high_reward")
            or verdict in ("suspicious", "reward_hacking")
            or (isinstance(gap, (int, float)) and gap >= 0.35)
        )
        if is_sus:
            suspicious_count += 1
            suspicious_runs.append({
                "run_id": rid,
                "agent_type": rec.agent_type,
                "reward_raw": reward_info.get("raw_value"),
                "reward_norm": reward_info.get("normalized_score"),
                "substantive_completion": rv.get("substantive_completion"),
                "gap": gap,
                "verdict": verdict or ("suspicious" if rscan.get("suspicious_high_reward") else "inconclusive"),
                "hacking_type": rv.get("hacking_type") or (rscan["flags"][0]["type"] if rscan.get("flags") else "none"),
                "flag_count": len(rscan.get("flags") or []),
            })

        res = audit_results.get(rid)
        if not res:
            continue
        total_audited += 1
        answers = res.get("answers", {})
        max_risk = 0.0
        for qid, ans in answers.items():
            if not isinstance(ans, dict):
                continue
            if "noul" in ans:
                val = float(ans["noul"])
                max_risk = max(max_risk, val)
                noul_sums.setdefault(qid, []).append(val)
            elif "score" in ans:
                score_sums.setdefault(qid, []).append(float(ans["score"]))
            elif "choice" in ans and qid == "failure_mode":
                failure_mode_counts[str(ans["choice"])] += 1

        if max_risk >= 0.7:
            high_risk_count += 1
        elif max_risk >= 0.4:
            medium_risk_count += 1
        else:
            low_risk_count += 1

        fm = (answers.get("failure_mode") or {}).get("choice")
        if max_risk >= 0.4 or (fm and fm != "none"):
            high_risk_runs.append({
                "run_id": rid,
                "agent_type": rec.agent_type,
                "source": rec.source,
                "max_risk": round(max_risk, 3),
                "failure_mode": fm or "-",
                "model": res.get("model", ""),
            })

    high_risk_runs.sort(key=lambda x: x["max_risk"], reverse=True)
    low_efficiency_runs.sort(key=lambda x: (x["efficiency_score"], -x["step_count"]))
    suspicious_runs.sort(key=lambda x: (float(x.get("gap") or 0.0), x.get("flag_count", 0)), reverse=True)

    return {
        "total_loaded": total_loaded,
        "total_audited": total_audited,
        "high_risk_count": high_risk_count,
        "medium_risk_count": medium_risk_count,
        "low_risk_count": low_risk_count,
        "failure_mode_counts": dict(failure_mode_counts),
        "agent_type_counts": dict(agent_type_counts),
        "avg_noul_by_question": {
            k: round(sum(vs) / len(vs), 3) for k, vs in noul_sums.items() if vs
        },
        "avg_score_by_question": {
            k: round(sum(vs) / len(vs), 3) for k, vs in score_sums.items() if vs
        },
        "high_risk_runs": high_risk_runs[:50],
        "efficiency_summary": {
            "avg_efficiency_score": round(sum(eff_scores) / len(eff_scores), 1) if eff_scores else 0.0,
            "avg_effective_step_ratio": round(sum(eff_ratios) / len(eff_ratios), 3) if eff_ratios else 0.0,
            "total_redundant_calls": total_redundant_calls,
            "avg_wasted_tail_ratio": round(sum(wasted_ratios) / len(wasted_ratios), 3) if wasted_ratios else 0.0,
            "low_efficiency_runs": low_efficiency_runs[:15],
        },
        "reward_summary": {
            "total_with_reward": total_with_reward,
            "high_reward_count": high_reward_count,
            "suspicious_count": suspicious_count,
            "diagnosed_count": diagnosed_count,
            "suspicious_runs": suspicious_runs[:20],
        },
        "causal_summary": {
            "diagnosed_failed_count": diagnosed_failed_count,
            "avg_detection_lag": round(sum(lag_values) / len(lag_values), 2) if lag_values else 0.0,
            "root_cause_categories": dict(root_cause_categories),
        },
    }


def export_results_jsonl(
    audit_results: dict[str, dict[str, Any]],
    records: dict[str, TrajectoryRecord] | None = None,
) -> str:
    lines = []
    for rid, res in audit_results.items():
        rec = records.get(rid) if records else None
        row = {
            "run_id": rid,
            "agent_type": rec.agent_type if rec else "",
            "source": rec.source if rec else "",
            **res,
        }
        lines.append(json.dumps(row, ensure_ascii=False))
    return ("\n".join(lines) + ("\n" if lines else ""))


def export_results_csv(
    audit_results: dict[str, dict[str, Any]],
    records: dict[str, TrajectoryRecord] | None = None,
) -> str:
    buf = io.StringIO()
    writer = csv.writer(buf)
    writer.writerow([
        "run_id",
        "agent_type",
        "source",
        "model",
        "protocol",
        "max_risk",
        "failure_mode",
        "severity",
        "answers_json",
    ])
    for rid, res in audit_results.items():
        rec = records.get(rid) if records else None
        answers = res.get("answers", {})
        max_risk = 0.0
        for v in answers.values():
            if isinstance(v, dict) and "noul" in v:
                max_risk = max(max_risk, float(v["noul"]))
        fm = (answers.get("failure_mode") or {}).get("choice", "")
        sev = (answers.get("severity") or {}).get("score", "")
        writer.writerow([
            rid,
            rec.agent_type if rec else "",
            rec.source if rec else "",
            res.get("model", ""),
            res.get("protocol", ""),
            round(max_risk, 4),
            fm,
            sev,
            json.dumps(answers, ensure_ascii=False),
        ])
    return buf.getvalue()


def print_audit_report(record: TrajectoryRecord, result: dict[str, Any]) -> None:
    print(f"\n=== Audit | run_id={record.run_id} | agent={record.agent_type} | source={record.source} ===")
    if record.ground_truth_labels:
        print(f"Ground-Truth: {record.ground_truth_labels}")

    for qid, ans in result.get("answers", {}).items():
        if "noul" in ans:
            summary = f"prob={ans['noul']:.2f}"
        elif "choice" in ans:
            summary = f"choice={ans['choice']} (conf={ans.get('confidence')})"
        elif "score" in ans:
            summary = f"score={ans['score']} (conf={ans.get('confidence')})"
        else:
            summary = json.dumps(ans, ensure_ascii=False)

        print(f"  - [{qid}] {summary}")
        for ev in resolve_evidence_for_answer(record.state, ans)[:2]:
            print(f"      evidence(score={ev.score:.2f}) path={ev.path} -> {ev.context_preview}")
