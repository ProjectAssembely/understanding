"""Accuracy benchmark for the language adapters' call resolution.

``python benchmark/run.py`` scores the Python adapter on ``repos.json`` and ``labels/``;
``--suite js`` scores the JavaScript/TypeScript adapter on ``js/repos.json`` and ``js/labels/``;
``--suite go``, ``rust`` and ``java`` score those adapters the same way.

Each repo in ``repos.json`` is pinned to a commit. ``labels/<name>.jsonl`` holds hand-checked
call sites, drawn at random from the repo's own package code: where the call is and what it
really calls. ``expected`` is a node id (``pkg.mod:Class.meth`` or ``ext:dotted.name``),
``builtin`` for a method of a built-in type such as ``str.split``, or ``unknown`` when the
callee can't be known without running the code.

    python benchmark/run.py                 # clone or reuse repos, score against the labels
    python benchmark/run.py --draft 30      # write draft labels for unlabelled repos
    python benchmark/run.py --suite fresh   # the held-out suite (see benchmark/fresh/README.md)

Drafts carry the analyzer's current answer and must be checked by hand before they count;
``--blind`` drafts leave ``expected`` empty, so the labeller isn't led by the analyzer.
The analyzer only reads the cloned files; nothing from them is imported or run.
"""

from __future__ import annotations

import argparse
import importlib
import json
import random
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent
sys.path.insert(0, str(ROOT.parent / "src"))

from understanding.adapters.go import GoAdapter  # noqa: E402
from understanding.adapters.java import JavaAdapter  # noqa: E402
from understanding.adapters.javascript import JavaScriptAdapter  # noqa: E402
from understanding.adapters.javascript import _Project as _JsProject  # noqa: E402
from understanding.adapters.python import _Project  # noqa: E402
from understanding.adapters.rust import RustAdapter  # noqa: E402
from understanding.analyze import snapshot_from_dir  # noqa: E402
from understanding.ingest.limits import Limits  # noqa: E402


def checkout(repo: dict, cache: Path) -> Path:
    dest = cache / repo["name"]
    if not (dest / ".git").exists():
        dest.mkdir(parents=True, exist_ok=True)
        subprocess.run(["git", "init", "-q", str(dest)], check=True)
        subprocess.run(["git", "-C", str(dest), "remote", "add", "origin", repo["url"]], check=True)
    head = subprocess.run(
        ["git", "-C", str(dest), "rev-parse", "HEAD"], capture_output=True, text=True
    ).stdout.strip()
    if head != repo["commit"]:
        subprocess.run(
            ["git", "-C", str(dest), "fetch", "-q", "--depth", "1", "origin", repo["commit"]],
            check=True,
        )
        subprocess.run(["git", "-C", str(dest), "checkout", "-q", "FETCH_HEAD"], check=True)
    return dest


SUITE = ROOT  # the folder holding repos.json and labels/; js/ for --suite js
OTHER = {"go": GoAdapter, "rust": RustAdapter, "java": JavaAdapter}


def run_project(root: Path):
    snap = snapshot_from_dir(root, Limits(max_files=20_000, max_total_bytes=400_000_000))
    if SUITE.name == "js":  # "fresh" and the default suite are Python
        js = JavaScriptAdapter()
        proj = _JsProject([f for f in snap.files if js.handles(f.path)])
    elif SUITE.name in OTHER:
        mod = importlib.import_module(f"understanding.adapters.{SUITE.name}")
        adapter = OTHER[SUITE.name]()
        proj = mod._Project([f for f in snap.files if adapter.handles(f.path)])
        proj.run()
        proj.call_log = proj.g.call_log
        return proj
    else:
        proj = _Project([f for f in snap.files if f.path.endswith(".py")])
    proj.run()
    return proj


def load_labels(name: str) -> list[dict]:
    path = SUITE / "labels" / f"{name}.jsonl"
    if not path.exists():
        return []
    return [json.loads(line) for line in path.read_text().splitlines() if line.strip()]


