"""JavaScript and TypeScript adapter: modules, classes, functions, imports and calls.

Parses with tree-sitter (the JavaScript, TypeScript and TSX grammars). Code is parsed, never
run, installed or bundled.

Node ids follow the same shape as Python's, so the map and the rules need no change:
    module            ``components.Button``  (``src/components/Button.tsx``; ``src/`` and
                      ``lib/`` are dropped, dots inside a file name become ``_``)
    folder module     ``components``         (``components/index.ts`` is the folder itself)
    class / function  ``components.Button:Button.render``
    outside the repo  ``ext:react.useState``, ``ext:node:fs.readFile``

Call edges carry a confidence:
    exact    the callee is named directly or through an import or ``require``
    likely   a method found from ``this``, ``super`` or a value made with ``new``; a
             subclass or a reassignment could send the call elsewhere
Calls the adapter cannot name are reported as unresolved, never guessed. Calls of
JavaScript's own globals (``console.log``, ``JSON.parse``, ``Math.max``) are left out.
"""

from __future__ import annotations

import json
import posixpath
import re
from dataclasses import dataclass, field

from understanding.adapters import javascript_effects as fx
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

LANGUAGE = "javascript"
_JS = (".js", ".mjs", ".cjs", ".jsx")
_TS = (".ts", ".mts", ".cts")
_EXTS = _JS + _TS + (".tsx",)
_SRC_PREFIXES = ("src/", "lib/")
# installed dependencies and build output; vendored code is kept, since it ships with the package
_SKIP_PARTS = {"node_modules", "bower_components", "dist", "build", "coverage"}
_CONFIGS = {"package.json", "tsconfig.json", "jsconfig.json"}
_HTTP_VERBS = {"get", "post", "put", "patch", "delete", "all", "use", "route", "head", "options"}

# JavaScript's own globals: calls on them are part of the language, not the repo or a library
GLOBALS = frozenset(
    """Array ArrayBuffer Atomics BigInt Boolean DataView Date Error EvalError Float32Array
    Float64Array Int8Array Int16Array Int32Array Intl JSON Map Math Number Object Promise Proxy
    RangeError ReferenceError Reflect RegExp Set String Symbol SyntaxError TypeError URIError
    Uint8Array Uint8ClampedArray Uint16Array Uint32Array WeakMap WeakSet WeakRef URL
    URLSearchParams TextEncoder TextDecoder AbortController Blob FormData Headers Request
    Response Event EventTarget CustomEvent console isNaN isFinite parseInt parseFloat
    encodeURIComponent decodeURIComponent encodeURI decodeURI setTimeout clearTimeout
    setInterval clearInterval setImmediate clearImmediate queueMicrotask structuredClone
    requestAnimationFrame cancelAnimationFrame globalThis window document navigator location
    localStorage sessionStorage performance alert confirm prompt Buffer process require module
    exports __dirname __filename undefined NaN Infinity arguments AbortSignal ReadableStream
    WritableStream TransformStream File FileReader crypto atob btoa DOMException
    AggregateError MutationObserver IntersectionObserver ResizeObserver MessageChannel
    BroadcastChannel Worker EventSource CompressionStream DecompressionStream
    TextDecoderStream TextEncoderStream HTMLElement Image""".split()
)


def module_name(path: str) -> tuple[str, bool]:
    """Map a repo path to (dotted module id, is_folder_module)."""
    p = path
    for ext in sorted(_EXTS, key=len, reverse=True):
        if p.endswith(ext):
            p = p[: -len(ext)]
            break
    for prefix in _SRC_PREFIXES:
        if p.startswith(prefix):
            p = p[len(prefix) :]
            break
    parts = [s.replace(".", "_") or "_" for s in p.split("/")]
    is_pkg = parts[-1] == "index" and len(parts) > 1
    if is_pkg:
        parts = parts[:-1]
    return ".".join(parts), is_pkg


def _grammar(path: str):
    from tree_sitter import Language

    if path.endswith(".tsx"):
        import tree_sitter_typescript as ts

        return Language(ts.language_tsx())
    if path.endswith(_TS):
        import tree_sitter_typescript as ts

        return Language(ts.language_typescript())
    import tree_sitter_javascript as js

    return Language(js.language())


def _bundled(text: str) -> bool:
    """A large bundle or minified file: noise on the map. A small file written on one line
    is still read, since that is also how hand-hidden code looks."""
    lines = text.splitlines() or [""]
    return len(text) > 100_000 and len(text) / len(lines) > 400


@dataclass
class _Module:
    file: SourceFile
    name: str
    is_pkg: bool
    text: bytes
    lines: list[str]
    root: object = None
    defs: dict[str, str] = field(default_factory=dict)  # top-level name -> node id
    classes: dict[str, str] = field(default_factory=dict)  # class id -> base expression text
    bindings: dict[str, tuple] = field(default_factory=dict)  # local name -> import binding
    exports: dict[str, str] = field(default_factory=dict)  # exported name -> local name
    reexports: list[tuple[str, str | None, str | None]] = field(default_factory=list)
    # objects used as namespaces: `const api = {get() {}}`, `res.status = function`, and
    # `Foo.prototype.bar = function`: name -> {member: node id or local name}
    objects: dict[str, dict[str, str]] = field(default_factory=dict)
    commonjs: bool = False  # assigns module.exports: `require()` returns its default


class JavaScriptAdapter:
    language = LANGUAGE
    extensions = _EXTS

    def handles(self, path: str) -> bool:
        name = path.rsplit("/", 1)[-1]
        if name in _CONFIGS and not any(p in _SKIP_PARTS for p in path.split("/")[:-1]):
            return True  # read for path aliases and installed commands, not parsed as code
        if not path.endswith(_EXTS) or name.endswith((".d.ts", ".d.mts", ".d.cts")):
            return False
        if ".min." in name or any(p in _SKIP_PARTS for p in path.split("/")[:-1]):
            return False
        return True

    def parse(self, files: list[SourceFile]) -> ParseResult:
        try:
            import tree_sitter  # noqa: F401
        except ImportError:
            code = [f for f in files if f.path.endswith(_EXTS)]
            return ParseResult(
                errors=[
                    f"{len(code)} JavaScript/TypeScript files skipped: tree-sitter is not installed"
                ]
            )
        return _Project(files).run()


def not_code(path: str, text: str) -> bool:
    """A .ts file that is a Qt translation (XML), not TypeScript."""
    return path.endswith(".ts") and text.lstrip("\ufeff \t\r\n").startswith("<")


