// How the sheets are laid out: page and card size, the grid, spacing and offsets, bleed, cut
// guides, registration marks for a cutting machine, duplex, the pictures (resolution, upscaling,
// holo stamps, colour) and order. Each change shows on the sheet at once and is saved with the
// project. Print profiles keep a printer's settings by name, with the printer and paper they're
// for and notes; the default one is what new projects start with.
import {
  alphaBandWords,
  CARD_SIZES,
  cleanSettings,
  DEFAULT_SETTINGS,
  DPIS,
  grid,
  IMAGE_ORDERS,
  layoutWarnings,
  PAGE_SIZES,
  SCM_SITE,
  SCM_BORDERLESS_GUIDE,
  SCM_DISCORD,
  SCM_REPO,
  scmFor,
  scmHasBorderless,
  scmProblem,
  scmSettings,
  slotsInAlphaBands,
  type CardSize,
  type ImageOrder,
  type PageSize,
  type PrintProject,
  type PrintSettings,
  type Upscale,
  type Upscaler,
  imagesNeeded,
  pictureDpi,
  upscaleFor,
  UPSCALE_WORDS,
} from "@yama/core/print";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { ActionBar, Button, CheckRow, Details, ErrorText, Field, Segmented, StatusPill } from "../components/ui";
import { defaultsKey, deleteProfile, listProfiles, profilesKey, putProfile, type Profile } from "./api";
import { matchingProfile } from "./ExportDialog";
import { newLineId } from "./fill";
import { ScmSteps } from "./ScmSteps";

/** A new profile's id: 32 letters and digits, so a project can name it in its settings (at most 32 characters a value). */
const newProfileId = () => newLineId().replace(/-/g, "").slice(0, 32);

type Update = (f: (s: PrintSettings) => PrintSettings, group?: string) => void;

