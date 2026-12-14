"""Running JavaScript and TypeScript on the sky monitor: functions are marked without moving a
line, the marked copies still parse, and a trusted run reports each call into the repo's own
functions with who called it, across awaits, yields and `for await` loops."""

from __future__ import annotations

import json
import shutil
import subprocess
import time
from pathlib import Path

import pytest

pytest.importorskip("tree_sitter")

from understanding import watch  # noqa: E402
from understanding.analyze import analyze, snapshot_from_dir  # noqa: E402
from understanding.js_instrument import instrument, instrument_repo  # noqa: E402
from understanding.serve import Helper  # noqa: E402

FIXTURE = Path(__file__).parent / "fixtures" / "js_run"
NODE = shutil.which("node")


def _node_ok() -> bool:
    if not NODE:
        return False
    out = subprocess.run([NODE, "-p", "process.versions.node"], capture_output=True, text=True)
    major, minor, *_ = (int(x) for x in out.stdout.strip().split("."))
    return (major, minor) >= (22, 15)


needs_node = pytest.mark.skipif(not _node_ok(), reason="needs Node.js 22.15 or newer")


@pytest.fixture(scope="module")
def data() -> dict:
    return analyze(snapshot_from_dir(FIXTURE)).to_dict()


def _nodes(path: str, *names_lines: tuple[str, int]) -> list[dict]:
    mod = path.rsplit(".", 1)[0].replace("/", ".")
    return [
        {"id": f"{mod}:{n}", "name": n.rsplit(".", 1)[-1], "kind": "function", "line_start": ln}
        for n, ln in names_lines
    ]


def test_marks_keep_every_line_in_place() -> None:
    src = (
        '#!/usr/bin/env node\n"use strict";\n'
        "function a(x, y = 2, ...rest) {\n  'use strict';\n  return x + y;\n}\n"
        "const b = async (s) => await a(s);\n"
        "class C {\n  m() {}\n  *g() { yield 1; yield; yield* [2]; }\n}\n"
    )
    nodes = _nodes("m.js", ("a", 3), ("b", 7), ("C.m", 9), ("C.g", 10))
    done = instrument("m.js", src.encode(), nodes, "m")
    assert done is not None
    assert done.source.count("\n") == src.count("\n") + 1  # one line added at the very end
    lines = done.source.splitlines()
    assert lines[0] == "#!/usr/bin/env node"
    assert lines[1].startswith('"use strict";;var __U=')  # after the file's directive
    assert lines[3] == "  'use strict';;const __uk=__U.s(__F+1,[x,y,rest]);try{"  # after its own
    assert "return __U.r(__uk,x + y);" in lines[4]
    assert "__U.w(__uk,await __U.p(__uk, a(s)))" in lines[6]
    assert [f["name"] for f in done.functions] == ["<module>", "a", "b", "C.m", "C.g"]
    assert done.functions[1]["params"] == ["x", "y", "...rest"]


def test_only_functions_on_the_map_are_marked() -> None:
    src = "function named() { return [1].map((x) => x + 1); }\n"
    done = instrument("m.js", src.encode(), _nodes("m.js", ("named", 1)), "m")
    assert done is not None
    assert done.source.count("__U.s(") == 2  # the module and `named`, not the callback


def test_a_file_that_does_not_parse_runs_as_it_is() -> None:
    assert instrument("m.js", b"function (\n", [], "m") is None


@needs_node
def test_marked_copies_of_the_fixture_still_parse(tmp_path: Path, data: dict) -> None:
    manifest = instrument_repo(FIXTURE, data, tmp_path)
    assert set(manifest["files"]) >= {"bin/tally.js", "lib/tally.js", "esm/main.js"}
    for rel, info in manifest["files"].items():
        if rel.endswith((".js", ".cjs", ".mjs")):
            copy = tmp_path / ("check.mjs" if info["esm"] else "check.cjs")
            copy.write_text((tmp_path / rel).read_text())
            got = subprocess.run([NODE, "--check", str(copy)], capture_output=True, text=True)
            assert got.returncode == 0, (rel, got.stderr)


def test_javascript_entries_run_their_file(data: dict) -> None:
    eps = data["entry_points"]
    pick = {e["node"]: str(i) for i, e in enumerate(eps, 1)}
    assert watch.entry_target(data, pick["bin.tally"]) == ["--node", "bin/tally.js"]
    assert watch.entry_target(data, pick["ts.src.cli"]) == ["--node", "ts/src/cli.ts"]


def test_a_node_sandbox_uses_the_node_image_and_the_marked_copies(tmp_path: Path) -> None:
    cmd = watch.sandbox_command(
        "docker",
        watch.SANDBOX_IMAGE,
        Path("/r"),
        tmp_path,
        ["--node", "bin/x.js", "a"],
        30,
        "n",
        live=True,
        inst=Path("/i"),
        deps=Path("/d"),
    )
    assert watch.NODE_IMAGE in cmd and "--network" in cmd and "none" in cmd
    assert "/i:/inst:ro" in cmd and "/d:/deps:ro" in cmd and "/r:/repo:ro" in cmd
    tail = cmd[cmd.index(watch.NODE_IMAGE) + 1 :]
    assert tail[:2] == ["node", "/opt/understanding-lib/understanding/js_recorder/record.cjs"]
    assert tail[-3:] == ["--", "bin/x.js", "a"]


