"""The Java adapter: packages, classes, interfaces, enums and records, their methods and
constructors, imports and calls, read with tree-sitter. Nothing is compiled or run.

Each ``.java`` file is a module named by its package and file name; the package prefix the whole
repo shares is cut down to its last part, so ``com/google/gson/internal/Excluder.java`` is
``gson.internal.Excluder``. A class is ``module:Class`` and its methods ``module:Class.method``
(constructors are ``Class.constructor``). Java says the type of every variable, so a method
call is named from the declared type of what it is called on: a field, a parameter, a local
variable, ``this`` or ``super``, or a class name for a static method, looking up through
superclasses in the repo. Overloads share one building, named after the first one.
"""

from __future__ import annotations

import posixpath

from understanding.adapters import _treesitter as ts
from understanding.adapters.base import ParseResult, SourceFile
from understanding.schema import Confidence, EdgeKind, EntryKind, NodeKind

LANGUAGE = "java"
_SKIP_PARTS = {"target", "build", ".git", "node_modules", ".gradle"}
_CLASSES = {
    "class_declaration",
    "interface_declaration",
    "enum_declaration",
    "record_declaration",
    "annotation_type_declaration",
}
_LANG = set(
    """String Object System Math Integer Long Double Float Boolean Character Byte Short
    StringBuilder StringBuffer Thread Runtime Class Enum Iterable Comparable Runnable Exception
    RuntimeException Error Throwable IllegalArgumentException IllegalStateException
    NullPointerException UnsupportedOperationException Number Void CharSequence Record
    AutoCloseable Override Deprecated SuppressWarnings FunctionalInterface ProcessBuilder
    ClassLoader Process""".split()
)

EFFECTS: dict[str, ts.EffectSpec] = {
    "java.lang.System.getenv": ts.ENV_IN,
    "java.lang.System.getProperty": ts.ENV_IN,
    "java.lang.System.setProperty": ts.ENV_OUT,
    "java.lang.ProcessBuilder": ts.PROC,
    "java.lang.ProcessBuilder.start": ts.PROC,
    "java.lang.Runtime.exec": ts.PROC,
    "java.lang.Class.forName": ts.CODE,
    **{
        f"java.nio.file.Files.{f}": ts.READ
        for f in "readAllBytes readAllLines readString lines newBufferedReader newInputStream "
        "list walk exists".split()
    },
    **{
        f"java.nio.file.Files.{f}": ts.WRITE
        for f in "write writeString delete deleteIfExists createDirectories createDirectory "
        "createFile copy move newBufferedWriter newOutputStream createTempFile".split()
    },
    "java.io.FileInputStream": ts.READ,
    "java.io.FileReader": ts.READ,
    "java.io.RandomAccessFile": ts.READ,
    "java.io.FileOutputStream": ts.WRITE,
    "java.io.FileWriter": ts.WRITE,
    "java.io.PrintWriter": ts.WRITE,
    "java.io.File.delete": ts.WRITE,
    "java.io.File.mkdirs": ts.WRITE,
    "java.net.URL.openConnection": ts.NET_OUT,
    "java.net.URL.openStream": ts.NET_OUT,
    "java.net.Socket": ts.NET_OUT,
    "java.net.ServerSocket": ts.SERVE,
    "java.net.http.HttpClient.send": ts.NET_OUT,
    "java.net.http.HttpClient.sendAsync": ts.NET_OUT,
    "java.util.Scanner": ts.INPUT,
}
_HTTP_ANN = {
    "GetMapping": "GET",
    "PostMapping": "POST",
    "PutMapping": "PUT",
    "PatchMapping": "PATCH",
    "DeleteMapping": "DELETE",
    "RequestMapping": "ANY",
    "GET": "GET",
    "POST": "POST",
    "PUT": "PUT",
    "DELETE": "DELETE",
}


