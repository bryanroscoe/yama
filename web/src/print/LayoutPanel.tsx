// How the sheets are laid out: page and card size, the grid, spacing and offsets, bleed, cut
// guides, registration marks for a cutting machine, duplex, resolution and order. Each change
// shows on the sheet at once and is saved with the project; "Save as my defaults" makes it what
// new projects start with.
import { CARD_SIZES, cleanSettings, DEFAULT_SETTINGS, DPIS, grid, layoutWarnings, PAGE_SIZES, type CardSize, type PageSize, type PrintSettings } from "@yama/core/print";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { ActionBar, Button, CheckRow, Details, ErrorText, Field, Segmented, StatusPill } from "../components/ui";
import { defaultsKey, putDefaults } from "./api";

type Update = (f: (s: PrintSettings) => PrintSettings, group?: string) => void;

function Num({ label, value, onChange, min, max, step = 0.5, unit = "mm" }: { label: string; value: number; onChange: (v: number) => void; min: number; max: number; step?: number; unit?: string }) {
  const [text, setText] = useState<string | null>(null);
  return (
    <Field label={`${label} (${unit})`} className="pp-num">
      <input
        type="number"
        inputMode="decimal"
        min={min}
        max={max}
        step={step}
        value={text ?? String(Math.round(value * 100) / 100)}
        onChange={(e) => {
          setText(e.target.value);
          const v = Number(e.target.value);
          if (e.target.value.trim() !== "" && Number.isFinite(v)) onChange(Math.min(max, Math.max(min, v)));
        }}
        onBlur={() => setText(null)}
      />
    </Field>
  );
}

const COUNTS = Array.from({ length: 10 }, (_, i) => i + 1);

function GridCount({ label, value, onChange }: { label: string; value: number | null; onChange: (v: number | null) => void }) {
  return (
    <Field label={label} className="pp-num">
      <select value={value ?? ""} onChange={(e) => onChange(e.target.value ? Number(e.target.value) : null)}>
        <option value="">As many as fit</option>
        {COUNTS.map((n) => (
          <option key={n} value={n}>
            {n}
          </option>
        ))}
      </select>
    </Field>
  );
}

