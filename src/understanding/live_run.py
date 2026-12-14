"""The sky monitor's engine: run one of the repo's entry points and follow it live.

The program runs inside a throwaway container (podman or docker: no network, the repo
read-only, no privileges; see ``watch.sandbox_command``). Its output and the calls it makes
stream back while it runs, and whatever the person types goes to its input. Running outside
a sandbox is only for code the person trusts, and only when the helper was started with
``--trust-runs``.
"""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import tempfile
import threading
import time
from pathlib import Path
from typing import Any

from understanding import watch

MAX_OUTPUT_LINES = 5000
MAX_LINE = 400
RUN_TIMEOUT = 600  # seconds


class RunError(Exception):
    """The run could not start."""


class LiveRun:
    def __init__(
        self,
        data: dict[str, Any],
        repo: Path,
        target: list[str],
        sandbox: bool = True,
        image: str = watch.SANDBOX_IMAGE,
        timeout: float = RUN_TIMEOUT,
    ) -> None:
        self.data, self.repo, self.target = data, repo, target
        self.sandbox, self.image, self.timeout = sandbox, image, timeout
        self.name_node = watch.Namer(data)
        self.output: list[str] = []
        self.calls: list[dict[str, Any]] = []
        self.ends: list[dict[str, Any]] = []
        self.outcome: str | None = None
        self.lock = threading.Lock()
        self.proc: subprocess.Popen[str] | None = None
        self.tmp = tempfile.TemporaryDirectory(prefix="understanding-live-")
        self.live = Path(self.tmp.name) / "live.jsonl"
        self.cname = f"understanding-live-{os.getpid()}-{int(time.time())}"
        self.engine: str | None = None

    # ---- starting ---------------------------------------------------------------------------
    def command(self) -> list[str]:
        tmp = Path(self.tmp.name)
        node = watch.is_node(self.target)
        inst = watch.prepare_node(self.data, self.repo, tmp) if node else None
        if self.sandbox:
            self.engine = self.engine or watch.sandbox_engine()
            if not self.engine:
                raise RunError("running needs a sandbox: install Podman or Docker, then try again")
            deps = None
            if node and watch.node_deps_needed(self.repo):
                self._note("installing the packages it needs from npm (install scripts off)")
                failed = watch.install_node_deps(self.engine, self.repo, tmp / "deps")
                if failed:
                    self._note(f"could not install every package: {failed}")
                deps = tmp / "deps" / "node_modules"
            os.chmod(self.tmp.name, 0o777)  # the container runs as nobody  # noqa: S103
            return watch.sandbox_command(
                self.engine,
                self.image,
                self.repo,
                tmp,
                self.target,
                self.timeout,
                self.cname,
                live=True,
                inst=inst,
                deps=deps if deps is not None and deps.is_dir() else None,
            )
        self._env = dict(os.environ, PYTHONUNBUFFERED="1")
        if node:
            try:
                return watch.node_command(
                    self.repo, self.target, tmp / "trace.json", inst, self.timeout, self.live
                )
            except RuntimeError as e:
                raise RunError(str(e)) from e
        here = str(Path(watch.__file__).resolve().parent.parent)
        cmd = [sys.executable, "-m", "understanding.recorder", "--root", str(self.repo)]
        cmd += ["--out", str(tmp / "trace.json"), "--live", str(self.live)]
        cmd += ["--timeout", str(self.timeout), "--", *self.target]
        self._env["PYTHONPATH"] = here + os.pathsep + self._env.get("PYTHONPATH", "")
        return cmd

    def _note(self, text: str) -> None:
        with self.lock:
            self.output.append(f"# {text}")

    def start(self) -> None:
        """Check it can run, then get it going in the background: a JavaScript program may
        first need its files marked and its packages installed, which takes a while."""
        if self.sandbox:
            self.engine = watch.sandbox_engine()
            if not self.engine:
                raise RunError("running needs a sandbox: install Podman or Docker, then try again")
        elif watch.is_node(self.target) and not shutil.which("node"):
            raise RunError("running JavaScript needs Node.js installed (22.15 or newer)")
        self.live.touch()
        os.chmod(self.live, 0o666)  # noqa: S103 - written from inside the container
        threading.Thread(target=self._launch, daemon=True).start()

    def _launch(self) -> None:
        try:
            cmd = self.command()
            with self.lock:
                if self.outcome is not None:  # stopped while it was getting ready
                    return
                self.proc = subprocess.Popen(  # noqa: S603 - the person asked to run it
                    cmd,
                    cwd=self.repo,
                    env=None if self.sandbox else self._env,
                    stdin=subprocess.PIPE,
                    stdout=subprocess.PIPE,
                    stderr=subprocess.STDOUT,
                    text=True,
                    encoding="utf-8",
                    errors="replace",
                    bufsize=1,
                )
        except (OSError, RunError) as e:
            with self.lock:
                self.output.append(f"! cannot start the run: {e}")
                self.outcome = self.outcome or "could not start"
            return
        threading.Thread(target=self._read_output, daemon=True).start()
        threading.Thread(target=self._follow, daemon=True).start()

    # ---- following --------------------------------------------------------------------------
    def _read_output(self) -> None:
        if not self.proc or not self.proc.stdout:
            return
        for line in self.proc.stdout:
            with self.lock:
                if len(self.output) < MAX_OUTPUT_LINES:
                    self.output.append(line.rstrip("\n")[:MAX_LINE])
        code = self.proc.wait()
        time.sleep(0.4)  # let the last calls arrive
        with self.lock:
            if self.outcome is None:
                self.outcome = "finished" if code == 0 else f"exited with {code}"

    def _follow(self) -> None:
        pos = 0
        while True:
            try:
                with self.live.open(encoding="utf-8") as fh:
                    fh.seek(pos)
                    chunk = fh.read()
            except OSError:
                chunk = ""
            # keep a half-written last line for the next read
            cut = chunk.rfind("\n") + 1
            pos += len(chunk[:cut].encode("utf-8"))
            for raw in chunk[:cut].splitlines():
                self._take(raw)
            done = self.proc is not None and self.proc.poll() is not None
            if done and not chunk:
                return
            time.sleep(0.1)

    def _take(self, raw: str) -> None:
        try:
            ev = json.loads(raw)
        except ValueError:
            return
        with self.lock:
            if "c" in ev:
                ev["node"] = self.name_node(ev)
                self.calls.append(ev)
            elif "e" in ev:
                self.ends.append(ev)
            elif "outcome" in ev:
                self.outcome = str(ev["outcome"])

    # ---- talking to it ----------------------------------------------------------------------
    def send(self, text: str) -> None:
        if self.proc is None and self.outcome is None:
            raise RunError("the program is still getting ready")
        if not self.proc or self.proc.poll() is not None or not self.proc.stdin:
            raise RunError("the program is not running")
        try:
            self.proc.stdin.write(text[:2000] + "\n")
            self.proc.stdin.flush()
        except OSError as e:
            raise RunError("the program stopped reading its input") from e

    def stop(self) -> None:
        with self.lock:
            if self.proc is None:
                self.outcome = self.outcome or "stopped"
                return
        if self.proc and self.proc.poll() is None:
            if self.engine:
                subprocess.run(  # noqa: S603
                    [self.engine, "kill", self.cname], check=False, capture_output=True
                )
            self.proc.terminate()
            with self.lock:
                self.outcome = self.outcome or "stopped"

    def events(self, out: int = 0, calls: int = 0, ends: int = 0) -> dict[str, Any]:
        """Everything new since the counts the page already has."""
        with self.lock:
            return {
                "running": self.outcome is None,
                "outcome": self.outcome,
                "output": self.output[out:],
                "calls": self.calls[calls:],
                "ends": self.ends[ends:],
            }