class _Project:
    def __init__(self, files: list[SourceFile]) -> None:
        self.result = ParseResult()
        self.nodes: dict[str, Node] = {}
        self.edges: dict[tuple, Edge] = {}
        self.effect_keys: set[tuple] = set()
        self.modules: dict[str, _Module] = {}
        self.by_path: dict[str, _Module] = {}
        self.aliases = _path_aliases(files)
        # every call site: (path, line, col, callee text, target: a node id, "builtin" or None)
        self.call_log: list[tuple[str, int, int, str, str | None]] = []
        from tree_sitter import Parser

        self.configs = [f for f in files if f.path.rsplit("/", 1)[-1] in _CONFIGS]
        for f in sorted(files, key=lambda f: f.path):
            if f in self.configs:
                continue
            text = f.content.decode("utf-8", errors="replace")
            if _bundled(text):
                self.result.errors.append(f"{f.path}: skipped, looks bundled or minified")
                continue
            if not_code(f.path, text):
                continue
            name, is_pkg = module_name(f.path)
            while name in self.modules:  # a.ts next to a/index.ts
                name += "_"
            raw = text.encode()
            tree = Parser(_grammar(f.path)).parse(raw)
            mod = _Module(f, name, is_pkg, raw, text.splitlines(), tree.root_node)
            if tree.root_node.has_error:
                self.result.errors.append(f"{f.path}: parse errors, some code may be missing")
            self.modules[name] = mod
            self.by_path[f.path] = mod

    def run(self) -> ParseResult:
        for mod in self.modules.values():
            self._add_module_node(mod)
            _Indexer(self, mod).run()
        for mod in self.modules.values():
            _Imports(self, mod).run()
        for mod in self.modules.values():
            _Calls(self, mod).run()
        package_entry_points(self.configs, self)
        self.result.nodes.extend(self.nodes.values())
        self.result.edges.extend(self.edges.values())
        return self.result

    # -- nodes, edges, effects -------------------------------------------------

    def _add_module_node(self, mod: _Module) -> None:
        parts = mod.name.split(".")
        parent = None
        for i in range(1, len(parts)):
            pkg = ".".join(parts[:i])
            if pkg in self.modules and self.modules[pkg].is_pkg:
                parent = pkg
        self.nodes[mod.name] = Node(
            id=mod.name,
            kind=NodeKind.PACKAGE if mod.is_pkg else NodeKind.MODULE,
            name=mod.name,
            path=mod.file.path,
            line_start=1,
            line_end=max(len(mod.lines), 1),
            parent=parent,
            language=LANGUAGE,
            doc=_leading_doc(mod, mod.root),
        )

    def evidence(self, mod: _Module, node) -> Evidence:
        line = node.start_point[0] + 1
        text = mod.lines[line - 1].strip() if 0 < line <= len(mod.lines) else ""
        return Evidence(mod.file.path, line, text[:200], mod.file.commit_sha)

    def add_external(self, package: str, member: str = "") -> str:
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

    def add_edge(self, src: str, dst: str, kind: EdgeKind, conf: Confidence, ev: Evidence) -> None:
        key = (src, dst, kind)
        if key not in self.edges:
            self.edges[key] = Edge(src, dst, kind, conf, ev)

    def add_effect(self, src: str, effect: fx.Effect, api: str, ev: Evidence, extra="") -> None:
        cat, direction, label = effect
        key = (src, cat, direction, ev.path, ev.line)
        if key in self.effect_keys:
            return
        self.effect_keys.add(key)
        detail = f"{label}: {extra}" if extra else label
        self.result.effects.append(Effect(src, cat, detail, ev, direction, api))

    # -- resolving -------------------------------------------------------------

    def resolve_spec(self, mod: _Module, spec: str) -> tuple[str, str] | None:
        """('module', id) for a file in the repo, ('ext', package) for a library."""
        if spec.startswith((".", "/")):
            base = posixpath.normpath(posixpath.join(posixpath.dirname(mod.file.path), spec))
            return self._file_module(base)
        for prefix, targets in self.aliases:
            star = prefix.endswith("*")
            if spec == prefix.rstrip("/*") or (star and spec.startswith(prefix[:-1])):
                rest = spec[len(prefix) - 1 :] if prefix.endswith("*") else ""
                for t in targets:
                    hit = self._file_module(posixpath.normpath(t.replace("*", rest)))
                    if hit:
                        return hit
        if spec.startswith("node:"):
            spec = spec[5:]
        parts = spec.split("/")
        package = "/".join(parts[:2]) if spec.startswith("@") else parts[0]
        return ("ext", package) if package else None

    def _file_module(self, base: str) -> tuple[str, str] | None:
        base = base.lstrip("./") if base.startswith("./") else base
        stem = base
        for ext in _EXTS:  # "./x.js" in TypeScript names "./x.ts"
            if stem.endswith(ext):
                stem = stem[: -len(ext)]
                break
        tries = [base, *(stem + e for e in _EXTS), *(f"{stem}/index{e}" for e in _EXTS)]
        for t in tries:
            if t in self.by_path:
                return ("module", self.by_path[t].name)
        return None

    def export_of(self, module: str, name: str, depth: int = 0) -> str | None:
        """The node id that `name` exported from `module` stands for, or None."""
        mod = self.modules.get(module)
        if mod is None or depth > 8:
            return None
        local = mod.exports.get(name)
        if local is not None:
            if local in mod.defs:
                return mod.defs[local]
            b = mod.bindings.get(local)
            if b is not None:
                return self.binding_target(b, depth + 1)
            return None
        for target, imported, exported in mod.reexports:
            if exported == name or (exported is None and imported is None and name != "default"):
                kind, tid = target.split("|", 1)
                if kind == "ext":
                    return self.add_external(tid, imported or name)
                if exported == name and imported is None:  # export * as name
                    return tid
                hit = self.export_of(tid, imported or name, depth + 1)
                if hit:
                    return hit
        if mod.commonjs and name != "default":  # module.exports = obj; require(m).name
            hit = self.object_member(module, mod.exports.get("default"), name)
            if hit:
                return hit
        if name in mod.defs and not mod.exports and not mod.reexports:
            return mod.defs[name]  # a script with no exports: its top-level names
        return None

    def object_member(self, module: str, local: str | None, attr: str) -> str | None:
        """`attr` of a module's namespace object `local` (`res.status`, `utils.isArray`)."""
        mod = self.modules.get(module)
        if mod is None or local is None:
            return None
        value = mod.objects.get(local, {}).get(attr)
        if value is None:
            return None
        if value in self.nodes:
            return value
        if value in mod.defs:
            return mod.defs[value]
        b = mod.bindings.get(value)
        return self.binding_target(b) if b is not None else None

    def binding_target(self, b: tuple, depth: int = 0) -> str | None:
        kind, target, name = b
        if kind == "global":
            return f"global:{target}"
        if kind == "ext":
            return self.add_external(target, name or "")
        if name is None:
            return target  # the module itself (namespace import or require)
        return self.export_of(target, name, depth)


def _path_aliases(files: list[SourceFile]) -> list[tuple[str, list[str]]]:
    """`compilerOptions.paths` from tsconfig.json / jsconfig.json, as (pattern, repo paths)."""
    out: list[tuple[str, list[str]]] = []
    for f in sorted(files, key=lambda f: f.path.count("/")):
        if f.path.rsplit("/", 1)[-1] not in ("tsconfig.json", "jsconfig.json"):
            continue
        data = _loose_json(f.content.decode("utf-8", errors="replace"))
        opts = data.get("compilerOptions") if isinstance(data, dict) else None
        if not isinstance(opts, dict):
            continue
        folder = posixpath.dirname(f.path)
        base = posixpath.normpath(posixpath.join(folder, str(opts.get("baseUrl") or ".")))
        paths = opts.get("paths")
        if isinstance(paths, dict):
            for pattern, targets in paths.items():
                if isinstance(targets, list):
                    out.append(
                        (pattern, [posixpath.join(base, t) for t in targets if isinstance(t, str)])
                    )
        if opts.get("baseUrl"):
            out.append(("*", [posixpath.join(base, "*")]))
    return out


def _loose_json(text: str) -> object:
    """tsconfig.json allows comments and trailing commas."""
    import re

    out, i, n = [], 0, len(text)
    while i < n:
        ch = text[i]
        if ch == '"':
            j = i + 1
            while j < n and text[j] != '"':
                j += 2 if text[j] == "\\" else 1
            out.append(text[i : j + 1])
            i = j + 1
        elif text.startswith("//", i):
            i = text.find("\n", i)
            i = n if i < 0 else i
        elif text.startswith("/*", i):
            i = text.find("*/", i)
            i = n if i < 0 else i + 2
        else:
            out.append(ch)
            i += 1
    try:
        return json.loads(re.sub(r",(\s*[}\]])", r"\1", "".join(out)))
    except ValueError:
        return None


