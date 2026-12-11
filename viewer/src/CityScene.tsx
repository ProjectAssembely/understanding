import { useEffect, useRef } from "react";
import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { FlyNav } from "./nav";
import { Line2 } from "three/examples/jsm/lines/Line2.js";
import { LineGeometry } from "three/examples/jsm/lines/LineGeometry.js";
import { LineMaterial } from "three/examples/jsm/lines/LineMaterial.js";
import { TessellateModifier } from "three/examples/jsm/modifiers/TessellateModifier.js";
import { callPath, type Building, type City, type CityMap, type Pt, type Road } from "./city";
import type { Index } from "./model";
import { THEMES, type Shape, type ThemeName } from "./theme";

export type Selection =
  | { kind: "node"; id: string }
  | { kind: "road"; id: string }
  | { kind: "district"; id: string }
  | null;

interface Props {
  map: CityMap;
  index: Index;
  selection: Selection;
  /** Bumped to fly the camera: a node id (building or city), a district, or "home" / "top". */
  fly: { to: string; n: number } | null;
  onSelect: (s: Selection) => void;
  theme: ThemeName;
  shape: Shape;
}

// heights of the flat layers, low to high; the depth buffer is logarithmic so these small
// gaps stay apart at any zoom and nothing flickers
const Y = { ground: -0.45, plate: 0, street: 0.01, plot: 0.03, road: 0.05, block: 0.06, text: 0.075, base: 0.08, flow: 0.18 };

