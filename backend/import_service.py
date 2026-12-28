"""Multi-format trajectory import parser for the workbench UI.

Parses single trajectories, JSON arrays, JSONL, multi-file uploads, local paths,
remote URLs and Hugging Face datasets into frontend detail payloads and
TrajectoryRecord objects. Persistence into the workspace database is handled
by the caller/server.
"""

from __future__ import annotations

import json
import re
import time
import urllib.error
import urllib.parse
from pathlib import Path
from typing import Any, Iterator

import trajlens as tl
from trajlens.parsers import _normalize_message_list

SUPPORTED_PATH_EXTS = (".json", ".jsonl", ".jsonl.gz", ".traj", ".parquet", ".txt", ".log")
HARD_MAX_ITEMS = 2000
MAX_FILES_PER_BATCH = 50
MAX_TEXT_CHARS_PER_FILE = 40_000_000

TRAJ_KEYS = (
    "multi_agent_trajectory",
    "trajectory",
    "messages",
    "board_messages",
    "chat_history",
    "group_chat",
    "steps",
    "state",
    "trace",
    "history",
    "events",
    "conversations",
    "traj",
    "dialogue",
    "dialog",
    "transcript",
    "interactions",
    "agent_messages",
    "sub_agent_trajectory",
    "subagents",
    "agents",
    "turns",
    "original_messages",
)
QA_PAIRS = (
    ("prompt", "response"),
    ("prompt", "completion"),
    ("question", "answer"),
    ("instruction", "output"),
    ("input", "output"),
)


def _clean_error(exc: Exception, secrets_list: list[str] | None = None) -> str:
    msg = str(exc) or exc.__class__.__name__
    for s in secrets_list or []:
        if s:
            msg = msg.replace(s, "***")
    return msg[:240]


def _maybe_json(val: Any) -> Any:
    if isinstance(val, str):
        s = val.strip()
        if s.startswith(("[", "{")):
            try:
                return json.loads(s)
            except Exception:
                return val
    return val


def _is_message_dict(item: Any) -> bool:
    if not isinstance(item, dict):
        return False
    if (
        "role" in item
        or ("from" in item and "value" in item)
        or ("type" in item and str(item.get("type")).lower() in ("human", "ai", "user", "assistant", "tool", "system", "message"))
    ):
        return True
    has_speaker = any(k in item and item.get(k) for k in ("agent", "sender", "author", "speaker", "actor", "name"))
    has_body = any(k in item for k in ("content", "text", "message", "body", "value"))
    return has_speaker and has_body


def _looks_like_message_list(arr: Any) -> bool:
    if not isinstance(arr, list) or not arr or len(arr) > 5000:
        return False
    sample = [x for x in arr[:50] if isinstance(x, dict)]
    if not sample:
        return False
    # Container objects (trajectory/messages/steps) are multi-trajectory rows, not messages.
    if any(any(k in m for k in ("trajectory", "messages", "steps", "conversations", "state")) for m in sample):
        return False
    return all(_is_message_dict(x) for x in arr)


def _state_messages(state: Any) -> list[dict[str, Any]] | None:
    if isinstance(state, list) and state and all(isinstance(x, dict) for x in state):
        if any("role" in x or "type" in x or "content" in x or "text" in x for x in state):
            return state
    if isinstance(state, dict):
        for k in ("messages", "input"):
            if isinstance(state.get(k), list):
                return _normalize_message_list(state[k])
        if isinstance(state.get("steps"), list):
            return _normalize_message_list(state["steps"])
    return None