def _text(mod: _Module, node) -> str:
    return mod.text[node.start_byte : node.end_byte].decode("utf-8", errors="replace")


def _string_value(mod: _Module, node) -> str | None:
    if node is None:
        return None
    if node.type == "string":
        return "".join(_text(mod, c) for c in node.named_children if c.type == "string_fragment")
    if node.type == "template_string" and not any(
        c.type == "template_substitution" for c in node.named_children
    ):
        return _text(mod, node)[1:-1]
    return None


def _leading_doc(mod: _Module, node) -> str | None:
    """The first paragraph of a /** doc comment */ right above a definition."""
    if node.type == "program":
        first = node.named_children[0] if node.named_children else None
        if first is None or first.type != "comment":
            return None
        c = first
    else:
        c = node.prev_named_sibling
        if node.parent is not None and node.parent.type == "export_statement":
            c = node.parent.prev_named_sibling
        if c is None or c.type != "comment":
            return None
    raw = _text(mod, c)
    if not raw.startswith("/**"):
        return None
    lines = [ln.strip().lstrip("*").strip() for ln in raw[3:-2].splitlines()]
    para: list[str] = []
    for ln in lines:
        if not ln:
            if para:
                break
            continue
        if ln.startswith("@"):
            break
        para.append(ln)
    return " ".join(para) or None


_FUNC_VALUES = {"arrow_function", "function_expression", "function", "generator_function"}
_CLASS_VALUES = {"class", "class_expression"}
_CJS = ("module.exports", "exports")
_LITERALS = {"string", "template_string", "array", "regex", "number"}
_CLASSES = {"class_declaration", "class", "class_expression", "abstract_class_declaration"}
_SCOPES = {
    "function_declaration",
    "generator_function_declaration",
    "method_definition",
    "arrow_function",
    "function_expression",
    "function",
    "generator_function",
}


