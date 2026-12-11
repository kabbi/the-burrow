import { useState } from "react";
import { Link } from "react-router";
import { del, type AssetView, type AssetsReply } from "../lib/api.ts";
import { timeAgo, useAction } from "../lib/hooks.ts";
import { Icon } from "../ui/Icon.tsx";
import { labelsOf, loadLabelThing } from "../labels/data.ts";
import { isCancel, print } from "../labels/printing.ts";
import { savedRaster } from "../labels/render.ts";

/**
 * A thing's saved labels (D-049): the stickers designed for it, each ready to print again as the
 * same dots, or to edit in the designer.
 */
export function ThingLabels({ thingId, assets }: { thingId: string; assets: AssetView[] }) {
  const act = useAction();
  const labels = labelsOf(assets);
  const [busy, setBusy] = useState<{ id: string; text: string } | null>(null);
  const [error, setError] = useState<string | null>(null);

  const reprint = async (assetId: string) => {
    setError(null);
    setBusy({ id: assetId, text: "Printing…" });
    try {
      const t = await loadLabelThing(thingId);
      const s = t.labels.find((l) => l.asset.id === assetId);
      if (!s) throw new Error("That label is gone");
      await print(async (dpi) => [(await savedRaster(t, s, dpi)).raster], 1);
    } catch (e) {
      if (!isCancel(e)) setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  return (
    <section id="labels" className="panel stack">
      <div className="row panel-head">
        <h2 className="eyebrow grow">Labels{labels.length ? ` · ${labels.length}` : ""}</h2>
        <Link className="btn quiet small" to={`/t/${thingId}/label`}>
          <Icon name="plus" /> Design
        </Link>
      </div>
      {labels.length ? (
        <ul className="thing-labels">
          {labels.map(({ asset }) => (
            <li key={asset.id}>
              <Link to={`/t/${thingId}/label?edit=${asset.id}`} className="thing-label-pic" title="Edit">
                <img src={asset.imageUrl!} alt={`${asset.label ?? "Label"} ${asset.id}`} />
              </Link>
              <div className="row">
                <span className="small grow">
                  {asset.label ?? "Label"} <span className="muted">· {timeAgo(asset.addedAt)}</span>
                </span>
                <button
                  type="button"
                  className="btn small"
                  disabled={Boolean(busy)}
                  onClick={() => void reprint(asset.id)}
                >
                  <Icon name="print" /> {busy?.id === asset.id ? busy.text : "Print"}
                </button>
                <button
                  type="button"
                  className="btn ghost small icon"
                  aria-label={`Remove label ${asset.id}`}
                  title="Remove"
                  onClick={() => void act(() => del<AssetsReply>(`/assets/${asset.id}`), "Label removed")}
                >
                  <Icon name="x" />
                </button>
              </div>
            </li>
          ))}
        </ul>
      ) : (
        <p className="small muted" style={{ margin: 0 }}>
          No label yet. <Link to={`/t/${thingId}/label`}>Design one</Link> to print it now and again later.
        </p>
      )}
      {error && <p className="labels-error small">{error}</p>}
    </section>
  );
}
