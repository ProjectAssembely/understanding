"""The Rust adapter: crates, modules, functions, types and their impl blocks, `use` paths and
calls, read with tree-sitter. Nothing is built or run.

Each ``.rs`` file is a module named after its crate and its module path
(``crates/core/src/search/mod.rs`` in crate ``grep-core`` is ``grep_core.search``); a type's
methods are ``module:Type.method`` wherever their ``impl`` block is. Paths are followed through
``use``, ``crate::``, ``self::``, ``super::``, ``Self::``, inline ``mod`` blocks and the other
crates of a workspace; the standard library and outside crates become outside libraries. A
method call is named when the type of what it is called on is known: ``self``, a parameter or
a ``let`` with a type, a value made with ``Type::new()`` or ``Type { .. }``, or a struct field.
"""

from __future__ import annotations

import posixpath

from understanding.adapters import _treesitter as ts
from understanding.adapters.base import ParseResult, SourceFile
from understanding.schema import Confidence, EdgeKind, EntryKind, NodeKind

LANGUAGE = "rust"
_SKIP_PARTS = {"target", "vendor", ".git", "node_modules"}
_TYPES = {"struct_item", "enum_item", "trait_item", "union_item", "type_item"}
_PRELUDE = set(
    """Some None Ok Err Box Vec String Option Result drop Default Clone ToString From Into
    Iterator HashMap HashSet BTreeMap BTreeSet Rc Arc Cell RefCell Mutex RwLock PathBuf Path
    Cow VecDeque usize isize u8 u16 u32 u64 u128 i8 i16 i32 i64 i128 f32 f64 bool char str
    std core alloc""".split()
)
_STD = {"std", "core", "alloc"}
# methods a type gets from #[derive] or std traits, with no body in the repo
_DERIVED = set("default clone eq ne fmt hash cmp partial_cmp from into to_string to_owned".split())
_PASS = {"unwrap", "expect", "unwrap_or_default", "clone", "as_ref", "as_mut", "borrow",
         "borrow_mut", "to_owned", "into"}  # fmt: skip
# methods of std types, named "builtin" when the receiver's type is unknown and no type in the
# repo has a method of that name
_STD_METHODS = set(
    """push push_str pop len is_empty iter iter_mut into_iter collect map filter unwrap expect
    unwrap_or unwrap_or_else unwrap_or_default ok err ok_or ok_or_else is_some is_none is_ok
    is_err as_ref as_mut as_str as_bytes as_slice as_path as_os_str to_string to_owned clone
    join chars bytes lines split trim trim_end trim_start starts_with ends_with contains
    insert remove get get_mut entry or_insert or_default extend append clear take replace
    parse to_str to_string_lossy to_path_buf display exists is_file is_dir file_name
    extension parent components with_capacity reserve truncate sort sort_by sort_unstable
    dedup retain first last next peekable enumerate zip rev skip chain flat_map filter_map
    any all find position count sum max min keys values and_then or_else is_uppercase
    is_lowercase is_ascii to_lowercase to_uppercase lock read write borrow borrow_mut
    as_deref cloned copied fold windows chunks drain split_at write_all flush metadata
    symlink_metadata is_symlink get_or_init encode_utf8 len_utf8 is_whitespace""".split()
)
_WRAPPERS = {"Result", "Option", "Box", "Rc", "Arc", "RefCell", "Mutex"}

EFFECTS: dict[str, ts.EffectSpec] = {
    **{
        f"std.fs.{f}": ts.READ
        for f in "read read_to_string read_dir metadata File.open OpenOptions.open".split()
    },
    **{
        f"std.fs.{f}": ts.WRITE
        for f in "write create_dir create_dir_all remove_file remove_dir remove_dir_all rename "
        "copy File.create set_permissions hard_link".split()
    },
    **{f"tokio.fs.{f}": ts.READ for f in "read read_to_string read_dir File.open".split()},
    **{f"tokio.fs.{f}": ts.WRITE for f in "write create_dir_all remove_file File.create".split()},
    "std.process.Command.new": ts.PROC,
    "tokio.process.Command.new": ts.PROC,
    "std.env.var": ts.ENV_IN,
    "std.env.var_os": ts.ENV_IN,
    "std.env.vars": ts.ENV_IN,
    "std.env.set_var": ts.ENV_OUT,
    "std.env.remove_var": ts.ENV_OUT,
    "std.env.args": ts.INPUT,
    "std.env.args_os": ts.INPUT,
    "std.io.stdin": ts.INPUT,
    "std.net.TcpStream.connect": ts.NET_OUT,
    "std.net.UdpSocket.bind": ts.NET_OUT,
    "std.net.TcpListener.bind": ts.SERVE,
    "tokio.net.TcpStream.connect": ts.NET_OUT,
    "tokio.net.TcpListener.bind": ts.SERVE,
    **{f"reqwest.{f}": ts.NET_OUT for f in "get Client.new blocking.get".split()},
    "libloading.Library.new": ts.CODE,
}
_ROUTE_ATTRS = {"get", "post", "put", "patch", "delete", "head", "route"}