class _Indexer:
    """Finds every function and class, and what each module exports."""

    def __init__(self, proj: _Project, mod: _Module) -> None:
        self.proj = proj
        self.mod = mod
        self.ids: dict[int, str] = {}  # tree node id -> node id, read by _Calls

    def run(self) -> None:
        self.proj.__dict__.setdefault("def_of", {})
        self.proj.__dict__.setdefault("owner_of", {})
        for stmt in self.mod.root.named_children:
            self._top(stmt)

    def _def(self, qual: str, kind: NodeKind, node, doc_node, parent: str) -> str:
        nid = f"{self.mod.name}:{qual}"
        while nid in self.proj.nodes:
            nid += "_"
        self.proj.nodes[nid] = Node(
            id=nid,
            kind=kind,
            name=qual.rsplit(".", 1)[-1],
            path=self.mod.file.path,
            line_start=node.start_point[0] + 1,
            line_end=node.end_point[0] + 1,
            parent=parent,
            language=LANGUAGE,
            doc=_leading_doc(self.mod, doc_node),
        )
        self.proj.def_of[(self.mod.file.path, node.start_byte, node.end_byte)] = nid
        return nid

    def _top(self, stmt, exported: bool = False, default: bool = False) -> None:
        mod = self.mod
        t = stmt.type
        if t == "export_statement":
            decl = stmt.child_by_field_name("declaration")
            value = stmt.child_by_field_name("value")
            is_default = any(c.type == "default" for c in stmt.children)
            src = stmt.child_by_field_name("source")
            if decl is not None:
                self._top(decl, exported=True, default=is_default)
            elif value is not None and is_default:
                value = _guarded_value(_unwrap(value))
                if value.type == "identifier":
                    mod.exports["default"] = _text(mod, value)
                elif value.type in _FUNC_VALUES | _CLASS_VALUES:
                    own = value.child_by_field_name("name")
                    name = _text(mod, own) if own is not None else "default"
                    self._named(value, name, stmt, stmt)
                    mod.exports["default"] = name
                elif value.type == "object":
                    self._object_literal("default", value, stmt)
                    mod.exports["default"] = "default"
            elif src is None:
                for clause in stmt.named_children:
                    if clause.type == "export_clause":
                        for spec in clause.named_children:
                            local = spec.child_by_field_name("name")
                            alias = spec.child_by_field_name("alias")
                            if local is not None:
                                mod.exports[_text(mod, alias or local)] = _text(mod, local)
            return
        if t in (
            "function_declaration",
            "generator_function_declaration",
            "class_declaration",
            "abstract_class_declaration",
        ):
            name_node = stmt.child_by_field_name("name")
            name = _text(mod, name_node) if name_node is not None else "default"
            self._named(stmt, name, stmt, stmt)
            if exported:
                mod.exports["default" if default else name] = name
            return
        if t in ("lexical_declaration", "variable_declaration"):
            for d in stmt.named_children:
                if d.type != "variable_declarator":
                    continue
                name_node = d.child_by_field_name("name")
                value = d.child_by_field_name("value")
                if name_node is None or name_node.type != "identifier":
                    continue
                name = _text(mod, name_node)
                value = _unwrap(value) if value is not None else None
                while value is not None and value.type == "assignment_expression":
                    # var app = exports = module.exports = {}
                    if _text(mod, value.child_by_field_name("left")) in _CJS:
                        mod.exports["default"] = name
                        mod.commonjs = True
                    value = _unwrap(value.child_by_field_name("right"))
                if value is not None and value.type in _FUNC_VALUES | _CLASS_VALUES:
                    self._named(value, name, stmt, stmt)
                elif value is not None and value.type == "object":
                    self._object_literal(name, value, stmt)
                elif value is not None and _text(mod, value).startswith("Object.create("):
                    mod.objects.setdefault(name, {})
                    args = value.child_by_field_name("arguments")
                    proto = (
                        _text(mod, args.named_children[0]) if args and args.named_children else ""
                    )
                    if proto.endswith(".prototype"):  # inherits from http.ServerResponse
                        mod.classes[f"{mod.name}:{name}"] = proto[: -len(".prototype")]
                if exported:
                    mod.exports[name] = name
            return
        if t == "expression_statement":
            self._commonjs(stmt.named_children[0] if stmt.named_children else None, stmt)

    def _commonjs(self, expr, stmt) -> None:
        """`module.exports = ...` and `exports.name = ...`."""
        mod = self.mod
        if expr is None or expr.type != "assignment_expression":
            return
        left, right = expr.child_by_field_name("left"), expr.child_by_field_name("right")
        target = _text(mod, left)
        right = _unwrap(right) if right is not None else None
        aliases: list[str] = []
        while right is not None and right.type == "assignment_expression":
            inner = _text(mod, right.child_by_field_name("left"))
            if inner in _CJS:  # exports = module.exports = ...
                target = "module.exports"
            else:  # res.contentType = res.type = function () {}
                aliases.append(target)
                target = inner
            right = _unwrap(right.child_by_field_name("right"))
        if right is None:
            return
        if target in _CJS:
            mod.commonjs = True
            if right.type == "identifier":
                mod.exports["default"] = _text(mod, right)
            elif right.type in _FUNC_VALUES | _CLASS_VALUES:
                self._named(right, "default", stmt, stmt)
                mod.exports["default"] = "default"
            elif right.type == "object":
                for prop in right.named_children:
                    self._object_member(prop, stmt)
            return
        for head in ("module.exports.", "exports."):
            if target.startswith(head) and "." not in target[len(head) :]:
                name = target[len(head) :]
                if right.type in _FUNC_VALUES | _CLASS_VALUES:
                    self._named(right, name, stmt, stmt)
                    mod.exports[name] = name
                elif right.type == "identifier":
                    mod.exports[name] = _text(mod, right)
                return
        # res.status = function () {}, Foo.prototype.bar = function () {}, Foo.make = () => {}
        parts = target.split(".")
        if left.type != "member_expression" or right.type not in _FUNC_VALUES:
            return
        if len(parts) == 3 and parts[1] == "prototype":
            owner, member = parts[0], parts[2]
        elif len(parts) == 2:
            owner, member = parts
        else:
            return
        if owner in mod.objects or mod.defs.get(owner, "").startswith(f"{mod.name}:"):
            self._member_fn(owner, member, right, stmt)
            nid = mod.objects.get(owner, {}).get(member)
            for other in aliases:
                o_owner, _, o_member = other.replace(".prototype.", ".").partition(".")
                if nid and o_owner == owner and o_member and "." not in o_member:
                    mod.objects[owner].setdefault(o_member, nid)

    def _member_fn(self, owner: str, member: str, fn, doc_node) -> None:
        mod = self.mod
        if member in mod.objects.get(owner, {}):
            return
        parent = mod.defs.get(owner, mod.name)
        nid = self._def(f"{owner}.{member}", NodeKind.FUNCTION, fn, doc_node, parent)
        mod.objects.setdefault(owner, {})[member] = nid
        self.proj.owner_of[nid] = f"{mod.name}:{owner}"
        self._nested(fn, f"{owner}.{member}", nid)

    def _object_literal(self, name: str, obj, stmt) -> None:
        """`const api = {get, post: send, put() {}}`: members that name functions."""
        mod = self.mod
        members = mod.objects.setdefault(name, {})
        for prop in obj.named_children:
            if prop.type == "shorthand_property_identifier":
                members[_text(mod, prop)] = _text(mod, prop)
            elif prop.type == "pair":
                key, value = prop.child_by_field_name("key"), prop.child_by_field_name("value")
                if key is None or value is None or key.type == "computed_property_name":
                    continue
                key_text = _text(mod, key).strip("'\"")
                value = _unwrap(value)
                if value.type == "identifier":
                    members[key_text] = _text(mod, value)
                elif value.type in _FUNC_VALUES:
                    self._member_fn(name, key_text, value, prop)
            elif prop.type == "method_definition":
                key = prop.child_by_field_name("name")
                if key is not None and key.type != "computed_property_name":
                    self._member_fn(name, _text(mod, key), prop, prop)

    def _object_member(self, prop, stmt) -> None:
        mod = self.mod
        if prop.type == "shorthand_property_identifier":
            name = _text(mod, prop)
            mod.exports[name] = name
        elif prop.type == "pair":
            key, value = prop.child_by_field_name("key"), prop.child_by_field_name("value")
            if key is None or value is None:
                return
            name = _text(mod, key).strip("'\"")
            value = _unwrap(value)
            if value.type == "identifier":
                mod.exports[name] = _text(mod, value)
            elif value.type in _FUNC_VALUES:
                self._named(value, name, prop, stmt)
                mod.exports[name] = name
        elif prop.type == "method_definition":
            key = prop.child_by_field_name("name")
            if key is not None:
                name = _text(mod, key)
                self._named(prop, name, prop, stmt)
                mod.exports[name] = name

    def _named(self, node, name: str, doc_node, stmt) -> None:
        """A top-level function or class and, for a class, its methods."""
        mod = self.mod
        is_class = node.type in _CLASS_VALUES | {"class_declaration", "abstract_class_declaration"}
        kind = NodeKind.CLASS if is_class else NodeKind.FUNCTION
        if name in mod.defs:
            return
        nid = self._def(name, kind, node, doc_node, mod.name)
        mod.defs[name] = nid
        if is_class:
            heritage = next((c for c in node.named_children if c.type == "class_heritage"), None)
            base = ""
            if heritage is not None:
                ext = next(
                    (c for c in heritage.named_children if c.type == "extends_clause"), heritage
                )
                vals = [c for c in ext.named_children if c.type != "type_arguments"]
                base = _text(mod, vals[0]) if vals else ""
            mod.classes[nid] = base
            body = node.child_by_field_name("body")
            for m in body.named_children if body is not None else []:
                self._member(m, name, nid)
        else:
            self._nested(node, name, nid)

    def _member(self, m, cls: str, cls_id: str) -> None:
        mod = self.mod
        name_node = m.child_by_field_name("name")
        if name_node is None:
            return
        if m.type == "method_definition":
            fn = m
        elif m.type in ("public_field_definition", "field_definition"):
            value = m.child_by_field_name("value")
            if value is None or _unwrap(value).type not in _FUNC_VALUES:
                return
            fn = _unwrap(value)
        else:
            return
        name = _text(mod, name_node).lstrip("#")
        nid = self._def(f"{cls}.{name}", NodeKind.FUNCTION, fn, m, cls_id)
        self._nested(fn, f"{cls}.{name}", nid)

    def _nested(self, fn, qual: str, parent: str) -> None:
        """Named functions declared inside a function, in any block or callback of it:
        `outer.inner`, like Python's."""
        body = fn.child_by_field_name("body")
        if body is None or body.type != "statement_block":
            return
        stack = list(reversed(body.named_children))
        while stack:
            stmt = stack.pop()
            if stmt.type in ("function_declaration", "generator_function_declaration"):
                n = stmt.child_by_field_name("name")
                if n is not None:
                    q = f"{qual}.{_text(self.mod, n)}"
                    nid = self._def(q, NodeKind.FUNCTION, stmt, stmt, parent)
                    self._nested(stmt, q, nid)
                continue
            if stmt.type in _CLASSES or stmt.type == "method_definition":
                continue
            if stmt.type == "variable_declarator":
                n = stmt.child_by_field_name("name")
                v = stmt.child_by_field_name("value")
                v = _unwrap(v) if v is not None else None
                if n is not None and n.type == "identifier" and v is not None:
                    if v.type in _FUNC_VALUES:
                        q = f"{qual}.{_text(self.mod, n)}"
                        nid = self._def(q, NodeKind.FUNCTION, v, stmt.parent, parent)
                        self._nested(v, q, nid)
                        continue
            stack.extend(reversed(stmt.named_children))


def _guarded_value(node):
    """`supported && function () {}`, `cond ? fn : null` -> the function, when there is one."""
    if node.type == "binary_expression":
        right = node.child_by_field_name("right")
        if right is not None and _unwrap(right).type in _FUNC_VALUES | _CLASS_VALUES:
            return _unwrap(right)
    if node.type == "ternary_expression":
        for part in ("consequence", "alternative"):
            branch = node.child_by_field_name(part)
            if branch is not None and _unwrap(branch).type in _FUNC_VALUES | _CLASS_VALUES:
                return _unwrap(branch)
    return node


def _unwrap(node):
    """`(x)`, `x as T`, `x satisfies T`, `x!` -> x."""
    while node is not None and node.type in (
        "parenthesized_expression",
        "as_expression",
        "satisfies_expression",
        "non_null_expression",
        "type_assertion",
    ):
        kids = [c for c in node.named_children if not c.type.endswith("type")]
        if not kids:
            break
        node = kids[0]
    return node


def _require_arg(mod: _Module, call) -> str | None:
    if call is None or call.type != "call_expression":
        return None
    fn = call.child_by_field_name("function")
    if fn is None or _text(mod, fn) != "require":
        return None
    args = call.child_by_field_name("arguments")
    first = args.named_children[0] if args is not None and args.named_children else None
    return _string_value(mod, first)


