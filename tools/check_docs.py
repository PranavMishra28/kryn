"""Check repository entry points and local Markdown link destinations."""
from functools import cache
from pathlib import Path
import re
from urllib.parse import unquote, urlsplit

ROOT = Path(__file__).resolve().parents[1]
DOCS = ("AGENTS.md", "CONTRIBUTING.md", "plan.md", "README.md", "SECURITY.md", "evals/README.md",
        "research/README.md", "research/PROTOCOL.md", "research/DEVELOPMENT.md", "research/EXTERNAL.md",
        *(str(p.relative_to(ROOT)) for p in sorted((ROOT / "docs").rglob("*.md"))))
REQUIRED = ("AGENTS.md", "CONTRIBUTING.md", "plan.md", "README.md", "SECURITY.md", "Makefile")
# A link label can itself contain an image (for example, an install badge).
LINK = re.compile(r"(?<!!)\[(?:[^\[\]]|!\[[^]]*\]\([^)]*\))+\]\(([^)]+)\)")


@cache
def markdown(path):
    """Blank fenced examples without changing source line numbers."""
    lines = path.read_text(encoding="utf-8").splitlines()
    fence = None
    for index, line in enumerate(lines):
        if fence:
            if fence.fullmatch(line):
                fence = None
        elif match := re.match(r"^ {0,3}(`{3,}|~{3,})", line):
            marker = match[1]
            fence = re.compile(rf" {{0,3}}{marker}{marker[0]}*[ \t]*")
        else:
            continue
        lines[index] = ""
    return "\n".join(lines)


@cache
def anchors(path):
    used = set()
    for title in re.findall(r"^ {0,3}#{1,6}[ \t]+(.+)$", markdown(path), re.MULTILINE):
        title = re.sub(r"[ \t]+#+$", "", title.strip())
        base = re.sub(r"[^\w -]", "", title.lower()).replace(" ", "-")
        slug = base
        suffix = 0
        while slug in used:
            suffix += 1
            slug = f"{base}-{suffix}"
        used.add(slug)
    return used


errors = []
for name in REQUIRED:
    if not (ROOT / name).is_file():
        errors.append(f"Missing repository entry point: {name}")
for name in DOCS:
    file = ROOT / name
    if not file.is_file():
        continue
    text = markdown(file)
    for match in LINK.finditer(text):
        target = match[1]
        parsed = urlsplit(target)
        if parsed.scheme or parsed.netloc:
            continue
        destination = (file.parent / unquote(parsed.path) if parsed.path else file).resolve()
        if not destination.is_relative_to(ROOT) or not destination.exists():
            errors.append(f"{name}: broken local link {target}")
        elif (parsed.fragment and destination.suffix.lower() == ".md" and destination.is_file()
              and unquote(parsed.fragment) not in anchors(destination)):
            line = text.count("\n", 0, match.start()) + 1
            errors.append(f"{name}:{line}: broken local anchor {target}")
if errors:
    raise SystemExit("\n".join(errors))
print(f"Checked {len(DOCS)} documentation entry points and local links")
