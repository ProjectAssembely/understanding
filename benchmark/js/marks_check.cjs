// Compiles (never runs) each original file and its marked copy, to check that marking a real
// repo's functions for the sky monitor never breaks code that parsed before. Reads JSON lines
// {orig, marked, esm, ts} on stdin; prints one JSON line per file. Needs
// --experimental-vm-modules for ES modules.
"use strict";
const fs = require("node:fs");
const vm = require("node:vm");
const Module = require("node:module");

function compile(source, ts, esm) {
  if (ts) source = Module.stripTypeScriptTypes(source, { mode: "strip" });
  if (esm) new vm.SourceTextModule(source);
  else new vm.Script(Module.wrap(source));
}

process.emitWarning = () => {};
const lines = fs.readFileSync(0, "utf8").split("\n").filter(Boolean);
for (const line of lines) {
  const f = JSON.parse(line);
  const out = { orig: f.orig, before: "ok", after: "ok" };
  for (const [key, file] of [["before", f.orig], ["after", f.marked]]) {
    try {
      compile(fs.readFileSync(file, "utf8"), f.ts, f.esm);
    } catch (err) {
      out[key] = String(err && err.message).slice(0, 200);
    }
  }
  process.stdout.write(JSON.stringify(out) + "\n");
}
