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
import shutil
import threading
from collections.abc import Callable
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from importlib import resources
from pathlib import Path
from typing import Any
from urllib.parse import parse_qs, urlsplit

from understanding import explain as ex
from understanding.budget import Budget, Budgeted, OverBudget, state_file
from understanding.live_run import (
    PYODIDE_CDN,
    BrowserRun,
    LiveRun,
    RunError,
    entries,
    repo_files,
    run_requirements,
)
from understanding.report import render_html

# The browser sandbox's JavaScript worker: served as a file of its own so it can carry its own
# policy. It may compile the program's code ('unsafe-eval'), talk to this helper and download
# packages from the npm registry; it may load no script from anywhere. Its worker removes its own
# network access before the program starts.
NODE_WORKER_PATH = "/sandbox/node-worker.js"
NPM_REGISTRY = "https://registry.npmjs.org"
NODE_WORKER_CSP = f"default-src 'none'; script-src 'unsafe-eval'; connect-src 'self' {NPM_REGISTRY}"

MAX_BODY = 16_384
MAX_PUSH = 2_000_000  # a batch of calls and output from a run in the browser


def has_claude_credentials() -> bool:
    """Whether the Anthropic SDK will find credentials without a key typed into the page."""
    if os.environ.get("ANTHROPIC_API_KEY") or os.environ.get("ANTHROPIC_AUTH_TOKEN"):
        return True
    cfg = Path(os.environ.get("XDG_CONFIG_HOME", Path.home() / ".config")) / "anthropic"
    return cfg.is_dir() and any(cfg.iterdir())


