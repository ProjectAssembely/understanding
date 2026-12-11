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
