"""The Go, Rust and Java adapters: modules, definitions, imports, calls through declared types,
effects and entry points, on small repos written for the purpose."""

from __future__ import annotations

import pytest

pytest.importorskip("tree_sitter_go")
pytest.importorskip("tree_sitter_rust")
pytest.importorskip("tree_sitter_java")

from understanding.adapters.base import SourceFile  # noqa: E402
from understanding.adapters.go import GoAdapter  # noqa: E402
from understanding.adapters.java import JavaAdapter  # noqa: E402
from understanding.adapters.rust import RustAdapter  # noqa: E402
from understanding.analyze import analyze  # noqa: E402
from understanding.ingest.limits import Snapshot  # noqa: E402
from understanding.schema import EdgeKind, EffectCategory, EntryKind, NodeKind  # noqa: E402


def _parse(adapter, files: dict[str, str]):
    srcs = [SourceFile(p, t.encode(), "abc") for p, t in files.items() if adapter.handles(p)]
    return adapter.parse(srcs)


def _calls(result) -> set[tuple[str, str]]:
    return {(e.source, e.target) for e in result.edges if e.kind == EdgeKind.CALLS}


GO = {
    "go.mod": "module example.com/shop\n\ngo 1.22\n",
    "cmd/shop/main.go": """package main

import (
\t"flag"
\t"net/http"
\t"os"

\t"example.com/shop/internal/store"
)

// main starts the shop.
func main() {
\tflag.Parse()
\ts := store.New(os.Getenv("DB"))
\tsrv := &Server{st: s}
\thttp.HandleFunc("/items", srv.items)
\tsrv.run()
}
""",
    "cmd/shop/server.go": """package main

import "example.com/shop/internal/store"

// Server answers requests.
type Server struct {
\tst *store.Store
}

func (s *Server) run() { s.st.Load("x") }

func (s *Server) items(w http.ResponseWriter, r *http.Request) {
\tn := s.st.Count()
\t_ = len(helper(n))
}

func helper(n int) string { return "" }
""",
    "internal/store/store.go": """package store

import "os"

// Store keeps items.
type Store struct{ path string }

// New opens a store.
func New(path string) *Store { return &Store{path: path} }

func (s *Store) Load(name string) { os.ReadFile(s.path) }

func (s *Store) Count() int { return 0 }
""",
    "internal/store/store_test.go": 'package store\n\nfunc TestX() { New("") }\n',
}


def test_go_definitions_and_calls() -> None:
    r = _parse(GoAdapter(), GO)
    nodes = {n.id: n for n in r.nodes}
    assert nodes["internal.store.store:Store"].kind == NodeKind.CLASS
    assert nodes["internal.store.store:Store.Load"].parent == "internal.store.store:Store"
    assert nodes["cmd.shop.main:main"].doc == "main starts the shop."
    calls = _calls(r)
    assert ("cmd.shop.main:main", "internal.store.store:New") in calls  # an imported package
    assert ("cmd.shop.main:main", "cmd.shop.server:Server.run") in calls  # &Server{} literal
    assert ("cmd.shop.server:Server.run", "internal.store.store:Store.Load") in calls  # field
    assert ("cmd.shop.server:Server.items", "cmd.shop.server:helper") in calls
    assert ("cmd.shop.main:main", "ext:os.Getenv") in calls
    assert not any(t.startswith("ext:len") for _, t in calls)  # a builtin, not a library
    kinds = {(e.node, e.kind, e.detail) for e in r.entry_points}
    assert ("cmd.shop.main:main", EntryKind.MAIN, "runs as a program (package main)") in kinds
    assert ("cmd.shop.server:Server.items", EntryKind.HTTP, "ANY /items") in kinds
    assert any(k == EntryKind.CLI for _, k, _ in kinds)
    cats = {(e.node, e.category) for e in r.effects}
    assert ("internal.store.store:Store.Load", EffectCategory.FS) in cats
    assert ("cmd.shop.main:main", EffectCategory.ENV) in cats
    imports = {(e.source, e.target) for e in r.edges if e.kind == EdgeKind.IMPORTS}
    assert ("cmd.shop.main", "internal.store.store") in imports


RUST = {
    "Cargo.toml": '[package]\nname = "word-count"\nversion = "0.1.0"\n',
    "src/main.rs": """//! Counts words.
mod count;
use crate::count::{Counter, tally as go};
use std::fs;

fn main() {
    let text = fs::read_to_string("in.txt").unwrap();
    let mut c = Counter::new();
    c.add(&text);
    go(&c);
    count::report(&c);
}
""",
    "src/count.rs": """use std::collections::HashMap;

/// Keeps counts.
#[derive(Default)]
pub struct Counter { words: HashMap<String, usize>, log: Log }

pub struct Log;

impl Log { pub fn note(&self) {} }

impl Counter {
    pub fn new() -> Self { Counter::default() }
    pub fn add(&mut self, text: &str) { self.log.note(); self.bump(text); }
    fn bump(&mut self, w: &str) { let _ = w.len(); }
}

pub fn tally(c: &Counter) -> usize { c.words.len() }
pub fn report(c: &Counter) { tally(c); std::process::Command::new("echo"); }
""",
}


