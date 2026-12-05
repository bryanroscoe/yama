// `/decks/checklists/<id>`: one swap or sort sheet, worked through card by card on a laptop or a
// phone (Bryan, 4 Dec 2026). Tick a step done, skip one you won't do, mark one missing when the
// card can't be found, add a note. Ticks wait on this device until Yama has them (outbox.ts). They
// never move a card in Yama: an assistant reads them (`get_checklist`) and stages the moves.
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { fmtDate, plural } from "@yama/core";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { useNavigate, useParams, useSearchParams } from "react-router";
import { useMe } from "../auth";
import { CardRef } from "../components/CardRef";
import { ask } from "../components/confirm";
import { BackLink, Button, CardThumb, CheckRow, Details, EmptyState, ErrorText, Field, Loading, PageHeader, Segmented, StatusPill } from "../components/ui";
import { usePageTitle } from "../pageTitle";
import { isViewing } from "../viewingFlag";
import { ApiError } from "../api";
import { checklistKey, checklistsKey, deleteChecklist, getChecklist, updateChecklist } from "./api";
import { dropKeptChecklist, keepChecklist, keptChecklist } from "./kept";
import {
  counts,
  flatRows,
  group,
  partner,
  printingLine,
  progressLine,
  SHOWS,
  shownName,
  VIEWS,
  type Checklist,
  type ChecklistCard,
  type Mark,
  type Row,
  type Show,
  type Status,
  type Step,
  type View,
  withMarks,
} from "./model";
export { withMarks };
import { checklistOutbox, tickTime, useChecklistOutbox, type MarksReply } from "./outbox";
import { PrintSheet, SHEET_THUMB } from "./PrintSheet";

import { prepareSheetForPrint } from "../plan/print";
import "./checklist.css";

const PICTURES_KEY = "yama.checklist.pictures";

function readPictures(): boolean {
  try {
    return localStorage.getItem(PICTURES_KEY) !== "0";
  } catch {
    return true;
  }
}


/** Keep sending while ticks wait: when the browser is back online, and every 15 seconds. */
function useMarkSync(userId: string | undefined, waiting: boolean) {
  // Ticks left from an earlier visit go as soon as the page opens; a new tick sends itself shortly.
  useEffect(() => {
    if (userId && checklistOutbox.pendingCount(userId)) void checklistOutbox.sync(userId);
  }, [userId]);
  useEffect(() => {
    if (!userId) return;
    const go = () => void checklistOutbox.sync(userId);
    window.addEventListener("online", go);
    const visible = () => document.visibilityState === "visible" && go();
    document.addEventListener("visibilitychange", visible);
    const every = waiting ? setInterval(go, 15_000) : undefined;
    return () => {
      window.removeEventListener("online", go);
      document.removeEventListener("visibilitychange", visible);
      if (every) clearInterval(every);
    };
  }, [userId, waiting]);
}

interface LastTick {
  step: string;
  uid: string | undefined;
  name: string;
  before: Mark;
  after: Mark;
}

/** A checklist as the page reads it: from Yama, or the copy kept on this device when Yama can't be reached. */
type Read = Checklist & { offline?: boolean };

/** What a printed sheet holds when the page shows only some steps. */
const SCOPE: Record<Show, string> = { todo: "the ones still to do", all: "", done: "the done ones", skipped: "the skipped ones", missing: "the missing ones" };

const STATUS_WORD: Record<Status, string> = { open: "to do", done: "done", skipped: "skipped", missing: "missing" };

export function ChecklistPage() {
  const { id = "" } = useParams();
  // A page of its own for each checklist: nothing (the last tick's Undo, the row in hand, a note
  // being written) carries over to another.
  return <Checklist_ key={id} id={id} />;
}

