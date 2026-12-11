"""Write the self-contained HTML viewer with an analysis embedded in it."""

from __future__ import annotations

import json
from importlib import resources
from typing import Any

PLACEHOLDER = '<script id="understanding-data" type="application/json">null</script>'


def render_html(analysis: dict[str, Any]) -> str:
    template = (
        resources.files("understanding").joinpath("viewer_dist/index.html").read_text("utf-8")
    )
    if template.count(PLACEHOLDER) != 1:
        raise RuntimeError("viewer template is missing its data placeholder; rebuild the viewer")
    # The analysis holds text copied from the analyzed repo. Escaping every "<", ">" and "&"
    # keeps a snippet such as "</script>" from ending the data block and running as HTML.
    data = (
        json.dumps(analysis, separators=(",", ":"))
        .replace("<", "\\u003c")
        .replace(">", "\\u003e")
        .replace("&", "\\u0026")
        .replace("\u2028", "\\u2028")
        .replace("\u2029", "\\u2029")
    )
    block = f'<script id="understanding-data" type="application/json">{data}</script>'
    return template.replace(PLACEHOLDER, block)