def _crate_info(toml: bytes) -> tuple[str, str, set[str]] | None:
    """(crate name, its source folder, its root files) from a Cargo.toml, or None for a
    workspace-only manifest."""
    import tomllib

    try:
        data = tomllib.loads(toml.decode("utf-8", "replace"))
    except (tomllib.TOMLDecodeError, ValueError):
        return None
    pkg = data.get("package")
    if not isinstance(pkg, dict) or not isinstance(pkg.get("name"), str):
        return None
    roots = {"src/lib.rs", "src/main.rs"}
    lib = data.get("lib")
    if isinstance(lib, dict) and isinstance(lib.get("path"), str):
        roots.add(lib["path"])
    for b in data.get("bin", []) if isinstance(data.get("bin"), list) else []:
        if isinstance(b, dict) and isinstance(b.get("path"), str):
            roots.add(b["path"])
    explicit = sorted(r for r in roots if r not in ("src/lib.rs", "src/main.rs"))
    src = posixpath.dirname(explicit[0]) if explicit else "src"
    return pkg["name"].replace("-", "_"), src, roots


class RustAdapter:
    language = LANGUAGE
    extensions = (".rs",)

    def handles(self, path: str) -> bool:
        parts = path.split("/")
        if any(p in _SKIP_PARTS for p in parts[:-1]):
            return False
        return path.endswith(".rs") or parts[-1] == "Cargo.toml"

    def parse(self, files: list[SourceFile]) -> ParseResult:
        try:
            import tree_sitter  # noqa: F401
            import tree_sitter_rust  # noqa: F401
        except ImportError:
            n = sum(f.path.endswith(".rs") for f in files)
            return ParseResult(
                errors=[f"{n} Rust files skipped: tree-sitter-rust is not installed"]
            )
        return _Project(files).run()