function Num({ label, value, onChange, min, max, step = 0.5, unit = "mm" }: { label: string; value: number; onChange: (v: number) => void; min: number; max: number; step?: number; unit?: string }) {
  const [text, setText] = useState<string | null>(null);
  return (
    <Field label={`${label} (${unit})`} className="pp-num">
      <input
        type="number"
        // iPhone's decimal keypad has no minus sign: fields that go below zero get the full one.
        inputMode={min < 0 ? undefined : "decimal"}
        min={min}
        max={max}
        step={step}
        value={text ?? String(Math.round(value * 1000) / 1000)}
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

const UPSCALE_OPTIONS: [Upscaler, string][] = [
  ["ai", "AI"],
  ["lanczos", "Standard"],
  ["bicubic", "Fast"],
  ["off", "Off"],
];
/** What each upscaler is, all shown at once so they can be compared (Bryan, 8 Dec 2026: "What's the difference between these ... Do we use AI?"). */
const UPSCALE_HELP: Record<Upscaler, string> = {
  ai: "Redraws low-resolution pictures (under 600 dpi: Scryfall's, small uploads) with new detail, in this browser; Standard for the rest. A few seconds a card with a graphics card, up to a minute without.",
  lanczos: "Enlarges cleanly and quickly, but adds no detail: a Scryfall picture stays soft.",
  bicubic: "Quickest, a little softer than Standard.",
  off: "Pictures go in as they are; the printer enlarges them.",
};

/** For this project: how many pictures each way of upscaling would touch. Most MPC Autofill pictures are 1200 dpi and need none. */
export function upscaleSummary(p: PrintProject): string {
  const refs = imagesNeeded(p, "duplex");
  if (!refs.length) return "";
  const by = new Map<Upscale, number>();
  // A picture of unknown resolution (an order.xml import) is measured when printing.
  let unknown = 0;
  for (const r of refs) {
    const dpi = pictureDpi(r);
    if (!dpi) {
      unknown++;
      continue;
    }
    const how = upscaleFor(dpi, p.settings);
    by.set(how, (by.get(how) ?? 0) + 1);
  }
  const n = (k: number) => `${k} ${k === 1 ? "picture" : "pictures"}`;
  const none = by.get("none") ?? 0;
  const later = unknown ? ` ${n(unknown)} of unknown resolution ${unknown === 1 ? "is" : "are"} measured when printing.` : "";
  if (p.settings.upscale === "off") return "Upscaling is off: pictures print as they are.";
  if (none === refs.length) return `All ${n(refs.length)} in this project are already ${p.settings.dpi} dpi or sharper: none needs upscaling, by AI or otherwise.`;
  if (!by.get("ai") && !by.get("lanczos") && !by.get("bicubic")) return `${none ? `${n(none)} already ${p.settings.dpi} dpi or sharper.` : ""}${later}`.trim();
  const parts = (["ai", "lanczos", "bicubic"] as const).filter((k) => by.get(k)).map((k) => `${n(by.get(k)!)} with ${UPSCALE_WORDS[k]}`);
  return `In this project: ${parts.join(", ")}${none ? `; ${n(none)} already sharp enough` : ""}.${later}`;
}

const ORDER_WORDS: Record<ImageOrder, string> = { quality: "Best quality", popular: "Most picked on Yama", mpc: "MPC Autofill's order" };

/** A profile being made or edited: its words, and whether it's the default. */
interface Draft {
  /** A new one each time a form opens, so opening another over it starts afresh. */
  nonce: number;
  id: string;
  name: string;
  printer: string;
  paper: string;
  notes: string;
  default: boolean;
  /** Take the sheet's settings now (a new profile, or "update it"), or keep the profile's. */
  settings: unknown;
}

/** `onDone` gets the draft once saved, nothing when cancelled. */
function ProfileForm({ draft, onDone }: { draft: Draft; onDone: (saved?: Draft) => void }) {
  const qc = useQueryClient();
  const [d, setD] = useState(draft);
  const save = useMutation({
    mutationFn: () => putProfile(d.id, { name: d.name.trim(), printer: d.printer.trim(), paper: d.paper.trim(), notes: d.notes, default: d.default, settings: { ...(d.settings as object), sort: DEFAULT_SETTINGS.sort, skip: [], profileId: null } }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: profilesKey });
      void qc.invalidateQueries({ queryKey: defaultsKey });
      onDone(d);
    },
  });
  const text = (key: "name" | "printer" | "paper", label: string, max: number) => (
    <Field label={label}>
      <input value={d[key]} maxLength={max} onChange={(e) => setD({ ...d, [key]: e.target.value })} />
    </Field>
  );
  return (
    <form
      className="pp-profile-form"
      onSubmit={(e) => {
        e.preventDefault();
        if (d.name.trim()) save.mutate();
      }}
    >
      {text("name", "Profile name", 80)}
      {text("printer", "Printer", 120)}
      {text("paper", "Paper or card stock", 120)}
      <Field label="Printer settings and notes (quality, paper type, color, what worked)">
        <textarea rows={3} value={d.notes} maxLength={2000} onChange={(e) => setD({ ...d, notes: e.target.value })} />
      </Field>
      <CheckRow checked={d.default} onChange={(e) => setD({ ...d, default: e.target.checked })}>
        New projects start with this profile
      </CheckRow>
      <ActionBar>
        <Button type="submit" size="small" variant="primary" disabled={save.isPending || !d.name.trim()}>
          Save profile
        </Button>
        <Button size="small" variant="quiet" onClick={() => onDone()}>
          Cancel
        </Button>
      </ActionBar>
      {save.error && <ErrorText error={save.error} small />}
    </form>
  );
}

