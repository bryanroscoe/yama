// How the sheets are laid out: organized into five focused inspector tabs (Sheet, Backs, Cutter,
// Quality, Profiles) so nothing stacks into long accordions or fights nested scrollboxes. Each
// change shows on the sheet at once and is saved with the project.
import {
  alphaBandWords,
  CARD_SIZES,
  cleanCalibrationLog,
  cleanCutLog,
  cleanSettings,
  colourWords,
  cutBorderProblem,
  cutSlotsFor,
  cutTrims,
  DEFAULT_SETTINGS,
  DPIS,
  feedNoteProblem,
  feedWords,
  frontFeedEdges,
  sameEndFirst,
  turnedByHand,
  grid,
  IMAGE_ORDERS,
  imagesNeeded,
  layoutWarnings,
  leadingEdgePortraitPreset,
  leadingEdgeShift,
  PAGE_SIZES,
  paginate,
  pictureDpi,
  SCM_BORDERLESS_GUIDE,
  SCM_DISCORD,
  SCM_REPO,
  SCM_SITE,
  scmFor,
  scmHasBorderless,
  scmProblem,
  scmTemplateCuts,
  scmSettings,
  sheetMargins,
  sheetTrims,
  slotsInAlphaBands,
  slotsUnderMarks,
  sizeWords,
  studio3Problem,
  studio3SquarePage,
  studio3Untried,
  TRAILING_EDGE_ZONE_MM,
  trailingClearLandscapePreset,
  trailingEdgeShift,
  UPSCALE_WORDS,
  upscaleFor,
  validCustomSilhouetteFromScm,
  asProfile,
  currentNumbers,
  following,
  GROUP_WORDS,
  layoutOf,
  layoutOnly,
  LIVE_KEYS,
  NUMBER_GROUPS,
  numberWords,
  onPage,
  sameLayout,
  sameNumbers,
  type NumberGroup,
  type CardSize,
  type CutMat,
  type ImageOrder,
  type PageSize,
  type PrintProject,
  type PrintSettings,
  type Upscale,
  type Upscaler,
} from "@yama/core/print";
import { useIsMutating, useMutation, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Link } from "react-router";
import { ask } from "../components/confirm";
import { HelpPopover } from "../components/HelpPopover";
import { canLocalMacPreview, openPdf, openPendingPdfTab, saveFile } from "../download";
import { ColourTest } from "./ColourTest";
import { MenuSeparator, MoreMenu } from "../components/MoreMenu";
import { ActionBar, Button, CheckRow, Details, ErrorText, Field, Segmented, StatusPill } from "../components/ui";
import { defaultsKey, deleteProfile, listProfiles, patchProfile, patchProfileWords, profilesKey, putProfile, type Profile } from "./api";
import { matchingProfile, profileWords } from "./ExportDialog";
import { FeedGuide } from "./FeedGuide";
import { GearFields, noPicks, picksOf, unnamed } from "./GearFields";
import { groupNumbers, named, noteCutFile, numbersNow, reloadMoved, saveNumbers, settlePicks, useGear, type Picks } from "./gearNumbers";
import { SizeNote } from "./GearParts";
import { keepProfile, newProfileId, PROFILE_SAVE_KEY } from "./profileCache";
import { ProfileCalibration, ProfileCutCheck } from "./ProfileReaders";
import { cutFileName, cutTemplateDxfFile, cutTemplateStudio3File, cutTestPdf, studio3FileName } from "./render";
import { ScmSteps } from "./ScmSteps";

export type LayoutTab = "sheet" | "backs" | "cutter" | "quality" | "profiles";

const LAYOUT_TABS: [LayoutTab, string][] = [
  ["sheet", "Sheet"],
  ["backs", "Backs"],
  ["cutter", "Cutter"],
  ["quality", "Quality"],
  ["profiles", "Profiles"],
];

/**
 * The choice marked "Recommended" for each setting with a best answer for nearly everyone (Bryan,
 * 27 Dec 2026: "On all these things I have a bunch of options. We should probably have
 * 'recommended' somewhere, right?"). They're also what a new project starts with, except the turn:
 * same end first is what other proxy guides use, and the defaults wait until it's been measured on
 * a real printer (ARCHITECTURE.md, 22 Dec 2026). A setting that depends on the printer, paper or
 * how you cut is in its tab's "?" instead, not marked; the turn is marked all the same, since most
 * home printers can't turn card stock themselves, and its "?" says what to do with one that can.
 */
export const RECOMMENDED = {
  bleedFill: "edge",
  flip: "hand-same",
  dfcBacks: "pair",
  scmMarks: 3,
  dpi: 1200,
  upscale: "ai",
  pictureQuality: "best",
  prefer: "mpc",
  imageOrder: "quality",
} as const satisfies Partial<PrintSettings>;

/** A setting's options for Segmented, the recommended one marked. */
const marked = <K extends keyof typeof RECOMMENDED>(key: K, options: readonly (readonly [PrintSettings[K], string])[]) =>
  options.map(([value, label]) => ({ value, label, recommended: value === RECOMMENDED[key] }));

type Update = (f: (s: PrintSettings) => PrintSettings, group?: string) => void;

function TabHead({ title, help }: { title: string; help?: ReactNode }) {
  return (
    <div className="pp-tab-head">
      <h3>{title}</h3>
      {help && <HelpPopover label={title}>{help}</HelpPopover>}
    </div>
  );
}

