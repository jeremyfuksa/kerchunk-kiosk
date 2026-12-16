#!/usr/bin/env python3
"""Loopback shell server for the display-only client (link-down screen).

Serves the shell page (which wraps the dashboard in an iframe) and probes the
backend itself, so the page learns "is the Pi answering?" from its own origin:
no CORS, no Private Network Access, no file:// (snap Chromium cannot read
/usr/local/lib anyway). State lives here, not in the page, so "down since"
survives a Chromium restart; only a reboot resets it.

Spec: docs/superpowers/specs/2026-12-15-link-down-screen-design.md

Knobs (env; set in /etc/default/kerchunk-display, defaults in the unit):
  KIOSK_URL             page to show / probe   (http://kiosk.local:8080/dashboard)
  KIOSK_PROBE_INTERVAL  seconds between probes (5)
  KIOSK_DOWN_AFTER      seconds without an answer before the screen shows (15)
  KIOSK_SHELL_PORT      loopback port          (8090)
  KIOSK_SHELL_DIR       static files           (/usr/local/lib/kerchunk-display/shell)
  KIOSK_SETTLE_AFTER    seconds on the full screen before it settles into the card (600)
  KIOSK_SETTLED_LIGHT   the settled card's brightness, percent, 1-100 (72)
  KIOSK_SETTLED_MOVE    seconds between the settled card's jumps (60)
  KIOSK_FRAME_STALE     seconds without a beat from the dashboard before the
                        page reloads its frame (60; the dashboard beats every 15)
  KIOSK_FRAME_MAX_WAIT  longest wait between reloads while they keep failing (1800)
"""
import http.server
import json
import os
import posixpath
import socket
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request


def _now_ms() -> int:
    return int(time.time() * 1000)


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):  # a 3xx is an answer: don't follow it
        return None


_OPENER = urllib.request.build_opener(_NoRedirect)


def probe_once(url: str, timeout_s: float) -> bool:
    """True only when the backend answers 2xx/3xx; anything else (4xx/5xx,
    refused, unresolvable, timeout) is not an answer worth showing."""
    try:
        with _OPENER.open(urllib.request.Request(url, method="GET"), timeout=timeout_s) as r:
            return 200 <= r.status < 400
    except urllib.error.HTTPError as e:
        with e:  # close the connection now, not at garbage collection
            return 300 <= e.code < 400
    except Exception:
        return False


class LinkState:
    """Probe history the page needs: when the backend last answered, and when
    the current run of failures began."""

    def __init__(self, started_at_ms: int):
        self._lock = threading.Lock()
        self._started_at = started_at_ms
        self._last_ok = None
        self._last_up_at = None
        self._fail_started_at = None

    def record(self, ok: bool, now_ms: int) -> None:
        with self._lock:
            self._last_ok = ok
            if ok:
                self._last_up_at = now_ms
                self._fail_started_at = None
            elif self._fail_started_at is None:
                self._fail_started_at = now_ms

    def snapshot(self) -> dict:
        with self._lock:
            return {
                "lastProbeOk": self._last_ok,
                "everUp": self._last_up_at is not None,
                "lastUpAt": self._last_up_at,
                "startedAt": self._started_at,
                "failStartedAt": self._fail_started_at,
            }


_TYPES = {".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8",
          ".css": "text/css; charset=utf-8", ".ttf": "font/ttf", ".woff2": "font/woff2",
          ".txt": "text/plain; charset=utf-8"}


