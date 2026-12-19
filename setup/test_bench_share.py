"""Offline smoke report replay. Never launch an app, browser or model."""

from contextlib import ExitStack, redirect_stdout
import io
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

SOURCE = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(SOURCE / "tools"), str(SOURCE / "src")]
import context_probe
import localai
import protocol_probe as probe


class BenchShareTests(unittest.TestCase):
    def setUp(self):
        stack = ExitStack()
        self.addCleanup(stack.close)
        self.root = Path(stack.enter_context(tempfile.TemporaryDirectory()))
        self.private = f"{Path.home()}/private-user/mac.local/ses_ABC123"
        self.stdout = io.StringIO()
        stack.enter_context(redirect_stdout(self.stdout))
        self.host = stack.enter_context(patch.object(context_probe, "command",
                                                    side_effect=["Apple M4 Max", "26.3"]))
        self.fields = ["158.0.1.2", "newer", "98304", str(22 * 1024**3)]

    def test_recorded_metrics_allowlist(self):
        fixture = self.root / "metrics.json"
        fixture.write_text(json.dumps({
            "protocol_pass": True, "model": self.private, "fatal_error": self.private,
            "memory_before": {"physical_bytes": {"exit_code": 0, "stdout": str(48 * 1024**3)},
                              "swap": {"exit_code": 0, "stdout": "used = 0.00M"}},
            "memory_after": {"swap": {"exit_code": 0, "stdout": "used = 1.25G"}},
            "cases": {
                "stream-fast": {"metrics": {"first_seconds": {"content": 0.0}}},
                "stream-think": {"metrics": {"first_seconds": {"reasoning": 0.5, "content": 2}}},
                "tool-first": {"metrics": {"first_seconds": {"tool": 1.5}}},
                "tool-replay": {"metrics": {"first_seconds": {"content": 3}}},
                self.private: {"pass": True},
            }}))
        block = probe.share_block(json.loads(fixture.read_text()), *self.fields)
        from kryn import __version__
        self.assertIn(f"KRYN {__version__} bench", block)
        for item in ("Apple M4 Max", "48 GiB", "26.3", "158.0.1.2", "newer", "98304", "22 GiB",
                     "protocol_pass: True", "fast 0.000", "thinking 0.500", "tool 1.500",
                     "tool replay 3.000", "0 → 1280"):
            self.assertIn(item, block)
        for item in (str(Path.home()), "private-user", "mac.local", "ses_ABC123"):
            self.assertNotIn(item, block)
        self.assertEqual(self.host.call_count, 2)

    def test_embedded_text_and_invalid_measurements_are_not_shared(self):
        self.host.side_effect = ["Apple M4 Max\n" + self.private, "26.1 " + self.private]
        report = {"protocol_pass": self.private, "memory_before": {
            "physical_bytes": {"exit_code": 0, "stdout": self.private},
            "swap": {"exit_code": 0, "stdout": "used = ...M " + self.private}},
            "cases": {"stream-fast": {"metrics": {"first_seconds": {
                "reasoning": True, "content": self.private, "tool": float("inf")}}}}}
        block = probe.share_block(report, *[self.private] * 4)
        self.assertIn("fast n/a", block)
        self.assertIn("protocol_pass: False", block)
        self.assertNotIn(self.private, block)
        self.assertLess(len(block), 400)

    def test_plain_probe_still_reports_its_own_metrics_path(self):
        argv = ["probe", "--base-url", "http://127.0.0.1:8000", "--model", "fixture",
                "--runs-dir", str(self.root)]

        def success(args, folder, cases):
            cases["health"] = {"pass": True}

        with patch.object(sys, "argv", argv), patch.object(probe, "run", side_effect=success), \
                patch.object(probe, "memory_snapshot", return_value={}):
            self.assertEqual(probe.main(), 0)
        result = json.loads(self.stdout.getvalue())
        self.assertIs(result["protocol_pass"], True)
        self.assertTrue(Path(result["metrics"]).is_file())
        self.host.assert_not_called()

    def test_current_failed_run_does_not_share_a_previous_success(self):
        previous = self.root / "runs/protocol-old/metrics.json"
        previous.parent.mkdir(parents=True)
        previous.write_text('{"protocol_pass": true}')
        health = dict(active_requests=0, waiting_requests=0, max_model_len=98304,
                      model_memory_max=22 * 1024**3)

        def guarded(server, command, project, outcome, **limits):
            self.assertEqual(limits["warning_samples"], 2)
            self.assertEqual(limits["timeout"], 1500)
            with patch.object(sys, "argv", command[3:]):
                return probe.main()

        with ExitStack() as stack:
            for name in ("prerequisites", "with_verified_skill", "NativeServer", "inventory",
                         "await_runtime_idle"):
                stack.enter_context(patch.object(localai, name))
            stack.enter_context(patch.object(localai, "ROOT", self.root))
            stack.enter_context(patch.object(localai, "dependency_report", return_value={
                "chrome": "158.0.1.2", "chrome_compatibility": "newer"}))
            stack.enter_context(patch.object(localai, "ensure_runtime", return_value=health))
            stack.enter_context(patch.object(localai, "guarded_run", side_effect=guarded))
            stack.enter_context(patch.object(localai.improvement, "record_outcome"))
            stack.enter_context(patch.object(localai.learning, "foreground"))
            stack.enter_context(patch.object(probe, "memory_snapshot", return_value={}))
            stack.enter_context(patch.object(probe, "run", side_effect=RuntimeError(self.private)))
            self.assertEqual(localai.main(["bench", "--share"]), 1)
        output = self.stdout.getvalue()
        self.assertIn("protocol_pass: False", output)
        self.assertNotIn(str(self.root), output)
        self.assertNotIn(self.private, output)
        current, = set(previous.parents[1].glob("*/metrics.json")) - {previous}
        self.assertIn(self.private, json.loads(current.read_text())["fatal_error"])
