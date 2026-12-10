"""Command-line entry point: ``understanding``."""

from __future__ import annotations

import argparse
import json
import sys
import webbrowser
from collections import Counter
from pathlib import Path

from understanding import __version__
from understanding.analyze import analyze, snapshot_from_dir
from understanding.ingest.github import IngestError, fetch_github, parse_repo_ref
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

    view = sub.add_parser("view", help="Turn an analysis.json into the interactive map.")
    view.add_argument("analysis", nargs="?", default="analysis.json")
    view.add_argument("-o", "--output", default=None, help="HTML file (default: next to the JSON)")
    view.add_argument("--no-open", action="store_true", help="write the file without opening it")
    return parser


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


def _analyze(repo: str, local: bool, output: str, html: str | None, open_it: bool) -> int:
    try:
        snap = snapshot_from_dir(Path(repo)) if local else fetch_github(parse_repo_ref(repo))
    except (IngestError, OSError) as e:
        print(f"error: {e}", file=sys.stderr)
        return 1
    result = analyze(snap)
    data = result.to_dict()
    Path(output).write_text(json.dumps(data, indent=1), encoding="utf-8")
    kinds = Counter(n.kind for n in result.nodes)
    conf = Counter(e.confidence for e in result.edges if e.kind == EdgeKind.CALLS)
    print(f"{result.repo} @ {result.commit_sha[:12]} -> {output}")
    print("  nodes: " + ", ".join(f"{v} {k}" for k, v in sorted(kinds.items())))
    print(
        f"  calls: {conf[Confidence.EXACT]} exact, {conf[Confidence.LIKELY]} likely, "
        f"{len(result.unresolved)} unresolved"
    )
    if result.errors:
        print(f"  {len(result.errors)} files skipped or unparsed (listed under 'errors')")
    if html or open_it:
        _write_html(data, Path(html) if html else Path(output).with_suffix(".html"), open_it)
    return 0


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    if args.command == "fetch":
        return _fetch(args.repo)
    if args.command == "view":
        return _view(args.analysis, args.output, not args.no_open)
    return _analyze(args.repo, args.local, args.output, args.html, args.open)


if __name__ == "__main__":
    raise SystemExit(main())