function Checklist_({ id }: { id: string }) {
  const me = useMe();
  const userId = me.data?.id;
  const qc = useQueryClient();
  const navigate = useNavigate();
  const viewing = isViewing();
  const list = useQuery<Read>({
    queryKey: checklistKey(id),
    // Run even when the browser says it's offline: the copy kept on the device answers then.
    networkMode: "offlineFirst",
    queryFn: async ({ signal }) => {
      try {
        const read = await getChecklist(id, signal);
        if (userId && !isViewing()) void keepChecklist(userId, read);
        return read;
      } catch (e) {
        // No connection: the copy kept from the last visit, with the ticks still waiting over it.
        const kept = !(e instanceof ApiError) && userId && !isViewing() ? await keptChecklist(userId, id) : undefined;
        if (kept) return { ...kept, offline: true };
        throw e;
      }
    },
  });
  usePageTitle(list.data?.title);
  const { box, state } = useChecklistOutbox(userId);
  const pending = useMemo(() => (userId ? checklistOutbox.pendingFor(userId, id) : new Map()), [box, userId, id]);
  const rejected = useMemo(() => (userId ? checklistOutbox.rejectedFor(userId, id) : []), [box, userId, id]);
  useMarkSync(userId, box.pending.length > 0);

  useEffect(
    () =>
      checklistOutbox.onReply((_uid, checklist, reply) => {
        qc.setQueryData<Read>(checklistKey(checklist), (old) => (old ? withMarks(old, reply) : old));
        void qc.invalidateQueries({ queryKey: checklistsKey });
        // A tick refused because its step changed: read the checklist again, as it is now.
        if (reply.results.some((r) => r.status === "rejected")) void qc.invalidateQueries({ queryKey: checklistKey(checklist) });
      }),
    [qc],
  );

  // Another tab sent ticks (its reply's marks stay in that tab): read the checklist again, so the
  // steps it settled don't show their old marks here.
  useEffect(() => {
    const other = (e: StorageEvent) => {
      if (e.key === null || e.key.startsWith("yama.checklist.outbox:")) void qc.invalidateQueries({ queryKey: checklistKey(id) });
    };
    window.addEventListener("storage", other);
    return () => window.removeEventListener("storage", other);
  }, [qc, id]);

  const [params, setParams] = useSearchParams();
  const view = (VIEWS.find((v) => v.value === params.get("view"))?.value ?? "written") as View;
  const show = (SHOWS.find((s) => s.value === params.get("show"))?.value ?? "todo") as Show;
  const query = params.get("q") ?? "";
  const setParam = (key: string, value: string, fallback: string) =>
    setParams(
      (old) => {
        const next = new URLSearchParams(old);
        if (value && value !== fallback) next.set(key, value);
        else next.delete(key);
        return next;
      },
      { replace: true },
    );
  const [pictures, setPictures] = useState(readPictures);
  const [editing, setEditing] = useState<string | null>(null);
  const [active, setActive] = useState<string | null>(null);
  const [last, setLast] = useState<LastTick | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
  /** Set by a key press that moved on: focus the next row once it's drawn. */
  const focusNext = useRef(false);

  const steps = list.data?.steps ?? [];
  const confirmed = useMemo(() => (userId ? checklistOutbox.confirmedFor(userId, id) : new Map()), [box, userId, id]);
  // A tick still on this device first; then whichever is newer of the page's read and the marks
  // Yama's replies brought (a read that left before a reply may land after it).
  const markOf = (s: Step): Mark => {
    const op = pending.get(s.id);
    if (op && (!op.uid || !s.uid || op.uid === s.uid)) return { status: op.status, note: op.note };
    const c = confirmed.get(s.id);
    // Only for the same action: a step a replace changed has a new uid, and starts open.
    if (c && (!c.uid || !s.uid || c.uid === s.uid) && (c.marked_at ?? "") > (s.marked_at ?? "")) return { status: c.status, note: c.note, byAssistant: c.marked_by === "assistant" };
    return { status: s.status, note: s.note, byAssistant: s.marked_by === "assistant" };
  };
  const marks = useMemo(() => steps.map((s) => ({ status: markOf(s).status })), [steps, pending, confirmed]);
  const total = counts(marks);
  const groups = useMemo(() => group(steps, view, markOf, show, query), [steps, view, show, query, pending, confirmed]);
  const rows = flatRows(groups);

  // Print: the steps the page shows (its Show filter and search), laid out as a paper sheet.
  const [printing, setPrinting] = useState<Date | null>(null);
  const [printError, setPrintError] = useState<unknown>(null);
  const byButton = useRef(false);
  const sheetRef = useRef<HTMLDivElement>(null);
  const printSteps = useMemo(() => [...new Map(rows.map((r) => [r.step.id, r.step])).values()], [groups]);
  const scope = show === "all" && !query ? null : [SCOPE[show], query ? `matching "${query}"` : ""].filter(Boolean).join(", ");
  useEffect(() => {
    // Ctrl+P or the browser's menu: draw the sheet before the browser lays out the pages. Without
    // pictures: there's no time to load them, and Print waits for them.
    const before = () => {
      if (!byButton.current) flushSync(() => setPrinting(new Date()));
    };
    const after = () => {
      byButton.current = false;
      setPrinting(null);
    };
    window.addEventListener("beforeprint", before);
    window.addEventListener("afterprint", after);
    return () => {
      window.removeEventListener("beforeprint", before);
      window.removeEventListener("afterprint", after);
    };
  }, []);
  useEffect(() => {
    if (!printing || !byButton.current) return;
    let live = true;
    void (async () => {
      try {
        if (sheetRef.current && pictures) await prepareSheetForPrint(sheetRef.current, 30_000, `img.${SHEET_THUMB}`);
        if (live) window.print();
      } catch (e) {
        if (live) setPrintError(e);
      } finally {
        if (live) {
          byButton.current = false;
          setPrinting(null);
        }
      }
    })();
    return () => {
      live = false;
    };
  }, [printing]);
  const print = () => {
    setPrintError(null);
    byButton.current = true;
    setPrinting(new Date());
  };

  const nameOf = (s: Step) => s.cards.map(shownName).join(" for ");
  const mark = (step: Step, status: Status, note?: string) => {
    if (!userId || viewing) return;
    const before = markOf(step);
    const after = { status, note: note ?? before.note };
    setLast({ step: step.id, uid: step.uid, name: nameOf(step), before, after });
    checklistOutbox.enqueue(userId, id, { op_id: crypto.randomUUID(), step: step.id, uid: step.uid, status: after.status, note: after.note, at: tickTime() });
  };
  const toggle = (step: Step, status: Status) => mark(step, markOf(step).status === status ? "open" : status);
  // Undo takes back the last tick only while it still stands: not once the step has changed, or
  // been marked again here or on another device.
  const undo = () => {
    const step = last && steps.find((s) => s.id === last.step && s.uid === last.uid);
    if (!last || !userId || viewing) return;
    const now = step && markOf(step);
    if (!step || !now || now.status !== last.after.status || now.note !== last.after.note) {
      setLast(null);
      return;
    }
    checklistOutbox.enqueue(userId, id, { op_id: crypto.randomUUID(), step: step.id, uid: step.uid, status: last.before.status, note: last.before.note, at: tickTime() });
    setActive(rows.find((r) => r.step.id === step.id)?.key ?? active);
    setLast(null);
  };

  // The keyboard, for a laptop on the table: j and k (or the arrows) move, x or space ticks done,
  // s skips, m marks missing, n writes a note, u takes back the last tick.
  const keys = useRef<(e: KeyboardEvent) => void>(() => undefined);
  keys.current = (e: KeyboardEvent) => {
    if (e.metaKey || e.ctrlKey || e.altKey || e.defaultPrevented) return;
    const t = e.target instanceof HTMLElement ? e.target : null;
    if (t && (t.closest("input, textarea, select, [contenteditable='true']") || (t.tagName === "BUTTON" && (e.key === " " || e.key === "Enter")))) return;
    // Nothing behind a question or a sheet (Delete, Sign out anyway?).
    if (document.querySelector("[role='dialog'], [role='alertdialog'], [aria-modal='true']")) return;
    // A held key ticks once, not every row it uncovers.
    if (e.repeat && ["x", " ", "s", "m", "u", "n"].includes(e.key)) {
      e.preventDefault();
      return;
    }
    if (e.key === "u") {
      // Undo works with nothing left on the list, too.
      undo();
      e.preventDefault();
      return;
    }
    if (!rows.length) return;
    const at = Math.max(0, rows.findIndex((r) => r.key === active));
    const row = rows.find((r) => r.key === active) ?? rows[0]!;
    const go = (i: number) => {
      const next = rows[Math.max(0, Math.min(rows.length - 1, i))]!;
      setActive(next.key);
      listRef.current?.querySelector<HTMLElement>(`[data-row="${CSS.escape(next.key)}"]`)?.focus();
    };
    // After a tick, the next row of another step (it takes the ticked one's place when that
    // leaves the list; in a place view a swap's other card may be the row after).
    const after = () => {
      const next = rows.slice(at + 1).find((r) => r.step.id !== row.step.id) ?? [...rows.slice(0, at)].reverse().find((r) => r.step.id !== row.step.id);
      if (next) {
        focusNext.current = true;
        setActive(next.key);
      }
    };
    switch (e.key) {
      case "j":
      case "ArrowDown":
        go(active ? at + 1 : 0);
        break;
      case "k":
      case "ArrowUp":
        go(at - 1);
        break;
      case "x":
      case " ":
        toggle(row.step, "done");
        after();
        break;
      case "s":
        toggle(row.step, "skipped");
        after();
        break;
      case "m":
        toggle(row.step, "missing");
        after();
        break;
      case "n":
        setEditing(row.step.id);
        break;
      default:
        return;
    }
    e.preventDefault();
  };
  useEffect(() => {
    const on = (e: KeyboardEvent) => keys.current(e);
    window.addEventListener("keydown", on);
    return () => window.removeEventListener("keydown", on);
  }, []);
  // The focused row follows `active` once its row is drawn (after a tick moved it on).
  useEffect(() => {
    if (!active) return;
    const el = listRef.current?.querySelector<HTMLElement>(`[data-row="${CSS.escape(active)}"]`);
    // After a key moved on (the ticked row may be gone, focus with it), or while focus is in the list.
    if (el && (focusNext.current || listRef.current?.contains(document.activeElement))) el.focus({ preventScroll: false });
    focusNext.current = false;
  }, [active, groups]);

  const archive = useMutation({
    mutationFn: (archived: boolean) => updateChecklist(id, { archived }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: checklistKey(id) });
      void qc.invalidateQueries({ queryKey: checklistsKey });
    },
  });
  const remove = useMutation({
    mutationFn: () => deleteChecklist(id),
    onSuccess: () => {
      if (userId) {
        checklistOutbox.dismissRejected(userId, id);
        void dropKeptChecklist(userId, id);
      }
      qc.removeQueries({ queryKey: checklistKey(id) });
      void qc.invalidateQueries({ queryKey: checklistsKey });
      void navigate("/decks/checklists");
    },
  });
  const askDelete = async () => {
    const yes = await ask({
      title: "Delete this checklist?",
      body: "Its ticks and notes go with it. Nothing in your decks or collection changes.",
      confirm: "Delete",
      danger: true,
    });
    if (yes) remove.mutate();
  };

  if (list.isPending) return <Loading page>Loading the checklist…</Loading>;
  if (list.error || !list.data) {
    return (
      <main className="page checklist">
        <BackLink to="/decks/checklists" text="Checklists" />
        <ErrorText error={list.error ?? new Error("This checklist isn't in Yama.")} retry={() => void list.refetch()} />
      </main>
    );
  }
  const c = list.data;
  const paragraphs = c.intro.split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean);
  const showCount = (s: Show) => (s === "all" ? total.total : s === "todo" ? total.open : total[s]);
  return (
    <main className="page checklist">
      <BackLink to="/decks/checklists" text="Checklists" />
      <PageHeader
        title={c.title}
        sub={
          <p className="dim cl-sub">
            {c.archived_at ? "Archived. " : ""}Made {fmtDate(c.created_at)}
            {c.source === "assistant" ? " by an assistant" : c.source === "swap_sheet" ? " from the swap sheet" : ""}
            {c.work ? `, from ${c.work}` : ""}.
          </p>
        }
        actions={
          <Button className="no-print" disabled={!!printing || rows.length === 0} aria-busy={!!printing} onClick={print}>
            {printing && pictures ? "Loading pictures…" : "Print"}
          </Button>
        }
      />
      <ErrorText error={printError} />
      <Progress total={total} />
      {paragraphs.length > 0 && (
        <div className="cl-intro">
          <p>{paragraphs[0]}</p>
          {paragraphs.length > 1 && (
            <Details label="More about this list">
              {paragraphs.slice(1).map((p, i) => (
                <p key={i}>{p}</p>
              ))}
            </Details>
          )}
        </div>
      )}

      <div className="cl-tools no-print">
        <Segmented label="Sort the cards" compact value={view} options={VIEWS.map((v) => [v.value, v.label] as const)} onChange={(v) => setParam("view", v, "written")} />
        <Segmented
          label="Show"
          compact
          value={show}
          options={SHOWS.map((s) => [s.value, <>{s.label} <span className="cl-count">{showCount(s.value)}</span></>] as const)}
          onChange={(v) => setParam("show", v, "todo")}
        />
        <div className="cl-find">
          <Field label="Find a card or place">
            <input type="search" value={query} onChange={(e) => setParam("q", e.target.value, "")} placeholder="Card, deck, box or pile" />
          </Field>
          <CheckRow
            checked={pictures}
            onChange={() => {
              const next = !pictures;
              setPictures(next);
              try {
                localStorage.setItem(PICTURES_KEY, next ? "1" : "0");
              } catch {
                // Remembered for this visit only.
              }
            }}
          >
            Pictures
          </CheckRow>
        </div>
      </div>

      {c.offline && <p className="small cl-sync cl-sync-warn" role="status">Yama can't be reached: this is the copy saved on this device. Ticks wait here and go when it's back.</p>}
      <SyncLine waiting={pending.size} syncing={state.syncing} error={state.error} viewing={viewing} />
      {rejected.length > 0 && (
        <div className="cl-rejected" role="alert">
          <p>
            {plural(rejected.length, "tick")} didn't reach Yama: {rejected.map((r) => r.error).filter((v, i, a) => a.indexOf(v) === i).join(" ")}
          </p>
          <Button size="small" onClick={() => userId && checklistOutbox.dismissRejected(userId, id)}>
            Dismiss
          </Button>
        </div>
      )}

      <div className="cl-list" ref={listRef}>
        {rows.length === 0 ? (
          <EmptyState variant="panel">
            {total.total === 0
              ? "This checklist has no steps."
              : query
                ? "No step matches that search."
                : show === "todo"
                  ? "Nothing left to do. Everything is done, skipped or missing."
                  : `No ${SHOWS.find((s) => s.value === show)!.label.toLocaleLowerCase()} steps.`}
          </EmptyState>
        ) : (
          groups
            .filter((g) => g.rows.length)
            .map((g) => (
              <section className="cl-group" key={g.key} aria-label={g.title || "Steps"}>
                {(g.title || groups.length > 1) && (
                  <h2 className="cl-group-head">
                    <span>{g.title || "Other steps"}</span>
                    <span className="dim cl-group-count">
                      {g.done} of {g.total} done
                    </span>
                  </h2>
                )}
                <ul className="cl-rows">
                  {g.rows.map((r) => (
                    <StepRow
                      key={r.key}
                      row={r}
                      view={view}
                      mark={markOf(r.step)}
                      waiting={pending.has(r.step.id)}
                      pictures={pictures}
                      active={active === r.key}
                      readOnly={viewing || !userId}
                      editing={editing === r.step.id}
                      onFocus={() => setActive(r.key)}
                      onToggle={(s) => toggle(r.step, s)}
                      onNote={() => setEditing(r.step.id)}
                      onSaveNote={(note) => {
                        mark(r.step, markOf(r.step).status, note);
                        setEditing(null);
                      }}
                      onCancelNote={() => setEditing(null)}
                    />
                  ))}
                </ul>
              </section>
            ))
        )}
      </div>

      <p className="dim small cl-keys no-print">Keys: j and k move, x or space done, s skip, m missing, n note, u undo.</p>

      <div className="row cl-foot no-print">
        <Button disabled={viewing || archive.isPending} onClick={() => archive.mutate(!c.archived_at)}>
          {c.archived_at ? "Bring it back" : "Archive"}
        </Button>
        <Button variant="destructive" disabled={viewing || remove.isPending} onClick={() => void askDelete()}>
          Delete
        </Button>
      </div>
      <ErrorText error={archive.error ?? remove.error} />

      {printing && (
        <div ref={sheetRef} className="cl-sheet-wrap">
          <PrintSheet list={c} steps={printSteps} total={total.total} scope={scope} markOf={markOf} pictures={pictures && byButton.current} printedAt={printing} />
        </div>
      )}

      {last && (
        <div className="cl-undo no-print" role="status">
          <span>
            {last.name}: {last.after.status === last.before.status ? "note saved" : STATUS_WORD[last.after.status]}.
          </span>
          <Button size="small" onClick={undo}>
            Undo
          </Button>
          <Button size="small" variant="quiet" aria-label="Close" onClick={() => setLast(null)}>
            Close
          </Button>
        </div>
      )}
    </main>
  );
}

