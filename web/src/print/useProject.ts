// The print builder's project as it is edited: undo and redo, and saving a moment after each
// change. A save names the version it was made from; one refused because the project changed
// elsewhere (another tab, another device) stops saving and asks which copy to keep.
import { cleanProject, type PrintProject } from "@yama/core/print";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useRef, useState } from "react";
import { ApiError } from "../api";
import { getProject, projectKey, projectsKey, saveProject, type ProjectFull } from "./api";

export type SaveState = "saved" | "waiting" | "saving" | "error" | "conflict";

interface History {
  past: PrintProject[];
  now: PrintProject;
  future: PrintProject[];
}

/** Undo steps kept. */
const STEPS = 80;
/** Changes this close together (typing a number) are one undo step. */
const GROUP_MS = 700;
/** A save goes this long after the last change. */
const SAVE_MS = 1200;

export const projectOf = (f: Pick<ProjectFull, "name" | "doc">): PrintProject => cleanProject({ ...(f.doc && typeof f.doc === "object" ? f.doc : {}), name: f.name });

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
  const dirty = useRef(false);
  const lastChange = useRef<{ at: number; group: string | null }>({ at: 0, group: null });
  const latest = useRef<PrintProject | null>(null);
  const saving = useRef<Promise<void> | null>(null);
  /** A save was refused as stale: nothing saves until the person picks a copy. */
  const conflict = useRef(false);

  useEffect(() => {
    if (q.data && !history) {
      const p = projectOf(q.data);
      version.current = q.data.version;
      latest.current = p;
      setHistory({ past: [], now: p, future: [] });
    }
  }, [q.data, history]);

  /** Change the project. Changes in the same `group` (one field being typed) within a moment are one undo step. */
  const change = useCallback((f: (p: PrintProject) => PrintProject, group: string | null = null) => {
    setHistory((h) => {
      if (!h) return h;
      const next = f(h.now);
      if (next === h.now) return h;
      const now = Date.now();
      const merge = group !== null && lastChange.current.group === group && now - lastChange.current.at < GROUP_MS;
      lastChange.current = { at: now, group };
      latest.current = next;
      dirty.current = true;
      return { past: merge ? h.past : [...h.past, h.now].slice(-STEPS), now: next, future: [] };
    });
  }, []);

  const undo = useCallback(() => {
    setHistory((h) => {
      if (!h || !h.past.length) return h;
      const now = h.past[h.past.length - 1]!;
      latest.current = now;
      dirty.current = true;
      lastChange.current = { at: 0, group: null };
      return { past: h.past.slice(0, -1), now, future: [h.now, ...h.future] };
    });
  }, []);

  const redo = useCallback(() => {
    setHistory((h) => {
      if (!h || !h.future.length) return h;
      const now = h.future[0]!;
      latest.current = now;
      dirty.current = true;
      lastChange.current = { at: 0, group: null };
      return { past: [...h.past, h.now].slice(-STEPS), now, future: h.future.slice(1) };
    });
  }, []);

  const flush = useCallback(async () => {
    if (saving.current) await saving.current;
    if (!dirty.current || !latest.current) return;
    const p = latest.current;
    dirty.current = false;
    setSave("saving");
    const run = (async () => {
      try {
        const saved = await saveProject(id, p, version.current);
        version.current = saved.version;
        qc.setQueryData(projectKey(id), saved);
        void qc.invalidateQueries({ queryKey: projectsKey });
        setSaveError(null);
        setSave(dirty.current ? "waiting" : "saved");
      } catch (e) {
        dirty.current = true;
        setSaveError(e);
        conflict.current = e instanceof ApiError && e.status === 409;
        setSave(conflict.current ? "conflict" : "error");
      }
    })();
    saving.current = run;
    await run;
    saving.current = null;
  }, [id, qc]);

  // Save a moment after each change, unless a conflict is waiting for an answer. A failed save
  // isn't retried on a timer: the next change tries again, or Try again does.
  const now = history?.now;
  useEffect(() => {
    if (!now || !dirty.current || conflict.current) return;
    setSave((s) => (s === "saving" ? s : "waiting"));
    const t = setTimeout(() => void flush(), SAVE_MS);
    return () => clearTimeout(t);
  }, [now, flush]);

  // Leaving the page saves what's waiting.
  useEffect(
    () => () => {
      if (dirty.current && !conflict.current && latest.current) void saveProject(id, latest.current, version.current).catch(() => undefined);
    },
    [id],
  );

  /** After a conflict: take the copy saved elsewhere, dropping this one's changes. */
  const takeSaved = useCallback(async () => {
    const fresh = await getProject(id);
    const p = projectOf(fresh);
    version.current = fresh.version;
    latest.current = p;
    dirty.current = false;
    conflict.current = false;
    qc.setQueryData(projectKey(id), fresh);
    setHistory({ past: [], now: p, future: [] });
    setSave("saved");
    setSaveError(null);
  }, [id, qc]);

  /** After a conflict: save this copy over the other. */
  const keepMine = useCallback(async () => {
    const fresh = await getProject(id);
    version.current = fresh.version;
    dirty.current = true;
    conflict.current = false;
    setSave("waiting");
    await flush();
  }, [id, flush]);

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
    takeSaved,
    keepMine,
    pending: () => dirty.current || save === "saving",
  };
}
