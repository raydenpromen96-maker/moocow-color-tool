"""Build the self-contained, trilingual workbench for use without a connection."""

import argparse
from pathlib import Path
import re

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("destination", type=Path, help="output HTML file")
destination = parser.parse_args().destination
repo = Path(__file__).resolve().parents[1]
html = (repo / "index.html").read_text(encoding="utf-8")


def inline_script(match):
    code = (repo / match[1]).read_text(encoding="utf-8")
    if "</script" in code.lower():
        raise ValueError(f"Cannot safely inline {match[1]}")
    return "<script>\n" + code + "\n</script>"


html = re.sub(r'<script src="(\./src/[^"]+)"></script>', inline_script, html)
html = re.sub(r'<link rel="stylesheet" href="(\./styles/[^"]+)">',
              lambda m: "<style>\n" + (repo / m[1]).read_text(encoding="utf-8") + "\n</style>", html)
if re.search(r'<(?:script\b[^>]*src=|link\b[^>]*href=)', html):
    raise ValueError("The application still requires external resources")
notices = "\n".join((repo / name).read_text(encoding="utf-8") for name in ("LICENSE", "THIRD_PARTY_NOTICES.md"))
html = html.replace("</body>", "<!--\n" + notices.replace("--", "—") + "\n-->\n</body>")
destination.parent.mkdir(parents=True, exist_ok=True)
destination.write_text(html, encoding="utf-8")
