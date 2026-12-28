#!/usr/bin/env python3
"""Zero-dependency auto-reloading Web dev server for TrajLens (`npm run dev:web`)."""

from __future__ import annotations

import argparse
import os
import secrets
import subprocess
import sys
import threading
import time
import webbrowser
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
BACKEND_DIR = ROOT / "backend"
SERVER_SCRIPT = BACKEND_DIR / "server.py"


def _snapshot_mtimes() -> dict[Path, float]:
    mtimes: dict[Path, float] = {}
    for p in BACKEND_DIR.rglob("*.py"):
        parts = set(p.parts)
        if "__pycache__" in parts or "tests" in parts:
            continue
        try:
            mtimes[p] = p.stat().st_mtime
        except OSError:
            continue
    return mtimes


def _start_server(host: str, port: int, api_token: str) -> subprocess.Popen[bytes]:
    env = dict(os.environ)
    env["TRAJLENS_DEV"] = "1"
    env["TRAJLENS_API_TOKEN"] = api_token
    return subprocess.Popen(
        [sys.executable, str(SERVER_SCRIPT), "--host", host, "--port", str(port)],
        cwd=str(BACKEND_DIR),
        env=env,
    )


def _stop_server(proc: subprocess.Popen[bytes] | None) -> None:
    if proc is None or proc.poll() is not None:
        return
    proc.terminate()
    try:
        proc.wait(timeout=4)
    except subprocess.TimeoutExpired:
        proc.kill()


def main() -> None:
    parser = argparse.ArgumentParser(description="TrajLens Auto-Reloading Web Dev Server")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8765)
    parser.add_argument("--no-browser", action="store_true")
    args = parser.parse_args()

    api_token = os.environ.get("TRAJLENS_API_TOKEN", "").strip() or secrets.token_hex(24)
    proc = _start_server(args.host, args.port, api_token)
    url = f"http://{args.host}:{args.port}"
    print(f"[dev:web] Running at {url} (auto-reloads on backend/*.py changes; Ctrl+C to stop)", flush=True)

    if not args.no_browser:
        threading.Timer(0.6, lambda: webbrowser.open(url)).start()

    last_mtimes = _snapshot_mtimes()
    try:
        while True:
            time.sleep(0.4)
            cur_mtimes = _snapshot_mtimes()
            changed = [
                p for p, mt in cur_mtimes.items()
                if last_mtimes.get(p) != mt
            ] + [p for p in last_mtimes if p not in cur_mtimes]

            if changed:
                rel = changed[0].relative_to(ROOT)
                print(f"[dev:web] Reloaded backend (changed: {rel})", flush=True)
                _stop_server(proc)
                proc = _start_server(args.host, args.port, api_token)
                last_mtimes = cur_mtimes
    except KeyboardInterrupt:
        print("\n[dev:web] Stopping...", flush=True)
    finally:
        _stop_server(proc)


if __name__ == "__main__":
    main()
