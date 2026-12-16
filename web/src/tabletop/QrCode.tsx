// Lightweight QR SVG renderer for Tabletop invite and phone-camera pairing links.

import { useEffect, useState } from "react";

export function QrCode({
  url,
  label,
  className = "tt-qr",
}: {
  url: string;
  label: string;
  className?: string;
}) {
  const [svg, setSvg] = useState("");

  useEffect(() => {
    let live = true;
    if (!url) {
      setSvg("");
      return;
    }
    void import("qrcode")
      .then((QRCode) =>
        QRCode.default.toString(url, {
          type: "svg",
          margin: 1,
          color: { dark: "#0b0c0e", light: "#f2efe8" },
        }),
      )
      .then((markup) => {
        if (live) setSvg(markup);
      })
      .catch(() => {
        if (live) setSvg("");
      });
    return () => {
      live = false;
    };
  }, [url]);

  if (!svg) {
    return <div className={`${className} tt-qr-wait`} aria-hidden="true" />;
  }
  return <div className={className} role="img" aria-label={label} dangerouslySetInnerHTML={{ __html: svg }} />;
}
