import { describe, expect, it } from "vitest";
import { buildCityMap, callPath, isTestModule, simplify, type CityMap, type Pt } from "./city";
import { buildIndex } from "./model";
import type { Analysis, EdgeKind, GEdge, GNode } from "./types";

const ev = { path: "a.py", line: 1, snippet: "x", commit_sha: "s" };

function node(id: string, kind: GNode["kind"], parent: string | null): GNode {
  return { id, kind, name: id.split(/[.:]/).pop()!, path: null, line_start: null, line_end: null, parent, language: null };
}

/** A synthetic repo: `mods` modules with functions and a class each, random calls, externals. */
function synthetic(mods: number, calls: number, seed = 7): Analysis {
  let s = seed;
  const rnd = () => ((s = (s * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
  const nodes: GNode[] = [node("repo", "repo", null), node("pkg", "package", "repo")];
  const fns: string[] = [];
  for (let m = 0; m < mods; m++) {
    const mod = `pkg.m${m}`;
    nodes.push(node(mod, "module", "pkg"));
    const nf = 1 + Math.floor(rnd() * 6);
    for (let f = 0; f < nf; f++) {
      nodes.push(node(`${mod}:f${f}`, "function", mod));
      fns.push(`${mod}:f${f}`);
    }
    nodes.push(node(`${mod}:C`, "class", mod));
    for (let k = 0; k < 3; k++) {
      nodes.push(node(`${mod}:C.m${k}`, "function", `${mod}:C`));
      fns.push(`${mod}:C.m${k}`);
    }
    nodes.push(node(`${mod}:f0.inner`, "function", `${mod}:f0`));
  }
  // a second package, a loose script and an empty module
  nodes.push(node("tests", "package", "repo"), node("tests.t_a", "module", "tests"), node("tests.t_b", "module", "tests"));
  nodes.push(node("tests.t_a:test_one", "function", "tests.t_a"), node("tests.t_b:test_two", "function", "tests.t_b"));
  nodes.push(node("setup", "module", "repo"), node("setup:main", "function", "setup"));
  nodes.push(node("pkg.empty", "module", "pkg"));
  fns.push("tests.t_a:test_one", "tests.t_b:test_two", "setup:main");
  for (const lib of ["os", "json", "re"]) {
    nodes.push(node(`ext:${lib}`, "external", null));
    nodes.push(node(`ext:${lib}.call`, "external", `ext:${lib}`));
  }
  const edges: GEdge[] = [];
  const edge = (a: string, b: string, kind: EdgeKind = "calls"): GEdge => ({
    source: a, target: b, kind, confidence: rnd() < 0.3 ? "likely" : "exact", evidence: ev,
  });
  for (let i = 0; i < calls; i++) {
    const a = fns[Math.floor(rnd() * fns.length)];
    const b = rnd() < 0.2 ? `ext:${["os", "json", "re"][Math.floor(rnd() * 3)]}.call` : fns[Math.floor(rnd() * fns.length)];
    edges.push(edge(a, b));
  }
  edges.push(edge("pkg.m0:f0.inner", "pkg.m1:C")); // nested caller, class callee
  return {
    repo: "synthetic", commit_sha: "x", nodes, edges, effects: [], findings: [],
    unresolved: [], errors: [], schema_version: "0",
  };
}

const OPTS = { edgeKinds: new Set<EdgeKind>(["calls"]), showExternal: true };

type Seg = { a: Pt; b: Pt; road: string };
function segments(map: CityMap): Seg[] {
  return map.roads.flatMap((r) => r.points.slice(1).map((b, i) => ({ a: r.points[i], b, road: r.id })));
}

describe("buildCityMap", () => {
  for (const [mods, calls] of [[3, 10], [10, 80], [25, 300]] as const) {
    const map = buildCityMap(buildIndex(synthetic(mods, calls)), OPTS);

    it(`${mods} cities: no two cities overlap and buildings stay inside their city`, () => {
      for (const a of map.cities) {
        for (const b of map.cities) {
          if (a === b) continue;
          const apart = a.x + a.w <= b.x + 1e-6 || b.x + b.w <= a.x + 1e-6 || a.z + a.d <= b.z + 1e-6 || b.z + b.d <= a.z + 1e-6;
          expect(apart, `${a.id} overlaps ${b.id}`).toBe(true);
        }
        for (const bd of a.buildings) {
          expect(bd.x - bd.w / 2).toBeGreaterThanOrEqual(a.x);
          expect(bd.x + bd.w / 2).toBeLessThanOrEqual(a.x + a.w);
          expect(bd.z - bd.d / 2).toBeGreaterThanOrEqual(a.z);
          expect(bd.z + bd.d / 2).toBeLessThanOrEqual(a.z + a.d);
        }
      }
    });

    it(`${mods} cities: every road is straight segments with right-angle turns`, () => {
      for (const s of segments(map)) {
        const horizontal = Math.abs(s.a[1] - s.b[1]) < 1e-9;
        const vertical = Math.abs(s.a[0] - s.b[0]) < 1e-9;
        expect(horizontal || vertical, `diagonal segment on ${s.road}`).toBe(true);
      }
    });

    it(`${mods} cities: roads that share a street keep separate lanes`, () => {
      const segs = segments(map);
      for (let i = 0; i < segs.length; i++) {
        for (let j = i + 1; j < segs.length; j++) {
          const p = segs[i];
          const q = segs[j];
          if (p.road === q.road) continue;
          for (const axis of [0, 1]) {
            const other = 1 - axis;
            // both segments run along `axis` at the same fixed coordinate
            if (Math.abs(p.a[other] - p.b[other]) > 1e-9 || Math.abs(q.a[other] - q.b[other]) > 1e-9) continue;
            if (Math.abs(p.a[other] - q.a[other]) > 1e-6) continue;
            const [p0, p1] = [Math.min(p.a[axis], p.b[axis]), Math.max(p.a[axis], p.b[axis])];
            const [q0, q1] = [Math.min(q.a[axis], q.b[axis]), Math.max(q.a[axis], q.b[axis])];
            const overlap = Math.min(p1, q1) - Math.max(p0, q0);
            expect(overlap, `${p.road} and ${q.road} share a lane`).toBeLessThan(1e-6);
          }
        }
      }
    });

    it(`${mods} cities: roads never drive through a city`, () => {
      for (const s of segments(map)) {
        const mid: Pt = [(s.a[0] + s.b[0]) / 2, (s.a[1] + s.b[1]) / 2];
        for (const c of map.cities) {
          const inside = mid[0] > c.x + 1e-6 && mid[0] < c.x + c.w - 1e-6 && mid[1] > c.z + 1e-6 && mid[1] < c.z + c.d - 1e-6;
          expect(inside, `${s.road} crosses ${c.id}`).toBe(false);
        }
      }
    });
  }

  it("sends every outside call along the highway into the outside district", () => {
    const map = buildCityMap(buildIndex(synthetic(10, 80)), OPTS);
    const highway = map.streets.find((s) => s.highway)!;
    const ext = map.roads.filter((r) => map.cityById.get(r.target)!.external);
    expect(ext.length).toBeGreaterThan(0);
    for (const r of ext) {
      expect(highway.lanes).toContain(r.id);
      const xs = new Set(r.points.map((p) => p[0]));
      expect([...xs].some((x) => Math.abs(x - highway.at) <= highway.width / 2)).toBe(true);
    }
  });

  it("hides the outside district when asked", () => {
    const map = buildCityMap(buildIndex(synthetic(5, 40)), { ...OPTS, showExternal: false });
    expect(map.cities.some((c) => c.external)).toBe(false);
    expect(map.roads.every((r) => !r.target.startsWith("ext:"))).toBe(true);
  });

  it("maps nested functions and classes onto buildings that exist", () => {
    const map = buildCityMap(buildIndex(synthetic(5, 40)), OPTS);
    expect(map.buildingOf.get("pkg.m0:f0.inner")).toBe("pkg.m0:f0");
    expect(map.buildingOf.get("pkg.m1:C")).toBe("pkg.m1:C.m0");
    for (const b of map.buildingOf.values()) expect(map.buildingById.has(b)).toBe(true);
    const path = callPath(map, { source: "pkg.m0:f0.inner", target: "pkg.m1:C", kind: "calls", confidence: "exact", evidence: ev });
    expect(path).not.toBeNull();
    for (let i = 1; i < path!.length; i++) {
      const [a, b] = [path![i - 1], path![i]];
      expect(Math.abs(a[0] - b[0]) < 1e-9 || Math.abs(a[1] - b[1]) < 1e-9).toBe(true);
    }
  });
});

describe("districts", () => {
  const map = buildCityMap(buildIndex(synthetic(12, 120)), OPTS);

  it("gives each top-level package its own district and rows", () => {
    expect(map.districts.map((d) => d.id).sort()).toEqual(["pkg", "scripts", "tests"]);
    for (const d of map.districts) {
      const mine = map.cities.filter((c) => c.district === d.id);
      for (const c of mine) {
        expect(c.z).toBeGreaterThanOrEqual(d.z - 1e-6);
        expect(c.z + c.d).toBeLessThanOrEqual(d.z + d.d + 1e-6);
      }
      for (const c of map.cities.filter((c) => !c.external && c.district !== d.id)) {
        const apart = c.z + c.d <= d.z + 1e-6 || c.z >= d.z + d.d - 1e-6;
        expect(apart, `${c.id} sits inside district ${d.id}`).toBe(true);
      }
    }
  });

  it("names cities within their district and keeps names unique there", () => {
    const t = map.cityById.get("tests.t_a")!;
    expect(t.label).toBe("t_a");
    for (const d of map.districts) {
      const labels = map.cities.filter((c) => c.district === d.id).map((c) => c.label);
      expect(new Set(labels).size).toBe(labels.length);
    }
  });

  it("leaves empty modules with no calls off the map", () => {
    expect(map.cityById.has("pkg.empty")).toBe(false);
  });

  it("sends roads to a city above out of the north edge", () => {
    const up = map.roads.find((r) => {
      const a = map.cityById.get(r.source)!;
      const b = map.cityById.get(r.target)!;
      return !b.external && b.z + b.d <= a.z;
    })!;
    expect(up).toBeDefined();
    const a = map.cityById.get(up.source)!;
    expect(up.points[0][1]).toBeCloseTo(a.z);
  });
});

describe("simplify", () => {
  it("merges collinear points and drops repeats", () => {
    expect(simplify([[0, 0], [0, 0], [0, 1], [0, 2], [3, 2]])).toEqual([[0, 0], [0, 2], [3, 2]]);
  });
});

describe("Less view: tests off the map", () => {
  it("knows test code by folder, file name or module name", () => {
    expect(isTestModule({ id: "pkg.tests.t_a", path: null })).toBe(true);
    expect(isTestModule({ id: "x", path: "tests/unit/x.py" })).toBe(true);
    expect(isTestModule({ id: "x", path: "src/test_x.py" })).toBe(true);
    expect(isTestModule({ id: "x", path: "web/app.spec.ts" })).toBe(true);
    expect(isTestModule({ id: "x", path: "src/__tests__/a.js" })).toBe(true);
    expect(isTestModule({ id: "pkg.contest", path: "pkg/contest.py" })).toBe(false);
    expect(isTestModule({ id: "pkg.latest", path: "pkg/latest.py" })).toBe(false);
  });
  it("knows Go, Rust and Java test code", () => {
    expect(isTestModule({ id: "command_test", path: "command_test.go" })).toBe(true);
    expect(isTestModule({ id: "fd_find.tests.tests", path: "tests/tests.rs" })).toBe(true);
    expect(isTestModule({ id: "bench.walk", path: "crates/x/benches/walk.rs" })).toBe(true);
    expect(isTestModule({ id: "jsoup.JsoupTest", path: "src/test/java/org/jsoup/JsoupTest.java" })).toBe(true);
    expect(isTestModule({ id: "x.ParserIT", path: "src/it/x/ParserIT.java" })).toBe(true);
    expect(isTestModule({ id: "command", path: "command.go" })).toBe(false);
    expect(isTestModule({ id: "gson.Contest", path: "src/main/java/gson/Contest.java" })).toBe(false);
    expect(isTestModule({ id: "grep.latest", path: "src/latest.rs" })).toBe(false);
  });

  it("hides the test modules and remembers which", () => {
    const index = buildIndex(synthetic(5, 40));
    const all = buildCityMap(index, OPTS);
    const less = buildCityMap(index, { ...OPTS, hideTests: true });
    expect(all.cityById.has("tests.t_a")).toBe(true);
    expect(less.cityById.has("tests.t_a")).toBe(false);
    expect(less.hidden.has("tests.t_a")).toBe(true);
    expect(less.cityById.has("pkg.m0")).toBe(true);
    for (const r of less.roads) expect(less.cityById.has(r.source) && less.cityById.has(r.target)).toBe(true);
  });
});
