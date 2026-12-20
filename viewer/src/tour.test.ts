import { describe, expect, it } from "vitest";
import { buildCityMap } from "./city";
import { buildIndex } from "./model";
import { buildTour, cleanDoc, guessFor, guessReply, runPath, startOf } from "./tour";
import type { Analysis, GEdge, GNode } from "./types";

const ev = (line = 1) => ({ path: "a.py", line, snippet: "x", commit_sha: "s" });
const fn = (id: string): GNode => ({ id, kind: "function", name: id, path: "a.py", line_start: 1, line_end: 2, parent: null, language: "python" });
const call = (s: string, t: string, line = 1): GEdge => ({ source: s, target: t, kind: "calls", confidence: "exact", evidence: ev(line) });
const analysis = {
  repo: "d", commit_sha: "s", nodes: ["main", "parse", "run", "step", "log", "ext:os"].map(fn),
  edges: [call("main", "log"), call("main", "run"), call("main", "parse"), call("run", "step"), call("run", "log"), call("step", "run"), call("run", "parse")],
  effects: [], findings: [], unresolved: [], errors: [],
} as unknown as Analysis;

describe("runPath", () => {
  it("follows the call that leads to the most code, as one line, never visiting a place twice", () => {
    const path = runPath(buildIndex(analysis), "main");
    expect(path.slice(0, 2)).toEqual(["main", "run"]); // run reaches the most
    expect(new Set(path).size).toBe(path.length);
  });
});

describe("cleanDoc", () => {
  it("drops reST underlines, a restated name and Sphinx roles", () => {
    expect(cleanDoc("requests.cookies\n~~~~~~~~~~~~~~~~\n\nCookie helpers.", "cookies")).toBe("Cookie helpers.");
    expect(cleanDoc("Constructs a :class:`Request <Request>`. More.")).toBe("Constructs a `Request`.");
    expect(cleanDoc("Understanding: turn a repo into a map", "understanding")).toBe("Turn a repo into a map.");
  });
});

describe("buildTour", () => {
  const mod = (id: string, path = `${id}.py`): GNode => ({ id, kind: "module", name: id, path, line_start: 1, line_end: 9, parent: null, language: "python" });
  const f2 = (id: string, parent: string, doc?: string): GNode => ({ ...fn(id), id, name: id.split(":")[1], parent, path: `${parent}.py`, doc });
  const story = {
    repo: "d", commit_sha: "s",
    about: { description: "Turns notes into tidy reports." },
    nodes: [mod("app"), mod("work"), f2("app:main", "app"), f2("app:parse", "app", "Read the notes."), f2("work:run", "work", "Read the notes."), f2("work:save", "work", "Write the report.")],
    edges: [call("app:main", "app:parse", 2), call("app:main", "work:run", 3), call("work:run", "work:save")],
    effects: [{ node: "work:save", category: "fs", detail: "open", evidence: ev() }],
    entry_points: [{ node: "app:main", kind: "script", detail: "installed command 'd'" }],
    findings: [], unresolved: [], errors: [],
  } as unknown as Analysis;
  const index = buildIndex(story);
  const map = buildCityMap(index, { edgeKinds: new Set(["calls"]), showExternal: false });
  const stops = buildTour(index, map);

  it("tells the story in order: what it is, the layout, the start, the work, the recap", () => {
    const roles = stops.map((s) => s.role);
    expect(roles[0]).toBe("intro");
    expect(stops[0].at).toBe("home");
    expect(stops[0].text).toContain("Turns notes into tidy reports.");
    expect(roles.indexOf("parts")).toBeLessThan(roles.indexOf("start"));
    expect(roles.indexOf("start")).toBeLessThan(roles.indexOf("step"));
    expect(roles.at(-1)).toBe("recap");
    expect(stops.at(-1)!.at).toBe("home");
  });

  it("starts at the declared way in and links each step to the one before", () => {
    expect(startOf(index, map)).toMatchObject({ id: "app:main", how: "entry" });
    const start = stops.find((s) => s.role === "start")!;
    expect(start.at).toEqual({ kind: "node", id: "app:main" });
    const steps = stops.filter((s) => s.role === "step");
    expect(steps.map((s) => s.title)).toEqual(["run", "save"]);
    expect(steps[0].text).toMatch(/`main`.*`run`/);
    expect(steps[1].text).toMatch(/`run`.*`save`/);
    expect(steps[1].text).toContain("reads or writes files");
  });

  it("never says the same description twice", () => {
    const all = stops.map((s) => s.text).join("\n");
    expect(all.split("Read the notes.").length - 1).toBeLessThanOrEqual(1);
  });
});

describe("guessing where the work goes next", () => {
  const index = buildIndex(analysis);
  it("offers the real next place among places the current one calls, in a fixed order", () => {
    const g = guessFor(index, "main", "run", new Set(["main"]))!;
    expect(g.options).toContain("run");
    expect(g.options.length).toBe(3);
    expect(g.options.every((o) => ["run", "parse", "log"].includes(o))).toBe(true);
    expect(guessFor(index, "main", "run", new Set(["main"]))!.options).toEqual(g.options);
  });
  it("says why, and whether a wrong pick is a side trip or not called at all", () => {
    const g = guessFor(index, "main", "run", new Set(["main"]))!;
    expect(guessReply(index, g, "run").right).toBe(true);
    expect(guessReply(index, g, "log").text).toContain("side trip");
    expect(guessReply(index, g, "step").text).toContain("doesn't call");
    expect(guessReply(index, g, null).text).toMatch(/^It's `run`/);
  });
  it("asks nothing when there is nothing to choose between", () => {
    const lone = { ...analysis, nodes: ["a", "b"].map(fn).map((n) => ({ ...n, parent: "m" })), edges: [call("a", "b")] } as unknown as Analysis;
    expect(guessFor(buildIndex(lone), "a", "b", new Set(["a"]))).toBeUndefined();
  });
});
