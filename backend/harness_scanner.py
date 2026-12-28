"""Cross-platform read-only detector and session scanner for local Agent Harnesses.

Safely discovers locally installed CLI / agent harnesses (Antigravity CLI,
Gemini CLI, Grok Build, OpenCode, Pi, MiniMax Code, Kimi Code,
DeepSeek Harness, ZCode, Codex CLI, Claude Code, CodeBuddy CLI) and enumerates
their local session files with strict root containment.
"""

from __future__ import annotations

import datetime as dt
import json
import os
import shutil
import sys
from pathlib import Path
from typing import Any

MAX_SCAN_FILES = 120
MAX_FILE_BYTES = 25 * 1024 * 1024
SKIP_FILENAMES = {
    "settings.json",
    "settings.local.json",
    "config.json",
    "auth.json",
    "package.json",
    "package-lock.json",
    "tsconfig.json",
    "credentials.json",
    "mcp.json",
    "history.jsonl",
    "version.json",
    "state.json",
    "workspace.json",
}


def _resolve_home(home_override: Path | None = None) -> Path:
    if home_override is not None:
        return Path(home_override).expanduser()
    env_home = os.environ.get("TRAJLENS_HARNESS_HOME", "").strip()
    if env_home:
        return Path(env_home).expanduser()
    return Path.home()


def _platform_app_roots(
    home: Path,
    app_name: str,
    use_override: bool,
    mac_app: str = "",
    win_local: str | tuple[str, ...] = (),
    msix_prefixes: tuple[str, ...] = (),
) -> list[Path]:
    """Return candidate desktop app config/install roots (sandboxed to home when overridden)."""
    win_locals = (win_local,) if isinstance(win_local, str) and win_local else tuple(win_local or ())
    roots: list[Path] = []
    seen: set[str] = set()

    def _push(p: Path) -> None:
        key = str(p).lower()
        if key not in seen:
            seen.add(key)
            roots.append(p)

    def _scan_msix(packages_dir: Path) -> None:
        if not msix_prefixes or not packages_dir.is_dir():
            return
        try:
            for entry in packages_dir.iterdir():
                if not entry.is_dir():
                    continue
                nm_low = entry.name.lower()
                if any(nm_low.startswith(pref.lower()) for pref in msix_prefixes):
                    # Prefer LocalCache/Roaming/<app_name> (where sessions & configs live)
                    _push(entry / "LocalCache" / "Roaming" / app_name)
                    _push(entry / "LocalCache" / "Local" / app_name)
                    _push(entry)
        except OSError:
            pass

    if use_override:
        _scan_msix(home / "AppData" / "Local" / "Packages")
        _push(home / "AppData" / "Roaming" / app_name)
        for sub in win_locals:
            _push(home / "AppData" / "Local" / sub)
        _push(home / ".config" / app_name)
        _push(home / f".{app_name.lower()}-desktop")
        return roots

    if sys.platform == "win32":
        appdata = os.environ.get("APPDATA", "").strip()
        roaming_base = Path(appdata) if appdata else (home / "AppData" / "Roaming")
        localappdata = os.environ.get("LOCALAPPDATA", "").strip()
        local_base = Path(localappdata) if localappdata else (home / "AppData" / "Local")
        _scan_msix(local_base / "Packages")
        _push(roaming_base / app_name)
        for sub in win_locals:
            _push(local_base / sub)
    elif sys.platform == "darwin":
        _push(home / "Library" / "Application Support" / app_name)
        if mac_app:
            _push(Path("/Applications") / mac_app)
    else:
        xdg = os.environ.get("XDG_CONFIG_HOME", "").strip()
        _push((Path(xdg) if xdg else home / ".config") / app_name)
    return roots


def _has_env_home_override(home_override: Path | None = None) -> bool:
    return home_override is not None or bool(os.environ.get("TRAJLENS_HARNESS_HOME", "").strip())


