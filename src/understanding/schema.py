"""The analysis schema shared by every language adapter, the rules, the LLM layer and the viewer.

Everything the tool claims about a repo lands in one ``Analysis`` and is written as
``analysis.json``. Language-specific syntax never appears here: adapters translate their
parse trees into these types. Every edge, effect and finding carries ``Evidence`` that points
at a file and line; anything without evidence does not belong in the analysis.
"""

from __future__ import annotations

from dataclasses import asdict, dataclass, field
from enum import StrEnum
from typing import Any

SCHEMA_VERSION = "0"


class NodeKind(StrEnum):
    REPO = "repo"
    PACKAGE = "package"
    MODULE = "module"
    CLASS = "class"
    FUNCTION = "function"
    EXTERNAL = "external"  # something outside the repo: a library, host, file path, env var


class EdgeKind(StrEnum):
    DEFINES = "defines"
    IMPORTS = "imports"
    CALLS = "calls"
    READS = "reads"
    WRITES = "writes"
    NETWORK = "network"


class Confidence(StrEnum):
    EXACT = "exact"  # resolved directly from a name or import
    LIKELY = "likely"  # e.g. a method call on an instance of a known class
    UNKNOWN = "unknown"  # dynamic: getattr, callbacks, plugin loading


class EffectCategory(StrEnum):
    FS = "fs"
    NETWORK = "network"
    PROCESS = "process"
    ENV = "env"
    INSTALL_HOOK = "install_hook"
    AUTORUN = "autorun"
    OBFUSCATION = "obfuscation"
    CODE = "code"  # runs code it builds or loads at run time: exec, eval, pickle
    INPUT = "input"  # what the user passes in: arguments, stdin, prompts


class Severity(StrEnum):
    INFO = "info"
    LOW = "low"
    MEDIUM = "medium"
    HIGH = "high"


@dataclass(frozen=True)
class Evidence:
    path: str
    line: int
    snippet: str  # at most 3 lines of source
    commit_sha: str

    def __post_init__(self) -> None:
        if self.line < 1:
            raise ValueError("line numbers start at 1")
        if self.snippet.count("\n") > 2:
            raise ValueError("snippet must be at most 3 lines")


@dataclass(frozen=True)
class Node:
    id: str
    kind: NodeKind
    name: str
    path: str | None = None
    line_start: int | None = None
    line_end: int | None = None
    parent: str | None = None
    language: str | None = None
    doc: str | None = None  # first paragraph of the docstring, as written in the code


@dataclass(frozen=True)
class Edge:
    source: str
    target: str
    kind: EdgeKind
    confidence: Confidence
    evidence: Evidence


@dataclass(frozen=True)
class Effect:
    node: str
    category: EffectCategory
    detail: str
    evidence: Evidence
    direction: str = ""  # "in": data comes into the program; "out": it changes the world
    api: str = ""  # the call or value behind it, such as "subprocess.run" or "os.environ"


class EntryKind(StrEnum):
    MAIN = "main"  # run as a script: `if __name__ == "__main__"`, `__main__.py`
    SCRIPT = "script"  # a console script installed with the package
    CLI = "cli"  # a command-line command: argparse, click, typer
    HTTP = "http"  # a web route: Flask, FastAPI and similar


@dataclass(frozen=True)
class EntryPoint:
    """A place where the program starts or where outside callers come in."""

    node: str
    kind: EntryKind
    detail: str
    evidence: Evidence


class FindingKind(StrEnum):
    SECURITY = "security"  # suspicious or malicious: painted red
    BUG = "bug"  # a likely mistake: painted orange


@dataclass(frozen=True)
class Finding:
    rule_id: str
    severity: Severity
    message: str
    evidence: tuple[Evidence, ...]
    kind: FindingKind = FindingKind.SECURITY
    node: str | None = None  # the function, class or module it is in, when it is in code

    def __post_init__(self) -> None:
        if not self.evidence:
            raise ValueError(f"finding {self.rule_id!r} has no evidence")


@dataclass(frozen=True)
class UnresolvedCall:
    """A call site whose target static analysis cannot name (getattr, callbacks, plugin loading)."""

    source: str
    expression: str
    evidence: Evidence


@dataclass
class Analysis:
    repo: str  # "owner/name" or an archive name
    commit_sha: str
    nodes: list[Node] = field(default_factory=list)
    edges: list[Edge] = field(default_factory=list)
    effects: list[Effect] = field(default_factory=list)
    entry_points: list[EntryPoint] = field(default_factory=list)
    findings: list[Finding] = field(default_factory=list)
    unresolved: list[UnresolvedCall] = field(default_factory=list)
    errors: list[str] = field(default_factory=list)  # files that failed to fetch or parse
    # text of every analysed file, by path, so the viewer can show a function's code
    sources: dict[str, str] = field(default_factory=dict)
    # opt-in plain-language explanations by node id, written by `understanding explain`
    explanations: dict[str, dict[str, Any]] = field(default_factory=dict)
    # packages named in the repo's manifests: ecosystem, name, spec, path, line, dev
    dependencies: list[dict[str, Any]] = field(default_factory=list)
    # what the repo says it is for: manifest description and README opening paragraph
    about: dict[str, str] = field(default_factory=dict)
    schema_version: str = SCHEMA_VERSION

    def check(self) -> None:
        """Raise ValueError if an edge, effect or parent points at a node that does not exist."""
        ids = {n.id for n in self.nodes}
        if len(ids) != len(self.nodes):
            raise ValueError("duplicate node ids")
        for n in self.nodes:
            if n.parent is not None and n.parent not in ids:
                raise ValueError(f"node {n.id!r} has unknown parent {n.parent!r}")
        for e in self.edges:
            for end in (e.source, e.target):
                if end not in ids:
                    raise ValueError(f"edge points at unknown node {end!r}")
        for u in self.unresolved:
            if u.source not in ids:
                raise ValueError(f"unresolved call points at unknown node {u.source!r}")
        for f in self.effects:
            if f.node not in ids:
                raise ValueError(f"effect points at unknown node {f.node!r}")
        for ep in self.entry_points:
            if ep.node not in ids:
                raise ValueError(f"entry point at unknown node {ep.node!r}")
        for fd in self.findings:
            if fd.node is not None and fd.node not in ids:
                raise ValueError(f"finding points at unknown node {fd.node!r}")

    def to_dict(self) -> dict[str, Any]:
        self.check()
        return asdict(self)