/** The account's print profiles: use one on this project, update one from it, make one the default. */
function Profiles({ settings: s, set }: { settings: PrintSettings; set: Update }) {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: profilesKey, queryFn: ({ signal }) => listProfiles(signal), staleTime: 60_000 });
  const [draft, setDraft] = useState<Draft | null>(null);
  const remove = useMutation({
    mutationFn: (id: string) => deleteProfile(id),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: profilesKey });
      void qc.invalidateQueries({ queryKey: defaultsKey });
    },
  });
  const profiles = q.data?.profiles ?? [];
  const using = matchingProfile(s, profiles);
  const edit = (p: Profile, settings: unknown = p.settings): Draft => ({ nonce: Date.now(), id: p.id, name: p.name, printer: p.printer, paper: p.paper, notes: p.notes, default: p.default, settings });
  return (
    <>
      <p className="small dim">
        A profile keeps these settings for one printer and paper: page, grid, bleed, guides, duplex offsets, resolution, upscaling and colour, with the printer's own
        settings in your words. {using ? `This project uses "${using.name}".` : "This project's settings aren't any profile's."}
      </p>
      {q.error && <ErrorText error={q.error} small />}
      {profiles.length > 0 && (
        <ul className="pp-profiles">
          {profiles.map((p) => (
            <li key={p.id} className="pp-profile">
              <span>
                <b>{p.name}</b> {p.default && <StatusPill tone="good">Default</StatusPill>}
                {(p.printer || p.paper) && <span className="small dim"> {[p.printer, p.paper].filter(Boolean).join(", ")}</span>}
              </span>
              {p.notes && <span className="small dim pp-profile-notes">{p.notes}</span>}
              <ActionBar>
                <Button size="small" disabled={using?.id === p.id} onClick={() => set((x) => ({ ...cleanSettings(p.settings), sort: x.sort, skip: x.skip, profileId: p.id }), "profile")}>
                  Use
                </Button>
                <Button size="small" variant="quiet" onClick={() => setDraft(edit(p, s))}>
                  Update {p.name}
                </Button>
                <Button size="small" variant="quiet" onClick={() => setDraft(edit(p))}>
                  Edit
                </Button>
                <Button size="small" variant="quiet" danger disabled={remove.isPending} onClick={() => remove.mutate(p.id)}>
                  Delete
                </Button>
              </ActionBar>
            </li>
          ))}
        </ul>
      )}
      {draft ? (
        <ProfileForm
          key={draft.nonce}
          draft={draft}
          onDone={(saved) => {
            setDraft(null);
            // Saved from this sheet's settings: the project now follows that profile.
            if (saved && saved.settings === s) set((x) => ({ ...x, profileId: saved.id }), "profile");
          }}
        />
      ) : (
        <ActionBar>
          <Button size="small" onClick={() => setDraft({ nonce: Date.now(), id: newProfileId(), name: "", printer: "", paper: "", notes: "", default: !profiles.length, settings: s })}>
            Save these settings as a profile
          </Button>
          <Button size="small" variant="quiet" onClick={() => set((x) => ({ ...DEFAULT_SETTINGS, sort: x.sort }))}>
            Reset to Yama's defaults
          </Button>
        </ActionBar>
      )}
      {remove.error && <ErrorText error={remove.error} small />}
    </>
  );
}

/**
 * Silhouette Card Maker: its layout for the project's paper and card, the template that cuts it
 * and how to use it (silhouette.ts).
 */
