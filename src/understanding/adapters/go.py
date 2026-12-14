"""The Go adapter: packages, functions, methods and types, imports and calls, read with
tree-sitter. Nothing is built or run.

Each ``.go`` file is a module named by its path (``internal/server/http.go`` is
``internal.server.http``); its functions are ``module:Name`` and its methods ``module:Type.Name``.
A Go package is a folder, so a name defined in one file is found from every file of the folder.
Imports of the repo's own packages are matched through ``go.mod``; anything else is an outside
library. A method call is named when the type of what it is called on is known: a receiver, a
parameter, a variable made from a composite literal or a constructor, or a struct field.
"""

from __future__ import annotations

import posixpath
import re

from understanding.adapters import _treesitter as ts
from understanding.adapters.base import ParseResult, SourceFile
from understanding.schema import Confidence, EdgeKind, EntryKind, NodeKind

LANGUAGE = "go"
_SKIP_PARTS = {"vendor", "testdata", "node_modules", ".git"}
_GENERATED = re.compile(rb"^// Code generated .* DO NOT EDIT\.$", re.M)
_BUILTINS = set(
    """append cap clear close complex copy delete imag len make max min new panic print println
    real recover bool byte complex64 complex128 error float32 float64 int int8 int16 int32 int64
    rune string uint uint8 uint16 uint32 uint64 uintptr any""".split()
)
_FUNCS = {"function_declaration", "method_declaration"}

EFFECTS: dict[str, ts.EffectSpec] = {
    **{f"os.{f}": ts.READ for f in "ReadFile Open ReadDir Stat Lstat".split()},
    **{f"io/ioutil.{f}": ts.READ for f in "ReadFile ReadDir ReadAll".split()},
    **{
        f"os.{f}": ts.WRITE
        for f in "WriteFile Create Remove RemoveAll Mkdir MkdirAll Rename Chmod Chown OpenFile "
        "Symlink Link Truncate MkdirTemp CreateTemp".split()
    },
    "io/ioutil.WriteFile": ts.WRITE,
    **{f"net/http.{f}": ts.NET_OUT for f in "Get Post Head PostForm NewRequest".split()},
    "net/http.NewRequestWithContext": ts.NET_OUT,
    **{f"net/http.{f}": ts.SERVE for f in "ListenAndServe ListenAndServeTLS Serve".split()},
    **{f"net.{f}": ts.NET_OUT for f in "Dial DialTimeout DialTCP DialUDP LookupHost".split()},
    **{f"net.{f}": ts.SERVE for f in "Listen ListenTCP ListenUDP ListenPacket".split()},
    "os/exec.Command": ts.PROC,
    "os/exec.CommandContext": ts.PROC,
    "syscall.Exec": ts.PROC,
    "os.StartProcess": ts.PROC,
    "os.Getenv": ts.ENV_IN,
    "os.LookupEnv": ts.ENV_IN,
    "os.Environ": ts.ENV_IN,
    "os.Setenv": ts.ENV_OUT,
    "os.Unsetenv": ts.ENV_OUT,
    "flag.Parse": ts.INPUT,
    **{f"fmt.{f}": ts.INPUT for f in "Scan Scanln Scanf".split()},
    "plugin.Open": ts.CODE,
}
_ROUTE_METHODS = {"HandleFunc", "Handle", "GET", "POST", "PUT", "PATCH", "DELETE", "Get", "Post",
                  "Put", "Patch", "Delete", "Any", "Group"}  # fmt: skip


_PLATFORMS = ("windows", "unix", "linux", "darwin", "freebsd", "openbsd", "netbsd", "plan9",
              "solaris", "js", "wasm", "wasip1", "android", "ios", "posix", "bsd")  # fmt: skip


def _platform(path: str) -> str:
    """The platform a file is built for, from its name: x_windows.go, x_linux_test.go."""
    stem = posixpath.basename(path).removesuffix(".go").removesuffix("_test")
    for part in reversed(stem.split("_")[1:]):
        if part in _PLATFORMS:
            return part
    return ""


def module_name(path: str) -> tuple[str, bool]:
    stem = path[: -len(".go")] if path.endswith(".go") else path
    return ts.dotted(stem.split("/")), False


