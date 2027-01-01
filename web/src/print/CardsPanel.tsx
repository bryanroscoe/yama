// The project's cards: adding them (a pasted list, one of your decks, an MPC Autofill order.xml,
// your own pictures) and each line with its copies and pictures.
import { useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import {
  backFromSetting,
  cardReprintState,
  cardsFromMpcXml,
  clearReprints,
  grid,
  MAX_CARDS,
  MAX_COPIES,
  paginate,
  parseMpcXml,
  reprintCounts,
  reprintPartWords,
  reprintProject,
  setCardCount,
  setCardReprintPart,
  setCardReprints,
  stepCardReprint,
  toggleCardReprint,
  twoCardsPerDfc,
  type ImageRef,
  type PrintCard,
  type PrintProject,
  type ReprintPart,
} from "@yama/core/print";
import { useEffect, useRef, useState } from "react";
import { api, type DeckSummary, type DeckView } from "../api";
import { ActionBar, Button, Details, EmptyState, ErrorText, Field, Segmented, StatusPill } from "../components/ui";
import { seedMpc } from "./ArtPicker";
import { customCardsKey, listCustomCards } from "./customApi";
import { CustomCardDialog } from "./CustomCardStudio";
import { addLines, fillPictures, linesFor, linesFromText, newLineId } from "./fill";
import { putUpload, sourceLine, uploadDpi } from "./images";
import { PrintImage } from "./PrintImage";
import { QualityLine, QualityPill, StampPill } from "./Quality";
import { reprintPartOptions } from "./reprintParts";
import { ZoomButton, ZoomDialog } from "./Zoom";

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

/** The copies `lines` hold. */
const copiesOf = (lines: PrintCard[]) => lines.reduce((k, c) => k + c.count, 0);

/** What adding said: how many copies went in, and any that didn't fit. */
export function addedWords(wanted: number, added: number): string {
  const said = `Added ${added} ${added === 1 ? "card" : "cards"}.`;
  return added < wanted ? `${said} ${wanted - added} more didn't fit: a project holds ${MAX_CARDS} lines of up to ${MAX_COPIES} copies.` : said;
}

/**
 * Lines, with their pictures chosen, added to the project. Says how many went in; when MPC
 * Autofill didn't answer, the lines still go in with Scryfall's pictures where Yama has them.
 */
export async function addCards(change: Change, project: PrintProject, lines: PrintCard[], qc?: QueryClient): Promise<string> {
  // MPC Autofill's card backs too when there's none yet, or the default one's details are missing.
  const wantBacks = !project.back || (project.back.src === "mpc" && project.back.dpi == null && project.back.id === project.settings.cardBack);
  const { cards, mpc, mpcError } = await fillPictures(lines, project.settings, wantBacks);
  if (qc) seedMpc(qc, mpc);
  const { added } = addLines(project, cards);
  change((p) => {
    const { added: _, ...next } = addLines(p, cards);
    // A first card back, unless one is already chosen: the one the settings name (the default
    // profile's), else MPC Autofill's first. A project made with its default back gets that back's
    // details (maker, resolution) once MPC Autofill has answered.
    if (next.back?.src === "mpc" && next.back.id === next.settings.cardBack && next.back.dpi == null) {
      const known = backFromSetting(next.settings.cardBack, mpc?.cardbacks);
      return known ? { ...next, back: known } : next;
    }
    if (next.back) return next;
    const mine = backFromSetting(next.settings.cardBack, mpc?.cardbacks);
    const first = mpc?.cardbacks[0];
    const back: ImageRef | null = mine ?? (first ? { src: "mpc", id: first.id, name: first.name, source: first.source, dpi: first.dpi } : null);
    return back ? { ...next, back } : next;
  });
  const said = addedWords(copiesOf(lines), added);
  return mpcError ? `${said} MPC Autofill didn't answer, so these have Scryfall's pictures where Yama has them: change any later.` : said;
}

function AddCards({ project, change }: { project: PrintProject; change: Change }) {
  const [text, setText] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [note, setNote] = useState<string | null>(null);
  const [deck, setDeck] = useState("");
  const [makingCustom, setMakingCustom] = useState(false);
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
              const said = await addCards(change, project, lines, qc);
              setText("");
              return said;
            })
          }
        >
          {busy === "Finding pictures" ? "Finding pictures…" : "Add cards"}
        </Button>
      </ActionBar>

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
              const said = await addCards(change, project, lines, qc);
              setDeck("");
              return said;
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
              // The order's backs stay as it has them: a slot's own back as that card's back (a
              // double-faced card's back face when the card has one), and the order's card back
              // on every other card even when this project's card back is another.
              const ownBack = !!order.cardback && !!project.back && !(project.back.src === "mpc" && project.back.id === order.cardback);
              let odd = 0;
              const merged = lines.map((l, i) => {
                const r = found[i];
                const base: PrintCard = r && r.oracleId ? { ...r, id: l.id, count: l.count, front: l.front } : { ...l };
                delete base.backName;
                delete base.back;
                if (l.back) {
                  base.back = l.back;
                  if (r?.backName) {
                    base.backName = r.backName;
                    // An order lists every card printed. When this project prints two of each
                    // double-faced copy, two of the order's cards are one copy here.
                    // An odd one gets its pair rather than being left out, and the note says so.
                    if (project.settings.dfcBacks === "pair") {
                      base.count = Math.ceil(l.count / 2);
                      odd += l.count % 2;
                    }
                  }
                } else if (ownBack) {
                  base.back = { src: "mpc", id: order.cardback! };
                }
                if (l.token) base.token = true;
                return base;
              });
              const { added } = addLines(project, merged);
              change((p) => {
                const { added: _, ...next } = addLines(p, merged);
                return !next.back && order.cardback ? { ...next, back: { src: "mpc", id: order.cardback } } : next;
              });
              const said = addedWords(copiesOf(merged), added);
              return odd ? `${said} This project prints double-faced cards in pairs, so ${odd} more ${odd === 1 ? "prints" : "print"} than the order had.` : said;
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
                const dpi = await uploadDpi(f, project.settings.cardW, project.settings.cardH);
                // Named after the file for you; a shared project shows it as a custom card, since a file name can say anything.
                lines.push({ id: newLineId(), name: f.name.replace(/\.[a-z0-9]+$/i, "").slice(0, 150) || "Card", nameFromFile: true, count: 1, front: { src: "upload", key, name: f.name, ...(dpi ? { dpi } : {}) } });
              }
              const { added } = addLines(project, lines);
              change((p) => {
                const { added: _, ...next } = addLines(p, lines);
                return next;
              });
              return `${addedWords(copiesOf(lines), added)} Your pictures stay in this browser.`;
            });
          }}
        />
        <Button variant="outline" size="small" disabled={!!busy} onClick={() => pics.current?.click()}>
          Upload pictures
        </Button>
        <Button variant="outline" size="small" disabled={!!busy} onClick={() => setMakingCustom(true)}>
          Make custom card
        </Button>
      </ActionBar>
      {makingCustom && (
        <CustomCardDialog
          title="Make a custom card"
          onSaveAndUse={(saved) => {
            const line: PrintCard = {
              id: newLineId(),
              name: saved.real_name || saved.name,
              count: 1,
              oracleId: saved.oracle_id ?? null,
              ...(saved.oracle_id ? {} : { nameFromFile: true }),
              front: { src: "custom", id: saved.id, rev: saved.version, name: saved.name },
              type: saved.spec.typeLine || undefined,
            };
            const { added } = addLines(project, [line]);
            change((p) => {
              const { added: _, ...next } = addLines(p, [line]);
              return next;
            });
            setNote(added > 0 ? `Added custom card "${saved.name}".` : addedWords(1, added));
          }}
          onClose={() => setMakingCustom(false)}
        />
      )}
      {note && <p className="small" role="status">{note}</p>}
      {!!error && <ErrorText error={error} small />}
    </div>
  );
}

