"""What the Go, Rust and Java adapters share: building the graph from tree-sitter trees.

Each of those adapters reads its files, finds definitions, imports and calls in its own
grammar, and hands them here as nodes, edges and effects in the shared schema. Every claim
carries the file and line it comes from; a call whose target can't be named is reported as
unresolved, never guessed.
"""

from __future__ import annotations

from collections.abc import Iterator
from dataclasses import dataclass, field
from typing import Any

from understanding.adapters.base import ParseResult, SourceFile
from understanding.schema import (
    Confidence,
    Edge,
    EdgeKind,
    Effect,
    EffectCategory,
    EntryKind,
    EntryPoint,
    Evidence,
    Node,
    NodeKind,
    UnresolvedCall,
)

EffectSpec = tuple[EffectCategory, str, str]
C = EffectCategory
NET_OUT: EffectSpec = (C.NETWORK, "out", "network request")
SERVE: EffectSpec = (C.NETWORK, "in", "listens for network requests")
PROC: EffectSpec = (C.PROCESS, "out", "starts a program")
WRITE: EffectSpec = (C.FS, "out", "changes files")
READ: EffectSpec = (C.FS, "in", "reads files")
ENV_IN: EffectSpec = (C.ENV, "in", "reads an environment variable")
ENV_OUT: EffectSpec = (C.ENV, "out", "sets an environment variable")
CODE: EffectSpec = (C.CODE, "in", "runs code built at run time")
INPUT: EffectSpec = (C.INPUT, "in", "reads what the user types or passes")

BUILTIN = "builtin"


@dataclass
class Module:
    file: SourceFile
    id: str
    text: bytes
    lines: list[str]
    root: Any = None
    is_pkg: bool = False
    defs: dict[str, str] = field(default_factory=dict)  # qualified name -> node id
    extra: dict[str, Any] = field(default_factory=dict)


def text(mod: Module, node) -> str:
    return mod.text[node.start_byte : node.end_byte].decode("utf-8", "replace")


def walk(node, stop: set[str] | frozenset[str] = frozenset()) -> Iterator:
    """Every node under NODE (itself first), not looking inside node types in STOP."""
    stack = [node]
    while stack:
        n = stack.pop()
        yield n
        if n is not node and n.type in stop:
            continue
        stack.extend(reversed(n.named_children))


def comment_doc(mod: Module, node, styles: tuple[str, ...]) -> str | None:
    """The first paragraph of the comments right above NODE that start with one of STYLES
    (``//``, ``///``, ``/**``)."""
    got: list[str] = []
    c = node.prev_sibling
    line = node.start_point[0]
    while c is not None and c.type == "attribute_item":  # #[derive(...)] under a /// comment
        line = c.start_point[0]
        c = c.prev_sibling
    while c is not None and c.type in ("comment", "line_comment", "block_comment"):
        if c.end_point[0] < line - 1:
            break
        raw = text(mod, c)
        if not raw.startswith(styles):
            break
        got.insert(0, raw)
        line = c.start_point[0]
        c = c.prev_sibling
    if not got:
        return None
    lines: list[str] = []
    for raw in got:
        if raw.startswith("/*"):
            body = raw[3:-2] if raw.startswith("/**") else raw[2:-2]
            lines += [ln.strip().lstrip("*").strip() for ln in body.splitlines()]
        else:
            lines.append(raw.lstrip("/!").strip())
    para: list[str] = []
    for ln in lines:
        if not ln:
            if para:
                break
            continue
        if ln.startswith("@") or ln.startswith("#"):
            break
        para.append(ln)
    return " ".join(para)[:600] or None


