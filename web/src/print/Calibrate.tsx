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
  layoutOnly,
  numbersOf,
  sheetTrims,
  slotsInAlphaBands,
  slotsUnderMarks,
  turnedByHand,
  type CutMat,
  type PrintSettings,
} from "@yama/core/print";
import { useIsMutating, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router";
import { HelpPopover } from "../components/HelpPopover";
import { ActionBar, Button, ButtonLink, EmptyState, ErrorText, Field, Loading, PageHeader, Segmented, StatusPill } from "../components/ui";
import { type At, listProfiles, patchProfile, profilesKey, putProfile, type Profile } from "./api";
import { CalibrationSheet } from "./CalibrationReader";
import { profileWords } from "./ExportDialog";
import { FeedGuide } from "./FeedGuide";
import { picksOf } from "./GearFields";
import { placeOf, reloadMoved, saveNumbers, settlePicks, useGear } from "./gearNumbers";
import { NeedsTest, Question, StudioChanges } from "./GearParts";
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

/** A profile by its name, and its paper when the name doesn't already say it. */
const paperName = (p: Profile) => {
  const paper = p.paper.trim();
  return paper && !p.name.toLowerCase().includes(paper.toLowerCase()) ? `${p.name}: ${paper}` : p.name;
};

/**
 * Which paper this is: choose one, add one, or change what it's called. Each paper lands its backs
 * differently (28 Dec 2026: 1.1 mm between two of Bryan's), so each has a profile of its own.
 */
function Papers({ profile, profiles, open }: { profile: Profile; profiles: Profile[]; open: (id: string) => void }) {
  const qc = useQueryClient();
  // One id per form: sent again after a lost answer, it's the same profile.
  const [adding, setAdding] = useState<{ id: string; paper: string } | null>(null);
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
    // It may have been saved and only the answer lost: the list says.
    onError: () => void qc.invalidateQueries({ queryKey: profilesKey }),
  });
  // Given to mutate, not the mutation: it mustn't run once this page has been left.
  const done = {
    onSuccess: (saved: Profile) => {
      setAdding(null);
      setEditing(null);
      open(saved.id);
    },
  };
  const paper = adding?.paper.trim() ?? "";
  const same = paper && profiles.find((p) => p.id !== adding?.id && p.printer.trim() === profile.printer.trim() && p.paper.trim().toLowerCase() === paper.toLowerCase());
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
  if (adding)
    return (
      <form
        className="pp-profile-form pp-cal-profile"
        aria-label="Add a paper"
        onSubmit={(e) => {
          e.preventDefault();
          if (!paper || saving) return;
          save.mutate(async () => {
            // The one it starts from as the server has it now.
            const now = (await listProfiles()).profiles.find((p) => p.id === profile.id);
            if (!now) throw new Error("That profile was deleted.");
            const name = [now.printer.trim(), paper].filter(Boolean).join(", ");
            const ids = await settlePicks(qc, { ...picksOf(now), paper: { id: adding.id, add: paper } });
            // The same layout. What was measured on the other paper stays with it.
            return putProfile(adding.id, { name: [...name].slice(0, 80).join(""), ...ids, notes: "", default: false, settings: layoutOnly(asProfile(cleanSettings(now.settings))) });
          }, done);
        }}
      >
        <Field label="Paper or card stock">
          <input autoFocus value={adding.paper} maxLength={120} disabled={save.isPending} onChange={(e) => setAdding({ ...adding, paper: e.target.value })} />
        </Field>
        <p className="small dim">
          Same printer{profile.cutter ? ", cutter" : ""} and layout as "{profile.name}".{" "}
          {profile.cutter_id ? "The cutter's offset comes with it; " : ""}
          {profile.cutter_id ? "its backs" : "Its backs"} and colour start unmeasured, since every paper lands differently.
        </p>
        {same && <p className="small">You already have this paper: "{same.name}".</p>}
        <ActionBar>
          <Button type="submit" size="small" variant="primary" disabled={!paper || saving}>
            {save.isPending ? "Adding…" : "Add paper"}
          </Button>
          <Button size="small" variant="quiet" disabled={save.isPending} onClick={close}>
            Cancel
          </Button>
        </ActionBar>
        {save.error && <ErrorText error={save.error} small />}
      </form>
    );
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
            setAdding({ id: newProfileId(), paper: "" });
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
              <li>Print page 1 at 100%, with the printer's two-sided printing off, on the card stock you use.</li>
              <li>Turn the sheet over as shown here and put it back in.</li>
              <li>Print page 2.</li>
            </ol>
          ) : (
            <ol className="pp-tips">
              <li>
                Print both pages at 100%, two-sided on the {s.flip} edge, on the card stock you use.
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