function ScmPanel({ settings: s, set }: { settings: PrintSettings; set: Update }) {
  const found = scmFor(s);
  // What doesn't line up is said at the top of the panel (LayoutPanel), with Lay it out again.
  const problem = scmProblem(s);
  const borderless = scmHasBorderless(s);
  return (
    <div className="pp-scm">
      <Segmented
        label="Marks"
        className="is-list"
        value={s.scmMarks}
        options={[
          [3, "3 corners (any machine)"],
          [4, "4 corners (Cameo 5 Alpha only)"],
        ]}
        onChange={(v) => set((x) => ({ ...x, scmMarks: v }), "scmMarks")}
      />
      <p className="small dim">
        {s.scmMarks === 3
          ? "A square top left and Ls top right and bottom left. A Cameo 5 Alpha reads them too, set to CAMEO 5 in Silhouette Studio: Silhouette Card Maker's tested way, and the one most Alpha owners use."
          : "An L in every corner, for a Cameo 5 Alpha set to CAMEO 5α. It scans bands across the sheet's top and bottom that nothing may print in, so only some layouts suit it."}
      </p>
      <CheckRow checked={s.scmBorderless && borderless} disabled={!borderless} onChange={(e) => set((x) => scmSettings({ ...x, scmBorderless: e.target.checked }), "scmBorderless")}>
        My printer prints borderless (marks 3.5 mm from the edge){borderless ? "" : ": Silhouette Card Maker has no borderless template for this paper and card"}
      </CheckRow>
      <CheckRow checked={s.scmClearCorners} onChange={(e) => set((x) => ({ ...x, scmClearCorners: e.target.checked }), "scmClearCorners")}>
        Leave the fronts white around the marks
      </CheckRow>
      <p className="small dim">
        Near each mark, nothing prints further than half a millimetre past a card's rounded cut, so the machine can't take a card's black border for a mark (a Cameo 5 Alpha did,
        with the border 1 mm away). The cut takes the rest off anyway.
      </p>
      {"layout" in found && (
        <>
          {!problem && (
            <p className="small">
              <StatusPill tone="good">Lined up</StatusPill> {found.layout.cols} × {found.layout.rows} cards, {found.layout.landscape ? "landscape" : "portrait"}, as Silhouette Card Maker's{" "}
              <a href={found.url} rel="noreferrer" target="_blank">
                {found.template}
              </a>{" "}
              cuts them.
            </p>
          )}
          <ScmSteps s={s} />
          <p className="small dim">
            The layouts and templates are{" "}
            <a href={SCM_SITE} rel="noreferrer" target="_blank">
              Silhouette Card Maker
            </a>
            's, by Alan Cha (MIT License;{" "}
            <a href={SCM_REPO} rel="noreferrer" target="_blank">
              source
            </a>
            ); its{" "}
            <a href={SCM_BORDERLESS_GUIDE} rel="noreferrer" target="_blank">
              borderless guide
            </a>{" "}
            has more on the 13 mm larger page, and its{" "}
            <a href={SCM_DISCORD} rel="noreferrer" target="_blank">
              Discord
            </a>{" "}
            helps with cutting problems. Save these settings as a print profile to use them again.
          </p>
        </>
      )}
    </div>
  );
}

/** A whole number Silhouette Studio takes, or blank: what's typed stays as typed until the field is left. */
function OptNum({ label, value, onChange, max }: { label: string; value: number | null; onChange: (v: number | null) => void; max: number }) {
  const [text, setText] = useState<string | null>(null);
  return (
    <Field label={`${label} (1 to ${max})`} className="pp-num">
      <input
        type="number"
        inputMode="numeric"
        min={1}
        max={max}
        step={1}
        value={text ?? (value == null ? "" : String(value))}
        onChange={(e) => {
          setText(e.target.value);
          const v = Number(e.target.value);
          // Blank clears it; a number in range is kept at once; one out of range waits for the field to be left.
          if (e.target.value.trim() === "") onChange(null);
          else if (Number.isFinite(v) && v >= 1 && v <= max) onChange(Math.round(v));
        }}
        onBlur={(e) => {
          const v = Number(e.target.value);
          if (e.target.value.trim() !== "" && Number.isFinite(v)) onChange(Math.round(Math.min(max, Math.max(1, v))));
          setText(null);
        }}
      />
    </Field>
  );
}

