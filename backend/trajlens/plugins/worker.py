"""Isolated subprocess worker for external TrajLens `.py` plugins.

Executes untrusted external plugins in a separate Python subprocess using a
lightweight JSON stdin / NDJSON stdout protocol so a crash, hang, or memory
issue in an external plugin cannot take down the host workbench server.

Supports real-time progress events via ``ctx.extra["emit_progress"]``.
"""

from __future__ import annotations

import dataclasses
import hashlib
import importlib.util
import inspect
import json
import os
import queue
import subprocess
import sys
import threading
import time
from pathlib import Path
from types import SimpleNamespace
from typing import Any, Callable

BACKEND_DIR = Path(__file__).resolve().parents[2]
DEFAULT_INSPECT_TIMEOUT_S = 8.0
DEFAULT_EXECUTE_TIMEOUT_S = 30.0
MAX_STDERR_CHARS = 400


def _to_jsonable(value: Any, _depth: int = 0) -> Any:
    if _depth > 12:
        return str(value)
    if value is None or isinstance(value, (bool, int, float, str)):
        return value
    if dataclasses.is_dataclass(value) and not isinstance(value, type):
        return {f.name: _to_jsonable(getattr(value, f.name), _depth + 1) for f in dataclasses.fields(value)}
    if isinstance(value, dict):
        out: dict[str, Any] = {}
        for k, v in value.items():
            if callable(v):
                continue
            out[str(k)] = _to_jsonable(v, _depth + 1)
        return out
    if isinstance(value, (list, tuple, set)):
        return [_to_jsonable(item, _depth + 1) for item in value]
    if isinstance(value, Path):
        return str(value)
    try:
        json.dumps(value)
        return value
    except TypeError:
        return str(value)


def _serialize_record(record: Any) -> dict[str, Any] | None:
    if record is None:
        return None
    if isinstance(record, dict):
        return _to_jsonable(record)
    fields = ("run_id", "state", "metadata", "source", "agent_type", "format_detected", "label")
    data: dict[str, Any] = {}
    for name in fields:
        if hasattr(record, name):
            data[name] = _to_jsonable(getattr(record, name))
    return data


def _serialize_ctx(ctx: Any) -> dict[str, Any]:
    if ctx is None:
        return {"record": None, "analysis": {}, "rules": [], "extra": {}}
    return {
        "record": _serialize_record(getattr(ctx, "record", None)),
        "analysis": _to_jsonable(getattr(ctx, "analysis", None) or {}),
        "rules": _to_jsonable(getattr(ctx, "rules", None) or []),
        "extra": _to_jsonable(getattr(ctx, "extra", None) or {}),
    }


def _child_env() -> dict[str, str]:
    env = dict(os.environ)
    backend_str = str(BACKEND_DIR)
    existing_pp = env.get("PYTHONPATH", "")
    parts = [p for p in existing_pp.split(os.pathsep) if p]
    if backend_str not in parts:
        env["PYTHONPATH"] = os.pathsep.join([backend_str, *parts]) if parts else backend_str
    env["PYTHONIOENCODING"] = "utf-8"
    env["PYTHONUTF8"] = "1"
    env["PYTHONDONTWRITEBYTECODE"] = "1"
    return env


