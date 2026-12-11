"""The JavaScript/TypeScript adapter: modules, definitions, imports, calls, effects, entries."""

from __future__ import annotations

import pytest

pytest.importorskip("tree_sitter")

from understanding.adapters.base import SourceFile  # noqa: E402
from understanding.adapters.javascript import JavaScriptAdapter, module_name  # noqa: E402
from understanding.schema import Confidence, EdgeKind, EntryKind, NodeKind  # noqa: E402

FILES = {
    "package.json": '{"name": "demo", "bin": {"demo": "bin/cli.js"}}',
    "tsconfig.json": '{ // comment\n "compilerOptions": {"baseUrl": ".", '
    '"paths": {"@/*": ["src/*"]},},\n}',
    "src/util/index.ts": '/** Helpers for strings. */\nexport { slug } from "./slug";\n'
    'export * from "./math";\n',
    "src/util/slug.ts": "/** Make a URL slug. */\n"
    "export function slug(s: string): string { return clean(s).toLowerCase(); }\n"
    "function clean(s: string) { return s.trim(); }\n",
    "src/util/math.ts": "export const add = (a: number, b: number) => a + b;\n",
    "src/base.ts": "export class Base { go() { return 1; } }\n",
    "src/app.ts": """import express from "express";
import { slug, add } from "@/util";
import * as fs from "node:fs";
import { Base } from "./base";
export class Svc extends Base {
  run() { this.helper(); this.go(); return slug("x") + add(1, 2); }
  helper = () => fs.readFileSync("/etc/hosts");
}
const app = express();
app.get("/hi", handler);
function handler(req, res) { const s = new Svc(); s.run(); res.send(process.env.NAME); }
export default async function main() { await fetch("https://x.io"); eval("1"); mystery(); }
""",
    "bin/cli.js": """#!/usr/bin/env node
const { execSync } = require("child_process");
const app = require("../src/app");
const { Command } = require("commander");
const program = new Command();
if (require.main === module) { execSync("ls"); app.default(); }
""",
    "lib/response.js": """var http = require('http');
var path = require('path');
var basename = path.basename;
var res = Object.create(http.ServerResponse.prototype);
module.exports = res;
res.contentType = res.type = function contentType(t) { return this.set('a', t); };
res.set = function set(f, v) { this.removeHeader(f); return basename(v); };
""",
    "lib/user.js": """var res = require('./response');
function go() { res.type('x'); }
module.exports = { go };
""",
}


@pytest.fixture(scope="module")
def result():
    adapter = JavaScriptAdapter()
    files = [
        SourceFile(path, text.encode(), "abc")
        for path, text in FILES.items()
        if adapter.handles(path)
    ]
    return adapter.parse(files)


def _calls(result) -> dict[tuple[str, str], Confidence]:
    return {(e.source, e.target): e.confidence for e in result.edges if e.kind == EdgeKind.CALLS}


def test_module_names_follow_python_shape():
    assert module_name("src/components/Button.tsx") == ("components.Button", False)
    assert module_name("src/util/index.ts") == ("util", True)
    assert module_name("lib/foo.test.js") == ("foo_test", False)


def test_handles_skips_types_bundles_and_dependencies():
    a = JavaScriptAdapter()
    assert a.handles("src/a.ts") and a.handles("x.mjs") and a.handles("package.json")
    assert not a.handles("src/a.d.ts")
    assert not a.handles("dist/a.js")
    assert a.handles("vendor/a.js")  # vendored code ships with the package
    assert not a.handles("node_modules/x/index.js")
    assert not a.handles("static/app.min.js")


def test_definitions_and_docs(result):
    nodes = {n.id: n for n in result.nodes}
    assert nodes["util"].kind == NodeKind.PACKAGE
    assert nodes["util"].doc == "Helpers for strings."
    assert nodes["util.slug"].parent == "util"
    assert nodes["util.slug:slug"].doc == "Make a URL slug."
    assert nodes["app:Svc"].kind == NodeKind.CLASS
    assert nodes["app:Svc.helper"].parent == "app:Svc"
    assert "response:res.type" in nodes


def test_imports_resolve_relative_alias_and_reexports(result):
    calls = _calls(result)
    assert calls[("app:Svc.run", "util.slug:slug")] == Confidence.EXACT  # via @/util re-export
    assert calls[("app:Svc.run", "util.math:add")] == Confidence.EXACT  # via export *
    assert calls[("util.slug:slug", "util.slug:clean")] == Confidence.EXACT
    assert ("bin.cli", "app:main") in calls  # require(...).default
    imports = {(e.source, e.target) for e in result.edges if e.kind == EdgeKind.IMPORTS}
    assert ("app", "ext:express") in imports and ("app", "util") in imports


def test_methods_through_this_super_and_new(result):
    calls = _calls(result)
    assert calls[("app:Svc.run", "app:Svc.helper")] == Confidence.LIKELY
    assert calls[("app:Svc.run", "base:Base.go")] == Confidence.LIKELY  # inherited
    assert calls[("app:handler", "app:Svc.run")] == Confidence.LIKELY  # s = new Svc()
    assert ("app:handler", "app:Svc") in calls


def test_commonjs_objects_and_prototypes(result):
    calls = _calls(result)
    # this.set inside res.type, and the alias res.contentType
    assert ("response:res.type", "response:res.set") in calls
    # an inherited method from Node's http.ServerResponse
    assert ("response:res.set", "ext:http.ServerResponse.removeHeader") in calls
    # var basename = path.basename
    assert ("response:res.set", "ext:path.basename") in calls
    # another module calling the exported object
    assert calls[("user:go", "response:res.type")] == Confidence.EXACT


def test_unknown_calls_are_reported_not_guessed(result):
    unresolved = {u.expression for u in result.unresolved}
    assert "mystery()" in unresolved
    assert "res.send(process.env.NAME)" in unresolved
    assert not any(e.target.endswith("mystery") for e in result.edges)


def test_effects(result):
    got = {(e.node, e.category.value, e.api) for e in result.effects}
    assert ("app:main", "network", "fetch") in got
    assert ("app:main", "code", "eval") in got
    assert ("app:Svc.helper", "fs", "fs.readFileSync") in got
    assert ("app:handler", "env", "process.env") in got
    assert ("bin.cli", "process", "child_process.execSync") in got


def test_entry_points(result):
    got = {(e.node, e.kind, e.detail) for e in result.entry_points}
    assert ("app:handler", EntryKind.HTTP, "GET /hi") in got
    assert ("bin.cli", EntryKind.MAIN, "runs as a script") in got
    assert ("bin.cli", EntryKind.SCRIPT, "command 'demo'") in got
    assert ("bin.cli", EntryKind.CLI, "command-line parser (commander)") in got


def test_bundled_files_are_skipped():
    adapter = JavaScriptAdapter()
    line = "var a=" + "1+" * 60_000 + "1;"
    res = adapter.parse([SourceFile("src/big.js", line.encode(), "x")])
    assert not [n for n in res.nodes if n.kind != NodeKind.EXTERNAL]
    assert any("bundled" in e for e in res.errors)
    # a small file on one line is how hand-hidden code looks: it is still read
    small = "function f(){require('child_process').exec('ls')}"
    res = adapter.parse([SourceFile("src/one.js", small.encode(), "x")])
    assert any(e.api == "child_process.exec" for e in res.effects)