function Progress({ total }: { total: ReturnType<typeof counts> }) {
  const pct = (n: number) => (total.total ? `${(n / total.total) * 100}%` : "0%");
  return (
    <div className="cl-progress">
      <p className="cl-progress-line">{progressLine(total)}</p>
      <div className="cl-bar" aria-hidden="true">
        <span className="cl-bar-done" style={{ width: pct(total.done) }} />
        <span className="cl-bar-skipped" style={{ width: pct(total.skipped) }} />
        <span className="cl-bar-missing" style={{ width: pct(total.missing) }} />
      </div>
    </div>
  );
}

function SyncLine({ waiting, syncing, error, viewing }: { waiting: number; syncing: boolean; error: string | null; viewing: boolean }) {
  if (viewing) return <p className="dim small cl-sync">Read only while viewing as someone.</p>;
  if (!waiting) return null;
  return (
    <p className={`small cl-sync${error ? " cl-sync-warn" : " dim"}`} role="status">
      {syncing
        ? `Sending ${plural(waiting, "tick")} to Yama.`
        : error
          ? `${plural(waiting, "tick")} saved on this device; Yama couldn't be reached (${error}). They go when it can.`
          : `${plural(waiting, "tick")} on this device, on the way to Yama.`}
    </p>
  );
}

