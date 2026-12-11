// A dark walnut board, painted once in code (no photo is shipped): long wavy grain with a
// little cathedral figure, fine fibres and open pores. Light mode's side panels use it.

function hash(x: number, y: number) {
  let h = (x * 374761393 + y * 668265263) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967295;
}

function noise(x: number, y: number) {
  const xi = Math.floor(x);
  const yi = Math.floor(y);
  const xf = x - xi;
  const yf = y - yi;
  const u = xf * xf * (3 - 2 * xf);
  const v = yf * yf * (3 - 2 * yf);
  const a = hash(xi, yi);
  const b = hash(xi + 1, yi);
  const c = hash(xi, yi + 1);
  const d = hash(xi + 1, yi + 1);
  return a + (b - a) * u + (c - a) * v + (a - b - c + d) * u * v;
}

function fbm(x: number, y: number, octaves = 4) {
  let sum = 0;
  let amp = 0.5;
  let f = 1;
  for (let i = 0; i < octaves; i++) {
    sum += amp * noise(x * f, y * f);
    f *= 2.03;
    amp *= 0.5;
  }
  return sum;
}

/** Paint the walnut board and return it as a data URL (a JPEG, about 60 KB). */
export function paintWalnut(w = 420, h = 1100): string {
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const g = canvas.getContext("2d")!;
  const img = g.createImageData(w, h);
  const dark = [30, 17, 11];
  const mid = [74, 45, 29];
  const warm = [104, 66, 42];
  for (let y = 0; y < h; y++) {
    const v = y / h;
    for (let x = 0; x < w; x++) {
      const u = x / w;
      // the grain: bands running down the board, bent by slow noise, pinched into a
      // cathedral arch here and there
      const warp = (fbm(u * 1.6, v * 0.9) - 0.5) * 0.55 + (fbm(u * 4, v * 2.2 + 7) - 0.5) * 0.12;
      const arch = Math.exp(-((u - 0.62) ** 2) / 0.02) * Math.sin(v * 9 + 1.3) * 0.06;
      const ring = 0.5 + 0.5 * Math.sin((u + warp + arch) * Math.PI * 2 * 7);
      const band = ring ** 2.6;
      // fibres: fine streaks stretched along the grain
      const fibre = fbm((u + warp) * 160, v * 4, 3);
      // pores: short dark dashes
      const pore = noise((u + warp) * 260, v * 26) > 0.86 ? 1 : 0;
      // a broad light and shade across the board, darker toward the bottom right
      const shade = fbm(u * 1.1 + 3, v * 0.7) * 0.9 - (u * 0.12 + v * 0.1);

      let t = 0.32 + shade * 0.45 + band * 0.28 + (fibre - 0.5) * 0.35 - pore * 0.22;
      t = Math.min(1, Math.max(0, t));
      const lo = t < 0.55 ? dark : mid;
      const hi = t < 0.55 ? mid : warm;
      const k = t < 0.55 ? t / 0.55 : (t - 0.55) / 0.45;
      const i = (y * w + x) * 4;
      img.data[i] = lo[0] + (hi[0] - lo[0]) * k;
      img.data[i + 1] = lo[1] + (hi[1] - lo[1]) * k;
      img.data[i + 2] = lo[2] + (hi[2] - lo[2]) * k;
      img.data[i + 3] = 255;
    }
  }
  g.putImageData(img, 0, 0);
  return canvas.toDataURL("image/jpeg", 0.86);
}

let painted = false;

/** Put the walnut on the page as the --walnut CSS variable (once). */
export function applyWalnut() {
  if (painted || typeof document === "undefined") return;
  painted = true;
  const paint = () => document.documentElement.style.setProperty("--walnut", `url("${paintWalnut()}")`);
  // paint after the first frame so the map isn't held up
  if ("requestIdleCallback" in window) (window as Window).requestIdleCallback(paint, { timeout: 600 });
  else setTimeout(paint, 50);
}
