// What the Calibrate page and Equipment both show: a number the profiles
// disagree on, and the days a cutter was calibrated in Silhouette Studio. And, with Layout, a paper
// that isn't the size its profile is laid out for.
import { fmtDate } from "@yama/core";
import { cleanCutLog, GROUP_WORDS, MAT_WORDS, numberWords, sizeClash, type SheetSize } from "@yama/core/print";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState, type ReactNode } from "react";
import { ActionBar, Button, CheckRow, ErrorText, Field, StatusPill } from "../components/ui";
import { addStudio, gearKey, patchProfileWords, profilesKey, putNumbers, removeStudio, type Cutter, type Gear, type GearQuestion, type Paper, type StudioChange } from "./api";
import { gearNames, keepGear } from "./gearNumbers";
import { newProfileId } from "./profileCache";

const TURNS: Record<string, string> = { long: "duplex, long edge", short: "duplex, short edge", hand: "other end first", "hand-same": "same end first" };
/** Which of a gear's numbers, in words: "electrostatic mat", "same end first, landscape". */
export function keyWords(what: GearQuestion["what"], key: string): string {
  if (what === "cut_offset") return (MAT_WORDS[key as keyof typeof MAT_WORDS] ?? key).toLowerCase();
  if (what !== "backs") return "";
  const [turn = "", page = ""] = key.split("/");
  return `${TURNS[turn] ?? turn}, ${page}`;
}

/** A paper saved as another size than `what` is laid out for: said before a sheet is made, and never put right by itself. The children say what to do. */
export function SizeNote({ paper, settings, what, children }: { paper: Paper | undefined; settings: SheetSize; what: string; children?: ReactNode }) {
  const clash = sizeClash(paper, settings);
  if (!paper || !clash) return null;
  return (
    <p className="small pp-layout-warn">
      <StatusPill tone="warn">Check</StatusPill> {what} is laid out for {clash.page}, but {paper.name} is saved as {clash.paper}. {children}
    </p>
  );
}

/** A number the owner has to settle. Until then each profile uses its own, so nothing moves. */
export function Question({ question: q, gear }: { question: GearQuestion; gear: Gear }) {
  const qc = useQueryClient();
  const names = q.choices.flatMap((c) => c.profiles.map((p) => `"${p.name}"`));
  const use = useMutation({ mutationFn: (value: GearQuestion["current"]) => putNumbers({ ...q, value, everyone: true }), onSuccess: (g) => keepGear(qc, g) });
  const each = useMutation({
    mutationFn: async (how: "keep" | "follow") => {
      for (const p of q.choices.flatMap((c) => c.profiles)) await patchProfileWords(p.id, { own: { [q.what]: how } });
    },
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: gearKey });
      void qc.invalidateQueries({ queryKey: profilesKey });
    },
  });
  const busy = use.isPending || each.isPending;
  const about = [gearNames(gear, q), keyWords(q.what, q.key)].filter(Boolean).join(", ");
  const what = GROUP_WORDS[q.what];
  const error = use.error ?? each.error;
  return (
    <section className="pp-question" aria-label={`${what}: ${about}`}>
      <p>
        <StatusPill tone="warn">Choose</StatusPill> <b>{what}</b> for {about}
      </p>
      <p className="small dim">
        {q.choices.length > 1
          ? "Your profiles have different numbers for it. Each keeps using its own until you choose."
          : q.current
            ? `${names[0]} has different numbers from the ones saved for it, and keeps using its own until you choose.`
            : `${names.join(" and ")} came with these from before, and nothing says they were measured here. They're still used until you choose.`}
      </p>
      <ul>
        {q.choices.map((c) => (
          <li key={JSON.stringify(c.value)}>
            <span>
              {numberWords(q.what, c.value)} <span className="small dim">{c.profiles.map((p) => `"${p.name}"`).join(", ")}</span>
            </span>
            <Button size="small" disabled={busy} aria-label={`Use ${numberWords(q.what, c.value)}`} onClick={() => use.mutate(c.value)}>
              Use this
            </Button>
          </li>
        ))}
        {/* The profiles go back to it, as it is now: it may have been measured again since this was read. */}
        {q.current && (
          <li>
            <span>
              {numberWords(q.what, q.current)} <span className="small dim">Saved for it now</span>
            </span>
            <Button size="small" disabled={busy} aria-label={`Use ${numberWords(q.what, q.current)}`} onClick={() => each.mutate("follow")}>
              Use this
            </Button>
          </li>
        )}
      </ul>
      <ActionBar>
        <Button size="small" variant="quiet" disabled={busy} onClick={() => each.mutate("keep")}>
          {names.length > 1 ? "Keep each profile's own" : "Keep the profile's own"}
        </Button>
        {!q.current && q.choices.length === 1 && (
          <Button size="small" variant="quiet" disabled={busy} onClick={() => each.mutate("follow")}>
            Start again, not measured
          </Button>
        )}
      </ActionBar>
      {error && <ErrorText error={error} small />}
    </section>
  );
}

