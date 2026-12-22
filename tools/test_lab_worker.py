import argparse
import http.client
import json
import io
import os
from pathlib import Path
import tempfile
import time
import unittest
import urllib.error
from unittest.mock import patch

import lab_worker as worker


class WorkerTests(unittest.TestCase):
    def test_budget_error_reports_only_the_required_allowance(self):
        with tempfile.TemporaryDirectory() as directory:
            token = Path(directory) / "token"
            token.write_text("test-key")
            api = worker.API("https://example.invalid", token)
            error = urllib.error.HTTPError("https://example.invalid", 400, "Bad Request", {},
                io.BytesIO(json.dumps({"required_github_minutes": 252, "error": "private details"}).encode()))
            with patch.object(api.opener, "open", side_effect=error):
                with self.assertRaisesRegex(ValueError, "at least 252 GitHub work minutes") as caught:
                    api.request("/api/lab/executions", {})
            self.assertNotIn("private details", str(caught.exception))

    def test_spool_survives_lost_ack_and_retries_identical_payload(self):
        class API:
            def __init__(self):
                self.calls = []

            def request(self, path, body):
                self.calls.append((path, body))
                if len(self.calls) == 1:
                    raise urllib.error.URLError("connection lost after server committed")
                return {"accepted": True}

        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "lease.pending"
            state = dict(lease={"id": "lease"}, results=[{"game": "a"}], wall_seconds=2,
                peak_rss_bytes=100, setup_seconds=1)
            worker.save(path, state)
            api = API()
            with self.assertRaises(urllib.error.URLError):
                worker.upload(api, path, state)
            self.assertTrue(path.exists())
            self.assertEqual(path.stat().st_mode & 0o777, 0o600)
            worker.upload(api, path, json.loads(path.read_text()))
            self.assertFalse(path.exists())
            self.assertEqual(api.calls[0], api.calls[1])

    def test_expired_upload_is_preserved_without_retrying_as_new_work(self):
        class API:
            def request(self, *args):
                raise urllib.error.HTTPError("https://test", 409, "expired", {}, None)

        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "lease.pending"
            state = dict(lease={"id": "lease"}, results=[], wall_seconds=0, peak_rss_bytes=0, setup_seconds=0)
            worker.save(path, state)
            worker.upload(API(), path, state)
            self.assertFalse(path.exists())
            self.assertTrue(path.with_suffix(".stale").exists())

    def pending(self, directory, **state):
        path = Path(directory) / "lease.pending"
        state = dict(lease={"id": "lease", "requests": [{}]}, results=[{"game": "a"}], wall_seconds=2,
            peak_rss_bytes=100, setup_seconds=1) | state
        worker.save(path, state)
        return path, state

    def test_a_finished_pod_waits_out_a_server_restart(self):
        errors = [urllib.error.HTTPError("https://test", 502, "Bad Gateway", {}, None),
            http.client.RemoteDisconnected("closed without response"), ConnectionResetError("reset")]

        class API:
            def request(self, *args):
                if errors:
                    raise errors.pop(0)
                return {"accepted": True}

        with tempfile.TemporaryDirectory() as directory, patch.object(worker.time, "sleep"):
            path, state = self.pending(directory)
            worker.upload_patiently(API(), path, state)
            self.assertFalse(path.exists())
        self.assertEqual(errors, [])

    def test_a_revoked_key_stops_the_upload_at_once(self):
        class API:
            calls = 0

            def request(self, *args):
                self.calls += 1
                raise urllib.error.HTTPError("https://test", 401, "revoked", {}, None)

        with tempfile.TemporaryDirectory() as directory, patch.object(worker.time, "sleep"):
            path, state = self.pending(directory)
            api = API()
            with self.assertRaises(urllib.error.HTTPError):
                worker.upload_patiently(api, path, state)
            self.assertEqual(api.calls, 1)
            self.assertTrue(path.exists())

    def test_finished_results_are_sent_before_a_new_runtime_is_needed(self):
        class API:
            token = "key"
            paths = []

            def request(self, path, body=None):
                self.paths.append(path)
                if path.endswith("/runtime"):
                    raise ValueError("Unsupported worker protocol")
                return {"accepted": True}

        with tempfile.TemporaryDirectory() as directory:
            path, _ = self.pending(directory)
            with self.assertRaises(ValueError):
                worker.work(API(), argparse.Namespace(work_dir=directory))
            self.assertEqual(API.paths, ["/api/lab/workers/leases/lease/results", "/api/lab/workers/runtime"])
            self.assertFalse(path.exists())

    def test_a_dropped_heartbeat_does_not_end_the_game(self):
        class API:
            calls = 0

            def request(self, *args):
                self.calls += 1
                raise http.client.RemoteDisconnected("closed without response")

        with tempfile.TemporaryDirectory() as directory:
            binary = Path(directory) / "fake-runner"
            binary.write_text("#!/bin/sh\ncat >/dev/null\nsleep 0.5\nprintf '%s' '{\"game\":\"a\"}'\n")
            binary.chmod(0o700)
            api = API()
            result, _ = worker.play(api, binary, Path("unused"), {"spec": {"game": "a", "max_seconds": 5}},
                {"id": "lease", "heartbeat_seconds": 0, "build": {"runner": "fixture"}})
            self.assertEqual(result["game"], "a")
            self.assertGreater(api.calls, 0)

    def test_a_game_out_of_contact_is_given_back_not_scored_as_an_error(self):
        class API:
            def request(self, *args):
                raise http.client.RemoteDisconnected("closed without response")

        with tempfile.TemporaryDirectory() as directory, patch.object(worker, "HEARTBEAT_LOST", 0.3):
            binary = Path(directory) / "fake-runner"
            binary.write_text("#!/bin/sh\ncat >/dev/null\nexec sleep 30\n")
            binary.chmod(0o700)
            with self.assertRaises(ConnectionError):
                worker.play(API(), binary, Path("unused"), {"spec": {"game": "a", "max_seconds": 5}},
                    {"id": "lease", "heartbeat_seconds": 0, "build": {"runner": "fixture"}})

    def test_game_child_gets_no_worker_credentials_and_reports_its_own_rss(self):
        with tempfile.TemporaryDirectory() as directory:
            binary = Path(directory) / "fake-runner"
            binary.write_text("#!/bin/sh\ntest -z \"$YAMA_WORKER_SECRET\" || exit 12\ncat >/dev/null\nprintf '%s' '{\"game\":\"a\"}'\n")
            binary.chmod(0o700)
            request = {"spec": {"game": "a", "max_seconds": 1}}
            lease = {"id": "lease", "heartbeat_seconds": 30, "build": {"runner": "fixture/worker-rss-2048m-v1"}}
            with patch.dict(os.environ, {"YAMA_WORKER_SECRET": "must-stay-in-parent"}):
                result, rss = worker.play(None, binary, Path("unused"), request, lease)
            self.assertEqual(result, {"game": "a", "runner": "fixture/worker-rss-2048m-v1"})
            self.assertGreater(rss, 0)

    def test_capacity_guard_and_https_policy(self):
        class Args:
            max_load = 2
            min_free_mb = 2560

        with patch.object(worker.os, "getloadavg", return_value=(1, 1, 1)), patch.object(worker, "free_memory_mb", return_value=4096):
            self.assertTrue(worker.ready(Args()))
        with patch.object(worker.os, "getloadavg", return_value=(3, 3, 3)), patch.object(worker, "free_memory_mb", return_value=4096):
            self.assertFalse(worker.ready(Args()))
        with self.assertRaises(ValueError):
            worker.API("http://production.test", "unused")
        with self.assertRaises(ValueError):
            worker.API("https://secret@production.test", "unused")

    def test_memory_guard_kills_game_and_returns_unscored_error(self):
        with tempfile.TemporaryDirectory() as directory:
            binary = Path(directory) / "stuck-runner"
            binary.write_text("#!/bin/sh\n/bin/sleep 30\n")
            binary.chmod(0o700)
            request = {"spec": {"game": "a", "seed": 1, "decks": ["a", "b"], "difficulty": "Easy", "max_seconds": 1}}
            lease = {"id": "lease", "heartbeat_seconds": 30,
                "build": {"engine": "test", "card_data": "test", "runner": "test/worker-rss-1m-v1"}}
            with patch.object(worker, "process_rss", return_value=2 * 1024**2):
                result, _ = worker.play(None, binary, Path("unused"), request, lease, max_game_mb=1)
            self.assertEqual(result["end"], "error")
            self.assertIn("RSS memory limit", result["error"])
            self.assertIsNone(result["winner"])