def score(repo: dict, proj: _Project) -> dict:
    sites = {(p, ln, col, expr): t for p, ln, col, expr, t in proj.call_log}
    in_pkg = [s for s in proj.call_log if s[0].startswith(repo["sample"])]
    named = [s for s in in_pkg if s[4] and s[4] != "builtin"]
    builtin = [s for s in in_pkg if s[4] == "builtin"]
    out = {
        "call_sites": len(in_pkg),
        "named": len(named),
        "builtin": len(builtin),
        "unnamed": len(in_pkg) - len(named) - len(builtin),
    }
    labels = load_labels(repo["name"])
    if not labels:
        return out
    right = wrong = missed = unknown_ok = 0
    mistakes = []
    for lab in labels:
        got = sites.get((lab["path"], lab["line"], lab["col"], lab["call"]))
        exp = lab["expected"]
        if exp == "unknown":
            if got is None:
                unknown_ok += 1
            else:
                wrong += 1
                mistakes.append((lab, got))
        elif got is None:
            missed += 1
            mistakes.append((lab, got))
        elif got == exp:
            right += 1
        else:
            wrong += 1
            mistakes.append((lab, got))
    answered = right + wrong
    knowable = right + missed + sum(1 for m in mistakes if m[0]["expected"] != "unknown" and m[1])
    out.update(
        labels=len(labels),
        right=right,
        wrong=wrong,
        missed=missed,
        unknown=unknown_ok + sum(1 for m in mistakes if m[0]["expected"] == "unknown"),
        precision=round(right / answered, 3) if answered else None,
        recall=round(right / knowable, 3) if knowable else None,
        mistakes=[
            f"{m[0]['path']}:{m[0]['line']} {m[0]['call']}  expected {m[0]['expected']}, got {m[1]}"
            for m in mistakes
        ],
    )
    return out


def draft(repo: dict, proj: _Project, n: int, blind: bool = False) -> None:
    path = SUITE / "labels" / f"{repo['name']}.jsonl"
    if path.exists():
        return
    in_pkg = sorted(
        (s for s in proj.call_log if s[0].startswith(repo["sample"])), key=lambda s: s[:4]
    )
    pick = sorted(
        random.Random(repo["commit"]).sample(in_pkg, min(n, len(in_pkg))), key=lambda s: s[:4]
    )
    path.parent.mkdir(exist_ok=True)
    with path.open("w") as f:
        for p, ln, col, expr, t in pick:
            exp = "" if blind else (t or "unknown")
            row = {"path": p, "line": ln, "col": col, "call": expr, "expected": exp}
            f.write(json.dumps(row) + "\n")


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--cache", type=Path, default=Path("/tmp/understanding-bench"))
    ap.add_argument("--draft", type=int, default=0)
    ap.add_argument("--only", default="")
    ap.add_argument("--json", action="store_true")
    ap.add_argument(
        "--suite",
        choices=("python", "js", "go", "rust", "java", "fresh", "fresh2", "fresh3"),
        default="python",
    )
    ap.add_argument("--blind", action="store_true", help="draft without the analyzer's answers")
    ap.add_argument(
        "--show-test",
        action="store_true",
        help="list the mistakes on the test split too (only for the final report)",
    )
    args = ap.parse_args()
    global SUITE
    SUITE = ROOT / args.suite if args.suite != "python" else ROOT
    repos = json.loads((SUITE / "repos.json").read_text())
    results = {}
    for repo in repos:
        if args.only and repo["name"] != args.only:
            continue
        proj = run_project(checkout(repo, args.cache))
        if args.draft:
            draft(repo, proj, args.draft, args.blind)
        results[repo["name"]] = score(repo, proj)
        results[repo["name"]]["split"] = repo.get("split", "")
    if args.json:
        print(json.dumps(results, indent=2))
        return
    keys = ("call_sites", "named", "builtin", "unnamed", "right", "wrong", "missed")
    tot = dict.fromkeys(keys, 0)
    print("repo        calls  named builtin unnamed  labels  right wrong missed")
    for name, r in results.items():
        for k in tot:
            tot[k] += r.get(k, 0)
        row = f"{name:10} {r['call_sites']:6} {r['named']:6} {r['builtin']:7} {r['unnamed']:7}"
        if "labels" in r:
            row += f"  {r['labels']:6}  {r['right']:5} {r['wrong']:5} {r['missed']:6}"
        print(row)
    t = tot
    print(f"{'total':10} {t['call_sites']:6} {t['named']:6} {t['builtin']:7} {t['unnamed']:7}")
    answered = tot["right"] + tot["wrong"]
    knowable = (
        tot["right"]
        + tot["missed"]
        + sum(
            1
            for r in results.values()
            for m in r.get("mistakes", [])
            if "expected unknown" not in m and not m.endswith("got None")
        )
    )
    if answered:
        print(f"labelled call sites: precision {tot['right'] / answered:.1%}", end="")
        print(f", recall {tot['right'] / knowable:.1%}" if knowable else "")
    splits = sorted({r["split"] for r in results.values() if r["split"]})
    for sp in splits:
        rows = [r for r in results.values() if r["split"] == sp and "labels" in r]
        right = sum(r["right"] for r in rows)
        wrong = sum(r["wrong"] for r in rows)
        missed = sum(r["missed"] for r in rows)
        if right + wrong:
            print(
                f"  {sp} split: precision {right / (right + wrong):.1%}, "
                f"recall {right / max(1, right + missed + wrong):.1%} (lower bound)"
            )
    for name, r in results.items():
        if r["split"] == "test" and not args.show_test:
            continue  # the test split's mistakes stay unread until the final report
        for m in r.get("mistakes", []):
            print(f"  {name}: {m}")


if __name__ == "__main__":
    main()
