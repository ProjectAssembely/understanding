// Quiet background sound for when no music is playing: by day two real field recordings (a small
// brook and forest birds, CC0, inlined in the page), at night a slow jazz trio made live with the
// Web Audio API (soft electric piano, upright bass, brushes). Everything goes through
// one master gain kept very low, and the two moods cross-fade when the look changes.

import BIRDS from "./assets/sounds/forest-birds.mp3?inline";
import BROOK from "./assets/sounds/brook.mp3?inline";

export type Mood = "day" | "night";

/** Slider position to gain: squared, so the low end of the slider is usable; 0.6 is the old level. */
export const curve = (v: number) => (v * v) / 0.36;

/** Equal-power fade curves, so two passes of a recording overlap without a dip or a bump. */
export function equalPower(rising: boolean, n = 64): Float32Array {
  const c = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const x = i / (n - 1);
    c[i] = rising ? Math.sin((x * Math.PI) / 2) : Math.cos((x * Math.PI) / 2);
  }
  return c;
}

/** The master level: gently audible, under thought rather than over it (about -30 dBFS). */
export const LEVEL = 0.9;

const midi = (n: number) => 440 * 2 ** ((n - 69) / 12);

/** Slow ii-V-I-vi and a turnaround in F: chord tones as MIDI notes, root first. */
export const CHORDS: { root: number; tones: number[] }[] = [
  { root: 43, tones: [58, 62, 65, 69] }, // Gm9 (G Bb D F A, voiced Bb D F A)
  { root: 36, tones: [58, 62, 64, 69] }, // C13 (C E Bb A D)
  { root: 41, tones: [57, 60, 64, 67] }, // Fmaj9 (A C E G)
  { root: 38, tones: [57, 60, 65, 64] }, // Dm9 (F A C E)
  { root: 46, tones: [57, 60, 62, 65] }, // Bbmaj7 (A C D F)
  { root: 45, tones: [55, 60, 64, 67] }, // Am7
  { root: 43, tones: [58, 62, 65, 69] }, // Gm9
  { root: 36, tones: [58, 62, 64, 68] }, // C7b9 colour
];

/** A walking bass line for one bar: root, two chord tones, then a step into the next root. */
export function walk(chord: { root: number; tones: number[] }, next: { root: number }, rnd = Math.random): number[] {
  const r = chord.root;
  const third = r + ((chord.tones[1] - r) % 12 === 4 ? 4 : 3);
  const fifth = r + 7;
  const approach = next.root + (rnd() < 0.5 ? -1 : 1);
  const middle = rnd() < 0.5 ? [third, fifth] : [fifth, third];
  return [r, ...middle, approach];
}

export class Ambient {
  private ctx: AudioContext | null = null;
  private master!: GainNode;
  private verb!: ConvolverNode;
  private noise!: AudioBuffer;
  private moods: Partial<Record<Mood, { out: GainNode; stop: () => void }>> = {};
  private mood: Mood | null = null;
  private timer: number | undefined;

  /** Must be called from a click or key press the first time (browsers' autoplay rule). */
  start(mood: Mood) {
    if (!this.ctx) this.init();
    window.clearTimeout(this.timer);
    void this.ctx!.resume();
    this.set(mood);
  }

  private vol = 0.6;
  /** The reader's volume, 0 to 1 (eased so the slider feels even). */
  setVolume(v: number) {
    this.vol = Math.min(1, Math.max(0, v));
    if (this.ctx) this.master.gain.setTargetAtTime(LEVEL * curve(this.vol), this.ctx.currentTime, 0.08);
  }

  /** Lets a remembered "on" begin, from inside a click or key press. */
  wake() {
    if (this.mood && this.ctx?.state === "suspended") void this.ctx.resume();
  }

  get running() {
    return this.mood !== null;
  }

