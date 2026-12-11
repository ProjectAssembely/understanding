// Plain-text explanations for each layer of the map, from what the analyzer knows for sure:
// the code's own docstrings and the call graph. Higher layers say less about details and more
// about shape; lower layers quote the code's own words. No guessing, no model.

import type { CityMap } from "./city";
import type { Index } from "./model";
import type { GEdge } from "./types";

const plural = (n: number, w: string, many = `${w}s`) => `${n} ${n === 1 ? w : many}`;
const list = (xs: string[]) =>
  xs.length <= 1 ? (xs[0] ?? "") : `${xs.slice(0, -1).join(", ")} and ${xs[xs.length - 1]}`;

/** The top few keys of a tally, biggest first. */
function top(m: Map<string, number>, k = 3): string[] {
  return [...m].sort((a, b) => b[1] - a[1]).slice(0, k).map(([x]) => x);
}

function tally<T>(xs: T[], key: (x: T) => string | undefined): Map<string, number> {
  const m = new Map<string, number>();
  for (const x of xs) {
    const k = key(x);
    if (k) m.set(k, (m.get(k) ?? 0) + 1);
  }
  return m;
}

/** Every node inside `id` (itself included). */
function inside(index: Index, id: string): Set<string> {
  const out = new Set([id]);
  const walk = (n: string) => (index.children.get(n) ?? []).forEach((k) => (out.add(k), walk(k)));
  walk(id);
  return out;
}

function callsAcross(index: Index, own: Set<string>) {
  const out: GEdge[] = [];
  const inn: GEdge[] = [];
  for (const e of index.analysis.edges) {
    if (e.kind !== "calls") continue;
    const a = own.has(e.source);
    const b = own.has(e.target);
    if (a && !b) out.push(e);
    if (b && !a) inn.push(e);
  }
  return { out, inn };
}

/** A module's short name on the map, or an outside library's name. */
function placeName(map: CityMap, id: string): string {
  return map.cityById.get(id)?.label ?? (id.startsWith("ext:") ? `${id.slice(4)} (library)` : id);
}

export function describeSystem(index: Index, map: CityMap): string {
  const districts = map.districts;
  const inCount = new Map<string, number>();
  const outCount = new Map<string, number>();
  for (const r of map.roads) {
    const a = map.cityById.get(r.source)?.district;
    const b = map.cityById.get(r.target)?.district;
    if (!a || !b || a === b || b === "outside") continue;
    inCount.set(b, (inCount.get(b) ?? 0) + r.edges.length);
    outCount.set(a, (outCount.get(a) ?? 0) + r.edges.length);
  }
  const parts = districts.map((d) => `${d.name} (${plural(map.cities.filter((c) => c.district === d.id).length, "module")})`);
  let s = `${index.analysis.repo} is split into ${plural(districts.length, "part")}: ${list(parts)}.`;
  const core = top(inCount, 1)[0];
  if (core) s += ` The core is ${core}: the other parts call into it more than anything else.`;
  const users = top(outCount, 2).filter((x) => x !== core);
  if (users.length) s += ` ${list(users)} mostly use${users.length === 1 ? "s" : ""} the rest rather than being used.`;
  const ext = index.analysis.nodes.filter((n) => n.kind === "external" && !n.parent).length;
  if (ext) s += ` It relies on ${plural(ext, "outside library", "outside libraries")}.`;
  return s;
}

export function describeDistrict(index: Index, map: CityMap, id: string): string {
  const cities = map.cities.filter((c) => c.district === id);
  const own = new Set<string>();
  for (const c of cities) inside(index, c.id).forEach((x) => own.add(x));
  const { out, inn } = callsAcross(index, own);
  const districtOf = (n: string) => map.cityById.get(map.cityOf.get(n) ?? "")?.district;
  const pkgDoc = index.byId.get(id)?.doc;
  let s = pkgDoc ? `“${pkgDoc}” ` : "";
  const busiest = [...cities].sort((a, b) => b.buildings.length - a.buildings.length).slice(0, 3).map((c) => c.label);
  s += `${plural(cities.length, "module")}; the largest are ${list(busiest)}.`;
  const to = top(tally(out, (e) => districtOf(e.target)));
  const from = top(tally(inn, (e) => districtOf(e.source)));
  if (to.length) s += ` It calls into ${list(to)}.`;
  if (from.length) s += ` It is used by ${list(from)}.`;
  if (!to.length && !from.length) s += " It neither calls nor is called by the other parts.";
  return s;
}

