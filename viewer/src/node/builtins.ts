/* eslint-disable @typescript-eslint/no-explicit-any */
// Node's own modules, for a program running in the browser sandbox. The common ones are here
// (fs over the in-memory files, path, events, util, readline, os, assert, url, stream, ...).
// The ones that would reach the network or start other programs (http, net, child_process, ...)
// load, so a program that only imports them still starts, but each of their functions explains
// that it is not available here instead of running.

import { EventEmitter } from "events";
import { Buffer } from "buffer";
import { format, inspect } from "./inspect";
import { Readable, Writable, streamModule, streamPromises } from "./stream";
import { FsError, path, type Vfs } from "./vfs";

export interface Ctx {
  vfs: Vfs;
  /** the process object the program sees */
  process: any;
  /** count something that keeps the program alive (a timer, a waiting read); returns its release */
  hold(): () => void;
  /** what the reader types: one line, or null at the end */
  readLineSync(): string | null;
  stdin: Readable;
  stdout: any;
  stderr: any;
  require: (id: string) => unknown;
  createRequire: (from: string) => (id: string) => unknown;
  timers: Record<string, any>;
}

const CANT = "is not available in the browser sandbox (no network, no other programs, nothing outside the repo's files). Choose full power (Podman or Docker) to run it.";

/** A module whose every function explains that it can't run here. */
function unavailable(mod: string): any {
  const make = (name: string): any =>
    new Proxy(function () {}, {
      apply() {
        throw Object.assign(new Error(`${name} ${CANT}`), { code: "ERR_SANDBOX" });
      },
      construct() {
        throw Object.assign(new Error(`${name} ${CANT}`), { code: "ERR_SANDBOX" });
      },
      get(_t, k) {
        if (k === "prototype") return {};
        if (typeof k === "symbol") return undefined;
        return make(`${name}.${k}`);
      },
    });
  return new Proxy(
    { __esModule: false },
    {
      get(t, k) {
        if (k in t) return (t as any)[k];
        if (typeof k === "symbol" || k === "then") return undefined;
        if (k === "default") return make(mod);
        return make(`${mod}.${String(k)}`);
      },
    },
  );
}

export const UNAVAILABLE = [
  "child_process", "cluster", "dgram", "dns", "dns/promises", "http", "http2", "https", "inspector",
  "net", "tls", "v8", "vm", "worker_threads", "zlib", "repl", "trace_events", "wasi", "diagnostics_channel",
  "sqlite", "test",
];

// ---- util -----------------------------------------------------------------------------------

function promisify(fn: any) {
  if (typeof fn !== "function") throw new TypeError('The "original" argument must be of type function');
  if (fn[promisify.custom]) return fn[promisify.custom];
  return function (this: unknown, ...args: unknown[]) {
    return new Promise((ok, fail) => fn.call(this, ...args, (err: unknown, ...vals: unknown[]) => (err ? fail(err) : ok(vals.length > 1 ? vals : vals[0]))));
  };
}
promisify.custom = Symbol.for("nodejs.util.promisify.custom");

function isDeepStrictEqual(a: any, b: any, seen = new Map<any, any>()): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Object.getPrototypeOf(a) !== Object.getPrototypeOf(b)) return false;
  if (seen.get(a) === b) return true;
  seen.set(a, b);
  if (a instanceof Date) return a.getTime() === b.getTime();
  if (a instanceof RegExp) return String(a) === String(b);
  if (a instanceof Map) {
    if (a.size !== b.size) return false;
    for (const [k, v] of a) if (!b.has(k) || !isDeepStrictEqual(v, b.get(k), seen)) return false;
    return true;
  }
  if (a instanceof Set) {
    if (a.size !== b.size) return false;
    for (const v of a) if (!b.has(v)) return false;
    return true;
  }
  const ka = Object.keys(a);
  const kb = Object.keys(b);
  if (ka.length !== kb.length) return false;
  return ka.every((k) => Object.prototype.hasOwnProperty.call(b, k) && isDeepStrictEqual(a[k], b[k], seen));
}

function isDeepEqual(a: any, b: any): boolean {
  // loose: == for primitives, prototypes not compared
  // eslint-disable-next-line eqeqeq
  if (a == b) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  const ka = Object.keys(a);
  const kb = Object.keys(b);
  return ka.length === kb.length && ka.every((k) => isDeepEqual(a[k], b[k]));
}

