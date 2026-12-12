"""``understanding serve``: the map plus a small helper on this machine that explains code live.

The helper listens on 127.0.0.1 only. It holds the API key in memory for as long as it runs and
never writes it to disk or into the page; the browser only ever talks to the helper. Each page
load gets a random token, and every API call must carry it and come with a local Host header,
so other websites (and DNS-rebinding tricks) cannot use the helper. Answers are cached next to
the analysis, so asking again is free.
"""

from __future__ import annotations

import hashlib
import hmac
import json
import os
import re
import secrets
import threading
from collections.abc import Callable
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

from understanding import explain as ex
from understanding.budget import Budget, Budgeted, OverBudget
from understanding.report import render_html

MAX_BODY = 16_384


def has_claude_credentials() -> bool:
    """Whether the Anthropic SDK will find credentials without a key typed into the page."""
    if os.environ.get("ANTHROPIC_API_KEY") or os.environ.get("ANTHROPIC_AUTH_TOKEN"):
        return True
    cfg = Path(os.environ.get("XDG_CONFIG_HOME", Path.home() / ".config")) / "anthropic"
    return cfg.is_dir() and any(cfg.iterdir())


class Helper:
    """State shared by every request: the analysis, the model connection and the cache."""

    def __init__(
        self,
        data: dict,
        analysis_path: Path,
        provider: str = "claude",
        model: str | None = None,
        ollama_host: str = "http://localhost:11434",
        make_claude: Callable[[str, str | None], ex.Provider] | None = None,
        budget: Budget | None = None,
    ) -> None:
        self.data = data
        self.path = analysis_path
        self.cache_path = analysis_path.with_suffix(".explain-cache.json")
        self.kind = provider
        defaults = {
            "claude": (ex.DEFAULT_MODEL, ex.DEEP_MODEL),
            "ollama": (ex.OLLAMA_MODEL, ex.OLLAMA_MODEL),
            "claude-code": (ex.CC_MODEL, ex.CC_DEEP_MODEL),
            "hybrid": (ex.DEFAULT_MODEL, ex.DEEP_MODEL),  # Claude's half; Ollama's below
        }[provider]
        # one model when the user names it; otherwise a light one, and a stronger one for
        # modules, the whole system and "more context"
        self.model: str = model or defaults[0]
        self.deep_model: str = model or defaults[1]
        self.facts = ex.Facts(data)
        self.token = secrets.token_hex(16)
        self.lock = threading.Lock()
        self.budget = budget or Budget(path=None)  # tests and embedders: no daily file
        self._make_claude = make_claude or self._claude
        self.provider: ex.Provider | None = None
        self.local: ex.Provider | None = None
        if provider == "hybrid":
            self.local = ex.OllamaProvider(model or ex.OLLAMA_MODEL, ollama_host)
            if model:  # the named model is the local one; Claude keeps its own split
                self.model, self.deep_model = defaults
        if provider == "hybrid":
            if has_claude_credentials():
                self.provider = self._with_local(self._make_claude(self.model, None))
        elif provider == "ollama":
            self.provider = ex.OllamaProvider(self.model, ollama_host)
        elif provider == "claude-code":
            # raises StopExplaining when Claude Code is not installed
            self.provider = ex.ClaudeCodeProvider(self.model, deep_model=self.deep_model)
        elif has_claude_credentials():
            self.provider = self._make_claude(self.model, None)
        try:
            self.cache: dict[str, Any] = json.loads(self.cache_path.read_text("utf-8"))
        except (OSError, ValueError):
            self.cache = {}

    def _claude(self, model: str, key: str | None) -> ex.Provider:
        try:
            import anthropic
        except ImportError as e:
            raise ex.StopExplaining(
                "the helper needs the anthropic package: pip install 'understanding[ai]'"
            ) from e
        client = anthropic.Anthropic(api_key=key) if key else anthropic.Anthropic()
        return ex.ClaudeProvider(model, client=client, deep_model=self.deep_model)

    def _with_local(self, cloud: ex.Provider) -> ex.Provider:
        return ex.HybridProvider(self.local, cloud) if self.local else cloud

    def status(self) -> dict:
        return {
            "connected": self.provider is not None,
            "provider": self.kind,
            "model": self._model_names() if self.provider else None,
            "usage": self.budget.snapshot(),
        }

    def _model_names(self) -> str:
        if isinstance(self.local, ex.OllamaProvider):
            return f"{self.local.model} on this machine, Claude for the big picture"
        if self.model == self.deep_model:
            return self.model
        return f"{self.model}, {self.deep_model} for wider views"

    def set_key(self, key: str) -> dict:
        key = key.strip()
        if self.kind not in ("claude", "hybrid"):
            raise ex.ExplainError("this helper needs no key: it does not use the Anthropic API")
        if not key.startswith("sk-ant-") or len(key) > 300 or not key.isprintable():
            raise ex.ExplainError("that does not look like an Anthropic API key (sk-ant-...)")
        self.provider = self._with_local(self._make_claude(self.model, key))
        return self.status()

    def explain(self, req: dict) -> dict:
        what = req.get("what")
        nid = str(req.get("id", ""))
        line = int(req.get("line") or 0)
        token = str(req.get("token") or "")
        end = int(req.get("end") or 0)
        force = bool(req.get("force"))
        # the reader level from the viewer; each level is its own answer, cached on its own
        audience = ex.audience_of(req.get("level"))
        per = "" if audience == "familiar" else f"|{audience}"
        if what == "question":
            return self.question(req, per, audience)
        if what not in ("node", "lines", "token", "range", "more"):
            raise ex.ExplainError("ask for node, lines, range, more, token or question")
        if nid not in self.facts.by_id:
            raise ex.ExplainError(f"unknown node {nid!r}")
        # keyed on the code's fingerprint (and where it starts, for answers that name lines),
        # so a re-analysis keeps answers for unchanged code and drops them for changed code
        digest = self.facts.digest(nid)
        if what == "node":
            key = f"node|{digest}{per}"
        else:
            at = self.facts.by_id[nid].get("line_start") or 0
            key = f"{what}|{digest}@{at}|{line}|{token}" + (f"|{end}" if what == "range" else "")
            key += per
        done = self.data.setdefault("explanations", {})
        if what == "node" and not force and not per:
            if nid in done:
                return {"result": done[nid], "cached": True}
            if key in self.cache:
                done[nid] = self.cache[key]
                return {"result": done[nid], "cached": True}
        elif key in self.cache:
            return {"result": self.cache[key], "cached": True}
        if self.provider is None:
            raise NeedKey()
        provider = Budgeted(self.provider, self.budget)
        try:
            if what == "node":
                result = ex.explain_one(self.data, provider, nid, force, audience)
            elif what == "lines":
                result = ex.explain_lines(self.data, provider, nid, audience)
            elif what == "more":
                result = ex.explain_more(self.data, provider, nid, audience)
            elif what == "range":
                result = ex.explain_range(self.data, provider, nid, line, end, audience)
            else:
                result = ex.explain_token(self.data, provider, nid, line, token, audience)
        except OverBudget:
            raise
        except ex.StopExplaining:
            if self.kind == "claude":
                self.provider = None  # the key was refused: ask for another
            raise
        with self.lock:
            if what == "node" and not per:
                self.path.write_text(json.dumps(self.data, indent=1), encoding="utf-8")
            if what != "node" or result.get("model") != ex.NO_AI:
                self.cache[key] = result
                self.cache_path.write_text(json.dumps(self.cache, indent=1), encoding="utf-8")
        return {"result": result, "cached": False, "usage": self.budget.snapshot()}

    def question(self, req: dict, per: str, audience: str) -> dict:
        """A reader's own question. Cached on the question's words, the place it was asked
        at and that place's code, so asking again (or another reader asking) is free."""
        q = ex.clean_question(req.get("question"))
        nid = str(req.get("id") or "")
        if nid and nid not in self.facts.by_id:
            raise ex.ExplainError(f"unknown node {nid!r}")
        hints = req.get("hints") or []
        hints = [str(h) for h in hints[: ex.MAX_HINTS]] if isinstance(hints, list) else []
        repo = next((n["id"] for n in self.data["nodes"] if n["kind"] == "repo"), None)
        whole = self.facts.digest(repo) if repo else "-"
        at = self.facts.digest(nid) if nid else ""
        # "calm": answers written before the tone rule are not reused
        story = ex.clean_story(req.get("story"))
        history = ex.clean_history(req.get("history"))
        key = f"question|calm|{whole}|{at}|{_question_key(q)}{per}"
        if story or history:
            # a question asked inside a tour depends on what came before it
            seen = json.dumps([story, history], sort_keys=True).encode()
            key += f"|ctx:{hashlib.sha256(seen).hexdigest()[:16]}"
        if key in self.cache:
            return {"result": self.cache[key], "cached": True}
        if self.provider is None:
            raise NeedKey()
        provider = Budgeted(self.provider, self.budget)
        try:
            result = ex.answer_question(
                self.data, provider, q, nid or None, hints, audience, story, history
            )
        except ex.StopExplaining:
            if self.kind == "claude":
                self.provider = None
            raise
        with self.lock:
            self.cache[key] = result
            self.cache_path.write_text(json.dumps(self.cache, indent=1), encoding="utf-8")
        return {"result": result, "cached": False, "usage": self.budget.snapshot()}


