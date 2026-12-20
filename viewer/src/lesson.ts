// The lesson: the tour's story told on a plain dark board instead of over the city, like the
// maths videos where a concept is drawn stroke by stroke on a black screen. With the sky, the
// city and the sound gone, nothing competes with the one idea on the board, and drawing only
// what is new on each slide (the rest stays where it was) lets the picture build up the way the
// explanation does. This file works out what to draw for each stop; Lesson.tsx draws it. Built
// from the analysis alone; no model.
import type { CityMap } from "./city";
import type { Index } from "./model";
import { isTesty, overview } from "./overview";
import { EFFECT_SHORT, startOf, type Stop } from "./tour";

/** The board's size in drawing units (the SVG viewBox). */
export const W = 1000;
export const H = 440;

/** now: drawn on this slide. past: already on the board. ghost: a faint hint, not the subject. */
export type Tone = "now" | "past" | "ghost";

export interface Dot {
  id: string;
  label: string;
  sub?: string;
  x: number;
  y: number;
  r: number;
  tone: Tone;
  /** A cloud is the world outside the program. */
  shape: "circle" | "cloud";
  /** When it is drawn on this slide, in order (0 first). */
  step: number;
}

export interface Link {
  from: string;
  to: string;
  tone: Tone;
  /** The curve, and the arrowhead at its end, as SVG path data. */
  d: string;
  head: string;
  step: number;
}

export interface Drawing {
  dots: Dot[];
  links: Link[];
}

const MAX_LABEL = 20;
export const short = (s: string) => (s.length > MAX_LABEL ? `${s.slice(0, MAX_LABEL - 1)}…` : s);
const r1 = (n: number) => Math.round(n * 10) / 10;

/** A gentle curve from the rim of circle a to the rim of circle b, bowed to one side, with an
 *  arrowhead where it arrives. */
export function curve(a: { x: number; y: number; r: number }, b: { x: number; y: number; r: number }, bow = 0.16): { d: string; head: string } {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const len = Math.hypot(dx, dy) || 1;
  const ux = dx / len;
  const uy = dy / len;
  const sx = a.x + ux * (a.r + 6);
  const sy = a.y + uy * (a.r + 6);
  const ex = b.x - ux * (b.r + 8);
  const ey = b.y - uy * (b.r + 8);
  // the control point sits off the middle, square to the line
  const cx = (sx + ex) / 2 - uy * len * bow;
  const cy = (sy + ey) / 2 + ux * len * bow;
  // the arrow points along the curve's last stretch
  const tx = ex - cx;
  const ty = ey - cy;
  const tl = Math.hypot(tx, ty) || 1;
  const hx = tx / tl;
  const hy = ty / tl;
  const k = 11;
  const wing = (s: number) => `${r1(ex - hx * k - hy * k * 0.6 * s)} ${r1(ey - hy * k + hx * k * 0.6 * s)}`;
  return {
    d: `M ${r1(sx)} ${r1(sy)} Q ${r1(cx)} ${r1(cy)} ${r1(ex)} ${r1(ey)}`,
    head: `M ${wing(1)} L ${r1(ex)} ${r1(ey)} L ${wing(-1)}`,
  };
}

const link = (dots: Dot[], from: string, to: string, tone: Tone, step: number, bow?: number): Link => {
  const a = dots.find((d) => d.id === from)!;
  const b = dots.find((d) => d.id === to)!;
  return { from, to, tone, step, ...curve(a, b, bow) };
};

/** Where each place of the trail sits: left to right across the board, gently up and down, so
 *  the same place stays in the same spot from slide to slide. */
export function trailSpot(i: number, n: number): { x: number; y: number } {
  const x = n <= 1 ? W / 2 : 110 + (i * (W - 220)) / (n - 1);
  const y = H / 2 - 30 + (n <= 1 ? 0 : i % 2 ? 55 : -55);
  return { x: r1(x), y };
}

/** The places of the work's trail, in order: the start, then each step. */
export function trailOf(stops: Stop[]): string[] {
  return stops.filter((s) => (s.role === "start" || s.role === "step") && s.at !== "home" && s.at?.kind === "node").map((s) => (s.at as { id: string }).id);
}

