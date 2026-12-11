// The saved-for-later tray: a Save control for the place in the side panel, and the tray
// itself, which turns everything saved into one ordered brief for an agent.
import { useState } from "react";
import type { Selection } from "./CityScene";
import type { Index } from "./model";
import { brief, suggestions, TRAY_TYPES, workOrder, type TrayItem, type TrayType } from "./tray";

export function SaveControl({ selection, items, onAdd }: { selection: Selection; items: TrayItem[]; onAdd: (t: TrayItem) => void }) {
  const [open, setOpen] = useState(false);
  const [type, setType] = useState<TrayType>("fix");
  const [note, setNote] = useState("");
  if (!selection) return null;
  const saved = items.filter((t) => t.target.kind === selection.kind && t.target.id === selection.id).length;
  // a square button at the foot of the panel, pressed in like Explain; once saved it goes solid
  // and reads Saved. The form opens above it.
  const button = (
    <button
      className={`sunk save-square${saved ? " solid" : ""}${open ? " on" : ""}`}
      onClick={() => setOpen(!open)}
      aria-pressed={!!saved}
      title={saved ? `Saved${saved > 1 ? ` ${saved} times` : ""}. Press to save it again: something to fix, an idea or a question` : "Save this place to the tray: something to fix, an idea or a question"}
    >
      <span className="engraved">{saved ? "Saved" : "Save"}</span>
    </button>
  );
  if (!open) return <div className="save-dock">{button}</div>;
  const add = () => {
    onAdd({
      key: `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
      target: { kind: selection.kind, id: selection.id },
      type,
      note,
      at: new Date().toISOString(),
    });
    setNote("");
    setOpen(false);
  };
  return (
    <div className="save-dock">
    {button}
    <div className="save-form save-pop" role="dialog" aria-label="Save to the tray">
      <div className="chips" role="group" aria-label="Kind">
        {TRAY_TYPES.map((t) => (
          <button key={t.id} className={`sunk${type === t.id ? " solid" : ""}`} aria-pressed={type === t.id} onClick={() => setType(t.id)}>
            {t.label}
          </button>
        ))}
      </div>
      <textarea
        autoFocus
        rows={2}
        placeholder={type === "fix" ? "What's wrong? (optional)" : type === "idea" ? "What should it do? (optional)" : "What do you want to know? (optional)"}
        value={note}
        onChange={(e) => setNote(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) add();
          if (e.key === "Escape") setOpen(false);
        }}
      />
      <div className="save-actions">
        <button className="link small" onClick={() => setOpen(false)}>Cancel</button>
        <button className="sunk" onClick={add}><span className="engraved">Save to tray</span></button>
      </div>
    </div>
    </div>
  );
}

interface TrayProps {
  index: Index;
  items: TrayItem[];
  onChange: (items: TrayItem[]) => void;
  onGo: (s: Selection) => void;
  onClose: () => void;
}

export function TrayPanel({ index, items, onChange, onGo, onClose }: TrayProps) {
  const [copied, setCopied] = useState(false);
  const name = (t: TrayItem) => (t.target.kind === "node" ? (index.byId.get(t.target.id)?.name ?? t.target.id) : t.target.id);
  const where = (t: TrayItem) => {
    const n = t.target.kind === "node" ? index.byId.get(t.target.id) : undefined;
    return n?.path ? `${n.path}${n.line_start ? `:${n.line_start}` : ""}` : t.target.kind;
  };
  const update = (key: string, patch: Partial<TrayItem>) => onChange(items.map((t) => (t.key === key ? { ...t, ...patch } : t)));
  const text = () => brief(index, items);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text());
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      download();
    }
  };
  const download = () => {
    const url = URL.createObjectURL(new Blob([text()], { type: "text/markdown" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = `${index.analysis.repo.replace(/[^\w.-]+/g, "-")}-work-list.md`;
    a.click();
    URL.revokeObjectURL(url);
  };
  return (
    <aside className="tray" aria-label="Saved for later">
      <div className="tray-head">
        <span>Saved for later</span>
        <button className="icon" onClick={onClose} aria-label="Close the tray" title="Close">✕</button>
      </div>
      {!items.length && <p className="muted small">Nothing saved yet. Pick a place on the map and press Save.</p>}
      {TRAY_TYPES.map((type) => {
        const group = workOrder(index, items.filter((t) => t.type === type.id));
        if (!group.length) return null;
        return (
          <section key={type.id}>
            <div className="facts-label">{type.heading}</div>
            <ol>
              {group.map((t) => (
                <li key={t.key}>
                  <div className="tray-row">
                    <button className="link" onClick={() => onGo({ kind: t.target.kind, id: t.target.id } as Selection)}>{name(t)}</button>
                    <span className="muted small mono">{where(t)}</span>
                    <button className="icon tiny" onClick={() => onChange(items.filter((x) => x.key !== t.key))} aria-label="Remove" title="Remove">✕</button>
                  </div>
                  <textarea rows={1} value={t.note} placeholder="Add a note" onChange={(e) => update(t.key, { note: e.target.value })} />
                  {suggestions(index, t).length > 0 && (
                    <ul className="tray-hints">
                      {suggestions(index, t).map((s) => <li key={s}>{s}</li>)}
                    </ul>
                  )}
                </li>
              ))}
            </ol>
          </section>
        );
      })}
      {items.length > 0 && (
        <div className="tray-foot">
          <p className="muted small">
            Hand the whole tray to an agent (Claude Code, for one) as one ordered work list: what each place needs, where it is, and what to watch for.
          </p>
          <div className="tray-actions">
            <button className="save-btn" onClick={copy}>{copied ? "Copied ✓" : "Copy work list"}</button>
            <button className="link small" onClick={download}>Download .md</button>
            <button className="link small" onClick={() => onChange([])}>Clear</button>
          </div>
        </div>
      )}
    </aside>
  );
}
