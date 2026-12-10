import json

import pytest

from understanding.schema import (
    Analysis,
    Confidence,
    Edge,
    EdgeKind,
    Evidence,
    Finding,
    Node,
    NodeKind,
    Severity,
)

EV = Evidence(path="pkg/app.py", line=3, snippet="run()", commit_sha="abc123")


def small_analysis() -> Analysis:
    return Analysis(
        repo="example/demo",
        commit_sha="abc123",
        nodes=[
            Node(id="m:pkg.app", kind=NodeKind.MODULE, name="pkg.app", path="pkg/app.py"),
            Node(id="f:pkg.app.main", kind=NodeKind.FUNCTION, name="main", parent="m:pkg.app"),
            Node(id="f:pkg.app.run", kind=NodeKind.FUNCTION, name="run", parent="m:pkg.app"),
        ],
        edges=[
            Edge("f:pkg.app.main", "f:pkg.app.run", EdgeKind.CALLS, Confidence.EXACT, EV),
        ],
    )


def test_analysis_serializes_to_json():
    data = small_analysis().to_dict()
    text = json.dumps(data)
    assert json.loads(text)["edges"][0]["kind"] == "calls"
    assert data["schema_version"] == "0"


def test_edge_to_unknown_node_is_rejected():
    a = small_analysis()
    a.edges.append(Edge("f:pkg.app.main", "f:missing", EdgeKind.CALLS, Confidence.EXACT, EV))
    with pytest.raises(ValueError, match="unknown node"):
        a.check()


def test_unknown_parent_is_rejected():
    a = small_analysis()
    a.nodes.append(Node(id="f:x", kind=NodeKind.FUNCTION, name="x", parent="m:nope"))
    with pytest.raises(ValueError, match="unknown parent"):
        a.check()


def test_duplicate_ids_are_rejected():
    a = small_analysis()
    a.nodes.append(a.nodes[0])
    with pytest.raises(ValueError, match="duplicate"):
        a.check()


def test_finding_requires_evidence():
    with pytest.raises(ValueError, match="no evidence"):
        Finding(rule_id="R1", severity=Severity.HIGH, message="x", evidence=())


def test_evidence_snippet_is_capped():
    with pytest.raises(ValueError):
        Evidence(path="a.py", line=1, snippet="1\n2\n3\n4", commit_sha="s")
    with pytest.raises(ValueError):
        Evidence(path="a.py", line=0, snippet="x", commit_sha="s")
