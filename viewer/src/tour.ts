// A guided tour: a walk through the repo in reading order. First what it is, then each main
// part, then how it runs, following the calls from where it starts. Built from the analysis.
import type { CityMap } from "./city";
import type { Selection } from "./CityScene";
import { describeDistrict, describeNode } from "./describe";
import type { Index } from "./model";
import { overview } from "./overview";

export interface Stop {
  /** The part of the story this stop belongs to. */
  chapter: string;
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

/** Where the story starts, shown as a pin on the map: the first way in that is on the map,
 *  else the hub, else the busiest module. */
export function startPlace(index: Index, map: CityMap): string | null {
  const onMap = (id: string) => map.buildingOf.has(id) || map.cityById.has(id);
  const ov = overview(index, map);
  const entry = ov.start.find((s) => s.why.startsWith("Where it starts") && onMap(s.id));
  if (entry) return entry.id;
  const hub = ov.start.find((s) => onMap(s.id));
  if (hub) return hub.id;
  const city = map.cities.filter((c) => !c.external).sort((a, b) => b.buildings.length - a.buildings.length)[0];
  return city?.id ?? null;
}

const short = (index: Index, id: string) => index.byId.get(id)?.name ?? id;
const moduleOf = (index: Index, map: CityMap, id: string) => {
  const c = map.cityById.has(id) ? id : map.cityOf.get(id);
  return c ? short(index, c) : null;
};
const lead = (index: Index, id: string) => index.analysis.explanations?.[id]?.summary;

/** The tour as a story: start at the pin, follow the work as it runs, step back to see the
 *  neighbourhoods it passed through, then where it reaches the outside world, then home. */
export function buildTour(index: Index, map: CityMap): Stop[] {
  const ov = overview(index, map);
  const repo = index.analysis.repo;
  const onMap = (id: string) => map.buildingOf.has(id) || map.cityById.has(id);
  const stops: Stop[] = [];
  const seen = new Set<string>();
  const start = startPlace(index, map);
  const purpose = ov.purpose[0];

  // 1. the pin
  if (start) {
    const where = moduleOf(index, map, start);
    const isEntry = ov.start.some((s) => s.id === start && s.why.startsWith("Where it starts"));
    stops.push({
      chapter: "Start here",
      title: short(index, start),
      text:
        `${purpose ? `${purpose} ` : ""}Your trip through ${repo} starts at the pin: ${short(index, start)}${where && where !== short(index, start) ? `, in ${where}` : ""}. ` +
        (isEntry
          ? "This is the first thing that runs when someone uses it, so everything else on the map is reached from here. "
          : "Nothing here says where the code starts running, so the trip starts at the place the rest of the code leans on most. ") +
        (lead(index, start) ?? describeNode(index, map, start)),
      at: { kind: "node", id: start },
    });
    seen.add(start);
  } else {
    stops.push({ chapter: "Start here", title: repo, text: purpose ?? `A walk through ${repo}.`, at: "home" });
  }

  // 2. follow the work
  if (start) {
    const path = runPath(index, start).filter(onMap);
    let prev = start;
    for (const id of path.slice(1)) {
      const here = moduleOf(index, map, id);
      const moved = here && here !== moduleOf(index, map, prev) ? `, over in ${here}` : "";
      const caller = (index.in.get(id) ?? []).some((e) => e.source === prev) ? prev : null;
      const how = caller ? `${short(index, caller)} hands the work to ${short(index, id)}${moved}.` : `Next stop: ${short(index, id)}${moved}.`;
      stops.push({
        chapter: "Follow the work",
        title: short(index, id),
        text: `${how} ${lead(index, id) ?? describeNode(index, map, id)}`,
        at: { kind: "node", id },
      });
      seen.add(id);
      prev = id;
    }
  }

  // 3. the neighbourhoods
  const visited = new Set([...seen].map((id) => map.cityById.get(map.cityById.has(id) ? id : map.cityOf.get(id) ?? "")?.district));
  for (const p of ov.parts.slice(0, MAX_PARTS)) {
    if (!map.districts.some((d) => d.id === p.id)) continue;
    const been = visited.has(p.id);
    stops.push({
      chapter: "The neighbourhoods",
      title: p.name,
      text: `${been ? "You passed through here on the way. " : "The trip didn't come this way yet. "}${describeDistrict(index, map, p.id)}`,
      at: { kind: "district", id: p.id },
    });
  }

  // 4. where it reaches the outside world: files, network, other programs
  const touches = new Map<string, string>();
  for (const e of index.analysis.effects ?? []) {
    if (touches.size >= 3) break;
    if (!onMap(e.node) || seen.has(e.node) || [...touches.values()].includes(e.category)) continue;
    touches.set(e.node, e.category);
  }
  for (const [id, cat] of touches) {
    stops.push({
      chapter: "The outside world",
      title: short(index, id),
      text: `Here the code reaches outside itself (${cat.replace(/_/g, " ")}). ${lead(index, id) ?? describeNode(index, map, id)}`,
      at: { kind: "node", id },
    });
    seen.add(id);
  }

  // 5. the hub, if the trip missed it
  const hub = ov.start.find((s) => s.why.startsWith("The hub"));
  if (hub && onMap(hub.id) && !seen.has(hub.id)) {
    stops.push({ chapter: "The hub", title: short(index, hub.id), text: `${hub.why} ${describeNode(index, map, hub.id)}`, at: { kind: "node", id: hub.id } });
  }

  // 6. home
  const steps = stops.filter((s) => s.chapter === "Follow the work").length;
  stops.push({
    chapter: "Home",
    title: repo,
    text:
      `That's the trip. You started at ${start ? short(index, start) : "the top"}` +
      (steps ? `, followed the work through ${steps} more place${steps === 1 ? "" : "s"}` : "") +
      `, and saw the main parts from above. Pick any building to dig in, or ask a question below.`,
    at: "home",
  });
  return stops;
}
