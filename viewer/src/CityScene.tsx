import { useEffect, useRef } from "react";
import * as THREE from "three";
import { type Category, FINDING_COLOR, flaggedPlaces, markers } from "./findings";

/** Module signs of flagged modules: the building labels' deeper shades, so white text reads. */
const FLAG_SIGN: Record<Category, string> = { malicious: "#c62828", bug: "#c46a0a", logic: "#9a7800" };
import { impactView } from "./impact";
import { traceView } from "./trace";
import type { LiveTrace } from "./monitor";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { RoomEnvironment } from "three/examples/jsm/environments/RoomEnvironment.js";
import { Line2 } from "three/examples/jsm/lines/Line2.js";
import { LineGeometry } from "three/examples/jsm/lines/LineGeometry.js";
import { LineMaterial } from "three/examples/jsm/lines/LineMaterial.js";
import { TessellateModifier } from "three/examples/jsm/modifiers/TessellateModifier.js";
import { CELL, callPath, simplify, type City, type CityMap, type Pt, type Road } from "./city";
import type { Index } from "./model";
import type { GEdge } from "./types";
import { THEMES, type Shape, type ThemeName } from "./theme";
import { SWIPE, zoneOf } from "./swipe";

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
  /** Less view: signs ranked by how much the rest of the repo uses them (fewer at once), and a
   *  selection fades everything it doesn't touch and drops the unrelated signs. */
  less: boolean;
  /** Outside libraries are on the map (the globe always shows them, greyed until this is on). */
  libraries: boolean;
  /** Icons over the places with security findings (red) and likely bugs (orange). */
  showFindings: boolean;
  /** With nothing selected, light up what a diff changed and what depends on it. */
  showImpact: boolean;
  /** Show a recorded run: where time went, and the call at `traceStep` playing. */
  showTrace: boolean;
  traceStep: number | null;
  /** Resting on a building for a moment: its id and the pointer, for the neighbourhood mini-map. */
  onPeek?: (p: { id: string; x: number; y: number } | null) => void;
  /** Places that answer the question in the search bar: lit up, the rest faded, while
   *  nothing is selected. */
  marked?: string[];
  /** Places already opened: shown a little fainter, so the unread parts stand out. */
  visited?: string[];
  /** Where the tour starts: a pin on the map. Pressing its sign calls onStartPin. */
  startPin?: string | null;
  onStartPin?: () => void;
  /** Width of the panels over the left and right edges, so the view centres between them. */
  insets: { left: number; right: number };
  /** The sky monitor: true glides the camera up to face it, false back down to the board. */
  atMonitor?: boolean;
  /** Swiping between the board and the monitor (flat board only): called when a swipe settles. */
  onLook?: (up: boolean) => void;
  /** What the monitor's screen shows, seen from the board: the run's last lines. */
  screen?: { lines: string[]; status: string };
  /** The live run on the board: places in call order (each lights briefly), and the red chains. */
  live?: LiveTrace | null;
}

// heights of the flat layers, low to high; the depth buffer is logarithmic so these small
// gaps stay apart at any zoom and nothing flickers
const Y = { ground: -0.03, plate: 0, street: 0.01, plot: 0.03, road: 0.05, block: 0.06, text: 0.075, base: 0.08, flow: 0.18 };

/** A glass globe for the day map: sky cyan, clearer where you look straight through it and
 *  brighter toward its rim, with a soft highlight from the sun at the upper left. */
function glassMaterial(tint: string) {
  const c = new THREE.Color(tint);
  return new THREE.ShaderMaterial({
    uniforms: { tint: { value: new THREE.Vector3(c.r, c.g, c.b) } },
    vertexShader: `
      #include <common>
      #include <logdepthbuf_pars_vertex>
      varying vec3 vN; varying vec3 vV;
      void main() {
        vec4 mv = modelViewMatrix * vec4(position, 1.0);
        vN = normalize(normalMatrix * normal);
        vV = normalize(-mv.xyz);
        gl_Position = projectionMatrix * mv;
        #include <logdepthbuf_vertex>
      }`,
    fragmentShader: `
      #include <common>
      #include <logdepthbuf_pars_fragment>
      uniform vec3 tint; varying vec3 vN; varying vec3 vV;
      void main() {
        #include <logdepthbuf_fragment>
        vec3 n = normalize(vN); vec3 v = normalize(vV);
        float facing = clamp(dot(n, v), 0.0, 1.0);
        float rim = pow(1.0 - facing, 2.5);
        vec3 sun = normalize(vec3(-0.5, 0.8, 0.6));
        float spec = pow(max(dot(reflect(-sun, n), v), 0.0), 90.0);
        float sheen = pow(max(dot(reflect(-sun, n), v), 0.0), 8.0) * 0.12;
        vec3 col = tint * (0.78 + 0.22 * facing);
        col = mix(col, vec3(0.92, 0.98, 1.0), rim * 0.65);
        col += vec3(1.0) * (spec * 0.85 + sheen);
        gl_FragColor = vec4(col, 0.55 + 0.4 * rim);
        #include <colorspace_fragment>
      }`,
    transparent: true,
    depthWrite: false,
  });
}

/** The icon over a place with findings: a red warning sign for malicious code, an orange bug
 *  for likely bugs, a yellow question mark for logic errors. Drawn once per kind and shared. */
const iconTex = new Map<string, THREE.CanvasTexture>();
function findingIcon(kind: Category) {
  const hit = iconTex.get(kind);
  if (hit) return hit;
  const c = document.createElement("canvas");
  c.width = c.height = 128;
  const g = c.getContext("2d")!;
  g.shadowColor = "rgba(0,0,0,0.45)";
  g.shadowBlur = 8;
  g.shadowOffsetY = 3;
  if (kind === "logic") {
    g.fillStyle = FINDING_COLOR.logic;
    g.beginPath();
    g.arc(64, 64, 54, 0, Math.PI * 2);
    g.fill();
    g.shadowColor = "transparent";
    g.lineWidth = 5;
    g.strokeStyle = "#fffbe8";
    g.stroke();
    g.fillStyle = "#3a2e06";
    g.font = "900 70px system-ui, sans-serif";
    g.textAlign = "center";
    g.fillText("?", 64, 89);
  } else if (kind === "malicious") {
    g.fillStyle = FINDING_COLOR.malicious;
    g.beginPath();
    g.moveTo(64, 10);
    g.lineTo(120, 110);
    g.lineTo(8, 110);
    g.closePath();
    g.fill();
    g.shadowColor = "transparent";
    g.lineWidth = 5;
    g.strokeStyle = "#fff4f0";
    g.stroke();
    g.fillStyle = "#ffffff";
    g.font = "900 64px system-ui, sans-serif";
    g.textAlign = "center";
    g.fillText("!", 64, 96);
  } else {
    g.fillStyle = FINDING_COLOR.bug;
    g.beginPath();
    g.arc(64, 64, 54, 0, Math.PI * 2);
    g.fill();
    g.shadowColor = "transparent";
    g.lineWidth = 5;
    g.strokeStyle = "#fff6ea";
    g.stroke();
    // a little bug: body, head and legs
    g.fillStyle = "#3a2006";
    g.strokeStyle = "#3a2006";
    g.lineWidth = 5;
    g.lineCap = "round";
    for (const y of [52, 66, 80]) {
      g.beginPath();
      g.moveTo(40, y - 6);
      g.lineTo(88, y + 6);
      g.moveTo(88, y - 6);
      g.lineTo(40, y + 6);
      g.stroke();
    }
    g.beginPath();
    g.ellipse(64, 70, 17, 24, 0, 0, Math.PI * 2);
    g.fill();
    g.beginPath();
    g.arc(64, 40, 10, 0, Math.PI * 2);
    g.fill();
  }
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  iconTex.set(kind, tex);
  return tex;
}

/** The sky, drawn behind everything by the GPU: an eased vertical fade computed for every
 *  pixel, under a slow, drifting fog of colour (Vanta.js's FOG effect, slowed right down and
 *  tinted: soft cloud by day, a faint nebula behind the stars at night), with fresh per-pixel
 *  dither so the dark sky shows no bands or lines. */
const FOG = {
  day: { low: "#ffffff", mid: "#e4eef6", high: "#c3dbeb", strength: 0.5 },
  night: { low: "#1b2a52", mid: "#2a2150", high: "#12395e", strength: 0.42 },
};
function skyMesh(top: string, horizon: string, night: boolean) {
  const srgb = (hex: string) => {
    const c = new THREE.Color(hex).convertLinearToSRGB();
    return new THREE.Vector3(c.r, c.g, c.b);
  };
  const fog = night ? FOG.night : FOG.day;
  const mat = new THREE.ShaderMaterial({
    uniforms: {
      top: { value: srgb(top) },
      horizon: { value: srgb(horizon) },
      lowlight: { value: srgb(fog.low) },
      midtone: { value: srgb(fog.mid) },
      highlight: { value: srgb(fog.high) },
      strength: { value: fog.strength },
      aspect: { value: 1.6 },
      time: { value: 0 },
    },
    vertexShader: `
      varying vec2 vUv;
      void main() { vUv = uv; gl_Position = vec4(position.xy, 1.0, 1.0); }`,
    // the fog: Vanta.js FOG (MIT, Teng Bao), after The Book of Shaders ch. 13 (Patricio Gonzalez
    // Vivo); value noise after Morgan McGuire. Five octaves instead of six, to spare the GPU.
    fragmentShader: `
      uniform vec3 top; uniform vec3 horizon; uniform vec3 lowlight; uniform vec3 midtone; uniform vec3 highlight;
      uniform float strength; uniform float aspect; uniform float time;
      varying vec2 vUv;
      float hash(vec2 p) { return fract(sin(dot(p, vec2(12.9898, 78.233))) * 43758.5453); }
      float random(in vec2 st) { return fract(sin(dot(st.xy, vec2(0.129898, 0.78233))) * 437.585453123); }
      float noise(in vec2 st) {
        vec2 i = floor(st); vec2 f = fract(st);
        float a = random(i); float b = random(i + vec2(1.0, 0.0));
        float c = random(i + vec2(0.0, 1.0)); float d = random(i + vec2(1.0, 1.0));
        vec2 u = f * f * (3.0 - 2.0 * f);
        return mix(a, b, u.x) + (c - a) * u.y * (1.0 - u.x) + (d - b) * u.x * u.y;
      }
      float fbm(in vec2 st) {
        float v = 0.0; float a = 0.6;
        mat2 rot = mat2(cos(0.5), sin(0.5), -sin(0.5), cos(0.5));
        for (int i = 0; i < 5; ++i) { v += a * noise(st); st = rot * st * 2.0 + vec2(100.0); a *= 0.4; }
        return v;
      }
      void main() {
        float t = smoothstep(0.0, 1.0, 1.0 - vUv.y);
        vec3 base = mix(top, horizon, t);
        vec2 st = vec2(vUv.x * aspect * 0.7, vUv.y) * 3.0;
        vec2 q = vec2(fbm(st), fbm(st + vec2(1.0)));
        vec2 r = vec2(fbm(st + q + vec2(1.7, 9.2) + 0.15 * time), fbm(st + q + vec2(8.3, 2.8) + 0.126 * time));
        float f = fbm(st + r);
        vec3 col = mix(base, lowlight, clamp(f * f * 4.0, 0.0, 1.0));
        col = mix(col, midtone, clamp(length(q), 0.0, 1.0) * 0.5);
        col = mix(col, highlight, clamp(length(r.x), 0.0, 1.0) * 0.5);
        float shape = f * f * f + 0.6 * f * f + 0.5 * f;
        vec3 sky = mix(base, col, clamp(shape * strength, 0.0, 1.0));
        // triangular dither of about one 8-bit step: hides the steps of a slow, dark fade
        float n = hash(gl_FragCoord.xy) + hash(gl_FragCoord.yx + 17.17) - 1.0;
        gl_FragColor = vec4(sky + n / 255.0, 1.0);
      }`,
    depthTest: false,
    depthWrite: false,
  });
  const mesh = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), mat);
  mesh.frustumCulled = false;
  mesh.renderOrder = -1000;
  return { mesh, time: mat.uniforms.time, aspect: mat.uniforms.aspect };
}

