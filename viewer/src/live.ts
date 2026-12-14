import type { Level } from "./level";
// Talking to the helper started by `understanding serve`. A map opened as a plain file has no
// helper (and its page is not allowed to connect anywhere), so every call here is optional.

const token = document.querySelector<HTMLMetaElement>('meta[name="understanding-live"]')?.content ?? null;

export const isLive = token !== null;

export interface Usage {
  session: { requests: number; tokens: number };
  today: { requests: number; tokens: number };
  caps: { session_requests: number; session_tokens: number; daily_requests: number; daily_tokens: number };
}

export interface Status {
  connected: boolean;
  provider: "claude" | "ollama" | "claude-code" | "hybrid";
  model: string | null;
  usage?: Usage;
}

export class NeedKey extends Error {}
/** A usage cap was reached: the helper stops asking the model until it is restarted. */
export class OverBudget extends Error {}

type UsageListener = (u: Usage) => void;
const usageListeners = new Set<UsageListener>();
/** Called with the latest usage after every request that reaches the helper. */
export function onUsage(fn: UsageListener) {
  usageListeners.add(fn);
  return () => usageListeners.delete(fn);
}

async function call<T>(path: string, body?: unknown): Promise<T> {
  if (!token) throw new Error("not connected to a helper");
  const r = await fetch(path, {
    method: body === undefined ? "GET" : "POST",
    headers: { "X-Understanding-Token": token, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const out = (await r.json().catch(() => ({}))) as T & { error?: string; need_key?: boolean; usage?: Usage; over_budget?: boolean };
  if (out.usage) for (const fn of usageListeners) fn(out.usage);
  if (r.status === 401 || out.need_key) throw new NeedKey(out.error ?? "add an API key");
  if (r.status === 429 || out.over_budget) throw new OverBudget(out.error ?? "usage cap reached");
  if (!r.ok) throw new Error(out.error ?? `helper answered ${r.status}`);
  return out;
}

export const status = () => call<Status>("/api/status");

/** One way to explain code, as the start screen lists it. */
export interface Choice {
  id: "claude" | "claude-code" | "hybrid" | "ollama";
  name: string;
  detail: string;
  available: boolean;
  recommended?: boolean;
  needs_key?: boolean;
  /** Local models Ollama already has, for the local choices. */
  models?: string[];
}
export interface Options {
  current: { provider: Choice["id"]; connected: boolean };
  has_analysis: boolean;
  choices: Choice[];
}
export const options = () => call<Options>("/api/options");
/** Connect a model: one of the choices, optionally a model name of the reader's own and an API key. */
export const chooseModel = (provider: Choice["id"], model?: string, key?: string) =>
  call<Status>("/api/model", { provider, model: model || undefined, key: key || undefined });
/** Map a repository: owner/name, a GitHub link, or a folder on this computer. Read, never run. */
export const openRepo = (repo: string) => call<{ repo: string; path: string }>("/api/open", { repo });
export const sendKey = (key: string) => call<Status>("/api/key", { key });

/** The reader level, for the AI: each level gets its own answer, cached on its own. */
type ForReader = { level?: Level };

/** One earlier question and its answer, sent with a follow-up so the AI keeps the thread. */
export type Turn = { q: string; a: string };

export type Ask = ForReader &
  (
    | { what: "node"; id: string; force?: boolean }
    | { what: "lines"; id: string }
    | { what: "token"; id: string; line: number; token: string }
    | { what: "range"; id: string; line: number; end: number }
    | { what: "more"; id: string }
    | { what: "question"; question: string; id?: string; hints?: string[]; story?: string; history?: Turn[] }
  );


const memo = new Map<string, Promise<{ result: Record<string, unknown>; cached: boolean }>>();
export function ask(a: Ask) {
  const k = JSON.stringify(a);
  let p = memo.get(k);
  if (!p) {
    p = call<{ result: Record<string, unknown>; cached: boolean }>("/api/explain", a);
    memo.set(k, p);
    p.catch(() => memo.delete(k));
  }
  return p;
}

// ---- the sky monitor: run the repo in a sandbox and follow it live ---------------------------
export interface RunEntry {
  choice: string;
  node: string;
  kind: string;
  detail: string;
}
export interface RunInfo {
  entries: RunEntry[];
  sandbox: boolean;
  trusted: boolean;
  has_files: boolean;
  running: boolean;
  /** Runs can happen in the reader's browser (Pyodide), loaded from this address. */
  browser?: boolean;
  pyodide?: string;
}
/** Where a run happens: the browser sandbox (no setup) or a Podman/Docker container. */
export type RunWhere = "browser" | "container";
/** What a browser run needs: Python (Pyodide) or JavaScript (the Node worker). */
export type RunFiles =
  | { kind?: "python"; files: Record<string, string>; skipped: number; deps: string[]; recorder: string; target: string[] }
  | { kind: "node"; files: Record<string, string>; skipped: number; esm: Record<string, boolean>; runtime: string; target: string[]; worker: string; registry: string };
/** One call as it streams in: where it ran (`node`, named on the map) and who called it. */
export interface LiveCall {
  c: number;
  node: string | null;
  name: string;
  file: string;
  parent: number | null;
  t: number;
  args?: string;
}
export interface LiveEnd {
  e: number;
  dt: number;
  error?: string;
}
export interface RunEvents {
  running: boolean;
  outcome: string | null;
  output: string[];
  calls: LiveCall[];
  ends: LiveEnd[];
}
export const runInfo = () => call<RunInfo>("/api/run");
export const runStart = (entry: string, args: string, where: RunWhere = "browser") =>
  call<{ started: boolean; command: string[]; sandbox: boolean; browser?: boolean }>("/api/run/start", { entry, args, where });
export const runFiles = () => call<RunFiles>("/api/run/files");
/** The page's helper token, for the browser sandbox's worker to report to the helper. */
export const liveToken = () => token;
export const runEvents = (out: number, calls: number, ends: number) => call<RunEvents>(`/api/run/events?out=${out}&calls=${calls}&ends=${ends}`);
export const runInput = (text: string) => call<{ sent: boolean }>("/api/run/input", { text });
export const runStop = () => call<{ stopped: boolean }>("/api/run/stop", {});
