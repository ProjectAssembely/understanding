import { describe, expect, it } from "vitest";
import { buildCityMap } from "./city";
import { cloudPath, curve, drawSteps, drawingFor, trailOf, trailSpot, W } from "./lesson";
import { buildIndex } from "./model";
import { buildTour } from "./tour";
import type { Analysis, GEdge, GNode } from "./types";

const ev = (line = 1) => ({ path: "a.py", line, snippet: "x", commit_sha: "s" });
const mod = (id: string): GNode => ({ id, kind: "module", name: id, path: `${id}.py`, line_start: 1, line_end: 9, parent: null, language: "python" });
const fn = (id: string, parent: string, doc?: string): GNode => ({ id, kind: "function", name: id.split(":")[1], path: `${parent}.py`, line_start: 1, line_end: 2, parent, language: "python", doc });
const call = (s: string, t: string, line = 1): GEdge => ({ source: s, target: t, kind: "calls", confidence: "exact", evidence: ev(line) });
const story = {
  repo: "d", commit_sha: "s",
  about: { description: "Turns notes into tidy reports." },
  nodes: [mod("app"), mod("work"), fn("app:main", "app"), fn("app:parse", "app", "Read the notes."), fn("work:run", "work", "Run it."), fn("work:save", "work", "Write the report.")],
  edges: [call("app:main", "app:parse", 2), call("app:main", "work:run", 3), call("work:run", "work:save")],
  effects: [{ node: "work:save", category: "fs", detail: "open", evidence: ev() }],
  entry_points: [{ node: "app:main", kind: "script", detail: "installed command 'd'" }],
  findings: [], unresolved: [], errors: [],
} as unknown as Analysis;
const index = buildIndex(story);
const map = buildCityMap(index, { edgeKinds: new Set(["calls"]), showExternal: false });
const stops = buildTour(index, map, "board");

describe("the board's story", () => {
  it("has the map tour's stops, without pointing at a map or a question box", () => {
    expect(stops.map((s) => s.role)).toEqual(buildTour(index, map).map((s) => s.role));
    for (const s of stops) expect(s.text).not.toMatch(/ask a question|on the map|the pin|small city/i);
  });
});

describe("drawingFor", () => {
  const trail = trailOf(stops);

  it("follows the trail: each step draws only the new road and the new place", () => {
    expect(trail[0]).toBe("app:main");
    const first = stops.findIndex((s) => s.role === "step");
    const d = drawingFor(index, map, stops, first);
    expect(d.dots.map((x) => [x.id, x.tone])).toEqual([["app:main", "past"], [trail[1], "now"]]);
    expect(d.links).toHaveLength(1);
    expect(d.links[0]).toMatchObject({ from: "app:main", to: trail[1], tone: "now", step: 0 });
    expect(drawSteps(d)).toBe(2);
  });

  it("keeps a place in the same spot from slide to slide", () => {
    const steps = stops.map((s, i) => [s, i] as const).filter(([s]) => s.role === "step" || s.role === "recap");
    const spots = steps.map(([, i]) => drawingFor(index, map, stops, i).dots.find((x) => x.id === "app:main"));
    for (const s of spots) expect([s?.x, s?.y]).toEqual([spots[0]?.x, spots[0]?.y]);
  });


  it("draws the outside world as a cloud the work reaches", () => {
    const out = [{ role: "outside" as const, chapter: "", title: "save", text: "", at: { kind: "node" as const, id: "work:save" } }];
    const d = drawingFor(index, map, out, 0);
    expect(d.dots.find((x) => x.shape === "cloud")).toMatchObject({ label: "files on disk", step: 2 });
    expect(d.links[0]).toMatchObject({ from: "work:save", to: "world", step: 1 });
  });

  it("draws the layout as one circle per part, every one of them new", () => {
    const d = drawingFor(index, map, stops, stops.findIndex((s) => s.role === "parts"));
    expect(d.dots.length).toBeGreaterThan(0);
    expect(d.dots.every((x) => x.tone === "now")).toBe(true);
    expect(d.dots.map((x) => x.step)).toEqual(d.dots.map((_, k) => k));
  });
});

describe("geometry", () => {
  it("spreads the trail across the board and keeps one place in the middle", () => {
    expect(trailSpot(0, 1).x).toBe(W / 2);
    expect(trailSpot(0, 5).x).toBeLessThan(trailSpot(4, 5).x);
    expect(trailSpot(4, 5).x).toBeLessThanOrEqual(W);
  });

  it("starts and ends a road at the circles' rims, not their centres", () => {
    const c = curve({ x: 0, y: 0, r: 10 }, { x: 100, y: 0, r: 10 });
    expect(c.d.startsWith("M 16 0")).toBe(true);
    expect(c.d.endsWith("82 0")).toBe(true);
    expect(c.head).toContain("L 82 0");
  });

  it("closes the cloud outline", () => {
    expect(cloudPath(0, 0, 50)).toMatch(/^M .* Z$/);
  });
});
