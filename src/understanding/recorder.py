"""Record one run of a Python program: every call into the repo's own code, in order.

This module runs INSIDE the program being watched, so it uses only the standard library.
It is started by ``understanding record`` as::

    python -m understanding.recorder --root DIR --out trace.json [--timeout S] -- TARGET ...

where TARGET is ``script.py args``, ``-m module args`` or ``--call module:function args``.
It runs the program, so it must only ever be pointed at code you trust or at a sandbox.

For each call into a file under ROOT it records the file, the function's qualified name and
first line, who called it, when it started and how long it took, a short text of its
arguments and of what it returned or raised. Calls still running when the program is
stopped (a timeout or Ctrl-C) are kept and marked open: that is where a program hangs.
"""

from __future__ import annotations

import argparse
import json
import os
import reprlib
import runpy
import signal
import sys
import threading
import time
from types import CodeType, FrameType
from typing import Any

MAX_CALLS = 20000
_SELF = os.path.realpath(__file__)
TEXT = 160

_repr = reprlib.Repr()
_repr.maxstring = 80
_repr.maxother = 80
_repr.maxlist = _repr.maxtuple = _repr.maxdict = _repr.maxset = 6
_repr.maxlevel = 2


def short(value: Any) -> str:
    """A short, safe text for a value: a repr that fails or runs long is cut, never raised."""
    try:
        text = _repr.repr(value)
    except Exception as exc:  # noqa: BLE001 - a broken __repr__ must not stop the program
        text = f"<{type(value).__name__}: repr failed ({type(exc).__name__})>"
    return text if len(text) <= TEXT else text[: TEXT - 1] + "…"


def arguments(frame: FrameType, code: CodeType) -> str:
    """The arguments a frame was called with, as `name=value, ...` (self and cls left out)."""
    n = code.co_argcount + code.co_kwonlyargcount
    flags = code.co_flags
    names = list(code.co_varnames[:n])
    if flags & 0x04:  # *args
        names.append(code.co_varnames[n])
        n += 1
    if flags & 0x08:  # **kwargs
        names.append(code.co_varnames[n])
    loc = frame.f_locals
    parts = [f"{a}={short(loc[a])}" for a in names if a in loc and a not in ("self", "cls")]
    text = ", ".join(parts)
    return text if len(text) <= 2 * TEXT else text[: 2 * TEXT - 1] + "…"