def _harness_defs(home_override: Path | None = None) -> list[dict[str, Any]]:
    home = _resolve_home(home_override)
    use_override = _has_env_home_override(home_override)

    agy_app_roots = _platform_app_roots(
        home,
        "Antigravity",
        use_override,
        mac_app="Antigravity.app",
        win_local=("Programs/Antigravity", "Antigravity"),
        msix_prefixes=("Antigravity_", "Google.Antigravity_"),
    )
    codex_app_roots = _platform_app_roots(
        home,
        "Codex",
        use_override,
        mac_app="Codex.app",
        win_local=("Programs/Codex", "Codex"),
        msix_prefixes=("OpenAI.Codex_", "Codex_"),
    )
    claude_app_roots = _platform_app_roots(
        home,
        "Claude",
        use_override,
        mac_app="Claude.app",
        win_local=("AnthropicClaude", "Claude", "Programs/Claude", "Programs/claude-desktop"),
        msix_prefixes=("Claude_", "Anthropic"),
    )
    claude_start_menu: list[Path] = []
    if sys.platform == "win32" and not use_override:
        appdata = os.environ.get("APPDATA", "").strip()
        sm_base = (Path(appdata) if appdata else home / "AppData" / "Roaming") / "Microsoft" / "Windows" / "Start Menu" / "Programs"
        claude_start_menu = [sm_base / "Claude.lnk", sm_base / "Anthropic" / "Claude.lnk"]
    agy_match = lambda p: p.name.lower() != "transcript_full.jsonl" and (
        p.name.lower() == "transcript.jsonl"
        or "sessions" in p.parts
        or p.name.lower().startswith("session")
    )

    return [
        {
            "id": "antigravity_app",
            "kind": "desktop",
            "name": "Antigravity APP",
            "description": "Google Antigravity 桌面客户端（~/.gemini/antigravity/brain）",
            "homepage": "https://antigravity.google",
            "cli_names": (),
            "launch_cmd": "",
            "config_roots": [home / ".gemini" / "antigravity", *agy_app_roots],
            "session_roots": [home / ".gemini" / "antigravity" / "brain"],
            "exts": (".jsonl", ".json"),
            "include_logs_dir": True,
            "match_fn": agy_match,
            "formats": ["JSONL", "JSON"],
        },
        {
            "id": "antigravity_cli",
            "kind": "cli",
            "name": "Antigravity CLI",
            "description": "Google Antigravity 终端命令行（~/.antigravity）",
            "homepage": "https://antigravity.google",
            "cli_names": ("agy", "antigravity"),
            "launch_cmd": "agy",
            "config_roots": [home / ".antigravity", home / ".config" / "antigravity-cli"],
            "session_roots": [home / ".antigravity" / "sessions", home / ".config" / "antigravity-cli" / "sessions"],
            "fallback_session_roots": [home / ".gemini" / "antigravity" / "brain"],
            "exts": (".jsonl", ".json"),
            "include_logs_dir": True,
            "match_fn": agy_match,
            "formats": ["JSONL", "JSON"],
        },
        {
            "id": "gemini_cli",
            "kind": "cli",
            "name": "Gemini CLI",
            "description": "Google 终端编程智能体（~/.gemini/tmp）",
            "homepage": "https://github.com/google-gemini/gemini-cli",
            "cli_names": ("gemini",),
            "launch_cmd": "gemini",
            "config_roots": [home / ".gemini" / "settings.json", home / ".gemini" / "tmp"],
            "session_roots": [home / ".gemini" / "tmp"],
            "exts": (".json", ".jsonl"),
            "match_fn": lambda p: p.name.startswith("session-") or "chats" in p.parts,
            "formats": ["JSON"],
        },
        {
            "id": "grok_build",
            "kind": "cli",
            "name": "Grok Build",
            "description": "xAI Grok 编程智能体（~/.grok/sessions）",
            "homepage": "https://x.ai",
            "cli_names": ("grok", "grok-build"),
            "launch_cmd": "grok",
            "config_roots": [home / ".grok", home / ".grok-build", home / ".config" / "grok"],
            "session_roots": [home / ".grok" / "sessions", home / ".grok-build" / "sessions", home / ".grok"],
            "exts": (".jsonl", ".json"),
            "formats": ["JSONL", "JSON"],
        },
        {
            "id": "opencode",
            "kind": "cli",
            "name": "OpenCode",
            "description": "开源终端编程智能体（~/.local/share/opencode）",
            "homepage": "https://opencode.ai",
            "cli_names": ("opencode",),
            "launch_cmd": "opencode",
            "config_roots": [home / ".local" / "share" / "opencode", home / ".opencode", home / ".config" / "opencode"],
            "session_roots": [home / ".local" / "share" / "opencode" / "storage" / "session", home / ".opencode" / "sessions", home / ".opencode"],
            "exts": (".json", ".jsonl"),
            "formats": ["JSON", "JSONL"],
        },
        {
            "id": "pi",
            "kind": "cli",
            "name": "Pi",
            "description": "轻量终端编程智能体（~/.pi/agent/sessions）",
            "homepage": "https://pi.dev",
            "cli_names": ("pi",),
            "launch_cmd": "pi",
            "config_roots": [home / ".pi", home / ".config" / "pi"],
            "session_roots": [home / ".pi" / "agent" / "sessions", home / ".pi" / "sessions"],
            "exts": (".jsonl", ".json"),
            "formats": ["JSONL", "JSON"],
        },
        {
            "id": "minimax_code",
            "kind": "cli",
            "name": "MiniMax Code",
            "description": "MiniMax 终端编程智能体（~/.minimax/sessions）",
            "homepage": "https://www.minimaxi.com",
            "cli_names": ("mcode", "minimax-code", "minimax"),
            "launch_cmd": "mcode",
            "config_roots": [home / ".minimax", home / ".minimax-code", home / ".config" / "minimax"],
            "session_roots": [home / ".minimax" / "sessions", home / ".minimax-code" / "sessions", home / ".minimax" / "projects"],
            "exts": (".jsonl", ".json"),
            "formats": ["JSONL", "JSON"],
        },
        {
            "id": "kimi_code",
            "kind": "cli",
            "name": "Kimi Code",
            "description": "Moonshot Kimi 终端编程智能体（~/.kimi/sessions）",
            "homepage": "https://kimi.moonshot.cn",
            "cli_names": ("kimi", "kimi-code"),
            "launch_cmd": "kimi",
            "config_roots": [home / ".kimi", home / ".config" / "kimi"],
            "session_roots": [home / ".kimi" / "sessions", home / ".kimi" / "projects", home / ".kimi" / "history"],
            "exts": (".jsonl", ".json"),
            "formats": ["JSONL", "JSON"],
        },
        {
            "id": "deepseek_harness",
            "kind": "cli",
            "name": "DeepSeek Harness",
            "description": "DeepSeek 智能体执行框架（~/.deepseek/sessions）",
            "homepage": "https://www.deepseek.com",
            "cli_names": ("dsh", "deepseek-harness", "deepseek"),
            "launch_cmd": "dsh web",
            "config_roots": [home / ".deepseek", home / ".deepseek-harness", home / ".config" / "deepseek"],
            "session_roots": [home / ".deepseek" / "sessions", home / ".deepseek" / "trajectories", home / ".deepseek-harness" / "sessions"],
            "exts": (".jsonl", ".json", ".traj"),
            "formats": ["JSONL", "JSON", "TRAJ"],
        },
        {
            "id": "zcode",
            "kind": "cli",
            "name": "ZCode",
            "description": "ZCode 终端编程智能体（~/.zcode/sessions）",
            "homepage": "https://zcode.z.ai",
            "cli_names": ("zcode",),
            "launch_cmd": "zcode",
            "config_roots": [home / ".zcode", home / ".config" / "zcode"],
            "session_roots": [home / ".zcode" / "sessions", home / ".zcode" / "projects", home / ".zcode" / "history"],
            "exts": (".jsonl", ".json"),
            "formats": ["JSONL", "JSON"],
        },
        {
            "id": "codex_desktop",
            "kind": "desktop",
            "name": "Codex Desktop",
            "description": "OpenAI Codex 桌面客户端",
            "homepage": "https://openai.com/codex",
            "cli_names": (),
            "launch_cmd": "",
            "config_roots": [*codex_app_roots, home / ".codex-desktop"],
            "session_roots": [*(r / "sessions" for r in codex_app_roots), home / ".codex-desktop" / "sessions"],
            "fallback_session_roots": [home / ".codex" / "sessions", home / ".codex" / "archived_sessions"],
            "exts": (".jsonl", ".json"),
            "formats": ["JSONL", "JSON"],
        },
        {
            "id": "codex_cli",
            "kind": "cli",
            "name": "Codex CLI",
            "description": "OpenAI 终端编程智能体（~/.codex/sessions）",
            "homepage": "https://github.com/openai/codex",
            "cli_names": ("codex",),
            "launch_cmd": "codex",
            "config_roots": [home / ".codex"],
            "session_roots": [home / ".codex" / "sessions", home / ".codex" / "archived_sessions"],
            "exts": (".jsonl",),
            "formats": ["JSONL"],
        },
        {
            "id": "claude_desktop",
            "kind": "desktop",
            "name": "Claude Desktop",
            "description": "Anthropic Claude 桌面客户端",
            "homepage": "https://claude.ai/download",
            "cli_names": (),
            "launch_cmd": "",
            "config_roots": [*claude_app_roots, *claude_start_menu, home / ".claude-desktop"],
            "session_roots": [
                *(r / "local-agent-mode-sessions" for r in claude_app_roots),
                *(r / "sessions" for r in claude_app_roots),
                *(r / "claude-code-sessions" for r in claude_app_roots),
                *(r / "projects" for r in claude_app_roots),
                home / ".claude-desktop" / "sessions",
            ],
            "exts": (".jsonl", ".json"),
            "formats": ["JSONL", "JSON"],
        },
        {
            "id": "claude_code",
            "kind": "cli",
            "name": "Claude Code",
            "description": "Anthropic 官方终端编程智能体（~/.claude/projects）",
            "homepage": "https://docs.anthropic.com/en/docs/claude-code",
            "cli_names": ("claude",),
            "launch_cmd": "claude",
            "config_roots": [home / ".claude"],
            "session_roots": [home / ".claude" / "projects"],
            "exts": (".jsonl",),
            "formats": ["JSONL"],
        },
        {
            "id": "codebuddy_cli",
            "kind": "cli",
            "name": "CodeBuddy CLI",
            "description": "CodeBuddy 终端编程智能体（~/.codebuddy/projects）",
            "homepage": "https://www.codebuddy.ai",
            "cli_names": ("codebuddy", "codebuddy-code", "cbc"),
            "launch_cmd": "codebuddy",
            "config_roots": [home / ".codebuddy"],
            "session_roots": [home / ".codebuddy" / "projects"],
            "exts": (".jsonl",),
            "formats": ["JSONL"],
        },
    ]


