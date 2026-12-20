// The map's looks, chosen from the View menu in the top bar. "original" is the map as it has
// always been; "editorial" is a quieter, modern look: warm paper and stone, one clean typeface,
// flat matte surfaces, plain labels, and no sky decoration. Only colours and surfaces change:
// the layout, the facts and red/orange for findings are the same in every look.
//
// The page's own styling for a look lives in editorial.css, keyed on <html data-look="...">;
// what the 3D scene paints comes from here, layered over theme.ts.
import type { Theme, ThemeName } from "./theme";

export type LookName = "original" | "editorial";
export const LOOKS: { id: LookName; label: string; hint: string }[] = [
  { id: "original", label: "Original", hint: "The map as it has always looked" },
  { id: "editorial", label: "Quiet editorial", hint: "Paper and stone, one clean typeface, flat and calm" },
];

const KEY = "understanding.style";

export function readLook(raw: string | null): LookName {
  return raw === "editorial" ? "editorial" : "original";
}

/** The look the reader chose last in this browser (the original if none). */
export function savedLook(): LookName {
  try {
    return readLook(localStorage.getItem(KEY));
  } catch {
    return "original";
  }
}

/** Remember the look and tag the page with it, so the page's styles follow at once. */
export function applyLook(look: LookName): void {
  document.documentElement.dataset.look = look;
  try {
    localStorage.setItem(KEY, look);
  } catch {
    /* private windows keep it for this visit only */
  }
}

/** The look the page shows now (set by applyLook), for the pieces that only read colours. */
export function currentLook(): LookName {
  return readLook(document.documentElement.dataset.look ?? null);
}

export interface Fog {
  low: string;
  mid: string;
  high: string;
  strength: number;
}

/** What the 3D scene needs to know about a look beyond its theme colours. */
export interface SceneLook {
  /** City (module) colours; neighbours step through shades of these. Never red or orange. */
  palette?: string[];
  /** District plate colours. */
  districts?: string[];
  /** The sky's drifting fog; strength 0 leaves a plain, still gradient. */
  fog?: { day: Fog; night: Fog };
  /** A flat, matte board and slab edge instead of polished glass. */
  board?: { top: string; edge: string };
  /** How much of its module's colour a building's walls take (the original: 0.12). */
  wallTint: number;
  /** Leave out the sky's decoration: the cloud title, the sun, rare visitors, the carved name. */
  plainSky: boolean;
}

const EDITORIAL_LIGHT: Partial<Theme> = {
  skyTop: "#e9e6df", skyHorizon: "#f4f2ed", ground: "#e6e2d9", grass: "#efece5", plateTint: 0.06,
  glassBoard: false, station: false, street: "#e6e2d9", highway: "#e6e2d9", paving: "#f7f5f0", plaza: "#ece8df",
  lot: "#f7f5f0", yard: "#ebe7de", glass: "#d9d6ce", roof: "#f2efe8", externalBuilding: "#c9c3b6", fade: "#f0ede7",
  out: "#4c6b7d", in: "#9a5a38", self: "#b98a35", labelInk: "#2b2a27",
};
const EDITORIAL_DARK: Partial<Theme> = {
  skyTop: "#151514", skyHorizon: "#1e1e1c", ground: "#232321", grass: "#2a2a27", plateTint: 0.06,
  glassBoard: false, station: false, street: "#232321", highway: "#232321", paving: "#30302d", plaza: "#383834",
  lot: "#30302d", yard: "#2b2b28", glass: "#55544f", roof: "#45443f", externalBuilding: "#46443f", fade: "#1e1e1c",
  out: "#8fb2c4", in: "#d29a74", self: "#d9b46a", labelInk: "#ecebe6",
};

/** Theme colours a look changes, by light and dark. */
export const LOOK_THEMES: Record<LookName, Record<ThemeName, Partial<Theme>>> = {
  original: { light: {}, dark: {} },
  editorial: { light: EDITORIAL_LIGHT, dark: EDITORIAL_DARK },
};

const ORIGINAL_SCENE: SceneLook = { wallTint: 0.12, plainSky: false };
const EDITORIAL_SCENE: Record<ThemeName, SceneLook> = {
  light: {
    palette: ["#6f8a74", "#8a7a5e", "#5f7787", "#8c6b5c", "#77728a", "#6b8580", "#8a8460", "#7d6f7d", "#6e7a63"],
    districts: ["#6f8a74", "#5f7787", "#8c6b5c", "#77728a", "#8a8460", "#6b8580", "#7a7468"],
    fog: {
      day: { low: "#f4f2ed", mid: "#efece6", high: "#e9e6df", strength: 0 },
      night: { low: "#1e1e1c", mid: "#1a1a19", high: "#151514", strength: 0 },
    },
    board: { top: "#e6e2d9", edge: "#ebe8e1" },
    wallTint: 0.5,
    plainSky: true,
  },
  dark: {
    palette: ["#6f8a74", "#8a7a5e", "#5f7787", "#8c6b5c", "#77728a", "#6b8580", "#8a8460", "#7d6f7d", "#6e7a63"],
    districts: ["#6f8a74", "#5f7787", "#8c6b5c", "#77728a", "#8a8460", "#6b8580", "#7a7468"],
    fog: {
      day: { low: "#f4f2ed", mid: "#efece6", high: "#e9e6df", strength: 0 },
      night: { low: "#1e1e1c", mid: "#1a1a19", high: "#151514", strength: 0 },
    },
    board: { top: "#232321", edge: "#1b1b1a" },
    wallTint: 0.5,
    plainSky: true,
  },
};

export function sceneLook(look: LookName, theme: ThemeName): SceneLook {
  return look === "editorial" ? EDITORIAL_SCENE[theme] : ORIGINAL_SCENE;
}
