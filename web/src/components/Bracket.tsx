import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import { api, type Combo, type DeckCheck, type Estimated } from "../api";
import { useDeckAnalysis } from "../decks/DeckAnalysis";
import { playsLike } from "../decks/statsTab";
import { checkStatus, estimateExplanation, estimateValue, gameChangerFloor, pollAfter, SENDS_LIST, suggestedBracket } from "./deckCheck";
import { DeclareBracket } from "./DeclareBracket";
import { NameList } from "./OnlineSupport";
import { HelpPopover } from "./HelpPopover";
import { Details, ErrorText } from "./ui";
import "./decks.css";
import { BRACKETS, bracketName, deckPowerLabel, fmtDate, permanentFastManaIn, playsLikeText, type DeckPower } from "@yama/core";
import { Button } from "./Button";

export { BRACKETS, bracketName };

export const SPELLBOOK = "https://commanderspellbook.com/";

/**
 * The declared bracket and Yama's starting suggestion as two chips side by side. The suggestion
 * is dashed and labelled, so it never passes for what the owner declared.
 */
export function BracketChips({ declared, estimate, power }: { declared?: number | null; estimate?: Estimated | null; power?: DeckPower | null }) {
  if (declared == null && !estimate && !power) return null;
  return (
    <span className="bracket-chips">
      {declared != null && (
        <span className="bracket-chip declared" title={`Declared bracket: ${declared}, ${bracketName(declared)}`}>
          Bracket <b>{declared}</b>
        </span>
      )}
      {estimate && (
        <span
          className="bracket-chip estimate"
          title={`${estimateValue(estimate.tag, estimate.bracket).sub(estimate.label)}. ${estimateExplanation(estimate.tag, estimate.bracket)}${estimate.checked_at ? ` Checked ${fmtDate(estimate.checked_at)}.` : ""}`}
        >
          Suggested <b>{estimateValue(estimate.tag, estimate.bracket).value.toLowerCase()}</b>
        </span>
      )}
      {power && (
        <span
          className="bracket-chip estimate"
          title={`Unofficial Yama estimate: ${power.power.toFixed(1)} ±${power.margin.toFixed(1)} (${playsLikeText(power)}${power.label ? `, ${deckPowerLabel(power.label)}` : ""})`}
        >
          Power <b className="num">{power.power.toFixed(1)}</b>
        </span>
      )}
    </span>
  );
}

export function useDeckCheck(deckId: string, versionId: string | null) {
  return useQuery({
    queryKey: ["deck-check", deckId, versionId],
    queryFn: ({ signal }) => api<DeckCheck>(`/api/decks/${deckId}/check`, { signal }),
    refetchInterval: (q) => pollAfter(q.state.data),
  });
}

/**
 * The deck page's bracket panel: the declared bracket beside Commander Spellbook's estimate,
 * the cards and combos behind the estimate, and the local Game Changer count when there's no
 * estimate to show.
 */
