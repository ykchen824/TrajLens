import json
import os
import sys
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from http.server import ThreadingHTTPServer
from pathlib import Path

BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

import raven_audit_ui as ui  # noqa: E402
import trajlens as tl  # noqa: E402


GOOD_PLUGIN_SRC = """
import os
from trajlens import PluginManifest, TrajLensPlugin

class SubprocessEchoPlugin(TrajLensPlugin):
    manifest = PluginManifest(
        id="ext_subproc_echo",
        name="Subprocess Echo",
        requires_ai=False,
        default_enabled=True,
        capabilities=["inspect"],
        ui_slots={"has_custom_action": True, "action_label": "Echo"},
    )
    def execute(self, action, ctx, payload):
        emit = (ctx.extra or {}).get("emit_progress")
        if callable(emit):
            emit("step 1 inside worker", 55, "working")
        return {
            "ok": True,
            "pid": os.getpid(),
            "run_id": ctx.record.run_id if ctx.record else None,
            "echo": payload.get("msg", ""),
        }
"""

CRASH_PLUGIN_SRC = """
import os
from trajlens import PluginManifest, TrajLensPlugin

class CrashPlugin(TrajLensPlugin):
    manifest = PluginManifest(
        id="ext_subproc_crash",
        name="Subprocess Crash",
        requires_ai=False,
        default_enabled=True,
        capabilities=["inspect"],
    )
    def execute(self, action, ctx, payload):
        if payload.get("hard"):
            os._exit(42)
        raise RuntimeError("boom inside worker")
"""

HANG_PLUGIN_SRC = """
import time
from trajlens import PluginManifest, TrajLensPlugin

class HangPlugin(TrajLensPlugin):
    manifest = PluginManifest(
        id="ext_subproc_hang",
        name="Subprocess Hang",
        requires_ai=False,
        default_enabled=True,
        capabilities=["inspect"],
    )
    def execute(self, action, ctx, payload):
        time.sleep(10)
        return {"ok": True}
"""


def _parse_sse(raw_text: str) -> list[tuple[str, dict]]:
    events: list[tuple[str, dict]] = []
    for block in raw_text.replace("\r\n", "\n").split("\n\n"):
        if not block.strip():
            continue
        ev_name = "message"
        data_lines: list[str] = []
        for line in block.split("\n"):
            if line.startswith("event:"):
                ev_name = line[6:].strip()
            elif line.startswith("data:"):
                data_lines.append(line[5:].strip())
        if data_lines:
            events.append((ev_name, json.loads("\n".join(data_lines))))
    return events


