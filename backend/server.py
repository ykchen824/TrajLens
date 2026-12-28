#!/usr/bin/env python3
"""CORS-enabled local API server wrapper spawned by Electron main process."""

from __future__ import annotations

import argparse
import os
import secrets
import sys
import urllib.parse
from http import HTTPStatus
from http.server import ThreadingHTTPServer

# Keep Python bytecode out of the source checkout.
sys.dont_write_bytecode = True

import raven_audit_ui as ui  # noqa: E402


class ElectronAuditHandler(ui.AuditRequestHandler):
    def _allowed_cors_origin(self) -> str | None:
        origin = (self.headers.get("Origin") or "").strip()
        if not origin:
            return None
        port = self.server.server_address[1]
        if origin in (f"http://127.0.0.1:{port}", f"http://localhost:{port}"):
            return origin
        req_path = urllib.parse.urlparse(self.path).path
        if req_path.startswith("/api/") and (origin == "null" or origin.startswith("file://")):
            return origin
        return None

    def end_headers(self) -> None:
        allowed_origin = self._allowed_cors_origin()
        if allowed_origin:
            self.send_header("Access-Control-Allow-Origin", allowed_origin)
        self.send_header("Vary", "Origin")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type, X-TrajLens-Token")
        super().end_headers()

    def do_OPTIONS(self) -> None:
        self.send_response(HTTPStatus.NO_CONTENT)
        self.end_headers()


def main() -> None:
    parser = argparse.ArgumentParser(description="Raven-1 Electron Backend Server")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8765)
    args = parser.parse_args()

    if not os.environ.get("TRAJLENS_API_TOKEN", "").strip():
        os.environ["TRAJLENS_API_TOKEN"] = secrets.token_hex(24)

    server = ThreadingHTTPServer((args.host, args.port), ElectronAuditHandler)
    print(f"READY http://{args.host}:{args.port}", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        server.server_close()


if __name__ == "__main__":
    main()
