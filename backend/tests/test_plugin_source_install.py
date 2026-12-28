import json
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


GOOD_SOURCE = """
from trajlens import PluginManifest, TrajLensPlugin

class SourceInstalledPlugin(TrajLensPlugin):
    manifest = PluginManifest(
        id="ext_source_test_ok",
        name="Source Test OK",
        requires_ai=False,
        default_enabled=True,
        capabilities=["inspect"],
        ui_slots={"has_custom_action": True, "action_label": "Run Source Test"},
    )
    def execute(self, action, ctx, payload):
        return {"ok": True, "summary": "source-ok"}
"""

BROKEN_RUNTIME_SOURCE = """
raise RuntimeError("boom at import")
"""


class TestPluginSourceInstall(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls._tmpdir = tempfile.TemporaryDirectory()
        cls._dir = Path(cls._tmpdir.name) / "plugins"
        cls._dir.mkdir(parents=True)
        cls._orig_plugins = ui.STATE.plugins
        ui.STATE.plugins = tl.PluginManager(plugin_dirs=[cls._dir])
        cls.server = ThreadingHTTPServer(("127.0.0.1", 0), ui.AuditRequestHandler)
        cls.base = f"http://127.0.0.1:{cls.server.server_address[1]}"
        cls.thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        cls.server.server_close()
        ui.STATE.plugins = cls._orig_plugins
        cls._tmpdir.cleanup()

    def post(self, body):
        req = urllib.request.Request(
            f"{self.base}/api/plugins/install",
            data=json.dumps(body).encode("utf-8"),
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        try:
            with urllib.request.urlopen(req, timeout=10) as res:
                return res.status, json.loads(res.read().decode("utf-8"))
        except urllib.error.HTTPError as exc:
            return exc.code, json.loads(exc.read().decode("utf-8"))

    def test_source_install_conflict_and_atomic_rollback(self):
        status, data = self.post({"mode": "source", "filename": "ok_plugin.py", "content": GOOD_SOURCE})
        self.assertEqual(status, 200)
        self.assertEqual(data["plugin_id"], "ext_source_test_ok")
        self.assertTrue((self._dir / "ok_plugin.py").is_file())

        status, conflict = self.post({"mode": "source", "filename": "ok_plugin.py", "content": GOOD_SOURCE})
        self.assertEqual(status, 409)
        self.assertEqual(conflict["code"], "plugin_file_exists")
        self.assertIn("Source Test OK", (self._dir / "ok_plugin.py").read_text(encoding="utf-8"))

        status, syntax = self.post({"mode": "source", "filename": "bad.py", "content": "def broken(:\n"})
        self.assertEqual(status, 400)
        self.assertIn("语法错误", syntax["error"])
        self.assertFalse((self._dir / "bad.py").exists())

        status, broken = self.post({"mode": "source", "filename": "broken.py", "content": BROKEN_RUNTIME_SOURCE})
        self.assertEqual(status, 400)
        self.assertIn("已回滚", broken["error"])
        self.assertFalse((self._dir / "broken.py").exists())
        self.assertFalse(any("ext_source_test_ok" not in p["id"] and p.get("source_path", "").endswith("broken.py") for p in ui.STATE.plugins.list_plugins()["plugins"]))

        status, traversal = self.post({"mode": "source", "filename": "../escape.py", "content": GOOD_SOURCE})
        self.assertEqual(status, 400)
        self.assertFalse((self._dir.parent / "escape.py").exists())


if __name__ == "__main__":
    unittest.main()
