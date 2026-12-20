import { describe, expect, it } from "vitest";
import { readLook, sceneLook } from "./looks";
import { THEMES, themeFor } from "./theme";

describe("looks", () => {
  it("opens on the original look unless the editorial one was chosen", () => {
    expect(readLook(null)).toBe("original");
    expect(readLook("glass")).toBe("original");
    expect(readLook("editorial")).toBe("editorial");
  });

  it("leaves the original theme exactly as it was", () => {
    expect(themeFor("light")).toBe(THEMES.light);
    expect(themeFor("dark", "original")).toBe(THEMES.dark);
    expect(sceneLook("original", "light")).toEqual({ wallTint: 0.12, plainSky: false });
  });

  it("lays the editorial colours over the theme without changing it", () => {
    const t = themeFor("light", "editorial");
    expect(t.glassBoard).toBe(false);
    expect(t.station).toBe(false);
    expect(t.findingGlow).toBe(THEMES.light.findingGlow);
    expect(THEMES.light.glassBoard).toBe(true);
    expect(themeFor("dark", "editorial").station).toBe(false);
  });

  it("keeps red and orange out of the editorial city colours (they are for findings)", () => {
    for (const theme of ["light", "dark"] as const) {
      const l = sceneLook("editorial", theme);
      for (const hex of [...(l.palette ?? []), ...(l.districts ?? [])]) {
        const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
        // a hue is "red/orange" when red clearly leads green and blue and it is saturated
        const reddish = r - Math.max(g, b) > 40;
        expect(reddish, hex).toBe(false);
      }
    }
  });
});
