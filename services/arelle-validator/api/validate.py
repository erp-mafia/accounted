"""The host's entry point: one function, served at /api/validate.

Vercel's Python runtime serves a class named `handler` that derives from
BaseHTTPRequestHandler. Everything it does is in arelle_validator.service, which
knows nothing about the host; serve.py runs this same class on a local port.
"""

import json
import sys
from http.server import BaseHTTPRequestHandler
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from arelle_validator.service import handle  # noqa: E402


class handler(BaseHTTPRequestHandler):  # noqa: N801 (the name the host looks for)
    server_version = "accounted-arelle-validator"
    sys_version = ""

    def _answer(self) -> None:
        status, body = handle(self.command, self.path, self.headers, self.rfile.read)
        payload = json.dumps(body).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(payload)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(payload)

    do_GET = do_HEAD = do_POST = do_PUT = do_PATCH = do_DELETE = do_OPTIONS = _answer

    def log_message(self, format, *args) -> None:  # noqa: A002
        """Silent: the service writes its own line per request, with no path and no names."""