def make_server(port: int, shell_dir: str, state: LinkState, config: dict) -> http.server.ThreadingHTTPServer:
    root = os.path.realpath(shell_dir)

    class Handler(http.server.BaseHTTPRequestHandler):
        def do_HEAD(self):  # noqa: N802
            self._head_only = True
            self.do_GET()

        def do_GET(self):  # noqa: N802
            path = urllib.parse.unquote(urllib.parse.urlsplit(self.path).path)
            if path == "/status":
                body = json.dumps({**state.snapshot(), **config, "now": _now_ms()}).encode()
                return self._send(200, "application/json", body, no_store=True)
            rel = "index.html" if path == "/" else path.lstrip("/")
            full = os.path.realpath(os.path.join(root, posixpath.normpath(rel)))
            if not full.startswith(root + os.sep) or not os.path.isfile(full):
                return self._send(404, "text/plain; charset=utf-8", b"not found")
            with open(full, "rb") as f:
                body = f.read()
            self._send(200, _TYPES.get(os.path.splitext(full)[1], "application/octet-stream"), body,
                       no_store=full.endswith(".html"))

        def do_POST(self):  # noqa: N802
            path = urllib.parse.urlsplit(self.path).path
            if path != "/frame-reloaded":
                return self._send(404, "text/plain; charset=utf-8", b"not found")
            length = min(int(self.headers.get("Content-Length") or 0), 32)
            quiet = self.rfile.read(length).decode("ascii", "replace").strip()
            secs = quiet if quiet.isdigit() else "?"
            print(f"[shell] dashboard silent for {secs}s; reloaded the frame", flush=True)
            self._send(204, "text/plain; charset=utf-8", b"")

        def _send(self, code, ctype, body, no_store=False):
            self.send_response(code)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(len(body)))
            if no_store:
                self.send_header("Cache-Control", "no-store")
            self.end_headers()
            if not getattr(self, "_head_only", False):
                self.wfile.write(body)

        def log_message(self, *a):
            pass

    return http.server.ThreadingHTTPServer(("127.0.0.1", port), Handler)


def sd_notify(message: str) -> None:
    """Tell systemd (Type=notify) we're ready, so the display unit's After=
    really waits for the port to be bound. A no-op outside systemd."""
    addr = os.environ.get("NOTIFY_SOCKET")
    if not addr:
        return
    if addr.startswith("@"):
        addr = "\0" + addr[1:]
    with socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM) as s:
        s.connect(addr)
        s.sendall(message.encode())


def _env_num(name: str, default, cast, env=None, most=None):
    raw = (os.environ if env is None else env).get(name)
    if raw is None or raw == "":
        return default
    try:
        val = cast(raw)
        if val > 0 and (most is None or val <= most):
            return val
    except ValueError:
        pass
    limit = "a positive number" if most is None else f"a number from 1 to {most}"
    print(f"[shell] {name}={raw!r} is not {limit}; using {default}", file=sys.stderr, flush=True)
    return default


def page_config(env) -> dict:
    """The knobs the page reads from /status (spec, and its burn-in addendum)."""
    return {
        "downAfterS": _env_num("KIOSK_DOWN_AFTER", 15, int, env),
        "probeIntervalS": _env_num("KIOSK_PROBE_INTERVAL", 5.0, float, env),
        "kioskUrl": env.get("KIOSK_URL") or "http://kiosk.local:8080/dashboard",
        "settleAfterS": _env_num("KIOSK_SETTLE_AFTER", 600, int, env),
        "settledLight": _env_num("KIOSK_SETTLED_LIGHT", 72, int, env, most=100),
        "settledMoveS": _env_num("KIOSK_SETTLED_MOVE", 60, int, env),
        "frameStaleS": _env_num("KIOSK_FRAME_STALE", 60, int, env),
        "frameMaxWaitS": _env_num("KIOSK_FRAME_MAX_WAIT", 1800, int, env),
    }


def main() -> None:
    config = page_config(os.environ)
    url = config["kioskUrl"]
    interval = config["probeIntervalS"]
    port = _env_num("KIOSK_SHELL_PORT", 8090, int)
    shell_dir = os.environ.get("KIOSK_SHELL_DIR") or "/usr/local/lib/kerchunk-display/shell"
    timeout = min(4.0, interval * 0.8)

    state = LinkState(_now_ms())

    def loop():
        last = None
        while True:
            ok = probe_once(url, timeout)
            state.record(ok, _now_ms())
            if ok != last:
                print(f"[shell] {url} {'answers' if ok else 'not answering'}", flush=True)
                last = ok
            time.sleep(interval)

    threading.Thread(target=loop, daemon=True).start()
    srv = make_server(port, shell_dir, state, config)
    sd_notify("READY=1")
    print(f"[shell] serving {shell_dir} on 127.0.0.1:{port}, probing {url} every {interval}s", flush=True)
    srv.serve_forever()


if __name__ == "__main__":
    main()
