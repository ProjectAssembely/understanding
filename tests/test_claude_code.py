"""The claude-code provider, run against a stand-in `claude` that records what it was given."""

import json
import sys
from pathlib import Path

import pytest
from test_explain import FIXTURE

from understanding import explain as ex
from understanding.analyze import analyze, snapshot_from_dir
from understanding.serve import Helper

SCHEMA = ex.SCHEMAS["function"]


def fake_claude(tmp_path: Path, reply: dict | str, code: int = 0) -> Path:
    """A stand-in for `claude` that saves its argv, stdin, cwd and env, then prints `reply`."""
    log = tmp_path / "call.json"
    out = reply if isinstance(reply, str) else json.dumps(reply)
    exe = tmp_path / "claude"
    exe.write_text(
        f"#!{sys.executable}\n"
        "import json, os, sys\n"
        "a = sys.argv[1:]\n"
        "f = a[a.index('--system-prompt-file') + 1] if '--system-prompt-file' in a else None\n"
        "system = open(f, encoding='utf-8').read() if f else None\n"
        f"json.dump({{'argv': a, 'stdin': sys.stdin.read(), 'cwd': os.getcwd(),"
        f" 'system': system, 'env': dict(os.environ)}}, open({str(log)!r}, 'w'))\n"
        f"sys.stdout.write({out!r})\n"
        f"sys.exit({code})\n"
    )
    exe.chmod(0o755)
    return exe


def answer() -> dict:
    return {k: ([k] if v["type"] == "array" else k) for k, v in SCHEMA["properties"].items()}


def calls(tmp_path: Path) -> dict:
    return json.loads((tmp_path / "call.json").read_text())


@pytest.mark.skipif(sys.platform == "win32", reason="the stand-in is a shebang script")
def test_runs_headless_with_no_tools_and_the_users_own_sign_in(tmp_path, monkeypatch):
    monkeypatch.setenv("ANTHROPIC_API_KEY", "sk-ant-should-not-be-passed")
    reply = {
        "type": "result",
        "is_error": False,
        "result": "",
        "structured_output": answer(),
        "modelUsage": {"claude-opus-5-5": {}},
    }
    p = ex.ClaudeCodeProvider("opus", exe=str(fake_claude(tmp_path, reply)))
    out = p.complete("SYSTEM", "OUTLINE", "EXPLAIN THIS", SCHEMA, "function")
    assert out["purpose"] == "purpose"
    assert out["model"] == "claude-opus-5-5 (Claude Code)"
    c = calls(tmp_path)
    argv = c["argv"]
    assert argv[0] == "-p"
    assert argv[argv.index("--tools") + 1] == ""
    assert "--strict-mcp-config" in argv and "--no-session-persistence" in argv
    assert json.loads(argv[argv.index("--json-schema") + 1]) == SCHEMA
    assert argv[argv.index("--model") + 1] == "opus"
    # the system prompt and the outline stay the same from request to request, so Claude Code
    # caches them; only the request itself goes on stdin
    assert c["system"] == "SYSTEM\n\nOUTLINE"
    assert c["stdin"] == "EXPLAIN THIS"
    # thinking kept as short as with an API key
    assert argv[argv.index("--effort") + 1] == "low"
    # an empty folder, no CLAUDE.md at all, no extra calls, and the plan login, not an API key
    assert Path(c["cwd"]).name.startswith("understanding-cc-")
    assert c["env"]["CLAUDE_CODE_DISABLE_CLAUDE_MDS"] == "1"
    assert c["env"]["CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC"] == "1"
    assert "ANTHROPIC_API_KEY" not in c["env"]
    with pytest.raises(ex.ExplainError, match="missing"):  # the stand-in's answer is short
        p.complete("SYSTEM", "OUTLINE", "THE WHOLE REPO", ex.SCHEMAS["system"], "system")
    argv = calls(tmp_path)["argv"]
    assert argv[argv.index("--effort") + 1] == "medium"


@pytest.mark.skipif(sys.platform == "win32", reason="the stand-in is a shebang script")
def test_falls_back_to_the_text_answer_and_checks_it(tmp_path):
    text = "```json\n" + json.dumps(answer()) + "\n```"
    reply = {"is_error": False, "result": text}
    p = ex.ClaudeCodeProvider(exe=str(fake_claude(tmp_path, reply)))
    assert p.complete("S", "C", "P", SCHEMA, "function")["summary"] == "summary"
    assert "--model" not in calls(tmp_path)["argv"]  # the user's own default model

    reply = {"is_error": False, "result": json.dumps({"summary": "only this"})}
    p = ex.ClaudeCodeProvider(exe=str(fake_claude(tmp_path, reply)))
    with pytest.raises(ex.ExplainError, match="missing"):
        p.complete("S", "C", "P", SCHEMA, "function")


@pytest.mark.skipif(sys.platform == "win32", reason="the stand-in is a shebang script")
@pytest.mark.parametrize(
    ("message", "stop", "says"),
    [
        ("Invalid API key · Please run /login", True, "not signed in"),
        ("Claude usage limit reached. Your limit will reset at 5pm", True, "usage limit"),
        ("Overloaded", False, "Overloaded"),
    ],
)
def test_errors_say_what_to_do(tmp_path, message, stop, says):
    reply = {"is_error": True, "result": message}
    p = ex.ClaudeCodeProvider(exe=str(fake_claude(tmp_path, reply, code=1)))
    with pytest.raises(ex.ExplainError, match=says) as e:
        p.complete("S", "C", "P", SCHEMA, "function")
    assert isinstance(e.value, ex.StopExplaining) is stop


@pytest.mark.skipif(sys.platform == "win32", reason="the stand-in is a shebang script")
def test_old_claude_code_is_told_to_update(tmp_path):
    exe = tmp_path / "claude"
    exe.write_text(
        f"#!{sys.executable}\nimport sys\n"
        "sys.stderr.write(\"error: unknown option '--json-schema'\")\nsys.exit(1)\n"
    )
    exe.chmod(0o755)
    with pytest.raises(ex.StopExplaining, match="claude update"):
        ex.ClaudeCodeProvider(exe=str(exe)).complete("S", "C", "P", SCHEMA, "function")


def test_missing_claude_code_stops_with_install_steps(monkeypatch):
    monkeypatch.setattr(ex.shutil, "which", lambda name: None)
    with pytest.raises(ex.StopExplaining, match="Install it"):
        ex.ClaudeCodeProvider()


@pytest.mark.skipif(sys.platform == "win32", reason="the stand-in is a shebang script")
def test_helper_is_connected_and_wants_no_key(tmp_path, monkeypatch):
    exe = fake_claude(tmp_path, {"is_error": False, "structured_output": answer()})
    monkeypatch.setattr(ex.shutil, "which", lambda name: str(exe))
    data = analyze(snapshot_from_dir(FIXTURE)).to_dict()
    path = tmp_path / "analysis.json"
    path.write_text(json.dumps(data))
    h = Helper(data, path, provider="claude-code")
    st = h.status()
    assert (st["connected"], st["provider"], st["model"]) == (
        True,
        "claude-code",
        "haiku, sonnet for wider views",
    )
    with pytest.raises(ex.ExplainError, match="needs no key"):
        h.set_key("sk-ant-abc")
    res = h.explain({"what": "node", "id": "todo.cli:main"})
    assert res["result"]["model"] == "haiku (Claude Code)"