function CutSettings({ settings: s, set }: { settings: PrintSettings; set: Update }) {
  const opt = (key: "cutDepth" | "cutForce" | "cutSpeed" | "cutPasses", label: string, max: number) => (
    <OptNum label={label} value={s[key]} max={max} onChange={(v) => set((x) => ({ ...x, [key]: v }), key)} />
  );
  return (
    <fieldset className="pp-cut">
      <legend>Cut settings for this paper (Silhouette Studio's Send panel)</legend>
      <Field label="Material">
        <input
          value={s.cutMaterial}
          maxLength={32}
          placeholder="Cardstock, Plain"
          onChange={(e) => set((x) => ({ ...x, cutMaterial: e.target.value }), "cutMaterial")}
          onBlur={(e) => e.target.value !== e.target.value.trim() && set((x) => ({ ...x, cutMaterial: x.cutMaterial.trim() }), "cutMaterial")}
        />
      </Field>
      <div className="pp-pair">
        {opt("cutDepth", "Blade", 10)}
        {opt("cutForce", "Force", 33)}
      </div>
      <div className="pp-pair">
        {opt("cutSpeed", "Speed", 30)}
        {opt("cutPasses", "Passes", 10)}
      </div>
      <p className="small dim">
        Start from Studio's material for your paper, run Test Cut on a scrap of it, and raise the force or add a pass until the shape drops out cleanly without scoring the mat.
        Note what worked here and save it in a print profile with that paper; Yama shows it when you print. Each try, and whether it went through, goes in the print log. A
        light-tack mat lets card stock go and keeps ink on the back.
      </p>
    </fieldset>
  );
}

/**
 * Which profile this project's settings follow, at the top of the layout (Bryan, 8 Dec 2026: his
 * changes never reached his profile, and "Need to be able to set the default back easily"): the
 * one it matches, or what it was changed from, with the changes saved into that profile or put
 * back to it in one press.
 */
export function ProfileBar({ settings: s, set }: { settings: PrintSettings; set: Update }) {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: profilesKey, queryFn: ({ signal }) => listProfiles(signal), staleTime: 60_000 });
  const profiles = q.data?.profiles ?? [];
  const same = matchingProfile(s, profiles);
  // What the settings came from: the profile last used. A project that names none (Yama's own
  // settings, or one made before profiles) is offered the default to go back to, never to overwrite.
  const base = profiles.find((p) => p.id === s.profileId) ?? null;
  const fallback = base ? null : (profiles.find((p) => p.default) ?? null);
  const save = useMutation({
    // A profile holds the printer's settings: the project's own order and empty slots stay the project's.
    mutationFn: (p: Profile) => putProfile(p.id, { name: p.name, printer: p.printer, paper: p.paper, notes: p.notes, default: p.default, settings: { ...s, sort: DEFAULT_SETTINGS.sort, skip: [], profileId: null } }),
    onSuccess: (_, p) => {
      void qc.invalidateQueries({ queryKey: profilesKey });
      void qc.invalidateQueries({ queryKey: defaultsKey });
      set((x) => ({ ...x, profileId: p.id }), "profile");
    },
  });
  const putBack = (p: Profile) => set((x) => ({ ...cleanSettings(p.settings), sort: x.sort, skip: x.skip, profileId: p.id }), "profile");
  if (!q.data) return null;
  return (
    <div className="pp-profile-bar">
      {same ? (
        <p className="small">
          <StatusPill tone="good">Profile</StatusPill> Using <b>{same.name}</b>
          {same.default ? " (your default)." : "."}
        </p>
      ) : base ? (
        <>
          <p className="small">
            <StatusPill tone="warn">Changed</StatusPill> Changed from <b>{base.name}</b>
            {base.default ? " (your default)" : ""}. Only this project has the changes.
          </p>
          <ActionBar>
            <Button size="small" variant="primary" disabled={save.isPending} onClick={() => save.mutate(base)}>
              {save.isPending ? "Updating…" : `Update ${base.name}`}
            </Button>
            <Button size="small" onClick={() => putBack(base)}>
              Reset to {base.name}
            </Button>
          </ActionBar>
        </>
      ) : fallback ? (
        <>
          <p className="small">These settings aren't one of your print profiles.</p>
          <ActionBar>
            <Button size="small" onClick={() => putBack(fallback)}>
              Reset to {fallback.name} (your default)
            </Button>
          </ActionBar>
        </>
      ) : profiles.length ? (
        <p className="small dim">These settings aren't one of your print profiles.</p>
      ) : (
        <p className="small dim">No print profile yet. Save these settings as one under Print profiles, and new projects start with it.</p>
      )}
      {save.error && <ErrorText error={save.error} small />}
    </div>
  );
}

