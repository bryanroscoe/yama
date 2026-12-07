// One face's picture, wherever it comes from: MPC Autofill's thumbnail, Scryfall's, or an
// upload from this browser. The one place the print pages draw a picture (conventions.test.ts):
// most of them aren't Scryfall's, so CardThumb's placeholder and sizes don't fit.
import type { ImageRef } from "@yama/core/print";
import type { CSSProperties } from "react";
import { shownUrl, useUploadUrl } from "./images";

export function PrintImage({ image, name, size = "small", className, style }: { image: ImageRef | null | undefined; name: string; size?: "small" | "large"; className?: string; style?: CSSProperties }) {
  const upload = useUploadUrl(image?.src === "upload" ? image.key : null);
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
