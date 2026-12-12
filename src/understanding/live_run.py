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
        if self.sandbox:
            self.engine = watch.sandbox_engine()
            if not self.engine:
                raise RunError("running needs a sandbox: install Podman or Docker, then try again")
            os.chmod(self.tmp.name, 0o777)  # the container runs as nobody  # noqa: S103
            return watch.sandbox_command(
                self.engine,
                self.image,
                self.repo,
                Path(self.tmp.name),
                self.target,
                self.timeout,
                self.cname,
                live=True,
            )
        here = str(Path(watch.__file__).resolve().parent.parent)
        cmd = [sys.executable, "-m", "understanding.recorder", "--root", str(self.repo)]
        cmd += ["--out", str(Path(self.tmp.name) / "trace.json"), "--live", str(self.live)]
        cmd += ["--timeout", str(self.timeout), "--", *self.target]
        self._env = dict(os.environ, PYTHONUNBUFFERED="1")
        self._env["PYTHONPATH"] = here + os.pathsep + self._env.get("PYTHONPATH", "")
        return cmd

    def start(self) -> None:
        cmd = self.command()
        self.live.touch()
        os.chmod(self.live, 0o666)  # noqa: S103 - written from inside the container
        try:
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
        except OSError as e:
            raise RunError(f"cannot start the run: {e}") from e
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
        if not self.proc or self.proc.poll() is not None or not self.proc.stdin:
            raise RunError("the program is not running")
        try:
            self.proc.stdin.write(text[:2000] + "\n")
            self.proc.stdin.flush()
        except OSError as e:
            raise RunError("the program stopped reading its input") from e

    def stop(self) -> None:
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
