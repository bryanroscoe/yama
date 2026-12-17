// `/print/custom`: your custom proxy card library. Create custom cards from scratch or reskin real
// Magic cards, group them by deck (e.g. Berserk), import/export portable `.yama.zip` packs (recipes
// plus local artwork), or turn a group straight into a print project at 1200 dpi.
import { fmtDate } from "@yama/core";
import { backFromSetting, cleanSettings, newProject, type CustomCard, type PrintCard } from "@yama/core/print";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { Link, useNavigate } from "react-router";
import { HelpPopover } from "../components/HelpPopover";
import { ActionBar, BackLink, Button, ButtonLink, Dialog, EmptyState, ErrorText, Field, Loading, PageHeader, StatusPill } from "../components/ui";
import { saveFile } from "../download";
import { getDefaults, projectsKey, saveProject } from "./api";
import {
  customCardDetailPrefix,
  customCardKey,
  customCardsKey,
  deleteCustomCard,
  exportCustomPack,
  importCustomPack,
  invalidateCustomPreview,
  listCustomCards,
  saveCustomCard,
} from "./customApi";
import { newLineId } from "./fill";
import { syncCustomCardsToScanner, syncOneCustomCard } from "./customScanSync";
import { PrintImage } from "./PrintImage";
import "./print.css";