class MachineTests(unittest.TestCase):
    def test_new_key_stays_here_and_prints_only_its_hash(self):
        import contextlib, hashlib, sys
        with tempfile.TemporaryDirectory() as directory:
            key_file = Path(directory) / "keys" / "worker-key"
            out = io.StringIO()
            argv = ["lab_worker.py", "--server", "https://example.invalid", "--token-file", str(key_file), "new-key"]
            with patch.object(sys, "argv", argv), contextlib.redirect_stdout(out):
                worker.main()
            key = key_file.read_text()
            self.assertTrue(key.startswith("yama_pat_") and len(key) == 9 + 64)
            self.assertEqual(key_file.stat().st_mode & 0o777, 0o600)
            self.assertNotIn(key, out.getvalue())
            self.assertIn(hashlib.sha256(key.encode()).hexdigest(), out.getvalue())
            # Never overwrites a key that is already there.
            with patch.object(sys, "argv", argv), contextlib.redirect_stdout(io.StringIO()):
                with self.assertRaises(FileExistsError):
                    worker.main()
            self.assertEqual(key_file.read_text(), key)

    def test_superseded_runtime_is_deleted_only_once_no_slot_holds_it(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            old_binary, old_cards = root / "yama-server-old", root / "card-data-old.json"
            new_binary, new_cards = root / "yama-server-new", root / "card-data-new.json"
            for path in (old_binary, old_cards, new_binary, new_cards):
                path.write_bytes(b"x")
            held = worker.Runtime(old_binary, old_cards)
            worker.sweep_runtimes(root, {new_binary.name, new_cards.name})
            self.assertTrue(old_binary.exists() and old_cards.exists())
            held.close()
            worker.sweep_runtimes(root, {new_binary.name, new_cards.name})
            self.assertFalse(old_binary.exists() or old_cards.exists())
            self.assertTrue(new_binary.exists() and new_cards.exists())

    def test_spool_leftovers_go_after_a_day(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            old, fresh, pending = root / "a.stale", root / "b.partial", root / "c.pending"
            for path in (old, fresh, pending):
                path.write_text("{}")
            two_days = time.time() - 2 * 86400
            os.utime(old, (two_days, two_days))
            os.utime(pending, (two_days, two_days))
            worker.sweep_spool(root)
            self.assertFalse(old.exists())
            self.assertTrue(fresh.exists())
            # An upload still owed is never swept.
            self.assertTrue(pending.exists())


if __name__ == "__main__":
    unittest.main()
