// One face's picture, wherever it comes from: MPC Autofill's thumbnail, Scryfall's, a custom card
// rendered from its saved recipe, or an upload from this browser. The one place the print pages
// draw a picture (conventions.test.ts): most of them aren't Scryfall's, so CardThumb's placeholder
// and sizes don't fit.
import { QueryClientContext } from "@tanstack/react-query";
import type { ImageRef } from "@yama/core/print";
import { useContext, useEffect, useRef, useState, type CSSProperties } from "react";
import { useCustomCardUrl } from "./customApi";
import { shownUrl, useUploadUrl } from "./images";

function CustomPrintImage({ id, rev, name, size, className, style }: { id: string; rev?: number; name: string; size: "small" | "large"; className?: string; style?: CSSProperties }) {
  const slotRef = useRef<HTMLSpanElement>(null);
  const [visible, setVisible] = useState(() => typeof IntersectionObserver === "undefined");
  const preview = useCustomCardUrl(id, rev, size, visible);

  useEffect(() => {
    if (visible || preview.status !== "loading" || typeof IntersectionObserver === "undefined") return;
    const el = slotRef.current;
    if (!el) return;
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          setVisible(true);
          io.disconnect();
        }
      },
      { rootMargin: "240px" },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [visible, preview.status]);

  if (preview.status === "missing") {
    return (
      <span className={["pp-img pp-img-none", className].filter(Boolean).join(" ")} style={style} title={`${name}: this custom card was deleted`}>
        <span>Custom card not found</span>
      </span>
    );
  }
  if (preview.status === "error") {
    return (
      <span className={["pp-img pp-img-none", className].filter(Boolean).join(" ")} style={style} title={`${name}: couldn't load or render this custom card`}>
        <span>Preview unavailable</span>
      </span>
    );
  }
  if (preview.status === "loading") {
    return <span ref={slotRef} className={["pp-img pp-img-none", className].filter(Boolean).join(" ")} style={style} aria-hidden="true" />;
  }
  return <img className={["pp-img", className].filter(Boolean).join(" ")} style={style} src={preview.src} alt={name} loading="lazy" decoding="async" referrerPolicy="no-referrer" />;
}

export function PrintImage({ image, name, size = "small", className, style }: { image: ImageRef | null | undefined; name: string; size?: "small" | "large"; className?: string; style?: CSSProperties }) {
  const qc = useContext(QueryClientContext);
  const upload = useUploadUrl(image?.src === "upload" ? image.key : null);
  if (image?.src === "custom") {
    if (!qc) return <span className={["pp-img pp-img-none", className].filter(Boolean).join(" ")} style={style} aria-hidden="true" />;
    return <CustomPrintImage id={image.id} rev={image.rev} name={name} size={size} className={className} style={style} />;
  }
  const src = image ? (image.src === "upload" ? upload : shownUrl(image, size)) : null;
  if (!image || src === null) {
    return (
      <span className={["pp-img pp-img-none", className].filter(Boolean).join(" ")} style={style} title={image ? `${name}: the upload isn't in this browser` : `${name}: no picture yet`}>
        <span>{image ? "Upload not here" : "No picture"}</span>
      </span>
    );
  }
  if (src === undefined) return <span className={["pp-img pp-img-none", className].filter(Boolean).join(" ")} style={style} aria-hidden="true" />;
  return <img className={["pp-img", className].filter(Boolean).join(" ")} style={style} src={src} alt={name} loading="lazy" decoding="async" referrerPolicy="no-referrer" />;
}
