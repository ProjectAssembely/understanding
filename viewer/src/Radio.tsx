// The radio: a small frosted card at the foot of the map showing what the reader is playing on
// Spotify (title, artist, cover, whether shuffle is on). Setup lives in the same card.
import { useEffect, useRef, useState } from "react";
import { isLive } from "./live";
import {
  clock,
  finishSignIn,
  loadSaved,
  nextPollMs,
  nowPlaying,
  onLoopback,
  redirectUri,
  safeLink,
  signIn,
  SignedOut,
  SlowDown,
  store,
  validClientId,
  type NowPlaying,
} from "./spotify";

type Phase = "setup" | "on";

export interface RadioState {
  phase: Phase;
  np: NowPlaying | null;
  note: string | null;
  disconnect: () => void;
}

/**
 * Keeps up with what's playing on Spotify while `active` (the radio is showing, or the ambient
 * sound needs to know whether to step aside): often while a song plays, rarely when paused,
 * never while the tab is hidden.
 */
export function useNowPlaying(active: boolean): RadioState {
  const [phase, setPhase] = useState<Phase>(() => (loadSaved()?.refresh ? "on" : "setup"));
  const [np, setNp] = useState<NowPlaying | null>(null);
  const [note, setNote] = useState<string | null>(null);

  // coming back from Spotify's sign-in page
  useEffect(() => {
    finishSignIn().then((why) => {
      if (why) setNote(why);
      if (loadSaved()?.refresh) setPhase("on");
    });
  }, []);

  const timer = useRef<number | undefined>(undefined);
  useEffect(() => {
    if (phase !== "on" || !active) return;
    let alive = true;
    const poll = async () => {
      window.clearTimeout(timer.current);
      if (document.hidden) return;
      let wait = 15_000;
      try {
        const now = await nowPlaying();
        if (!alive) return;
        setNp(now);
        setNote(null);
        wait = nextPollMs(now);
      } catch (e) {
        if (!alive) return;
        if (e instanceof SignedOut) {
          setNp(null);
          setPhase("setup");
          setNote(e.message);
          return;
        }
        if (e instanceof SlowDown) wait = e.seconds * 1000;
        else setNote("Can't reach Spotify right now.");
        wait = Math.max(wait, 30_000);
      }
      timer.current = window.setTimeout(poll, wait);
    };
    const seen = () => {
      if (!document.hidden) poll();
    };
    poll();
    document.addEventListener("visibilitychange", seen);
    return () => {
      alive = false;
      window.clearTimeout(timer.current);
      document.removeEventListener("visibilitychange", seen);
    };
  }, [phase, active]);

  const disconnect = () => {
    const s = loadSaved();
    store(s ? { clientId: s.clientId } : null);
    setNp(null);
    setPhase("setup");
  };
  return { phase, np, note, disconnect };
}