export function Num({ label, value, onChange, min, max, step = 0.5, unit = "mm" }: { label: string; value: number; onChange: (v: number) => void; min: number; max: number; step?: number; unit?: string }) {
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
export interface Draft {
  /** A new one each time a form opens, so opening another over it starts afresh. */
  nonce: number;
  id: string;
  name: string;
  /** Its printer, paper and cutter. */
  gear: Picks;
  notes: string;
  default: boolean;
  /** Take the sheet's settings now (a new profile, or "update it"), or keep the profile's. */
  settings: unknown;
  /** The profile as the form opened: only what was changed here is sent, since Claude or another device may have changed the rest. */
  was?: Profile;
  /** Sent from the menu, not a form: only its layout, or only the default, changes. */
  only?: "settings" | "default";
}

export function ProfileForm({
  title,
  draft: d,
  saving,
  error,
  onChange: setD,
  onSave,
  onCancel,
}: {
  title: string;
  draft: Draft;
  saving: boolean;
  error: unknown;
  onChange: (next: Draft) => void;
  onSave: () => void;
  onCancel: () => void;
}) {
  // It opens from a menu that closes, in place of the profile it edits: focus and the scroll follow it.
  const form = useRef<HTMLFormElement>(null);
  useEffect(() => form.current?.focus(), []);
  const gear = useGear();
  const { id, add } = d.gear.paper;
  // A name typed for one there already is that one, as when it's saved (settlePicks).
  const paper = add === undefined ? gear.data?.papers.find((p) => p.id === id) : named(gear.data?.papers ?? [], add);
  return (
    <form
      ref={form}
      tabIndex={-1}
      aria-label={title}
      className="pp-profile-form"
      onSubmit={(e) => {
        e.preventDefault();
        if (d.name.trim() && !saving && !unnamed(d.gear)) onSave();
      }}
    >
      <h4>{title}</h4>
      <Field label="Profile name">
        <input value={d.name} maxLength={80} disabled={saving} onChange={(e) => setD({ ...d, name: e.target.value })} />
      </Field>
      <GearFields picks={d.gear} disabled={saving} onChange={(gear) => setD({ ...d, gear })} />
      <SizeNote paper={paper} settings={cleanSettings(d.settings)} what={d.was ? "This profile" : "This project"}>
        {d.was ? "Choosing the paper doesn't change the layout." : "Set its Page (Layout, Sheet) for this paper before you save it as a profile."}
      </SizeNote>
      <Field label="Notes">
        <textarea rows={4} placeholder="Printer settings, color, what worked" value={d.notes} maxLength={2000} disabled={saving} onChange={(e) => setD({ ...d, notes: e.target.value })} />
      </Field>
      <CheckRow checked={d.default} disabled={saving} onChange={(e) => setD({ ...d, default: e.target.checked })}>
        New projects start with this profile
      </CheckRow>
      <ActionBar>
        <Button type="submit" size="small" variant="primary" disabled={saving || !d.name.trim() || unnamed(d.gear)}>
          {saving ? "Saving…" : "Save profile"}
        </Button>
        <Button size="small" variant="quiet" disabled={saving} onClick={onCancel}>
          Cancel
        </Button>
      </ActionBar>
      {!!error && <ErrorText error={error} small />}
    </form>
  );
}

/** What every profile says about itself, in the same order, so they compare at a glance. */
export function profileFacts(p: Profile): [string, string | null][] {
  const s = cleanSettings(p.settings);
  const { pageW, pageH } = grid(s);
  return [
    ["Printer", p.printer || null],
    ["Paper", p.paper || null],
    // Said only of one that cuts, or that names one.
    ...(p.cutter || s.registration !== "none" ? ([["Cutter", p.cutter || null]] as [string, string | null][]) : []),
    ["Page", `${sizeWords(s)}, ${pageW > pageH ? "landscape" : "portrait"}`],
    ["Backs", turnedByHand(s) ? `By hand, ${s.flip === "hand-same" ? "same" : "other"} end first` : `Duplex, ${s.flip} edge`],
    ["Colour", colourWords(s).replace(/^./, (c) => c.toUpperCase())],
  ];
}

/** A project's settings on a profile: its layout, and its numbers from now on. The project's own order and empty slots stay. */
const onProfile = (x: PrintSettings, p: Profile): PrintSettings => ({ ...cleanSettings(p.settings), sort: x.sort, skip: x.skip, calibrationCorrected: x.calibrationCorrected, profileId: p.id, ...following(true) });

/** Saves a profile's form: a new one, or what was changed on one there already. */
export async function saveDraft(qc: QueryClient, d: Draft): Promise<Profile> {
  const ids = await settlePicks(qc, d.gear);
  const { was } = d;
  if (!was) {
    const s = d.settings as PrintSettings;
    // Numbers typed in the project count as measured with this gear; ones that followed a profile are its gear's, not this one's.
    const typed = NUMBER_GROUPS.filter((g) => !s[LIVE_KEYS[g]]);
    return putProfile(d.id, { name: d.name.trim(), ...ids, notes: d.notes, default: d.default, settings: { ...layoutOnly(asProfile(s)), ...groupNumbers(typed, s) }, keep_numbers: typed.length > 0 });
  }
  const words = {
    ...(d.name !== was.name && { name: d.name.trim() }),
    ...(["printer_id", "paper_id", "cutter_id"] as const).reduce((o, k) => (ids[k] === (was[k] ?? "") ? o : { ...o, [k]: ids[k] }), {} as Partial<typeof ids>),
    ...(d.notes !== was.notes && { notes: d.notes }),
    ...(d.default !== was.default && { default: d.default }),
  };
  return Object.keys(words).length ? patchProfileWords(d.id, words) : was;
}

/** The account's print profiles: use one on this project, update one from it, make one the default. */
function Profiles({ settings: s, set }: { settings: PrintSettings; set: Update }) {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: profilesKey, queryFn: ({ signal }) => listProfiles(signal), staleTime: 60_000 });
  const gear = useGear();
  const [draft, setDraft] = useState<Draft | null>(null);
  const anySaving = useIsMutating({ mutationKey: PROFILE_SAVE_KEY }) > 0;
  const save = useMutation({
    mutationKey: PROFILE_SAVE_KEY,
    scope: { id: "print-profile-save" },
    mutationFn: async (d: Draft) => {
      if (d.only === "default") return patchProfileWords(d.id, { default: true });
      if (d.only === "settings") return patchProfile(d.id, layoutOf(d.settings as PrintSettings));
      return saveDraft(qc, d);
    },
    onSuccess: (saved, snap) => {
      keepProfile(qc, saved);
      setDraft((cur) => (cur?.nonce === snap.nonce ? null : cur));
      // Saved from this sheet's settings: the project now follows that profile, a new one's numbers with it.
      if (snap.settings === s) set((x) => ({ ...x, profileId: snap.id, ...(snap.was || snap.only ? {} : following(true)) }), "profile");
    },
  });
  const remove = useMutation({
    mutationFn: (id: string) => deleteProfile(id),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: profilesKey });
      void qc.invalidateQueries({ queryKey: defaultsKey });
    },
  });
  const profiles = q.data?.profiles ?? [];
  const using = matchingProfile(s, profiles);
  // A new profile is usually another paper for the same printer.
  const base = using ?? profiles.find((p) => p.id === s.profileId) ?? profiles.find((p) => p.default);
  const edit = (p: Profile, settings: unknown = p.settings): Draft => ({ nonce: Date.now(), id: p.id, name: p.name, gear: picksOf(p), notes: p.notes, default: p.default, settings, was: p });
  const list = useRef<HTMLUListElement>(null);
  const add = useRef<HTMLButtonElement>(null);
  // The form closed under the keyboard: on to the profile it was for, not the top of the page.
  const was = useRef<string | null>(null);
  useEffect(() => {
    const id = was.current;
    was.current = draft?.id ?? null;
    if (!id || draft || (document.activeElement && document.activeElement !== document.body)) return;
    const row = [...(list.current?.children ?? [])].find((li): li is HTMLElement => li instanceof HTMLElement && li.dataset.profile === id);
    (row ?? add.current)?.focus();
  }, [draft]);
  const send = (d: Draft) => {
    if (qc.isMutating({ mutationKey: PROFILE_SAVE_KEY }) > 0) return;
    save.mutate(d);
  };
  const open = (d: Draft) => (save.reset(), setDraft(d));
  const update = async (p: Profile) => {
    if (await ask({ title: `Update "${p.name}"?`, body: "This project's layout replaces the one it has. Its back alignment, colour, Cut offset and cutter settings stay.", confirm: "Update profile" })) send({ ...edit(p, s), only: "settings" });
  };
  const drop = async (p: Profile) => {
    // Back sheets belong to a printer with a paper, cut sheets to a cutter: with those missing they're the profile's alone.
    const going = [
      p.notes.trim() && "notes",
      !(p.printer_id && p.paper_id) && cleanCalibrationLog(p.calibration_log).length > 0 && "calibration log",
      !p.cutter_id && cleanCutLog(p.cut_log).length > 0 && "cut log",
    ].filter(Boolean);
    const body = [
      (p.printer_id || p.paper_id || p.cutter_id) && "Its printer, paper and cutter keep the numbers and sheets saved for them.",
      going.length > 0 && `Its ${going.join(", ").replace(/, ([^,]*)$/, " and $1")} ${going.length === 1 && going[0] !== "notes" ? "goes" : "go"} too.`,
    ].filter(Boolean);
    if (await ask({ title: `Delete "${p.name}"?`, body: body.join(" ") || undefined, confirm: "Delete profile", danger: true })) remove.mutate(p.id);
  };
  const form = draft && (
    <ProfileForm
      key={draft.nonce}
      title={profiles.some((p) => p.id === draft.id) ? "Edit profile" : "New profile"}
      draft={draft}
      saving={anySaving}
      error={save.error}
      onChange={setDraft}
      onSave={() => send(draft)}
      onCancel={() => (save.reset(), setDraft(null))}
    />
  );
  return (
    <>
      {q.error && <ErrorText error={q.error} small />}
      {profiles.length > 0 && (
        <ul className="pp-profiles" ref={list}>
          {profiles.map((p) => (
            <li key={p.id} className="pp-profile" data-profile={p.id} tabIndex={-1}>
              {draft?.id === p.id ? (
                form
              ) : (
                <>
                  <div className="pp-profile-head">
                    <h4>{p.name}</h4>
                    {p.default && <StatusPill>Default</StatusPill>}
                  </div>
                  <dl className="pp-profile-facts small">
                    {profileFacts(p).map(([label, value]) => (
                      <div key={label}>
                        <dt>{label}</dt>
                        <dd className={value ? undefined : "dim"}>{value ?? "Not set"}</dd>
                      </div>
                    ))}
                  </dl>
                  <SizeNote paper={gear.data?.papers.find((x) => x.id === p.paper_id)} settings={cleanSettings(p.settings)} what="This profile" />
                  {p.notes.trim() && (
                    <Details label="Notes">
                      <p className="small pp-profile-notes">{p.notes.trim()}</p>
                    </Details>
                  )}
                  <ActionBar align="between">
                    {/* Settings like another profile's aren't in use until the project follows it: its calibration and cuts are logged there. */}
                    {using?.id === p.id && s.profileId === p.id ? (
                      <StatusPill tone="good">In use</StatusPill>
                    ) : (
                      <Button
                        size="small"
                        aria-label={`Use ${p.name}`}
                        disabled={anySaving}
                        onClick={() => set((x) => onProfile(x, p), "profile")}
                      >
                        Use
                      </Button>
                    )}
                    <MoreMenu
                      size="small"
                      variant="outline"
                      title={p.name}
                      label={
                        <>
                          More<span className="visually-hidden"> for {p.name}</span>
                        </>
                      }
                    >
                      <Button disabled={anySaving} onClick={() => open(edit(p))}>
                        Edit
                      </Button>
                      {using?.id !== p.id && (
                        <Button disabled={anySaving || !!draft} onClick={() => void update(p)}>
                          Update from this project
                        </Button>
                      )}
                      {!p.default && (
                        <Button disabled={anySaving || !!draft} onClick={() => send({ ...edit(p), only: "default" })}>
                          Make default
                        </Button>
                      )}
                      <MenuSeparator />
                      <Button danger disabled={anySaving || remove.isPending} onClick={() => void drop(p)}>
                        Delete
                      </Button>
                    </MoreMenu>
                  </ActionBar>
                </>
              )}
            </li>
          ))}
        </ul>
      )}
      {/* A new one, or one deleted elsewhere while it was being edited. */}
      {draft && !profiles.some((p) => p.id === draft.id) && form}
      {!draft && (
        <ActionBar>
          <Button
            ref={add}
            size="small"
            disabled={anySaving}
            onClick={() => open({ nonce: Date.now(), id: newProfileId(), name: "", gear: base ? { ...picksOf(base), paper: { id: "" } } : noPicks, notes: "", default: !profiles.length, settings: s })}
          >
            New profile
          </Button>
          <Button size="small" variant="quiet" onClick={() => set((x) => ({ ...DEFAULT_SETTINGS, sort: x.sort }))}>
            Use Yama's defaults
          </Button>
        </ActionBar>
      )}
      {!draft && save.error && <ErrorText error={save.error} small />}
      {remove.error && <ErrorText error={remove.error} small />}
    </>
  );
}