/** A card's name as typed: kept as it is while typing, saved trimmed, and put back if left empty. */
function NameField({ card, edit }: { card: PrintCard; edit: (f: (c: PrintCard) => PrintCard, group: string | null) => void }) {
  const [text, setText] = useState<string | null>(null);
  return (
    <Field label="Name">
      <input
        value={text ?? card.name}
        maxLength={150}
        onChange={(e) => {
          setText(e.target.value);
          const name = e.target.value.trim();
          // A name that was kept private becomes this one; the type line typed in the studio stays private.
          if (name) edit((c) => ({ ...c, name, nameFromFile: undefined, ...(c.nameFromFile ? { type: undefined } : {}) }), `name-${card.id}`);
        }}
        onBlur={() => setText(null)}
      />
    </Field>
  );
}

function Line({ card, index, total, change, onPick, project }: { card: PrintCard; index: number; total: number; change: Change; onPick: (card: PrintCard, face: "front" | "back", mix?: boolean) => void; project: PrintProject }) {
  const edit = (f: (c: PrintCard) => PrintCard, group: string | null = null) => change((p) => ({ ...p, cards: p.cards.map((c) => (c.id === card.id ? f(c) : c)) }), group);
  const move = (by: number) =>
    change((p) => {
      const cards = [...p.cards];
      const [c] = cards.splice(index, 1);
      cards.splice(Math.max(0, Math.min(cards.length, index + by)), 0, c!);
      return { ...p, cards };
    });
  const back: ImageRef | null = card.back ?? null;
  const dfcBacks = project.settings.dfcBacks;
  const rs = cardReprintState(card, dfcBacks);
  const showPartChoice = rs.checked && !!card.backName && twoCardsPerDfc(dfcBacks);
  const partWords = reprintPartWords(dfcBacks);
  const showReprintCount = rs.checked && rs.part !== "mixed" && (card.count > 1 || rs.copies > 1);
  const showMixedSummary = rs.checked && rs.part === "mixed";
  const [look, setLook] = useState<"front" | "back" | null>(null);
  const [customizing, setCustomizing] = useState(false);
  const customCards = useQuery({
    queryKey: customCardsKey,
    queryFn: ({ signal }) => listCustomCards({ signal }),
    enabled: customizing && card.front?.src === "custom",
    staleTime: 60_000,
  });
  const existingCustom =
    card.front?.src === "custom" ? (customCards.data?.cards.find((c) => c.id === (card.front as { id: string }).id) ?? null) : null;
  return (
    <li className={`pp-line${rs.checked ? " is-reprint" : ""}`}>
      <input
        type="checkbox"
        className="pp-line-check"
        checked={rs.checked}
        aria-label={rs.checked ? `Unmark ${card.name} for reprint` : `Mark ${card.name} for reprint`}
        title={rs.checked ? "Marked to reprint (click to unmark)" : "Mark to reprint"}
        onChange={(e) => edit((c) => toggleCardReprint(c, e.target.checked, dfcBacks), `reprint-${card.id}`)}
      />
      <span className="pp-line-pics">
        <span className="pp-line-pic-wrap">
          <Button className="pp-line-pic" onClick={() => onPick(card, "front")} aria-label={`Change the picture for ${card.name}`} title="Change its picture">
            <PrintImage image={card.front} name={card.name} />
          </Button>
          {card.front && <ZoomButton name={card.name} onClick={() => setLook("front")} className="is-small" />}
        </span>
        {(card.backName || card.back) && (
          <span className="pp-line-pic-wrap">
            <Button className="pp-line-pic is-back" onClick={() => onPick(card, "back")} aria-label={`Change the back of ${card.name}`} title="Change its back">
              <PrintImage image={back} name={card.backName ?? "Back"} />
            </Button>
            {back && <ZoomButton name={card.backName ?? `${card.name}'s back`} onClick={() => setLook("back")} className="is-small" />}
          </span>
        )}
      </span>
      <span className="pp-line-text">
        <b>{card.name}</b>
        {card.from && <span className="small dim">From {card.from}</span>}
        {card.backName && (
          <span className="small dim">
            Back face: {card.backName} (
            {project.settings.dfcBacks === "beside"
              ? "prints as 2nd card"
              : project.settings.dfcBacks === "both"
                ? "1 deck front + 1 two-sided"
                : project.settings.dfcBacks === "pair"
                  ? "2 two-sided: deck + deck box"
                  : "prints on back"}
            )
          </span>
        )}
        <span className="small dim pp-line-facts">
          {card.front ? (
            <>
              <QualityPill image={card.front} /> <StampPill image={card.front} /> {sourceLine(card.front, { quality: false })}
            </>
          ) : (
            <>
              <StatusPill tone="warn">Check</StatusPill> No picture
            </>
          )}
        </span>
        {card.count > 1 && (
          <span>
            <Button size="small" variant="quiet" className="pp-line-mix" aria-label={`Different pictures on the copies of ${card.name}`} onClick={() => onPick(card, "front", true)}>
              Different pictures
            </Button>
          </span>
        )}
        {card.backName && !card.back && (
          <span className="small">
            <StatusPill tone="warn">Check</StatusPill> No picture for its back face
          </span>
        )}
      </span>
      <span className="pp-line-count">
        <Button size="small" variant="quiet" aria-label={`One fewer ${card.name}`} disabled={card.count <= 1} onClick={() => edit((c) => setCardCount(c, c.count - 1, dfcBacks), `count-${card.id}`)}>
          −
        </Button>
        <span aria-label={`${card.count} copies`}>{card.count}</span>
        <Button size="small" variant="quiet" aria-label={`One more ${card.name}`} disabled={card.count >= MAX_COPIES} onClick={() => edit((c) => setCardCount(c, c.count + 1, dfcBacks), `count-${card.id}`)}>
          +
        </Button>
      </span>
      {(showReprintCount || showMixedSummary || showPartChoice) && (
        <div className="pp-line-reprint small">
          {showReprintCount && (
            <span className="pp-reprint-qty">
              <span className="dim">Reprint</span>
              <Button
                size="small"
                variant="quiet"
                aria-label={`One fewer reprint of ${card.name}`}
                disabled={rs.copies <= 1}
                onClick={() => edit((c) => stepCardReprint(c, -1, dfcBacks), `reprint-count-${card.id}`)}
              >
                −
              </Button>
              <span aria-label={`${rs.copies} to reprint`}>
                {rs.copies}
                {card.count > 1 && rs.copies <= card.count ? ` of ${card.count}` : ""}
              </span>
              <Button
                size="small"
                variant="quiet"
                aria-label={`One more reprint of ${card.name}`}
                disabled={rs.copies >= card.count}
                onClick={() => edit((c) => stepCardReprint(c, 1, dfcBacks), `reprint-count-${card.id}`)}
              >
                +
              </Button>
            </span>
          )}
          {showMixedSummary && (
            <span className="dim">
              Reprint: {rs.firstCount} {partWords.first}, {rs.secondCount} {partWords.second}
            </span>
          )}
          {showPartChoice && (
            <Segmented<ReprintPart | "both">
              label={`Which ${dfcBacks === "beside" ? "face" : "copy"} of ${card.name} to reprint`}
              value={rs.part && rs.part !== "mixed" ? rs.part : undefined}
              options={reprintPartOptions(dfcBacks)}
              onChange={(v) => edit((c) => setCardReprintPart(c, v, dfcBacks), `reprint-part-${card.id}`)}
              compact
            />
          )}
        </div>
      )}
      {look === "front" && card.front && <ZoomDialog image={card.front} name={card.name} onClose={() => setLook(null)} />}
      {look === "back" && back && <ZoomDialog image={back} name={card.backName ?? `${card.name}'s back`} onClose={() => setLook(null)} />}
      {customizing && (
        <CustomCardDialog
          title={existingCustom ? `Edit ${existingCustom.name}` : card.front?.src === "custom" ? `Edit ${card.front.name || card.name}` : `Customize ${card.name}`}
          existing={existingCustom}
          existingId={card.front?.src === "custom" ? card.front.id : null}
          seedOracleId={card.oracleId}
          seedCardName={card.name}
          onSaveAndUse={(saved) => edit((c) => ({ ...c, front: { src: "custom", id: saved.id, rev: saved.version, name: saved.name } }))}
          onClose={() => setCustomizing(false)}
        />
      )}
      <Details label="More" className="pp-line-more">
        <NameField card={card} edit={edit} />
        <Field label="Bleed">
          <select value={card.bleed == null ? "" : String(card.bleed)} onChange={(e) => edit((c) => ({ ...c, bleed: e.target.value === "" ? null : Number(e.target.value) }))}>
            <option value="">The sheet's ({project.settings.bleed} mm)</option>
            <option value="0">None: cut on the card's edge</option>
          </select>
        </Field>
        {rs.checked && card.count === 1 && rs.part !== "mixed" && (
          <Field label="Reprint copies">
            <span className="pp-reprint-qty">
              <Button
                size="small"
                variant="quiet"
                aria-label={`One fewer reprint of ${card.name}`}
                disabled={rs.copies <= 1}
                onClick={() => edit((c) => stepCardReprint(c, -1, dfcBacks), `reprint-count-${card.id}`)}
              >
                −
              </Button>
              <span>{rs.copies}</span>
              <Button
                size="small"
                variant="quiet"
                aria-label={`One more reprint of ${card.name}`}
                disabled={rs.copies >= card.count}
                onClick={() => edit((c) => stepCardReprint(c, 1, dfcBacks), `reprint-count-${card.id}`)}
              >
                +
              </Button>
            </span>
          </Field>
        )}
        <ActionBar>
          <Button size="small" variant="quiet" onClick={() => setCustomizing(true)}>
            Customize art &amp; frame
          </Button>
          {card.count === 1 && (
            <Button size="small" variant="quiet" onClick={() => onPick(card, "front", true)}>
              Print it with different pictures
            </Button>
          )}
          {!card.backName && (
            <Button size="small" variant="quiet" onClick={() => onPick(card, "back")}>
              {card.back ? "Change this card's back" : "Give this card a different back"}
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
          <Button
            size="small"
            variant="quiet"
            disabled={project.cards.length >= MAX_CARDS}
            onClick={() =>
              change((p) =>
                p.cards.length >= MAX_CARDS
                  ? p
                  : { ...p, cards: [...p.cards.slice(0, index + 1), setCardReprints({ ...card, id: newLineId() }, []), ...p.cards.slice(index + 1)] },
              )
            }
          >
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

export function CardsPanel({
  project,
  change,
  onPick,
  onPrintReprints,
  onMoveReprints,
}: {
  project: PrintProject;
  change: Change;
  onPick: (card: PrintCard, face: "front" | "back", mix?: boolean) => void;
  onPrintReprints?: () => void;
  onMoveReprints?: () => void;
}) {
  const [filter, setFilter] = useState("");
  const [showMode, setShowMode] = useState<"all" | "reprint">("all");
  const summary = reprintCounts(project);
  useEffect(() => {
    if (summary.lines === 0) setShowMode("all");
  }, [summary.lines]);
  const activeShow = summary.lines > 0 ? showMode : "all";
  const rp = summary.slots > 0 ? reprintProject(project) : null;
  const reprintSheets = rp ? paginate(rp.cards, rp.settings, grid(rp.settings)).length : 0;
  const needle = filter.trim().toLowerCase();
  const shown = project.cards
    .map((c, i) => ({ c, i }))
    .filter(({ c }) => (activeShow === "reprint" ? cardReprintState(c, project.settings.dfcBacks).checked : true))
    .filter(({ c }) => !needle || c.name.toLowerCase().includes(needle) || (c.backName?.toLowerCase().includes(needle) ?? false));
  return (
    <div className="pp-cards">
      <Details
        label="Add cards"
        className="pp-group"
        open={!project.cards.length}
        help={<p>One card a line, as Moxfield, Archidekt or Arena write them: "1 Sol Ring", "Sol Ring x2", a bare name. Tokens and double-faced cards work too.</p>}
      >
        <AddCards project={project} change={change} />
      </Details>
      <QualityLine project={project} />
      {summary.lines > 0 && (
        <div className="pp-reprint-bar small" role="region" aria-label="Reprint selection">
          <div className="pp-reprint-head">
            <span>
              <StatusPill tone="warn">Reprint</StatusPill>{" "}
              <b>
                {summary.slots} {summary.slots === 1 ? "card" : "cards"}
              </b>
              {reprintSheets > 0 ? ` (${reprintSheets} ${reprintSheets === 1 ? "sheet" : "sheets"})` : ""}
            </span>
            <ActionBar>
              {onPrintReprints && (
                <Button size="small" variant="primary" onClick={onPrintReprints}>
                  Print reprints
                </Button>
              )}
              {onMoveReprints && (
                <Button size="small" onClick={onMoveReprints} title="Put them on a sheet with cards to reprint from other projects">
                  Add to a reprint project
                </Button>
              )}
              <Button
                size="small"
                variant="quiet"
                onClick={() => {
                  setShowMode("all");
                  change((p) => ({ ...p, cards: clearReprints(p.cards) }));
                }}
              >
                Clear
              </Button>
            </ActionBar>
          </div>
          <Segmented
            label="Filter cards"
            value={activeShow}
            options={[
              ["all", `All (${project.cards.length})`],
              ["reprint", `To reprint (${summary.lines})`],
            ]}
            onChange={setShowMode}
            compact
          />
        </div>
      )}
      {project.cards.length > 0 && (
        <Field label="Find a card">
          <input
            type="search"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape" && filter) {
                e.stopPropagation();
                setFilter("");
              }
            }}
          />
        </Field>
      )}
      {!project.cards.length ? (
        <EmptyState variant="compact">No cards yet. Paste a list, add one of your decks or upload your own pictures.</EmptyState>
      ) : !shown.length ? (
        <EmptyState variant="compact">No matching cards.</EmptyState>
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