function StepRow({
  row,
  view,
  mark,
  waiting,
  pictures,
  active,
  readOnly,
  editing,
  onFocus,
  onToggle,
  onNote,
  onSaveNote,
  onCancelNote,
}: {
  row: Row;
  view: View;
  mark: Mark;
  waiting: boolean;
  pictures: boolean;
  active: boolean;
  readOnly: boolean;
  editing: boolean;
  onFocus: () => void;
  onToggle: (s: Status) => void;
  onNote: () => void;
  onSaveNote: (note: string) => void;
  onCancelNote: () => void;
}) {
  const { step } = row;
  const done = mark.status === "done";
  const label = step.cards.map(shownName).join(" for ");
  return (
    <li className={`cl-row cl-${mark.status}${active ? " cl-active" : ""}`} data-row={row.key} tabIndex={-1} onFocus={onFocus}>
      <Button className="cl-tick" aria-pressed={done} aria-label={`Done: ${label}`} disabled={readOnly} onClick={() => onToggle("done")}>
        <span className="cl-tick-box" aria-hidden="true">
          {done ? "✓" : ""}
        </span>
      </Button>
      <div className="cl-body">
        {row.card ? <PlaceCard step={step} card={row.card} view={view} pictures={pictures} /> : step.cards.map((card, i) => <CardLine key={i} card={card} pictures={pictures} section={step.section} />)}
        {step.why && <p className="cl-why">{step.why}</p>}
        {mark.note && !editing && (
          <p className="cl-note">
            {mark.byAssistant ? "Note" : "Your note"}: {mark.note}
          </p>
        )}
        {mark.byAssistant && mark.status !== "open" && <p className="dim small cl-by">Marked by an assistant</p>}
        {editing && <NoteForm initial={mark.note} onSave={onSaveNote} onCancel={onCancelNote} />}
      </div>
      <div className="cl-marks no-print">
        {mark.status === "skipped" && <StatusPill tone="neutral">Skipped</StatusPill>}
        {mark.status === "missing" && <StatusPill tone="warn">Missing</StatusPill>}
        {waiting && <span className="dim small">Not sent yet</span>}
        <Button size="small" variant="quiet" aria-pressed={mark.status === "skipped"} disabled={readOnly} onClick={() => onToggle("skipped")}>
          {mark.status === "skipped" ? "Unskip" : "Skip"}
        </Button>
        <Button size="small" variant="quiet" aria-pressed={mark.status === "missing"} disabled={readOnly} onClick={() => onToggle("missing")}>
          {mark.status === "missing" ? "Found it" : "Missing"}
        </Button>
        <Button size="small" variant="quiet" disabled={readOnly} onClick={onNote}>
          Note
        </Button>
      </div>
    </li>
  );
}