/**
 * Silhouette Card Maker: its layout for the project's paper and card, the template that cuts it
 * and the collapsed step-by-step method (silhouette.ts).
 */
function ScmPanel({ settings: s, set, slots }: { settings: PrintSettings; set: Update; slots: number[] }) {
  const found = scmFor(s);
  const problem = scmProblem(s);
  const borderless = scmHasBorderless(s);
  return (
    <div className="pp-scm">
      <Segmented
        label="Marks"
        className="is-list"
        value={s.scmMarks}
        options={marked("scmMarks", [
          [3, "3 corners (any machine)"],
          [4, "4 corners (Cameo 5 Alpha only)"],
        ])}
        onChange={(v) => set((x) => ({ ...x, scmMarks: v }), "scmMarks")}
      />
      <CheckRow checked={s.scmBorderless && borderless} disabled={!borderless} onChange={(e) => set((x) => scmSettings({ ...x, scmBorderless: e.target.checked }), "scmBorderless")}>
        My printer prints borderless (marks 3.5 mm from the edge){borderless ? "" : ": no borderless template for this paper and card"}
      </CheckRow>
      <CheckRow checked={s.scmClearCorners} onChange={(e) => set((x) => ({ ...x, scmClearCorners: e.target.checked }), "scmClearCorners")}>
        Leave the fronts white around the marks
      </CheckRow>
      {"layout" in found && (
        <>
          {!problem && (
            <p className="small">
              <StatusPill tone="good">Lined up</StatusPill> {found.layout.cols} × {found.layout.rows} cards, {found.layout.landscape ? "landscape" : "portrait"}
              {scmTemplateCuts(s, slots) ? (
                <>
                  ,{" "}
                  <a href={found.url} rel="noreferrer" target="_blank">
                    {found.template}
                  </a>
                  .
                </>
              ) : (
                <>
                  . Cut it with Yama's own .studio3 or .dxf (Cutter): Silhouette Card Maker's {found.template} is set for the standard mat, with no cut offset, and cuts every
                  slot.
                </>
              )}
            </p>
          )}
          <Details label="Printing and cutting steps">
            <ScmSteps s={s} slots={slots} />
          </Details>
          <p className="small dim">
            Layouts and templates:{" "}
            <a href={SCM_SITE} rel="noreferrer" target="_blank">
              Silhouette Card Maker
            </a>{" "}
            by Alan Cha (MIT;{" "}
            <a href={SCM_REPO} rel="noreferrer" target="_blank">
              source
            </a>
            ).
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
      <legend>Cut settings (Silhouette Studio Send)</legend>
      <NumberNote group="cut_settings" settings={s} />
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
        {opt("cutForce", "Force", 50)}
      </div>
      <div className="pp-pair">
        {opt("cutSpeed", "Speed", 30)}
        {opt("cutPasses", "Passes", 10)}
      </div>
    </fieldset>
  );
}

/** Mat selector (Standard 12×12 vs Electrostatic 12×12), direct cut file downloads, and Cut Test Sheet offset. */
function CutMatAndFiles({ settings: s, set, project, projectId, slots }: { settings: PrintSettings; set: Update; project?: PrintProject; projectId?: string; slots: number[] }) {
  const qc = useQueryClient();
  const g = grid(s);
  const { pageW, pageH, trims } = sheetTrims(s, slots);
  const shifted = cutTrims(trims, s);
  const studio3Issue = studio3Problem(s);
  const square = studio3SquarePage(s);
  const untried = studio3Untried(s);
  const borderIssue = g.problem ? null : cutBorderProblem(pageW, pageH, shifted, s);
  const cutScanBlocked = !g.problem && (slotsUnderMarks(g, s, slots).length > 0 || slotsInAlphaBands(g, s, slots).length > 0);
  const name = project?.name ?? "Proxies";
  const profiles = useQuery({ queryKey: profilesKey, queryFn: ({ signal }) => listProfiles(signal), staleTime: 60_000 });
  const words = profileWords(s, profiles.data?.profiles);
  /** Made with the numbers as they are now; a cut file is noted, so the print log can say when its offset is out of date. */
  const save = async (format: "studio3" | "dxf") => {
    const x = (await numbersNow(qc, s))(s);
    await (format === "studio3" ? saveFile(cutTemplateStudio3File(x, project, slots), studio3FileName(name, x)) : saveFile(cutTemplateDxfFile(x, project, slots), cutFileName(name, x, "dxf")));
    noteCutFile(qc, projectId, x, format);
  };
  const testSheet = async (open: boolean) => {
    const tab = open ? openPendingPdfTab("Building Cut test sheet.pdf…") : null;
    const blob = cutTestPdf((await numbersNow(qc, s))(s), project, slots, words);
    await (open ? openPdf(blob, "Cut test sheet.pdf", tab) : saveFile(blob, "Cut test sheet.pdf"));
  };
  const hasOffset = s.cutShiftX !== 0 || s.cutShiftY !== 0;
  const field = <K extends keyof PrintSettings>(key: K) => (v: PrintSettings[K]) => set((x) => ({ ...x, [key]: v }), key);
  return (
    <div className="pp-scm">
      <Segmented
        label="Cutting mat (.studio3)"
        className="is-list"
        value={s.cutMat}
        options={[
          ["sticky", "Standard 12 × 12 in"] as [CutMat, string],
          ["electrostatic", "Electrostatic 12 × 12 in (Cameo 5)"] as [CutMat, string],
        ]}
        onChange={field("cutMat")}
      />
      <ActionBar>
        <Button
          size="small"
          variant="primary"
          disabled={!!g.problem || !!studio3Issue || !!borderIssue || !trims.length}
          onClick={() => void save("studio3")}
        >
          Studio file (.studio3)
        </Button>
        <Button size="small" disabled={!!g.problem || !trims.length || cutScanBlocked} onClick={() => void testSheet(false)}>
          Cut test sheet (PDF)
        </Button>
        <Button size="small" variant="quiet" disabled={!!g.problem || !trims.length || cutScanBlocked} onClick={() => void testSheet(true)}>
          {canLocalMacPreview() ? "Open in Preview" : "Open"}
        </Button>
        <Button
          size="small"
          variant="outline"
          disabled={!!g.problem || !trims.length}
          onClick={() => void save("dxf")}
        >
          DXF (Studio Free)
        </Button>
      </ActionBar>
      <p className="small dim">
        Printing backs too? The calibration sheet (Backs) has these marks and edge scales on it, front and back, so one sheet checks both.
      </p>
      {studio3Issue ? (
        <p className="small dim">{studio3Issue}</p>
      ) : (
        <p className="small dim">
          Ready for CAMEO 5 with 3 marks and the {s.cutMat === "electrostatic" ? "Electrostatic 12 × 12 in Mat" : "Standard 12 × 12 in mat"} — opens in Silhouette Studio Free
          Edition.
          {square
            ? ` Uses ${square.page} custom page with a ${square.bottomInset} bottom mark inset (Studio 5 locks the Electrostatic Mat to portrait); align your landscape sheet to the top-left of the page outline.`
            : ""}
          {untried ? ` ${untried}` : ""}
        </p>
      )}
      <fieldset className="pp-cut">
        <legend>Cut offset (from Cut Test Sheet)</legend>
        <NumberNote group="cut_offset" settings={s} />
        <div className="pp-pair">
          <Num label="Landed right" value={s.cutShiftX} onChange={field("cutShiftX")} min={-3} max={3} step={0.05} />
          <Num label="Landed down" value={s.cutShiftY} onChange={field("cutShiftY")} min={-3} max={3} step={0.05} />
        </div>
        <p className="small dim">
          {hasOffset
            ? `Cut files move the cut ${[s.cutShiftX && `${Math.abs(s.cutShiftX)} mm ${s.cutShiftX > 0 ? "left" : "right"}`, s.cutShiftY && `${Math.abs(s.cutShiftY)} mm ${s.cutShiftY > 0 ? "up" : "down"}`].filter(Boolean).join(" and ")} to cancel it. Re-testing with an updated cut file? Add any remaining shift to these numbers (don't replace them; R and D are plus, L and U minus), then download the cut file again.`
            : "Read the cut sheet below to work these out, or enter where the Cut Test Sheet cut crossed each scale's red 0 (R and D are plus, L and U minus). Cut files shift back to cancel it."}
        </p>
        {hasOffset && (
          <ActionBar>
            <Button size="small" variant="quiet" onClick={() => set((x) => ({ ...x, cutShiftX: 0, cutShiftY: 0 }), "cutShift")}>
              Reset cut offset
            </Button>
          </ActionBar>
        )}
        {borderIssue && (
          <p className="small pp-layout-warn">
            <StatusPill tone="warn">Check</StatusPill> {borderIssue}
          </p>
        )}
      </fieldset>
      {!g.problem && trims.length > 0 && !cutScanBlocked && <ProfileCutCheck settings={s} slots={slots} onApply={(next) => set((x) => ({ ...x, ...next }), "cutShift")} onApplyBacks={(next) => set((x) => ({ ...x, ...next }))} />}
    </div>
  );
}

/**
 * Which profile this project's settings follow, at the top of the layout (Bryan, 8 Dec 2026: his
 * changes never reached his profile, and "Need to be able to set the default back easily"): the
 * one it matches, or what it was changed from, with the changes saved into that profile or put
 * back to it in one press.
 */
export function ProfileBar({ settings: s, set, onOpenProfiles }: { settings: PrintSettings; set: Update; onOpenProfiles?: () => void }) {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: profilesKey, queryFn: ({ signal }) => listProfiles(signal), staleTime: 60_000 });
  const profiles = q.data?.profiles ?? [];
  const same = matchingProfile(s, profiles);
  // What the settings came from: the profile last used. A project that names none (Yama's own
  // settings, or one made before profiles) is offered the default to go back to, never to overwrite.
  const base = profiles.find((p) => p.id === s.profileId) ?? null;
  const fallback = base ? null : (profiles.find((p) => p.default) ?? null);
  const anySaving = useIsMutating({ mutationKey: PROFILE_SAVE_KEY }) > 0;
  const save = useMutation({
    mutationKey: PROFILE_SAVE_KEY,
    scope: { id: "print-profile-save" },
    // Its layout only: what was measured is its printer's, paper's and cutter's, saved on purpose below.
    mutationFn: (p: Profile) => patchProfile(p.id, layoutOf(s)),
    onSuccess: (saved, p) => {
      keepProfile(qc, saved);
      set((x) => ({ ...x, profileId: p.id }), "profile");
    },
  });
  const putBack = (p: Profile) => set((x) => onProfile(x, p), "profile");
  const kept = base && cleanSettings(base.settings);
  const laidOutAsBase = !!kept && sameLayout(s, kept);
  const paperId = (base ?? same)?.paper_id;
  const gear = useGear(!!paperId);
  if (!q.data) return null;
  return (
    <div className="pp-profile-bar">
      {same || (base && laidOutAsBase) ? (
        <p className="small">
          <StatusPill tone="good">Profile</StatusPill> <b>{(same ?? base)!.name}</b>
          {(same ?? base)!.default ? " (default)" : ""}
        </p>
      ) : base ? (
        <>
          <p className="small">
            <StatusPill tone="warn">Changed</StatusPill> From <b>{base.name}</b>
            {base.default ? " (default)" : ""}
          </p>
          <ActionBar>
            <Button
              size="small"
              variant="primary"
              disabled={anySaving}
              onClick={() => {
                if (qc.isMutating({ mutationKey: PROFILE_SAVE_KEY }) > 0) return;
                save.mutate(base);
              }}
            >
              {save.isPending ? "Updating…" : "Update profile"}
            </Button>
            <Button size="small" disabled={anySaving} onClick={() => putBack(base)}>
              Reset to profile
            </Button>
          </ActionBar>
        </>
      ) : fallback ? (
        <div className="pp-profile-row">
          <span className="small dim">Custom settings</span>
          <Button size="small" variant="quiet" onClick={() => putBack(fallback)}>
            Reset to default
          </Button>
        </div>
      ) : profiles.length ? (
        <div className="pp-profile-row">
          <span className="small dim">Custom settings</span>
          {onOpenProfiles && (
            <Button size="small" variant="quiet" onClick={onOpenProfiles}>
              Profiles
            </Button>
          )}
        </div>
      ) : (
        <div className="pp-profile-row">
          <span className="small dim">No print profile yet</span>
          {onOpenProfiles && (
            <Button size="small" variant="quiet" onClick={onOpenProfiles}>
              Save profile
            </Button>
          )}
        </div>
      )}
      {save.error && <ErrorText error={save.error} small />}
      {paperId && (
        <SizeNote paper={gear.data?.papers.find((x) => x.id === paperId)} settings={s} what="This project">
          Set the Page for the paper you're printing on (Sheet), or use that paper's profile (Profiles).
        </SizeNote>
      )}
      {base && kept && <OwnNumbers settings={s} set={set} profile={base} kept={kept} />}
    </div>
  );
}