  /** Cross-fades to another mood over a few seconds. */
  set(mood: Mood) {
    if (!this.ctx || this.mood === mood) return;
    const t = this.ctx.currentTime;
    if (this.mood) this.fadeOut(this.mood, 3);
    this.mood = mood;
    const m = mood === "day" ? this.day() : this.night();
    m.out.gain.setValueAtTime(0, t);
    // a slow, eased fade in
    m.out.gain.setTargetAtTime(1, t, 1.6);
    this.moods[mood] = m;
  }

  /** Fades everything out; the audio clock sleeps once it is quiet. */
  stop() {
    if (!this.ctx || !this.mood) return;
    this.fadeOut(this.mood, 3);
    this.mood = null;
    window.clearTimeout(this.timer);
    this.timer = window.setTimeout(() => {
      if (!this.mood) void this.ctx?.suspend();
    }, 3500);
  }

  private fadeOut(mood: Mood, secs: number) {
    const m = this.moods[mood];
    if (!m || !this.ctx) return;
    const t = this.ctx.currentTime;
    m.out.gain.cancelScheduledValues(t);
    m.out.gain.setValueAtTime(m.out.gain.value, t);
    m.out.gain.setTargetAtTime(0, t, secs / 4);
    delete this.moods[mood];
    window.setTimeout(() => m.stop(), secs * 1000 + 200);
  }

  private init() {
    const ctx = new AudioContext();
    this.ctx = ctx;
    this.master = ctx.createGain();
    this.master.gain.value = LEVEL * curve(this.vol);
    // a gentle limiter so nothing ever jumps out
    const comp = ctx.createDynamicsCompressor();
    comp.threshold.value = -24;
    comp.ratio.value = 4;
    this.master.connect(comp).connect(ctx.destination);
    // one noise buffer for water, wind and brushes
    const n = ctx.sampleRate * 4;
    this.noise = ctx.createBuffer(2, n, ctx.sampleRate);
    for (let c = 0; c < 2; c++) {
      const d = this.noise.getChannelData(c);
      for (let i = 0; i < n; i++) d[i] = Math.random() * 2 - 1;
    }
    // a soft room: decaying noise as the impulse response
    const len = Math.floor(ctx.sampleRate * 2.6);
    const ir = ctx.createBuffer(2, len, ctx.sampleRate);
    for (let c = 0; c < 2; c++) {
      const d = ir.getChannelData(c);
      for (let i = 0; i < len; i++) d[i] = (Math.random() * 2 - 1) * (1 - i / len) ** 3;
    }
    this.verb = ctx.createConvolver();
    this.verb.buffer = ir;
    const wet = ctx.createGain();
    wet.gain.value = 0.35;
    this.verb.connect(wet).connect(this.master);
  }

  /** A slow wobble on an AudioParam, so nothing is perfectly steady. */
  private lfo(param: AudioParam, rate: number, depth: number): OscillatorNode {
    const ctx = this.ctx!;
    const o = ctx.createOscillator();
    o.frequency.value = rate;
    const g = ctx.createGain();
    g.gain.value = depth;
    o.connect(g).connect(param);
    o.start();
    return o;
  }

  // ---- day: a small brook and real birds in a forest -------------------------------------------
  // Two field recordings (CC0, see assets/CREDITS.md), each looped with long equal-power
  // crossfades so there is no seam; their lengths differ, so they rarely line up the same way.
  private day() {
    const ctx = this.ctx!;
    const out = ctx.createGain();
    // the recordings sit a little under the trio: present, never in the way
    const lift = ctx.createGain();
    lift.gain.value = 0.75;
    out.connect(lift).connect(this.master);
    let alive = true;
    const loops: (() => void)[] = [];
    for (const [data, level, fade] of [
      [BIRDS, 1.0, 4],
      [BROOK, 0.6, 3],
    ] as const) {
      this.recording(data)
        .then((buf) => {
          if (!alive) return;
          const g = ctx.createGain();
          g.gain.value = level;
          g.connect(out);
          loops.push(this.crossLoop(buf, g, fade));
        })
        .catch(() => {
          /* a browser that can't decode it stays quiet rather than break the map */
        });
    }
    return {
      out,
      stop: () => {
        alive = false;
        loops.forEach((s) => s());
        out.disconnect();
      },
    };
  }

