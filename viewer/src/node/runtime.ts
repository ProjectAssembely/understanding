/* eslint-disable @typescript-eslint/no-explicit-any */
// Runs a Node.js program inside the browser sandbox: a CommonJS module loader over the
// in-memory files (ES modules and TypeScript are turned into CommonJS first), Node's own
// modules (builtins.ts), and the process, console and timers a program expects. The program
// ends the way it would under Node: when it calls process.exit, when it throws, or when nothing
// is left to wait for (no timers, no input it is reading).

import { EventEmitter } from "events";
import { Buffer } from "buffer";
import { builtins, format, inspect } from "./builtins";
import { Readable } from "./stream";
import { path, type Vfs } from "./vfs";

export interface Host {
  vfs: Vfs;
  /** which repo files (by path under /repo) are ES modules, from the instrumenter */
  esm: (rel: string) => boolean | undefined;
  /** [entry path under /repo, ...args] */
  argv: string[];
  write(fd: 1 | 2, text: string): void;
  /** the next line the reader types (with its newline), or null once input is over */
  readLineSync(): string | null;
  readLine(): Promise<string | null>;
  /** ES module or TypeScript source -> CommonJS */
  transform(code: string, file: string, how: { ts: boolean; jsx: boolean; esm: boolean }): string;
  /** the run is over: "finished", "exited with 2", "failed: ..." */
  finish(outcome: string): void;
  env?: Record<string, string>;
}

class Exit extends Error {
  code: number;
  constructor(code: number) {
    super(`process.exit(${code})`);
    this.code = code;
  }
}

const EXTS = [".js", ".json", ".cjs", ".mjs", ".ts", ".tsx", ".mts", ".cts", ".jsx", ".node"];
const TS_FOR: Record<string, string[]> = { ".js": [".ts", ".tsx"], ".mjs": [".mts"], ".cjs": [".cts"], ".jsx": [".tsx"] };

interface Mod {
  id: string;
  filename: string;
  path: string;
  exports: any;
  loaded: boolean;
  parent: Mod | null;
  children: Mod[];
  paths: string[];
  require: (id: string) => unknown;
  ready?: Promise<unknown>;
}

export interface NodeRun {
  /** stop it now (the reader pressed stop, or the time ran out) */
  stop(outcome: string): void;
  done: boolean;
}