/**
 * The numbers a project keeps as its own instead of following its profile: every one made before
 * profiles were followed (28 Dec 2026), and any changed by hand since. Nothing moves until asked.
 */
function OwnNumbers({ settings: s, set, profile, kept }: { settings: PrintSettings; set: Update; profile: Profile; kept: PrintSettings }) {
  const qc = useQueryClient();
  const groups = NUMBER_GROUPS.filter((g) => !s[LIVE_KEYS[g]] && (s.registration !== "none" || (g !== "cut_offset" && g !== "cut_settings")));
  const rows = groups.map((g) => ({ g, now: currentNumbers(g, s, profile, kept) })).filter(({ g, now }) => !sameNumbers(g, s, now.value));
  const follow = () => set((x) => ({ ...x, ...following(true) }), "profile");
  const save = useMutation({
    mutationKey: PROFILE_SAVE_KEY,
    scope: { id: "print-profile-save" },
    // Where it was when it was shown, and only what differs: the rest may have been measured again since.
    mutationFn: (job: { on: Profile; from: PrintSettings; given: Partial<PrintSettings> }) => saveNumbers(qc, job.on, job.from, job.given),
    onSuccess: follow,
    onError: (e) => reloadMoved(qc, e),
  });
  if (!groups.length) return null;
  const words = rows.map(({ g }) => GROUP_WORDS[g].toLowerCase());
  const keep = async () => {
    const shared = rows.some(({ now }) => now.state === "gear" || now.state === "unset");
    const mine = groupNumbers(rows.map((r) => r.g), s);
    const theirs = Object.assign({}, ...rows.map((r) => r.now.value)) as Partial<PrintSettings>;
    const given = Object.fromEntries(Object.entries(mine).filter(([k, v]) => v !== theirs[k as keyof PrintSettings]));
    if (await ask({ title: `Save this project's ${words.join(", ")}?`, body: shared ? "Every profile with the same printer, paper or cutter uses them too, and so does every project that follows one." : `They replace the ones in "${profile.name}".`, confirm: "Save numbers" })) save.mutate({ on: profile, from: s, given });
  };
  return (
    <div className="pp-own-numbers small">
      <p>{rows.length ? "This project has numbers of its own:" : "This project has its own copy of the profile's numbers, so measuring again won't change it."}</p>
      {rows.length > 0 && (
        <ul>
          {rows.map(({ g, now }) => (
            <li key={g}>
              <b>{GROUP_WORDS[g]}</b>: {numberWords(g, s)}. {now.state === "unset" ? "Not measured in the profile yet." : `The profile's now: ${numberWords(g, now.value)}.`}
            </li>
          ))}
        </ul>
      )}
      <ActionBar>
        <Button size="small" disabled={save.isPending} onClick={follow}>
          {rows.length ? "Use the profile's" : "Follow the profile"}
        </Button>
        {rows.length > 0 && (
          <Button size="small" variant="quiet" disabled={save.isPending} onClick={() => void keep()}>
            {save.isPending ? "Saving…" : "Save these to the profile"}
          </Button>
        )}
      </ActionBar>
      {save.error && <ErrorText error={save.error} small />}
    </div>
  );
}