const today = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};
const when = (s: Pick<StudioChange, "date" | "time">) => `${fmtDate(s.date)}${s.time ? `, ${s.time}` : ""}`;

/** The mats that need a new cut test since the cutter was calibrated in Studio. */
export function NeedsTest({ cutter }: { cutter: Cutter }) {
  const last = [...cutter.studio].sort((a, b) => (a.date < b.date ? -1 : 1)).at(-1);
  if (!last || !cutter.needs_test.length) return null;
  const mats = cutter.needs_test.map((m) => MAT_WORDS[m].toLowerCase()).join(" and the ");
  return (
    <p className="small">
      <StatusPill tone="warn">Cut a new test</StatusPill> You calibrated {cutter.name} in Studio on {when(last)}. Its Cut offset for the {mats} is from before that, and stays as it is until you read a sheet cut since.
    </p>
  );
}

/** When the cutter's own Print & Cut calibration was changed in Studio: cuts from before it no longer say where it lands. */
export function StudioChanges({ cutter }: { cutter: Cutter }) {
  const qc = useQueryClient();
  const [form, setForm] = useState<{ id: string; date: string; time: string; note: string; after: string[] } | null>(null);
  const save = useMutation({
    mutationFn: (f: NonNullable<typeof form>) => addStudio(cutter.id, { id: f.id, date: f.date, ...(f.time && { time: f.time }), note: f.note.trim(), after: f.after }),
    onSuccess: (g) => (keepGear(qc, g), setForm(null)),
  });
  const remove = useMutation({ mutationFn: (id: string) => removeStudio(cutter.id, id), onSuccess: (g) => keepGear(qc, g) });
  // That day's sheets that don't say when they were cut: only the owner knows which side of it they are.
  const timed = new Set((Array.isArray(cutter.cut_log) ? (cutter.cut_log as { id?: unknown; time?: unknown }[]) : []).filter((r) => typeof r?.time === "string").map((r) => r.id));
  const thatDay = form ? cleanCutLog(cutter.cut_log).filter((r) => r.id && r.date === form.date && !(form.time && timed.has(r.id))) : [];
  const error = save.error ?? remove.error;
  return (
    <div className="pp-studio">
      {cutter.studio.length > 0 && (
        <ul className="small">
          {cutter.studio.map((c) => (
            <li key={c.id}>
              <span>
                {when(c)}
                {c.note && <span className="dim">. {c.note}</span>}
              </span>
              <Button size="small" variant="quiet" danger disabled={remove.isPending} aria-label={`Remove the calibration of ${when(c)}`} onClick={() => remove.mutate(c.id)}>
                Remove
              </Button>
            </li>
          ))}
        </ul>
      )}
      {form ? (
        <form
          className="pp-profile-form"
          aria-label="Studio calibration"
          onSubmit={(e) => {
            e.preventDefault();
            if (form.date && !save.isPending) save.mutate(form);
          }}
        >
          <div className="pp-pair">
            <Field label="Day">
              <input type="date" required value={form.date} max={today()} disabled={save.isPending} onChange={(e) => setForm({ ...form, date: e.target.value, after: [] })} />
            </Field>
            <Field label="Time (optional)">
              <input type="time" value={form.time} disabled={save.isPending} onChange={(e) => setForm({ ...form, time: e.target.value })} />
            </Field>
          </div>
          <Field label="Note (optional)">
            <input value={form.note} maxLength={500} placeholder="e.g. moved it 0.4 mm down" disabled={save.isPending} onChange={(e) => setForm({ ...form, note: e.target.value })} />
          </Field>
          {thatDay.length > 0 && (
            <fieldset className="pp-gauge-card">
              <legend>Sheets logged that day</legend>
              <p className="small dim">Tick the ones you cut after calibrating it. The others leave the average.</p>
              {thatDay.map((r) => (
                <CheckRow key={r.id} checked={form.after.includes(r.id!)} disabled={save.isPending} onChange={(e) => setForm({ ...form, after: e.target.checked ? [...form.after, r.id!] : form.after.filter((x) => x !== r.id) })}>
                  {MAT_WORDS[r.mat]}, said {numberWords("cut_offset", r.says)}
                  {r.paper ? `, ${r.paper}` : ""}
                </CheckRow>
              ))}
            </fieldset>
          )}
          <ActionBar>
            <Button type="submit" size="small" variant="primary" disabled={!form.date || save.isPending}>
              {save.isPending ? "Saving…" : "Save"}
            </Button>
            <Button size="small" variant="quiet" disabled={save.isPending} onClick={() => (save.reset(), setForm(null))}>
              Cancel
            </Button>
          </ActionBar>
        </form>
      ) : (
        <ActionBar>
          <Button size="small" onClick={() => setForm({ id: newProfileId(), date: today(), time: "", note: "", after: [] })}>
            I calibrated it in Studio
          </Button>
        </ActionBar>
      )}
      {error && <ErrorText error={error} small />}
    </div>
  );
}