def test_rust_paths_impls_and_types() -> None:
    r = _parse(RustAdapter(), RUST)
    nodes = {n.id: n for n in r.nodes}
    assert nodes["word_count.count:Counter"].doc == "Keeps counts."
    assert nodes["word_count.count:Counter.add"].parent == "word_count.count:Counter"
    assert nodes["word_count.main"].doc == "Counts words."
    calls = _calls(r)
    assert ("word_count.main:main", "word_count.count:Counter.new") in calls  # use + Type::
    assert ("word_count.main:main", "word_count.count:Counter.add") in calls  # let from new()
    assert ("word_count.main:main", "word_count.count:tally") in calls  # `as` alias
    assert ("word_count.main:main", "word_count.count:report") in calls  # mod path
    assert ("word_count.count:Counter.add", "word_count.count:Log.note") in calls  # field
    assert ("word_count.count:Counter.add", "word_count.count:Counter.bump") in calls  # self
    assert ("word_count.main:main", "ext:std.fs.read_to_string") in calls
    assert [(e.node, e.kind) for e in r.entry_points] == [("word_count.main:main", EntryKind.MAIN)]
    cats = {(e.node, e.category) for e in r.effects}
    assert ("word_count.main:main", EffectCategory.FS) in cats
    assert ("word_count.count:report", EffectCategory.PROCESS) in cats


JAVA = {
    "src/main/java/com/acme/notes/App.java": """package com.acme.notes;

import com.acme.notes.store.NoteStore;
import static com.acme.notes.util.Text.clean;

/** Starts the notes app. */
public class App {
    private final NoteStore store = new NoteStore();

    public static void main(String[] args) {
        App app = new App();
        app.add(clean(args[0]));
        System.getenv("HOME");
    }

    void add(String text) {
        store.save(text);
        this.log();
        var s = new NoteStore();
        s.count().toString();
    }

    private void log() {}
}
""",
    "src/main/java/com/acme/notes/store/NoteStore.java": """package com.acme.notes.store;

import java.nio.file.Files;
import java.nio.file.Path;

public class NoteStore extends BaseStore {
    public void save(String text) throws Exception {
        Files.writeString(Path.of("n.txt"), text);
        check();
    }

    public Integer count() { return 0; }
}
""",
    "src/main/java/com/acme/notes/store/BaseStore.java": """package com.acme.notes.store;

abstract class BaseStore {
    protected void check() {}
}
""",
    "src/main/java/com/acme/notes/util/Text.java": """package com.acme.notes.util;

public final class Text {
    public static String clean(String s) { return s.trim(); }
}
""",
    "src/main/java/com/acme/notes/web/NoteController.java": """package com.acme.notes.web;

@RestController
public class NoteController {
    @GetMapping("/notes")
    public String list() { return ""; }
}
""",
}


def test_java_types_imports_and_inheritance() -> None:
    r = _parse(JavaAdapter(), JAVA)
    nodes = {n.id: n for n in r.nodes}
    assert "notes.App" in nodes  # the shared com.acme prefix is cut
    assert nodes["notes.App:App"].doc == "Starts the notes app."
    calls = _calls(r)
    assert ("notes.App:App.main", "notes.App:App.add") in calls  # a local's declared type
    assert ("notes.App:App.main", "notes.util.Text:Text.clean") in calls  # static import
    assert ("notes.App:App.add", "notes.store.NoteStore:NoteStore.save") in calls  # field
    assert ("notes.App:App.add", "notes.App:App.log") in calls  # this.
    assert ("notes.App:App.add", "notes.store.NoteStore:NoteStore.count") in calls  # var
    assert ("notes.App:App.add", "ext:java.lang.Integer.toString") in calls  # return type
    assert (
        "notes.store.NoteStore:NoteStore.save",
        "notes.store.BaseStore:BaseStore.check",
    ) in calls
    assert ("notes.App:App.main", "notes.App:App") in calls  # new App()
    assert ("notes.App:App.main", "ext:java.lang.System.getenv") in calls
    kinds = {(e.node, e.kind, e.detail) for e in r.entry_points}
    assert ("notes.App:App.main", EntryKind.MAIN, "runs as a program (main)") in kinds
    assert ("notes.web.NoteController:NoteController.list", EntryKind.HTTP, "GET /notes") in kinds
    cats = {(e.node, e.category) for e in r.effects}
    assert ("notes.store.NoteStore:NoteStore.save", EffectCategory.FS) in cats
    assert ("notes.App:App.main", EffectCategory.ENV) in cats


def test_all_three_join_one_analysis() -> None:
    files = {**GO, **{f"rs/{k}": v for k, v in RUST.items()}, **JAVA}
    snap = Snapshot(
        repo="mixed",
        commit_sha="abc",
        files=[SourceFile(p, t.encode(), "abc") for p, t in files.items()],
    )
    data = analyze(snap).to_dict()  # checks that every edge and parent points at a node
    langs = {n["language"] for n in data["nodes"] if n.get("language")}
    assert {"go", "rust", "java"} <= langs
