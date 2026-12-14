"""Prepare a JavaScript/TypeScript repo for the sky monitor: mark where each function starts and
ends, so a run can report its calls the way the Python recorder does.

Node has no ``sys.monitoring``, so the calls are reported by the code itself: every function the
map knows gets a few words added around its body (``js_recorder/runtime.js`` defines them)::

    function slug(s) { const __uk=__U.s(__F+1,[s]);try{ return __U.r(__uk,clean(s)); }
                       catch(__ue){__U.x(__uk,__ue);throw __ue}finally{__U.e(__uk)} }

Only text is added, never removed, and never a line break, so every line keeps its number and
error messages still point at the right place. The repo itself is not touched: the changed
copies are written to a separate folder, and the run loads them in place of the originals.

Awaits and yields are marked too (``__U.p`` before the function pauses, ``__U.w`` when it
resumes), so calls made after an ``await`` are still credited to the function that made them.

Only functions that are buildings on the map are marked; callbacks and other small anonymous
functions are part of the function around them, as comprehensions and lambdas are in Python.
Each file also counts as one call of its module while its top level runs.
"""

from __future__ import annotations

import json
import re
from collections.abc import Iterable
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

JS_EXTS = (".js", ".mjs", ".cjs", ".jsx", ".ts", ".mts", ".cts", ".tsx")
_FUNCS = {
    "function_declaration",
    "generator_function_declaration",
    "function_expression",
    "function",
    "generator_function",
    "arrow_function",
    "method_definition",
}
# a function's name comes from itself, or from what it is assigned to
_NAMED_BY = {"variable_declarator", "pair", "assignment_expression", "public_field_definition",
             "field_definition"}  # fmt: skip
_MAX_SOURCE = 2_000_000
_ESM = re.compile(rb"^\s*(import\s*[\w*{\"']|export\s)", re.M)


@dataclass
class _Edit:
    pos: int
    text: str
    close: bool  # closes something opened earlier (sorted before openings at the same place)
    depth: int


@dataclass
class Instrumented:
    source: str
    esm: bool  # the file uses import/export
    functions: list[dict[str, Any]] = field(default_factory=list)


def _named(node) -> str:
    """The name a function is known by in its source, as the map's adapter names it."""
    n = node.child_by_field_name("name")
    if n is not None and n.type not in ("computed_property_name",):
        return n.text.decode("utf-8", "replace").strip("\"'#")
    p = node.parent
    if p is not None and p.type in _NAMED_BY:
        key = (
            p.child_by_field_name("name")
            or p.child_by_field_name("key")
            or p.child_by_field_name("property")
            or p.child_by_field_name("left")
        )
        if key is not None:
            text = key.text.decode("utf-8", "replace")
            return text.rsplit(".", 1)[-1].strip("\"'#")
    return ""


def _params(node) -> list[tuple[str, str]]:
    """(label, expression) for each parameter that can be read by name."""
    single = node.child_by_field_name("parameter")
    if single is not None:
        return [(single.text.decode(), single.text.decode())] if single.type == "identifier" else []
    params = node.child_by_field_name("parameters")
    if params is None:
        return []
    out = []
    for p in params.named_children:
        if p.type in ("required_parameter", "optional_parameter"):
            p = p.child_by_field_name("pattern") or p
        if p.type == "assignment_pattern":
            p = p.child_by_field_name("left") or p
        if p.type == "rest_pattern":
            inner = next((c for c in p.named_children if c.type == "identifier"), None)
            if inner is not None:
                out.append(("..." + inner.text.decode(), inner.text.decode()))
            continue
        if p.type == "identifier":
            out.append((p.text.decode(), p.text.decode()))
    return out


def _own(node) -> Iterable:
    """The nodes inside a function that belong to it, not to a function nested in it."""
    stack = list(reversed(node.named_children))
    while stack:
        n = stack.pop()
        yield n
        if n.type in _FUNCS or n.type in ("class_declaration", "class", "class_body"):
            continue  # a nested function or class keeps its own returns and awaits
        stack.extend(reversed(n.named_children))


def _directives_end(block) -> int:
    """Where the code of a block starts: after a ``"use strict"`` and other directives."""
    pos = block.start_byte + 1
    for stmt in block.named_children:
        if stmt.type == "expression_statement" and stmt.named_children:
            first = stmt.named_children[0]
            if first.type == "string":
                pos = stmt.end_byte
                continue
        if stmt.type == "comment":
            continue
        break
    return pos


