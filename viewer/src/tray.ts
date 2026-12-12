// The saved-for-later tray: places the person saves while exploring (to fix, ideas, questions),
// kept in this browser, and turned into one ordered brief that an agent can work through.
import { categoryOf, findingsIn, matters } from "./findings";
import type { Index } from "./model";

export type TrayType = "fix" | "idea" | "question";
export const TRAY_TYPES: { id: TrayType; label: string; heading: string }[] = [
  { id: "fix", label: "Fix", heading: "Fix" },
  { id: "idea", label: "Idea", heading: "Ideas to add" },
  { id: "question", label: "Question", heading: "Questions to answer" },
];

export interface TrayItem {
  key: string;
  /** A node id, a district or a road, as on the map. */
  target: { kind: "node" | "district" | "road"; id: string };
  type: TrayType;
  note: string;
  at: string;
}

const storeKey = (repo: string) => `understanding.tray.${repo}`;

export function loadTray(repo: string): TrayItem[] {
  try {
    const raw = localStorage.getItem(storeKey(repo));
    const items = raw ? (JSON.parse(raw) as TrayItem[]) : [];
    return Array.isArray(items) ? items : [];
  } catch {
    return [];
  }
}

export function saveTray(repo: string, items: TrayItem[]): void {
  try {
    localStorage.setItem(storeKey(repo), JSON.stringify(items));
  } catch {
    /* private mode or full: the tray lives for this visit only */
  }
}

/** Places reachable from `id` by calls, up to `depth` hops. */
function reach(index: Index, id: string, depth = 4): Set<string> {
  const seen = new Set<string>();
  let front = [id];
  for (let d = 0; d < depth && front.length; d++) {
    const next: string[] = [];
    for (const n of front) {
      for (const e of index.out.get(n) ?? []) {
        if (e.kind !== "calls" || seen.has(e.target)) continue;
        seen.add(e.target);
        next.push(e.target);
      }
    }
    front = next;
  }
  return seen;
}

/**
 * The order to work in: a place that others in the tray call comes before them, so the work
 * starts at the bottom and each change builds on the last; otherwise file by file, top down.
 */
export function workOrder(index: Index, items: TrayItem[]): TrayItem[] {
  const where = (t: TrayItem) => {
    const n = index.byId.get(t.target.id);
    return `${n?.path ?? t.target.id}:${String(n?.line_start ?? 0).padStart(6, "0")}`;
  };
  const sorted = [...items].sort((a, b) => where(a).localeCompare(where(b)));
  const nodes = sorted.map((t) => (t.target.kind === "node" ? t.target.id : null));
  const calls = nodes.map((id) => (id ? reach(index, id) : new Set<string>()));
  // i must come after j when i (transitively) calls j
  const after = sorted.map((_, i) => sorted.map((_, j) => j).filter((j) => j !== i && nodes[j] && calls[i].has(nodes[j]!) && !calls[j].has(nodes[i] ?? "")));
  const done = new Set<number>();
  const out: TrayItem[] = [];
  while (out.length < sorted.length) {
    const i = sorted.findIndex((_, k) => !done.has(k) && after[k].every((j) => done.has(j)));
    const pick = i >= 0 ? i : sorted.findIndex((_, k) => !done.has(k)); // a cycle: take the next one
    done.add(pick);
    out.push(sorted[pick]);
  }
  return out;
}

/** What the analyzer suggests keeping in mind for one saved place. */
export function suggestions(index: Index, item: TrayItem): string[] {
  if (item.target.kind !== "node") return [];
  const id = item.target.id;
  const out: string[] = [];
  for (const f of findingsIn(index, id).filter((f) => matters(index, f)).slice(0, 3)) {
    out.push(`${{ malicious: "Security", bug: "Likely bug", logic: "Logic error" }[categoryOf(f)]} (${f.severity}): ${f.message}`);
  }
  const callers = [...new Set((index.in.get(id) ?? []).filter((e) => e.kind === "calls").map((e) => e.source))];
  const isTest = (nid: string) => {
    const p = index.byId.get(nid)?.path ?? "";
    return /(^|\/)(tests?|__tests__)\//.test(p) || /(^|\/)test_[^/]*\.py$|\.test\.[jt]sx?$/.test(p);
  };
  const tests = callers.filter(isTest);
  const users = callers.filter((c) => !isTest(c));
  const kind = index.byId.get(id)?.kind;
  if (kind === "function" || kind === "class") {
    if (!tests.length) out.push("No test calls it directly: add one before changing it.");
    else out.push(`Tested by ${tests.slice(0, 3).map((t) => index.byId.get(t)?.name ?? t).join(", ")}${tests.length > 3 ? ` and ${tests.length - 3} more` : ""}.`);
  }
  if (users.length >= 5) out.push(`${users.length} places call it: keep its inputs and result the same, or update them too.`);
  const effects = [...new Set((index.analysis.effects ?? []).filter((e) => e.node === id).map((e) => e.category))];
  if (effects.length) out.push(`It reaches outside the program (${effects.join(", ")}): check those paths by hand.`);
  return out;
}

const label = (index: Index, t: TrayItem) =>
  t.target.kind === "node" ? (index.byId.get(t.target.id)?.name ?? t.target.id) : t.target.id;

/** One brief for an agent: what to do, in what order, where, and what to watch for. */
export function brief(index: Index, items: TrayItem[]): string {
  const repo = index.analysis.repo;
  const sha = index.analysis.commit_sha;
  const lines: string[] = [
    `# Work list for ${repo}`,
    "",
    `Saved while exploring ${repo}${sha && sha !== "local" ? ` at ${sha.slice(0, 12)}` : ""} with Understanding. Work through it in this order: places that others here depend on come first, so each change builds on the last. Read each place before changing it, keep changes small, run the tests after each one, and say what you changed and why.`,
    "",
  ];
  for (const type of TRAY_TYPES) {
    const group = workOrder(index, items.filter((t) => t.type === type.id));
    if (!group.length) continue;
    lines.push(`## ${type.heading}`, "");
    group.forEach((t, i) => {
      const n = t.target.kind === "node" ? index.byId.get(t.target.id) : undefined;
      const at = n?.path ? ` (\`${n.path}${n.line_start ? `:${n.line_start}` : ""}${n.line_end && n.line_end !== n.line_start ? `-${n.line_end}` : ""}\`)` : "";
      const what = n ? `${n.kind} \`${t.target.id}\`` : `${t.target.kind} \`${t.target.id}\``;
      lines.push(`${i + 1}. **${label(index, t)}**, ${what}${at}`);
      if (t.note.trim()) lines.push(`   - ${t.note.trim().replace(/\n+/g, " ")}`);
      for (const s of suggestions(index, t)) lines.push(`   - ${s}`);
    });
    lines.push("");
  }
  if (items.some((t) => t.type === "question")) {
    lines.push("Answer the questions in plain words, pointing to the lines that show the answer. Don't change code for them.", "");
  }
  return lines.join("\n");
}
