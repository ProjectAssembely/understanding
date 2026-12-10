"""Command-line entry point: ``understanding``."""

from __future__ import annotations

import argparse
import sys

from understanding import __version__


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


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    print(f"'{args.command}' is not implemented yet (see docs/PLAN.md).", file=sys.stderr)
    return 2


if __name__ == "__main__":
    raise SystemExit(main())