export function BracketPanel({ deckId, versionId, declared, gameChangers, onCard, open = false }: {
  deckId: string;
  versionId: string | null;
  declared: number | null;
  /** From our own card data; null while the flags aren't loaded. */
  gameChangers: string[] | null;
  onCard: (name: string) => void;
  /** The Stats tab: nothing folded. The explanation and the bracket guide open from one "?",
   *  and the combo lists are left to the tab's Combos section (DeckStatsTab). */
  open?: boolean;
}) {
  const qc = useQueryClient();
  const check = useDeckCheck(deckId, versionId);
  const again = useMutation({
    mutationFn: () => api<DeckCheck>(`/api/decks/${deckId}/check`, { method: "POST" }),
    onSuccess: (d) => qc.setQueryData(["deck-check", deckId, versionId], d),
  });
  const c = check.data;
  const r = c?.result ?? null;

  // A fresh answer changes the estimate chip on the deck list.
  const seen = useRef<string | null>(null);
  useEffect(() => {
    if (r && seen.current !== null && seen.current !== r.checked_at) {
      void qc.invalidateQueries({ queryKey: ["decks"] });
      // Its combos count toward the power level.
      void qc.invalidateQueries({ queryKey: ["deck-analysis", deckId] });
    }
    seen.current = r?.checked_at ?? "";
  }, [r, qc, deckId]);

  // Grouped by Commander Spellbook's own count, which counts the commander and a notable
  // prerequisite as pieces.
  const twoCard = r?.combos.filter((x) => x.definitely_two_card) ?? [];
  const arguably = r?.combos.filter((x) => !x.definitely_two_card && x.arguably_two_card) ?? [];
  const longer = r?.combos.filter((x) => !x.definitely_two_card && !x.arguably_two_card) ?? [];
  const status = checkStatus(c);
  const shown = r ? estimateValue(r.bracket_tag, r.bracket) : null;
  const power = useDeckAnalysis(deckId, versionId).data?.current ?? null;
  const fastMana = r ? permanentFastManaIn(r.game_changers) : [];

  return (
    <section className="deck-panel" aria-labelledby="bracket-head">
      <div className="deck-panel-head">
        {open ? (
          <span className="deck-panel-title">
            <h2 id="bracket-head">Bracket</h2>
            <HelpPopover label="bracket">
              <BracketWhy result={r} />
              <BracketGuideText />
            </HelpPopover>
          </span>
        ) : (
          <h2 id="bracket-head">Bracket</h2>
        )}
        {c?.enabled && !c.archived && !c.pending && c.version_id && (
          <Button variant="quiet" size="small" onClick={() => again.mutate()} disabled={again.isPending}>Check again</Button>
        )}
      </div>

      <div className="bracket-pair">
        <div className="bracket-side">
          <span className="label">Declared by you</span>
          {declared != null ? (
            <>
              <span className="value">{declared}</span>
              <span className="sub">{bracketName(declared)}</span>
            </>
          ) : (
            <span className="value none">Not declared</span>
          )}
        </div>
        <div className="bracket-side estimate">
          <span className="label">Starting suggestion, {r ? `checked ${fmtDate(r.checked_at)}` : "not checked yet"}</span>
          {r && shown ? (
            <>
              <span className="value">{shown.value}</span>
              <span className="sub">{shown.sub(r.bracket_label)}</span>
            </>
          ) : (
            <span className="value none">None yet</span>
          )}
        </div>
        {power && (
          <div className="bracket-side estimate">
            <span className="label">Power level, 1 to 10</span>
            <span className="value">{power.power.toFixed(1)} <span className="sub">±{power.margin.toFixed(1)}</span></span>
            <span className="sub">{playsLike(power)}</span>
            <span className="sub">{power.label}, unofficial Yama estimate</span>
          </div>
        )}
      </div>

      <DeclareBracket deckId={deckId} declared={declared} />
      {status && <p className="note" role="status">{status}</p>}
      <ErrorText error={again.error} />
      {!open && (
        <Details label={r ? "Why this suggestion?" : "About bracket suggestions"}>
          <BracketWhy result={r} />
        </Details>
      )}
      {!open && <BracketGuide />}

      {r ? (
        <>
          <ul className="flag-list">
            <li>
              <b>Game Changers: {r.game_changers.length}{fastMana.length > 0 ? ` (${fastMana.length} Permanent Fast Mana)` : ""}</b>
              {r.game_changers.length > 0 &&
                (!open && sameNames(r.game_changers, gameChangers) ? (
                  <>, the same cards as Scryfall's list above</>
                ) : (
                  <>. <NameList names={r.game_changers} onCard={onCard} /></>
                ))}
            </li>
            <li>
              <b>Mass land denial:</b> {r.mld.length ? <NameList names={r.mld} onCard={onCard} /> : "none"}
            </li>
            <li>
              <b>Extra turns:</b> {r.extra_turns.length ? <NameList names={r.extra_turns} onCard={onCard} /> : "none"}
            </li>
            {r.unrecognized.length > 0 && (
              <li>
                Commander Spellbook didn't know {r.unrecognized.length === 1 ? "this card" : `these ${r.unrecognized.length} cards`}, so the estimate leaves {r.unrecognized.length === 1 ? "it" : "them"} out: <NameList names={r.unrecognized} onCard={onCard} />
              </li>
            )}
          </ul>
          {!open && <><div>
            <h3 className="bracket-subhead">Two-card combos: {twoCard.length}</h3>
            {twoCard.length > 0 ? <ComboList combos={twoCard} onCard={onCard} /> : <p className="note">Commander Spellbook found none in this list.</p>}
          </div>
          {arguably.length > 0 && (
            <div>
              <h3 className="bracket-subhead">Arguably two-card: {arguably.length}</h3>
              <p className="note" style={{ margin: "0 0 0.4rem" }}>Two cards, plus one more: your commander, a card in the library or something that has to be in place first. How it works says what.</p>
              <ComboList combos={arguably} onCard={onCard} />
            </div>
          )}
          {longer.length > 0 && (
            <details>
              <summary>Combos with more pieces: {longer.length}</summary>
              <ComboList combos={longer} onCard={onCard} />
            </details>
          )}</>}
          <p className="note">
            Card-list signals and combos from <a href={SPELLBOOK} target="_blank" rel="noreferrer">Commander Spellbook</a>.
          </p>
        </>
      ) : (
        <p className="note">
          From our card data:{" "}
          {gameChangers ? gameChangerFloor(gameChangers) : "Game Changer flags aren't loaded on this server yet."}
        </p>
      )}
      {c?.enabled && <p className="note">{SENDS_LIST}</p>}
    </section>
  );
}