class _Imports:
    """`import`, `export ... from` and `require`: binds local names, adds import edges."""

    def __init__(self, proj: _Project, mod: _Module) -> None:
        self.proj = proj
        self.mod = mod

    def _target(self, spec: str, node) -> tuple[str, str] | None:
        hit = self.proj.resolve_spec(self.mod, spec)
        ev = self.proj.evidence(self.mod, node)
        if hit is None:
            self.proj.result.unresolved.append(
                UnresolvedCall(self.mod.name, f"import {spec!r}", ev)
            )
            return None
        kind, tid = hit
        dst = self.proj.add_external(tid) if kind == "ext" else tid
        if dst != self.mod.name:
            self.proj.add_edge(self.mod.name, dst, EdgeKind.IMPORTS, Confidence.EXACT, ev)
        return hit

    def run(self) -> None:
        mod = self.mod
        for stmt in mod.root.named_children:
            if stmt.type == "import_statement":
                self._import(stmt)
            elif stmt.type == "export_statement":
                src = stmt.child_by_field_name("source")
                spec = _string_value(mod, src)
                if spec is not None:
                    self._reexport(stmt, spec)
        # require() anywhere: `const x = require('y')`, `const {a} = require('y')`, bare
        for call in _walk(mod.root, "call_expression"):
            spec = _require_arg(mod, call)
            if spec is None:
                continue
            hit = self._target(spec, call)
            if hit is None:
                continue
            parent = call.parent
            if parent is not None and parent.type == "variable_declarator":
                name = parent.child_by_field_name("name")
                if name is None:
                    continue
                if name.type == "identifier":
                    self._bind(_text(mod, name), hit, None)
                elif name.type == "object_pattern":
                    for p in name.named_children:
                        if p.type == "shorthand_property_identifier_pattern":
                            self._bind(_text(mod, p), hit, _text(mod, p))
                        elif p.type == "pair_pattern":
                            k, v = p.child_by_field_name("key"), p.child_by_field_name("value")
                            if k is not None and v is not None and v.type == "identifier":
                                self._bind(_text(mod, v), hit, _text(mod, k))
            elif parent is not None and parent.type == "member_expression":
                # const f = require('x').f
                prop = parent.child_by_field_name("property")
                decl = parent.parent
                if prop is not None and decl is not None and decl.type == "variable_declarator":
                    name = decl.child_by_field_name("name")
                    if name is not None and name.type == "identifier":
                        self._bind(_text(mod, name), hit, _text(mod, prop))
        self._aliases()

    def _aliases(self) -> None:
        """Top-level `var basename = path.basename`: a second name for an imported member.
        Runs after the imports above it are bound; a name assigned twice is left alone."""
        mod = self.mod
        for stmt in mod.root.named_children:
            if stmt.type == "export_statement":
                stmt = stmt.child_by_field_name("declaration") or stmt
            if stmt.type not in ("lexical_declaration", "variable_declaration"):
                continue
            for d in stmt.named_children:
                name = d.child_by_field_name("name") if d.type == "variable_declarator" else None
                value = d.child_by_field_name("value") if name is not None else None
                value = _unwrap(value) if value is not None else None
                if name is not None and name.type == "object_pattern" and value is not None:
                    g = _text(mod, value)
                    if value.type in ("identifier", "member_expression") and (
                        g.split(".")[0] in GLOBALS and g.split(".")[0] not in mod.bindings
                    ):  # const { isArray } = Array
                        for p in name.named_children:
                            if p.type == "shorthand_property_identifier_pattern":
                                key = _text(mod, p)
                                mod.bindings.setdefault(key, ("global", f"{g}.{key}", None))
                    continue
                if name is None or name.type != "identifier" or value is None:
                    continue
                if value.type != "member_expression":
                    continue
                obj, prop = (
                    value.child_by_field_name("object"),
                    value.child_by_field_name("property"),
                )
                local = _text(mod, name)
                root = value
                while root.type == "member_expression":
                    root = root.child_by_field_name("object")
                if (
                    root is not None
                    and root.type == "identifier"
                    and _text(mod, root) in GLOBALS
                    and _text(mod, root) not in mod.bindings
                    and local not in mod.defs
                    and local not in mod.bindings
                ):  # const hasOwn = Object.prototype.hasOwnProperty
                    mod.bindings[local] = ("global", _text(mod, value), None)
                    continue
                if obj is None or prop is None or obj.type != "identifier":
                    continue
                b = mod.bindings.get(_text(mod, obj))
                if b is None or local in mod.defs or local in mod.bindings:
                    continue
                attr = _text(mod, prop)
                if b[0] == "ext":
                    mod.bindings[local] = ("ext", b[1], ".".join(x for x in (b[2], attr) if x))
                elif b[2] is None:  # a whole module: const helper = utils.helper
                    mod.bindings[local] = ("module", b[1], attr)

    def _bind(self, local: str, hit: tuple[str, str], name: str | None) -> None:
        kind, tid = hit
        if local not in self.mod.defs:
            self.mod.bindings[local] = ("ext" if kind == "ext" else "module", tid, name)

    def _import(self, stmt) -> None:
        mod = self.mod
        spec = _string_value(mod, stmt.child_by_field_name("source"))
        if spec is None:
            return
        hit = self._target(spec, stmt)
        if hit is None:
            return
        for clause in stmt.named_children:
            if clause.type != "import_clause":
                continue
            for c in clause.named_children:
                if c.type == "identifier":  # default import
                    self._bind(_text(mod, c), hit, "default" if hit[0] == "module" else None)
                elif c.type == "namespace_import":
                    ident = next((x for x in c.named_children if x.type == "identifier"), None)
                    if ident is not None:
                        self._bind(_text(mod, ident), hit, None)
                elif c.type == "named_imports":
                    for s in c.named_children:
                        if s.type != "import_specifier":
                            continue
                        name = s.child_by_field_name("name")
                        alias = s.child_by_field_name("alias")
                        if name is not None:
                            self._bind(_text(mod, alias or name), hit, _text(mod, name))

    def _reexport(self, stmt, spec: str) -> None:
        mod = self.mod
        hit = self._target(spec, stmt)
        if hit is None:
            return
        target = f"{hit[0]}|{hit[1]}"
        clause = next((c for c in stmt.named_children if c.type == "export_clause"), None)
        ns = next((c for c in stmt.named_children if c.type == "namespace_export"), None)
        if clause is not None:
            for s in clause.named_children:
                name = s.child_by_field_name("name")
                alias = s.child_by_field_name("alias")
                if name is not None:
                    mod.reexports.append((target, _text(mod, name), _text(mod, alias or name)))
        elif ns is not None:
            ident = next((x for x in ns.named_children if x.type == "identifier"), None)
            if ident is not None:
                mod.reexports.append((target, None, _text(mod, ident)))
        else:
            mod.reexports.append((target, None, None))  # export * from


def _binding_names(mod: _Module, node) -> list[str]:
    """The names a parameter or destructuring pattern binds (not its default values)."""
    t = node.type
    if t in ("identifier", "shorthand_property_identifier_pattern"):
        return [_text(mod, node)]
    if t in ("required_parameter", "optional_parameter"):
        pat = node.child_by_field_name("pattern")
        return _binding_names(mod, pat) if pat is not None else []
    if t in ("assignment_pattern", "object_assignment_pattern"):
        left = node.child_by_field_name("left")
        return _binding_names(mod, left) if left is not None else []
    if t == "pair_pattern":
        value = node.child_by_field_name("value")
        return _binding_names(mod, value) if value is not None else []
    if t in ("object_pattern", "array_pattern", "rest_pattern"):
        return [n for c in node.named_children for n in _binding_names(mod, c)]
    return []