def _extract_row_record(row: dict[str, Any], default_id: str, source_tag: str, redact: bool) -> tl.TrajectoryRecord:
    # The record id is assigned by the system (unique trj_xxx), while the
    # human-readable dataset name is preserved as metadata.source_name.
    source_name = str(
        row.get("instance_id")
        or row.get("trajectory_id")
        or row.get("run_id")
        or row.get("id")
        or default_id
    )
    run_id = tl.allocate_unique_id()
    traj_payload: Any = None
    for key in TRAJ_KEYS:
        if key not in row or row[key] is None:
            continue
        val = _maybe_json(row[key])
        if key == "state" and isinstance(val, dict):
            val = _state_messages(val) or val
        elif key in ("steps", "turns") and isinstance(val, list):
            val = val if val else None
        if isinstance(val, (list, dict)) and val:
            # `input` inside state can be a message list; steps dict wrapped for ATIF.
            traj_payload = {"steps": val} if key == "steps" and isinstance(val, list) and _looks_like_atif_steps(val) else val
            break

    if traj_payload is None:
        for pk, rk in QA_PAIRS:
            pv, rv = _maybe_json(row.get(pk)), _maybe_json(row.get(rk))
            if isinstance(pv, str) and pv.strip() and isinstance(rv, (str, int, float)):
                traj_payload = [
                    {"role": "user", "content": pv},
                    {"role": "assistant", "content": str(rv)},
                ]
                break

    if traj_payload is None:
        detected_cols = tl.detect_row_trajectory_columns(row)
        if detected_cols:
            val = _maybe_json(row[detected_cols[0]])
            if isinstance(val, (list, dict)) and val:
                traj_payload = val

    if traj_payload is None:
        # OpenAI Responses input list or top-level messages string fallback.
        if isinstance(row.get("input"), list):
            traj_payload = row["input"]
        else:
            raise ValueError("未找到可识别的轨迹字段（支持 multi_agent_trajectory / trajectory / messages / steps / state / conversations / history / prompt+response 等）")

    if isinstance(traj_payload, dict) and isinstance(traj_payload.get("messages"), list) and not traj_payload.get("info"):
        # Dataset row whose messages field is a dict wrapper: still fine via parse_single_trajectory.
        pass

    rec = tl.parse_single_trajectory(
        traj_payload,
        agent_hint="auto",
        redact=redact,
        run_id=run_id,
        source=source_tag,
        fallback_id=default_id,
    )
    rec.run_id = run_id
    tl.remember_source_name(rec.metadata, source_name)
    if row.get("model_name") or row.get("model"):
        rec.metadata.setdefault("model", str(row.get("model_name") or row.get("model")))
    if row.get("agent_name") or row.get("agent"):
        rec.metadata.setdefault("agent_name", str(row.get("agent_name") or row.get("agent")))
    if rec.agent_type in ("generic", "dataset") and row.get("model_name"):
        rec.agent_type = str(row.get("model_name"))
    for k in ("repo", "instance_id", "traj_id", "split", "cwd", "gitBranch"):
        v = row.get(k)
        if isinstance(v, str) and v.strip():
            rec.metadata.setdefault(k, v.strip())
    if isinstance(row.get("patch"), str) and row["patch"].strip():
        rec.metadata.setdefault("patch", row["patch"])
    ds_label = row.get("dataset") or row.get("dataset_name")
    if isinstance(ds_label, str) and ds_label.strip():
        rec.metadata.setdefault("dataset_source", ds_label.strip())
    if not rec.ground_truth_labels:
        labels = []
        for k in ("target", "exit_status", "label", "resolved", "reward"):
            if k in row and row[k] is not None and isinstance(row[k], (str, int, float, bool)):
                labels.append({"name": k, "value": row[k]})
        rec.ground_truth_labels = labels
    return rec


def _looks_like_atif_steps(val: list[Any]) -> bool:
    if not val or not isinstance(val[0], dict):
        return False
    first = val[0]
    if "steps" in first or "action" in first and "observation" in first:
        return True
    # Plain role/content steps parse fine as message lists too; only force ATIF when no role.
    return "role" not in first and ("tool_calls" in first or "thought" in first)