class _Project:
    def __init__(self, files: list[SourceFile]) -> None:
        import tree_sitter_rust
        from tree_sitter import Language

        self.g = ts.Graph(LANGUAGE)
        self.crates: dict[str, str] = {}  # folder -> crate name
        self.src: dict[str, str] = {}  # folder -> its source folder, relative
        self.roots: dict[str, set[str]] = {}  # folder -> its root files, relative
        for f in files:
            if f.path.rsplit("/", 1)[-1] == "Cargo.toml":
                info = _crate_info(f.content)
                if info:
                    d = posixpath.dirname(f.path)
                    self.crates[d], self.src[d], self.roots[d] = info
        self.crate_dirs = {name: d for d, name in self.crates.items()}
        code = [f for f in files if f.path.endswith(".rs")]
        self.place: dict[str, tuple[str, tuple[str, ...]]] = {}  # path -> (crate dir, mod path)
        lang = Language(tree_sitter_rust.language())
        self.mods = ts.parse_files(code, lang, self._name, self.g)
        # (crate dir, module path) -> (module, qualified prefix inside it)
        self.modpath: dict[tuple[str, tuple[str, ...]], tuple[ts.Module, str]] = {}
        for m in self.mods:
            crate, mp = self.place[m.file.path]
            self.modpath.setdefault((crate, mp), (m, ""))
        self.methods: dict[tuple[str, str, str], str] = {}  # (crate, type, method) -> id
        self.fields: dict[tuple[str, str], dict[str, object]] = {}
        self.types: dict[tuple[str, str], str] = {}  # (crate, type) -> node id
        self.kind: dict[str, str] = {}  # node id -> tree-sitter type of the definition
        # function id -> (its written return type, (crate, type) of its impl, its module)
        self.returns: dict[str, tuple[object, tuple[str, str] | None, ts.Module]] = {}
        self.type_key: dict[str, tuple[str, str]] = {}  # type node id -> (crate, name)
        self.field_mod: dict[tuple[str, str], ts.Module] = {}
        self.method_names: set[str] = set()
        self._depth = 0

    def _crate_of(self, path: str) -> str | None:
        best = None
        for d in self.crates:
            if d == "" or path.startswith(d + "/"):
                if best is None or len(d) > len(best):
                    best = d
        return best

    def _name(self, path: str) -> tuple[str, bool]:
        crate = self._crate_of(path)
        stem = path[:-3]
        if crate is None:
            self.place[path] = ("", tuple(stem.split("/")))
            return ts.dotted(stem.split("/")), False
        rel = path[len(crate) + 1 :] if crate else path
        src = self.src[crate]
        name = self.crates[crate]
        if rel in self.roots[crate] or _bin_root(rel):
            if _bin_root(rel) and rel.count("/") == 3:  # src/bin/tool/main.rs: tool's own tree
                self.place[path] = (crate, ("bin", rel.split("/")[2]))
            else:
                self.place[path] = (crate, () if rel.startswith(src + "/") else (f"<{rel}>",))
            if rel == "src/lib.rs" or rel == posixpath.join(src, "lib.rs"):
                return ts.dotted([name]), True
            return ts.dotted([name, *rel[:-3].split("/")[1:]]), False
        is_pkg = False
        if rel.startswith(src + "/"):
            parts = rel[len(src) + 1 : -3].split("/")
            if parts[-1] == "mod":
                parts, is_pkg = parts[:-1], True
            self.place[path] = (crate, tuple(parts))
        else:  # tests/, examples/, benches/, build.rs: crates of their own
            parts = rel[:-3].split("/")
            self.place[path] = (crate, (f"<{rel}>",))
        return ts.dotted([name, *parts]), is_pkg

    # ---- pass 1: definitions --------------------------------------------------------------
    def run(self) -> ParseResult:
        for m in self.mods:
            first = m.root.named_children[0] if m.root.named_children else None
            doc = None
            if first is not None and ts.text(m, first).startswith("//!"):
                doc = " ".join(
                    ts.text(m, c).removeprefix("//!").strip()
                    for c in m.root.named_children
                    if c.type == "line_comment" and ts.text(m, c).startswith("//!")
                )[:600]
            self.g.module(m, doc or None)
            crate, mp = self.place[m.file.path]
            self._index(m, m.root, "", crate, mp)
        for m in self.mods:
            crate, mp = self.place[m.file.path]
            m.extra["uses"] = {}
            self._uses(m, m.root, m.extra["uses"])
        for m in self.mods:
            crate, mp = self.place[m.file.path]
            self._calls(m, m.root, "", crate, mp, m.extra["uses"])
        return self.g.finish()

    def _doc(self, m: ts.Module, node) -> str | None:
        return ts.comment_doc(m, node, ("///", "/**"))

    def _index(self, m: ts.Module, body, prefix: str, crate: str, mp: tuple[str, ...]) -> None:
        items = sorted(body.named_children, key=lambda n: n.type not in _TYPES)
        for item in items:
            t = item.type
            if t in _TYPES:
                name = item.child_by_field_name("name")
                if name is None:
                    continue
                qual = prefix + name.text.decode()
                nid = self.g.define(m, qual, NodeKind.CLASS, item, m.id, self._doc(m, item))
                self.types.setdefault((crate, name.text.decode()), nid)
                self.type_key[nid] = (crate, name.text.decode())
                self.kind[nid] = t
                if t == "struct_item":
                    fl = item.child_by_field_name("body")
                    fields = {}
                    for fd in fl.named_children if fl is not None else []:
                        if fd.type == "field_declaration":
                            fname = fd.child_by_field_name("name")
                            if fname is not None:
                                fields[fname.text.decode()] = fd.child_by_field_name("type")
                    self.fields[(crate, name.text.decode())] = fields
                    self.field_mod[(crate, name.text.decode())] = m
                if t == "trait_item":
                    self._impl_body(m, item, name.text.decode(), crate, prefix)
            elif t == "function_item":
                name = item.child_by_field_name("name").text.decode()
                nid = self.g.define(
                    m, prefix + name, NodeKind.FUNCTION, item, m.id, self._doc(m, item)
                )
                self.returns[nid] = (item.child_by_field_name("return_type"), None, m)
            elif t == "impl_item":
                tname = _type_name(item.child_by_field_name("type"))
                if tname:
                    self._impl_body(m, item, tname, crate, prefix)
            elif t == "mod_item":
                name = item.child_by_field_name("name").text.decode()
                inner = item.child_by_field_name("body")
                if inner is not None:
                    self.modpath.setdefault((crate, (*mp, name)), (m, prefix + name + "."))
                    self._index(m, inner, prefix + name + ".", crate, (*mp, name))

    def _impl_body(self, m: ts.Module, item, tname: str, crate: str, prefix: str) -> None:
        body = item.child_by_field_name("body")
        parent = m.defs.get(prefix + tname, m.id)
        for fn in body.named_children if body is not None else []:
            if fn.type != "function_item":
                continue
            name = fn.child_by_field_name("name").text.decode()
            nid = self.g.define(
                m, f"{prefix}{tname}.{name}", NodeKind.FUNCTION, fn, parent, self._doc(m, fn)
            )
            self.methods.setdefault((crate, tname, name), nid)
            self.method_names.add(name)
            self.returns[nid] = (fn.child_by_field_name("return_type"), (crate, tname), m)

    # ---- pass 2: use declarations ---------------------------------------------------------
    def _uses(self, m: ts.Module, body, out: dict[str, list[str]]) -> None:
        for item in body.named_children:
            if item.type == "use_declaration":
                arg = item.child_by_field_name("argument")
                if arg is not None:
                    for local, path in _flatten(m, arg, []):
                        out[local] = path
                        self._import_edge(m, path, item)
            elif item.type == "mod_item" and item.child_by_field_name("body") is None:
                pass  # `mod x;` names a file, found through its path
            elif item.type == "extern_crate_declaration":
                name = item.child_by_field_name("name")
                alias = item.child_by_field_name("alias")
                if name is not None:
                    out[(alias or name).text.decode()] = [name.text.decode()]

    def _import_edge(self, m: ts.Module, path: list[str], site) -> None:
        crate, mp = self.place[m.file.path]
        got = self._resolve(path, m, crate, mp, {}, record_module=True)
        ev = self.g.evidence(m, site)
        if got and not got.startswith("ext:"):
            target = got.split(":", 1)[0]
            if target != m.id:
                self.g.edge(m.id, target, EdgeKind.IMPORTS, Confidence.EXACT, ev)
        elif got:
            self.g.edge(m.id, got.split(".", 1)[0], EdgeKind.IMPORTS, Confidence.EXACT, ev)

    # ---- resolving paths ------------------------------------------------------------------
    def _resolve(
        self,
        segs: list[str],
        m: ts.Module,
        crate: str,
        mp: tuple[str, ...],
        uses: dict[str, list[str]],
        self_type: str | None = None,
        record_module: bool = False,
        depth: int = 0,
    ) -> str | None:
        """The node id a path names, an ``ext:`` id, or None."""
        if not segs or depth > 6:
            return None
        first, rest = segs[0], segs[1:]
        if first == "Self" and self_type:
            return self._in_module(crate, None, [self_type, *rest], record_module)
        if first == "crate":
            return self._walk(crate, (), rest, record_module)
        if first == "self":
            return self._walk(crate, mp, rest, record_module)
        if first == "super":
            base = mp
            while segs and segs[0] == "super":
                base = base[:-1]
                segs = segs[1:]
            return self._walk(crate, base, segs, record_module)
        if first in uses and uses[first] != segs[:1]:
            return self._resolve(
                uses[first] + rest, m, crate, mp, uses, self_type, record_module, depth + 1
            )
        if (crate, (*mp, first)) in self.modpath:
            return self._walk(crate, mp, segs, record_module)
        here = self._in_module(crate, mp, segs, record_module)
        if here:
            return here
        if first in self.crate_dirs:
            return self._walk(self.crate_dirs[first], (), rest, record_module)
        if first in _PRELUDE and first not in _STD:
            return ts.BUILTIN
        if first[:1].isupper() and (crate, first) in self.types:
            return self._in_module(crate, None, segs, record_module)
        if first in _STD:
            return self.g.external("std", ".".join(rest)) if rest else self.g.external("std")
        if not rest:
            return None
        return self.g.external(first, ".".join(rest))

    def _walk(
        self, crate: str, base: tuple[str, ...], segs: list[str], record_module: bool
    ) -> str | None:
        """Follow SEGS through the modules of CRATE from module path BASE."""
        path = base
        i = 0
        while i < len(segs) and (crate, (*path, segs[i])) in self.modpath:
            path = (*path, segs[i])
            i += 1
        rest = segs[i:]
        if not rest:
            hit = self.modpath.get((crate, path))
            if hit and record_module:
                return hit[0].id
            return None
        return self._in_module(crate, path, rest, record_module)

    def _in_module(
        self, crate: str, path: tuple[str, ...] | None, rest: list[str], record_module: bool
    ) -> str | None:
        """REST named inside the module at PATH: a function, a type, or Type::method."""
        if path is not None:
            hit = self.modpath.get((crate, path))
            if hit is None:
                return None
            mod, prefix = hit
            if (prefix + rest[0]) not in mod.defs and not prefix:
                # `pub use inner::Thing;` in this module: follow it
                again = mod.extra.get("uses", {}).get(rest[0])
                if again and self._depth < 6:
                    self._depth += 1
                    try:
                        cr, mp = self.place[mod.file.path]
                        return self._resolve(again + rest[1:], mod, cr, mp, mod.extra["uses"])
                    finally:
                        self._depth -= 1
            if len(rest) == 1:
                return mod.defs.get(prefix + rest[0])
            if len(rest) == 2:
                if (prefix + rest[0]) not in mod.defs:
                    return None
                return self._member(crate, mod.defs[prefix + rest[0]], rest[0], rest[1])
            return None
        if len(rest) == 1:
            return self.types.get((crate, rest[0]))
        if len(rest) == 2 and (crate, rest[0]) in self.types:
            return self._member(crate, self.types[(crate, rest[0])], rest[0], rest[1])
        return None

    def _member(self, crate: str, type_id: str, tname: str, name: str) -> str | None:
        """Type::name: a method, an enum variant (the enum itself), or a derived trait method."""
        hit = self.methods.get((crate, tname, name))
        if hit:
            return hit
        if self.kind.get(type_id) == "enum_item" and name[:1].isupper():
            return type_id
        if name in _DERIVED:
            return ts.BUILTIN
        return None

    # ---- pass 3: calls --------------------------------------------------------------------
    def _calls(
        self, m: ts.Module, body, prefix: str, crate: str, mp: tuple, uses: dict[str, list[str]]
    ) -> None:
        for item in body.named_children:
            t = item.type
            if t == "function_item":
                name = item.child_by_field_name("name").text.decode()
                src = m.defs.get(prefix + name)
                if src:
                    _Func(self, m, crate, mp, uses, item, src, None).run()
                    self._entry(m, item, src, name, prefix)
            elif t in ("impl_item", "trait_item"):
                field = "type" if t == "impl_item" else "name"
                tname = _type_name(item.child_by_field_name(field))
                if not tname:
                    continue
                for fn in (item.child_by_field_name("body") or item).named_children:
                    if fn.type != "function_item":
                        continue
                    fname = fn.child_by_field_name("name").text.decode()
                    src = m.defs.get(f"{prefix}{tname}.{fname}")
                    if src:
                        _Func(self, m, crate, mp, uses, fn, src, tname).run()
                        self._entry(m, fn, src, fname, prefix)
            elif t == "mod_item" and item.child_by_field_name("body") is not None:
                name = item.child_by_field_name("name").text.decode()
                inner_uses = dict(uses)
                self._uses(m, item.child_by_field_name("body"), inner_uses)
                self._calls(
                    m, item.child_by_field_name("body"), prefix + name + ".", crate,
                    (*mp, name), inner_uses,
                )  # fmt: skip
            elif t in _TYPES and t == "struct_item":
                attrs = _attributes(m, item)
                if any("Parser" in a and "derive" in a for a in attrs):
                    nid = m.defs.get(prefix + item.child_by_field_name("name").text.decode())
                    if nid:
                        self.g.entry(m, nid, EntryKind.CLI, "command-line arguments (clap)", item)

    def _entry(self, m: ts.Module, fn, src: str, name: str, prefix: str) -> None:
        path = m.file.path
        crate = self._crate_of(path)
        rel = path[len(crate) + 1 :] if crate else path
        is_bin = crate is not None and (
            (rel in self.roots[crate] and not rel.endswith("lib.rs")) or _bin_root(rel)
        )
        if name == "main" and not prefix and (is_bin or crate is None):
            self.g.entry(m, src, EntryKind.MAIN, "runs as a program", fn)
        for a in _attributes(m, fn):
            head = a.split("(", 1)[0].strip().rsplit("::", 1)[-1]
            if head in _ROUTE_ATTRS and '"/' in a:
                route = a.split('"', 2)[1] if a.count('"') >= 2 else ""
                self.g.entry(m, src, EntryKind.HTTP, f"{head.upper()} {route}", fn)


