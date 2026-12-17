import { useEffect, useRef, useState } from "react";
import { Link } from "react-router";
import "./historyEditor.css";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api, type Playgroup } from "../api";
import { Button, Dialog, ErrorText, Field, Loading } from "../components/ui";

export interface HistorySnapshot {
  id: string;
  expected: string;
  playgroup_id: string | null;
  players: { seat: number; member_id: string | null; user_id: string | null; display_name: string | null; guest_name: string | null; ai_kind: string | null }[];
}
interface Choice { value: string; name: string; member?: { user_id: string | null; guest_name: string | null } }

/** One correction path for a table's recorded players and for assigning a page of old games. */
type EditorProps = { ids: string[]; onClose: () => void; onSaved?: () => void };
export function HistoryEditor(props: EditorProps) {
  return <CorrectionForm key={JSON.stringify(props.ids)} {...props} />;
}

function CorrectionForm({ ids, onClose, onSaved }: EditorProps) {
  const qc = useQueryClient();
  const [instance] = useState(() => crypto.randomUUID());
  const [load, setLoad] = useState(0);
  const [frozen, setFrozen] = useState<{ games: HistorySnapshot[] } | null>(null);
  const snapshots = useQuery({ queryKey: ["history-edit", ids, instance, load], queryFn: ({ signal }) => api<{ games: HistorySnapshot[] }>(`/api/games/history/manage?ids=${encodeURIComponent(ids.join(","))}`, { signal }), staleTime: Infinity, gcTime: 0, refetchOnWindowFocus: false, refetchOnReconnect: false });
  useEffect(() => { if (!frozen && snapshots.data && !snapshots.isFetching) setFrozen(structuredClone(snapshots.data)); }, [frozen, snapshots.data, snapshots.isFetching]);
  const groups = useQuery({ queryKey: ["playgroups"], queryFn: ({ signal }) => api<Playgroup[]>("/api/playgroups", { signal }) });
  const [destination, setDestination] = useState<string | null>(null);
  const [choices, setChoices] = useState<Record<number, Choice>>({});
  const operation = useRef<{ body: string; id: string } | null>(null);
  const single = frozen?.games.length === 1 ? frozen.games[0] : undefined;
  const target = destination ?? single?.playgroup_id ?? "";
  const group = groups.data?.find((g) => g.id === target);
  const changed = Object.keys(choices).length > 0 || (destination !== null && frozen?.games.some((g) => (g.playgroup_id ?? "") !== destination));
  const save = useMutation({
    mutationFn: async () => {
      const games = frozen!.games.map((g) => ({ id: g.id, expected: g.expected, playgroup_id: destination ?? g.playgroup_id ?? "", players: single ? Object.entries(choices).map(([seat, c]) => ({ seat: Number(seat), member_id: c.value.startsWith("member:") ? c.value.slice(7) : null, guest_name: c.value === "guest" ? c.name.trim() : null, expected_user_id: c.member?.user_id ?? null, expected_guest_name: c.member?.guest_name ?? null })) : [] }));
      const body = JSON.stringify(games);
      // A retry after a lost response reuses the same operation, even though the first save may have committed.
      if (operation.current?.body !== body) operation.current = { body, id: crypto.randomUUID() };
      return api("/api/games/history/manage", { method: "POST", json: { op_id: operation.current.id, games } });
    },
    onSuccess: () => {
      for (const key of ["games", "game", "stats", "deck-results", "history-edit"]) void qc.invalidateQueries({ queryKey: [key] });
      onSaved?.();
      onClose();
    },
  });
  const reload = () => { setDestination(null); setChoices({}); operation.current = null; save.reset(); setFrozen(null); setLoad((n) => n + 1); void groups.refetch(); };
  return <Dialog title={ids.length === 1 ? "Playgroup and players" : `Assign ${ids.length} games`} onClose={onClose}>
    <div className="stack">
    <p>Only games you recorded can be changed. Results and the original event history stay intact.</p>
    <ErrorText error={snapshots.error ?? groups.error} retry={reload} />
    {(!frozen && !snapshots.isError || groups.isPending) && <Loading>Loading saved games…</Loading>}
    {frozen && groups.data && <form onSubmit={(e) => { e.preventDefault(); save.mutate(); }}>
      <fieldset disabled={save.isPending} className="history-edit-fields">
        <Field label="Playgroup"><select value={destination ?? (single ? target : "choose")} onChange={(e) => { setDestination(e.target.value); setChoices({}); }}>
          {!single && <option value="choose" disabled>Choose a playgroup</option>}
          <option value="">No playgroup</option>
          {target && !group && single && <option value={target} disabled>Current playgroup (unavailable)</option>}
          {groups.data.map((g) => <option key={g.id} value={g.id}>{g.name}</option>)}
        </select></Field>
        {destination && frozen.games.some((g) => g.playgroup_id !== destination) && <p className="dim">These games will be visible to members of the selected playgroup.</p>}
        {single ? single.players.filter((p) => !p.ai_kind).map((p) => {
          const choice = choices[p.seat];
          return <div key={p.seat}>
            <Field label={`Seat ${p.seat + 1}: ${p.display_name ?? p.guest_name ?? "Unnamed player"}`}><select value={choice?.value ?? "keep"} onChange={(e) => setChoices((old) => {
              const next = { ...old };
              if (e.target.value === "keep") delete next[p.seat];
              else {
                const member = group?.members.find((m) => `member:${m.id}` === e.target.value);
                next[p.seat] = { value: e.target.value, name: p.display_name ?? p.guest_name ?? "", member: member ? { user_id: member.user_id, guest_name: member.guest_name } : undefined };
              }
              return next;
            })}>
              <option value="keep">Keep recorded player</option>
              {group?.members.map((m) => <option key={m.id} value={`member:${m.id}`}>{m.display_name}{m.user_id ? "" : " (guest)"}</option>)}
              <option value="guest">Name a different guest</option>
            </select></Field>
            {choice?.value === "guest" && <Field label={`Guest name for seat ${p.seat + 1}`}><input required maxLength={60} value={choice.name} onChange={(e) => setChoices((old) => ({ ...old, [p.seat]: { ...choice, name: e.target.value } }))} /></Field>}
          </div>;
        }) : <p className="dim">Player identities stay as recorded. Open an individual game to correct its players.</p>}
        {single && <p className="dim">Choose a group member to link a recorded guest to their account. {group ? <Link to={`/group?playgroup=${encodeURIComponent(group.id)}`} onClick={onClose}>Manage {group.name} members</Link> : "Choose a playgroup to pick its members."}</p>}
        <div className="row"><Button type="submit" variant="primary" disabled={!changed}>{save.isPending ? "Saving…" : "Save changes"}</Button><Button onClick={onClose}>Cancel</Button></div>
      </fieldset>
      <ErrorText error={save.error} />
      {save.isError && <Button onClick={reload}>Reload games</Button>}
    </form>}
    </div>
  </Dialog>;
}
