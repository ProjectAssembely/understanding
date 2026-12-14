"""Check that marking functions for the sky monitor never breaks real JavaScript/TypeScript.

For each cloned repo: analyse it, write the marked copies (js_instrument), then have Node
compile each original and each marked copy, without running either. A file counts against
the marker only when its original compiles and its marked copy does not. JSX is left out
(Node cannot compile it on its own), and so are TypeScript files that Node's type stripping
does not support (enums, namespaces, parameter properties), since their originals fail too.

    python benchmark/js/marks.py /path/to/clones/*
"""

from __future__ import annotations

import json
import subprocess
import sys
import tempfile
from pathlib import Path

from understanding.analyze import analyze, snapshot_from_dir
from understanding.js_instrument import instrument_repo

CHECK = Path(__file__).with_name("marks_check.cjs")


def check(repo: Path) -> dict:
    data = analyze(snapshot_from_dir(repo)).to_dict()
    with tempfile.TemporaryDirectory() as tmp:
        manifest = instrument_repo(repo, data, Path(tmp))
        jobs = []
        for rel, info in manifest["files"].items():
            if rel.endswith((".jsx", ".tsx")):
                continue
            ts = rel.endswith((".ts", ".mts", ".cts"))
            esm = rel.endswith((".mjs", ".mts")) or (
                info["esm"] and not rel.endswith((".cjs", ".cts"))
            )
            jobs.append(
                {"orig": str(repo / rel), "marked": str(Path(tmp) / rel), "esm": esm, "ts": ts}
            )
        out = subprocess.run(
            ["node", "--experimental-vm-modules", str(CHECK)],
            input="\n".join(json.dumps(j) for j in jobs),
            capture_output=True,
            text=True,
            check=True,
        ).stdout
    rows = [json.loads(x) for x in out.splitlines()]
    fns = sum(
        1
        for n in data["nodes"]
        if n.get("kind") == "function" and n.get("language") == "javascript"
    )
    ok_before = [r for r in rows if r["before"] == "ok"]
    broken = [r for r in ok_before if r["after"] != "ok"]
    return {
        "repo": repo.name,
        "files_marked": len(manifest["files"]),
        "checked": len(ok_before),
        "broken": len(broken),
        "examples": broken[:3],
        "functions_on_map": fns,
        "functions_marked": _marked_count(repo, data),
    }


def _marked_count(repo: Path, data: dict) -> int:
    with tempfile.TemporaryDirectory() as tmp:
        instrument_repo(repo, data, Path(tmp))
        n = 0
        for f in Path(tmp).rglob("*"):
            if f.is_file() and f.name != "manifest.json":
                n += f.read_text(encoding="utf-8").count("const __uk=__U.s(")
        return n


if __name__ == "__main__":
    total = {"checked": 0, "broken": 0, "on_map": 0, "marked": 0}
    for arg in sys.argv[1:]:
        r = check(Path(arg))
        total["checked"] += r["checked"]
        total["broken"] += r["broken"]
        total["on_map"] += r["functions_on_map"]
        total["marked"] += r["functions_marked"]
        print(json.dumps(r), flush=True)
    print(json.dumps({"total": total}))
