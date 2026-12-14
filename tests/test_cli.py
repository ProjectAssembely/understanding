import json
from pathlib import Path

import pytest

from understanding import __version__
from understanding.cli import main


def test_version(capsys):
    with pytest.raises(SystemExit) as exc:
        main(["--version"])
    assert exc.value.code == 0
    assert __version__ in capsys.readouterr().out


def test_analyze_local_folder(tmp_path, capsys):
    out = tmp_path / "analysis.json"
    fixture = Path(__file__).parent / "fixtures" / "todo_cli"
    assert main(["analyze", "--local", str(fixture), "-o", str(out)]) == 0
    data = json.loads(out.read_text())
    assert data["schema_version"] == "0"
    assert any(n["id"] == "todo.cli:main" for n in data["nodes"])
    assert "exact" in capsys.readouterr().out


def test_analysis_carries_source_text_for_the_viewer(tmp_path):
    out = tmp_path / "analysis.json"
    fixture = Path(__file__).parent / "fixtures" / "todo_cli"
    assert main(["analyze", "--local", str(fixture), "-o", str(out)]) == 0
    data = json.loads(out.read_text())
    main_fn = next(n for n in data["nodes"] if n["id"] == "todo.cli:main")
    lines = data["sources"][main_fn["path"]].splitlines()
    assert lines[main_fn["line_start"] - 1].lstrip().startswith("def main")


def test_max_files_caps_the_read_and_says_how_to_read_more(tmp_path, capsys):
    for i in range(5):
        (tmp_path / f"m{i}.py").write_text(f"def f{i}():\n    return {i}\n")
    out = tmp_path / "a.json"
    assert main(["analyze", "--local", str(tmp_path), "-o", str(out), "--max-files", "3"]) == 0
    printed = capsys.readouterr().out
    assert "stopped at 3 files: 2 more were not read" in printed
    assert "--max-files" in printed


def test_unnamed_calls_are_split_between_code_and_tests():
    from understanding.cli import _in_tests

    assert _in_tests("tests/test_x.py")
    assert _in_tests("pkg/test_x.py")
    assert _in_tests("src/a.test.ts")
    assert _in_tests("src/__tests__/a.js")
    assert not _in_tests("src/contest.py")
    assert not _in_tests("src/testing_tools.py")