function parseArgs(config: any = {}) {
  const args: string[] = config.args ?? [];
  const options = config.options ?? {};
  const values: Record<string, unknown> = {};
  const positionals: string[] = [];
  const byShort: Record<string, string> = {};
  for (const [name, o] of Object.entries<any>(options)) {
    if (o.short) byShort[o.short] = name;
    if (o.default !== undefined) values[name] = o.default;
  }
  const set = (name: string, v: unknown) => {
    const o = options[name];
    if (!o && config.strict !== false) throw Object.assign(new TypeError(`Unknown option '--${name}'`), { code: "ERR_PARSE_ARGS_UNKNOWN_OPTION" });
    if (o?.multiple) values[name] = [...((values[name] as unknown[]) ?? []).filter(() => values[name] !== o.default), v];
    else values[name] = v;
  };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--") {
      positionals.push(...args.slice(i + 1));
      break;
    }
    if (a.startsWith("--")) {
      const [n, inline] = a.slice(2).split(/=(.*)/s, 2);
      if (options[n]?.type === "string") set(n, inline ?? args[++i]);
      else set(n, inline ?? true);
    } else if (a.startsWith("-") && a.length > 1) {
      for (let j = 1; j < a.length; j++) {
        const n = byShort[a[j]] ?? a[j];
        if (options[n]?.type === "string") {
          set(n, a.slice(j + 1) || args[++i]);
          break;
        }
        set(n, true);
      }
    } else positionals.push(a);
  }
  if (config.allowPositionals === false && positionals.length && config.strict !== false) throw new TypeError(`Unexpected argument '${positionals[0]}'`);
  return { values, positionals };
}

