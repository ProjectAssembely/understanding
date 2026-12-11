// Fly-around camera for the flat city: the ground stays put and you move through it.
//   left-drag   look around
//   right-drag  slide over the ground (or shift + left-drag)
//   wheel       fly forward / back along the view
//   W A S D / arrow keys   move;  Q / E   down / up
// Speed grows with height, so crossing the city from high up is quick and moving between
// buildings close to the ground is precise.

import * as THREE from "three";

export class FlyNav {
  /** The point the camera looks at; flights move it together with the camera. */
  readonly target = new THREE.Vector3();
  private keys = new Set<string>();
  private drag: { x: number; y: number; mode: "look" | "slide" } | null = null;
  private readonly camera: THREE.PerspectiveCamera;
  private readonly minHeight: number;
  private readonly off: (() => void)[] = [];

  constructor(camera: THREE.PerspectiveCamera, el: HTMLElement, minHeight = 0.6) {
    this.camera = camera;
    this.minHeight = minHeight;
    const on = <K extends keyof WindowEventMap>(t: EventTarget, type: K, f: (e: WindowEventMap[K]) => void, opts?: AddEventListenerOptions) => {
      t.addEventListener(type, f as EventListener, opts);
      this.off.push(() => t.removeEventListener(type, f as EventListener));
    };
    on(el, "contextmenu", (e) => e.preventDefault());
    on(el, "pointerdown", (e) => {
      this.drag = { x: e.clientX, y: e.clientY, mode: e.button === 2 || e.shiftKey ? "slide" : "look" };
    });
    on(window, "pointerup", () => (this.drag = null));
    on(window, "pointermove", (e) => {
      if (!this.drag) return;
      const dx = e.clientX - this.drag.x;
      const dy = e.clientY - this.drag.y;
      this.drag.x = e.clientX;
      this.drag.y = e.clientY;
      if (this.drag.mode === "look") this.look(-dx * 0.004, -dy * 0.004);
      else this.slide(-dx, dy);
    });
    on(el, "wheel", (e) => {
      e.preventDefault();
      this.forward(-Math.sign(e.deltaY) * Math.max(1.2, this.height() * 0.12));
    }, { passive: false });
    const typing = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      return !!t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable);
    };
    on(window, "keydown", (e) => {
      if (typing(e)) return;
      const k = e.key.toLowerCase();
      if (["w", "a", "s", "d", "q", "e", "arrowup", "arrowdown", "arrowleft", "arrowright"].includes(k)) {
        this.keys.add(k);
        e.preventDefault();
      }
    });
    on(window, "keyup", (e) => this.keys.delete(e.key.toLowerCase()));
    on(window, "blur", () => this.keys.clear());
  }

  private height() {
    return Math.max(this.minHeight, this.camera.position.y);
  }

  /** Turn the view: yaw around the vertical, pitch up and down, standing still. */
  look(yaw: number, pitch: number) {
    const dir = this.target.clone().sub(this.camera.position);
    const dist = dir.length();
    const s = new THREE.Spherical().setFromVector3(dir);
    s.theta += yaw;
    // phi is measured from straight up: allow from a little above the horizon to straight down
    s.phi = THREE.MathUtils.clamp(s.phi - pitch, Math.PI * 0.38, Math.PI - 0.02);
    this.target.copy(this.camera.position).add(new THREE.Vector3().setFromSpherical(s).setLength(dist));
  }

  /** Move over the ground by a screen-sized amount, keeping the height. */
  slide(px: number, py: number) {
    const k = this.height() * 0.0025;
    this.move(px * k, py * k, 0);
  }

  /** Fly along the view direction. */
  forward(step: number) {
    const dir = this.target.clone().sub(this.camera.position).normalize();
    const p = this.camera.position.clone().addScaledVector(dir, step);
    if (p.y < this.minHeight) p.y = this.minHeight;
    const d = p.clone().sub(this.camera.position);
    this.camera.position.add(d);
    this.target.add(d);
  }

  /** right / forward on the ground, up in the air, all in world units */
  private move(right: number, ahead: number, up: number) {
    const fwd = this.target.clone().sub(this.camera.position);
    fwd.y = 0;
    if (fwd.lengthSq() < 1e-9) fwd.set(0, 0, -1);
    fwd.normalize();
    const side = new THREE.Vector3(-fwd.z, 0, fwd.x);
    const d = side.multiplyScalar(right).addScaledVector(fwd, ahead);
    d.y = up;
    if (this.camera.position.y + d.y < this.minHeight) d.y = this.minHeight - this.camera.position.y;
    this.camera.position.add(d);
    this.target.add(d);
  }

  update(dt: number) {
    if (this.keys.size) {
      const v = Math.max(4, this.height()) * dt;
      const k = (a: string, b: string) => (this.keys.has(a) || this.keys.has(b) ? 1 : 0);
      this.move(
        (k("d", "arrowright") - k("a", "arrowleft")) * v,
        (k("w", "arrowup") - k("s", "arrowdown")) * v,
        (this.keys.has("e") ? 1 : 0) * v - (this.keys.has("q") ? 1 : 0) * v,
      );
    }
    this.camera.lookAt(this.target);
  }

  dispose() {
    for (const f of this.off) f();
  }
}