def _parse_one_item(obj: Any, default_id: str, source_tag: str, redact: bool) -> tl.TrajectoryRecord:
    obj = _maybe_json(obj)
    run_id = tl.allocate_unique_id()
    if isinstance(obj, list):
        if _looks_like_message_list(obj) or (obj and isinstance(obj[0], dict) and "from" in obj[0] and "value" in obj[0]):
            rec = tl.parse_single_trajectory(obj, run_id=run_id, source=source_tag, redact=redact)
            rec.run_id = run_id
            tl.remember_source_name(rec.metadata, default_id)
            return rec
        raise ValueError("数组不是单条消息列表，需要包装为 {messages: [...]} 或作为多轨迹数组解析")
    if not isinstance(obj, dict):
        raise ValueError("轨迹条目必须是 JSON 对象或消息数组")

    fmt = tl.detect_trajectory_format(obj)
    source_name = str(obj.get("instance_id") or obj.get("run_id") or obj.get("id") or default_id)
    explicit_id = run_id

    def _tag(rec: tl.TrajectoryRecord) -> tl.TrajectoryRecord:
        rec.run_id = run_id
        tl.remember_source_name(rec.metadata, source_name)
        return rec

    # Native format parsers (SWE-agent .traj, OpenHands, LangSmith, ATIF, DeepSeek, OpenAI Responses, ShareGPT, multi-agent boards).
    if fmt in ("swe_agent", "openhands", "langsmith", "atif", "otel_genai", "openai_responses", "deepseek", "multi_agent_board", "antigravity"):
        try:
            return _tag(tl.parse_single_trajectory(obj, run_id=explicit_id, source=source_tag, redact=redact))
        except Exception:
            pass

    # Dataset row or message container.
    for k in TRAJ_KEYS:
        if k in obj and obj[k] is not None:
            return _extract_row_record(obj, source_name, source_tag, redact)
    if any(pk in obj and rk in obj for pk, rk in QA_PAIRS):
        return _extract_row_record(obj, source_name, source_tag, redact)
    if obj.get("choices"):
        return _tag(tl.parse_single_trajectory(obj, run_id=explicit_id, source=source_tag, redact=redact))
    raise ValueError("未找到 trajectory / messages / steps / state / conversations / prompt+response 等字段")


def _record_to_detail(rec: tl.TrajectoryRecord, source_payload: Any, info_builder) -> dict[str, Any]:
    # Preserve raw original message objects (and their exact `role` values) whenever available.
    raw_msgs: list[dict[str, Any]] | None = None
    cand = source_payload
    if isinstance(cand, dict):
        cand = cand.get("messages")
        cand = _maybe_json(cand)
    if rec.format_detected == "multi_agent_board":
        raw_msgs = _state_messages(rec.state)
    elif rec.format_detected in ("codex_cli", "openai_responses") and isinstance(rec.state, dict) and isinstance(rec.state.get("input"), list):
        raw_msgs = rec.state["input"]
    else:
        if isinstance(cand, list) and cand and all(isinstance(m, dict) and "role" in m for m in cand[:50]) and _looks_like_message_list(cand):
            raw_msgs = cand
        if not raw_msgs and isinstance(rec.raw_state, list) and _looks_like_message_list(rec.raw_state):
            raw_msgs = rec.raw_state
        if not raw_msgs:
            raw_msgs = _state_messages(rec.state)
    if not raw_msgs:
        raw_msgs = [{"role": "user", "content": str(rec.raw_state)[:2000]}]

    return {
        "run_id": str(rec.run_id),
        "name": tl.display_name_of(rec),
        "agent_type": rec.agent_type,
        "source": rec.source,
        "format_detected": rec.format_detected,
        "state": raw_msgs,
        "info": info_builder(rec) if info_builder else {},
        "metadata": rec.metadata or {},
        "ground_truth_labels": rec.ground_truth_labels or [],
        "efficiency": {},
        "audit": None,
        "diagnosis": None,
        "translation": None,
        "manual_review": {"verdict": "pending", "notes": "", "bookmarks": {}, "updated_at": None},
    }