/** Beside a followed number: whose it is, or that nobody has measured it yet. */
function NumberNote({ group, settings: s }: { group: NumberGroup; settings: PrintSettings }) {
  const q = useQuery({ queryKey: profilesKey, queryFn: ({ signal }) => listProfiles(signal), staleTime: 60_000 });
  const p = s[LIVE_KEYS[group]] ? q.data?.profiles.find((x) => x.id === s.profileId) : undefined;
  if (!p) return null;
  const { state } = currentNumbers(group, s, p, cleanSettings(p.settings));
  const calibrate = `/print/calibrate?profile=${encodeURIComponent(p.id)}`;
  const whose = group === "cut_offset" ? p.cutter : group === "cut_settings" ? [p.paper, p.cutter].filter(Boolean).join(" on ") : [p.printer, p.paper].filter(Boolean).join(" with ");
  if (state === "unset")
    return group === "backs" || group === "cut_offset" ? (
      <p className="small">
        <StatusPill tone="warn">Not calibrated</StatusPill> {group === "backs" ? `Nothing measured for ${whose} turned this way yet.` : `Nothing measured for ${whose} on this mat yet.`} <Link to={calibrate}>Calibrate</Link>
      </p>
    ) : null;
  if (state === "ask")
    return (
      <p className="small">
        <StatusPill tone="warn">Check</StatusPill> Your profiles disagree on this for {whose}. <Link to={calibrate}>Choose which is right</Link>
      </p>
    );
  return <p className="small dim">{state === "gear" ? `Measured for ${whose}` : `From "${p.name}"`}: it changes here when you measure again. Typed here, it's this project's own.</p>;
}

/** What the cutting machine's options do, for the ones shown. */
function CuttingHelp({ settings: s }: { settings: PrintSettings }) {
  return (
    <>
      <p>
        <b>Recommended</b>
      </p>
      <ul>
        <li>Cutting by hand: None.</li>
        <li>Cutting on a Silhouette: Silhouette Card Maker with 3 corners, borderless off and the fronts left white around the marks. Choose the mat you load.</li>
      </ul>
      {s.registration === "scm" && (
        <>
          <p>
            {s.scmMarks === 3
              ? "3 corners: works on every Silhouette, a Cameo 5 Alpha too (choose CAMEO 5 in Studio)."
              : "4 corners: Cameo 5 Alpha only (choose CAMEO 5α in Studio). It needs empty bands at the sheet's top and bottom, so fewer layouts fit."}
          </p>
          <p>Leave the fronts white around the marks so the machine can't take a card's black border for a mark. Only what the cut removes is left white.</p>
          <p>
            Silhouette Card Maker's{" "}
            <a href={SCM_BORDERLESS_GUIDE} rel="noreferrer" target="_blank">
              borderless guide
            </a>{" "}
            has more on the 13 mm larger page, and its{" "}
            <a href={SCM_DISCORD} rel="noreferrer" target="_blank">
              Discord
            </a>{" "}
            helps with cutting problems.
          </p>
        </>
      )}
      {s.registration === "silhouette" && (
        <p>
          Custom layout: US Letter and A4 sheets with 10 mm mark inset export directly as ready-to-open .studio3 files (Standard 12 × 12 in or Electrostatic 12 × 12 in Mat) for
          Silhouette Studio Free Edition. Other paper sizes export as R12 DXF (also supported by Studio Free Edition; open As-is in Studio Preferences).
        </p>
      )}
      {s.registration !== "none" && (
        <>
          <p>
            Electrostatic 12 × 12 in Mat: shifts the page height by 3.9 mm and sets the Electrostatic Mat feed command in .studio3 — choose the mat you physically load so cuts stay
            aligned.
          </p>
          <p>
            Cut offset &amp; settings: print the plain-paper Cut Test Sheet, read its edge gauges, cut it, then read its scales in Read the cut test sheet to set Landed right / Landed down first (log a few sheets and use the average). Start from Studio's setting for your paper, run Test Cut on a
            scrap, and raise Force (up to 50 on Cameo 5) or add a pass until it cuts cleanly. The offset is your cutter's, by mat; the settings are the paper's with that cutter. Log each try in the print log.
          </p>
        </>
      )}
    </>
  );
}

