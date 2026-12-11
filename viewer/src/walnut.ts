// The light mode side panels are walnut: a real photographed wood texture, "Dark Wood" by
// Jenelle van Heerden from Poly Haven (CC0), turned upright and toned to a dark walnut.
// See src/assets/CREDITS.md.
import walnut from "./assets/walnut.jpg?url";

/** Put the walnut on the page as the --walnut CSS variable. */
export function applyWalnut() {
  if (typeof document === "undefined") return;
  document.documentElement.style.setProperty("--walnut", `url("${walnut}")`);
}