def _src_rel(path: str) -> str:
    for marker in ("src/main/java/", "src/test/java/", "src/java/", "src/"):
        i = path.find(marker)
        if i >= 0 and (i == 0 or path[i - 1] == "/"):
            return path[i + len(marker) :]
    return path


class JavaAdapter:
    language = LANGUAGE
    extensions = (".java",)

    def handles(self, path: str) -> bool:
        parts = path.split("/")
        if any(p in _SKIP_PARTS for p in parts[:-1]):
            return False
        return path.endswith(".java") and parts[-1] not in ("package-info.java",
                                                            "module-info.java")  # fmt: skip

    def parse(self, files: list[SourceFile]) -> ParseResult:
        try:
            import tree_sitter  # noqa: F401
            import tree_sitter_java  # noqa: F401
        except ImportError:
            return ParseResult(
                errors=[f"{len(files)} Java files skipped: tree-sitter-java is not installed"]
            )
        return _Project(files).run()


def _type_name(node) -> str | None:
    """A type's simple name: ``List<Foo>`` is List, ``a.b.Foo`` is Foo, ``Foo[]`` is None."""
    while node is not None and node.type == "generic_type":
        node = node.named_children[0] if node.named_children else None
    if node is None:
        return None
    if node.type == "type_identifier":
        return node.text.decode()
    if node.type == "scoped_type_identifier":
        last = [c for c in node.named_children if c.type == "type_identifier"]
        return last[-1].text.decode() if last else None
    return None


class _Class:
    def __init__(self, fqn: str, node_id: str, mod: ts.Module, node, outer: _Class | None):
        self.fqn, self.id, self.mod, self.node, self.outer = fqn, node_id, mod, node, outer
        self.methods: dict[str, str] = {}
        self.returns: dict[str, object] = {}  # method -> its return type node
        self.fields: dict[str, object] = {}
        self.supers: list[object] = []  # type nodes of extends/implements
        self.kind = node.type


