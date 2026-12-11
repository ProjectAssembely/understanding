"""Likely bugs: code that probably doesn't do what its author meant. Painted orange on the map.

Only patterns that are wrong almost every time they appear are reported, so the orange on the
map stays worth reading.
"""

from __future__ import annotations

import ast

from understanding.rules.common import Context, call_name
from understanding.schema import FindingKind, Severity

BUG = FindingKind.BUG
M, L = Severity.MEDIUM, Severity.LOW
_TERMINAL = (ast.Return, ast.Raise, ast.Continue, ast.Break)


def check(ctx: Context) -> None:
    for path, f in ctx.py.items():
        for node in ast.walk(f.tree):
            if isinstance(node, ast.FunctionDef | ast.AsyncFunctionDef):
                _mutable_defaults(ctx, path, node)
            elif isinstance(node, ast.Compare):
                _is_literal(ctx, path, node)
            elif isinstance(node, ast.Assert):
                if isinstance(node.test, ast.Tuple) and node.test.elts:
                    ctx.add(
                        "BUG-ASSERT-TUPLE",
                        M,
                        "this assert checks a tuple, which is always true, so it never fails",
                        path,
                        node.lineno,
                        BUG,
                    )
            elif isinstance(node, ast.Dict):
                _duplicate_keys(ctx, path, node)
            elif isinstance(node, ast.Try):
                _finally_exits(ctx, path, node)
                _swallowed(ctx, path, node)
            body_lists = [
                getattr(node, name, None) for name in ("body", "orelse", "finalbody", "handlers")
            ]
            for body in body_lists:
                if isinstance(body, list) and body and isinstance(body[0], ast.stmt):
                    _unreachable(ctx, path, body)
                    _redefined(ctx, path, body)


def _mutable_defaults(ctx: Context, path: str, fn: ast.FunctionDef | ast.AsyncFunctionDef) -> None:
    for d in [*fn.args.defaults, *fn.args.kw_defaults]:
        mutable = isinstance(d, ast.List | ast.Dict | ast.Set) or (
            isinstance(d, ast.Call) and call_name(d.func) in ("list", "dict", "set") and not d.args
        )
        if mutable:
            ctx.add(
                "BUG-MUTABLE-DEFAULT",
                L,
                f"{fn.name}() has a list, dict or set as a default value; it is shared by every "
                "call, so changes made in one call show up in the next",
                path,
                d.lineno,
                BUG,
            )


def _is_literal(ctx: Context, path: str, node: ast.Compare) -> None:
    parts = [node.left, *node.comparators]
    for op, left, right in zip(node.ops, parts, parts[1:], strict=False):
        if not isinstance(op, ast.Is | ast.IsNot):
            continue
        for side in (left, right):
            literal = (
                isinstance(side, ast.Constant)
                and isinstance(side.value, str | bytes | int | float)
                and not isinstance(side.value, bool)
            )
            if literal or isinstance(side, ast.List | ast.Dict | ast.Tuple | ast.JoinedStr):
                ctx.add(
                    "BUG-IS-LITERAL",
                    M,
                    "compares with 'is' against a literal value; 'is' checks identity, so use "
                    "'==' to compare values",
                    path,
                    node.lineno,
                    BUG,
                )
                return


def _duplicate_keys(ctx: Context, path: str, node: ast.Dict) -> None:
    seen: set[object] = set()
    for k in node.keys:
        if isinstance(k, ast.Constant) and k.value is not None:
            key = (type(k.value), k.value)
            if key in seen:
                ctx.add(
                    "BUG-DUPLICATE-KEY",
                    M,
                    f"the key {k.value!r} appears twice in this dict; the first value is lost",
                    path,
                    k.lineno,
                    BUG,
                )
            seen.add(key)


def _finally_exits(ctx: Context, path: str, node: ast.Try) -> None:
    for stmt in node.finalbody:
        for n in _no_nested(stmt):
            if isinstance(n, ast.Return | ast.Break | ast.Continue):
                ctx.add(
                    "BUG-FINALLY-EXIT",
                    M,
                    "a return, break or continue inside 'finally' silently drops any error "
                    "raised in the try block",
                    path,
                    n.lineno,
                    BUG,
                )


def _no_nested(stmt: ast.stmt) -> list[ast.AST]:
    """Nodes in ``stmt`` outside nested functions and loops (where break/continue are local)."""
    out: list[ast.AST] = []
    stack: list[ast.AST] = [ast.Module(body=[stmt], type_ignores=[])]
    while stack:
        n = stack.pop()
        out.append(n)
        for c in ast.iter_child_nodes(n):
            if isinstance(c, ast.FunctionDef | ast.AsyncFunctionDef | ast.Lambda | ast.ClassDef):
                continue
            if isinstance(c, ast.For | ast.While | ast.AsyncFor):
                # a return inside a loop still leaves finally; break/continue do not
                out.extend(x for x in ast.walk(c) if isinstance(x, ast.Return))
                continue
            stack.append(c)
    return out


def _swallowed(ctx: Context, path: str, node: ast.Try) -> None:
    for h in node.handlers:
        if h.type is None and len(h.body) == 1 and isinstance(h.body[0], ast.Pass):
            ctx.add(
                "BUG-SWALLOW-ALL",
                L,
                "a bare 'except: pass' hides every error, even Ctrl+C and exit requests",
                path,
                h.lineno,
                BUG,
            )


def _unreachable(ctx: Context, path: str, body: list) -> None:
    for i, stmt in enumerate(body[:-1]):
        if isinstance(stmt, _TERMINAL):
            nxt = body[i + 1]
            if isinstance(nxt, ast.Pass) or (
                isinstance(nxt, ast.Expr)
                and isinstance(nxt.value, ast.Yield | ast.YieldFrom | ast.Constant)
            ):
                return  # `return; yield` keeps a function a generator: an idiom, not a slip
            ctx.add(
                "BUG-UNREACHABLE",
                L,
                f"this line can never run: the line before it always leaves "
                f"({type(stmt).__name__.lower()})",
                path,
                nxt.lineno,
                BUG,
            )
            return


def _redefined(ctx: Context, path: str, body: list) -> None:
    """A def or class that silently replaces an earlier one in the same block, with no use of
    the name in between. Overloads and property setters are meant to do this and are skipped."""
    defined: dict[str, int] = {}
    for stmt in body:
        is_def = isinstance(stmt, ast.FunctionDef | ast.AsyncFunctionDef | ast.ClassDef)
        used = [*stmt.decorator_list, *getattr(stmt, "bases", [])] if is_def else [stmt]
        if isinstance(stmt, ast.FunctionDef | ast.AsyncFunctionDef):
            used += [*stmt.args.defaults, *[d for d in stmt.args.kw_defaults if d]]
        for part in used:
            for n in ast.walk(part):
                if isinstance(n, ast.Name):
                    defined.pop(n.id, None)
        if not is_def:
            continue
        if stmt.decorator_list:
            defined.pop(stmt.name, None)  # @overload, @x.setter, @register: on purpose
            continue
        if stmt.name in defined:
            ctx.add(
                "BUG-REDEFINED",
                M,
                f"{stmt.name} is defined again here, replacing the one on line "
                f"{defined[stmt.name]}",
                path,
                stmt.lineno,
                BUG,
            )
        defined[stmt.name] = stmt.lineno