export function Radio({ state, onClose }: { state: RadioState; onClose: () => void }) {
  const { phase, np, note } = state;
  const [menu, setMenu] = useState(false);
  const [, tick] = useState(0);

  // move the progress line between reads, once a second
  useEffect(() => {
    if (!np?.playing) return;
    const t = window.setInterval(() => tick((n) => n + 1), 1000);
    return () => window.clearInterval(t);
  }, [np?.playing]);

  if (phase === "setup") return <Setup note={note} onClose={onClose} />;

  const done = np ? Math.min(np.durationMs, np.progressMs + (np.playing ? Date.now() - np.at : 0)) : 0;
  const link = safeLink(np?.url ?? null);
  return (
    <div className="radio" role="region" aria-label="Now playing on Spotify">
      {np?.art ? <img className="radio-art" src={np.art} alt="" /> : <div className="radio-art empty" aria-hidden>♪</div>}
      <div className="radio-text">
        {np ? (
          <>
            <div className="radio-title" title={np.title}>
              {link ? <a href={link} target="_blank" rel="noreferrer noopener">{np.title}</a> : np.title}
            </div>
            <div className="radio-sub" title={`${np.artists}${np.album ? ` · ${np.album}` : ""}`}>{np.artists}</div>
            <div className="radio-meta">
              <span>{np.playing ? (np.shuffle ? <ShuffleMark /> : "On air") : "Paused"}</span>
              {np.durationMs > 0 && <span>{clock(done)} / {clock(np.durationMs)}</span>}
            </div>
          </>
        ) : (
          <>
            <div className="radio-title">Nothing playing</div>
            <div className="radio-sub">{note ?? "Play something on Spotify and it shows here."}</div>
          </>
        )}
      </div>
      <button className="radio-more" onClick={() => setMenu(!menu)} aria-label="Radio settings" title="Radio settings">⋯</button>
      {np && np.durationMs > 0 && (
        <div className="radio-line" aria-hidden>
          <i style={{ width: `${(100 * done) / np.durationMs}%` }} />
        </div>
      )}
      {menu && (
        <div className="radio-menu" role="menu">
          {np?.device && <p className="muted small">Playing on {np.device}</p>}
          <button role="menuitem" onClick={onClose}>Hide the radio</button>
          <button
            role="menuitem"
            onClick={() => {
              setMenu(false);
              state.disconnect();
            }}
          >
            Disconnect Spotify
          </button>
        </div>
      )}
    </div>
  );
}

function ShuffleMark() {
  return (
    <span className="radio-shuffle" title="Shuffle is on">
      <svg viewBox="0 0 16 16" aria-hidden>
        <path d="M1 4h3l7 8h4M12 10l3 2-3 2M1 12h3l2-2.3M9 6.3 11 4h4M12 2l3 2-3 2" />
      </svg>
      Shuffle
    </span>
  );
}

function Setup({ note, onClose }: { note: string | null; onClose: () => void }) {
  const [id, setId] = useState(() => loadSaved()?.clientId ?? "");
  const [copied, setCopied] = useState(false);
  const uri = redirectUri();
  const body = !isLive ? (
    <p>
      The radio needs the live map, because a saved file isn't allowed to connect anywhere. Open it with{" "}
      <code>understanding serve</code>.
    </p>
  ) : !onLoopback() ? (
    <p>
      Spotify only accepts this page at <code>127.0.0.1</code>. Open{" "}
      <code>{location.href.replace(location.hostname, "127.0.0.1")}</code> instead.
    </p>
  ) : (
    <>
      <ol>
        <li>
          Make a free app at{" "}
          <a href="https://developer.spotify.com/dashboard" target="_blank" rel="noreferrer noopener">
            developer.spotify.com/dashboard
          </a>{" "}
          and tick <b>Web API</b>.
        </li>
        <li>
          Add this as its Redirect URI:
          <span className="radio-uri">
            <code>{uri}</code>
            <button
              className="radio-copy"
              onClick={() => {
                navigator.clipboard?.writeText(uri).then(() => setCopied(true), () => {});
              }}
            >
              {copied ? "Copied" : "Copy"}
            </button>
          </span>
        </li>
        <li>Paste the app's Client ID here and connect.</li>
      </ol>
      <div className="radio-connect">
        <input value={id} onChange={(e) => setId(e.target.value)} placeholder="Client ID" spellCheck={false} aria-label="Spotify Client ID" />
        <button className="sunk solid" disabled={!validClientId(id)} onClick={() => signIn(id.trim())}>
          Connect
        </button>
      </div>
      <p className="muted small">
        It only reads what's playing. The sign-in stays in this browser. Spotify asks that the app's owner has Premium.
      </p>
    </>
  );
  return (
    <div className="radio setup" role="dialog" aria-label="Set up the radio">
      <div className="radio-head">
        <strong>Radio</strong>
        <span className="muted small">shows what you're playing on Spotify</span>
        <button className="radio-more" onClick={onClose} aria-label="Hide the radio" title="Hide the radio">×</button>
      </div>
      {note && <p className="radio-note">{note}</p>}
      {body}
    </div>
  );
}
