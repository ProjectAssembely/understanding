// The radio station: a Spotify playlist (or album, artist, show, track) played in Spotify's own
// embedded player at the foot of the map. No developer app and no sign-in in the map: the
// player uses the reader's Spotify login in this browser (full songs), or plays 30-second
// previews when they are not logged in.

const STORE = "understanding.station";
const KINDS = ["playlist", "album", "artist", "show", "episode", "track"] as const;
export type Kind = (typeof KINDS)[number];

export interface Station {
  kind: Kind;
  id: string;
}

/**
 * Reads a Spotify share link or URI: https://open.spotify.com/playlist/ID?si=…,
 * https://open.spotify.com/intl-de/album/ID, spotify:playlist:ID. Anything else is null.
 */
export function parseStation(text: string): Station | null {
  const t = text.trim();
  const uri = /^spotify:([a-z]+):([A-Za-z0-9]{10,40})$/.exec(t);
  if (uri) return asStation(uri[1], uri[2]);
  let u: URL;
  try {
    u = new URL(t);
  } catch {
    return null;
  }
  if (u.protocol !== "https:" || u.hostname !== "open.spotify.com") return null;
  const parts = u.pathname.split("/").filter(Boolean);
  if (parts[0]?.startsWith("intl-")) parts.shift();
  if (parts[0] === "embed") parts.shift();
  return parts.length >= 2 ? asStation(parts[0], parts[1]) : null;
}

function asStation(kind: string, id: string): Station | null {
  return (KINDS as readonly string[]).includes(kind) && /^[A-Za-z0-9]{10,40}$/.test(id) ? { kind: kind as Kind, id } : null;
}

/** Spotify's embed address for a station; theme 0 is its dark player. */
export const embedUrl = (s: Station, dark: boolean) =>
  `https://open.spotify.com/embed/${s.kind}/${s.id}?utm_source=generator${dark ? "&theme=0" : ""}`;

export function loadStation(): Station | null {
  try {
    const raw = localStorage.getItem(STORE);
    return raw ? parseStation(raw) : null;
  } catch {
    return null;
  }
}

export function storeStation(s: Station | null) {
  try {
    if (s) localStorage.setItem(STORE, `spotify:${s.kind}:${s.id}`);
    else localStorage.removeItem(STORE);
  } catch {
    /* not remembered */
  }
}

/**
 * Spotify's player tells its page when it plays or pauses (the messages its own iFrame API
 * reads). Answers true or false for such a message, or null for anything else.
 */
export function playingFrom(data: unknown): boolean | null {
  let d = data;
  if (typeof d === "string") {
    try {
      d = JSON.parse(d);
    } catch {
      return null;
    }
  }
  const m = d as { type?: string; payload?: { isPaused?: boolean; is_paused?: boolean } } | null;
  if (!m || m.type !== "playback_update" || !m.payload) return null;
  const paused = m.payload.isPaused ?? m.payload.is_paused;
  return typeof paused === "boolean" ? !paused : null;
}
