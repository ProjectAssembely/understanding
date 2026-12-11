// Change impact on the map: which buildings a diff changed, and which depend on them.
import type { CityMap } from "./city";
import type { Index } from "./model";
import type { Impact } from "./types";

export interface ImpactView {
  /** Buildings the diff changed. */
  changed: Set<string>;
  /** Buildings that call a changed one, by their distance in calls (1 = directly). */
  affected: Map<string, number>;
  /** Cities whose module-level code changed (outside any function). */
  cities: Set<string>;
  /** Calls along the impact, from a dependent toward the change, as [source, target] node ids. */
  links: [string, string][];
}

/** The buildings a node stands for: itself, or every building inside a class. */
function buildingsOf(map: CityMap, id: string): string[] {
  const own = map.buildingOf.get(id);
  if (own) return [own];
  const out = new Set<string>();
  for (const [nid, b] of map.buildingOf) if (nid.startsWith(`${id}.`)) out.add(b);
  return [...out];
}

export function impactView(index: Index, map: CityMap): ImpactView | null {
  const imp = index.analysis.impact;
  if (!imp) return null;
  const changed = new Set<string>();
  const cities = new Set<string>();
  for (const c of imp.changed) {
    if (map.cityById.has(c.node)) {
      cities.add(c.node);
      continue;
    }
    for (const b of buildingsOf(map, c.node)) changed.add(b);
  }
  const affected = new Map<string, number>();
  for (const a of imp.affected) {
    for (const b of buildingsOf(map, a.node)) {
      if (changed.has(b)) continue;
      const d = affected.get(b);
      if (d === undefined || a.distance < d) affected.set(b, a.distance);
    }
  }
  const links: [string, string][] = imp.affected.map((a) => [a.node, a.via]);
  return { changed, affected, cities, links };
}

/** What the impact says about one node, for its details panel. */
export function impactOf(imp: Impact | undefined, id: string) {
  if (!imp) return null;
  const changed = imp.changed.find((c) => c.node === id);
  if (changed) return { kind: "changed" as const, lines: changed.lines, status: changed.status };
  const a = imp.affected.find((x) => x.node === id);
  if (!a) return null;
  // the chain of calls from this place down to the change
  const path = [a.node];
  let cur = a;
  for (let i = 0; i < 10 && cur; i++) {
    path.push(cur.via);
    const next = imp.affected.find((x) => x.node === cur.via);
    if (!next) break;
    cur = next;
  }
  return { kind: "affected" as const, distance: a.distance, path };
}

export function rangesText(lines: [number, number][]): string {
  if (!lines.length) return "";
  const parts = lines.slice(0, 4).map(([a, b]) => (a === b ? `${a}` : `${a}-${b}`));
  return `line${lines.length > 1 || lines[0][0] !== lines[0][1] ? "s" : ""} ${parts.join(", ")}${lines.length > 4 ? ", …" : ""}`;
}
