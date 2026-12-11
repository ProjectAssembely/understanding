"""The contract every language adapter meets.

Adding a language means writing one class that satisfies ``LanguageAdapter``. Nothing
downstream (resolver, rules, LLM layer, viewer) changes. Adapters only read bytes; they
never import, install or execute the code they are given.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Protocol, runtime_checkable

from understanding.schema import Edge, Effect, EntryPoint, Node, UnresolvedCall


@dataclass(frozen=True)
class SourceFile:
    path: str  # repo-relative, forward slashes
    content: bytes
    commit_sha: str


@dataclass
class ParseResult:
    nodes: list[Node] = field(default_factory=list)
    edges: list[Edge] = field(default_factory=list)
    effects: list[Effect] = field(default_factory=list)
    entry_points: list[EntryPoint] = field(default_factory=list)
    unresolved: list[UnresolvedCall] = field(default_factory=list)
    errors: list[str] = field(default_factory=list)


@runtime_checkable
class LanguageAdapter(Protocol):
    language: str
    extensions: tuple[str, ...]

    def handles(self, path: str) -> bool: ...

    def parse(self, files: list[SourceFile]) -> ParseResult: ...