function utilModule() {
  const types = {
    isPromise: (v: any) => v instanceof Promise,
    isDate: (v: any) => v instanceof Date,
    isRegExp: (v: any) => v instanceof RegExp,
    isMap: (v: any) => v instanceof Map,
    isSet: (v: any) => v instanceof Set,
    isNativeError: (v: any) => v instanceof Error,
    isAsyncFunction: (v: any) => typeof v === "function" && v[Symbol.toStringTag] === "AsyncFunction",
    isGeneratorFunction: (v: any) => typeof v === "function" && /^(async\s*)?function\s*\*/.test(Function.prototype.toString.call(v)),
    isTypedArray: (v: any) => ArrayBuffer.isView(v) && !(v instanceof DataView),
    isUint8Array: (v: any) => v instanceof Uint8Array,
    isArrayBuffer: (v: any) => v instanceof ArrayBuffer,
    isAnyArrayBuffer: (v: any) => v instanceof ArrayBuffer,
    isBoxedPrimitive: (v: any) => v instanceof Number || v instanceof String || v instanceof Boolean,
    isProxy: () => false,
  };
  return {
    format,
    formatWithOptions: (_o: unknown, ...a: unknown[]) => format(...a),
    inspect,
    inherits(ctor: any, superCtor: any) {
      Object.defineProperty(ctor, "super_", { value: superCtor, writable: true, configurable: true });
      Object.setPrototypeOf(ctor.prototype, superCtor.prototype);
    },
    promisify,
    callbackify: (fn: any) =>
      function (this: unknown, ...args: any[]) {
        const cb = args.pop();
        fn.apply(this, args).then((v: unknown) => cb(null, v), (e: unknown) => cb(e));
      },
    deprecate: (fn: any) => fn,
    debuglog: () => Object.assign(() => undefined, { enabled: false }),
    debug: () => Object.assign(() => undefined, { enabled: false }),
    isDeepStrictEqual: (a: unknown, b: unknown) => isDeepStrictEqual(a, b),
    types,
    isArray: Array.isArray,
    isError: (v: unknown) => v instanceof Error,
    isFunction: (v: unknown) => typeof v === "function",
    isString: (v: unknown) => typeof v === "string",
    isNumber: (v: unknown) => typeof v === "number",
    isObject: (v: unknown) => v !== null && typeof v === "object",
    isPrimitive: (v: unknown) => v === null || (typeof v !== "object" && typeof v !== "function"),
    isRegExp: types.isRegExp,
    isDate: types.isDate,
    isUndefined: (v: unknown) => v === undefined,
    isNullOrUndefined: (v: unknown) => v === null || v === undefined,
    TextEncoder,
    TextDecoder,
    parseArgs,
    stripVTControlCharacters: (s: string) => s.replace(/\x1b\[[0-9;]*[A-Za-z]/g, ""),
    styleText: (_f: unknown, s: string) => s,
    toUSVString: (s: string) => (s as any).toWellFormed?.() ?? s,
    aborted: () => new Promise(() => undefined),
  };
}

// ---- assert ---------------------------------------------------------------------------------

class AssertionError extends Error {
  code = "ERR_ASSERTION";
  actual: unknown;
  expected: unknown;
  operator: string;
  generatedMessage: boolean;
  constructor(o: { message?: string | Error; actual?: unknown; expected?: unknown; operator?: string }) {
    super(typeof o.message === "string" ? o.message : `${inspect(o.actual)} ${o.operator} ${inspect(o.expected)}`);
    this.name = "AssertionError";
    this.actual = o.actual;
    this.expected = o.expected;
    this.operator = o.operator ?? "==";
    this.generatedMessage = !o.message;
  }
}

function assertModule(strict: boolean) {
  const fail = (actual: unknown, expected: unknown, message: unknown, operator: string) => {
    if (message instanceof Error) throw message;
    throw new AssertionError({ message: message as string | undefined, actual, expected, operator });
  };
  const ok = (v: unknown, message?: unknown) => {
    if (!v) fail(v, true, message ?? "The expression evaluated to a falsy value", "==");
  };
  const matchesError = (err: any, expected: any) => {
    if (!expected) return true;
    if (expected instanceof RegExp) return expected.test(String(err?.message ?? err));
    if (typeof expected === "function") return expected.prototype !== undefined && err instanceof expected ? true : expected.prototype === undefined ? expected(err) === true : false;
    if (typeof expected === "object") return Object.keys(expected).every((k) => (expected[k] instanceof RegExp ? expected[k].test(err?.[k]) : isDeepStrictEqual(err?.[k], expected[k])));
    return true;
  };
  // eslint-disable-next-line eqeqeq
  const eq = (a: unknown, b: unknown) => (strict ? Object.is(a, b) : a == b);
  const deep = (a: unknown, b: unknown) => (strict ? isDeepStrictEqual(a, b) : isDeepEqual(a, b));
  const a: any = ok;
  Object.assign(a, {
    ok,
    AssertionError,
    fail: (m?: unknown) => fail(undefined, undefined, m ?? "Failed", "fail"),
    equal: (x: unknown, y: unknown, m?: unknown) => eq(x, y) || fail(x, y, m, strict ? "strictEqual" : "=="),
    notEqual: (x: unknown, y: unknown, m?: unknown) => !eq(x, y) || fail(x, y, m, "!="),
    strictEqual: (x: unknown, y: unknown, m?: unknown) => Object.is(x, y) || fail(x, y, m, "strictEqual"),
    notStrictEqual: (x: unknown, y: unknown, m?: unknown) => !Object.is(x, y) || fail(x, y, m, "notStrictEqual"),
    deepEqual: (x: unknown, y: unknown, m?: unknown) => deep(x, y) || fail(x, y, m, "deepEqual"),
    deepStrictEqual: (x: unknown, y: unknown, m?: unknown) => isDeepStrictEqual(x, y) || fail(x, y, m, "deepStrictEqual"),
    notDeepEqual: (x: unknown, y: unknown, m?: unknown) => !deep(x, y) || fail(x, y, m, "notDeepEqual"),
    notDeepStrictEqual: (x: unknown, y: unknown, m?: unknown) => !isDeepStrictEqual(x, y) || fail(x, y, m, "notDeepStrictEqual"),
    throws(fn: () => unknown, expected?: unknown, m?: unknown) {
      try {
        fn();
      } catch (e) {
        if (!matchesError(e, expected)) throw e;
        return;
      }
      fail(undefined, expected, typeof expected === "string" ? expected : m ?? "Missing expected exception.", "throws");
    },
    doesNotThrow(fn: () => unknown) {
      fn();
    },
    async rejects(p: any, expected?: unknown, m?: unknown) {
      try {
        await (typeof p === "function" ? p() : p);
      } catch (e) {
        if (!matchesError(e, expected)) throw e;
        return;
      }
      fail(undefined, expected, m ?? "Missing expected rejection.", "rejects");
    },
    async doesNotReject(p: any) {
      await (typeof p === "function" ? p() : p);
    },
    match: (s: string, re: RegExp, m?: unknown) => re.test(s) || fail(s, re, m, "match"),
    doesNotMatch: (s: string, re: RegExp, m?: unknown) => !re.test(s) || fail(s, re, m, "doesNotMatch"),
    ifError: (v: unknown) => {
      if (v !== null && v !== undefined) throw v;
    },
  });
  if (!strict) a.strict = assertModule(true);
  else a.strict = a;
  return a;
}

// ---- fs -------------------------------------------------------------------------------------

class Stats {
  dev = 1;
  ino = 0;
  mode: number;
  nlink = 1;
  uid = 0;
  gid = 0;
  rdev = 0;
  size: number;
  blksize = 4096;
  blocks: number;
  atimeMs: number;
  mtimeMs: number;
  ctimeMs: number;
  birthtimeMs: number;
  atime: Date;
  mtime: Date;
  ctime: Date;
  birthtime: Date;
  private dir: boolean;
  constructor(dir: boolean, size: number, ms: number) {
    this.dir = dir;
    this.mode = dir ? 0o40755 : 0o100644;
    this.size = size;
    this.blocks = Math.ceil(size / 512);
    this.atimeMs = this.mtimeMs = this.ctimeMs = this.birthtimeMs = ms;
    this.atime = this.mtime = this.ctime = this.birthtime = new Date(ms);
  }
  isFile() {
    return !this.dir;
  }
  isDirectory() {
    return this.dir;
  }
  isSymbolicLink() {
    return false;
  }
  isFIFO() {
    return false;
  }
  isSocket() {
    return false;
  }
  isBlockDevice() {
    return false;
  }
  isCharacterDevice() {
    return false;
  }
}

class Dirent {
  name: string;
  parentPath: string;
  path: string;
  private dir: boolean;
  constructor(name: string, parent: string, dir: boolean) {
    this.name = name;
    this.parentPath = this.path = parent;
    this.dir = dir;
  }
  isFile() {
    return !this.dir;
  }
  isDirectory() {
    return this.dir;
  }
  isSymbolicLink() {
    return false;
  }
}

function fsModule(ctx: Ctx) {
  const { vfs } = ctx;
  const START = Date.now();
  const enc = (o: unknown): string | null => (typeof o === "string" ? o : (o as any)?.encoding ?? null);
  const asPath = (p: unknown): string => {
    if (p instanceof URL) return decodeURIComponent(p.pathname);
    if (p instanceof Uint8Array) return new TextDecoder().decode(p);
    return String(p);
  };
  const bytes = (data: unknown, encoding?: string | null): Uint8Array | string => {
    if (typeof data === "string") return encoding && encoding !== "utf8" && encoding !== "utf-8" ? Buffer.from(data, encoding as any) : data;
    if (data instanceof Uint8Array) return new Uint8Array(data);
    if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength).slice();
    return String(data);
  };
  // file descriptors: 0-2 are the program's own; the rest point at files
  const fds = new Map<number, { path: string; pos: number; append: boolean }>();
  let nextFd = 10;
  const stdinAll = () => {
    let out = "";
    for (let l = ctx.readLineSync(); l !== null; l = ctx.readLineSync()) out += l;
    return out;
  };

  const sync = {
    existsSync: (p: unknown) => {
      try {
        const a = asPath(p);
        return vfs.isFile(a) || vfs.isDir(a);
      } catch {
        return false;
      }
    },
    readFileSync(p: unknown, o?: unknown) {
      const e = enc(o);
      let data: string | Uint8Array;
      if (p === 0 || p === "/dev/stdin") data = stdinAll();
      else if (typeof p === "number") {
        const f = fds.get(p);
        if (!f) throw new FsError("EBADF", "read", String(p));
        data = vfs.read(f.path, "open");
      } else data = vfs.read(asPath(p), "open");
      if (e) return typeof data === "string" ? (e === "utf8" || e === "utf-8" ? data : Buffer.from(data).toString(e as any)) : Buffer.from(data).toString(e as any);
      return Buffer.from(data as any);
    },
    writeFileSync(p: unknown, data: unknown, o?: unknown) {
      if (typeof p === "number") return sync.writeSync(p, data as any);
      if ((o as any)?.flag === "a") return sync.appendFileSync(p, data, o);
      vfs.write(asPath(p), bytes(data, enc(o)));
    },
    appendFileSync(p: unknown, data: unknown, o?: unknown) {
      const a = asPath(p);
      const before = vfs.isFile(a) ? vfs.read(a) : "";
      const add = bytes(data, enc(o));
      if (typeof before === "string" && typeof add === "string") vfs.write(a, before + add);
      else vfs.write(a, Buffer.concat([Buffer.from(before as any), Buffer.from(add as any)]));
    },
    mkdirSync(p: unknown, o?: any) {
      const a = vfs.abs(asPath(p));
      if (vfs.isFile(a)) throw new FsError("EEXIST", "mkdir", a);
      if (vfs.isDir(a)) {
        if (o?.recursive) return undefined;
        throw new FsError("EEXIST", "mkdir", a);
      }
      if (!o?.recursive && !vfs.isDir(path.dirname(a))) throw new FsError("ENOENT", "mkdir", a);
      vfs.mkdir(a);
      return o?.recursive ? a : undefined;
    },
    mkdtempSync(prefix: string) {
      const p = `${prefix}${Math.random().toString(36).slice(2, 8)}`;
      vfs.mkdir(p);
      return p;
    },
    readdirSync(p: unknown, o?: any) {
      const a = vfs.abs(asPath(p));
      const names = vfs.list(a);
      if (o?.recursive) {
        const all: string[] = [];
        const walk = (d: string, rel: string) => {
          for (const n of vfs.list(d)) {
            const r = rel ? `${rel}/${n}` : n;
            all.push(r);
            if (vfs.isDir(`${d}/${n}`)) walk(`${d}/${n}`, r);
          }
        };
        walk(a, "");
        return o?.withFileTypes ? all.map((r) => new Dirent(path.basename(r), path.dirname(`${a}/${r}`), vfs.isDir(`${a}/${r}`))) : all;
      }
      return o?.withFileTypes ? names.map((n) => new Dirent(n, a, vfs.isDir(`${a}/${n}`))) : names;
    },
    statSync(p: unknown, o?: any) {
      const a = vfs.abs(asPath(p));
      if (vfs.isFile(a)) return new Stats(false, vfs.size(a), vfs.times.get(a) ?? START);
      if (vfs.isDir(a)) return new Stats(true, 4096, START);
      if (o?.throwIfNoEntry === false) return undefined;
      throw new FsError("ENOENT", "stat", a);
    },
    lstatSync(p: unknown, o?: any) {
      return sync.statSync(p, o);
    },
    fstatSync(fd: number) {
      if (fd <= 2) return new Stats(false, 0, START);
      const f = fds.get(fd);
      if (!f) throw new FsError("EBADF", "fstat", String(fd));
      return sync.statSync(f.path);
    },
    accessSync(p: unknown) {
      const a = vfs.abs(asPath(p));
      if (!vfs.isFile(a) && !vfs.isDir(a)) throw new FsError("ENOENT", "access", a);
    },
    realpathSync: Object.assign(
      (p: unknown) => {
        const a = vfs.abs(asPath(p));
        if (!vfs.isFile(a) && !vfs.isDir(a)) throw new FsError("ENOENT", "realpath", a);
        return a;
      },
      { native: (p: unknown) => vfs.abs(asPath(p)) },
    ),
    readlinkSync(p: unknown): string {
      throw new FsError("ENOENT", "readlink", vfs.abs(asPath(p)));
    },
    unlinkSync(p: unknown) {
      const a = vfs.abs(asPath(p));
      if (!vfs.isFile(a)) throw new FsError(vfs.isDir(a) ? "EISDIR" : "ENOENT", "unlink", a);
      vfs.remove(a);
    },
    rmSync(p: unknown, o?: any) {
      const a = vfs.abs(asPath(p));
      if (!vfs.isFile(a) && !vfs.isDir(a)) {
        if (o?.force) return;
        throw new FsError("ENOENT", "rm", a);
      }
      vfs.remove(a, !!o?.recursive);
    },
    rmdirSync(p: unknown, o?: any) {
      vfs.remove(asPath(p), !!o?.recursive);
    },
    renameSync(from: unknown, to: unknown) {
      const a = vfs.abs(asPath(from));
      vfs.write(asPath(to), vfs.read(a, "rename"));
      vfs.remove(a);
    },
    copyFileSync(from: unknown, to: unknown) {
      vfs.write(asPath(to), vfs.read(asPath(from), "copyfile"));
    },
    cpSync(from: unknown, to: unknown, o?: any) {
      const a = vfs.abs(asPath(from));
      const b = vfs.abs(asPath(to));
      if (vfs.isFile(a)) return vfs.write(b, vfs.read(a));
      if (!o?.recursive) throw new FsError("EISDIR", "cp", a);
      for (const [k, v] of [...vfs.files]) if (k.startsWith(a + "/")) vfs.write(b + k.slice(a.length), v);
    },
    symlinkSync(target: unknown, p: unknown) {
      vfs.links.set(vfs.abs(asPath(p)), vfs.abs(asPath(target)));
    },
    chmodSync() {},
    chownSync() {},
    utimesSync() {},
    truncateSync(p: unknown, len = 0) {
      const t = vfs.readText(asPath(p));
      vfs.write(asPath(p), t.slice(0, len));
    },
    openSync(p: unknown, flags: string = "r") {
      const a = vfs.abs(asPath(p));
      if (/^[wa]/.test(flags)) {
        if (flags.startsWith("w") || !vfs.isFile(a)) vfs.write(a, "");
      } else vfs.read(a, "open");
      const fd = nextFd++;
      fds.set(fd, { path: a, pos: 0, append: flags.startsWith("a") });
      return fd;
    },
    closeSync(fd: number) {
      fds.delete(fd);
    },
    writeSync(fd: number, data: any, ...rest: any[]) {
      const s = typeof data === "string" ? data : Buffer.from(data.buffer ?? data, data.byteOffset ?? 0, data.byteLength ?? data.length).toString("utf8", rest[0] ?? 0, rest[1] !== undefined ? (rest[0] ?? 0) + rest[1] : undefined);
      if (fd === 1) ctx.stdout.write(s);
      else if (fd === 2) ctx.stderr.write(s);
      else {
        const f = fds.get(fd);
        if (!f) throw new FsError("EBADF", "write", String(fd));
        sync.appendFileSync(f.path, s);
      }
      return typeof data === "string" ? new TextEncoder().encode(data).length : data.length;
    },
    readSync(fd: number, buf: Uint8Array, offset = 0, length = buf.length - offset, position: number | null = null) {
      let src: Uint8Array;
      if (fd === 0) {
        const line = ctx.readLineSync();
        if (line === null) return 0;
        src = new TextEncoder().encode(line);
      } else {
        const f = fds.get(fd);
        if (!f) throw new FsError("EBADF", "read", String(fd));
        const all = Buffer.from(vfs.read(f.path) as any);
        const at = position ?? f.pos;
        src = all.subarray(at, at + length);
        if (position === null) f.pos += src.length;
      }
      const n = Math.min(length, src.length);
      buf.set(src.subarray(0, n), offset);
      return n;
    },
    fsyncSync() {},
    watch() {
      throw new Error(`fs.watch ${CANT}`);
    },
    watchFile() {},
    unwatchFile() {},
  };

  // callback versions: the same work, answered on a later turn, keeping the program alive till then
  const later = (fn: () => void) => {
    const release = ctx.hold();
    ctx.timers.realSetTimeout(() => {
      release();
      fn();
    }, 0);
  };
  const cbs: Record<string, any> = {};
  const proms: Record<string, any> = {};
  for (const [name, fn] of Object.entries(sync)) {
    if (!name.endsWith("Sync")) continue;
    const base = name.slice(0, -4);
    cbs[base] = (...args: any[]) => {
      const cb = typeof args[args.length - 1] === "function" ? args.pop() : null;
      later(() => {
        let out: unknown;
        try {
          out = (fn as any)(...args);
        } catch (e) {
          if (base === "exists") return cb?.(false);
          return cb?.(e);
        }
        if (base === "exists") cb?.(out);
        else cb?.(null, out);
      });
    };
    proms[base] = (...args: any[]) =>
      new Promise((ok, fail) => {
        later(() => {
          try {
            ok((fn as any)(...args));
          } catch (e) {
            fail(e);
          }
        });
      });
  }
  delete proms.exists;
  proms.open = async (p: unknown, flags?: string) => {
    const fd = sync.openSync(p, flags);
    return {
      fd,
      readFile: (o?: unknown) => proms.readFile(fd, o),
      writeFile: (d: unknown) => proms.writeFile(fd, d),
      write: (d: unknown) => proms.write(fd, d),
      close: async () => sync.closeSync(fd),
      stat: async () => sync.fstatSync(fd),
    };
  };
  proms.constants = { F_OK: 0, R_OK: 4, W_OK: 2, X_OK: 1 };

  const createReadStream = (p: unknown, o?: any) => {
    const e = enc(o);
    const r = new Readable({
      read() {
        try {
          const data = sync.readFileSync(p) as Uint8Array;
          const start = o?.start ?? 0;
          const end = o?.end !== undefined ? o.end + 1 : data.length;
          r.push(e ? Buffer.from(data.subarray(start, end)).toString(e as any) : data.subarray(start, end));
          r.push(null);
        } catch (err) {
          r.destroy(err);
        }
      },
    });
    if (e) r.setEncoding(e);
    (r as any).path = asPath(p);
    return r;
  };
  const createWriteStream = (p: unknown, o?: any) => {
    const a = asPath(p);
    if (o?.flags !== "a") vfs.write(a, "");
    const w = new Writable({
      write(chunk: unknown, _e: string, cb: () => void) {
        sync.appendFileSync(a, chunk);
        cb();
      },
    });
    (w as any).path = a;
    later(() => w.emit("open"));
    return w;
  };

  const fs: any = {
    ...sync,
    ...cbs,
    exists: cbs.exists,
    createReadStream,
    createWriteStream,
    promises: proms,
    constants: { F_OK: 0, R_OK: 4, W_OK: 2, X_OK: 1, O_RDONLY: 0, O_WRONLY: 1, O_RDWR: 2, O_CREAT: 64, O_EXCL: 128, O_TRUNC: 512, O_APPEND: 1024, COPYFILE_EXCL: 1 },
    F_OK: 0,
    R_OK: 4,
    W_OK: 2,
    X_OK: 1,
    Stats,
    Dirent,
  };
  return fs;
}

