"""Accuracy checks against hand-labeled fixture repos in tests/fixtures/.

Each fixture's expected.json was written by hand before the adapter existed. The call and
import edges the adapter reports must match it exactly: nothing missing, nothing extra.
"""

import json
from pathlib import Path

import pytest

from understanding.adapters.python import PythonAdapter, module_name
from understanding.analyze import analyze, snapshot_from_dir
from understanding.schema import EdgeKind

FIXTURES = Path(__file__).parent / "fixtures"
NAMES = sorted(p.name for p in FIXTURES.iterdir() if (p / "expected.json").exists())


def run(name):
    snap = snapshot_from_dir(FIXTURES / name)
    return analyze(snap), json.loads((FIXTURES / name / "expected.json").read_text())


@pytest.mark.parametrize("name", NAMES)
def test_call_edges_match_labels(name):
    result, expected = run(name)
    got = {
        (e.source, e.target, e.confidence.value) for e in result.edges if e.kind == EdgeKind.CALLS
    }
    want = {tuple(e) for e in expected["calls"]}
    assert sorted(got - want) == [], "edges reported that the labels don't have"
    assert sorted(want - got) == [], "labeled edges the adapter missed"


@pytest.mark.parametrize("name", NAMES)
def test_import_edges_match_labels(name):
    result, expected = run(name)
    got = {(e.source, e.target) for e in result.edges if e.kind == EdgeKind.IMPORTS}
    assert got == {tuple(e) for e in expected["imports"]}


@pytest.mark.parametrize("name", NAMES)
def test_internal_nodes_match_labels(name):
    result, expected = run(name)
    got = {n.id for n in result.nodes if n.kind.value not in ("repo", "external")}
    assert got == set(expected["nodes"])


@pytest.mark.parametrize("name", NAMES)
def test_dynamic_calls_are_reported_unresolved(name):
    result, expected = run(name)
    got = {(u.source, u.expression) for u in result.unresolved}
    for item in expected.get("unresolved", []):
        assert tuple(item) in got


def test_every_edge_has_evidence_pointing_at_its_source_line():
    result, _ = run("todo_cli")
    files = {
        f.path: f.content.decode().splitlines()
        for f in snapshot_from_dir(FIXTURES / "todo_cli").files
    }
    for e in result.edges:
        line = files[e.evidence.path][e.evidence.line - 1].strip()
        assert e.evidence.snippet == line


@pytest.mark.parametrize(
    ("path", "expected"),
    [
        ("pkg/mod.py", ("pkg.mod", False)),
        ("pkg/__init__.py", ("pkg", True)),
        ("src/pkg/sub/__init__.py", ("pkg.sub", True)),
        ("setup.py", ("setup", False)),
    ],
)
def test_module_name(path, expected):
    assert module_name(path) == expected


def test_syntax_errors_are_reported_not_fatal():
    from understanding.adapters.base import SourceFile

    files = [
        SourceFile("good.py", b"def f():\n    return 1\n", "s"),
        SourceFile("bad.py", b"def (:\n", "s"),
    ]
    result = PythonAdapter().parse(files)
    assert any(n.id == "good:f" for n in result.nodes)
    assert any(e.startswith("bad.py: could not parse") for e in result.errors)


def test_docstrings_are_kept_as_one_line_summaries():
    from understanding.adapters.base import SourceFile
    from understanding.adapters.python import PythonAdapter

    src = (
        b'"""Tools for widgets.\n\nLonger text that is not kept."""\n\n\n'
        b'def make(a):\n    """Make a\n    widget."""\n    return a\n\n\n'
        b"class W:\n    def f(self):\n        return 1\n"
    )
    result = PythonAdapter().parse([SourceFile(path="w.py", content=src, commit_sha="x")])
    docs = {n.id: n.doc for n in result.nodes}
    assert docs["w"] == "Tools for widgets."
    assert docs["w:make"] == "Make a widget."
    assert docs["w:W"] is None


def test_docstring_titles_are_skipped():
    from understanding.adapters.base import SourceFile
    from understanding.adapters.python import PythonAdapter

    src = (
        b'"""\nrequests.sessions\n~~~~~~~~~~~~~~~~~\n\n'
        b'This module provides a Session object.\n"""\n'
    )
    result = PythonAdapter().parse([SourceFile(path="s.py", content=src, commit_sha="x")])
    assert {n.id: n.doc for n in result.nodes}["s"] == "This module provides a Session object."
