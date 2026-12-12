import { describe, expect, it } from "vitest";
import { authorizeUrl, base64url, clock, nextPollMs, pickArt, readPlayer, safeLink, validClientId } from "./spotify";
import { CHORDS, walk } from "./ambient";

const track = {
  is_playing: true,
  shuffle_state: true,
  progress_ms: 61_000,
  device: { name: "Laptop" },
  item: {
    name: "Blue in Green",
    duration_ms: 337_000,
    external_urls: { spotify: "https://open.spotify.com/track/abc" },
    artists: [{ name: "Miles Davis" }, { name: "Bill Evans" }],
    album: {
      name: "Kind of Blue",
      images: [
        { url: "https://i.scdn.co/big", width: 640 },
        { url: "https://i.scdn.co/small", width: 64 },
        { url: "https://i.scdn.co/mid", width: 300 },
      ],
    },
  },
};

describe("spotify", () => {
  it("reads what's playing", () => {
    const np = readPlayer(track, 5)!;
    expect(np).toMatchObject({
      playing: true,
      shuffle: true,
      title: "Blue in Green",
      artists: "Miles Davis, Bill Evans",
      album: "Kind of Blue",
      art: "https://i.scdn.co/mid",
      progressMs: 61_000,
      device: "Laptop",
      at: 5,
    });
  });
  it("reads podcasts and nothing at all", () => {
    const ep = readPlayer({ is_playing: false, item: { name: "Ep 1", show: { name: "Show", publisher: "Pub", images: [{ url: "https://i.scdn.co/s" }] } } })!;
    expect(ep.artists).toBe("Pub");
    expect(ep.art).toBe("https://i.scdn.co/s");
    expect(readPlayer({ is_playing: false, item: null })).toBeNull();
    expect(readPlayer(null)).toBeNull();
  });
  it("picks art", () => {
    expect(pickArt([])).toBeNull();
    expect(pickArt([{ url: "a", width: 64 }])).toBe("a");
  });
  it("asks often while playing, rarely otherwise", () => {
    expect(nextPollMs(null)).toBe(15_000);
    const np = readPlayer(track)!;
    expect(nextPollMs(np)).toBe(10_000);
    expect(nextPollMs({ ...np, progressMs: np.durationMs - 1000 })).toBe(2_000);
    expect(nextPollMs({ ...np, playing: false })).toBe(15_000);
  });
  it("builds the PKCE sign-in address", () => {
    const u = new URL(authorizeUrl("0123456789abcdef0123456789abcdef", "ch", "st", "http://127.0.0.1:8765/spotify"));
    expect(u.origin).toBe("https://accounts.spotify.com");
    expect(u.searchParams.get("code_challenge_method")).toBe("S256");
    expect(u.searchParams.get("redirect_uri")).toBe("http://127.0.0.1:8765/spotify");
    expect(u.searchParams.get("scope")).toBe("user-read-currently-playing user-read-playback-state");
    expect(base64url(new Uint8Array([251, 255, 254]))).toBe("-__-");
  });
  it("checks ids, links and clocks", () => {
    expect(validClientId("0123456789abcdef0123456789abcdef")).toBe(true);
    expect(validClientId("nope")).toBe(false);
    expect(safeLink("https://open.spotify.com/track/x")).toBeTruthy();
    expect(safeLink("javascript:alert(1)")).toBeNull();
    expect(clock(61_000)).toBe("1:01");
  });
});

describe("ambient jazz", () => {
  it("walks the bass into the next chord", () => {
    for (let i = 0; i < CHORDS.length; i++) {
      const line = walk(CHORDS[i], CHORDS[(i + 1) % CHORDS.length], () => 0.2);
      expect(line).toHaveLength(4);
      expect(line[0]).toBe(CHORDS[i].root);
      expect(Math.abs(line[3] - CHORDS[(i + 1) % CHORDS.length].root)).toBe(1);
    }
  });
});
