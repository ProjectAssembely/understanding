"""Command-line entry point: ``understanding``."""

from __future__ import annotations

import argparse
import sys

from understanding import __version__
from understanding.ingest.github import IngestError, fetch_github, parse_repo_ref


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
    analyze.add_argument("repo", help="owner/name[@ref]")
    analyze.add_argument("-o", "--output", default="analysis.json")
    return parser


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


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    if args.command == "fetch":
        return _fetch(args.repo)
    print(f"'{args.command}' is not implemented yet (see docs/PLAN.md).", file=sys.stderr)
    return 2


if __name__ == "__main__":
    raise SystemExit(main())
