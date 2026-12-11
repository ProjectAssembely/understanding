"""Security evaluation: run the rules on known-malicious packages and on known-good repos.

Malicious samples are DataDog's password-protected zips. They are opened in memory with the
analyzer's own archive reader and never extracted, installed or run.

    python benchmark/security/run.py --malicious ZIPS --good REPOS --out results.json

A package or repo counts as flagged when it has at least one security finding of medium or
high severity. Low and info findings are listed but do not count.
"""

from __future__ import annotations

import argparse
import json
import sys
from collections import Counter
from pathlib import Path

from understanding.analyze import analyze, snapshot_from_dir
from understanding.ingest.archive import read_archive
from understanding.ingest.limits import Limits

FLAG = {"high", "medium"}


def summarize(a) -> dict:
    sec = [f for f in a.findings if f.kind == "security"]
    return {
        "flagged": any(f.severity in FLAG for f in sec),
        "rules": sorted({f.rule_id for f in sec if f.severity in FLAG}),
        "findings": [
            {
                "rule": f.rule_id,
                "severity": f.severity,
                "message": f.message,
                "path": f.evidence[0].path,
                "line": f.evidence[0].line,
            }
            for f in sec
        ],
        "bugs": len([f for f in a.findings if f.kind == "bug"]),
    }


def run_malicious(folder: Path) -> dict[str, dict]:
    out = {}
    limits = Limits(max_files=2000, max_file_bytes=5_000_000, max_total_bytes=200_000_000)
    for z in sorted(folder.rglob("*.zip")):
        snap = read_archive(
            z.read_bytes(), repo=z.stem, commit_sha="sample", password=b"infected", limits=limits
        )
        out[z.stem] = summarize(analyze(snap))
    return out


def run_good(folder: Path) -> dict[str, dict]:
    out = {}
    limits = Limits(max_files=3000, max_file_bytes=2_000_000, max_total_bytes=300_000_000)
    for repo in sorted(p for p in folder.iterdir() if p.is_dir()):
        out[repo.name] = summarize(analyze(snapshot_from_dir(repo, limits)))
    return out


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--malicious", type=Path)
    ap.add_argument("--good", type=Path)
    ap.add_argument("--out", type=Path)
    args = ap.parse_args()
    results: dict[str, dict] = {}
    for side, folder, fn in (
        ("malicious", args.malicious, run_malicious),
        ("good", args.good, run_good),
    ):
        if folder:
            res = fn(folder)
            results[side] = res
            flagged = sum(r["flagged"] for r in res.values())
            rules = Counter(rule for r in res.values() for rule in r["rules"])
            print(f"{side}: {flagged}/{len(res)} flagged")
            for rule, n in rules.most_common():
                print(f"  {rule}: {n}")
    if args.out:
        args.out.write_text(json.dumps(results, indent=1))
    return 0


if __name__ == "__main__":
    sys.exit(main())
