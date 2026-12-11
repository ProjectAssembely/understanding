import { describe, expect, it } from "vitest";
import { neighbours } from "./MiniMap";
import { buildIndex } from "./model";
import type { Analysis, GEdge, GNode } from "./types";

const ev = { path: "a.py", line: 1, snippet: "x", commit_sha: "s" };
const node = (id: string, kind: GNode["kind"] = "function"): GNode => ({
  id, kind, name: id, path: null, line_start: null, line_end: null, parent: null, language: "python",
});
const call = (source: string, target: string): GEdge => ({ source, target, kind: "calls", confidence: "exact", evidence: ev });

const ids = ["f", "a", "b", "c", "d", "e", "g", "h", "x"];
const analysis = {
  repo: "demo", commit_sha: "s", nodes: ids.map((i) => node(i)),
  edges: [...["a", "b", "c", "d", "e", "g", "h"].map((s) => call(s, "f")), call("a", "f"), call("f", "x"), call("f", "f")],
  effects: [], findings: [], unresolved: [], errors: [],
} as unknown as Analysis;

describe("neighbours", () => {
  it("lists distinct callers and callees, five at most, and counts the rest", () => {
    const nb = neighbours(buildIndex(analysis), "f");
    expect(nb.callers).toEqual(["a", "b", "c", "d", "e"]);
    expect(nb.moreCallers).toBe(2);
    expect(nb.callees).toEqual(["x"]); // calling itself is not a neighbour
  });
});
