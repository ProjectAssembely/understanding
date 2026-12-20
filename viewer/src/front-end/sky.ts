// The sky around the board: its colour fade and drifting fog, the stars at night, the sun by
// day, a rare visitor, and the "Understanding" cloud word. Pure decoration: none of it carries
// information about the repo. Moved out of CityScene.tsx unchanged.
import * as THREE from "three";

/** The sky, drawn behind everything by the GPU: an eased vertical fade computed for every
 *  pixel, under a slow, drifting fog of colour (Vanta.js's FOG effect, slowed right down and
 *  tinted: soft cloud by day, a faint nebula behind the stars at night), with fresh per-pixel
 *  dither so the dark sky shows no bands or lines. */
export const FOG = {
  day: { low: "#ffffff", mid: "#e4eef6", high: "#c3dbeb", strength: 0.5 },
  night: { low: "#1b2a52", mid: "#2a2150", high: "#12395e", strength: 0.42 },
};
/** `fog` replaces the drifting fog for a look (looks.ts); strength 0 leaves a plain gradient. */
export function skyMesh(top: string, horizon: string, night: boolean, look?: { low: string; mid: string; high: string; strength: number }) {
  const srgb = (hex: string) => {
    const c = new THREE.Color(hex).convertLinearToSRGB();
    return new THREE.Vector3(c.r, c.g, c.b);
  };
  const fog = look ?? (night ? FOG.night : FOG.day);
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
export function starField(radius: number) {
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

/** A rare visitor far off in the sky: a tiny bird by day (two wing poses), a small ship by
 *  night. Drawn small and soft so it reads as background, never as something to look at. */
export function skyVisitor(night: boolean) {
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
export const SUN_AT = [0.62, 0.8] as const;
export function skySun() {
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
export const SKY_FONT = '900 170px "Nunito Variable", Nunito, ui-rounded, sans-serif';
export function skyTitle(word: string, color: string, opacity: number) {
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