class Recorder:
    def __init__(self, root: str) -> None:
        self.root = os.path.realpath(root) + os.sep
        self.calls: list[dict[str, Any]] = []
        self.stacks: dict[int, list[int]] = {}
        self.dropped = 0
        self.t0 = time.perf_counter_ns()
        self.mine: dict[CodeType, str | None] = {}
        self.lock = threading.Lock()
        self.tool = None
        self.ended: list[int] = []  # finished calls, in order, for the live stream

    def rel(self, code: CodeType) -> str | None:
        """The code's file relative to ROOT, or None when it is not the repo's own code."""
        if code not in self.mine:
            name = code.co_filename or ""
            # frozen and generated code has names like "<frozen ...>", not real paths
            path = os.path.realpath(name) if os.path.isabs(name) else ""
            # generator expressions, comprehensions and lambdas are part of the function
            # around them, so they are not calls of their own here
            hidden = code.co_name.startswith("<") and code.co_name != "<module>"
            inside = (
                not hidden
                and path.startswith(self.root)
                and os.sep + "site-packages" + os.sep not in path
                and path != _SELF
            )
            self.mine[code] = path[len(self.root) :].replace(os.sep, "/") if inside else None
        return self.mine[code]

    # ---- sys.monitoring callbacks --------------------------------------------------------------
    def start(self, code: CodeType, _offset: int) -> Any:
        rel = self.rel(code)
        if rel is None:
            return sys.monitoring.DISABLE
        stack = self.stacks.setdefault(threading.get_ident(), [])
        if len(self.calls) >= MAX_CALLS:
            self.dropped += 1
            stack.append(-1)
            return None
        frame = sys._getframe(1)
        with self.lock:
            idx = len(self.calls)
            self.calls.append(
                {
                    "file": rel,
                    "name": code.co_qualname,
                    "line": code.co_firstlineno,
                    "parent": stack[-1] if stack and stack[-1] >= 0 else None,
                    "thread": threading.get_ident(),
                    "t": (time.perf_counter_ns() - self.t0) // 1000,
                    "dt": None,
                    "args": arguments(frame, code),
                }
            )
        stack.append(idx)
        return None

    def _end(self, key: str, value: str) -> None:
        stack = self.stacks.get(threading.get_ident())
        if not stack:
            return
        idx = stack.pop()
        if idx < 0:
            return
        call = self.calls[idx]
        call["dt"] = (time.perf_counter_ns() - self.t0) // 1000 - call["t"]
        call[key] = value
        self.ended.append(idx)

    def returned(self, code: CodeType, _offset: int, value: Any) -> Any:
        if self.rel(code) is None:
            return sys.monitoring.DISABLE
        self._end("result", short(value))
        return None

    def yielded(self, code: CodeType, _offset: int, value: Any) -> Any:
        if self.rel(code) is None:
            return sys.monitoring.DISABLE
        self._end("yielded", short(value))
        return None

    def unwound(self, code: CodeType, _offset: int, exc: BaseException) -> None:
        if self.rel(code) is None:
            return
        if isinstance(exc, GeneratorExit):  # a generator closed before it was used up
            self._end("result", "(closed early)")
            return
        if isinstance(exc, SystemExit) and exc.code in (None, 0):  # a clean exit
            self._end("result", "(exited)")
            return
        self._end("error", f"{type(exc).__name__}: {exc}"[:TEXT])

    # ---- on and off ------------------------------------------------------------------------------
    def on(self) -> None:
        m = sys.monitoring
        for tool in (m.PROFILER_ID, m.OPTIMIZER_ID, 3, 4):
            if m.get_tool(tool) is None:
                self.tool = tool
                break
        if self.tool is None:
            raise SystemExit("understanding: no free sys.monitoring slot to record with")
        m.use_tool_id(self.tool, "understanding")
        ev = m.events
        m.register_callback(self.tool, ev.PY_START, self.start)
        m.register_callback(self.tool, ev.PY_RESUME, self.start)
        m.register_callback(self.tool, ev.PY_RETURN, self.returned)
        m.register_callback(self.tool, ev.PY_YIELD, self.yielded)
        m.register_callback(self.tool, ev.PY_UNWIND, self.unwound)
        m.set_events(
            self.tool, ev.PY_START | ev.PY_RESUME | ev.PY_RETURN | ev.PY_YIELD | ev.PY_UNWIND
        )

    def off(self) -> None:
        if self.tool is not None:
            sys.monitoring.set_events(self.tool, 0)
            sys.monitoring.free_tool_id(self.tool)
            self.tool = None

    def result(self, command: list[str], outcome: str) -> dict[str, Any]:
        now = (time.perf_counter_ns() - self.t0) // 1000
        for call in self.calls:
            if call["dt"] is None:
                call["dt"] = now - call["t"]
                call["open"] = True
        return {
            "command": command,
            "outcome": outcome,
            "duration_us": now,
            "dropped": self.dropped,
            "calls": self.calls,
        }


