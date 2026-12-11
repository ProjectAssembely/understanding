"""Watch a call: the recorder runs a small trusted program and the calls land on its nodes."""

from pathlib import Path

from understanding import watch
from understanding.analyze import analyze, snapshot_from_dir

WORK = """import time


def slow(n):
    time.sleep(0.02)
    return n * 2


class Store:
    def __init__(self):
        self.items = []

    def add(self, x):
        self.items.append(slow(x))
        return len(self.items)


def risky(x):
    if x > 2:
        raise ValueError("too big")
    return x


def main():
    s = Store()
    for i in range(2):
        s.add(i)
    try:
        risky(5)
    except ValueError:
        pass
"""


def _repo(tmp_path: Path) -> Path:
    (tmp_path / "pkg").mkdir()
    (tmp_path / "pkg" / "__init__.py").write_text("")
    (tmp_path / "pkg" / "work.py").write_text(WORK)
    (tmp_path / "run.py").write_text(
        "from pkg.work import main\n\nif __name__ == '__main__':\n    main()\n"
    )
    return tmp_path


def test_record_names_calls_and_keeps_order(tmp_path: Path) -> None:
    repo = _repo(tmp_path)
    data = analyze(snapshot_from_dir(repo)).to_dict()
    trace = watch.attach(data, watch.run(repo, ["run.py"], timeout=30))
    assert trace["outcome"] == "finished"
    names = [c["node"] for c in trace["calls"]]
    assert names[0] == "run"
    order = [n for n in names if n and ":" in n]
    assert order == [
        "pkg.work:Store",  # the class body runs when the module loads
        "pkg.work:main",
        "pkg.work:Store.__init__",
        "pkg.work:Store.add",
        "pkg.work:slow",
        "pkg.work:Store.add",
        "pkg.work:slow",
        "pkg.work:risky",
    ]
    calls = trace["calls"]
    add = next(c for c in calls if c["node"] == "pkg.work:Store.add")
    assert add["args"] == "x=0" and add["result"] == "1"
    assert calls[add["parent"]]["node"] == "pkg.work:main"
    assert add["dt"] >= 20000  # it waited for slow()
    risky = next(c for c in calls if c["node"] == "pkg.work:risky")
    assert risky["error"] == "ValueError: too big"
    assert trace["unnamed"] == 0


def test_timeout_keeps_open_calls(tmp_path: Path) -> None:
    repo = _repo(tmp_path)
    (repo / "hang.py").write_text(
        "import time\n\ndef wait():\n    while True:\n        time.sleep(0.05)\n\nwait()\n"
    )
    data = analyze(snapshot_from_dir(repo)).to_dict()
    trace = watch.attach(data, watch.run(repo, ["hang.py"], timeout=1))
    assert trace["outcome"] == "timeout"
    still = [c["node"] for c in trace["calls"] if c.get("open")]
    assert "hang:wait" in still


def test_entry_targets() -> None:
    data = {
        "nodes": [{"id": "app.cli:main", "language": "python"}, {"id": "tool.__main__"}],
        "entry_points": [
            {"node": "app.cli:main", "kind": "cli", "detail": "command"},
            {"node": "tool.__main__", "kind": "main", "detail": "runs as a script"},
            {"node": "app.web:index", "kind": "http", "detail": "GET /"},
        ],
    }
    assert watch.entry_target(data, "1") == ["--call", "app.cli:main"]
    assert watch.entry_target(data, "tool.__main__") == ["-m", "tool"]
    try:
        watch.entry_target(data, "3")
    except ValueError as e:
        assert "server" in str(e)
    else:
        raise AssertionError("a web route cannot be run on its own")


def test_sandbox_command_locks_the_container_down(tmp_path: Path) -> None:
    cmd = watch.sandbox_command(
        "docker", "python:3.12-slim", tmp_path, tmp_path / "out", ["run.py"], 0, "rec-1"
    )
    flags = " ".join(cmd)
    for must in (
        "--network none",
        "--read-only",
        "--cap-drop ALL",
        "--security-opt no-new-privileges",
        "--user 65534:65534",
        f"{tmp_path}:/repo:ro",
        "--pids-limit 256",
    ):
        assert must in flags
    # it always stops on its own, even without --timeout
    assert cmd[cmd.index("--timeout") + 1] == str(watch.SANDBOX_TIMEOUT)
    assert cmd[-2:] == ["--", "run.py"]