export function describeNode(index: Index, map: CityMap, id: string): string {
  const node = index.byId.get(id);
  if (!node) return "";
  const own = inside(index, id);
  const { out, inn } = callsAcross(index, own);
  const name = (n: string) => index.byId.get(n)?.name ?? n;
  const cityName = (n: string) => map.cityById.get(map.cityOf.get(n) ?? "")?.label ?? n;
  let s = node.doc ? `“${node.doc}” ` : "";
  if (node.kind === "module" || node.kind === "package") {
    const kids = index.children.get(id) ?? [];
    const fns = kids.filter((k) => index.byId.get(k)?.kind === "function").length;
    const cls = kids.filter((k) => index.byId.get(k)?.kind === "class").length;
    s += `Defines ${plural(fns, "function")} and ${plural(cls, "class", "classes")}.`;
    const popular = top(tally(inn, (e) => e.target));
    if (popular.length) s += ` Most used from outside: ${list(popular.map(name))}.`;
    const to = top(tally(out, (e) => map.cityOf.get(e.target)));
    if (to.length) s += ` It mostly calls ${list(to.map((c) => placeName(map, c)))}.`;
  } else if (node.kind === "class") {
    const methods = (index.children.get(id) ?? []).filter((k) => index.byId.get(k)?.kind === "function");
    s += `A class with ${plural(methods.length, "method")}.`;
    const popular = top(tally(inn, (e) => e.target));
    if (popular.length) s += ` Its most used methods are ${list(popular.map(name))}.`;
    const users = top(tally(inn, (e) => map.cityOf.get(e.source)));
    if (users.length) s += ` Used from ${list(users.map((c) => placeName(map, c)))}.`;
  } else {
    const parent = node.parent ? index.byId.get(node.parent) : undefined;
    s += parent?.kind === "class" ? `A method of ${parent.name}.` : `A function in ${cityName(id)}.`;
    const calls = [...new Set(out.map((e) => name(e.target)))];
    if (calls.length) s += ` It calls ${list(calls.slice(0, 4))}${calls.length > 4 ? ` and ${calls.length - 4} more` : ""}.`;
    const callers = new Set(inn.map((e) => e.source)).size;
    const where = new Set(inn.map((e) => cityName(e.source)));
    if (callers) s += ` It is called by ${plural(callers, "function")} in ${list([...where].slice(0, 3))}${where.size > 3 ? ` and ${where.size - 3} more` : ""}.`;
    else s += " Nothing in the repo calls it directly (an entry point, a test, or called by name).";
    const unnamed = index.unresolvedBy.get(id)?.length ?? 0;
    if (unnamed) s += ` ${plural(unnamed, "call")} inside it could not be named.`;
  }
  return s;
}

/**
 * Everything that uses `id`, directly or through other functions, nearest first. Each caller
 * comes with how many steps away it is.
 */
export function usersOf(index: Index, id: string, transitive: boolean): Map<string, number> {
  const own = inside(index, id);
  const depth = new Map<string, number>();
  let frontier = [...own];
  for (let d = 1; frontier.length && (transitive || d === 1) && d < 50; d++) {
    const next: string[] = [];
    for (const t of frontier) {
      for (const e of index.in.get(t) ?? []) {
        if (e.kind !== "calls" || own.has(e.source) || depth.has(e.source)) continue;
        depth.set(e.source, d);
        next.push(e.source);
      }
    }
    frontier = next;
  }
  return depth;
}

const STOP = new Set([
  "test", "tests", "get", "set", "is", "the", "a", "an", "on", "with", "to", "of", "and", "or", "for",
  "in", "by", "no", "not", "does", "do", "should", "can", "be", "are", "when", "it", "init", "self",
]);

/** Words of an identifier: "test_HTTP_302_ALLOW_REDIRECT_GET" -> ["http", "302", "allow", "redirect"]. */
export function words(name: string): string[] {
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length > 1 && !STOP.has(w) && !/^\d+$/.test(w));
}

/**
 * Group members of a class or module by topic: each member goes under the word of its name
 * that the most members share (cookie, redirect, proxy...). Small sets are not split.
 */
export function topicGroups(items: { id: string; name: string }[]): [string, string[]][] {
  if (items.length <= 12) return [["", items.map((i) => i.id)]];
  const freq = new Map<string, number>();
  const ws = new Map(items.map((i) => [i.id, [...new Set(words(i.name))]]));
  for (const list of ws.values()) for (const w of list) freq.set(w, (freq.get(w) ?? 0) + 1);
  const groups = new Map<string, string[]>();
  for (const i of items) {
    const best = ws
      .get(i.id)!
      .filter((w) => freq.get(w)! >= 3 && freq.get(w)! < items.length * 0.8)
      .sort((a, b) => freq.get(b)! - freq.get(a)! || (a < b ? -1 : 1))[0];
    const k = best ?? "other";
    groups.set(k, [...(groups.get(k) ?? []), i.id]);
  }
  if (groups.size === 1) return [["", items.map((i) => i.id)]];
  return [...groups].sort((a, b) => (a[0] === "other" ? 1 : b[0] === "other" ? -1 : b[1].length - a[1].length));
}
