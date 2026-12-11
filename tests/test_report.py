import json
import re
from pathlib import Path

from understanding.cli import main
from understanding.report import PLACEHOLDER, render_html

FIXTURE = Path(__file__).parent / "fixtures" / "todo_cli"


def embedded(html: str) -> dict:
    m = re.search(
        r'<script id="understanding-data" type="application/json">(.*?)</script>', html, re.S
    )
    assert m
    return json.loads(m.group(1))


def test_render_embeds_analysis_once():
    html = render_html({"repo": "x", "nodes": [], "edges": []})
    assert PLACEHOLDER not in html
    assert embedded(html)["repo"] == "x"


def test_repo_text_cannot_break_out_of_the_data_block():
    hostile = "</script><script>alert(1)</script><!--"
    html = render_html({"repo": hostile, "nodes": [], "edges": []})
    assert "<script>alert(1)" not in html
    assert embedded(html)["repo"] == hostile  # still round-trips exactly


def test_analyze_writes_html_and_view_rebuilds_it(tmp_path):
    out = tmp_path / "a.json"
    html = tmp_path / "a.html"
    assert main(["analyze", "--local", str(FIXTURE), "-o", str(out), "--html", str(html)]) == 0
    assert embedded(html.read_text(encoding="utf-8"))["repo"] == "todo_cli"
    html.unlink()
    assert main(["view", str(out), "--no-open"]) == 0
    assert html.exists()


def test_line_separators_are_escaped_and_source_has_none():
    html = render_html({"repo": "a\u2028b\u2029c", "nodes": [], "edges": []})
    assert "\u2028" not in html and "\u2029" not in html
    assert embedded(html)["repo"] == "a\u2028b\u2029c"
    # editors such as VS Code strip these characters when they appear literally in source
    import understanding.report as report

    source = Path(report.__file__).read_text(encoding="utf-8")
    assert "\u2028" not in source and "\u2029" not in source
