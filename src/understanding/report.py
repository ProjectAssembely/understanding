"""Write the self-contained HTML viewer with an analysis embedded in it."""

from __future__ import annotations

import json
from importlib import resources
from typing import Any

PLACEHOLDER = '<script id="understanding-data" type="application/json">null</script>'


CSP_STATIC = "img-src data:; font-src data:; worker-src blob:"
# The live map may also reach the reader's own Spotify for the radio (sign-in and "what's
# playing", read-only) and show its cover art. A saved file still connects nowhere.
SPOTIFY_CONNECT = "https://accounts.spotify.com https://api.spotify.com"
SPOTIFY_IMAGES = "https://i.scdn.co https://*.scdn.co https://*.spotifycdn.com"
CSP_LIVE = (
    f"img-src data: {SPOTIFY_IMAGES}; font-src data:; worker-src blob:; "
    f"connect-src 'self' {SPOTIFY_CONNECT}"
)


def render_html(analysis: dict[str, Any], live_token: str | None = None) -> str:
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
        html = html.replace(CSP_STATIC, CSP_LIVE, 1)
        html = html.replace(
            "</head>", f'<meta name="understanding-live" content="{live_token}" />\n</head>', 1
        )
    return html
