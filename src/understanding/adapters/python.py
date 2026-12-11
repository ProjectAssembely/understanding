"""Python adapter: turns ``.py`` files into modules, classes, functions, imports and calls.

Uses only the stdlib ``ast`` module. Code is parsed, never imported or executed.

Node ids:
    module or package   ``pkg.mod``               (a package's id is its ``__init__.py``)
    class / function    ``pkg.mod:Class.method``  (nested functions: ``pkg.mod:outer.inner``)
    outside the repo    ``ext:requests.get``

Call edges carry a confidence:
    exact    the callee is named directly or through an import
    likely   a method looked up from the type of ``self``, an annotation or a local assignment;
             a subclass override or reassignment could send the call elsewhere
Calls the resolver cannot name are reported as unresolved, never guessed. Calls to builtins
(``print``, ``len``) are left out.
"""

from __future__ import annotations

import ast
import builtins
import re
from dataclasses import dataclass, field

from understanding.adapters.base import ParseResult, SourceFile
from understanding.schema import (
    Confidence,
    Edge,
    EdgeKind,
    Evidence,
    Node,
    NodeKind,
    UnresolvedCall,
)

BUILTINS = frozenset(dir(builtins))
_SRC_PREFIXES = ("src/", "lib/")


def module_name(path: str) -> tuple[str, bool]:
    """Map a repo path to (dotted module name, is_package)."""
    p = path[:-3] if path.endswith(".py") else path
    for prefix in _SRC_PREFIXES:
        if p.startswith(prefix):
            p = p[len(prefix) :]
            break
    parts = p.split("/")
    is_pkg = parts[-1] == "__init__"
    if is_pkg:
        parts = parts[:-1]
    return ".".join(parts), is_pkg


def ext_id(dotted: str) -> str:
    return f"ext:{dotted}"


@dataclass
class ClassInfo:
    id: str
    module: str
    bases: list[ast.expr]
    methods: dict[str, str] = field(default_factory=dict)  # name -> node id
    attr_types: dict[str, str] = field(default_factory=dict)  # self.x -> class or ext id


@dataclass
class ModuleInfo:
    name: str
    file: SourceFile
    tree: ast.Module
    lines: list[str]
    is_pkg: bool
    defs: dict[str, str] = field(default_factory=dict)  # top-level name -> node id
    # name -> ("module", dotted) | ("symbol", dotted_module, attr)
    bindings: dict[str, tuple] = field(default_factory=dict)
    aliases: dict[str, str] = field(default_factory=dict)  # name = other.callable at top level
    rebound: set[str] = field(default_factory=set)  # names imported more than one way


class PythonAdapter:
    language = "python"
    extensions = (".py",)

    def handles(self, path: str) -> bool:
        return path.endswith(self.extensions)

    def parse(self, files: list[SourceFile]) -> ParseResult:
        return _Project(files).run()


