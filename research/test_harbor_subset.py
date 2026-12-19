"""Exercise the subset CLI with disposable checkouts, without Harbor or Docker."""

from contextlib import redirect_stderr, redirect_stdout
import io
import json
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

from research import run_harbor_subset as subset


class SubsetTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name)
        self.out = root / "private"
        self.harbor = root / "harbor"
        self.tasks = root / "tasks"
        self.args = ["sqlite-with-gcov", "native", "--harbor", str(self.harbor),
                     "--tasks", str(self.tasks), "--output", str(self.out)]

    def test_rejects_unknown_task_and_arm(self):
        for args in (["../other", "native"], ["sqlite-with-gcov", "both"]):
            with self.assertRaises(SystemExit), redirect_stderr(io.StringIO()):
                subset.main(args + self.args[2:])
        self.assertFalse(self.out.exists())

    def test_either_pin_mismatch_stops_before_launch(self):
        harbor = subset.subset()["sqlite-with-gcov", "native"]["harbor_commit"]
        for commits, label in ((["wrong"], "Harbor"), ([harbor, "wrong"], "Terminal-Bench")):
            error = io.StringIO()
            with patch.object(subset, "source_commit", side_effect=commits), \
                    self.assertRaises(SystemExit), redirect_stderr(error):
                subset.main(self.args)
            self.assertIn(label, error.getvalue())
            self.assertFalse(self.out.exists())

    def test_partial_trajectory_does_not_turn_an_ungraded_arm_into_zero(self):
        pin = subset.subset()["raman-fitting", "kryn"]
        (self.out / "agent").mkdir(parents=True)
        (self.out / "agent/trajectory.json").write_text('{"steps": [')
        result = subset.receipt(self.out, pin, 1)
        self.assertIsNone(result["official_reward"])
        self.assertIsNone(result["tokens"])
        self.assertIsNone(result["guard_cancelled"])

    def checkout(self, repo, relative, text):
        file = repo / relative
        file.parent.mkdir(parents=True)
        file.write_text(text)
        for args in (["init", "-q"], ["add", relative],
                     ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
                      "commit", "--no-gpg-sign", "-qm", "fixture"]):
            subprocess.run(["git", "-C", repo, *args], check=True)
        return subset.source_commit(repo)

    def test_failed_arm_keeps_zero_reward_and_trajectory_counts(self):
        harbor = self.checkout(self.harbor, "src/harbor/__init__.py", "PINNED = True")
        tasks = self.checkout(self.tasks, "sqlite-with-gcov/task.toml",
                              '[environment]\ndocker_image = "alexgshaw/sqlite-with-gcov:test"\n')
        pins = subset.subset()
        pin = pins["sqlite-with-gcov", "native"]
        pin["harbor_commit"] = harbor

        # Run a real subprocess in place of calibration, without Docker or a model.
        root = self.out.parent / "kryn"
        (root / "research").mkdir(parents=True)
        (root / "research/run_harbor_calibration.py").write_text("""
import json
from pathlib import Path
import sys
import harbor
assert harbor.PINNED
_, task, directory, name, option, arm = sys.argv
assert (option, arm) == ("--arm", "native")
trial = Path(directory) / name
(trial / "host-guard").mkdir(parents=True)
(trial / "agent").mkdir()
report = {"reward": 0, "inference_requests": 5, "guard_cancelled": False,
          "agent_wall_elapsed_seconds": 4, "agent_wall_limit_seconds": 900}
(trial / "host-guard/summary.json").write_text(json.dumps(report))
(trial / "agent/trajectory.json").write_text(json.dumps({
    "final_metrics": {"total_prompt_tokens": 42}, "steps": ["private"]}))
sys.exit(1)
""")
        with patch.object(subset, "subset", return_value=pins), \
                patch.object(subset, "TASKS_COMMIT", tasks), \
                patch.object(subset, "ROOT", root), redirect_stdout(io.StringIO()):
            self.assertEqual(subset.main(self.args), 1)
            with self.assertRaises(FileExistsError):
                subset.main(self.args)
        self.assertIn(pin["image_digest"], (self.out / "sqlite-with-gcov/task.toml").read_text())
        receipt = json.loads((self.out / "receipt.json").read_text())
        self.assertEqual(receipt["official_reward"], 0)
        self.assertEqual(receipt["tokens"]["total_prompt_tokens"], 42)
        self.assertNotIn("private", json.dumps(receipt))
        self.assertEqual(receipt["inference_requests"], 5)
        self.assertEqual(receipt["agent_wall_seconds"], 4)
        self.assertIs(receipt["guard_cancelled"], False)