/** Text painted flat on the ground, so it scales with the map and never piles up. */
function groundText(text: string, maxW: number, maxH: number, color: string, weight = 600) {
  const canvas = document.createElement("canvas");
  const ctx = canvas.getContext("2d")!;
  let px = 96;
  const font = () => `${weight} ${px}px system-ui, -apple-system, "Segoe UI", sans-serif`;
  ctx.font = font();
  while (ctx.measureText(text).width > 2000 && px > 24) {
    px -= 8;
    ctx.font = font();
  }
  canvas.width = Math.ceil(ctx.measureText(text).width) + 12;
  canvas.height = Math.ceil(px * 1.3);
  ctx.font = font();
  ctx.fillStyle = color;
  ctx.textBaseline = "middle";
  ctx.fillText(text, 6, canvas.height / 2);
  const aspect = canvas.width / canvas.height;
  let h = maxH;
  let w = h * aspect;
  if (w > maxW) {
    w = maxW;
    h = w / aspect;
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 8;
  const mesh = new THREE.Mesh(
    new THREE.PlaneGeometry(w, h),
    new THREE.MeshBasicMaterial({ map: tex, transparent: true, depthWrite: false }),
  );
  mesh.rotation.x = -Math.PI / 2;
  mesh.userData.size = [w, h];
  return mesh;
}

// ---- building shapes ---------------------------------------------------------------------------
// Unit shapes (1 x 1 x 1, base at y = 0), scaled per building. Roofs keep a fixed height so a
// tall building and a short one still read as the same kind.
const unitBox = new THREE.BoxGeometry(1, 1, 1).translate(0, 0.5, 0);
const unitOct = new THREE.CylinderGeometry(0.5, 0.5, 1, 8).translate(0, 0.5, 0);
const unitKiosk = new THREE.CylinderGeometry(0.4, 0.5, 1, 12).translate(0, 0.5, 0);
const unitPyramid = new THREE.ConeGeometry(Math.SQRT1_2, 1, 4).rotateY(Math.PI / 4).translate(0, 0.5, 0);
const unitCone = new THREE.ConeGeometry(0.5, 1, 12).translate(0, 0.5, 0);
const unitCap = new THREE.CylinderGeometry(0.58, 0.58, 1, 8).translate(0, 0.5, 0);
const unitDome = new THREE.SphereGeometry(0.5, 16, 8, 0, Math.PI * 2, 0, Math.PI / 2).scale(1, 2, 1);
const unitGable = (() => {
  // a triangular prism: ridge along x
  const g = new THREE.BufferGeometry();
  const v = [
    -0.5, 0, -0.5, 0.5, 0, -0.5, 0.5, 1, 0, -0.5, 1, 0, // north slope
    0.5, 0, 0.5, -0.5, 0, 0.5, -0.5, 1, 0, 0.5, 1, 0, // south slope
    -0.5, 0, 0.5, -0.5, 0, -0.5, -0.5, 1, 0, // west end
    0.5, 0, -0.5, 0.5, 0, 0.5, 0.5, 1, 0, // east end
  ];
  g.setAttribute("position", new THREE.Float32BufferAttribute(v, 3));
  g.setIndex([0, 2, 1, 0, 3, 2, 4, 6, 5, 4, 7, 6, 8, 10, 9, 11, 13, 12]);
  g.computeVertexNormals();
  return g;
})();

function part(geo: THREE.BufferGeometry, mat: THREE.Material, x: number, y: number, z: number, sx: number, sy: number, sz: number) {
  const m = new THREE.Mesh(geo, mat);
  m.position.set(x, y, z);
  m.scale.set(sx, sy, sz);
  return m;
}

/** The meshes of one building; the first is its body. They share one material. */
function buildingParts(b: Building, mat: THREE.Material): THREE.Mesh[] {
  const y = 0.08;
  const { x, z, w, d, h } = b;
  switch (b.style) {
    case "tower":
      return [part(unitBox, mat, x, y, z, w * 0.9, h, d * 0.9), part(unitPyramid, mat, x, y + h, z, w * 0.9, 0.45, d * 0.9)];
    case "rotunda":
      return [part(unitOct, mat, x, y, z, w, h, d), part(unitCap, mat, x, y + h, z, w, 0.08, d)];
    case "house":
      return [part(unitBox, mat, x, y, z, w, h * 0.75, d * 0.8), part(unitGable, mat, x, y + h * 0.75, z, w * 1.05, 0.4, d * 0.9)];
    case "kiosk":
      return [part(unitKiosk, mat, x, y, z, w * 0.8, h, d * 0.8), part(unitCone, mat, x, y + h, z, w * 0.75, 0.35, d * 0.75)];
    case "shed":
      return [part(unitBox, mat, x, y, z, w * 0.7, Math.max(0.3, h * 0.6), d * 0.7), part(unitBox, mat, x, y + Math.max(0.3, h * 0.6), z, w * 0.82, 0.06, d * 0.82)];
    case "dome":
      return [part(unitDome, mat, x, y, z, w, Math.max(0.5, h * 0.5), d)];
    case "warehouse":
      return [part(unitBox, mat, x, y, z, w * 1.1, Math.max(0.3, h * 0.6), d * 0.8), part(unitGable, mat, x, y + Math.max(0.3, h * 0.6), z, w * 1.1, 0.2, d * 0.8)];
  }
}

/** The outline of a district: square, chamfered, rounded or notched corners, by turn. */
function districtOutline(x: number, z: number, w: number, d: number, i: number): Pt[] {
  const c = Math.min(2.2, w / 4, d / 4);
  const style = i % 4;
  if (style === 0) return [[x, z], [x + w, z], [x + w, z + d], [x, z + d]];
  if (style === 1) {
    return [[x + c, z], [x + w - c, z], [x + w, z + c], [x + w, z + d - c], [x + w - c, z + d], [x + c, z + d], [x, z + d - c], [x, z + c]];
  }
  if (style === 2) {
    const pts: Pt[] = [];
    const arc = (ax: number, az: number, a0: number) => {
      for (let k = 0; k <= 6; k++) {
        const a = a0 + (k / 6) * (Math.PI / 2);
        pts.push([ax + Math.cos(a) * c, az + Math.sin(a) * c]);
      }
    };
    arc(x + w - c, z + c, -Math.PI / 2);
    arc(x + w - c, z + d - c, 0);
    arc(x + c, z + d - c, Math.PI / 2);
    arc(x + c, z + c, Math.PI);
    return pts;
  }
  const n = c * 0.7; // notched: a small square bite out of each corner
  return [
    [x + n, z], [x + w - n, z], [x + w - n, z + n], [x + w, z + n], [x + w, z + d - n], [x + w - n, z + d - n],
    [x + w - n, z + d], [x + n, z + d], [x + n, z + d - n], [x, z + d - n], [x, z + n], [x + n, z + n],
  ];
}

/** A screen-space label: always the same size on screen, placed so labels never overlap. */
interface Lab {
  el: HTMLDivElement;
  at: THREE.Vector3;
  normal: THREE.Vector3;
  pri: number;
  on: boolean;
  w: number;
  h: number;
}

export function CityScene({ map, index, selection, fly, onSelect, theme, shape }: Props) {
  const box = useRef<HTMLDivElement>(null);
  const api = useRef<{
    setSelection: (s: Selection) => void;
    fly: (to: string) => void;
  } | null>(null);
  const onSelectRef = useRef(onSelect);
  onSelectRef.current = onSelect;
  const selectionRef = useRef(selection);
  selectionRef.current = selection;

  useEffect(() => {
    const el = box.current!;
    const T = THEMES[theme];
    const sphere = shape === "sphere";
    const bg = new THREE.Color(T.background);
    const fade = (hex: string, k: number) => new THREE.Color(hex).lerp(bg, k);
    const ink = (hex: string) =>
      theme === "dark" ? new THREE.Color(hex).lerp(new THREE.Color("#ffffff"), 0.3) : new THREE.Color(hex).multiplyScalar(0.5);

    const renderer = new THREE.WebGLRenderer({ antialias: true, logarithmicDepthBuffer: true });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    el.appendChild(renderer.domElement);
    const layer = document.createElement("div");
    layer.className = "labels";
    el.appendChild(layer);

    const scene = new THREE.Scene();
    scene.background = bg.clone();
    scene.add(new THREE.HemisphereLight("#ffffff", theme === "dark" ? "#1e293b" : "#b8c2cc", theme === "dark" ? 1.7 : 2.2));

    // ---- geometry of the ground: flat board or a globe ----------------------------------------
    const cx = map.width / 2;
    const cz = map.depth / 2;
    const span = Math.max(map.width, map.depth, 20);
    // a large globe, so the map is a gentle dome (about 45 degrees across) that fills the screen
    const R = span / 0.8;
    const globeCentre = new THREE.Vector3(cx, -R, cz);
    // the camera always looks at, and turns around, the middle of the map's surface
    const centre = new THREE.Vector3(cx, 0, cz);
    /** Flat map coordinates (x east, y up, z south) to the scene: identity, or onto the globe. */
    const W = (x: number, y: number, z: number) => {
      if (!sphere) return new THREE.Vector3(x, y, z);
      const lon = (x - cx) / R;
      const lat = (z - cz) / R;
      const r = R + y;
      return new THREE.Vector3(
        cx + r * Math.cos(lat) * Math.sin(lon),
        -R + r * Math.cos(lat) * Math.cos(lon),
        cz + r * Math.sin(lat),
      );
    };
    const normalAt = (x: number, z: number) =>
      sphere ? W(x, 0, z).sub(globeCentre).normalize() : new THREE.Vector3(0, 1, 0);

    const camera = new THREE.PerspectiveCamera(40, 1, 0.1, span * 20);
    scene.add(camera);
    const sun = new THREE.DirectionalLight("#ffffff", theme === "dark" ? 1.3 : 1.6);
    sun.position.set(-0.5, 0.8, 0.4); // relative to the camera, so the side in view is lit
    camera.add(sun);
    // Flat: the city sits still on the ground and you fly through it. Sphere: you turn the globe.
    let controls: { target: THREE.Vector3; update: (dt: number) => void; dispose: () => void };
    if (sphere) {
      const orbit = new OrbitControls(camera, renderer.domElement);
      orbit.enableDamping = true;
      orbit.screenSpacePanning = false;
      controls = { target: orbit.target, update: () => orbit.update(), dispose: () => orbit.dispose() };
    } else {
      controls = new FlyNav(camera, renderer.domElement);
    }

    const homeDir = new THREE.Vector3(0, Math.sin(THREE.MathUtils.degToRad(50)), Math.cos(THREE.MathUtils.degToRad(50)));
    // Nearest distance at which the whole map (plus a margin) fits inside the canvas, found by
    // bisection on a scratch camera; perspective makes the near edge larger than the far one.
    const fitDistance = () => {
      const cam = camera.clone();
      cam.aspect = el.clientWidth / Math.max(el.clientHeight, 1);
      // points around the edge of the map, bent onto the globe in sphere view
      const m = 1.5;
      const corners: THREE.Vector3[] = [];
      for (let i = 0; i <= 16; i++) {
        const t = i / 16;
        const x = -m + t * (map.width + 2 * m);
        const z = -m + t * (map.depth + 2 * m);
        corners.push(W(x, 0, -m), W(x, 0, map.depth + m), W(-m, 0, z), W(map.width + m, 0, z));
      }
      const fits = (d: number) => {
        cam.position.copy(centre).addScaledVector(homeDir, d);
        cam.lookAt(centre);
        cam.updateMatrixWorld();
        cam.updateProjectionMatrix();
        return corners.every((c) => {
          const p = c.clone().project(cam);
          return Math.abs(p.x) <= 0.96 && Math.abs(p.y) <= 0.94 && p.z < 1;
        });
      };
      let lo = 1;
      let hi = span * 10;
      for (let i = 0; i < 40; i++) {
        const mid = (lo + hi) / 2;
        if (fits(mid)) hi = mid;
        else lo = mid;
      }
      return hi;
    };
    const home = () => {
      controls.target.copy(centre);
      const d = fitDistance();
      camera.position.copy(centre).addScaledVector(homeDir, d);
    };

    // ---- lines: constant width on screen, so they never shimmer when zooming -----------------
    const lineMats = new Set<LineMaterial>();
    const linePoints = (pts: Pt[], y: number) => {
      const out: number[] = [];
      const push = (x: number, z: number) => {
        const v = W(x, y, z);
        out.push(v.x, v.y, v.z);
      };
      push(pts[0][0], pts[0][1]);
      for (let i = 1; i < pts.length; i++) {
        const [x0, z0] = pts[i - 1];
        const [x1, z1] = pts[i];
        const steps = sphere ? Math.max(1, Math.ceil(Math.hypot(x1 - x0, z1 - z0) / 0.8)) : 1;
        for (let k = 1; k <= steps; k++) push(x0 + ((x1 - x0) * k) / steps, z0 + ((z1 - z0) * k) / steps);
      }
      return out;
    };
    const line = (pts: Pt[], y: number, color: THREE.Color, px: number, dashed = false) => {
      const g = new LineGeometry();
      g.setPositions(linePoints(pts, y));
      const m = new LineMaterial({
        color: color.clone(),
        linewidth: px,
        worldUnits: false,
        dashed,
        dashSize: 1.1,
        gapSize: 0.7,
      });
      m.resolution.set(el.clientWidth, el.clientHeight);
      lineMats.add(m);
      const l = new Line2(g, m);
      l.computeLineDistances();
      return l;
    };
    const rect = (x: number, z: number, w: number, d: number): Pt[] => [[x, z], [x + w, z], [x + w, z + d], [x, z + d], [x, z]];

    /** An arrowhead at the end of a path, pointing along its last step. */
    const arrowAt = (pts: Pt[], y: number, color: THREE.Color, size: number) => {
      const [x0, z0] = pts[pts.length - 2];
      const [x1, z1] = pts[pts.length - 1];
      const len = Math.hypot(x1 - x0, z1 - z0) || 1;
      const back = Math.min(len, size * 2);
      const tip = W(x1, y, z1);
      const tail = W(x1 - ((x1 - x0) / len) * back, y, z1 - ((z1 - z0) / len) * back);
      const dir = tip.clone().sub(tail).normalize();
      const cone = new THREE.Mesh(new THREE.ConeGeometry(size, size * 2.2, 12), new THREE.MeshBasicMaterial({ color }));
      cone.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), dir);
      cone.position.copy(tip).addScaledVector(dir, -size * 1.1);
      return cone;
    };

    // ---- the static map, built flat and then bent onto the globe if asked ---------------------
    const world = new THREE.Group();
    scene.add(world);
    const pickable: THREE.Object3D[] = [];
    const plane = (x: number, z: number, w: number, d: number, y: number, color: THREE.Color) => {
      const m = new THREE.Mesh(new THREE.PlaneGeometry(w, d), new THREE.MeshBasicMaterial({ color }));
      m.rotation.x = -Math.PI / 2;
      m.position.set(x + w / 2, y, z + d / 2);
      world.add(m);
      return m;
    };

    if (sphere) {
      const globe = new THREE.Mesh(
        new THREE.SphereGeometry(R + Y.ground, 192, 128),
        new THREE.MeshLambertMaterial({ color: T.ocean }),
      );
      globe.position.copy(globeCentre);
      scene.add(globe);
    } else {
      // ground to the horizon, fading into the sky, so the city stands on land, not on a board
      plane(cx - span * 15, cz - span * 15, span * 30, span * 30, Y.ground, new THREE.Color(T.ground));
      scene.fog = new THREE.Fog(bg.clone(), span * 2.5, span * 9);
    }
    for (const s of map.streets) {
      const len = s.to - s.from;
      const color = new THREE.Color(s.highway ? T.highway : T.street);
      if (s.axis === "h") plane(s.from, s.at - s.width / 2, len, s.width, Y.street, color);
      else plane(s.at - s.width / 2, s.from, s.width, len, Y.street, color);
    }
    const outlines: THREE.Object3D[] = [];
    // Each district is a raised terrace, and its corners have their own cut, so districts
    // differ by shape as well as by colour.
    map.districts.forEach((d, i) => {
      const outline = districtOutline(d.x, d.z, d.w, d.d, i);
      const shape = new THREE.Shape(outline.map(([x, z]) => new THREE.Vector2(x, z)));
      const geo = new THREE.ExtrudeGeometry(shape, { depth: 0.4, bevelEnabled: false }).rotateX(Math.PI / 2);
      const plate = new THREE.Mesh(geo, new THREE.MeshLambertMaterial({ color: fade(d.color, T.plateFade) }));
      plate.position.y = Y.plate;
      plate.userData = { select: { kind: "district", id: d.id } };
      world.add(plate);
      pickable.push(plate);
      outlines.push(line([...outline, outline[0]], Y.plate + 0.005, new THREE.Color(d.color), 2));
    });
    const ext = map.cities.filter((c) => c.external);
    if (ext.length) {
      const minX = Math.min(...ext.map((c) => c.x));
      const maxX = Math.max(...ext.map((c) => c.x + c.w));
      const minZ = Math.min(...ext.map((c) => c.z));
      const name = groundText("OUTSIDE LIBRARIES", maxX - minX, 1.8, theme === "dark" ? "#94a3b8" : "#52606d", 800);
      const [w] = name.userData.size as [number, number];
      name.position.set(minX + w / 2, Y.text, Math.max(0.9, minZ - 1.6));
      world.add(name);
    }

    const buildingMesh = new Map<string, THREE.Mesh>();
    const cityLabels: { city: City; at: [number, number] }[] = [];
    for (const c of map.cities) {
      const plot = plane(c.x, c.z, c.w, c.d, Y.plot, fade(c.external ? "#7b8794" : c.color, T.plotFade));
      plot.userData = { select: { kind: "node", id: c.id } };
      pickable.push(plot);
      outlines.push(line(rect(c.x, c.z, c.w, c.d), Y.plot + 0.005, new THREE.Color(c.external ? "#7b8794" : c.color), 1.3));
      cityLabels.push({ city: c, at: [c.x + c.w / 2, c.z] });

      for (const b of c.blocks) {
        const blk = plane(b.x, b.z, b.w, b.d, Y.block, fade(c.color, T.blockFade));
        blk.userData = { select: { kind: "node", id: b.id } };
        pickable.push(blk);
        const bname = groundText(b.name, b.w - 0.3, 0.62, ink(c.color).getStyle(), 600);
        bname.position.set(b.x + b.w / 2, Y.text + 0.005, b.z + 0.42);
        world.add(bname);
      }
      for (const b of c.buildings) {
        const mat = new THREE.MeshLambertMaterial({ color: c.external ? T.externalBuilding : c.color, transparent: true });
        const parts = buildingParts(b, mat);
        for (const m of parts) {
          m.userData = { select: { kind: "node", id: b.id }, base: mat.color.clone() };
          world.add(m);
          pickable.push(m);
        }
        buildingMesh.set(b.id, parts[0]);
      }
    }

    if (sphere) {
      // bake each mesh into world space, split large faces, then bend every vertex onto the globe
      world.updateMatrixWorld(true);
      const tess = new TessellateModifier(1.2, 40);
      for (const o of [...world.children]) {
        const m = o as THREE.Mesh;
        if (!m.isMesh) continue;
        let g = m.geometry.clone().applyMatrix4(m.matrixWorld);
        g.computeBoundingBox();
        const bb = g.boundingBox!;
        if (Math.max(bb.max.x - bb.min.x, bb.max.z - bb.min.z) > 1.2) g = tess.modify(g);
        const pos = g.getAttribute("position");
        for (let i = 0; i < pos.count; i++) {
          const v = W(pos.getX(i), pos.getY(i), pos.getZ(i));
          pos.setXYZ(i, v.x, v.y, v.z);
        }
        g.computeVertexNormals();
        g.computeBoundingSphere();
        m.geometry = g;
        m.position.set(0, 0, 0);
        m.rotation.set(0, 0, 0);
        m.scale.set(1, 1, 1);
        m.updateMatrix();
      }
    }
    scene.add(...outlines);

    // roads
    const roadLines = new Map<string, Line2>();
    const roadBase = new Map<string, THREE.Color>();
    const maxCount = Math.max(1, ...map.roads.map((r) => r.edges.length));
    const roadPx = (r: Road) => 1 + (2.6 * Math.log2(1 + r.edges.length)) / Math.log2(1 + maxCount);
    for (const r of map.roads) {
      let color = new THREE.Color(r.kind === "imports" ? "#9187b8" : r.color);
      if (r.likely) color = color.lerp(bg, 0.45);
      const l = line(r.points, Y.road, color, roadPx(r));
      l.userData = { select: { kind: "road", id: r.id } };
      roadBase.set(r.id, color);
      roadLines.set(r.id, l);
      scene.add(l);
    }
    const roadList = [...roadLines.values()];

    // ---- labels --------------------------------------------------------------------------------
    const labs: Lab[] = [];
    const makeLab = (text: string, cls: string, x: number, y: number, z: number, pri: number, color?: string): Lab => {
      const div = document.createElement("div");
      div.className = `lbl ${cls}`;
      div.textContent = text; // repo text is never parsed as HTML
      if (color) div.style.setProperty("--c", color);
      div.style.display = "none";
      layer.appendChild(div);
      const lab = { el: div, at: W(x, y, z), normal: normalAt(x, z), pri, on: true, w: 0, h: 0 };
      labs.push(lab);
      return lab;
    };
    for (const d of map.districts) makeLab(d.name, "district", d.x + 4, 0.3, d.labelZ, 500, d.color);
    for (const { city: c, at } of cityLabels) {
      makeLab(c.label, c.external ? "city ext" : "city", at[0], 0.3, at[1], 10 + Math.min(80, (c.w * c.d) / 8), c.external ? "#94a3b8" : c.color);
    }
    const buildingLabs = new Map<string, Lab>();
    const buildingLab = (id: string) => {
      let lab = buildingLabs.get(id);
      if (!lab) {
        const b = map.buildingById.get(id);
        if (!b) return null;
        lab = makeLab(b.name, "bldg", b.x, Y.base + b.h + 0.6, b.z, 0);
        buildingLabs.set(id, lab);
      }
      return lab;
    };
    const showBuildingLab = (id: string, role: "self" | "out" | "in", weight = 0) => {
      const lab = buildingLab(id);
      if (!lab) return;
      lab.on = true;
      lab.el.className = `lbl bldg ${role}`;
      lab.pri = (role === "self" ? 1500 : 1000) + weight;
    };

    // place labels: highest priority first, each at the first spot around its anchor that is free
    const tmp = new THREE.Vector3();
    const layoutLabels = () => {
      const w = el.clientWidth;
      const h = el.clientHeight;
      const taken: [number, number, number, number][] = [];
      const free = (x: number, y: number, lw: number, lh: number) =>
        x >= 0 && y >= 0 && x + lw <= w && y + lh <= h &&
        !taken.some(([tx, ty, tw, th]) => x < tx + tw + 3 && tx < x + lw + 3 && y < ty + th + 2 && ty < y + lh + 2);
      const order = labs.filter((l) => l.on).sort((a, b) => b.pri - a.pri);
      for (const l of labs) if (!l.on) l.el.style.display = "none";
      for (const l of order) {
        if (sphere && tmp.copy(camera.position).sub(l.at).dot(l.normal) < 0) {
          l.el.style.display = "none";
          continue;
        }
        const p = tmp.copy(l.at).project(camera);
        if (p.z > 1 || Math.abs(p.x) > 1.05 || Math.abs(p.y) > 1.05) {
          l.el.style.display = "none";
          continue;
        }
        const sx = ((p.x + 1) / 2) * w;
        const sy = ((1 - p.y) / 2) * h;
        if (!l.w) {
          l.el.style.visibility = "hidden";
          l.el.style.display = "block";
          l.w = l.el.offsetWidth;
          l.h = l.el.offsetHeight;
          l.el.style.visibility = "";
        }
        const spots: [number, number][] = [
          [sx - l.w / 2, sy - l.h - 4],
          [sx - l.w / 2, sy + 4],
          [sx + 6, sy - l.h / 2],
          [sx - l.w - 6, sy - l.h / 2],
          [sx - l.w / 2, sy - 2 * l.h - 6],
          [sx - l.w / 2, sy + l.h + 6],
        ];
        const spot = spots.find(([x, y]) => free(x, y, l.w, l.h)) ?? (l.pri >= 3000 ? spots[0] : null);
        if (!spot) {
          l.el.style.display = "none";
          continue;
        }
        taken.push([spot[0], spot[1], l.w, l.h]);
        l.el.style.display = "block";
        l.el.style.transform = `translate(${Math.round(spot[0])}px, ${Math.round(spot[1])}px)`;
      }
    };

    // ---- selection: animated flows show which way calls travel ---------------------------------
    const highlight = new THREE.Group();
    scene.add(highlight);
    const flowMats: LineMaterial[] = [];
    const OUT = new THREE.Color(T.out);
    const IN = new THREE.Color(T.in);
    const SELF = new THREE.Color(T.self);
    /** A path drawn as a soft wide band with bright dashes running from start to end. */
    const flow = (pts: Pt[], color: THREE.Color, px: number, group = highlight) => {
      const under = line(pts, Y.flow, color.clone().lerp(bg, 0.55), px * 2.4);
      const top = line(pts, Y.flow + 0.01, color, px, true);
      flowMats.push(top.material);
      group.add(under, top, arrowAt(pts, Y.flow + 0.01, color, 0.32));
    };
    const clearGroup = (g: THREE.Group) => {
      for (const o of g.children) {
        const m = o as THREE.Mesh;
        m.geometry.dispose();
        const mat = m.material as THREE.Material;
        if (mat instanceof LineMaterial) {
          lineMats.delete(mat);
          const i = flowMats.indexOf(mat);
          if (i >= 0) flowMats.splice(i, 1);
        }
        mat.dispose();
      }
      g.clear();
    };

    const setRoads = (keep: ((id: string) => boolean) | null) => {
      for (const [id, l] of roadLines) {
        const base = roadBase.get(id)!;
        l.material.color.copy(keep && !keep(id) ? base.clone().lerp(bg, T.dimFade) : base);
      }
    };

    let currentSelection: Selection = null;
    const setSelection = (s: Selection) => {
      currentSelection = s;
      clearGroup(highlight);
      for (const l of buildingLabs.values()) l.on = false;
      for (const m of buildingMesh.values()) {
        const mat = m.material as THREE.MeshLambertMaterial;
        mat.color.copy(m.userData.base);
        mat.emissive.set("#000000");
        mat.opacity = 1;
        mat.depthWrite = true;
      }
      const glass = (keep: Set<string>) => {
        for (const [id, m] of buildingMesh) {
          if (keep.has(id)) continue;
          const mat = m.material as THREE.MeshLambertMaterial;
          mat.opacity = 0.16;
          mat.depthWrite = false;
        }
      };
      const glow = (ids: Iterable<string>) => {
        for (const id of ids) buildingMesh.get(id) && (buildingMesh.get(id)!.material as THREE.MeshLambertMaterial).emissive.copy(SELF).multiplyScalar(0.35);
      };
      if (!s) {
        setRoads(null);
        return;
      }
      const maxRoad = Math.max(1, ...map.roads.map((r) => r.edges.length));
      const roadWidth = (n: number) => 2.5 + (3 * Math.log2(1 + n)) / Math.log2(1 + maxRoad);

      if (s.kind === "road") {
        const r = map.roads.find((x) => x.id === s.id);
        if (!r) return;
        setRoads((id) => id === s.id);
        flow(r.points, OUT, roadWidth(r.edges.length));
        const ends = new Set<string>();
        for (const e of r.edges) {
          const a = map.buildingOf.get(e.source) ?? e.source;
          const b = map.buildingOf.get(e.target) ?? e.target;
          showBuildingLab(a, "self");
          showBuildingLab(b, "out");
          ends.add(a).add(b);
        }
        glass(ends);
        glow([...ends]);
        return;
      }

      if (s.kind === "district") {
        const inD = (cityId: string) => map.cityById.get(cityId)?.district === s.id;
        const own = new Set<string>();
        for (const c of map.cities) if (c.district === s.id) c.buildings.forEach((b) => own.add(b.id));
        const touched = new Set<string>(own);
        setRoads(() => false);
        for (const r of map.roads) {
          const out = inD(r.source) && !inD(r.target);
          const inn = !inD(r.source) && inD(r.target);
          if (!out && !inn) continue;
          flow(r.points, out ? OUT : IN, roadWidth(r.edges.length));
          for (const e of r.edges) touched.add(map.buildingOf.get(out ? e.target : e.source) ?? "");
        }
        glass(touched);
        return;
      }

      // a node: a whole city, a class block or one building
      const id = s.id;
      const city = map.cityById.get(id);
      const own = new Set<string>();
      if (city) city.buildings.forEach((b) => own.add(b.id));
      else {
        for (const [nid, b] of map.buildingOf) if (nid === id || nid.startsWith(`${id}.`)) own.add(b);
        const self = map.buildingOf.get(id);
        if (self) own.add(self);
      }
      const touched = new Set<string>();
      setRoads(() => false);
      if (city) {
        // a city: its roads, out and in, each as one flow
        const weight = new Map<string, number>();
        for (const r of map.roads) {
          const out = r.source === id;
          const inn = r.target === id;
          if (!out && !inn) continue;
          flow(r.points, out ? OUT : IN, roadWidth(r.edges.length));
          for (const e of r.edges) {
            const other = map.buildingOf.get(out ? e.target : e.source) ?? "";
            touched.add(other);
            weight.set(other, (weight.get(other) ?? 0) + 1);
            showBuildingLab(other, out ? "out" : "in", weight.get(other)!);
          }
        }
        // the city's own buildings stay unlabelled: the city is the selection, and its name
        // is on the map; only the buildings at the far ends of its roads are named, busiest
        // first, as many as fit without overlapping
      } else {
        // one building or class: every call, merged where calls share the same path
        const mine = (nid: string) => own.has(map.buildingOf.get(nid) ?? "");
        const paths = new Map<string, { pts: Pt[]; out: boolean; n: number }>();
        for (const e of index.analysis.edges) {
          if (e.kind !== "calls") continue;
          const out = mine(e.source);
          const inn = mine(e.target);
          if (!out && !inn) continue;
          const pts = callPath(map, e);
          if (!pts || pts.length < 2) continue;
          const key = `${out}|${pts.map((p) => p.join(",")).join(";")}`;
          const p = paths.get(key);
          if (p) p.n++;
          else paths.set(key, { pts, out, n: 1 });
          const other = map.buildingOf.get(out ? e.target : e.source) ?? "";
          if (!own.has(other)) {
            touched.add(other);
            showBuildingLab(other, out ? "out" : "in", 1);
          }
        }
        for (const p of paths.values()) flow(p.pts, p.out ? OUT : IN, Math.min(5, 2.5 + p.n * 0.5));
        // name the selection's own buildings only when there are few of them
        if (own.size <= 12) for (const b of own) showBuildingLab(b, "self", 1);
        // one selected building always gets its name, even if that covers another label
        if (own.size === 1) for (const b of own) buildingLabs.get(b) && (buildingLabs.get(b)!.pri = 3000);
      }
      glass(new Set([...own, ...touched]));
      glow(own);
    };

    // ---- camera flights ------------------------------------------------------------------------
    let flight: { from: THREE.Vector3; to: THREE.Vector3; camFrom: THREE.Vector3; camTo: THREE.Vector3; t: number } | null = null;
    const flyTo = (to: string) => {
      let target = centre.clone();
      let dist = fitDistance();
      let dir: THREE.Vector3;
      if (to === "home" || to === "top") {
        dir = to === "top" ? new THREE.Vector3(0, 1, 0.001).normalize() : homeDir.clone();
      } else {
        const c = map.cityById.get(to);
        const b = map.buildingById.get(map.buildingOf.get(to) ?? to);
        const d = map.districts.find((x) => x.id === to);
        const blk = map.cities.flatMap((x) => x.blocks).find((x) => x.id === to);
        let at: [number, number];
        if (blk) {
          at = [blk.x + blk.w / 2, blk.z + blk.d / 2];
          dist = Math.max(blk.w, blk.d) * 1.6 + 6;
        } else if (c) {
          at = [c.x + c.w / 2, c.z + c.d / 2];
          dist = Math.max(c.w, c.d) * 1.8 + 8;
        } else if (b) {
          at = [b.x, b.z];
          dist = 40;
        } else if (d) {
          at = [d.x + d.w / 2, d.z + d.d / 2];
          dist = Math.max(d.w, d.d) * 1.3 + 8;
        } else return;
        target = W(at[0], 0, at[1]);
        // when the selection has lit paths, frame all of them, so you see where its calls go
        if (highlight.children.length && currentSelection && "id" in currentSelection && currentSelection.id === to) {
          const box = new THREE.Box3().setFromObject(highlight).expandByPoint(target);
          const size = box.getSize(new THREE.Vector3());
          box.getCenter(target);
          dist = Math.max(dist, Math.max(size.x, size.z, size.y) * 1.25 + 6);
        }
        const up = normalAt(at[0], at[1]);
        const cur = camera.position.clone().sub(controls.target).normalize();
        // keep the current heading, but look down at least ~60 degrees
        dir = cur.addScaledVector(up, -cur.dot(up)).multiplyScalar(0.5).addScaledVector(up, 0.85).normalize();
      }
      flight = {
        from: controls.target.clone(),
        to: target,
        camFrom: camera.position.clone(),
        camTo: target.clone().addScaledVector(dir, dist),
        t: 0,
      };
    };
    api.current = { setSelection, fly: flyTo };

    // ---- picking and hover -----------------------------------------------------------------------
    const ray = new THREE.Raycaster();
    ray.params.Line2 = { threshold: 4 };
    const aim = (ev: { clientX: number; clientY: number }) => {
      const r = renderer.domElement.getBoundingClientRect();
      ray.setFromCamera(
        new THREE.Vector2(((ev.clientX - r.left) / r.width) * 2 - 1, -((ev.clientY - r.top) / r.height) * 2 + 1),
        camera,
      );
      return r;
    };
    const pick = (ev: { clientX: number; clientY: number }): Selection => {
      aim(ev);
      const hit = ray.intersectObjects(pickable, false)[0];
      const sel = (hit?.object.userData.select as Selection) ?? null;
      // buildings and class blocks win; on open ground a road under the pointer wins
      if (sel?.kind === "node" && (buildingMesh.has(sel.id) || !map.cityById.has(sel.id))) return sel;
      const road = ray.intersectObjects(roadList, false)[0];
      return (road?.object.userData.select as Selection) ?? sel;
    };
    let down: [number, number] | null = null;
    const onDown = (ev: PointerEvent) => (down = [ev.clientX, ev.clientY]);
    const onUp = (ev: PointerEvent) => {
      if (!down || Math.hypot(ev.clientX - down[0], ev.clientY - down[1]) > 4) return;
      onSelectRef.current(pick(ev));
    };
    const onDbl = (ev: MouseEvent) => {
      const s = pick(ev);
      if (s?.kind === "node" || s?.kind === "district") flyTo(s.id);
    };
    const tip = document.createElement("div");
    tip.className = "tip";
    el.appendChild(tip);
    const hoverGroup = new THREE.Group();
    scene.add(hoverGroup);
    let hovered: string | null = null;
    const onMove = (ev: PointerEvent) => {
      if (ev.buttons) return;
      const r = aim(ev);
      const hit = ray.intersectObjects(roadList, false)[0];
      const id = (hit?.object.userData.select as Selection)?.id ?? null;
      const place = () => (tip.style.transform = `translate(${ev.clientX - r.left + 14}px, ${ev.clientY - r.top + 14}px)`);
      if (id === hovered) {
        if (id) place();
        return;
      }
      hovered = id;
      clearGroup(hoverGroup);
      if (!id) {
        tip.style.display = "none";
        if (!currentSelection) setRoads(null);
        return;
      }
      const road = map.roads.find((x) => x.id === id)!;
      const a = map.cityById.get(road.source)!;
      const b = map.cityById.get(road.target)!;
      const same = a.district === b.district;
      const n = road.edges.length;
      tip.textContent = `${same ? a.label : a.id} → ${same ? b.label : b.id} · ${n} ${road.kind === "imports" ? "imports" : n === 1 ? "call" : "calls"}`;
      tip.style.display = "block";
      place();
      flow(road.points, roadBase.get(id)!.clone().lerp(new THREE.Color("#ffffff"), theme === "dark" ? 0.25 : 0), 3, hoverGroup);
      if (!currentSelection) setRoads((rid) => rid === id);
    };
    const onLeave = () => {
      tip.style.display = "none";
      hovered = null;
      clearGroup(hoverGroup);
      if (!currentSelection) setRoads(null);
    };
    const canvas = renderer.domElement;
    canvas.addEventListener("pointermove", onMove);
    canvas.addEventListener("pointerleave", onLeave);
    canvas.addEventListener("pointerdown", onDown);
    canvas.addEventListener("pointerup", onUp);
    canvas.addEventListener("dblclick", onDbl);

    const resize = () => {
      const w = el.clientWidth;
      const h = el.clientHeight;
      renderer.setSize(w, h);
      camera.aspect = w / Math.max(h, 1);
      camera.updateProjectionMatrix();
      for (const m of lineMats) m.resolution.set(w, h);
    };
    const ro = new ResizeObserver(resize);
    ro.observe(el);
    resize();
    home();
    setSelection(selectionRef.current);

    let frame = 0;
    let last = performance.now();
    const loop = () => {
      frame = requestAnimationFrame(loop);
      const now = performance.now();
      const dt = Math.min(0.1, (now - last) / 1000);
      last = now;
      if (flight) {
        flight.t = Math.min(1, flight.t + 0.06);
        const k = 1 - (1 - flight.t) ** 3;
        controls.target.lerpVectors(flight.from, flight.to, k);
        camera.position.lerpVectors(flight.camFrom, flight.camTo, k);
        if (flight.t >= 1) flight = null;
      }
      // dashes run from caller to callee
      for (const m of flowMats) m.dashOffset -= dt * 3;
      controls.update(dt);
      renderer.render(scene, camera);
      layoutLabels();
    };
    loop();

    return () => {
      cancelAnimationFrame(frame);
      ro.disconnect();
      controls.dispose();
      scene.traverse((o) => {
        const m = o as THREE.Mesh;
        m.geometry?.dispose?.();
        const mat = m.material as THREE.Material | undefined;
        if (mat && "map" in mat && (mat as THREE.MeshBasicMaterial).map) (mat as THREE.MeshBasicMaterial).map!.dispose();
        mat?.dispose?.();
      });
      renderer.dispose();
      el.innerHTML = "";
      api.current = null;
    };
  }, [map, index, theme, shape]);

  useEffect(() => {
    api.current?.setSelection(selection);
  }, [selection, map]);

  useEffect(() => {
    if (fly) api.current?.fly(fly.to);
  }, [fly]);

  return <div className="scene" ref={box} />;
}
