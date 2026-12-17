// Recording a finished batch of a done project in the collection, as proxies (print/batch.rs).
// Only on this explicit confirm: marking done or printing records nothing. The batch id is made
// once per opening, so a double click or a retried send adds it once; a project with a batch
// recorded asks for a tick before another.
import { fmtDate } from "@yama/core";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { api, containerOption, type Container } from "../api";
import { ActionBar, Button, CheckRow, Dialog, ErrorText, Field, Loading } from "../components/ui";
import { batchesKey, listBatches, recordBatch, type Batch } from "./api";
import { newLineId } from "./fill";

const MAX_SETS = 100;

function readSets(text: string): number | null {
  if (!/^\d+$/.test(text.trim())) return null;
  const n = Number(text.trim());
  return n >= 1 && n <= MAX_SETS ? n : null;
}

const place = (b: Pick<Batch, "container_id" | "container_name">) => b.container_name ?? (b.container_id ? "a deleted container" : "Not filed");

export function BatchDialog({ projectId, version, saved, onClose }: { projectId: string; version: number; saved: boolean; onClose: () => void }) {
  const qc = useQueryClient();
  const [batchId] = useState(newLineId);
  const [setsText, setSetsText] = useState("1");
  const [container, setContainer] = useState("");
  const [another, setAnother] = useState(false);
  const sets = readSets(setsText);
  const preview = useQuery({
    queryKey: batchesKey(projectId, sets ?? 1, version),
    queryFn: ({ signal }) => listBatches(projectId, sets ?? 1, signal),
  });
  const containers = useQuery({ queryKey: ["containers"], queryFn: ({ signal }) => api<Container[]>("/api/containers", { signal }) });
  const record = useMutation({
    mutationFn: () => recordBatch(projectId, { batch_id: batchId, sets: sets!, container_id: container || null, version: preview.data!.preview.version, seen: preview.data!.batches.length }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["print-batches", projectId] });
      void qc.invalidateQueries({ queryKey: ["containers"] });
      void qc.invalidateQueries({ queryKey: ["collection"] });
    },
  });
  const p = preview.data?.preview;
  const before = (preview.data?.batches ?? []).filter((b) => b.id !== record.data?.batch.id);
  const done = record.data?.batch;
  // Not while a cached answer is being checked again: a batch recorded meanwhile must show first.
  const ready = !!p && !preview.isFetching && sets !== null && saved && p.status === "done" && p.copies > 0 && (!before.length || another) && !done;

  return (
    <Dialog title="Add to collection" onClose={onClose}>
      <div className="stack">
      {done ? (
        <>
          <p role="status">
            Added {done.copies} {done.copies === 1 ? "proxy" : "proxies"} to {place(done)}.
          </p>
          <ActionBar>
            <Button variant="primary" onClick={onClose}>
              Close
            </Button>
          </ActionBar>
        </>
      ) : (
        <>
          <Field label="Sets finished" error={sets === null ? `A whole number from 1 to ${MAX_SETS}` : undefined}>
            <input inputMode="numeric" value={setsText} onChange={(e) => setSetsText(e.target.value)} />
          </Field>
          <Field label="Put them in">
            <select value={container} onChange={(e) => setContainer(e.target.value)}>
              <option value="">Not filed</option>
              {(containers.data ?? []).map((c) => (
                <option key={c.id} value={c.id}>
                  {containerOption(c)}
                </option>
              ))}
            </select>
          </Field>
          {preview.isPending && <Loading small />}
          {preview.error && <ErrorText error={preview.error} small />}
          {p && (
            <>
              <p>
                {p.copies} {p.copies === 1 ? "proxy" : "proxies"}:
              </p>
              <ul className="pp-batch-lines small">
                {p.lines.map((l) => (
                  <li key={l.scryfall_id}>
                    {l.qty} {l.name}{" "}
                    <span className="dim">
                      {l.set.toUpperCase()} #{l.number}
                      {l.exact ? "" : ", reference printing"}
                    </span>
                  </li>
                ))}
              </ul>
              {!!p.skipped.length && <p className="small dim">Not added, no card to file them under: {p.skipped.map((s) => `${s.qty} ${s.name}`).join(", ")}.</p>}
              {p.status !== "done" && <p className="small">Mark the project done first.</p>}
            </>
          )}
          {!!before.length && (
            <>
              <p className="small">
                Already added:{" "}
                {before.map((b) => `${b.sets} ${b.sets === 1 ? "set" : "sets"} on ${fmtDate(b.created_at)} (${b.copies}, ${place(b)})`).join("; ")}.
              </p>
              <CheckRow checked={another} onChange={(e) => setAnother(e.target.checked)}>
                This is another finished batch
              </CheckRow>
            </>
          )}
          {!saved && <p className="small dim">Changes not saved yet.</p>}
          {record.error && <ErrorText error={record.error} small />}
          <ActionBar>
            <Button variant="primary" disabled={!ready || record.isPending} onClick={() => record.mutate()}>
              {p && sets !== null ? `Add ${p.copies} ${p.copies === 1 ? "proxy" : "proxies"}` : "Add"}
            </Button>
            <Button variant="quiet" onClick={onClose}>
              Cancel
            </Button>
          </ActionBar>
        </>
      )}
      </div>
    </Dialog>
  );
}