def _record(data: dict, target: list[str], stdin: str = "", tmp: Path | None = None) -> dict:
    """What `understanding record` does, with STDIN typed into the program."""
    import tempfile

    with tempfile.TemporaryDirectory() as t:
        inst = watch.prepare_node(data, FIXTURE, Path(t))
        out = Path(t) / "trace.json"
        cmd = watch.node_command(FIXTURE, target, out, inst, timeout=30)
        subprocess.run(cmd, cwd=FIXTURE, input=stdin, text=True, capture_output=True)
        raw = json.loads(out.read_text())
    return watch.attach(data, raw)


@needs_node
def test_a_commonjs_run_follows_awaits_and_for_await(data: dict) -> None:
    trace = _record(data, ["--node", "bin/tally.js", "2"], "the cat The dog\ncat cat!? no\n")
    calls = trace["calls"]
    by = [
        (c["node"], calls[c["parent"]]["node"] if c["parent"] is not None else None) for c in calls
    ]
    assert ("bin.tally:main", "bin.tally") in by
    assert ("parse:parseLine", "bin.tally:main") in by  # after a `for await` turn
    assert ("tally:Tally.add", "tally:Tally.addAll") in by
    assert ("bin.tally:pause", "bin.tally:main") in by
    failed = [c for c in calls if c.get("error")]
    assert failed and failed[0]["error"] == "Error: no shouting"
    assert trace["outcome"] == "failed: Error: no shouting"
    assert trace["unnamed"] == 0


@needs_node
def test_es_modules_and_typescript_run(data: dict) -> None:
    trace = _record(data, ["--node", "esm/main.js", "ada"])
    run = next(c for c in trace["calls"] if c["node"] == "esm.main:run")
    assert run["args"] == 'name="ada"' and run["result"] == '"hello ADA"'
    shout = next(c for c in trace["calls"] if c["node"] == "esm.greet:shout")
    assert trace["calls"][trace["calls"][shout["parent"]]["parent"]]["node"] == "esm.main:run"

    trace = _record(data, ["--node", "ts/src/cli.ts", "3", "5", "4"])
    nodes = [c["node"] for c in trace["calls"]]
    assert "ts.src.stats:Stats.max" in nodes and "ts.src.stats:mean" in nodes
    main = next(c for c in trace["calls"] if c["node"] == "ts.src.main:main")
    assert main["result"] == "5" and trace["outcome"] == "finished"


def _wait(cond, seconds: float = 20) -> bool:
    end = time.time() + seconds
    while time.time() < end:
        if cond():
            return True
        time.sleep(0.1)
    return False


@needs_node
def test_the_monitor_runs_a_trusted_javascript_program_live(tmp_path: Path, data: dict) -> None:
    h = Helper(data, tmp_path / "a.json", repo_root=FIXTURE, trust_runs=True)
    choice = next(e["choice"] for e in h.run_info()["entries"] if e["node"] == "bin.tally")
    with pytest.raises(Exception, match="browser"):
        h.start_run(choice, where="browser")
    h.start_run(choice, args="1", where="container")
    _wait(lambda: h.run.proc is not None)
    h.run_input("apple pear apple")
    assert _wait(
        lambda: any(c["node"] == "tally:Tally.add" for c in h.run_events(0, 0, 0)["calls"])
    )
    h.run_input("quit")
    assert _wait(lambda: not h.run_events(0, 0, 0)["running"])
    ev = h.run_events(0, 0, 0)
    assert "apple 2" in ev["output"] and "2 words" in ev["output"]
    assert ev["outcome"] == "finished"
    assert len(ev["ends"]) == len(ev["calls"])


@needs_node
def test_packages_installed_outside_the_repo_are_found(tmp_path: Path) -> None:
    repo = tmp_path / "app"
    (repo / "lib").mkdir(parents=True)
    (repo / "package.json").write_text('{"name": "app", "dependencies": {"tiny": "1"}}')
    (repo / "main.js").write_text(
        'const tiny = require("tiny");\n'
        "function main() { return tiny.twice(2); }\n"
        'if (require.main === module) { console.log(main()); import("./lib/e.mjs"); }\n'
    )
    (repo / "lib" / "e.mjs").write_text('import { twice } from "tiny";\nconsole.log(twice(5));\n')
    deps = tmp_path / "deps" / "node_modules" / "tiny"
    deps.mkdir(parents=True)
    (deps / "package.json").write_text('{"name": "tiny", "main": "index.js"}')
    (deps / "index.js").write_text("exports.twice = (n) => n * 2;\n")
    assert watch.node_deps_needed(repo)
    data = analyze(snapshot_from_dir(repo)).to_dict()
    inst = watch.prepare_node(data, repo, tmp_path / "w")
    out = tmp_path / "trace.json"
    cmd = watch.node_command(repo, ["--node", "main.js"], out, inst, 30, deps=deps.parent)
    got = subprocess.run(cmd, cwd=repo, capture_output=True, text=True)
    assert got.stdout.split() == ["4", "10"], got.stderr
    trace = watch.attach(data, json.loads(out.read_text()))
    assert any(c["node"] == "main:main" and c["result"] == "4" for c in trace["calls"])