export function LayoutPanel({
  settings: s,
  set,
  project,
  projectId,
  initialTab = "sheet",
  tab: tabProp,
  onTabChange,
}: {
  settings: PrintSettings;
  set: Update;
  project?: PrintProject;
  /** The owner's saved project, whose cut files are noted. */
  projectId?: string;
  initialTab?: LayoutTab;
  tab?: LayoutTab;
  onTabChange?: (tab: LayoutTab) => void;
}) {
  const [ownTab, setOwnTab] = useState<LayoutTab>(initialTab);
  const tab = tabProp ?? ownTab;
  const setTab = onTabChange ?? setOwnTab;
  const g = useMemo(() => grid(s), [s]);
  const frontMargins = useMemo(() => sheetMargins(g, s, undefined, "front"), [g, s]);
  const backMargins = useMemo(() => sheetMargins(g, s, undefined, "back"), [g, s]);
  const marginsDiffer =
    !!frontMargins &&
    !!backMargins &&
    (Math.abs(frontMargins.top - backMargins.top) >= 0.5 ||
      Math.abs(frontMargins.bottom - backMargins.bottom) >= 0.5 ||
      Math.abs(frontMargins.left - backMargins.left) >= 0.5 ||
      Math.abs(frontMargins.right - backMargins.right) >= 0.5);
  const isWidePage = g.pageW > g.pageH;
  const backsOppositeEdge =
    !!frontMargins &&
    !!backMargins &&
    !sameEndFirst(s) &&
    ((!isWidePage && frontMargins.bottom - frontMargins.top >= 15 && backMargins.top - backMargins.bottom >= 15) ||
      (isWidePage && Math.abs(frontMargins.left - frontMargins.right) >= 15 && (frontMargins.left - frontMargins.right) * (backMargins.left - backMargins.right) < 0));
  const feedEdges = frontFeedEdges(g, s);
  const trailingShortEdge: "left" | "right" | null = feedEdges.trailing === "bottom" ? null : feedEdges.trailing;
  const trailingMm = frontMargins ? frontMargins[feedEdges.trailing] : null;
  const trailingIn = trailingMm !== null ? (trailingMm / 25.4).toFixed(2) : null;
  const insideTailMm = trailingMm !== null ? Math.round((TRAILING_EDGE_ZONE_MM - trailingMm) * 10) / 10 : null;
  const noteCtx = useMemo(() => (project?.cards.length ? { cards: project.cards } : undefined), [project?.cards]);
  const sheetActions = useMemo(() => {
    if (tab !== "sheet" || !frontMargins) {
      return {
        awayAndDown: null,
        awayOnly: null,
        rightAndDown: null,
        leftAndDown: null,
        topShift: null,
        knownLandscapePreset: null,
        clearLeftPreset: null,
        clearRightPreset: null,
        portraitPreset: null,
      };
    }
    return {
      awayAndDown: trailingShortEdge && feedEdges.known ? trailingEdgeShift(s, { awayFrom: trailingShortEdge, down: true, ...noteCtx }) : null,
      awayOnly: trailingShortEdge && feedEdges.known && feedEdges.leading !== "top" ? leadingEdgeShift(s, feedEdges.leading, noteCtx) : null,
      rightAndDown: trailingShortEdge && !feedEdges.known ? trailingEdgeShift(s, { awayFrom: "left", down: true, ...noteCtx }) : null,
      leftAndDown: trailingShortEdge && !feedEdges.known ? trailingEdgeShift(s, { awayFrom: "right", down: true, ...noteCtx }) : null,
      topShift: !trailingShortEdge ? leadingEdgeShift(s, "top", noteCtx) : null,
      knownLandscapePreset:
        trailingShortEdge && feedEdges.known && frontMargins[trailingShortEdge] < TRAILING_EDGE_ZONE_MM
          ? trailingClearLandscapePreset(s, trailingShortEdge, noteCtx)
          : null,
      clearLeftPreset:
        trailingShortEdge && !feedEdges.known && frontMargins.left < TRAILING_EDGE_ZONE_MM
          ? trailingClearLandscapePreset(s, "left", noteCtx)
          : null,
      clearRightPreset:
        trailingShortEdge && !feedEdges.known && frontMargins.right < TRAILING_EDGE_ZONE_MM
          ? trailingClearLandscapePreset(s, "right", noteCtx)
          : null,
      portraitPreset: isWidePage && Math.max(frontMargins.left, frontMargins.right) < 25 ? leadingEdgePortraitPreset(s, noteCtx) : null,
    };
  }, [tab, s, frontMargins, isWidePage, trailingShortEdge, feedEdges.known, feedEdges.leading, noteCtx]);
  const {
    awayAndDown,
    awayOnly,
    rightAndDown,
    leftAndDown,
    topShift,
    knownLandscapePreset,
    clearLeftPreset,
    clearRightPreset,
    portraitPreset,
  } = sheetActions;
  const sameShift = (cand: PrintSettings | null) => !cand || (cand.offsetX === s.offsetX && cand.offsetY === s.offsetY && cand.registration === s.registration);
  const sameGridAndShift = (cand: PrintSettings | null) => !cand || (cand.columns === g.cols && cand.rows === g.rows && sameShift(cand));
  const scmNote = s.registration === "scm" ? " (switches to custom Silhouette .studio3 / .dxf)" : "";
  const inheritedBackMarginGuides = s.guidesOnBacks && s.marginMarks && s.guides !== "lines";
  const cutSlots = cutSlotsFor(s, project);
  const sheets = project ? Math.max(1, paginate(project.cards, s, g).length) : 1;
  const widestNote = `PAGE ${2 * sheets}: ${feedWords(s)}`;
  const warnings = layoutWarnings(g, s);
  const scm = s.registration === "scm" ? scmFor(s) : null;
  const scmIssue = s.registration === "scm" ? scmProblem(s) : null;
  const customFromScm = scmIssue ? validCustomSilhouetteFromScm(s) : null;
  const feedIssue = feedNoteProblem(g, s, widestNote);
  const field = <K extends keyof PrintSettings>(key: K) => (v: PrintSettings[K]) => set((x) => ({ ...x, [key]: v }), key);
  const skip = new Set(s.skip);
  const banded = slotsInAlphaBands(
    g,
    s,
    Array.from({ length: g.perPage }, (_, i) => i).filter((i) => !skip.has(i)),
  );
  const hasAnyBack = !project || !!project.back || project.cards.some((c) => c.back || c.backName);
  const hasCommonBack = !project || !!project.back;

  return (
    <div className="pp-layout-shell">
      <div className="pp-layout-top">
        <ProfileBar settings={s} set={set} onOpenProfiles={() => setTab("profiles")} />
        <p className="small dim pp-layout-summary">
          {g.problem ? (
            <>
              <StatusPill tone="warn">Check</StatusPill> {g.problem}
            </>
          ) : (
            `${g.cols} × ${g.rows}: ${g.perPage - s.skip.filter((i) => i < g.perPage).length} cards a sheet`
          )}
        </p>
        <Segmented label="Layout section" className="pp-layout-tabs" value={tab} options={LAYOUT_TABS} onChange={setTab} compact />
      </div>

      <div className="pp-panel-body pp-layout">
        {!g.problem && g.backProblem && (
          <p className="small pp-layout-warn">
            <StatusPill tone="warn">Check</StatusPill> {g.backProblem} Fronts alone still print.
          </p>
        )}
        {scmIssue && (
          <p className="small pp-layout-warn">
            <StatusPill tone="warn">Check</StatusPill> Silhouette Card Maker: {scmIssue}{" "}
            {scm && "layout" in scm && (
              <>
                <Button size="small" variant="quiet" onClick={() => set((x) => scmSettings(x), "scm")}>
                  Lay it out again
                </Button>{" "}
                {customFromScm && (
                  <Button
                    size="small"
                    variant="quiet"
                    title="Switch from Alan Cha's centered Silhouette Card Maker template to Yama's custom Silhouette layout (.studio3 / .dxf) so your custom offset or grid cuts accurately"
                    onClick={() => set((x) => validCustomSilhouetteFromScm(x) ?? x, "silhouette")}
                  >
                    Keep layout (custom Silhouette)
                  </Button>
                )}
              </>
            )}
          </p>
        )}
        {warnings.map((w) => (
          <p key={w} className="small pp-layout-warn">
            <StatusPill tone="warn">Check</StatusPill> {w}{" "}
            {banded.length > 0 && w === alphaBandWords(banded) && (
              <Button size="small" variant="quiet" onClick={() => set((x) => ({ ...x, scmMarks: 3 }), "scmMarks")}>
                Use 3 marks
              </Button>
            )}
          </p>
        ))}
        {tab === "sheet" && (
          <>
            <TabHead
              title="Sheet, bleed and guides"
              help={
                <>
                  <p>
                    <b>Recommended</b>
                  </p>
                  <ul>
                    <li>Cutting by hand: Bleed 1 mm, Outer back bleed 2 mm, Corners for cut guides, and Marks in the margin.</li>
                    <li>Cutting on a Silhouette: choose Silhouette Card Maker under Cutter first. It sets the grid, bleed and guides to match its cutting template, and can change how the sheet is turned: check Backs after.</li>
                  </ul>
                  <p>Bleed prints extra image past the cut, so a cut a little off shows no white. Use 0 if you cut on the card's edge.</p>
                  <p>Extra bleed on outer backs hides white slivers along the sheet's edges if the back shifts on its second pass.</p>
                  <p>Page labels print the project name, date, sheet number, side and layout in a clear margin.</p>
                </>
              }
            />
            <Field label="Page">
              <select
                value={s.page}
                onChange={(e) => {
                  const page = e.target.value as PageSize;
                  set((x) => onPage(x, page === "custom" ? { page, pageW: x.pageW, pageH: x.pageH } : { page, pageW: PAGE_SIZES[page].w, pageH: PAGE_SIZES[page].h }));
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
                    const next = card === "custom" ? { ...x, card, cornerRadius: null } : { ...x, card, cardW: CARD_SIZES[card].w, cardH: CARD_SIZES[card].h, cornerRadius: null };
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
              <Num label="Move right" value={s.offsetX} onChange={field("offsetX")} min={-80} max={80} step={0.1} />
              <Num label="Move down" value={s.offsetY} onChange={field("offsetY")} min={-80} max={80} step={0.1} />
            </div>
            {frontMargins && (
              <>
                <p className="small dim">
                  {isWidePage
                    ? `Full-grid margins (front): left ${frontMargins.left} mm, right ${frontMargins.right} mm (top ${frontMargins.top} mm, bottom ${frontMargins.bottom} mm)`
                    : `Full-grid margins (front): top ${frontMargins.top} mm, bottom ${frontMargins.bottom} mm (left ${frontMargins.left} mm, right ${frontMargins.right} mm)`}
                </p>
                {feedEdges.known && trailingMm !== null && trailingIn !== null && insideTailMm !== null ? (
                  <p className="small dim">
                    {insideTailMm <= 0
                      ? `Trailing edge (${feedEdges.trailing}): ${trailingMm} mm (${trailingIn} in) — clears the last 1.5 in (38.1 mm).`
                      : `Trailing edge (${feedEdges.trailing}): ${trailingMm} mm (${trailingIn} in) — ${insideTailMm} mm inside the last 1.5 in.`}
                  </p>
                ) : (
                  isWidePage && (
                    <p className="small dim">
                      {`Short-edge margins: left ${frontMargins.left} mm (${(frontMargins.left / 25.4).toFixed(2)} in), right ${frontMargins.right} mm (${(frontMargins.right / 25.4).toFixed(2)} in) — shift away from whichever short edge exits your printer last.`}
                    </p>
                  )
                )}
                {marginsDiffer && backMargins && (
                  <p className="small dim">
                    {isWidePage
                      ? `Back margins: left ${backMargins.left} mm, right ${backMargins.right} mm (top ${backMargins.top} mm, bottom ${backMargins.bottom} mm)`
                      : `Back margins: top ${backMargins.top} mm, bottom ${backMargins.bottom} mm (left ${backMargins.left} mm, right ${backMargins.right} mm)`}
                    {backsOppositeEdge ? `. Switch flip to ${turnedByHand(s) ? "same end first" : "long edge"} under Backs to keep both sides at the leading edge.` : ""}
                  </p>
                )}
                <ActionBar>
                  {trailingShortEdge ? (
                    <>
                      {feedEdges.known ? (
                        <>
                          <Button
                            size="small"
                            variant="quiet"
                            disabled={sameShift(awayAndDown)}
                            title={`Shift cards away from the trailing edge and down away from the top registration marks toward the mark-free bottom corner${scmNote}`}
                            onClick={() => set((x) => trailingEdgeShift(x, { awayFrom: trailingShortEdge, down: true, ...noteCtx }) ?? x, "trailingShift")}
                          >
                            Shift away from trailing &amp; down
                          </Button>
                          {awayOnly && (!awayAndDown || Math.abs(awayOnly.offsetY - awayAndDown.offsetY) >= 0.2) && (
                            <Button
                              size="small"
                              variant="quiet"
                              disabled={sameShift(awayOnly)}
                              title={`Shift cards horizontally away from the trailing edge${scmNote}`}
                              onClick={() => set((x) => (feedEdges.leading !== "top" ? leadingEdgeShift(x, feedEdges.leading, noteCtx) : null) ?? x, "offsetX")}
                            >
                              Shift away from trailing
                            </Button>
                          )}
                          {knownLandscapePreset && !sameGridAndShift(knownLandscapePreset) && (
                            <Button
                              size="small"
                              variant="quiet"
                              title={`Keep landscape orientation and flip mode while switching to ${knownLandscapePreset.columns} × ${knownLandscapePreset.rows} shifted completely clear of the trailing 1.5 inches and top registration marks${scmNote}`}
                              onClick={() => set((x) => trailingClearLandscapePreset(x, trailingShortEdge, noteCtx) ?? x, "trailingLandscapePreset")}
                            >
                              {`Landscape ${knownLandscapePreset.columns} × ${knownLandscapePreset.rows} clear of trailing 1.5 in`}
                            </Button>
                          )}
                        </>
                      ) : (
                        <>
                          <Button
                            size="small"
                            variant="quiet"
                            disabled={sameShift(rightAndDown)}
                            title={`Shift cards right (away from the left short edge) and down away from the top registration marks${scmNote}`}
                            onClick={() => set((x) => trailingEdgeShift(x, { awayFrom: "left", down: true, ...noteCtx }) ?? x, "trailingShift")}
                          >
                            Shift right &amp; down
                          </Button>
                          <Button
                            size="small"
                            variant="quiet"
                            disabled={sameShift(leftAndDown)}
                            title={`Shift cards left (away from the right short edge) and down away from the top registration marks${scmNote}`}
                            onClick={() => set((x) => trailingEdgeShift(x, { awayFrom: "right", down: true, ...noteCtx }) ?? x, "trailingShift")}
                          >
                            Shift left &amp; down
                          </Button>
                          {clearLeftPreset && !sameGridAndShift(clearLeftPreset) && (
                            <Button
                              size="small"
                              variant="quiet"
                              title={`Switch to Landscape ${clearLeftPreset.columns} × ${clearLeftPreset.rows} shifted right and down so the left short edge clears 1.5 inches${scmNote}`}
                              onClick={() => set((x) => trailingClearLandscapePreset(x, "left", noteCtx) ?? x, "trailingLandscapePreset")}
                            >
                              {`Landscape ${clearLeftPreset.columns} × ${clearLeftPreset.rows} (clear left 1.5 in)`}
                            </Button>
                          )}
                          {clearRightPreset && !sameGridAndShift(clearRightPreset) && (
                            <Button
                              size="small"
                              variant="quiet"
                              title={`Switch to Landscape ${clearRightPreset.columns} × ${clearRightPreset.rows} shifted left and down so the right short edge clears 1.5 inches${scmNote}`}
                              onClick={() => set((x) => trailingClearLandscapePreset(x, "right", noteCtx) ?? x, "trailingLandscapePreset")}
                            >
                              {`Landscape ${clearRightPreset.columns} × ${clearRightPreset.rows} (clear right 1.5 in)`}
                            </Button>
                          )}
                        </>
                      )}
                      {portraitPreset && (
                        <Button
                          size="small"
                          variant="quiet"
                          title={`Switch to Portrait ${portraitPreset.columns} × ${portraitPreset.rows} shifted to the top leading edge so cards stay clear of the trailing end of the sheet${scmNote}`}
                          onClick={() => set((x) => leadingEdgePortraitPreset(x, noteCtx) ?? x, "leadingPreset")}
                        >
                          {`Portrait ${portraitPreset.columns} × ${portraitPreset.rows} at leading edge`}
                        </Button>
                      )}
                    </>
                  ) : (
                    <Button
                      size="small"
                      variant="quiet"
                      disabled={sameShift(topShift)}
                      title={`Shift cards toward the top leading edge, away from the trailing bottom 1.5 inches${scmNote}`}
                      onClick={() => set((x) => leadingEdgeShift(x, "top", noteCtx) ?? x, "offsetY")}
                    >
                      Move to top edge
                    </Button>
                  )}
                  {(s.offsetX !== 0 || s.offsetY !== 0) && (
                    <Button size="small" variant="quiet" onClick={() => set((x) => ({ ...x, offsetX: 0, offsetY: 0 }), "offsetReset")}>
                      Center
                    </Button>
                  )}
                </ActionBar>
              </>
            )}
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

            <hr className="pp-rule" />
            <div className="pp-pair">
              <Num label="Bleed" value={s.bleed} onChange={field("bleed")} min={0} max={5} step={0.125} />
              <Num label="Outer back bleed" value={s.backOuterBleed} onChange={field("backOuterBleed")} min={0} max={5} step={0.5} />
            </div>
            <Segmented label="Missing bleed" className="is-list" value={s.bleedFill} options={marked("bleedFill", [["edge", "Stretch the edge"], ["mirror", "Mirror the edge"], ["black", "Black"]])} onChange={field("bleedFill")} />

            <hr className="pp-rule" />
            {s.registration === "scm" && <p className="small dim">Silhouette Card Maker's fronts print no guides: the machine could take one for a mark. Backs still can.</p>}
            <Segmented label="Cut guides" value={s.guides} options={[["none", "None"], ["corners", "Corners"], ["lines", "Lines across"]]} onChange={field("guides")} />
            {s.guides !== "lines" && (
              <CheckRow
                checked={s.marginMarks}
                onChange={(e) => field("marginMarks")(e.target.checked)}
                hint="Cut-line ticks in the white margin outside the black border."
              >
                Marks in the margin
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
              Guides on backs too
            </CheckRow>
            {s.registration === "scm" ? (
              <p className="small dim">Corners: Silhouette Card Maker cuts them round ({s.card === "japanese" ? 1 : 3} mm).</p>
            ) : (
              <CheckRow checked={s.roundCorners} onChange={(e) => field("roundCorners")(e.target.checked)}>
                Round cut corners{s.registration === "none" ? " (cutting template)" : ""}
              </CheckRow>
            )}
            <CheckRow checked={s.pageLabels} onChange={(e) => field("pageLabels")(e.target.checked)}>
              Label each sheet
            </CheckRow>
          </>
        )}

        {tab === "backs" && (
          <>
            <TabHead
              title="Backs and feed"
              help={
                <>
                  <p>
                    <b>Recommended</b>
                  </p>
                  <ol>
                    <li>
                      Cutting on a Silhouette? Set up Cutter first: choosing Silhouette Card Maker can change how the sheet is turned. Then choose By hand, same end first: both sides
                      are measured from one paper edge, so sheets that feed a little long or short still line up.
                    </li>
                    <li>Save these settings as a print profile that names your printer and paper: they keep the numbers and the sheets you read.</li>
                    <li>
                      Print two or three calibration sheets on the card stock you use, fed as you feed the cards: print the front, turn the sheet as the diagram shows, and drop the
                      arrow end straight into the rear feed first.
                    </li>
                    <li>
                      Hold each sheet to a light from the back, type where each dark line crosses its scale, and press Only add this sheet to the log. Don't change the back settings
                      until every sheet is in: Yama reads each one against the settings as they are now.
                    </li>
                    <li>Press Use the average. Calibrate again after changing the printer, the paper or how you turn the sheet.</li>
                  </ol>
                  <p>
                    If your printer turns your card stock over itself, choose By the printer with the edge set in its own print dialog, and calibrate the same way.
                  </p>
                  <p>
                    One front sheet fed crooked? Open Print → Backs only → One-time back adjustment (crooked front) and drop in a 200 dpi flatbed scan of it. Your saved settings
                    don't change.
                  </p>
                  <p>A landscape layout prints on portrait pages when you turn it by hand, as the paper feeds.</p>
                  <p>
                    Double-faced cards: Two-sided for deck and deck box prints the same two-sided card twice, one to play in the deck and one to keep in the deck box. Choose Two-sided
                    only for a single card, Front in deck + two-sided if the deck's copy should have the regular card back, or Separate faces for two single-sided cards.
                  </p>
                </>
              }
            />
            <Segmented
              label="The sheet is turned over for the backs"
              className="is-list"
              value={s.flip}
              options={marked("flip", [
                ["hand-same", "By hand, same end first"],
                ["hand", "By hand, other end first"],
                ["long", "By the printer, long edge"],
                ["short", "By the printer, short edge"],
              ])}
              onChange={field("flip")}
            />
            <FeedGuide settings={s} noteText={widestNote} />
            <CheckRow checked={s.feedNotes} onChange={(e) => field("feedNotes")(e.target.checked)}>
              Print turn-over directions on both sides
            </CheckRow>
            {feedIssue && (
              <p className="small pp-layout-warn">
                <StatusPill tone="warn">Check</StatusPill> {feedIssue}
              </p>
            )}
            {s.feedNotes && !hasAnyBack && (
              <p className="small dim">No card back chosen yet: pick one at the top of Cards to print backs and show the note on fronts.</p>
            )}
            <hr className="pp-rule" />
            <NumberNote group="backs" settings={s} />
            <div className="pp-pair">
              <Num label="Backs right" value={s.backOffsetX} onChange={field("backOffsetX")} min={-50} max={50} step={0.1} />
              <Num label="Backs down" value={s.backOffsetY} onChange={field("backOffsetY")} min={-50} max={50} step={0.1} />
            </div>
            <Num label="Turn the backs (clockwise)" value={s.backRotate} onChange={field("backRotate")} min={-3} max={3} step={0.05} unit="°" />
            <CheckRow
              checked={inheritedBackMarginGuides || s.backMarginGuides}
              disabled={inheritedBackMarginGuides}
              onChange={(e) => field("backMarginGuides")(e.target.checked)}
              hint={
                inheritedBackMarginGuides
                  ? "Already on from Sheet → Guides on backs too and Marks in the margin."
                  : "Draws cut-line ticks in the white margin outside the black border on every back sheet without changing front guides."
              }
            >
              Print cut guides outside the black border on backs
            </CheckRow>
            <ProfileCalibration settings={s} onToggle={field("calibrationCorrected")} onApply={(next) => set((x) => ({ ...x, ...next }))} />
            <hr className="pp-rule" />
            <Segmented
              label="Double-faced cards"
              className="is-list"
              value={s.dfcBacks}
              options={marked("dfcBacks", [
                ["pair", "Two-sided for deck and deck box (2 cards)"],
                ["behind", "Two-sided only (1 card)"],
                ["both", "Front in deck + two-sided (2 cards)"],
                ["beside", "Separate faces (2 cards)"],
              ])}
              onChange={field("dfcBacks")}
            />
            <p className="small dim">
              {s.dfcBacks === "pair"
                ? "2 cards, both two-sided: 1 goes in the deck, 1 stays in the deck box."
                : s.dfcBacks === "both"
                  ? hasCommonBack
                    ? "2 cards: 1 front copy with the regular card back for your sleeved deck, plus 1 two-sided copy to keep outside the deck in a clear sleeve."
                    : "2 cards: 1 front copy (back blank until you choose a card back) for your sleeved deck, plus 1 two-sided copy to keep outside the deck in a clear sleeve."
                  : s.dfcBacks === "behind"
                    ? "1 two-sided card (back face behind its front). Flip it inside an opaque sleeve when it transforms."
                    : hasCommonBack
                      ? "Each double-faced card splits into two separate front cards (with the regular card back)."
                      : "Each double-faced card splits into two separate front cards (backs stay blank unless you choose a card back)."}
            </p>
            <CheckRow
              checked={s.dfcOwnSheet}
              onChange={(e) => field("dfcOwnSheet")(e.target.checked)}
              hint={
                s.dfcBacks === "both"
                  ? "Keeps front-only deck copies on the regular deck sheets and moves two-sided clear-sleeve copies to their own sheet(s) at the end."
                  : "Starts double-faced cards on a fresh sheet at the end so regular-backed sheets stay separate."
              }
            >
              Put double-faced cards on their own sheets
            </CheckRow>
          </>
        )}

        {tab === "cutter" && (
          <>
            <TabHead title="Cutting machine" help={<CuttingHelp settings={s} />} />
            <Segmented
              label="Registration marks"
              className="is-list"
              value={s.registration}
              options={[
                ["none", "None"],
                ["scm", "Silhouette Card Maker"],
                ["silhouette", "Silhouette, my own layout"],
              ]}
              onChange={(v) => set((x) => (v === "scm" ? scmSettings(x) : { ...x, registration: v, cornerRadius: null }), "registration")}
            />
            {s.registration === "scm" && <ScmPanel settings={s} set={set} slots={cutSlots} />}
            {s.registration === "silhouette" && (
              <div className="pp-scm">
                <div className="pp-pair">
                  <Num label="Marks' inset" value={s.registrationInset} onChange={field("registrationInset")} min={10} max={30} />
                  <Num label="Mark arm length" value={s.registrationLength} onChange={field("registrationLength")} min={5} max={20} />
                </div>
                <CheckRow checked={s.scmClearCorners} onChange={(e) => field("scmClearCorners")(e.target.checked)}>
                  Leave the fronts white around the marks
                </CheckRow>
                <Details label="Printing and cutting steps">
                  <ScmSteps s={s} slots={cutSlots} />
                </Details>
              </div>
            )}
            {s.registration !== "none" && <CutMatAndFiles settings={s} set={set} project={project} projectId={projectId} slots={cutSlots} />}
            {s.registration !== "none" && <CutSettings settings={s} set={set} />}
          </>
        )}

        {tab === "quality" && (
          <>
            <TabHead
              title="Pictures and colour"
              help={
                <>
                  <p>
                    <b>Recommended</b>
                  </p>
                  <ul>
                    <li>The marked choices, for the sharpest print.</li>
                    <li>If the PDF is too big for your phone or printer: 600 dpi and Smaller file. Most home printers print 600 or 800 the same as 1200.</li>
                    <li>Colour at 0 (gamma 1) until a test print comes out dark or dull.</li>
                  </ul>
                  <dl className="pp-upscalers">
                    {UPSCALE_OPTIONS.map(([k, label]) => (
                      <div key={k} className={k === s.upscale ? "is-chosen" : undefined}>
                        <dt>{label}</dt>
                        <dd className="dim">{UPSCALE_HELP[k]}</dd>
                      </div>
                    ))}
                  </dl>
                  <p>
                    {s.pictureQuality === "best"
                      ? "Best quality: pictures Yama changes (upscaled, given bleed) keep every detail; a bigger PDF."
                      : "Smaller file: a much smaller PDF; fine lines may soften a little. For a phone, or a big deck at 1200 dpi."}
                  </p>
                  <p>Colour: for a printer that prints darker or duller than the screen. Gamma above 1 lifts shadows without washing out blacks.</p>
                </>
              }
            />
            <Segmented label="Resolution (dpi)" className="is-grid2" value={s.dpi} options={marked("dpi", DPIS.map((d) => [d, String(d)] as const))} onChange={field("dpi")} />
            <Segmented label="Upscale below target" className="is-grid2" value={s.upscale} options={marked("upscale", UPSCALE_OPTIONS)} onChange={field("upscale")} />
            {project && upscaleSummary(project) && <p className="small dim">{upscaleSummary(project)}</p>}
            <Segmented
              label="PDF size"
              value={s.pictureQuality}
              options={marked("pictureQuality", [
                ["best", "Best quality"],
                ["smaller", "Smaller file"],
              ])}
              onChange={field("pictureQuality")}
            />
            <Segmented label="New cards' source" className="is-list" value={s.prefer} options={marked("prefer", [["mpc", "MPC Autofill first"], ["scryfall", "Scryfall first"]])} onChange={field("prefer")} />
            <Field label="MPC Autofill image ranking">
              <select value={s.imageOrder} onChange={(e) => field("imageOrder")(e.target.value as ImageOrder)}>
                {IMAGE_ORDERS.map((o) => (
                  <option key={o} value={o}>
                    {ORDER_WORDS[o]}
                    {o === RECOMMENDED.imageOrder ? " (recommended)" : ""}
                  </option>
                ))}
              </select>
            </Field>
            <CheckRow checked={s.avoidStamp} onChange={(e) => field("avoidStamp")(e.target.checked)}>
              Prefer pictures without a holo stamp
            </CheckRow>
            <Field label="Holo stamps still on a picture">
              <select value={s.coverStamp === "spot" ? "spot" : s.coverStamp ? "out" : "leave"} onChange={(e) => field("coverStamp")(e.target.value === "spot" ? "spot" : e.target.value === "out")}>
                <option value="leave">Print them</option>
                <option value="out">Paint them out</option>
                <option value="spot">Leave a spot for a sticker</option>
              </select>
            </Field>
            {s.coverStamp === "spot" && (
              <p className="small dim">
                The printed stamp goes and the frame keeps its notch, so a real holo sticker fits there (about 5.4 × 2.7 mm). A stamp Yama can't make out is printed as it is.
                {s.avoidStamp ? " Pictures without a stamp often have no notch either: turn off Prefer pictures without a holo stamp to keep the ones that do." : ""}
              </p>
            )}
            <Field label="Order on the sheets">
              <select value={s.sort} onChange={(e) => field("sort")(e.target.value as PrintSettings["sort"])}>
                <option value="added">As added</option>
                <option value="name">By name</option>
                <option value="type">By type</option>
                <option value="color">By colour</option>
                <option value="mv">By mana value</option>
              </select>
            </Field>

            <hr className="pp-rule" />
            <NumberNote group="colour" settings={s} />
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
            <p className="small dim">Using an ICC ColorSync profile in your printer dialog? Leave brightness, contrast and saturation at 0 and gamma at 1.</p>
          </>
        )}
        {/* Kept mounted like the profiles below: switching tabs mustn't stop a sheet being made or lose what's typed. */}
        <div hidden={tab !== "quality"}>
          <ColourTest settings={s} set={set} project={project} />
        </div>

        {/* Kept mounted when hidden so an unsaved profile draft or in-flight save never resets on tab switch. */}
        <div className="pp-layout" hidden={tab !== "profiles"}>
          <TabHead
            title="Print profiles"
            help={
              <p>
                A profile is a printer, a paper, a cutting machine and a layout. The layout is the profile's own; back alignment, colour, Cut offset and cutter settings belong to the
                gear, so measuring one again changes every project that follows a profile with it.
              </p>
            }
          />
          <Profiles settings={s} set={set} />
        </div>
      </div>
    </div>
  );
}