def _get_harness_def(harness_id: str, home_override: Path | None = None) -> dict[str, Any] | None:
    hid = str(harness_id or "").strip().lower()
    for d in _harness_defs(home_override):
        if d["id"] == hid:
            return d
    return None


def _is_candidate_session(path: Path, spec: dict[str, Any]) -> bool:
    name_low = path.name.lower()
    if name_low in SKIP_FILENAMES or name_low.startswith("statsig"):
        return False
    exts = tuple(e.lower() for e in spec.get("exts") or ())
    if exts and not any(name_low.endswith(ext) for ext in exts):
        return False
    match_fn = spec.get("match_fn")
    if callable(match_fn):
        try:
            if not match_fn(path):
                return False
        except Exception:
            return False
    try:
        st = path.stat()
    except OSError:
        return False
    return 0 < st.st_size <= MAX_FILE_BYTES


def _effective_session_roots(spec: dict[str, Any], include_fallback: bool = False) -> list[Path]:
    roots = list(spec.get("session_roots") or [])
    if include_fallback:
        for r in spec.get("fallback_session_roots") or []:
            if r not in roots:
                roots.append(r)
    return roots


def _iter_session_files(
    spec: dict[str, Any],
    limit: int = MAX_SCAN_FILES,
    include_fallback: bool = False,
) -> list[Path]:
    found: list[tuple[float, Path]] = []
    seen: set[str] = set()
    skip_dirs = {"node_modules", ".git", "__pycache__", "cache", "Cache", "subagents_cache"}
    if not spec.get("include_logs_dir"):
        skip_dirs.add("logs")
    for root in _effective_session_roots(spec, include_fallback=include_fallback):
        if not root.is_dir():
            continue
        try:
            for dirpath, dirnames, filenames in os.walk(root):
                # Skip noisy cache / node_modules dirs
                dirnames[:] = [d for d in dirnames if d not in skip_dirs]
                dp = Path(dirpath)
                for fn in filenames:
                    fp = dp / fn
                    if not _is_candidate_session(fp, spec):
                        continue
                    try:
                        resolved = str(fp.resolve())
                    except OSError:
                        continue
                    if resolved in seen:
                        continue
                    seen.add(resolved)
                    try:
                        mtime = fp.stat().st_mtime
                    except OSError:
                        continue
                    found.append((mtime, fp))
                    if len(found) >= MAX_SCAN_FILES * 2:
                        break
                if len(found) >= MAX_SCAN_FILES * 2:
                    break
        except OSError:
            continue
    found.sort(key=lambda item: item[0], reverse=True)
    return [p for _, p in found[: max(1, min(limit, MAX_SCAN_FILES))]]


