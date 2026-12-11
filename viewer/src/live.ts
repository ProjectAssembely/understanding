// Talking to the helper started by `understanding serve`. A map opened as a plain file has no
// helper (and its page is not allowed to connect anywhere), so every call here is optional.

const token = document.querySelector<HTMLMetaElement>('meta[name="understanding-live"]')?.content ?? null;

export const isLive = token !== null;

export interface Status {
  connected: boolean;
  provider: "claude" | "ollama";
  model: string | null;
}

export class NeedKey extends Error {}

async function call<T>(path: string, body?: unknown): Promise<T> {
  if (!token) throw new Error("not connected to a helper");
  const r = await fetch(path, {
    method: body === undefined ? "GET" : "POST",
    headers: { "X-Understanding-Token": token, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const out = (await r.json().catch(() => ({}))) as T & { error?: string; need_key?: boolean };
  if (r.status === 401 || out.need_key) throw new NeedKey(out.error ?? "add an API key");
  if (!r.ok) throw new Error(out.error ?? `helper answered ${r.status}`);
  return out;
}

export const status = () => call<Status>("/api/status");
export const sendKey = (key: string) => call<Status>("/api/key", { key });

export type Ask =
  | { what: "node"; id: string }
  | { what: "lines"; id: string }
  | { what: "token"; id: string; line: number; token: string };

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
