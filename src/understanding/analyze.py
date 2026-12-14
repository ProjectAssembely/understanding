"""Run every language adapter over a snapshot and assemble one ``Analysis``."""

from __future__ import annotations

import dataclasses
from pathlib import Path

from understanding.about import about
from understanding.adapters.base import LanguageAdapter, SourceFile
from understanding.adapters.go import GoAdapter
from understanding.adapters.java import JavaAdapter
from understanding.adapters.javascript import JavaScriptAdapter
from understanding.adapters.python import PythonAdapter
from understanding.adapters.rust import RustAdapter
from understanding.ingest.limits import Limits, Snapshot, looks_binary
from understanding.rules import detect
from understanding.schema import Analysis, Node, NodeKind

ADAPTERS: tuple[LanguageAdapter, ...] = (
    PythonAdapter(),
    JavaScriptAdapter(),
    GoAdapter(),
    RustAdapter(),
    JavaAdapter(),
)
REPO_NODE = "repo"
_SKIP_DIRS = {".git", ".venv", "venv", "node_modules", "__pycache__", ".tox", "build", "dist"}


def analyze(snapshot: Snapshot, adapters: tuple[LanguageAdapter, ...] = ADAPTERS) -> Analysis:
    analysis = Analysis(repo=snapshot.repo, commit_sha=snapshot.commit_sha)
    analysis.nodes.append(Node(id=REPO_NODE, kind=NodeKind.REPO, name=snapshot.repo))
    analysis.errors.extend(snapshot.skipped)
    for adapter in adapters:
        files = [f for f in snapshot.files if adapter.handles(f.path)]
        if not files:
            continue
        for f in files:
            analysis.sources[f.path] = f.content.decode("utf-8", errors="replace")
        result = adapter.parse(files)
        taken = {n.id: n for n in analysis.nodes}
        clash = {
            n.id
            for n in result.nodes
            if n.id in taken and n.kind != NodeKind.EXTERNAL and ":" not in n.id
        }
        if clash:  # web/app.js next to web/app.py: the second language's module gets a suffix
            result = _rename(result, clash, adapter.language)
        for n in result.nodes:
            if n.id in taken:
                continue  # an outside library both languages use, such as ext:os
            if n.parent is None and n.kind != NodeKind.EXTERNAL:
                n = dataclasses.replace(n, parent=REPO_NODE)
            analysis.nodes.append(n)
            taken[n.id] = n
        analysis.edges.extend(result.edges)
        analysis.effects.extend(result.effects)
        analysis.entry_points.extend(result.entry_points)
        analysis.unresolved.extend(result.unresolved)
        analysis.errors.extend(result.errors)
    texts = {f.path: f.content.decode("utf-8", errors="replace") for f in snapshot.files}
    detect(analysis, texts, snapshot.binaries, snapshot.oversized)
    analysis.about = about(texts)
    analysis.check()
    return analysis


def _rename(result, modules: set[str], language: str):
    """Give clashing module ids (and everything inside them) a language suffix."""

    def fix(nid: str | None) -> str | None:
        if nid is None:
            return None
        head, sep, rest = nid.partition(":")
        if head in modules:
            return f"{head}_{language}{sep}{rest}"
        return nid

    from understanding.adapters.base import ParseResult

    return ParseResult(
        nodes=[dataclasses.replace(n, id=fix(n.id), parent=fix(n.parent)) for n in result.nodes],
        edges=[
            dataclasses.replace(e, source=fix(e.source), target=fix(e.target)) for e in result.edges
        ],
        effects=[dataclasses.replace(e, node=fix(e.node)) for e in result.effects],
        entry_points=[dataclasses.replace(e, node=fix(e.node)) for e in result.entry_points],
        unresolved=[dataclasses.replace(u, source=fix(u.source)) for u in result.unresolved],
        errors=result.errors,
    )


def snapshot_from_dir(root: Path, limits: Limits = Limits()) -> Snapshot:  # noqa: B008
    """Read a local folder (read-only) into a Snapshot with the same limits as GitHub ingest."""
    root = root.resolve()
    # "myproject/src" is better named after the project than after "src"
    name = root.parent.name if root.name in ("src", "lib") and root.parent.name else root.name
    snap = Snapshot(repo=name, commit_sha="local")
    total = 0
    for path in sorted(root.rglob("*")):
        rel = path.relative_to(root).as_posix()
        if any(part in _SKIP_DIRS for part in path.relative_to(root).parts):
            continue
        if path.is_symlink():
            snap.skipped.append(f"{rel}: symlink")
            continue
        if not path.is_file():
            continue
        size = path.stat().st_size
        if size > limits.max_file_bytes:
            snap.skipped.append(f"{rel}: larger than {limits.max_file_bytes} bytes")
            snap.oversized.append((rel, size))
            continue
        total += size
        if total > limits.max_total_bytes:
            snap.skipped.append(f"{rel}: budget of {limits.max_total_bytes} bytes used up")
            break
        data = path.read_bytes()
        if looks_binary(data):
            snap.binaries.append(rel)
        elif len(snap.files) >= limits.max_files:
            snap.skipped.append(f"{rel}: file limit of {limits.max_files} reached")
        else:
            snap.files.append(SourceFile(path=rel, content=data, commit_sha="local"))
    return snap
