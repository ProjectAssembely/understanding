// "What's playing" from the reader's own Spotify, for the radio overlay. The page signs in with
// Spotify's PKCE flow (no secret: the reader's own Client ID from their own Spotify app), keeps
// the tokens in this browser only, and asks Spotify's Web API what is playing now. Only the
// live map (`understanding serve`, on 127.0.0.1) can do this: a saved file is not allowed to
// connect anywhere, and Spotify only accepts a loopback redirect on 127.0.0.1.

const STORE = "understanding.spotify";
const PENDING = "understanding.spotify.pending";
export const SCOPES = "user-read-currently-playing user-read-playback-state";
export const CALLBACK_PATH = "/spotify";
const ACCOUNTS = "https://accounts.spotify.com";
const API = "https://api.spotify.com/v1";

export interface Saved {
  clientId: string;
  access?: string;
  refresh?: string;
  /** ms since epoch when the access token runs out */
  expires?: number;
}

export interface NowPlaying {
  playing: boolean;
  shuffle: boolean;
  title: string;
  artists: string;
  album: string;
  art: string | null;
  url: string | null;
  progressMs: number;
  durationMs: number;
  device: string | null;
  /** when this was read (ms since epoch), for moving the progress bar between reads */
  at: number;
}

export const redirectUri = (origin = location.origin) => `${origin}${CALLBACK_PATH}`;

/** Spotify refuses "localhost" redirects; it wants the loopback address itself. */
export const onLoopback = (host = location.hostname) => host === "127.0.0.1" || host === "[::1]";

export function loadSaved(): Saved | null {
  try {
    const raw = localStorage.getItem(STORE);
    const s = raw ? (JSON.parse(raw) as Saved) : null;
    return s && typeof s.clientId === "string" ? s : null;
  } catch {
    return null;
  }
}

export function store(s: Saved | null) {
  try {
    if (s) localStorage.setItem(STORE, JSON.stringify(s));
    else localStorage.removeItem(STORE);
  } catch {
    /* storage refused: it simply won't be remembered */
  }
}

/** A Spotify Client ID is 32 hex characters. */
export const validClientId = (id: string) => /^[0-9a-f]{32}$/i.test(id.trim());

export function base64url(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function randomString(n = 64): string {
  const bytes = crypto.getRandomValues(new Uint8Array(n));
  const abc = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~";
  return Array.from(bytes, (b) => abc[b % abc.length]).join("");
}

export async function challengeFor(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return base64url(new Uint8Array(digest));
}

export function authorizeUrl(clientId: string, challenge: string, state: string, redirect = redirectUri()): string {
  const q = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    scope: SCOPES,
    code_challenge_method: "S256",
    code_challenge: challenge,
    redirect_uri: redirect,
    state,
  });
  return `${ACCOUNTS}/authorize?${q}`;
}

/** Leaves the page for Spotify's sign-in; it comes back to /spotify with a code. */
export async function signIn(clientId: string) {
  const verifier = randomString(64);
  const state = randomString(16);
  sessionStorage.setItem(PENDING, JSON.stringify({ verifier, state, clientId }));
  store({ clientId });
  location.assign(authorizeUrl(clientId, await challengeFor(verifier), state));
}

async function tokenRequest(body: Record<string, string>): Promise<Saved & { clientId: string }> {
  const r = await fetch(`${ACCOUNTS}/api/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(body),
  });
  const out = (await r.json().catch(() => ({}))) as {
    access_token?: string;
    refresh_token?: string;
    expires_in?: number;
    error_description?: string;
    error?: string;
  };
  if (!r.ok || !out.access_token) throw new Error(out.error_description ?? out.error ?? `Spotify answered ${r.status}`);
  return {
    clientId: body.client_id,
    access: out.access_token,
    refresh: out.refresh_token ?? body.refresh_token,
    expires: Date.now() + (out.expires_in ?? 3600) * 1000 - 30_000,
  };
}

let finishing: Promise<string | null> | null = null;
/**
 * If this page is Spotify's redirect back, trade the code for tokens and tidy the address.
 * Answers null when there was nothing to do (or it worked), or a short reason when it failed.
 */
export function finishSignIn(): Promise<string | null> {
  finishing ??= (async () => {
    if (location.pathname !== CALLBACK_PATH) return null;
    const q = new URLSearchParams(location.search);
    history.replaceState(null, "", "/");
    const pending = sessionStorage.getItem(PENDING);
    sessionStorage.removeItem(PENDING);
    if (q.get("error")) return q.get("error") === "access_denied" ? "Spotify sign-in was cancelled." : `Spotify said: ${q.get("error")}`;
    const code = q.get("code");
    if (!code || !pending) return null;
    const p = JSON.parse(pending) as { verifier: string; state: string; clientId: string };
    if (q.get("state") !== p.state) return "That Spotify sign-in didn't match this page. Try again.";
    try {
      store(
        await tokenRequest({
          grant_type: "authorization_code",
          code,
          redirect_uri: redirectUri(),
          client_id: p.clientId,
          code_verifier: p.verifier,
        }),
      );
      return null;
    } catch (e) {
      return `Couldn't finish signing in: ${(e as Error).message}`;
    }
  })();
  return finishing;
}

