"""Zero-dependency local `.env` autoloader for TrajLens."""

from __future__ import annotations

import os
import sys
from pathlib import Path


def user_data_dir() -> Path:
    configured = os.environ.get("TRAJLENS_USER_DATA_DIR", "").strip()
    if configured:
        return Path(configured).expanduser().resolve()
    if os.name == "nt":
        appdata = os.environ.get("APPDATA")
        base = Path(appdata) if appdata else Path.home() / "AppData" / "Roaming"
        return (base / "TrajLens").resolve()
    if sys.platform == "darwin":
        return (Path.home() / "Library" / "Application Support" / "TrajLens").resolve()
    xdg_data_home = Path(os.environ.get("XDG_DATA_HOME") or "")
    base = xdg_data_home if xdg_data_home.is_absolute() else Path.home() / ".local" / "share"
    return (base / "trajlens").resolve()


def _parse_and_load_env_file(target: Path) -> bool:
    if not target.is_file():
        return False
    for raw_line in target.read_text(encoding="utf-8").splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, val = line.split("=", 1)
        key = key.strip()
        val = val.strip()
        if len(val) >= 2 and val[0] == val[-1] and val[0] in ('"', "'"):
            val = val[1:-1]
        if key:
            os.environ.setdefault(key, val)
    return True


def load_local_env(env_path: Path | None = None) -> Path | None:
    """
    Load key=value pairs from `.env` into `os.environ` without overwriting
    already-defined environment variables.

    When `env_path` is None, checks candidate locations in priority order:
    1. `TRAJLENS_ENV_FILE`
    2. User data directory `.env`
    3. `Path.cwd() / ".env"`
    4. Project root `.env` (dev mode only, skipped when frozen)
    """
    if env_path is not None:
        return env_path if _parse_and_load_env_file(env_path) else None

    candidates: list[Path] = []
    if os.environ.get("TRAJLENS_ENV_FILE"):
        candidates.append(Path(os.environ["TRAJLENS_ENV_FILE"]))
    candidates.append(user_data_dir() / ".env")
    candidates.append(Path.cwd() / ".env")
    if not getattr(sys, "frozen", False):
        candidates.append(Path(__file__).resolve().parents[2] / ".env")

    first_loaded: Path | None = None
    seen: set[Path] = set()
    for cand in candidates:
        resolved = cand.expanduser().resolve()
        if resolved in seen:
            continue
        seen.add(resolved)
        if _parse_and_load_env_file(resolved) and first_loaded is None:
            first_loaded = cand
    return first_loaded