  private decoded = new Map<string, Promise<AudioBuffer>>();
  /** Decodes a bundled recording once (it is inlined in the page, so nothing is fetched). */
  private recording(dataUrl: string): Promise<AudioBuffer> {
    let p = this.decoded.get(dataUrl);
    if (!p) {
      const bin = atob(dataUrl.slice(dataUrl.indexOf(",") + 1));
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      p = this.ctx!.decodeAudioData(bytes.buffer);
      this.decoded.set(dataUrl, p);
    }
    return p;
  }

  /** Plays a buffer over and over, each pass fading into the next over `fade` seconds. */
  private crossLoop(buf: AudioBuffer, dest: AudioNode, fade: number): () => void {
    const ctx = this.ctx!;
    const trim = 0.15; // skip the encoder's silent edges
    const len = buf.duration - 2 * trim;
    const up = equalPower(true);
    const down = equalPower(false);
    let next = ctx.currentTime + 0.05;
    let first = true;
    const live: AudioBufferSourceNode[] = [];
    const tick = () => {
      while (next < ctx.currentTime + 6) {
        const src = ctx.createBufferSource();
        src.buffer = buf;
        const g = ctx.createGain();
        src.connect(g).connect(dest);
        if (first) g.gain.setValueAtTime(1, next);
        else g.gain.setValueCurveAtTime(up, next, fade);
        g.gain.setValueCurveAtTime(down, next + len - fade, fade);
        src.start(next, trim, len);
        live.push(src);
        src.onended = () => live.splice(live.indexOf(src), 1);
        first = false;
        next += len - fade;
      }
    };
    tick();
    const iv = window.setInterval(tick, 1000);
    return () => {
      window.clearInterval(iv);
      for (const s of live) {
        try {
          s.stop();
        } catch {
          /* already stopped */
        }
      }
    };
  }

  // ---- night: a slow jazz trio ----------------------------------------------------------------
  private night() {
    const ctx = this.ctx!;
    const out = ctx.createGain();
    // the trio sits a little lower than the stream, so both moods feel equally quiet
    const trim = ctx.createGain();
    trim.gain.value = 0.62;
    out.connect(trim).connect(this.master);
    const keys = ctx.createGain();
    keys.gain.value = 0.9;
    // a slow tremolo, the electric piano's sway
    this.lfo(keys.gain, 4.2, 0.08);
    const warm = ctx.createBiquadFilter();
    warm.type = "lowpass";
    warm.frequency.value = 2400;
    keys.connect(warm).connect(out);
    warm.connect(this.verb);

    const beat = 60 / 66; // a slow 66 bpm
    const swing = beat * 0.62; // the long half of a swung pair
    let bar = 0;
    let next = ctx.currentTime + 0.4;
    let alive = true;
    const iv = window.setInterval(() => schedule(), 400);
    const schedule = () => {
      if (!alive) return;
      while (next < ctx.currentTime + 2.5) {
        const chord = CHORDS[bar % CHORDS.length];
        const after = CHORDS[(bar + 1) % CHORDS.length];
        // piano: the chord on one, sometimes pushed to the "and" of two
        const push = Math.random() < 0.35;
        this.rhodes(keys, chord.tones, push ? next + beat + swing : next, 0.075, 3.4);
        if (!push && Math.random() < 0.4) this.rhodes(keys, chord.tones.slice(1), next + 2 * beat + swing, 0.045, 2);
        // a few melody notes from the chord, high and sparse
        if (Math.random() < 0.55) {
          const n = 1 + Math.floor(Math.random() * 3);
          for (let i = 0; i < n; i++) {
            const tone = chord.tones[Math.floor(Math.random() * chord.tones.length)] + 12;
            const at = next + (1 + i + (Math.random() < 0.5 ? 0 : swing / beat)) * beat;
            this.rhodes(keys, [tone], at, 0.06, 1.8);
          }
        }
        // bass: walking quarter notes
        walk(chord, after).forEach((n, i) => this.bass(out, n, next + i * beat));
        // brushes: a soft swish on two and four, a tap on the swung eighths
        for (let i = 0; i < 4; i++) {
          if (i % 2 === 1) this.brush(out, next + i * beat, 0.035, 0.24);
          if (Math.random() < 0.5) this.brush(out, next + i * beat + swing, 0.015, 0.06);
        }
        next += 4 * beat;
        bar++;
      }
    };
    schedule();
    return {
      out,
      stop: () => {
        alive = false;
        window.clearInterval(iv);
        out.disconnect();
        keys.disconnect();
      },
    };
  }

