// What a sandbox worker removes before it runs a program: every way to reach the network or
// another page. Shared by the Python (Pyodide) and the JavaScript workers.

/** Everything a program could use to reach the network or other pages from here. */
export const NETWORK = [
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

/** Take each name off the worker's global scope and every prototype behind it, then pin it (to
 *  undefined, or to what REPLACE gives for it) so nothing can put it back. */
export function lockdown(scope: object, replace: Record<string, unknown> = {}) {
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
      Object.defineProperty(scope, name, { value: replace[name], writable: false, configurable: false });
    } catch {
      /* already gone for good */
    }
  }
}

