// The tour card: one stop at a time, with the map flying to each.
import { useEffect, useRef } from "react";
import { AskBox } from "./Ask";
import type { Index } from "./model";
import { Rich } from "./Rich";
import type { Stop } from "./tour";

export function TourCard({
  index,
  stops,
  at,
  onAt,
  onClose,
  onGo,
}: {
  index: Index;
  stops: Stop[];
  at: number;
  onAt: (i: number) => void;
  onClose: () => void;
  onGo: (id: string) => void;
}) {
  const stop = stops[at];
  const textRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    textRef.current?.scrollTo({ top: 0 });
  }, [at]);
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if ((e.target as HTMLElement)?.closest("input, textarea")) return;
      if (e.key === "ArrowRight" && at < stops.length - 1) onAt(at + 1);
      if (e.key === "ArrowLeft" && at > 0) onAt(at - 1);
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [at, stops.length, onAt, onClose]);
  if (!stop) return null;
  return (
    <div className="tour" role="dialog" aria-label="Guided tour">
      <div className="tour-chapter">{stop.chapter}</div>
      <div className="tour-head">
        <span className="tour-step">{at + 1} / {stops.length}</span>
        <b>{stop.title}</b>
        <button className="icon" onClick={onClose} aria-label="End the tour" title="End the tour (Esc)">✕</button>
      </div>
      <div className="tour-text" ref={textRef}>
        {stop.text.split("\n\n").map((p, i) => (
          <p key={i}>
            <Rich text={p} />
          </p>
        ))}
      </div>
      <AskBox
        key={at}
        index={index}
        at={stop.at !== "home" && stop.at?.kind === "node" ? stop.at.id : undefined}
        placeholder={`Ask about ${stop.at === "home" ? "this repo" : stop.title}…`}
        onGo={onGo}
      />
      <div className="tour-actions">
        <button className="link small" disabled={at === 0} onClick={() => onAt(at - 1)}>← Back</button>
        <div className="tour-dots" aria-hidden>
          {stops.map((_, i) => <span key={i} className={i === at ? "on" : ""} />)}
        </div>
        {at < stops.length - 1 ? (
          <button className="save-btn" onClick={() => onAt(at + 1)}>Next →</button>
        ) : (
          <button className="save-btn" onClick={onClose}>Done</button>
        )}
      </div>
    </div>
  );
}
