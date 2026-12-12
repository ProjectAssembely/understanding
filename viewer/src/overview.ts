// The whole repo at a glance, for when nothing is selected: what it is for, its main parts,
// and where to start reading. Built from the analysis alone; no model.
import type { CityMap } from "./city";
import type { Index } from "./model";

export interface Part {
  id: string;
  name: string;
  modules: number;
  functions: number;
  doc?: string;
}

export interface StartPoint {
  id: string;
  why: string;
}

export interface Overview {
  purpose: string[];
  parts: Part[];
  start: StartPoint[];
}

const ENTRY_ORDER: Record<string, number> = { script: 0, cli: 1, main: 2, http: 3 };
const ENTRY_WORD: Record<string, string> = { script: "an installed command", cli: "a command-line command", main: "runs as a script", http: "a web route" };
export const isTesty = (p: string | null | undefined) => !!p && (/(^|\/)(tests?|__tests__|benchmarks?|examples?|docs?)\//.test(p) || /(^|\/)test_[^/]*$|\.test\.[jt]sx?$/.test(p));

const firstSentence = (s?: string | null) => (s ? (s.match(/^.*?[.!?](\s|$)/)?.[0] ?? s).trim() : undefined);

export function overview(index: Index, map: CityMap): Overview {
  const a = index.analysis;
  const purpose: string[] = [];
  const about = a.about ?? {};
  if (about.description) purpose.push(about.description);
  // the README's opening often repeats the description: keep it only when it adds something
  if (about.readme && !(about.description && about.readme.toLowerCase().includes(about.description.toLowerCase().slice(0, 40)))) {
    purpose.push(about.readme);
  }

  const parts: Part[] = map.districts
    .filter((d) => d.id !== "outside")
    .map((d) => {
      const cities = map.cities.filter((c) => c.district === d.id);
      return {
        id: d.id,
        name: d.name,
        modules: cities.length,
        functions: cities.reduce((s, c) => s + c.buildings.length, 0),
        doc: firstSentence(index.byId.get(d.id)?.doc),
      };
    })
    .sort((x, y) => y.functions - x.functions);

  const start: StartPoint[] = [];
  const eps = [...(a.entry_points ?? [])].filter((e) => !isTesty(index.byId.get(e.node)?.path));
  eps.sort((x, y) => (ENTRY_ORDER[x.kind] ?? 9) - (ENTRY_ORDER[y.kind] ?? 9));
  for (const e of eps.slice(0, 2)) start.push({ id: e.node, why: `Where it starts: ${e.detail || ENTRY_WORD[e.kind] || e.kind}.` });

  // the module the rest of the code calls into most, tests aside
  const into = new Map<string, number>();
  for (const e of a.edges) {
    if (e.kind !== "calls") continue;
    const from = map.cityOf.get(e.source);
    const to = map.cityOf.get(e.target);
    if (!from || !to || from === to || map.cityById.get(to)?.external || index.byId.get(e.target)?.kind === "external") continue;
    if (isTesty(index.byId.get(e.source)?.path)) continue;
    into.set(to, (into.get(to) ?? 0) + 1);
  }
  const hub = [...into].sort((x, y) => y[1] - x[1])[0];
  if (hub && !start.some((s) => s.id === hub[0])) start.push({ id: hub[0], why: `The hub: other modules call into it ${hub[1]} times, more than any other.` });

  // the classes used most: the main kinds of things the code handles
  const used = new Map<string, number>();
  for (const e of a.edges) {
    if (e.kind !== "calls" || isTesty(index.byId.get(e.source)?.path)) continue;
    let t = index.byId.get(e.target);
    if (t?.kind === "function" && t.parent && index.byId.get(t.parent)?.kind === "class") t = index.byId.get(t.parent);
    if (t?.kind === "class" && !isTesty(t.path)) used.set(t.id, (used.get(t.id) ?? 0) + 1);
  }
  for (const [id, n] of [...used].sort((x, y) => y[1] - x[1]).slice(0, 2)) {
    start.push({ id, why: `A main kind of thing it handles: used ${n} times.` });
  }
  return { purpose, parts, start };
}
