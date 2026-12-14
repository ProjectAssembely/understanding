/// <reference lib="webworker" />
// Runs one JavaScript or TypeScript program of the repo in the reader's browser, under the
// call recorder, and reports what happens to the local helper exactly as the Python worker
// does. The browser is the sandbox: the program sees only the repo's files (in memory) and the
// packages installed from the npm registry before it starts. Then every way to reach the
// network is removed, so the program can't send anything anywhere.
//
// The helper serves this worker as its own file with its own Content-Security-Policy, so the
// program's code may be compiled here ('unsafe-eval') without the map page itself allowing it,
// and nothing here may load a script from anywhere else.

import { lockdown } from "../sandboxLock";
import { install, REGISTRY } from "./npm";
import { runNode, type NodeRun } from "./runtime";
import { toCommonJs } from "./transform";
import { path, Vfs } from "./vfs";

export interface StartNode {
  type: "start-node";
  base: string;
  token: string;
  registry?: string;
  /** repo path -> text, with the recorder's marked copies in place of the analysed files */
  files: Record<string, string>;
  /** which marked files are ES modules */
  esm: Record<string, boolean>;
  /** js_recorder/runtime.js */
  runtime: string;
  /** ["--node", entry, ...args] */
  target: string[];
}

export type FromNodeWorker = { type: "status"; text: string } | { type: "done" } | { type: "error"; text: string };

interface Recorder {
  drain(): unknown[];
  tick?: () => void;
}

const scope = self as unknown as DedicatedWorkerGlobalScope;
// kept before the lockdown: the program never gets a reference to these
const Xhr = XMLHttpRequest;
const tell = scope.postMessage.bind(scope);
const net = scope.fetch.bind(scope);

let start: StartNode | null = null;
let pending: unknown[] = [];
let rec: Recorder | null = null;
let program: (NodeRun & { _crash?: (e: unknown) => void }) | null = null;

function request(method: "GET" | "POST", where: string, body?: unknown): { [k: string]: unknown } {
  if (!start) return {};
  const x = new Xhr();
  x.open(method, start.base + where, false); // a worker may wait: the program is waiting anyway
  x.setRequestHeader("X-Understanding-Token", start.token);
  if (body !== undefined) x.setRequestHeader("Content-Type", "application/json");
  x.send(body === undefined ? null : JSON.stringify(body));
  try {
    return JSON.parse(x.responseText);
  } catch {
    return {};
  }
}

/** The same request, without stopping the program's other work while it waits. */
function requestLater(where: string): Promise<{ [k: string]: unknown }> {
  return new Promise((done) => {
    if (!start) return done({});
    const x = new Xhr();
    x.open("GET", start.base + where, true);
    x.setRequestHeader("X-Understanding-Token", start.token);
    x.onload = () => {
      try {
        done(JSON.parse(x.responseText));
      } catch {
        done({});
      }
    };
    x.onerror = () => done({ error: "the helper is gone" });
    x.send(null);
  });
}

// what the program prints, cut into lines
const partial: Record<1 | 2, string> = { 1: "", 2: "" };
function write(fd: 1 | 2, text: string) {
  const lines = (partial[fd] + text).split("\n");
  partial[fd] = lines.pop() ?? "";
  for (const line of lines) pending.push({ o: line });
}
function flushPartial() {
  for (const fd of [1, 2] as const) {
    if (partial[fd]) pending.push({ o: partial[fd] });
    partial[fd] = "";
  }
}

let lastFlush = 0;
/** Send the program's output and calls so far to the helper. */
function flush(more: unknown[] = []) {
  lastFlush = performance.now();
  const items = [...pending, ...(rec?.drain() ?? []), ...more];
  pending = [];
  if (!items.length) return;
  const r = request("POST", "/api/run/push", { items });
  if (r.stop && program && !program.done) program.stop("stopped");
}

function readLineSync(): string | null {
  flushPartial();
  flush();
  for (;;) {
    const r = request("GET", "/api/run/stdin");
    if (typeof r.line === "string") return r.line + "\n";
    if (r.eof || r.error) return null;
  }
}