def _bin_root(rel: str) -> bool:
    """src/bin/tool.rs or src/bin/tool/main.rs: a program of the crate."""
    if not rel.startswith("src/bin/"):
        return False
    return rel.count("/") == 2 or (rel.count("/") == 3 and rel.endswith("/main.rs"))


def _attributes(m: ts.Module, item) -> list[str]:
    out = []
    c = item.prev_named_sibling
    while c is not None and c.type in ("attribute_item", "line_comment", "block_comment"):
        if c.type == "attribute_item":
            out.append(ts.text(m, c)[2:-1])
        c = c.prev_named_sibling
    return out


def _type_name(node) -> str | None:
    """The plain name of a type: ``&mut Foo<T>`` is ``Foo``, ``crate::a::Foo`` is ``Foo``."""
    while node is not None and node.type in ("reference_type", "generic_type", "pointer_type"):
        node = node.child_by_field_name("type")
    if node is None:
        return None
    if node.type == "type_identifier":
        return node.text.decode()
    if node.type == "scoped_type_identifier":
        name = node.child_by_field_name("name")
        return name.text.decode() if name is not None else None
    return None


def _path(m: ts.Module, node) -> list[str] | None:
    """The segments of a path expression, or None when it isn't one."""
    if node.type in ("identifier", "self", "crate", "super", "type_identifier", "metavariable"):
        return [ts.text(m, node)]
    if node.type == "scoped_identifier" or node.type == "scoped_type_identifier":
        path = node.child_by_field_name("path")
        name = node.child_by_field_name("name")
        head = _path(m, path) if path is not None else []
        if head is None or name is None:
            return None
        return [*head, ts.text(m, name)]
    if node.type == "generic_type" or node.type == "generic_function":
        inner = node.child_by_field_name("type") or node.child_by_field_name("function")
        return _path(m, inner) if inner is not None else None
    return None


