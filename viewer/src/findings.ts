// Where the analyzer's findings sit on the map, and which belong to a selected part.
import { isTestModule, type CityMap } from "./city";
import { ancestors, type Index } from "./model";
import type { Finding, Severity } from "./types";

export const RANK: Record<Severity, number> = { low: 1, medium: 2, high: 3 };
/** What a finding is, for its colour: malicious (red), a bug that can break or hide errors
 *  (orange), or a logic error, where the code runs but does the wrong thing (yellow). The
 *  analyzer marks findings security or bug; logic errors are the bug rules about wrong logic. */
export type Category = "malicious" | "bug" | "logic";
const LOGIC_RULES = new Set(["BUG-ASSERT-TUPLE", "BUG-IS-LITERAL", "BUG-DUPLICATE-KEY", "BUG-UNREACHABLE", "BUG-REDEFINED"]);
export function categoryOf(f: Finding): Category {
  if (f.kind === "security") return "malicious";
  return LOGIC_RULES.has(f.rule_id) ? "logic" : "bug";
}
/** Where a finding was read from: its evidence, or the file of the code it sits on. */
function pathOf(index: Index, f: Finding): string {
  return f.evidence[0]?.path ?? (f.node ? index.byId.get(f.node)?.path ?? "" : "");
}
/** Is the finding in code that never ships: tests, docs or examples? Rule fixtures in tests
 *  hold the very patterns the rules look for, so hits there are notes, not alarms. */
export function inSideCode(index: Index, f: Finding): boolean {
  const path = pathOf(index, f).replace(/\\/g, "/");
  if (!path) return false;
  return isTestModule({ id: "", path }) || /(^|\/)(docs?|examples?)\//.test(path);
}
/** A finding worth raising an alarm for: above "low", and in code that ships. Everything else
 *  is a note: listed in the panel, but not counted, not called malicious, not lit on the map. */
export function matters(index: Index, f: Finding): boolean {
  return f.severity !== "low" && !inSideCode(index, f);
}
/** The findings that count, for the caution badge and the map. */
export function seriousFindings(index: Index): Finding[] {
  return (index.analysis.findings ?? []).filter((f) => matters(index, f));
}
export const CATEGORY_RANK: Record<Category, number> = { malicious: 3, bug: 2, logic: 1 };
export const CATEGORY_NAME: Record<Category, string> = { malicious: "malicious", bug: "bug", logic: "logic error" };
/** Brighter than anything else on the map, so a finding never blends with a road or district. */
export const FINDING_COLOR: Record<Category, string> = { malicious: "#ff3b3b", bug: "#ff9a1f", logic: "#f5c518" };

/** The findings on a node or anywhere inside it, most serious first. */
export function findingsIn(index: Index, id: string | null): Finding[] {
  const all = index.analysis.findings ?? [];
  const out = id === null || id === "repo" ? all.slice() : all.filter((f) => f.node && (f.node === id || ancestors(index, f.node).includes(id)));
  return out.sort((a, b) => CATEGORY_RANK[categoryOf(b)] - CATEGORY_RANK[categoryOf(a)] || RANK[b.severity] - RANK[a.severity]);
}

export interface Marker {
  /** The building or module it marks, for selecting it. */
  id: string;
  kind: Category;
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
  for (const f of seriousFindings(index)) {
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
    const cat = categoryOf(f);
    const key = `${place.key}|${cat}`;
    const m = by.get(key);
    if (!m) by.set(key, { id: place.id, kind: cat, severity: f.severity, count: 1, x: place.x, z: place.z, top: place.top });
    else {
      m.count++;
      if (RANK[f.severity] > RANK[m.severity]) m.severity = f.severity;
    }
  }
  // a place with more than one kind: set them side by side
  const out = [...by.values()];
  const groups = new Map<string, Marker[]>();
  for (const m of out) groups.set(`${m.x}|${m.z}`, [...(groups.get(`${m.x}|${m.z}`) ?? []), m]);
  for (const g of groups.values()) {
    if (g.length < 2) continue;
    g.sort((a, b) => CATEGORY_RANK[b.kind] - CATEGORY_RANK[a.kind]);
    g.forEach((m, i) => (m.x += (i - (g.length - 1) / 2) * 0.7));
  }
  return out;
}

/** The worst finding on each building or module, for colouring the map. */
export function flaggedPlaces(index: Index, map: CityMap): Map<string, Category> {
  const out = new Map<string, Category>();
  for (const m of markers(index, map)) {
    const had = out.get(m.id);
    if (!had || CATEGORY_RANK[m.kind] > CATEGORY_RANK[had]) out.set(m.id, m.kind);
  }
  return out;
}
