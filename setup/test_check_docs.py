"""Exercise the documentation checker against disposable repository files."""
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest


class CheckDocsTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        for name in ("AGENTS.md", "CONTRIBUTING.md", "plan.md", "Makefile", "SECURITY.md"):
            (self.root / name).touch()
        self.checker = self.root / "tools/check_docs.py"
        self.checker.parent.mkdir()
        shutil.copyfile(Path(__file__).resolve().parents[1] / "tools/check_docs.py", self.checker)

    def check(self, readme, errors=()):
        (self.root / "README.md").write_text(readme)
        result = subprocess.run([sys.executable, "-B", self.checker], capture_output=True, text=True)
        self.assertEqual(result.returncode, int(bool(errors)), result.stderr)
        self.assertEqual(result.stderr.splitlines(), list(errors))

    def test_renamed_heading_and_partial_repair(self):
        (self.root / "SECURITY.md").write_text("\n" * 24 + "[README](README.md#install)")
        links = "\n" * 13 + "[![badge](badge.svg)](#install)\n\n\n[Install](#install)\n"
        self.check(links + "## Install")
        renamed = links + "## Quick Install"
        remaining = "SECURITY.md:25: broken local anchor README.md#install"
        self.check(renamed, ["README.md:14: broken local anchor #install",
                             "README.md:17: broken local anchor #install", remaining])
        self.check(renamed.replace("#install", "#quick-install"), [remaining])

    def test_slug_suffixes_and_fenced_heading(self):
        text = ("## A_B - Test!\n" * 3 + "```md\n## Example\n```\n"
                "[first](#a_b---test) [third](#a_b---test-2) [second](#a_b---test%2D1)\n"
                "[outside](https://example.org/#missing) [bad](#example)")
        self.check(text, ["README.md:8: broken local anchor #example"])
