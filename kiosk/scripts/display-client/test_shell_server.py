"""Tests for shell_server.py (display-only client, link-down screen).

Run from the repo root:
    python3 -m unittest discover -s kiosk/scripts/display-client -p 'test_*.py' -v
"""
import http.server
import contextlib
import io
import json
import os
import sys
import tempfile
import threading
import time
import unittest
import urllib.request

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import shell_server as ss  # noqa: E402


class _Handler(http.server.BaseHTTPRequestHandler):
    def do_GET(self):  # noqa: N802
        if self.path == "/ok":
            self.send_response(200); self.end_headers(); self.wfile.write(b"ok")
        elif self.path == "/redirect":
            self.send_response(302); self.send_header("Location", "http://127.0.0.1:1/"); self.end_headers()
        elif self.path == "/slow":
            time.sleep(2)
            self.send_response(200); self.end_headers()
        else:
            self.send_response(404); self.end_headers()

    def log_message(self, *a):
        pass


def _serve(handler):
    srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), handler)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    return srv, f"http://127.0.0.1:{srv.server_address[1]}"


class ProbeTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.srv, cls.base = _serve(_Handler)

    @classmethod
    def tearDownClass(cls):
        cls.srv.shutdown()
        cls.srv.server_close()

    def test_probe_200_is_up(self):
        self.assertTrue(ss.probe_once(self.base + "/ok", 2))

    def test_probe_302_is_up_without_following(self):
        # the redirect target is a closed port: following it would fail
        self.assertTrue(ss.probe_once(self.base + "/redirect", 2))

    def test_probe_404_is_failure(self):
        self.assertFalse(ss.probe_once(self.base + "/missing", 2))

    def test_probe_closed_port_is_failure(self):
        self.assertFalse(ss.probe_once("http://127.0.0.1:1/", 2))

    def test_probe_closes_error_responses(self):
        # The probe runs every few seconds forever: a 3xx/4xx answer must not
        # leave its connection for the garbage collector.
        import gc
        import warnings
        with warnings.catch_warnings(record=True) as caught:
            warnings.simplefilter("always", ResourceWarning)
            ss.probe_once(self.base + "/missing", 2)
            ss.probe_once(self.base + "/redirect", 2)
            gc.collect()
        leaks = [w for w in caught if issubclass(w.category, ResourceWarning)]
        self.assertEqual(leaks, [])

    def test_probe_timeout_is_failure(self):
        t0 = time.monotonic()
        self.assertFalse(ss.probe_once(self.base + "/slow", 0.5))
        self.assertLess(time.monotonic() - t0, 1.5)


class StateTests(unittest.TestCase):
    def test_state_tracks_last_up_and_fail_start(self):
        st = ss.LinkState(500)
        st.record(True, 1000)
        st.record(False, 2000)
        st.record(False, 3000)
        snap = st.snapshot()
        self.assertEqual(snap["lastUpAt"], 1000)
        self.assertEqual(snap["failStartedAt"], 2000)
        self.assertTrue(snap["everUp"])
        self.assertFalse(snap["lastProbeOk"])
        st.record(True, 4000)
        self.assertIsNone(st.snapshot()["failStartedAt"])
        self.assertEqual(st.snapshot()["lastUpAt"], 4000)

    def test_state_never_up(self):
        st = ss.LinkState(500)
        self.assertIsNone(st.snapshot()["lastProbeOk"])
        st.record(False, 1000)
        snap = st.snapshot()
        self.assertFalse(snap["everUp"])
        self.assertIsNone(snap["lastUpAt"])
        self.assertEqual(snap["startedAt"], 500)