def _flatten(m: ts.Module, node, base: list[str]) -> list[tuple[str, list[str]]]:
    """(local name, full path) for each name a `use` brings in."""
    t = node.type
    if t in ("identifier", "self", "crate", "super", "scoped_identifier"):
        p = _path(m, node) or []
        if p == ["self"] and base:
            return [(base[-1], base)]
        full = base + p
        return [(full[-1], full)] if full else []
    if t == "use_as_clause":
        p = _path(m, node.child_by_field_name("path")) or []
        alias = node.child_by_field_name("alias")
        return [(ts.text(m, alias), base + p)] if alias is not None and p else []
    if t == "scoped_use_list":
        p = node.child_by_field_name("path")
        head = (_path(m, p) or []) if p is not None else []
        lst = node.child_by_field_name("list")
        return _flatten(m, lst, base + head) if lst is not None else []
    if t == "use_list":
        out = []
        for c in node.named_children:
            out += _flatten(m, c, base)
        return out
    return []  # globs (`use x::*`) bring in names that can't be listed without the target


class _Func:
    """The calls inside one function. A type is (crate folder, name)."""

    def __init__(self, proj, m, crate, mp, uses, node, src, self_type) -> None:
        self.p, self.m, self.crate, self.mp, self.uses = proj, m, crate, mp, uses
        self.node, self.src = node, src
        self.self_type = (crate, self_type) if self_type else None
        self.locals: dict[str, tuple[str, str] | None] = {}
        self.raw: dict[str, tuple[object, ts.Module]] = {}  # name -> (written type, its file)

    def _key(self, typ, mod: ts.Module | None = None, self_type=None) -> tuple[str, str] | None:
        """A written type as (crate, name), read in MOD (default: this function's file)."""
        while typ is not None and typ.type in ("reference_type", "pointer_type"):
            typ = typ.child_by_field_name("type")
        while typ is not None and typ.type == "generic_type":
            base = _type_name(typ.child_by_field_name("type"))
            args = typ.child_by_field_name("type_arguments")
            if base not in _WRAPPERS or args is None or not args.named_children:
                typ = typ.child_by_field_name("type")
                break
            typ = args.named_children[0]
            while typ is not None and typ.type in ("reference_type", "pointer_type"):
                typ = typ.child_by_field_name("type")
        if typ is None:
            return None
        mod = mod or self.m
        segs = _path(mod, typ)
        if not segs:
            return None
        if segs == ["Self"]:
            return self_type if mod is not self.m or self_type else self.self_type
        crate, mp = self.p.place[mod.file.path]
        uses = mod.extra.get("uses", {}) if mod is not self.m else self.uses
        hit = self.p._resolve(segs, mod, crate, mp, uses)
        return self.p.type_key.get(hit or "")

    def _element(self, typ, mod: ts.Module):
        """What a loop over a value of the written type TYP yields: [T], &[T], Vec<T>."""
        while typ is not None and typ.type in ("reference_type", "pointer_type"):
            typ = typ.child_by_field_name("type")
        if typ is None:
            return None
        if typ.type == "array_type":
            return self._key(typ.child_by_field_name("element"), mod)
        if typ.type == "generic_type":
            base = _type_name(typ.child_by_field_name("type"))
            args = typ.child_by_field_name("type_arguments")
            if base in ("Vec", "VecDeque", "HashSet", "BTreeSet") and args is not None:
                first = args.named_children[0] if args.named_children else None
                return self._key(first, mod)
        return None

    def run(self) -> None:
        params = self.node.child_by_field_name("parameters")
        for p in params.named_children if params is not None else []:
            if p.type == "parameter":
                pat = p.child_by_field_name("pattern")
                if pat is not None and pat.type == "identifier":
                    typ = p.child_by_field_name("type")
                    self.locals[pat.text.decode()] = self._key(typ)
                    self.raw[pat.text.decode()] = (typ, self.m)
        body = self.node.child_by_field_name("body")
        if body is None:
            return
        for n in ts.walk(body, stop=frozenset({"function_item"})):
            if n.type == "let_declaration":
                self._let(n)
            elif n.type == "for_expression":
                self._for(n)
            elif n.type == "call_expression":
                self._call(n)

    def _let(self, n) -> None:
        pat = n.child_by_field_name("pattern")
        if pat is None:
            return
        if pat.type == "mut_pattern" and pat.named_children:
            pat = pat.named_children[0]
        if pat.type != "identifier":
            return
        typ = n.child_by_field_name("type")
        name = pat.text.decode()
        if typ is not None:
            self.locals[name] = self._key(typ)
            self.raw[name] = (typ, self.m)
        else:
            self.locals[name] = self.type_of(n.child_by_field_name("value"))

    def _for(self, n) -> None:
        pat = n.child_by_field_name("pattern")
        val = n.child_by_field_name("value")
        if pat is None or pat.type != "identifier" or val is None:
            return
        if val.type == "call_expression":  # xs.iter()
            fn = val.child_by_field_name("function")
            if fn is not None and fn.type == "field_expression":
                meth = fn.child_by_field_name("field")
                if meth is not None and meth.text in (b"iter", b"iter_mut", b"into_iter"):
                    val = fn.child_by_field_name("value")
        if val.type == "reference_expression" and val.named_children:
            val = val.named_children[-1]
        typ, mod = self._raw(val)
        self.locals[pat.text.decode()] = self._element(typ, mod) if typ is not None else None

    def _raw(self, expr):
        if expr is None:
            return None, None
        if expr.type == "identifier":
            return self.raw.get(expr.text.decode(), (None, None))
        if expr.type == "field_expression":
            base = self.type_of(expr.child_by_field_name("value"))
            field = expr.child_by_field_name("field")
            if base is None or field is None:
                return None, None
            ftype = self.p.fields.get(base, {}).get(field.text.decode())
            return ftype, self.p.field_mod.get(base)
        return None, None

    def type_of(self, expr, depth: int = 0) -> tuple[str, str] | None:
        if expr is None or depth > 6:
            return None
        if expr.type == "self":
            return self.self_type
        if expr.type == "identifier":
            return self.locals.get(expr.text.decode())
        if expr.type == "field_expression":
            ftype, mod = self._raw(expr)
            return self._key(ftype, mod) if ftype is not None and mod is not None else None
        if expr.type in ("reference_expression", "parenthesized_expression", "await_expression"):
            inner = expr.named_children[-1] if expr.named_children else None
            return self.type_of(inner, depth + 1)
        if expr.type == "try_expression":
            return self.type_of(expr.named_children[0] if expr.named_children else None, depth + 1)
        if expr.type == "struct_expression":
            return self._key(expr.child_by_field_name("name"))
        if expr.type == "call_expression":
            fn = expr.child_by_field_name("function")
            if fn is not None and fn.type == "field_expression":
                meth = fn.child_by_field_name("field")
                if meth is not None and meth.text.decode() in _PASS:
                    return self.type_of(fn.child_by_field_name("value"), depth + 1)
            target = self._target(expr, record=False)
            ret = self.p.returns.get(target or "")
            if ret is None:
                return None
            typ, owner, mod = ret
            return self._key(typ, mod, owner)
        return None

    def _target(self, call, record: bool = True) -> str | None:
        fn = call.child_by_field_name("function")
        if fn is not None and fn.type == "generic_function":  # x.parse::<T>()
            inner = fn.child_by_field_name("function")
            if inner is not None and inner.type == "field_expression":
                fn = inner
        if fn is None:
            return None
        if fn.type == "field_expression":
            recv = fn.child_by_field_name("value")
            meth = fn.child_by_field_name("field")
            if meth is None:
                return None
            t = self.type_of(recv)
            if t is None:
                name = meth.text.decode()
                if name in _STD_METHODS and name not in self.p.method_names:
                    return ts.BUILTIN  # a method of a standard type: no type in the repo has it
                return None
            name = meth.text.decode()
            hit = self.p.methods.get((t[0], t[1], name))
            if hit is None and (
                name in _DERIVED or (name in _STD_METHODS and name not in self.p.method_names)
            ):
                return ts.BUILTIN  # derived, or a method of the Result or Option around it
            return hit
        segs = _path(self.m, fn)
        if segs is None:
            return None
        if len(segs) == 1 and segs[0] in self.locals:
            return None  # a closure held in a variable
        target = self.p._resolve(segs, self.m, self.crate, self.mp, self.uses, self.self_type)
        if target is None and len(segs) == 1 and segs[0] in _PRELUDE:
            return ts.BUILTIN
        return target

    def _call(self, call) -> None:
        fn = call.child_by_field_name("function")
        if fn is None:
            return
        callee = ts.text(self.m, fn)[:200]
        target = self._target(call)
        conf = Confidence.EXACT
        if fn.type == "field_expression" and fn.child_by_field_name("value").type != "self":
            conf = Confidence.LIKELY
        self.p.g.call(self.m, self.src, call, callee, target, conf)
        if target and target.startswith("ext:"):
            api = target[4:]
            spec = EFFECTS.get(api)
            if spec:
                self.p.g.effect(self.m, self.src, spec, api.replace(".", "::"), call)
        if fn.type == "field_expression":
            meth = fn.child_by_field_name("field")
            args = call.child_by_field_name("arguments")
            if meth is not None and meth.text == b"route" and args is not None:
                first = args.named_children[0] if args.named_children else None
                if first is not None and first.type == "string_literal":
                    route = ts.text(self.m, first).strip('"')
                    if route.startswith("/"):
                        self.p.g.entry(self.m, self.src, EntryKind.HTTP, f"ANY {route}", call)
