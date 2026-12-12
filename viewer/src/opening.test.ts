import { describe, expect, it } from "vitest";
import { buildCityMap } from "./city";
import { buildIndex } from "./model";
import { openingLines } from "./opening";
import type { Analysis, GEdge, GNode } from "./types";

const ev = { path: "a.py", line: 1, snippet: "x", commit_sha: "s" };
const n = (id: string, kind: GNode["kind"], parent: string | null, path: string | null = null): GNode => ({
  id, kind, name: id.split(/[:.]/).pop()!, path, line_start: 1, line_end: 2, parent, language: "python",
});
const call = (source: string, target: string): GEdge => ({ source, target, kind: "calls", confidence: "exact", evidence: ev });
const analysis = (about: object) =>
  ({
    repo: "demo", commit_sha: "s", about,
    nodes: [
      n("repo", "repo", null), n("app", "package", "repo"),
      n("app.cli", "module", "app", "app/cli.py"), n("app.core", "module", "app", "app/core.py"),
      n("app.cli:main", "function", "app.cli", "app/cli.py"), n("app.core:load", "function", "app.core", "app/core.py"),
    ],
    edges: [call("app.cli:main", "app.core:load")],
    entry_points: [{ node: "app.cli:main", kind: "cli", detail: "command-line parser (argparse)", evidence: ev }],
    effects: [], findings: [], unresolved: [], errors: [],
  }) as unknown as Analysis;

const lines = (about: object) => {
  const index = buildIndex(analysis(about));
  return openingLines(index, buildCityMap(index, { edgeKinds: new Set(["calls", "imports"]), showExternal: false }), "app.cli:main");
};

describe("openingLines", () => {
  it("gives what it does, where the code lives and where to start, in three sentences", () => {
    const l = lines({ description: "Charts from CSV. It also does maps." });
    expect(l).toHaveLength(3);
    expect(l[0]).toBe("demo: Charts from CSV.");
    expect(l[1]).toMatch(/^Most of the code lives in app/);
    expect(l[2]).toBe("Start at main, marked by the pin on the map: it is where the program starts.");
  });
  it("counts files and functions when the repo has no description", () => {
    expect(lines({})[0]).toBe("demo is 2 files and 2 functions.");
  });
});