def _parse_text_items(
    text: str,
    prefix: str,
    source_tag: str,
    limit: int,
    redact: bool,
    warnings: list[str],
    filename_hint: str = "",
) -> Iterator[tuple[tl.TrajectoryRecord, Any]]:
    """Yield (record, original_item_payload) pairs from pasted or uploaded text with per-row fault isolation."""
    trimmed = (text or "").strip()
    if not trimmed:
        raise ValueError(f"{filename_hint or prefix} 内容为空")

    lname = filename_hint.lower()
    single_file = lname.endswith(".traj") and not lname.endswith(".jsonl")

    obj: Any = None
    parsed_whole = False
    if trimmed[0] in ("{", "["):
        try:
            obj = json.loads(trimmed)
            parsed_whole = True
        except json.JSONDecodeError:
            parsed_whole = False

    budget = limit if limit > 0 else HARD_MAX_ITEMS
    emitted = 0
    idx = 0

    def _emit(rec: tl.TrajectoryRecord, orig: Any):
        nonlocal emitted
        emitted += 1
        return rec, orig

    if parsed_whole:
        if isinstance(obj, dict):
            # Hugging Face datasets-server saved JSON ({rows: [{row: {...}}]}) or {items: [...]} / {data: [...]}.
            rows_wrap = None
            for key in ("rows", "items", "data", "results", "trajectories"):
                if isinstance(obj.get(key), list):
                    rows_wrap = obj[key]
                    if key == "rows" and rows_wrap and isinstance(rows_wrap[0], dict) and "row" in rows_wrap[0]:
                        rows_wrap = [r.get("row") for r in rows_wrap if isinstance(r, dict)]
                    break
            if rows_wrap is not None:
                for row in rows_wrap:
                    if emitted >= budget:
                        break
                    try:
                        rec = _parse_one_item(row, f"{prefix}#{idx}", source_tag, redact)
                        idx += 1
                        yield _emit(rec, _orig_messages_hint(row))
                    except Exception as exc:
                        warnings.append(f"{prefix} 第 {idx + 1} 条跳过：{_clean_error(exc)}")
                        idx += 1
                return
            if not single_file:
                try:
                    rec = _parse_one_item(obj, f"{prefix}-001", source_tag, redact)
                    yield _emit(rec, _orig_messages_hint(obj))
                    return
                except Exception as exc:
                    # A dict without trajectory keys could still be a map of id -> trajectory.
                    vals = list(obj.values())
                    if vals and all(isinstance(v, dict) for v in vals):
                        for k, v in obj.items():
                            if emitted >= budget:
                                break
                            try:
                                rec = _parse_one_item(v, f"{prefix}-{k}", source_tag, redact)
                                yield _emit(rec, _orig_messages_hint(v))
                            except Exception as inner:
                                warnings.append(f"{prefix}.{k} 跳过：{_clean_error(inner)}")
                        return
                    raise ValueError(f"无法解析为轨迹：{_clean_error(exc)}") from exc
            rec = tl.parse_single_trajectory(obj, run_id=tl.allocate_unique_id(), source=source_tag, redact=redact)
            tl.remember_source_name(rec.metadata, obj.get("instance_id") or obj.get("id") or obj.get("run_id") or f"{prefix}-001")
            yield _emit(rec, obj)
            return

        if isinstance(obj, list):
            if _looks_like_message_list(obj) or (obj and isinstance(obj[0], dict) and "from" in obj[0] and "value" in obj[0]):
                rec = tl.parse_single_trajectory(obj, run_id=tl.allocate_unique_id(), source=source_tag, redact=redact)
                tl.remember_source_name(rec.metadata, f"{prefix}-001")
                yield _emit(rec, obj)
                return
            for row in obj:
                if emitted >= budget:
                    break
                try:
                    rec = _parse_one_item(row, f"{prefix}#{idx}", source_tag, redact)
                    idx += 1
                    yield _emit(rec, _orig_messages_hint(row))
                except Exception as exc:
                    warnings.append(f"{prefix} 第 {idx + 1} 条跳过：{_clean_error(exc)}")
                    idx += 1
            return

    # JSONL / CLI event-stream fallback: line-by-line fault isolation.
    stream_events = tl.extract_json_events(text)
    if stream_events and tl.detect_trajectory_format(stream_events) == "agent_event_stream":
        rec = tl.parse_agent_event_stream(stream_events, redact=redact, run_id=tl.allocate_unique_id(), source=source_tag, fallback_id=prefix)
        tl.remember_source_name(rec.metadata, prefix)
        yield _emit(rec, rec.state)
        return

    raw_lines = [ln for ln in text.splitlines() if ln.strip()]
    if not raw_lines:
        raise ValueError("没有可解析的非空行")
    parsed_lines: list[Any] = []
    bad_first = 0
    for ln in raw_lines:
        try:
            parsed_lines.append(json.loads(ln))
        except json.JSONDecodeError:
            bad_first += 1
            if bad_first <= 5:
                warnings.append(f"{prefix} 跳过无法解析的 JSONL 行（长度 {len(ln)}）")
    if not parsed_lines:
        raise ValueError("JSONL 没有任何可解析的 JSON 行")

    fmt = tl.detect_trajectory_format(parsed_lines)
    has_row_containers = any(isinstance(x, dict) and any(k in x for k in ("trajectory", "messages", "conversations")) for x in parsed_lines[:5])
    if not has_row_containers and (fmt in ("codex_cli", "codebuddy_cli", "claude_code", "antigravity", "openhands", "otel_genai") or (fmt == "deepseek" and "messages" not in parsed_lines[0])):
        try:
            rec = tl.parse_single_trajectory(parsed_lines, agent_hint=fmt if fmt != "generic" else "auto", run_id=tl.allocate_unique_id(), source=source_tag, redact=redact)
            tl.remember_source_name(rec.metadata, f"{prefix}-001")
            yield _emit(rec, parsed_lines)
            return
        except Exception:
            pass

    for i, row in enumerate(parsed_lines):
        if emitted >= budget:
            break
        try:
            rec = _parse_one_item(row, f"{prefix}#{i}", source_tag, redact)
            yield _emit(rec, _orig_messages_hint(row))
        except Exception as exc:
            warnings.append(f"{prefix} 第 {i + 1} 行跳过：{_clean_error(exc)}")