export function LayoutPanel({ settings: s, set, project }: { settings: PrintSettings; set: Update; project?: PrintProject }) {
  const g = grid(s);
  const warnings = layoutWarnings(g, s);
  // Silhouette Card Maker's: no template for these settings, or settings its template doesn't match.
  const scm = s.registration === "scm" ? scmFor(s) : null;
  const scmIssue = s.registration === "scm" ? scmProblem(s) : null;
  const field = <K extends keyof PrintSettings>(key: K) => (v: PrintSettings[K]) => set((x) => ({ ...x, [key]: v }), key);
  const skip = new Set(s.skip);
  // Cards in a Cameo 5 Alpha's scan bands: the warning gets a way out.
  const banded = slotsInAlphaBands(
    g,
    s,
    Array.from({ length: g.perPage }, (_, i) => i).filter((i) => !skip.has(i)),
  );
  return (
    <div className="pp-layout">
      <ProfileBar settings={s} set={set} />
      <p className="small dim">
        {g.problem ? (
          <>
            <StatusPill tone="warn">Check</StatusPill> {g.problem}
          </>
        ) : (
          `${g.cols} × ${g.rows}: ${g.perPage - s.skip.filter((i) => i < g.perPage).length} cards a sheet.`
        )}
      </p>
      {!g.problem && g.backProblem && (
        <p className="small">
          <StatusPill tone="warn">Check</StatusPill> {g.backProblem} Fronts alone still print.
        </p>
      )}
      {scmIssue && (
        <p className="small">
          <StatusPill tone="warn">Check</StatusPill> Silhouette Card Maker: {scmIssue}{" "}
          {scm && "layout" in scm && (
            <Button size="small" variant="quiet" onClick={() => set((x) => scmSettings(x), "scm")}>
              Lay it out again
            </Button>
          )}
        </p>
      )}
      {warnings.map((w) => (
        <p key={w} className="small">
          <StatusPill tone="warn">Check</StatusPill> {w}{" "}
          {banded.length > 0 && w === alphaBandWords(banded) && (
            <Button size="small" variant="quiet" onClick={() => set((x) => ({ ...x, scmMarks: 3 }), "scmMarks")}>
              Use 3 marks
            </Button>
          )}
        </p>
      ))}

      <Details label="Page and card" className="pp-group">
        <Field label="Page">
          <select
            value={s.page}
            onChange={(e) => {
              const page = e.target.value as PageSize;
              // With Silhouette Card Maker's marks, the new paper gets its layout too.
              set((x) => {
                const next = page === "custom" ? { ...x, page } : { ...x, page, pageW: PAGE_SIZES[page].w, pageH: PAGE_SIZES[page].h };
                return next.registration === "scm" ? scmSettings(next) : next;
              });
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
              set((x) => {
                const next = card === "custom" ? { ...x, card } : { ...x, card, cardW: CARD_SIZES[card].w, cardH: CARD_SIZES[card].h };
                return next.registration === "scm" ? scmSettings(next) : next;
              });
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
        <Num label="Bleed around each card" value={s.bleed} onChange={field("bleed")} min={0} max={5} step={0.125} />
        <Segmented label="Where a picture has too little" className="is-list" value={s.bleedFill} options={[["edge", "Stretch its edge"], ["mirror", "Mirror its edge"], ["black", "Black"]]} onChange={field("bleedFill")} />
        <p className="small dim">
          Bleed is picture past the cut, so a cut a little off doesn't leave a white edge. MPC Autofill's images come with about 3 mm; Scryfall's pictures have none, so
          Yama makes it. 1 mm suits a paper trimmer; 0 if you cut on the card's edge.
        </p>
        <Num label="More on the backs' outside edges" value={s.backOuterBleed} onChange={field("backOuterBleed")} min={0} max={5} step={0.5} />
        <p className="small dim">
          The cut follows the fronts, so a back that shifts when the sheet goes through the printer again shows white along the sheet's outside edges. The outer cards' backs
          reach this much further there; between cards the next card's back covers it.
        </p>
      </Details>

      <Details label="Cut guides" className="pp-group">
        {s.registration === "scm" && <p className="small dim">Silhouette Card Maker's fronts print no guides or labels: the machine could take one for a mark. The backs can have them.</p>}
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

      <Details label="Cutting machine" className="pp-group" open={s.registration !== "none"}>
        <Segmented
          label="Registration marks"
          className="is-list"
          value={s.registration}
          options={[
            ["none", "None"],
            ["scm", "Silhouette Card Maker"],
            ["silhouette", "Silhouette, my own layout"],
          ]}
          onChange={(v) => set((x) => (v === "scm" ? scmSettings(x) : { ...x, registration: v }), "registration")}
        />
        {s.registration === "scm" && <ScmPanel settings={s} set={set} />}
        {s.registration !== "none" && <CutSettings settings={s} set={set} />}
        {s.registration === "silhouette" && (
          <>
            <Num label="Marks' distance from the edge" value={s.registrationInset} onChange={field("registrationInset")} min={10} max={30} />
            <p className="small dim">
              Silhouette Studio's type 1 marks: a 5 mm square top left, corner brackets top right and bottom left, {s.registrationInset} mm in. Set the same in Studio
              (length 0.35 in, thickness 0.039 in). Use the cutting template (Print, More files) for the cut lines; Silhouette Studio's free edition can't open it,
              so Silhouette Card Maker's layout is the easier way.
            </p>
          </>
        )}
      </Details>

      <Details label="Backs" className="pp-group">
        <Segmented
          label="The sheet is turned over for the backs"
          className="is-list"
          value={s.flip}
          options={[
            ["hand", "By hand"],
            ["long", "By the printer, long edge"],
            ["short", "By the printer, short edge"],
          ]}
          onChange={field("flip")}
        />
        {s.flip === "hand" && (
          <p className="small dim">
            Print the fronts, turn the sheet over and put the other end into the printer first, then print the backs. A landscape sheet's pages come out portrait, as the paper
            goes in, and its fronts say which end goes in first.
          </p>
        )}
        <div className="pp-pair">
          <Num label="Backs right" value={s.backOffsetX} onChange={field("backOffsetX")} min={-50} max={50} step={0.1} />
          <Num label="Backs down" value={s.backOffsetY} onChange={field("backOffsetY")} min={-50} max={50} step={0.1} />
        </div>
        <Num label="Turn the backs (clockwise)" value={s.backRotate} onChange={field("backRotate")} min={-3} max={3} step={0.1} unit="°" />
        <Segmented
          label="A double-faced card's back face"
          value={s.dfcBacks}
          options={[
            ["beside", "Beside its front"],
            ["behind", "Behind it"],
          ]}
          onChange={field("dfcBacks")}
        />
        <p className="small dim">
          Most printers shift the back a little, and some turn it a touch. Print the alignment test (Print, More files), measure, and move or turn the backs here. A double-faced card's back face prints beside its front as a card of its own (to sleeve the two together, and with no duplex printer), or behind it.
        </p>
      </Details>

      <Details label="Pictures" className="pp-group">
        <Segmented label="Resolution (dots per inch)" value={s.dpi} options={DPIS.map((d) => [d, String(d)] as const)} onChange={field("dpi")} />
        <p className="small dim">1200 is MPC Autofill's sharpest; 600 or 800 prints the same on most home printers and makes a much smaller file.</p>
        <Segmented label="Pictures below that resolution" className="is-grid2" value={s.upscale} options={UPSCALE_OPTIONS} onChange={field("upscale")} />
        <dl className="pp-upscalers small">
          {UPSCALE_OPTIONS.map(([k, label]) => (
            <div key={k} className={k === s.upscale ? "is-chosen" : undefined}>
              <dt>{label}</dt>
              <dd className="dim">{UPSCALE_HELP[k]}</dd>
            </div>
          ))}
        </dl>
        {project && upscaleSummary(project) && <p className="small">{upscaleSummary(project)}</p>}
        <Segmented
          label="PDF size"
          className="is-list"
          value={s.pictureQuality}
          options={[
            ["best", "Best quality"],
            ["smaller", "Smaller file"],
          ]}
          onChange={field("pictureQuality")}
        />
        <p className="small dim">
          {s.pictureQuality === "best"
            ? "Pictures Yama changes (upscaled, given bleed) keep every detail; a bigger PDF."
            : "A much smaller PDF; fine lines may soften a little. For a phone, or a big deck at 1200 dpi."}
        </p>
        <Segmented label="New cards' pictures come from" className="is-list" value={s.prefer} options={[["mpc", "MPC Autofill first"], ["scryfall", "Scryfall first"]]} onChange={field("prefer")} />
        <Field label="Which MPC Autofill image a card gets">
          <select value={s.imageOrder} onChange={(e) => field("imageOrder")(e.target.value as ImageOrder)}>
            {IMAGE_ORDERS.map((o) => (
              <option key={o} value={o}>
                {ORDER_WORDS[o]}
              </option>
            ))}
          </select>
        </Field>
        <CheckRow checked={s.avoidStamp} onChange={(e) => field("avoidStamp")(e.target.checked)}>
          Prefer pictures without a holo stamp (one a step less sharp, if need be)
        </CheckRow>
        <CheckRow checked={s.coverStamp} onChange={(e) => field("coverStamp")(e.target.checked)}>
          Paint out any holo stamp left, when printing
        </CheckRow>
        <Field label="Order on the sheets">
          <select value={s.sort} onChange={(e) => field("sort")(e.target.value as PrintSettings["sort"])}>
            <option value="added">As added</option>
            <option value="name">By name</option>
            <option value="type">By type</option>
            <option value="color">By colour</option>
            <option value="mv">By mana value</option>
          </select>
        </Field>
        {/* Silhouette Card Maker's own templates cut its corners, whatever this says: say so rather than offer a switch that does nothing. */}
        {s.registration === "scm" ? (
          <p className="small dim">Corners: Silhouette Card Maker's template cuts them round ({s.card === "japanese" ? 1 : 3} mm), as the red line on the sheet shows.</p>
        ) : (
          <CheckRow checked={s.roundCorners} onChange={(e) => field("roundCorners")(e.target.checked)}>
            Round the cut corners{s.registration === "none" ? " (cutting machine only)" : " (the red line on the sheet)"}
          </CheckRow>
        )}
        <CheckRow checked={s.pageLabels} onChange={(e) => field("pageLabels")(e.target.checked)}>
          Label each sheet (the project, the date, sheet number, side and layout)
        </CheckRow>
      </Details>

      <Details label="Colour" className="pp-group">
        <p className="small dim">For a printer that prints darker or duller than the screen. Gamma above 1 lifts the shadows without washing out the blacks.</p>
        <div className="pp-pair">
          <Num label="Brightness" value={s.brightness} onChange={field("brightness")} min={-40} max={40} step={1} unit="%" />
          <Num label="Contrast" value={s.contrast} onChange={field("contrast")} min={-40} max={40} step={1} unit="%" />
        </div>
        <div className="pp-pair">
          <Num label="Saturation" value={s.saturation} onChange={field("saturation")} min={-60} max={60} step={1} unit="%" />
          <Num label="Gamma" value={s.gamma} onChange={field("gamma")} min={0.5} max={2} step={0.05} unit="1 is none" />
        </div>
        <ActionBar>
          <Button size="small" variant="quiet" onClick={() => set((x) => ({ ...x, brightness: 0, contrast: 0, saturation: 0, gamma: 1 }))}>
            Reset colour
          </Button>
        </ActionBar>
      </Details>

      <Details label="Print profiles" className="pp-group">
        <Profiles settings={s} set={set} />
      </Details>
    </div>
  );
}
