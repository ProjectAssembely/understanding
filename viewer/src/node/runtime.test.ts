import { describe, expect, it } from "vitest";
import { runNode } from "./runtime";
import { toCommonJs } from "./transform";
import { Vfs } from "./vfs";

// the Python tests' fixture: a small CLI in CommonJS, an ES module, and TypeScript
const FIXTURE = import.meta.glob("../../../tests/fixtures/js_run/**/*", { query: "?raw", import: "default", eager: true }) as Record<string, string>;

function filesOf(): [string, string][] {
  return Object.entries(FIXTURE).map(([p, t]) => ["/repo/" + p.replace(/^.*\/js_run\//, ""), t]);
}

/** Run ARGV over FILES, typing INPUT; resolves with what it printed and how it ended. */
function run(files: [string, string][], argv: string[], input: string[] = [], extra: { esm?: Record<string, boolean> } = {}) {
  return new Promise<{ out: string; err: string; outcome: string }>((done) => {
    let out = "";
    let err = "";
    const lines = [...input];
    runNode({
      vfs: new Vfs(files),
      esm: (rel) => extra.esm?.[rel],
      argv,
      write: (fd, t) => (fd === 1 ? (out += t) : (err += t)),
      readLineSync: () => (lines.length ? lines.shift()! + "\n" : null),
      readLine: async () => {
        await new Promise((r) => setTimeout(r, 2));
        return lines.length ? lines.shift()! + "\n" : null;
      },
      transform: toCommonJs,
      finish: (outcome) => done({ out, err, outcome }),
    });
  });
}

describe("Node programs in the browser sandbox", () => {
  it("runs a CommonJS program that reads lines with readline", async () => {
    const r = await run(filesOf(), ["bin/tally.js", "2"], ["the cat the dog", "the end", "quit", "never read"]);
    expect(r.err).toBe("");
    expect(r.out).toBe("the 3\ncat 1\n4 words\n");
    expect(r.outcome).toBe("finished");
  });
  it("runs an ES module with top-level await", async () => {
    const r = await run(filesOf(), ["esm/main.js", "you"]);
    expect(r.out).toBe("hello YOU\n");
    expect(r.outcome).toBe("finished");
  });
  it("runs TypeScript with extensionless imports", async () => {
    const files = filesOf();
    const entry = JSON.parse(files.find(([p]) => p === "/repo/ts/package.json")![1]).bin;
    const bin = typeof entry === "string" ? entry : Object.values(entry)[0];
    const r = await run(files, [`ts/${bin}`, "3", "4"]);
    expect(r.err).toBe("");
    expect(r.outcome).toBe("finished");
    expect(r.out.length).toBeGreaterThan(0);
  });
  it("reports process.exit codes and uncaught errors", async () => {
    expect((await run([["/repo/a.js", "console.log('x'); process.exit(3); console.log('no')"]], ["a.js"])).outcome).toBe("exited with 3");
    const r = await run([["/repo/a.js", "function boom() { throw new TypeError('bad thing') }\nsetTimeout(boom, 5)"]], ["a.js"]);
    expect(r.outcome).toBe("failed: TypeError: bad thing");
    expect(r.err).toContain("TypeError: bad thing");
  });
  it("waits for timers, and ends when nothing is left", async () => {
    const r = await run([["/repo/a.js", "let n = 0; const t = setInterval(() => { console.log(++n); if (n === 3) clearInterval(t) }, 5)"]], ["a.js"]);
    expect(r.out).toBe("1\n2\n3\n");
    expect(r.outcome).toBe("finished");
  });
  it("loads packages from node_modules, through exports and main", async () => {
    const files: [string, string][] = [
      ["/repo/a.js", "const up = require('up'); const { lo } = require('up/lo'); const d = require('@x/d'); console.log(up('a'), lo('B'), d.v)"],
      ["/repo/node_modules/up/package.json", JSON.stringify({ name: "up", exports: { ".": { require: "./cjs/up.cjs", import: "./up.mjs" }, "./lo": "./lo.js" } })],
      ["/repo/node_modules/up/cjs/up.cjs", "module.exports = (s) => s.toUpperCase()"],
      ["/repo/node_modules/up/lo.js", "exports.lo = (s) => s.toLowerCase()"],
      ["/repo/node_modules/@x/d/package.json", JSON.stringify({ name: "@x/d", main: "lib/index" })],
      ["/repo/node_modules/@x/d/lib/index.js", "exports.v = 7"],
    ];
    expect((await run(files, ["a.js"])).out).toBe("A b 7\n");
  });
  it("gives Node's own modules, and explains the ones it can't run", async () => {
    const r = await run(
      [["/repo/a.js", "const fs = require('fs'); const path = require('node:path'); fs.writeFileSync('out/x.txt', 'hi'); console.log(fs.readFileSync(path.join(__dirname, 'out', 'x.txt'), 'utf8'), require('os').platform()); require('child_process').execSync('ls')"]],
      ["a.js"],
    );
    expect(r.out).toBe("hi linux\n");
    expect(r.outcome).toMatch(/^failed: Error: child_process\.execSync is not available in the browser sandbox/);
  });
  it("prints objects the way Node does", async () => {
    const r = await run([["/repo/a.js", "console.log({ a: 1, b: 'x', c: [1, 2], d: new Map([[1, 2]]) }, 'and', 5)"]], ["a.js"]);
    expect(r.out).toBe("{ a: 1, b: 'x', c: [ 1, 2 ], d: Map(1) { 1 => 2 } } and 5\n");
  });
  it("reads all of stdin with fs.readFileSync(0)", async () => {
    const r = await run([["/repo/a.js", "const t = require('fs').readFileSync(0, 'utf8'); console.log(t.trim().split('\\n').length)"]], ["a.js"], ["a", "b", "c"]);
    expect(r.out).toBe("3\n");
  });
});

describe("module scope", () => {
  it("lets a module declare its own process, Buffer or console", async () => {
    const r = await run([["/repo/a.js", "const process = require('process'); const { Buffer } = require('buffer'); const console = require('console'); console.log(process.argv.length, Buffer.from('hi').length)"]], ["a.js", "x"]);
    expect(r.out).toBe("3 2\n");
  });
  it("allows a top-level return in CommonJS", async () => {
    const r = await run([["/repo/a.js", "console.log('a'); if (true) return; console.log('b')"]], ["a.js"]);
    expect(r.out).toBe("a\n");
  });
});

describe("ES module details", () => {
  it("gives a module's 'module.exports' export to require, and lets it make its own require", async () => {
    const r = await run(
      [
        ["/repo/a.cjs", "const y = require('./y.mjs'); console.log(typeof y, y('q'))"],
        ["/repo/y.mjs", "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url); const up = (s) => s.toUpperCase() + require('./n.json').n; export default up; export { up as 'module.exports' };"],
        ["/repo/n.json", '{"n": 1}'],
      ],
      ["a.cjs"],
    );
    expect(r.err).toBe("");
    expect(r.out).toBe("function Q1\n");
  });
  it("treats a .js file in a type: module package as a module even without imports", async () => {
    const r = await run(
      [
        ["/repo/package.json", '{"type": "module"}'],
        ["/repo/a.js", "const n = await Promise.resolve(4); console.log(n, typeof __filename)"],
      ],
      ["a.js"],
      [],
      { esm: { "a.js": false } },
    );
    expect(r.out).toBe("4 undefined\n");
  });
});