def _orig_messages_hint(row: Any) -> Any:
    """Pick the raw message array from a row so role/content stay byte-faithful in detail.state."""
    if isinstance(row, dict):
        for k in ("messages", "trajectory", "dialogue", "turns"):
            v = _maybe_json(row.get(k))
            if isinstance(v, list) and v and all(isinstance(m, dict) and "role" in m for m in v[:20]):
                return v
    return row


def _iter_path_files(root: Path) -> list[Path]:
    if root.is_file():
        return [root]
    return sorted(
        p for p in root.rglob("*")
        if p.is_file() and (p.name.lower().endswith(SUPPORTED_PATH_EXTS))
    )


def normalize_hf_repo_id(raw: str) -> str:
    s = (raw or "").strip()
    if not s:
        raise ValueError("请输入 Hugging Face 数据集名称，例如 nebius/SWE-agent-trajectories")
    if s.startswith("http://") or s.startswith("https://"):
        parsed = urllib.parse.urlparse(s)
        parts = [p for p in parsed.path.split("/") if p]
        if "datasets" in parts:
            i = parts.index("datasets")
            parts = parts[i + 1 :]
        if len(parts) >= 2:
            return f"{parts[0]}/{parts[1]}"
        if len(parts) == 1:
            return parts[0]
        raise ValueError(f"无法从链接中识别数据集仓库名：{s}")
    s = s.strip("/")
    if not re.match(r"^[A-Za-z0-9_.-]+(/[A-Za-z0-9_.-]+)?$", s):
        raise ValueError(f"数据集名称格式不正确：{s}（应为 owner/name）")
    return s