/** Stars as crisp points at infinity (they follow the camera), not pixels in a stretched image. */
function starField(radius: number) {
  const sprite = document.createElement("canvas");
  sprite.width = sprite.height = 32;
  const sg = sprite.getContext("2d")!;
  const rg = sg.createRadialGradient(16, 16, 0, 16, 16, 16);
  rg.addColorStop(0, "rgba(255,255,255,1)");
  rg.addColorStop(0.45, "rgba(255,255,255,1)");
  rg.addColorStop(0.7, "rgba(255,255,255,0.35)");
  rg.addColorStop(1, "rgba(255,255,255,0)");
  sg.fillStyle = rg;
  sg.fillRect(0, 0, 32, 32);
  const map = new THREE.CanvasTexture(sprite);
  let seed = 7;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  const group = new THREE.Group();
  for (const [count, size, color] of [
    [900, 1.6, "#c9d6ec"],
    [260, 2.3, "#e4ecfa"],
    [40, 3.2, "#ffffff"],
  ] as const) {
    const pos: number[] = [];
    for (let i = 0; i < count; i++) {
      const z = rnd() * 2 - 1;
      const t = rnd() * Math.PI * 2;
      const r = Math.sqrt(1 - z * z);
      pos.push(r * Math.cos(t) * radius, z * radius, r * Math.sin(t) * radius);
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3));
    const mat = new THREE.PointsMaterial({
      size: size * Math.min(window.devicePixelRatio, 2),
      sizeAttenuation: false,
      map,
      color,
      transparent: true,
      depthWrite: false,
    });
    const pts = new THREE.Points(geo, mat);
    pts.renderOrder = -10;
    pts.frustumCulled = false;
    group.add(pts);
  }
  return group;
}

/** Text painted flat on the ground, so it scales with the map and never piles up. */
function groundText(text: string, maxW: number, maxH: number, color: string, weight = 600) {
  const canvas = document.createElement("canvas");
  const ctx = canvas.getContext("2d")!;
  let px = 96;
  const font = () => `${weight} ${px}px "Nunito Variable", Nunito, ui-rounded, system-ui, sans-serif`;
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

/** A rare visitor far off in the sky: a tiny bird by day (two wing poses), a small ship by
 *  night. Drawn small and soft so it reads as background, never as something to look at. */
function skyVisitor(night: boolean) {
  const frames = [0, 1].map((f) => {
    const c = document.createElement("canvas");
    c.width = 64;
    c.height = 32;
    const g = c.getContext("2d")!;
    g.lineCap = "round";
    g.lineJoin = "round";
    if (night) {
      // a slim ship: a hull, a fin and one dim engine light
      g.fillStyle = "#aeb8c8";
      g.beginPath();
      g.moveTo(8, 17);
      g.lineTo(46, 13);
      g.lineTo(58, 16);
      g.lineTo(46, 19);
      g.closePath();
      g.fill();
      g.beginPath();
      g.moveTo(14, 16);
      g.lineTo(22, 8);
      g.lineTo(26, 15);
      g.fill();
      g.fillStyle = f ? "#ffd9a0" : "#ffc778";
      g.beginPath();
      g.arc(8, 17, 2.4, 0, Math.PI * 2);
      g.fill();
    } else {
      // a bird as two soft curves, wings up or level
      g.strokeStyle = "#3a4450";
      g.lineWidth = 3;
      const lift = f ? -9 : -2;
      g.beginPath();
      g.moveTo(10, 18 + lift * 0.3);
      g.quadraticCurveTo(20, 16 + lift, 32, 19);
      g.quadraticCurveTo(44, 16 + lift, 54, 18 + lift * 0.3);
      g.stroke();
    }
    const t = new THREE.CanvasTexture(c);
    t.colorSpace = THREE.SRGBColorSpace;
    return t;
  });
  const mat = new THREE.MeshBasicMaterial({ map: frames[0], transparent: true, opacity: 0, depthTest: false, depthWrite: false, fog: false });
  const mesh = new THREE.Mesh(new THREE.PlaneGeometry(1, 0.5), mat);
  mesh.frustumCulled = false;
  mesh.renderOrder = -899;
  mesh.visible = false;
  mesh.userData.frames = frames;
  return mesh;
}

/** The sun, by day only: a soft yellow disc with a calm, friendly face (closed, smiling eyes
 *  and rosy cheeks) and gentle rays that turn very slowly behind it. It is a rare visitor: now and then it fades into the top right of the view, stays a while and
 *  goes. Two planes: the rays, then the face over them. */
/** Where the sun sits on screen, as a share of the half-width and half-height from the centre:
 *  the very top right of the map's view (the right panel covers the far right). */
const SUN_AT = [0.62, 0.8] as const;
function skySun() {
  const S = 512;
  const mk = (draw: (g: CanvasRenderingContext2D) => void) => {
    const c = document.createElement("canvas");
    c.width = c.height = S;
    draw(c.getContext("2d")!);
    const t = new THREE.CanvasTexture(c);
    t.colorSpace = THREE.SRGBColorSpace;
    t.anisotropy = 4;
    return t;
  };
  const m = S / 2;
  const rays = mk((g) => {
    // a wide warm haze, then twelve soft rounded rays
    const haze = g.createRadialGradient(m, m, S * 0.12, m, m, m);
    haze.addColorStop(0, "rgba(255, 226, 120, 0.55)");
    haze.addColorStop(0.45, "rgba(255, 222, 120, 0.18)");
    haze.addColorStop(1, "rgba(255, 222, 120, 0)");
    g.fillStyle = haze;
    g.fillRect(0, 0, S, S);
    g.translate(m, m);
    for (let i = 0; i < 12; i++) {
      g.rotate(Math.PI / 6);
      const r = g.createLinearGradient(0, S * 0.2, 0, S * 0.47);
      r.addColorStop(0, "rgba(255, 214, 90, 0.75)");
      r.addColorStop(1, "rgba(255, 214, 90, 0)");
      g.fillStyle = r;
      g.beginPath();
      g.moveTo(-S * 0.045, S * 0.2);
      g.quadraticCurveTo(0, S * 0.52, S * 0.045, S * 0.2);
      g.closePath();
      g.fill();
    }
  });
  const face = mk((g) => {
    const R = S * 0.21;
    const disc = g.createRadialGradient(m - R * 0.3, m - R * 0.35, R * 0.1, m, m, R);
    disc.addColorStop(0, "#fff3b0");
    disc.addColorStop(0.6, "#ffd95a");
    disc.addColorStop(1, "#f6c23e");
    g.shadowColor = "rgba(255, 210, 80, 0.9)";
    g.shadowBlur = S * 0.05;
    g.fillStyle = disc;
    g.beginPath();
    g.arc(m, m, R, 0, Math.PI * 2);
    g.fill();
    g.shadowBlur = 0;
    // rosy cheeks
    g.fillStyle = "rgba(240, 140, 110, 0.32)";
    for (const sx of [-1, 1]) {
      g.beginPath();
      g.ellipse(m + sx * R * 0.52, m + R * 0.2, R * 0.16, R * 0.1, 0, 0, Math.PI * 2);
      g.fill();
    }
    // closed, smiling eyes and a small smile, in a soft warm brown
    g.strokeStyle = "rgba(140, 88, 30, 0.85)";
    g.lineCap = "round";
    g.lineWidth = R * 0.07;
    for (const sx of [-1, 1]) {
      g.beginPath();
      g.arc(m + sx * R * 0.34, m - R * 0.08, R * 0.13, Math.PI * 1.1, Math.PI * 1.9);
      g.stroke();
    }
    g.beginPath();
    g.arc(m, m + R * 0.12, R * 0.3, Math.PI * 0.18, Math.PI * 0.82);
    g.stroke();
  });
  const plane = (map: THREE.Texture, order: number) => {
    const mat = new THREE.MeshBasicMaterial({ map, transparent: true, opacity: 0, depthTest: true, depthWrite: false, fog: false });
    const mesh = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), mat);
    mesh.frustumCulled = false;
    mesh.renderOrder = order;
    return mesh;
  };
  const group = new THREE.Group();
  const rayMesh = plane(rays, -902);
  const faceMesh = plane(face, -901);
  group.add(rayMesh, faceMesh);
  group.userData = { rays: rayMesh, face: faceMesh };
  return group;
}

/** The name in the sky, made of cloud: wisps smeared along the wind and torn in places, so it
 *  reads as cloud first and as a word on a second look. Drawn again once the font has loaded. */
const SKY_FONT = '900 170px "Nunito Variable", Nunito, ui-rounded, sans-serif';
function skyTitle(word: string, color: string, opacity: number) {
  const canvas = document.createElement("canvas");
  const ctx = canvas.getContext("2d")!;
  const draw = () => {
    ctx.font = SKY_FONT;
    const w = Math.ceil(ctx.measureText(word).width) + 380;
    canvas.width = w;
    canvas.height = 340;
    const x = w / 2;
    const y = 176;
    ctx.font = SKY_FONT;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillStyle = color;
    // wisps, not type: the word smeared sideways many times over, very soft, so it reads as a
    // drift of cloud first and as a word only on a second look
    let seed = 11;
    const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647 - 0.5);
    ctx.filter = "blur(18px)";
    ctx.globalAlpha = 0.13;
    for (let i = 0; i < 22; i++) ctx.fillText(word, x + rnd() * 70, y + rnd() * 26);
    // long thin streaks, stretched along the wind
    ctx.save();
    ctx.translate(x, y);
    ctx.scale(1.18, 0.55);
    ctx.filter = "blur(12px)";
    ctx.globalAlpha = 0.12;
    for (let i = 0; i < 8; i++) ctx.fillText(word, rnd() * 90, rnd() * 40);
    ctx.restore();
    ctx.filter = "blur(7px)";
    ctx.globalAlpha = 0.2;
    for (let i = 0; i < 5; i++) ctx.fillText(word, x + rnd() * 16, y + rnd() * 10);
    // torn here and there, so the sky shows through in patches
    ctx.globalCompositeOperation = "destination-out";
    ctx.filter = "none";
    for (let i = 0; i < 70; i++) {
      const px = x + rnd() * canvas.width;
      const py = y + rnd() * canvas.height * 0.8;
      const r = 14 + (rnd() + 0.5) * 34;
      const g = ctx.createRadialGradient(px, py, 0, px, py, r);
      g.addColorStop(0, "rgba(0,0,0,0.45)");
      g.addColorStop(1, "rgba(0,0,0,0)");
      ctx.globalAlpha = 1;
      ctx.fillStyle = g;
      ctx.fillRect(px - r, py - r, r * 2, r * 2);
    }
    ctx.fillStyle = color;
    // a faint shade along the underside, like a cloud's belly
    ctx.globalCompositeOperation = "source-atop";
    ctx.filter = "blur(14px)";
    ctx.globalAlpha = 0.14;
    ctx.fillStyle = "#7d8fa6";
    ctx.fillText(word, x, y + 26);
    ctx.globalCompositeOperation = "source-over";
    ctx.filter = "none";
    ctx.globalAlpha = 1;
  };
  draw();
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 8;
  // depth-tested so anything nearer, the monitor above all, hides it: it always passes behind
  const mat = new THREE.MeshBasicMaterial({ map: tex, transparent: true, opacity: 0, depthTest: true, depthWrite: false, fog: false });
  const mesh = new THREE.Mesh(new THREE.PlaneGeometry(1, canvas.height / canvas.width), mat);
  mesh.userData.full = opacity;
  const redraw = () => {
    draw();
    mesh.geometry.dispose();
    mesh.geometry = new THREE.PlaneGeometry(1, canvas.height / canvas.width);
    tex.needsUpdate = true;
  };
  document.fonts?.load(SKY_FONT, word).then(redraw).catch(() => undefined);
  mesh.frustumCulled = false;
  mesh.renderOrder = -900; // in front of the sky, behind everything on the map
  return mesh;
}

/** Text cut into the board: a darker shade of the board with a light lower lip, like an engraving. */
function engravedText(text: string, maxW: number, maxH: number, dark: string, lip: string) {
  const canvas = document.createElement("canvas");
  const ctx = canvas.getContext("2d")!;
  const px = 120;
  const font = `700 ${px}px "Fraunces Variable", Georgia, serif`;
  ctx.font = font;
  canvas.width = Math.ceil(ctx.measureText(text).width) + 16;
  canvas.height = Math.ceil(px * 1.35);
  ctx.font = font;
  ctx.textBaseline = "middle";
  ctx.fillStyle = lip;
  ctx.fillText(text, 8, canvas.height / 2 + 3);
  ctx.fillStyle = dark;
  ctx.fillText(text, 8, canvas.height / 2);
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
  const mesh = new THREE.Mesh(new THREE.PlaneGeometry(w, h), new THREE.MeshBasicMaterial({ map: tex, transparent: true, depthWrite: false }));
  mesh.rotation.x = -Math.PI / 2;
  mesh.userData.size = [w, h];
  return mesh;
}