def _extract_preview(path: Path) -> str:
    try:
        with path.open("r", encoding="utf-8", errors="ignore") as f:
            head = f.read(16_384)
    except OSError:
        return ""
    if not head.strip():
        return ""
    if path.name.lower().endswith(".jsonl"):
        for line in head.splitlines()[:12]:
            line = line.strip()
            if not line.startswith("{"):
                continue
            try:
                obj = json.loads(line)
            except Exception:
                continue
            text = _pick_text_from_obj(obj)
            if text:
                return _clip(text, 96)
    elif path.name.lower().endswith((".json", ".traj")):
        try:
            obj = json.loads(head)
            if isinstance(obj, list) and obj:
                for item in obj[:6]:
                    text = _pick_text_from_obj(item)
                    if text:
                        return _clip(text, 96)
            elif isinstance(obj, dict):
                text = _pick_text_from_obj(obj)
                if text:
                    return _clip(text, 96)
        except Exception:
            pass
    for line in head.splitlines()[:8]:
        s = line.strip()
        if s and not s.startswith(("{", "[", "<")):
            return _clip(s, 96)
    return ""


def _pick_text_from_obj(obj: Any) -> str:
    if not isinstance(obj, dict):
        return ""
    msg = obj.get("message") if isinstance(obj.get("message"), dict) else None
    if msg:
        c = msg.get("content")
        t = _flatten_content(c)
        if t:
            return t
    payload = obj.get("payload") if isinstance(obj.get("payload"), dict) else None
    if payload:
        t = _flatten_content(payload.get("content") or payload.get("message") or payload.get("text"))
        if t:
            return t
    for key in ("content", "text", "prompt", "query", "summary", "title"):
        t = _flatten_content(obj.get(key))
        if t:
            return t
    return ""


