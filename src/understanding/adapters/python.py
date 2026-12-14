"""Python adapter: turns ``.py`` files into modules, classes, functions, imports and calls.

Uses only the stdlib ``ast`` module. Code is parsed, never imported or executed.

Node ids:
    module or package   ``pkg.mod``               (a package's id is its ``__init__.py``)
    class / function    ``pkg.mod:Class.method``  (nested functions: ``pkg.mod:outer.inner``)
    outside the repo    ``ext:requests.get``

Call edges carry a confidence:
    exact    the callee is named directly or through an import
    likely   a method looked up from the type of a value: ``self``, an annotation, an
             assignment, a function's declared return type; a subclass override or
             reassignment could send the call elsewhere
Calls the resolver cannot name are reported as unresolved, never guessed. Calls to builtins
(``print``, ``len``) and methods of built-in values (``"a,b".split``, ``items.append`` on a
list) are left out.

Types are written as strings: an internal class id (``pkg.mod:Class``), an outside class
(``ext:re.Pattern``), a built-in value (``builtin:str``, ``builtin:list<pkg.mod:Item>``) or a
class object that is called to make instances (``type:pkg.mod:Class``).
"""

from __future__ import annotations

import ast
import builtins
from dataclasses import dataclass, field

from understanding.adapters import python_effects as fx
from understanding.adapters.base import ParseResult, SourceFile
from understanding.schema import (
    Confidence,
    Edge,
    EdgeKind,
    Effect,
    EntryKind,
    EntryPoint,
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
    attr_types: dict[str, str] = field(default_factory=dict)  # self.x -> type
    declared: set[str] = field(default_factory=set)  # attrs whose type comes from an annotation
    conflicted: set[str] = field(default_factory=set)  # attrs assigned values of different types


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
    # every binding of a rebound name, e.g. both sides of a try/except ImportError fallback
    alternatives: dict[str, list[tuple]] = field(default_factory=dict)
    var_types: dict[str, str] = field(default_factory=dict)  # top-level variable -> type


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
        self._children: dict[str, list[str]] | None = None  # class -> classes built on it
        self.nodes: dict[str, Node] = {}
        self.edges: dict[tuple[str, str, EdgeKind], Edge] = {}
        # function id -> (module, return annotation, enclosing class id)
        self.returns: dict[str, tuple[str, ast.expr, str | None]] = {}
        self.return_cache: dict[str, str | None] = {}
        # undeclared methods whose every return is ``return self`` (``__enter__`` mostly)
        self.returns_self: set[str] = set()
        self.properties: set[str] = set()  # methods read as attributes (@property)
        # every call site and what it resolved to; read by the accuracy benchmark
        self.call_log: list[tuple[str, int, int, str, str | None]] = []
        self.effect_keys: set[tuple] = set()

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
            self._collect_var_types(mod)
        # twice, so a type learned in one class can feed attributes of another
        for _ in range(2):
            for mod in self.modules.values():
                _AttrTypes(self, mod).visit(mod.tree)
        for mod in self.modules.values():
            _Calls(self, mod).visit(mod.tree)
            if mod.name.endswith("__main__") or _has_main_guard(mod.tree):
                guard = next((n for n in mod.tree.body if _is_main_guard(n)), mod.tree)
                ev = self.evidence(mod, guard)
                self.result.entry_points.append(
                    EntryPoint(mod.name, EntryKind.MAIN, "runs as a script", ev)
                )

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

    def _collect_var_types(self, mod: ModuleInfo) -> None:
        """Top-level ``x = Foo()`` or ``x: Foo``: the type of a module variable."""
        r = _NameResolver(self, mod, {})
        seen: dict[str, str | None] = {}
        for stmt in _top_level(mod.tree.body):
            if isinstance(stmt, ast.AnnAssign) and isinstance(stmt.target, ast.Name):
                seen[stmt.target.id] = r.annotation_type(stmt.annotation)
            elif isinstance(stmt, ast.Assign):
                t = r.type_of(stmt.value)
                for target in stmt.targets:
                    if isinstance(target, ast.Name):
                        name = target.id
                        seen[name] = t if name not in seen or seen[name] == t else None
            # later lines can use what earlier lines established
            mod.var_types = {k: v for k, v in seen.items() if v and k not in mod.defs}

    def var_type(self, module: str, name: str, depth: int = 0) -> str | None:
        """The type of variable ``name`` in ``module``, following ``from x import name``."""
        mod = self.modules.get(module)
        if mod is None or depth > 4:
            return None
        if name in mod.var_types:
            return mod.var_types[name]
        b = mod.bindings.get(name)
        if b and b[0] == "symbol" and b[1] in self.modules:
            return self.var_type(b[1], b[2], depth + 1)
        return None

    def is_typevar(self, module: str, name: str) -> bool:
        """``T = TypeVar("T")`` at the top of ``module``."""
        mod = self.modules.get(module)
        if mod is None:
            return False
        r = _NameResolver(self, mod, {})
        for stmt in _top_level(mod.tree.body):
            if (
                isinstance(stmt, ast.Assign)
                and any(isinstance(t, ast.Name) and t.id == name for t in stmt.targets)
                and isinstance(stmt.value, ast.Call)
            ):
                head = r.resolve(stmt.value.func)
                return bool(head) and head[0] in (
                    "ext:typing.TypeVar",
                    "ext:typing_extensions.TypeVar",
                )
        return False

    def return_type(self, func_id: str) -> str | None:
        """The declared return type of a function, resolved where the function is defined."""
        if func_id in self.return_cache:
            return self.return_cache[func_id]
        self.return_cache[func_id] = None  # guards recursion
        entry = self.returns.get(func_id)
        if entry is None:
            return None
        module, ann, cls_id = entry
        r = _NameResolver(self, self.modules[module], {})
        r.cls = self.classes.get(cls_id) if cls_id else None
        t = r.annotation_type(ann)
        self.return_cache[func_id] = t
        return t

    def attr_type(self, class_id: str, name: str, seen: frozenset = frozenset()) -> str | None:
        """The type of ``obj.name`` for an instance of ``class_id``, looking through bases."""
        cls = self.classes.get(class_id)
        if cls is None or class_id in seen:
            return None
        if name in cls.conflicted and name not in cls.declared:
            return None
        if name in cls.attr_types:
            return cls.attr_types[name]
        meth = cls.methods.get(name)
        if meth is not None:
            return self.return_type(meth) if meth in self.properties else None
        mod = self.modules[cls.module]
        for base in cls.bases:
            target = _NameResolver(self, mod, {}).resolve(_unsubscript(base))
            if target and target[0] in self.classes:
                found = self.attr_type(target[0], name, seen | {class_id})
                if found:
                    return found
        return None

    def builtin_base(self, class_id: str, seen: frozenset = frozenset()) -> bool:
        """True when a class derives from a built-in type such as ``str`` or ``dict``."""
        cls = self.classes.get(class_id)
        if cls is None or class_id in seen:
            return False
        mod = self.modules[cls.module]
        for base in cls.bases:
            b = _unsubscript(base)
            if isinstance(b, ast.Name) and b.id in _BUILTIN_TYPES and b.id not in mod.bindings:
                return True
            target = _NameResolver(self, mod, {}).resolve(b)
            if target and self.builtin_base(target[0], seen | {class_id}):
                return True
        return False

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

    def add_effect(
        self, src: str, effect: fx.Effect, api: str, ev: Evidence, extra: str = ""
    ) -> None:
        cat, direction, label = effect
        key = (src, cat, direction, ev.path, ev.line)
        if key in self.effect_keys:
            return
        self.effect_keys.add(key)
        detail = f"{label}: {extra}" if extra else label
        self.result.effects.append(Effect(src, cat, detail, ev, direction, api))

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
        if b and attr in mod.rebound:
            # bound more than one way there: known only when every way names the same thing
            found = {self._lookup_binding(alt, depth) for alt in mod.alternatives.get(attr, [b])}
            return found.pop() if len(found) == 1 else None
        return self._lookup_binding(b, depth) if b else None

    def _lookup_binding(self, b: tuple, depth: int) -> str | None:
        if b[0] == "symbol":
            if b[1] in self.modules:
                return self.lookup_symbol(b[1], b[2], depth + 1)
            if not self.is_internal_name(b[1]):
                return self.add_external(f"{b[1]}.{b[2]}")
            return None
        return b[1] if b[1] in self.modules else self.add_external(b[1])

    def symbol_options(self, module: str, attr: str, depth: int = 0) -> list[str]:
        """Every thing ``from module import attr`` can name when it is bound more than one way."""
        mod = self.modules.get(module)
        if mod is None or depth > 4:
            return []
        if attr not in mod.rebound:
            b = mod.bindings.get(attr)
            if b and b[0] == "symbol" and b[1] in self.modules and attr not in mod.defs:
                return self.symbol_options(b[1], b[2], depth + 1)
            found = self.lookup_symbol(module, attr)
            return [found] if found else []
        out: list[str] = []
        for alt in mod.alternatives.get(attr, []):
            if alt[0] == "symbol" and alt[1] in self.modules:
                opts = self.symbol_options(alt[1], alt[2], depth + 1)
            else:
                one = self._lookup_binding(alt, depth)
                opts = [one] if one else []
            if not opts:
                return []
            out += [o for o in opts if o not in out]
        return out

    def base_options(self, mod: ModuleInfo, base: ast.expr) -> list[str]:
        """The classes a base we can't name for sure could be (a fallback import)."""
        base = _unsubscript(base)
        if not isinstance(base, ast.Name):
            return []
        if base.id in mod.rebound:
            out: list[str] = []
            for alt in mod.alternatives.get(base.id, []):
                if alt[0] == "symbol" and alt[1] in self.modules:
                    opts = self.symbol_options(alt[1], alt[2])
                else:
                    one = self._lookup_binding(alt, 0)
                    opts = [one] if one else []
                if not opts:
                    return []
                out += [o for o in opts if o not in out]
            return out
        b = mod.bindings.get(base.id)
        if b and b[0] == "symbol" and b[1] in self.modules:
            return self.symbol_options(b[1], b[2])
        return []

    def _method_in_options(
        self, mod: ModuleInfo, base: ast.expr, name: str, seen: frozenset
    ) -> tuple[bool, str | None]:
        """For a base that may be one of several classes: (known, method). Known only when
        every option is a class of this repo and they all agree on ``name``."""
        opts = self.base_options(mod, base)
        if not opts or any(o not in self.classes for o in opts):
            return False, None
        found = {self.find_method(o, name, seen) for o in opts}
        if len(found) != 1:
            return False, None
        return True, found.pop()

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
            if target is None and not _plain_base(base):
                # a base we can't name may define it first, unless every class it can be agrees
                known, found = self._method_in_options(mod, base, name, seen | {class_id})
                if not known:
                    return None
                if found:
                    return found
                continue
            if target and target[0] in self.classes:
                found = self.find_method(target[0], name, seen | {class_id})
                if found:
                    return found
            elif target and target[0].startswith("ext:") and external_base is None:
                external_base = target[0]
        if external_base and not seen and allow_external and not name.startswith("__"):
            return self.add_external(f"{external_base[4:]}.{name}")
        return None

    def base_ids(self, class_id: str) -> list[str]:
        """The repo's own classes ``class_id`` names as its direct bases."""
        cls = self.classes.get(class_id)
        if cls is None:
            return []
        mod = self.modules[cls.module]
        out = []
        for base in cls.bases:
            target = _NameResolver(self, mod, {}).resolve(_unsubscript(base))
            if target and target[0] in self.classes:
                out.append(target[0])
        return out

    def ancestors(self, class_id: str) -> list[str]:
        """``class_id`` and the repo's own classes above it, nearest first."""
        out: list[str] = []
        todo = [class_id]
        while todo:
            c = todo.pop(0)
            if c not in out:
                out.append(c)
                todo += self.base_ids(c)
        return out

    def descendants(self, class_id: str) -> list[str]:
        if self._children is None:
            self._children = {}
            for c in self.classes:
                for b in self.base_ids(c):
                    self._children.setdefault(b, []).append(c)
        out: list[str] = []
        todo = list(self._children.get(class_id, []))
        while todo:
            c = todo.pop(0)
            if c not in out:
                out.append(c)
                todo += self._children.get(c, [])
        return out

    def partner_method(self, class_id: str, name: str) -> str | None:
        """A mixin calling ``self.name`` that it doesn't define itself: the method its partner
        class provides, when every class that uses the mixin gets the same one."""
        cls = self.classes.get(class_id)
        if cls is None or not all(_plain_base(b) for b in cls.bases):
            return None
        found = {
            self.find_method(d, name, allow_external=False) for d in self.descendants(class_id)
        }
        if len(found) == 1 and None not in found:
            return found.pop()
        return None

    def common_base(self, class_ids: list[str]) -> str | None:
        """The nearest of the repo's classes that every class in ``class_ids`` derives from."""
        if not class_ids:
            return None
        others = [set(self.ancestors(c)) for c in class_ids[1:]]
        for c in self.ancestors(class_ids[0]):
            if all(c in o for o in others):
                return c
        return None

    def only_own_bases(self, class_id: str, seen: frozenset = frozenset()) -> bool:
        """Every base class, all the way up, is defined in this repo (or is ``object``)."""
        cls = self.classes.get(class_id)
        if cls is None or class_id in seen:
            return cls is not None
        mod = self.modules[cls.module]
        for base in cls.bases:
            if isinstance(base, ast.Name) and base.id == "object":
                continue
            target = _NameResolver(self, mod, {}).resolve(_unsubscript(base))
            if not (target and target[0] in self.classes):
                return False
            if not self.only_own_bases(target[0], seen | {class_id}):
                return False
        return True

    def find_super_method(self, class_id: str, name: str) -> str | None:
        """``super().name`` inside ``class_id``: look in the bases, not the class itself."""
        cls = self.classes.get(class_id)
        if cls is None:
            return None
        mod = self.modules[cls.module]
        for base in cls.bases:
            target = _NameResolver(self, mod, {}).resolve(_unsubscript(base))
            if target is None and not _plain_base(base):
                known, found = self._method_in_options(mod, base, name, frozenset({class_id}))
                if not known:
                    return None
                if found:
                    return found
                continue
            if target and target[0] in self.classes:
                found = self.find_method(target[0], name)
                if found:
                    return found
            elif target and target[0].startswith("ext:"):
                return self.add_external(f"{target[0][4:]}.{name}")
        return None


def _made_by(held: str) -> str:
    """What calling a held class makes: that class, or ``builtin`` for ``dict`` and the like."""
    return "builtin" if held.startswith("type:builtin:") else held[5:]


def _plain_base(base: ast.expr) -> bool:
    """``object`` (or another built-in type) as a base: nothing unknown comes before it."""
    return isinstance(base, ast.Name) and (base.id == "object" or base.id in _BUILTIN_TYPES)


# methods every class gets from ``object``; called on a class with no outside base they are
# the built-in ones (an outside base could define its own, so those stay unknown)
_OBJECT_DUNDERS = frozenset(
    "__new__ __init__ __init_subclass__ __setattr__ __getattribute__ __delattr__ __repr__ "
    "__str__ __eq__ __ne__ __hash__ __format__ __reduce__ __reduce_ex__ __sizeof__ __dir__ "
    "__getstate__ __subclasshook__".split()
)


def _doc(node: ast.AST) -> str | None:
    """The first paragraph of a docstring, on one line, or None."""
    try:
        text = ast.get_docstring(node)  # type: ignore[arg-type]
    except TypeError:
        return None
    if not text:
        return None
    first = text.strip().split("\n\n", 1)[0]
    return " ".join(first.split())[:600] or None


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
        cls = self.stack[-1][2] if self.stack else None
        if node.returns is not None:
            self.proj.returns[node_id] = (self.mod.name, node.returns, cls.id if cls else None)
        elif cls is not None and _returns_only_self(node):
            self.proj.returns_self.add(node_id)
        if cls is not None and any(_decorator_name(d) in _PROPERTIES for d in node.decorator_list):
            self.proj.properties.add(node_id)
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
            alts = self.mod.alternatives.setdefault(local, [old])
            if value not in alts:
                alts.append(value)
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
        bound = self.local_types.get(name, "")
        if bound.startswith("bound:"):  # get = console.get_style; get(...)
            return bound[6:], Confidence.LIKELY
        if name == "cls" and self.cls and name not in self.local_types:
            return self.cls.id, Confidence.LIKELY  # cls(...) in a classmethod makes an instance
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
        if name in self.mod.rebound:
            # bound more than one way (a fallback import, a run-time choice): known only when
            # every way names the same thing
            found = {self._binding(alt) for alt in self.mod.alternatives.get(name, [b])}
            if len(found) != 1 or None in found:
                return None
            return found.pop(), Confidence.LIKELY
        return self._binding_conf(b)

    def _binding(self, b: tuple) -> str | None:
        r = self._binding_conf(b)
        return r[0] if r else None

    def _binding_conf(self, b: tuple) -> tuple[str, Confidence] | None:
        if b[0] == "module":
            if b[1] in self.proj.modules:
                return b[1], Confidence.EXACT
            return self.proj.add_external(b[1]), Confidence.EXACT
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
            if not self._shadowed(value.id):
                m = self.proj.find_method(self.cls.id, attr, allow_external=False)
                if m:
                    return m, Confidence.LIKELY
                held = self.proj.attr_type(self.cls.id, attr)
                if held and held.startswith("type:"):  # self.response_class(): makes an instance
                    return _made_by(held), Confidence.LIKELY
                if called and held in self.proj.classes:  # self.validator(x): its __call__
                    m = self.proj.find_method(held, "__call__", allow_external=False)
                    if m:
                        return m, Confidence.LIKELY
                if held is None and self.proj.builtin_base(self.cls.id):
                    return "builtin", Confidence.LIKELY
                m = self.proj.find_method(self.cls.id, attr, allow_external=called)
                if (
                    m is None
                    and called
                    and attr in _OBJECT_DUNDERS
                    and self.proj.only_own_bases(self.cls.id)
                ):
                    return "builtin", Confidence.LIKELY  # object's own, e.g. self.__new__(C)
                if m is None and called and held is None:
                    m = self.proj.partner_method(self.cls.id, attr)  # a mixin's partner class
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
        # SomeClass(...).meth(), or a method of anything else whose type is known
        t = self.type_of(value)
        if t:
            return self._method_of(t, attr, called)
        if isinstance(value, ast.Call | ast.Constant | ast.JoinedStr):
            return None
        if isinstance(value, ast.Name) and value.id in self.local_types:
            return None  # a local of unknown type, not the module-level name it shadows
        if (
            called
            and isinstance(value, ast.Name)
            and (value.id in _BUILTIN_TYPES or value.id.endswith(("Error", "Exception", "Warning")))
            and value.id in BUILTINS
            and self._is_builtin(value.id)
        ):
            return "builtin", Confidence.EXACT  # str.join(...), Exception.__init__(self)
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

    def _method_of(
        self, type_id: str, attr: str, called: bool = True
    ) -> tuple[str, Confidence] | None:
        """What ``value.attr`` names when ``value`` has type ``type_id``. ``called`` is False
        for the middle of a chain (``obj.form`` in ``obj.form.get()``): an attribute that isn't
        a known method is then a value, not something on an outside class."""
        if type_id.startswith("type:"):  # Class.method on the class object
            type_id = type_id[5:]
        if type_id.startswith("builtin:"):
            return ("builtin", Confidence.LIKELY) if called else None
        if type_id.startswith("ext:"):
            if not called:
                return None
            return self.proj.add_external(f"{type_id[4:]}.{attr}"), Confidence.LIKELY
        m = self.proj.find_method(type_id, attr, allow_external=False)
        if m:
            return m, Confidence.LIKELY
        held = self.proj.attr_type(type_id, attr)
        if held and held.startswith("type:"):
            return _made_by(held), Confidence.LIKELY
        if called and held in self.proj.classes:
            m = self.proj.find_method(held, "__call__", allow_external=False)
            if m:
                return m, Confidence.LIKELY
        if held is None and called and self.proj.builtin_base(type_id):
            return "builtin", Confidence.LIKELY
        m = self.proj.find_method(type_id, attr, allow_external=called)
        return (m, Confidence.LIKELY) if m else None

    def _shadowed(self, name: str) -> bool:
        return self.local_types.get(name, None) == ""

    # -- types ---------------------------------------------------------------

    def type_of(self, expr: ast.expr | None, depth: int = 0) -> str | None:
        """The type of the value an expression produces, or None when it isn't known."""
        if expr is None or depth > 8:
            return None
        d = depth + 1
        if isinstance(expr, ast.Constant):
            if isinstance(expr.value, str):
                return "builtin:str"
            if isinstance(expr.value, bytes):
                return "builtin:bytes"
            return None
        if isinstance(expr, ast.JoinedStr):
            return "builtin:str"
        if isinstance(expr, ast.List | ast.ListComp):
            return "builtin:list"
        if isinstance(expr, ast.Dict | ast.DictComp):
            return "builtin:dict"
        if isinstance(expr, ast.Set | ast.SetComp):
            return "builtin:set"
        if isinstance(expr, ast.Tuple):
            return "builtin:tuple"
        if isinstance(expr, ast.BinOp) and isinstance(expr.op, ast.Mod | ast.Add):
            left = self.type_of(expr.left, d)
            if left in ("builtin:str", "builtin:bytes"):
                return left
            return None
        if isinstance(expr, ast.Await):
            return self.type_of(expr.value, d)
        if isinstance(expr, ast.IfExp | ast.BoolOp):
            parts = [expr.body, expr.orelse] if isinstance(expr, ast.IfExp) else expr.values
            types = {
                self.type_of(p, d)
                for p in parts
                if not (isinstance(p, ast.Constant) and p.value is None)
            }
            return types.pop() if len(types) == 1 else None
        if isinstance(expr, ast.Subscript):
            container = self.type_of(expr.value, d)
            if container and container.startswith("builtin:list"):
                if isinstance(expr.slice, ast.Slice):
                    return container
                if container.startswith("builtin:list<"):
                    return container[len("builtin:list<") : -1]
            if container in ("builtin:str", "builtin:bytes") and isinstance(expr.slice, ast.Slice):
                return container
            return None
        if isinstance(expr, ast.Name):
            return self._name_type(expr.id)
        if isinstance(expr, ast.Attribute):
            if expr.attr in _DUNDER_VALUES:  # obj.__dict__, cls.__name__: built-in values
                return _DUNDER_VALUES[expr.attr]
            if isinstance(expr.value, ast.Name) and expr.value.id in ("self", "cls"):
                base = self._name_type(expr.value.id)
            else:
                base = self.type_of(expr.value, d)
            if base and not base.startswith(("builtin:", "ext:", "type:")):
                return self.proj.attr_type(base, expr.attr)
            if base is None:  # module.variable
                mod = self.resolve(expr.value, called=False)
                if mod and mod[0] in self.proj.modules:
                    return self.proj.var_type(mod[0], expr.attr)
            return None
        if isinstance(expr, ast.Call):
            return self._call_type(expr, d)
        return None

    def _name_type(self, name: str) -> str | None:
        if name in self.local_types:
            t = self.local_types[name]
            return None if t.startswith("bound:") else (t or None)
        if name == "self" and self.cls:
            return self.cls.id
        if name == "cls" and self.cls:
            return f"type:{self.cls.id}"
        if name in self.local_defs:
            return None
        if name in self.mod.var_types:
            return self.mod.var_types[name]
        b = self.mod.bindings.get(name)
        if b and b[0] == "symbol" and b[1] in self.proj.modules:
            return self.proj.var_type(b[1], b[2])
        return None

    def _call_type(self, call: ast.Call, depth: int) -> str | None:
        func = call.func
        if isinstance(func, ast.Name) and func.id in _BUILTIN_CALLS and self._is_builtin(func.id):
            return _BUILTIN_CALLS[func.id]
        if isinstance(func, ast.Attribute):
            recv = self.type_of(func.value, depth)
            if recv and recv.startswith("builtin:"):
                kind = recv[8:].split("<", 1)[0]
                return _BUILTIN_METHOD_RESULTS.get((kind, func.attr))
        target = self.resolve(func)
        if target is None:
            return None
        tid = target[0]
        if tid in self.proj.classes:
            return tid
        if tid in _EXTERNAL_RESULTS:
            return _EXTERNAL_RESULTS[tid]
        if tid.startswith("ext:"):
            return tid if _is_type(self.proj, tid) else None
        if tid in self.proj.returns:
            return self.proj.return_type(tid) or self._generic_return(tid, func, depth)
        return None

    def _generic_return(self, tid: str, func: ast.expr, depth: int) -> str | None:
        """``def get(self) -> T`` on ``class Box(Generic[T])``, called on a
        ``class IntBox(Box[int])`` (or through ``super()`` in one): the result is an ``int``."""
        module, ann, owner = self.proj.returns[tid]
        if not (owner and isinstance(ann, ast.Name) and isinstance(func, ast.Attribute)):
            return None
        if not self.proj.is_typevar(module, ann.id):
            return None
        recv = func.value
        is_super = isinstance(recv, ast.Call) and isinstance(recv.func, ast.Name)
        if is_super and recv.func.id == "super":
            start = self.cls.id if self.cls else None
        else:
            start = self.type_of(recv, depth + 1)
        todo, seen = [start] if start in self.proj.classes else [], set()
        while todo:
            cid = todo.pop(0)
            if cid in seen:
                continue
            seen.add(cid)
            cls = self.proj.classes[cid]
            r = _NameResolver(self.proj, self.proj.modules[cls.module], {})
            for base in cls.bases:
                head = r.resolve(_unsubscript(base), called=False)
                if not head or head[0] not in self.proj.classes:
                    continue
                if head[0] == owner:
                    # only a single type argument can be matched to the one type variable
                    if isinstance(base, ast.Subscript) and not isinstance(base.slice, ast.Tuple):
                        return r.annotation_type(base.slice)
                    return None
                todo.append(head[0])
        return None

    def _is_builtin(self, name: str) -> bool:
        return (
            name not in self.local_types
            and name not in self.local_defs
            and name not in self.mod.defs
            and name not in self.mod.bindings
        )

    def annotation_type(self, ann: ast.expr | None, depth: int = 0) -> str | None:
        """Read a type annotation: ``Foo``, ``Foo | None``, ``Optional[Foo]``, ``list[Foo]``,
        ``type[Foo]``, ``"Foo"``. Abstract or mixed types give None."""
        if ann is None or depth > 6:
            return None
        d = depth + 1
        if isinstance(ann, ast.Constant) and isinstance(ann.value, str):
            try:
                parsed = ast.parse(ann.value.strip(), mode="eval").body
            except SyntaxError:
                return None
            return self.annotation_type(parsed, d)
        if isinstance(ann, ast.BinOp) and isinstance(ann.op, ast.BitOr):
            return self._union([ann.left, ann.right], d)
        if isinstance(ann, ast.Subscript):
            head = self._typing_name(ann.value)
            args = list(ann.slice.elts) if isinstance(ann.slice, ast.Tuple) else [ann.slice]
            if head == "Optional":
                return self.annotation_type(args[0], d)
            if head == "Union":
                return self._union(args, d)
            if head in ("ClassVar", "Final", "Annotated"):
                return self.annotation_type(args[0], d)
            if head in ("type", "Type"):
                inner = self.annotation_type(args[0], d)
                if inner and inner.startswith("builtin:") and "<" in inner:
                    return None
                return f"type:{inner}" if inner else None
            if head in ("list", "List"):
                inner = self.annotation_type(args[0], d)
                return f"builtin:list<{inner}>" if inner else "builtin:list"
            if head in _BUILTIN_GENERICS:
                return _BUILTIN_GENERICS[head]
            return self.annotation_type(ann.value, d)  # a generic class: Box[int] is a Box
        if isinstance(ann, ast.Name | ast.Attribute):
            head = self._typing_name(ann)
            if head in _BUILTIN_GENERICS:
                return _BUILTIN_GENERICS[head]
            if head in ("list", "List"):
                return "builtin:list"
            if head == "Self" and self.cls:
                return self.cls.id
            if isinstance(ann, ast.Name) and ann.id in _BUILTIN_TYPES and self._is_builtin(ann.id):
                return f"builtin:{ann.id}"
            t = self.resolve(ann, called=False)
            if t and _is_type(self.proj, t[0]):
                return t[0]
        return None

    def _union(self, members: list[ast.expr], depth: int) -> str | None:
        types = set()
        for m in members:
            if isinstance(m, ast.Constant) and m.value is None:
                continue
            if isinstance(m, ast.Name) and m.id == "None":
                continue
            types.add(self.annotation_type(m, depth))
        if len(types) == 1:
            return types.pop()
        if types and all(t and t.startswith("builtin:") for t in types):
            return "builtin:object"  # e.g. str | bytes: some built-in value
        return None

    def _typing_name(self, expr: ast.expr) -> str | None:
        """``Optional``, ``t.Optional`` or ``typing.Optional`` -> "Optional"; builtins by name."""
        if isinstance(expr, ast.Name):
            if (expr.id in _BUILTIN_TYPES or expr.id == "type") and self._is_builtin(expr.id):
                return expr.id
            b = self.mod.bindings.get(expr.id)
            if b and b[0] == "symbol" and b[1] in _TYPING_MODULES:
                return b[2]
            return None
        if isinstance(expr, ast.Attribute) and isinstance(expr.value, ast.Name):
            b = self.mod.bindings.get(expr.value.id)
            if b and b[0] == "module" and b[1] in _TYPING_MODULES:
                return expr.attr
        return None


def _unsubscript(expr: ast.expr) -> ast.expr:
    """``Base[str, int]`` -> ``Base``: generic bases still name their class."""
    while isinstance(expr, ast.Subscript):
        expr = expr.value
    return expr


# typing helpers and abstract interfaces say nothing about which code runs
_NOT_TYPES = ("ext:typing.", "ext:typing_extensions.", "ext:collections.abc.")
_TYPING_MODULES = frozenset({"typing", "typing_extensions", "collections.abc"})
_PROPERTIES = frozenset({"property", "cached_property"})
_BUILTIN_TYPES = frozenset(
    {
        "str",
        "bytes",
        "bytearray",
        "int",
        "float",
        "bool",
        "list",
        "dict",
        "set",
        "frozenset",
        "tuple",
    }
)
_BUILTIN_GENERICS = {
    "dict": "builtin:dict",
    "Dict": "builtin:dict",
    "DefaultDict": "builtin:dict",
    "OrderedDict": "builtin:dict",
    "set": "builtin:set",
    "Set": "builtin:set",
    "frozenset": "builtin:frozenset",
    "FrozenSet": "builtin:frozenset",
    "tuple": "builtin:tuple",
    "Tuple": "builtin:tuple",
    "str": "builtin:str",
    "bytes": "builtin:bytes",
    "Text": "builtin:str",
    "AnyStr": "builtin:object",
}
_BUILTIN_CALLS = {
    "str": "builtin:str",
    "repr": "builtin:str",
    "format": "builtin:str",
    "chr": "builtin:str",
    "bytes": "builtin:bytes",
    "bytearray": "builtin:bytearray",
    "list": "builtin:list",
    "sorted": "builtin:list",
    "dict": "builtin:dict",
    "set": "builtin:set",
    "frozenset": "builtin:frozenset",
    "tuple": "builtin:tuple",
}
_STR_TO_STR = (
    "lower",
    "upper",
    "strip",
    "lstrip",
    "rstrip",
    "replace",
    "format",
    "join",
    "title",
    "capitalize",
    "casefold",
    "swapcase",
    "center",
    "ljust",
    "rjust",
    "zfill",
    "expandtabs",
    "removeprefix",
    "removesuffix",
    "format_map",
    "translate",
)
_BUILTIN_METHOD_RESULTS: dict[tuple[str, str], str] = {
    **{("str", m): "builtin:str" for m in _STR_TO_STR},
    **{("bytes", m): "builtin:bytes" for m in _STR_TO_STR if m not in ("format", "format_map")},
    ("str", "encode"): "builtin:bytes",
    ("bytes", "decode"): "builtin:str",
    ("str", "split"): "builtin:list<builtin:str>",
    ("str", "rsplit"): "builtin:list<builtin:str>",
    ("str", "splitlines"): "builtin:list<builtin:str>",
    ("bytes", "split"): "builtin:list<builtin:bytes>",
    ("str", "partition"): "builtin:tuple",
    ("str", "rpartition"): "builtin:tuple",
    ("dict", "copy"): "builtin:dict",
    ("dict", "keys"): "builtin:object",
    ("dict", "values"): "builtin:object",
    ("dict", "items"): "builtin:object",
    ("list", "copy"): "builtin:list",
    ("set", "copy"): "builtin:set",
}
# what a few standard-library calls return, so methods on the result can be named
_BUILTIN_TYPES = frozenset(
    "str bytes bytearray dict list set frozenset tuple int float complex bool object type".split()
)

# attributes every object or class has, and the built-in values they hold
_DUNDER_VALUES = {
    "__dict__": "builtin:dict",  # a dict, or a read-only mapping on a class
    "__name__": "builtin:str",
    "__qualname__": "builtin:str",
    "__module__": "builtin:str",
    "__bases__": "builtin:tuple",
    "__mro__": "builtin:tuple",
    "__slots__": "builtin:tuple",
}

_EXTERNAL_RESULTS = {
    "ext:re.compile": "ext:re.Pattern",
    "ext:logging.getLogger": "ext:logging.Logger",
    "ext:gettext.gettext": "builtin:str",
    "ext:gettext.ngettext": "builtin:str",
    **{
        f"ext:os.path.{f}": "builtin:str"
        for f in (
            "join",
            "basename",
            "dirname",
            "abspath",
            "realpath",
            "normpath",
            "expanduser",
            "expandvars",
            "relpath",
            "normcase",
        )
    },
    "ext:os.getcwd": "builtin:str",
    "ext:os.getenv": "builtin:str",
    "ext:os.environ.get": "builtin:str",
    "ext:os.urandom": "builtin:bytes",
    "ext:json.dumps": "builtin:str",
    **{f"ext:re.{f}": "ext:re.Match" for f in ("match", "search", "fullmatch")},
    **{f"ext:re.Pattern.{f}": "ext:re.Match" for f in ("match", "search", "fullmatch")},
    **{f"ext:re.{f}": "builtin:str" for f in ("sub", "escape")},
    **{f"ext:re.{f}": "builtin:list" for f in ("split", "findall")},
    "ext:re.Match.group": "builtin:str",
    **{
        f"ext:base64.{f}": "builtin:bytes"
        for f in ("b64encode", "b64decode", "urlsafe_b64encode", "urlsafe_b64decode")
    },
    "ext:os.fsdecode": "builtin:str",
    "ext:os.fsencode": "builtin:bytes",
    # datetime values: their methods return values of the same family
    **{
        f"ext:datetime.datetime.{f}": "ext:datetime.datetime"
        for f in (
            "now",
            "utcnow",
            "today",
            "fromtimestamp",
            "utcfromtimestamp",
            "fromisoformat",
            "strptime",
            "combine",
            "astimezone",
            "replace",
        )
    },
    "ext:datetime.datetime.date": "ext:datetime.date",
    "ext:datetime.datetime.time": "ext:datetime.time",
    "ext:datetime.datetime.isoformat": "builtin:str",
    "ext:datetime.datetime.strftime": "builtin:str",
    **{
        f"ext:datetime.date.{f}": "ext:datetime.date"
        for f in ("today", "fromtimestamp", "fromisoformat", "replace")
    },
    "ext:datetime.date.isoformat": "builtin:str",
    "ext:datetime.date.strftime": "builtin:str",
    # argparse: groups and subcommands are objects of their own
    **{
        f"ext:argparse.{owner}.add_argument_group": "ext:argparse._ArgumentGroup"
        for owner in ("ArgumentParser", "_ArgumentGroup")
    },
    **{
        f"ext:argparse.{owner}.add_mutually_exclusive_group": "ext:argparse._MutuallyExclusiveGroup"
        for owner in ("ArgumentParser", "_ArgumentGroup")
    },
    "ext:argparse.ArgumentParser.add_subparsers": "ext:argparse._SubParsersAction",
    "ext:argparse._SubParsersAction.add_parser": "ext:argparse.ArgumentParser",
    "ext:argparse.ArgumentParser.parse_args": "ext:argparse.Namespace",
}


def _top_level(body: list[ast.stmt]):
    """Statements that run at module level, also inside ``if``/``try``/``with`` blocks (such as
    ``if __name__ == "__main__":``), but not inside functions or classes."""
    for stmt in body:
        yield stmt
        if isinstance(stmt, ast.If | ast.With):
            yield from _top_level(stmt.body)
            yield from _top_level(getattr(stmt, "orelse", []))
        elif isinstance(stmt, ast.Try):
            for part in (stmt.body, *(h.body for h in stmt.handlers), stmt.orelse, stmt.finalbody):
                yield from _top_level(part)


def _decorator_name(d: ast.expr) -> str | None:
    if isinstance(d, ast.Call):
        d = d.func
    if isinstance(d, ast.Name):
        return d.id
    if isinstance(d, ast.Attribute):
        return d.attr
    return None


def _is_type(proj: _Project, target: str) -> bool:
    if target in proj.classes:
        return True
    # an external name starting with a capital letter is treated as a class,
    # except typing helpers like Any and Optional, which say nothing about methods
    return target in _LOWERCASE_CLASSES or (
        target.startswith("ext:")
        and not target.startswith(_NOT_TYPES)
        and target.rsplit(".", 1)[-1][:1].isupper()
    )


# standard-library classes whose names start with a small letter
_LOWERCASE_CLASSES = frozenset(
    f"ext:{n}"
    for n in (
        "datetime.datetime",
        "datetime.date",
        "datetime.time",
        "datetime.timedelta",
        "datetime.timezone",
        "datetime.tzinfo",
        "collections.defaultdict",
        "collections.deque",
        "array.array",
    )
)


def _leaves(body: list[ast.stmt]) -> bool:
    """True when a block always ends by returning, raising, continuing or breaking."""
    return bool(body) and isinstance(body[-1], ast.Return | ast.Raise | ast.Continue | ast.Break)


class _Scoped(ast.NodeVisitor):
    """Walks a module tracking the current class, function and the types of local names."""

    def __init__(self, proj: _Project, mod: ModuleInfo) -> None:
        self.proj, self.mod = proj, mod
        self.scope: list[str] = [mod.name]
        self.cls_stack: list[ClassInfo | None] = [None]
        # local name -> type; "" marks a local whose type is unknown (it hides a global)
        self.types_stack: list[dict[str, str]] = [{}]
        self.defs_stack: list[dict[str, str]] = [{}]

    def resolver(self) -> _NameResolver:
        r = _NameResolver(self.proj, self.mod, self.types_stack[-1])
        r.local_defs = self.defs_stack[-1]
        r.cls = self.cls_stack[-1]
        return r

    def in_function(self) -> bool:
        return ":" in self.scope[-1] and self.scope[-1] not in self.proj.classes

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
        if self.in_function():
            self.defs_stack[-1][node.name] = node_id  # nested function, callable by name
        enclosing_cls = (
            self.cls_stack[-1]
            if self.scope[-1] == getattr(self.cls_stack[-1], "id", None)
            else None
        )
        # a nested function sees the enclosing function's locals
        types: dict[str, str] = dict(self.types_stack[-1]) if self.in_function() else {}
        r = self.resolver()
        r.cls = enclosing_cls or self.cls_stack[-1]
        args = [*node.args.posonlyargs, *node.args.args, *node.args.kwonlyargs]
        for i, arg in enumerate(args):
            if enclosing_cls and i == 0 and arg.arg in ("self", "cls"):
                continue
            types[arg.arg] = r.annotation_type(arg.annotation) or ""
        for arg in (node.args.vararg, node.args.kwarg):
            if arg is not None:
                types[arg.arg] = "builtin:dict" if arg is node.args.kwarg else "builtin:tuple"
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

    # -- local types -----------------------------------------------------------

    def bind(self, target: ast.expr, t: str | None) -> None:
        """Record the type a local name now holds. Only tracked inside functions."""
        if isinstance(target, ast.Name) and self.in_function():
            self.types_stack[-1][target.id] = t or ""
        elif isinstance(target, ast.Tuple | ast.List):
            # a, b = "k=v".split("="): each name gets the list's element type
            elem = t[len("builtin:list<") : -1] if t and t.startswith("builtin:list<") else None
            for elt in target.elts:
                if isinstance(elt, ast.Starred):
                    self.bind(elt.value, t)
                else:
                    self.bind(elt, elem)

    def visit_Assign(self, node: ast.Assign) -> None:
        self.visit(node.value)
        r = self.resolver()
        t = r.type_of(node.value)
        if t is None and isinstance(node.value, ast.Attribute):
            # append = text.append: the name now stands for that method
            m = r.resolve(node.value)
            if m and m[0] not in self.proj.classes:
                t = f"bound:{m[0]}"
        for target in node.targets:
            if (
                isinstance(target, ast.Tuple)
                and isinstance(node.value, ast.Tuple)
                and len(target.elts) == len(node.value.elts)
                and not any(isinstance(e, ast.Starred) for e in target.elts)
            ):  # a, b = x.strip(), y[1:]: pair them up
                for elt, val in zip(target.elts, node.value.elts, strict=True):
                    self.bind(elt, r.type_of(val))
            elif isinstance(target, ast.Name | ast.Tuple | ast.List):
                self.bind(target, t)
            else:
                self.visit(target)
                self.attribute_assigned(target, t, declared=False)

    def visit_AnnAssign(self, node: ast.AnnAssign) -> None:
        if node.value is not None:
            self.visit(node.value)
        r = self.resolver()
        t = r.annotation_type(node.annotation)
        if t is None and node.value is not None:
            t = r.type_of(node.value)
        if isinstance(node.target, ast.Name):
            if self.in_function():
                self.bind(node.target, t)
            else:
                self.class_attribute(node.target.id, t, declared=True)
        else:
            self.visit(node.target)
            self.attribute_assigned(node.target, t, declared=True)

    def visit_AugAssign(self, node: ast.AugAssign) -> None:
        self.visit(node.value)
        self.visit(node.target)

    # Branches: a name assigned on only some paths, or to different types on different paths,
    # has an unknown type afterwards. ``x = None; if c: x = Foo()`` leaves x unknown.

    def branches(
        self,
        *bodies: list[ast.stmt],
        skippable: bool = False,
        narrow: tuple[str, str] | None = None,
    ) -> None:
        """Visit each body from the same starting types, then keep what they agree on.
        ``narrow`` gives a local a type inside the first body only (``if isinstance(x, C):``)."""
        before = self.types_stack[-1]
        outcomes = []
        for i, body in enumerate(bodies):
            self.types_stack[-1] = dict(before)
            if narrow and i == 0:
                self.types_stack[-1][narrow[0]] = narrow[1]
            for stmt in body:
                self.visit(stmt)
            out = self.types_stack[-1]
            if narrow and i == 0 and out.get(narrow[0]) == narrow[1]:
                # the narrowing holds only inside the body: afterwards the name is as before
                if narrow[0] in before:
                    out[narrow[0]] = before[narrow[0]]
                else:
                    out.pop(narrow[0], None)
            outcomes.append(out)
        if skippable:
            outcomes.append(before)
        merged: dict[str, str] = {}
        for name in set().union(*outcomes):
            seen = {o[name] for o in outcomes if name in o}
            merged[name] = seen.pop() if len(seen) == 1 else ""
        self.types_stack[-1] = merged

    def visit_If(self, node: ast.If) -> None:
        self.visit(node.test)
        test = node.test
        if isinstance(test, ast.UnaryOp) and isinstance(test.op, ast.Not):
            # if not isinstance(x, C): return  ->  x is a C from here on
            guard = self._isinstance(test.operand)
            self.branches(node.body, node.orelse)
            if guard and not node.orelse and _leaves(node.body):
                self.types_stack[-1][guard[0]] = guard[1]
            return
        self.branches(node.body, node.orelse, narrow=self._isinstance(test))

    def _isinstance(self, test: ast.expr) -> tuple[str, str] | None:
        """``isinstance(x, C)`` (or a tuple of classes that share a type) -> (x, C's type)."""
        if not (
            isinstance(test, ast.Call)
            and isinstance(test.func, ast.Name)
            and test.func.id == "isinstance"
            and test.func.id not in self.mod.defs
            and test.func.id not in self.mod.bindings
            and len(test.args) == 2
            and isinstance(test.args[0], ast.Name)
            and test.args[0].id not in ("self", "cls")
        ):
            return None
        kind = test.args[1]
        r = self.resolver()
        if isinstance(kind, ast.Tuple):
            t = r._union(list(kind.elts), 0)
            if t is None:  # classes of the repo's own: the nearest base they share
                ids = [r.annotation_type(e) for e in kind.elts]
                if all(i in self.proj.classes for i in ids):
                    t = self.proj.common_base([i for i in ids if i])
        else:
            t = r.annotation_type(kind)
        if not t or t.startswith("type:"):
            return None
        return test.args[0].id, t

    def visit_While(self, node: ast.While) -> None:
        self.visit(node.test)
        self.branches(node.body + node.orelse, skippable=True)

    def visit_Try(self, node: ast.Try) -> None:
        # any handler can start after any line of the body, so each path is a branch
        handlers = []
        for h in node.handlers:
            if h.type is not None:
                self.visit(h.type)
            body = h.body
            if h.name and h.type is not None and self.in_function():
                # ``except ValueError as err``: err is a ValueError in the handler
                caught = ast.AnnAssign(
                    target=ast.Name(h.name, ast.Store()), annotation=h.type, value=None, simple=1
                )
                body = [ast.copy_location(caught, h), *body]
            handlers.append(body)
        self.branches(node.body + node.orelse, *handlers)
        for stmt in node.finalbody:
            self.visit(stmt)

    visit_TryStar = visit_Try

    def visit_Match(self, node: ast.Match) -> None:
        self.visit(node.subject)
        self.branches(*[c.body for c in node.cases], skippable=True)

    def visit_For(self, node: ast.For | ast.AsyncFor) -> None:
        self.visit(node.iter)
        t = self.resolver().type_of(node.iter)
        elem = t[len("builtin:list<") : -1] if t and t.startswith("builtin:list<") else None
        self.bind(node.target, elem)
        self.branches(node.body + node.orelse, skippable=True)

    visit_AsyncFor = visit_For

    def visit_With(self, node: ast.With | ast.AsyncWith) -> None:
        for item in node.items:
            self.visit(item.context_expr)
            if item.optional_vars is not None:
                self.bind(item.optional_vars, self.entered_type(item.context_expr))
        for stmt in node.body:
            self.visit(stmt)

    visit_AsyncWith = visit_With

    def entered_type(self, expr: ast.expr) -> str | None:
        """``with X() as v``: v is what ``X.__enter__`` declares it returns."""
        t = self.resolver().type_of(expr)
        if t and t in self.proj.classes:
            enter = self.proj.find_method(t, "__enter__", allow_external=False)
            enter = enter or self.proj.find_method(t, "__aenter__", allow_external=False)
            if enter:
                if enter in self.proj.returns_self:
                    return t  # ``return self``: the instance itself, of the type entered
                return self.proj.return_type(enter)
        return None

    def visit_NamedExpr(self, node: ast.NamedExpr) -> None:
        self.visit(node.value)
        self.bind(node.target, self.resolver().type_of(node.value))

    # -- attribute types (collected by _AttrTypes, ignored elsewhere) ---------

    def attribute_assigned(self, target: ast.expr, t: str | None, declared: bool) -> None:
        pass

    def class_attribute(self, name: str, t: str | None, declared: bool) -> None:
        pass


class _AttrTypes(_Scoped):
    """Collect the types of instance and class attributes: ``self.x = Foo()``, ``self.x = arg``
    with ``arg: Foo``, ``x: Foo`` in a class body, and ``x = Foo`` (a class held to be called)."""

    def attribute_assigned(self, target: ast.expr, t: str | None, declared: bool) -> None:
        cls = self.cls_stack[-1]
        if (
            cls
            and isinstance(target, ast.Attribute)
            and isinstance(target.value, ast.Name)
            and target.value.id == "self"
        ):
            _record(cls, target.attr, t, declared)

    def class_attribute(self, name: str, t: str | None, declared: bool) -> None:
        cls = self.cls_stack[-1]
        if cls and self.scope[-1] == cls.id:
            _record(cls, name, t, declared)

    def visit_Assign(self, node: ast.Assign) -> None:
        cls = self.cls_stack[-1]
        if cls and self.scope[-1] == cls.id:  # class body: x = Foo holds the class itself
            r = self.resolver()
            for target in node.targets:
                if isinstance(target, ast.Name):
                    held = (
                        r.resolve(node.value, called=False)
                        if isinstance(node.value, ast.Name | ast.Attribute)
                        else None
                    )
                    if held and held[0] in self.proj.classes:
                        _record(cls, target.id, f"type:{held[0]}", declared=False)
                    elif (
                        isinstance(node.value, ast.Name)
                        and node.value.id in _BUILTIN_TYPES
                        and r._is_builtin(node.value.id)
                    ):  # dict_class = dict
                        _record(cls, target.id, f"type:builtin:{node.value.id}", declared=False)
                    else:
                        _record(cls, target.id, r.type_of(node.value), declared=False)
            return
        super().visit_Assign(node)


def _record(cls: ClassInfo, name: str, t: str | None, declared: bool) -> None:
    """Remember an attribute's type. A declared type wins; two different guesses cancel out."""
    if not t or t == "builtin:object" and name in cls.declared:
        return
    if declared:
        cls.attr_types[name] = t
        cls.declared.add(name)
        return
    if name in cls.declared:
        return
    old = cls.attr_types.get(name)
    if old is None and name not in cls.conflicted:
        cls.attr_types[name] = t
    elif old != t:
        cls.conflicted.add(name)
        cls.attr_types.pop(name, None)


class _Calls(_Scoped):
    def __init__(self, proj: _Project, mod: ModuleInfo) -> None:
        super().__init__(proj, mod)
        self.consumed: set[int] = set()  # value nodes already accounted for by a call

    def decorator(self, d: ast.expr) -> None:
        if isinstance(d, ast.Call):
            self.visit(d)
        else:  # @name applies name(func) at definition time
            self._call(d, d)

    def visit_FunctionDef(self, node: ast.FunctionDef | ast.AsyncFunctionDef) -> None:
        node_id = self._node_id(node.name)
        for d in node.decorator_list:
            entry = self._entry(d)
            if entry:
                kind, detail = entry
                ev = self.proj.evidence(self.mod, d)
                self.proj.result.entry_points.append(EntryPoint(node_id, kind, detail, ev))
        super().visit_FunctionDef(node)

    visit_AsyncFunctionDef = visit_FunctionDef

    def _entry(self, d: ast.expr) -> tuple[EntryKind, str] | None:
        """A decorator that makes a function a web route or a command-line command."""
        func = d.func if isinstance(d, ast.Call) else d
        if not isinstance(func, ast.Attribute | ast.Name):
            return None
        target = self.resolver().resolve(func)
        name = target[0] if target else ""
        attr = func.attr if isinstance(func, ast.Attribute) else func.id
        if isinstance(d, ast.Call) and attr in _ROUTE_ATTRS and d.args:
            path = d.args[0]
            if isinstance(path, ast.Constant) and isinstance(path.value, str):
                if path.value.startswith("/"):
                    methods = attr.upper() if attr not in ("route", "api_route") else ""
                    for kw in d.keywords:
                        if kw.arg == "methods" and isinstance(kw.value, ast.List | ast.Tuple):
                            methods = ",".join(
                                str(e.value) for e in kw.value.elts if isinstance(e, ast.Constant)
                            )
                    return EntryKind.HTTP, f"{methods or 'GET'} {path.value}"
        cli_lib = name.startswith(("ext:click.", "ext:typer.", "ext:click", "ext:typer"))
        if attr in ("command", "group") and (cli_lib or self._imports_cli()):
            return EntryKind.CLI, "command-line command"
        return None

    def _imports_cli(self) -> bool:
        return any(b[1].split(".")[0] in ("click", "typer") for b in self.mod.bindings.values())

    def visit_Call(self, node: ast.Call) -> None:
        func = node.func
        while isinstance(func, ast.Attribute):
            self.consumed.add(id(func.value))
            func = func.value
        self._call(node.func, node)
        self.generic_visit(node)

    def visit_Attribute(self, node: ast.Attribute) -> None:
        if id(node) not in self.consumed and isinstance(node.ctx, ast.Load):
            dotted = self._dotted(node)
            hit = fx.VALUES.get(dotted or "")
            if hit:
                self.proj.add_effect(
                    self.scope[-1], hit, dotted or "", self.proj.evidence(self.mod, node)
                )
        self.generic_visit(node)

    def visit_Subscript(self, node: ast.Subscript) -> None:
        dotted = self._dotted(node.value)
        if dotted == "os.environ":
            self.consumed.add(id(node.value))
            key = node.slice
            name = key.value if isinstance(key, ast.Constant) and isinstance(key.value, str) else ""
            effect = fx._ENV_OUT if isinstance(node.ctx, ast.Store | ast.Del) else fx._ENV_IN
            ev = self.proj.evidence(self.mod, node)
            self.proj.add_effect(self.scope[-1], effect, "os.environ", ev, name)
        self.generic_visit(node)

    def _dotted(self, expr: ast.expr) -> str | None:
        """``os.environ`` for an expression naming an outside module attribute, else None."""
        if isinstance(expr, ast.Name):
            if expr.id in self.types_stack[-1] or expr.id in self.mod.defs:
                return None
            b = self.mod.bindings.get(expr.id)
            if b is None:
                return None
            dotted = b[1] if b[0] == "module" else f"{b[1]}.{b[2]}"
            return None if self.proj.is_internal_name(dotted) else dotted
        if isinstance(expr, ast.Attribute):
            base = self._dotted(expr.value)
            return f"{base}.{expr.attr}" if base else None
        return None

    def _call(self, func: ast.expr, node: ast.AST) -> None:
        src = self.scope[-1]
        if isinstance(func, ast.Name) and func.id in BUILTINS and self._unbound(func.id):
            if isinstance(node, ast.Call):
                ev = self.proj.evidence(self.mod, node)
                if func.id == "open":
                    self.proj.add_effect(
                        src, fx.open_effect(node), "open", ev, fx.literal_arg(node) or ""
                    )
                elif func.id in fx.BUILTIN_CALLS:
                    self.proj.add_effect(src, fx.BUILTIN_CALLS[func.id], func.id, ev)
            return
        target = self.resolver().resolve(func)
        ev = self.proj.evidence(self.mod, node)
        self.proj.call_log.append(
            (
                self.mod.file.path,
                getattr(node, "lineno", 0),
                getattr(node, "col_offset", 0),
                _short(ast.unparse(func)),
                target[0] if target else None,
            )
        )
        if target is None:
            expr = ast.unparse(node) if isinstance(node, ast.Call) else ast.unparse(func)
            self.proj.result.unresolved.append(UnresolvedCall(src, _short(expr), ev))
            return
        if target[0] == "builtin":  # a method of a built-in value, like print(): left out
            return
        if target[0].startswith("ext:") and isinstance(node, ast.Call):
            self._effect(src, target[0][4:], node, ev)
        self.proj.add_edge(src, target[0], EdgeKind.CALLS, target[1], ev)

    def _effect(self, src: str, api: str, node: ast.Call, ev: Evidence) -> None:
        if api in ("argparse.ArgumentParser.add_argument",):
            names = [a.value for a in node.args if isinstance(a, ast.Constant)]
            if names:
                effect = (fx.C.INPUT, "in", "command-line option")
                self.proj.add_effect(src, effect, api, ev, " ".join(map(str, names)))
            return
        if api == "argparse.ArgumentParser":
            self.proj.result.entry_points.append(
                EntryPoint(src, EntryKind.CLI, "command-line parser (argparse)", ev)
            )
            return
        hit = fx.lookup(api)
        if hit:
            self.proj.add_effect(src, hit, api, ev, fx.literal_arg(node) or "")

    def _unbound(self, name: str) -> bool:
        return (
            name not in self.mod.defs
            and name not in self.mod.bindings
            and name not in self.defs_stack[-1]
            and name not in self.types_stack[-1]
        )


_ROUTE_ATTRS = frozenset(
    {"route", "get", "post", "put", "patch", "delete", "head", "options", "websocket", "api_route"}
)


def _is_main_guard(stmt: ast.stmt) -> bool:
    if not isinstance(stmt, ast.If) or not isinstance(stmt.test, ast.Compare):
        return False
    parts = [stmt.test.left, *stmt.test.comparators]
    names = {p.id for p in parts if isinstance(p, ast.Name)}
    consts = {p.value for p in parts if isinstance(p, ast.Constant)}
    return "__name__" in names and "__main__" in consts


def _has_main_guard(tree: ast.Module) -> bool:
    return any(_is_main_guard(s) for s in tree.body)


def _short(expr: str, limit: int = 120) -> str:
    """Shorten an expression: drop argument lists past the first call, cap the length."""
    return expr if len(expr) <= limit else expr[: limit - 1] + "…"


def _returns_only_self(func: ast.FunctionDef | ast.AsyncFunctionDef) -> bool:
    """Whether a method returns ``self`` on every return, and has at least one."""
    if not func.args.args:
        return False
    me = func.args.args[0].arg
    found = False
    todo: list[ast.AST] = list(func.body)
    while todo:
        n = todo.pop()
        if isinstance(n, ast.FunctionDef | ast.AsyncFunctionDef | ast.Lambda | ast.ClassDef):
            continue  # returns inside a nested function are its own
        if isinstance(n, ast.Return):
            if not (isinstance(n.value, ast.Name) and n.value.id == me):
                return False
            found = True
        if isinstance(n, ast.Yield | ast.YieldFrom):
            return False
        todo.extend(ast.iter_child_nodes(n))
    return found
