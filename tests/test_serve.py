import json
import threading
import urllib.error
import urllib.request

import pytest
from test_explain import FIXTURE, FakeProvider

from understanding import explain as ex
from understanding.analyze import analyze, snapshot_from_dir
from understanding.serve import Helper, serve


class LineFake(FakeProvider):
    def complete(self, system, cached, prompt, schema, level):
        self.calls.append((system, cached, prompt, level))
        if schema is ex.LINE_SCHEMA:
            return {
                "overview": "o",
                "lines": [{"line": 1, "text": "outside"}, {"line": 99999, "text": "x"}],
            }
        return super().complete(system, cached, prompt, schema, level)


@pytest.fixture
def running(tmp_path, monkeypatch):
    monkeypatch.delenv("ANTHROPIC_API_KEY", raising=False)
    monkeypatch.delenv("ANTHROPIC_AUTH_TOKEN", raising=False)
    monkeypatch.setenv("XDG_CONFIG_HOME", str(tmp_path / "cfg"))
    data = analyze(snapshot_from_dir(FIXTURE)).to_dict()
    path = tmp_path / "analysis.json"
    path.write_text(json.dumps(data))
    fake = LineFake()
    keys = []
    helper = Helper(data, path, make_claude=lambda model, key: (keys.append(key), fake)[1])
    httpd = serve(helper, 0)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    base = f"http://127.0.0.1:{httpd.server_address[1]}"
    yield helper, base, fake, keys, path
    httpd.shutdown()


def call(base, path, body=None, token=None, host=None):
    headers = {}
    if token:
        headers["X-Understanding-Token"] = token
    if body is not None:
        headers["Content-Type"] = "application/json"
    if host:
        headers["Host"] = host
    req = urllib.request.Request(
        base + path, data=None if body is None else json.dumps(body).encode(), headers=headers
    )
    try:
        with urllib.request.urlopen(req, timeout=5) as r:
            return r.status, r.read()
    except urllib.error.HTTPError as e:
        return e.code, e.read()


def test_page_carries_token_and_may_only_reach_itself(running):
    helper, base, *_ = running
    code, html = call(base, "/")
    assert code == 200
    assert f'content="{helper.token}"'.encode() in html
    csp = html.decode().split('http-equiv="Content-Security-Policy" content="')[1].split('"')[0]
    rules = {p.split()[0]: p.split()[1:] for p in csp.split(";") if p.strip()}
    # itself, and for runs in the browser: Pyodide from its CDN and the repo's packages from PyPI
    assert rules["connect-src"][0] == "'self'"
    assert set(rules["connect-src"][1:]) == {
        "https://cdn.jsdelivr.net/pyodide/v0.29.5/full/",
        "https://pypi.org",
        "https://files.pythonhosted.org",
    }
    assert (
        "'wasm-unsafe-eval'" in rules["script-src"] and "'unsafe-eval'" not in rules["script-src"]
    )
    # only Spotify's player may be framed, for the radio
    assert rules["frame-src"] == ["https://open.spotify.com"]
    assert rules["default-src"] == ["'none'"]
    # workers: the Python one inline, the JavaScript one from the helper itself
    assert rules["worker-src"] == ["blob:", "'self'"]


def test_the_javascript_worker_has_its_own_strict_policy(running):
    _, base, *_ = running
    req = urllib.request.Request(base + "/sandbox/node-worker.js")
    with urllib.request.urlopen(req, timeout=5) as r:
        body = r.read()
        csp = r.headers["Content-Security-Policy"]
        assert r.headers["Content-Type"].startswith("text/javascript")
    assert b"start-node" in body
    rules = {p.split()[0]: p.split()[1:] for p in csp.split(";") if p.strip()}
    # it may compile the program's code and fetch packages, and load no script from anywhere
    assert rules == {
        "default-src": ["'none'"],
        "script-src": ["'unsafe-eval'"],
        "connect-src": ["'self'", "https://registry.npmjs.org"],
    }