class _Project:
    def __init__(self, files: list[SourceFile]) -> None:
        self.files = files
        self.result = ParseResult()
        self.modules: dict[str, ModuleInfo] = {}
        self.classes: dict[str, ClassInfo] = {}
        self.nodes: dict[str, Node] = {}
        self.edges: dict[tuple[str, str, EdgeKind], Edge] = {}

    # -- setup ---------------------------------------------------------------

    def run(self) -> ParseResult:
        for f in self.files:
            name, is_pkg = module_name(f.path)
            if not name or name in self.modules:
                if name in self.modules:
                    self.result.errors.append(f"{f.path}: duplicate module name {name!r}")
                continue
            try:
                text = f.content.decode("utf-8-sig")
                tree = ast.parse(text, filename=f.path)
            except (SyntaxError, UnicodeDecodeError, ValueError) as e:
                self.result.errors.append(f"{f.path}: could not parse ({e.__class__.__name__})")
                continue
            self.modules[name] = ModuleInfo(name, f, tree, text.splitlines(), is_pkg)

        for mod in self.modules.values():
            self._add_module_node(mod)
        for mod in self.modules.values():
            _Indexer(self, mod).visit(mod.tree)
        for mod in self.modules.values():
            _Imports(self, mod).visit(mod.tree)
        for mod in self.modules.values():
            self._collect_aliases(mod)
        for mod in self.modules.values():
            _AttrTypes(self, mod).visit(mod.tree)
        for mod in self.modules.values():
            _Calls(self, mod).visit(mod.tree)

        self.result.nodes = list(self.nodes.values())
        self.result.edges = list(self.edges.values())
        return self.result

    def _collect_aliases(self, mod: ModuleInfo) -> None:
        """Top-level ``name = some.callable`` makes ``name()`` a call to that callable."""
        for stmt in mod.tree.body:
            if (
                isinstance(stmt, ast.Assign)
                and len(stmt.targets) == 1
                and isinstance(stmt.targets[0], ast.Name)
                and isinstance(stmt.value, ast.Name | ast.Attribute)
                and stmt.targets[0].id not in mod.defs
            ):
                target = _NameResolver(self, mod, {}).resolve(stmt.value)
                if target:
                    mod.aliases[stmt.targets[0].id] = target[0]

    def _add_module_node(self, mod: ModuleInfo) -> None:
        parts = mod.name.split(".")
        parent = None
        for i in range(1, len(parts)):
            pkg = ".".join(parts[:i])
            if pkg in self.modules:
                parent = pkg
        lines = len(mod.lines)
        self.nodes[mod.name] = Node(
            id=mod.name,
            kind=NodeKind.PACKAGE if mod.is_pkg else NodeKind.MODULE,
            name=mod.name,
            path=mod.file.path,
            line_start=1,
            line_end=max(lines, 1),
            parent=parent,
            language="python",
            doc=_doc(mod.tree),
        )

    # -- helpers -------------------------------------------------------------

    def evidence(self, mod: ModuleInfo, node: ast.AST) -> Evidence:
        line = getattr(node, "lineno", 1)
        text = mod.lines[line - 1].strip() if 0 < line <= len(mod.lines) else ""
        return Evidence(
            path=mod.file.path, line=line, snippet=text[:200], commit_sha=mod.file.commit_sha
        )

    def add_external(self, dotted: str) -> str:
        top = dotted.split(".")[0]
        if ext_id(top) not in self.nodes:
            self.nodes[ext_id(top)] = Node(id=ext_id(top), kind=NodeKind.EXTERNAL, name=top)
        if dotted != top and ext_id(dotted) not in self.nodes:
            self.nodes[ext_id(dotted)] = Node(
                id=ext_id(dotted), kind=NodeKind.EXTERNAL, name=dotted, parent=ext_id(top)
            )
        return ext_id(dotted)

    def add_edge(self, src: str, dst: str, kind: EdgeKind, conf: Confidence, ev: Evidence) -> None:
        key = (src, dst, kind)
        if key not in self.edges:
            self.edges[key] = Edge(src, dst, kind, conf, ev)

    def resolve_relative(self, mod: ModuleInfo, level: int, target: str | None) -> str:
        base = mod.name.split(".")
        if not mod.is_pkg:
            base = base[:-1]
        if level > 1:
            base = base[: len(base) - (level - 1)]
        return ".".join([*base, target] if target else base)

    def lookup_symbol(self, module: str, attr: str, depth: int = 0) -> str | None:
        """Find what ``from module import attr`` names: a def, a submodule or a re-export."""
        if f"{module}.{attr}" in self.modules:
            return f"{module}.{attr}"
        mod = self.modules.get(module)
        if mod is None or depth > 4:
            return None
        if attr in mod.defs:
            return mod.defs[attr]
        if attr in mod.aliases:
            return mod.aliases[attr]
        b = mod.bindings.get(attr)
        if b and b[0] == "symbol":
            if b[1] in self.modules:
                return self.lookup_symbol(b[1], b[2], depth + 1)
            if not self.is_internal_name(b[1]):
                return self.add_external(f"{b[1]}.{b[2]}")
        if b and b[0] == "module":
            return b[1] if b[1] in self.modules else self.add_external(b[1])
        return None

    def is_internal_name(self, dotted: str) -> bool:
        return dotted.split(".")[0] in {m.split(".")[0] for m in self.modules}

    def is_conditional(self, module: str, name: str) -> bool:
        """True when a name is both defined and imported, e.g. a try/except ImportError fallback."""
        mod = self.modules.get(module)
        if mod is None:
            return False
        if name in mod.rebound:
            return True
        b = mod.bindings.get(name)
        if name in mod.defs and b is not None:
            return True
        # re-exported from another internal module that binds it conditionally
        if b and b[0] == "symbol" and b[1] in self.modules and b[1] != module:
            return self.is_conditional(b[1], b[2])
        return False

    def find_method(
        self, class_id: str, name: str, seen: frozenset = frozenset(), allow_external: bool = True
    ) -> str | None:
        cls = self.classes.get(class_id)
        if cls is None or class_id in seen:
            return None
        if name in cls.methods:
            return cls.methods[name]
        mod = self.modules[cls.module]
        external_base = None
        for base in cls.bases:
            target = _NameResolver(self, mod, {}).resolve(_unsubscript(base))
            if target and target[0] in self.classes:
                found = self.find_method(target[0], name, seen | {class_id})
                if found:
                    return found
            elif target and target[0].startswith("ext:") and external_base is None:
                external_base = target[0]
        if external_base and not seen and allow_external and not name.startswith("__"):
            return self.add_external(f"{external_base[4:]}.{name}")
        return None

    def find_super_method(self, class_id: str, name: str) -> str | None:
        """``super().name`` inside ``class_id``: look in the bases, not the class itself."""
        cls = self.classes.get(class_id)
        if cls is None:
            return None
        mod = self.modules[cls.module]
        for base in cls.bases:
            target = _NameResolver(self, mod, {}).resolve(_unsubscript(base))
            if target and target[0] in self.classes:
                found = self.find_method(target[0], name)
                if found:
                    return found
            elif target and target[0].startswith("ext:"):
                return self.add_external(f"{target[0][4:]}.{name}")
        return None


