// City layout and road routing for the 3D map. Pure geometry, no three.js, so it is tested
// directly.
//
// The map reads like a city plan:
//   - each module (or package __init__) is a city on a grid of blocks
//   - its top-level functions are buildings; a class is a walled block of method buildings
//   - every outside library is a small city in the "outside" district, east of a highway
//   - each connection between two cities is a road that runs only along streets, in straight
//     segments with right-angle turns, and has its own lane on every street it uses
//
// Ground plane coordinates: x grows east, z grows south. Units are arbitrary.

import type { Index } from "./model";
import type { EdgeKind, GEdge, GNode } from "./types";

export const CELL = 2; // one building plot
export const FOOT = 1.3; // building footprint inside a plot
export const LANE = 0.32; // distance between neighbouring lanes
const CITY_PAD = 1.2;
export const CITY_NAME = 2.2; // strip along a city's north edge where its name is painted
const MIN_STREET = 3;
const CLASS_PAD = 0.5;

export type Pt = [number, number]; // [x, z]

export interface Building {
  id: string;
  name: string;
  kind: "function" | "class" | "method" | "external";
  city: string;
  x: number; // centre
  z: number;
  w: number;
  d: number;
  h: number;
}

export interface Block {
  id: string; // class id
  name: string;
  x: number; // north-west corner
  z: number;
  w: number;
  d: number;
}

export interface City {
  id: string;
  name: string;
  external: boolean;
  x: number; // north-west corner
  z: number;
  w: number;
  d: number;
  color: string;
  district: string;
  label: string; // name inside its district: "requests.compat" -> "compat"
  buildings: Building[];
  blocks: Block[];
}

export interface District {
  id: string; // top-level package name, or "scripts" for loose top-level modules
  name: string;
  color: string;
  x: number;
  z: number;
  w: number;
  d: number;
  labelZ: number; // centre line of the strip north of the district where its name is painted
}

export interface Street {
  id: string;
  axis: "h" | "v"; // h runs east-west at a fixed z; v runs north-south at a fixed x
  at: number; // centre line
  from: number;
  to: number;
  width: number;
  lanes: string[]; // road ids, in lane order
  highway: boolean;
}

export interface Road {
  id: string;
  kind: EdgeKind;
  source: string; // city ids
  target: string;
  edges: GEdge[];
  likely: boolean; // every edge it carries is "likely"
  color: string;
  points: Pt[]; // straight segments, right-angle turns
}

export interface CityMap {
  districts: District[];
  cities: City[];
  streets: Street[];
  roads: Road[];
  cityById: Map<string, City>;
  buildingById: Map<string, Building>;
  /** Which building stands for a node (nested functions -> their top-level function). */
  buildingOf: Map<string, string>;
  cityOf: Map<string, string>;
  /** Modules left off the map by the Less view (tests). */
  hidden: Set<string>;
  width: number;
  depth: number;
}

export interface CityOptions {
  edgeKinds: ReadonlySet<EdgeKind>;
  showExternal: boolean;
  /** Lay the modules out in a wide strip (about 2.6 times as many columns), for the globe. */
  wide?: boolean;
  /** Leave test modules off the map (the Less view). Nothing is hidden if every module is a test. */
  hideTests?: boolean;
  /** Modules that stay on the map even when tests are hidden (those with findings). */
  keep?: ReadonlySet<string>;
  /** City and district colours for the chosen look (looks.ts); the original palette if left out. */
  palette?: { cities?: string[]; districts?: string[] };
}

/**
 * Is this module or package test code: under a tests/ or spec/ folder (Java's src/test/, Rust's
 * tests/ and benches/), or named like a test file (test_x.py, x.test.ts, x_test.go, XTest.java)?
 */