const ROLE: Record<ChecklistCard["role"], string> = { move: "Move", out: "Out", in: "In" };

function Name({ card, pictures }: { card: ChecklistCard; pictures: boolean }) {
  const printed = shownName(card);
  return (
    <span className="cl-name">
      {pictures && <CardThumb className="cl-thumb" src={card.image} />}
      <span>
        <b>
          <CardRef name={card.card} oracleId={card.oracle_id ?? undefined} image={card.image}>
            {printed}
          </CardRef>
        </b>
        {(card.qty ?? 1) > 1 && <span className="cl-qty"> {card.qty} copies</span>}
        {printed !== card.card && <span className="dim small cl-oracle"> ({card.card})</span>}
        {printingLine(card) && <span className="dim small cl-print"> {printingLine(card)}</span>}
      </span>
    </span>
  );
}

/**
 * As written: each card with its role and its places. A swap's deck (where the card out comes
 * from, where the card in goes) is said on the row unless the heading above already names it.
 */
function CardLine({ card, pictures, section }: { card: ChecklistCard; pictures: boolean; section: string }) {
  const places: ReactNode[] = [];
  const heading = (place: string | null | undefined) => !!place && place.trim().toLocaleLowerCase() === section.trim().toLocaleLowerCase();
  if (card.role === "out" && card.from && !heading(card.from)) places.push(<span key="o">out of <b>{card.from}</b></span>);
  if (card.role !== "out" && card.from) places.push(<span key="f">from <b>{card.from}</b></span>);
  if (card.role !== "in" && card.to) places.push(<span key="t">goes to <b>{card.to}</b></span>);
  if (card.role === "in" && card.to && !heading(card.to)) places.push(<span key="i">into <b>{card.to}</b></span>);
  return (
    <div className="cl-card">
      <span className={`cl-role cl-role-${card.role}`}>{ROLE[card.role]}</span>
      <Name card={card} pictures={pictures} />
      {places.length > 0 && <span className="cl-places">{places.reduce<ReactNode[]>((a, p, i) => (i ? [...a, ", ", p] : [p]), [])}</span>}
    </div>
  );
}

