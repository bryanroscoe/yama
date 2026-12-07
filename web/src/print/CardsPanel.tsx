// The project's cards: adding them (a pasted list, one of your decks, an MPC Autofill order.xml,
// your own pictures) and each line with its copies and pictures.
import { useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { cardsFromMpcXml, MAX_COPIES, parseMpcXml, type ImageRef, type PrintCard, type PrintProject } from "@yama/core/print";
import { useRef, useState } from "react";
import { api, type DeckSummary, type DeckView } from "../api";
import { ActionBar, Button, Details, EmptyState, ErrorText, Field, StatusPill } from "../components/ui";
import { seedMpc } from "./ArtPicker";
import { addLines, fillPictures, linesFor, linesFromText, newLineId } from "./fill";
import { putUpload, sourceLine } from "./images";
import { PrintImage } from "./PrintImage";

type Change = (f: (p: PrintProject) => PrintProject, group?: string | null) => void;

/** The lines a deck prints: its commanders and main deck (not its sideboard or Considering). */
export async function deckLines(deckId: string, signal?: AbortSignal): Promise<PrintCard[]> {
  const d = await api<DeckView>(`/api/decks/${encodeURIComponent(deckId)}`, { signal });
  const wanted = d.cards.filter((c) => c.board === "commander" || c.board === "main");
  return linesFor(
    wanted.map((c) => ({
      count: c.qty,
      name: c.name,
      set: c.printing?.set_code ?? undefined,
      number: c.printing?.collector_number ?? undefined,
    })),
  );
}

/** Lines, with their pictures chosen, added to the project. */
export async function addCards(change: Change, project: PrintProject, lines: PrintCard[], qc?: QueryClient) {
  const { cards, mpc } = await fillPictures(lines, project.settings.prefer, !project.back);
  if (qc) seedMpc(qc, mpc);
  change((p) => {
    const next = addLines(p, cards);
    // A first card back: MPC Autofill's first, unless one is already chosen.
    return !next.back && mpc?.cardbacks[0] ? { ...next, back: { src: "mpc", id: mpc.cardbacks[0].id, name: mpc.cardbacks[0].name, source: mpc.cardbacks[0].source, dpi: mpc.cardbacks[0].dpi } } : next;
  });
}

function AddCards({ project, change }: { project: PrintProject; change: Change }) {
  const [text, setText] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [note, setNote] = useState<string | null>(null);
  const [deck, setDeck] = useState("");
  const xml = useRef<HTMLInputElement>(null);
  const pics = useRef<HTMLInputElement>(null);
  const decks = useQuery({ queryKey: ["decks"], queryFn: ({ signal }) => api<DeckSummary[]>("/api/decks", { signal }) });
  const qc = useQueryClient();

  const work = async (what: string, f: () => Promise<string | null>) => {
    setBusy(what);
    setError(null);
    setNote(null);
    try {
      setNote(await f());
    } catch (e) {
      setError(e);
    } finally {
      setBusy(null);
    }
  };
  const added = (lines: PrintCard[]) => {
    const n = lines.reduce((k, c) => k + c.count, 0);
    return `Added ${n} ${n === 1 ? "card" : "cards"}.`;
  };

  return (
    <div className="pp-add">
      <Field label="Paste a list">
        <textarea
          rows={6}
          value={text}
          onChange={(e) => setText(e.target.value)}
          placeholder={"1 Sol Ring\n4 Lightning Bolt\nDelver of Secrets\n1 Treasure"}
          spellCheck={false}
        />
      </Field>
      <ActionBar>
        <Button
          variant="primary"
          disabled={!!busy || !text.trim()}
          onClick={() =>
            void work("Finding pictures", async () => {
              const lines = await linesFromText(text);
              if (!lines.length) return "No cards in that list.";
              await addCards(change, project, lines, qc);
              setText("");
              return added(lines);
            })
          }
        >
          {busy === "Finding pictures" ? "Finding pictures…" : "Add cards"}
        </Button>
      </ActionBar>
      <p className="small dim">One card a line, as Moxfield, Archidekt or Arena write them: "1 Sol Ring", "Sol Ring x2", a bare name. Tokens and double-faced cards work too.</p>

      <div className="pp-from-deck">
        <Field label="Or one of your decks">
          <select value={deck} onChange={(e) => setDeck(e.target.value)} disabled={!!busy}>
            <option value="">Choose a deck</option>
            {(decks.data ?? []).map((d) => (
              <option key={d.id} value={d.id}>
                {d.name}
              </option>
            ))}
          </select>
        </Field>
        <Button
          disabled={!deck || !!busy}
          onClick={() =>
            void work("Adding the deck", async () => {
              const lines = await deckLines(deck);
              await addCards(change, project, lines, qc);
              setDeck("");
              return added(lines);
            })
          }
        >
          {busy === "Adding the deck" ? "Adding it…" : "Add the deck"}
        </Button>
      </div>

      <ActionBar>
        <input
          ref={xml}
          type="file"
          accept=".xml,text/xml,application/xml"
          aria-label="MPC Autofill order.xml"
          hidden
          onChange={(e) => {
            const f = e.target.files?.[0];
            e.target.value = "";
            if (!f) return;
            void work("Reading order.xml", async () => {
              const order = parseMpcXml(await f.text());
              if (!order) return "That isn't an MPC Autofill order.xml.";
              const lines = cardsFromMpcXml(order, newLineId);
              // Its names come from MPC Autofill's search words: look each up for its card's own name and details.
              const found = await linesFor(lines.map((l) => ({ count: l.count, name: l.name })));
              const merged = lines.map((l, i) => {
                const r = found[i];
                return r && r.oracleId ? { ...r, id: l.id, count: l.count, front: l.front, back: l.back ?? r.back } : l;
              });
              change((p) => {
                const next = addLines(p, merged);
                return !next.back && order.cardback ? { ...next, back: { src: "mpc", id: order.cardback } } : next;
              });
              return added(merged);
            });
          }}
        />
        <Button variant="outline" size="small" disabled={!!busy} onClick={() => xml.current?.click()}>
          Import order.xml
        </Button>
        <input
          ref={pics}
          type="file"
          accept="image/png,image/jpeg,image/webp"
          multiple
          aria-label="Your own pictures"
          hidden
          onChange={(e) => {
            const files = [...(e.target.files ?? [])];
            e.target.value = "";
            if (!files.length) return;
            void work("Reading pictures", async () => {
              const lines: PrintCard[] = [];
              for (const f of files) {
                const key = await putUpload(f, f.name);
                // Named after the file for you; a shared project shows it as a custom card, since a file name can say anything.
                lines.push({ id: newLineId(), name: f.name.replace(/\.[a-z0-9]+$/i, "").slice(0, 150) || "Card", nameFromFile: true, count: 1, front: { src: "upload", key, name: f.name } });
              }
              change((p) => addLines(p, lines));
              return `${added(lines)} Your pictures stay in this browser.`;
            });
          }}
        />
        <Button variant="outline" size="small" disabled={!!busy} onClick={() => pics.current?.click()}>
          Upload pictures
        </Button>
      </ActionBar>
      {note && <p className="small" role="status">{note}</p>}
      {!!error && <ErrorText error={error} small />}
    </div>
  );
}

function Line({ card, index, total, change, onPick, project }: { card: PrintCard; index: number; total: number; change: Change; onPick: (card: PrintCard, face: "front" | "back") => void; project: PrintProject }) {
  const edit = (f: (c: PrintCard) => PrintCard, group: string | null = null) => change((p) => ({ ...p, cards: p.cards.map((c) => (c.id === card.id ? f(c) : c)) }), group);
  const move = (by: number) =>
    change((p) => {
      const cards = [...p.cards];
      const [c] = cards.splice(index, 1);
      cards.splice(Math.max(0, Math.min(cards.length, index + by)), 0, c!);
      return { ...p, cards };
    });
  const back: ImageRef | null = card.back ?? null;
  return (
    <li className="pp-line">
      <Button className="pp-line-pic" onClick={() => onPick(card, "front")} title="Change its picture">
        <PrintImage image={card.front} name={card.name} />
      </Button>
      {(card.backName || card.back) && (
        <Button className="pp-line-pic is-back" onClick={() => onPick(card, "back")} title="Change its back">
          <PrintImage image={back} name={card.backName ?? "Back"} />
        </Button>
      )}
      <span className="pp-line-text">
        <b>{card.name}</b>
        {card.backName && <span className="small dim">Back: {card.backName}</span>}
        <span className="small dim">{card.front ? sourceLine(card.front) : <><StatusPill tone="warn">Check</StatusPill> No picture</>}</span>
        {card.backName && !card.back && (
          <span className="small">
            <StatusPill tone="warn">Check</StatusPill> No picture for its back face
          </span>
        )}
      </span>
      <span className="pp-line-count">
        <Button size="small" variant="quiet" aria-label={`One fewer ${card.name}`} disabled={card.count <= 1} onClick={() => edit((c) => ({ ...c, count: c.count - 1 }), `count-${card.id}`)}>
          −
        </Button>
        <span aria-label={`${card.count} copies`}>{card.count}</span>
        <Button size="small" variant="quiet" aria-label={`One more ${card.name}`} disabled={card.count >= MAX_COPIES} onClick={() => edit((c) => ({ ...c, count: c.count + 1 }), `count-${card.id}`)}>
          +
        </Button>
      </span>
      <Details label="More" className="pp-line-more">
        <Field label="Name">
          <input value={card.name} maxLength={150} onChange={(e) => edit((c) => ({ ...c, name: e.target.value || " ", nameFromFile: undefined }), `name-${card.id}`)} />
        </Field>
        <Field label="Bleed">
          <select value={card.bleed == null ? "" : String(card.bleed)} onChange={(e) => edit((c) => ({ ...c, bleed: e.target.value === "" ? null : Number(e.target.value) }))}>
            <option value="">The sheet's ({project.settings.bleed} mm)</option>
            <option value="0">None: cut on the card's edge</option>
          </select>
        </Field>
        <ActionBar>
          {!card.backName && (
            <Button size="small" variant="quiet" onClick={() => onPick(card, "back")}>
              {card.back ? "Change its own back" : "Give it its own back"}
            </Button>
          )}
          {!card.backName && card.back && (
            <Button size="small" variant="quiet" onClick={() => edit((c) => ({ ...c, back: null }))}>
              Use the card back
            </Button>
          )}
          <Button size="small" variant="quiet" disabled={index === 0} onClick={() => move(-1)}>
            Move up
          </Button>
          <Button size="small" variant="quiet" disabled={index === total - 1} onClick={() => move(1)}>
            Move down
          </Button>
          <Button size="small" variant="quiet" onClick={() => change((p) => ({ ...p, cards: [...p.cards.slice(0, index + 1), { ...card, id: newLineId() }, ...p.cards.slice(index + 1)] }))}>
            Duplicate
          </Button>
          <Button size="small" variant="quiet" danger onClick={() => change((p) => ({ ...p, cards: p.cards.filter((c) => c.id !== card.id) }))}>
            Remove
          </Button>
        </ActionBar>
      </Details>
    </li>
  );
}

export function CardsPanel({ project, change, onPick }: { project: PrintProject; change: Change; onPick: (card: PrintCard, face: "front" | "back") => void }) {
  const [filter, setFilter] = useState("");
  const shown = project.cards.map((c, i) => ({ c, i })).filter(({ c }) => !filter.trim() || c.name.toLowerCase().includes(filter.trim().toLowerCase()));
  return (
    <div className="pp-cards">
      <Details label="Add cards" className="pp-group" open={!project.cards.length}>
        <AddCards project={project} change={change} />
      </Details>
      {project.cards.length > 0 && (
        <Field label="Find a card">
          <input type="search" value={filter} onChange={(e) => setFilter(e.target.value)} />
        </Field>
      )}
      {!project.cards.length ? (
        <EmptyState variant="compact">No cards yet. Paste a list, add one of your decks or upload your own pictures.</EmptyState>
      ) : (
        <ul className="pp-lines">
          {shown.map(({ c, i }) => (
            <Line key={c.id} card={c} index={i} total={project.cards.length} change={change} onPick={onPick} project={project} />
          ))}
        </ul>
      )}
    </div>
  );
}
