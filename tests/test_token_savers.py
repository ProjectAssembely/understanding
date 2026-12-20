"""Spending fewer tokens: unchanged code is reused, simple code needs no model, and only the
wider views use the stronger model."""

import copy
import json
from types import SimpleNamespace

from test_explain import FIXTURE, FakeMessages, FakeProvider, _claude_reply

from understanding import explain as ex
from understanding.analyze import analyze, snapshot_from_dir
from understanding.serve import Helper


def fresh():
    return analyze(snapshot_from_dir(FIXTURE)).to_dict()


def test_fingerprint_changes_only_with_the_code():
    a, b = fresh(), fresh()
    fa, fb = ex.Facts(a), ex.Facts(b)
    nid = "todo.store:default_path"
    assert fa.digest(nid) == fb.digest(nid)
    assert fa.digest("todo.cli:main") != fa.digest(nid)
    path = a["nodes"][[n["id"] for n in a["nodes"]].index(nid)]["path"]
    b["sources"][path] = b["sources"][path].replace("~/.todo.json", "~/.other.json")
    fb = ex.Facts(b)
    assert fb.digest(nid) != fa.digest(nid)
    # the module and the whole repo change with it; another module does not
    assert fb.digest("todo.store") != fa.digest("todo.store")
    assert fb.digest("todo.cli") == fa.digest("todo.cli")


def test_simple_code_is_answered_without_a_model():
    f = ex.Facts(fresh())
    quick = ex.shortcut(f, "todo.store:default_path")
    assert quick["model"] == ex.NO_AI
    assert "os.path.expanduser" in quick["summary"]
    assert ex.shortcut(f, "todo.cli:main") is None  # real logic goes to the model


def test_a_second_run_reuses_unchanged_code():
    memo: dict = {}
    first = FakeProvider()
    counts = ex.explain(fresh(), first, memo=memo)
    assert counts["written"] == len(first.calls) > 0
    assert counts["no_ai"] > 0
    again = FakeProvider()
    counts = ex.explain(fresh(), again, memo=copy.deepcopy(memo))
    assert again.calls == []
    assert counts["reused"] == len(first.calls)


def test_shortcuts_can_be_turned_off():
    with_ai = FakeProvider()
    ex.explain(fresh(), with_ai, shortcuts=False)
    without = FakeProvider()
    ex.explain(fresh(), without)
    assert len(with_ai.calls) > len(without.calls)


def test_force_asks_the_model_about_simple_code():
    data, fake = fresh(), FakeProvider()
    nid = "todo.store:default_path"
    assert ex.explain_one(data, fake, nid)["model"] == ex.NO_AI
    assert fake.calls == []
    out = ex.explain_one(data, fake, nid, force=True)
    assert out["model"] == "fake" and len(fake.calls) == 1


def test_only_the_whole_repo_and_questions_use_the_deeper_model():
    msgs = FakeMessages(_claude_reply(json.dumps({"summary": "s"})))
    client = SimpleNamespace(messages=msgs, beta=SimpleNamespace(messages=msgs))
    p = ex.ClaudeProvider(ex.DEFAULT_MODEL, client=client, deep_model=ex.DEEP_MODEL)
    p.complete("s", "o", "p", ex.SCHEMAS["function"], "function")
    assert msgs.kwargs["model"] == "claude-haiku-5-5"
    assert "fallbacks" not in msgs.kwargs
    assert msgs.kwargs["output_config"]["effort"] == "low"
    for level in ("module", "more"):
        p.complete("s", "o", "p", ex.SCHEMAS["module"], level)
        assert msgs.kwargs["model"] == "claude-haiku-5-5"
    for level in ("system", "question"):
        p.complete("s", "o", "p", ex.SCHEMAS["module"], level)
        assert msgs.kwargs["model"] == "claude-sonnet-5-5"
        assert msgs.kwargs["fallbacks"] == "default"
    assert msgs.kwargs["output_config"]["effort"] == "low"  # questions think briefly
    p.complete("s", "o", "p", ex.SCHEMAS["module"], "system")
    assert msgs.kwargs["output_config"]["effort"] == "medium"


def test_more_context_uses_the_everyday_model():
    data, fake = fresh(), FakeProvider()
    ex.explain_more(data, fake, "todo.cli:main")
    assert fake.calls[-1][3] == "more"


def test_helper_cache_survives_a_reanalysis(tmp_path):
    data = fresh()
    path = tmp_path / "analysis.json"
    path.write_text(json.dumps(data))
    fake = FakeProvider()
    h = Helper(data, path, make_claude=lambda model, key: fake)
    h.provider = fake
    h.explain({"what": "node", "id": "todo.cli:main"})
    h.explain({"what": "more", "id": "todo.cli:main"})
    assert len(fake.calls) == 2
    # a new analysis of the same code has no explanations, but the helper's cache does
    again = fresh()
    h2 = Helper(again, path, make_claude=lambda model, key: fake)
    h2.provider = fake
    assert h2.explain({"what": "node", "id": "todo.cli:main"})["cached"]
    assert h2.explain({"what": "more", "id": "todo.cli:main"})["cached"]
    assert len(fake.calls) == 2