def _walk(node, kind: str):
    stack = [node]
    while stack:
        n = stack.pop()
        if n.type == kind:
            yield n
        stack.extend(reversed(n.named_children))


class _Calls:
    """Walks each module, tracking which function the code is in, and names every call."""

    def __init__(self, proj: _Project, mod: _Module) -> None:
        self.proj = proj
        self.mod = mod
        self.scope: list[str] = [mod.name]
        self.cls: list[str | None] = [None]
        self.locals: list[dict[str, str | None]] = [{}]  # name -> type (class id) or None
        self.servers: dict[str, str] = {}  # names bound to express()/Router(): the factory

    def run(self) -> None:
        self._main_guard()
        self._visit(self.mod.root)

    def _main_guard(self) -> None:
        txt = self.mod.text
        if b"require.main === module" in txt or b"require.main == module" in txt:
            line = txt[: txt.find(b"require.main")].count(b"\n") + 1
            ev = Evidence(
                self.mod.file.path,
                line,
                self.mod.lines[line - 1].strip()[:200],
                self.mod.file.commit_sha,
            )
            self.proj.result.entry_points.append(
                EntryPoint(self.mod.name, EntryKind.MAIN, "runs as a script", ev)
            )

    # -- walking ---------------------------------------------------------------

    def _visit(self, root) -> None:
        """Walk the tree without recursion: deeply nested code must not overflow the stack."""
        stack: list = [root]
        while stack:
            node = stack.pop()
            if node is None:  # leaving a function or class
                self.scope.pop()
                self.cls.pop()
                self.locals.pop()
                continue
            kids = list(reversed(node.named_children))
            if node.type in _SCOPES or node.type in _CLASSES:
                key = (self.mod.file.path, node.start_byte, node.end_byte)
                nid = self.proj.def_of.get(key)
                if nid is not None:
                    is_class = self.proj.nodes[nid].kind == NodeKind.CLASS
                    self.scope.append(self.scope[-1] if is_class else nid)
                    owner = self.proj.owner_of.get(nid)
                    self.cls.append(nid if is_class else owner or self.cls[-1])
                elif node.type in _SCOPES:
                    # an unnamed callback: its calls belong to the function it is in
                    self.scope.append(self.scope[-1])
                    self.cls.append(self.cls[-1])
                else:
                    self.scope.append(self.scope[-1])
                    self.cls.append(None)
                self.locals.append({})
                if node.type in _SCOPES:
                    self._params(node)
                stack.append(None)
                stack.extend(kids)
                continue
            if node.type == "variable_declarator":
                self._declare(node)
            elif node.type == "call_expression":
                self._call(node)
            elif node.type == "new_expression":
                self._new(node)
            elif node.type == "member_expression":
                self._member_effect(node)
            stack.extend(kids)

    def _params(self, fn) -> None:
        params = fn.child_by_field_name("parameters") or fn.child_by_field_name("parameter")
        if params is None:
            return
        if params.type == "identifier":
            self.locals[-1][_text(self.mod, params)] = None
            return
        for p in params.named_children:
            names = _binding_names(self.mod, p)
            typ = None
            pat = p.child_by_field_name("pattern")
            if p.type == "required_parameter" and pat is not None and pat.type == "identifier":
                typ = self._annotated(p.child_by_field_name("type"))
            for name in names:
                self.locals[-1][name] = typ

    def _annotated(self, ann) -> str | None:
        """The type a TypeScript annotation names, when it is one we can use: a built-in
        (`string`, `Headers`, `string[]`) or a class of the repo."""
        if ann is None:
            return None
        t = ann.named_children[0] if ann.type == "type_annotation" and ann.named_children else ann
        if t.type == "predefined_type":
            word = _text(self.mod, t)
            return f"global:{word}" if word in ("string", "number", "boolean", "bigint") else None
        if t.type == "array_type":
            return "global:Array"
        if t.type == "generic_type":
            t = t.named_children[0] if t.named_children else t
        if t.type != "type_identifier":
            return None
        word = _text(self.mod, t)
        if word in self.mod.defs:
            node = self.proj.nodes.get(self.mod.defs[word])
            return node.id if node is not None and node.kind == NodeKind.CLASS else None
        b = self.mod.bindings.get(word)
        if b is not None:
            target = self.proj.binding_target(b)
            node = self.proj.nodes.get(target) if target else None
            return node.id if node is not None and node.kind == NodeKind.CLASS else None
        return f"global:{word}" if word in GLOBALS else None

    def _declare(self, d) -> None:
        name = d.child_by_field_name("name")
        value = d.child_by_field_name("value")
        if name is None:
            return
        if name.type != "identifier":
            if len(self.locals) > 1:
                for n in _binding_names(self.mod, name):
                    self.locals[-1][n] = None
            return
        local = _text(self.mod, name)
        typ = None
        const = d.parent is not None and _text(self.mod, d.parent).startswith("const")
        v = _unwrap(value) if value is not None else None
        if const:
            typ = self._annotated(d.child_by_field_name("type"))
            if typ is None and v is not None and v.type in _LITERALS:
                typ = f"global:{v.type}"
        if v is not None and v.type == "await_expression" and v.named_children:
            v = _unwrap(v.named_children[0])
        if v is not None and v.type == "new_expression":
            ctor = v.child_by_field_name("constructor")
            hit = self._resolve(ctor) if ctor is not None else None
            node = self.proj.nodes.get(hit[0]) if hit else None
            if node is not None and node.kind == NodeKind.CLASS:
                typ = node.id
            elif hit and hit[0].startswith(("global:", "ext:")) and const:
                typ = hit[0]  # new Map(), new Date(), new net.Socket()
        if v is not None and v.type == "call_expression":
            fn = v.child_by_field_name("function")
            hit = self._resolve(fn) if fn is not None else None
            if hit and hit[0].startswith("ext:") and fx.is_server_factory(hit[0][4:]):
                self.servers[local] = hit[0]
        if len(self.locals) > 1:
            self.locals[-1][local] = typ
        elif typ is not None:
            self.locals[0][local] = typ

    # -- resolving names ---------------------------------------------------------

    def _local(self, name: str) -> tuple[bool, str | None]:
        for frame in reversed(self.locals[1:]):
            if name in frame:
                return True, frame[name]
        if name in self.locals[0]:
            return True, self.locals[0][name]
        return False, None

    def _in_function(self, name: str) -> bool:
        return any(name in frame for frame in self.locals[1:])

    def _nested_def(self, name: str) -> str | None:
        for s in reversed(self.scope):
            cand = f"{s}.{name}" if ":" in s else None
            if cand and cand in self.proj.nodes:
                return cand
        return None

    def _resolve(self, fn, callee: bool = True) -> tuple[str, Confidence] | None:
        """(target id, confidence) for a callee expression, ('global', ...) for a built-in.
        With callee False the expression is the object of a longer chain (`this.app` in
        `this.app.get()`), so a value is not guessed to be an inherited method."""
        mod = self.mod
        fn = _unwrap(fn)
        if fn.type == "super":  # super(...) in a constructor
            if not self.cls[-1]:
                return None
            base = self.base_of(self.cls[-1])
            if base:
                return base, Confidence.LIKELY
            return self._outside_base(self.cls[-1])
        if fn.type == "call_expression":  # require('debug')('app'): calls what it returns
            spec = _require_arg(mod, fn)
            hit = self.proj.resolve_spec(mod, spec) if spec is not None else None
            if hit is None:
                return None
            if hit[0] == "ext":
                return self.proj.add_external(hit[1]), Confidence.EXACT
            t = self.proj.export_of(hit[1], "default")
            return (t, Confidence.EXACT) if t else None
        if fn.type == "identifier":
            name = _text(mod, fn)
            nested = self._nested_def(name)
            if nested:
                return nested, Confidence.EXACT
            if self._local(name)[0] and self._in_function(name):
                return None  # a parameter or local variable: its value is not known
            if name in mod.defs:
                return mod.defs[name], Confidence.EXACT
            b = mod.bindings.get(name)
            if b is not None:
                t = self.proj.binding_target(b)
                return (t, Confidence.EXACT) if t else None
            if name in GLOBALS or name in fx.GLOBAL_CALLS:
                return "global:" + name, Confidence.EXACT
            return None
        if fn.type == "member_expression":
            obj = _unwrap(fn.child_by_field_name("object"))
            prop = fn.child_by_field_name("property")
            if obj is None or prop is None:
                return None
            attr = _text(mod, prop).lstrip("#")
            if obj.type == "this" and self.cls[-1]:
                m = self.find_method(self.cls[-1], attr)
                if m:
                    return m, Confidence.LIKELY
                return self._inherited_outside(self.cls[-1], attr) if callee else None
            if obj.type == "super" and self.cls[-1]:
                base = self.base_of(self.cls[-1])
                m = self.find_method(base, attr) if base else None
                return (m, Confidence.LIKELY) if m else None
            if obj.type == "identifier":
                name = _text(mod, obj)
                if name in self.servers and attr in _HTTP_VERBS | {"listen"}:
                    server = self.servers[name][4:]
                    return self.proj.add_external(server.split(".")[0], attr), Confidence.LIKELY
                is_local, typ = self._local(name)
                if typ and typ.startswith("global:"):
                    return f"{typ}.{attr}", Confidence.EXACT  # chunks.push, date.getTime
                if typ and typ.startswith("ext:"):  # a library's class: sock.connect()
                    package, _, rest = typ[4:].partition(".")
                    member = f"{rest}.{attr}" if rest else attr
                    return self.proj.add_external(package, member), Confidence.LIKELY
                if typ:
                    m = self.find_method(typ, attr)
                    return (m, Confidence.LIKELY) if m else None
                if is_local and len(self.locals) > 1:
                    return None
                if name in mod.objects and name not in mod.bindings:
                    m = self.proj.object_member(mod.name, name, attr)
                    return (m, Confidence.EXACT) if m else None
                b = mod.bindings.get(name)
                if b is not None and b[0] == "module" and b[1] in self.proj.modules:
                    tm = self.proj.modules[b[1]]
                    local = tm.exports.get(b[2]) if b[2] else None
                    if b[2] is None and tm.commonjs:
                        local = tm.exports.get("default")
                    if local in tm.objects:
                        m = self.proj.object_member(tm.name, local, attr)
                        if m is None and b[2] is None:
                            m = self.proj.export_of(tm.name, attr)
                        return (m, Confidence.EXACT) if m else None
            if obj.type in _LITERALS:
                return f"global:{obj.type}.{attr}", Confidence.EXACT  # "a,b".split, [].map
            spec = _require_arg(mod, obj)
            if spec is not None:  # require('child_process').exec
                hit = self.proj.resolve_spec(mod, spec)
                if hit is None:
                    return None
                if hit[0] == "ext":
                    return self.proj.add_external(hit[1], attr), Confidence.EXACT
                t = self.proj.export_of(hit[1], attr)
                return (t, Confidence.EXACT) if t else None
            if obj.type == "call_expression":
                inner = obj.child_by_field_name("function")
                if inner is not None and _text(mod, inner) != "require":
                    r = self._resolve(inner)
                    if r and r[0].startswith("global:"):  # String(x).trim(), Object.keys(o).map
                        return f"{r[0]}().{attr}", Confidence.EXACT
            base = (
                self._resolve(obj, callee=False)
                if obj.type in ("identifier", "member_expression")
                else None
            )
            if base is None:
                return None
            bid = base[0]
            if bid.startswith("global:"):
                return f"{bid}.{attr}", Confidence.EXACT
            if bid.startswith("ext:"):
                pkg = bid[4:]
                top, _, rest = pkg.partition(".")
                if top.startswith("@") or "/" in top:
                    top = pkg.split(".")[0]
                return self.proj.add_external(top, f"{rest}.{attr}" if rest else attr), base[1]
            if bid in self.proj.modules:
                t = self.proj.export_of(bid, attr)
                return (t, Confidence.EXACT) if t else None
            node = self.proj.nodes.get(bid)
            if node is not None and node.kind == NodeKind.CLASS:
                m = self.find_method(bid, attr)  # a static method
                return (m, Confidence.EXACT) if m else None
            if node is not None and node.kind == NodeKind.FUNCTION:
                cand = f"{bid}.{attr}"
                return (cand, Confidence.EXACT) if cand in self.proj.nodes else None
            return None
        return None

    def _inherited_outside(self, cls_id: str, attr: str) -> tuple[str, Confidence] | None:
        """`this.emit()` in a class whose chain of bases ends in a library's class."""
        top, seen = cls_id, {cls_id}
        while (base := self.base_of(top)) and base not in seen:
            seen.add(base)
            top = base
        hit = self._outside_base(top)
        if hit is None:
            return None
        if hit[0].startswith("global:"):
            return f"{hit[0]}.{attr}", Confidence.LIKELY
        package, _, rest = hit[0][4:].partition(".")
        if package.startswith("@"):
            package, _, rest = hit[0][4:].partition(".")
        member = f"{rest}.{attr}" if rest else attr
        return self.proj.add_external(package, member), Confidence.LIKELY

    def _outside_base(self, cls_id: str) -> tuple[str, Confidence] | None:
        """The base class when it is a global (`Error`) or comes from a library."""
        mod = self.proj.modules.get(cls_id.split(":")[0])
        expr = mod.classes.get(cls_id) if mod else None
        if not expr:
            return None
        head = expr.split(".")[0]
        if head in mod.defs:
            return None
        if head in GLOBALS and head not in mod.bindings:
            return f"global:{expr}", Confidence.EXACT
        b = mod.bindings.get(head)
        if b is not None and b[0] == "ext":
            rest = expr[len(head) + 1 :]
            target = self.proj.add_external(b[1], ".".join(x for x in (b[2], rest) if x))
            return target, Confidence.EXACT
        return None

    def base_of(self, cls_id: str) -> str | None:
        mod = self.proj.modules.get(cls_id.split(":")[0])
        expr = mod.classes.get(cls_id) if mod else None
        if not expr:
            return None
        head, _, rest = expr.partition(".")
        if head in mod.defs and not rest:
            return mod.defs[head]
        b = mod.bindings.get(head)
        if b is None:
            return None
        t = self.proj.binding_target(b)
        if t and rest and t in self.proj.modules:
            t = self.proj.export_of(t, rest)
        if t and t in self.proj.nodes and self.proj.nodes[t].kind == NodeKind.CLASS:
            return t
        return None

    def find_method(self, cls_id: str, name: str, depth: int = 0) -> str | None:
        cand = f"{cls_id}.{name}"
        if cand in self.proj.nodes:
            return cand
        module, _, owner = cls_id.partition(":")
        mod = self.proj.modules.get(module)
        if mod is not None and owner in mod.objects:  # res.set = res.header = function
            hit = self.proj.object_member(module, owner, name)
            if hit:
                return hit
        if depth > 8:
            return None
        base = self.base_of(cls_id)
        return self.find_method(base, name, depth + 1) if base else None

    # -- calls ---------------------------------------------------------------------

    def _call(self, call) -> None:
        mod = self.mod
        fn = call.child_by_field_name("function")
        if fn is None or fn.type == "import":
            return
        if _text(mod, fn) == "require":
            return
        src = self.scope[-1]
        ev = self.proj.evidence(mod, call)
        self._route(src, fn, call, ev)
        target = self._resolve(fn)
        self._log(call, fn, target)
        if target is None:
            self.proj.result.unresolved.append(UnresolvedCall(src, _short(_text(mod, call)), ev))
            return
        tid = target[0]
        if tid.startswith("global:"):
            api = tid[7:]
            hit = fx.lookup(api)
            if hit:
                self.proj.add_effect(src, hit, api, ev, fx.literal_arg(mod.text, call) or "")
            return
        if tid.startswith("ext:"):
            api = tid[4:]
            hit = fx.lookup(api)
            if hit:
                self.proj.add_effect(src, hit, api, ev, fx.literal_arg(mod.text, call) or "")
            self._cli(src, api, ev)
        self.proj.add_edge(src, tid, EdgeKind.CALLS, target[1], ev)

    def _log(self, node, fn, target, prefix: str = "") -> None:
        tid = target[0] if target else None
        if tid and tid.startswith("global:"):
            tid = "builtin"
        self.proj.call_log.append(
            (
                self.mod.file.path,
                node.start_point[0] + 1,
                node.start_point[1],
                prefix + _short(_text(self.mod, fn)),
                tid,
            )
        )

    def _new(self, node) -> None:
        ctor = node.child_by_field_name("constructor")
        if ctor is None:
            return
        src = self.scope[-1]
        ev = self.proj.evidence(self.mod, node)
        target = self._resolve(ctor)
        self._log(node, ctor, target, "new ")
        if target is None:
            self.proj.result.unresolved.append(
                UnresolvedCall(src, _short(_text(self.mod, node)), ev)
            )
            return
        tid = target[0]
        api = tid.split(":", 1)[1] if tid.startswith(("ext:", "global:")) else ""
        hit = fx.lookup(api) if api else None
        if hit:
            self.proj.add_effect(src, hit, api, ev, fx.literal_arg(self.mod.text, node) or "")
        if tid.startswith("ext:"):
            self._cli(src, api, ev)
        if not tid.startswith("global:"):
            self.proj.add_edge(src, tid, EdgeKind.CALLS, target[1], ev)

    def _member_effect(self, node) -> None:
        """`process.env.X`, `process.argv`: values read, not calls."""
        txt = _text(self.mod, node)
        if not txt.startswith(("process.env", "process.argv")):
            return
        if node.parent is not None and node.parent.type == "member_expression":
            return  # only the outermost
        ev = self.proj.evidence(self.mod, node)
        if txt.startswith("process.env"):
            is_out = (
                node.parent is not None
                and node.parent.type == "assignment_expression"
                and node.parent.child_by_field_name("left") == node
            )
            name = txt[len("process.env.") :] if txt.startswith("process.env.") else ""
            self.proj.add_effect(
                self.scope[-1], fx.ENV_OUT if is_out else fx.ENV_IN, "process.env", ev, name
            )
        else:
            self.proj.add_effect(self.scope[-1], fx.INPUT, "process.argv", ev)

    def _route(self, src: str, fn, call, ev: Evidence) -> None:
        """`app.get('/path', handler)` on an express/fastify/koa-router server."""
        if fn.type != "member_expression":
            return
        obj = fn.child_by_field_name("object")
        prop = fn.child_by_field_name("property")
        if obj is None or prop is None or obj.type != "identifier":
            return
        if _text(self.mod, obj) not in self.servers or _text(self.mod, prop) not in _HTTP_VERBS:
            return
        args = call.child_by_field_name("arguments")
        first = args.named_children[0] if args is not None and args.named_children else None
        path = _string_value(self.mod, first)
        if path is None or not path.startswith("/"):
            return
        verb = _text(self.mod, prop).upper()
        handler = args.named_children[-1]
        hid = None
        if handler.type == "identifier":
            r = self._resolve(handler)
            hid = r[0] if r and not r[0].startswith(("ext:", "global:")) else None
        self.proj.result.entry_points.append(
            EntryPoint(hid or src, EntryKind.HTTP, f"{verb} {path}", ev)
        )

    def _cli(self, src: str, api: str, ev: Evidence) -> None:
        if api in fx.CLI_PARSERS:
            self.proj.result.entry_points.append(
                EntryPoint(src, EntryKind.CLI, f"command-line parser ({api.split('.')[0]})", ev)
            )