_UNDERLINE = re.compile(r"[=~\-^*#`]{3,}")


def _doc(node: ast.AST) -> str | None:
    """The first paragraph of a docstring, on one line, or None."""
    try:
        text = ast.get_docstring(node)  # type: ignore[arg-type]
    except TypeError:
        return None
    if not text:
        return None
    for para in text.strip().split("\n\n"):
        lines = para.splitlines()
        # an underlined reST title ("requests.sessions\n~~~~~~") is a heading, not a summary
        if any(_UNDERLINE.fullmatch(line.strip()) for line in lines):
            continue
        summary = " ".join(para.split())[:600]
        if summary:
            return summary
    return None


class _Indexer(ast.NodeVisitor):
    """Create nodes for classes and functions; record each module's top-level names."""

    def __init__(self, proj: _Project, mod: ModuleInfo) -> None:
        self.proj, self.mod = proj, mod
        self.stack: list[tuple[str, str, ClassInfo | None]] = []  # (qualname, node id, class)

    def _def(self, node: ast.AST, kind: NodeKind) -> str:
        qual = f"{self.stack[-1][0]}.{node.name}" if self.stack else node.name
        node_id = f"{self.mod.name}:{qual}"
        parent = self.stack[-1][1] if self.stack else self.mod.name
        self.proj.nodes[node_id] = Node(
            id=node_id,
            kind=kind,
            name=node.name,
            path=self.mod.file.path,
            line_start=node.lineno,
            line_end=getattr(node, "end_lineno", node.lineno),
            parent=parent,
            language="python",
            doc=_doc(node),
        )
        if not self.stack:
            self.mod.defs[node.name] = node_id
        elif self.stack[-1][2] is not None and kind == NodeKind.FUNCTION:
            self.stack[-1][2].methods[node.name] = node_id
        return node_id

    def visit_FunctionDef(self, node: ast.FunctionDef | ast.AsyncFunctionDef) -> None:
        node_id = self._def(node, NodeKind.FUNCTION)
        qual = node_id.split(":", 1)[1]
        self.stack.append((qual, node_id, None))
        self.generic_visit(node)
        self.stack.pop()

    visit_AsyncFunctionDef = visit_FunctionDef

    def visit_ClassDef(self, node: ast.ClassDef) -> None:
        node_id = self._def(node, NodeKind.CLASS)
        info = ClassInfo(id=node_id, module=self.mod.name, bases=list(node.bases))
        self.proj.classes[node_id] = info
        self.stack.append((node_id.split(":", 1)[1], node_id, info))
        self.generic_visit(node)
        self.stack.pop()