def _question_key(q: str) -> str:
    return re.sub(r"[^a-z0-9 ]+", "", q.lower()).strip()


class NeedKey(ex.ExplainError):
    def __init__(self) -> None:
        super().__init__("no model is connected: add an API key")


def make_handler(helper: Helper, port_ref: list[int]) -> type[BaseHTTPRequestHandler]:
    class Handler(BaseHTTPRequestHandler):
        server_version = "understanding"

        def log_message(self, fmt: str, *args: Any) -> None:  # quiet; never log bodies
            pass

        def _send(self, code: int, body: bytes, ctype: str) -> None:
            self.send_response(code)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.send_header("X-Content-Type-Options", "nosniff")
            self.end_headers()
            self.wfile.write(body)

        def _json(self, code: int, obj: dict) -> None:
            self._send(code, json.dumps(obj).encode(), "application/json")

        def _local(self) -> bool:
            host = self.headers.get("Host", "")
            return host in (f"127.0.0.1:{port_ref[0]}", f"localhost:{port_ref[0]}")

        def _allowed(self) -> bool:
            got = self.headers.get("X-Understanding-Token", "")
            return self._local() and hmac.compare_digest(got, helper.token)

        def do_GET(self) -> None:  # noqa: N802
            if not self._local():
                return self._send(403, b"forbidden", "text/plain")
            # /spotify is where Spotify sends the reader back after the radio's sign-in
            if urlsplit(self.path).path in ("/", "/index.html", "/spotify"):
                html = render_html(helper.data, live_token=helper.token)
                return self._send(200, html.encode(), "text/html; charset=utf-8")
            if self.path == "/api/status":
                if not self._allowed():
                    return self._json(403, {"error": "forbidden"})
                return self._json(200, helper.status())
            self._send(404, b"not found", "text/plain")

        def do_POST(self) -> None:  # noqa: N802
            if not self._allowed():
                return self._json(403, {"error": "forbidden"})
            if self.headers.get("Content-Type", "").split(";")[0] != "application/json":
                return self._json(415, {"error": "send JSON"})
            size = int(self.headers.get("Content-Length") or 0)
            if size > MAX_BODY:
                return self._json(413, {"error": "too large"})
            try:
                req = json.loads(self.rfile.read(size) or b"{}")
            except ValueError:
                return self._json(400, {"error": "bad JSON"})
            try:
                if self.path == "/api/key":
                    return self._json(200, helper.set_key(str(req.get("key", ""))))
                if self.path == "/api/explain":
                    return self._json(200, helper.explain(req))
            except NeedKey as e:
                return self._json(401, {"error": str(e), "need_key": True})
            except OverBudget as e:
                return self._json(
                    429, {"error": str(e), "over_budget": True, "usage": helper.budget.snapshot()}
                )
            except ex.StopExplaining as e:
                return self._json(
                    401 if helper.provider is None else 503,
                    {"error": str(e), "need_key": helper.provider is None},
                )
            except ex.ExplainError as e:
                return self._json(422, {"error": str(e)})
            self._json(404, {"error": "not found"})

    return Handler


def serve(helper: Helper, port: int = 8765) -> ThreadingHTTPServer:
    """Start the helper on 127.0.0.1 (port 0 picks a free one). Call serve_forever() on it."""
    port_ref = [port]
    httpd = ThreadingHTTPServer(("127.0.0.1", port), make_handler(helper, port_ref))
    port_ref[0] = httpd.server_address[1]
    return httpd
