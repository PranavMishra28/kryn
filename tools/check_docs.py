"""Check repository entry points and local Markdown link destinations."""
from pathlib import Path
import re
from urllib.parse import unquote, urlsplit

ROOT = Path(__file__).resolve().parents[1]
REQUIRED = ("AGENTS.md", "CONTRIBUTING.md", "plan.md", "README.md", "SECURITY.md", "Makefile")


def documentation_files(root: Path) -> tuple[str, ...]:
    """Return the repository's documentation entry points, relative to root."""
    fixed = (
        "AGENTS.md",
        "CONTRIBUTING.md",
        "plan.md",
        "README.md",
        "SECURITY.md",
        "evals/README.md",
        "research/README.md",
        "research/PROTOCOL.md",
        "research/DEVELOPMENT.md",
        "research/EXTERNAL.md",
    )
    docs_dir = root / "docs"
    nested = (
        str(path.relative_to(root))
        for path in sorted(docs_dir.rglob("*.md"))
    ) if docs_dir.is_dir() else ()
    return (*fixed, *nested)


def heading_slugs(markdown: str) -> set[str]:
    """Build GitHub-style heading anchors, including duplicate-heading suffixes."""
    counts: dict[str, int] = {}
    slugs: set[str] = set()
    lines = markdown.splitlines()
    in_fence = False
    fence_marker = ""

    for index, line in enumerate(lines):
        fence = re.match(r"^ {0,3}(`{3,}|~{3,})", line)
        if fence:
            marker = fence.group(1)
            if not in_fence:
                in_fence = True
                fence_marker = marker[0]
            elif marker[0] == fence_marker:
                in_fence = False
            continue
        if in_fence:
            continue

        atx = re.match(r"^ {0,3}#{1,6}[ \t]+(.+?)\s*#*\s*$", line)
        heading = atx.group(1) if atx else None
        if heading is None and index + 1 < len(lines):
            if re.match(r"^ {0,3}(?:=+|-+)\s*$", lines[index + 1]) and line.strip():
                heading = line.strip()
        if heading is None:
            continue

        # Match GitHub's basic slug rules: lowercase, remove punctuation except
        # hyphens/underscores, then replace whitespace with hyphens.
        heading = re.sub(r"\[([^]]+)\]\([^)]*\)", r"\1", heading)
        heading = heading.replace("`", "")
        base = re.sub(r"[^\w\s-]", "", heading.lower(), flags=re.UNICODE)
        base = re.sub(r"\s+", "-", base.strip())
        if not base:
            continue

        occurrence = counts.get(base, 0)
        counts[base] = occurrence + 1
        slugs.add(base if occurrence == 0 else f"{base}-{occurrence}")

    return slugs


def check_docs(root: Path = ROOT) -> list[str]:
    """Return all missing-entry-point, broken-local-link, and broken-anchor errors."""
    root = root.resolve()
    errors: list[str] = []

    for name in REQUIRED:
        if not (root / name).is_file():
            errors.append(f"Missing repository entry point: {name}")

    for name in documentation_files(root):
        source = root / name
        if not source.is_file():
            continue

        markdown = source.read_text(encoding="utf-8")
        source_slugs: set[str] | None = None
        for target in re.findall(r"(?<!!)\[[^]]+\]\(([^)]+)\)", markdown):
            parsed = urlsplit(target.strip())
            if parsed.scheme or parsed.netloc:
                continue

            # A fragment-only link targets the current Markdown file.
            destination_path = unquote(parsed.path) if parsed.path else source.name
            destination = (source.parent / destination_path).resolve()
            if not destination.is_relative_to(root) or not destination.exists():
                errors.append(f"{name}: broken local link {target}")
                continue

            if parsed.fragment and destination.suffix.lower() == ".md":
                if destination == source:
                    if source_slugs is None:
                        source_slugs = heading_slugs(markdown)
                    available_slugs = source_slugs
                else:
                    try:
                        available_slugs = heading_slugs(destination.read_text(encoding="utf-8"))
                    except (OSError, UnicodeError):
                        errors.append(f"{name}: cannot read Markdown anchor target {target}")
                        continue

                fragment = unquote(parsed.fragment).lower()
                if fragment not in available_slugs:
                    errors.append(f"{name}: broken local anchor {target}")

    return errors


def main() -> None:
    errors = check_docs()
    if errors:
        raise SystemExit("\n".join(errors))
    print(f"Checked {len(documentation_files(ROOT))} documentation entry points and local links")


if __name__ == "__main__":
    main()
