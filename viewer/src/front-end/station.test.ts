import { describe, expect, it } from "vitest";
import { embedUrl, parseStation, playingFrom } from "./station";

describe("station", () => {
  it("reads Spotify links and URIs", () => {
    expect(parseStation("https://open.spotify.com/playlist/37i9dQZF1DX4sWSpwq3LiO?si=abc123")).toEqual({ kind: "playlist", id: "37i9dQZF1DX4sWSpwq3LiO" });
    expect(parseStation(" https://open.spotify.com/intl-de/album/1weenld61qoidwYuZ1GESA ")).toEqual({ kind: "album", id: "1weenld61qoidwYuZ1GESA" });
    expect(parseStation("https://open.spotify.com/embed/playlist/37i9dQZF1DX4sWSpwq3LiO")?.kind).toBe("playlist");
    expect(parseStation("spotify:playlist:37i9dQZF1DX4sWSpwq3LiO")?.id).toBe("37i9dQZF1DX4sWSpwq3LiO");
  });
  it("refuses anything else", () => {
    expect(parseStation("https://evil.example/playlist/37i9dQZF1DX4sWSpwq3LiO")).toBeNull();
    expect(parseStation("http://open.spotify.com/playlist/37i9dQZF1DX4sWSpwq3LiO")).toBeNull();
    expect(parseStation("https://open.spotify.com/user/someone")).toBeNull();
    expect(parseStation("https://open.spotify.com/playlist/../../x")).toBeNull();
    expect(parseStation("not a link")).toBeNull();
  });
  it("builds the player address", () => {
    const s = { kind: "playlist" as const, id: "37i9dQZF1DX4sWSpwq3LiO" };
    expect(embedUrl(s, false)).toBe("https://open.spotify.com/embed/playlist/37i9dQZF1DX4sWSpwq3LiO?utm_source=generator");
    expect(embedUrl(s, true)).toContain("&theme=0");
  });
  it("hears play and pause from the player", () => {
    expect(playingFrom({ type: "playback_update", payload: { isPaused: false } })).toBe(true);
    expect(playingFrom(JSON.stringify({ type: "playback_update", payload: { isPaused: true } }))).toBe(false);
    expect(playingFrom({ type: "ready" })).toBeNull();
    expect(playingFrom("garbage")).toBeNull();
  });
});