def _spawn_worker_request(
    request_obj: dict[str, Any],
    *,
    timeout_s: float,
    progress_cb: Callable[[dict[str, Any]], None] | None = None,
) -> dict[str, Any]:
    worker_script = Path(__file__).resolve()
    proc = subprocess.Popen(
        [sys.executable, str(worker_script)],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        env=_child_env(),
        text=True,
        encoding="utf-8",
        errors="replace",
        cwd=str(BACKEND_DIR),
    )

    msg_queue: queue.Queue[tuple[str, Any]] = queue.Queue()
    stderr_chunks: list[str] = []

    def _read_stdout() -> None:
        try:
            assert proc.stdout is not None
            for line in proc.stdout:
                msg_queue.put(("line", line))
        except Exception as exc:
            msg_queue.put(("stdout_err", exc))
        finally:
            msg_queue.put(("eof", None))

    def _read_stderr() -> None:
        try:
            assert proc.stderr is not None
            data = proc.stderr.read()
            if data:
                stderr_chunks.append(data)
        except Exception:
            pass

    t_out = threading.Thread(target=_read_stdout, daemon=True)
    t_err = threading.Thread(target=_read_stderr, daemon=True)
    t_out.start()
    t_err.start()

    try:
        assert proc.stdin is not None
        proc.stdin.write(json.dumps(request_obj, ensure_ascii=False))
        proc.stdin.close()
    except OSError:
        # Process may have exited before reading stdin; let EOF handling report details.
        pass

    deadline = time.monotonic() + max(0.1, float(timeout_s))
    final_result: dict[str, Any] | None = None
    last_raw_error = ""

    while True:
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            try:
                proc.kill()
            except Exception:
                pass
            try:
                proc.wait(timeout=2.0)
            except Exception:
                pass
            for stream in (proc.stdin, proc.stdout, proc.stderr):
                try:
                    if stream is not None and not stream.closed:
                        stream.close()
                except Exception:
                    pass
            raise TimeoutError(f"外部插件执行超时（>{timeout_s:.1f}s），已终止隔离进程")

        try:
            kind, payload = msg_queue.get(timeout=min(remaining, 0.25))
        except queue.Empty:
            continue

        if kind == "eof":
            break
        if kind == "stdout_err":
            last_raw_error = str(payload)
            continue

        line = str(payload).strip()
        if not line:
            continue
        try:
            msg = json.loads(line)
        except json.JSONDecodeError:
            # Ignore stray print() noise from external plugins on stdout.
            continue

        if not isinstance(msg, dict):
            continue
        mtype = msg.get("type")
        if mtype == "progress":
            if progress_cb is not None:
                try:
                    progress_cb(msg)
                except Exception:
                    pass
        elif mtype == "result":
            final_result = msg

    try:
        rc = proc.wait(timeout=2.0)
    except subprocess.TimeoutExpired:
        proc.kill()
        rc = proc.wait(timeout=2.0)
    t_out.join(timeout=1.0)
    t_err.join(timeout=1.0)
    for stream in (proc.stdin, proc.stdout, proc.stderr):
        try:
            if stream is not None and not stream.closed:
                stream.close()
        except Exception:
            pass

    if final_result is None:
        stderr_text = "".join(stderr_chunks).strip()
        if not stderr_text and last_raw_error:
            stderr_text = last_raw_error
        excerpt = stderr_text[-MAX_STDERR_CHARS:] if stderr_text else "no stderr output"
        raise RuntimeError(f"外部插件子进程异常退出 (exit={rc}): {excerpt}")

    if not final_result.get("ok"):
        raise RuntimeError(str(final_result.get("error") or f"外部插件执行失败 (exit={rc})"))
    return final_result


def inspect_external_plugin(path: Path | str, timeout_s: float = DEFAULT_INSPECT_TIMEOUT_S) -> list[dict[str, Any]]:
    """Inspect an external `.py` plugin in an isolated subprocess and return manifest dicts."""
    resp = _spawn_worker_request(
        {"cmd": "inspect", "path": str(Path(path).resolve())},
        timeout_s=timeout_s,
    )
    manifests = resp.get("manifests")
    if not isinstance(manifests, list):
        return []
    return [m for m in manifests if isinstance(m, dict)]


def execute_external_plugin(
    path: Path | str,
    plugin_id: str,
    action: str,
    ctx: Any,
    payload: dict[str, Any] | None = None,
    *,
    timeout_s: float = DEFAULT_EXECUTE_TIMEOUT_S,
    progress_cb: Callable[[dict[str, Any]], None] | None = None,
) -> dict[str, Any]:
    """Execute an external `.py` plugin action inside an isolated subprocess."""
    resp = _spawn_worker_request(
        {
            "cmd": "execute",
            "path": str(Path(path).resolve()),
            "plugin_id": str(plugin_id),
            "action": str(action),
            "payload": _to_jsonable(payload or {}),
            "ctx": _serialize_ctx(ctx),
        },
        timeout_s=timeout_s,
        progress_cb=progress_cb,
    )
    result = resp.get("result")
    if isinstance(result, dict):
        return result
    return {"ok": True, "result": result}


# ---------------------------------------------------------------------------
# Subprocess entry point
# ---------------------------------------------------------------------------