async function readLine(): Promise<string | null> {
  flushPartial();
  flush();
  for (;;) {
    const r = await requestLater("/api/run/stdin");
    if (typeof r.line === "string") return r.line + "\n";
    if (r.eof || r.error) return null;
  }
}

/** The packages the program needs: those of the repo's package.json and of the entry's own. */
function manifests(files: Record<string, string>, entry: string): { pkg: Record<string, unknown>; lock: unknown } {
  const parse = (t?: string) => {
    try {
      return t ? JSON.parse(t) : null;
    } catch {
      return null;
    }
  };
  const root = parse(files["package.json"]) ?? {};
  const lock = parse(files["package-lock.json"]);
  const pkg = { dependencies: { ...(root.dependencies ?? {}) }, optionalDependencies: { ...(root.optionalDependencies ?? {}) }, peerDependencies: { ...(root.peerDependencies ?? {}) } };
  for (let d = path.dirname(entry); d !== "." && d !== "/" && d; d = path.dirname(d)) {
    const near = parse(files[`${d}/package.json`]);
    if (near) {
      Object.assign(pkg.dependencies, near.dependencies ?? {});
      break;
    }
  }
  return { pkg, lock };
}

async function run(msg: StartNode) {
  start = msg;
  const entry = msg.target[1];
  const vfs = new Vfs(Object.entries(msg.files).map(([p, t]) => [`/repo/${p}`, t]));
  const { pkg, lock } = manifests(msg.files, entry);
  const got = await install(pkg, lock, (url, init) => net(url, init), {
    registry: msg.registry ?? REGISTRY,
    status: (text) => tell({ type: "status", text } satisfies FromNodeWorker),
  });
  for (const [p, t] of got.files) vfs.write(p, t);
  for (const [from, to] of got.links) vfs.links.set(from, to);
  if (got.failed.length) {
    const names = got.failed.slice(0, 8).map((f) => `${f.name} (${f.why})`).join(", ");
    tell({ type: "status", text: `could not install ${names}${got.failed.length > 8 ? ", ..." : ""}; the run may fail where it uses them. The full-power sandbox (Podman or Docker) can run them.` } satisfies FromNodeWorker);
  }

  // the recorder the marked files report to
  const box = { exports: {} as unknown };
  new Function("module", "exports", msg.runtime)(box, box.exports);
  const makeRecorder = box.exports as (now: () => number) => Recorder;
  rec = makeRecorder(() => performance.now());
  rec.tick = () => {
    if (performance.now() - lastFlush > 150) flush();
  };
  Object.defineProperty(globalThis, "__understanding_rec", { value: rec, enumerable: false });

  // nothing from here on can reach the network; fetch says why instead of being missing
  lockdown(scope, {
    fetch: () => Promise.reject(new TypeError("fetch failed: there is no network in the browser sandbox. Choose full power (Podman or Docker) to run it with packages it needs, still without network.")),
  });
  tell({ type: "status", text: "running (in your browser: no network, no access to your files)" } satisfies FromNodeWorker);
  const ticker = setInterval(() => flush(), 150);
  program = runNode({
    vfs,
    esm: (rel) => msg.esm[rel],
    argv: msg.target.slice(1),
    write,
    readLineSync,
    readLine,
    transform: toCommonJs,
    finish: (outcome) => {
      clearInterval(ticker);
      flushPartial();
      flush([{ outcome: outcome.slice(0, 200) }]);
      tell({ type: "done" } satisfies FromNodeWorker);
    },
  });
}

scope.addEventListener("unhandledrejection", (e) => {
  e.preventDefault();
  program?._crash?.(e.reason);
});
scope.addEventListener("error", (e) => {
  e.preventDefault();
  program?._crash?.(e.error ?? new Error(e.message));
});

scope.onmessage = (e: MessageEvent<StartNode>) => {
  if (e.data?.type !== "start-node" || start) return;
  run(e.data).catch((err: unknown) => {
    const text = String((err as Error)?.message ?? err).split("\n").slice(-3).join(" ");
    try {
      flushPartial();
      flush([{ outcome: `failed: ${text}`.slice(0, 200) }]);
    } catch {
      /* the helper is gone */
    }
    tell({ type: "error", text } satisfies FromNodeWorker);
  });
};