def test_saved_maps_cannot_connect_anywhere():
    from understanding.report import render_html

    html = render_html({"nodes": []})
    csp = html.split('http-equiv="Content-Security-Policy" content="')[1].split('"')[0]
    assert "connect-src" not in csp  # default-src 'none' covers it: no requests at all
    assert "frame-src" not in csp
    assert '<meta name="understanding-live"' not in html


def test_api_needs_the_token_and_a_local_host(running):
    helper, base, *_ = running
    assert call(base, "/api/status")[0] == 403
    assert call(base, "/api/status", token="wrong")[0] == 403
    port = base.rsplit(":", 1)[1]
    assert call(base, "/api/status", token=helper.token, host=f"evil.example:{port}")[0] == 403
    code, body = call(base, "/api/status", token=helper.token)
    assert code == 200 and json.loads(body)["connected"] is False


def test_key_flow_then_explain_and_cache(running):
    helper, base, fake, keys, path = running
    t = helper.token
    code, body = call(base, "/api/explain", {"what": "lines", "id": "todo.cli:main"}, t)
    assert code == 401 and json.loads(body)["need_key"]
    assert call(base, "/api/key", {"key": "not-a-key"}, t)[0] == 422
    code, body = call(base, "/api/key", {"key": "sk-ant-test123"}, t)
    assert code == 200 and json.loads(body)["connected"]
    assert keys == ["sk-ant-test123"]
    # the key is nowhere on disk or in the page
    assert b"sk-ant-test123" not in call(base, "/")[1]
    assert "sk-ant-test123" not in path.read_text()

    code, body = call(base, "/api/explain", {"what": "lines", "id": "todo.cli:main"}, t)
    out = json.loads(body)
    assert code == 200 and out["cached"] is False
    assert all(x["line"] != 99999 for x in out["result"]["lines"])  # lines outside are dropped
    n = len(fake.calls)
    code, body = call(base, "/api/explain", {"what": "lines", "id": "todo.cli:main"}, t)
    assert json.loads(body)["cached"] is True and len(fake.calls) == n
    assert "sk-ant" not in helper.cache_path.read_text()

    code, body = call(base, "/api/explain", {"what": "node", "id": "todo.cli:main"}, t)
    assert code == 200
    assert "todo.cli:main" in json.loads(path.read_text())["explanations"]

    code, body = call(
        base,
        "/api/explain",
        {"what": "token", "id": "todo.cli:main", "line": 3, "token": "args"},
        t,
    )
    assert code == 200 and "here" in json.loads(body)["result"]
    bad = {"what": "token", "id": "todo.cli:main", "line": 3, "token": "a b"}
    assert call(base, "/api/explain", bad, t)[0] == 422


def test_refused_key_asks_again(running):
    helper, base, fake, keys, path = running

    class Refuse(ex.Provider):
        def complete(self, *a):
            raise ex.StopExplaining("refused")

    helper.provider = Refuse()
    code, body = call(base, "/api/explain", {"what": "lines", "id": "todo.cli:main"}, helper.token)
    assert code == 401 and json.loads(body)["need_key"]
    assert helper.provider is None


def test_range_explains_lines_together_and_caches(running):
    helper, base, fake, keys, path = running
    t = helper.token
    call(base, "/api/key", {"key": "sk-ant-test123"}, t)
    node = next(n for n in helper.data["nodes"] if n["id"] == "todo.cli:main")
    a, b = node["line_start"], node["line_end"]
    # reversed, and running past the end
    req = {"what": "range", "id": "todo.cli:main", "line": b + 50, "end": a}
    code, body = call(base, "/api/explain", req, t)
    out = json.loads(body)
    assert code == 200 and out["result"]["start"] == a and out["result"]["end"] == b
    assert f"Explain lines {a} to {b}" in fake.calls[-1][2]
    n = len(fake.calls)
    assert json.loads(call(base, "/api/explain", req, t)[1])["cached"] is True
    assert len(fake.calls) == n


