"""Run GuardDog (the baseline) on the same malicious zips and good repos, and summarize.

    python benchmark/security/guarddog_run.py --guarddog PATH_TO_guarddog \\
        --malicious DIR --good DIR --out guarddog.json

GuardDog extracts each archive to a temporary folder to scan it; it never installs or runs
the package. Metadata rules need registry access and are not part of a local scan, so only
GuardDog's source-code rules are compared. Two counts are reported: any rule matched, and
any ``threat-*`` rule matched (GuardDog's ``capability-*`` rules describe what code can do).
"""

from __future__ import annotations

import argparse
import json
import subprocess
import sys
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path


def scan(guarddog: str, target: Path, password: bool) -> dict:
    cmd = [guarddog, "pypi", "scan", str(target), "--output-format", "json"]
    if password:
        cmd += ["--zip-password", "infected"]
    run = subprocess.run(cmd, capture_output=True, text=True, timeout=1800, check=False)  # noqa: S603
    try:
        out = json.loads(run.stdout)
    except ValueError:
        return {"error": (run.stderr or run.stdout)[-300:]}
    rules = sorted(k for k, v in (out.get("results") or {}).items() if v)
    return {
        "any": bool(rules),
        "threat": any(r.startswith("threat-") for r in rules),
        "rules": rules,
        "errors": out.get("errors") or {},
    }


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--guarddog", required=True)
    ap.add_argument("--malicious", type=Path)
    ap.add_argument("--good", type=Path)
    ap.add_argument("--out", type=Path, required=True)
    ap.add_argument("--workers", type=int, default=6)
    args = ap.parse_args()
    results: dict[str, dict] = {}
    jobs = []
    if args.malicious:
        jobs += [("malicious", z.stem, z, True) for z in sorted(args.malicious.rglob("*.zip"))]
    if args.good:
        jobs += [("good", d.name, d, False) for d in sorted(args.good.iterdir()) if d.is_dir()]
    with ThreadPoolExecutor(args.workers) as pool:
        done = pool.map(lambda j: (j, scan(args.guarddog, j[2], j[3])), jobs)
        for (side, name, _, _), res in done:
            results.setdefault(side, {})[name] = res
    for side, res in results.items():
        ok = [r for r in res.values() if "error" not in r]
        print(
            f"{side}: any rule {sum(r['any'] for r in ok)}/{len(ok)}, "
            f"threat rule {sum(r['threat'] for r in ok)}/{len(ok)}, "
            f"errors {len(res) - len(ok)}"
        )
    args.out.write_text(json.dumps(results, indent=1))
    return 0


if __name__ == "__main__":
    sys.exit(main())
