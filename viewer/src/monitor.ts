// The sky monitor's trace on the board: each call lights the place it ran in, and a call that
// runs flagged code turns its whole chain red, back through every caller to where the run began.
import type { CityMap } from "./city";
import type { Category } from "./findings";
import type { LiveCall } from "./live";

export interface LiveTrace {
  /** The places calls ran in, in order (repeats kept), for the moving light. */
  hits: string[];
  /** Places on a chain that reached flagged code: lit red until the next run. */
  red: Set<string>;
  /** The flagged calls, newest last: what tripped, and the chain back to the start. */
  alarms: { call: number; place: string; kind: Category; chain: string[] }[];
}

/** The map place a node runs in: its building, or its city for module-level code. */
export function placeOf(map: CityMap, node: string | null): string | null {
  if (!node) return null;
  return map.buildingOf.get(node) ?? (map.cityById.has(node) ? node : null);
}

/** Fold newly arrived calls into the trace. `all` is every call so far (indexed by `c`),
 *  `fresh` the ones that just arrived, `flagged` the worst finding on each place. */
export function addCalls(trace: LiveTrace, all: LiveCall[], fresh: LiveCall[], map: CityMap, flagged: Map<string, Category>): LiveTrace {
  const out: LiveTrace = { hits: trace.hits.slice(), red: new Set(trace.red), alarms: trace.alarms.slice() };
  for (const c of fresh) {
    const place = placeOf(map, c.node);
    if (!place) continue;
    out.hits.push(place);
    const kind = flagged.get(place) ?? (c.node ? flagged.get(c.node) : undefined);
    if (!kind) continue;
    // walk back up the callers to where the run began
    const chain: string[] = [];
    let p: number | null = c.c;
    const seen = new Set<number>();
    while (p != null && !seen.has(p)) {
      seen.add(p);
      const at: LiveCall | undefined = all[p];
      if (!at) break;
      const pl = placeOf(map, at.node);
      if (pl && chain[chain.length - 1] !== pl) chain.push(pl);
      p = at.parent;
    }
    chain.forEach((x) => out.red.add(x));
    out.alarms.push({ call: c.c, place, kind, chain });
  }
  return out;
}

export const emptyTrace = (): LiveTrace => ({ hits: [], red: new Set(), alarms: [] });
