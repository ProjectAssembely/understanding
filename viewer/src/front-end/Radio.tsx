// The radio: Spotify's own player for the reader's chosen playlist, in a small frosted card at
// the foot of the map. Turning the radio off (the top bar's Radio button) stops the music.
import { useEffect, useState } from "react";
import { isLive } from "../live";
import { embedUrl, loadStation, parseStation, playingFrom, storeStation, type Station } from "./station";

interface Props {
  dark: boolean;
  onPlaying: (playing: boolean) => void;
  onClose: () => void;
}

export function Radio({ dark, onPlaying, onClose }: Props) {
  const [station, setStation] = useState<Station | null>(loadStation);
  const [tuning, setTuning] = useState(() => !loadStation());
  const [menu, setMenu] = useState(false);

  // the player says when it plays or pauses; the quiet nature/jazz sound steps aside meanwhile
  useEffect(() => {
    const heard = (e: MessageEvent) => {
      if (e.origin !== "https://open.spotify.com") return;
      const p = playingFrom(e.data);
      if (p !== null) onPlaying(p);
    };
    // if the player stays quiet about it, a click into it is taken as "play"
    const clicked = () => {
      window.setTimeout(() => {
        if (document.activeElement instanceof HTMLIFrameElement && document.activeElement.closest(".radio")) onPlaying(true);
      }, 0);
    };
    window.addEventListener("message", heard);
    window.addEventListener("blur", clicked);
    return () => {
      window.removeEventListener("message", heard);
      window.removeEventListener("blur", clicked);
      onPlaying(false);
    };
  }, [onPlaying]);

  if (!isLive) {
    return (
      <div className="radio setup" role="dialog" aria-label="Radio">
        <div className="radio-head">
          <strong>Radio</strong>
          <button className="radio-more" onClick={onClose} aria-label="Turn the radio off" title="Turn the radio off">×</button>
        </div>
        <p>The radio plays in the live map. Open it with <code>understanding serve</code>, since a saved file isn't allowed to connect anywhere.</p>
      </div>
    );
  }

  if (tuning || !station) {
    return (
      <Tune
        current={station}
        onPick={(s) => {
          storeStation(s);
          setStation(s);
          setTuning(false);
        }}
        onCancel={station ? () => setTuning(false) : onClose}
      />
    );
  }

  return (
    <div className="radio station" role="region" aria-label="Radio">
      <div className="radio-head">
        <strong>Radio</strong>
        <button className="radio-more" onClick={() => setMenu(!menu)} aria-label="Radio settings" title="Radio settings">⋯</button>
      </div>
      <iframe
        key={`${station.kind}:${station.id}:${dark}`}
        title="Spotify player"
        src={embedUrl(station, dark)}
        allow="autoplay; clipboard-write; encrypted-media; fullscreen; picture-in-picture"
      />
      {menu && (
        <div className="radio-menu" role="menu">
          <button role="menuitem" onClick={() => { setMenu(false); setTuning(true); }}>Change station</button>
          <button role="menuitem" onClick={onClose}>Turn the radio off</button>
        </div>
      )}
    </div>
  );
}

function Tune({ current, onPick, onCancel }: { current: Station | null; onPick: (s: Station) => void; onCancel: () => void }) {
  const [text, setText] = useState("");
  const picked = parseStation(text);
  return (
    <div className="radio setup" role="dialog" aria-label="Pick a station">
      <div className="radio-head">
        <strong>Radio</strong>
        <span className="muted small">plays a Spotify playlist while you look around</span>
        <button className="radio-more" onClick={onCancel} aria-label="Close" title="Close">×</button>
      </div>
      <p>In Spotify, open a playlist, choose Share, then Copy link, and paste it here.</p>
      <div className="radio-connect">
        <input
          autoFocus
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && picked) onPick(picked);
            if (e.key === "Escape") onCancel();
          }}
          placeholder="https://open.spotify.com/playlist/…"
          spellCheck={false}
          aria-label="Spotify playlist link"
        />
        <button className="sunk solid" disabled={!picked} onClick={() => picked && onPick(picked)}>
          Tune in
        </button>
      </div>
      {text && !picked && <p className="radio-note">That doesn't look like a Spotify link.</p>}
      <p className="muted small">
        Full songs when you're logged in to Spotify in this browser, 30-second previews when you're not.
        {current && " Your current station stays until you pick another."}
      </p>
    </div>
  );
}