export function isTestModule(n: Pick<GNode, "id" | "path">): boolean {
  const path = (n.path ?? "").replace(/\\/g, "/");
  if (/(^|\/)(tests?|__tests__|specs?|testing|benches)\//.test(path)) return true;
  const file = path.split("/").pop() ?? "";
  if (/^test_.*\.py$|_tests?\.py$|^conftest\.py$|\.(test|spec)\.[cm]?[jt]sx?$/.test(file)) return true;
  if (/_test\.go$|^[A-Z]\w*(Tests?|IT)\.java$/.test(file)) return true;
  const parts = n.id.split(".");
  return parts.some((p) => p === "tests" || p === "test" || p === "__tests__" || p === "testing") || /^test_/.test(parts[parts.length - 1]);
}

// ---------------------------------------------------------------------------------------------
// membership

function isCityKind(n: GNode) {
  return n.kind === "module" || n.kind === "package";
}

/** Map every node to its city id and to the building that stands for it. */
function membership(index: Index) {
  const cityOf = new Map<string, string>();
  const buildingOf = new Map<string, string>();
  const parentOf = (n: GNode) => (n.parent ? index.byId.get(n.parent) : undefined);

  const building = (n: GNode): string | null => {
    if (n.kind === "external") return n.parent ? n.id : null;
    if (isCityKind(n) || n.kind === "repo") return null;
    const parent = parentOf(n);
    if (!parent) return null;
    if (n.kind === "class" && (isCityKind(parent) || parent.kind === "class")) {
      // a class is drawn as a block of its methods; calls to the class land on __init__
      const methods = (index.children.get(n.id) ?? []).filter(
        (k) => index.byId.get(k)?.kind === "function",
      );
      if (methods.length === 0) return isCityKind(parent) ? n.id : building(parent);
      return methods.find((m) => m.endsWith(".__init__")) ?? methods[0];
    }
    if (n.kind === "function" && (isCityKind(parent) || parent.kind === "class")) return n.id;
    return building(parent); // nested: fold into the enclosing building
  };

  for (const n of index.analysis.nodes) {
    if (n.kind === "repo") continue;
    let cur: GNode | undefined = n;
    while (cur && !isCityKind(cur) && !(cur.kind === "external" && !cur.parent)) cur = parentOf(cur);
    if (cur) cityOf.set(n.id, cur.id);
    const b = building(n);
    if (b) buildingOf.set(n.id, b);
  }
  return { cityOf, buildingOf };
}

// ---------------------------------------------------------------------------------------------
// city interiors

interface Item {
  w: number; // in cells
  d: number;
  place: (x: number, z: number) => void;
}

function shelfPack(items: Item[], targetW: number): { w: number; d: number } {
  let x = 0;
  let z = 0;
  let rowD = 0;
  let maxW = 0;
  for (const it of items) {
    if (x > 0 && x + it.w > targetW) {
      z += rowD;
      x = 0;
      rowD = 0;
    }
    it.place(x, z);
    x += it.w;
    rowD = Math.max(rowD, it.d);
    maxW = Math.max(maxW, x);
  }
  return { w: maxW, d: z + rowD };
}

function height(index: Index, ids: string[]) {
  let degree = 0;
  for (const id of ids) {
    degree += (index.out.get(id) ?? []).filter((e) => e.kind === "calls").length;
    degree += (index.in.get(id) ?? []).filter((e) => e.kind === "calls").length;
  }
  return 1 + Math.log2(1 + degree) * 1.05;
}

function descendantsOf(index: Index, id: string): string[] {
  const out = [id];
  for (const k of index.children.get(id) ?? []) out.push(...descendantsOf(index, k));
  return out;
}

function buildCity(index: Index, node: GNode, external: boolean): City {
  const city: City = {
    id: node.id,
    name: external ? node.name : node.id,
    external,
    x: 0,
    z: 0,
    w: 0,
    d: 0,
    color: "#ccc",
    district: "",
    label: node.name,
    buildings: [],
    blocks: [],
  };
  const items: Item[] = [];
  const kids = (index.children.get(node.id) ?? []).map((k) => index.byId.get(k)!);
  for (const k of kids) {
    if (k.kind === "class") {
      const methods = (index.children.get(k.id) ?? [])
        .map((m) => index.byId.get(m)!)
        .filter((m) => m.kind === "function");
      const cols = Math.max(1, Math.ceil(Math.sqrt(methods.length)));
      const rows = Math.max(1, Math.ceil(methods.length / cols));
      items.push({
        w: cols + 1,
        d: rows + 1,
        place: (cx, cz) => {
          const bx = cx * CELL + CLASS_PAD;
          const bz = cz * CELL + CLASS_PAD;
          city.blocks.push({ id: k.id, name: k.name, x: bx, z: bz, w: cols * CELL + CELL - 2 * CLASS_PAD, d: rows * CELL + CELL - 2 * CLASS_PAD });
          if (methods.length === 0) {
            city.buildings.push({
              id: k.id, name: k.name, kind: "class", city: node.id,
              x: bx + CELL / 2 + 0.5, z: bz + CELL / 2 + 0.5, w: FOOT, d: FOOT, h: height(index, [k.id]),
            });
          }
          methods.forEach((m, i) => {
            const col = i % cols;
            const row = Math.floor(i / cols);
            city.buildings.push({
              id: m.id, name: m.name, kind: "method", city: node.id,
              x: bx + CELL / 2 + col * CELL + 0.5, z: bz + CELL / 2 + row * CELL + 0.5,
              w: FOOT, d: FOOT, h: height(index, descendantsOf(index, m.id)),
            });
          });
        },
      });
    } else if (k.kind === "function" || k.kind === "external") {
      items.push({
        w: 1,
        d: 1,
        place: (cx, cz) =>
          city.buildings.push({
            id: k.id, name: external ? k.name.split(".").slice(1).join(".") : k.name,
            kind: external ? "external" : "function", city: node.id,
            x: cx * CELL + CELL / 2, z: cz * CELL + CELL / 2,
            w: FOOT, d: FOOT,
            h: external ? height(index, [k.id]) * 0.6 : height(index, descendantsOf(index, k.id)),
          }),
      });
    }
  }
  const cells = items.reduce((s, it) => s + it.w * it.d, 0);
  const target = Math.max(2, Math.ceil(Math.sqrt(cells * 1.4)));
  const size = shelfPack(items, target);
  // shift everything inside the padding; positions so far are relative to the city corner
  for (const b of city.buildings) {
    b.x += CITY_PAD;
    b.z += CITY_NAME;
  }
  for (const b of city.blocks) {
    b.x += CITY_PAD;
    b.z += CITY_NAME;
  }
  city.w = Math.max(size.w * CELL, CELL * 1.5) + 2 * CITY_PAD;
  city.d = Math.max(size.d * CELL, CELL * 1.5) + CITY_NAME + CITY_PAD;
  return city;
}

function moveCity(c: City, x: number, z: number) {
  const dx = x - c.x;
  const dz = z - c.z;
  c.x = x;
  c.z = z;
  for (const b of c.buildings) {
    b.x += dx;
    b.z += dz;
  }
  for (const b of c.blocks) {
    b.x += dx;
    b.z += dz;
  }
}

// No reds or oranges: those are kept for security findings (red) and bugs (orange).
const PALETTE = [
  // a small, muted set so the map reads as one piece: ink blue, olive, ochre, plum, pine,
  // slate, umber, steel teal, charcoal
  "#2f4a66", "#5b6330", "#86692c", "#5a4258", "#35524a",
  "#4a5866", "#6a5040", "#3f5f63", "#3b3f44",
];

/** District colours are kept apart from the first city colours so a plate reads as a group. */
const DISTRICT_PALETTE = ["#404c24", "#4a5e6e", "#6b4a2e", "#3e5a44", "#5e4a62", "#7a6a34", "#3e4437"];
export function districtColor(i: number, palette: string[] = DISTRICT_PALETTE): string {
  return palette[i % palette.length];
}

/** Step through darker and lighter versions of a hue so neighbouring cities differ. */
function shade(hex: string, i: number): string {
  const steps = [0, -0.12, 0.1, -0.2, 0.16, -0.06, 0.05];
  const k = steps[i % steps.length];
  const n = parseInt(hex.slice(1), 16);
  const ch = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((v) =>
    Math.round(k < 0 ? v * (1 + k) : v + (255 - v) * k),
  );
  return `#${ch.map((v) => v.toString(16).padStart(2, "0")).join("")}`;
}

// ---------------------------------------------------------------------------------------------
// the whole map

export function buildCityMap(index: Index, opts: CityOptions): CityMap {
  const { cityOf, buildingOf } = membership(index);
  const cityPalette = opts.palette?.cities ?? PALETTE;

  // A module with nothing in it and no calls in or out is left off the map.
  const busy = new Set<string>();
  for (const e of index.analysis.edges) {
    if (!opts.edgeKinds.has(e.kind)) continue;
    const a = cityOf.get(e.source);
    const b = cityOf.get(e.target);
    if (a && b && a !== b) busy.add(a).add(b);
  }
  let all = index.analysis.nodes
    .filter((n) => isCityKind(n))
    .map((n) => buildCity(index, n, false))
    .filter((c) => c.buildings.length > 0 || busy.has(c.id));
  // Less view: the tests step aside, unless the repo is nothing but tests
  const hidden = new Set<string>();
  if (opts.hideTests) {
    const kept = all.filter((c) => !isTestModule(index.byId.get(c.id)!) || opts.keep?.has(c.id));
    if (kept.length > 0) {
      for (const c of all) if (!kept.includes(c)) hidden.add(c.id);
      all = kept;
    }
  }

  // districts: one per top-level package; loose top-level modules share "scripts"
  const districtOf = (c: City) => {
    const top = c.id.split(".")[0];
    const node = index.byId.get(c.id)!;
    return c.id.includes(".") || node.kind === "package" ? top : "scripts";
  };
  const byDistrict = new Map<string, City[]>();
  for (const c of all) {
    c.district = districtOf(c);
    c.label = c.id === c.district ? `${c.id} (package)` : c.id.startsWith(`${c.district}.`) ? c.id.slice(c.district.length + 1) : c.id;
    byDistrict.set(c.district, [...(byDistrict.get(c.district) ?? []), c]);
  }
  const districtIds = [...byDistrict.keys()].sort(
    (a, b) => byDistrict.get(b)!.length - byDistrict.get(a)!.length || (a < b ? -1 : 1),
  );
  const internal: City[] = [];
  let cityCount = 0;
  districtIds.forEach((d) => {
    // biggest cities first, so cities of a similar size share a row and a column and the
    // grid wastes less ground on small cities in big cells
    const list = byDistrict.get(d)!.sort((a, b) => b.w * b.d - a.w * a.d || (a.id < b.id ? -1 : 1));
    list.forEach((c) => {
      // Every city gets its own colour, and its roads leave in that colour, so one road can
      // be followed back to where it starts. The district's plate and name show the grouping.
      const k = cityCount++;
      c.color = shade(cityPalette[k % cityPalette.length], Math.floor(k / cityPalette.length));
      internal.push(c);
    });
  });

  const externals = opts.showExternal
    ? index.analysis.nodes
        .filter((n) => n.kind === "external" && !n.parent)
        .sort((a, b) => (a.id < b.id ? -1 : 1))
        .map((n) => {
          const c = buildCity(index, n, true);
          c.color = "#8a7356";
          c.district = "outside";
          c.label = n.name;
          return c;
        })
    : [];

  const cityById = new Map([...internal, ...externals].map((c) => [c.id, c]));

  // grid: shared columns; every district starts on a fresh row
  const cols = Math.max(1, Math.ceil(Math.sqrt(internal.length * 1.2 * (opts.wide ? 2.6 : 1))));
  const cell = new Map<string, { r: number; c: number }>();
  const districtRows = new Map<string, [number, number]>(); // first row, last row
  let row = 0;
  for (const d of districtIds) {
    const list = byDistrict.get(d)!;
    list.forEach((c, i) => cell.set(c.id, { r: row + Math.floor(i / cols), c: i % cols }));
    const last = row + Math.ceil(list.length / cols) - 1;
    districtRows.set(d, [row, last]);
    row = last + 1;
  }
  const rows = Math.max(1, row);
  const firstRowOf = new Set([...districtRows.values()].map(([f]) => f));
  const colW = Array.from({ length: cols }, () => 0);
  const rowD = Array.from({ length: rows }, () => 0);
  for (const c of internal) {
    const { r, c: col } = cell.get(c.id)!;
    colW[col] = Math.max(colW[col], c.w);
    rowD[r] = Math.max(rowD[r], c.d);
  }

  // outside district: a grid east of the highway, sized so it is about as deep as the city grid
  const extCell = new Map<string, { r: number; c: number }>();
  const estDepth = rowD.reduce((a, b) => a + b, 0) + (rows + 1) * MIN_STREET;
  let extCols = 1;
  const extDepthFor = (k: number) => {
    const per = Math.ceil(externals.length / k);
    let d = 0;
    for (let i = 0; i < k; i++) {
      d = Math.max(d, externals.slice(i * per, (i + 1) * per).reduce((a, c) => a + c.d + MIN_STREET, 0));
    }
    return d;
  };
  while (extCols < externals.length && extDepthFor(extCols) > estDepth * 1.05) extCols++;
  const extRows = Math.max(1, Math.ceil(externals.length / extCols));
  // fill column by column so neighbouring names (alphabetical) stay together
  externals.forEach((c, i) => extCell.set(c.id, { r: i % extRows, c: Math.floor(i / extRows) }));
  const extColW = Array.from({ length: extCols }, () => 0);
  const extRowD = Array.from({ length: extRows }, () => 0);
  for (const c of externals) {
    const p = extCell.get(c.id)!;
    extColW[p.c] = Math.max(extColW[p.c], c.w);
    extRowD[p.r] = Math.max(extRowD[p.r], c.d);
  }

  // ---- 1. topology: which streets each road uses -------------------------------------------
  // h streets: h0 above row 0 ... h{rows} below the last row. v streets: v0 .. v{cols};
  // v{cols} is the highway to the outside district.
  const hLanes: string[][] = Array.from({ length: rows + 1 }, () => []);
  const vLanes: string[][] = Array.from({ length: cols + 1 }, () => []);
  const eLanes: string[][] = Array.from({ length: extRows + 1 }, () => []); // outside streets

  interface Plan {
    road: Road;
    a: string;
    b: string;
    h1: number;
    v: number | null;
    h2: number | null;
    ext: boolean;
    outN: boolean; // leaves from the north edge
    inN: boolean; // arrives at the north edge
  }
  const grouped = new Map<string, Road>();
  for (const e of index.analysis.edges) {
    if (!opts.edgeKinds.has(e.kind)) continue;
    const a = cityOf.get(e.source);
    const b = cityOf.get(e.target);
    if (!a || !b || a === b || !cityById.has(a) || !cityById.has(b)) continue;
    if (cityById.get(a)!.external) continue;
    const key = `${e.kind}|${a}|${b}`;
    const road = grouped.get(key);
    if (road) {
      road.edges.push(e);
      road.likely &&= e.confidence !== "exact";
    } else {
      grouped.set(key, {
        id: key, kind: e.kind, source: a, target: b, edges: [e],
        likely: e.confidence !== "exact", color: cityById.get(a)!.color, points: [],
      });
    }
  }
  const roads = [...grouped.values()].sort((x, y) => (x.id < y.id ? -1 : 1));

  // A road leaves its city on the side facing its destination: north if the target is in a
  // row above, south otherwise, and enters the target on the side facing back. Outside
  // libraries are reached through the south street and the highway.
  const plans: Plan[] = roads.map((road) => {
    const A = cell.get(road.source)!;
    const tgt = cityById.get(road.target)!;
    if (tgt.external) {
      const h1 = A.r + 1;
      const e = extCell.get(tgt.id)!.r + 1;
      hLanes[h1].push(road.id);
      vLanes[cols].push(road.id);
      eLanes[e].push(road.id);
      return { road, a: road.source, b: road.target, h1, v: cols, h2: e, ext: true, outN: false, inN: false };
    }
    const B = cell.get(road.target)!;
    const up = B.r < A.r;
    const down = B.r > A.r;
    const h1 = up ? A.r : A.r + 1;
    const h2 = up ? B.r + 1 : down ? B.r : B.r + 1;
    hLanes[h1].push(road.id);
    const plan = { road, a: road.source, b: road.target, h1, v: null as number | null, h2: null as number | null, ext: false, outN: up, inN: down };
    if (h1 === h2) return plan;
    plan.v = A.c <= B.c ? B.c : B.c + 1;
    plan.h2 = h2;
    vLanes[plan.v].push(road.id);
    hLanes[h2].push(road.id);
    return plan;
  });

  // ---- 2. geometry: street widths from lane counts, then city positions ---------------------
  const width = (lanes: number, highway = false) =>
    Math.max(highway ? MIN_STREET * 1.5 : MIN_STREET, lanes * LANE + 1.5);
  const DISTRICT_LABEL = 4;
  const hW = hLanes.map((l, r) => width(l.length) + (firstRowOf.has(r) ? DISTRICT_LABEL : 0));
  const vW = vLanes.map((l, i) => width(l.length, i === cols && externals.length > 0));

  const hAt: number[] = []; // centre of the street's driving part
  const hTop: number[] = []; // north edge of the whole street (label strip included)
  let z = 0;
  for (let r = 0; r <= rows; r++) {
    hTop.push(z);
    // the district's name strip lies south of the driving part, inside the district
    const label = firstRowOf.has(r) ? DISTRICT_LABEL : 0;
    hAt.push(z + (hW[r] - label) / 2);
    z += hW[r] + (r < rows ? rowD[r] : 0);
  }
  const gridDepth = z;
  const vAt: number[] = [];
  let x = 0;
  for (let c = 0; c <= cols; c++) {
    vAt.push(x + vW[c] / 2);
    x += vW[c] + (c < cols ? colW[c] : 0);
  }
  const gridWidth = x;

  for (const c of internal) {
    const { r, c: col } = cell.get(c.id)!;
    // centre the city in its grid cell
    const cx = vAt[col] + vW[col] / 2 + (colW[col] - c.w) / 2;
    const cz = hTop[r] + hW[r] + (rowD[r] - c.d) / 2;
    moveCity(c, cx, cz);
  }

  const districts: District[] = districtIds.map((d, i) => {
    const [r0, r1] = districtRows.get(d)!;
    const z0 = hTop[r0] + hW[r0] - DISTRICT_LABEL - 0.2;
    const z1 = hTop[r1 + 1] + 0.5;
    // only as wide as the columns the district uses
    const used = Math.min(cols, byDistrict.get(d)!.length);
    const x0 = vAt[0] + vW[0] / 2 - 0.5;
    const x1 = vAt[used] - vW[used] / 2 + 0.5;
    return {
      id: d, name: d === "scripts" ? "top-level scripts" : d, color: districtColor(i, opts.palette?.districts),
      x: x0, z: z0, w: x1 - x0, d: z1 - z0,
      labelZ: hTop[r0] + hW[r0] - DISTRICT_LABEL / 2 - 0.1,
    };
  });

  // outside district east of the highway: rows separated by outside streets e0..e{extRows}
  const eW = eLanes.map((l) => width(l.length));
  const eAt: number[] = [];
  let ez = 0;
  for (let r = 0; r <= extRows; r++) {
    eAt.push(ez + eW[r] / 2);
    ez += eW[r] + (r < extRows ? extRowD[r] : 0);
  }
  if (externals.length === 0) ez = 0;
  const extX = gridWidth;
  const extColX: number[] = [];
  let ex = extX;
  for (let c = 0; c < extCols; c++) {
    extColX.push(ex);
    ex += extColW[c] + MIN_STREET;
  }
  const extW = externals.length ? ex - extX : 0;
  for (const c of externals) {
    const p = extCell.get(c.id)!;
    moveCity(c, extColX[p.c] + (extColW[p.c] - c.w) / 2, eAt[p.r] + eW[p.r] / 2 + (extRowD[p.r] - c.d) / 2);
  }

  const streets: Street[] = [
    ...hLanes.map((lanes, r) => ({
      id: `h${r}`, axis: "h" as const, at: hAt[r], from: 0, to: gridWidth,
      width: hW[r] - (firstRowOf.has(r) ? DISTRICT_LABEL : 0), lanes, highway: false,
    })),
    ...vLanes.map((lanes, c) => ({
      id: `v${c}`, axis: "v" as const, at: vAt[c], from: 0,
      to: c === cols ? Math.max(gridDepth, ez) : gridDepth,
      width: vW[c], lanes, highway: c === cols && externals.length > 0,
    })),
    ...(externals.length
      ? eLanes.map((lanes, r) => ({
          id: `e${r}`, axis: "h" as const, at: eAt[r], from: vAt[cols], to: extX + extW,
          width: eW[r], lanes, highway: false,
        }))
      : []),
  ];

  // ---- 3. lane offsets and gates --------------------------------------------------------------
  const laneOffset = (lanes: string[], id: string) => {
    const i = lanes.indexOf(id);
    return (i - (lanes.length - 1) / 2) * LANE;
  };
  // gates: points along a city's north or south edge where its roads leave or arrive
  const gates = new Map<string, string[]>(); // `${city}|N` or `${city}|S` -> keys
  const gateKey = (p: Plan, end: "out" | "in") => `${p.road.id}|${end}`;
  const sideOf = (p: Plan, end: "out" | "in") => (end === "out" ? (p.outN ? "N" : "S") : p.inN ? "N" : "S");
  for (const p of plans) {
    for (const end of ["out", "in"] as const) {
      const k = `${end === "out" ? p.a : p.b}|${sideOf(p, end)}`;
      gates.set(k, [...(gates.get(k) ?? []), gateKey(p, end)]);
    }
  }
  const gate = (p: Plan, end: "out" | "in"): Pt => {
    const city = cityById.get(end === "out" ? p.a : p.b)!;
    const side = sideOf(p, end);
    const list = gates.get(`${city.id}|${side}`)!;
    const i = list.indexOf(gateKey(p, end));
    const inner = city.w - 2 * CITY_PAD;
    // north and south gates sit at different fractions so that two cities facing each other
    // across a street never put a gate at the same x
    const f = side === "N" ? 0.68 : 0.32;
    return [city.x + CITY_PAD + ((i + f) / list.length) * inner, side === "N" ? city.z : city.z + city.d];
  };

  const raw = new Map<Plan, Pt[]>();
  for (const p of plans) {
    const g1 = gate(p, "out");
    const g2 = gate(p, "in");
    const z1 = hAt[p.h1] + laneOffset(hLanes[p.h1], p.road.id);
    const pts: Pt[] = [g1, [g1[0], z1]];
    if (p.ext) {
      const xv = vAt[p.v!] + laneOffset(vLanes[p.v!], p.road.id);
      const z2 = eAt[p.h2!] + laneOffset(eLanes[p.h2!], p.road.id);
      pts.push([xv, z1], [xv, z2], [g2[0], z2], g2);
    } else if (p.v === null) {
      pts.push([g2[0], z1], g2);
    } else {
      const xv = vAt[p.v] + laneOffset(vLanes[p.v], p.road.id);
      const z2 = hAt[p.h2!] + laneOffset(hLanes[p.h2!], p.road.id);
      pts.push([xv, z1], [xv, z2], [g2[0], z2], g2);
    }
    raw.set(p, pts);
  }

  // Gates on facing edges of a street can land on the same x when the cities differ in size.
  // Nudge any gate leg that would share a line with another leg in the same street.
  const legs = new Map<string, { pts: Pt[]; i: number; j: number; city: City }[]>();
  for (const p of plans) {
    const pts = raw.get(p)!;
    const n = pts.length;
    const outStreet = `h${p.h1}`;
    const inStreet = p.ext ? `e${p.h2}` : `h${p.h2 ?? p.h1}`;
    legs.set(outStreet, [...(legs.get(outStreet) ?? []), { pts, i: 0, j: 1, city: cityById.get(p.a)! }]);
    legs.set(inStreet, [...(legs.get(inStreet) ?? []), { pts, i: n - 1, j: n - 2, city: cityById.get(p.b)! }]);
  }
  const GAP = LANE / 2;
  for (const list of legs.values()) {
    const placed: { x: number; z0: number; z1: number }[] = [];
    for (const leg of list) {
      const z0 = Math.min(leg.pts[leg.i][1], leg.pts[leg.j][1]);
      const z1 = Math.max(leg.pts[leg.i][1], leg.pts[leg.j][1]);
      const lo = leg.city.x + 0.3;
      const hi = leg.city.x + leg.city.w - 0.3;
      let x = leg.pts[leg.i][0];
      const clash = (x: number) => placed.some((q) => Math.abs(q.x - x) < GAP - 1e-9 && Math.min(q.z1, z1) - Math.max(q.z0, z0) > 1e-9);
      for (let k = 1; clash(x) && k < 200; k++) {
        // try alternately right and left of the original position
        const cand = leg.pts[leg.i][0] + (k % 2 ? 1 : -1) * Math.ceil(k / 2) * GAP;
        if (cand >= lo && cand <= hi) x = cand;
      }
      leg.pts[leg.i] = [x, leg.pts[leg.i][1]];
      leg.pts[leg.j] = [x, leg.pts[leg.j][1]];
      placed.push({ x, z0, z1 });
    }
  }
  for (const p of plans) p.road.points = simplify(raw.get(p)!);

  const buildingById = new Map<string, Building>();
  for (const c of cityById.values()) for (const b of c.buildings) buildingById.set(b.id, b);

  return {
    districts,
    cities: [...internal, ...externals],
    streets,
    roads,
    cityById,
    buildingById,
    buildingOf,
    cityOf,
    hidden,
    width: gridWidth + extW,
    depth: Math.max(gridDepth, ez),
  };
}

/** Drop zero-length segments and merge collinear ones. */
export function simplify(pts: Pt[]): Pt[] {
  const out: Pt[] = [];
  for (const p of pts) {
    const last = out[out.length - 1];
    if (last && Math.abs(last[0] - p[0]) < 1e-9 && Math.abs(last[1] - p[1]) < 1e-9) continue;
    if (out.length >= 2) {
      const [a, b] = [out[out.length - 2], last];
      const sameX = Math.abs(a[0] - b[0]) < 1e-9 && Math.abs(b[0] - p[0]) < 1e-9;
      const sameZ = Math.abs(a[1] - b[1]) < 1e-9 && Math.abs(b[1] - p[1]) < 1e-9;
      if (sameX || sameZ) {
        out[out.length - 1] = p;
        continue;
      }
    }
    out.push(p);
  }
  return out;
}

/**
 * The path a single call takes, for highlighting: out of its building to the city's south
 * edge, along that edge to the road's gate, the road itself, then the same in reverse at the
 * other end. Calls inside one city get a right-angle path between the two buildings.
 */
export function callPath(map: CityMap, e: GEdge): Pt[] | null {
  const sb = map.buildingById.get(map.buildingOf.get(e.source) ?? e.source);
  const tb = map.buildingById.get(map.buildingOf.get(e.target) ?? e.target);
  const sc = map.cityOf.get(e.source);
  const tc = map.cityOf.get(e.target);
  if (!sc || !tc) return null;
  if (sc === tc) {
    if (!sb || !tb || sb === tb) return null;
    return simplify([[sb.x, sb.z], [sb.x, tb.z], [tb.x, tb.z]]);
  }
  const road = map.roads.find((r) => r.kind === e.kind && r.source === sc && r.target === tc);
  if (!road) return null;
  const pts: Pt[] = [];
  const A = map.cityById.get(sc)!;
  const B = map.cityById.get(tc)!;
  const start = road.points[0];
  const end = road.points[road.points.length - 1];
  // run just inside the edge the road uses, then straight to the building
  const inA = start[1] <= A.z + 1e-6 ? A.z + 0.4 : A.z + A.d - 0.4;
  const inB = end[1] <= B.z + 1e-6 ? B.z + 0.4 : B.z + B.d - 0.4;
  if (sb) pts.push([sb.x, sb.z], [sb.x, inA], [start[0], inA]);
  pts.push(...road.points);
  if (tb) pts.push([end[0], inB], [tb.x, inB], [tb.x, tb.z]);
  return simplify(pts);
}
