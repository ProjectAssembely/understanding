"""Watch a call: run a program under the recorder and lay its calls onto the map.

``understanding record`` runs the repo's own code. That is the point (it shows what really
happens), and also the risk: only record code you trust, or record inside a disposable
sandbox. Nothing here runs unless the person asks for a recording.
"""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path
from typing import Any

MODULE_KINDS = {"module", "package"}


def entry_target(data: dict[str, Any], choice: str) -> list[str]:
    """Turn an entry point of the analysis (its number in `--entry list`, or its node id) into a
    recorder target: ``-m module`` for code that runs as a script, ``--call module:function``
    for a command function."""
    eps = data.get("entry_points", [])
    ep = None
    if choice.isdigit() and 1 <= int(choice) <= len(eps):
        ep = eps[int(choice) - 1]
    else:
        ep = next((e for e in eps if e["node"] == choice), None)
    if ep is None:
        raise ValueError(f"no entry point {choice!r}; see `understanding record --entry list`")
    if ep["kind"] == "http":
        raise ValueError(
            "a web route runs inside a server: record the server's own start-up command, then "
            "send it requests while it runs"
        )
    node = ep["node"]
    by_id = {n["id"]: n for n in data.get("nodes", [])}
    lang = by_id.get(node, {}).get("language")
    if lang == "javascript":
        # a JavaScript program starts from its file: the module, or the file a function is in
        path = by_id[node].get("path")
        if not path:
            raise ValueError(f"no file for {node!r}")
        return [NODE_FLAG, path]
    if lang not in (None, "python"):
        raise ValueError(f"recording works for Python and JavaScript code, not {lang}, for now")
    if ":" in node:
        return ["--call", node]
    return ["-m", node.removesuffix(".__main__")]


def describe_entries(data: dict[str, Any]) -> list[str]:
    return [
        f"{i}. {e['node']}  ({e['kind']}: {e['detail']})"
        for i, e in enumerate(data.get("entry_points", []), 1)
    ]


NODE_FLAG = "--node"  # a target that starts with it runs under Node: ["--node", file, args...]


def is_node(target: list[str]) -> bool:
    return bool(target) and target[0] == NODE_FLAG


SANDBOX_IMAGE = "python:3.12-slim"
NODE_IMAGE = "node:22-slim"
SANDBOX_TIMEOUT = 300  # seconds, when no --timeout is given


def sandbox_engine() -> str | None:
    """podman, else docker, whichever is installed."""
    return shutil.which("podman") or shutil.which("docker")


def sandbox_command(
    engine: str,
    image: str,
    repo: Path,
    out_dir: Path,
    target: list[str],
    timeout: float,
    name: str,
    memory: str = "1g",
    live: bool = False,
    inst: Path | None = None,
    deps: Path | None = None,
) -> list[str]:
    """A throwaway container for one recording: no network, the repo mounted read-only, no
    privileges, a read-only root with a small /tmp, capped memory, CPU and processes. Only
    the folder the trace is written to can be written from inside. A Node target also gets
    the marked copies of its files (INST) and its installed packages (DEPS), both read-only."""
    pkg = Path(__file__).resolve().parent
    node = is_node(target)
    if node and image == SANDBOX_IMAGE:
        image = NODE_IMAGE
    mounts = ["-v", f"{repo}:/repo:ro", "-v", f"{pkg}:/opt/understanding-lib/understanding:ro"]
    mounts += ["-v", f"{out_dir}:/out:rw"]
    if node and inst is not None:
        mounts += ["-v", f"{inst}:/inst:ro"]
    if node and deps is not None:
        mounts += ["-v", f"{deps}:/deps:ro"]
    limit = str(timeout or SANDBOX_TIMEOUT)
    if node:
        run = ["node", "/opt/understanding-lib/understanding/js_recorder/record.cjs"]
        run += ["--root", "/repo", "--out", "/out/trace.json", "--timeout", limit]
        run += ["--inst", "/inst"] if inst is not None else []
        run += ["--deps", "/deps"] if deps is not None else []
        run += ["--live", "/out/live.jsonl"] if live else []
        run += ["--", *target[1:]]
    else:
        run = ["python", "-m", "understanding.recorder", "--root", "/repo"]
        run += ["--out", "/out/trace.json", "--timeout", limit]
        run += ["--live", "/out/live.jsonl"] if live else []
        run += ["--", *target]
    return [
        engine,
        "run",
        "--rm",
        *(["-i"] if live else []),  # the sky monitor types into the program
        "--name",
        name,
        "--network",
        "none",
        "--read-only",
        "--tmpfs",
        "/tmp:rw,noexec,nosuid,size=256m",  # noqa: S108 - inside the container
        "--cap-drop",
        "ALL",
        "--security-opt",
        "no-new-privileges",
        "--pids-limit",
        "256",
        "--memory",
        memory,
        "--cpus",
        "1",
        "--user",
        "65534:65534",
        "-e",
        "HOME=/tmp",
        "-e",
        "PYTHONDONTWRITEBYTECODE=1",
        "-e",
        "PYTHONUNBUFFERED=1",
        "-e",
        "PYTHONPATH=/opt/understanding-lib",
        *mounts,
        "-w",
        "/repo",
        image,
        *run,
    ]


