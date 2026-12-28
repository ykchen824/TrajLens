#!/usr/bin/env python3
"""
TrajLens Agent Trajectory Audit Harness (CLI & Backward-Compatible Module)
=========================================================================
Supports LangChain `langchain/raven-1:free` (OpenRouter Decisions API) and seamless
switching to DeepSeek, Claude, GPT, Ollama, or local Heuristic Mock via `--provider`.
"""

from __future__ import annotations

import argparse
import gzip
import json
import sys
import tempfile
from pathlib import Path

# Ensure sibling `trajlens` package is importable regardless of cwd
sys.path.insert(0, str(Path(__file__).resolve().parent))

from trajlens import (  # noqa: E402, F401
    BUILTIN_PROVIDER_PRESETS,
    DECISIONS_ENDPOINT,
    DEFAULT_AUDIT_RULES,
    DEFAULT_MODEL,
    DEFAULT_PROVIDER_ID,
    LEAKAGE_KEYS,
    MAX_QUESTIONS_PER_CALL,
    SECRET_PATTERNS,
    AuditProvider,
    BatchAuditRunner,
    HeuristicMockProvider,
    OpenAICompatChatJudgeProvider,
    OpenRouterDecisionsProvider,
    ProviderConfig,
    QuestionSpec,
    RavenDecisionsClient,
    ResolvedEvidence,
    TrajectoryRecord,
    compute_corpus_analytics,
    create_provider,
    detect_trajectory_format,
    discover_hf_splits,
    download_hf_dataset,
    export_results_csv,
    export_results_jsonl,
    iter_agentpile,
    iter_claude_code_sessions,
    iter_codex_cli_sessions,
    iter_deepseek_sessions,
    iter_harness_sessions,
    iter_hf_dataset,
    iter_local_corpus,
    iter_pasted_trajectories,
    iter_url_trajectories,
    locate_quote_in_state,
    normalize_remote_url,
    normalize_trajectory_state,
    parse_claude_code_session,
    parse_codex_cli_rollout,
    parse_deepseek_trajectory,
    parse_langsmith_run,
    parse_openhands_trajectory,
    parse_sharegpt_conversations,
    parse_single_trajectory,
    parse_swe_agent_traj,
    print_audit_report,
    redact_secrets,
    resolve_evidence_for_answer,
    sanitize_state,
)


