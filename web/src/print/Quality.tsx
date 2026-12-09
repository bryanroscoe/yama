// How sharp a picture prints, at a glance: its dpi as a pill (green at 800 and up, plain at 600,
// amber below), and a holo stamp when it has one. Bryan, 7 Dec 2026: "an easy way to know the
// quality of the image".
import { qualityOf, qualitySummary, type ImageRef, type PrintProject, type Tier } from "@yama/core/print";
import { StatusPill, type Tone } from "../components/ui";

const TONE: Record<Tier, Tone> = { best: "good", great: "good", good: "neutral", low: "warn" };

export function QualityPill({ image }: { image: ImageRef | null | undefined }) {
  if (!image) return null;
  const q = qualityOf(image);
  if (!q.tier) return <StatusPill title="Yama doesn't know this picture's resolution">dpi unknown</StatusPill>;
  // An upscaled scan is someone's blown-up scan, not Yama's own upscaling.
  const dpi = q.upscaledScan ? "Upscaled scan" : `${q.dpi} dpi`;
  return (
    <StatusPill tone={TONE[q.tier]} title={q.words}>
      {dpi}
    </StatusPill>
  );
}

export function StampPill({ image }: { image: ImageRef | null | undefined }) {
  if (image?.src !== "mpc" || !image.stamp) return null;
  return (
    <StatusPill tone="warn" title="This picture has a holo stamp at the bottom: it prints as a grey patch">
      Holo stamp
    </StatusPill>
  );
}

/** The project's pictures in a line: how many at each resolution, and what's missing. */
export function QualityLine({ project }: { project: PrintProject }) {
  const q = qualitySummary(project);
  const parts = [
    q.tiers.best && `${q.tiers.best} at 1200 dpi`,
    q.tiers.great && `${q.tiers.great} at 800+`,
    q.tiers.good && `${q.tiers.good} at 600+`,
    q.tiers.low && `${q.tiers.low} low`,
    q.unknown && `${q.unknown} of unknown resolution`,
  ].filter(Boolean);
  if (!parts.length && !q.missing) return null;
  return (
    <p className="small dim pp-quality" role="status">
      Pictures: {parts.join(", ") || "none yet"}.{q.stamps ? ` ${q.stamps} with a holo stamp.` : ""}
      {q.upscaled ? ` ${q.upscaled} upscaled ${q.upscaled === 1 ? "scan" : "scans"}.` : ""}
      {q.missing ? (
        <>
          {" "}
          <StatusPill tone="warn">Check</StatusPill> {q.missing} {q.missing === 1 ? "face has" : "faces have"} no picture yet.
        </>
      ) : null}
    </p>
  );
}