def _flatten_content(val: Any) -> str:
    if isinstance(val, str):
        return val.strip()
    if isinstance(val, list):
        for item in val:
            if isinstance(item, str) and item.strip():
                return item.strip()
            if isinstance(item, dict):
                t = item.get("text") or item.get("content")
                if isinstance(t, str) and t.strip():
                    return t.strip()
    return ""


def _clip(text: str, max_len: int) -> str:
    clean = " ".join(str(text or "").split())
    return clean if len(clean) <= max_len else clean[: max_len - 1].rstrip() + "…"


def detect_harnesses(home_override: Path | None = None) -> list[dict[str, Any]]:
    """Detect locally installed Agent Harnesses and count available session files."""
    use_override = _has_env_home_override(home_override)
    results: list[dict[str, Any]] = []
    for spec in _harness_defs(home_override):
        cli_names = tuple(spec.get("cli_names") or ())
        cli_name = cli_names[0] if cli_names else ""
        cli_path = ""
        if cli_names and not use_override:
            for cand in cli_names:
                found_bin = shutil.which(cand)
                if found_bin:
                    cli_name = cand
                    cli_path = found_bin
                    break
        existing_cfg = [str(p) for p in spec.get("config_roots") or [] if p.exists()]
        existing_sessions = [str(p) for p in spec.get("session_roots") or [] if p.exists()]
        installed = bool(cli_path or existing_cfg or existing_sessions)
        session_files = _iter_session_files(spec, limit=MAX_SCAN_FILES, include_fallback=installed) if installed else []
        results.append({
            "id": spec["id"],
            "kind": spec.get("kind", "cli"),
            "name": spec["name"],
            "description": spec["description"],
            "homepage": spec["homepage"],
            "cli_name": cli_name,
            "cli_path": cli_path,
            "launch_cmd": str(spec.get("launch_cmd") or cli_name),
            "installed": installed,
            "detected_paths": existing_sessions or existing_cfg,
            "session_roots": [str(p) for p in _effective_session_roots(spec, include_fallback=installed)],
            "session_count": len(session_files),
            "formats": list(spec.get("formats") or []),
        })
    return results