class Live:
    """Streams calls as they start and end to a JSON-lines file, a few times a second, so a
    viewer can follow the run while it happens (the sky monitor)."""

    def __init__(self, rec: Recorder, path: str, every: float = 0.15) -> None:
        self.rec, self.path, self.every = rec, path, every
        self.sent_calls = self.sent_ends = 0
        self.done = threading.Event()
        self.fh = open(path, "a", encoding="utf-8")  # noqa: SIM115 - closed in stop()
        self.thread = threading.Thread(target=self._loop, daemon=True)

    def start(self) -> None:
        self.thread.start()

    def _loop(self) -> None:
        while not self.done.wait(self.every):
            self.flush()

    def flush(self) -> None:
        rec = self.rec
        with rec.lock:
            new = rec.calls[self.sent_calls :]
            ends = rec.ended[self.sent_ends :]
            self.sent_calls += len(new)
            self.sent_ends += len(ends)
        start = self.sent_calls - len(new)
        lines = []
        for i, c in enumerate(new, start):
            lines.append(
                {"c": i, "file": c["file"], "name": c["name"], "line": c["line"]}
                | {"parent": c["parent"], "t": c["t"], "args": c["args"]}
            )
        for i in ends:
            c = rec.calls[i]
            item: dict[str, Any] = {"e": i, "dt": c["dt"]}
            if "error" in c:
                item["error"] = c["error"]
            lines.append(item)
        if lines:
            self.fh.write("".join(json.dumps(x) + "\n" for x in lines))
            self.fh.flush()

    def stop(self, outcome: str) -> None:
        if self.done.is_set():
            return
        self.done.set()
        self.flush()
        self.fh.write(json.dumps({"outcome": outcome}) + "\n")
        self.fh.close()


def main(argv: list[str] | None = None) -> None:
    argv = sys.argv[1:] if argv is None else argv
    if "--" not in argv:
        raise SystemExit("usage: recorder --root DIR --out FILE [--timeout S] -- TARGET ...")
    cut = argv.index("--")
    p = argparse.ArgumentParser(prog="understanding.recorder")
    p.add_argument("--root", required=True)
    p.add_argument("--out", required=True)
    p.add_argument("--timeout", type=float, default=0)
    p.add_argument("--live", help="also stream calls to this JSON-lines file as they happen")
    opts = p.parse_args(argv[:cut])
    target = argv[cut + 1 :]
    if not target:
        raise SystemExit("recorder: nothing to run")

    root = os.path.realpath(opts.root)
    for extra in (os.path.join(root, "src"), root):
        if os.path.isdir(extra) and extra not in sys.path:
            sys.path.insert(0, extra)
    rec = Recorder(root)
    live = Live(rec, opts.live) if opts.live else None
    written = threading.Event()

    def write(outcome: str) -> None:
        if written.is_set():
            return
        written.set()
        rec.off()
        if live:
            live.stop(outcome)
        with open(opts.out, "w", encoding="utf-8") as fh:
            json.dump(rec.result(target, outcome), fh)

    def stop(outcome: str) -> None:
        write(outcome)
        sys.stdout.flush()
        sys.stderr.flush()
        os._exit(124 if outcome == "timeout" else 130)

    if opts.timeout > 0:
        timer = threading.Timer(opts.timeout, stop, args=("timeout",))
        timer.daemon = True
        timer.start()
    signal.signal(signal.SIGINT, lambda *_: stop("stopped"))
    if hasattr(signal, "SIGTERM"):
        signal.signal(signal.SIGTERM, lambda *_: stop("stopped"))

    outcome = "finished"
    if live:
        live.start()
    rec.on()
    try:
        if target[0] == "-m":
            sys.argv = [target[1], *target[2:]]
            runpy.run_module(target[1], run_name="__main__", alter_sys=True)
        elif target[0] == "--call":
            mod, _, fn = target[1].partition(":")
            sys.argv = [target[1], *target[2:]]
            obj: Any = __import__(mod, fromlist=["_"])
            for part in fn.split("."):
                obj = getattr(obj, part)
            obj()
        else:
            sys.argv = list(target)
            runpy.run_path(os.path.abspath(target[0]), run_name="__main__")
    except SystemExit as exc:
        code = exc.code
        outcome = "finished" if code in (None, 0) else f"exited with {code}"
    except BaseException as exc:  # noqa: BLE001 - recorded, then shown like Python would
        outcome = f"failed: {type(exc).__name__}: {exc}"[:TEXT]
        write(outcome)
        raise
    finally:
        write(outcome)


if __name__ == "__main__":
    main()