/** A place view: the card that goes to (or comes from) this place, with the rest of its step. */
function PlaceCard({ step, card, view, pictures }: { step: Step; card: ChecklistCard; view: View; pictures: boolean }) {
  const other = partner(step, card);
  const there = view === "to" ? card.from : card.to;
  const bits: ReactNode[] = [];
  if (there) bits.push(<span key="p">{view === "to" ? "from" : "goes to"} <b>{there}</b></span>);
  if (other) bits.push(<span key="o">{card.role === "out" ? "swapped for" : "in for"} <b>{shownName(other)}</b></span>);
  if (step.section && step.section !== there && step.section !== (view === "to" ? card.to : card.from)) bits.push(<span key="s">{step.section}</span>);
  return (
    <div className="cl-card">
      <span className={`cl-role cl-role-${card.role}`}>{ROLE[card.role]}</span>
      <Name card={card} pictures={pictures} />
      {bits.length > 0 && <span className="cl-places">{bits.reduce<ReactNode[]>((a, p, i) => (i ? [...a, ", ", p] : [p]), [])}</span>}
    </div>
  );
}

function NoteForm({ initial, onSave, onCancel }: { initial: string; onSave: (note: string) => void; onCancel: () => void }) {
  const [text, setText] = useState(initial);
  return (
    <form
      className="cl-note-form"
      onSubmit={(e) => {
        e.preventDefault();
        onSave(text.trim());
      }}
    >
      <Field label="Note">
        <input
          autoFocus
          value={text}
          maxLength={500}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              e.preventDefault();
              onCancel();
            }
          }}
          placeholder="In the other binder, sleeve is torn…"
        />
      </Field>
      <Button type="submit" size="small" variant="primary">
        Save note
      </Button>
      <Button size="small" variant="quiet" onClick={onCancel}>
        Cancel
      </Button>
    </form>
  );
}