def _short(expr: str, limit: int = 120) -> str:
    expr = " ".join(expr.split())
    return expr if len(expr) <= limit else expr[: limit - 1] + "…"


def package_entry_points(files: list[SourceFile], proj: _Project) -> None:
    """`bin` scripts in package.json are commands installed with the package."""
    for f in files:
        if f.path.rsplit("/", 1)[-1] != "package.json":
            continue
        try:
            data = json.loads(f.content)
        except (ValueError, UnicodeDecodeError):
            continue
        if not isinstance(data, dict):
            continue
        folder = posixpath.dirname(f.path)
        bins = data.get("bin")
        if isinstance(bins, str):
            bins = {str(data.get("name", "bin")): bins}
        if not isinstance(bins, dict):
            continue
        text = f.content.decode("utf-8", errors="replace")
        for name, rel in bins.items():
            if not isinstance(rel, str):
                continue
            mod = proj.by_path.get(posixpath.normpath(posixpath.join(folder, rel)))
            if mod is None:
                continue
            line = next((i + 1 for i, ln in enumerate(text.splitlines()) if f'"{rel}"' in ln), 1)
            ev = Evidence(f.path, line, text.splitlines()[line - 1].strip()[:200], f.commit_sha)
            proj.result.entry_points.append(
                EntryPoint(mod.name, EntryKind.SCRIPT, f"command '{name}'", ev)
            )