export function runNode(host: Host): NodeRun {
  const { vfs } = host;
  const G = globalThis as any;
  let done = false;
  let exitCode = 0;
  let outcomeError: string | null = null;

  // ---- what keeps the program alive -------------------------------------------------------
  let holds = 0;
  const hold = () => {
    holds++;
    let released = false;
    return () => {
      if (!released) {
        released = true;
        holds--;
      }
    };
  };
  const realSetTimeout = setTimeout.bind(globalThis);
  const realClearTimeout = clearTimeout.bind(globalThis);
  const realSetInterval = setInterval.bind(globalThis);
  const realClearInterval = clearInterval.bind(globalThis);

  // ---- ending ------------------------------------------------------------------------------
  const live = new Set<any>();
  const end = (outcome: string) => {
    if (done) return;
    done = true;
    for (const t of live) t._cancel();
    live.clear();
    realClearInterval(idleCheck);
    host.finish(outcome);
  };
  const exitWith = (code: number) => {
    if (done) return;
    process.exitCode = code;
    try {
      process.emit("exit", code);
    } catch {
      /* an exit handler failed: the run is over anyway */
    }
    end(outcomeError ?? (code ? `exited with ${code}` : "finished"));
  };
  const crash = (err: unknown) => {
    if (done) return;
    if (err instanceof Exit) return exitWith(err.code);
    if (process.listenerCount("uncaughtException")) {
      try {
        process.emit("uncaughtException", err, "uncaughtException");
        return;
      } catch (e) {
        err = e;
        if (err instanceof Exit) return exitWith(err.code);
      }
    }
    const e = err as any;
    const text = e && e.name ? `${e.name}: ${e.message}` : String(err);
    host.write(2, (e?.stack ? inspect(e) : `Uncaught ${inspect(err)}`) + "\n");
    outcomeError = `failed: ${text}`.slice(0, 160);
    exitWith(1);
  };
  /** run program code from a callback: an exit or an error there ends the run */
  const guard = <T>(fn: () => T): T | undefined => {
    if (done) return undefined;
    try {
      return fn();
    } catch (e) {
      crash(e);
      return undefined;
    }
  };

  // ---- timers ------------------------------------------------------------------------------
  class Timeout {
    private id: any;
    private release: (() => void) | null;
    private repeat: boolean;
    private ms: number;
    private fn: () => void;
    constructor(fn: (...a: unknown[]) => void, ms: number, args: unknown[], repeat: boolean) {
      this.ms = Math.max(1, Number(ms) || 1);
      this.repeat = repeat;
      this.fn = () => guard(() => fn(...args));
      this.release = hold();
      live.add(this);
      this.start();
    }
    private start() {
      if (this.repeat) this.id = realSetInterval(() => this.fn(), this.ms);
      else
        this.id = realSetTimeout(() => {
          this._done();
          this.fn();
        }, this.ms);
    }
    _done() {
      this.release?.();
      this.release = null;
      live.delete(this);
    }
    _cancel() {
      (this.repeat ? realClearInterval : realClearTimeout)(this.id);
      this._done();
    }
    ref() {
      if (!this.release && live.has(this)) this.release = hold();
      return this;
    }
    unref() {
      this.release?.();
      this.release = null;
      return this;
    }
    hasRef() {
      return !!this.release;
    }
    refresh() {
      (this.repeat ? realClearInterval : realClearTimeout)(this.id);
      this.start();
      return this;
    }
    close() {
      this._cancel();
      return this;
    }
    [Symbol.toPrimitive]() {
      return Number(this.id);
    }
  }
  const clear = (t: any) => {
    if (t instanceof Timeout) t._cancel();
  };
  const timers = {
    setTimeout: (fn: any, ms?: number, ...a: unknown[]) => new Timeout(fn, ms ?? 1, a, false),
    setInterval: (fn: any, ms?: number, ...a: unknown[]) => new Timeout(fn, ms ?? 1, a, true),
    setImmediate: (fn: any, ...a: unknown[]) => new Timeout(fn, 0, a, false),
    clearTimeout: clear,
    clearInterval: clear,
    clearImmediate: clear,
    realSetTimeout,
  };

  // ---- process -----------------------------------------------------------------------------
  const out = (fd: 1 | 2) =>
    Object.assign(new EventEmitter(), {
      fd,
      isTTY: false,
      writable: true,
      columns: 100,
      rows: 40,
      write(chunk: any, enc?: any, cb?: any) {
        if (typeof enc === "function") cb = enc;
        if (!done) host.write(fd, typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
        if (typeof cb === "function") queueMicrotask(cb);
        return true;
      },
      end(chunk?: any) {
        if (chunk) this.write(chunk);
      },
      hasColors: () => false,
      getColorDepth: () => 1,
      getWindowSize: () => [100, 40],
      cursorTo: () => true,
      moveCursor: () => true,
      clearLine: () => true,
      clearScreenDown: () => true,
      cork() {},
      uncork() {},
      once: EventEmitter.prototype.once,
    });
  const stdout = out(1);
  const stderr = out(2);

  // stdin: lines the reader types, read only while the program listens; waiting for them keeps it alive
  let stdinRelease: (() => void) | null = null;
  let stdinPulling = false;
  const stdin: any = new Readable({
    read() {
      if (stdinPulling || done) return;
      stdinPulling = true;
      stdinRelease ??= hold();
      host.readLine().then((line) => {
        stdinPulling = false;
        if (done) return;
        if (line === null) {
          stdinRelease?.();
          stdinRelease = null;
          stdin.push(null);
        } else stdin.push(line);
        if (stdin.readableFlowing === false) {
          stdinRelease?.();
          stdinRelease = null;
        }
      });
    },
  });
  Object.assign(stdin, { fd: 0, isTTY: false, setRawMode: () => stdin, ref: () => stdin, unref: () => stdin });
  const pause = stdin.pause.bind(stdin);
  stdin.pause = () => {
    pause();
    if (!stdinPulling) {
      stdinRelease?.();
      stdinRelease = null;
    }
    return stdin;
  };
  const destroy = stdin.destroy.bind(stdin);
  stdin.destroy = (e?: unknown) => {
    stdinRelease?.();
    stdinRelease = null;
    return destroy(e);
  };

  const t0 = performance.now();
  const entry = path.resolve("/repo", host.argv[0]);
  const process: any = Object.assign(new EventEmitter(), {
    argv: ["/usr/local/bin/node", entry, ...host.argv.slice(1)],
    argv0: "node",
    execArgv: [],
    execPath: "/usr/local/bin/node",
    env: { HOME: "/home/sandbox", PATH: "/usr/local/bin:/usr/bin:/bin", LANG: "C.UTF-8", TERM: "dumb", ...(host.env ?? {}) },
    platform: "linux",
    arch: "x64",
    pid: 42,
    ppid: 1,
    title: "node",
    version: "v22.15.0",
    versions: { node: "22.15.0", v8: "12.4", uv: "1.50.0", modules: "127" },
    release: { name: "node" },
    features: {},
    config: { variables: {} },
    exitCode: undefined as number | undefined,
    stdout,
    stderr,
    stdin,
    cwd: () => vfs.cwd,
    chdir: (d: string) => {
      const a = vfs.abs(d);
      if (!vfs.isDir(a)) throw Object.assign(new Error(`ENOENT: no such file or directory, chdir '${d}'`), { code: "ENOENT" });
      vfs.cwd = a;
    },
    exit: (code?: number) => {
      throw new Exit(code ?? process.exitCode ?? 0);
    },
    abort: () => {
      throw new Exit(134);
    },
    kill: () => true,
    nextTick: (fn: (...a: unknown[]) => void, ...a: unknown[]) => queueMicrotask(() => guard(() => fn(...a))),
    hrtime: Object.assign(
      (prev?: [number, number]) => {
        const ns = Math.round((performance.now() - t0) * 1e6) + 1e9;
        const s = Math.floor(ns / 1e9);
        const n = ns % 1e9;
        if (!prev) return [s, n];
        let ds = s - prev[0];
        let dn = n - prev[1];
        if (dn < 0) {
          ds--;
          dn += 1e9;
        }
        return [ds, dn];
      },
      { bigint: () => BigInt(Math.round((performance.now() - t0) * 1e6)) + 1000000000n },
    ),
    uptime: () => (performance.now() - t0) / 1000,
    memoryUsage: Object.assign(() => ({ rss: 5e7, heapTotal: 3e7, heapUsed: 2e7, external: 1e6, arrayBuffers: 1e5 }), { rss: () => 5e7 }),
    cpuUsage: () => ({ user: Math.round((performance.now() - t0) * 1000), system: 0 }),
    resourceUsage: () => ({}),
    emitWarning: (w: unknown) => host.write(2, `(node:42) ${w instanceof Error ? `${w.name}: ${w.message}` : `Warning: ${w}`}\n`),
    umask: () => 0o22,
    getuid: () => 1000,
    getgid: () => 1000,
    geteuid: () => 1000,
    getegid: () => 1000,
    binding: () => {
      throw new Error("process.binding is not available");
    },
    allowedNodeEnvironmentFlags: new Set<string>(),
  });
  process.setMaxListeners(50);

  // ---- console ------------------------------------------------------------------------------
  let indent = "";
  const counts = new Map<string, number>();
  const marks = new Map<string, number>();
  const print = (fd: 1 | 2, args: unknown[]) => {
    const text = format(...args);
    (fd === 1 ? stdout : stderr).write((indent ? text.replace(/^/gm, indent) : text) + "\n");
  };
  const console: any = {
    log: (...a: unknown[]) => print(1, a),
    info: (...a: unknown[]) => print(1, a),
    debug: (...a: unknown[]) => print(1, a),
    warn: (...a: unknown[]) => print(2, a),
    error: (...a: unknown[]) => print(2, a),
    trace: (...a: unknown[]) => print(2, [`Trace: ${format(...a)}`]),
    dir: (v: unknown, o?: object) => stdout.write(inspect(v, o) + "\n"),
    dirxml: (...a: unknown[]) => print(1, a),
    table: (data: unknown) => print(1, [data]),
    assert: (ok: unknown, ...a: unknown[]) => {
      if (!ok) print(2, ["Assertion failed" + (a.length ? ": " + format(...a) : "")]);
    },
    count: (label = "default") => {
      counts.set(label, (counts.get(label) ?? 0) + 1);
      print(1, [`${label}: ${counts.get(label)}`]);
    },
    countReset: (label = "default") => counts.delete(label),
    time: (label = "default") => marks.set(label, performance.now()),
    timeEnd: (label = "default") => {
      const t = marks.get(label);
      if (t !== undefined) print(1, [`${label}: ${(performance.now() - t).toFixed(3)}ms`]);
      marks.delete(label);
    },
    timeLog: (label = "default", ...a: unknown[]) => {
      const t = marks.get(label);
      if (t !== undefined) print(1, [`${label}: ${(performance.now() - t).toFixed(3)}ms`, ...a]);
    },
    group: (...a: unknown[]) => {
      if (a.length) print(1, a);
      indent += "  ";
    },
    groupCollapsed: (...a: unknown[]) => console.group(...a),
    groupEnd: () => {
      indent = indent.slice(2);
    },
    clear: () => undefined,
  };
  console.Console = function () {
    return console;
  };

  // ---- modules ------------------------------------------------------------------------------
  let requireFrom: (from: string) => (id: string) => unknown = () => () => undefined;
  const core = builtins({
    vfs,
    process,
    hold,
    readLineSync: host.readLineSync,
    stdin,
    stdout,
    stderr,
    require: (id) => requireFrom("/repo/")(id),
    createRequire: (from: string) => requireFrom(String(from).replace(/^file:\/\//, "")),
    timers,
  });
  const coreCache = new Map<string, unknown>();
  const builtin = (name: string) => {
    if (!coreCache.has(name)) coreCache.set(name, core.get(name)!());
    return coreCache.get(name);
  };

  const cache: Record<string, Mod> = Object.create(null);
  const readJson = (p: string): any => {
    try {
      return JSON.parse(vfs.readText(p));
    } catch {
      return null;
    }
  };
  const isFile = (p: string) => vfs.isFile(p);

  const tryFile = (p: string): string | null => {
    if (isFile(p)) return vfs.abs(p);
    for (const e of EXTS) if (isFile(p + e)) return vfs.abs(p + e);
    // TypeScript style: "./util.js" for util.ts
    const ext = path.extname(p);
    for (const alt of TS_FOR[ext] ?? []) if (isFile(p.slice(0, -ext.length) + alt)) return vfs.abs(p.slice(0, -ext.length) + alt);
    return null;
  };
  const tryDir = (p: string): string | null => {
    if (!vfs.isDir(p)) return null;
    const pkg = readJson(`${p}/package.json`);
    if (pkg && typeof pkg.main === "string") {
      const m = path.join(p, pkg.main);
      const got = tryFile(m) ?? tryIndex(m);
      if (got) return got;
    }
    return tryIndex(p);
  };
  const tryIndex = (p: string): string | null => {
    for (const e of EXTS) if (isFile(`${p}/index${e}`)) return vfs.abs(`${p}/index${e}`);
    return null;
  };

  /** package.json "exports": the target for SUB ("." or "./x") under the given conditions */
  const exportsTarget = (exp: any, sub: string, conds: string[]): string | null => {
    if (typeof exp === "string" || Array.isArray(exp)) return sub === "." ? pickCond(exp, conds) : null;
    if (!exp || typeof exp !== "object") return null;
    const keys = Object.keys(exp);
    if (!keys.some((k) => k.startsWith("."))) return sub === "." ? pickCond(exp, conds) : null;
    if (sub in exp) return pickCond(exp[sub], conds);
    for (const k of keys) {
      const star = k.indexOf("*");
      if (star < 0) continue;
      const [pre, post] = [k.slice(0, star), k.slice(star + 1)];
      if (sub.startsWith(pre) && sub.endsWith(post) && sub.length >= k.length - 1) {
        const mid = sub.slice(pre.length, sub.length - post.length);
        const t = pickCond(exp[k], conds);
        return t ? t.split("*").join(mid) : null;
      }
      if (k.endsWith("/") && sub.startsWith(k)) {
        const t = pickCond(exp[k], conds);
        return t ? t + sub.slice(k.length) : null;
      }
    }
    return null;
  };
  const pickCond = (t: any, conds: string[]): string | null => {
    if (typeof t === "string") return t;
    if (Array.isArray(t)) {
      for (const x of t) {
        const got = pickCond(x, conds);
        if (got) return got;
      }
      return null;
    }
    if (t && typeof t === "object") {
      for (const [k, v] of Object.entries(t)) if (conds.includes(k)) {
        const got = pickCond(v, conds);
        if (got) return got;
      }
    }
    return null;
  };
  const viaExports = (dir: string, pkg: any, sub: string): string | null => {
    for (const conds of [["node", "require", "default"], ["node", "import", "default", "module"]]) {
      const t = exportsTarget(pkg.exports, sub, conds);
      if (t) {
        const p = path.join(dir, t);
        const got = tryFile(p);
        if (got) return got;
      }
    }
    return null;
  };

  const resolve = (request: string, fromDir: string): string => {
    const bare = request.replace(/^node:/, "");
    if (core.has(bare) && (request.startsWith("node:") || !request.startsWith("."))) return "node:" + bare;
    if (request.startsWith("file://")) request = decodeURIComponent(request.slice(7));
    if (/^\.\.?(\/|$)/.test(request) || request.startsWith("/")) {
      const p = path.resolve(fromDir, request);
      const got = (request.endsWith("/") ? null : tryFile(p)) ?? tryDir(p);
      if (got) return got;
    } else if (request.startsWith("#")) {
      // package "imports" of the nearest package.json
      for (let d = fromDir; ; d = path.dirname(d)) {
        const pkg = readJson(`${d}/package.json`);
        if (pkg?.imports) {
          for (const conds of [["node", "require", "default"], ["node", "import", "default"]]) {
            const t = exportsTarget(pkg.imports, request, conds) ?? exportsTarget(Object.fromEntries(Object.entries(pkg.imports).map(([k, v]) => [k.replace(/^#/, "./#"), v])), "./" + request, conds);
            if (t) {
              const got = t.startsWith(".") ? tryFile(path.join(d, t)) : null;
              if (got) return got;
              if (!t.startsWith(".")) return resolve(t, d);
            }
          }
          break;
        }
        if (d === "/") break;
      }
    } else {
      const parts = request.split("/");
      const name = request.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0];
      const sub = request.slice(name.length);
      for (let d = fromDir; ; d = path.dirname(d)) {
        if (path.basename(d) !== "node_modules") {
          const dir = vfs.abs(`${d}/node_modules/${name}`);
          if (vfs.isDir(dir)) {
            const pkg = readJson(`${dir}/package.json`) ?? {};
            if (pkg.exports !== undefined) {
              const got = viaExports(dir, pkg, sub ? "." + sub : ".");
              if (got) return got;
            }
            const p = dir + sub;
            const got = sub ? tryFile(p) ?? tryDir(p) : tryDir(dir);
            if (got) return got;
          }
        }
        if (d === "/") break;
      }
    }
    const err: any = new Error(`Cannot find module '${request}'${fromDir ? `\nRequire stack:\n- ${fromDir}` : ""}`);
    err.code = "MODULE_NOT_FOUND";
    if (!request.startsWith(".") && !request.startsWith("/")) err.message += `\n(in the browser sandbox, packages come from the npm registry; this one was not installed)`;
    throw err;
  };

  const isEsmFile = (file: string, code: string): boolean => {
    const ext = path.extname(file);
    if (ext === ".mjs" || ext === ".mts") return true;
    if (ext === ".cjs" || ext === ".cts") return false;
    if (file.startsWith("/repo/") && !file.includes("/node_modules/")) {
      // the instrumenter saw import/export syntax in it
      if (host.esm(file.slice(6))) return true;
    }
    for (let d = path.dirname(file); ; d = path.dirname(d)) {
      const pkg = readJson(`${d}/package.json`);
      if (pkg) {
        if (pkg.type === "module") return true;
        break;
      }
      if (d === "/" || d === "/repo") break;
    }
    // Node 22 runs a file with import/export syntax as a module
    return /^\s*(import\s*[\w{*'"]|export\s+[\w{*]|export\s+default\b)/m.test(code);
  };

  // Node's module wrapper takes these five (and import.meta for an ES module); the globals a
  // program expects (process, console, timers that keep it alive) come from an outer scope, so
  // a module may still declare its own "const process = require('process')".
  const WRAP = ["exports", "require", "module", "__filename", "__dirname", "__import_meta"];
  // an ES module has no __filename or __dirname of its own, and may declare them
  const WRAP_ESM = ["exports", "require", "module", "__import_meta"];
  const OUTER = ["process", "console", "Buffer", "global", "setTimeout", "clearTimeout", "setInterval", "clearInterval", "setImmediate", "clearImmediate"];
  const outerValues = [process, console, Buffer, G, timers.setTimeout, timers.clearTimeout, timers.setInterval, timers.clearInterval, timers.setImmediate, timers.clearImmediate];

  const compile = (file: string): { code: string; esm: boolean } => {
    let code = vfs.readText(file);
    const ext = path.extname(file);
    const ts = [".ts", ".tsx", ".mts", ".cts"].includes(ext);
    const jsx = ext === ".tsx" || ext === ".jsx";
    const esm = isEsmFile(file, code);
    if (code.startsWith("#!")) code = "//" + code.slice(2);
    if (ts || jsx || esm) code = host.transform(code, file, { ts, jsx, esm: esm || ts });
    if (esm || ts) {
      code = code.replace(/\bimport\.meta\b/g, "__import_meta");
      // an ES module that makes its own require (createRequire(import.meta.url)) sets ours instead
      code = code.replace(/\b(?:const|let|var)\s+require(\s*=)/g, "require$1");
    }
    return { code, esm };
  };

  const load = (file: string, parent: Mod | null, isMain = false): Mod => {
    const mod: Mod = {
      id: isMain ? "." : file,
      filename: file,
      path: path.dirname(file),
      exports: {},
      loaded: false,
      parent,
      children: [],
      paths: [],
      require: null as any,
    };
    mod.require = makeRequire(mod);
    cache[file] = mod;
    parent?.children.push(mod);
    if (isMain) (mod.require as any).main = mod;
    try {
      if (file.endsWith(".json")) mod.exports = JSON.parse(vfs.readText(file));
      else if (file.endsWith(".node")) throw new Error(`${file} is native code, which can't run in the browser sandbox. Choose full power (Podman or Docker) to run it.`);
      else {
        const { code, esm } = compile(file);
        const meta = { url: "file://" + file, filename: file, dirname: path.dirname(file), resolve: (s: string) => "file://" + resolve(s, path.dirname(file)), main: isMain };
        const args = esm ? [mod.exports, mod.require, mod, meta] : [mod.exports, mod.require, mod, file, path.dirname(file), meta];
        const params = (esm ? WRAP_ESM : WRAP).join(", ");
        const wrap = (kind: string) => new Function(...OUTER, `return ${kind}function (${params}) {${code}\n}\n//# sourceURL=${file}`)(...outerValues);
        let fn: (...a: unknown[]) => unknown;
        try {
          fn = wrap("");
        } catch (e) {
          // top-level await: only an ES module may use it
          if (!(esm && e instanceof SyntaxError && /\bawait\b/.test(code))) throw e;
          fn = wrap("async ");
        }
        const ran = fn.apply(mod.exports, args);
        if (ran instanceof Promise) mod.ready = ran;
        // an ES module's export named "module.exports" is what require() gives, as in Node 22
        if (esm && mod.exports && Object.prototype.hasOwnProperty.call(mod.exports, "module.exports")) mod.exports = mod.exports["module.exports"];
      }
      mod.loaded = true;
    } catch (e) {
      delete cache[file];
      throw e;
    }
    return mod;
  };

  const makeRequire = (from: Mod | null, dir?: string) => {
    const base = dir ?? (from ? path.dirname(from.filename) : vfs.cwd);
    const req: any = (id: string) => {
      if (typeof id !== "string") throw new TypeError('The "id" argument must be of type string');
      const file = resolve(id, base);
      if (file.startsWith("node:")) return builtin(file.slice(5));
      const hit = cache[file];
      if (hit) return hit.exports;
      return load(file, from).exports;
    };
    req.resolve = Object.assign((id: string) => {
      const f = resolve(id, base);
      return f.startsWith("node:") ? f.slice(5) : f;
    }, { paths: () => [] });
    req.cache = cache;
    req.extensions = { ".js": null, ".json": null, ".node": null };
    return req;
  };
  requireFrom = (from: string) => makeRequire(null, from.endsWith("/") ? from : path.dirname(from));

  // the program runs with these as its globals, as under Node
  Object.assign(G, { process, Buffer, global: G, setImmediate: timers.setImmediate, clearImmediate: timers.clearImmediate });
  G.console = console;

  // ---- running it ---------------------------------------------------------------------------
  let quiet = 0;
  const idleCheck = realSetInterval(() => {
    if (done) return;
    if (holds > 0) {
      quiet = 0;
      return;
    }
    // nothing left to wait for, three checks in a row: the program has ended
    if (++quiet >= 3) {
      guard(() => process.emit("beforeExit", process.exitCode ?? 0));
      if (holds === 0 && !done) exitWith(process.exitCode ?? exitCode);
    }
  }, 40);

  realSetTimeout(() => {
    guard(() => {
      const main = load(entry, null, true);
      if (main.ready) {
        const release = hold();
        main.ready.then(release, (e) => {
          release();
          crash(e);
        });
      }
    });
  }, 0);

  return {
    get done() {
      return done;
    },
    stop: (outcome: string) => end(outcome),
    _crash: crash,
  } as NodeRun & { _crash: (e: unknown) => void };
}