def test_more_context_on_request(running):
    helper, base, fake, keys, path = running
    t = helper.token
    call(base, "/api/key", {"key": "sk-ant-test123"}, t)
    code, body = call(base, "/api/explain", {"what": "more", "id": "todo.cli:main"}, t)
    out = json.loads(body)
    assert code == 200 and set(out["result"]) >= {"summary", "context", "example"}
    assert "asked for more context" in fake.calls[-1][2]


def test_each_reader_level_gets_its_own_answer_and_cache(running):
    helper, base, fake, keys, path = running
    t = helper.token
    call(base, "/api/key", {"key": "sk-ant-test123"}, t)
    nid = "todo.cli:main"
    for level in ("familiar", "simple", "expert"):
        code, body = call(base, "/api/explain", {"what": "node", "id": nid, "level": level}, t)
        assert code == 200 and json.loads(body)["cached"] is False
    prompts = [c[2] for c in fake.calls if isinstance(c, tuple) and len(c) > 2]
    asked = [p for p in prompts if p.startswith("Explain this")]
    assert any("Reader level: familiar" in p for p in asked)
    assert any("Reader level: simple" in p for p in asked)
    assert any("Reader level: expert" in p for p in asked)
    # only the default level is kept in the analysis; the others live in the cache by level
    saved = json.loads(path.read_text())["explanations"][nid]
    assert "audience" not in saved
    keys_ = [k for k in json.loads(helper.cache_path.read_text()) if k.startswith("node|")]
    assert any(k.endswith("|simple") for k in keys_) and any(k.endswith("|expert") for k in keys_)
    n = len(fake.calls)
    for level in ("familiar", "simple", "expert", "nonsense"):
        code, body = call(base, "/api/explain", {"what": "node", "id": nid, "level": level}, t)
        assert json.loads(body)["cached"] is True
    assert len(fake.calls) == n  # every level answered from the cache; unknown = familiar
    code, body = call(base, "/api/explain", {"what": "more", "id": nid, "level": "simple"}, t)
    assert code == 200 and any("Reader level: simple" in str(c) for c in fake.calls[n:])


def test_reader_questions_answer_with_real_places_and_cache(running):
    helper, base, fake, keys, path = running
    t = helper.token
    call(base, "/api/key", {"key": "sk-ant-test123"}, t)
    ask = {
        "what": "question",
        "question": "Where are  tasks saved?",
        "hints": ["todo.cli:main", "nope"],
    }
    code, body = call(base, "/api/explain", ask, t)
    out = json.loads(body)
    assert code == 200 and out["cached"] is False
    # the fake answers "places step", which is no real id, so nothing is lit up
    assert out["result"]["places"] == [] and out["result"]["answer"] == "answer text"
    prompt = fake.calls[-1][2]
    assert "Where are tasks saved?" in prompt and "todo.cli:main" in prompt and "nope" not in prompt
    assert "calm, warm and steady" in prompt  # answers are meant to steady a lost reader
    n = len(fake.calls)
    code, body = call(base, "/api/explain", {**ask, "question": "where are tasks saved"}, t)
    assert json.loads(body)["cached"] is True and len(fake.calls) == n
    # asked at a tour stop: the stop's facts go along, and it is cached separately
    code, body = call(base, "/api/explain", {**ask, "id": "todo.cli:main"}, t)
    assert json.loads(body)["cached"] is False and "<looking_at" in fake.calls[-1][2]
    for bad in ("", "x" * 400):
        code, body = call(base, "/api/explain", {**ask, "question": bad}, t)
        assert code in (400, 422)


