#!/usr/bin/env python3
"""Bundle `backend/server.py` into a standalone Windows executable using PyInstaller."""

from __future__ import annotations

import importlib.util
import subprocess
import sys
from pathlib import Path


def main() -> None:
    root = Path(__file__).resolve().parents[1]
    backend_dir = root / "backend"
    dist_dir = root / "build" / "backend-bin"
    work_dir = root / "build" / "pyinstaller-work"
    spec_dir = root / "build" / "pyinstaller-spec"

    cmd = [
        sys.executable,
        "-m",
        "PyInstaller",
        "--onedir",
        "--noconsole",
        "--clean",
        "--noconfirm",
        "--name",
        "trajlens-backend",
        "--distpath",
        str(dist_dir),
        "--workpath",
        str(work_dir),
        "--specpath",
        str(spec_dir),
        "--paths",
        str(backend_dir),
        "--collect-submodules",
        "trajlens",
        "--hidden-import",
        "raven_audit_ui",
        "--hidden-import",
        "raven_audit_harness",
    ]

    sample_path = root / "data" / "multi_agent_eim_demo.jsonl"
    if not sample_path.is_file():
        raise FileNotFoundError(f"Expected built-in workbench sample not found: {sample_path}")
    # Keep the built-in workbench sample available in frozen mode.
    data_sep = ";" if sys.platform == "win32" else ":"
    cmd.extend(["--add-data", f"{sample_path}{data_sep}data"])

    if importlib.util.find_spec("huggingface_hub") is not None:
        cmd.extend(["--hidden-import", "huggingface_hub"])
    if importlib.util.find_spec("certifi") is not None:
        cmd.extend(["--collect-data", "certifi"])

    cmd.append(str(backend_dir / "server.py"))

    print("Running:", " ".join(cmd))
    subprocess.run(cmd, check=True)

    exe_path = dist_dir / "trajlens-backend" / "trajlens-backend.exe"
    if not exe_path.is_file():
        raise FileNotFoundError(f"Expected bundled backend executable not found: {exe_path}")
    print(f"[OK] Bundled backend ready: {exe_path}")


if __name__ == "__main__":
    main()
