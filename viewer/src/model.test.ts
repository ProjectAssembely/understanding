import { describe, expect, it } from "vitest";
import { buildIndex, computeView, reveal, search, shortName } from "./model";
import type { Analysis, EdgeKind, GEdge, GNode } from "./types";

const ev = { path: "a.py", line: 1, snippet: "x", commit_sha: "s" };
const node = (id: string, kind: GNode["kind"], parent: string | null): GNode => ({
  id,
  kind,
  name: id,
  path: null,
  line_start: null,
  line_end: null,
  parent,
  language: "python",
});
const edge = (source: string, target: string, kind: EdgeKind = "calls", confidence = "exact"): GEdge => ({
  source,
  target,
  kind,
  confidence: confidence as GEdge["confidence"],
  evidence: ev,
});

const analysis: Analysis = {
  repo: "demo",
  commit_sha: "abc",
  nodes: [
    node("repo", "repo", null),
    node("pkg", "package", "repo"),
    node("pkg.a", "module", "pkg"),
    node("pkg.b", "module", "pkg"),
    node("pkg.a:f", "function", "pkg.a"),
    node("pkg.a:g", "function", "pkg.a"),
    node("pkg.b:C", "class", "pkg.b"),
    node("pkg.b:C.m", "function", "pkg.b:C"),
    node("ext:os", "external", null),
    node("ext:os.getcwd", "external", "ext:os"),
  ],
  edges: [
    edge("pkg.a:f", "pkg.b:C.m", "calls", "likely"),
    edge("pkg.a:g", "pkg.b:C"),
    edge("pkg.a:f", "pkg.a:g"),
    edge("pkg.a:g", "ext:os.getcwd"),
    edge("pkg.a", "pkg.b", "imports"),
  ],
  effects: [],
  findings: [],
  unresolved: [],
  errors: [],
  schema_version: "0",
};
const index = buildIndex(analysis);
const calls = new Set<EdgeKind>(["calls"]);

describe("computeView", () => {
  it("lifts edges to the visible modules and merges them", () => {
    const v = computeView(index, { expanded: new Set(["pkg"]), edgeKinds: calls, showExternal: false });
    expect(v.nodes.map((n) => n.id).sort()).toEqual(["pkg", "pkg.a", "pkg.b"]);
    expect(v.edges).toHaveLength(1);
    expect(v.edges[0]).toMatchObject({ source: "pkg.a", target: "pkg.b" });
    expect(v.edges[0].edges).toHaveLength(2);
    expect(v.edges[0].allLikely).toBe(false);
  });

  it("drops edges inside one visible node and shows children of opened nodes", () => {
    const v = computeView(index, {
      expanded: new Set(["pkg", "pkg.a"]),
      edgeKinds: calls,
      showExternal: false,
    });
    const ids = v.edges.map((e) => `${e.source}>${e.target}`).sort();
    expect(ids).toEqual(["pkg.a:f>pkg.a:g", "pkg.a:f>pkg.b", "pkg.a:g>pkg.b"]);
    expect(v.edges.find((e) => e.source === "pkg.a:f" && e.target === "pkg.b")?.allLikely).toBe(true);
  });

  it("shows external libraries only when asked, collapsed to the top package", () => {
    const off = computeView(index, { expanded: new Set(["pkg"]), edgeKinds: calls, showExternal: false });
    expect(off.edges.some((e) => e.target.startsWith("ext:"))).toBe(false);
    const on = computeView(index, { expanded: new Set(["pkg"]), edgeKinds: calls, showExternal: true });
    expect(on.edges.some((e) => e.source === "pkg.a" && e.target === "ext:os")).toBe(true);
  });

  it("filters edge kinds", () => {
    const v = computeView(index, {
      expanded: new Set(["pkg"]),
      edgeKinds: new Set<EdgeKind>(["imports"]),
      showExternal: false,
    });
    expect(v.edges).toHaveLength(1);
    expect(v.edges[0].kind).toBe("imports");
  });
});

describe("helpers", () => {
  it("reveals a deep node by opening its ancestors", () => {
    expect([...reveal(index, new Set(), "pkg.b:C.m")].sort()).toEqual(["pkg", "pkg.b", "pkg.b:C", "repo"]);
  });
  it("finds nodes by name, exact names first", () => {
    expect(search(index, "pkg.a")[0].id).toBe("pkg.a");
    expect(search(index, "")).toEqual([]);
  });
  it("shortens qualified names", () => {
    expect(shortName(node("pkg.b:C.m", "function", null))).toBe("m");
    expect(shortName(node("pkg.b", "module", null))).toBe("b");
  });
});

import { topicGroups, words } from "./describe";
describe("topic groups", () => {
  it("splits identifiers into words without noise", () => {
    expect(words("test_HTTP_302_ALLOW_REDIRECT_GET")).toEqual(["http", "allow", "redirect"]);
    expect(words("getAdapterPrefix")).toEqual(["adapter", "prefix"]);
  });
  it("groups members by their most shared word and leaves small sets whole", () => {
    const names = ["cookie_a", "cookie_b", "cookie_c", "redirect_a", "redirect_b", "redirect_c", "x1", "y1", "z1", "w1", "v1", "u1", "t1"];
    const groups = new Map(topicGroups(names.map((n) => ({ id: n, name: n }))));
    expect(groups.get("cookie")).toEqual(["cookie_a", "cookie_b", "cookie_c"]);
    expect(groups.get("redirect")).toHaveLength(3);
    expect([...groups.keys()].at(-1)).toBe("other");
    expect(topicGroups([{ id: "a", name: "a" }])).toEqual([["", ["a"]]]);
  });
});
