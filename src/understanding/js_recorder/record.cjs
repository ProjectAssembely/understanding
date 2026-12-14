// Record one run of a JavaScript/TypeScript program: every call into the repo's own functions,
// in order, in the same record the Python recorder writes. Started by the sky monitor (or
// `understanding record`) as:
//
//   node record.cjs --root DIR --inst DIR --out trace.json [--live calls.jsonl]
//        [--timeout S] [--deps DIR] -- entry.js args...
//
// --inst holds marked copies of the repo's files (js_instrument.py); this loads them in place
// of the originals, through Node's module hooks, so the repo itself is never changed. --deps is
// a node_modules folder installed outside the repo (in a sandbox the repo is read-only).
// It runs the program, so it must only ever be pointed at code you trust or at a sandbox.
"use strict";
const fs = require("node:fs");
const path = require("node:path");
const Module = require("node:module");
const { pathToFileURL, fileURLToPath } = require("node:url");
const makeRecorder = require("./runtime.js");

function parse(argv) {
  const cut = argv.indexOf("--");
  if (cut < 0) throw new Error("usage: record.cjs --root DIR --inst DIR --out FILE -- ENTRY ...");
  const opts = { timeout: 0 };
  for (let i = 0; i < cut; i += 2) opts[argv[i].replace(/^--/, "")] = argv[i + 1];
  opts.target = argv.slice(cut + 1);
  if (!opts.root || !opts.out || !opts.target.length) throw new Error("record.cjs: nothing to run");
  return opts;
}

const opts = parse(process.argv.slice(2));
const root = fs.realpathSync(opts.root);
const inst = opts.inst ? path.resolve(opts.inst) : null;
let manifest = { files: {} };
try {
  if (inst) manifest = JSON.parse(fs.readFileSync(path.join(inst, "manifest.json"), "utf8"));
} catch {
  /* nothing marked: the program still runs, with no calls to show */
}

const { performance } = require("node:perf_hooks");
const rec = makeRecorder(() => performance.now());
Object.defineProperty(globalThis, "__understanding_rec", { value: rec, enumerable: false });

// ---- the live stream ------------------------------------------------------------------------
let liveFd = opts.live ? fs.openSync(opts.live, "a") : null;
let lastFlush = 0;
function flush() {
  lastFlush = performance.now();
  const items = rec.drain();
  if (liveFd !== null && items.length) {
    fs.writeSync(liveFd, items.map((x) => JSON.stringify(x)).join("\n") + "\n");
  }
}
rec.tick = () => {
  if (performance.now() - lastFlush > 150) flush();
};
const timer = setInterval(flush, 150);
timer.unref();

let written = false;
let outcome = null;
function write(final) {
  if (written) return;
  written = true;
  flush();
  if (liveFd !== null) {
    fs.writeSync(liveFd, JSON.stringify({ outcome: final }) + "\n");
    fs.closeSync(liveFd);
    liveFd = null;
  }
  fs.writeFileSync(opts.out, JSON.stringify(rec.result(opts.target, final)));
}

process.on("uncaughtExceptionMonitor", (err) => {
  const text = err && err.name ? `${err.name}: ${err.message}` : String(err);
  outcome = outcome || `failed: ${text}`.slice(0, 160);
});
process.on("exit", (code) => {
  write(outcome || (code ? `exited with ${code}` : "finished"));
});
for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => {
    outcome = "stopped";
    process.exit(130);
  });
}
const limit = Number(opts.timeout) || 0;
if (limit > 0) {
  setTimeout(() => {
    outcome = "timeout";
    process.exit(124);
  }, limit * 1000).unref();
}

// ---- loading the marked copies --------------------------------------------------------------
function relOf(file) {
  const rel = path.relative(root, file);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return null;
  return rel.split(path.sep).join("/");
}

const typeCache = new Map();
/** "module" when the nearest package.json says "type": "module". */
function packageType(dir) {
  const seen = [];
  let type = "commonjs";
  for (let d = dir; ; d = path.dirname(d)) {
    if (typeCache.has(d)) {
      type = typeCache.get(d);
      break;
    }
    seen.push(d);
    const pj = path.join(d, "package.json");
    if (fs.existsSync(pj)) {
      try {
        type = JSON.parse(fs.readFileSync(pj, "utf8")).type === "module" ? "module" : "commonjs";
      } catch {
        type = "commonjs";
      }
      break;
    }
    if (path.dirname(d) === d) break;
  }
  for (const d of seen) typeCache.set(d, type);
  return type;
}