def list_harness_sessions(
    harness_id: str,
    limit: int = 60,
    home_override: Path | None = None,
) -> dict[str, Any]:
    """List local session files for a specific Harness."""
    spec = _get_harness_def(harness_id, home_override)
    if spec is None:
        raise ValueError(f"Unknown harness_id: {harness_id}")
    use_override = _has_env_home_override(home_override)
    cli_found = False
    if not use_override:
        for cand in spec.get("cli_names") or ():
            if shutil.which(cand):
                cli_found = True
                break
    primary_roots = [r.resolve() for r in spec.get("session_roots") or [] if r.exists()]
    installed = bool(cli_found or primary_roots or any(p.exists() for p in spec.get("config_roots") or []))
    files = (
        _iter_session_files(spec, limit=max(1, min(int(limit or 60), MAX_SCAN_FILES)), include_fallback=True)
        if installed
        else []
    )
    roots = [r.resolve() for r in _effective_session_roots(spec, include_fallback=installed) if r.exists()]
    sessions: list[dict[str, Any]] = []
    for fp in files:
        try:
            st = fp.stat()
        except OSError:
            continue
        project = fp.parent.name
        for r in roots:
            try:
                rel = fp.resolve().relative_to(r)
                if len(rel.parts) >= 2:
                    project = rel.parts[0]
                    break
            except Exception:
                continue
        mtime_iso = dt.datetime.fromtimestamp(st.st_mtime).strftime("%Y-%m-%d %H:%M")
        preview = _extract_preview(fp)
        sessions.append({
            "id": f"{spec['id']}:{fp.name}",
            "name": fp.name,
            "project": project,
            "path": str(fp.resolve()),
            "size_bytes": int(st.st_size),
            "modified_at": mtime_iso,
            "format": fp.suffix.lstrip(".").lower() or "txt",
            "preview": preview,
        })
    return {
        "ok": True,
        "harness_id": spec["id"],
        "name": spec["name"],
        "installed": installed,
        "sessions": sessions,
    }