class TestPluginWorkerAndSSE(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls._tmpdir = tempfile.TemporaryDirectory()
        cls._dir = Path(cls._tmpdir.name) / "plugins"
        cls._dir.mkdir(parents=True)
        (cls._dir / "echo_plugin.py").write_text(GOOD_PLUGIN_SRC, encoding="utf-8")
        (cls._dir / "crash_plugin.py").write_text(CRASH_PLUGIN_SRC, encoding="utf-8")
        (cls._dir / "hang_plugin.py").write_text(HANG_PLUGIN_SRC, encoding="utf-8")

        cls._orig_plugins = ui.STATE.plugins
        cls._orig_token = os.environ.get("TRAJLENS_API_TOKEN")
        os.environ["TRAJLENS_API_TOKEN"] = "test-sse-token"
        ui.STATE.plugins = tl.PluginManager(plugin_dirs=[cls._dir], isolate_external=True, external_timeout_s=0.8)
        cls.server = ThreadingHTTPServer(("127.0.0.1", 0), ui.AuditRequestHandler)
        cls.base = f"http://127.0.0.1:{cls.server.server_address[1]}"
        cls.opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        cls.thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        cls.server.server_close()
        ui.STATE.plugins = cls._orig_plugins
        if cls._orig_token is None:
            os.environ.pop("TRAJLENS_API_TOKEN", None)
        else:
            os.environ["TRAJLENS_API_TOKEN"] = cls._orig_token
        cls._tmpdir.cleanup()

    def _get_status(self, path: str) -> int:
        req = urllib.request.Request(f"{self.base}{path}")
        try:
            with self.opener.open(req, timeout=5) as res:
                res.read()
                return res.status
        except urllib.error.HTTPError as exc:
            return exc.code

    def _post_sse(self, path: str, body: dict) -> tuple[str, list[tuple[str, dict]]]:
        req = urllib.request.Request(
            f"{self.base}{path}",
            data=json.dumps(body).encode("utf-8"),
            headers={
                "Content-Type": "application/json",
                "Accept": "text/event-stream",
                "X-TrajLens-Token": "test-sse-token",
            },
            method="POST",
        )
        with self.opener.open(req, timeout=15) as res:
            ctype = res.headers.get("Content-Type", "")
            raw = res.read().decode("utf-8")
        return ctype, _parse_sse(raw)

    def test_execution_modes_and_isolation(self):
        listing = ui.STATE.plugins.list_plugins()["plugins"]
        by_id = {p["id"]: p for p in listing}
        self.assertEqual(by_id["ext_subproc_echo"]["execution_mode"], "subprocess")
        self.assertEqual(by_id["compute_efficiency"]["execution_mode"], "in_process")

        res = ui.STATE.plugins.execute(
            "ext_subproc_echo",
            "inspect",
            tl.PluginContext(record=tl.TrajectoryRecord(run_id="r-1", state=[], source="test")),
            {"msg": "hello-worker"},
        )
        self.assertTrue(res["ok"])
        self.assertNotEqual(res["pid"], os.getpid())
        self.assertEqual(res["run_id"], "r-1")
        self.assertEqual(res["echo"], "hello-worker")

    def test_crash_and_timeout_isolation(self):
        with self.assertRaises(RuntimeError) as ctx1:
            ui.STATE.plugins.execute("ext_subproc_crash", "inspect", tl.PluginContext(), {"hard": False})
        self.assertIn("boom inside worker", str(ctx1.exception))

        with self.assertRaises(RuntimeError) as ctx2:
            ui.STATE.plugins.execute("ext_subproc_crash", "inspect", tl.PluginContext(), {"hard": True})
        self.assertIn("42", str(ctx2.exception))

        with self.assertRaises(TimeoutError):
            ui.STATE.plugins.execute("ext_subproc_hang", "inspect", tl.PluginContext(), {})

    def test_plugin_sse_stream_endpoint(self):
        ctype, events = self._post_sse(
            "/api/plugins/execute/stream",
            {"plugin_id": "ext_subproc_echo", "action": "inspect", "payload": {"msg": "sse"}},
        )
        self.assertIn("text/event-stream", ctype)
        names = [name for name, _ in events]
        self.assertIn("start", names)
        self.assertIn("progress", names)
        self.assertEqual(names[-1], "done")
        done_payload = events[-1][1]
        self.assertEqual(done_payload["execution_mode"], "subprocess")
        self.assertEqual(done_payload["result"]["echo"], "sse")
        self.assertNotEqual(done_payload["result"]["pid"], os.getpid())
        worker_progress = [d for n, d in events if n == "progress" and d.get("message") == "step 1 inside worker"]
        self.assertTrue(worker_progress)

    def test_import_sse_stream_endpoint(self):
        raw_text = json.dumps({"messages": [{"role": "user", "content": "hi"}, {"role": "assistant", "content": "ok"}]})
        ctype, events = self._post_sse(
            "/api/import/parse/stream",
            {"mode": "paste", "text": raw_text, "limit": 5},
        )
        self.assertIn("text/event-stream", ctype)
        names = [name for name, _ in events]
        self.assertIn("start", names)
        self.assertEqual(names[-1], "done")
        self.assertTrue(events[-1][1].get("trajectories"))

    def test_static_module_routing_and_traversal_block(self):
        for path in (
            "/styles/tokens.css",
            "/modules/store.js",
            "/modules/api.js",
            "/modules/turn-dots.js",
            "/modules/perf.js",
        ):
            self.assertEqual(self._get_status(path), 200, path)
        self.assertEqual(self._get_status("/modules/../main.js"), 404)
        self.assertEqual(self._get_status("/styles/../../main.js"), 404)


if __name__ == "__main__":
    unittest.main()