/** One material of a building, with the colour it goes back to. */
interface Part {
  mat: THREE.MeshLambertMaterial;
  base: THREE.Color;
  ground: boolean;
}

/** How steeply the opening view looks down at the flat board, in degrees: flat enough that the
 *  sky monitor, well above the board, shows at the top. */
const HOME_TILT = 22;
const SIGN_POST = 16; // px from a sign to the ground it stands on

/** A screen-space label: always the same size on screen, placed so labels never overlap. */
interface Lab {
  /** the tour's start pin */
  pin?: boolean;
  /** the module a city sign belongs to */
  id?: string;
  /** a module's sign (thinned out and made smaller on big repos) */
  city?: boolean;
  el: HTMLDivElement;
  at: THREE.Vector3;
  normal: THREE.Vector3;
  pri: number;
  on: boolean;
  w: number;
  h: number;
  /** A sign on a post (districts and cities): always sits above its spot, post down to it. */
  sign: boolean;
  /** a module sign hidden because a bigger place's sign covers it (decided when the view rests) */
  covered?: boolean;
}

export function CityScene({ map, index, selection, fly, onSelect, theme, shape, less, libraries, showFindings, showImpact, showTrace, traceStep, onPeek, insets, startPin = null, onStartPin, marked = [], visited = [], atMonitor = false, onLook, screen = undefined, live = null }: Props) {
  const box = useRef<HTMLDivElement>(null);
  const api = useRef<{
    setSelection: (s: Selection) => void;
    setImpact: (on: boolean) => void;
    setTrace: (on: boolean) => void;
    setLess: (on: boolean) => void;
    setMarked: (ids: string[]) => void;
    setTraceStep: (i: number | null) => void;
    fly: (to: string) => void;
    resize: () => void;
    lookUp: () => void;
    lookDown: () => void;
    setMonitor: (lines: string[], status: string) => void;
    liveHit: (place: string) => void;
    setLiveRed: (places: Set<string>) => void;
  } | null>(null);
  const onSelectRef = useRef(onSelect);
  onSelectRef.current = onSelect;
  const onStartPinRef = useRef(onStartPin);
  onStartPinRef.current = onStartPin;
  const selectionRef = useRef(selection);
  selectionRef.current = selection;
  const markedRef = useRef(marked);
  const visitedRef = useRef(visited);
  visitedRef.current = visited; // read on the next selection, which always comes with a new visit
  const lessRef = useRef(less);
  lessRef.current = less;
  const impactRef = useRef(showImpact);
  impactRef.current = showImpact;
  const onPeekRef = useRef(onPeek);
  onPeekRef.current = onPeek;
  const traceRef = useRef(showTrace);
  traceRef.current = showTrace;
  const stepRef = useRef(traceStep);
  stepRef.current = traceStep;
  const insetsRef = useRef(insets);
  insetsRef.current = insets;
  const atMonitorRef = useRef(atMonitor);
  const onLookRef = useRef(onLook);
  onLookRef.current = onLook;
  atMonitorRef.current = atMonitor;
  const screenRef = useRef(screen);
  screenRef.current = screen;

  useEffect(() => {
    const el = box.current!;
    const T = THEMES[theme];
    const sphere = shape === "sphere";
    const bg = new THREE.Color(T.fade ?? T.ground); // what dimmed things fade toward
    const ink = (hex: string) =>
      theme === "dark" ? new THREE.Color(hex).lerp(new THREE.Color("#ffffff"), 0.3) : new THREE.Color(hex).multiplyScalar(0.5);

    const renderer = new THREE.WebGLRenderer({ antialias: true, logarithmicDepthBuffer: true });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    el.appendChild(renderer.domElement);
    const layer = document.createElement("div");
    layer.className = "labels";
    el.appendChild(layer);

    const scene = new THREE.Scene();
    // polished things need something to reflect: a soft studio room, used by the monitor's metal
    // and the night board's glossy black glass only
    const pmrem = new THREE.PMREMGenerator(renderer);
    const studio = new RoomEnvironment();
    const shine = pmrem.fromScene(studio, 0.03).texture;
    studio.dispose();
    pmrem.dispose();
    const sky = skyMesh(T.skyTop, T.skyHorizon, !!T.station);
    scene.add(sky.mesh);
    // the tool's name, high in the sky: out of sight until you tilt the view right up
    const skyWord = skyTitle("Understanding", theme === "dark" ? "#c9d6e6" : "#ffffff", theme === "dark" ? 0.5 : 0.9);
    // over the flat board the word drifts round a great loop high in the sky, once every four
    // minutes, passing behind you too; it starts on the far side, in view
    let ringAngle = 0;
    let ringY: number | null = null;
    const skyTmp = new THREE.Vector3();
    const skyTmp2 = new THREE.Vector3();
    scene.add(skyWord);
    // by day, a sun far off in the sky, out of sight until you look up
    const daySun = theme === "dark" ? null : skySun();
    if (daySun) scene.add(daySun);
    let sunSpin = 0;
    // "#sun" in the address brings it straight away, for checking how it looks
    let sunIn = location.hash.includes("sun") ? 0.1 : 40 + Math.random() * 140;
    let sunShow = 0;
    let sunFade = 0;
    let sunY: number | null = null;
    // very rarely something crosses the far sky: a bird by day, a ship by night. Never when the
    // person has asked their system for less motion.
    const visitor = skyVisitor(theme === "dark");
    scene.add(visitor);
    const calm = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
    const nextVisit = () => 180 + Math.random() * 240; // every 3 to 7 minutes
    // "#visit" in the address shows one straight away, for checking how it looks
    let visitIn = location.hash.includes("visit") ? 1 : 60 + Math.random() * 120;
    let visit: { t: number; dur: number; from: number; dir: number; el: number } | null = null;
    const skyFwd = new THREE.Vector3();
    scene.add(new THREE.HemisphereLight("#fffaf0", theme === "dark" ? "#2a2620" : "#b9b4a6", theme === "dark" ? 1.6 : 1.85));

    // ---- geometry of the ground: flat board or a globe ----------------------------------------
    const cx = map.width / 2;
    const cz = map.depth / 2;
    const span = Math.max(map.width, map.depth, 20);
    // On the globe the map wraps east-west round the equator, like land on a globe: the
    // repo's own code faces you, the outside libraries (east of the highway) sit on the far
    // side. North stays up, so buildings and names never turn sideways.
    const inner = map.cities.filter((c) => !c.external);
    const xm = inner.length ? (Math.min(...inner.map((c) => c.x)) + Math.max(...inner.map((c) => c.x + c.w))) / 2 : cx;
    const R = Math.max((map.width + span * 0.12) / (2 * Math.PI), map.depth / (0.6 * Math.PI), 8);
    const centre = new THREE.Vector3(cx, 0, cz);
    /** Flat map coordinates (x east, y up, z south) to the scene: identity, or onto the globe. */
    const W = (x: number, y: number, z: number) => {
      if (!sphere) return new THREE.Vector3(x, y, z);
      const lon = (x - xm) / R;
      const lat = -(z - cz) / R;
      const r = R + y;
      return new THREE.Vector3(
        cx + r * Math.cos(lat) * Math.sin(lon),
        r * Math.sin(lat),
        cz + r * Math.cos(lat) * Math.cos(lon),
      );
    };
    const normalAt = (x: number, z: number) =>
      sphere ? W(x, 0, z).sub(centre).normalize() : new THREE.Vector3(0, 1, 0);

    const camera = new THREE.PerspectiveCamera(40, 1, 0.1, span * 20);
    const stars = T.station ? starField(span * 12) : null;
    if (stars) scene.add(stars);
    scene.add(camera);
    const sun = new THREE.DirectionalLight("#fff4e0", theme === "dark" ? 1.1 : 1.3);
    sun.position.set(-0.5, 0.8, 0.4); // relative to the camera, so the side in view is lit
    camera.add(sun);
    const controls = new OrbitControls(camera, renderer.domElement);
    controls.enableDamping = true;
    controls.dampingFactor = 0.08;
    controls.rotateSpeed = 0.6;
    controls.zoomSpeed = 0.8;
    controls.zoomToCursor = !sphere; // zoom toward what is under the pointer, like a map app
    controls.screenSpacePanning = false;
    if (sphere) {
      // spin like a globe: freely east-west, only a little north-south
      controls.minPolarAngle = Math.PI * 0.2;
      controls.maxPolarAngle = Math.PI * 0.8;
      controls.enablePan = false;
      controls.rotateSpeed = 0.45;
      controls.minDistance = R + 3;
    } else {
      controls.maxPolarAngle = Math.PI * 0.47;
    }

    const homeDir = sphere
      ? new THREE.Vector3(0, 0.18, 1).normalize()
      : new THREE.Vector3(0, Math.sin(THREE.MathUtils.degToRad(HOME_TILT)), Math.cos(THREE.MathUtils.degToRad(HOME_TILT)));
    // Nearest distance at which the whole map (plus a margin) fits inside the canvas, found by
    // bisection on a scratch camera; perspective makes the near edge larger than the far one.
    const fitDistance = () => {
      const cam = camera.clone();
      cam.aspect = el.clientWidth / Math.max(el.clientHeight, 1);
      if (sphere) {
        const vf = THREE.MathUtils.degToRad(cam.fov) / 2;
        const hf = Math.atan(Math.tan(vf) * cam.aspect);
        return (R + 3) / Math.sin(Math.min(vf, hf)) * 1.02;
      }
      const m = 1.5;
      const corners = [
        [-m, -m], [map.width + m, -m], [-m, map.depth + m], [map.width + m, map.depth + m],
      ].map(([x, z]) => new THREE.Vector3(x, 0, z));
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
    // how near the camera is, 1 close up down to 0.3 far out: lines thin out and flows calm down
    let zoomK = 1;
    let shownK = -1;
    const applyZoom = (force = false) => {
      if (!force && Math.abs(zoomK - shownK) < 0.01) return;
      shownK = zoomK;
      for (const [m, px] of baseWidth) m.linewidth = Math.max(Math.min(px, 1), px * zoomK);
      for (const m of bandMats) m.opacity = 0.45 * zoomK * zoomK;
      for (const m of flowMats) m.opacity = 0.55 + 0.45 * zoomK;
    };
    /** Each line's width up close; zoomed out, every line is drawn thinner than this. */
    const baseWidth = new Map<LineMaterial, number>();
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
      baseWidth.set(m, px);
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
      const mat = new THREE.MeshBasicMaterial({ color });
      const m = new THREE.Mesh(new THREE.PlaneGeometry(w, d), mat);
      m.rotation.x = -Math.PI / 2;
      m.position.set(x + w / 2, y, z + d / 2);
      world.add(m);
      return m;
    };

    /** Make a flat piece see-through glass (the day map has no land). */
    const see = (m: THREE.Mesh, opacity: number) => {
      const mat = m.material as THREE.MeshBasicMaterial;
      mat.transparent = true;
      mat.opacity = opacity;
      mat.depthWrite = false;
    };
    if (sphere) {
      const globe = new THREE.Mesh(
        new THREE.SphereGeometry(R + Y.ground, 128, 96),
        T.station
          ? new THREE.MeshBasicMaterial({ color: "#000000" }) // vanta black: no light comes back
          : glassMaterial(T.ocean),
      );
      globe.position.copy(centre);
      scene.add(globe);
    } else {
      // a narrow lip on the far side, so the sky (and the monitor floating there) shows above it
      const BW = map.width + 40;
      const BD = map.depth + 24;
      const board = plane(-20, -4, BW, BD, Y.ground, new THREE.Color(T.ground));
      // Polished glass, day and night: a crisp, tight sheen (very smooth coat) but only a faint
      // reflection of the surroundings, so it reads glossy without mirroring the sky.
      const gloss = (color: THREE.ColorRepresentation, opacity = 1) =>
        new THREE.MeshPhysicalMaterial({
          color,
          roughness: 0.03,
          metalness: 0,
          clearcoat: 1,
          clearcoatRoughness: 0.02,
          envMap: shine,
          envMapIntensity: T.station ? 0.05 : 0.04,
          specularIntensity: T.station ? 0.3 : 0.25,
          transparent: opacity < 1,
          opacity,
          depthWrite: opacity >= 1,
        });
      (board.material as THREE.Material).dispose();
      // at night the base plate is the deepest black; by day see-through sky glass
      (board as THREE.Mesh<THREE.BufferGeometry, THREE.Material>).material = T.station ? gloss("#000000") : gloss(T.ground, 0.35);
      // a little thickness: the slab's edges below the top, a shade deeper than the top
      const THICK = Math.max(0.6, span * 0.035);
      const edgeMat = T.station ? gloss("#050506") : gloss(new THREE.Color(T.ground).multiplyScalar(0.72), 0.55);
      const hidden = new THREE.MeshBasicMaterial({ visible: false });
      const slab = new THREE.Mesh(new THREE.BoxGeometry(BW, THICK, BD), [edgeMat, edgeMat, hidden, edgeMat, edgeMat, edgeMat]);
      slab.position.set(-20 + BW / 2, Y.ground - 0.002 - THICK / 2, -4 + BD / 2);
      world.add(slab);
      // the repo's name, cut into the board's bottom-right corner
      const boardC = new THREE.Color(T.ground);
      // on the black night glass the letters can't be cut darker: they are matte black, which
      // the gloss around them shows up, with a faint light lip
      const dark = T.station ? "#050506" : boardC.clone().multiplyScalar(0.6).getStyle();
      const lip = T.station ? "#3a3f47" : boardC.clone().lerp(new THREE.Color("#ffffff"), 0.35).getStyle();
      const name = engravedText(index.analysis.repo, (map.width + 40) * 0.35, 7, dark, lip);
      const [nw, nh] = name.userData.size as [number, number];
      name.position.set(map.width - 6 - nw / 2, Y.ground + 0.004, map.depth + 15 - nh / 2);
      name.renderOrder = -10;
      scene.add(name);
    }
    for (const s of map.streets) {
      const len = s.to - s.from;
      const color = new THREE.Color(s.highway ? T.highway : T.street);
      // on the day globe the streets are left out: the glass shows between the districts, and
      // the roads (the links) run over it on their own
      if (T.glassBoard) continue;
      if (s.axis === "h") plane(s.from, s.at - s.width / 2, len, s.width, Y.street, color);
      else plane(s.at - s.width / 2, s.from, s.width, len, Y.street, color);
      if (T.station && s.highway) {
        // a lit strip down the middle of each trench
        const pts: Pt[] = s.axis === "h" ? [[s.from, s.at], [s.to, s.at]] : [[s.at, s.from], [s.at, s.to]];
        line(pts, Y.street + 0.004, new THREE.Color(T.trenchLight ?? "#6fc3ff"), 1.5);
      }
    }
    const outlines: THREE.Object3D[] = [];
    for (const d of map.districts) {
      const plate = plane(d.x, d.z, d.w, d.d, Y.plate, new THREE.Color(T.grass).lerp(new THREE.Color(d.color), T.plateTint));
      if (T.glassBoard) see(plate, 0.5);
      plate.userData = { select: { kind: "district", id: d.id } };
      pickable.push(plate);
      outlines.push(line(rect(d.x, d.z, d.w, d.d), Y.plate + 0.005, new THREE.Color(d.color), 2));
    }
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

    // Each building stands on its own green lot, with a silhouette for its kind: a glass slab
    // for a function, a round tower for a method, a low two-step block for a test, a tapered
    // spire for a special __method__, a small pavilion for a private _helper, a warehouse for
    // an outside library. Frames and bands carry the module's colour.
    const buildingParts = new Map<string, Part[]>();
    const GEO = {
      box: new THREE.BoxGeometry(1, 1, 1),
      cyl: new THREE.CylinderGeometry(0.5, 0.5, 1, 24),
      spire: new THREE.CylinderGeometry(0.22, 0.5, 1, 4, 1).rotateY(Math.PI / 4),
      lot: new THREE.PlaneGeometry(1, 1).rotateX(-Math.PI / 2),
    };
    // colour by group, or by findings, never both: with findings on, the groups go neutral so
    // the red, orange and yellow are the only colours on the map
    const NEUTRAL = theme === "dark" ? "#7c848e" : "#9aa1a8";
    const tint = (col: string) => (showFindings ? NEUTRAL : col);
    const cityLabels: { city: City; at: [number, number] }[] = [];
    for (const c of map.cities) {
      // on the globe, outside libraries wait greyed out on the far side until switched on
      const asleep = c.external && !libraries;
      const plot = plane(c.x, c.z, c.w, c.d, Y.plot, new THREE.Color(c.external ? T.yard : T.paving));
      if (asleep) (plot.material as THREE.MeshBasicMaterial).color.lerp(bg, 0.5);
      plot.userData = { select: { kind: "node", id: c.id } };
      pickable.push(plot);
      outlines.push(line(rect(c.x, c.z, c.w, c.d), Y.plot + 0.005, new THREE.Color(c.external ? "#8a96a3" : tint(c.color)), 2.2));
      cityLabels.push({ city: c, at: [c.x + c.w / 2, c.z] });

      for (const b of c.blocks) {
        const blk = plane(b.x, b.z, b.w, b.d, Y.block, new THREE.Color(T.plaza));
        blk.userData = { select: { kind: "node", id: b.id } };
        pickable.push(blk);
        outlines.push(line(rect(b.x, b.z, b.w, b.d), Y.block + 0.005, new THREE.Color(tint(c.color)), 1.4));
        const bname = groundText(b.name, b.w - 0.3, 0.62, ink(tint(c.color)).getStyle(), 700);
        bname.position.set(b.x + b.w / 2, Y.text + 0.005, b.z + 0.42);
        world.add(bname);
      }
      for (const b of c.buildings) {
        const parts: Part[] = [];
        const add = (geo: THREE.BufferGeometry, color: string | THREE.Color, x: number, y: number, z: number, sx: number, sy: number, sz: number) => {
          const mat = new THREE.MeshLambertMaterial({ color, transparent: true });
          const m = new THREE.Mesh(geo, mat);
          m.scale.set(sx, sy, sz);
          m.position.set(x, y, z);
          world.add(m);
          if (asleep) {
            mat.color.lerp(bg, 0.55);
            mat.opacity = 0.55;
            return;
          }
          m.userData = { select: { kind: "node", id: b.id } };
          pickable.push(m);
          parts.push({ mat, base: mat.color.clone(), ground: geo === GEO.lot });
        };
        const node = index.byId.get(b.id);
        const name = node?.name ?? b.name;
        const kind = c.external
          ? "warehouse"
          : /^test/i.test(name)
            ? "test"
            : /^__.*__$/.test(name)
              ? "spire"
              : name.startsWith("_")
                ? "pavilion"
                : b.kind === "method"
                  ? "round"
                  : "slab";
        const lot = CELL * 0.86;
        add(GEO.lot, c.external ? T.yard : T.lot, b.x, Y.block + 0.01, b.z, lot, 1, lot);
        const f = b.w * 0.82; // footprint
        const h = b.h;
        const y0 = Y.base;
        const frame = c.external ? "#9aa5b1" : tint(c.color);
        const glassC = new THREE.Color(T.glass).lerp(new THREE.Color(tint(c.color)), 0.12);
        const roof = (x: number, y: number, z: number, w: number, d: number, round = false) =>
          add(round ? GEO.cyl : GEO.box, T.roof, x, y + 0.04, z, w, 0.08, d);
        switch (kind) {
          case "slab": {
            add(GEO.box, glassC, b.x, y0 + h / 2, b.z, f * 0.86, h, f * 0.86);
            for (const [dx, dz] of [[-1, -1], [1, -1], [-1, 1], [1, 1]]) {
              add(GEO.box, frame, b.x + (dx * f) / 2.25, y0 + h / 2, b.z + (dz * f) / 2.25, f * 0.13, h, f * 0.13);
            }
            add(GEO.box, frame, b.x, y0 + h + 0.05, b.z, f * 0.98, 0.1, f * 0.98);
            roof(b.x, y0 + h + 0.06, b.z, f * 0.8, f * 0.8);
            break;
          }
          case "round": {
            add(GEO.cyl, glassC, b.x, y0 + h / 2, b.z, f, h, f);
            const bands = Math.max(1, Math.floor(h / 1.6));
            for (let i = 1; i <= bands; i++) add(GEO.cyl, frame, b.x, y0 + (h * i) / (bands + 1), b.z, f * 1.06, 0.12, f * 1.06);
            add(GEO.cyl, frame, b.x, y0 + h + 0.05, b.z, f * 1.04, 0.1, f * 1.04);
            roof(b.x, y0 + h + 0.06, b.z, f * 0.86, f * 0.86, true);
            break;
          }
          case "test": {
            const h1 = Math.max(0.35, h * 0.45);
            add(GEO.box, frame, b.x, y0 + h1 / 2, b.z, f, h1, f);
            add(GEO.box, glassC, b.x, y0 + h1 + (h - h1) / 2, b.z, f * 0.62, Math.max(0.2, h - h1), f * 0.62);
            roof(b.x, y0 + h1, b.z, f * 0.96, f * 0.96);
            roof(b.x, y0 + Math.max(h, h1 + 0.2), b.z, f * 0.56, f * 0.56);
            break;
          }
          case "spire": {
            add(GEO.box, frame, b.x, y0 + 0.2, b.z, f, 0.4, f);
            add(GEO.spire, glassC, b.x, y0 + 0.4 + h / 2, b.z, f * 1.25, h, f * 1.25);
            add(GEO.box, frame, b.x, y0 + 0.45 + h, b.z, f * 0.42, 0.12, f * 0.42);
            break;
          }
          case "pavilion": {
            const ph = Math.min(h, 0.9);
            add(GEO.cyl, glassC, b.x, y0 + ph / 2, b.z, f * 0.75, ph, f * 0.75);
            add(GEO.cyl, frame, b.x, y0 + ph + 0.06, b.z, f * 0.95, 0.12, f * 0.95);
            roof(b.x, y0 + ph + 0.08, b.z, f * 0.7, f * 0.7, true);
            break;
          }
          default: {
            add(GEO.box, T.externalBuilding, b.x, y0 + h / 2, b.z, f, h, f * 0.8);
            add(GEO.box, frame, b.x, y0 + h + 0.06, b.z, f * 1.02, 0.12, f * 0.82);
          }
        }
        buildingParts.set(b.id, parts);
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
    // ---- findings: an icon over each place the analyzer flagged ---------------------------------
    if (showFindings) {
      for (const m of markers(index, map)) {
        const size = m.severity === "high" ? 1.5 : m.severity === "medium" ? 1.2 : 0.85;
        const lift = Y.base + m.top + 0.5 + size / 2;
        const mat = new THREE.SpriteMaterial({ map: findingIcon(m.kind), depthTest: false, transparent: true, opacity: m.severity === "low" ? 0.7 : 1 });
        const s = new THREE.Sprite(mat);
        s.position.copy(W(m.x, lift, m.z));
        s.scale.set(size, size, 1);
        s.renderOrder = 50;
        s.userData = { select: { kind: "node", id: m.id } };
        scene.add(s);
        pickable.push(s);
        const pin = new THREE.Line(
          new THREE.BufferGeometry().setFromPoints([W(m.x, Y.base + m.top, m.z), W(m.x, lift - size / 2, m.z)]),
          new THREE.LineBasicMaterial({ color: FINDING_COLOR[m.kind], transparent: true, opacity: 0.8 }),
        );
        scene.add(pin);
      }
    }

    const roadLines = new Map<string, Line2>();
    const roadBase = new Map<string, THREE.Color>();
    const maxCount = Math.max(1, ...map.roads.map((r) => r.edges.length));
    // how much a road is used, 0..1: busy roads are wider and more solid, and they are the
    // ones that stay when you zoom out
    const weight = (r: Road) => Math.log2(1 + r.edges.length) / Math.log2(1 + maxCount);
    const roadWeight = new Map<Line2, number>();
    const hiddenRoads = new Set<Line2>();
    const roadPx = (r: Road) => 1 + 3 * weight(r);
    const externalCity = (id: string) => map.cityById.get(id)?.external ?? false;
    for (const r of map.roads) {
      if (!libraries && (externalCity(r.source) || externalCity(r.target))) continue;
      let color = new THREE.Color(r.kind === "imports" ? "#9a8fb8" : tint(r.color));
      if (r.likely) color = color.lerp(bg, 0.45);
      const l = line(r.points, Y.road, color, roadPx(r));
      l.material.transparent = true;
      l.material.opacity = 0.3 + 0.7 * weight(r);
      roadWeight.set(l, weight(r));
      l.userData = { select: { kind: "road", id: r.id } };
      roadBase.set(r.id, color);
      roadLines.set(r.id, l);
      scene.add(l);
    }
    const roadList = [...roadLines.values()];

    // ---- the tour's start pin: a cream-headed pin with a "Start here" sign ----------------------
    const pinAt = (() => {
      if (!startPin) return null;
      const b = map.buildingById.get(map.buildingOf.get(startPin) ?? "");
      if (b) return { x: b.x, z: b.z, top: b.h };
      const c = map.cityById.get(startPin);
      return c ? { x: c.x + c.w / 2, z: c.z + c.d / 2, top: 0 } : null;
    })();
    if (pinAt && !showFindings) { // Findings on: the hazards alone are marked
      const g = new THREE.Group();
      const post = new THREE.Mesh(new THREE.CylinderGeometry(0.1, 0.1, 4, 10), new THREE.MeshStandardMaterial({ color: "#5a4632", roughness: 0.7 }));
      post.position.y = 2;
      const head = new THREE.Mesh(new THREE.SphereGeometry(0.7, 20, 14), new THREE.MeshStandardMaterial({ color: "#f4efe6", roughness: 0.45, emissive: "#3a3226", emissiveIntensity: 0.25 }));
      head.position.y = 4.3;
      g.add(post, head);
      g.position.copy(W(pinAt.x, Y.base + pinAt.top, pinAt.z));
      g.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), normalAt(pinAt.x, pinAt.z));
      g.renderOrder = 40;
      scene.add(g);
    }

    // ---- labels --------------------------------------------------------------------------------
    const labs: Lab[] = [];
    const makeLab = (text: string, cls: string, x: number, y: number, z: number, pri: number, color?: string): Lab => {
      const div = document.createElement("div");
      div.className = `lbl ${cls}`;
      div.textContent = text; // repo text is never parsed as HTML
      if (color) div.style.setProperty("--c", color);
      div.style.display = "none";
      layer.appendChild(div);
      const lab = { el: div, at: W(x, y, z), normal: normalAt(x, z), pri, on: true, w: 0, h: 0, sign: /^(district|city|pin)/.test(cls), city: /^city/.test(cls), pin: /^pin/.test(cls) };
      labs.push(lab);
      return lab;
    };
    // the more modules a repo has, the smaller their signs (down to about two thirds); the
    // group (district) signs keep their size, so they stay the biggest on the map
    const signCount = cityLabels.filter(({ city }) => !city.external).length;
    const signK = THREE.MathUtils.clamp(1 - (signCount - 25) / 160, 0.66, 1);
    layer.style.setProperty("--sign-k", signK.toFixed(3));
    // with Findings on, only flagged places keep a name up: flagged buildings get a label in
    // their finding's colour, and only modules with something flagged inside keep their sign
    // (group names stay). A finding on a whole module colours all of its buildings and its sign.
    const flagged = showFindings ? flaggedPlaces(index, map) : new Map<string, Category>();
    const flaggedCities = new Set<string>();
    const cityCat = new Map<string, Category>();
    for (const [id, cat] of flagged) {
      const cid = map.cityById.has(id) ? id : map.cityOf.get(id);
      if (cid) flaggedCities.add(cid);
      if (map.cityById.has(id)) cityCat.set(id, cat);
    }
    for (const d of map.districts) makeLab(d.name, "district", d.x + 4, 0.3, d.labelZ, 500, tint(d.color));
    if (pinAt && !showFindings) {
      const pl = makeLab("Start here", "pin", pinAt.x, Y.base + pinAt.top + 5.2, pinAt.z, 2900);
      pl.el.title = "Start the tour here";
      pl.el.setAttribute("role", "button");
      pl.el.addEventListener("click", () => onStartPinRef.current?.());
    }
    // a module sign's rank: by size (More), or by how many calls come in from other modules (Less)
    const callsIn = new Map<string, number>();
    for (const r of map.roads) if (r.source !== r.target) callsIn.set(r.target, (callsIn.get(r.target) ?? 0) + r.edges.length);
    const maxIn = Math.max(1, ...callsIn.values());
    const cityRank = new Map<Lab, { size: number; used: number }>();
    for (const { city: c, at } of cityLabels) {
      const size = 10 + Math.min(80, (c.w * c.d) / 8);
      const used = 10 + (80 * Math.log2(1 + (callsIn.get(c.id) ?? 0))) / Math.log2(1 + maxIn) + size / 100;
      const lab = makeLab(c.label, c.external ? (libraries ? "city ext" : "city ext off") : "city", at[0], 0.3, at[1], size, c.external ? "#8a7356" : cityCat.has(c.id) ? FLAG_SIGN[cityCat.get(c.id)!] : tint(c.color));
      lab.id = c.id;
      cityRank.set(lab, { size, used });
    }
    const rankCities = () => {
      for (const [lab, r] of cityRank) lab.pri = lessRef.current ? r.used : r.size;
    };
    rankCities();
    // Less view with something picked: only the signs of the modules it touches stay up
    let related: Set<string> | null = null;
    const buildingLabs = new Map<string, Lab>();
    const buildingLab = (id: string) => {
      let lab = buildingLabs.get(id);
      if (!lab) {
        const b = map.buildingById.get(id);
        if (!b) return null;
        lab = makeLab(b.name, "bldg", b.x, Y.base + b.h + 0.2, b.z, 0);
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
    // while the view moves, signs follow at sub-pixel positions: snapping each to whole pixels made
    // them shiver as they drifted (worst on the turning globe). Once it is still, they snap for crisp text.
    const lastView = new THREE.Matrix4();
    let stillFrames = 0;
    const layoutLabels = () => {
      const w = el.clientWidth;
      const h = el.clientHeight;
      if (lastView.equals(camera.matrixWorld)) stillFrames++;
      else {
        stillFrames = 0;
        lastView.copy(camera.matrixWorld);
      }
      const px = stillFrames > 2 ? Math.round : (v: number) => Math.round(v * 100) / 100;
      const settle = stillFrames === 3;
      const taken: [number, number, number, number][] = [];
      const free = (x: number, y: number, lw: number, lh: number) =>
        x >= insetsRef.current.left && y >= 58 && x + lw <= w - insetsRef.current.right && y + lh <= h &&
        !taken.some(([tx, ty, tw, th]) => x < tx + tw + 3 && tx < x + lw + 3 && y < ty + th + 2 && ty < y + lh + 2);
      const order = labs.filter((l) => l.on).sort((a, b) => b.pri - a.pri);
      // and only so many module signs at once: about one per 40 000 square pixels of map,
      // a few more when they are smaller; the biggest modules win, the rest show as you zoom in
      const cityBudget = lessRef.current ? 15 : Math.max(12, Math.round((w * h) / 40000 / signK));
      let citiesShown = 0;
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
        if (l.sign && !l.pin && l.city && ((showFindings && !(l.id && flaggedCities.has(l.id))) || (related && !(l.id && related.has(l.id))))) {
          l.el.style.display = "none";
          continue;
        }
        if (l.sign) {
          // a sign stands on a short post planted in its place. Signs never hop to a taller post to
          // dodge each other: that made them jump about while the view moved. The bigger place's
          // sign sits on top, and a selected one above all
          const post = SIGN_POST;
          l.el.style.zIndex = String(l.pri >= 3000 ? 300 : l.city ? 10 + Math.round(l.pri) : 200);
          if (l.city && l.pri < 3000) {
            // a module sign that a bigger place's sign would cover stays down. This is decided
            // only once the view comes to rest (and on the first frame), never while it moves,
            // so signs don't blink in and out as you turn or zoom
            if (settle || l.covered === undefined) {
              const x = sx - l.w / 2;
              const y = sy - l.h - post;
              l.covered = taken.some(([tx, ty, tw, th]) => x < tx + tw + 2 && tx < x + l.w + 2 && y < ty + th + 2 && ty < y + l.h + 2);
            }
            if (l.covered) {
              l.el.style.display = "none";
              continue;
            }
            if (citiesShown >= cityBudget) {
              l.el.style.display = "none";
              continue;
            }
            citiesShown++;
          }
          taken.push([sx - l.w / 2, sy - l.h - post, l.w, l.h]);
          l.el.style.display = "block";
          l.el.style.setProperty("--post", `${post}px`);
          l.el.style.transform = `translate3d(${px(sx - l.w / 2)}px, ${px(sy - l.h - post)}px, 0)`;
          continue;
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
        l.el.style.transform = `translate3d(${px(spot[0])}px, ${px(spot[1])}px, 0)`;
      }
    };

    // ---- selection: animated flows show which way calls travel ---------------------------------
    const highlight = new THREE.Group();
    scene.add(highlight);
    const flowMats: LineMaterial[] = [];
    const OUT = new THREE.Color(T.out);
    const IN = new THREE.Color(T.in);
    const SELF = new THREE.Color(T.self);
    /** The soft bands under the flows, which fade the further out the camera is. */
    const bandMats = new Set<LineMaterial>();
    /** A path drawn as a soft band with a few slow dashes running from start to end. */
    const flow = (pts: Pt[], color: THREE.Color, px: number, group = highlight) => {
      const under = line(pts, Y.flow, color.clone().lerp(bg, 0.4), px * 1.8);
      under.material.transparent = true;
      under.material.opacity = 0.45 * zoomK;
      bandMats.add(under.material);
      const top = line(pts, Y.flow + 0.01, color, px, true);
      top.material.dashSize = 0.5;
      top.material.gapSize = 4;
      top.material.transparent = true;
      flowMats.push(top.material);
      group.add(under, top, arrowAt(pts, Y.flow + 0.01, color, 0.32));
      applyZoom(true);
    };
    const clearGroup = (g: THREE.Group) => {
      for (const o of g.children) {
        const m = o as THREE.Mesh;
        m.geometry.dispose();
        const mat = m.material as THREE.Material;
        if (mat instanceof LineMaterial) {
          lineMats.delete(mat);
          baseWidth.delete(mat);
          bandMats.delete(mat);
          const i = flowMats.indexOf(mat);
          if (i >= 0) flowMats.splice(i, 1);
        }
        mat.dispose();
      }
      g.clear();
    };

    // Less: a road is drawn only when it belongs to what is picked or hovered; More: all of
    // them, the ones not picked dimmed
    let roadKeep: ((id: string) => boolean) | null = null;
    const setRoads = (keep: ((id: string) => boolean) | null) => {
      roadKeep = keep;
      hiddenRoads.clear();
      for (const [id, l] of roadLines) {
        const base = roadBase.get(id)!;
        const on = keep ? keep(id) : !lessRef.current;
        if (lessRef.current && !on) hiddenRoads.add(l);
        l.material.color.copy(keep && !on ? base.clone().lerp(bg, T.dimFade) : base);
      }
    };

    // ---- change impact: the changed buildings glow, what depends on them glows paler the
    // further away it is, and the calls that carry the change are drawn; the rest turns to glass
    const iv = impactView(index, map);
    const CHANGE = new THREE.Color(T.change);
    const showImpactView = (glass: (keep: Set<string>) => void) => {
      if (!iv) return;
      setRoads(() => false);
      const keep = new Set<string>([...iv.changed, ...iv.affected.keys()]);
      for (const cid of iv.cities) map.cityById.get(cid)?.buildings.forEach((b) => keep.add(b.id));
      glass(keep);
      const tint = (id: string, k: number) => {
        for (const { mat, ground } of buildingParts.get(id) ?? []) {
          if (ground) continue;
          mat.color.lerp(CHANGE, Math.min(0.85, k * 1.4));
          mat.emissive.copy(CHANGE).multiplyScalar(k * 0.6);
        }
      };
      for (const cid of iv.cities) map.cityById.get(cid)?.buildings.forEach((b) => tint(b.id, 0.12));
      for (const [id, d] of iv.affected) tint(id, 0.32 * Math.pow(0.7, d - 1));
      for (const id of iv.changed) {
        tint(id, 0.6);
        // name the changed buildings when they are few enough to read
        if (iv.changed.size <= 24) showBuildingLab(id, "self", 2);
      }
      const drawn = new Set<string>();
      for (const [src, via] of iv.links) {
        const e = (index.out.get(src) ?? []).find((x) => x.kind === "calls" && x.target === via);
        const pts = e ? callPath(map, e) : null;
        if (!pts || pts.length < 2) continue;
        const key = pts.map((p) => p.join(",")).join(";");
        if (drawn.has(key)) continue;
        drawn.add(key);
        flow(pts, CHANGE, 2.5);
      }
    };

    // ---- watch a call: places the run went through keep their colour, tinted by how much of
    // the time they took; the call playing now glows and the hop that reached it is drawn
    const tv = traceView(index.analysis.trace, map);
    const RUN = new THREE.Color(T.run);
    const trail = new THREE.Group();
    scene.add(trail);
    const placeBuildings = (place: string) =>
      map.buildingById.has(place) ? [place] : (map.cityById.get(place)?.buildings.map((b) => b.id) ?? []);
    const traceLabelled = new Set<string>();
    const showTraceView = (glass: (keep: Set<string>) => void) => {
      if (!tv) return;
      setRoads(() => false);
      const keep = new Set<string>();
      for (const place of tv.runs.keys()) placeBuildings(place).forEach((b) => keep.add(b));
      glass(keep);
      for (const [place, k] of tv.heat) {
        for (const id of placeBuildings(place)) {
          for (const { mat, ground } of buildingParts.get(id) ?? []) {
            if (ground) continue;
            mat.color.lerp(RUN, 0.12 + 0.6 * k);
            mat.emissive.copy(RUN).multiplyScalar(0.08 + 0.4 * k);
          }
        }
      }
      // name the places that took the most time
      traceLabelled.clear();
      [...tv.heat].filter(([p]) => map.buildingById.has(p)).sort((a, b) => b[1] - a[1]).slice(0, 8)
        .forEach(([p], i) => {
          showBuildingLab(p, "self", 8 - i);
          traceLabelled.add(p);
        });
    };
    let lit: { mat: THREE.MeshLambertMaterial; emissive: THREE.Color }[] = [];
    let litLabel: string | null = null;
    const placeXZ = (place: string): Pt | null => {
      const b = map.buildingById.get(place);
      if (b) return [b.x, b.z];
      const c = map.cityById.get(place);
      return c ? [c.x + c.w / 2, c.z + c.d / 2] : null;
    };
    const showStep = (i: number | null) => {
      clearGroup(trail);
      for (const { mat, emissive } of lit) mat.emissive.copy(emissive);
      lit = [];
      if (litLabel && !traceLabelled.has(litLabel)) {
        const l = buildingLabs.get(litLabel);
        if (l) l.on = false;
      }
      litLabel = null;
      const step = tv && traceRef.current && i != null ? tv.steps[i] : null;
      if (!step) return;
      for (const id of placeBuildings(step.place)) {
        for (const { mat, ground } of buildingParts.get(id) ?? []) {
          if (ground) continue;
          lit.push({ mat, emissive: mat.emissive.clone() });
          mat.emissive.copy(RUN).multiplyScalar(1.1);
        }
      }
      if (map.buildingById.has(step.place)) {
        showBuildingLab(step.place, "self", 2000);
        litLabel = step.place;
      }
      if (step.from && step.from !== step.place) {
        const calls = index.analysis.trace!.calls;
        let p = calls[step.call].parent;
        while (p != null && !calls[p].node) p = calls[p].parent;
        const from = p != null ? calls[p].node : null;
        const node = calls[step.call].node;
        const road = from && node ? callPath(map, { source: from, target: node, kind: "calls" } as GEdge) : null;
        const a = placeXZ(step.from);
        const b = placeXZ(step.place);
        const pts = road && road.length > 1 ? road : a && b ? simplify([a, [a[0], b[1]], b]) : null;
        if (pts && pts.length > 1) flow(pts, RUN, 3.5, trail);
      }
    };

    let currentSelection: Selection = null;
    const setSelection = (s: Selection) => {
      currentSelection = s;
      related = null;
      lit = []; // every building is about to be reset
      clearGroup(highlight);
      for (const l of buildingLabs.values()) l.on = false;
      for (const parts of buildingParts.values()) {
        for (const { mat, base } of parts) {
          mat.color.copy(base);
          mat.emissive.set("#000000");
          mat.opacity = 1;
          mat.depthWrite = true;
        }
      }
      // the visited trail: places already read go a little faint (not the one open now)
      const openB = s?.kind === "node" ? map.buildingOf.get(s.id) : undefined;
      for (const id of visitedRef.current) {
        const b = map.buildingOf.get(id);
        if (!b || b === openB) continue;
        for (const { mat, ground } of buildingParts.get(b) ?? []) {
          if (ground) continue;
          mat.color.lerp(bg, T.visitedFade);
          mat.opacity = 0.55;
        }
      }
      // flagged buildings in their finding's colour: red malicious, orange bug, yellow logic error
      for (const [id, cat] of flagged) {
        const c = new THREE.Color(FINDING_COLOR[cat]);
        // a finding on a whole module: every building in it glows
        const ids = map.cityById.get(id)?.buildings.map((b) => b.id) ?? [id];
        for (const bid of ids) {
          for (const { mat, ground } of buildingParts.get(bid) ?? []) {
            if (ground) continue;
            mat.color.lerp(c, 0.85);
            mat.emissive.copy(c).multiplyScalar(T.findingGlow); // the building itself glows, softly
          }
        }
        if (!buildingParts.has(id)) continue;
        const lab = buildingLab(id);
        if (lab) {
          lab.on = true;
          lab.el.className = `lbl bldg flag ${cat}`;
          lab.pri = 900 + (cat === "malicious" ? 60 : cat === "bug" ? 30 : 0);
        }
      }
      const fade = (keep: Set<string>) => {
        for (const [id, parts] of buildingParts) {
          if (keep.has(id)) continue;
          for (const { mat, ground } of parts) {
            if (ground) continue; // lots stay, so the city keeps its shape
            mat.opacity = 0.3;
            mat.depthWrite = false;
          }
        }
      };
      // a selection fades the rest only in the Less view; change impact and runs always do
      const glass = (keep: Set<string>) => {
        if (!lessRef.current) return;
        fade(keep);
        related = new Set<string>();
        for (const b of keep) {
          const c = map.cityById.has(b) ? b : map.cityOf.get(b);
          if (c) related.add(c);
        }
      };
      const glow = (ids: Iterable<string>) => {
        for (const id of ids) for (const { mat } of buildingParts.get(id) ?? []) mat.emissive.copy(SELF).multiplyScalar(0.35);
      };
      if (!s && markedRef.current.length > 0) {
        // the answer to a question: those places glow and are named, the rest fade
        const ids = new Set<string>();
        markedRef.current.forEach((id, i) => {
          const city = map.cityById.get(id);
          if (city) city.buildings.forEach((b) => ids.add(b.id));
          const b = map.buildingOf.get(id);
          if (b) {
            ids.add(b);
            showBuildingLab(b, "self", 20 - i);
          }
        });
        setRoads(() => false);
        fade(ids);
        glow(ids);
        return;
      }
      if (!s) {
        setRoads(null);
        if (impactRef.current && iv) showImpactView(fade);
        else if (traceRef.current && tv) showTraceView(fade);
        showStep(stepRef.current);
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
      if (city) (related as Set<string> | null)?.add(id);
      glow(own);
    };

    // ---- camera flights ------------------------------------------------------------------------
    type Flight = { from: THREE.Vector3; to: THREE.Vector3; camFrom: THREE.Vector3; camTo: THREE.Vector3; t: number; secs: number };
    let flight: Flight | null = null;
    // (on the globe the target stays at the centre and only the direction changes)
    const flyTo = (to: string) => {
      let target = centre.clone();
      let dist = fitDistance();
      let dir: THREE.Vector3;
      if (to === "home" || to === "top") {
        dir = to === "top" ? new THREE.Vector3(0, 1, 0.001).normalize() : homeDir.clone();
        if (sphere) dir = globeDir(dir);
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
        if (sphere) {
          // turn the globe so the place faces you, from a little closer in
          const n = normalAt(at[0], at[1]);
          flight = arc(centre, globeDir(n), R + THREE.MathUtils.clamp(dist * 1.5, R * 0.35, R * 0.9));
          return;
        }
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
        dir = cur.addScaledVector(up, -cur.dot(up)).multiplyScalar(0.8).addScaledVector(up, 0.6).normalize();
      }
      flight = arc(target, dir, sphere && to !== "top" ? dist : dist);
    };
    /** A flight to look at `target` from direction `dir` at distance `dist`. */
    function arc(target: THREE.Vector3, dir: THREE.Vector3, dist: number): Flight {
      const camTo = target.clone().addScaledVector(dir, dist);
      const far = controls.target.distanceTo(target) + camera.position.distanceTo(camTo) * 0.5;
      return {
        from: controls.target.clone(),
        to: target.clone(),
        camFrom: camera.position.clone(),
        camTo,
        t: 0,
        // longer trips take a little longer, so the camera never lurches
        secs: THREE.MathUtils.clamp(0.8 + far / (span * 1.2), 0.8, 1.8),
      };
    }
    /** A direction from the globe's centre, kept inside the north-south limits of the controls. */
    function globeDir(n: THREE.Vector3) {
      const sp = new THREE.Spherical().setFromVector3(n);
      sp.phi = THREE.MathUtils.clamp(sp.phi, controls.minPolarAngle, controls.maxPolarAngle);
      sp.radius = 1;
      return new THREE.Vector3().setFromSpherical(sp);
    }
    /** Gently bring a clicked point to the middle of the view, keeping height and angle. */
    const glide = (p: THREE.Vector3) => {
      if (sphere) {
        flight = arc(centre, globeDir(p.clone().sub(centre).normalize()), camera.position.distanceTo(centre));
        return;
      }
      const offset = camera.position.clone().sub(controls.target);
      const to = new THREE.Vector3(p.x, 0, p.z);
      flight = arc(to, offset.clone().normalize(), offset.length());
    };
    // ---- the sky monitor: a big screen floating far out in the sky beyond the board ------------
    // Looking up glides the camera to face it; the program running in the sandbox shows on it.
    // Looking down glides back to the board, where each call lights the place it ran in.
    // the size it is built at; placeMonitor() scales it to fit the sky in the opening view
    const MW0 = span * 1.6;
    const MH0 = MW0 * 0.62;
    let monW = MW0;
    let monH = MH0;
    const monAt = new THREE.Vector3(cx, -span * 0.75, cz - span * 4.5);
    const screenCanvas = document.createElement("canvas");
    screenCanvas.width = 1024;
    screenCanvas.height = 636;
    const screenTex = new THREE.CanvasTexture(screenCanvas);
    screenTex.colorSpace = THREE.SRGBColorSpace;
    const monitor = new THREE.Group();
    // A floating desk-monitor screen: a very thin aluminium bezel and back, Apple silver.
    const backMat = new THREE.MeshStandardMaterial({
      color: theme === "dark" ? "#d4d6da" : "#eceef1",
      roughness: 0.18,
      metalness: 1,
      envMap: shine,
      envMapIntensity: theme === "dark" ? 0.9 : 1.15,
    });
    const depth = span * 0.006;
    const frameBox = new THREE.Mesh(new THREE.BoxGeometry(MW0 * 1.014, MH0 * 1.022, depth), backMat);
    const back = new THREE.Mesh(new THREE.BoxGeometry(MW0 * 0.9, MH0 * 0.85, depth * 1.4), backMat);
    back.position.z = -depth * 1.1;
    const screen = new THREE.Mesh(new THREE.PlaneGeometry(MW0, MH0), new THREE.MeshBasicMaterial({ map: screenTex, toneMapped: false }));
    screen.position.z = depth / 2 + span * 0.0002;
    monitor.add(back, frameBox, screen);
    monitor.position.copy(monAt);
    // While you look around the board the monitor drifts gently: it turns slowly toward you and
    // bobs a little. Head on (looking up, or flying there) it settles square and still.
    let lastDrift = 0;
    const driftMonitor = (now: number) => {
      const dt = Math.min(0.1, lastDrift ? (now - lastDrift) / 1000 : 0);
      lastDrift = now;
      // locked square and still while you face it or glide to it
      const settle = monitorMode || performance.now() < quietUntil;
      const toward = Math.atan2(camera.position.x - monAt.x, camera.position.z - monAt.z);
      const turn = settle ? 0 : Math.max(-0.5, Math.min(0.5, toward));
      // leaning back a little toward a camera above it, so from the board it reads as a screen
      const above = Math.atan2(camera.position.y - monAt.y, Math.hypot(camera.position.x - monAt.x, camera.position.z - monAt.z));
      const lean = settle ? 0 : -Math.max(0, Math.min(0.45, above * 0.7));
      const bob = settle ? 0 : Math.sin(now / 2600) * monH * 0.025;
      const k = 1 - Math.exp(-dt * (settle ? 6 : 0.8));
      monitor.rotation.y += (turn - monitor.rotation.y) * k;
      monitor.rotation.x += (lean - monitor.rotation.x) * k;
      monitor.position.y += (monAt.y + bob - monitor.position.y) * k;
    };
    if (!sphere) scene.add(monitor);
    const drawScreen = (lines: string[], status: string) => {
      const g = screenCanvas.getContext("2d");
      if (!g) return;
      g.fillStyle = "#0b1220";
      g.fillRect(0, 0, screenCanvas.width, screenCanvas.height);
      // a plain dark screen until a run prints something: no words on it from the board
      const rows = lines.slice(-22);
      if (rows.length) {
        g.fillStyle = "#1a2638";
        g.fillRect(0, 0, screenCanvas.width, 44);
        g.font = "600 22px ui-monospace, Menlo, monospace";
        g.fillStyle = "#9fb3c8";
        g.fillText(status, 18, 30);
        g.font = "20px ui-monospace, Menlo, monospace";
        g.fillStyle = "#cfe8d4";
        rows.forEach((l, i) => g.fillText(l.slice(0, 90), 18, 76 + i * 25));
      }
      screenTex.needsUpdate = true;
    };
    drawScreen(screenRef.current?.lines ?? [], screenRef.current?.status ?? "");
    /** True from looking up until the camera is back over the board. */
    let atMonitor = false;
    let monitorMode = false;
    const monitorDist = () => {
      const vf = THREE.MathUtils.degToRad(camera.fov) / 2;
      const hf = Math.atan(Math.tan(vf) * camera.aspect);
      return Math.max(monW / 0.64 / 2 / Math.tan(hf), monH / 0.66 / 2 / Math.tan(vf));
    };
    const stage = el.parentElement;
    const placeOverlay = () => {
      if (!stage) return;
      const w = el.clientWidth;
      const h = el.clientHeight;
      const z = screen.position.z * monitor.scale.z;
      const a = monAt.clone().add(new THREE.Vector3(-monW / 2, monH / 2, z)).project(camera);
      const b = monAt.clone().add(new THREE.Vector3(monW / 2, -monH / 2, z)).project(camera);
      stage.style.setProperty("--mon-x", `${((a.x + 1) / 2) * w + el.offsetLeft}px`);
      stage.style.setProperty("--mon-y", `${((1 - a.y) / 2) * h + el.offsetTop}px`);
      stage.style.setProperty("--mon-w", `${((b.x - a.x) / 2) * w}px`);
      stage.style.setProperty("--mon-h", `${((a.y - b.y) / 2) * h}px`);
      stage.dataset.mon = "placed";
    };
    /** Hang the monitor up in the sky above the board, as the opening view sees it: beyond the
     *  board's far edge and above its level, with clear sky between them, its top a little under
     *  the top of the screen. Worked out from this window's shape, so it sits the same on any. */
    function placeMonitor() {
      if (sphere) return;
      const deg = THREE.MathUtils.degToRad;
      const cam = centre.clone().addScaledVector(homeDir, fitDistance0);
      const pitch = Math.asin(homeDir.y); // looking down by this much
      const vf = deg(camera.fov) / 2;
      const hf = Math.atan(Math.tan(vf) * camera.aspect);
      const top = -pitch + vf - deg(3); // the monitor's top edge, a little under the screen's
      const run = cam.z - (cz - map.depth / 2);
      const edge = Math.atan2(-cam.y, run); // the board's far edge, as seen from there
      const bottom = Math.max(edge + deg(4), top - deg(16)); // clear sky above the board
      if (top - bottom < deg(5)) return; // a window too short for it: keep where it was
      const mid = (top + bottom) / 2;
      // hanging over the far part of the board, so it floats well above the board's level
      const dist = run - map.depth * 0.35;
      const h = 2 * dist * Math.tan((top - bottom) / 2);
      const w = Math.min(h / 0.62, 2 * dist * Math.tan(hf) * 0.6);
      monW = w;
      monH = w * 0.62;
      monitor.scale.setScalar(monW / MW0);
      monAt.set(cx, cam.y + dist * Math.tan(mid), cam.z - dist);
      monitor.position.copy(monAt);
    }

    // the live trace: each call lights its place, fading over about a second; places on a
    // chain that reached flagged code stay red
    const LIVE = new THREE.Color(theme === "dark" ? "#7f9cff" : "#4f6bd8");
    const RED = new THREE.Color("#ff3b3b");
    const liveLit = new Map<string, number>();
    let liveRed = new Set<string>();
    const partsOf = (place: string) => {
      const city = map.cityById.get(place);
      if (city) return city.buildings.flatMap((b) => buildingParts.get(b.id) ?? []);
      return buildingParts.get(place) ?? [];
    };
    const showLive = (now: number) => {
      for (const [place, t] of liveLit) {
        const k = Math.exp(-(now - t) / 900);
        if (liveRed.has(place)) continue;
        for (const { mat } of buildingParts.get(place) ?? []) {
          if (k < 0.03) mat.emissive.setRGB(0, 0, 0);
          else mat.emissive.copy(LIVE).multiplyScalar(0.9 * k);
        }
        if (k < 0.03) liveLit.delete(place);
      }
      for (const place of liveRed) for (const { mat } of partsOf(place)) mat.emissive.copy(RED).multiplyScalar(0.75);
    };

    // ---- swiping between the board and the monitor ----------------------------------------------
    // Up from the sky above the board (or from the monitor itself); down from anywhere once facing it.
    const toScreen = (v: THREE.Vector3) => {
      const q = v.clone().project(camera);
      return { x: ((q.x + 1) / 2) * el.clientWidth + el.offsetLeft, y: ((1 - q.y) / 2) * el.clientHeight + el.offsetTop };
    };
    const swipeZone = (x: number, y: number) => {
      const top = Math.min(...[[0, 0], [map.width, 0], [0, map.depth], [map.width, map.depth]].map(([px, pz]) => toScreen(new THREE.Vector3(px, 0, pz)).y));
      monitor.updateMatrixWorld();
      const corners = [[-1, 1], [1, 1], [-1, -1], [1, -1]].map(([sx, sy]) => toScreen(new THREE.Vector3((sx * MW0) / 2, (sy * MH0) / 2, 0).applyMatrix4(monitor.matrixWorld)));
      const xs = corners.map((c) => c.x);
      const ys = corners.map((c) => c.y);
      const mon = { left: Math.min(...xs), right: Math.max(...xs), top: Math.min(...ys), bottom: Math.max(...ys) };
      return zoneOf(x, y, { atMonitor, boardTop: top, monitor: mon });
    };
    // Scrolling is the only way between the board and the monitor: scroll up over the sky to make
    // one calm glide up to it, scroll down while facing it to glide back. Drags only turn the board.
    /** No new glide until this time: the glide's run, plus a moment for a scroll's coasting. */
    let quietUntil = 0;
    const look = (dir: "up" | "down") => {
      if (dir === "up") {
        if (atMonitor) return;
        api.current?.lookUp();
      } else api.current?.lookDown();
      quietUntil = performance.now() + 2000 + SWIPE.rest;
      onLookRef.current?.(atMonitor);
    };
    // Over the board itself the wheel still zooms.
    let wheel: { dir: "up" | "down"; sum: number; at: number } | null = null;
    const onWheel = (e: WheelEvent) => {
      if (sphere || !onLookRef.current || !stage) return;
      const t = e.target as HTMLElement | null;
      if (!t?.closest(".scene, .monitor-screen")) return;
      // over the monitor's output, a scroll that can still move the text moves the text
      const box = t.closest<HTMLElement>(".monitor-screen pre, .monitor-screen textarea");
      if (box && box.scrollHeight > box.clientHeight + 1) {
        const more = e.deltaY > 0 ? box.scrollTop + box.clientHeight < box.scrollHeight - 1 : box.scrollTop > 0;
        if (more) return;
      }
      const now = performance.now();
      // while gliding, and while a scroll coasts on after it, the wheel does nothing at all
      if (flight || now < quietUntil) {
        if (monitorMode || now < quietUntil) (e.preventDefault(), e.stopPropagation());
        return;
      }
      const px = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaMode === 2 ? e.deltaY * el.clientHeight : e.deltaY;
      const r = stage.getBoundingClientRect();
      const dir = swipeZone(e.clientX - r.left, e.clientY - r.top);
      if (!dir || (dir === "up" ? px >= 0 : px <= 0)) {
        wheel = null;
        if (atMonitor) (e.preventDefault(), e.stopPropagation());
        return;
      }
      e.preventDefault();
      e.stopPropagation();
      if (!wheel || wheel.dir !== dir || now - wheel.at > 700) wheel = { dir, sum: 0, at: now };
      wheel.sum += Math.abs(px);
      wheel.at = now;
      if (wheel.sum >= SWIPE.wheel) {
        wheel = null;
        look(dir);
      }
    };
    stage?.addEventListener("wheel", onWheel, { capture: true, passive: false });

    api.current = {
      setSelection,
      setImpact: (on: boolean) => {
        impactRef.current = on;
        setSelection(currentSelection);
      },
      setMarked: (ids: string[]) => {
        markedRef.current = ids;
        setSelection(currentSelection);
      },
      setLess: (on: boolean) => {
        lessRef.current = on;
        setRoads(roadKeep);
        rankCities();
        setSelection(currentSelection);
      },
      setTrace: (on: boolean) => {
        traceRef.current = on;
        setSelection(currentSelection);
      },
      setTraceStep: (i: number | null) => {
        stepRef.current = i;
        showStep(i);
      },
      fly: flyTo,
      resize: () => resize(),
      lookUp: () => {
        if (sphere || atMonitor) return;
        monitorMode = true;
        controls.enabled = false;
        if (stage) delete stage.dataset.mon;
        flight = arc(monAt, new THREE.Vector3(0, 0, 1), monitorDist());
        flight.secs = 2;
        atMonitor = true;
      },
      lookDown: () => {
        if (!monitorMode || !atMonitor) return;
        atMonitor = false;
        if (stage) delete stage.dataset.mon;
        flyTo("home");
        if (flight) flight.secs = 2;
      },
      setMonitor: drawScreen,
      liveHit: (place: string) => {
        liveLit.set(place, performance.now());
      },
      setLiveRed: (places: Set<string>) => {
        for (const p of liveRed) if (!places.has(p)) for (const { mat } of partsOf(p)) mat.emissive.setRGB(0, 0, 0);
        liveRed = places;
      },
    };
    // rebuilt while facing the monitor (a new look or shape): face it again
    if (atMonitorRef.current) api.current.lookUp();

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
      if (sel?.kind === "node" && (buildingParts.has(sel.id) || !map.cityById.has(sel.id))) return sel;
      const road = ray.intersectObjects(roadList, false).find((h) => h.object.visible);
      return (road?.object.userData.select as Selection) ?? sel;
    };
    let down: [number, number] | null = null;
    const onDown = (ev: PointerEvent) => {
      unpeek();
      down = [ev.clientX, ev.clientY];
    };
    const onUp = (ev: PointerEvent) => {
      if (!down || Math.hypot(ev.clientX - down[0], ev.clientY - down[1]) > 4) return;
      const sel = pick(ev);
      onSelectRef.current(sel);
      const hit = ray.intersectObjects(pickable, false)[0];
      if (sel && hit) glide(hit.point);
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
    let peekId: string | null = null;
    let peekT = 0;
    const unpeek = () => {
      window.clearTimeout(peekT);
      if (peekId) onPeekRef.current?.(null);
      peekId = null;
    };
    const onMove = (ev: PointerEvent) => {
      if (ev.buttons) return;
      const r = aim(ev);
      // resting on a building for a moment shows its neighbourhood
      const bsel = ray.intersectObjects(pickable, false)[0]?.object.userData.select as Selection;
      const bid = bsel?.kind === "node" && buildingParts.has(bsel.id) ? bsel.id : null;
      if (bid !== peekId) {
        unpeek();
        peekId = bid;
        if (bid) peekT = window.setTimeout(() => onPeekRef.current?.({ id: bid, x: ev.clientX, y: ev.clientY }), 600);
      }
      const hit = ray.intersectObjects(roadList, false).find((h) => h.object.visible);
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
      unpeek();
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
      // centre the picture in the part of the canvas the side panels leave open
      const { left, right } = insetsRef.current;
      camera.setViewOffset(w, h, (right - left) / 2, 0, w, h);
      camera.updateProjectionMatrix();
      for (const m of lineMats) m.resolution.set(w, h);
    };
    const ro = new ResizeObserver(resize);
    ro.observe(el);
    resize();
    const fitDistance0 = fitDistance();
    placeMonitor();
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
        flight.t = Math.min(1, flight.t + dt / flight.secs);
        const t = flight.t;
        // ease in and out
        const k = t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2;
        controls.target.lerpVectors(flight.from, flight.to, k);
        // move the camera's offset from the target along an arc (direction and distance
        // separately), so it glides over the city instead of cutting through it
        const a = flight.camFrom.clone().sub(flight.from);
        const b = flight.camTo.clone().sub(flight.to);
        const len = THREE.MathUtils.lerp(a.length(), b.length(), k);
        const dir = a.normalize().lerp(b.normalize(), k).normalize();
        camera.position.copy(controls.target).addScaledVector(dir, len);
        if (flight.t >= 1) flight = null;
      }
      // zoomed out, only the busiest roads stay; zoom in to see the quiet ones
      const far = sphere
        ? (camera.position.distanceTo(centre) - R) / Math.max(1, fitDistance0 - R)
        : camera.position.distanceTo(controls.target) / fitDistance0;
      const cut = THREE.MathUtils.clamp((far - 0.35) * 0.75, 0, 0.6);
      for (const [l, w] of roadWeight) l.visible = w >= cut && !hiddenRoads.has(l);
      zoomK = THREE.MathUtils.clamp(1.2 - far * 0.7, 0.3, 1);
      applyZoom();
      // dashes run slowly from caller to callee
      for (const m of flowMats) m.dashOffset -= dt * 1.2;
      // the fog drifts, very slowly (still for readers who ask for less motion); the stars stay
      // at infinity
      if (!calm) sky.time.value += dt * 0.1;
      sky.aspect.value = camera.aspect;
      if (stars) stars.position.copy(camera.position);
      {
        camera.getWorldDirection(skyFwd);
        const yaw = Math.atan2(skyFwd.x, skyFwd.z);
        if (!calm) ringAngle = (ringAngle + (dt * Math.PI * 2) / 240) % (Math.PI * 2);
        const RING = span * 6;
        if (ringY === null) {
          // the loop's height: seen from the opening view, its far side rides along the very top
          // of the screen, above and behind the monitor
          const home = centre.clone().addScaledVector(homeDir, fitDistance0);
          const flat = Math.hypot(home.x - cx, home.z - (cz - RING));
          const down = THREE.MathUtils.degToRad(Math.asin(homeDir.y) * (180 / Math.PI) - camera.fov / 2 + 3.5);
          ringY = home.y - flat * Math.tan(down);
        }
        skyWord.position.set(cx + Math.sin(ringAngle) * RING, ringY, cz - Math.cos(ringAngle) * RING);
        const width = span * 1.6; // its own proportions, never stretched to the loop
        skyWord.scale.set(width, width, 1);
        if (sphere) {
          // on the globe it hangs far behind the globe's top edge as you see it, so it only
          // ever shows in the sky above the globe
          const up = skyTmp.set(0, 1, 0).applyQuaternion(camera.quaternion);
          const back = skyTmp2.copy(centre).sub(camera.position).normalize();
          const far = camera.position.distanceTo(centre) + R * 4;
          skyWord.position.copy(camera.position).addScaledVector(back, far).addScaledVector(up, far * Math.tan(THREE.MathUtils.degToRad(camera.fov * 0.36)));
          const w = far * 2 * Math.tan(THREE.MathUtils.degToRad(camera.fov / 2)) * camera.aspect * 0.5;
          skyWord.scale.set(w, w, 1);
          skyWord.up.copy(up);
        } else skyWord.up.set(0, 1, 0);
        skyWord.lookAt(camera.position);
        const k = 1;
        // and only ever at the top of the screen, clear of the map: on the globe, looking down,
        // it would otherwise sit behind the glass
        const half = (skyWord.scale.y * (skyWord.geometry as THREE.PlaneGeometry).parameters.height) / 2;
        const camUp = skyTmp.set(0, 1, 0).applyQuaternion(camera.quaternion);
        const low = skyTmp2.copy(skyWord.position).addScaledVector(camUp, -half).project(camera).y;
        let mapTop = -1;
        if (sphere) {
          mapTop = skyTmp2.copy(centre).addScaledVector(camUp, R * 1.08).project(camera).y;
        } else {
          for (const [x, z] of [[0, 0], [map.width, 0], [0, map.depth], [map.width, map.depth]] as const) {
            for (const y of [0, 8]) mapTop = Math.max(mapTop, skyTmp2.set(x, y, z).project(camera).y);
          }
        }
        const floor = Math.max(0.3, Math.min(1, mapTop) + 0.04);
        // (over the flat board it is a see-through cloud high in the loop, so it may drift over anything)
        const clear = sphere ? THREE.MathUtils.smoothstep(low, floor, floor + 0.12) : 1;
        (skyWord.material as THREE.MeshBasicMaterial).opacity = (skyWord.userData.full as number) * k * clear;

        if (daySun) {
          // the sun only visits now and then: it fades into the very top right of the view,
          // stays a while and fades out again, and is gone for several minutes in between
          sunIn -= dt;
          if (sunIn <= 0) {
            sunShow = sunShow > 0 ? -1 : 1; // -1: fading out
            sunIn = sunShow > 0 ? 45 + Math.random() * 30 : 0;
            if (sunShow < 0) {
              sunShow = 0;
              sunIn = 300 + Math.random() * 420; // back in 5 to 12 minutes
            }
          }
          sunFade = THREE.MathUtils.clamp(sunFade + (sunShow > 0 ? dt : -dt) / 6, 0, 1);
          daySun.visible = sunFade > 0;
          if (daySun.visible) {
            if (sphere) {
              // on the globe: pinned to a spot near the top right corner, far behind everything
              const SD = span * 7;
              const fovY = THREE.MathUtils.degToRad(camera.fov / 2);
              const hy = Math.tan(fovY) * SD;
              const hx = hy * camera.aspect;
              const right = skyTmp.set(1, 0, 0).applyQuaternion(camera.quaternion);
              const upv = skyTmp2.set(0, 1, 0).applyQuaternion(camera.quaternion);
              camera.getWorldDirection(daySun.position);
              daySun.position.multiplyScalar(SD).add(camera.position).addScaledVector(right, hx * SUN_AT[0]).addScaledVector(upv, hy * SUN_AT[1]);
              const size = hy * 0.32;
              daySun.scale.set(size, size, 1);
            } else {
              // over the flat board: far in the back of the sky, beyond the cloud word's loop and
              // to the right of the monitor, high in the opening view; it stays put as you look round
              const SD = span * 9;
              const at = 0.42;
              if (sunY === null) {
                const home = centre.clone().addScaledVector(homeDir, fitDistance0);
                const flat = Math.hypot(home.x - (cx + Math.sin(at) * SD), home.z - (cz - Math.cos(at) * SD));
                const down = THREE.MathUtils.degToRad(Math.asin(homeDir.y) * (180 / Math.PI) - camera.fov / 2 + 4);
                sunY = home.y - flat * Math.tan(down);
              }
              daySun.position.set(cx + Math.sin(at) * SD, sunY, cz - Math.cos(at) * SD);
              const size = span * 1.1;
              daySun.scale.set(size, size, 1);
            }
            daySun.quaternion.copy(camera.quaternion);
            if (!calm) sunSpin += dt * 0.02; // a full turn of the rays takes about five minutes
            const rayMesh = daySun.userData.rays as THREE.Mesh;
            rayMesh.rotation.z = sunSpin;
            const e = sunFade * sunFade * (3 - 2 * sunFade);
            ((daySun.userData.face as THREE.Mesh).material as THREE.MeshBasicMaterial).opacity = 0.9 * e;
            (rayMesh.material as THREE.MeshBasicMaterial).opacity = 0.75 * e;
          }
        }

        // the visitor: across about 50 degrees of sky in 30 to 40 seconds, just above the
        // horizon, easing in and out of sight
        if (!calm) {
          if (!visit) {
            visitIn -= dt;
            if (visitIn <= 0) {
              const dir = Math.random() < 0.5 ? 1 : -1;
              visit = { t: 0, dur: 30 + Math.random() * 10, from: yaw - dir * 0.45, dir, el: THREE.MathUtils.degToRad(3 + Math.random() * 5) };
              visitor.visible = true;
            }
          } else {
            visit.t += dt;
            const u = visit.t / visit.dur;
            if (u >= 1) {
              visit = null;
              visitor.visible = false;
              visitIn = nextVisit();
            } else {
              const a = visit.from + visit.dir * 0.9 * u;
              const bob = Math.sin(visit.t * 0.9) * THREE.MathUtils.degToRad(0.3);
              const VD = span * 5;
              visitor.position.set(
                camera.position.x + VD * Math.cos(visit.el + bob) * Math.sin(a),
                camera.position.y + VD * Math.sin(visit.el + bob),
                camera.position.z + VD * Math.cos(visit.el + bob) * Math.cos(a),
              );
              const size = VD * 0.018;
              visitor.scale.set(size * visit.dir, size, 1);
              visitor.lookAt(camera.position);
              const vm = visitor.material as THREE.MeshBasicMaterial;
              const frames = visitor.userData.frames as THREE.Texture[];
              // a slow wingbeat by day, a gentle engine glow by night
              const want = frames[Math.floor(visit.t * 2.2) % 2];
              if (vm.map !== want) {
                vm.map = want;
                vm.needsUpdate = true;
              }
              vm.opacity = (theme === "dark" ? 0.55 : 0.5) * Math.min(1, u * 6, (1 - u) * 6);
            }
          }
        }
      }
      if (monitorMode) {
        // facing the monitor the board's tilt limits would pull the camera back down, so the
        // camera is aimed here instead of by the controls
        camera.lookAt(controls.target);
        if (atMonitor && !flight) placeOverlay();
        if (!atMonitor && !flight) {
          monitorMode = false;
          controls.enabled = true;
        }
      } else controls.update();
      driftMonitor(now);
      if (liveLit.size || liveRed.size) showLive(now);
      renderer.render(scene, camera);
      layoutLabels();
    };
    loop();

    return () => {
      stage?.removeEventListener("wheel", onWheel, true);
      cancelAnimationFrame(frame);
      ro.disconnect();
      controls.dispose();
      scene.traverse((o) => {
        const m = o as THREE.Mesh;
        m.geometry?.dispose?.();
        // a mesh may have one material or one per face (the board's slab)
        const mats = ([] as (THREE.Material | undefined)[]).concat(m.material as THREE.Material | THREE.Material[] | undefined);
        for (const mat of mats) {
          const map = mat && "map" in mat ? (mat as THREE.MeshBasicMaterial).map : null;
          // the shared environment map is let go once, below
          if (map && map !== shine) map.dispose();
          mat?.dispose?.();
        }
      });
      shine.dispose();
      renderer.dispose();
      el.innerHTML = "";
      api.current = null;
    };
  }, [map, index, theme, shape, libraries, showFindings, startPin]);

  useEffect(() => {
    api.current?.setSelection(selection);
  }, [selection, map]);

  useEffect(() => {
    if (fly) api.current?.fly(fly.to);
  }, [fly]);

  useEffect(() => {
    api.current?.setImpact(showImpact);
  }, [showImpact]);

  useEffect(() => {
    api.current?.setTrace(showTrace);
  }, [showTrace]);

  useEffect(() => {
    api.current?.setLess(less);
  }, [less]);

  const markedKey = marked.join("|");
  useEffect(() => {
    api.current?.setMarked(markedKey ? markedKey.split("|") : []);
  }, [markedKey]);

  useEffect(() => {
    api.current?.setTraceStep(traceStep);
  }, [traceStep]);
  useEffect(() => {
    if (atMonitor) api.current?.lookUp();
    else api.current?.lookDown();
  }, [atMonitor]);
  useEffect(() => {
    if (screen) api.current?.setMonitor(screen.lines, screen.status);
  }, [screen]);
  const liveSeen = useRef(0);
  useEffect(() => {
    if (!live) {
      liveSeen.current = 0;
      api.current?.setLiveRed(new Set());
      return;
    }
    // light the places that just ran (the last few, if many arrived at once)
    const fresh = live.hits.slice(Math.max(liveSeen.current, live.hits.length - 24));
    liveSeen.current = live.hits.length;
    for (const p of fresh) api.current?.liveHit(p);
    api.current?.setLiveRed(live.red);
  }, [live]);

  useEffect(() => {
    api.current?.resize();
  }, [insets.left, insets.right]);

  return <div className="scene" ref={box} />;
}