def validate_harness_session_path(
    harness_id: str,
    file_path: str,
    home_override: Path | None = None,
) -> Path:
    """Validate that file_path is a safe, readable session file under the harness roots."""
    spec = _get_harness_def(harness_id, home_override)
    if spec is None:
        raise ValueError(f"Unknown harness_id: {harness_id}")
    if not file_path or not str(file_path).strip():
        raise ValueError("Empty session file path")
    target = Path(str(file_path)).expanduser().resolve()
    if not target.is_file():
        raise ValueError(f"Session file not found: {target.name}")
    st = target.stat()
    if st.st_size <= 0 or st.st_size > MAX_FILE_BYTES:
        raise ValueError(f"Session file size out of range: {target.name}")
    use_override = _has_env_home_override(home_override)
    cli_found = False
    if not use_override:
        for cand in spec.get("cli_names") or ():
            if shutil.which(cand):
                cli_found = True
                break
    primary_exists = any(r.exists() for r in spec.get("session_roots") or [])
    installed = bool(cli_found or primary_exists or any(p.exists() for p in spec.get("config_roots") or []))
    allowed_roots = [r.resolve() for r in _effective_session_roots(spec, include_fallback=installed) if r.exists()]
    if not allowed_roots:
        raise ValueError(f"No session directories exist for {spec['name']}")
    inside = False
    for root in allowed_roots:
        try:
            target.relative_to(root)
            inside = True
            break
        except ValueError:
            continue
    if not inside:
        raise ValueError(f"Path outside allowed {spec['name']} session directories")
    return target


def get_harness_name(harness_id: str, home_override: Path | None = None) -> str:
    """Return the human-readable display name for a harness id."""
    spec = _get_harness_def(harness_id, home_override)
    return str(spec["name"]) if spec is not None else str(harness_id or "").strip()


def copy_session_file(src: Path, workspace_dir: Path, harness_id: str) -> Path:
    """Copy a validated harness session file into TrajLens's local workspace folder."""
    import re
    import secrets

    safe_hid = re.sub(r"[^a-zA-Z0-9_-]+", "_", str(harness_id or "harness")).strip("_") or "harness"
    safe_name = re.sub(r"[^a-zA-Z0-9._-]+", "_", src.name).strip("._") or "session.jsonl"
    dest_dir = Path(workspace_dir) / "imported_sessions" / safe_hid
    dest_dir.mkdir(parents=True, exist_ok=True)
    stamp = dt.datetime.now().strftime("%Y%m%d_%H%M%S")
    token = secrets.token_hex(2)
    dst = dest_dir / f"{stamp}_{token}_{safe_name}"
    shutil.copy2(src, dst)
    return dst.resolve()


def _url_host(url: str) -> str:
    import urllib.parse

    raw = str(url or "").strip()
    if not raw:
        return ""
    try:
        parsed = urllib.parse.urlparse(raw)
        host = parsed.netloc or raw
        path = parsed.path.rstrip("/")
        if path and path not in ("/", "/v1", "/api/v1"):
            return f"{host}{path}"
        return host
    except Exception:
        return raw