def _depth(node) -> int:
    d = 0
    while node.parent is not None:
        node = node.parent
        d += 1
    return d


def instrument(
    path: str, raw: bytes, nodes: list[dict[str, Any]], module: str | None
) -> Instrumented | None:
    """The file with its functions marked, or None when it cannot be done safely (it does not
    parse cleanly, or is too large). NODES are the map's nodes for this file."""
    if len(raw) > _MAX_SOURCE:
        return None
    from tree_sitter import Parser

    from understanding.adapters.javascript import _grammar

    tree = Parser(_grammar(path)).parse(raw)
    root = tree.root_node
    if root.has_error:
        return None

    by_line: dict[int, list[dict[str, Any]]] = {}
    for n in nodes:
        if n.get("kind") in ("function", "method") and n.get("line_start"):
            by_line.setdefault(n["line_start"], []).append(n)
    taken: set[str] = set()
    functions: list[dict[str, Any]] = []
    if module:
        functions.append({"name": "<module>", "line": 1, "params": []})
    edits: list[_Edit] = []

    stack = [root]
    found = []
    while stack:
        n = stack.pop()
        if n.type in _FUNCS:
            found.append(n)
        stack.extend(n.named_children)
    found.sort(key=lambda n: n.start_byte)

    for fn in found:
        body = fn.child_by_field_name("body")
        if body is None:
            continue
        line = fn.start_point[0] + 1
        name = _named(fn)
        lines = {line}
        if fn.parent is not None:
            lines.add(fn.parent.start_point[0] + 1)
            if fn.parent.parent is not None and fn.parent.type in _NAMED_BY:
                lines.add(fn.parent.parent.start_point[0] + 1)
        cands = [c for ln in sorted(lines) for c in by_line.get(ln, []) if c["id"] not in taken]
        hit = next((c for c in cands if c.get("name") == name), None)
        if hit is None and len(cands) == 1 and not name:
            hit = cands[0]
        if hit is None:
            continue
        taken.add(hit["id"])
        qual = hit["id"].split(":", 1)[1] if ":" in hit["id"] else hit["id"]
        params = _params(fn)
        idx = len(functions)
        functions.append(
            {"name": qual, "line": hit["line_start"], "params": [p[0] for p in params]}
        )
        args = "[" + ",".join(p[1] for p in params) + "]"
        start = f";const __uk=__U.s(__F+{idx},{args});try{{"
        end = "}catch(__ue){__U.x(__uk,__ue);throw __ue}finally{__U.e(__uk)}"
        depth = _depth(fn)
        if body.type == "statement_block" and _directives_end(body) >= body.end_byte - 1:
            edits.append(_Edit(body.end_byte - 1, start + end, True, depth))  # an empty body
        elif body.type == "statement_block":
            edits.append(_Edit(_directives_end(body), start, False, depth))
            edits.append(_Edit(body.end_byte - 1, end, True, depth))
        else:  # an arrow function's expression body
            edits.append(_Edit(body.start_byte, "{" + start + "return __U.r(__uk,(", False, depth))
            edits.append(_Edit(body.end_byte, "))" + end + "}", True, depth))
        for inner in _own(body) if body.type == "statement_block" else _own_expr(body):
            d = _depth(inner)
            if inner.type == "return_statement":
                arg = next((c for c in inner.named_children if c.type != "comment"), None)
                if arg is not None:
                    edits.append(_Edit(arg.start_byte, "__U.r(__uk,", False, d))
                    edits.append(_Edit(arg.end_byte, ")", True, d))
            elif inner.type == "for_in_statement" and any(
                c.type == "await" for c in inner.children
            ):
                # `for await`: it pauses before each turn of the loop and once more at the end
                loop = inner.child_by_field_name("body")
                if loop is not None and loop.type == "statement_block":
                    edits.append(_Edit(loop.start_byte + 1, "__U.w(__uk);", False, d + 1))
                    edits.append(_Edit(loop.end_byte - 1, ";__U.p(__uk);", True, d + 1))
                elif loop is not None:
                    edits.append(_Edit(loop.start_byte, "{__U.w(__uk);", False, d + 1))
                    edits.append(_Edit(loop.end_byte, ";__U.p(__uk);}", True, d + 1))
                if inner.parent is not None and inner.parent.type == "statement_block":
                    edits.append(_Edit(inner.end_byte, "__U.w(__uk);", True, d))
            elif inner.type in ("await_expression", "yield_expression"):
                kw = inner.children[0]
                after = kw.end_byte
                if len(inner.children) > 1 and inner.children[1].type == "*":
                    after = inner.children[1].end_byte
                arg = next((c for c in inner.named_children if c.type != "comment"), None)
                if arg is None:
                    edits.append(_Edit(inner.start_byte, "__U.w(__uk,(__U.p(__uk),", False, d))
                    edits.append(_Edit(inner.end_byte, "))", True, d))
                else:
                    edits.append(_Edit(inner.start_byte, "__U.w(__uk,", False, d))
                    edits.append(_Edit(after, " __U.p(__uk,", False, d + 1))
                    edits.append(_Edit(inner.end_byte, "))", True, d))

    if len(functions) == (1 if module else 0):
        if not module:
            return None
    table = json.dumps([[f["name"], f["line"], f["params"]] for f in functions])
    head = f";var __U=globalThis.__understanding_rec,__F=__U.f({json.dumps(path)},{table});"
    if module:
        head += "var __um=__U.s(__F,[]);"
        edits.append(_Edit(len(raw), "\n;__U.e(__um);", True, -1))
    edits.append(_Edit(_head_pos(raw, root), head, False, -1))

    out = _apply(raw, edits)
    return Instrumented(out, bool(_ESM.search(raw)), functions)


