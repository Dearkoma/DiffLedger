import json
import os
import signal
import sys
from http.server import BaseHTTPRequestHandler, HTTPServer

VARIANT = "changed" if os.environ.get("VARIANT") == "changed" else "baseline"

signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))


class Handler(BaseHTTPRequestHandler):
    def do_GET(self) -> None:
        if self.path == "/ready":
            self._send(200, {"ready": True})
            return
        if self.path == "/hello":
            self._send(200, {"language": "python", "port": 8080, "variant": VARIANT})
            return
        self._send(404, {"error": "not found"})

    def _send(self, status: int, body: dict) -> None:
        payload = json.dumps(body).encode("utf-8")
        self.send_response(status)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

    def log_message(self, format: str, *args: object) -> None:
        return


HTTPServer(("0.0.0.0", 8080), Handler).serve_forever()
