import { useEffect, useRef } from "react";
import * as THREE from "three";
import { CSS2DObject, CSS2DRenderer } from "three/examples/jsm/renderers/CSS2DRenderer.js";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { callPath, CITY_NAME, LANE, type CityMap, type Pt, type Road } from "./city";
import type { Index } from "./model";

export type Selection = { kind: "node"; id: string } | { kind: "road"; id: string } | null;

interface Props {
  map: CityMap;
  index: Index;
  selection: Selection;
  /** Bumped to fly the camera: a node id (building or city), or "home" / "top". */
  fly: { to: string; n: number } | null;
  onSelect: (s: Selection) => void;
}

const OUT_COLOR = new THREE.Color("#1d4ed8");
const IN_COLOR = new THREE.Color("#c2410c");

function tint(hex: string, amount: number) {
  return new THREE.Color(hex).lerp(new THREE.Color("#ffffff"), amount);
}

/** A flat ribbon along a right-angle polyline, `y` above the ground. */
function ribbon(points: Pt[], width: number, y: number): THREE.BufferGeometry {
  const pos: number[] = [];
  const idx: number[] = [];
  const hw = width / 2;
  for (let i = 1; i < points.length; i++) {
    const [x0, z0] = points[i - 1];
    const [x1, z1] = points[i];
    const len = Math.hypot(x1 - x0, z1 - z0) || 1;
    const nx = -(z1 - z0) / len;
    const nz = (x1 - x0) / len;
    // extend each segment by half a width so corners join without gaps
    const ex = ((x1 - x0) / len) * hw;
    const ez = ((z1 - z0) / len) * hw;
    const a = [x0 - ex, z0 - ez];
    const b = [x1 + ex, z1 + ez];
    const base = pos.length / 3;
    pos.push(a[0] + nx * hw, y, a[1] + nz * hw, a[0] - nx * hw, y, a[1] - nz * hw);
    pos.push(b[0] + nx * hw, y, b[1] + nz * hw, b[0] - nx * hw, y, b[1] - nz * hw);
    idx.push(base, base + 2, base + 1, base + 1, base + 2, base + 3);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3));
  g.setIndex(idx);
  g.computeVertexNormals();
  return g;
}

function arrowAt(points: Pt[], color: THREE.Color, y: number, size: number) {
  const [x0, z0] = points[points.length - 2];
  const [x1, z1] = points[points.length - 1];
  const cone = new THREE.Mesh(
    new THREE.ConeGeometry(size, size * 2.2, 10),
    new THREE.MeshBasicMaterial({ color }),
  );
  cone.position.set(x1, y, z1);
  // cones point up (+y); turn it to point along the last segment
  const dir = new THREE.Vector3(x1 - x0, 0, z1 - z0).normalize();
  cone.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), dir);
  cone.position.addScaledVector(dir, -size);
  return cone;
}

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

function label(text: string, cls: string) {
  const div = document.createElement("div");
  div.className = `lbl ${cls}`;
  div.textContent = text; // repo text is never parsed as HTML
  return new CSS2DObject(div);
}

