"""The sky monitor's engine: a small trusted program runs, its calls and output stream back
live, and what is typed reaches its input. Untrusted code only ever runs in a sandbox."""

import time
from pathlib import Path

from understanding import watch
from understanding.analyze import analyze, snapshot_from_dir
from understanding.serve import Helper

PROGRAM = """\
import sys


def greet(name):
    return "hello " + name


def main():
    print("ready", flush=True)
    for line in sys.stdin:
        line = line.strip()
        if line == "quit":
            break
        print(greet(line), flush=True)


if __name__ == "__main__":
    main()
"""


def wait_for(cond, seconds=15):
    end = time.time() + seconds
    while time.time() < end:
        if cond():
            return True
        time.sleep(0.1)
    return False


def test_a_trusted_run_streams_calls_and_takes_input(tmp_path: Path) -> None:
    repo = tmp_path / "chat"
    (repo / "chat").mkdir(parents=True)
    (repo / "chat" / "__init__.py").write_text("")
    (repo / "chat" / "__main__.py").write_text(PROGRAM)
    data = analyze(snapshot_from_dir(repo)).to_dict()
    h = Helper(data, tmp_path / "a.json", repo_root=repo, trust_runs=True)
    info = h.run_info()
    assert info["has_files"] and info["entries"], info
    choice = next(e["choice"] for e in info["entries"] if "__main__" in e["node"])
    h.start_run(choice, where="container")
    assert wait_for(lambda: "ready" in h.run_events(0, 0, 0)["output"])
    h.run_input("ada")
    assert wait_for(lambda: "hello ada" in h.run_events(0, 0, 0)["output"])
    h.run_input("quit")
    assert wait_for(lambda: not h.run_events(0, 0, 0)["running"])
    ev = h.run_events(0, 0, 0)
    names = {c["name"]: c["node"] for c in ev["calls"]}
    assert names.get("greet", "").endswith(":greet")  # named on the map
    assert ev["ends"] and ev["outcome"] == "finished"


def test_untrusted_runs_need_the_sandbox(tmp_path: Path, monkeypatch) -> None:
    monkeypatch.setattr(watch, "sandbox_engine", lambda: None)
    repo = tmp_path / "r"
    (repo / "r").mkdir(parents=True)
    (repo / "r" / "__main__.py").write_text("print('x')\n")
    data = analyze(snapshot_from_dir(repo)).to_dict()
    h = Helper(data, tmp_path / "a.json", repo_root=repo)
    choice = h.run_info()["entries"][0]["choice"]
    try:
        h.start_run(choice, where="container")
    except Exception as e:  # noqa: BLE001
        assert "sandbox" in str(e)
    else:
        raise AssertionError("ran without a sandbox")


def test_sandbox_command_is_interactive_and_streams() -> None:
    cmd = watch.sandbox_command(
        "docker", "img", Path("/r"), Path("/o"), ["-m", "x"], 5, "n", live=True
    )
    assert "-i" in cmd and "--live" in cmd and "none" in cmd and "--read-only" in cmd


def _chat(tmp_path: Path) -> tuple[Path, dict]:
    repo = tmp_path / "chat"
    (repo / "chat").mkdir(parents=True)
    (repo / "chat" / "__init__.py").write_text("")
    (repo / "chat" / "__main__.py").write_text(PROGRAM)
    (repo / "requirements.txt").write_text("humanize\n")
    (repo / "requirements-dev.txt").write_text("pytest\n")
    (repo / ".git").mkdir()
    (repo / ".git" / "config").write_text("secret")
    (repo / "logo.png").write_bytes(b"\x89PNG\x00\xff")
    return repo, analyze(snapshot_from_dir(repo)).to_dict()


def test_browser_runs_get_the_files_and_report_back(tmp_path: Path) -> None:
    repo, data = _chat(tmp_path)
    h = Helper(data, tmp_path / "a.json", repo_root=repo)
    info = h.run_info()
    assert info["browser"] and info["pyodide"].startswith("https://cdn.jsdelivr.net/pyodide/")
    choice = next(e["choice"] for e in info["entries"] if "__main__" in e["node"])
    started = h.start_run(choice)  # the browser is the default: no Podman or Docker needed
    assert started["browser"] and started["command"] == ["-m", "chat"]
    got = h.run_files()
    assert set(got["files"]) == {
        "chat/__init__.py",
        "chat/__main__.py",
        "requirements.txt",
        "requirements-dev.txt",
    }  # no .git, no binaries
    assert got["skipped"] == 1 and got["deps"] == ["humanize"]  # run-time packages only
    assert "class Recorder" in got["recorder"] and got["target"] == ["-m", "chat"]
    # the worker reports output and calls; the helper names them on the map
    h.run_push(
        [
            {"o": "ready"},
            {
                "c": 0,
                "file": "chat/__main__.py",
                "name": "greet",
                "line": 4,
                "parent": None,
                "t": 5,
                "args": "name='ada'",
            },
            {"e": 0, "dt": 3},
        ]
    )
    ev = h.run_events(0, 0, 0)
    assert ev["output"] == ["ready"] and ev["calls"][0]["node"].endswith(":greet")
    assert ev["ends"] == [{"e": 0, "dt": 3}] and ev["running"]
    # what the reader types waits for the program to ask
    h.run_input("ada")
    assert h.run_stdin() == {"line": "ada", "eof": False}
    h.run_push([{"outcome": "finished"}])
    assert h.run_stdin() == {"line": None, "eof": True}
    assert not h.run_events(0, 0, 0)["running"]


def test_browser_run_input_wait_ends_when_stopped(tmp_path: Path) -> None:
    from understanding.live_run import BrowserRun

    run = BrowserRun({"nodes": []}, ["-m", "x"])
    assert run.wait_input(0.05) == {"line": None, "eof": False}  # nothing typed yet
    run.stop()
    assert run.wait_input(5) == {"line": None, "eof": True}
    run.push([{"o": "late"}])  # nothing more is taken once it is over
    assert run.events()["output"] == []


def test_javascript_runs_in_the_browser_with_marked_files(tmp_path: Path) -> None:
    fixture = Path(__file__).parent / "fixtures" / "js_run"
    data = analyze(snapshot_from_dir(fixture)).to_dict()
    h = Helper(data, tmp_path / "a.json", repo_root=fixture)
    choice = next(e["choice"] for e in h.run_info()["entries"] if e["node"] == "ts.src.cli")
    started = h.start_run(choice, "3 4")  # JavaScript runs in the browser too now
    assert started["browser"] and started["command"] == ["--node", "ts/src/cli.ts", "3", "4"]
    got = h.run_files()
    assert got["kind"] == "node" and got["worker"] == "/sandbox/node-worker.js"
    assert got["registry"] == "https://registry.npmjs.org"
    # the analysed files come marked for the recorder; the rest as they are
    assert "__understanding_rec" in got["files"]["ts/src/cli.ts"]
    assert "__understanding_rec" not in got["files"]["package.json"]
    assert got["esm"]["esm/main.js"] is True and got["esm"]["lib/tally.js"] is False
    assert "makeRecorder" in got["runtime"]
    # the repo itself is untouched
    assert "__understanding_rec" not in (fixture / "ts" / "src" / "cli.ts").read_text()