def _import_name(path: str) -> str:
    """The name an import is used by when it has no alias: its last part, without a
    ``/v2`` version or a ``.v3`` suffix."""
    parts = path.split("/")
    last = parts[-1]
    if re.fullmatch(r"v\d+", last) and len(parts) > 1:
        last = parts[-2]
    last = re.sub(r"\.v\d+$", "", last)
    return last.removeprefix("go-").replace("-", "_").replace(".", "_")


def _type_name(node) -> tuple[str | None, str | None]:
    """(package qualifier or None, type name) for a type expression; pointers and generics
    unwrapped. (None, None) when it isn't a plain named type."""
    while node is not None and node.type in ("pointer_type", "generic_type", "parenthesized_type"):
        node = node.child_by_field_name("type") or (
            node.named_children[0] if node.named_children else None
        )
    if node is None:
        return None, None
    if node.type == "type_identifier":
        return None, node.text.decode()
    if node.type == "qualified_type":
        pkg = node.child_by_field_name("package")
        name = node.child_by_field_name("name")
        if pkg is not None and name is not None:
            return pkg.text.decode(), name.text.decode()
    return None, None


class GoAdapter:
    language = LANGUAGE
    extensions = (".go",)

    def handles(self, path: str) -> bool:
        parts = path.split("/")
        if any(p in _SKIP_PARTS for p in parts[:-1]):
            return False
        return path.endswith(".go") or parts[-1] == "go.mod"

    def parse(self, files: list[SourceFile]) -> ParseResult:
        try:
            import tree_sitter  # noqa: F401
            import tree_sitter_go  # noqa: F401
        except ImportError:
            n = sum(f.path.endswith(".go") for f in files)
            return ParseResult(errors=[f"{n} Go files skipped: tree-sitter-go is not installed"])
        return _Project(files).run()


