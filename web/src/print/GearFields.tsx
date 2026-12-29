// Which printer, paper and cutter a print profile is for: one of the account's, or a new one named
// here. Their numbers come with them (gearNumbers.ts), so picking is all it takes.
import { PAGE_SIZES, type PageSize } from "@yama/core/print";
import { ActionBar, Button, ErrorText, Field } from "../components/ui";
import type { GearKind, Paper, Profile } from "./api";
import { useGear, type Picks } from "./gearNumbers";
import { newProfileId } from "./profileCache";

const KINDS: [GearKind, string, string][] = [
  ["printer", "Printer", "e.g. ET-8550"],
  ["paper", "Paper or card stock", "e.g. Matte 250 g, letter"],
  ["cutter", "Cutting machine", "e.g. CAMEO 5 Alpha"],
];
const NEW = "new";

export const noPicks: Picks = { printer: { id: "" }, paper: { id: "" }, cutter: { id: "" } };
export const picksOf = (p: Profile): Picks => ({ printer: { id: p.printer_id ?? "" }, paper: { id: p.paper_id ?? "" }, cutter: { id: p.cutter_id ?? "" } });
/** "Add another" was chosen and nothing typed: saving would name none. */
export const unnamed = (picks: Picks) => Object.values(picks).some((p) => p.add !== undefined && !p.add.trim());

/** A paper's size as a form has it: a page, or both sides as typed. */
export type SizeDraft = { page: PageSize | ""; w: string; h: string };
export const sizeOf = (p?: Pick<Paper, "page" | "page_w" | "page_h">): SizeDraft => ({ page: p?.page ?? "", w: String(p?.page_w ?? ""), h: String(p?.page_h ?? "") });
export const sizeTyped = (d: SizeDraft) => d.page !== "custom" || [d.w, d.h].every((v) => Number(v) >= 50 && Number(v) <= 1500);
/** What a paper is saved with for it. */
export const sizeSent = (d: SizeDraft): { page: PageSize | null; page_w?: number; page_h?: number } => (d.page === "custom" ? { page: d.page, page_w: Number(d.w), page_h: Number(d.h) } : { page: d.page || null });

/** A paper's size; `none` is the choice to leave it out. */
export function SizeFields({ label, none, size, disabled, onChange }: { label: string; none?: string; size: SizeDraft; disabled: boolean; onChange: (next: SizeDraft) => void }) {
  return (
    <>
      <Field label={label}>
        <select value={size.page} disabled={disabled} onChange={(e) => onChange({ ...size, page: e.target.value as SizeDraft["page"] })}>
          {none !== undefined && <option value="">{none}</option>}
          {(Object.keys(PAGE_SIZES) as (keyof typeof PAGE_SIZES)[]).map((k) => (
            <option key={k} value={k}>
              {PAGE_SIZES[k].label}
            </option>
          ))}
          <option value="custom">Another size</option>
        </select>
      </Field>
      {size.page === "custom" && (
        <div className="pp-pair">
          <Field label="Width (mm)" className="pp-num">
            <input type="number" min={50} max={1500} step={0.1} value={size.w} disabled={disabled} onChange={(e) => onChange({ ...size, w: e.target.value })} />
          </Field>
          <Field label="Height (mm)" className="pp-num">
            <input type="number" min={50} max={1500} step={0.1} value={size.h} disabled={disabled} onChange={(e) => onChange({ ...size, h: e.target.value })} />
          </Field>
        </div>
      )}
    </>
  );
}

export function GearFields({ picks, disabled, onChange }: { picks: Picks; disabled: boolean; onChange: (next: Picks) => void }) {
  const q = useGear();
  return (
    <>
      {KINDS.map(([kind, label, example]) => {
        const list = q.data?.[`${kind}s`] ?? [];
        const pick = picks[kind];
        const set = (next: Picks[GearKind]) => onChange({ ...picks, [kind]: next });
        const adding = pick.add !== undefined;
        if (q.data && !list.length)
          return (
            <Field key={kind} label={label}>
              <input value={pick.add ?? ""} placeholder={example} maxLength={120} disabled={disabled} onChange={(e) => set(e.target.value ? { id: pick.id || newProfileId(), add: e.target.value } : { id: "" })} />
            </Field>
          );
        return (
          <div key={kind} className="pp-gear-field">
            <Field label={label}>
              <select value={adding ? NEW : pick.id} disabled={disabled || !q.data} onChange={(e) => set(e.target.value === NEW ? { id: newProfileId(), add: "" } : { id: e.target.value })}>
                <option value="">{q.data ? "None chosen" : "Loading…"}</option>
                {list.map((x) => (
                  <option key={x.id} value={x.id}>
                    {x.name}
                  </option>
                ))}
                <option value={NEW}>Add another…</option>
              </select>
            </Field>
            {adding && (
              <Field label={`New ${kind === "cutter" ? "cutting machine" : kind}'s name`}>
                <input autoFocus value={pick.add} placeholder={example} maxLength={120} disabled={disabled} onChange={(e) => set({ id: pick.id, add: e.target.value })} />
              </Field>
            )}
          </div>
        );
      })}
      {q.error && !q.data && (
        <>
          <ErrorText error={q.error} small />
          <ActionBar>
            <Button size="small" onClick={() => void q.refetch()}>
              Load your printers again
            </Button>
          </ActionBar>
        </>
      )}
    </>
  );
}
