"""Order Desk Sandbox - local server.

Serves the single-page app from ./docs and keeps all data in data/db.json.
Run:  python server.py   then open http://127.0.0.1:8765
(The same ./docs folder also runs on its own as a static site, e.g. GitHub Pages;
 it then keeps its data in the browser instead of on this server.)
"""
import json
import os
import shutil
import sys
import threading
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer

ROOT = os.path.dirname(os.path.abspath(__file__))
PUBLIC = os.path.join(ROOT, "docs")
DATA_DIR = os.path.join(ROOT, "data")
DB_PATH = os.path.join(DATA_DIR, "db.json")
SEED_PATH = os.path.join(PUBLIC, "seed.json")
LOCAL_FILES = os.path.join(DATA_DIR, "local-files")
PORT = int(os.environ.get("PORT", "8765"))

lock = threading.Lock()


def reset_db():
    os.makedirs(DATA_DIR, exist_ok=True)
    shutil.copyfile(SEED_PATH, DB_PATH)


def read_db():
    if not os.path.exists(DB_PATH):
        reset_db()
    with open(DB_PATH, encoding="utf-8") as f:
        return json.load(f)


def write_db(data):
    tmp = DB_PATH + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(data, f, indent=1)
    os.replace(tmp, DB_PATH)


class Handler(SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=PUBLIC, **kwargs)

    def log_message(self, fmt, *args):
        if "/api/" in (args[0] if args else ""):
            return
        super().log_message(fmt, *args)

    def end_headers(self):
        self.send_header("Cache-Control", "no-store")
        super().end_headers()

    def _json(self, code, obj):
        body = json.dumps(obj).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _body(self):
        length = int(self.headers.get("Content-Length") or 0)
        return json.loads(self.rfile.read(length) or b"null")

    def do_GET(self):
        if self.path == "/api/db":
            with lock:
                return self._json(200, read_db())
        if self.path.startswith("/local/"):
            # original PO files for a private local seed; they live in the git-ignored data/ folder
            from urllib.parse import unquote
            name = os.path.basename(unquote(self.path[len("/local/"):]))
            full = os.path.join(LOCAL_FILES, name)
            if not name or not os.path.isfile(full):
                return self._json(404, {"error": "not found"})
            with open(full, "rb") as f:
                body = f.read()
            self.send_response(200)
            kind = {".pdf": "application/pdf", ".png": "image/png"}.get(os.path.splitext(name)[1].lower(), "application/octet-stream")
            self.send_header("Content-Type", kind)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        return super().do_GET()

    def do_PUT(self):
        if self.path == "/api/db":
            data = self._body()
            if not isinstance(data, dict) or "meta" not in data:
                return self._json(400, {"error": "not a sandbox database"})
            with lock:
                write_db(data)
            return self._json(200, {"ok": True})
        return self._json(404, {"error": "not found"})

    def do_POST(self):
        if self.path == "/api/reset":
            with lock:
                reset_db()
            return self._json(200, {"ok": True})
        if self.path == "/api/mail":
            # Drop a new email (optionally with a PO document) into the Inbox.
            # Body: {"from","fromName","subject","body","po": {poDoc fields without id}}
            msg = self._body() or {}
            with lock:
                db = read_db()
                db["counters"]["mail"] += 1
                n = db["counters"]["mail"]
                mail = {
                    "id": f"M{n}", "folder": "Inbox", "to": db["meta"]["orderDeskEmail"],
                    "from": msg.get("from", "buyer@example.test"),
                    "fromName": msg.get("fromName", msg.get("from", "Buyer")),
                    "date": msg.get("date") or __import__("datetime").datetime.now().isoformat(timespec="seconds"),
                    "subject": msg.get("subject", "Purchase order"),
                    "body": msg.get("body", ""), "attachments": [], "threadId": f"T{n}", "read": False,
                }
                if msg.get("po"):
                    po = dict(msg["po"])
                    po["id"] = f"P{n}"
                    db["poDocs"].append(po)
                    mail["attachments"].append({"name": f"PO_{po.get('poNo', n)}.pdf", "poId": po["id"]})
                db["mail"].append(mail)
                write_db(db)
            return self._json(200, mail)
        return self._json(404, {"error": "not found"})


def main():
    global SEED_PATH
    if "--seed" in sys.argv:
        SEED_PATH = os.path.abspath(sys.argv[sys.argv.index("--seed") + 1])
    if "--reset" in sys.argv or not os.path.exists(DB_PATH):
        reset_db()
    server = ThreadingHTTPServer(("127.0.0.1", PORT), Handler)
    print(f"Order Desk Sandbox running at http://127.0.0.1:{PORT}  (Ctrl+C to stop)")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