def entries(data: dict[str, Any]) -> list[dict[str, str]]:
    """The entry points a run can start from (web routes need a server, so not those)."""
    out = []
    for i, e in enumerate(data.get("entry_points", []), 1):
        if e.get("kind") == "http":
            continue
        out.append({"choice": str(i), "node": e["node"], "kind": e["kind"], "detail": e["detail"]})
    return out


# ---- running in the reader's browser -----------------------------------------------------------
# The default: the program runs in Python compiled to WebAssembly (Pyodide) inside a Web Worker
# of the map's own page. The browser is the sandbox: the code cannot reach the computer's files
# or programs, and the worker removes every way to the network before the program starts. The
# worker reports calls and output here, so the page follows it exactly like a container run.

PYODIDE_VERSION = "0.29.5"
PYODIDE_CDN = f"https://cdn.jsdelivr.net/pyodide/v{PYODIDE_VERSION}/full/"
MAX_FILE = 1_000_000
MAX_FILES = 5000
MAX_TOTAL = 50_000_000
_SKIP_DIRS = {
    ".git", ".hg", ".svn", "node_modules", "__pycache__", ".venv", "venv", "env", ".tox",
    ".nox", ".mypy_cache", ".pytest_cache", ".ruff_cache", "site-packages", "build", "dist",
}  # fmt: skip