def discover_local_providers(
    home_override: Path | None = None,
    include_secrets: bool = False,
) -> list[dict[str, Any]]:
    """Read-only scan of local Harness configs for configured LLM API endpoints."""
    home = _resolve_home(home_override)
    found: list[dict[str, Any]] = []
    seen: set[tuple[str, str]] = set()

    def _add(source_app: str, name: str, base_url: str, model: str, api_key: str) -> None:
        bu = str(base_url or "").strip().rstrip("/")
        if not bu:
            return
        host = _url_host(bu)
        key = (source_app, bu.lower())
        if key in seen:
            return
        seen.add(key)
        item: dict[str, Any] = {
            "id": f"disc_{len(found) + 1}_{source_app.lower().replace(' ', '_')}",
            "source_app": source_app,
            "name": name or f"{source_app} ({host})",
            "host": host,
            "base_url": bu,
            "model": str(model or "").strip() or "default",
            "has_api_key": bool(str(api_key or "").strip()),
        }
        if include_secrets:
            item["api_key"] = str(api_key or "").strip()
        found.append(item)

    # 1. Claude Code (~/.claude/settings.json, settings.local.json)
    for fn in ("settings.json", "settings.local.json"):
        fp = home / ".claude" / fn
        if not fp.is_file():
            continue
        try:
            data = json.loads(fp.read_text(encoding="utf-8", errors="ignore"))
        except Exception:
            continue
        if not isinstance(data, dict):
            continue
        env = data.get("env") if isinstance(data.get("env"), dict) else {}
        bu = env.get("ANTHROPIC_BASE_URL") or env.get("CLAUDE_BASE_URL") or ""
        ak = env.get("ANTHROPIC_AUTH_TOKEN") or env.get("ANTHROPIC_API_KEY") or ""
        md = env.get("ANTHROPIC_MODEL") or data.get("model") or "claude-sonnet-4-20250514"
        if bu:
            _add("Claude Code", _url_host(str(bu)), str(bu), str(md), str(ak))

    # 2. Codex CLI (~/.codex/config.toml + ~/.codex/auth.json)
    codex_cfg = home / ".codex" / "config.toml"
    codex_auth = home / ".codex" / "auth.json"
    codex_key = ""
    if codex_auth.is_file():
        try:
            auth_data = json.loads(codex_auth.read_text(encoding="utf-8", errors="ignore"))
            if isinstance(auth_data, dict):
                codex_key = str(auth_data.get("OPENAI_API_KEY") or auth_data.get("api_key") or "").strip()
        except Exception:
            codex_key = ""
    if codex_cfg.is_file():
        try:
            import tomllib

            toml_data = tomllib.loads(codex_cfg.read_text(encoding="utf-8", errors="ignore"))
        except Exception:
            toml_data = {}
        if isinstance(toml_data, dict):
            top_model = str(toml_data.get("model") or "gpt-4.1").strip()
            providers = toml_data.get("model_providers")
            if isinstance(providers, dict):
                for pname, pcfg in providers.items():
                    if isinstance(pcfg, dict) and pcfg.get("base_url"):
                        bu = str(pcfg.get("base_url")).strip()
                        pm = str(pcfg.get("model") or top_model).strip()
                        _add("Codex CLI", f"{pname} ({_url_host(bu)})", bu, pm, codex_key)
            top_bu = str(toml_data.get("base_url") or toml_data.get("openai_base_url") or "").strip()
            if top_bu:
                _add("Codex CLI", _url_host(top_bu), top_bu, top_model, codex_key)

    # 3. OpenCode (~/.config/opencode/opencode.json, ~/.opencode/config.json)
    for fp in (home / ".config" / "opencode" / "opencode.json", home / ".opencode" / "config.json"):
        if not fp.is_file():
            continue
        try:
            data = json.loads(fp.read_text(encoding="utf-8", errors="ignore"))
        except Exception:
            continue
        if not isinstance(data, dict):
            continue
        providers = data.get("provider") or data.get("providers")
        if isinstance(providers, dict):
            for pname, pcfg in providers.items():
                if not isinstance(pcfg, dict):
                    continue
                opts = pcfg.get("options") if isinstance(pcfg.get("options"), dict) else {}
                bu = pcfg.get("baseURL") or pcfg.get("base_url") or opts.get("baseURL") or opts.get("base_url") or ""
                ak = pcfg.get("apiKey") or pcfg.get("api_key") or opts.get("apiKey") or opts.get("api_key") or ""
                md = pcfg.get("model") or ""
                if isinstance(pcfg.get("models"), dict) and not md and pcfg["models"]:
                    md = next(iter(pcfg["models"].keys()))
                if bu:
                    _add("OpenCode", str(pcfg.get("name") or pname), str(bu), str(md or "default"), str(ak))

    # 4. CodeBuddy CLI (~/.codebuddy/settings.json)
    cb_settings = home / ".codebuddy" / "settings.json"
    if cb_settings.is_file():
        try:
            cb_data = json.loads(cb_settings.read_text(encoding="utf-8", errors="ignore"))
        except Exception:
            cb_data = {}
        if isinstance(cb_data, dict):
            cb_env = cb_data.get("env") if isinstance(cb_data.get("env"), dict) else {}
            cb_bu = cb_env.get("CODEBUDDY_BASE_URL") or cb_env.get("CODEBUDDY_API_BASE") or ""
            cb_ak = cb_env.get("CODEBUDDY_AUTH_TOKEN") or cb_env.get("CODEBUDDY_API_KEY") or ""
            cb_md = cb_env.get("CODEBUDDY_MODEL") or cb_data.get("model") or "default-model"
            if cb_bu:
                _add("CodeBuddy CLI", _url_host(str(cb_bu)), str(cb_bu), str(cb_md), str(cb_ak))

    return found