_TEXT_NODES = {"string", "template_string", "regex", "comment", "jsx_text", "string_fragment"}


def text_spans(path: str, text: str, special: re.Pattern[str]) -> dict[int, tuple[str, str]]:
    """Lines of a JavaScript/TypeScript file whose special characters all sit inside text (a
    string, template, regex, comment or JSX text), with the kind of text and the text itself.
    The rules read this to tell a zero-width joiner in a message from one hidden in code."""
    try:
        from tree_sitter import Parser
    except ImportError:
        return {}
    raw = text.encode()
    root = Parser(_grammar(path)).parse(raw).root_node
    ranges: list[tuple[int, int, str, object]] = []
    stack = [root]
    while stack:
        n = stack.pop()
        if n.type in _TEXT_NODES:
            kind = {"comment": "comment", "regex": "regex"}.get(n.type, "string")
            ranges.append((n.start_byte, n.end_byte, kind, n))
            continue
        stack.extend(n.children)
    ranges.sort(key=lambda r: r[0])
    out: dict[int, tuple[str, str]] = {}
    bad: set[int] = set()
    for m in special.finditer(text):
        at = len(text[: m.start()].encode())
        line = text.count("\n", 0, m.start()) + 1
        hit = next((r for r in ranges if r[0] <= at < r[1]), None)
        if hit is None:
            bad.add(line)
        elif line not in out:
            body = raw[hit[0] : hit[1]].decode("utf-8", errors="replace")
            out[line] = (hit[2], body)
    for line in bad:
        out.pop(line, None)
    return out