class _Project:
    def __init__(self, files: list[SourceFile]) -> None:
        import tree_sitter_java
        from tree_sitter import Language

        self.g = ts.Graph(LANGUAGE)
        lang = Language(tree_sitter_java.language())
        self.mods = ts.parse_files(files, lang, lambda p: (p, False), self.g)
        self.pkg_of: dict[str, str] = {}  # module -> package name
        for m in self.mods:
            pkg = next((c for c in m.root.named_children if c.type == "package_declaration"), None)
            name = ""
            if pkg is not None:
                ident = next((c for c in pkg.named_children if "identifier" in c.type), None)
                name = ts.text(m, ident) if ident is not None else ""
            self.pkg_of[m.file.path] = name
        self._name_modules()
        self.classes: dict[str, _Class] = {}  # fully qualified name -> class
        self.packages: dict[str, dict[str, str]] = {}  # package -> simple name -> fqn

    def _name_modules(self) -> None:
        full = {}
        for m in self.mods:
            pkg = self.pkg_of[m.file.path]
            stem = posixpath.basename(m.file.path)[: -len(".java")]
            parts = (pkg.split(".") if pkg else _src_rel(m.file.path).split("/")[:-1]) + [stem]
            full[m.file.path] = parts
        # the package prefix nearly every file shares (a stray example package doesn't count)
        from collections import Counter

        heads = [tuple(parts[:-1]) for path, parts in full.items() if self.pkg_of[path]]
        shared: tuple[str, ...] = ()
        for k in range(1, max((len(h) for h in heads), default=0) + 1):
            top = Counter(h[:k] for h in heads if len(h) >= k).most_common(1)
            if not top or top[0][1] < 0.9 * len(heads):
                break
            shared = top[0][0]
        cut = max(0, len(shared) - 1)
        taken: set[str] = set()
        for m in self.mods:
            parts = full[m.file.path]
            name = ts.dotted(parts[cut:] if tuple(parts[: len(shared)]) == shared else parts)
            while name in taken:
                name += "_"
            taken.add(name)
            m.id = name

    # ---- pass 1: classes ------------------------------------------------------------------
    def run(self) -> ParseResult:
        for m in self.mods:
            self.g.module(m)
            for top in m.root.named_children:
                if top.type in _CLASSES:
                    self._class(m, top, None, self.pkg_of[m.file.path], "")
        for m in self.mods:
            self._imports(m)
        for c in list(self.classes.values()):
            self._bodies(c)
        return self.g.finish()

    def _doc(self, m: ts.Module, node) -> str | None:
        return ts.comment_doc(m, node, ("/**",))

    def _class(self, m: ts.Module, node, outer: _Class | None, pkg: str, prefix: str) -> None:
        name_node = node.child_by_field_name("name")
        if name_node is None:
            return
        name = name_node.text.decode()
        qual = prefix + name
        parent = outer.id if outer else m.id
        nid = self.g.define(m, qual, NodeKind.CLASS, node, parent, self._doc(m, node))
        fqn = (outer.fqn + "." if outer else (pkg + "." if pkg else "")) + name
        cls = _Class(fqn, nid, m, node, outer)
        self.classes[fqn] = cls
        if outer is None:
            self.packages.setdefault(pkg, {})[name] = fqn
        for key in ("superclass", "interfaces"):
            sup = node.child_by_field_name(key)
            if sup is not None:
                cls.supers += [
                    t
                    for t in ts.walk(sup)
                    if t.type in ("type_identifier", "scoped_type_identifier")
                    and (t.parent is None or t.parent.type != "scoped_type_identifier")
                ]
        if node.type == "interface_declaration":
            ext = next((c for c in node.named_children if c.type == "extends_interfaces"), None)
            if ext is not None:
                cls.supers += [t for t in ts.walk(ext) if t.type == "type_identifier"]
        body = node.child_by_field_name("body")
        if node.type == "record_declaration":
            params = node.child_by_field_name("parameters")
            for p in params.named_children if params is not None else []:
                pn = p.child_by_field_name("name")
                if pn is not None:
                    cls.fields[pn.text.decode()] = p.child_by_field_name("type")
        for item in _members(body):
            t = item.type
            if t in (
                "method_declaration",
                "constructor_declaration",
                "compact_constructor_declaration",
            ):
                mname = (
                    "constructor"
                    if t != "method_declaration"
                    else item.child_by_field_name("name").text.decode()
                )
                if mname in cls.methods:
                    continue  # an overload: the first one stands for all
                mid = self.g.define(m, f"{qual}.{mname}", NodeKind.FUNCTION, item, nid,
                                    self._doc(m, item))  # fmt: skip
                cls.methods[mname] = mid
                cls.returns[mname] = item.child_by_field_name("type")
            elif t == "field_declaration" or t == "constant_declaration":
                typ = item.child_by_field_name("type")
                for d in item.children_by_field_name("declarator"):
                    dn = d.child_by_field_name("name")
                    if dn is not None:
                        cls.fields[dn.text.decode()] = typ
            elif t in _CLASSES:
                self._class(m, item, cls, pkg, qual + ".")
            elif t == "enum_constant":
                cls.fields[item.child_by_field_name("name").text.decode()] = None

    # ---- pass 2: imports ------------------------------------------------------------------
    def _imports(self, m: ts.Module) -> None:
        single: dict[str, str] = {}  # simple name -> fqn
        statics: dict[str, str] = {}  # member -> owner fqn
        stars: list[str] = []
        for top in m.root.named_children:
            if top.type != "import_declaration":
                continue
            raw = ts.text(m, top)
            is_static = any(c.type == "static" for c in top.children)
            name = raw.removeprefix("import").strip().removeprefix("static").strip().rstrip(";")
            name = "".join(name.split())
            ev = self.g.evidence(m, top)
            if name.endswith(".*"):
                base = name[:-2]
                if is_static:
                    stars.append("static:" + base)
                else:
                    stars.append(base)
                target = self._module_for(base) or self.g.external(base)
            elif is_static:
                owner, _, member = name.rpartition(".")
                statics[member] = owner
                target = self._module_for(owner) or self.g.external(owner)
            else:
                single[name.rsplit(".", 1)[-1]] = name
                target = self._module_for(name) or self.g.external(*_split(name))
            if target != m.id:
                self.g.edge(m.id, target, EdgeKind.IMPORTS, Confidence.EXACT, ev)
        m.extra.update(single=single, statics=statics, stars=stars)

    def _module_for(self, fqn: str) -> str | None:
        cls = self.classes.get(fqn)
        return cls.mod.id if cls else None

    def resolve_type(self, simple: str, m: ts.Module, where: _Class | None) -> str | None:
        """The fully qualified name a simple type name means in M, inside class WHERE."""
        c = where
        while c is not None:  # nested classes, then the classes around
            for inner_fqn in (f"{c.fqn}.{simple}",):
                if inner_fqn in self.classes:
                    return inner_fqn
            for sup in self.supers_of(c):
                if f"{sup.fqn}.{simple}" in self.classes:
                    return f"{sup.fqn}.{simple}"
            c = c.outer
        if simple in m.extra.get("single", {}):
            return m.extra["single"][simple]
        pkg = self.pkg_of[m.file.path]
        if simple in self.packages.get(pkg, {}):
            return self.packages[pkg][simple]
        for star in m.extra.get("stars", []):
            if not star.startswith("static:") and simple in self.packages.get(star, {}):
                return self.packages[star][simple]
            if star.startswith("static:") and f"{star[7:]}.{simple}" in self.classes:
                return f"{star[7:]}.{simple}"
        if simple in _LANG:
            return "java.lang." + simple
        return None

    def supers_of(self, cls: _Class, depth: int = 0) -> list[_Class]:
        out: list[_Class] = []
        if depth > 8:
            return out
        for t in cls.supers:
            name = _type_name(t)
            fqn = self.resolve_type(name, cls.mod, cls.outer) if name else None
            sup = self.classes.get(fqn or "")
            if sup is not None and sup is not cls:
                out.append(sup)
                out += self.supers_of(sup, depth + 1)
        return out

    def outside_super(self, cls: _Class) -> str | None:
        """The first library class among CLS's superclasses (not interfaces), if any."""
        for k in [cls, *self.supers_of(cls)]:
            sup = k.node.child_by_field_name("superclass")
            if sup is None:
                continue
            t = next((x for x in ts.walk(sup) if x.type in ("type_identifier",)), None)
            fqn = self.resolve_type(t.text.decode(), k.mod, k.outer) if t is not None else None
            if fqn and fqn not in self.classes:
                return fqn
        return None

    def method(self, cls: _Class, name: str) -> str | None:
        found = self.method_owner(cls, name)
        return found.methods[name] if found else None

    def method_owner(self, cls: _Class, name: str) -> _Class | None:
        if name in cls.methods:
            return cls
        for sup in self.supers_of(cls):
            if name in sup.methods:
                return sup
        return None

    # ---- pass 3: calls --------------------------------------------------------------------
    def _bodies(self, cls: _Class) -> None:
        body = cls.node.child_by_field_name("body")
        for item in _members(body):
            t = item.type
            if t in (
                "method_declaration",
                "constructor_declaration",
                "compact_constructor_declaration",
            ):
                mname = (
                    "constructor"
                    if t != "method_declaration"
                    else item.child_by_field_name("name").text.decode()
                )
                src = cls.methods.get(mname, cls.id)
                _Body(self, cls, item, src).run()
                self._entries(cls, item, src, mname)
            elif t in ("field_declaration", "static_initializer", "constant_declaration"):
                _Body(self, cls, item, cls.id).run()

    def _entries(self, cls: _Class, item, src: str, mname: str) -> None:
        m = cls.mod
        mods = next((c for c in item.children if c.type == "modifiers"), None)
        modtext = ts.text(m, mods) if mods is not None else ""
        if mname == "main" and "static" in modtext and "public" in modtext:
            self.g.entry(m, src, EntryKind.MAIN, "runs as a program (main)", item)
        for ann in ts.walk(mods) if mods is not None else []:
            if ann.type not in ("annotation", "marker_annotation"):
                continue
            aname = ann.child_by_field_name("name")
            key = ts.text(m, aname).rsplit(".", 1)[-1] if aname is not None else ""
            if key in _HTTP_ANN:
                args = ann.child_by_field_name("arguments")
                route = ""
                if args is not None:
                    s = next((x for x in ts.walk(args) if x.type == "string_literal"), None)
                    route = ts.text(m, s).strip('"') if s is not None else ""
                self.g.entry(m, src, EntryKind.HTTP, f"{_HTTP_ANN[key]} {route or '/'}", item)
        if mname == "call" or mname == "run":
            cmods = next((c for c in cls.node.children if c.type == "modifiers"), None)
            if cmods is not None and "@Command" in ts.text(m, cmods):
                self.g.entry(m, src, EntryKind.CLI, "command-line command (picocli)", item)