def repo_files(root: Path) -> tuple[dict[str, str], int]:
    """The repo's text files for the browser run, and how many were left out (binary, too
    large, or past the limits)."""
    files: dict[str, str] = {}
    skipped = total = 0
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames[:] = sorted(d for d in dirnames if d not in _SKIP_DIRS and not d.startswith("."))
        for name in sorted(filenames):
            path = Path(dirpath) / name
            if path.is_symlink() or not path.is_file():
                continue
            size = path.stat().st_size
            if size > MAX_FILE or len(files) >= MAX_FILES or total + size > MAX_TOTAL:
                skipped += 1
                continue
            try:
                text = path.read_bytes().decode("utf-8")
            except (OSError, UnicodeDecodeError):
                skipped += 1
                continue
            files[path.relative_to(root).as_posix()] = text
            total += size
    return files, skipped


def run_requirements(files: dict[str, str]) -> list[str]:
    """The packages the repo needs at run time (not its development tools), for the browser to
    install from PyPI before the program starts. Installing a wheel runs none of its code."""
    from understanding.deps import collect

    seen: dict[str, str] = {}
    for d in collect(files):
        if d.ecosystem == "pypi" and not d.dev:
            seen.setdefault(d.name.lower(), d.name)
    return list(seen.values())[:100]


class BrowserRun:
    """A run happening in the page's browser sandbox. The page pushes what it sees here, so the
    calls are named and served exactly like a container run's; what the reader types waits
    here until the program asks for input."""

    sandbox = True

    def __init__(self, data: dict[str, Any], target: list[str]) -> None:
        self.target = target
        self.name_node = watch.Namer(data)
        self.output: list[str] = []
        self.calls: list[dict[str, Any]] = []
        self.ends: list[dict[str, Any]] = []
        self.outcome: str | None = None
        self.lock = threading.Lock()
        self.inputs: list[str] = []
        self.wake = threading.Condition(self.lock)

    def push(self, items: list[Any]) -> None:
        with self.lock:
            if self.outcome is not None:
                return
            for ev in items[:5000]:
                if not isinstance(ev, dict):
                    continue
                if "o" in ev:
                    if len(self.output) < MAX_OUTPUT_LINES:
                        self.output.append(str(ev["o"])[:MAX_LINE])
                elif (
                    "c" in ev
                    and isinstance(ev.get("file"), str)
                    and isinstance(ev.get("name"), str)
                ):
                    call = {k: ev.get(k) for k in ("c", "file", "name", "line", "parent", "t")}
                    call["args"] = str(ev.get("args", ""))[:400]
                    if not isinstance(call["line"], int):
                        continue
                    call["node"] = self.name_node(call)
                    self.calls.append(call)
                elif "e" in ev:
                    end = {"e": ev.get("e"), "dt": ev.get("dt")}
                    if ev.get("error"):
                        end["error"] = str(ev["error"])[:200]
                    self.ends.append(end)
                elif "outcome" in ev:
                    self.outcome = str(ev["outcome"])[:200]
                    self.wake.notify_all()

    def wait_input(self, timeout: float = 20.0) -> dict[str, Any]:
        """The next line the reader typed; waits a while for one. ``eof`` once the run is over."""
        with self.lock:
            self.wake.wait_for(lambda: self.inputs or self.outcome is not None, timeout)
            if self.inputs:
                return {"line": self.inputs.pop(0), "eof": False}
            return {"line": None, "eof": self.outcome is not None}

    def send(self, text: str) -> None:
        with self.lock:
            if self.outcome is not None:
                raise RunError("the program is not running")
            self.inputs.append(text[:2000])
            self.wake.notify_all()

    def stop(self, outcome: str = "stopped") -> None:
        with self.lock:
            if self.outcome is None:
                self.outcome = outcome
            self.wake.notify_all()

    def events(self, out: int = 0, calls: int = 0, ends: int = 0) -> dict[str, Any]:
        with self.lock:
            return {
                "running": self.outcome is None,
                "outcome": self.outcome,
                "output": self.output[out:],
                "calls": self.calls[calls:],
                "ends": self.ends[ends:],
            }