// ---- readline -------------------------------------------------------------------------------

function readlineModule(ctx: Ctx, promised: boolean): any {
  class Interface extends EventEmitter {
    input: any;
    output: any;
    terminal = false;
    line = "";
    closed = false;
    private prompt_ = "> ";
    private partial = "";
    private waiting: ((line: string) => void)[] = [];
    private queued: string[] = [];
    private iterating = false;
    private onData = (chunk: unknown) => {
      this.partial += typeof chunk === "string" ? chunk : Buffer.from(chunk as Uint8Array).toString("utf8");
      const parts = this.partial.split(/\r?\n/);
      this.partial = parts.pop() ?? "";
      for (const l of parts) this.gotLine(l);
    };
    private onEnd = () => {
      if (this.partial) this.gotLine(this.partial);
      this.partial = "";
      this.close();
    };
    constructor(input: any, output?: any, _completer?: unknown, terminal?: boolean) {
      super();
      if (input && typeof input === "object" && !("on" in input && typeof input.on === "function" && input.readable !== undefined) && input.input) {
        ({ input, output, terminal } = input);
      }
      this.input = input;
      this.output = output;
      this.terminal = !!terminal && false;
      input?.on?.("data", this.onData);
      input?.on?.("end", this.onEnd);
      input?.resume?.();
    }
    private gotLine(l: string) {
      if (this.closed) return;
      const w = this.waiting.shift();
      if (w) return w(l);
      if (this.iterating || this.listenerCount("line") === 0) this.queued.push(l);
      this.emit("line", l);
    }
    setPrompt(p: string) {
      this.prompt_ = p;
    }
    getPrompt() {
      return this.prompt_;
    }
    prompt() {
      this.output?.write?.(this.prompt_);
      this.input?.resume?.();
    }
    question(q: string, opts?: unknown, cb?: (a: string) => void): any {
      if (typeof opts === "function") cb = opts as (a: string) => void;
      this.output?.write?.(q);
      this.input?.resume?.();
      if (promised) return new Promise<string>((ok) => this.waiting.push(ok));
      this.waiting.push((a) => cb?.(a));
    }
    write(d: string) {
      this.output?.write?.(d);
    }
    pause() {
      this.input?.pause?.();
      this.emit("pause");
      return this;
    }
    resume() {
      this.input?.resume?.();
      this.emit("resume");
      return this;
    }
    close() {
      if (this.closed) return;
      this.closed = true;
      this.input?.removeListener?.("data", this.onData);
      this.input?.removeListener?.("end", this.onEnd);
      this.input?.pause?.();
      this.emit("close");
    }
    async *[Symbol.asyncIterator](): AsyncGenerator<string> {
      this.iterating = true;
      let wake: (() => void) | null = null;
      const poke = () => {
        wake?.();
        wake = null;
      };
      this.on("line", poke);
      this.on("close", poke);
      try {
        for (;;) {
          if (this.queued.length) {
            yield this.queued.shift()!;
            continue;
          }
          if (this.closed) return;
          await new Promise<void>((r) => (wake = r));
        }
      } finally {
        this.iterating = false;
        this.close();
      }
    }
  }
  const createInterface = (input: any, output?: any, completer?: unknown, terminal?: boolean) => new Interface(input, output, completer, terminal);
  return {
    Interface,
    createInterface,
    clearLine: (_s: unknown, _d: unknown, cb?: () => void) => (cb?.(), true),
    clearScreenDown: (_s: unknown, cb?: () => void) => (cb?.(), true),
    cursorTo: (_s: unknown, _x: unknown, _y?: unknown, cb?: unknown) => (typeof cb === "function" && cb(), true),
    moveCursor: (_s: unknown, _x: unknown, _y: unknown, cb?: () => void) => (cb?.(), true),
    emitKeypressEvents: () => undefined,
    promises: promised ? undefined : readlineModule(ctx, true),
  };
}