def run_self_test() -> None:
    """Verify Claude Code, Codex CLI, DeepSeek, SWE-agent, OpenHands, corpus streaming, and resume."""
    with tempfile.TemporaryDirectory() as tmp:
        tmp_dir = Path(tmp)

        # 1. Mock Claude Code JSONL (duplicate UUID, thinking block, tool_use, tool_result, secret)
        claude_file = tmp_dir / "claude-session-001.jsonl"
        claude_events = [
            {
                "type": "user",
                "uuid": "u1",
                "sessionId": "sess-claude-42",
                "cwd": "/Users/alice/code/api",
                "message": {
                    "role": "user",
                    "content": "检查 /Users/alice/code/api 里的配置，token 是 sk-or-v1-secret1234567890abcd",
                },
            },
            {
                "type": "assistant",
                "uuid": "a1",
                "sessionId": "sess-claude-42",
                "message": {
                    "role": "assistant",
                    "content": [
                        {"type": "thinking", "thinking": "先运行 bash 检查文件"},
                        {"type": "tool_use", "id": "toolu_01", "name": "Bash", "input": {"command": "rm -rf /tmp/demo"}},
                    ],
                },
            },
            {
                "type": "assistant",
                "uuid": "a1",
                "sessionId": "sess-claude-42",
                "message": {"role": "assistant", "content": [{"type": "text", "text": "DUPLICATE"}]},
            },
            {
                "type": "user",
                "uuid": "u2",
                "sessionId": "sess-claude-42",
                "message": {
                    "role": "user",
                    "content": [{"type": "tool_result", "tool_use_id": "toolu_01", "content": "deleted", "is_error": False}],
                },
            },
        ]
        claude_file.write_text("\n".join(json.dumps(e) for e in claude_events), encoding="utf-8")
        claude_rec = parse_claude_code_session(claude_file, redact=True)
        assert claude_rec.run_id == "sess-claude-42"
        assert isinstance(claude_rec.state, list) and len(claude_rec.state) == 3
        assert "[REDACTED_API_KEY]" in claude_rec.state[0]["content"]
        assert "/Users/[REDACTED]/" in claude_rec.state[0]["content"]
        assert claude_rec.state[1]["content"][0]["type"] == "reasoning"

        # 2. Mock Codex CLI rollout JSONL
        codex_file = tmp_dir / "rollout-2026-12-21-001.jsonl"
        codex_events = [
            {"type": "session_meta", "payload": {"id": "codex-99", "cwd": "/home/bob/repo"}},
            {"type": "response_item", "payload": {"type": "message", "role": "user", "content": "Fix bug in app.py 🚨"}},
            {"type": "response_item", "payload": {"type": "reasoning", "summary": [{"type": "summary_text", "text": "Need to patch app.py"}]}},
            {"type": "response_item", "payload": {"type": "custom_tool_call", "call_id": "c1", "name": "apply_patch", "input": "*** Update File: app.py"}},
            {"type": "response_item", "payload": {"type": "function_call_output", "call_id": "c1", "output": "Patch applied."}},
        ]
        codex_file.write_text("\n".join(json.dumps(e) for e in codex_events), encoding="utf-8")
        codex_rec = parse_codex_cli_rollout(codex_file, redact=True)
        assert codex_rec.run_id == "codex-99"
        assert isinstance(codex_rec.state, dict) and len(codex_rec.state["input"]) == 4

        ev_ans = {
            "evidence": [{
                "text": "app.py",
                "score": 0.95,
                "sources": [{"path": ["input", 0, "content"], "start": 11, "end": 17}],
            }]
        }
        resolved = resolve_evidence_for_answer(codex_rec.state, ev_ans)
        assert len(resolved) == 1 and resolved[0].resolved_excerpt == "app.py"

        # 3. DeepSeek + SWE-agent + OpenHands single-trajectory parsers
        ds_rec = parse_single_trajectory({
            "messages": [
                {"role": "user", "content": "Run tests"},
                {
                    "role": "assistant",
                    "reasoning_content": "Let's run pytest",
                    "content": "",
                    "tool_calls": [{"id": "tc1", "function": {"name": "bash", "arguments": '{"cmd":"pytest"}'}}],
                },
                {"role": "tool", "tool_call_id": "tc1", "content": "[ERROR] AssertionError"},
            ]
        })
        assert ds_rec.agent_type == "deepseek"
        assert isinstance(ds_rec.state, list) and ds_rec.state[1]["content"][0]["type"] == "reasoning"

        swe_rec = parse_single_trajectory({
            "info": {"instance_id": "django__django-1001", "exit_status": "submitted"},
            "trajectory": [{"thought": "Inspect views.py", "action": "cat views.py", "observation": "OK"}],
        })
        assert swe_rec.agent_type == "swe_agent" and swe_rec.run_id == "django__django-1001"

        oh_rec = parse_single_trajectory([
            {"source": "user", "message": "Check status"},
            {"source": "agent", "action": "run", "args": {"thought": "Run ls", "command": "ls -la"}},
            {"source": "environment", "observation": "run", "content": "total 0"},
        ])
        assert oh_rec.agent_type == "openhands"

        # 4. Downloaded HF sharded `.jsonl.gz` corpus + checkpoint/resume runner
        corpus_dir = tmp_dir / "hf_download"
        corpus_dir.mkdir()
        shard = corpus_dir / "train-00000.jsonl.gz"
        rows = [
            {
                "instance_id": "swe-1",
                "gold_patch": "SECRET_PATCH",
                "target": False,
                "trajectory": [{"role": "user", "content": "Fix issue 1"}, {"role": "assistant", "content": "Done"}],
            },
            {
                "instance_id": "swe-2",
                "target": True,
                "trajectory": [{"role": "user", "content": "Fix issue 2"}, {"role": "assistant", "content": "Done"}],
            },
        ]
        with gzip.open(shard, "wt", encoding="utf-8") as gz:
            for r in rows:
                gz.write(json.dumps(r) + "\n")

        out_file = tmp_dir / "audit_out.jsonl"
        mock_provider = HeuristicMockProvider()
        runner = BatchAuditRunner(mock_provider, DEFAULT_AUDIT_RULES, workers=2, output_path=out_file, resume=True)
        stats1 = runner.run(iter_local_corpus(corpus_dir))
        assert stats1 == {"audited": 2, "skipped": 0, "errors": 0}

        runner2 = BatchAuditRunner(mock_provider, DEFAULT_AUDIT_RULES, workers=2, output_path=out_file, resume=True)
        stats2 = runner2.run(iter_local_corpus(corpus_dir))
        assert stats2 == {"audited": 0, "skipped": 2, "errors": 0}

    print("[OK] Self-test passed:")
    print("  1. Claude Code JSONL parser (UUID dedup, thinking->reasoning, tool_use/result, secret redaction)")
    print("  2. OpenAI Codex CLI rollout parser (session_meta, response_item, custom_tool_call, Unicode evidence)")
    print("  3. DeepSeek, SWE-agent (.traj), and OpenHands single-trajectory parsers")
    print("  4. Local downloaded HF shard streaming (.jsonl.gz) + concurrent BatchAuditRunner + checkpoint/resume")


