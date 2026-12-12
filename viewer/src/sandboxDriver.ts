// The Python that runs a program in the browser sandbox under the recorder, and streams its
// calls out through _emit (see sandbox.worker.ts). TARGET is the recorder's target:
// ["-m", module, ...], ["--call", "module:function", ...] or [script, ...].
export const DRIVER = String.raw`
import json, os, runpy, sys, time

sys.path.insert(0, "/understanding")
import understanding_recorder as R

rec = R.Recorder("/repo")
sent = [0, 0]
last = [time.monotonic()]


def flush():
    new = rec.calls[sent[0]:]
    ends = rec.ended[sent[1]:]
    first = sent[0]
    sent[0] += len(new)
    sent[1] += len(ends)
    items = [
        {"c": i, "file": c["file"], "name": c["name"], "line": c["line"],
         "parent": c["parent"], "t": c["t"], "args": c["args"]}
        for i, c in enumerate(new, first)
    ]
    for i in ends:
        c = rec.calls[i]
        item = {"e": i, "dt": c["dt"]}
        if "error" in c:
            item["error"] = c["error"]
        items.append(item)
    _emit(json.dumps(items))


_start = rec.start


def start(code, offset):
    out = _start(code, offset)
    now = time.monotonic()
    if now - last[0] > 0.15:
        last[0] = now
        flush()
    return out


rec.start = start


class Input:
    """sys.stdin that sends what happened so far before the program waits for the reader."""

    def __init__(self, inner):
        self.inner = inner

    def readline(self, *a):
        flush()
        return self.inner.readline(*a)

    def read(self, *a):
        flush()
        return self.inner.read(*a)

    def __iter__(self):
        return self

    def __next__(self):
        line = self.readline()
        if not line:
            raise StopIteration
        return line

    def __getattr__(self, name):
        return getattr(self.inner, name)


sys.stdin = Input(sys.stdin)
os.chdir("/repo")
for extra in ("/repo/src", "/repo"):
    if os.path.isdir(extra) and extra not in sys.path:
        sys.path.insert(0, extra)
target = list(TARGET)
outcome = "finished"
rec.on()
try:
    if target[0] == "-m":
        sys.argv = [target[1], *target[2:]]
        runpy.run_module(target[1], run_name="__main__", alter_sys=True)
    elif target[0] == "--call":
        mod, _, fn = target[1].partition(":")
        sys.argv = [target[1], *target[2:]]
        obj = __import__(mod, fromlist=["_"])
        for part in fn.split("."):
            obj = getattr(obj, part)
        obj()
    else:
        sys.argv = list(target)
        runpy.run_path(os.path.abspath(target[0]), run_name="__main__")
except SystemExit as exc:
    outcome = "finished" if exc.code in (None, 0) else f"exited with {exc.code}"
except BaseException as exc:
    import traceback
    traceback.print_exc()
    outcome = f"failed: {type(exc).__name__}: {exc}"[:160]
finally:
    rec.off()
    sys.stdout.flush()
    sys.stderr.flush()
    flush()
    _emit(json.dumps([{"outcome": outcome}]))
`;

// Every top-level module the repo's Python files import, as "import a\nimport b" for Pyodide's
// loadPackagesFromImports. FILES maps paths to text; files that don't parse are skipped.
export const FIND_IMPORTS = String.raw`
from pyodide.code import find_imports

found = set()
for path, text in FILES.items():
    if path.endswith(".py"):
        try:
            found.update(name.split(".")[0] for name in find_imports(text))
        except Exception:
            pass
"\n".join("import " + name for name in sorted(found))
`;
