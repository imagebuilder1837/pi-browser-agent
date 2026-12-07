"""Local disposable CDP fixture. Exposes two static pages and saves the test report."""
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlsplit
import json
import sys

root = Path(__file__).resolve().parent

class Fixture(BaseHTTPRequestHandler):
    def do_GET(self):
        path = urlsplit(self.path).path
        if path not in ("/foreground.html", "/target.html"):
            self.send_error(404)
            return
        body = (root / path[1:]).read_bytes()
        self.send_response(200)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_POST(self):
        if self.path != "/report" or self.headers.get_content_type() != "application/json":
            self.send_error(404)
            return
        length = int(self.headers.get("Content-Length", 0))
        if not 0 < length <= 200_000:
            self.send_error(400)
            return
        try:
            report = json.loads(self.rfile.read(length))
        except ValueError:
            self.send_error(400)
            return
        stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%S%fZ")
        (root / f"result-{stamp}.json").write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        self.send_response(204)
        self.end_headers()

with ThreadingHTTPServer(("127.0.0.1", int(sys.argv[1]) if len(sys.argv) > 1 else 49376), Fixture) as server:
    print(f"http://127.0.0.1:{server.server_port}/foreground.html", flush=True)
    server.serve_forever()
