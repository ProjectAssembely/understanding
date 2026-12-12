import { describe, expect, it } from "vitest";
import type { CityMap } from "./city";
import type { Category } from "./findings";
import type { LiveCall } from "./live";
import { addCalls, emptyTrace } from "./monitor";

const map = {
  buildingOf: new Map([
    ["m:main", "b-main"],
    ["m:handle", "b-handle"],
    ["m:unlock", "b-unlock"],
    ["m:reply", "b-reply"],
  ]),
  cityById: new Map(),
} as unknown as CityMap;
const call = (c: number, node: string, parent: number | null): LiveCall => ({ c, node, parent, name: node, file: "m.py", t: c });

describe("the sky monitor's trace", () => {
  it("lights each place in order, and turns a chain into flagged code red back to the start", () => {
    const flagged = new Map<string, Category>([["b-unlock", "malicious"]]);
    const all = [call(0, "m:main", null), call(1, "m:handle", 0), call(2, "m:reply", 1)];
    let t = addCalls(emptyTrace(), all, all, map, flagged);
    expect(t.hits).toEqual(["b-main", "b-handle", "b-reply"]);
    expect(t.red.size).toBe(0);
    const more = [call(3, "m:handle", 0), call(4, "m:unlock", 3)];
    all.push(...more);
    t = addCalls(t, all, more, map, flagged);
    expect([...t.red].sort()).toEqual(["b-handle", "b-main", "b-unlock"]);
    expect(t.alarms[0]).toMatchObject({ place: "b-unlock", kind: "malicious", chain: ["b-unlock", "b-handle", "b-main"] });
    expect(t.red.has("b-reply")).toBe(false); // the harmless path stays unlit
  });
});