_MANIFESTS = ("package.json", "package-lock.json", "npm-shrinkwrap.json")


def node_deps_needed(repo: Path) -> bool:
    """The repo lists packages it needs and has not installed them."""
    pj = repo / "package.json"
    if not pj.is_file() or (repo / "node_modules").is_dir():
        return False
    try:
        data = json.loads(pj.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return False
    return isinstance(data, dict) and bool(data.get("dependencies"))


def install_node_deps(engine: str, repo: Path, dest: Path, timeout: float = 300) -> str:
    """Install the packages the repo needs to run into DEST/node_modules, in a throwaway
    container that sees only the package lists (never the repo's code). Install scripts are
    turned off, so nothing from a package runs. Returns npm's last words when it fails."""
    work = dest
    work.mkdir(parents=True, exist_ok=True)
    for name in _MANIFESTS:
        if (repo / name).is_file():
            shutil.copyfile(repo / name, work / name)
    os.chmod(work, 0o777)  # noqa: S103 - the container runs as nobody
    cmd = [
        engine, "run", "--rm", "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
        "--user", "65534:65534", "-e", "HOME=/tmp", "--tmpfs", "/tmp:rw,size=512m",  # noqa: S108 - inside the container
        "-v", f"{work}:/work:rw", "-w", "/work", NODE_IMAGE,
        "npm", "install", "--ignore-scripts", "--omit=dev", "--no-audit", "--no-fund",
        "--no-update-notifier", "--loglevel=error",
    ]  # fmt: skip
    try:
        done = subprocess.run(  # noqa: S603 - only installs, with scripts off
            cmd, capture_output=True, text=True, timeout=timeout, check=False
        )
    except subprocess.TimeoutExpired:
        return "installing the packages took too long"
    if done.returncode == 0:
        return ""
    said = [
        ln.removeprefix("npm error").strip()
        for ln in (done.stderr or done.stdout or "").splitlines()
        if ln.strip() and "complete log" not in ln
    ]
    best = next((ln for ln in said if "failed" in ln or "404" in ln), said[0] if said else "")
    return best[:300] or f"npm exited with {done.returncode}"


def node_command(
    repo: Path,
    target: list[str],
    out: Path,
    inst: Path | None,
    timeout: float = 0,
    live: Path | None = None,
    deps: Path | None = None,
) -> list[str]:
    """The command that records a Node target on this machine (trusted code only)."""
    node = shutil.which("node")
    if not node:
        raise RuntimeError("running JavaScript needs Node.js installed (22.15 or newer)")
    rec = Path(__file__).resolve().parent / "js_recorder" / "record.cjs"
    cmd = [node, str(rec), "--root", str(repo.resolve()), "--out", str(out)]
    cmd += ["--inst", str(inst)] if inst is not None else []
    cmd += ["--timeout", str(timeout)] if timeout else []
    cmd += ["--live", str(live)] if live is not None else []
    cmd += ["--deps", str(deps)] if deps is not None else []
    return [*cmd, "--", *target[1:]]


def prepare_node(data: dict[str, Any], repo: Path, where: Path) -> Path:
    """Write the marked copies of the repo's JavaScript files under WHERE/inst."""
    from understanding.js_instrument import instrument_repo

    inst = where / "inst"
    inst.mkdir(parents=True, exist_ok=True)
    instrument_repo(repo, data, inst)
    return inst


def run(
    repo: Path,
    target: list[str],
    timeout: float = 0,
    python: str | None = None,
    sandbox: bool = False,
    image: str = SANDBOX_IMAGE,
    data: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Run TARGET in REPO under the recorder and return the raw trace. With SANDBOX it runs in
    a throwaway container (podman or docker) instead of on this machine. A Node target needs
    the analysis (DATA) to know which functions to mark."""
    with tempfile.TemporaryDirectory(prefix="understanding-rec-") as tmp:
        out = Path(tmp) / "trace.json"
        node = is_node(target)
        inst = prepare_node(data or {}, repo, Path(tmp)) if node else None
        if sandbox:
            engine = sandbox_engine()
            if not engine:
                raise RuntimeError("--sandbox needs podman or docker installed")
            deps = None
            if node and node_deps_needed(repo):
                deps = Path(tmp) / "deps"
                failed = install_node_deps(engine, repo, deps)
                if failed:
                    print(f"could not install the packages it needs: {failed}", file=sys.stderr)
                deps = deps / "node_modules"
            os.chmod(tmp, 0o777)  # the container runs as nobody  # noqa: S103
            name = f"understanding-rec-{os.getpid()}"
            cmd = sandbox_command(
                engine, image, repo, Path(tmp), target, timeout, name, inst=inst, deps=deps
            )
            limit = (timeout or SANDBOX_TIMEOUT) + 60
            try:
                subprocess.run(cmd, check=False, timeout=limit)  # noqa: S603 - asked for
            except (subprocess.TimeoutExpired, KeyboardInterrupt):
                subprocess.run([engine, "kill", name], check=False, capture_output=True)  # noqa: S603
        else:
            env = dict(os.environ)
            if node:
                cmd = node_command(repo, target, out, inst, timeout)
            else:
                here = str(Path(__file__).resolve().parent.parent)
                env["PYTHONPATH"] = here + os.pathsep + env.get("PYTHONPATH", "")
                cmd = [python or sys.executable, "-m", "understanding.recorder"]
                cmd += ["--root", str(repo), "--out", str(out)]
                if timeout:
                    cmd += ["--timeout", str(timeout)]
                cmd += ["--", *target]
            try:
                subprocess.run(cmd, cwd=repo, env=env, check=False)  # noqa: S603 - asked for
            except KeyboardInterrupt:
                pass  # the recorder catches Ctrl-C too, and writes what it has
        if not out.exists():
            raise RuntimeError("the program stopped before the recorder could save anything")
        return json.loads(out.read_text(encoding="utf-8"))


def _paths(trace_files: set[str], sources: set[str]) -> dict[str, str]:
    """Recorded path -> analysis path: equal, or the analysis path is a unique suffix (an
    analysis of ``repo/src`` names files without ``src/``)."""
    out: dict[str, str] = {}
    for f in trace_files:
        if f in sources:
            out[f] = f
            continue
        hits = [s for s in sources if f.endswith("/" + s)]
        if len(hits) == 1:
            out[f] = hits[0]
    return out


class Namer:
    """Names the map's node for a recorded call (file, qualified name, first line). Works one
    call at a time, so a live run can be named as it streams in."""

    def __init__(self, data: dict[str, Any]) -> None:
        self.by_path: dict[str, list[dict[str, Any]]] = {}
        self.by_qual: dict[tuple[str, str], str] = {}
        self.module_of: dict[str, str] = {}
        for n in data.get("nodes", []):
            path = n.get("path")
            if not path:
                continue
            if n.get("kind") in MODULE_KINDS:
                self.module_of.setdefault(path, n["id"])
                continue
            self.by_path.setdefault(path, []).append(n)
            if ":" in n["id"]:
                self.by_qual[(path, n["id"].split(":", 1)[1])] = n["id"]
        self.sources = set(self.by_path) | set(self.module_of)
        self.paths: dict[str, str | None] = {}

    def path(self, f: str) -> str | None:
        if f not in self.paths:
            self.paths[f] = _paths({f}, self.sources).get(f)
        return self.paths[f]

    def __call__(self, c: dict[str, Any]) -> str | None:
        path = self.path(c["file"])
        if path is None:
            return None
        name = c["name"]
        if name == "<module>":
            return self.module_of.get(path)
        qual = name.replace(".<locals>", "")
        if (path, qual) in self.by_qual:
            return self.by_qual[(path, qual)]
        # a decorated def starts at its first decorator; a lambda or comprehension belongs to
        # the function around it
        line, last = c["line"], qual.rsplit(".", 1)[-1]
        named = [
            n
            for n in self.by_path.get(path, [])
            if n["name"] == last and line <= (n.get("line_start") or 0) <= line + 20
        ]
        if named:
            return min(named, key=lambda n: n["line_start"])["id"]
        around = [
            n
            for n in self.by_path.get(path, [])
            if (n.get("line_start") or 0) <= line <= (n.get("line_end") or 0)
        ]
        if around:
            return max(around, key=lambda n: n["line_start"])["id"]
        return self.module_of.get(path)


def attach(data: dict[str, Any], raw: dict[str, Any]) -> dict[str, Any]:
    """Name the map's node for each recorded call. Returns the trace to save in the analysis."""
    calls = raw.get("calls", [])
    node_for = Namer(data)
    out_calls = []
    unnamed = 0
    for c in calls:
        node = node_for(c)
        unnamed += node is None
        item = {
            "node": node,
            "file": c["file"],
            "name": c["name"],
            "parent": c["parent"],
            "t": c["t"],
            "dt": c["dt"],
            "args": c.get("args", ""),
        }
        for key in ("result", "yielded", "error", "open"):
            if key in c:
                item[key] = c[key]
        out_calls.append(item)
    return {
        "command": raw.get("command", []),
        "outcome": raw.get("outcome", ""),
        "duration_us": raw.get("duration_us", 0),
        "dropped": raw.get("dropped", 0),
        "unnamed": unnamed,
        "calls": out_calls,
    }


def summary(trace: dict[str, Any], top: int = 5) -> list[str]:
    """A few lines for the terminal: outcome, slowest places by their own time, failures."""
    calls = trace["calls"]
    own: dict[str, int] = {}
    child: list[int] = [0] * len(calls)
    for c in calls:
        if c["parent"] is not None and c["parent"] < len(calls):
            child[c["parent"]] += c["dt"] or 0
    for i, c in enumerate(calls):
        key = c["node"] or f"{c['file']}:{c['name']}"
        own[key] = own.get(key, 0) + max(0, (c["dt"] or 0) - child[i])
    lines = [
        f"  {trace['outcome']} in {trace['duration_us'] / 1e6:.2f} s; "
        f"{len(calls)} calls recorded"
        + (f", {trace['dropped']} more not kept" if trace["dropped"] else "")
    ]
    for key, us in sorted(own.items(), key=lambda kv: -kv[1])[:top]:
        lines.append(f"  {us / 1000:9.1f} ms  {key}")
    errors = [c for c in calls if c.get("error")]
    if errors:
        lines.append(f"  {len(errors)} calls raised; first: {errors[0]['error']}")
    still = [c for c in calls if c.get("open")]
    if still:
        lines.append(f"  {len(still)} calls were still running when it stopped")
    return lines
