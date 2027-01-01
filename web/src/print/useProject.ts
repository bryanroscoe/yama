// The print builder's project as it is edited: undo and redo, and saving a moment after each
// change. A save names the version it was made from; one refused because the project changed
// elsewhere (another tab, another device) stops saving and asks which copy to keep.
//
// One editor is one project: the builder is keyed by the project's id, so its history, version
// and timers never carry over to another project.
import { cleanProject, type PrintProject } from "@yama/core/print";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useRef, useState } from "react";
import { ApiError } from "../api";
import { useUnsavedChanges, warnBeforeUnload } from "../unsaved";
import { getProject, projectKey, projectsKey, saveProject, type ProjectFull } from "./api";

export type SaveState = "saved" | "waiting" | "saving" | "error" | "conflict";

interface History {
  past: PrintProject[];
  now: PrintProject;
  future: PrintProject[];
  /** The group of the last change and when it was made: changes in one group close together are one undo step. */
  group: string | null;
  at: number;
}

/** Undo steps kept. */
const STEPS = 80;
/** Changes this close together (typing a number) are one undo step. */
const GROUP_MS = 700;
/** A save goes this long after the last change. */
const SAVE_MS = 1200;

export const projectOf = (f: Pick<ProjectFull, "name" | "doc">): PrintProject => cleanProject({ ...(f.doc && typeof f.doc === "object" ? f.doc : {}), name: f.name });

const fresh = (now: PrintProject): History => ({ past: [], now, future: [], group: null, at: 0 });

