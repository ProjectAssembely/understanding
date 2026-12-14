"""Command-line entry point: ``understanding``."""

from __future__ import annotations

import argparse
import json
import subprocess
import sys
import webbrowser
from collections import Counter
from pathlib import Path

from understanding import __version__
from understanding.analyze import analyze, snapshot_from_dir
from understanding.explain import DEEP_MODEL, DEFAULT_MODEL, OLLAMA_MODEL, PROVIDERS
from understanding.ingest.github import IngestError, fetch_github, parse_repo_ref
from understanding.ingest.limits import Limits
from understanding.report import render_html
from understanding.schema import Confidence, EdgeKind


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="understanding",
        description="Map a repository's structure, inputs, outputs and external effects.",
    )
    parser.add_argument("--version", action="version", version=f"%(prog)s {__version__}")
    sub = parser.add_subparsers(dest="command", required=True)

    fetch = sub.add_parser("fetch", help="Fetch a GitHub repo into memory and list its files.")
    fetch.add_argument("repo", help="owner/name[@ref]")

    analyze = sub.add_parser("analyze", help="Analyze a repo and write analysis.json.")
    analyze.add_argument("repo", help="owner/name[@ref], or a local folder with --local")
    analyze.add_argument("--local", action="store_true", help="read a folder on this machine")
    analyze.add_argument("-o", "--output", default="analysis.json")
    analyze.add_argument("--html", metavar="FILE", help="also write the interactive map to FILE")
    analyze.add_argument("--open", action="store_true", help="open the map in a browser")
    analyze.add_argument(
        "--max-files",
        type=int,
        default=Limits().max_files,
        metavar="N",
        help=f"read at most N text files (default {Limits().max_files}); bigger maps load slower",
    )
    analyze.add_argument(
        "--summarize",
        action="store_true",
        help="also write plain-language explanations with an AI model (see `explain`)",
    )
    analyze.add_argument(
        "--registry",
        action="store_true",
        help="also check each dependency with PyPI, npm and OSV (see `registry`)",
    )
    _ai_options(analyze)

    explain = sub.add_parser(
        "explain",
        help="Add plain-language explanations to an analysis.json with an AI model.",
        description=(
            "Explain every function, class, module and the whole system in plain language, "
            "grounded on the facts the analyzer found. Claude uses your own credentials "
            "(`ant auth login`, or ANTHROPIC_API_KEY); claude-code runs your own Claude Code "
            "sign-in (a Pro or Max plan, for your own use, counted against its limits); "
            "Ollama runs a model on this machine."
        ),
    )
    explain.add_argument("analysis", nargs="?", default="analysis.json")
    explain.add_argument("--html", metavar="FILE", help="also write the interactive map to FILE")
    _ai_options(explain)

    srv = sub.add_parser(
        "serve",
        help="Open the map with live explanations (a helper on 127.0.0.1 holds your key).",
    )
    srv.add_argument(
        "analysis",
        nargs="?",
        help="an analysis.json to show; leave it out to open on the start screen",
    )
    srv.add_argument("--port", type=int, default=8765)
    srv.add_argument("--provider", choices=PROVIDERS, default="claude")
    srv.add_argument("--model")
    srv.add_argument("--ollama-host", default="http://localhost:11434")
    srv.add_argument("--no-open", action="store_true", help="do not open a browser")
    srv.add_argument(
        "--repo",
        metavar="FOLDER",
        help="where the analysed repo's files are, so the sky monitor can run it",
    )
    srv.add_argument(
        "--trust-runs",
        action="store_true",
        help="let the sky monitor's 'full power' runs go directly on this computer instead "
        "of in a Podman or Docker sandbox; only for code you trust",
    )
    srv.add_argument(
        "--pyodide",
        metavar="FOLDER",
        help="a local copy of Pyodide for runs in the browser (default: its CDN, cached by "
        "the browser after the first run)",
    )
    _budget_options(srv.add_argument_group("usage caps (0 = no cap)"))

    imp = sub.add_parser(
        "impact",
        help="Show what a change affects: the places a diff edits and everything that uses them.",
        description=(
            "Read a diff, find the functions, classes and modules it changes in an analysis "
            "of the changed code, then follow the calls backwards to everything that depends "
            "on them. The result is saved into the analysis and lights up on the map."
        ),
    )
    imp.add_argument("analysis", nargs="?", default="analysis.json")
    src = imp.add_mutually_exclusive_group(required=True)
    src.add_argument("--diff", metavar="FILE", help="a unified diff or .patch file ('-' = stdin)")
    src.add_argument("--git", metavar="RANGE", help="a git range in --repo, such as main..HEAD")
    src.add_argument("--pr", metavar="PR", help="a GitHub pull request: owner/name#12 or its URL")
    imp.add_argument("--repo", default=".", help="the local clone for --git (default: here)")
    imp.add_argument("--depth", type=int, default=6, help="how many calls away to follow")
    imp.add_argument("--html", metavar="FILE", help="also write the interactive map to FILE")
    imp.add_argument("--open", action="store_true", help="open the map in a browser")
    imp.add_argument("--clear", action="store_true", help="remove a saved impact and stop")

    reg = sub.add_parser(
        "registry",
        help="Check the repo's dependencies with PyPI, npm and the OSV database.",
        description=(
            "Look up each package the manifests name: known vulnerabilities for the exact "
            "version installed (from a pin or a lockfile), known malware (OSV MAL- advisories), "
            "names missing from the registry (dependency confusion), packages published days "
            "ago, look-alikes of popular names and npm install scripts. Sends package names "
            "and versions only; installs nothing. When api.osv.dev can't be reached it uses "
            "the offline copy from `osv-sync`, if there is one."
        ),
    )
    reg.add_argument("analysis", nargs="?", default="analysis.json")
    reg.add_argument(
        "--offline",
        action="store_true",
        help="ask only the offline OSV copy (no PyPI, npm or api.osv.dev)",
    )
    reg.add_argument("--html", metavar="FILE", help="also write the interactive map to FILE")
    reg.add_argument("--open", action="store_true", help="open the map in a browser")

    sync = sub.add_parser(
        "osv-sync",
        help="Keep an offline copy of the OSV vulnerability database for the registry check.",
        description=(
            "Download OSV's published export (osv-vulnerabilities.storage.googleapis.com) for "
            "PyPI and npm and keep a compact index on this machine; later runs fetch only "
            "the advisories changed since. `registry` uses it when api.osv.dev can't be reached "
            "(or always, with --offline). Free; the first run downloads a few hundred MB."
        ),
    )
    sync.add_argument(
        "--ecosystem",
        choices=["pypi", "npm"],
        action="append",
        help="only this one (repeat for both; default: both)",
    )

    rec = sub.add_parser(
        "record",
        help="Watch a call: run the program and record every call into the repo's own code.",
        description=(
            "Run a Python or JavaScript program from the repo and record each call into its "
            "own code: the order, who called whom, arguments, results, errors and timings. The "
            "recording is saved into the analysis and plays back on the map. THIS RUNS THE "
            "REPO'S CODE: only record code you trust, or inside a disposable sandbox."
        ),
        usage=(
            "understanding record [analysis] [options] "
            "-- (script.py | -m module | --node file.js) [args ...]"
        ),
    )
    rec.add_argument("analysis", nargs="?", default="analysis.json")
    rec.add_argument("--repo", default=".", help="the local clone to run in (default: here)")
    rec.add_argument(
        "--entry", metavar="N", help="run one of the analysis's entry points ('list' to see them)"
    )
    rec.add_argument("--timeout", type=float, default=0, help="stop after this many seconds")
    rec.add_argument("--python", help="the Python to run it with (default: this one)")
    rec.add_argument(
        "--sandbox",
        action="store_true",
        help="run it in a throwaway container (podman or docker): no network, repo read-only",
    )
    rec.add_argument(
        "--image",
        default="python:3.12-slim",
        help="the container image for --sandbox, with the repo's dependencies installed",
    )
    rec.add_argument("--html", metavar="FILE", help="also write the interactive map to FILE")
    rec.add_argument("--open", action="store_true", help="open the map in a browser")
    rec.add_argument("--clear", action="store_true", help="remove a saved recording and stop")

    view = sub.add_parser("view", help="Turn an analysis.json into the interactive map.")
    view.add_argument("analysis", nargs="?", default="analysis.json")
    view.add_argument("-o", "--output", default=None, help="HTML file (default: next to the JSON)")
    view.add_argument("--no-open", action="store_true", help="write the file without opening it")
    return parser