/** How Node should read FILE: "module" or "commonjs". */
function formatOf(file, esm) {
  if (/\.m[jt]s$/.test(file)) return "module";
  if (/\.c[jt]s$/.test(file)) return "commonjs";
  if (packageType(path.dirname(file)) === "module") return "module";
  return esm ? "module" : "commonjs";
}

function stripTypes(file, source) {
  if (!/\.[mc]?tsx?$/.test(file)) return source;
  if (typeof Module.stripTypeScriptTypes !== "function") {
    throw new Error("running TypeScript needs Node 22.13 or newer");
  }
  // Node calls this experimental and says so on the program's output: not the program's words
  const warn = process.emitWarning;
  process.emitWarning = (w, ...rest) => {
    if (!String((w && w.message) || w).includes("stripTypeScriptTypes")) warn.call(process, w, ...rest);
  };
  try {
    return Module.stripTypeScriptTypes(source, { mode: "strip" });
  } catch {
    return Module.stripTypeScriptTypes(source, { mode: "transform", sourceMap: false });
  } finally {
    process.emitWarning = warn;
  }
}

/** The marked copy of FILE, or null to load the original. */
function marked(file) {
  const rel = relOf(file);
  if (!rel || !inst || !manifest.files[rel]) return null;
  const source = stripTypes(file, fs.readFileSync(path.join(inst, rel), "utf8"));
  return { source, format: formatOf(file, manifest.files[rel].esm) };
}

const TS_TRIES = [".ts", ".tsx", ".mts", ".cts", ".js", ".mjs", ".cjs", "/index.ts", "/index.tsx", "/index.js"];
const deps = opts.deps ? path.resolve(opts.deps) : null;

if (typeof Module.registerHooks === "function") {
  Module.registerHooks({
    resolve(specifier, context, next) {
      try {
        return next(specifier, context);
      } catch (err) {
        // TypeScript style: "./util" for util.ts, "./util.js" for util.ts
        if (/^\.\.?\//.test(specifier) && context.parentURL && context.parentURL.startsWith("file:")) {
          const base = path.resolve(path.dirname(fileURLToPath(context.parentURL)), specifier);
          const stem = base.replace(/\.[mc]?js$/, "");
          for (const tail of TS_TRIES) {
            for (const cand of [stem + tail, base + tail]) {
              if (fs.existsSync(cand) && fs.statSync(cand).isFile()) {
                return { url: pathToFileURL(cand).href, shortCircuit: true };
              }
            }
          }
        }
        // a package installed outside the repo
        if (deps && !/^(\.|\/|node:|file:)/.test(specifier)) {
          const from = path.join(deps, "x.js");
          if ((context.conditions || []).includes("require")) {
            const file = Module.createRequire(from).resolve(specifier);
            return { url: pathToFileURL(file).href, shortCircuit: true };
          }
          return next(specifier, { ...context, parentURL: pathToFileURL(from).href });
        }
        throw err;
      }
    },
    load(url, context, next) {
      if (url.startsWith("file:")) {
        const got = marked(fileURLToPath(url));
        if (got) return { format: got.format, source: got.source, shortCircuit: true };
      }
      return next(url, context);
    },
  });
} else {
  // Node before 22.15: CommonJS files only
  const compile = Module.prototype._compile;
  Module.prototype._compile = function (content, filename) {
    const got = marked(filename);
    return compile.call(this, got ? got.source : content, filename);
  };
  if (deps) process.env.NODE_PATH = [deps, process.env.NODE_PATH].filter(Boolean).join(path.delimiter);
  Module._initPaths();
}

// ---- running it -----------------------------------------------------------------------------
const entry = path.resolve(root, opts.target[0]);
process.argv = [process.argv[0], entry, ...opts.target.slice(1)];
process.chdir(root);
const firstMarked = manifest.files[relOf(entry) || ""];
const asModule = formatOf(entry, firstMarked ? firstMarked.esm : false) === "module";
if (asModule) {
  import(pathToFileURL(entry).href).catch((err) => {
    outcome = outcome || `failed: ${err && err.name ? `${err.name}: ${err.message}` : err}`.slice(0, 160);
    console.error(err);
    process.exitCode = 1;
  });
} else {
  // as the main module, so `require.main === module` holds as it does under `node entry.js`
  Module._load(entry, null, true);
}
