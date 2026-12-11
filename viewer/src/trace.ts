// Watch a call: a recorded run (from `understanding record`) laid onto the map.
import type { CityMap } from "./city";
import type { Trace } from "./types";

export interface TraceStep {
  /** Index of the call in the recording. */
  call: number;
  /** The building (or city, for module-level code) where the call ran. */
  place: string;
  /** Where it was called from: the nearest caller that is on the map. */
  from: string | null;
}

export interface TraceView {
  steps: TraceStep[];
  /** Each place's own time (not counting the calls it made), as a share of the busiest place. */
  heat: Map<string, number>;
  /** Own time in microseconds, by place. */
  own: Map<string, number>;
  /** How many times each place ran. */
  runs: Map<string, number>;
  /** Places where an error passed through. */
  errors: Set<string>;
  /** Places still running when the program stopped: where it hung or was stopped. */
  open: Set<string>;
}

/** Each call's own time: its duration minus the time spent in the calls it made. */
export function ownTimes(trace: Trace): number[] {
  const child = trace.calls.map(() => 0);
  trace.calls.forEach((c) => {
    if (c.parent != null && c.parent < child.length) child[c.parent] += c.dt ?? 0;
  });
  return trace.calls.map((c, i) => Math.max(0, (c.dt ?? 0) - child[i]));
}

/** The map place a node runs in: its building, or its city for module-level code. */
function placeOf(map: CityMap, node: string | null): string | null {
  if (!node) return null;
  return map.buildingOf.get(node) ?? (map.cityById.has(node) ? node : null);
}

export function traceView(trace: Trace | undefined, map: CityMap): TraceView | null {
  if (!trace || !trace.calls.length) return null;
  const places = trace.calls.map((c) => placeOf(map, c.node));
  const own = ownTimes(trace);
  const view: TraceView = { steps: [], heat: new Map(), own: new Map(), runs: new Map(), errors: new Set(), open: new Set() };
  trace.calls.forEach((c, i) => {
    const place = places[i];
    if (!place) return;
    let p = c.parent;
    while (p != null && !places[p]) p = trace.calls[p]?.parent ?? null;
    view.steps.push({ call: i, place, from: p != null ? places[p] : null });
    view.own.set(place, (view.own.get(place) ?? 0) + own[i]);
    view.runs.set(place, (view.runs.get(place) ?? 0) + 1);
    if (c.error) view.errors.add(place);
    if (c.open) view.open.add(place);
  });
  const top = Math.max(1, ...view.own.values());
  for (const [place, us] of view.own) view.heat.set(place, us / top);
  return view;
}

/** A duration for people: 850 µs, 12 ms, 1.4 s. */
export function fmtTime(us: number): string {
  if (us < 1000) return `${Math.round(us)} µs`;
  if (us < 1e6) return `${us < 1e4 ? (us / 1000).toFixed(1) : Math.round(us / 1000)} ms`;
  return `${(us / 1e6).toFixed(us < 1e7 ? 2 : 1)} s`;
}

/** How long playback lingers on a call: longer calls stay a little longer, never for ages. */
export function dwell(us: number, speed = 1): number {
  return (260 + Math.min(1200, 140 * Math.log10(1 + us / 100))) / speed;
}