class _Imports(ast.NodeVisitor):
    """Record import bindings and import edges. Imports inside functions count too."""

    def __init__(self, proj: _Project, mod: ModuleInfo) -> None:
        self.proj, self.mod = proj, mod

    def _bind(self, local: str, value: tuple) -> None:
        old = self.mod.bindings.get(local)
        if old is not None and old != value:
            self.mod.rebound.add(local)
        self.mod.bindings[local] = value

    def _edge(self, dotted: str, node: ast.AST) -> None:
        ev = self.proj.evidence(self.mod, node)
        if dotted in self.proj.modules:
            target = dotted
        else:
            # deepest internal module that prefixes the name, else external top-level package
            parts = dotted.split(".")
            internal = [".".join(parts[:i]) for i in range(len(parts), 0, -1)]
            target = next((m for m in internal if m in self.proj.modules), None)
            if target is None:
                target = self.proj.add_external(parts[0])
        if target != self.mod.name:
            self.proj.add_edge(self.mod.name, target, EdgeKind.IMPORTS, Confidence.EXACT, ev)

    def visit_Import(self, node: ast.Import) -> None:
        for alias in node.names:
            if alias.asname:
                self._bind(alias.asname, ("module", alias.name))
            else:
                top = alias.name.split(".")[0]
                self._bind(top, ("module", top))
            self._edge(alias.name, node)

    def visit_ImportFrom(self, node: ast.ImportFrom) -> None:
        base = (
            self.proj.resolve_relative(self.mod, node.level, node.module)
            if node.level
            else (node.module or "")
        )
        for alias in node.names:
            if alias.name == "*":
                self._edge(base, node)
                continue
            local = alias.asname or alias.name
            sub = f"{base}.{alias.name}"
            if sub in self.proj.modules:
                self._bind(local, ("module", sub))
                self._edge(sub, node)
            else:
                self._bind(local, ("symbol", base, alias.name))
                self._edge(base, node)


