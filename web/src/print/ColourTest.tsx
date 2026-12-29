// The colour test sheet (core colourTest.ts): one of the project's cards at eight colour settings,
// printed once on each foil or other paper, then the best one by eye used on this project or kept
// in that paper's print profile. Nothing is applied until it's asked for.
import { asProfile, COLOUR_TRIES, colourWords, grid, layoutOnly, withColour, type PrintProject, type PrintSettings } from "@yama/core/print";
import { useIsMutating, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { ActionBar, Button, Details, ErrorText, Field } from "../components/ui";
import { canLocalMacPreview, openPdf, openPendingPdfTab, saveFile } from "../download";
import { type At, listProfiles, patchProfile, profilesKey, putProfile } from "./api";
import { profileWords } from "./ExportDialog";
import { picksOf } from "./GearFields";
import { placeOf, reloadMoved, settlePicks } from "./gearNumbers";
import { keepProfile, newProfileId, PROFILE_SAVE_KEY } from "./profileCache";
import { colourTestPdf, colourTestSettings } from "./render";

const FILE = "Colour test sheet.pdf";

export function ColourTest({ settings: s, set, project }: { settings: PrintSettings; set: (f: (s: PrintSettings) => PrintSettings, group?: string) => void; project?: PrintProject }) {
  const qc = useQueryClient();
  const profiles = useQuery({ queryKey: profilesKey, queryFn: ({ signal }) => listProfiles(signal), staleTime: 60_000 });
  const list = profiles.data?.profiles ?? [];
  const cards = (project?.cards ?? []).filter((c) => c.front);
  const [cardId, setCardId] = useState("");
  const card = cards.find((c) => c.id === cardId) ?? cards[0];
  const [stock, setStock] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);
  const stop = useRef<AbortController | null>(null);
  useEffect(() => () => stop.current?.abort(), []);

  const make = async (open: boolean) => {
    if (!card?.front) return;
    const ctl = new AbortController();
    stop.current = ctl;
    const tab = open ? openPendingPdfTab(`Building ${FILE}…`) : null;
    setError(null);
    setBusy("Getting the picture");
    try {
      const blob = await colourTestPdf(s, card, { stock, signal: ctl.signal, onProgress: (label) => !ctl.signal.aborted && setBusy(label), profile: profileWords(colourTestSettings(s), profiles.data?.profiles) });
      if (ctl.signal.aborted) return void tab?.close();
      if (open) await openPdf(blob, FILE, tab);
      else await saveFile(blob, FILE);
    } catch (e) {
      tab?.close();
      if (!ctl.signal.aborted) setError(e);
    } finally {
      if (stop.current === ctl) {
        stop.current = null;
        setBusy(null);
      }
    }
  };

  const [letter, setLetter] = useState("");
  const pick = COLOUR_TRIES.find((t) => t.letter === letter);
  const [into, setInto] = useState("");
  const target = list.find((p) => p.id === into);
  const [name, setName] = useState("");
  // One id until it's saved: a save the server took whose answer was lost is then the same profile, not a second one.
  const [draftId, setDraftId] = useState(newProfileId);
  const anySaving = useIsMutating({ mutationKey: PROFILE_SAVE_KEY }) > 0;
  const [saved, setSaved] = useState<string | null>(null);
  const save = useMutation({
    mutationKey: PROFILE_SAVE_KEY,
    scope: { id: "print-profile-save" },
    mutationFn: async (job: { id: string | null; draftId: string; name: string; paper: string; letter: string; at?: At }) => {
      const colour = COLOUR_TRIES.find((t) => t.letter === job.letter)!.colour;
      // Only its colour changes: the printer's with that paper, so every profile with both has it.
      if (job.id) return patchProfile(job.id, colour, job.at);
      const base = list.find((p) => p.id === s.profileId) ?? list.find((p) => p.default);
      const paper = job.paper.trim();
      const ids = await settlePicks(qc, { printer: base ? picksOf(base).printer : { id: "" }, cutter: base ? picksOf(base).cutter : { id: "" }, paper: paper ? { id: job.draftId, add: paper } : { id: "" } });
      // The layout with that colour: what was measured on the other paper stays with it.
      return putProfile(job.draftId, { name: job.name.trim(), ...ids, notes: "", default: false, settings: withColour(layoutOnly(asProfile(s)), colour), keep_numbers: true });
    },
    onError: (e) => reloadMoved(qc, e),
    onSuccess: (p, job) => {
      keepProfile(qc, p);
      if (job.id === null) setDraftId(newProfileId());
      const colour = COLOUR_TRIES.find((t) => t.letter === job.letter)!.colour;
      // A project already on that profile stays on it; any other keeps its own colour.
      const here = job.id !== null && s.profileId === p.id;
      // One that follows its colour takes it from the profile kept above; set here it would read as a
      // colour of the project's own (core `ownWhatChanged`).
      if (here && !s.liveColour) set((x) => (x.profileId === p.id && !x.liveColour ? { ...withColour(x, colour), liveColour: true } : x), "colour");
      setInto(p.id);
      setSaved(`Saved ${job.letter} (${colourWords(colour)}) in "${p.name}".${here ? "" : ` It's used when you pick that profile.`}`);
    },
  });
  const send = () => {
    if (!pick || qc.isMutating({ mutationKey: PROFILE_SAVE_KEY }) > 0) return;
    save.mutate({ id: target?.id ?? null, draftId, name, paper: stock, letter: pick.letter, at: target && placeOf(target, pick.colour) });
  };

  return (
    <Details label="Colour test sheet, for foil and other paper">
      <p className="small dim">
        One card printed at {COLOUR_TRIES.length} colour settings, each named on its card. Print it once on each foil or paper, let it dry, and pick the best by eye in the light you'll
        play in. A home printer has no white ink: on foil, light parts are bare foil and everything looks darker and greyer than on screen, how much depends on the foil.
      </p>
      {cards.length ? (
        <>
          <Field label="Card to print">
            <select value={card?.id ?? ""} disabled={!!busy} onChange={(e) => setCardId(e.target.value)}>
              {cards.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Paper or card stock (printed on the sheet)">
            <input value={stock} maxLength={60} placeholder="e.g. holo card stock" disabled={!!busy} onChange={(e) => setStock(e.target.value)} />
          </Field>
          <ActionBar>
            <Button size="small" disabled={!!busy || !!grid(s).problem} onClick={() => void make(false)}>
              Colour test sheet (PDF)
            </Button>
            <Button size="small" variant="outline" disabled={!!busy || !!grid(s).problem} onClick={() => void make(true)}>
              {canLocalMacPreview() ? "Open in Preview" : "Open"}
            </Button>
            {busy && (
              <Button size="small" variant="quiet" onClick={() => stop.current?.abort()}>
                Stop
              </Button>
            )}
          </ActionBar>
          <p className="small dim" aria-live="polite">
            {busy ?? "Print at actual size (100%) with the same printer settings you'll use for the cards, printer color correction included."}
          </p>
          {!!error && <ErrorText error={error} small />}
        </>
      ) : (
        <p className="small dim">Add a card with a picture to print its colour test.</p>
      )}
      <Field label="Best on this paper">
        <select value={letter} onChange={(e) => (setLetter(e.target.value), setSaved(null), save.reset())}>
          <option value="">Choose after printing</option>
          {COLOUR_TRIES.map((t) => (
            <option key={t.letter} value={t.letter}>
              {t.letter}: {colourWords(t.colour)}
            </option>
          ))}
        </select>
      </Field>
      {pick && (
        <>
          <ActionBar>
            <Button size="small" onClick={() => set((x) => withColour(x, pick.colour), "colour")}>
              Use {pick.letter} on this project
            </Button>
          </ActionBar>
          <Field label="Or keep it in a print profile">
            <select value={target?.id ?? ""} disabled={anySaving} onChange={(e) => (setInto(e.target.value), setSaved(null), save.reset())}>
              <option value="">New profile for this paper</option>
              {list.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          </Field>
          {!target && (
            <Field label="Profile name">
              <input value={name} maxLength={80} placeholder={stock || "e.g. ET-8550 holo foil"} disabled={anySaving} onChange={(e) => setName(e.target.value)} />
            </Field>
          )}
          <ActionBar>
            <Button size="small" disabled={anySaving || !profiles.data || (!target && !name.trim())} onClick={send}>
              {save.isPending ? "Saving…" : target ? `Save ${pick.letter} in ${target.name}` : "Save new profile"}
            </Button>
          </ActionBar>
          <p className="small dim" aria-live="polite">
            {saved ?? (target ? "Only its colour changes." : "It takes this project's layout with that colour.")}
          </p>
          {!!save.error && <ErrorText error={save.error} small />}
          {!!profiles.error && <ErrorText error={profiles.error} small />}
        </>
      )}
    </Details>
  );
}