class Graph:
    """Collects one language's nodes, edges, effects, entry points and call sites."""

    def __init__(self, language: str) -> None:
        self.language = language
        self.result = ParseResult()
        self.nodes: dict[str, Node] = {}
        self.edges: dict[tuple, Edge] = {}
        self.effect_keys: set[tuple] = set()
        # every call site: (path, line, col, callee text, node id, "builtin" or None)
        self.call_log: list[tuple[str, int, int, str, str | None]] = []

    def evidence(self, mod: Module, node) -> Evidence:
        line = node.start_point[0] + 1
        snippet = mod.lines[line - 1].strip() if 0 < line <= len(mod.lines) else ""
        return Evidence(mod.file.path, line, snippet[:200], mod.file.commit_sha)

    def module(self, mod: Module, doc: str | None = None, parent: str | None = None) -> None:
        self.nodes[mod.id] = Node(
            id=mod.id,
            kind=NodeKind.PACKAGE if mod.is_pkg else NodeKind.MODULE,
            name=mod.id,
            path=mod.file.path,
            line_start=1,
            line_end=max(len(mod.lines), 1),
            parent=parent,
            language=self.language,
            doc=doc,
        )

    def define(
        self, mod: Module, qual: str, kind: NodeKind, node, parent: str, doc: str | None = None
    ) -> str:
        nid = f"{mod.id}:{qual}"
        while nid in self.nodes:
            nid += "_"
        self.nodes[nid] = Node(
            id=nid,
            kind=kind,
            name=qual.rsplit(".", 1)[-1],
            path=mod.file.path,
            line_start=node.start_point[0] + 1,
            line_end=node.end_point[0] + 1,
            parent=parent,
            language=self.language,
            doc=doc,
        )
        mod.defs.setdefault(qual, nid)
        return nid

    def external(self, package: str, member: str = "") -> str:
        top = f"ext:{package}"
        if top not in self.nodes:
            self.nodes[top] = Node(id=top, kind=NodeKind.EXTERNAL, name=package)
        if not member:
            return top
        full = f"{top}.{member}"
        if full not in self.nodes:
            self.nodes[full] = Node(
                id=full, kind=NodeKind.EXTERNAL, name=f"{package}.{member}", parent=top
            )
        return full

    def edge(self, src: str, dst: str, kind: EdgeKind, conf: Confidence, ev: Evidence) -> None:
        if src == dst and kind != EdgeKind.CALLS:
            return
        key = (src, dst, kind)
        if key not in self.edges:
            self.edges[key] = Edge(src, dst, kind, conf, ev)

    def call(
        self,
        mod: Module,
        src: str,
        site,
        callee: str,
        target: str | None,
        conf: Confidence = Confidence.EXACT,
    ) -> None:
        """Record a call site; TARGET is a node id, BUILTIN, or None when it can't be named."""
        ev = self.evidence(mod, site)
        self.call_log.append(
            (mod.file.path, site.start_point[0] + 1, site.start_point[1], callee, target)
        )
        if target is None:
            self.result.unresolved.append(UnresolvedCall(src, callee[:200], ev))
        elif target != BUILTIN:
            self.edge(src, target, EdgeKind.CALLS, conf, ev)

    def effect(self, mod: Module, src: str, spec: EffectSpec, api: str, site) -> None:
        cat, direction, label = spec
        ev = self.evidence(mod, site)
        key = (src, cat, direction, ev.path, ev.line)
        if key in self.effect_keys:
            return
        self.effect_keys.add(key)
        self.result.effects.append(Effect(src, cat, label, ev, direction, api))

    def entry(self, mod: Module, node_id: str, kind: EntryKind, detail: str, site) -> None:
        self.result.entry_points.append(EntryPoint(node_id, kind, detail, self.evidence(mod, site)))

    def finish(self) -> ParseResult:
        self.result.nodes.extend(self.nodes.values())
        self.result.edges.extend(self.edges.values())
        return self.result


def parse_files(
    files: list[SourceFile], grammar, name_of, graph: Graph, max_bytes: int = 1_500_000
) -> list[Module]:
    """Parse each file with GRAMMAR; NAME_OF(path) gives (module id, is_pkg)."""
    from tree_sitter import Parser

    parser = Parser(grammar)
    mods: list[Module] = []
    taken: set[str] = set()
    for f in sorted(files, key=lambda f: f.path):
        if len(f.content) > max_bytes:
            graph.result.errors.append(f"{f.path}: skipped, too large to map")
            continue
        raw = f.content
        name, is_pkg = name_of(f.path)
        while name in taken:
            name += "_"
        taken.add(name)
        tree = parser.parse(raw)
        text_ = raw.decode("utf-8", "replace")
        mod = Module(f, name, raw, text_.splitlines(), tree.root_node, is_pkg)
        if tree.root_node.has_error:
            graph.result.errors.append(f"{f.path}: parse errors, some code may be missing")
        mods.append(mod)
    return mods


def dotted(parts: list[str]) -> str:
    return ".".join(p.replace(".", "_").replace("-", "_") or "_" for p in parts)