def _own_expr(expr) -> Iterable:
    yield expr
    yield from _own(expr)


def _head_pos(raw: bytes, root) -> int:
    """Where the added first words go: after a ``#!`` line and the file's directives."""
    pos = 0
    if raw.startswith(b"#!"):
        nl = raw.find(b"\n")
        pos = len(raw) if nl < 0 else nl + 1
    for stmt in root.named_children:
        if stmt.start_byte < pos or stmt.type in ("comment", "hash_bang_line"):
            continue
        if (
            stmt.type == "expression_statement"
            and stmt.named_children
            and stmt.named_children[0].type == "string"
        ):
            pos = stmt.end_byte
            continue
        break
    return pos


def _apply(raw: bytes, edits: list[_Edit]) -> str:
    # at one place: closings first, innermost first; then openings, outermost first
    edits.sort(key=lambda e: (e.pos, 0 if e.close else 1, -e.depth if e.close else e.depth))
    parts: list[bytes] = []
    last = 0
    for e in edits:
        parts.append(raw[last : e.pos])
        parts.append(e.text.encode("utf-8"))
        last = e.pos
    parts.append(raw[last:])
    return b"".join(parts).decode("utf-8", "replace")


def instrument_repo(
    root: Path, data: dict[str, Any], out: Path, files: dict[str, str] | None = None
) -> dict[str, Any]:
    """Write a marked copy of each of the repo's JavaScript/TypeScript files under OUT, and a
    ``manifest.json`` saying which are ES modules. FILES (path -> text) is used when given,
    instead of reading ROOT. Returns the manifest."""
    by_path: dict[str, list[dict[str, Any]]] = {}
    modules: dict[str, str] = {}
    for n in data.get("nodes", []):
        if n.get("language") not in ("javascript", "typescript") or not n.get("path"):
            continue
        if n.get("kind") in ("module", "package"):
            modules.setdefault(n["path"], n["id"])
        else:
            by_path.setdefault(n["path"], []).append(n)
    if files is None:
        files = {}
        for rel in sorted(set(modules) | set(by_path)):
            try:
                files[rel] = (root / rel).read_text(encoding="utf-8")
            except (OSError, UnicodeDecodeError):
                continue
    manifest: dict[str, Any] = {"files": {}}
    for rel, text in files.items():
        if not rel.endswith(JS_EXTS) or rel.endswith((".d.ts", ".d.mts", ".d.cts")):
            continue
        if rel not in modules and rel not in by_path:
            continue
        try:
            done = instrument(rel, text.encode("utf-8"), by_path.get(rel, []), modules.get(rel))
        except Exception:  # noqa: BLE001 - a file that can't be marked runs as it is
            done = None
        if done is None:
            continue
        dest = out / rel
        dest.parent.mkdir(parents=True, exist_ok=True)
        dest.write_text(done.source, encoding="utf-8")
        manifest["files"][rel] = {"esm": done.esm}
    (out / "manifest.json").write_text(json.dumps(manifest), encoding="utf-8")
    return manifest
