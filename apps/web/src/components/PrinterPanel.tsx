import { useState } from "react";
import { alignmentTest, formatNudge, nudgeFromTest, TICKS } from "../labels/alignment.ts";
import { MEDIA } from "../labels/media.ts";
import { hasWebBluetooth, saveNudge, savedNudge } from "../labels/printers.ts";
import {
  connect,
  disconnect,
  isCancel,
  prefs,
  prefsChanged,
  print,
  savePrefs,
  usePrefsVersion,
  usePrinter,
} from "../labels/printing.ts";

/**
 * The label printer (D-045, D-049): connect, darkness, and the sideways alignment, folded away
 * until asked for. The same panel on the designer and the print queue; the connection outlives
 * the page.
 */
export function PrinterPanel() {
  const p = usePrinter();
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [density, setDensity] = useState(() => prefs().density ?? 3);
  const [calibrating, setCalibrating] = useState(false);
  usePrefsVersion();
  const nudge = p ? savedNudge(p.id) : 0;
  const [tested, setTested] = useState(false);
  const [edges, setEdges] = useState({ left: 1, right: 1 });
  const media = MEDIA[0];

  const run = async (what: string, f: () => Promise<void>) => {
    setBusy(what);
    setError(null);
    try {
      await f();
    } catch (e) {
      if (!isCancel(e)) setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };
  const setNudge = (mm: number) => {
    const v = Math.round(Math.max(-5, Math.min(5, mm)) * 8) / 8;
    if (p) saveNudge(p.id, v);
    prefsChanged();
  };
  const printTest = () =>
    run("Printing the test…", async () => {
      await print(async (dpi) => [alignmentTest(media.w, media.h, dpi, nudge)], 1);
      setEdges({ left: 1, right: 1 });
      setTested(true);
    });
  const headLoss = p?.headMm && p.headMm < media.w ? (media.w - p.headMm) / 2 : null;

  return (
    <section className="panel stack printer-panel" aria-label="Printer">
      <div className="row wrap">
        <h2 className="eyebrow grow">Printer</h2>
        {p ? (
          <span className="small muted">
            {p.name}
            {p.status ? ` · ${p.status}` : ""}
          </span>
        ) : (
          <span className="small muted">Not connected</span>
        )}
      </div>
      <div className="row wrap">
        {p ? (
          <button type="button" className="btn quiet small" onClick={() => void disconnect()}>
            Disconnect
          </button>
        ) : hasWebBluetooth() ? (
          <button
            type="button"
            className="btn small"
            disabled={Boolean(busy)}
            onClick={() => void run("Connecting…", async () => void (await connect()))}
          >
            {busy ?? "Connect Niimbot"}
          </button>
        ) : (
          <span className="small muted">
            Bluetooth printing needs Chrome or Edge on https or localhost; save the picture instead.
          </span>
        )}
        <label className="small row">
          Darkness
          <input
            type="range"
            min={1}
            max={5}
            value={density}
            onChange={(e) => {
              setDensity(Number(e.target.value));
              savePrefs({ density: Number(e.target.value) });
            }}
          />
          <span className="mono">{density}</span>
        </label>
        {p && (
          <button
            type="button"
            className="btn ghost small"
            aria-expanded={calibrating}
            onClick={() => setCalibrating(!calibrating)}
          >
            Alignment {formatNudge(nudge)}
          </button>
        )}
      </div>
      {p && calibrating && (
        <div className="labels-align stack">
          <div className="row wrap">
            <span className="small">Sideways nudge</span>
            <button
              type="button"
              className="btn small icon"
              aria-label="Nudge left"
              onClick={() => setNudge(nudge - 0.25)}
            >
              −
            </button>
            <span className="mono small labels-nudge">{formatNudge(nudge)}</span>
            <button
              type="button"
              className="btn small icon"
              aria-label="Nudge right"
              onClick={() => setNudge(nudge + 0.25)}
            >
              +
            </button>
            <button type="button" className="btn small quiet" disabled={Boolean(busy)} onClick={printTest}>
              {busy ?? "Print alignment test"}
            </button>
          </div>
          <p className="small muted">
            + moves the print right. Saved for this printer; saved pictures aren't shifted.
            {p.headDots ? ` Head ${p.headDots} dots.` : ""}
            {headLoss ? ` It misses ${headLoss.toFixed(1)} mm at each side of a ${media.w} mm label.` : ""}
          </p>
          {tested && (
            <div className="row wrap">
              <span className="small">Smallest number still on the sticker:</span>
              {(["left", "right"] as const).map((side) => (
                <label key={side} className="small">
                  {side}{" "}
                  <select
                    value={edges[side]}
                    onChange={(e) => setEdges({ ...edges, [side]: Number(e.target.value) })}
                  >
                    {TICKS.map((d) => (
                      <option key={d} value={d}>
                        {d === 1 ? "1 (all there)" : d}
                      </option>
                    ))}
                  </select>
                </label>
              ))}
              <button
                type="button"
                className="btn small"
                onClick={() => {
                  setNudge(nudgeFromTest(nudge, edges.left, edges.right));
                  setTested(false);
                }}
              >
                Set nudge to {formatNudge(nudgeFromTest(nudge, edges.left, edges.right))}
              </button>
            </div>
          )}
        </div>
      )}
      {error && <p className="labels-error small">{error}</p>}
    </section>
  );
}