class _Project:
    def __init__(self, files: list[SourceFile]) -> None:
        import tree_sitter_go
        from tree_sitter import Language

        self.g = ts.Graph(LANGUAGE)
        self.gomods: dict[str, str] = {}  # module path -> folder
        code = []
        for f in files:
            if f.path.rsplit("/", 1)[-1] == "go.mod":
                m = re.search(rb"^module\s+(\S+)", f.content, re.M)
                if m:
                    self.gomods[m.group(1).decode().strip('"')] = posixpath.dirname(f.path)
            elif _GENERATED.search(f.content[:2000]):
                continue
            else:
                code.append(f)
        lang = Language(tree_sitter_go.language())
        self.mods = ts.parse_files(code, lang, module_name, self.g)
        self.by_dir: dict[str, list[ts.Module]] = {}
        for m in self.mods:
            self.by_dir.setdefault(posixpath.dirname(m.file.path), []).append(m)
        self.pkg_defs: dict[str, dict[str, str]] = {}  # folder -> top-level name -> node id
        self.methods: dict[tuple[str, str, str], str] = {}  # (folder, type, method) -> id
        self.fields: dict[tuple[str, str], dict[str, object]] = {}  # (folder, type) -> fields
        self.results: dict[str, object] = {}  # function node id -> its result type node
        self.kind: dict[str, str] = {}  # (folder/type) -> "struct" | "interface"
        self.pkg_name: dict[str, str] = {}  # folder -> package name
        self.declared_in: dict[tuple[str, str], ts.Module] = {}  # (folder, type) -> its file
        # every definition of a name: files for different platforms (x_windows.go, x_unix.go)
        self.alts: dict[tuple[str, str, str], list[str]] = {}

    # ---- pass 1: definitions --------------------------------------------------------------
    def run(self) -> ParseResult:
        for m in self.mods:
            self.g.module(m, ts.comment_doc(m, m.root.named_children[0], ("//",))
                          if m.root.named_children else None)  # fmt: skip
            self._index(m)
        for m in self.mods:
            self._imports(m)
        for m in self.mods:
            self._calls(m)
        return self.g.finish()

    def _index(self, m: ts.Module) -> None:
        folder = posixpath.dirname(m.file.path)
        defs = self.pkg_defs.setdefault(folder, {})
        tops = sorted(m.root.named_children, key=lambda t: t.type != "type_declaration")
        for top in tops:  # types first, so their methods sit inside them
            if top.type == "package_clause":
                name = next((c for c in top.named_children), None)
                if name is not None:
                    self.pkg_name.setdefault(folder, name.text.decode())
            elif top.type == "function_declaration":
                name = top.child_by_field_name("name").text.decode()
                doc = ts.comment_doc(m, top, ("//",))
                nid = self.g.define(m, name, NodeKind.FUNCTION, top, m.id, doc)
                defs.setdefault(name, nid)
                self.alts.setdefault((folder, "", name), []).append(nid)
                self.results[nid] = top.child_by_field_name("result")
            elif top.type == "method_declaration":
                recv = top.child_by_field_name("receiver")
                tname = None
                for p in recv.named_children if recv is not None else []:
                    _, tname = _type_name(p.child_by_field_name("type"))
                name = top.child_by_field_name("name").text.decode()
                if not tname:
                    continue
                parent = m.defs.get(tname, m.id)
                doc = ts.comment_doc(m, top, ("//",))
                nid = self.g.define(m, f"{tname}.{name}", NodeKind.FUNCTION, top, parent, doc)
                self.methods.setdefault((folder, tname, name), nid)
                self.alts.setdefault((folder, tname, name), []).append(nid)
                self.results[nid] = top.child_by_field_name("result")
            elif top.type == "type_declaration":
                for spec in top.named_children:
                    if spec.type != "type_spec":
                        continue
                    name = spec.child_by_field_name("name").text.decode()
                    body = spec.child_by_field_name("type")
                    doc = ts.comment_doc(m, top, ("//",))
                    nid = self.g.define(m, name, NodeKind.CLASS, spec, m.id, doc)
                    defs.setdefault(name, nid)
                    kind = body.type if body is not None else ""
                    self.kind[f"{folder}/{name}"] = kind
                    if kind == "struct_type":
                        self.fields[(folder, name)] = self._struct_fields(body)
                        self.declared_in[(folder, name)] = m

    @staticmethod
    def _struct_fields(body) -> dict[str, object]:
        out: dict[str, object] = {}
        for fl in body.named_children:
            for fd in fl.named_children if fl.type == "field_declaration_list" else []:
                if fd.type != "field_declaration":
                    continue
                typ = fd.child_by_field_name("type")
                names = [c for c in fd.children_by_field_name("name")]
                if not names and typ is not None:  # an embedded struct: its name is its type
                    _, tn = _type_name(typ)
                    if tn:
                        out[tn] = typ
                for n in names:
                    out[n.text.decode()] = typ
        return out

    # ---- pass 2: imports ------------------------------------------------------------------
    def _repo_dir(self, path: str) -> str | None:
        best = None
        for mpath, folder in self.gomods.items():
            if path == mpath or path.startswith(mpath + "/"):
                if best is None or len(mpath) > len(best[0]):
                    best = (mpath, folder)
        if best is None:
            return None
        rel = path[len(best[0]) :].lstrip("/")
        return posixpath.normpath(posixpath.join(best[1], rel)) if rel else (best[1] or ".")

    def _imports(self, m: ts.Module) -> None:
        imports: dict[str, tuple[str, str | None]] = {}  # local name -> (import path, folder)
        for top in m.root.named_children:
            if top.type != "import_declaration":
                continue
            specs = [s for s in ts.walk(top) if s.type == "import_spec"]
            for s in specs:
                p = s.child_by_field_name("path")
                if p is None:
                    continue
                path = ts.text(m, p).strip('"`')
                alias = s.child_by_field_name("name")
                folder = self._repo_dir(path)
                if folder == ".":
                    folder = ""
                if folder is not None and folder not in self.by_dir:
                    folder = None
                if alias is not None:
                    local = alias.text.decode()
                    if local in ("_", "."):
                        continue
                elif folder is not None:
                    local = self.pkg_name.get(folder, _import_name(path))
                else:
                    local = _import_name(path)
                imports[local] = (path, folder)
                ev = self.g.evidence(m, s)
                if folder is not None:
                    target = self.by_dir[folder][0].id
                else:
                    target = self.g.external(path)
                self.g.edge(m.id, target, EdgeKind.IMPORTS, Confidence.EXACT, ev)
        m.extra["imports"] = imports

    # ---- pass 3: calls --------------------------------------------------------------------
    def _calls(self, m: ts.Module) -> None:
        folder = posixpath.dirname(m.file.path)
        for top in m.root.named_children:
            if top.type in _FUNCS:
                qual = top.child_by_field_name("name").text.decode()
                if top.type == "method_declaration":
                    recv = top.child_by_field_name("receiver")
                    tname = None
                    for p in recv.named_children if recv is not None else []:
                        _, tname = _type_name(p.child_by_field_name("type"))
                    if not tname:
                        continue
                    qual = f"{tname}.{qual}"
                src = m.defs.get(qual)
                if src is None:
                    continue
                _Func(self, m, folder, top, src).run()
                if (
                    top.type == "function_declaration"
                    and qual == "main"
                    and self.pkg_name.get(folder) == "main"
                ):
                    self.g.entry(m, src, EntryKind.MAIN, "runs as a program (package main)", top)
            elif top.type in ("var_declaration", "const_declaration"):
                _Func(self, m, folder, top, m.id).run()

    def pick(self, key: tuple[str, str, str], caller: str) -> str | None:
        """The definition for KEY that fits the calling file's platform, if there are several."""
        cands = self.alts.get(key, [])
        if len(cands) < 2:
            return cands[0] if cands else None
        want = _platform(caller)
        for c in cands:
            if _platform(self.g.nodes[c].path or "") == want:
                return c
        return cands[0]

    def find_type(self, folder: str, name: str) -> str | None:
        return self.pkg_defs.get(folder, {}).get(name)


