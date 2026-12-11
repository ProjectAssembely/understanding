// Questions in the search bar ("where are cookies handled?"), answered from the analysis
// alone: no model, no cost. The words that matter are matched against names, paths, doc
// comments, explanations, what the code touches (effects) and the outside libraries it
// calls. The live helper can then ask the AI with these matches as hints.
import type { Index } from "./model";
import type { GNode } from "./types";

const ASKING = /^(where|how|what|which|who|why|when|does|do|is|are|can|could|should|show|find|list)\b/i;

/** Does this read as a question rather than a name to look up? */
export function isQuestion(text: string): boolean {
  const t = text.trim();
  if (!t.includes(" ")) return false;
  return t.endsWith("?") || ASKING.test(t) || t.split(/\s+/).length >= 4;
}

// words that say nothing about the code being asked for
const STOP = new Set(
  (
    "a an the and or of in on at to for from by with into about it its this that these those there here " +
    "where how what which who why when does do did is are was were be been can could should would will " +
    "show find list me my i we you our your all any some get gets got done happen happens happening " +
    "handle handled handles handling deal dealt work works working used use uses using code function " +
    "functions method methods class classes file files module modules part parts thing things place places repo"
  ).split(" "),
);
// a few words people use for the same thing as the code does
const ALSO: Record<string, string[]> = {
  login: ["auth", "signin", "session"],
  auth: ["login", "token", "credential"],
  password: ["passw", "credential", "secret"],
  settings: ["config", "setting", "option"],
  config: ["setting", "option", "toml", "ini"],
  database: ["db", "sql", "query"],
  web: ["http", "request", "url"],
  network: ["http", "request", "socket", "url"],
  save: ["write", "dump", "store"],
  load: ["read", "parse", "open"],
  error: ["exception", "raise", "fail"],
  errors: ["exception", "raise", "fail"],
  test: ["test", "assert"],
  command: ["cli", "argv", "main"],
  log: ["logger", "logging"],
};

/** The words of a question worth matching, each as a group of forms that count as that word
 *  ("cookies" -> cookie, cooky; "settings" -> setting, config, option). */
export function terms(question: string): string[][] {
  const out = new Map<string, Set<string>>();
  for (const raw of question.toLowerCase().match(/[a-z][a-z0-9_]*/g) ?? []) {
    if (STOP.has(raw) || raw.length < 3) continue;
    const forms = new Set<string>();
    if (raw.endsWith("ies")) forms.add(raw.slice(0, -1)).add(`${raw.slice(0, -3)}y`);
    else if (/[^s]s$/.test(raw)) forms.add(raw.slice(0, -1));
    else if (/(ing|ed)$/.test(raw) && raw.length > 5) forms.add(raw.replace(/(ing|ed)$/, ""));
    else forms.add(raw);
    for (const a of ALSO[raw] ?? ALSO[[...forms][0]] ?? []) forms.add(a);
    out.set(raw, new Set([...forms].filter((f) => f.length >= 2)));
  }
  return [...out.values()].map((f) => [...f]);
}

export interface Match {
  node: GNode;
  score: number;
  /** Why it matched, in a few words. */
  why: string;
}

const PLACE = new Set(["function", "method", "class", "module", "package"]);

/** The places that most likely answer the question, best first. */
export function answerLocally(index: Index, question: string, limit = 8): Match[] {
  const ts = terms(question);
  if (ts.length === 0) return [];
  const effects = new Map<string, string[]>();
  for (const e of index.analysis.effects ?? []) {
    const list = effects.get(e.node) ?? [];
    list.push(`${e.category} ${e.detail} ${e.api ?? ""}`.toLowerCase());
    effects.set(e.node, list);
  }
  // first pass: how each place scores on each word of the question
  const rows: { node: GNode; per: number[]; why: Set<string> }[] = [];
  const df = ts.map(() => 0);
  let places = 0;
  for (const n of index.analysis.nodes) {
    if (!PLACE.has(n.kind)) continue;
    places++;
    const name = n.name.toLowerCase();
    const where = `${n.id} ${n.path ?? ""}`.toLowerCase();
    const doc = (n.doc ?? "").toLowerCase();
    const said = (index.analysis.explanations?.[n.id]?.summary ?? "").toLowerCase();
    const fx = (effects.get(n.id) ?? []).join(" ");
    const libs = (index.out.get(n.id) ?? [])
      .filter((e) => index.byId.get(e.target)?.kind === "external")
      .map((e) => e.target.toLowerCase())
      .join(" ");
    const why = new Set<string>();
    const per = ts.map((forms, i) => {
      let s = 0;
      const has = (text: string) => forms.some((f) => text.includes(f));
      if (has(name)) (s += 5), why.add("name");
      else if (has(where)) (s += 2), why.add("path");
      if (has(fx)) (s += 3), why.add("what it touches");
      if (has(libs)) (s += 3), why.add("libraries it calls");
      if (has(doc)) (s += 2), why.add("its notes");
      if (has(said)) (s += 2), why.add("its explanation");
      if (s > 0) df[i]++;
      return s;
    });
    if (per.some((x) => x > 0)) rows.push({ node: n, per, why });
  }
  // second pass: a word that matches almost everything (read, data) counts for little, a rare
  // one (cookie) for a lot; places matching more of the words win; functions beat modules
  const rare = df.map((d) => Math.log((places + 1) / (d + 1)) + 0.1);
  const found: Match[] = rows.map(({ node, per, why }) => {
    const hit = per.filter((x) => x > 0).length;
    const score = per.reduce((sum, x, i) => sum + x * rare[i], 0) * hit + (node.kind === "module" || node.kind === "package" ? 0 : 0.5);
    return { node, score, why: [...why].slice(0, 2).join(", ") };
  });
  found.sort((a, b) => b.score - a.score || a.node.id.length - b.node.id.length);
  return found.slice(0, limit);
}