function BracketWhy({ result: r }: { result: DeckCheck["result"] }) {
  return (
    <>
      <p>{r ? estimateExplanation(r.bracket_tag, r.bracket) : "Yama suggests a starting bracket from the card list. Your declared bracket is what you tell the table, based on the deck's speed, consistency and intended play experience."}</p>
      {r && <p>{gameChangerFloor(r.game_changers)}</p>}
      {r && <p>Your commander counts as a combo piece, though people disagree on that: your commander and two more cards show as arguably two-card. Yama uses Battlecruiser (2) as a provisional starting point when no higher-bracket signals are found.</p>}
    </>
  );
}

export function BracketGuide() {
  return (
    <details className="bracket-guide">
      <summary>How Commander brackets work</summary>
      <BracketGuideText />
    </details>
  );
}

/** How the brackets work, with Wizards' sources (December 14, 2026 update). */
function BracketGuideText() {
  return (
    <>
      <p className="note">Brackets are baseline pregame expectations, not hard rules or a complete rating. Intent, speed, consistency, Game Changers (grouped into Disruption, Tutors, Resource Advantage, Permanent Fast Mana and Combo Pieces), intentional extra turns, two-card combos and mass land denial all matter.</p>
      <p className="note">How Yama suggests a bracket: start provisionally at Battlecruiser (2) when the check finds no higher-bracket signals. Up to three non-fast-mana Game Changers suggest at least 3; any Permanent Fast Mana Game Changer, 4 to 6 Game Changers, two-card combos or multiple extra-turn cards suggest at least 4; more than six Game Changers, more than three Permanent Fast Mana Game Changers or mass land denial suggest 5 (Unlimited). Choose Exhibition (1) yourself for a theme-first deck, or Unlimited (5) for a cEDH or no-holds-barred deck under those counts. A suggestion never changes your declared bracket.</p>
      <dl>
        <div><dt>1, Exhibition</dt><dd>Theme over power, with flexible format rules guided by the "rule of cool" as agreed upon by the table. No Game Changers, 0 to 1 intentional extra turns, no two-card combos, no mass land denial. Around nine turns of setup before losing.</dd></div>
        <div><dt>2, Battlecruiser</dt><dd>Low-pressure, proactive play with incremental, telegraphed wins. No Game Changers, 0 to 1 intentional extra turns, no two-card combos, no mass land denial. Around eight turns of setup before losing.</dd></div>
        <div><dt>3, Clash</dt><dd>Dynamic, splashy play with consistent game plans and regular disruption. Up to three Game Changers (none from Permanent Fast Mana), 0 to 1 intentional extra turns, no two-card combos, no mass land denial. Around seven turns of setup before losing.</dd></div>
        <div><dt>4, High-Power</dt><dd>Explosive, powerful play with abrupt win conditions. Up to six Game Changers (up to three from Permanent Fast Mana), extra turns and two-card combos allowed, no mass land denial. Around five turns of setup before losing.</dd></div>
        <div><dt>5, Unlimited</dt><dd>No deck restrictions. Fast, intricate play prioritizing victory; includes cEDH, though not limited to the cEDH metagame. Games can end on any turn.</dd></div>
      </dl>
      <p className="note">Sol Ring is intentionally kept off the Game Changers list. Precons aren't automatically Bracket 2 (Wizards removed that benchmark in October 2025). The extra-turn expectation in Brackets 1 to 3 is whether you intend to take more than one additional turn (a single extra-turn card with no recursion plan is generally fine).</p>
      <p className="note">Sources, reviewed December 14, 2026: <a href="https://magic.wizards.com/en/news/announcements/commander-brackets-beta-update-december-14-2026" target="_blank" rel="noreferrer">December 2026 update</a>, <a href="https://magic.wizards.com/en/formats/commander" target="_blank" rel="noreferrer">Wizards' bracket overview</a>, <a href="https://magic.wizards.com/en/news/announcements/commander-brackets-beta-update-february-9-2026" target="_blank" rel="noreferrer">February 2026 update</a> and <a href="https://magic.wizards.com/en/news/announcements/commander-brackets-beta-update-october-21-2025" target="_blank" rel="noreferrer">October 2025 update</a>.</p>
    </>
  );
}

const sameNames = (a: string[], b: string[] | null) =>
  !!b && a.length === b.length && [...a].sort().every((x, i) => x === [...b].sort()[i]);

function ComboList({ combos, onCard }: { combos: Combo[]; onCard: (name: string) => void }) {
  return (
    <ul className="deck-combo-list">
      {combos.map((c) => (
        <li key={c.id} className="deck-combo">
          <span className="cards">
            <NameList names={c.cards} onCard={onCard} />
            {c.templates.length > 0 && <span className="meta">, plus {c.templates.join(", ").toLowerCase()}</span>}
          </span>
          <span className="results">{c.results.slice(0, 4).join(", ")}{c.results.length > 4 ? ", and more" : ""}</span>
          <span className="meta">
            {c.flags.length > 0 && <>Counts toward a higher bracket: {c.flags.join(", ")}. </>}
            <a href={`${SPELLBOOK}combo/${encodeURIComponent(c.id)}/`} target="_blank" rel="noreferrer">How it works</a>
          </span>
        </li>
      ))}
    </ul>
  );
}