def _ai_options(p: argparse.ArgumentParser) -> None:
    g = p.add_argument_group("AI explanations")
    g.add_argument("--provider", choices=PROVIDERS, default="claude")
    g.add_argument(
        "--model",
        help=(
            f"model for every request (default: {DEFAULT_MODEL}, with {DEEP_MODEL} for "
            f"the whole-repo explanation and questions; {OLLAMA_MODEL} for ollama; "
            "haiku and sonnet the same way for claude-code)"
        ),
    )
    g.add_argument("--ollama-host", default="http://localhost:11434")
    g.add_argument("--workers", type=int, default=4, help="requests in parallel (default 4)")
    g.add_argument(
        "--no-batch",
        action="store_true",
        help="with --provider claude, send requests one at a time instead of as half-price "
        "batches (batches usually finish within minutes, at most 24 hours)",
    )
    _budget_options(g)
    g.add_argument("--include-tests", action="store_true", help="explain test functions too")
    g.add_argument("--limit", type=int, help="explain at most N functions (to try it out)")
    g.add_argument("--force", action="store_true", help="rewrite existing explanations")
    g.add_argument(
        "--no-shortcuts",
        action="store_true",
        help="ask the model about simple code too (getters, one-line wrappers, small tests)",
    )
    g.add_argument("-y", "--yes", action="store_true", help="do not ask before starting")


