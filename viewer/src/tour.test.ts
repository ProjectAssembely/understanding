import { describe, expect, it } from "vitest";
import { buildIndex } from "./model";
import { runPath } from "./tour";
import type { Analysis, GEdge, GNode } from "./types";

const ev = { path: "a.py", line: 1, snippet: "x", commit_sha: "s" };
const fn = (id: string): GNode => ({ id, kind: "function", name: id, path: "a.py", line_start: 1, line_end: 2, parent: null, language: "python" });
const call = (s: string, t: string): GEdge => ({ source: s, target: t, kind: "calls", confidence: "exact", evidence: ev });
const analysis = {
  repo: "d", commit_sha: "s", nodes: ["main", "parse", "run", "step", "log", "ext:os"].map(fn),
  edges: [call("main", "log"), call("main", "run"), call("main", "parse"), call("run", "step"), call("run", "log"), call("step", "run"), call("run", "parse")],
  effects: [], findings: [], unresolved: [], errors: [],
} as unknown as Analysis;

describe("runPath", () => {
  it("follows the busiest calls first, depth first, never visiting a place twice", () => {
    const path = runPath(buildIndex(analysis), "main");
    expect(path[0]).toBe("main");
    expect(path[1]).toBe("run"); // run makes the most calls
    expect(new Set(path).size).toBe(path.length);
    expect(path).toEqual(expect.arrayContaining(["parse", "step", "log"]));
  });
});

describe("buildTour", () => {
  const mod = (id: string): GNode => ({ id, kind: "module", name: id, path: `${id}.py`, line_start: 1, line_end: 9, parent: null, language: "python" });
  const f2 = (id: string, parent: string): GNode => ({ ...fn(id), id, name: id.split(":")[1], parent, path: `${parent}.py` });
  const story = {
    repo: "d", commit_sha: "s",
    nodes: [mod("app"), mod("work"), f2("app:main", "app"), f2("app:parse", "app"), f2("work:run", "work"), f2("work:save", "work")],
    edges: [call("app:main", "app:parse"), call("app:main", "work:run"), call("work:run", "work:save")],
    effects: [{ node: "work:save", category: "file_write", detail: "open", evidence: ev }],
    entry_points: [{ node: "app:main", kind: "main_guard", detail: "" }],
    findings: [], unresolved: [], errors: [],
  } as unknown as Analysis;

  it("starts at the pin, follows the work, and ends at home", async () => {
    const { buildCityMap } = await import("./city");
    const index = buildIndex(story);
    const map = buildCityMap(index, { edgeKinds: new Set(["calls"]), showExternal: false });
    const { buildTour, startPlace } = await import("./tour");
    const pin = startPlace(index, map);
    const stops = buildTour(index, map);
    expect(stops[0].chapter).toBe("Start here");
    expect(stops[0].at).toEqual({ kind: "node", id: pin });
    expect(stops.some((s) => s.chapter === "Follow the work" && /hands the work to/.test(s.text))).toBe(true);
    expect(stops.at(-1)!.at).toBe("home");
  });
});
