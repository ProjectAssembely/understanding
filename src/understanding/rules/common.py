"""Shared helpers for the rules: parsed files, evidence and where in the code a line is."""

from __future__ import annotations

import ast
import bisect
import re
from dataclasses import dataclass, field

from understanding.schema import Analysis, Evidence, Finding, FindingKind, NodeKind, Severity

_DOC_HOLDERS = (ast.Module, ast.ClassDef, ast.FunctionDef, ast.AsyncFunctionDef)
DOC_EXTS = (".md", ".rst", ".txt", ".adoc", ".html", ".htm", ".ipynb")


@dataclass
class PyFile:
    path: str
    text: str
    lines: list[str]
    tree: ast.Module
    docstrings: set[int] = field(default_factory=set)  # ids of docstring Constant nodes


@dataclass
class Context:
    """Everything a rule may read: the analysis, every text file, and the parsed Python."""

    analysis: Analysis
    texts: dict[str, str]  # every text file by path
    binaries: list[str]
    py: dict[str, PyFile]
    oversized: list[tuple[str, int]] = field(default_factory=list)  # files too big to read
    findings: list[Finding] = field(default_factory=list)
    # files a package manager runs on install: never "only tests", whatever their folder
    install_files: set[str] = field(default_factory=set)
    _spans: dict[str, list[tuple[int, int, int, str]]] = field(default_factory=dict)

    @classmethod
    def build(cls, analysis: Analysis, texts: dict[str, str], binaries: list[str]) -> Context:
        py: dict[str, PyFile] = {}
        for path, text in texts.items():
            if not path.endswith(".py"):
                continue
            try:
                tree = ast.parse(text)
            except (SyntaxError, ValueError):
                continue
            f = PyFile(path, text, text.splitlines(), tree)
            for node in ast.walk(tree):
                body = getattr(node, "body", None)
                if (
                    isinstance(
                        node, ast.Module | ast.ClassDef | ast.FunctionDef | ast.AsyncFunctionDef
                    )
                    and body
                    and isinstance(body[0], ast.Expr)
                    and isinstance(body[0].value, ast.Constant)
                    and isinstance(body[0].value.value, str)
                ):
                    f.docstrings.add(id(body[0].value))
            py[path] = f
        ctx = cls(analysis, texts, binaries, py)
        for n in analysis.nodes:
            if (
                n.path
                and n.line_start
                and n.kind
                in (
                    NodeKind.MODULE,
                    NodeKind.PACKAGE,
                    NodeKind.CLASS,
                    NodeKind.FUNCTION,
                )
            ):
                end = n.line_end or 10**9
                ctx._spans.setdefault(n.path, []).append(
                    (n.line_start, end, end - n.line_start, n.id)
                )
        for spans in ctx._spans.values():
            spans.sort()
        return ctx

    def node_at(self, path: str, line: int) -> str | None:
        """The innermost module, class or function that holds ``path:line``."""
        spans = self._spans.get(path, [])
        best: tuple[int, str] | None = None
        hi = bisect.bisect_right(spans, (line, 10**10, 0, ""))
        for start, end, size, nid in spans[:hi]:
            if start <= line <= end and (best is None or size < best[0]):
                best = (size, nid)
        return best[1] if best else None

    def evidence(self, path: str, line: int, snippet: str | None = None) -> Evidence:
        text = self.texts.get(path, "")
        lines = text.splitlines()
        if snippet is None:
            snippet = lines[line - 1].strip() if 0 < line <= len(lines) else ""
        return Evidence(path, max(1, line), snippet[:200], self.analysis.commit_sha)

    def add(
        self,
        rule_id: str,
        severity: Severity,
        message: str,
        path: str,
        line: int,
        kind: FindingKind = FindingKind.SECURITY,
        snippet: str | None = None,
        runs_at_install: bool = False,
    ) -> None:
        ev = self.evidence(path, line, snippet)
        node = self.node_at(path, line)
        shipped = runs_at_install or path in self.install_files
        if (
            kind == FindingKind.SECURITY
            and not shipped
            and not_shipped(path)
            and severity != Severity.LOW
        ):
            # tests, docs, examples and dev tools are not installed with the package: still
            # shown, but they don't flag the repo on their own
            severity = Severity.LOW
            message += " (in tests, docs or dev tooling)"
        self.findings.append(Finding(rule_id, severity, message, (ev,), kind, node))


_NOT_SHIPPED = {
    "test",
    "tests",
    "testing",
    "docs",
    "doc",
    "docs_src",
    "examples",
    "example",
    "benchmarks",
    "benchmark",
    "bench",
    "devscripts",
    "tools",
    "fixtures",
    ".devcontainer",
    ".meta",
    # JavaScript and TypeScript test and tooling folders
    "__tests__",
    "__mocks__",
    "e2e",
    "cypress",
    "playwright",
    "spec",
}
_TEST_FILE = re.compile(
    r"\.(test|spec|e2e|stories|bench)\.[cm]?[jt]sx?$|^tests?[-_][\w.-]*\.[cm]?[jt]sx?$"
)


def not_shipped(path: str) -> bool:
    """Code that is not part of what users install: tests, docs, examples, dev tools."""
    parts = path.lower().split("/")
    name = parts[-1]
    return (
        any(p in _NOT_SHIPPED for p in parts[:-1])
        or name.startswith("test_")
        or name.endswith("_test.py")
        or name == "conftest.py"
        or bool(_TEST_FILE.search(name))
    )


def strings(f: PyFile, with_bytes: bool = False) -> list[ast.Constant]:
    """String literals in code, without docstrings (and bytes literals if asked)."""
    kinds = (str, bytes) if with_bytes else (str,)
    return [
        n
        for n in ast.walk(f.tree)
        if isinstance(n, ast.Constant) and isinstance(n.value, kinds) and id(n) not in f.docstrings
    ]


def call_name(node: ast.expr) -> str:
    """``a.b.c`` for ``a.b.c(...)``'s function, as written."""
    if isinstance(node, ast.Name):
        return node.id
    if isinstance(node, ast.Attribute):
        base = call_name(node.value)
        return f"{base}.{node.attr}" if base else node.attr
    if isinstance(node, ast.Call):
        return call_name(node.func)
    return ""