def test_tour_questions_carry_the_story_and_earlier_answers(running):
    helper, base, fake, keys, path = running
    t = helper.token
    call(base, "/api/key", {"key": "sk-ant-test123"}, t)
    ask = {"what": "question", "question": "what does that mean?", "id": "todo.cli:main"}
    tour = {
        **ask,
        "story": "1. Where it starts: the pin is main.",
        "history": [{"q": "where does it start?", "a": "At main."}, "junk", {"q": "", "a": "x"}],
    }
    code, body = call(base, "/api/explain", tour, t)
    assert code == 200 and json.loads(body)["cached"] is False
    prompt = fake.calls[-1][2]
    assert "<tour_so_far>" in prompt and "the pin is main" in prompt
    assert "Reader: where does it start?" in prompt and "You: At main." in prompt
    assert "calm, warm and steady" in prompt
    # the same words with a different story so far are a different question
    n = len(fake.calls)
    code, body = call(base, "/api/explain", {**tour, "history": []}, t)
    assert json.loads(body)["cached"] is False and len(fake.calls) > n
    code, body = call(base, "/api/explain", tour, t)
    assert json.loads(body)["cached"] is True


def test_question_keeps_only_ids_that_exist():
    from test_explain import FIXTURE as fx

    d = analyze(snapshot_from_dir(fx)).to_dict()

    class Picky(ex.Provider):
        def complete(self, system, cached, prompt, schema, level):
            return {"summary": "", "answer": "In main.", "places": ["todo.cli:main", "made.up", 3]}

    out = ex.answer_question(d, Picky(), "where does it start?")
    assert out["places"] == ["todo.cli:main"]


def test_start_screen_picks_a_model_and_maps_a_folder(tmp_path, monkeypatch):
    monkeypatch.delenv("ANTHROPIC_API_KEY", raising=False)
    monkeypatch.delenv("ANTHROPIC_AUTH_TOKEN", raising=False)
    monkeypatch.setenv("XDG_CONFIG_HOME", str(tmp_path / "cfg"))
    fake = FakeProvider()
    h = Helper(None, None, make_claude=lambda m, k: fake, maps_dir=tmp_path / "maps")
    h.ollama_models = lambda: None  # no Ollama here
    opts = h.options()
    assert not opts["has_analysis"]
    ids = [c["id"] for c in opts["choices"]]
    assert ids[0] == "claude" and opts["choices"][0]["recommended"]
    assert not next(c for c in opts["choices"] if c["id"] == "ollama")["available"]
    with pytest.raises(ex.ExplainError):
        h.explain({"what": "node", "id": "x"})  # nothing mapped yet
    with pytest.raises(ex.ExplainError):
        h.configure("claude", key="not-a-key")
    h.configure("claude", "claude-opus-5-5", "sk-ant-test")
    assert h.provider is fake and h.model == h.deep_model == "claude-opus-5-5"
    out = h.open_repo(str(FIXTURE))
    assert h.data is not None and out["path"].endswith(".json")
    nid = next(n["id"] for n in h.data["nodes"] if n["kind"] == "function")
    assert h.explain({"what": "node", "id": nid, "force": True})["result"]


def test_a_local_pyodide_is_served_and_nothing_else(tmp_path):
    (tmp_path / "pyodide.js").write_text("// pyodide")
    (tmp_path / "secret.txt").write_text("no")
    helper = Helper({"nodes": [], "edges": []}, tmp_path / "a.json", pyodide_dir=tmp_path)
    httpd = serve(helper, 0)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    base = f"http://127.0.0.1:{httpd.server_address[1]}"
    try:
        assert call(base, "/pyodide/pyodide.js") == (200, b"// pyodide")
        assert call(base, "/pyodide/secret.txt")[0] == 404
        assert call(base, "/pyodide/../a.json")[0] == 404
        code, html = call(base, "/")
        csp = html.decode().split('Content-Security-Policy" content="')[1].split('"')[0]
        assert "jsdelivr" not in csp and "'wasm-unsafe-eval' 'self'" in csp
    finally:
        httpd.shutdown()