class ServerTests(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp()
        with open(os.path.join(self.dir, "index.html"), "w") as f:
            f.write("<p>shell</p>")
        self.state = ss.LinkState(1000)
        cfg = {"downAfterS": 15, "probeIntervalS": 5.0, "kioskUrl": "http://kiosk.local:8080/dashboard"}
        self.srv = ss.make_server(0, self.dir, self.state, cfg)
        threading.Thread(target=self.srv.serve_forever, daemon=True).start()
        self.base = f"http://127.0.0.1:{self.srv.server_address[1]}"

    def tearDown(self):
        self.srv.shutdown()
        self.srv.server_close()

    def _get(self, path):
        try:
            with urllib.request.urlopen(self.base + path, timeout=2) as r:
                return r.status, r.headers, r.read()
        except urllib.error.HTTPError as e:
            with e:
                return e.code, e.headers, b""

    def test_status_endpoint_shape(self):
        code, headers, body = self._get("/status")
        self.assertEqual(code, 200)
        self.assertEqual(headers.get("Cache-Control"), "no-store")
        data = json.loads(body)
        self.assertEqual(set(data), {"lastProbeOk", "everUp", "lastUpAt", "startedAt", "failStartedAt",
                                     "downAfterS", "probeIntervalS", "kioskUrl", "now"})
        self.assertEqual(data["kioskUrl"], "http://kiosk.local:8080/dashboard")

    def test_frame_reloaded_is_logged(self):
        req = urllib.request.Request(self.base + "/frame-reloaded", data=b"75", method="POST")
        with contextlib.redirect_stdout(io.StringIO()) as out:
            with urllib.request.urlopen(req, timeout=2) as r:
                self.assertEqual(r.status, 204)
        self.assertIn("dashboard silent for 75s; reloaded the frame", out.getvalue())

    def test_frame_reloaded_ignores_junk_body(self):
        req = urllib.request.Request(self.base + "/frame-reloaded", data=b"rm -rf /", method="POST")
        with contextlib.redirect_stdout(io.StringIO()) as out:
            with urllib.request.urlopen(req, timeout=2) as r:
                self.assertEqual(r.status, 204)
        self.assertIn("silent for ?s", out.getvalue())

    def test_other_posts_are_404(self):
        req = urllib.request.Request(self.base + "/status", data=b"", method="POST")
        try:
            urllib.request.urlopen(req, timeout=2)
            self.fail("expected 404")
        except urllib.error.HTTPError as e:
            with e:
                self.assertEqual(e.code, 404)

    def test_root_serves_index(self):
        code, _, body = self._get("/")
        self.assertEqual(code, 200)
        self.assertIn(b"shell", body)

    def test_head_is_supported(self):
        req = urllib.request.Request(self.base + "/", method="HEAD")
        with urllib.request.urlopen(req, timeout=2) as r:
            self.assertEqual(r.status, 200)
            self.assertEqual(r.read(), b"")

    def test_binds_loopback_only(self):
        self.assertEqual(self.srv.server_address[0], "127.0.0.1")

    def test_static_no_escape(self):
        code, _, _ = self._get("/../shell_server.py")
        self.assertEqual(code, 404)
        code, _, _ = self._get("/%2e%2e/shell_server.py")
        self.assertEqual(code, 404)


class PageConfigTests(unittest.TestCase):
    """What the page is told in /status: the probe knobs plus the settle knobs."""

    def test_defaults(self):
        cfg = ss.page_config({})
        self.assertEqual(cfg, {"downAfterS": 15, "probeIntervalS": 5.0,
                               "kioskUrl": "http://kiosk.local:8080/dashboard",
                               "settleAfterS": 600, "settledLight": 72, "settledMoveS": 60,
                               "frameStaleS": 60, "frameMaxWaitS": 1800})

    def test_settle_knobs_from_env(self):
        cfg = ss.page_config({"KIOSK_SETTLE_AFTER": "30", "KIOSK_SETTLED_LIGHT": "50",
                              "KIOSK_SETTLED_MOVE": "20"})
        self.assertEqual((cfg["settleAfterS"], cfg["settledLight"], cfg["settledMoveS"]), (30, 50, 20))

    def test_light_over_100_falls_back(self):
        with contextlib.redirect_stderr(io.StringIO()) as err:
            cfg = ss.page_config({"KIOSK_SETTLED_LIGHT": "150"})
        self.assertEqual(cfg["settledLight"], 72)
        self.assertIn("KIOSK_SETTLED_LIGHT", err.getvalue())


class NotifyTests(unittest.TestCase):
    def test_sd_notify_sends_to_socket(self):
        import socket
        path = os.path.join(tempfile.mkdtemp(), "notify")
        sock = socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM)
        sock.bind(path)
        sock.settimeout(2)
        old = os.environ.get("NOTIFY_SOCKET")
        os.environ["NOTIFY_SOCKET"] = path
        try:
            ss.sd_notify("READY=1")
            self.assertEqual(sock.recv(64), b"READY=1")
        finally:
            sock.close()
            if old is None:
                os.environ.pop("NOTIFY_SOCKET", None)
            else:
                os.environ["NOTIFY_SOCKET"] = old

    def test_sd_notify_without_socket_is_a_no_op(self):
        old = os.environ.pop("NOTIFY_SOCKET", None)
        try:
            ss.sd_notify("READY=1")  # must not raise outside systemd
        finally:
            if old is not None:
                os.environ["NOTIFY_SOCKET"] = old


if __name__ == "__main__":
    unittest.main()