class _Func:
    """The calls inside one function or method."""

    def __init__(self, proj: _Project, m: ts.Module, folder: str, node, src: str) -> None:
        self.p, self.m, self.folder, self.node, self.src = proj, m, folder, node, src
        self.imports: dict[str, tuple[str, str | None]] = m.extra.get("imports", {})
        # local name -> (folder of its type or None for outside, type name, package path)
        self.locals: dict[str, tuple[str | None, str, str | None] | None] = {}
        self.raw: dict[str, tuple[object, ts.Module | None]] = {}  # name -> written type

    def _bind_type(
        self, typ, owner: ts.Module | None = None
    ) -> tuple[str | None, str, str | None] | None:
        """A written type as (folder of a repo type or None, name, import path or None); the
        names in it are read in OWNER's file (default: this one)."""
        owner = owner or self.m
        pkg, name = _type_name(typ)
        if name is None:
            return None
        folder = posixpath.dirname(owner.file.path)
        if pkg is None:
            if self.p.find_type(folder, name):
                return (folder, name, None)
            return None
        imp = owner.extra.get("imports", {}).get(pkg)
        if imp is None:
            return None
        path, ifolder = imp
        return (ifolder, name, path)

    def _raw(self, expr):
        """The written type of an expression, and the file it is written in, when known."""
        if expr is None:
            return None, None
        if expr.type == "identifier":
            return self.raw.get(expr.text.decode(), (None, None))
        if expr.type == "selector_expression":
            base = self.type_of(expr.child_by_field_name("operand"))
            if base is None or base[0] is None:
                return None, None
            ftype = self.p.fields.get((base[0], base[1]), {}).get(
                expr.child_by_field_name("field").text.decode()
            )
            return ftype, self.p.declared_in.get((base[0], base[1]))
        return None, None

    def _params(self) -> None:
        for field in ("receiver", "parameters", "result"):  # named results are variables too
            plist = self.node.child_by_field_name(field)
            if plist is None or plist.type != "parameter_list":
                continue
            for p in plist.named_children:
                if p.type not in ("parameter_declaration", "variadic_parameter_declaration"):
                    continue
                typ = p.child_by_field_name("type")
                t = self._bind_type(typ)
                for n in p.children_by_field_name("name"):
                    self.locals[n.text.decode()] = t
                    self.raw[n.text.decode()] = (typ, self.m)

    def _result_type(self, call) -> tuple[str | None, str, str | None] | None:
        """The type a call to a repo function returns, when it is one named type."""
        target = self._callee(call, record=False)
        if not target or target == ts.BUILTIN or target.startswith("ext:"):
            return None
        res = self.p.results.get(target)
        if res is None:
            return None
        if res.type == "parameter_list":
            first = [c for c in res.named_children if c.type == "parameter_declaration"]
            if not first:
                return None
            res = first[0].child_by_field_name("type")
        node = self.p.g.nodes[target]
        owner = next((m for m in self.p.mods if m.file.path == node.path), None)
        return self._bind_type(res, owner) if owner is not None else None

    def _assign(self, left, right) -> None:
        lefts = [c for c in left.named_children] if left.type == "expression_list" else [left]
        rights = [c for c in right.named_children] if right.type == "expression_list" else [right]
        for i, lv in enumerate(lefts):
            if lv.type != "identifier":
                continue
            name = lv.text.decode()
            val = rights[i] if i < len(rights) else (rights[0] if len(rights) == 1 else None)
            t = None
            if val is not None:
                if val.type == "unary_expression":
                    val = val.child_by_field_name("operand") or val
                if val.type == "composite_literal":
                    t = self._bind_type(val.child_by_field_name("type"))
                elif val.type == "type_assertion_expression":
                    t = self._bind_type(val.child_by_field_name("type"))
                elif val.type == "call_expression":
                    t = self._result_type(val) if i == 0 else None
                else:
                    t = self.type_of(val)
                    self.raw[name] = self._raw(val)
            self.locals[name] = t

    def type_of(self, expr, depth: int = 0) -> tuple[str | None, str, str | None] | None:
        if depth > 4 or expr is None:
            return None
        if expr.type == "identifier":
            return self.locals.get(expr.text.decode())
        if expr.type == "selector_expression":
            base = self.type_of(expr.child_by_field_name("operand"), depth + 1)
            if base is None or base[0] is None:
                return None
            fields = self.p.fields.get((base[0], base[1]), {})
            ftype = fields.get(expr.child_by_field_name("field").text.decode())
            if ftype is None:
                return None
            pkg, name = _type_name(ftype)
            if name is None:
                return None
            if pkg is None:
                return (base[0], name, None) if self.p.find_type(base[0], name) else None
            owner = self.p.declared_in.get((base[0], base[1]))
            imp = owner.extra.get("imports", {}).get(pkg) if owner else None
            return (imp[1], name, imp[0]) if imp else None
        if expr.type == "parenthesized_expression" and expr.named_children:
            return self.type_of(expr.named_children[0], depth + 1)
        if expr.type == "call_expression":
            return self._result_type(expr)
        if expr.type == "type_assertion_expression":
            return self._bind_type(expr.child_by_field_name("type"))
        return None

    def _method(self, folder: str, tname: str, meth: str, depth: int = 0) -> str | None:
        hit = self.p.pick((folder, tname, meth), self.m.file.path)
        if hit or depth > 3:
            return hit
        for fname, ftype in self.p.fields.get((folder, tname), {}).items():  # embedded
            pkg, n = _type_name(ftype)
            if pkg is None and n == fname:
                hit = self._method(folder, n, meth, depth + 1)
                if hit:
                    return hit
        return None

    def _callee(self, call, record: bool = True) -> str | None:
        fn = call.child_by_field_name("function")
        if fn is None:
            return None
        if fn.type == "identifier":
            name = fn.text.decode()
            if name in self.locals:
                return None  # a function value held in a variable
            hit = self.p.pkg_defs.get(self.folder, {}).get(name)
            if hit:
                return self.p.pick((self.folder, "", name), self.m.file.path) or hit
            return ts.BUILTIN if name in _BUILTINS else None
        if fn.type == "selector_expression":
            operand = fn.child_by_field_name("operand")
            member = fn.child_by_field_name("field").text.decode()
            if operand.type == "identifier":
                oname = operand.text.decode()
                if oname not in self.locals and oname in self.imports:
                    path, folder = self.imports[oname]
                    if folder is not None:
                        return self.p.pkg_defs.get(folder, {}).get(member)
                    if record:
                        spec = EFFECTS.get(f"{path}.{member}")
                        if spec:
                            self.p.g.effect(self.m, self.src, spec, f"{path}.{member}", call)
                    return self.p.g.external(path, member)
            t = self.type_of(operand)
            if t is None:
                return None
            folder, tname, path = t
            if folder is not None:
                if self.p.kind.get(f"{folder}/{tname}") == "interface_type":
                    return None  # whichever type is behind the interface
                return self._method(folder, tname, member)
            if path:
                return self.p.g.external(path, f"{tname}.{member}")
        return None

    def run(self) -> None:
        if self.node.type in _FUNCS:
            self._params()
        body = self.node.child_by_field_name("body") if self.node.type in _FUNCS else self.node
        if body is None:
            return
        for n in ts.walk(body):
            if n.type == "short_var_declaration":
                self._assign(n.child_by_field_name("left"), n.child_by_field_name("right"))
            elif n.type == "var_spec":
                typ = n.child_by_field_name("type")
                val = n.child_by_field_name("value")
                for name in n.children_by_field_name("name"):
                    if typ is not None:
                        self.locals[name.text.decode()] = self._bind_type(typ)
                    elif val is not None:
                        self._assign(name, val)
            elif n.type == "range_clause":
                self._range(n)
            elif n.type == "call_expression":
                self._call(n)
            elif n.type == "composite_literal":
                self._literal(n)

    def _call(self, call) -> None:
        fn = call.child_by_field_name("function")
        if fn is None or fn.type in ("func_literal", "parenthesized_expression"):
            return
        target = self._callee(call)
        conf = Confidence.EXACT
        if target and fn.type == "selector_expression":
            operand = fn.child_by_field_name("operand")
            if not (operand.type == "identifier" and operand.text.decode() in self.imports):
                conf = Confidence.LIKELY  # through a type the code declared
        self.p.g.call(self.m, self.src, call, ts.text(self.m, fn)[:200], target, conf)
        if target == "ext:flag.Parse":
            self.p.g.entry(self.m, self.src, EntryKind.CLI, "command-line flags (flag)", call)
        args = call.child_by_field_name("arguments")
        argtext = ts.text(self.m, args) if args is not None else ""
        if "os.Stdin" in argtext:
            self.p.g.effect(self.m, self.src, ts.INPUT, "os.Stdin", call)
        if fn.type == "selector_expression":
            member = fn.child_by_field_name("field").text.decode()
            if member in _ROUTE_METHODS and args is not None and args.named_children:
                first = args.named_children[0]
                route = ts.text(self.m, first).strip('"`')
                if first.type.endswith("string_literal") and route.startswith("/"):
                    handler = args.named_children[-1]
                    hid = self.src
                    if handler.type == "identifier":
                        hid = self.p.pkg_defs.get(self.folder, {}).get(handler.text.decode(), hid)
                    elif handler.type == "selector_expression":
                        fake = handler  # h.Method as a value: same lookup as a call
                        t = self.type_of(fake.child_by_field_name("operand"))
                        if t and t[0] is not None:
                            name = fake.child_by_field_name("field").text.decode()
                            hid = self._method(t[0], t[1], name) or hid
                    verb = member.upper() if member not in ("HandleFunc", "Handle") else "ANY"
                    if not self.m.file.path.endswith("_test.go"):
                        self.p.g.entry(self.m, hid, EntryKind.HTTP, f"{verb} {route}", call)

    def _range(self, clause) -> None:
        left = clause.child_by_field_name("left")
        names = [c for c in left.named_children] if left is not None else []
        typ, owner = self._raw(clause.child_by_field_name("right"))
        for n in names:
            self.locals[n.text.decode()] = None
        if typ is None or len(names) < 2 or names[1].type != "identifier":
            return
        while typ is not None and typ.type == "pointer_type":
            typ = typ.named_children[0] if typ.named_children else None
        elem = None
        if typ is not None and typ.type in ("slice_type", "array_type"):
            elem = typ.child_by_field_name("element")
        elif typ is not None and typ.type == "map_type":
            elem = typ.child_by_field_name("value")
        if elem is not None:
            self.locals[names[1].text.decode()] = self._bind_type(elem, owner)

    def _literal(self, lit) -> None:
        t = self._bind_type(lit.child_by_field_name("type"))
        if self.m.file.path.endswith("_test.go"):
            return
        if t and t[2] == "github.com/spf13/cobra" and t[1] == "Command":
            self.p.g.entry(self.m, self.src, EntryKind.CLI, "command-line command (cobra)", lit)