  private rhodes(dest: AudioNode, notes: number[], at: number, level: number, decay: number) {
    const ctx = this.ctx!;
    for (const n of notes) {
      const f = midi(n);
      const g = ctx.createGain();
      g.gain.setValueAtTime(0, at);
      g.gain.linearRampToValueAtTime(level, at + 0.01);
      g.gain.exponentialRampToValueAtTime(level * 0.35, at + 0.4);
      g.gain.exponentialRampToValueAtTime(0.0001, at + decay);
      g.connect(dest);
      // the tone, plus the bell-like partial that fades fast
      const o = ctx.createOscillator();
      o.type = "sine";
      o.frequency.value = f;
      o.detune.value = Math.random() * 6 - 3;
      o.connect(g);
      const bell = ctx.createOscillator();
      bell.type = "sine";
      bell.frequency.value = f * 4;
      const bg = ctx.createGain();
      bg.gain.setValueAtTime(0.18, at);
      bg.gain.exponentialRampToValueAtTime(0.001, at + 0.25);
      bell.connect(bg).connect(g);
      for (const x of [o, bell]) {
        x.start(at);
        x.stop(at + decay + 0.05);
      }
    }
  }

  private bass(dest: AudioNode, note: number, at: number) {
    const ctx = this.ctx!;
    const o = ctx.createOscillator();
    o.type = "triangle";
    o.frequency.value = midi(note);
    const lp = ctx.createBiquadFilter();
    lp.type = "lowpass";
    lp.frequency.setValueAtTime(900, at);
    lp.frequency.exponentialRampToValueAtTime(280, at + 0.3);
    const g = ctx.createGain();
    g.gain.setValueAtTime(0, at);
    g.gain.linearRampToValueAtTime(0.22, at + 0.012);
    g.gain.exponentialRampToValueAtTime(0.06, at + 0.35);
    g.gain.exponentialRampToValueAtTime(0.0001, at + 0.85);
    o.connect(lp).connect(g).connect(dest);
    o.start(at);
    o.stop(at + 0.9);
  }

  private brush(dest: AudioNode, at: number, level: number, len: number) {
    const ctx = this.ctx!;
    const src = ctx.createBufferSource();
    src.buffer = this.noise;
    const hp = ctx.createBiquadFilter();
    hp.type = "bandpass";
    hp.frequency.value = 5500;
    hp.Q.value = 0.9;
    const soft = ctx.createBiquadFilter();
    soft.type = "lowpass";
    soft.frequency.value = 7000;
    const g = ctx.createGain();
    g.gain.setValueAtTime(0, at);
    g.gain.linearRampToValueAtTime(level, at + len * 0.4);
    g.gain.exponentialRampToValueAtTime(0.0001, at + len);
    src.connect(hp).connect(soft).connect(g).connect(dest);
    src.start(at, Math.random() * 3);
    src.stop(at + len + 0.05);
  }
}
