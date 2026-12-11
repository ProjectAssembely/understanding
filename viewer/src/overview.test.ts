import { describe, expect, it } from "vitest";
import { buildCityMap } from "./city";
import { buildIndex } from "./model";
import { overview } from "./overview";
import type { Analysis, GEdge, GNode } from "./types";

const ev = { path: "a.py", line: 1, snippet: "x", commit_sha: "s" };
const n = (id: string, kind: GNode["kind"], parent: string | null, path: string | null = null): GNode => ({
  id, kind, name: id.split(/[:.]/).pop()!, path, line_start: 1, line_end: 2, parent, language: "python",
});
const call = (source: string, target: string): GEdge => ({ source, target, kind: "calls", confidence: "exact", evidence: ev });
const analysis = {
  repo: "demo", commit_sha: "s",
  about: { description: "Charts from CSV.", readme: "Demo turns CSV files into charts." },
  nodes: [
    n("repo", "repo", null), n("app", "package", "repo"),
    n("app.cli", "module", "app", "app/cli.py"), n("app.core", "module", "app", "app/core.py"),
    n("app.cli:main", "function", "app.cli", "app/cli.py"), n("app.core:load", "function", "app.core", "app/core.py"),
    n("app.core:Table", "class", "app.core", "app/core.py"),
  ],
  edges: [call("app.cli:main", "app.core:load"), call("app.cli:main", "app.core:Table")],
  entry_points: [{ node: "app.cli:main", kind: "cli", detail: "command-line parser (argparse)", evidence: ev }],
  effects: [], findings: [], unresolved: [], errors: [],
} as unknown as Analysis;

describe("overview", () => {
  it("says what it is, then where to start: the entry point, the hub, the main class", () => {
    const index = buildIndex(analysis);
    const ov = overview(index, buildCityMap(index, { edgeKinds: new Set(["calls", "imports"]), showExternal: false }));
    expect(ov.purpose).toEqual(["Charts from CSV.", "Demo turns CSV files into charts."]);
    expect(ov.start.map((s) => s.id)).toEqual(["app.cli:main", "app.core", "app.core:Table"]);
  });
});
