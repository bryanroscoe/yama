// A reader's boxes: folded away among a project's other settings, laid out in full on the Calibrate
// page, where they are what the page is for.
import type { ReactNode } from "react";
import { Details } from "../components/ui";

export function Fold({ label, open, children }: { label: string; open: boolean; children: ReactNode }) {
  return open ? <div className="pp-cal-boxes">{children}</div> : <Details label={label}>{children}</Details>;
}
