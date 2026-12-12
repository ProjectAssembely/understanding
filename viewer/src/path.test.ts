import { describe, expect, it } from "vitest";
import { buildCityMap } from "./city";
import { buildIndex } from "./model";
import { learningPath } from "./path";
import type { Analysis, GEdge, GNode } from "./types";

const ev = { path: "a.py", line: 1, snippet: "x", commit_sha: "s" };
const n = (id: string, kind: GNode["kind"], parent: string | null, path: string | null = null): GNode => ({
  id, kind, name: id.split(/[:.]/).pop()!, path, line_start: 1, line_end: 2, parent, language: "python",
});
const call = (source: string, target: string): GEdge => ({ source, target, kind: "calls", confidence: "exact", evidence: ev });
const fns = ["a", "b", "c", "d", "e", "f"];
const analysis = {
  repo: "demo", commit_sha: "s", about: {},
  nodes: [
    n("repo", "repo", null), n("app", "package", "repo"),
    n("app.cli", "module", "app", "app/cli.py"), n("app.core", "module", "app", "app/core.py"),
    n("app.cli:main", "function", "app.cli", "app/cli.py"),
    ...fns.map((f) => n(`app.core:${f}`, "function", "app.core", "app/core.py")),
  ],
  edges: [call("app.cli:main", "app.core:a"), ...fns.slice(1).map((f, i) => call(`app.core:${fns[i]}`, `app.core:${f}`))],
  entry_points: [{ node: "app.cli:main", kind: "cli", detail: "argparse", evidence: ev }],
  effects: [], findings: [], unresolved: [], errors: [],
} as unknown as Analysis;

describe("learningPath", () => {
  const index = buildIndex(analysis);
  const map = buildCityMap(index, { edgeKinds: new Set(["calls", "imports"]), showExternal: false });
  it("starts where the program starts and follows the run", () => {
    const p = learningPath(index, map, "familiar");
    expect(p[0]).toEqual({ id: "app.cli:main", why: "Where it starts running." });
    expect(p.slice(1, 3).map((s) => s.id)).toEqual(["app.core:a", "app.core:b"]);
  });
  it("is shorter for beginners and longer for experts", () => {
    const len = (l: "simple" | "familiar" | "expert") => learningPath(index, map, l).length;
    expect(len("simple")).toBeLessThanOrEqual(4);
    expect(len("simple")).toBeLessThan(len("familiar"));
    expect(len("familiar")).toBeLessThanOrEqual(len("expert"));
  });
});