class _NameResolver:
    """Resolve an expression that names something: ``foo``, ``mod.func``, ``self.x.meth``."""

    def __init__(self, proj: _Project, mod: ModuleInfo, local_types: dict[str, str]) -> None:
        self.proj, self.mod, self.local_types = proj, mod, local_types
        self.local_defs: dict[str, str] = {}
        self.cls: ClassInfo | None = None

    def resolve(self, expr: ast.expr, called: bool = True) -> tuple[str, Confidence] | None:
        """``called`` is False for the inner parts of a dotted name (``a.b`` in ``a.b.c()``)."""
        if isinstance(expr, ast.Name):
            return self._name(expr.id)
        if isinstance(expr, ast.Attribute):
            return self._attribute(expr, called)
        return None

    def _name(self, name: str) -> tuple[str, Confidence] | None:
        if name in self.local_defs:
            return self.local_defs[name], Confidence.EXACT
        if name in self.mod.defs:
            conf = (
                Confidence.LIKELY
                if self.proj.is_conditional(self.mod.name, name)
                else Confidence.EXACT
            )
            return self.mod.defs[name], conf
        if name in self.mod.aliases:
            return self.mod.aliases[name], Confidence.EXACT
        b = self.mod.bindings.get(name)
        if b is None:
            return None
        if b[0] == "module":
            conf = Confidence.LIKELY if name in self.mod.rebound else Confidence.EXACT
            if b[1] in self.proj.modules:
                return b[1], conf
            return self.proj.add_external(b[1]), conf
        _, module, attr = b
        found = self.proj.lookup_symbol(module, attr)
        if found:
            conf = Confidence.LIKELY if self.proj.is_conditional(module, attr) else Confidence.EXACT
            return found, conf
        if self.proj.is_internal_name(module):
            return None  # internal but not found: don't invent an external
        return self.proj.add_external(f"{module}.{attr}"), Confidence.EXACT

    def _attribute(self, expr: ast.Attribute, called: bool = True) -> tuple[str, Confidence] | None:
        value, attr = expr.value, expr.attr
        # self.meth / cls.meth (an unknown attribute is only assumed inherited when it is called)
        if isinstance(value, ast.Name) and value.id in ("self", "cls") and self.cls:
            m = self.proj.find_method(self.cls.id, attr, allow_external=called)
            return (m, Confidence.LIKELY) if m else None
        # self.x.meth where self.x has a known type
        if (
            isinstance(value, ast.Attribute)
            and isinstance(value.value, ast.Name)
            and value.value.id == "self"
            and self.cls
            and value.attr in self.cls.attr_types
        ):
            return self._method_of(self.cls.attr_types[value.attr], attr)
        # super().meth()
        if (
            isinstance(value, ast.Call)
            and isinstance(value.func, ast.Name)
            and value.func.id == "super"
            and self.cls
        ):
            m = self.proj.find_super_method(self.cls.id, attr)
            return (m, Confidence.LIKELY) if m else None
        # SomeClass(...).meth()
        if isinstance(value, ast.Call):
            t = self.resolve(value.func)
            if t and _is_type(self.proj, t[0]):
                return self._method_of(t[0], attr)
            return None
        # local variable with a known type
        if isinstance(value, ast.Name) and value.id in self.local_types:
            return self._method_of(self.local_types[value.id], attr)
        base = self.resolve(value, called=False)
        if base is None:
            return None
        target, conf = base
        if target in self.proj.modules:  # module.attr
            found = self.proj.lookup_symbol(target, attr)
            return (found, conf) if found else None
        if target in self.proj.classes:  # Class.method
            m = self.proj.find_method(target, attr)
            return (m, conf) if m else None
        if target.startswith("ext:"):
            if any(part.startswith("__") for part in target[4:].split(".")):
                return None  # e.g. __version__.split(): a value, not an API
            if (
                isinstance(value, ast.Name)
                and self.mod.bindings.get(value.id, ("",))[0] == "symbol"
            ):
                conf = Confidence.LIKELY  # attribute of an imported object, not of a module
            return self.proj.add_external(f"{target[4:]}.{attr}"), conf
        return None

    def _method_of(self, type_id: str, attr: str) -> tuple[str, Confidence] | None:
        if type_id.startswith("ext:"):
            return self.proj.add_external(f"{type_id[4:]}.{attr}"), Confidence.LIKELY
        m = self.proj.find_method(type_id, attr)
        return (m, Confidence.LIKELY) if m else None


def _unsubscript(expr: ast.expr) -> ast.expr:
    """``Base[str, int]`` -> ``Base``: generic bases still name their class."""
    while isinstance(expr, ast.Subscript):
        expr = expr.value
    return expr


_NOT_TYPES = ("ext:typing.", "ext:typing_extensions.")


def _is_type(proj: _Project, target: str) -> bool:
    if target in proj.classes:
        return True
    # an external name starting with a capital letter is treated as a class,
    # except typing helpers like Any and Optional, which say nothing about methods
    return (
        target.startswith("ext:")
        and not target.startswith(_NOT_TYPES)
        and target.rsplit(".", 1)[-1][:1].isupper()
    )