export function CityScene({ map, index, selection, fly, onSelect }: Props) {
  const box = useRef<HTMLDivElement>(null);
  const api = useRef<{
    setSelection: (s: Selection) => void;
    fly: (to: string) => void;
  } | null>(null);
  const onSelectRef = useRef(onSelect);
  onSelectRef.current = onSelect;

  useEffect(() => {
    const el = box.current!;
    const renderer = new THREE.WebGLRenderer({ antialias: true });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    el.appendChild(renderer.domElement);
    const labels = new CSS2DRenderer();
    labels.domElement.className = "labels";
    el.appendChild(labels.domElement);

    const scene = new THREE.Scene();
    scene.background = new THREE.Color("#eef1f5");
    scene.add(new THREE.HemisphereLight("#ffffff", "#b8c2cc", 2.2));
    const sun = new THREE.DirectionalLight("#ffffff", 1.6);
    sun.position.set(-0.6, 1, 0.35);
    scene.add(sun);

    const cx = map.width / 2;
    const cz = map.depth / 2;
    const span = Math.max(map.width, map.depth, 20);
    const camera = new THREE.PerspectiveCamera(40, 1, 0.1, span * 20);
    const controls = new OrbitControls(camera, renderer.domElement);
    controls.enableDamping = true;
    controls.maxPolarAngle = Math.PI * 0.47;
    controls.screenSpacePanning = false;
    // Fit the whole map in the canvas (not the window: the sidebar takes part of it),
    // looking down at 50 degrees, orbiting the centre of the map.
    const homeDir = new THREE.Vector3(0, Math.sin(THREE.MathUtils.degToRad(50)), Math.cos(THREE.MathUtils.degToRad(50)));
    // Find, by bisection, the nearest distance at which all four corners of the map
    // (plus a margin) project inside the canvas. Perspective makes the near edge larger
    // than the far one, so a formula on width and depth alone cuts the near corners off.
    const fitDistance = () => {
      // a scratch camera, so measuring never moves the real one
      const cam = camera.clone();
      cam.aspect = el.clientWidth / Math.max(el.clientHeight, 1);
      const m = 1.5;
      const corners = [
        [-m, -m], [map.width + m, -m], [-m, map.depth + m], [map.width + m, map.depth + m],
      ].map(([x, z]) => new THREE.Vector3(x, 0, z));
      const fits = (d: number) => {
        cam.position.set(cx, 0, cz).addScaledVector(homeDir, d);
        cam.lookAt(cx, 0, cz);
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
      controls.target.set(cx, 0, cz);
      camera.position.copy(controls.target).addScaledVector(homeDir, fitDistance());
    };

    // ground and streets
    const ground = new THREE.Mesh(
      new THREE.PlaneGeometry(map.width + 40, map.depth + 40),
      new THREE.MeshLambertMaterial({ color: "#e3e8ed" }),
    );
    ground.rotation.x = -Math.PI / 2;
    ground.position.set(cx, -0.02, cz);
    scene.add(ground);
    for (const s of map.streets) {
      const len = s.to - s.from;
      const g = new THREE.PlaneGeometry(s.axis === "h" ? len : s.width, s.axis === "h" ? s.width : len);
      const m = new THREE.Mesh(g, new THREE.MeshLambertMaterial({ color: s.highway ? "#b9c2cc" : "#cfd6dd" }));
      m.rotation.x = -Math.PI / 2;
      if (s.axis === "h") m.position.set((s.from + s.to) / 2, 0, s.at);
      else m.position.set(s.at, 0, (s.from + s.to) / 2);
      scene.add(m);
    }
    for (const d of map.districts) {
      const plate = new THREE.Mesh(
        new THREE.PlaneGeometry(d.w, d.d),
        new THREE.MeshLambertMaterial({ color: tint(d.color, 0.86) }),
      );
      plate.rotation.x = -Math.PI / 2;
      plate.position.set(d.x + d.w / 2, 0.005, d.z + d.d / 2);
      scene.add(plate);
      const name = groundText(d.name, d.w, 2.6, tint(d.color, -0.0).multiplyScalar(0.7).getStyle(), 700);
      const [w] = name.userData.size as [number, number];
      name.position.set(d.x + w / 2 + 0.4, 0.02, d.labelZ);
      scene.add(name);
    }
    const ext = map.cities.filter((c) => c.external);
    if (ext.length) {
      const minX = Math.min(...ext.map((c) => c.x));
      const maxX = Math.max(...ext.map((c) => c.x + c.w));
      const minZ = Math.min(...ext.map((c) => c.z));
      const name = groundText("outside libraries", maxX - minX, 1.8, "#52606d", 700);
      const [w] = name.userData.size as [number, number];
      name.position.set(minX + w / 2, 0.02, Math.max(0.9, minZ - 1.6));
      scene.add(name);
    }

    // cities, blocks, buildings
    const pickable: THREE.Object3D[] = [];
    const buildingMesh = new Map<string, THREE.Mesh>();
    const buildingLabels = new Map<string, CSS2DObject>();
    const unitBox = new THREE.BoxGeometry(1, 1, 1);
    for (const c of map.cities) {
      const plot = new THREE.Mesh(
        unitBox,
        new THREE.MeshLambertMaterial({ color: tint(c.color, c.external ? 0.6 : 0.42) }),
      );
      plot.scale.set(c.w, 0.12, c.d);
      plot.position.set(c.x + c.w / 2, 0.06, c.z + c.d / 2);
      plot.userData = { select: { kind: "node", id: c.id } };
      scene.add(plot);
      pickable.push(plot);
      const edges = new THREE.LineSegments(
        new THREE.EdgesGeometry(unitBox),
        new THREE.LineBasicMaterial({ color: c.color }),
      );
      edges.scale.copy(plot.scale);
      edges.position.copy(plot.position);
      scene.add(edges);
      const cname = groundText(c.label, c.w - 0.4, c.external ? 1.2 : 1.7, new THREE.Color(c.color).multiplyScalar(0.55).getStyle(), 700);
      cname.position.set(c.x + c.w / 2, 0.14, c.z + CITY_NAME / 2);
      scene.add(cname);

      for (const b of c.blocks) {
        const blk = new THREE.Mesh(unitBox, new THREE.MeshLambertMaterial({ color: tint(c.color, 0.5) }));
        blk.scale.set(b.w, 0.1, b.d);
        blk.position.set(b.x + b.w / 2, 0.17, b.z + b.d / 2);
        blk.userData = { select: { kind: "node", id: b.id } };
        scene.add(blk);
        pickable.push(blk);
        const bname = groundText(b.name, b.w - 0.3, 0.62, new THREE.Color(c.color).multiplyScalar(0.45).getStyle(), 600);
        bname.position.set(b.x + b.w / 2, 0.24, b.z + 0.42);
        scene.add(bname);
      }
      for (const b of c.buildings) {
        const mat = new THREE.MeshLambertMaterial({ color: c.external ? "#aab4be" : c.color, transparent: true });
        const m = new THREE.Mesh(unitBox, mat);
        m.scale.set(b.w, b.h, b.d);
        m.position.set(b.x, 0.22 + b.h / 2, b.z);
        m.userData = { select: { kind: "node", id: b.id }, base: mat.color.clone() };
        scene.add(m);
        pickable.push(m);
        buildingMesh.set(b.id, m);
        const bl = label(b.name, "bldg");
        bl.position.set(b.x, 0.3 + b.h, b.z);
        bl.visible = false;
        scene.add(bl);
        buildingLabels.set(b.id, bl);
      }
    }

    // roads
    const roadMeshes = new Map<string, THREE.Object3D[]>();
    const maxCount = Math.max(1, ...map.roads.map((r) => r.edges.length));
    const roadWidth = (r: Road) => Math.min(LANE * 0.8, 0.1 + (0.25 * Math.log2(1 + r.edges.length)) / Math.log2(1 + maxCount));
    for (const r of map.roads) {
      const color = new THREE.Color(r.kind === "imports" ? "#9f7aea" : r.color);
      const mat = new THREE.MeshBasicMaterial({
        color,
        transparent: true,
        opacity: r.likely ? 0.4 : 0.85,
        side: THREE.DoubleSide,
        depthWrite: false,
      });
      const mesh = new THREE.Mesh(ribbon(r.points, roadWidth(r), 0.04), mat);
      mesh.userData = { select: { kind: "road", id: r.id }, baseOpacity: mat.opacity };
      const arrow = arrowAt(r.points, color, 0.06, 0.18);
      arrow.userData = { baseOpacity: mat.opacity };
      scene.add(mesh, arrow);
      pickable.push(mesh);
      roadMeshes.set(r.id, [mesh, arrow]);
    }

    // highlight layer for the selected building's own calls
    const highlight = new THREE.Group();
    scene.add(highlight);

    let currentSelection: Selection = null;
    const setSelection = (s: Selection) => {
      currentSelection = s;
      highlight.clear();
      for (const lbl of buildingLabels.values()) lbl.visible = false;
      for (const m of buildingMesh.values()) {
        const mat = m.material as THREE.MeshLambertMaterial;
        mat.color.copy(m.userData.base);
        mat.emissive.set("#000000");
        mat.opacity = 1;
        mat.depthWrite = true;
      }
      // when one thing is selected, everything it doesn't touch turns to glass
      const glass = (keep: Set<string>) => {
        for (const [id, m] of buildingMesh) {
          if (keep.has(id)) continue;
          const mat = m.material as THREE.MeshLambertMaterial;
          mat.opacity = 0.18;
          mat.depthWrite = false;
        }
      };
      const dimAll = (dim: boolean, keep?: Set<string>) => {
        for (const [id, objs] of roadMeshes) {
          for (const o of objs) {
            const mat = (o as THREE.Mesh).material as THREE.MeshBasicMaterial;
            mat.transparent = true;
            mat.opacity = dim && !keep?.has(id) ? 0.08 : (o.userData.baseOpacity ?? 0.9);
          }
        }
      };
      if (!s) {
        dimAll(false);
        return;
      }
      if (s.kind === "road") {
        dimAll(true, new Set([s.id]));
        const r = map.roads.find((x) => x.id === s.id);
        for (const e of r?.edges ?? []) {
          for (const end of [e.source, e.target]) {
            const b = map.buildingOf.get(end) ?? end;
            buildingLabels.get(b)?.position && (buildingLabels.get(b)!.visible = true);
          }
        }
        return;
      }
      // a node: a building, a class block or a whole city
      const id = s.id;
      const city = map.cityById.get(id);
      const ownBuildings = new Set<string>();
      if (city) city.buildings.forEach((b) => ownBuildings.add(b.id));
      else {
        for (const [nid, b] of map.buildingOf) {
          if (nid === id || nid.startsWith(`${id}.`)) ownBuildings.add(b);
        }
        const self = map.buildingOf.get(id);
        if (self) ownBuildings.add(self);
      }
      const touched = new Set<string>();
      const mine = (nid: string) => ownBuildings.has(map.buildingOf.get(nid) ?? "") || (city && map.cityOf.get(nid) === id);
      for (const e of index.analysis.edges) {
        if (e.kind !== "calls") continue;
        const out = mine(e.source);
        const inn = mine(e.target);
        if (!out && !inn) continue;
        if (out && inn && city) continue; // calls inside the selected city are not drawn
        const path = callPath(map, e);
        if (!path || path.length < 2) continue;
        const color = out ? OUT_COLOR : IN_COLOR;
        const mesh = new THREE.Mesh(
          ribbon(path, 0.16, 0.12 + (out ? 0 : 0.02)),
          new THREE.MeshBasicMaterial({ color, side: THREE.DoubleSide }),
        );
        highlight.add(mesh, arrowAt(path, color, 0.16, 0.22));
        touched.add(map.buildingOf.get(out ? e.target : e.source) ?? "");
      }
      dimAll(true);
      glass(new Set([...ownBuildings, ...touched]));
      for (const b of ownBuildings) {
        const m = buildingMesh.get(b);
        if (m) (m.material as THREE.MeshLambertMaterial).emissive.set("#1e3a8a");
        if (!city) buildingLabels.get(b) && (buildingLabels.get(b)!.visible = true);
      }
      if (city) city.buildings.forEach((b) => (buildingLabels.get(b.id)!.visible = true));
      for (const t of touched) buildingLabels.get(t) && (buildingLabels.get(t)!.visible = true);
    };

    // camera flights
    let flight: { from: THREE.Vector3; to: THREE.Vector3; camFrom: THREE.Vector3; camTo: THREE.Vector3; t: number } | null = null;
    const flyTo = (to: string) => {
      const target = new THREE.Vector3(cx, 0, cz);
      let dist = fitDistance();
      let top = false;
      if (to === "top") top = true;
      else if (to !== "home") {
        const c = map.cityById.get(to);
        const b = map.buildingById.get(map.buildingOf.get(to) ?? to);
        if (c) {
          target.set(c.x + c.w / 2, 0, c.z + c.d / 2);
          dist = Math.max(c.w, c.d) * 1.8 + 8;
        } else if (b) {
          target.set(b.x, 0, b.z);
          dist = 40;
        } else return;
      }
      const dir = top
        ? new THREE.Vector3(0, 1, 0.001).normalize()
        : to === "home"
          ? homeDir.clone()
          : camera.position.clone().sub(controls.target).normalize();
      if (!top && dir.y < 0.7) dir.set(dir.x * 0.5, 0.85, dir.z * 0.5).normalize();
      flight = {
        from: controls.target.clone(),
        to: target,
        camFrom: camera.position.clone(),
        camTo: target.clone().addScaledVector(dir, dist),
        t: 0,
      };
    };
    api.current = { setSelection, fly: flyTo };

    // picking: click selects, drag does not
    const ray = new THREE.Raycaster();
    let down: [number, number] | null = null;
    const pick = (ev: PointerEvent) => {
      const r = renderer.domElement.getBoundingClientRect();
      ray.setFromCamera(
        new THREE.Vector2(((ev.clientX - r.left) / r.width) * 2 - 1, -((ev.clientY - r.top) / r.height) * 2 + 1),
        camera,
      );
      const hit = ray.intersectObjects(pickable, false)[0];
      return (hit?.object.userData.select as Selection) ?? null;
    };
    const onDown = (ev: PointerEvent) => (down = [ev.clientX, ev.clientY]);
    const onUp = (ev: PointerEvent) => {
      if (!down || Math.hypot(ev.clientX - down[0], ev.clientY - down[1]) > 4) return;
      onSelectRef.current(pick(ev));
    };
    const onDbl = (ev: MouseEvent) => {
      const s = pick(ev as PointerEvent);
      if (s?.kind === "node") flyTo(s.id);
    };
    const tip = document.createElement("div");
    tip.className = "tip";
    el.appendChild(tip);
    const roadList = [...roadMeshes.values()].map((objs) => objs[0]);
    let hovered: string | null = null;
    const onMove = (ev: PointerEvent) => {
      if (ev.buttons) return;
      const r = renderer.domElement.getBoundingClientRect();
      ray.setFromCamera(
        new THREE.Vector2(((ev.clientX - r.left) / r.width) * 2 - 1, -((ev.clientY - r.top) / r.height) * 2 + 1),
        camera,
      );
      ray.params.Line = { threshold: 0.2 };
      const hit = ray.intersectObjects(roadList, false)[0];
      const id = (hit?.object.userData.select as Selection)?.id ?? null;
      if (id === hovered) {
        if (id) tip.style.transform = `translate(${ev.clientX - r.left + 14}px, ${ev.clientY - r.top + 14}px)`;
        return;
      }
      hovered = id;
      if (!id) {
        tip.style.display = "none";
        if (!currentSelection) setSelection(null);
        return;
      }
      const road = map.roads.find((x) => x.id === id)!;
      const a = map.cityById.get(road.source)!;
      const b = map.cityById.get(road.target)!;
      tip.textContent = `${a.district === b.district ? a.label : a.id} → ${a.district === b.district ? b.label : b.id} · ${road.edges.length} ${road.kind === "imports" ? "imports" : road.edges.length === 1 ? "call" : "calls"}`;
      tip.style.display = "block";
      tip.style.transform = `translate(${ev.clientX - r.left + 14}px, ${ev.clientY - r.top + 14}px)`;
      if (!currentSelection) {
        for (const [rid, objs] of roadMeshes) {
          for (const o of objs) {
            const mat = (o as THREE.Mesh).material as THREE.MeshBasicMaterial;
            mat.opacity = rid === id ? 1 : 0.1;
          }
        }
      }
    };
    renderer.domElement.addEventListener("pointermove", onMove);
    renderer.domElement.addEventListener("pointerleave", () => {
      tip.style.display = "none";
      hovered = null;
      if (!currentSelection) setSelection(null);
    });
    renderer.domElement.addEventListener("pointerdown", onDown);
    renderer.domElement.addEventListener("pointerup", onUp);
    renderer.domElement.addEventListener("dblclick", onDbl);

    const resize = () => {
      const w = el.clientWidth;
      const h = el.clientHeight;
      renderer.setSize(w, h);
      labels.setSize(w, h);
      camera.aspect = w / Math.max(h, 1);
      camera.updateProjectionMatrix();
    };
    const ro = new ResizeObserver(resize);
    ro.observe(el);
    resize();
    home();

    let frame = 0;
    const loop = () => {
      frame = requestAnimationFrame(loop);
      if (flight) {
        flight.t = Math.min(1, flight.t + 0.06);
        const k = 1 - (1 - flight.t) ** 3;
        controls.target.lerpVectors(flight.from, flight.to, k);
        camera.position.lerpVectors(flight.camFrom, flight.camTo, k);
        if (flight.t >= 1) flight = null;
      }
      controls.update();
      renderer.render(scene, camera);
      labels.render(scene, camera);
    };
    loop();

    return () => {
      cancelAnimationFrame(frame);
      ro.disconnect();
      controls.dispose();
      renderer.dispose();
      scene.traverse((o) => {
        const m = o as THREE.Mesh;
        m.geometry?.dispose?.();
      });
      el.innerHTML = "";
      api.current = null;
    };
  }, [map, index]);

  useEffect(() => {
    api.current?.setSelection(selection);
  }, [selection, map]);

  useEffect(() => {
    if (fly) api.current?.fly(fly.to);
  }, [fly]);

  return <div className="scene" ref={box} />;
}
