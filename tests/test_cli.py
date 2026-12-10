import pytest

from understanding import __version__
from understanding.cli import main


def test_version(capsys):
    with pytest.raises(SystemExit) as exc:
        main(["--version"])
    assert exc.value.code == 0
    assert __version__ in capsys.readouterr().out


def test_unimplemented_command_exits_nonzero(capsys):
    assert main(["analyze", "octocat/hello-world"]) == 2
    assert "not implemented" in capsys.readouterr().err
