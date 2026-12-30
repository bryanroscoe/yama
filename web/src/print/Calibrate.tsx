// `/print/calibrate`: calibrate a printer and its cutter with no project open (Bryan, 28 Dec 2026:
// "I've got to go into a project to do it (which seems kind of odd to me)"). The page works on a
// print profile: its calibration sheet and cut file, the two readings, both logs, and its numbers,
// saved where they belong: the printer and paper's, or the cutter's. The same readers sit in a project's Layout (ProfileReaders.tsx).
import {
  asProfile,
  cleanCalibrationLog,
  cleanCutLog,
  cleanSettings,
  cutBorderProblem,
  cutSlotsFor,
  currentNumbers,
  cutTrims,
  DEFAULT_SETTINGS,
  feedWords,
  grid,
  GROUP_KEYS,
  layoutForPaper,
  layoutOnly,
  layoutWords,
  numberKey,
  numbersOf,
  numberWords,
  paperSize,
  sameNumbers,
  sheetSize,
  sheetTrims,
  sizeWords,
  slotsInAlphaBands,
  slotsUnderMarks,
  turnedByHand,
  type CutMat,
  type PrintSettings,
  type SheetSize,
} from "@yama/core/print";
import { useIsMutating, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router";
import { HelpPopover } from "../components/HelpPopover";
import { ActionBar, Button, ButtonLink, EmptyState, ErrorText, Field, Loading, PageHeader, Segmented, StatusPill } from "../components/ui";
import { type At, gearKey, getGear, listProfiles, patchProfile, profilesKey, putGear, putNumbers, putProfile, type Gear, type Paper, type Profile } from "./api";
import { CalibrationSheet } from "./CalibrationReader";
import { profileWords } from "./ExportDialog";
import { FeedGuide } from "./FeedGuide";
import { picksOf, SizeFields, sizeOf, sizeSent, sizeTyped, type SizeDraft } from "./GearFields";
import { named, placeOf, reloadMoved, saveNumbers, useGear } from "./gearNumbers";
import { NeedsTest, Question, SizeNote, StudioChanges } from "./GearParts";
import { Num, ProfileForm, profileFacts, saveDraft, type Draft } from "./LayoutPanel";
import { PresetFacts } from "./Presets";
import { keepProfile, newProfileId, PROFILE_SAVE_KEY } from "./profileCache";
import { ProfileCalibration, ProfileCutCheck } from "./ProfileReaders";
import "./print.css";

/** What calibrating sets: the backs' move, the cutter's, and the mat that one belongs to. */
type Numbers = Pick<PrintSettings, "backRotate" | "backOffsetX" | "backOffsetY" | "cutShiftX" | "cutShiftY" | "cutMat">;

const cutIn = (n: Partial<Numbers>) => "cutShiftX" in n || "cutShiftY" in n;
/** Numbers on their way to the profile: `read` when a sheet says them, whose reader keeps them and says why if it fails. `other`: the settings it was read with, when their mat or turn isn't the profile's any more. */
type Save = { next: Partial<Numbers>; at: At; read: boolean; other?: PrintSettings };

type Step = "sheet" | "backs" | "cut";

export function Calibrate() {
  const q = useQuery({ queryKey: profilesKey, queryFn: ({ signal }) => listProfiles(signal), staleTime: 60_000 });
  const [search, setSearch] = useSearchParams();
  const profiles = q.data?.profiles ?? [];
  const profile = profiles.find((p) => p.id === search.get("profile")) ?? profiles.find((p) => p.default) ?? profiles[0];
  // Every profile opened this visit, by id: what's typed for one stays with it while another is shown.
  const [opened, setOpened] = useState<string[]>([]);
  if (profile && !opened.includes(profile.id)) setOpened([...opened, profile.id]);
  return (
    <main className="page pp-calibrate">
      <PageHeader
        title="Calibrate"
        actions={
          <HelpPopover label="Calibrate">
            <p>
              One sheet checks your printer and your cutter. Print it on the card stock you use, hold it to a light to see how far the backs are off, then cut it to see where the
              cutter lands.
            </p>
            <p>
              Back alignment belongs to a printer with one paper: calibrate each paper you use, and again after changing how you feed it. Cut offset belongs to the cutter, by mat, so
              every paper has it at once. Equipment lists them all.
            </p>
          </HelpPopover>
        }
      />
      {q.isPending ? (
        <Loading>Loading your print profiles…</Loading>
      ) : !q.data ? (
        <ErrorText error={q.error} retry={() => void q.refetch()} />
      ) : !profile ? (
        <FirstProfile />
      ) : (
        <>
          <Papers profile={profile} profiles={profiles} open={(id) => setSearch({ profile: id }, { replace: true })} />
          {profiles
            .filter((p) => opened.includes(p.id))
            .map((p) => (
              <div key={p.id} hidden={p.id !== profile.id}>
                <Bench profile={p} profiles={profiles} />
              </div>
            ))}
        </>
      )}
    </main>
  );
}

/** Whether a name says these words, whole: "PRO-100" doesn't say "PRO-10". */
const says = (name: string, words: string) =>
  new RegExp(`(?:^|[^\\p{L}\\p{N}])${words.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\p{L}\\p{N}])`, "iu").test(name);

/** A profile by its name, with its printer and paper when the name doesn't already say them, and which of the two it has none of. */
const paperName = (p: Profile) => {
  const [printer, paper] = [p.printer.trim(), p.paper.trim()];
  const unsaid = [printer, paper].filter((x) => x && !says(p.name, x));
  const unset = [!printer && "printer", !paper && "paper"].filter(Boolean);
  return `${p.name}${unsaid.length ? `: ${unsaid.join(", ")}` : ""}${unset.length ? ` (no ${unset.join(" or ")} set)` : ""}`;
};

/** A paper being added: one there already, by id, or a new one by name. `size` is what was chosen for one with none saved, null until then. `copy` is the paper to copy the backs from, "" for none. */
interface Adding {
  id: string;
  pick: string;
  name: string;
  size: SizeDraft | null;
  copy: string;
}
const NEW = "new";

/** What a form for adding a paper comes to, with the papers and the profile it starts from as they are. */
function planPaper(a: Adding, profile: Profile, papers: Paper[], offered: boolean) {
  const typed = !offered || a.pick === NEW;
  const name = typed ? a.name.trim() : "";
  // One typed that's there already is that one.
  const found = typed ? named(papers, name) : papers.find((p) => p.id === a.pick);
  const saved = paperSize(found);
  const from = asProfile(cleanSettings(profile.settings));
  // A new paper starts at the open profile's page; one there without a size stays so until he says.
  // "Not noted" is a choice only for one that's there.
  const size = (found || a.size?.page ? a.size : null) ?? sizeOf(found ? undefined : { page: from.page, page_w: from.page === "custom" ? from.pageW : null, page_h: from.page === "custom" ? from.pageH : null });
  const ok = !!saved || sizeTyped(size);
  const said: SheetSize | null = saved ?? (ok && size.page ? sheetSize(size.page, Number(size.w), Number(size.h)) : null);
  const layout = layoutForPaper(from, said);
  return { typed, name: found?.name ?? name, found, saved, size, ok, said, layout, words: layoutWords(layout.settings) };
}

/** What a paper has for its backs on this profile's printer, turned as this layout is, and the other papers it could copy them from. */
function planBacks(gear: Pick<Gear, "papers" | "setups">, printer: string, layout: PrintSettings, paper: string | undefined, copy: string) {
  const key = numberKey("backs", layout);
  const of = (id: string) => {
    const all = gear.setups.find((x) => x.printer_id === printer && x.paper_id === id)?.backs ?? {};
    return Object.hasOwn(all, key) ? all[key] : undefined;
  };
  const from = printer ? gear.papers.flatMap((p) => (p.id !== paper && of(p.id) ? [{ id: p.id, name: p.name, value: numbersOf("backs", of(p.id)!) }] : [])) : [];
  return { key, there: printer && paper ? of(paper) : undefined, from, copy: from.find((p) => p.id === copy) };
}

/**
 * Which paper this is: choose one, add one, or change what it's called. Each paper lands its backs
 * differently (28 Dec 2026: 1.1 mm between two of Bryan's), so each has a profile of its own, laid
 * out for that paper's own size.
 */
function Papers({ profile, profiles, open }: { profile: Profile; profiles: Profile[]; open: (id: string) => void }) {
  const qc = useQueryClient();
  const gear = useGear();
  // One id per form: sent again after a lost answer, it's the same profile.
  const [adding, setAdding] = useState<Adding | null>(null);
  const [editing, setEditing] = useState<Draft | null>(null);
  const addButton = useRef<HTMLButtonElement>(null);
  const editButton = useRef<HTMLButtonElement>(null);
  const back = useRef<typeof addButton | null>(null);
  // The form closed under the keyboard: back to the button that opened it.
  useEffect(() => {
    if (adding || editing || !back.current) return;
    back.current.current?.focus();
    back.current = null;
  }, [adding, editing]);
  // Any profile being saved, here or in the numbers below: a paper is copied once it has landed.
  const saving = useIsMutating({ mutationKey: PROFILE_SAVE_KEY }) > 0;
  const save = useMutation({
    mutationKey: PROFILE_SAVE_KEY,
    scope: { id: "print-profile-save" },
    mutationFn: (send: () => Promise<Profile>) => send(),
    onSuccess: (saved) => keepProfile(qc, saved),
    // It may have been saved and only the answer lost: the lists say.
    onError: () => {
      void qc.invalidateQueries({ queryKey: profilesKey });
      void qc.invalidateQueries({ queryKey: gearKey });
    },
  });
  // Given to mutate, not the mutation: it mustn't run once this page has been left.
  const done = {
    onSuccess: (saved: Profile) => {
      setAdding(null);
      setEditing(null);
      open(saved.id);
    },
  };
  const close = () => (save.reset(), setAdding(null), setEditing(null));
  if (editing)
    return (
      <div className="pp-cal-profile">
        <ProfileForm
          title="Edit profile"
          draft={editing}
          saving={saving}
          error={save.error}
          onChange={setEditing}
          onSave={() => save.mutate(() => saveDraft(qc, editing), done)}
          onCancel={close}
        />
      </div>
    );
  if (adding) {
    const papers = gear.data?.papers ?? [];
    const here = (p: Profile) => p.id !== adding.id && (p.printer_id ?? "") === (profile.printer_id ?? "");
    const offers = papers.filter((x) => !profiles.some((p) => here(p) && p.paper_id === x.id));
    const plan = planPaper(adding, profile, papers, offers.length > 0);
    const { typed, found, saved, layout } = plan;
    const backs = gear.data && planBacks(gear.data, profile.printer_id ?? "", layout.settings, found?.id, adding.copy);
    const same = found && profiles.find((p) => here(p) && p.paper_id === found.id);
    const change = (next: Partial<Adding>) => setAdding({ ...adding, ...next });
    const add = async () => {
      // The one it starts from, and the papers, as the server has them now.
      const [list, now] = await Promise.all([listProfiles(), getGear()]);
      const base = list.profiles.find((p) => p.id === profile.id);
      if (!base) throw new Error("That profile was deleted.");
      const latest = planPaper(adding, base, now.papers, !typed);
      if (!typed && !latest.found) throw new Error("That paper was deleted.");
      // It's made as this form said it would be, or not at all.
      if (latest.layout.problem || latest.words !== plan.words) throw new Error("This paper or profile was just changed somewhere else. Look at the layout here again, then press Add paper.");
      // An earlier try may have landed, all of it or only the paper, before another was named here:
      // that one stays as it is, and this is a new one from now on.
      const made = list.profiles.find((p) => p.id === adding.id);
      const taken = made ? made.paper_id !== latest.found?.id : !latest.found && now.papers.some((p) => p.id === adding.id);
      const own = taken ? newProfileId() : adding.id;
      if (taken) setAdding((a) => a && { ...a, id: own });
      let all: Gear = now;
      let id = latest.found?.id;
      if (!id) {
        id = own;
        all = await putGear(id, { kind: "paper", name: latest.name, ...sizeSent(latest.size) });
      } else if (!latest.saved && latest.said) all = await putGear(id, sizeSent(latest.size));
      // Copied only when asked, and never over what this paper has. Before the profile, so it opens with them.
      const to = planBacks(all, base.printer_id ?? "", latest.layout.settings, id, adding.copy);
      const asked = adding.copy && adding.copy === backs?.copy?.id;
      if (asked && !to.there && !to.copy) throw new Error("The paper to copy the backs from was just changed somewhere else. Choose again, then press Add paper.");
      if (asked && to.copy && !to.there) all = await putNumbers({ what: "backs", printer_id: base.printer_id ?? "", paper_id: id, cutter_id: "", key: to.key, value: to.copy.value, if_unset: true });
      // The server says whose they are: ones measured on this paper meanwhile stay.
      const { there } = planBacks(all, base.printer_id ?? "", latest.layout.settings, id, "");
      const copied = asked && to.copy && there && sameNumbers("backs", there, to.copy.value);
      const notes = copied ? `Backs copied from ${to.copy!.name}, not measured on this paper.` : "";
      qc.setQueryData(gearKey, all);
      const name = [base.printer.trim(), latest.name].filter(Boolean).join(", ");
      const { printer, cutter } = picksOf(base);
      // What was measured on the other paper stays with it.
      return putProfile(own, { name: [...name].slice(0, 80).join(""), printer_id: printer.id, paper_id: id, cutter_id: cutter.id, notes, default: false, settings: layoutOnly(latest.layout.settings) });
    };
    const ready = !!plan.name && plan.ok && !layout.problem;
    return (
      <form
        className="pp-profile-form pp-cal-profile"
        aria-label="Add a paper"
        onSubmit={(e) => {
          e.preventDefault();
          if (ready && !saving) save.mutate(add, done);
        }}
      >
        {!gear.data ? (
          gear.error ? (
            <ErrorText error={gear.error} retry={() => void gear.refetch()} small />
          ) : (
            <Loading>Loading your papers…</Loading>
          )
        ) : (
          <>
            {offers.length > 0 && (
              <Field label="Paper or card stock">
                <select autoFocus value={adding.pick} disabled={save.isPending} onChange={(e) => change({ pick: e.target.value, size: null })}>
                  <option value="">Choose a paper</option>
                  {offers.map((p) => {
                    const size = paperSize(p);
                    return (
                      <option key={p.id} value={p.id}>
                        {p.name}
                        {size ? ` (${sizeWords(size)})` : ""}
                      </option>
                    );
                  })}
                  <option value={NEW}>A new paper…</option>
                </select>
              </Field>
            )}
            {typed && (
              <Field label={offers.length > 0 ? "New paper's name" : "Paper or card stock"}>
                <input autoFocus value={adding.name} maxLength={120} disabled={save.isPending} onChange={(e) => change({ pick: NEW, name: e.target.value })} />
              </Field>
            )}
            {found && typed && <p className="small">{same ? `You already have this paper: "${same.name}".` : `You already have this paper${saved ? `, saved as ${sizeWords(saved)}` : ""}.`}</p>}
            {(typed || found) && !saved && <SizeFields label="Paper size" none={found ? "Not noted" : undefined} size={plan.size} disabled={save.isPending} onChange={(size) => change({ size })} />}
            {(typed || found) && plan.ok && (
              <div className="small" aria-live="polite">
                {layout.problem ? (
                  <p>
                    <StatusPill tone="warn">No layout</StatusPill> "{profile.name}" is laid out for {sizeWords(cleanSettings(profile.settings))}, and its layout can't be made for {sizeWords(plan.said!)}: {layout.problem} Lay out a project for this paper, then save
                    it as a profile in its Layout, Profiles.
                  </p>
                ) : (
                  <p>
                    <b>Layout:</b> {plan.words}.{" "}
                    {layout.changed
                      ? `"${profile.name}" is ${sizeWords(cleanSettings(profile.settings))}, so this one is laid out again for ${sizeWords(plan.said!)}.`
                      : plan.said
                        ? `The same as "${profile.name}".`
                        : `The same as "${profile.name}", since this paper has no size saved. If it's another size, choose it above.`}
                    {layout.dropped.map((x) => ` ${x}`)}
                  </p>
                )}
              </div>
            )}
            {(typed || found) && backs?.there && (
              <p className="small">
                <b>Backs:</b> {numberWords("backs", backs.there)}, already saved for this paper on this printer.
              </p>
            )}
            {(typed || found) && backs && !backs.there && backs.from.length > 0 && (
              <Field label="Back alignment">
                <select value={backs.copy?.id ?? ""} disabled={save.isPending} onChange={(e) => change({ copy: e.target.value })}>
                  <option value="">Start unmeasured</option>
                  {backs.from.map((p) => (
                    <option key={p.id} value={p.id}>
                      Copy {p.name}: {numberWords("backs", p.value)}
                    </option>
                  ))}
                </select>
              </Field>
            )}
            {backs?.copy && !backs.there && <p className="small">Starts at {numberWords("backs", backs.copy.value)}, the same as {backs.copy.name}. Print a calibration sheet on this paper to check it.</p>}
          </>
        )}
        <p className="small dim">
          Same printer{profile.cutter ? " and cutter" : ""} as "{profile.name}".{" "}
          {profile.cutter_id ? "The cutter's offset comes with it. " : ""}
          {!backs?.there && !backs?.copy && "Its backs start unmeasured, since every paper lands differently."}
        </p>
        <ActionBar>
          <Button type="submit" size="small" variant="primary" disabled={!ready || saving}>
            {save.isPending ? "Adding…" : "Add paper"}
          </Button>
          <Button size="small" variant="quiet" disabled={save.isPending} onClick={close}>
            Cancel
          </Button>
        </ActionBar>
        {save.error && <ErrorText error={save.error} small />}
      </form>
    );
  }
  return (
    <div className="pp-cal-profile">
      <Field label="Printer and paper">
        <select value={profile.id} onChange={(e) => open(e.target.value)}>
          {profiles.map((p) => (
            <option key={p.id} value={p.id}>
              {paperName(p)}
              {p.default ? " (default)" : ""}
            </option>
          ))}
        </select>
      </Field>
      <ActionBar>
        <Button
          ref={addButton}
          size="small"
          onClick={() => {
            back.current = addButton;
            setAdding({ id: newProfileId(), pick: "", name: "", size: null, copy: "" });
          }}
        >
          Add a paper
        </Button>
        <Button
          ref={editButton}
          size="small"
          variant="quiet"
          onClick={() => {
            back.current = editButton;
            const { id, name, notes, settings } = profile;
            setEditing({ nonce: Date.now(), id, name, gear: picksOf(profile), notes, default: profile.default, settings, was: profile });
          }}
        >
          Edit details
        </Button>
        <ButtonLink size="small" variant="quiet" to="/print/gear">
          Equipment
        </ButtonLink>
      </ActionBar>
    </div>
  );
}

/** Nothing to calibrate yet: a profile with Yama's own settings, to change later in a project. */
function FirstProfile() {
  const qc = useQueryClient();
  // One id per page: pressed again after a lost answer, it's the same profile.
  const [id] = useState(newProfileId);
  const make = useMutation({
    mutationKey: PROFILE_SAVE_KEY,
    scope: { id: "print-profile-save" },
    mutationFn: () => putProfile(id, { name: "My printer", printer: "", paper: "", notes: "", default: true, settings: DEFAULT_SETTINGS }),
    onSuccess: (p) => keepProfile(qc, p),
  });
  return (
    <>
      <EmptyState
        variant="panel"
        title="No print profile yet"
        action={
          <Button variant="primary" disabled={make.isPending} onClick={() => make.mutate()}>
            {make.isPending ? "Making it…" : "Make a profile"}
          </Button>
        }
      >
        A profile keeps the numbers for one printer and paper. This one starts with Yama's settings; you can also save one from a project's Layout.
      </EmptyState>
      {make.error && <ErrorText error={make.error} />}
    </>
  );
}

/** Whose the numbers under it are. */
function Whose({ what, of, unset }: { what: string; of: string; unset: string | false }) {
  return (
    <div>
      <h3>{what}</h3>
      {of && <p className="small dim">{of}</p>}
      {unset && (
        <p className="small">
          <StatusPill tone="warn">{unset}</StatusPill>
        </p>
      )}
    </div>
  );
}

function Bench({ profile, profiles }: { profile: Profile; profiles: Profile[] }) {
  const qc = useQueryClient();
  const gear = useGear();
  const cutter = gear.data?.cutters.find((c) => c.id === profile.cutter_id);
  const questions = gear.data?.questions.filter((x) => x.choices.some((c) => c.profiles.some((p) => p.id === profile.id))) ?? [];
  const [step, setStep] = useState<Step>("sheet");
  // Whether the sheet's backs print with the numbers below, or raw: this visit's, never the profile's.
  const [corrected, setCorrected] = useState(true);
  const [draft, setDraft] = useState<Partial<Numbers>>({});
  // Where the profile was when a number was first typed: it can change on another device before Save.
  const [typedAt, setTypedAt] = useState<At>({});
  const save = useMutation({
    mutationKey: PROFILE_SAVE_KEY,
    scope: { id: "print-profile-save" },
    // Only these numbers change, on the server's copy: Claude or another device may have changed the rest.
    mutationFn: async ({ next, at, other }: Save) => (other ? saveNumbers(qc, profile, other, next) : keepProfile(qc, await patchProfile(profile.id, next, at))),
    // Not saved: what was typed stays in the form, on the mat it's for, to look at and press Save again.
    onError: (e, { next, at, read }) => {
      if (!read) {
        setDraft((d) => ({ ...(cutIn(next) && at.cut_offset && { cutMat: at.cut_offset.key as CutMat }), ...next, ...d }));
        setTypedAt({});
      }
      return reloadMoved(qc, e);
    },
  });
  // A calibration sheet read after cutting sets the cutter and the backs in one press: one save.
  const queued = useRef<(Save & { done: Promise<unknown> }) | null>(null);
  const send = (next: Partial<Numbers>, at: At, read: boolean, other?: PrintSettings): Promise<unknown> => {
    if (queued.current) {
      Object.assign(queued.current.next, next);
      Object.assign(queued.current.at, at);
      return queued.current.done;
    }
    const all: Save = { next: { ...next }, at: { ...at }, read, other };
    const done = Promise.resolve().then(() => {
      queued.current = null;
      // The mat goes with the numbers typed for it.
      setDraft((d) => Object.fromEntries(Object.entries(d).filter(([k]) => !(k in all.next) && !(k === "cutMat" && cutIn(d) && cutIn(all.next)))));
      return save.mutateAsync(all);
    });
    queued.current = { ...all, done };
    return done;
  };

  const kept = cleanSettings(profile.settings);
  /** A sheet's numbers, for the profile as it's shown; one read before its mat or turn changed is still that mat's or turn's. */
  const use = (next: Partial<Numbers>, _paper?: string, from?: PrintSettings) => send(next, placeOf(profile, next), true, from);

  // A number on its way shows at once; no sheet is made from it until it's saved, since a failed
  // save puts the old one back and the sheet would then be read from numbers it wasn't printed with.
  const s: PrintSettings = { ...kept, ...(save.isPending && !save.variables.other ? save.variables.next : {}), profileId: profile.id, calibrationCorrected: corrected };
  // Another mat shows that mat's own offset: the cutter lands differently on each.
  const mat = draft.cutMat ?? s.cutMat;
  const cut = currentNumbers("cut_offset", { ...s, cutMat: mat }, profile, kept);
  const at: PrintSettings = mat === s.cutMat ? s : { ...s, ...cut.value, cutMat: mat };
  const backs = currentNumbers("backs", s, profile, kept);
  const shown = { ...at, ...draft };
  // Only what was typed is sent, a 0 too: the server lays it over that mat's own numbers, or 0 for one nobody measured.
  const changed: Partial<Numbers> = {
    ...(mat !== s.cutMat && { cutMat: mat }),
    ...Object.fromEntries(([["backs", backs.state], ["cut_offset", cut.state]] as const).flatMap(([g, state]) => GROUP_KEYS[g].filter((k) => k in draft && (state === "unset" || shown[k] !== at[k])).map((k) => [k, shown[k]]))),
  };
  const dirty = Object.keys(changed).length > 0;
  const edit = <K extends keyof Numbers>(key: K) => (v: Numbers[K]) => {
    if (save.isSuccess) save.reset();
    const place = placeOf(profile, { [key]: v });
    setTypedAt((at) => ({ ...at, ...(GROUP_KEYS[key.startsWith("back") ? "backs" : "cut_offset"].some((k) => k in draft) ? {} : place) }));
    // An offset stays with the mat it was typed for, and another mat starts from its own.
    setDraft(({ cutShiftX, cutShiftY, ...d }) => ({ ...d, ...(key !== "cutMat" && { ...(cutShiftX !== undefined && { cutShiftX }), ...(cutShiftY !== undefined && { cutShiftY }), ...(key.startsWith("cut") && { cutMat: mat }) }), [key]: v }));
  };

  const g = grid(s);
  // Numbers can move the backs off the page: the form stays, to change them back.
  const problem = g.problem || g.backProblem;
  const marks = s.registration !== "none";
  const slots = cutSlotsFor(s);
  const { pageW, pageH, trims } = sheetTrims(s, slots);
  const cutIssue = g.problem
    ? g.problem
    : !marks
    ? "This profile prints no Silhouette marks, so there's no cut to read. Choose a cutting machine in a project's Layout, Cutter, and update the profile from it."
    : slotsUnderMarks(g, s, slots).length || slotsInAlphaBands(g, s, slots).length
      ? "This profile's cards sit under the Silhouette marks, so the sheet can't be cut. Move them in a project's Layout and update the profile from it."
      : cutBorderProblem(pageW, pageH, cutTrims(trims, s), s);

  const byHand = turnedByHand(s);
  const unread = [
    !cleanCalibrationLog(profile.calibration_log).length && "backs",
    marks && !cleanCutLog(profile.cut_log).length && "cut",
  ].filter(Boolean);
  return (
    <div className="pp-cal-page">
      <div className="pp-cal-steps">
        {problem && (
          <p className="pp-layout-warn">
            <StatusPill tone="warn">Check</StatusPill> {problem} Change the numbers saved here, or fix the layout in a project and update the profile from it.
          </p>
        )}
        <SizeNote paper={gear.data?.papers.find((p) => p.id === profile.paper_id)} settings={kept} what="This profile">
          Its calibration sheet and cut file would be for the wrong page. Set the Page in a project's Layout and update the profile from it, or correct the paper's size in{" "}
          <Link to="/print/gear">Equipment</Link>.
        </SizeNote>
        {gear.data && questions.map((x) => <Question key={`${x.what} ${x.key}`} question={x} gear={gear.data} />)}
        <Segmented
          label="Step"
          value={step}
          options={[
            ["sheet", "1. Print"],
            ["backs", "2. Backs"],
            ["cut", "3. Cut"],
          ]}
          onChange={setStep}
        />
        {/* All three stay mounted: looking back at a step mustn't lose what's typed in another. */}
        <section className="pp-cal-step" hidden={step !== "sheet"} aria-label="Print the calibration sheet">
          <dl className="pp-profile-facts small">
            {profileFacts(profile).map(([label, value]) => (
              <div key={label}>
                <dt>{label}</dt>
                <dd className={value ? undefined : "dim"}>{value ?? "Not set"}</dd>
              </div>
            ))}
          </dl>
          <div className="pp-gauges">
            <CalibrationSheet settings={s} onToggle={setCorrected} profile={profileWords(s, profiles)} primary busy={save.isPending} />
          </div>
          {profile.preset ? (
            <section className="pp-preset" aria-label="In your print dialog">
              <h3>In your print dialog</h3>
              <p className="small">
                Choose <b>paper size {sizeWords(s)}</b> as well: a saved preset can leave it on another size.
              </p>
              <PresetFacts preset={profile.preset} />
            </section>
          ) : (
            profile.printer_id &&
            profile.paper_id && (
              <p className="small dim">
                Note what you choose in your print dialog for this paper in <Link to="/print/gear">Equipment</Link>, and it shows here.
              </p>
            )
          )}
          {byHand ? (
            <ol className="pp-tips">
              <li>Print page 1 on paper size {sizeWords(s)} at 100%, with the printer's two-sided printing off, on the card stock you use.</li>
              <li>Turn the sheet over as shown here and put it back in.</li>
              <li>Print page 2.</li>
            </ol>
          ) : (
            <ol className="pp-tips">
              <li>
                Print both pages on paper size {sizeWords(s)} at 100%, two-sided on the {s.flip} edge, on the card stock you use.
              </li>
            </ol>
          )}
          <FeedGuide settings={s} noteText={`PAGE 2: ${feedWords(s)}`} />
          {byHand && <p className="small dim">Your cards print the same way, one sheet at a time: page 1, turn it, page 2, then page 3, turn it, page 4.</p>}
        </section>
        <section className="pp-cal-step" hidden={step !== "backs"} aria-label="Read the backs against a light">
          <p>Hold the sheet to a window or a bright lamp, with the back's writing upright and facing you.</p>
          <ProfileCalibration settings={s} onToggle={setCorrected} onApply={use} ownPage />
        </section>
        <section className="pp-cal-step" hidden={step !== "cut"} aria-label="Read where the cut landed">
          {cutIssue ? (
            <p className="pp-layout-warn">
              <StatusPill tone="warn">Check</StatusPill> {cutIssue}
            </p>
          ) : (
            <>
              {cutter && <NeedsTest cutter={cutter} />}
              <ProfileCutCheck settings={s} slots={slots} onApply={use} onApplyBacks={use} ownPage />
              {cutter && (
                <section className="pp-cal-studio" aria-label="Studio calibration">
                  <h3>Studio calibration</h3>
                  <p className="small dim">Changed {cutter.name}'s own Print &amp; Cut calibration in Silhouette Studio? Say when: cuts from before it leave the average.</p>
                  <StudioChanges cutter={cutter} />
                </section>
              )}
            </>
          )}
        </section>
      </div>
      <form
        className="pp-cal-numbers"
        aria-label={`Numbers saved in ${profile.name}`}
        onSubmit={(e) => {
          e.preventDefault();
          if (!dirty || save.isPending) return;
          const now = placeOf(profile, changed);
          const at = Object.fromEntries(Object.entries(now).map(([g, place]) => [g, typedAt[g as keyof At] ?? place]));
          void send(changed, at, false).catch(() => undefined); // the error shows below
        }}
      >
        <h2>Saved numbers</h2>
        {unread.length > 0 && <p className="small dim">No sheet logged yet for the {unread.join(" or the ")}. Print one on this paper to check these numbers.</p>}
        <Whose what="Back alignment" of={profile.printer_id && profile.paper_id ? `${profile.printer} with ${profile.paper}` : ""} unset={backs.state === "unset" && "Not calibrated for this paper yet"} />
        <Num label="Turn the backs (clockwise)" value={shown.backRotate} onChange={edit("backRotate")} min={-3} max={3} step={0.05} unit="°" />
        <div className="pp-pair">
          <Num label="Backs right" value={shown.backOffsetX} onChange={edit("backOffsetX")} min={-50} max={50} step={0.1} />
          <Num label="Backs down" value={shown.backOffsetY} onChange={edit("backOffsetY")} min={-50} max={50} step={0.1} />
        </div>
        {marks && (
          <>
            <Whose what="Cut offset" of={profile.cutter ?? ""} unset={cut.state === "unset" && "Not tested on this mat yet"} />
            <Field label="Cutting mat">
              <select value={shown.cutMat} onChange={(e) => edit("cutMat")(e.target.value as CutMat)}>
                <option value="sticky">Standard</option>
                <option value="electrostatic">Electrostatic (Cameo 5)</option>
              </select>
            </Field>
            <div className="pp-pair">
              <Num label="Landed right" value={shown.cutShiftX} onChange={edit("cutShiftX")} min={-3} max={3} step={0.05} />
              <Num label="Landed down" value={shown.cutShiftY} onChange={edit("cutShiftY")} min={-3} max={3} step={0.05} />
            </div>
          </>
        )}
        <ActionBar>
          <Button type="submit" size="small" variant={dirty ? "primary" : undefined} disabled={!dirty || save.isPending}>
            {save.isPending ? "Saving…" : "Save"}
          </Button>
          {dirty && !save.isPending && (
            <Button size="small" variant="quiet" onClick={() => setDraft({})}>
              Undo changes
            </Button>
          )}
        </ActionBar>
        <p className="small" aria-live="polite">
          {dirty && !save.isPending ? "Not saved yet: the sheet and cut file use the saved numbers." : save.isSuccess ? `Saved in "${profile.name}".` : ""}
        </p>
        {save.error && !save.variables?.read && <ErrorText error={save.error} small />}
        <p className="small dim">Projects that follow a profile with these use them in their next PDF or cut file. One with numbers of its own says so in its Layout.</p>
      </form>
    </div>
  );
}