export class SignedOut extends Error {}
export class SlowDown extends Error {
  constructor(public seconds: number) {
    super("Spotify asked us to wait");
  }
}

async function accessToken(): Promise<string> {
  const s = loadSaved();
  if (!s?.refresh && !s?.access) throw new SignedOut("not signed in");
  if (s.access && s.expires && Date.now() < s.expires) return s.access;
  if (!s.refresh) throw new SignedOut("signed out");
  try {
    const next = await tokenRequest({ grant_type: "refresh_token", refresh_token: s.refresh, client_id: s.clientId });
    store(next);
    return next.access!;
  } catch {
    store({ clientId: s.clientId });
    throw new SignedOut("Spotify sign-in ran out");
  }
}

/** What's playing now, or null when nothing is. */
export async function nowPlaying(): Promise<NowPlaying | null> {
  let token = await accessToken();
  for (let tries = 0; tries < 2; tries++) {
    const r = await fetch(`${API}/me/player?additional_types=episode`, { headers: { Authorization: `Bearer ${token}` } });
    if (r.status === 204) return null;
    if (r.status === 429) throw new SlowDown(Number(r.headers.get("Retry-After")) || 30);
    if (r.status === 401 && tries === 0) {
      const s = loadSaved();
      if (s) store({ ...s, expires: 0 });
      token = await accessToken();
      continue;
    }
    if (r.status === 401 || r.status === 403) throw new SignedOut("Spotify refused: sign in again");
    if (!r.ok) throw new Error(`Spotify answered ${r.status}`);
    return readPlayer(await r.json());
  }
  return null;
}

interface Img {
  url: string;
  width?: number | null;
}
/** Turns Spotify's playback state into what the overlay shows. Kept pure for tests. */
export function readPlayer(p: unknown, at = Date.now()): NowPlaying | null {
  const o = p as {
    is_playing?: boolean;
    shuffle_state?: boolean;
    progress_ms?: number | null;
    device?: { name?: string };
    item?: {
      name?: string;
      duration_ms?: number;
      external_urls?: { spotify?: string };
      artists?: { name: string }[];
      album?: { name?: string; images?: Img[] };
      show?: { name?: string; publisher?: string; images?: Img[] };
      images?: Img[];
    } | null;
  } | null;
  const item = o?.item;
  if (!o || !item?.name) return null;
  const images = item.album?.images ?? item.images ?? item.show?.images ?? [];
  return {
    playing: !!o.is_playing,
    shuffle: !!o.shuffle_state,
    title: item.name,
    artists: item.artists?.length ? item.artists.map((a) => a.name).join(", ") : (item.show?.publisher ?? item.show?.name ?? ""),
    album: item.album?.name ?? item.show?.name ?? "",
    art: pickArt(images),
    url: item.external_urls?.spotify ?? null,
    progressMs: o.progress_ms ?? 0,
    durationMs: item.duration_ms ?? 0,
    device: o.device?.name ?? null,
    at,
  };
}

/** The smallest picture that is still sharp at the overlay's size. */
export function pickArt(images: Img[], want = 96): string | null {
  if (!images.length) return null;
  const sized = images.filter((i) => i.width).sort((a, b) => a.width! - b.width!);
  return (sized.find((i) => i.width! >= want) ?? sized[sized.length - 1] ?? images[0]).url;
}

/** How long to wait before asking again: often while a song plays, rarely otherwise. */
export function nextPollMs(np: NowPlaying | null): number {
  if (!np || !np.playing) return 15_000;
  const left = np.durationMs - np.progressMs;
  // look again just after the song should end, so the next one shows promptly
  return Math.max(2_000, Math.min(10_000, left + 800));
}

export function clock(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

/** Only Spotify's own links are opened from the overlay. */
export const safeLink = (url: string | null) => (url && url.startsWith("https://open.spotify.com/") ? url : null);