def _budget_options(g: argparse._ActionsContainer) -> None:
    from understanding.budget import DEFAULTS

    for flag, key, what in (
        ("--max-requests", "session_requests", "requests to the model in this run"),
        ("--max-tokens", "session_tokens", "tokens in this run"),
        ("--daily-requests", "daily_requests", "requests today, across runs"),
        ("--daily-tokens", "daily_tokens", "tokens today, across runs"),
    ):
        g.add_argument(
            flag,
            type=int,
            default=DEFAULTS[key],
            help=f"at most this many {what} (default {DEFAULTS[key]:,}; 0 = no cap)",
        )


def _budget(args: argparse.Namespace):
    from understanding.budget import Budget

    return Budget(
        session_requests=args.max_requests,
        session_tokens=args.max_tokens,
        daily_requests=args.daily_requests,
        daily_tokens=args.daily_tokens,
    )


# groups this large go as one half-price batch (smaller ones are not worth the wait)
BATCH_MIN = 10


def _explain(data: dict, args: argparse.Namespace, save_to: Path) -> int:
    from understanding import explain as ex

    layers = ex.plan(data, include_tests=args.include_tests, force=args.force, limit=args.limit)
    # answers kept from earlier runs, by code fingerprint: unchanged code is not asked again
    memo_path = save_to.with_suffix(".explain-cache.json")
    try:
        memo = json.loads(memo_path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        memo = {}
    save_memo = lambda: memo_path.write_text(json.dumps(memo, indent=1), encoding="utf-8")  # noqa: E731
    free = ex.prefill(data, layers, {} if args.force else memo, not args.no_shortcuts)
    if free["reused"] or free["no_ai"]:
        print(
            f"  explanations: {free['reused']} reused (code unchanged), "
            f"{free['no_ai']} simple enough to answer without AI"
        )
        save_to.write_text(json.dumps(data, indent=1), encoding="utf-8")
    total = sum(len(x) for x in layers)
    if not total:
        print("  explanations: nothing new to explain (use --force to rewrite)")
        return 0
    model, deep = args.model, args.model
    if not args.model:
        model, deep = {
            "claude": (DEFAULT_MODEL, DEEP_MODEL),
            "ollama": (OLLAMA_MODEL, OLLAMA_MODEL),
            "claude-code": (ex.CC_MODEL, ex.CC_DEEP_MODEL),
            "hybrid": (OLLAMA_MODEL, DEEP_MODEL),
        }[args.provider]
    names = model if model == deep else f"{model}, and {deep} for wider views"
    if args.provider == "hybrid":
        names = f"{model} on this machine (free), and Claude ({DEFAULT_MODEL}, {DEEP_MODEL})"
    where = {
        "claude": f"to {names} with your Anthropic account",
        "ollama": f"to {names} on this machine",
        "claude-code": f"through Claude Code ({names}), "
        "counted against your Claude plan's usage limits",
        "hybrid": f"to {names} for modules and the whole repo",
    }[args.provider]
    print(f"  explanations: {total} requests {where}")
    if not args.yes:
        if not sys.stdin.isatty():
            print("error: pass --yes to start without a prompt", file=sys.stderr)
            return 1
        if input("  start? [y/N] ").strip().lower() not in ("y", "yes"):
            return 1
    try:
        provider: ex.Provider
        if args.provider == "claude":
            provider = ex.ClaudeProvider(model, deep_model=deep)
        elif args.provider == "ollama":
            provider = ex.OllamaProvider(model, args.ollama_host)
        elif args.provider == "hybrid":
            provider = ex.HybridProvider(
                ex.OllamaProvider(model, args.ollama_host),
                ex.ClaudeProvider(DEFAULT_MODEL, deep_model=DEEP_MODEL),
            )
        else:
            provider = ex.ClaudeCodeProvider(model, deep_model=deep)
        from understanding.budget import Budgeted

        budget = _budget(args)
        provider = Budgeted(provider, budget)
        counts = ex.explain(
            data,
            provider,
            layers=layers,
            workers=args.workers,
            progress=print,
            save=lambda d: (
                save_to.write_text(json.dumps(d, indent=1), encoding="utf-8"),
                save_memo(),
            ),
            memo=memo,
            shortcuts=not args.no_shortcuts,
            reuse=not args.force,
            batch_min=0 if getattr(args, "no_batch", False) else BATCH_MIN,
        )
    except ex.StopExplaining as e:
        print(f"error: {e}", file=sys.stderr)
        save_to.write_text(json.dumps(data, indent=1), encoding="utf-8")
        save_memo()
        return 1
    except ex.ExplainError as e:
        print(f"error: {e}", file=sys.stderr)
        return 1
    print(f"  explanations: {counts['written']} written, {counts['failed']} skipped -> {save_to}")
    save_memo()
    used = budget.used
    print(f"  used: {used['requests']} requests, about {used['tokens']:,} tokens")
    return 0


def _explain_file(args: argparse.Namespace) -> int:
    src = Path(args.analysis)
    try:
        data = json.loads(src.read_text(encoding="utf-8"))
    except (OSError, ValueError) as e:
        print(f"error: cannot read {src}: {e}", file=sys.stderr)
        return 1
    code = _explain(data, args, src)
    if args.html:
        _write_html(data, Path(args.html), False)
    return code


def _serve(args: argparse.Namespace) -> int:
    from understanding import explain as ex
    from understanding.serve import Helper, serve

    src: Path | None = Path(args.analysis) if args.analysis else None
    data = None
    if src is not None:
        try:
            data = json.loads(src.read_text(encoding="utf-8"))
        except (OSError, ValueError) as e:
            print(f"error: cannot read {src}: {e}", file=sys.stderr)
            return 1
    try:
        budget = _budget(args)
        helper = Helper(
            data,
            src,
            args.provider,
            args.model,
            args.ollama_host,
            budget=budget,
            repo_root=Path(args.repo).resolve() if args.repo else None,
            trust_runs=args.trust_runs,
            pyodide_dir=Path(args.pyodide).resolve() if args.pyodide else None,
        )
        httpd = serve(helper, args.port)
    except ex.ExplainError as e:
        print(f"error: {e}", file=sys.stderr)
        return 1
    except OSError as e:
        print(f"error: cannot listen on 127.0.0.1:{args.port}: {e}", file=sys.stderr)
        return 1
    url = f"http://127.0.0.1:{httpd.server_address[1]}/"
    if data is None:
        print(f"  start screen: {url} (pick a model and a repository to map)")
    else:
        print(f"  map with live explanations: {url}")
    if args.provider == "hybrid":
        print("  functions and line notes run free on this machine (Ollama); Claude does the rest")
    if args.provider in ("claude", "hybrid") and not helper.provider:
        print("  no Anthropic credentials found: the page will ask for your API key")
        print("  (it stays in this process's memory only; or run `ant auth login` first)")
    if args.provider == "claude-code":
        print("  explanations run through Claude Code on your plan (counts against its limits)")
    print("  press Ctrl+C to stop")
    if not args.no_open:
        webbrowser.open(url)
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        httpd.server_close()
    return 0


def _write_html(data: dict, html_path: Path, open_it: bool) -> None:
    html_path.write_text(render_html(data), encoding="utf-8")
    print(f"  map: {html_path}")
    if open_it:
        webbrowser.open(html_path.resolve().as_uri())


def _view(analysis_path: str, output: str | None, open_it: bool) -> int:
    src = Path(analysis_path)
    try:
        data = json.loads(src.read_text(encoding="utf-8"))
    except (OSError, ValueError) as e:
        print(f"error: cannot read {src}: {e}", file=sys.stderr)
        return 1
    _write_html(data, Path(output) if output else src.with_suffix(".html"), open_it)
    return 0


def _fetch(repo: str) -> int:
    try:
        snap = fetch_github(parse_repo_ref(repo))
    except IngestError as e:
        print(f"error: {e}", file=sys.stderr)
        return 1
    print(f"{snap.repo} @ {snap.commit_sha[:12]} ({snap.metadata.get('ref')})")
    for f in snap.files:
        print(f"  {len(f.content):>9,}  {f.path}")
    print(
        f"{len(snap.files)} text files, {len(snap.binaries)} binaries, {len(snap.skipped)} skipped"
    )
    for b in snap.binaries:
        print(f"  binary   {b}")
    for s in snap.skipped:
        print(f"  skipped  {s}")
    return 0


def _in_tests(path: str) -> bool:
    """Whether a file is test code: under a tests folder, or named like a test."""
    parts = path.lower().split("/")
    name = parts[-1]
    return (
        any(p in ("test", "tests", "testing", "__tests__", "spec") for p in parts[:-1])
        or name.startswith("test_")
        or name.rsplit(".", 1)[0].endswith(("_test", ".test", ".spec"))
    )


def _analyze(args: argparse.Namespace) -> int:
    repo, local, output, html, open_it = (
        args.repo,
        args.local,
        args.output,
        args.html,
        args.open,
    )
    try:
        limits = Limits(max_files=max(1, args.max_files))
        snap = (
            snapshot_from_dir(Path(repo), limits)
            if local
            else fetch_github(parse_repo_ref(repo), limits=limits)
        )
    except (IngestError, OSError) as e:
        print(f"error: {e}", file=sys.stderr)
        return 1
    result = analyze(snap)
    data = result.to_dict()
    if args.registry:
        _registry_on(data)
    Path(output).write_text(json.dumps(data, indent=1), encoding="utf-8")
    kinds = Counter(n.kind for n in result.nodes)
    conf = Counter(e.confidence for e in result.edges if e.kind == EdgeKind.CALLS)
    print(f"{result.repo} @ {result.commit_sha[:12]} -> {output}")
    print("  nodes: " + ", ".join(f"{v} {k}" for k, v in sorted(kinds.items())))
    unnamed = len(result.unresolved)
    in_tests = sum(_in_tests(u.evidence.path) for u in result.unresolved)
    print(f"  calls: {conf[Confidence.EXACT]} exact, {conf[Confidence.LIKELY]} likely")
    if unnamed:
        print(
            f"  {unnamed} more calls left unnamed rather than guessed "
            f"({unnamed - in_tests} in the code, {in_tests} in tests): "
            "a value whose type is only known when it runs, a callback, getattr and the like"
        )
    capped = sum("file limit of" in s for s in result.errors)
    if capped:
        print(
            f"  stopped at {limits.max_files} files: {capped} more were not read. "
            "Pass --max-files to read more (bigger maps load slower)"
        )
    if len(result.errors) > capped:
        print(f"  {len(result.errors) - capped} files skipped or unparsed (listed under 'errors')")
    code = _explain(data, args, Path(output)) if args.summarize else 0
    if html or open_it:
        _write_html(data, Path(html) if html else Path(output).with_suffix(".html"), open_it)
    return code


def _registry_on(data: dict, offline: bool = False) -> None:
    from understanding import registry

    deps = data.get("dependencies") or []
    if not deps:
        print("  registry: no dependencies found in the manifests")
        return
    counts = registry.check(data, progress=print, offline=offline)
    osv = f" (OSV: {counts['osv']})" if counts["osv"] else " (OSV not checked)"
    print(
        f"  registry: {counts['checked']} packages checked{osv}, {counts['vulnerable']} with "
        f"known vulnerabilities, {counts['malicious']} known malicious, {counts['missing']} "
        f"missing from their registry, {counts['new']} published in the last "
        f"{registry.NEW_DAYS} days, {counts['scripts']} with npm install scripts"
    )
    if counts["unversioned"]:
        print(
            f"  registry: {counts['unversioned']} packages have no exact version (no pin or "
            "lockfile), so only malware was checked for them"
        )


def _osv_sync(args: argparse.Namespace) -> int:
    from understanding import osv

    for eco in args.ecosystem or ["pypi", "npm"]:
        try:
            osv.Mirror(eco).sync()
        except (OSError, ValueError) as e:
            print(f"error: {eco}: {e}", file=sys.stderr)
            return 1
    return 0


def _registry(args: argparse.Namespace) -> int:
    path = Path(args.analysis)
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as e:
        print(f"error: cannot read {path}: {e}", file=sys.stderr)
        return 1
    # a second run replaces the first run's findings
    data["findings"] = [f for f in data.get("findings", []) if f.get("source") != "registry"]
    if any("version" not in d for d in data.get("dependencies") or []):
        print("  note: this analysis predates exact versions; run `analyze` again to check them")
    _registry_on(data, args.offline)
    path.write_text(json.dumps(data, indent=1), encoding="utf-8")
    if args.html or args.open:
        _write_html(data, Path(args.html) if args.html else path.with_suffix(".html"), args.open)
    return 0


def _impact(args: argparse.Namespace) -> int:
    from understanding import impact as im

    path = Path(args.analysis)
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as e:
        print(f"error: cannot read {path}: {e}", file=sys.stderr)
        return 1
    if args.clear:
        data.pop("impact", None)
        path.write_text(json.dumps(data, indent=1), encoding="utf-8")
        print(f"  impact removed from {path}")
        return 0
    source: dict = {}
    try:
        if args.pr:
            diff, source = im.diff_from_pr(args.pr)
        elif args.git:
            diff = im.diff_from_git(Path(args.repo), args.git)
            source = {"git": args.git}
        else:
            raw = sys.stdin.buffer.read() if args.diff == "-" else Path(args.diff).read_bytes()
            diff = raw.decode("utf-8", errors="replace")
            source = {"diff": "stdin" if args.diff == "-" else Path(args.diff).name}
    except (OSError, ValueError, subprocess.SubprocessError) as e:
        print(f"error: {e}", file=sys.stderr)
        return 1
    result = im.compute(data, diff, source, max_depth=args.depth)
    data["impact"] = result
    path.write_text(json.dumps(data, indent=1), encoding="utf-8")
    files = result["files"]
    unread = [f for f in files if not f["analysed"] and f["status"] != "deleted"]
    print(f"  {len(files)} files in the diff, {len(unread)} not in the analysis")
    print(
        f"  changed: {len(result['changed'])} places; "
        f"affected: {len(result['affected'])} places that call them"
    )
    for ep in result["entry_points"][:10]:
        print(f"  reaches {ep['kind']} entry point {ep['node']}")
    if not files:
        print("  the diff is empty")
    if args.html or args.open:
        _write_html(data, Path(args.html) if args.html else path.with_suffix(".html"), args.open)
    return 0


def _record(args: argparse.Namespace, target: list[str]) -> int:
    from understanding import watch

    path = Path(args.analysis)
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as e:
        print(f"error: cannot read {path}: {e}", file=sys.stderr)
        return 1
    if args.clear:
        data.pop("trace", None)
        path.write_text(json.dumps(data, indent=1), encoding="utf-8")
        print(f"  recording removed from {path}")
        return 0
    if args.entry == "list":
        print("\n".join(watch.describe_entries(data)) or "  the analysis found no entry points")
        return 0
    try:
        if args.entry:
            target = watch.entry_target(data, args.entry) + target
        if not target:
            print("error: say what to run after --, or pick --entry", file=sys.stderr)
            return 2
        repo = Path(args.repo).resolve()
        where = f"a sandbox ({args.image}, no network)" if args.sandbox else str(repo)
        warn = "" if args.sandbox else " (this runs the repo's code)"
        print(f"  running {' '.join(target)} in {where}{warn}")
        raw = watch.run(
            repo,
            target,
            timeout=args.timeout,
            python=args.python,
            sandbox=args.sandbox,
            image=args.image,
            data=data,
        )
    except (ValueError, RuntimeError, OSError) as e:
        print(f"error: {e}", file=sys.stderr)
        return 1
    trace = watch.attach(data, raw)
    data["trace"] = trace
    path.write_text(json.dumps(data, indent=1), encoding="utf-8")
    print("\n".join(watch.summary(trace)))
    if trace["unnamed"]:
        print(f"  {trace['unnamed']} calls are in files the analysis does not have")
    if args.html or args.open:
        _write_html(data, Path(args.html) if args.html else path.with_suffix(".html"), args.open)
    return 0


def main(argv: list[str] | None = None) -> int:
    argv = list(sys.argv[1:] if argv is None else argv)
    target: list[str] = []
    if argv and argv[0] == "record" and "--" in argv:
        cut = argv.index("--")
        argv, target = argv[:cut], argv[cut + 1 :]
    args = build_parser().parse_args(argv)
    if args.command == "record":
        return _record(args, target)
    if args.command == "fetch":
        return _fetch(args.repo)
    if args.command == "view":
        return _view(args.analysis, args.output, not args.no_open)
    if args.command == "serve":
        return _serve(args)
    if args.command == "explain":
        return _explain_file(args)
    if args.command == "impact":
        return _impact(args)
    if args.command == "registry":
        return _registry(args)
    if args.command == "osv-sync":
        return _osv_sync(args)
    return _analyze(args)


if __name__ == "__main__":
    raise SystemExit(main())