/** What the board shows at stop `at`. */
export function drawingFor(index: Index, map: CityMap, stops: Stop[], at: number): Drawing {
  const stop = stops[at];
  const name = (id: string) => short(index.byId.get(id)?.name ?? id);
  const dots: Dot[] = [];
  const links: Link[] = [];
  const trail = trailOf(stops);
  const cityName = (id: string) => short(map.cityById.get(id)?.label ?? index.byId.get(id)?.name ?? id);

  /** Where a place lives, so two places with one name can be told apart: its class, else its file. */
  const home = (id: string) => {
    const parent = index.byId.get(index.byId.get(id)?.parent ?? "");
    if (parent?.kind === "class") return `in ${short(parent.name)}`;
    const file = map.cityOf.get(id);
    return file ? `in ${cityName(file)}` : undefined;
  };

  const parts = () => {
    const core = overview(index, map).parts.filter((p) => p.functions > 0 && !isTesty(`${p.name}/`) && map.districts.some((d) => d.id === p.id));
    if (core.length === 1) {
      // one neighbourhood: show its biggest files instead
      return map.cities
        .filter((c) => c.district === core[0].id && !c.external)
        .sort((a, b) => b.buildings.length - a.buildings.length)
        .slice(0, 6)
        .map((c) => ({ id: c.id, label: short(c.label), size: c.buildings.length, sub: `${c.buildings.length} ${c.buildings.length === 1 ? "piece" : "pieces"}` }));
    }
    return core.slice(0, 6).map((p) => ({ id: p.id, label: short(p.name), size: p.functions, sub: `${p.modules} ${p.modules === 1 ? "file" : "files"}` }));
  };

  /** The trail up to and including place `upto` (an index into it). */
  const drawTrail = (upto: number, fresh: (i: number) => boolean, slow = true) => {
    for (let i = 0; i <= upto; i++) {
      const { x, y } = trailSpot(i, trail.length);
      const now = fresh(i);
      // on a step slide the arrow arrives first, then the new place; on the recap they alternate
      dots.push({ id: trail[i], label: name(trail[i]), sub: home(trail[i]), x, y, r: 30, tone: now ? "now" : "past", shape: "circle", step: now ? (slow ? 1 : i * 2) : 0 });
      if (i > 0) links.push(link(dots, trail[i - 1], trail[i], now ? "now" : "past", now ? (slow ? 0 : i * 2 - 1) : 0, i % 2 ? -0.12 : 0.12));
    }
  };

  switch (stop.role) {
    case "intro": {
      dots.push({ id: "repo", label: short(index.analysis.repo), x: W / 2, y: H / 2 - 30, r: 64, tone: "now", shape: "circle", step: 0 });
      const ps = parts();
      ps.forEach((p, i) => {
        const a = -Math.PI / 2 + (2 * Math.PI * i) / ps.length + 0.4;
        dots.push({ id: p.id, label: p.label, x: r1(W / 2 + Math.cos(a) * 320), y: r1(H / 2 - 30 + Math.sin(a) * 140), r: 14, tone: "ghost", shape: "circle", step: 1 + i });
      });
      break;
    }
    case "parts": {
      const ps = parts();
      const max = Math.max(1, ...ps.map((p) => p.size));
      ps.forEach((p, i) => {
        const x = ps.length === 1 ? W / 2 : 120 + (i * (W - 240)) / (ps.length - 1);
        const r = r1(18 + 46 * Math.sqrt(p.size / max));
        dots.push({ id: p.id, label: p.label, sub: p.sub, x: r1(x), y: H / 2 - 40 + (i % 2 ? 26 : -26), r, tone: "now", shape: "circle", step: i });
      });
      break;
    }
    case "start": {
      const s = startOf(index, map);
      const who = s?.how === "entry" ? "you run it" : s?.how === "door" ? "other programs" : "the rest of the code";
      const id = trail[0];
      if (!id) break;
      dots.push({ id: "who", label: who, x: 170, y: H / 2 - 30, r: 16, tone: "ghost", shape: "circle", step: 0 });
      dots.push({ id, label: name(id), sub: home(id), x: W / 2 + 60, y: H / 2 - 30, r: 46, tone: "now", shape: "circle", step: 2 });
      links.push(link(dots, "who", id, "now", 1, 0.1));
      break;
    }
    case "step": {
      const here = trail.indexOf((stop.at as { id: string }).id);
      drawTrail(here, (i) => i === here);
      break;
    }
    case "outside": {
      const id = (stop.at as { id: string }).id;
      const cat = (index.analysis.effects ?? []).find((e) => e.node === id)?.category ?? "";
      dots.push({ id, label: name(id), x: 330, y: H / 2 - 30, r: 42, tone: "now", shape: "circle", step: 0 });
      dots.push({ id: "world", label: EFFECT_SHORT[cat] ?? cat.replace(/_/g, " "), sub: "outside the program", x: 720, y: H / 2 - 30, r: 62, tone: "now", shape: "cloud", step: 2 });
      links.push(link(dots, id, "world", "now", 1, 0.14));
      break;
    }
    case "hub": {
      const hub = (stop.at as { id: string }).id;
      const hubCity = map.cityById.has(hub) ? hub : map.cityOf.get(hub);
      const count = new Map<string, number>();
      for (const e of index.analysis.edges) {
        if (e.kind !== "calls") continue;
        const from = map.cityOf.get(e.source);
        if (!from || from === hubCity || map.cityOf.get(e.target) !== hubCity || isTesty(index.byId.get(e.source)?.path)) continue;
        count.set(from, (count.get(from) ?? 0) + 1);
      }
      const callers = [...count].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([c]) => c);
      dots.push({ id: hub, label: name(hub), sub: "leaned on most", x: W / 2, y: H / 2 - 30, r: 46, tone: "now", shape: "circle", step: 0 });
      callers.forEach((c, i) => {
        const a = -Math.PI / 2 + (2 * Math.PI * i) / Math.max(callers.length, 1) + 0.3;
        dots.push({ id: c, label: cityName(c), x: r1(W / 2 + Math.cos(a) * 330), y: r1(H / 2 - 30 + Math.sin(a) * 150), r: 14, tone: "now", shape: "circle", step: 1 + i });
        links.push(link(dots, c, hub, "now", 1 + i, 0.06));
      });
      break;
    }
    case "recap": {
      if (trail.length) drawTrail(trail.length - 1, () => true, false);
      else
        parts().forEach((p, i, ps) => {
          const x = ps.length === 1 ? W / 2 : 120 + (i * (W - 240)) / (ps.length - 1);
          dots.push({ id: p.id, label: p.label, x: r1(x), y: H / 2 - 30, r: 26, tone: "now", shape: "circle", step: i });
        });
      break;
    }
  }
  return { dots, links };
}

/** How many draw steps the slide has, so the words can wait until the drawing is done. */
export const drawSteps = (d: Drawing) => Math.max(0, ...d.dots.filter((x) => x.tone !== "past").map((x) => x.step + 1), ...d.links.filter((x) => x.tone !== "past").map((x) => x.step + 1));

/** A cloud outline around (x, y): bumps of different sizes all the way round, as path data. */
export function cloudPath(x: number, y: number, r: number): string {
  const bumps = [1, 0.8, 0.95, 0.75, 1, 0.85, 0.9, 0.7];
  const pts = bumps.map((_, i) => {
    const a = (2 * Math.PI * i) / bumps.length;
    return [x + Math.cos(a) * r * 1.25, y + Math.sin(a) * r * 0.75];
  });
  let d = `M ${r1(pts[0][0])} ${r1(pts[0][1])}`;
  pts.forEach((_, i) => {
    const [bx, by] = pts[(i + 1) % pts.length];
    const br = r * 0.42 * bumps[i];
    d += ` A ${r1(br)} ${r1(br)} 0 0 0 ${r1(bx)} ${r1(by)}`;
  });
  return `${d} Z`;
}