def _members(body) -> list:
    if body is None:
        return []
    out = []
    for c in body.named_children:
        if c.type == "enum_body_declarations":
            out += c.named_children
        else:
            out.append(c)
    return out


def _typed(p: _Project, where: _Class, typ) -> tuple[_Class | None, str | None]:
    """A type node written in class WHERE, as (repo class, fqn)."""
    name = _type_name(typ)
    if not name:
        return None, None
    fqn = p.resolve_type(name, where.mod, where)
    return p.classes.get(fqn or ""), fqn


_OBJECT = {"toString", "equals", "hashCode", "getClass", "clone", "finalize", "notify",
           "notifyAll", "wait", "name", "ordinal", "values", "valueOf", "compareTo"}  # fmt: skip


def _split(fqn: str) -> tuple[str, str]:
    """An outside class's package and the rest: java.util.Map.Entry -> (java.util, Map.Entry)."""
    parts = fqn.split(".")
    for i, p in enumerate(parts):
        if p[:1].isupper():
            return ".".join(parts[:i]) or p, ".".join(parts[i:])
    return fqn, ""


class _Body:
    """The calls inside one method, constructor or field initializer."""

    def __init__(self, proj: _Project, cls: _Class, node, src: str) -> None:
        self.p, self.cls, self.node, self.src, self.m = proj, cls, node, src, cls.mod
        self.locals: dict[str, object] = {}  # name -> type node (None: `var` with unknown type)

    def run(self) -> None:
        params = self.node.child_by_field_name("parameters")
        for p in params.named_children if params is not None else []:
            if p.type in ("formal_parameter", "spread_parameter"):
                pn = p.child_by_field_name("name") or next(
                    (c for c in ts.walk(p) if c.type == "identifier"), None
                )
                if pn is not None:
                    self.locals[pn.text.decode()] = p.child_by_field_name("type")
        stop = frozenset(_CLASSES | {"class_body"})
        for n in ts.walk(self.node, stop=stop):
            if n.type == "local_variable_declaration":
                typ = n.child_by_field_name("type")
                for d in n.children_by_field_name("declarator"):
                    dn = d.child_by_field_name("name")
                    if dn is None:
                        continue
                    val = d.child_by_field_name("value")
                    if typ is not None and typ.text == b"var" and val is not None:
                        self.locals[dn.text.decode()] = (
                            val.child_by_field_name("type")
                            if val.type == "object_creation_expression"
                            else None
                        )
                    else:
                        self.locals[dn.text.decode()] = typ
            elif n.type in ("enhanced_for_statement", "catch_formal_parameter"):
                name = n.child_by_field_name("name")
                typ = n.child_by_field_name("type")
                if name is not None:
                    self.locals[name.text.decode()] = typ
            elif n.type == "lambda_expression":
                params = n.child_by_field_name("parameters")
                if params is not None and params.type == "identifier":
                    self.locals[params.text.decode()] = None
                for p in ts.walk(params) if params is not None else []:
                    if p.type == "identifier":
                        self.locals.setdefault(p.text.decode(), None)
            elif n.type == "method_invocation":
                self._invoke(n)
            elif n.type == "object_creation_expression":
                self._new(n)

    def _class_of_type(self, typ) -> tuple[_Class | None, str | None]:
        """(repo class, fqn) for a declared type."""
        name = _type_name(typ)
        if not name:
            return None, None
        if typ is not None and typ.type == "scoped_type_identifier":
            full = "".join(ts.text(self.m, typ).split())
            if full in self.p.classes:
                return self.p.classes[full], full
            head, _, rest = full.partition(".")
            base = self.p.resolve_type(head, self.m, self.cls)
            if base:  # HttpClient.Builder: the outer class as imported, then the rest
                return self.p.classes.get(f"{base}.{rest}"), f"{base}.{rest}"
        fqn = self.p.resolve_type(name, self.m, self.cls)
        return self.p.classes.get(fqn or ""), fqn

    def _var_type(self, name: str):
        """The declared type of a local, a parameter, or a field of this class or one it is
        nested in or extends."""
        if name in self.locals:
            return True, self.locals[name]
        c: _Class | None = self.cls
        while c is not None:
            for k in [c, *self.p.supers_of(c)]:
                if name in k.fields:
                    return True, k.fields[name]
            c = c.outer
        return False, None

    def _receiver(self, obj, depth: int = 0) -> tuple[_Class | None, str | None, bool]:
        """(repo class, fqn, is a static reference) for the type of an expression."""
        if depth > 6:
            return None, None, False
        if obj.type == "this":
            return self.cls, self.cls.fqn, False
        if obj.type == "super":
            sups = self.p.supers_of(self.cls)
            return (sups[0], sups[0].fqn, False) if sups else (None, None, False)
        if obj.type == "parenthesized_expression" and obj.named_children:
            return self._receiver(obj.named_children[0], depth + 1)
        if obj.type == "identifier":
            name = obj.text.decode()
            found, typ = self._var_type(name)
            if found:
                if typ is None:
                    return None, None, False
                cls, fqn = self._class_of_type(typ)
                return cls, fqn, False
            if name[:1].isupper():
                fqn = self.p.resolve_type(name, self.m, self.cls)
                return self.p.classes.get(fqn or ""), fqn, True
            return None, None, False
        if obj.type == "object_creation_expression":
            cls, fqn = self._class_of_type(obj.child_by_field_name("type"))
            return cls, fqn, False
        if obj.type == "field_access":
            full = "".join(ts.text(self.m, obj).split())
            if full in self.p.classes:
                return self.p.classes[full], full, True
            inner = obj.child_by_field_name("object")
            field = obj.child_by_field_name("field")
            if inner is None or field is None:
                return None, None, False
            if inner.type == "this":
                found, typ = self._var_type(field.text.decode())
                if found and typ is not None:
                    cls, fqn = self._class_of_type(typ)
                    return cls, fqn, False
                return None, None, False
            base, _, static = self._receiver(inner, depth + 1)
            if base is None:
                return None, None, False
            name = field.text.decode()
            for k in [base, *self.p.supers_of(base)]:
                if name in k.fields and k.fields[name] is not None:
                    return (*_typed(self.p, k, k.fields[name]), False)
                if f"{k.fqn}.{name}" in self.p.classes and static:
                    return self.p.classes[f"{k.fqn}.{name}"], f"{k.fqn}.{name}", True
            return None, None, False
        if obj.type == "method_invocation":
            name = obj.child_by_field_name("name")
            inner = obj.child_by_field_name("object")
            if name is None:
                return None, None, False
            if inner is None:
                base: _Class | None = self.cls
                owner = None
                while base is not None and owner is None:
                    owner = self.p.method_owner(base, name.text.decode())
                    base = base.outer
            else:
                base, _, _ = self._receiver(inner, depth + 1)
                owner = self.p.method_owner(base, name.text.decode()) if base else None
            if owner is None:
                return None, None, False
            ret = owner.returns.get(name.text.decode())
            if ret is None:
                return None, None, False
            return (*_typed(self.p, owner, ret), False)
        return None, None, False

    def _invoke(self, call) -> None:
        name_node = call.child_by_field_name("name")
        if name_node is None:
            return
        name = name_node.text.decode()
        obj = call.child_by_field_name("object")
        callee = ts.text(self.m, obj) + "." + name if obj is not None else name
        target: str | None = None
        conf = Confidence.EXACT
        api = ""
        if obj is None:
            c: _Class | None = self.cls
            while c is not None and target is None:
                target = self.p.method(c, name)
                c = c.outer
            if target is None and name in self.m.extra.get("statics", {}):
                owner = self.m.extra["statics"][name]
                oc = self.p.classes.get(owner)
                target = (
                    oc.methods.get(name) if oc else self.p.g.external(*_split(owner + "." + name))
                )
            if target is None:
                for star in self.m.extra.get("stars", []):
                    if not star.startswith("static:"):
                        continue
                    oc = self.p.classes.get(star[7:])
                    if oc is not None and name in oc.methods:
                        target = oc.methods[name]
                        break
                    if oc is None:
                        target = self.p.g.external(*_split(star[7:] + "." + name))
                        break
            if target is None and name in _OBJECT:
                target = self.p.g.external("java.lang", f"Object.{name}")
        else:
            cls, fqn, static = self._receiver(obj)
            if cls is not None:
                target = self.p.method(cls, name)
                if target is None:
                    outside = self.p.outside_super(cls)
                    if outside:  # inherited from a library class: Elements extends ArrayList
                        pkg, rest = _split(outside)
                        target = self.p.g.external(pkg, f"{rest}.{name}")
                if target is None and name in _OBJECT:
                    target = self.p.g.external("java.lang", f"Object.{name}")
                if not static and obj.type not in ("this", "super"):
                    conf = Confidence.LIKELY
            elif fqn:
                pkg, rest = _split(fqn)
                api = f"{fqn}.{name}"
                target = self.p.g.external(pkg, f"{rest}.{name}")
                if obj.type == "method_invocation" and "Runtime.getRuntime" in callee:
                    api = "java.lang.Runtime.exec"
            elif name == "exec" and "Runtime.getRuntime()" in callee:
                api = "java.lang.Runtime.exec"
                target = self.p.g.external("java.lang", "Runtime.exec")
        self.p.g.call(self.m, self.src, call, callee[:200], target, conf)
        spec = EFFECTS.get(api)
        if spec:
            self.p.g.effect(self.m, self.src, spec, api, call)

    def _new(self, node) -> None:
        typ = node.child_by_field_name("type")
        cls, fqn = self._class_of_type(typ)
        callee = "new " + ts.text(self.m, typ) if typ is not None else "new"
        if cls is not None:
            target = cls.methods.get("constructor", cls.id)
        elif fqn:
            target = self.p.g.external(*_split(fqn))
        else:
            target = None
        self.p.g.call(self.m, self.src, node, callee[:200], target)
        spec = EFFECTS.get(fqn or "")
        if spec and (fqn != "java.util.Scanner" or "System.in" in ts.text(self.m, node)):
            self.p.g.effect(self.m, self.src, spec, fqn or "", node)
