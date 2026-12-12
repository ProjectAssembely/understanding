/// <reference lib="webworker" />
// Runs one program of the repo in the reader's browser: Python compiled to WebAssembly
// (Pyodide) in this worker. The browser is the sandbox, so the program can't reach the
// computer's files or other programs. Before the program starts, this worker also removes
// every way it has to reach the network, so the program can't send anything anywhere either.
// The only lines out are two kept privately here: posting what happens to the local helper,
// and asking it for what the reader typed.

import { DRIVER, FIND_IMPORTS } from "./sandboxDriver";

export interface StartRun {
  type: "start";
  base: string;
  token: string;
  pyodide: string;
  files: Record<string, string>;
  deps: string[];
  recorder: string;
  target: string[];
}

export type FromWorker = { type: "status"; text: string } | { type: "done" } | { type: "error"; text: string };

interface Pyodide {
  FS: { mkdirTree(path: string): void; writeFile(path: string, data: string): void };
  setStdout(o: { write: (bytes: Uint8Array) => number }): void;
  setStderr(o: { write: (bytes: Uint8Array) => number }): void;
  setStdin(o: { stdin: () => string | null; isatty?: boolean }): void;
  loadPackage(names: string | string[]): Promise<unknown>;
  loadPackagesFromImports(code: string): Promise<unknown>;
  pyimport(name: string): { install(name: string): Promise<unknown>; destroy?: () => void };
  toPy(o: unknown): unknown;
  runPython(code: string, opts?: { globals?: unknown }): unknown;
}
declare function loadPyodide(opts: { indexURL: string; stdout?: (s: string) => void; stderr?: (s: string) => void }): Promise<Pyodide>;

const scope = self as unknown as DedicatedWorkerGlobalScope;
// kept before the lockdown: the program never gets a reference to these
const Xhr = XMLHttpRequest;
const tell = scope.postMessage.bind(scope);
const load = scope.importScripts.bind(scope);

/** Everything a program could use to reach the network or other pages from here. */
const NETWORK = [
  "fetch",
  "fetchLater",
  "XMLHttpRequest",
  "WebSocket",
  "WebSocketStream",
  "WebTransport",
  "EventSource",
  "importScripts",
  "Worker",
  "SharedWorker",
  "BroadcastChannel",
  "MessageChannel",
  "indexedDB",
  "caches",
  "FontFace",
  "fonts",
  "postMessage",
  "navigator",
];

/** Take each name off the worker's global scope and every prototype behind it, then pin it to
 *  undefined so nothing can put it back. */
function lockdown() {
  for (const name of NETWORK) {
    let o: object | null = scope;
    while (o) {
      try {
        delete (o as Record<string, unknown>)[name];
      } catch {
        /* not removable: pinned below */
      }
      o = Object.getPrototypeOf(o);
    }
    try {
      Object.defineProperty(scope, name, { value: undefined, writable: false, configurable: false });
    } catch {
      /* already gone for good */
    }
  }
}

let run: StartRun | null = null;
let pending: unknown[] = [];

function request(method: "GET" | "POST", path: string, body?: unknown): { [k: string]: unknown } {
  if (!run) return {};
  const x = new Xhr();
  x.open(method, run.base + path, false); // a worker may wait: the program is waiting anyway
  x.setRequestHeader("X-Understanding-Token", run.token);
  if (body !== undefined) x.setRequestHeader("Content-Type", "application/json");
  x.send(body === undefined ? null : JSON.stringify(body));
  try {
    return JSON.parse(x.responseText);
  } catch {
    return {};
  }
}

/** Send the program's output and calls so far to the helper. */
function flush(more: unknown[] = []) {
  const items = [...pending, ...more];
  pending = [];
  if (items.length) request("POST", "/api/run/push", { items });
}

// What the program prints, cut into lines; a prompt without a newline is sent when the
// program starts waiting for input.
const decoder = new TextDecoder();
let partial = "";
function write(bytes: Uint8Array): number {
  partial += decoder.decode(bytes, { stream: true });
  const lines = partial.split("\n");
  partial = lines.pop() ?? "";
  for (const line of lines) pending.push({ o: line });
  return bytes.length;
}

/** The next line the reader typed, or null at the end of the run. */
function readLine(): string | null {
  if (partial) pending.push({ o: partial });
  partial = "";
  flush();
  for (;;) {
    const r = request("GET", "/api/run/stdin");
    if (typeof r.line === "string") return r.line + "\n";
    if (r.eof || r.error) return null;
  }
}

async function start(msg: StartRun) {
  run = msg;
  tell({ type: "status", text: "starting Python in your browser (the first run downloads about 10 MB, then it is cached)" } satisfies FromWorker);
  load(msg.pyodide + "pyodide.js");
  const py = await loadPyodide({ indexURL: msg.pyodide });
  const failed: string[] = [];
  if (msg.deps.length) {
    tell({ type: "status", text: `installing ${msg.deps.length} package${msg.deps.length === 1 ? "" : "s"} from PyPI: ${msg.deps.join(", ")}` } satisfies FromWorker);
    await py.loadPackage("micropip");
    const micropip = py.pyimport("micropip");
    for (const dep of msg.deps) {
      try {
        await micropip.install(dep);
      } catch {
        failed.push(dep);
      }
    }
  }
  // Packages the code imports without declaring them, when Pyodide has its own build of them
  // (numpy, pandas, ...): found by reading the imports, never by running anything.
  const imports = py.runPython(FIND_IMPORTS, { globals: py.toPy({ FILES: msg.files }) }) as string;
  if (imports) {
    try {
      await py.loadPackagesFromImports(imports);
    } catch {
      /* not built for the browser: the run says so where it imports them */
    }
  }
  if (failed.length) tell({ type: "status", text: `could not install ${failed.join(", ")} in the browser (not on PyPI, or it needs native code); the run may fail where it uses them. The full-power sandbox (Podman or Docker) can run them.` } satisfies FromWorker);
  for (const [path, text] of Object.entries(msg.files)) {
    const full = "/repo/" + path;
    py.FS.mkdirTree(full.slice(0, full.lastIndexOf("/")));
    py.FS.writeFile(full, text);
  }
  py.FS.mkdirTree("/understanding");
  py.FS.writeFile("/understanding/understanding_recorder.py", msg.recorder);
  py.setStdout({ write });
  py.setStderr({ write });
  py.setStdin({ stdin: readLine });
  lockdown();
  tell({ type: "status", text: "running (in your browser: no network, no access to your files)" } satisfies FromWorker);
  const ns = py.runPython("dict()") as { set(k: string, v: unknown): void };
  ns.set("TARGET", py.toPy(msg.target));
  ns.set("_emit", (json: string) => {
    const items = JSON.parse(json) as object[];
    if (partial && items.some((i) => "outcome" in i)) {
      pending.push({ o: partial });
      partial = "";
    }
    flush(items);
  });
  py.runPython(DRIVER, { globals: ns });
  tell({ type: "done" } satisfies FromWorker);
}

scope.onmessage = (e: MessageEvent<StartRun>) => {
  if (e.data?.type !== "start" || run) return;
  start(e.data).catch((err: unknown) => {
    const text = String((err as Error)?.message ?? err).split("\n").slice(-3).join(" ");
    try {
      flush([{ outcome: `failed: ${text}`.slice(0, 200) }]);
    } catch {
      /* the helper is gone */
    }
    tell({ type: "error", text } satisfies FromWorker);
  });
};