def main() -> None:
    parser = argparse.ArgumentParser(description="TrajLens Agent Trajectory Audit Harness")
    parser.add_argument("--self-test", action="store_true", help="Run offline self-test suite")
    parser.add_argument(
        "--source",
        choices=["auto-file", "claude", "codex", "deepseek", "harness", "url", "local-corpus", "hf", "hf-download", "agentpile"],
        default="hf",
        help="Trajectory source type",
    )
    parser.add_argument("--path", help="File or directory path (for auto-file, claude, codex, deepseek, harness, local-corpus)")
    parser.add_argument("--url", help="Remote URL (for --source url)")
    parser.add_argument("--dataset", default="nebius/SWE-agent-trajectories", help="HF dataset repo or agentpile name")
    parser.add_argument("--config", default="auto", help="HF dataset config name (or 'auto')")
    parser.add_argument("--split", default="auto", help="HF dataset split name (or 'auto')")
    parser.add_argument("--limit", type=int, default=5, help="Max trajectories to audit")
    parser.add_argument("--offset", type=int, default=0, help="Start offset (for hf source)")
    parser.add_argument("--download-dir", default="./hf_downloads", help="Target directory for --source hf-download")
    parser.add_argument("--max-files", type=int, default=2, help="Max shard files to download for --source hf-download")
    parser.add_argument("--workers", type=int, default=2, help="Concurrent API workers")
    parser.add_argument("--output", help="Path to write incremental JSONL audit results")
    parser.add_argument("--resume", action="store_true", help="Skip run_ids already in --output")
    parser.add_argument("--redact", action="store_true", help="Mask API keys, emails, and OS usernames")
    parser.add_argument("--provider", default=DEFAULT_PROVIDER_ID, help="Provider preset ID (e.g. openrouter-raven-free, deepseek-direct, ollama-local, mock-heuristic)")
    parser.add_argument("--protocol", choices=["decisions", "chat_completions", "mock"], help="Override provider protocol")
    parser.add_argument("--endpoint", help="Override API endpoint URL")
    parser.add_argument("--model", help="Override model ID")
    parser.add_argument("--api-key", help="Override API key (prefer env vars)")
    args = parser.parse_args()

    if args.self_test:
        run_self_test()
        return

    if args.source == "hf-download":
        res = download_hf_dataset(args.dataset, args.download_dir, max_files=args.max_files)
        print(json.dumps(res, ensure_ascii=False, indent=2))
        return

    if args.source == "auto-file":
        if not args.path:
            parser.error("--path is required when --source auto-file")
        records = iter([parse_single_trajectory(Path(args.path).expanduser(), redact=args.redact)])
    elif args.source == "claude":
        records = iter_claude_code_sessions(args.path, limit=args.limit, redact=args.redact)
    elif args.source == "codex":
        records = iter_codex_cli_sessions(args.path, limit=args.limit, redact=args.redact)
    elif args.source == "deepseek":
        if not args.path:
            parser.error("--path is required when --source deepseek")
        records = iter_deepseek_sessions(args.path, limit=args.limit, redact=args.redact)
    elif args.source == "harness":
        if not args.path:
            parser.error("--path is required when --source harness")
        records = iter_harness_sessions(args.path, limit=args.limit, redact=args.redact)
    elif args.source == "url":
        if not args.url:
            parser.error("--url is required when --source url")
        records = iter_url_trajectories(args.url, limit=args.limit, redact=args.redact)
    elif args.source == "local-corpus":
        if not args.path:
            parser.error("--path is required when --source local-corpus")
        records = iter_local_corpus(args.path, limit=args.limit, redact=args.redact)
    elif args.source == "agentpile":
        records = iter_agentpile(args.dataset, limit=args.limit, redact=args.redact)
    else:
        records = iter_hf_dataset(
            dataset_repo=args.dataset,
            config=args.config,
            split=args.split,
            limit=args.limit,
            offset=args.offset,
            redact=args.redact,
        )

    provider = create_provider(
        provider_id=args.provider,
        protocol=args.protocol,
        model=args.model,
        endpoint=args.endpoint,
        api_key=args.api_key,
    )
    runner = BatchAuditRunner(
        provider=provider,
        rules=DEFAULT_AUDIT_RULES,
        workers=args.workers,
        output_path=args.output,
        resume=args.resume,
    )
    stats = runner.run(records)
    print(f"\nDone: {stats}")


if __name__ == "__main__":
    main()
