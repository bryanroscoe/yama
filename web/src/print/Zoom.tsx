// A close look at one picture (Bryan, 8 Dec 2026: "zoom-in buttons on a lot of this stuff so we
// can see exactly what the cards look like"): the picture as large as the window allows, zoomed
// in with + and −, and from 2× a sharper copy (MPC Autofill's image at 600 dpi, Scryfall's PNG)
// so the small print and a holo stamp can be read. Yama stores none of it.
import { YAMA_PICTURES, type ImageRef, type YamaPictureSpec } from "@yama/core/print";
import { useId, useState, type CSSProperties, type ReactNode } from "react";
import { SearchIcon } from "../components/icons";
import { ActionBar, Button, Dialog } from "../components/ui";
import { useCustomCardUrl } from "./customApi";
import { mpcFull, scryfallImage, shownUrl, sourceLine, useUploadUrl, yamaImage } from "./images";

/** The steps + and − go through; 1 fits the whole card in the window. */
export const ZOOMS = [1, 1.5, 2, 3, 4] as const;

/** The picture to show at a zoom: the preview to begin with, a sharper copy from 2×. */
export function zoomUrl(image: ImageRef, zoom: number): string | null {
  if (image.src === "mpc") return zoom >= 2 ? mpcFull(image.id, 600) : shownUrl(image, "large");
  if (image.src === "scryfall") return scryfallImage(image.id, image.face ?? "front", zoom >= 2 ? "png" : "normal");
  if (image.src === "yama") return yamaImage(image.id, zoom >= 2 ? "print" : "normal");
  return null;
}

/** The next step in or out from `zoom`. */
export function stepZoom(zoom: number, by: 1 | -1): number {
  const i = ZOOMS.findIndex((z) => z >= zoom);
  const at = i < 0 ? ZOOMS.length - 1 : i;
  return ZOOMS[Math.max(0, Math.min(ZOOMS.length - 1, at + by))]!;
}

function CustomZoomImg({ id, rev, zoom, name }: { id: string; rev?: number; zoom: number; name: string }) {
  const preview = useCustomCardUrl(id, rev, zoom >= 2 ? "zoom" : "large");
  if (preview.status === "ready") {
    return <img className={["pp-zoom-img", zoom === 1 && "is-fit"].filter(Boolean).join(" ")} src={preview.src} alt={name} decoding="async" referrerPolicy="no-referrer" />;
  }
  const msg =
    preview.status === "missing"
      ? "This custom card wasn't found."
      : preview.status === "error"
        ? "Couldn't load or render this custom card."
        : "Loading…";
  return <p className="small dim">{msg}</p>;
}

export function ZoomView({ image, name, facts }: { image: ImageRef; name: string; facts?: string }) {
  const [zoom, setZoom] = useState(1);
  const tileId = `pp-zoom-tile-${useId().replace(/[^A-Za-z0-9_-]/g, "")}`;
  const upload = useUploadUrl(image.src === "upload" ? image.key : null);
  const yamaSpec: YamaPictureSpec | null = image.src === "yama" ? YAMA_PICTURES[image.id] : null;
  const tileZoom = image.src === "yama" && !!yamaSpec?.tileMm && zoom >= 2;
  const src = image.src === "upload" ? upload : image.src === "custom" ? null : zoomUrl(image, zoom);
  return (
    <div className="pp-zoom">
      <ActionBar>
        <Button size="small" onClick={() => setZoom((z) => stepZoom(z, -1))} disabled={zoom <= ZOOMS[0]} aria-label="Zoom out">
          −
        </Button>
        <span className="small pp-zoom-level" aria-live="polite">
          {zoom === 1 ? "Whole card" : `${zoom}×`}
        </span>
        <Button size="small" onClick={() => setZoom((z) => stepZoom(z, 1))} disabled={zoom >= ZOOMS[ZOOMS.length - 1]!} aria-label="Zoom in">
          +
        </Button>
        {zoom !== 1 && (
          <Button size="small" variant="quiet" onClick={() => setZoom(1)}>
            Whole card
          </Button>
        )}
      </ActionBar>
      <p className="small dim">{facts ?? sourceLine(image)}</p>
      {/* Double-click (or tap twice) to go in a step, or back to the whole card from the closest. */}
      <div className="pp-zoom-view" style={{ "--pp-zoom": zoom } as CSSProperties} onDoubleClick={() => setZoom((z) => (z >= ZOOMS[ZOOMS.length - 1]! ? 1 : stepZoom(z, 1)))}>
        {image.src === "custom" ? (
          <CustomZoomImg id={image.id} rev={image.rev} zoom={zoom} name={name} />
        ) : tileZoom && image.src === "yama" && yamaSpec?.tileMm ? (
          <svg className={["pp-zoom-img", "pp-zoom-tile", zoom === 1 && "is-fit"].filter(Boolean).join(" ")} viewBox="0 0 63 88" role="img" aria-label={name}>
            <defs>
              <pattern id={tileId} patternUnits="userSpaceOnUse" x={31.5} y={44} width={yamaSpec.tileMm} height={yamaSpec.tileMm}>
                <image
                  href={yamaImage(image.id, "print")}
                  x={-(yamaSpec.tilePadMm ?? 0)}
                  y={-(yamaSpec.tilePadMm ?? 0)}
                  width={yamaSpec.tileMm + 2 * (yamaSpec.tilePadMm ?? 0)}
                  height={yamaSpec.tileMm + 2 * (yamaSpec.tilePadMm ?? 0)}
                  preserveAspectRatio="none"
                />
              </pattern>
            </defs>
            <rect x={0} y={0} width={63} height={88} fill={`url(#${tileId})`} />
          </svg>
        ) : src ? (
          <img className={["pp-zoom-img", zoom === 1 && "is-fit"].filter(Boolean).join(" ")} src={src} alt={name} decoding="async" referrerPolicy="no-referrer" />
        ) : (
          <p className="small dim">{src === null ? "This upload isn't in this browser." : "Loading…"}</p>
        )}
      </div>
    </div>
  );
}

/** The close look, as a dialog of its own. `action`: a button beside it, such as Use this picture. */
export function ZoomDialog({ image, name, facts, onClose, action }: { image: ImageRef; name: string; facts?: string; onClose: () => void; action?: ReactNode }) {
  return (
    <Dialog title={name} onClose={onClose} className="pp-zoom-dialog">
      <div className="stack">
        <ZoomView image={image} name={name} facts={facts} />
        {action && <ActionBar>{action}</ActionBar>}
      </div>
    </Dialog>
  );
}

/** The small magnifier on a picture that opens the close look. */
export function ZoomButton({ name, onClick, className }: { name: string; onClick: () => void; className?: string }) {
  return (
    <Button size="small" variant="quiet" className={["pp-zoom-button", className].filter(Boolean).join(" ")} onClick={onClick} aria-label={`Look closer at ${name}`} title="Look closer">
      <SearchIcon />
    </Button>
  );
}
