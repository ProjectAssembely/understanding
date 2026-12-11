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
