// Where the analyzer's findings sit on the map, and which belong to a selected part.
import type { CityMap } from "./city";
import { ancestors, type Index } from "./model";
import type { Finding, Severity } from "./types";

export const RANK: Record<Severity, number> = { low: 1, medium: 2, high: 3 };
/** Brighter than anything else on the map, so a finding never blends with a road or district. */
export const FINDING_COLOR = { security: "#ff3b3b", bug: "#ff9a1f" } as const;

/** The findings on a node or anywhere inside it, most serious first. */
export function findingsIn(index: Index, id: string | null): Finding[] {
  const all = index.analysis.findings ?? [];
  const out = id === null || id === "repo" ? all.slice() : all.filter((f) => f.node && (f.node === id || ancestors(index, f.node).includes(id)));
  return out.sort((a, b) => RANK[b.severity] - RANK[a.severity] || (a.kind === "security" ? -1 : 1));
}

export interface Marker {
  /** The building or module it marks, for selecting it. */
  id: string;
  kind: Finding["kind"];
  severity: Severity;
  count: number;
  /** Map position: the building, or the middle of the module's city. */
  x: number;
  z: number;
  top: number;
}

/** One marker per place and kind, at its most serious finding. */
export function markers(index: Index, map: CityMap): Marker[] {
  const by = new Map<string, Marker>();
  for (const f of index.analysis.findings ?? []) {
    if (!f.node) continue;
    let place: { x: number; z: number; top: number; key: string; id: string } | null = null;
    const bid = map.buildingOf.get(f.node) ?? (map.buildingById.has(f.node) ? f.node : null);
    const b = bid ? map.buildingById.get(bid) : undefined;
    if (b) place = { x: b.x, z: b.z, top: b.h, key: b.id, id: b.id };
    else {
      const cid = map.cityOf.get(f.node) ?? (map.cityById.has(f.node) ? f.node : null);
      const c = cid ? map.cityById.get(cid) : undefined;
      if (c) place = { x: c.x + c.w / 2, z: c.z + c.d / 2, top: 1.2, key: c.id, id: c.id };
    }
    if (!place) continue;
    const key = `${place.key}|${f.kind}`;
    const m = by.get(key);
    if (!m) by.set(key, { id: place.id, kind: f.kind, severity: f.severity, count: 1, x: place.x, z: place.z, top: place.top });
    else {
      m.count++;
      if (RANK[f.severity] > RANK[m.severity]) m.severity = f.severity;
    }
  }
  // a place with both kinds: set them side by side
  const out = [...by.values()];
  for (const m of out) {
    const twin = out.find((o) => o !== m && o.x === m.x && o.z === m.z);
    if (twin) m.x += m.kind === "security" ? -0.35 : 0.35;
  }
  return out;
}