class Helper:
    """State shared by every request: the analysis, the model connection and the cache.

    Started without an analysis, the page opens on the start screen, where the reader picks
    a model and names a repository to map (see ``options``, ``configure`` and ``open_repo``)."""

    def __init__(
        self,
        data: dict | None,
        analysis_path: Path | None,
        provider: str = "claude",
        model: str | None = None,
        ollama_host: str = "http://localhost:11434",
        make_claude: Callable[[str, str | None], ex.Provider] | None = None,
        budget: Budget | None = None,
        maps_dir: Path | None = None,
        repo_root: Path | None = None,
        trust_runs: bool = False,
        pyodide_dir: Path | None = None,
    ) -> None:
        self.token = secrets.token_hex(16)
        self.lock = threading.Lock()
        self.budget = budget or Budget(path=None)  # tests and embedders: no daily file
        self.ollama_host = ollama_host
        self.maps_dir = maps_dir or state_file().parent / "maps"
        self._make_claude = make_claude or self._claude
        self.kind = provider
        self.model = self.deep_model = ""
        self.provider: ex.Provider | None = None
        self.local: ex.Provider | None = None
        self.configure(provider, model)
        self.data: dict | None = None
        self.path: Path | None = None
        # where the repo's files are, for the sky monitor's runs
        self.repo_root = repo_root
        self.trust_runs = trust_runs
        self.run: LiveRun | BrowserRun | None = None
        # Pyodide for runs in the browser: from its CDN, or served here from a local copy
        self.pyodide_dir = pyodide_dir
        self.pyodide_url = "/pyodide/" if pyodide_dir else PYODIDE_CDN
        self.cache: dict[str, Any] = {}
        if data is not None and analysis_path is not None:
            self.load(data, analysis_path)

    def load(self, data: dict, analysis_path: Path) -> None:
        """Show this analysis, with the answers already cached next to it."""
        with self.lock:
            self.data = data
            self.path = analysis_path
            self.cache_path = analysis_path.with_suffix(".explain-cache.json")
            self.facts = ex.Facts(data)
            try:
                self.cache = json.loads(self.cache_path.read_text("utf-8"))
            except (OSError, ValueError):
                self.cache = {}

    def configure(self, provider: str, model: str | None = None, key: str | None = None) -> None:
        """Connect the model the reader chose. ``model`` names one model for every request
        (for ``hybrid``, the local one); ``key`` is an Anthropic API key typed into the page,
        kept in this process's memory only."""
        if provider not in ex.PROVIDERS:
            raise ex.ExplainError(f"unknown provider {provider!r}")
        if model is not None and (len(model) > 120 or not re.fullmatch(r"[\w.:/@-]+", model)):
            raise ex.ExplainError("that does not look like a model name")
        defaults = {
            "claude": (ex.DEFAULT_MODEL, ex.DEEP_MODEL),
            "ollama": (ex.OLLAMA_MODEL, ex.OLLAMA_MODEL),
            "claude-code": (ex.CC_MODEL, ex.CC_DEEP_MODEL),
            "hybrid": (ex.DEFAULT_MODEL, ex.DEEP_MODEL),  # Claude's half; Ollama's below
        }[provider]
        # one model when the user names it; otherwise a light one, and a stronger one for
        # the whole repo and questions
        first, deep = model or defaults[0], model or defaults[1]
        local: ex.Provider | None = None
        if provider == "hybrid":
            local = ex.OllamaProvider(model or ex.OLLAMA_MODEL, self.ollama_host)
            first, deep = defaults  # the named model is the local one; Claude keeps its split
        if key is not None:
            key = key.strip()
            if not key.startswith("sk-ant-") or len(key) > 300 or not key.isprintable():
                raise ex.ExplainError("that does not look like an Anthropic API key (sk-ant-...)")
        new: ex.Provider | None = None
        old = (self.model, self.deep_model)
        self.model, self.deep_model = first, deep  # read by _claude
        try:
            if provider == "ollama":
                new = ex.OllamaProvider(first, self.ollama_host)
            elif provider == "claude-code":
                # raises StopExplaining when Claude Code is not installed
                new = ex.ClaudeCodeProvider(first, deep_model=deep)
            elif key or has_claude_credentials():
                cloud = self._make_claude(first, key)
                new = ex.HybridProvider(local, cloud) if local else cloud
        except ex.ExplainError:
            self.model, self.deep_model = old
            raise
        self.kind, self.local, self.provider = provider, local, new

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
        if self.kind not in ("claude", "hybrid"):
            raise ex.ExplainError("this helper needs no key: it does not use the Anthropic API")
        local = self.local.model if isinstance(self.local, ex.OllamaProvider) else None
        self.configure(self.kind, local, key)
        return self.status()

    def options(self) -> dict:
        """What the start screen offers: each way to explain, and whether it works here."""
        local = self.ollama_models()
        return {
            "current": {"provider": self.kind, "connected": self.provider is not None},
            "has_analysis": self.data is not None,
            "choices": [
                {
                    "id": "claude",
                    "name": "Claude",
                    "recommended": True,
                    "detail": f"Best explanations. {ex.DEFAULT_MODEL} for everyday answers, "
                    f"{ex.DEEP_MODEL} for the whole repo and your questions. Your own "
                    "Anthropic account or API key.",
                    "available": True,
                    "needs_key": not has_claude_credentials(),
                },
                {
                    "id": "claude-code",
                    "name": "Claude, through your Claude plan",
                    "detail": "Runs Claude Code on this computer with your Pro or Max plan; "
                    "counts against its usage limits. No API key.",
                    "available": shutil.which("claude") is not None,
                },
                {
                    "id": "hybrid",
                    "name": "Mixed: free local model plus Claude",
                    "detail": "A model on this computer explains functions and lines for free; "
                    "Claude explains modules, the whole repo and your questions.",
                    "available": local is not None,
                    "needs_key": not has_claude_credentials(),
                    "models": local or [],
                },
                {
                    "id": "ollama",
                    "name": "Free and private: a local model only",
                    "detail": "Everything runs on this computer through Ollama. Free, but "
                    "plainer explanations than Claude.",
                    "available": local is not None,
                    "models": local or [],
                },
            ],
        }

    # ---- the sky monitor: run the repo and follow it live ----------------------------------
    def run_info(self) -> dict:
        from understanding.watch import sandbox_engine

        return {
            "entries": entries(self.data) if self.data else [],
            "sandbox": sandbox_engine() is not None,
            "trusted": self.trust_runs,
            "has_files": self.repo_root is not None and self.repo_root.is_dir(),
            "running": bool(self.run and self.run.outcome is None),
            # runs happen in the reader's browser unless they choose the container
            "browser": True,
            "pyodide": self.pyodide_url,
        }

    def start_run(self, choice: str, args: str = "", where: str = "browser") -> dict:
        import shlex

        from understanding.watch import entry_target

        if self.data is None:
            raise ex.ExplainError("open a repository first")
        if self.repo_root is None or not self.repo_root.is_dir():
            raise ex.ExplainError(
                "the repository's files are not on this computer: open it from the start "
                "screen, or start the helper with --repo FOLDER"
            )
        try:
            extra = shlex.split(args)[:40] if args else []
            target = entry_target(self.data, choice) + extra
        except ValueError as e:
            raise ex.ExplainError(str(e)) from e
        self.stop_run()
        if where == "browser":
            self.run = BrowserRun(self.data, target)
            return {"started": True, "command": target, "sandbox": True, "browser": True}
        run = LiveRun(self.data, self.repo_root, target, sandbox=not self.trust_runs)
        try:
            run.start()
        except RunError as e:
            raise ex.ExplainError(str(e)) from e
        self.run = run
        return {"started": True, "command": target, "sandbox": run.sandbox}

    def run_events(self, out: int, calls: int, ends: int) -> dict:
        if self.run is None:
            return {"running": False, "outcome": None, "output": [], "calls": [], "ends": []}
        return self.run.events(out, calls, ends)

    def run_input(self, text: str) -> dict:
        if self.run is None:
            raise ex.ExplainError("nothing is running")
        try:
            self.run.send(text)
        except RunError as e:
            raise ex.ExplainError(str(e)) from e
        return {"sent": True}

    def _browser_run(self) -> BrowserRun:
        if not isinstance(self.run, BrowserRun):
            raise ex.ExplainError("no run is waiting for the browser")
        return self.run

    def run_files(self) -> dict:
        """What the browser needs to run the program: the repo's text files, the packages to
        install first, the recorder and the command."""
        run = self._browser_run()
        if self.repo_root is None:
            raise ex.ExplainError("the repository's files are not on this computer")
        from understanding.watch import is_node

        files, skipped = repo_files(self.repo_root)
        if is_node(run.target):
            return self._node_files(run, files, skipped)
        recorder = Path(__file__).with_name("recorder.py").read_text("utf-8")
        return {
            "files": files,
            "skipped": skipped,
            "deps": run_requirements(files),
            "recorder": recorder,
            "target": run.target,
        }

    def _node_files(self, run: BrowserRun, files: dict[str, str], skipped: int) -> dict:
        """A JavaScript run in the browser: the repo's files with the recorder's marked copies
        in place of the analysed ones, the recorder's runtime, and the worker that runs them.
        Packages come from the npm registry, installed by the worker (no install scripts)."""
        import tempfile

        from understanding.js_instrument import instrument_repo

        with tempfile.TemporaryDirectory(prefix="understanding-js-") as tmp:
            out = Path(tmp)
            manifest = instrument_repo(self.repo_root or out, self.data or {}, out, files=files)
            esm = {}
            for rel, info in manifest["files"].items():
                marked = out / rel
                if marked.is_file():
                    files[rel] = marked.read_text("utf-8")
                    esm[rel] = bool(info.get("esm"))
        runtime = Path(__file__).with_name("js_recorder").joinpath("runtime.js")
        return {
            "kind": "node",
            "files": files,
            "skipped": skipped,
            "esm": esm,
            "runtime": runtime.read_text("utf-8"),
            "target": run.target,
            "worker": NODE_WORKER_PATH,
            "registry": NPM_REGISTRY,
        }

    def run_push(self, items: list) -> dict:
        run = self._browser_run()
        run.push(items)
        return {"stop": run.outcome is not None}

    def run_stdin(self) -> dict:
        return self._browser_run().wait_input()

    def stop_run(self) -> dict:
        if self.run is not None:
            self.run.stop()
        return {"stopped": True}

    def ollama_models(self) -> list[str] | None:
        """The models Ollama has on this computer, or None when Ollama is not running."""
        import urllib.request

        try:
            with urllib.request.urlopen(  # noqa: S310 - the host the user configured
                f"{self.ollama_host.rstrip('/')}/api/tags", timeout=1.5
            ) as r:
                return [m["name"] for m in json.loads(r.read()).get("models", [])][:50]
        except (OSError, ValueError, KeyError, TypeError):
            return None

    def open_repo(self, text: str) -> dict:
        """Map a repository named on the start screen: a GitHub URL or owner/name, or a folder
        on this computer. The code is read, never run."""
        from understanding.analyze import analyze, snapshot_from_dir
        from understanding.ingest.github import IngestError, fetch_github, parse_repo_ref

        text = text.strip()
        if not text or len(text) > 500:
            raise ex.ExplainError("name a repository: owner/name, a GitHub link or a folder")
        folder = Path(text).expanduser()
        try:
            if folder.is_dir():
                snap = snapshot_from_dir(folder)
            else:
                snap = fetch_github(parse_repo_ref(text))
        except (IngestError, OSError) as e:
            raise ex.ExplainError(str(e)) from e
        data = analyze(snap).to_dict()
        name = re.sub(r"[^A-Za-z0-9._-]+", "_", str(data.get("repo") or "repo"))[:80]
        self.maps_dir.mkdir(parents=True, exist_ok=True)
        path = self.maps_dir / f"{name}.json"
        path.write_text(json.dumps(data, indent=1), encoding="utf-8")
        if folder.is_dir():
            root = folder.resolve()
        else:
            # a downloaded repo is kept as files, so the sky monitor can run it in a sandbox
            root = self.maps_dir / f"{name}-src"
            for sf in snap.files:
                dest = (root / sf.path).resolve()
                if root.resolve() not in dest.parents:
                    continue  # never write outside the folder
                dest.parent.mkdir(parents=True, exist_ok=True)
                dest.write_bytes(sf.content)
        self.stop_run()
        self.repo_root = root
        self.load(data, path)
        return {"repo": data.get("repo"), "path": str(path)}

    def explain(self, req: dict) -> dict:
        if self.data is None:
            raise ex.ExplainError("open a repository first")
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
            if urlsplit(self.path).path in ("/", "/index.html"):
                html = render_html(helper.data, live_token=helper.token, pyodide=helper.pyodide_url)
                return self._send(200, html.encode(), "text/html; charset=utf-8")
            url = urlsplit(self.path)
            if url.path == NODE_WORKER_PATH:
                return self._node_worker()
            if url.path.startswith("/pyodide/") and helper.pyodide_dir:
                return self._pyodide(url.path.removeprefix("/pyodide/"))
            if url.path in ("/api/run/files", "/api/run/stdin"):
                if not self._allowed():
                    return self._json(403, {"error": "forbidden"})
                try:
                    if url.path == "/api/run/files":
                        return self._json(200, helper.run_files())
                    return self._json(200, helper.run_stdin())
                except ex.ExplainError as e:
                    return self._json(422, {"error": str(e)})
            if url.path in ("/api/status", "/api/options", "/api/run", "/api/run/events"):
                if not self._allowed():
                    return self._json(403, {"error": "forbidden"})
                if url.path == "/api/options":
                    return self._json(200, helper.options())
                if url.path == "/api/run":
                    return self._json(200, helper.run_info())
                if url.path == "/api/run/events":
                    q = parse_qs(url.query)
                    n = lambda k: int((q.get(k) or ["0"])[0] or 0)  # noqa: E731
                    return self._json(200, helper.run_events(n("out"), n("calls"), n("ends")))
                return self._json(200, helper.status())
            self._send(404, b"not found", "text/plain")

        def _node_worker(self) -> None:
            """The browser sandbox's JavaScript worker, under a policy of its own: it may compile
            the program's code, talk to this helper and fetch packages from the npm registry,
            and load nothing else. The map page never gets to compile code itself."""
            body = (
                resources.files("understanding").joinpath("viewer_dist/node-worker.js").read_bytes()
            )
            self.send_response(200)
            self.send_header("Content-Type", "text/javascript; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.send_header("X-Content-Type-Options", "nosniff")
            self.send_header("Content-Security-Policy", NODE_WORKER_CSP)
            self.end_headers()
            self.wfile.write(body)

        def _pyodide(self, name: str) -> None:
            """A file of the local Pyodide copy (``serve --pyodide DIR``), for offline runs."""
            kinds = {
                ".js": "text/javascript",
                ".mjs": "text/javascript",
                ".wasm": "application/wasm",
                ".json": "application/json",
                ".zip": "application/zip",
                ".whl": "application/zip",
                ".tar": "application/x-tar",
            }
            ext = "." + name.rsplit(".", 1)[-1] if "." in name else ""
            base = helper.pyodide_dir
            path = base / name if base else None
            if not re.fullmatch(r"[\w.+-]+", name) or ext not in kinds or not path:
                return self._send(404, b"not found", "text/plain")
            try:
                body = path.read_bytes()
            except OSError:
                return self._send(404, b"not found", "text/plain")
            self._send(200, body, kinds[ext])

        def do_POST(self) -> None:  # noqa: N802
            if not self._allowed():
                return self._json(403, {"error": "forbidden"})
            if self.headers.get("Content-Type", "").split(";")[0] != "application/json":
                return self._json(415, {"error": "send JSON"})
            size = int(self.headers.get("Content-Length") or 0)
            if size > (MAX_PUSH if self.path == "/api/run/push" else MAX_BODY):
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
                if self.path == "/api/model":
                    key = req.get("key")
                    helper.configure(
                        str(req.get("provider", "")),
                        str(req["model"]) if req.get("model") else None,
                        str(key) if key else None,
                    )
                    return self._json(200, helper.status())
                if self.path == "/api/open":
                    return self._json(200, helper.open_repo(str(req.get("repo", ""))))
                if self.path == "/api/run/start":
                    choice, args = str(req.get("entry", "")), str(req.get("args", ""))
                    where = "container" if req.get("where") == "container" else "browser"
                    return self._json(200, helper.start_run(choice, args, where))
                if self.path == "/api/run/push":
                    items = req.get("items")
                    return self._json(
                        200, helper.run_push(items if isinstance(items, list) else [])
                    )
                if self.path == "/api/run/input":
                    return self._json(200, helper.run_input(str(req.get("text", ""))))
                if self.path == "/api/run/stop":
                    return self._json(200, helper.stop_run())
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
