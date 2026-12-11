// A guided tour: a walk through the repo in reading order. First what it is, then each main
// part, then how it runs, following the calls from where it starts. Built from the analysis.
import type { CityMap } from "./city";
import type { Selection } from "./CityScene";
import { describeDistrict, describeNode } from "./describe";
import type { Index } from "./model";
import { overview } from "./overview";

export interface Stop {
  title: string;
  text: string;
  /** Where the camera goes: a place on the map, or the whole board. */
  at: Selection | "home";
}

const MAX_PARTS = 5;
const MAX_PATH = 8;

/** The calls a function makes into the repo's own code, biggest first. */
function callees(index: Index, id: string): string[] {
  const out = (index.out.get(id) ?? []).filter((e) => e.kind === "calls" && index.byId.get(e.target)?.kind !== "external");
  const ids = [...new Set(out.map((e) => e.target))].filter((t) => t !== id);
  const weight = (t: string) => (index.out.get(t) ?? []).filter((e) => e.kind === "calls").length;
  return ids.sort((a, b) => weight(b) - weight(a));
}

/** From the entry point, the calls in the order a reader would follow them (depth first,
 *  the busiest call first), skipping small leaves while bigger steps remain. */
export function runPath(index: Index, start: string, max = MAX_PATH): string[] {
  const path: string[] = [];
  const seen = new Set<string>();
  const walk = (id: string, depth: number) => {
    if (path.length >= max || seen.has(id)) return;
    seen.add(id);
    path.push(id);
    if (depth >= 3) return;
    for (const c of callees(index, id).slice(0, 3)) walk(c, depth + 1);
  };
  walk(start, 0);
  return path;
}

export function buildTour(index: Index, map: CityMap): Stop[] {
  const ov = overview(index, map);
  const stops: Stop[] = [
    {
      title: index.analysis.repo,
      text: ov.purpose[0] ?? `A walk through ${index.analysis.repo}: its main parts first, then how it runs.`,
      at: "home",
    },
  ];
  for (const p of ov.parts.slice(0, MAX_PARTS)) {
    stops.push({ title: p.name, text: describeDistrict(index, map, p.id), at: { kind: "district", id: p.id } });
  }
  const entry = ov.start.find((s) => s.why.startsWith("Where it starts"))?.id;
  if (entry) {
    const path = runPath(index, entry);
    path.forEach((id, i) => {
      const n = index.byId.get(id);
      const lead = index.analysis.explanations?.[id]?.summary;
      const text = `${i === 0 ? "This is where it starts. " : ""}${lead ? `${lead} ` : ""}${describeNode(index, map, id)}`;
      stops.push({ title: `${i === 0 ? "How it runs: " : ""}${n?.name ?? id}`, text, at: { kind: "node", id } });
    });
  }
  const hub = ov.start.find((s) => s.why.startsWith("The hub"));
  if (hub && !stops.some((s) => s.at !== "home" && s.at?.id === hub.id)) {
    stops.push({ title: index.byId.get(hub.id)?.name ?? hub.id, text: `${hub.why} ${describeNode(index, map, hub.id)}`, at: { kind: "node", id: hub.id } });
  }
  return stops;
}
