import json

import pytest
from test_explain import FakeProvider

from understanding import explain as ex
from understanding.budget import Budget, Budgeted, OverBudget

SCHEMA = ex.SCHEMAS["function"]


class Counting(FakeProvider):
    def complete(self, system, cached, prompt, schema, level):
        out = super().complete(system, cached, prompt, schema, level)
        out["_tokens"] = 1000
        return out


def ask(p):
    return p.complete("s", "c", "p", SCHEMA, "function")


def test_session_request_cap_stops_cleanly():
    b = Budget(session_requests=2, path=None)
    p = Budgeted(Counting(), b)
    ask(p)
    out = ask(p)
    assert "_tokens" not in out  # never saved into an explanation
    with pytest.raises(OverBudget, match="2 of 2 requests this session"):
        ask(p)
    assert b.used == {"requests": 2, "tokens": 2000}


def test_token_cap_uses_reported_usage():
    b = Budget(session_requests=0, session_tokens=1500, path=None)
    p = Budgeted(Counting(), b)
    ask(p)
    ask(p)  # 1000 < 1500: allowed, goes to 2000
    with pytest.raises(OverBudget, match="tokens this session"):
        ask(p)


def test_daily_cap_is_shared_across_sessions(tmp_path):
    f = tmp_path / "usage.json"
    first = Budgeted(Counting(), Budget(daily_requests=3, path=f))
    ask(first)
    ask(first)
    second = Budgeted(Counting(), Budget(daily_requests=3, path=f))
    ask(second)
    with pytest.raises(OverBudget, match="3 of 3 requests today"):
        ask(second)
    assert list(json.loads(f.read_text()).values())[0]["requests"] == 3


def test_zero_means_no_cap_and_unknown_usage_is_estimated():
    b = Budget(0, 0, 0, 0, path=None)
    p = Budgeted(FakeProvider(), b)  # reports no tokens
    for _ in range(5):
        ask(p)
    assert b.used["requests"] == 5 and b.used["tokens"] > 0


def test_bulk_explain_stops_at_the_cap_and_keeps_what_it_wrote():
    from test_explain import FIXTURE

    from understanding.analyze import analyze, snapshot_from_dir

    data = analyze(snapshot_from_dir(FIXTURE)).to_dict()
    p = Budgeted(Counting(), Budget(session_requests=3, path=None))
    with pytest.raises(OverBudget):
        ex.explain(data, p, workers=1, shortcuts=False)
    assert len(data["explanations"]) == 3
    assert all("_tokens" not in e for e in data["explanations"].values())


def test_usage_counts_billed_tokens():
    from understanding.explain import _usage_tokens

    usage = {
        "input_tokens": 500,
        "output_tokens": 200,
        "cache_creation_input_tokens": 800,
        "cache_read_input_tokens": 3000,
    }
    # cache reads count a tenth, cache writes a quarter more
    assert _usage_tokens(usage) == 500 + 200 + 1000 + 300
    assert _usage_tokens(None) == 0