class _Scoped(ast.NodeVisitor):
    """Walks a module tracking the current class, function and local types."""

    def __init__(self, proj: _Project, mod: ModuleInfo) -> None:
        self.proj, self.mod = proj, mod
        self.scope: list[str] = [mod.name]
        self.cls_stack: list[ClassInfo | None] = [None]
        self.types_stack: list[dict[str, str]] = [{}]
        self.defs_stack: list[dict[str, str]] = [{}]

    def resolver(self) -> _NameResolver:
        r = _NameResolver(self.proj, self.mod, self.types_stack[-1])
        r.local_defs = self.defs_stack[-1]
        r.cls = self.cls_stack[-1]
        return r

    def _node_id(self, name: str) -> str:
        cur = self.scope[-1]
        return f"{cur}.{name}" if ":" in cur else f"{self.mod.name}:{name}"

    def visit_ClassDef(self, node: ast.ClassDef) -> None:
        for d in node.decorator_list:
            self.decorator(d)
        for b in node.bases:
            self.visit(b)
        node_id = self._node_id(node.name)
        self.scope.append(node_id)
        self.cls_stack.append(self.proj.classes.get(node_id))
        self.types_stack.append({})
        self.defs_stack.append({})
        for stmt in node.body:
            self.visit(stmt)
        self.scope.pop()
        self.cls_stack.pop()
        self.types_stack.pop()
        self.defs_stack.pop()

    def visit_FunctionDef(self, node: ast.FunctionDef | ast.AsyncFunctionDef) -> None:
        for d in node.decorator_list:
            self.decorator(d)
        for default in [*node.args.defaults, *node.args.kw_defaults]:
            if default is not None:
                self.visit(default)
        node_id = self._node_id(node.name)
        if ":" in self.scope[-1] and self.scope[-1] not in self.proj.classes:
            self.defs_stack[-1][node.name] = node_id  # nested function, callable by name
        enclosing_cls = (
            self.cls_stack[-1]
            if self.scope[-1] == getattr(self.cls_stack[-1], "id", None)
            else None
        )
        types: dict[str, str] = {}
        r = self.resolver()
        for arg in [*node.args.posonlyargs, *node.args.args, *node.args.kwonlyargs]:
            if arg.annotation is not None:
                t = r.resolve(arg.annotation)
                if t and _is_type(self.proj, t[0]):
                    types[arg.arg] = t[0]
        self.scope.append(node_id)
        self.cls_stack.append(enclosing_cls or self.cls_stack[-1])
        self.types_stack.append(types)
        self.defs_stack.append(dict(self.defs_stack[-1]))
        for stmt in node.body:
            self.visit(stmt)
        self.scope.pop()
        self.cls_stack.pop()
        self.types_stack.pop()
        self.defs_stack.pop()

    visit_AsyncFunctionDef = visit_FunctionDef

    def decorator(self, d: ast.expr) -> None:
        self.visit(d)

    def assigned_type(self, value: ast.expr) -> str | None:
        if isinstance(value, ast.Call):
            t = self.resolver().resolve(value.func)
            if t and _is_type(self.proj, t[0]):
                return t[0]
        return None


class _AttrTypes(_Scoped):
    """Collect ``self.x = SomeClass(...)`` so ``self.x.meth()`` can be resolved."""

    def visit_Assign(self, node: ast.Assign) -> None:
        cls = self.cls_stack[-1]
        t = self.assigned_type(node.value)
        if cls and t:
            for target in node.targets:
                if (
                    isinstance(target, ast.Attribute)
                    and isinstance(target.value, ast.Name)
                    and target.value.id == "self"
                ):
                    cls.attr_types[target.attr] = t


class _Calls(_Scoped):
    def decorator(self, d: ast.expr) -> None:
        if isinstance(d, ast.Call):
            self.visit(d)
        else:  # @name applies name(func) at definition time
            self._call(d, d)

    def visit_Assign(self, node: ast.Assign) -> None:
        self.visit(node.value)
        t = self.assigned_type(node.value)
        for target in node.targets:
            if isinstance(target, ast.Name):
                if t:
                    self.types_stack[-1][target.id] = t
                else:
                    self.types_stack[-1].pop(target.id, None)
            else:
                self.visit(target)

    def visit_Call(self, node: ast.Call) -> None:
        self._call(node.func, node)
        self.generic_visit(node)

    def _call(self, func: ast.expr, node: ast.AST) -> None:
        if isinstance(func, ast.Name) and func.id in BUILTINS and self._unbound(func.id):
            return
        src = self.scope[-1]
        target = self.resolver().resolve(func)
        ev = self.proj.evidence(self.mod, node)
        if target is None:
            expr = ast.unparse(node) if isinstance(node, ast.Call) else ast.unparse(func)
            self.proj.result.unresolved.append(UnresolvedCall(src, _short(expr), ev))
            return
        self.proj.add_edge(src, target[0], EdgeKind.CALLS, target[1], ev)

    def _unbound(self, name: str) -> bool:
        return (
            name not in self.mod.defs
            and name not in self.mod.bindings
            and name not in self.defs_stack[-1]
        )


def _short(expr: str, limit: int = 120) -> str:
    """Shorten an expression: drop argument lists past the first call, cap the length."""
    return expr if len(expr) <= limit else expr[: limit - 1] + "…"