const safeFile = (s: string) => s.replace(/[\\/:*?"<>|]+/g, "").trim() || "custom-cards";

export function CustomCards() {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const q = useQuery({ queryKey: customCardsKey, queryFn: ({ signal }) => listCustomCards({ signal }) });
  const [group, setGroup] = useState("all");
  const [search, setSearch] = useState("");
  const [deleting, setDeleting] = useState<CustomCard | null>(null);
  const [busyNote, setBusyNote] = useState<string | null>(null);
  const [actionError, setActionError] = useState<unknown>(null);
  const [syncing, setSyncing] = useState(false);
  const packInput = useRef<HTMLInputElement>(null);

  const remove = useMutation({
    mutationFn: (id: string) => deleteCustomCard(id),
    onSuccess: (_res, id) => {
      setDeleting(null);
      invalidateCustomPreview(id);
      qc.removeQueries({ queryKey: customCardKey(id) });
      void qc.invalidateQueries({ queryKey: customCardsKey });
    },
  });

  const duplicate = useMutation({
    mutationFn: (card: CustomCard) => {
      const copyId = newLineId();
      return saveCustomCard(copyId, { ...card.spec, name: `${card.spec.name} (copy)` }, 0);
    },
    onSuccess: (saved) => {
      void qc.invalidateQueries({ queryKey: customCardsKey });
      void syncOneCustomCard(saved);
    },
  });

  const makePrint = useMutation({
    mutationFn: async (cards: CustomCard[]) => {
      const title = group !== "all" && group !== "" ? `${group} custom proxies` : "Custom card proxies";
      const p = newProject(title);
      try {
        const d = await getDefaults();
        if (d.settings) p.settings = cleanSettings(d.settings);
        p.back = backFromSetting(p.settings.cardBack);
      } catch {
        // Yama's defaults.
      }
      const lines: PrintCard[] = cards.map((c) => ({
        id: newLineId(),
        name: c.real_name || c.name,
        count: 1,
        oracleId: c.oracle_id ?? null,
        ...(c.oracle_id ? {} : { nameFromFile: true }),
        front: { src: "custom", id: c.id, rev: c.version, name: c.name },
        type: c.spec.typeLine || undefined,
      }));
      const id = newLineId();
      await saveProject(id, { ...p, cards: lines }, 0);
      return id;
    },
    onSuccess: (id) => {
      void qc.invalidateQueries({ queryKey: projectsKey });
      navigate(`/print/${id}`);
    },
  });

  const all = q.data?.cards ?? [];
  const groups = [...new Set(all.map((c) => c.group_name).filter(Boolean))].sort((a, b) => a.localeCompare(b));
  const needle = search.trim().toLowerCase();
  const shown = all.filter((c) => {
    if (group !== "all" && c.group_name !== group) return false;
    if (!needle) return true;
    return [c.name, c.real_name ?? "", c.group_name, c.spec.typeLine].join(" ").toLowerCase().includes(needle);
  });

  const handleImportPack = async (file: File) => {
    setActionError(null);
    setBusyNote("Importing custom card pack…");
    try {
      const res = await importCustomPack(file);
      qc.removeQueries({ queryKey: customCardDetailPrefix });
      for (const c of res.cards) qc.setQueryData(customCardKey(c.id), c);
      await qc.invalidateQueries({ queryKey: customCardsKey });
      const parts = [
        res.imported > 0 ? `Imported ${res.imported} custom ${res.imported === 1 ? "card" : "cards"}` : null,
        res.kept > 0 ? `kept ${res.kept} existing ${res.kept === 1 ? "card" : "cards"} unchanged` : null,
        `loaded ${res.artLoaded} artwork ${res.artLoaded === 1 ? "file" : "files"}`,
      ].filter(Boolean);
      setBusyNote(`${parts.join(", ")}${res.missingArt ? ` (${res.missingArt} art files not in the pack)` : ""}.`);
      if (res.cards.length > 0) {
        void syncCustomCardsToScanner(res.cards).catch((e) => console.warn("Couldn't sync imported custom cards to scanner", e));
      }
    } catch (e) {
      qc.removeQueries({ queryKey: customCardDetailPrefix });
      void qc.invalidateQueries({ queryKey: customCardsKey });
      setBusyNote(null);
      setActionError(e);
    }
  };

  const handleExportPack = async () => {
    if (!shown.length) return;
    setActionError(null);
    setBusyNote("Building custom card pack…");
    try {
      const label = group !== "all" ? group : "Yama custom cards";
      const { blob, missingArt } = await exportCustomPack(shown, label);
      await saveFile(blob, `${safeFile(label)}.yama.zip`);
      setBusyNote(
        `Exported ${shown.length} ${shown.length === 1 ? "card" : "cards"}${missingArt ? ` (${missingArt} uploaded art files weren't in this browser)` : ""}.`,
      );
    } catch (e) {
      setBusyNote(null);
      setActionError(e);
    }
  };

  const handleSyncScanner = async () => {
    if (!shown.length || syncing) return;
    setActionError(null);
    setSyncing(true);
    setBusyNote(`Syncing ${shown.length} custom ${shown.length === 1 ? "card" : "cards"} to scanner…`);
    try {
      const res = await syncCustomCardsToScanner(shown, {
        onProgress: (done, total) => setBusyNote(`Syncing to scanner (${done}/${total})…`),
      });
      const notes = [`Synced ${res.synced} ${res.synced === 1 ? "card" : "cards"} to scanner`];
      if (res.skipped) notes.push(`${res.skipped} skipped`);
      if (res.failed) notes.push(`${res.failed} failed`);
      setBusyNote(`${notes.join(", ")}.`);
    } catch (e) {
      setBusyNote(null);
      setActionError(e);
    } finally {
      setSyncing(false);
    }
  };

  return (
    <main className="page cc-library">
      <BackLink to="/print" label="Back to print projects" text="Print proxies" />
      <PageHeader
        title="Custom cards"
        actions={
          <ActionBar>
            <HelpPopover label="Custom cards">
              <p>
                Design custom proxies or reskin real Magic cards with your own art, nickname bars, and frames. Print them straight into any print project at native 1200 dpi with
                bleed, or share a set between devices with a .yama.zip pack.
              </p>
            </HelpPopover>
            <input
              ref={packInput}
              type="file"
              accept=".zip,application/zip"
              aria-label="Import custom card pack"
              hidden
              onChange={(e) => {
                const f = e.target.files?.[0];
                e.target.value = "";
                if (f) void handleImportPack(f);
              }}
            />
            <Button variant="outline" size="small" onClick={() => packInput.current?.click()}>
              Import pack
            </Button>
            {shown.length > 0 && (
              <Button variant="outline" size="small" disabled={syncing} onClick={() => void handleSyncScanner()}>
                {syncing ? "Syncing…" : "Sync to scanner"}
              </Button>
            )}
            {shown.length > 0 && (
              <Button variant="outline" size="small" onClick={() => void handleExportPack()}>
                Export pack
              </Button>
            )}
            {shown.length > 0 && (
              <Button size="small" disabled={makePrint.isPending} onClick={() => makePrint.mutate(shown)}>
                {makePrint.isPending ? "Making project…" : `Print ${shown.length === all.length ? "all" : shown.length}`}
              </Button>
            )}
            <ButtonLink to={group !== "all" ? `/print/custom/new?group=${encodeURIComponent(group)}` : "/print/custom/new"} variant="primary">
              New custom card
            </ButtonLink>
          </ActionBar>
        }
      />

      {busyNote && (
        <p className="small" role="status">
          {busyNote}
        </p>
      )}
      {!!actionError && <ErrorText error={actionError} small />}
      {!!makePrint.error && <ErrorText error={makePrint.error} small />}
      {!!duplicate.error && <ErrorText error={duplicate.error} small />}

      {q.isPending ? (
        <Loading>Loading your custom cards…</Loading>
      ) : q.error ? (
        <ErrorText error={q.error} retry={() => void q.refetch()} />
      ) : !all.length ? (
        <EmptyState
          variant="panel"
          title="No custom cards yet"
          action={
            <ActionBar>
              <ButtonLink to="/print/custom/new" variant="primary">
                New custom card
              </ButtonLink>
              <Button variant="outline" onClick={() => packInput.current?.click()}>
                Import pack (.zip)
              </Button>
            </ActionBar>
          }
        >
          Make a custom card from scratch, reskin a real Magic card with your own art, or import a custom card pack.
        </EmptyState>
      ) : (
        <>
          <div className="cc-filters">
            <Field label="Find a custom card" className="cc-filter-search">
              <input type="search" value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Name, official card, type…" />
            </Field>
            {groups.length > 0 && (
              <Field label="Group">
                <select value={group} onChange={(e) => setGroup(e.target.value)}>
                  <option value="all">All ({all.length})</option>
                  {groups.map((g) => (
                    <option key={g} value={g}>
                      {g} ({all.filter((c) => c.group_name === g).length})
                    </option>
                  ))}
                </select>
              </Field>
            )}
          </div>

          {!shown.length ? (
            <EmptyState variant="compact">No custom cards match that filter.</EmptyState>
          ) : (
            <ul className="cc-grid">
              {shown.map((card) => (
                <li key={card.id} className="cc-card-tile">
                  <Link to={`/print/custom/${encodeURIComponent(card.id)}`} className="cc-card-link">
                    <PrintImage image={{ src: "custom", id: card.id, rev: card.version, name: card.name }} name={card.name} size="large" className="cc-card-preview" />
                    <span className="cc-card-meta">
                      <b>{card.name}</b>
                      {card.real_name && <span className="small dim">{card.real_name}</span>}
                      <span className="small dim cc-card-sub">
                        {card.group_name && <StatusPill>{card.group_name}</StatusPill>} Changed {fmtDate(card.updated_at)}
                      </span>
                    </span>
                  </Link>
                  <ActionBar align="between">
                    <Button size="small" variant="quiet" disabled={duplicate.isPending} onClick={() => duplicate.mutate(card)}>
                      Duplicate
                    </Button>
                    <Button size="small" variant="quiet" danger onClick={() => setDeleting(card)}>
                      Delete
                    </Button>
                  </ActionBar>
                </li>
              ))}
            </ul>
          )}
        </>
      )}

      {deleting && (
        <Dialog title={`Delete ${deleting.name}?`} onClose={() => setDeleting(null)} centered alert>
          <div className="stack">
          <p>The custom card recipe goes for good. Any print project pointing at it will show it as missing until you pick another picture.</p>
          {!!remove.error && <ErrorText error={remove.error} small />}
          <ActionBar align="end">
            <Button variant="quiet" onClick={() => setDeleting(null)}>
              Keep it
            </Button>
            <Button variant="destructive" disabled={remove.isPending} onClick={() => remove.mutate(deleting.id)}>
              Delete
            </Button>
          </ActionBar>
          </div>
        </Dialog>
      )}
    </main>
  );
}
