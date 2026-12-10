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
