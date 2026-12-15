"""Tests for local Markdown link and heading-anchor validation."""
from pathlib import Path
import tempfile
import unittest

from tools.check_docs import check_docs, heading_slugs


class HeadingSlugTests(unittest.TestCase):
    def test_github_style_punctuation_and_duplicate_suffixes(self):
        markdown = """# First installation!
# First installation!
## API_v2: setup & usage
"""
        self.assertEqual(
            heading_slugs(markdown),
            {"first-installation", "first-installation-1", "api_v2-setup-usage"},
        )

    def test_ignores_headings_inside_fenced_code_blocks(self):
        markdown = """# Real heading

```md
# Not a real heading
```

Real setext heading
-------------------
"""
        self.assertEqual(
            heading_slugs(markdown),
            {"real-heading", "real-setext-heading"},
        )


class LocalAnchorCheckTests(unittest.TestCase):
    def test_valid_cross_file_and_same_file_anchors_pass(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            for name in ("AGENTS.md", "CONTRIBUTING.md", "plan.md", "SECURITY.md", "Makefile"):
                (root / name).write_text("placeholder", encoding="utf-8")
            (root / "docs").mkdir()
            (root / "docs" / "guide.md").write_text(
                "# Install\n\n# Install\n", encoding="utf-8"
            )
            (root / "README.md").write_text(
                "# Overview\n\n[Cross-file](docs/guide.md#install-1)\n"
                "[Same-file](#overview)\n",
                encoding="utf-8",
            )

            self.assertEqual(check_docs(root), [])

    def test_broken_cross_file_and_same_file_anchors_are_reported(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            for name in ("AGENTS.md", "CONTRIBUTING.md", "plan.md", "SECURITY.md", "Makefile"):
                (root / name).write_text("placeholder", encoding="utf-8")
            (root / "docs").mkdir()
            (root / "docs" / "guide.md").write_text("# Install\n", encoding="utf-8")
            (root / "README.md").write_text(
                "# Overview\n\n[Missing file anchor](docs/guide.md#missing)\n"
                "[Missing self anchor](#not-here)\n",
                encoding="utf-8",
            )

            errors = check_docs(root)
            self.assertEqual(len(errors), 2)
            self.assertTrue(any("docs/guide.md#missing" in error for error in errors))
            self.assertTrue(any("#not-here" in error for error in errors))


if __name__ == "__main__":
    unittest.main()
