"""Write the self-contained HTML viewer with an analysis embedded in it."""

from __future__ import annotations

import json
from importlib import resources
from typing import Any

PLACEHOLDER = '<script id="understanding-data" type="application/json">null</script>'


CSP_STATIC = "img-src data:; font-src data:; worker-src blob:"
# The live map may also talk to its own helper, and show Spotify's embedded player for the radio
# (the player runs in its own frame, on Spotify's origin). A saved file still connects nowhere.
CSP_LIVE = f"{CSP_STATIC}; connect-src 'self'; frame-src https://open.spotify.com"
PYPI = "https://pypi.org https://files.pythonhosted.org"


def render_html(
    analysis: dict[str, Any], live_token: str | None = None, pyodide: str | None = None
) -> str:
    """The map as one HTML file. With ``live_token`` the page may talk to the local helper
    started by ``understanding serve`` (same origin only); a saved file never can."""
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
    html = template.replace(PLACEHOLDER, block)
    if live_token is not None:
        if not live_token.isalnum():
            raise ValueError("token must be letters and digits")
        csp = CSP_LIVE
        if pyodide:
            # Runs in the browser: Python compiled to WebAssembly, loaded from ``pyodide`` (its
            # CDN, or the helper), plus the packages the repo needs from PyPI. The worker
            # that runs the program removes its own network access before the program starts.
            src = "'self'" if pyodide.startswith("/") else pyodide
            csp = csp.replace("connect-src 'self'", f"connect-src 'self' {src} {PYPI}")
            html = html.replace(
                "script-src 'unsafe-inline'",
                f"script-src 'unsafe-inline' 'wasm-unsafe-eval' {src}",
                1,
            )
            # the JavaScript sandbox worker, served by the helper with its own stricter policy
            csp = csp.replace("worker-src blob:", "worker-src blob: 'self'")
        html = html.replace(CSP_STATIC, csp, 1)
        html = html.replace(
            "</head>", f'<meta name="understanding-live" content="{live_token}" />\n</head>', 1
        )
    return html