def _emit_json(obj: dict[str, Any]) -> None:
    sys.stdout.write(json.dumps(obj, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def _emit_progress(message: str, percent: float | int | None = None, phase: str | None = None) -> None:
    ev: dict[str, Any] = {"type": "progress", "message": str(message or "")}
    if percent is not None:
        try:
            ev["percent"] = max(0, min(100, float(percent)))
        except (TypeError, ValueError):
            pass
    if phase is not None:
        ev["phase"] = str(phase)
    _emit_json(ev)


def _load_plugin_instances(plugin_path: Path) -> list[Any]:
    from trajlens.plugins.sdk import PluginManifest, TrajLensPlugin

    digest = hashlib.sha1(str(plugin_path).encode("utf-8")).hexdigest()[:10]
    mod_name = f"trajlens_ext_worker_{digest}_{plugin_path.stem}"
    sys.modules.pop(mod_name, None)
    spec = importlib.util.spec_from_file_location(mod_name, str(plugin_path))
    if spec is None or spec.loader is None:
        raise ImportError(f"Cannot load module spec for {plugin_path}")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)

    found: list[Any] = []
    if hasattr(module, "create_plugin") and callable(module.create_plugin):
        obj = module.create_plugin()
        if isinstance(obj, TrajLensPlugin):
            found.append(obj)
    elif hasattr(module, "PLUGIN") and isinstance(module.PLUGIN, TrajLensPlugin):
        found.append(module.PLUGIN)
    else:
        for _, attr in inspect.getmembers(module, inspect.isclass):
            if issubclass(attr, TrajLensPlugin) and attr is not TrajLensPlugin and not inspect.isabstract(attr):
                if attr.__module__ == module.__name__:
                    found.append(attr())

    for inst in found:
        manifest = getattr(inst, "manifest", None)
        if not isinstance(manifest, PluginManifest) or not manifest.id:
            raise ValueError("Plugin missing valid PluginManifest(id=...)")
    return found


def _reconstruct_record(raw: dict[str, Any] | None) -> Any:
    if not isinstance(raw, dict):
        return None
    try:
        from trajlens.models import TrajectoryRecord
        return TrajectoryRecord(
            run_id=str(raw.get("run_id") or ""),
            state=raw.get("state") if raw.get("state") is not None else [],
            metadata=raw.get("metadata") if isinstance(raw.get("metadata"), dict) else {},
            source=str(raw.get("source") or ""),
            agent_type=str(raw.get("agent_type") or "agent"),
            format_detected=str(raw.get("format_detected") or "auto"),
            label=raw.get("label"),
        )
    except Exception:
        return SimpleNamespace(**raw)


def main() -> None:
    try:
        raw_input = sys.stdin.read()
        req = json.loads(raw_input or "{}")
        cmd = str(req.get("cmd") or "").strip()
        plugin_path = Path(str(req.get("path") or "")).resolve()
        if not plugin_path.is_file():
            raise FileNotFoundError(f"Plugin file not found: {plugin_path}")

        instances = _load_plugin_instances(plugin_path)
        if not instances:
            raise ValueError("No TrajLensPlugin subclass, PLUGIN, or create_plugin() exported")

        if cmd == "inspect":
            manifests = [inst.manifest.to_dict() for inst in instances]
            _emit_json({"type": "result", "ok": True, "manifests": manifests})
            return

        if cmd == "execute":
            from trajlens.plugins.sdk import PluginContext

            plugin_id = str(req.get("plugin_id") or "").strip()
            target = next((inst for inst in instances if inst.manifest.id == plugin_id), None)
            if target is None:
                raise KeyError(f"Plugin '{plugin_id}' not found in {plugin_path.name}")

            action = str(req.get("action") or "inspect").strip() or "inspect"
            payload = req.get("payload") if isinstance(req.get("payload"), dict) else {}
            ctx_raw = req.get("ctx") if isinstance(req.get("ctx"), dict) else {}
            extra = dict(ctx_raw.get("extra") or {}) if isinstance(ctx_raw.get("extra"), dict) else {}
            extra["emit_progress"] = _emit_progress
            ctx = PluginContext(
                record=_reconstruct_record(ctx_raw.get("record")),
                analysis=ctx_raw.get("analysis") if isinstance(ctx_raw.get("analysis"), dict) else {},
                rules=ctx_raw.get("rules") if isinstance(ctx_raw.get("rules"), list) else [],
                config=None,
                extra=extra,
            )
            res = target.execute(action, ctx, payload)
            _emit_json({"type": "result", "ok": True, "result": _to_jsonable(res)})
            return

        raise ValueError(f"Unsupported worker command: {cmd}")
    except Exception as exc:
        _emit_json({"type": "result", "ok": False, "error": f"{type(exc).__name__}: {exc}"})
        sys.exit(1)


if __name__ == "__main__":
    main()