// ---- small ones -----------------------------------------------------------------------------

function osModule() {
  return {
    EOL: "\n",
    platform: () => "linux",
    type: () => "Linux",
    release: () => "6.0.0",
    version: () => "#1 SMP",
    arch: () => "x64",
    machine: () => "x86_64",
    hostname: () => "sandbox",
    homedir: () => "/home/sandbox",
    tmpdir: () => "/tmp",
    endianness: () => "LE",
    cpus: () => [{ model: "browser", speed: 0, times: { user: 0, nice: 0, sys: 0, idle: 0, irq: 0 } }],
    availableParallelism: () => 1,
    totalmem: () => 2 ** 31,
    freemem: () => 2 ** 30,
    loadavg: () => [0, 0, 0],
    uptime: () => Math.round(performance.now() / 1000),
    networkInterfaces: () => ({}),
    userInfo: () => ({ uid: 1000, gid: 1000, username: "sandbox", homedir: "/home/sandbox", shell: null }),
    constants: { signals: {}, errno: {} },
    devNull: "/dev/null",
  };
}

function urlModule() {
  const fileURLToPath = (u: string | URL) => {
    const url = typeof u === "string" ? new URL(u) : u;
    if (url.protocol !== "file:") throw new TypeError("The URL must be of scheme file");
    return decodeURIComponent(url.pathname);
  };
  const pathToFileURL = (p: string) => new URL("file://" + encodeURI(path.resolve("/repo", p)).replace(/[?#]/g, encodeURIComponent));
  const parse = (s: string, query = false) => {
    try {
      const u = new URL(s);
      return { href: u.href, protocol: u.protocol, host: u.host, hostname: u.hostname, port: u.port || null, pathname: u.pathname, search: u.search || null, query: query ? Object.fromEntries(u.searchParams) : u.search.slice(1) || null, hash: u.hash || null, path: u.pathname + u.search, auth: u.username ? `${u.username}${u.password ? ":" + u.password : ""}` : null, slashes: true };
    } catch {
      const [pathname, search] = s.split("?");
      return { href: s, protocol: null, host: null, hostname: null, port: null, pathname, search: search ? "?" + search : null, query: query ? Object.fromEntries(new URLSearchParams(search)) : search ?? null, hash: null, path: s, auth: null, slashes: null };
    }
  };
  return {
    URL,
    URLSearchParams,
    fileURLToPath,
    pathToFileURL,
    parse,
    format: (u: any) => (u instanceof URL ? u.href : typeof u === "string" ? u : `${u.protocol ? u.protocol + "//" : ""}${u.host ?? u.hostname ?? ""}${u.pathname ?? ""}${u.search ?? ""}${u.hash ?? ""}`),
    resolve: (from: string, to: string) => new URL(to, new URL(from, "resolve://")).href.replace(/^resolve:\/\//, ""),
    domainToASCII: (d: string) => d,
  };
}

function querystringModule() {
  return {
    parse: (s: string) => {
      const out: Record<string, string | string[]> = {};
      for (const [k, v] of new URLSearchParams(s)) {
        const was = out[k];
        out[k] = was === undefined ? v : Array.isArray(was) ? [...was, v] : [was, v];
      }
      return out;
    },
    stringify: (o: Record<string, unknown>) =>
      Object.entries(o)
        .flatMap(([k, v]) => (Array.isArray(v) ? v.map((x) => [k, x]) : [[k, v]]))
        .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v ?? ""))}`)
        .join("&"),
    escape: encodeURIComponent,
    unescape: decodeURIComponent,
  };
}

function cryptoModule() {
  const randomBytes = (n: number, cb?: (e: unknown, b: Buffer) => void) => {
    const b = Buffer.alloc(n);
    for (let i = 0; i < n; i += 65536) crypto.getRandomValues(b.subarray(i, Math.min(n, i + 65536)) as any);
    if (cb) queueMicrotask(() => cb(null, b));
    return b;
  };
  const no = (name: string) => () => {
    throw new Error(`crypto.${name} ${CANT}`);
  };
  return {
    randomBytes,
    randomUUID: () => crypto.randomUUID(),
    getRandomValues: (a: Uint8Array) => crypto.getRandomValues(a as any),
    randomInt: (min: number, max?: number) => {
      if (max === undefined) [min, max] = [0, min];
      return min + Math.floor(Math.random() * (max - min));
    },
    webcrypto: crypto,
    subtle: crypto.subtle,
    createHash: no("createHash"),
    createHmac: no("createHmac"),
    createCipheriv: no("createCipheriv"),
    createDecipheriv: no("createDecipheriv"),
    pbkdf2Sync: no("pbkdf2Sync"),
    scryptSync: no("scryptSync"),
    timingSafeEqual: (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i]),
  };
}

class StringDecoder {
  private d: TextDecoder;
  constructor(encoding = "utf8") {
    this.d = new TextDecoder(encoding === "utf8" || encoding === "utf-8" ? "utf-8" : encoding);
  }
  write(b: Uint8Array) {
    return typeof b === "string" ? b : this.d.decode(b, { stream: true });
  }
  end(b?: Uint8Array) {
    return (b ? this.d.decode(b, { stream: true }) : "") + this.d.decode();
  }
}

/** Every built-in module, made the first time it is required. */
export function builtins(ctx: Ctx): Map<string, () => unknown> {
  const m = new Map<string, () => unknown>();
  const once = (fn: () => unknown) => {
    let v: unknown;
    let made = false;
    return () => {
      if (!made) {
        v = fn();
        made = true;
      }
      return v;
    };
  };
  const fs = once(() => fsModule(ctx));
  const util = once(utilModule);
  const rl = once(() => readlineModule(ctx, false));
  const assert = once(() => assertModule(false));
  const streams = once(streamModule);
  const events = once(() => {
    const E: any = EventEmitter;
    E.EventEmitter = EventEmitter;
    E.default ??= EventEmitter;
    return E;
  });
  const t = ctx.timers;
  m.set("fs", fs);
  m.set("fs/promises", () => (fs() as any).promises);
  m.set("path", () => path);
  m.set("path/posix", () => path);
  m.set("events", events);
  m.set("util", util);
  m.set("util/types", () => (util() as any).types);
  m.set("buffer", () => ({ Buffer, constants: { MAX_LENGTH: 2 ** 31 - 1 }, kMaxLength: 2 ** 31 - 1, Blob, atob, btoa }));
  m.set("readline", rl);
  m.set("readline/promises", () => (rl() as any).promises);
  m.set("os", once(osModule));
  m.set("assert", assert);
  m.set("assert/strict", () => (assert() as any).strict);
  m.set("url", once(urlModule));
  m.set("querystring", once(querystringModule));
  m.set("string_decoder", () => ({ StringDecoder }));
  m.set("stream", streams);
  m.set("stream/promises", () => streamPromises);
  m.set("tty", () => ({ isatty: () => false, ReadStream: Readable, WriteStream: Writable }));
  m.set("process", () => ctx.process);
  m.set("console", () => (globalThis as any).console);
  m.set("timers", () => ({ setTimeout: t.setTimeout, clearTimeout: t.clearTimeout, setInterval: t.setInterval, clearInterval: t.clearInterval, setImmediate: t.setImmediate, clearImmediate: t.clearImmediate }));
  m.set("timers/promises", () => ({
    setTimeout: (ms: number, v?: unknown) => new Promise((ok) => t.setTimeout(() => ok(v), ms)),
    setImmediate: (v?: unknown) => new Promise((ok) => t.setImmediate(() => ok(v))),
    setInterval: async function* (ms: number, v?: unknown) {
      for (;;) {
        await new Promise((ok) => t.setTimeout(ok, ms));
        yield v;
      }
    },
    scheduler: { wait: (ms: number) => new Promise((ok) => t.setTimeout(ok, ms)), yield: () => new Promise((ok) => t.setImmediate(ok)) },
  }));
  m.set("perf_hooks", () => ({ performance }));
  m.set("crypto", once(cryptoModule));
  m.set("module", () => ({ createRequire: ctx.createRequire, builtinModules: [...m.keys()], isBuiltin: (s: string) => m.has(s.replace(/^node:/, "")) }));
  m.set("async_hooks", () => ({
    AsyncLocalStorage: class {
      private store: unknown;
      getStore() {
        return this.store;
      }
      run(store: unknown, fn: (...a: unknown[]) => unknown, ...a: unknown[]) {
        const was = this.store;
        this.store = store;
        try {
          return fn(...a);
        } finally {
          this.store = was;
        }
      }
      enterWith(store: unknown) {
        this.store = store;
      }
      disable() {}
    },
    AsyncResource: class {
      runInAsyncScope(fn: (...a: unknown[]) => unknown, self: unknown, ...a: unknown[]) {
        return fn.apply(self, a);
      }
      static bind<T>(fn: T) {
        return fn;
      }
    },
    createHook: () => ({ enable() {}, disable() {} }),
    executionAsyncId: () => 1,
  }));
  m.set("constants", () => ({}));
  m.set("punycode", () => ({ toASCII: (s: string) => s, toUnicode: (s: string) => s }));
  for (const name of UNAVAILABLE) if (!m.has(name)) m.set(name, once(() => unavailable(name)));
  m.set("worker_threads", () => ({ isMainThread: true, parentPort: null, workerData: null, threadId: 0, Worker: unavailable("worker_threads").Worker }));
  return m;
}

export { format, inspect };