def test_short_code_gets_no_ai_line_notes():
    data, fake = fresh(), FakeProvider()
    f = ex.Facts(data)
    short = next(
        n["id"]
        for n in data["nodes"]
        if n["kind"] == "function" and (ex.body_lines(f, n["id"]) or 99) <= ex.SHORT_BODY
    )
    out = ex.explain_lines(data, fake, short)
    assert out["model"] == ex.NO_AI and out["lines"] == [] and out["overview"]
    assert fake.calls == []


def test_function_requests_send_the_nearby_map_only():
    data = fresh()
    f = ex.Facts(data)
    fn = next(n["id"] for n in data["nodes"] if n["kind"] == "function")
    near = ex.repo_map(f, fn)
    assert f.module_of(fn) in near and "Top-level parts" in near
    mod = f.module_of(fn)
    whole = f"<repo_outline>\n{ex.outline(f)}\n</repo_outline>"
    assert ex.repo_map(f, mod) == whole


def test_caching_providers_share_one_outline_while_it_is_small(monkeypatch):
    """With a provider that caches the prompt prefix, every request of a small repo sends the
    same system prompt and outline (re-read at a tenth of the price) instead of a nearby part
    that is written to the cache afresh for each module."""
    data = fresh()
    f = ex.Facts(data)
    fn = next(n["id"] for n in data["nodes"] if n["kind"] == "function")
    whole = f"<repo_outline>\n{ex.outline(f)}\n</repo_outline>"
    assert ex.repo_map(f, fn, shared=True) == whole
    monkeypatch.setattr(ex, "SHARED_OUTLINE_CHARS", 10)  # a big repo keeps the nearby part
    assert ex.repo_map(f, fn, shared=True) == ex.repo_map(f, fn)

    class Caching(FakeProvider):
        def caches(self, level):
            return True

    monkeypatch.setattr(ex, "SHARED_OUTLINE_CHARS", 14_000)
    fake = Caching()
    ex.explain_one(data, fake, fn, force=True)
    assert {c[1] for c in fake.calls} == {whole}
    # a local model or the hybrid's local half has no such cache: it keeps the small part
    local = FakeProvider()
    ex.explain_one(fresh(), local, fn, force=True)
    assert local.calls[0][1] != whole
    hybrid = ex.HybridProvider(local, Caching())
    assert not hybrid.caches("function") and hybrid.caches("module")


class FakeBatches:
    """messages.batches: ends after one poll, every request answered."""

    def __init__(self):
        self.sent = []
        self.polls = 0

    def create(self, requests):
        self.sent.append(requests)
        return SimpleNamespace(id="b1", processing_status="in_progress")

    def retrieve(self, bid):
        self.polls += 1
        return SimpleNamespace(id=bid, processing_status="ended")

    def results(self, bid):
        for r in self.sent[-1]:
            schema = r["params"]["output_config"]["format"]["schema"]
            body = {k: "x" for k in schema.get("required", [])}
            msg = _claude_reply(json.dumps(body))
            yield SimpleNamespace(
                custom_id=r["custom_id"], result=SimpleNamespace(type="succeeded", message=msg)
            )


def test_big_layers_go_as_half_price_batches(monkeypatch):
    monkeypatch.setattr(ex.time, "sleep", lambda s: None)
    data = fresh()
    batches = FakeBatches()
    msgs = FakeMessages(_claude_reply(json.dumps({"summary": "s"})))
    msgs.batches = batches
    client = SimpleNamespace(messages=msgs, beta=SimpleNamespace(messages=msgs))
    p = ex.ClaudeProvider(ex.DEFAULT_MODEL, client=client, deep_model=ex.DEEP_MODEL)
    layers = ex.plan(data)
    n_fn = len(layers[0])
    counts = ex.explain(data, p, layers=layers, shortcuts=False, batch_min=2)
    assert counts["failed"] == 0 and counts["written"] >= n_fn
    assert len(batches.sent[0]) == n_fn  # the function layer went as one batch
    assert all("fallbacks" not in r["params"] for b in batches.sent for r in b)


def test_hybrid_sends_everyday_pieces_to_the_local_model():
    local, cloud = FakeProvider(), FakeProvider()
    h = ex.HybridProvider(local, cloud)
    for level in ("function", "class"):
        h.complete("s", "o", "p", ex.SCHEMAS[level], level)
    for level in ("module", "system", "more", "question"):
        h.complete("s", "o", "p", ex.SCHEMAS["module"], level)
    assert [c[3] for c in local.calls] == ["function", "class"]
    assert [c[3] for c in cloud.calls] == ["module", "system", "more", "question"]


def test_a_docstring_already_in_the_code_is_not_sent_twice():
    code = '   10 def f():\n   11     """Add one\n   12     to x."""\n   13     return 1'
    assert ex.doc_block("Add one to x.", code) == []
    assert ex.doc_block("Add one\nto x.", "") != []  # no code: the docstring is all there is
    kept = ex.doc_block("Written somewhere else.", code)
    assert kept and kept[0].startswith("<docstring>")


def test_picked_lines_are_not_sent_twice():
    data = fresh()
    f = ex.Facts(data)
    fn = max(
        (n for n in data["nodes"] if n["kind"] == "function"),
        key=lambda n: n["line_end"] - n["line_start"],
    )
    a = fn["line_start"]
    prompt = ex.range_prompt(f, fn["id"], a + 1, a + 2)
    assert prompt.count("<code>") == 1
