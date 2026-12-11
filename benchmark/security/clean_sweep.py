"""False-alarm sweep: clone popular repos shallowly (no large blobs), write their files out
and run the analyzer on them. Never runs any repo code. Resumable: skips repos already in
the results file.

    python benchmark/security/clean_sweep.py LIST OUT.jsonl [KEEP_DIR]

LIST has one ``owner/name`` per line (extra words ignored): clean-python-repos.txt and
clean-js-repos.txt mark each repo ``tune`` or ``held``. Set WORK for the scratch folder.
"""

import json
import os
import shutil
import subprocess
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
from run import summarize  # noqa: E402

from understanding.analyze import analyze, snapshot_from_dir  # noqa: E402
from understanding.ingest.limits import Limits  # noqa: E402

LIMITS = Limits(max_files=3000, max_file_bytes=2_000_000, max_total_bytes=300_000_000)


def fetch(name: str, work: Path) -> Path:
    """Write the repo's files (each at most 2 MB, no links) under work/src without a checkout."""
    git = work / ".git-src"
    subprocess.run(
        ["git", "clone", "-q", "--bare", "--depth", "1", "--filter=blob:limit=2m",
         f"https://github.com/{name}", str(git)],
        check=True, timeout=400, capture_output=True,
    )  # fmt: skip
    tree = subprocess.run(
        ["git", "-C", str(git), "ls-tree", "-r", "-l", "HEAD"],
        check=True, capture_output=True, text=True,
    ).stdout  # fmt: skip
    paths = []
    for row in tree.splitlines():
        meta, path = row.split("\t", 1)
        mode, typ, sha, size = meta.split()
        if typ == "blob" and size != "-" and int(size) <= 2_000_000 and mode != "120000":
            paths.append((sha, path))
    src = work / "src"
    cat = subprocess.Popen(
        ["git", "-C", str(git), "cat-file", "--batch"],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
    )
    for sha, path in paths:
        cat.stdin.write((sha + "\n").encode())
        cat.stdin.flush()
        head = cat.stdout.readline().split()
        if len(head) < 3 or head[1] == b"missing":
            continue
        data = cat.stdout.read(int(head[2]))
        cat.stdout.read(1)
        if ".." in Path(path).parts:
            continue
        dest = src / path
        dest.parent.mkdir(parents=True, exist_ok=True)
        dest.write_bytes(data)
    cat.stdin.close()
    cat.wait()
    shutil.rmtree(git)
    return src


def main() -> None:
    pick, out = Path(sys.argv[1]), Path(sys.argv[2])
    keep = Path(sys.argv[3]) if len(sys.argv) > 3 else None
    done = set()
    if out.exists():
        done = {json.loads(row)["repo"] for row in out.read_text().splitlines()}
    work = Path(os.environ.get("WORK", "/tmp/understanding-sweep")) / f"repo-{os.getpid()}"
    for line in pick.read_text().splitlines():
        name = line.split()[0]
        if name in done:
            continue
        shutil.rmtree(work, ignore_errors=True)
        start = time.time()
        rec: dict = {"repo": name}
        try:
            src = fetch(name, work)
            rec.update(summarize(analyze(snapshot_from_dir(src, LIMITS))))
            if keep:
                dest = keep / name.replace("/", "__")
                shutil.rmtree(dest, ignore_errors=True)
                shutil.move(str(src), str(dest))
        except Exception as e:  # noqa: BLE001
            rec["error"] = f"{type(e).__name__}: {str(e)[:200]}"
        rec["seconds"] = round(time.time() - start, 1)
        with out.open("a") as fh:
            fh.write(json.dumps(rec) + "\n")
        print(name, "FLAG" if rec.get("flagged") else "ok", rec["seconds"], flush=True)
    shutil.rmtree(work, ignore_errors=True)


if __name__ == "__main__":
    main()
