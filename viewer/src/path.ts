// The learning path: a short "read these in order" list for the reader's level, built from the
// tour's stops (the start pin, the work as it runs, the hub, the main classes, the outside world).
import type { CityMap } from "./city";
import type { Level } from "./level";
import type { Index } from "./model";
import { overview } from "./overview";
import { buildTour } from "./tour";

export interface PathStep {
  id: string;
  why: string;
}

const PLAN: Record<Level, { follow: number; classes: number; outside: number; max: number }> = {
  simple: { follow: 2, classes: 0, outside: 0, max: 4 },
  familiar: { follow: 4, classes: 1, outside: 1, max: 7 },
  expert: { follow: 8, classes: 2, outside: 3, max: 12 },
};

export function learningPath(index: Index, map: CityMap, level: Level): PathStep[] {
  const plan = PLAN[level];
  const stops = buildTour(index, map);
  const ov = overview(index, map);
  const steps: PathStep[] = [];
  const add = (id: string, why: string) => {
    if (!steps.some((s) => s.id === id)) steps.push({ id, why });
  };
  const nodeOf = (at: (typeof stops)[number]["at"]) => (at !== "home" && at?.kind === "node" ? at.id : null);

  const first = stops.find((s) => s.chapter === "Start here");
  const firstId = first && nodeOf(first.at);
  if (firstId) add(firstId, ov.start.some((s) => s.id === firstId && s.why.startsWith("Where it starts")) ? "Where it starts running." : "What the rest of the code leans on most.");
  for (const s of stops.filter((x) => x.chapter === "Follow the work").slice(0, plan.follow)) {
    const id = nodeOf(s.at);
    if (id) add(id, "The next step as it runs.");
  }
  const hub = ov.start.find((s) => s.why.startsWith("The hub"));
  if (hub && (map.cityById.has(hub.id) || map.buildingOf.has(hub.id))) add(hub.id, "The hub: the module the rest calls most.");
  for (const c of ov.start.filter((s) => s.why.startsWith("A main kind")).slice(0, plan.classes)) add(c.id, "A main kind of thing it handles.");
  for (const s of stops.filter((x) => x.chapter === "The outside world").slice(0, plan.outside)) {
    const id = nodeOf(s.at);
    if (id) add(id, "Where it reaches outside itself.");
  }
  return steps.slice(0, plan.max);
}