export function LayoutPanel({ settings: s, set, savedDefaults }: { settings: PrintSettings; set: Update; savedDefaults: PrintSettings | null }) {
  const g = grid(s);
  const warnings = layoutWarnings(g, s);
  const qc = useQueryClient();
  const defaults = useMutation({
    mutationFn: (v: PrintSettings | null) => putDefaults(v),
    onSuccess: () => void qc.invalidateQueries({ queryKey: defaultsKey }),
  });
  const field = <K extends keyof PrintSettings>(key: K) => (v: PrintSettings[K]) => set((x) => ({ ...x, [key]: v }), key);
  const skip = new Set(s.skip);
  return (
    <div className="pp-layout">
      <p className="small dim">
        {g.problem ? (
          <>
            <StatusPill tone="warn">Check</StatusPill> {g.problem}
          </>
        ) : (
          `${g.cols} × ${g.rows}: ${g.perPage - s.skip.filter((i) => i < g.perPage).length} cards a sheet.`
        )}
      </p>
      {warnings.map((w) => (
        <p key={w} className="small">
          <StatusPill tone="warn">Check</StatusPill> {w}
        </p>
      ))}

      <Details label="Page and card" className="pp-group">
        <Field label="Page">
          <select
            value={s.page}
            onChange={(e) => {
              const page = e.target.value as PageSize;
              set((x) => (page === "custom" ? { ...x, page } : { ...x, page, pageW: PAGE_SIZES[page].w, pageH: PAGE_SIZES[page].h }));
            }}
          >
            {Object.entries(PAGE_SIZES).map(([k, v]) => (
              <option key={k} value={k}>
                {v.label}
              </option>
            ))}
            <option value="custom">Your own size</option>
          </select>
        </Field>
        {s.page === "custom" && (
          <div className="pp-pair">
            <Num label="Width" value={s.pageW} onChange={field("pageW")} min={50} max={1500} step={1} />
            <Num label="Height" value={s.pageH} onChange={field("pageH")} min={50} max={1500} step={1} />
          </div>
        )}
        <Segmented label="Orientation" value={s.landscape} options={[[false, "Portrait"], [true, "Landscape"]]} onChange={field("landscape")} />
        <Field label="Card">
          <select
            value={s.card}
            onChange={(e) => {
              const card = e.target.value as CardSize;
              set((x) => (card === "custom" ? { ...x, card } : { ...x, card, cardW: CARD_SIZES[card].w, cardH: CARD_SIZES[card].h }));
            }}
          >
            {Object.entries(CARD_SIZES).map(([k, v]) => (
              <option key={k} value={k}>
                {v.label}
              </option>
            ))}
            <option value="custom">Your own size</option>
          </select>
        </Field>
        {s.card === "custom" && (
          <div className="pp-pair">
            <Num label="Card width" value={s.cardW} onChange={field("cardW")} min={20} max={300} />
            <Num label="Card height" value={s.cardH} onChange={field("cardH")} min={20} max={300} />
          </div>
        )}
        <div className="pp-pair">
          <GridCount label="Columns" value={s.columns} onChange={field("columns")} />
          <GridCount label="Rows" value={s.rows} onChange={field("rows")} />
        </div>
        <div className="pp-pair">
          <Num label="Space across" value={s.gapX} onChange={field("gapX")} min={0} max={50} />
          <Num label="Space down" value={s.gapY} onChange={field("gapY")} min={0} max={50} />
        </div>
        <div className="pp-pair">
          <Num label="Move right" value={s.offsetX} onChange={field("offsetX")} min={-50} max={50} step={0.1} />
          <Num label="Move down" value={s.offsetY} onChange={field("offsetY")} min={-50} max={50} step={0.1} />
        </div>
        <fieldset className="pp-slots">
          <legend>Leave slots empty</legend>
          <div className="pp-slot-grid" style={{ gridTemplateColumns: `repeat(${Math.max(1, g.cols)}, auto)` }}>
            {Array.from({ length: g.perPage }, (_, i) => (
              <CheckRow key={i} checked={skip.has(i)} onChange={(e) => set((x) => ({ ...x, skip: e.target.checked ? [...x.skip, i].sort((a, b) => a - b) : x.skip.filter((k) => k !== i) }))}>
                {i + 1}
              </CheckRow>
            ))}
          </div>
        </fieldset>
      </Details>

      <Details label="Bleed" className="pp-group">
        <Num label="Bleed around each card" value={s.bleed} onChange={field("bleed")} min={0} max={5} step={0.25} />
        <Segmented label="Where a picture has too little" value={s.bleedFill} options={[["edge", "Stretch its edge"], ["mirror", "Mirror its edge"], ["black", "Black"]]} onChange={field("bleedFill")} />
        <p className="small dim">
          Bleed is picture past the cut, so a cut a little off doesn't leave a white edge. MPC Autofill's images come with about 3 mm; Scryfall's pictures have none, so
          Yama makes it. 1 mm suits a paper trimmer; 0 if you cut on the card's edge.
        </p>
      </Details>

      <Details label="Cut guides" className="pp-group">
        <Segmented label="On each card" value={s.guides} options={[["none", "None"], ["corners", "Corners"], ["lines", "Lines across"]]} onChange={field("guides")} />
        {s.guides !== "lines" && (
          <CheckRow checked={s.marginMarks} onChange={(e) => field("marginMarks")(e.target.checked)}>
            Marks in the margin, in line with each cut
          </CheckRow>
        )}
        <Segmented label="Line" value={s.guideStyle} options={[["solid", "Solid"], ["dashed", "Dashed"]]} onChange={field("guideStyle")} />
        <div className="pp-pair">
          <Field label="Colour" className="pp-num">
            <input type="color" value={s.guideColor} onChange={(e) => set((x) => ({ ...x, guideColor: e.target.value }), "guideColor")} />
          </Field>
          <Num label="Width" value={s.guideWidth} onChange={field("guideWidth")} min={0.1} max={4} step={0.1} unit="pt" />
        </div>
        {s.guides === "corners" && <Num label="Corner mark length" value={s.guideLength} onChange={field("guideLength")} min={1} max={20} />}
        <CheckRow checked={s.guidesOnBacks} onChange={(e) => field("guidesOnBacks")(e.target.checked)}>
          On the backs too
        </CheckRow>
      </Details>

      <Details label="Cutting machine" className="pp-group">
        <Segmented label="Registration marks" value={s.registration} options={[["none", "None"], ["silhouette", "Silhouette"]]} onChange={field("registration")} />
        {s.registration !== "none" && (
          <>
            <Num label="Marks' distance from the edge" value={s.registrationInset} onChange={field("registrationInset")} min={5} max={30} />
            <p className="small dim">
              Silhouette Studio's type 1 marks: a 5 mm square top left, corner brackets top right and bottom left, {s.registrationInset} mm in. Set the same in Studio
              (length 0.35 in, thickness 0.039 in). Use the cutting template (Print, More files) for the cut lines.
            </p>
          </>
        )}
      </Details>

      <Details label="Duplex" className="pp-group">
        <Segmented label="The printer turns the sheet on its" value={s.flip} options={[["long", "Long edge"], ["short", "Short edge"]]} onChange={field("flip")} />
        <div className="pp-pair">
          <Num label="Backs right" value={s.backOffsetX} onChange={field("backOffsetX")} min={-50} max={50} step={0.1} />
          <Num label="Backs down" value={s.backOffsetY} onChange={field("backOffsetY")} min={-50} max={50} step={0.1} />
        </div>
        <p className="small dim">Most duplex printers shift the back a little. Print the alignment test (Print, More files), measure, and move the backs here.</p>
      </Details>

      <Details label="Pictures and order" className="pp-group">
        <Segmented label="Resolution (dots per inch)" value={s.dpi} options={DPIS.map((d) => [d, String(d)] as const)} onChange={field("dpi")} />
        <p className="small dim">800 is MPC Autofill's print size and plenty for any home printer; 600 makes smaller files. Scryfall's pictures are about 300 whatever you pick.</p>
        <Segmented label="New cards' pictures come from" value={s.prefer} options={[["mpc", "MPC Autofill first"], ["scryfall", "Scryfall first"]]} onChange={field("prefer")} />
        <Field label="Order on the sheets">
          <select value={s.sort} onChange={(e) => field("sort")(e.target.value as PrintSettings["sort"])}>
            <option value="added">As added</option>
            <option value="name">By name</option>
            <option value="type">By type</option>
            <option value="color">By colour</option>
            <option value="mv">By mana value</option>
          </select>
        </Field>
        <CheckRow checked={s.roundCorners} onChange={(e) => field("roundCorners")(e.target.checked)}>
          Round corners on the cutting template
        </CheckRow>
        <CheckRow checked={s.pageLabels} onChange={(e) => field("pageLabels")(e.target.checked)}>
          Label each sheet in its margin (the project, sheet number, fronts or backs)
        </CheckRow>
      </Details>

      <Details label="Your defaults" className="pp-group">
        <p className="small dim">New projects start with your defaults.</p>
        <ActionBar>
          <Button size="small" disabled={defaults.isPending} onClick={() => defaults.mutate(s)}>
            Save as my defaults
          </Button>
          {savedDefaults && (
            <Button size="small" variant="quiet" onClick={() => set(() => cleanSettings(savedDefaults))}>
              Use my defaults
            </Button>
          )}
          <Button size="small" variant="quiet" onClick={() => set(() => ({ ...DEFAULT_SETTINGS }))}>
            Use Yama's
          </Button>
        </ActionBar>
        {defaults.isSuccess && <p className="small" role="status">Saved as your defaults.</p>}
        {defaults.error && <ErrorText error={defaults.error} small />}
      </Details>
    </div>
  );
}
