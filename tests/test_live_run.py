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
    h.start_run(choice)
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
        h.start_run(choice)
    except Exception as e:  # noqa: BLE001
        assert "sandbox" in str(e)
    else:
        raise AssertionError("ran without a sandbox")


def test_sandbox_command_is_interactive_and_streams() -> None:
    cmd = watch.sandbox_command(
        "docker", "img", Path("/r"), Path("/o"), ["-m", "x"], 5, "n", live=True
    )
    assert "-i" in cmd and "--live" in cmd and "none" in cmd and "--read-only" in cmd