def _clamped_limit(body: dict[str, Any], default: int) -> int:
    try:
        lim = int(body.get("limit", default))
    except Exception:
        lim = default
    if lim <= 0:
        return default
    return min(lim, HARD_MAX_ITEMS)


def parse_import_request_with_records(body: dict[str, Any], info_builder=None) -> tuple[dict[str, Any], list[tl.TrajectoryRecord]]:
    t0 = time.time()
    mode = str(body.get("mode") or "paste").strip().lower()
    redact = bool(body.get("redact", False))
    warnings: list[str] = []
    records_pairs: list[tuple[tl.TrajectoryRecord, Any]] = []
    source_kind = mode

    def _collect(iterable, cap: int, scope_label: str):
        nonlocal records_pairs
        count = 0
        it = iter(iterable)
        while count < cap and len(records_pairs) < HARD_MAX_ITEMS:
            try:
                pair = next(it)
            except StopIteration:
                break
            except Exception as exc:
                warnings.append(f"{scope_label} 解析中断：{_clean_error(exc)}")
                break
            if pair is None:
                continue
            records_pairs.append(pair)
            count += 1

    if mode == "paste":
        text = str(body.get("text") or "")
        if not text.strip():
            raise ValueError("请粘贴单条轨迹 JSON、消息数组，或批量 JSONL 内容")
        limit = _clamped_limit(body, HARD_MAX_ITEMS)
        src_tag = "paste:import"
        # Use unique prefix so two imports do not collide with earlier local sessions.
        stamp = hex(int(time.time() * 1000))[-6:]
        prefix = str(body.get("id_prefix") or f"local-{stamp}")
        _collect(_parse_text_items(text, prefix, src_tag, limit, redact, warnings, "paste.json"), limit, "粘贴内容")
        if not records_pairs and warnings:
            raise ValueError(warnings[0])
        source_kind = "paste"

    elif mode in ("file_text", "file"):
        files = body.get("files")
        if not isinstance(files, list) or not files:
            # Legacy fallback: single raw text + optional filename
            txt = str(body.get("text") or "")
            if not txt.strip():
                raise ValueError("请先选择轨迹文件，或切换到「单条 / 粘贴」粘贴内容")
            files = [{"name": str(body.get("filename") or "import.jsonl"), "text": txt}]
        files = files[:MAX_FILES_PER_BATCH]
        limit = _clamped_limit(body, HARD_MAX_ITEMS)
        stamp = hex(int(time.time() * 1000))[-6:]
        budget = limit
        for fi, f in enumerate(files):
            if len(records_pairs) >= budget:
                break
            if not isinstance(f, dict):
                continue
            name = str(f.get("name") or f"file-{fi + 1}.jsonl")
            text = str(f.get("text") or "")
            if len(text) > MAX_TEXT_CHARS_PER_FILE:
                warnings.append(f"{name} 超过单文件文本读取上限（{MAX_TEXT_CHARS_PER_FILE // 1_000_000}MB），已跳过；大文件请改用本地路径导入")
                continue
            stem = re.sub(r"[^A-Za-z0-9_.-]+", "_", Path(name).stem)[:48] or f"f{fi + 1}"
            prefix = f"{stem}-{stamp}" if len(files) > 1 else f"{stem}"
            try:
                per_file_cap = max(1, budget - len(records_pairs))
                _collect(
                    _parse_text_items(text, prefix, f"local:file:{name}", per_file_cap, redact, warnings, name),
                    per_file_cap,
                    name,
                )
            except Exception as exc:
                warnings.append(f"{name} 解析失败：{_clean_error(exc)}")
        if not records_pairs:
            raise ValueError(warnings[0] if warnings else "所选文件中没有可识别的轨迹数据")
        source_kind = "file_text"

    elif mode == "local_path":
        raw_path = str(body.get("path") or "").strip().strip('"').strip("'")
        if not raw_path:
            raise ValueError("请输入本机轨迹文件或文件夹路径")
        p = Path(raw_path).expanduser()
        if not p.exists():
            raise ValueError(f"路径不存在：{p}")
        limit = _clamped_limit(body, 100)
        redact_flag = redact
        files = _iter_path_files(p)
        if not files:
            raise ValueError("该目录下未找到 .json / .jsonl / .traj 轨迹文件")
        stamp = hex(int(time.time() * 1000))[-6:]
        for f in files:
            if len(records_pairs) >= limit:
                break
            remaining = limit - len(records_pairs)
            try:
                # iter_local_corpus handles Parquet (if pyarrow available), JSONL sessions, .traj and .json.
                src_tag = f"local-path:{f.name}"
                force_harness = bool(body.get("force_harness", False))
                it = tl.iter_local_corpus(f, limit=remaining, redact=redact_flag, force_harness=force_harness)
                _collect(((r, None) for r in it), remaining, f.name)
            except Exception as exc:
                msg = _clean_error(exc)
                if f.suffix.lower() == ".parquet" and "pyarrow" in msg.lower():
                    msg = "读取 Parquet 需要安装 pyarrow，或直接改用 Hugging Face 在线导入"
                warnings.append(f"{f.name} 跳过：{msg}")
        if not records_pairs:
            raise ValueError(warnings[0] if warnings else "未从指定路径读取到有效轨迹")
        # Attach clean filename dataset label for items without one.
        for rec, _ in records_pairs:
            rec.metadata.setdefault("dataset_source", p.stem if p.is_file() else p.name)
        source_kind = "local_path"

    elif mode == "url":
        url = str(body.get("url") or "").strip()
        if not url:
            raise ValueError("请输入远程轨迹文件 URL（http/https）")
        if re.match(r"^https?://huggingface\.co/datasets/[^/]+/[^/?#]+/?$", url):
            mode = "hf"
            body = {**body, "dataset": url}
        else:
            limit = _clamped_limit(body, 50)
            try:
                it = tl.iter_url_trajectories(url, limit=limit, redact=redact)
                _collect(((r, None) for r in it), limit, "远程文件")
            except Exception as exc:
                msg = _clean_error(exc)
                if "pyarrow" in msg.lower():
                    msg = "远程文件为 Parquet，当前环境未安装 pyarrow；请改用「Hugging Face 数据集」在线导入"
                raise ValueError(f"从 URL 拉取解析失败：{msg}") from exc
            if not records_pairs:
                raise ValueError("该 URL 返回的内容中没有可识别的轨迹")
            source_kind = "url"

    if mode == "hf":
        repo = normalize_hf_repo_id(str(body.get("dataset") or ""))
        config = str(body.get("config") or "auto").strip() or "auto"
        split = str(body.get("split") or "auto").strip() or "auto"
        traj_column = str(body.get("column") or body.get("traj_column") or "").strip()
        eff_column = None if not traj_column or traj_column == "auto" else traj_column
        try:
            offset = max(0, int(body.get("offset", 0)))
        except Exception:
            offset = 0
        limit = _clamped_limit(body, 20)
        hf_token = (str(body.get("hf_token") or "").strip() or None)
        base_url = (str(body.get("base_url") or "").strip() or None)

        kwargs: dict[str, Any] = dict(
            config=config,
            split=split,
            limit=limit,
            offset=offset,
            redact=redact,
            hf_token=hf_token,
            traj_column=eff_column,
        )
        if base_url:
            # Supported on updated iter_hf_dataset; pass only if non-default.
            kwargs["base_url"] = base_url
        try:
            it = tl.iter_hf_dataset(repo, **kwargs)
            _collect(((r, None) for r in it), limit, repo)
        except urllib.error.HTTPError as exc:
            detail_msg = ""
            try:
                raw_err = exc.read().decode("utf-8", errors="ignore")[:300]
                parsed_err = json.loads(raw_err)
                detail_msg = str(parsed_err.get("error") or raw_err)
            except Exception:
                pass
            if exc.code in (401, 403):
                raise ValueError(f"Hugging Face 数据集无访问权限（HTTP {exc.code}）。若为私有/受限数据集，请填写有效的 HF Token。{detail_msg}") from exc
            raise ValueError(f"Hugging Face 数据集拉取失败（HTTP {exc.code}）：{detail_msg or '请检查仓库名、config 与 split 是否正确'}") from exc
        except Exception as exc:
            raise ValueError(f"Hugging Face 数据集导入失败：{_clean_error(exc, [hf_token] if hf_token else [])}") from exc

        if not records_pairs:
            raise ValueError(warnings[0] if warnings else f"未从 {repo}（config={config}, split={split}, offset={offset}）读取到数据行")
        for rec, _ in records_pairs:
            rec.metadata["dataset_source"] = repo
            if config != "auto":
                rec.metadata.setdefault("hf_config", config)
            if split != "auto":
                rec.metadata.setdefault("hf_split", split)
            if offset:
                rec.metadata.setdefault("hf_offset", offset)
            if not rec.format_detected or rec.format_detected == "generic":
                # Surface the detected parser format even when row-level heuristic returned generic.
                rec.metadata.setdefault("hf_repo", repo)
        source_kind = "hf"
        # Annotate actual config/split in response for user feedback.
        extra_info = {"repo": repo, "requested_config": config, "requested_split": split, "column": traj_column or "auto"}
    elif mode not in ("paste", "file_text", "file", "local_path", "url", "hf"):
        raise ValueError(f"不支持的导入方式：{mode}")

    # Every record carries a system-assigned unique id (trj_xxx); names are kept
    # in metadata.  This loop only guarantees batch-level uniqueness as a safety net.
    seen: set[str] = set()
    trajectories: list[dict[str, Any]] = []
    summaries: list[dict[str, Any]] = []
    format_counts: dict[str, int] = {}
    for i, (rec, src_payload) in enumerate(records_pairs):
        rid = str(rec.run_id or "").strip()
        if not rid or not tl.is_unique_trajectory_id(rid):
            # Legacy source without an allocated id: keep the name as metadata.
            tl.remember_source_name(rec.metadata, rid)
            rid = tl.allocate_unique_id(seen)
        elif rid in seen:
            rid = tl.allocate_unique_id(seen)
        seen.add(rid)
        rec.run_id = rid
        detail = _record_to_detail(rec, src_payload, info_builder)
        trajectories.append(detail)
        fmt = str(rec.format_detected or "auto")
        format_counts[fmt] = format_counts.get(fmt, 0) + 1
        summaries.append({
            "run_id": rid,
            "name": tl.display_name_of(rec),
            "format_detected": fmt,
            "agent_type": rec.agent_type,
            "steps": len(detail["state"]),
            "local": True,
        })

    if len(trajectories) >= HARD_MAX_ITEMS:
        warnings.append(f"单次最多导入 {HARD_MAX_ITEMS} 条以保护界面流畅性，其余可用 offset/分批导入")

    resp: dict[str, Any] = {
        "ok": True,
        "source_kind": source_kind,
        "count": len(trajectories),
        "trajectories": trajectories,
        "summaries": summaries,
        "format_counts": format_counts,
        "warnings": warnings[:12],
        "warning_count": len(warnings),
        "elapsed_ms": round((time.time() - t0) * 1000),
    }
    if source_kind == "hf":
        resp["hf"] = extra_info
    return resp, [rec for rec, _ in records_pairs]


def parse_import_request(body: dict[str, Any], info_builder=None) -> dict[str, Any]:
    resp, _ = parse_import_request_with_records(body, info_builder=info_builder)
    return resp