export function useProjectEditor(id: string) {
  const qc = useQueryClient();
  const q = useQuery({
    queryKey: projectKey(id),
    queryFn: ({ signal }) => getProject(id, signal),
    retry: (n, e) => !(e instanceof ApiError && e.status === 404) && n < 2,
    staleTime: Infinity,
    refetchOnWindowFocus: false,
  });
  const [history, setHistory] = useState<History | null>(null);
  const [save, setSave] = useState<SaveState>("saved");
  const [saveError, setSaveError] = useState<unknown>(null);
  const version = useRef(0);
  /** The copy on screen, and the copy the server has: they differ while there's something to save. */
  const latest = useRef<PrintProject | null>(null);
  const stored = useRef<PrintProject | null>(null);
  const saving = useRef<Promise<void> | null>(null);
  /** A save was refused as stale: nothing saves until the person picks a copy. */
  const conflict = useRef(false);
  const unsaved = () => latest.current !== stored.current;

  useEffect(() => {
    if (q.data && !history) {
      const p = projectOf(q.data);
      version.current = q.data.version;
      latest.current = stored.current = p;
      setHistory(fresh(p));
    }
  }, [q.data, history]);

  /**
   * Change the project. Changes in the same `group` (one field being typed) within a moment are
   * one undo step. A `quiet` change (a fact Yama learned, such as a picture having no holo stamp)
   * is saved but isn't an undo step of its own.
   */
  const change = useCallback((f: (p: PrintProject) => PrintProject, group: string | null = null, opts: { quiet?: boolean } = {}) => {
    const at = Date.now();
    // Pure: React may run it twice.
    setHistory((h) => {
      if (!h) return h;
      const next = f(h.now);
      if (next === h.now) return h;
      if (opts.quiet) return { ...h, now: next };
      const merge = group !== null && h.group === group && at - h.at < GROUP_MS;
      return { past: merge ? h.past : [...h.past, h.now].slice(-STEPS), now: next, future: [], group, at };
    });
  }, []);

  const undo = useCallback(() => {
    setHistory((h) => (h && h.past.length ? { past: h.past.slice(0, -1), now: h.past[h.past.length - 1]!, future: [h.now, ...h.future], group: null, at: 0 } : h));
  }, []);

  const redo = useCallback(() => {
    setHistory((h) => (h && h.future.length ? { past: [...h.past, h.now].slice(-STEPS), now: h.future[0]!, future: h.future.slice(1), group: null, at: 0 } : h));
  }, []);

  /** The last save failed (its error is on screen). */
  const failed = useRef(false);
  /** A save to send once the one on its way is answered: a change (or an undo) made meanwhile. */
  const again = useRef<ReturnType<typeof setTimeout> | null>(null);

  /**
   * Save what's on screen, after any save already on its way (so it names the version that one
   * made). False when a save failed or meets a conflict.
   */
  const flush = useCallback(async (): Promise<boolean> => {
    while (saving.current) await saving.current;
    if (conflict.current) return false;
    if (!unsaved() || !latest.current) return true;
    const p = latest.current;
    setSave("saving");
    let ok = false;
    const run = (async () => {
      try {
        const saved = await saveProject(id, p, version.current);
        version.current = saved.version;
        stored.current = p;
        qc.setQueryData(projectKey(id), saved);
        void qc.invalidateQueries({ queryKey: projectsKey });
        setSaveError(null);
        setSave(unsaved() ? "waiting" : "saved");
        ok = true;
        failed.current = false;
      } catch (e) {
        failed.current = true;
        setSaveError(e);
        conflict.current = e instanceof ApiError && e.status === 409;
        setSave(conflict.current ? "conflict" : "error");
      }
    })();
    saving.current = run;
    try {
      await run;
    } finally {
      saving.current = null;
    }
    // Changed while that save was on its way (an undo back to what was there before, too): save that next.
    if (ok && unsaved() && !conflict.current) {
      if (again.current) clearTimeout(again.current);
      again.current = setTimeout(() => void flushRef.current(), SAVE_MS);
    }
    return ok;
  }, [id, qc]);

  // Save a moment after each change, unless a conflict is waiting for an answer. A failed save
  // isn't retried on a timer: the next change tries again, or Try again does. Undone back to
  // what's saved, there's nothing to save, and a failed save's warning goes.
  const now = history?.now;
  useEffect(() => {
    if (!now) return;
    latest.current = now;
    if (conflict.current) return;
    if (!unsaved()) {
      if (!saving.current) {
        setSave("saved");
        setSaveError(null);
      }
      return;
    }
    setSave((s) => (s === "saving" ? s : "waiting"));
    const t = setTimeout(() => void flush(), SAVE_MS);
    return () => clearTimeout(t);
  }, [now, flush]);

  // Leaving the page saves what's waiting, after the save on its way; closing the tab with
  // something unsaved gets the browser's warning. (A save that failed or is waiting on a
  // conflict asks before the app goes elsewhere: `guard` below.)
  const flushRef = useRef(flush);
  flushRef.current = flush;
  useEffect(() => {
    const warn = (e: BeforeUnloadEvent) => {
      if (unsaved() || saving.current) warnBeforeUnload(e);
    };
    window.addEventListener("beforeunload", warn);
    return () => {
      window.removeEventListener("beforeunload", warn);
      if (again.current) clearTimeout(again.current);
      void flushRef.current();
    };
  }, []);
  // Leaving inside the app waits for anything unsaved: the builder saves it first and asks only
  // when that fails or meets a conflict.
  const guard = useUnsavedChanges(save !== "saved");

  /** After a conflict: take the copy saved elsewhere, dropping this one's changes. */
  const takeSaved = useCallback(async () => {
    try {
      const f = await getProject(id);
      const p = projectOf(f);
      version.current = f.version;
      latest.current = stored.current = p;
      conflict.current = false;
      failed.current = false;
      qc.setQueryData(projectKey(id), f);
      setHistory(fresh(p));
      setSave("saved");
      setSaveError(null);
    } catch (e) {
      setSaveError(e);
    }
  }, [id, qc]);

  /** After a conflict: save this copy over the other (even when it's back where it was before). */
  const keepMine = useCallback(async () => {
    try {
      const f = await getProject(id);
      version.current = f.version;
      conflict.current = false;
      stored.current = null;
      setSave("waiting");
      await flush();
    } catch (e) {
      setSaveError(e);
    }
  }, [id, flush]);

  /**
   * Save now, and say whether everything on screen is saved (sharing shares only saved work): a
   * change made while a save was on its way is saved next, a few times at most.
   */
  const saveNow = useCallback(async () => {
    for (let i = 0; i < 5; i++) {
      if (again.current) clearTimeout(again.current);
      if (!(await flush())) return false;
      if (!unsaved()) return true;
      // The change's render puts it in `latest`; let it.
      await new Promise((r) => setTimeout(r, 0));
    }
    return false;
  }, [flush]);

  /**
   * Save a change together with other projects': `send` gets this project with the change made and
   * the version it's from, and answers with it as saved. `steps` is made to the undo steps, so
   * Undo can't bring back what went elsewhere.
   */
  const saveWith = useCallback(
    async (f: (p: PrintProject) => PrintProject, steps: (p: PrintProject) => PrintProject, send: (next: PrintProject, version: number) => Promise<ProjectFull>): Promise<void> => {
      if (!(await saveNow()) || !latest.current) throw new Error("This project's changes couldn't be saved yet. Close this and check it first.");
      const was = latest.current;
      const next = f(was);
      const run = (async () => {
        const saved = await send(next, version.current);
        version.current = saved.version;
        stored.current = next;
        // Changed meanwhile: a save waiting for this one goes before the next render, so it gets the change too.
        latest.current = latest.current === was || !latest.current ? next : f(latest.current);
        qc.setQueryData(projectKey(id), saved);
        setHistory((h) => h && { ...h, past: h.past.map(steps), now: h.now === was ? next : f(h.now), future: h.future.map(steps), group: null });
      })();
      // Any other save waits for this one, whichever way it goes.
      saving.current = run.catch(() => undefined);
      try {
        await run;
      } finally {
        saving.current = null;
      }
    },
    [id, qc, saveNow],
  );

  return {
    query: q,
    project: history?.now ?? null,
    head: q.data ?? null,
    change,
    undo,
    redo,
    canUndo: !!history?.past.length,
    canRedo: !!history?.future.length,
    save,
    saveError,
    retrySave: flush,
    saveNow,
    saveWith,
    /** The last save failed or met a conflict. */
    saveFailed: () => failed.current || conflict.current,
    /** The saved version this copy builds on. */
    version: () => version.current,
    takeSaved,
    keepMine,
    guard,
  };
}
