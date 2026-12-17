import { useState } from "react";
import {
  ActionBar,
  Button,
  Details,
  EmptyState,
  Field,
  ManaCost,
  OracleText,
  StatusPill,
  ZoomableCard,
} from "../components/ui";
import type { CardRuling, CardSnap, ResolvedCard, SpotlightEntry } from "./types";
import type { SpotlightVideoSource } from "./videoScan";

export interface ActiveInspection {
  card: CardSnap | null;
  rulings?: CardRuling[];
  candidates?: ResolvedCard[];
  fromSeat: number | null;
  isPrivate?: boolean;
  quad?: [number, number][] | null;
  source?: SpotlightVideoSource | null;
  previewText?: string;
}

export function CardReader({
  inspection,
  spotlightHistory,
  log,
  scanning,
  scanStatus,
  searchQuery,
  searchResults,
  searching,
  mySeat,
  onSearchQueryChange,
  onSearchSubmit,
  onPickCard,
  onPickCandidate,
  onSpotlight,
  onPlaceMarker,
}: {
  inspection: ActiveInspection | null;
  spotlightHistory: SpotlightEntry[];
  log: { seq: number; text: string }[];
  scanning: boolean;
  scanStatus: string;
  searchQuery: string;
  searchResults: ResolvedCard[];
  searching: boolean;
  mySeat: number | null;
  onSearchQueryChange: (q: string) => void;
  onSearchSubmit: () => void;
  onPickCard: (resolved: ResolvedCard) => void;
  onPickCandidate?: (resolved: ResolvedCard) => void;
  onSpotlight: (
    card: CardSnap,
    targetSeat: number | null,
    quad?: [number, number][] | null,
    source?: SpotlightVideoSource | null,
  ) => void;
  onPlaceMarker: (card: CardSnap) => void;
}) {
  const [markerMode, setMarkerMode] = useState(false);
  const histSpot = spotlightHistory[0];
  const shownCard = inspection?.card ?? histSpot?.card ?? null;
  const shownRulings = inspection?.card ? inspection.rulings : histSpot?.rulings;
  const shownSeat = inspection?.card ? inspection.fromSeat : (histSpot?.target_seat ?? histSpot?.seat ?? null);
  const shownQuad = inspection?.card ? inspection.quad : histSpot?.quad;
  const shownSource: SpotlightVideoSource | null = inspection?.card
    ? (inspection.source ?? null)
    : histSpot?.source_peer_id && histSpot?.source_video_seq && histSpot?.source_rotated != null
      ? {
          peerId: histSpot.source_peer_id,
          videoSeq: histSpot.source_video_seq,
          rotated: histSpot.source_rotated,
        }
      : null;

  return (
    <aside className="tt-side" aria-label="Card reader and log">
      <div className="tt-seat-head">
        <strong>Card reader</strong>
        <StatusPill tone={scanning ? "warn" : scanStatus ? "good" : "neutral"}>
          {scanning ? "Reading card…" : scanStatus || "Click any card"}
        </StatusPill>
      </div>

      <div className="tt-side-scroll">
        <form
          className="tt-row"
          onSubmit={(e) => {
            e.preventDefault();
            onSearchSubmit();
          }}
        >
          <Field label="Find a card by name">
            <input
              value={searchQuery}
              onChange={(e) => onSearchQueryChange(e.target.value)}
              placeholder="Type card name…"
            />
          </Field>
          <Button type="submit" size="small" disabled={searching || !searchQuery.trim()}>
            {searching ? "Finding…" : "Find"}
          </Button>
        </form>

        {inspection?.previewText && <p className="small dim">{inspection.previewText}</p>}

        {inspection?.candidates && inspection.candidates.length > 1 && (
          <div className="tt-stack" aria-label="Candidate card matches">
            <span className="small dim">Closest visual matches</span>
            <div className="tt-row">
              {inspection.candidates.slice(0, 5).map((cand, idx) => (
                <Button
                  key={`${cand.card.oracle_id}-${idx}`}
                  size="small"
                  variant={shownCard?.oracle_id === cand.card.oracle_id ? "primary" : "secondary"}
                  onClick={() => (onPickCandidate ?? onPickCard)(cand)}
                >
                  {cand.card.name}
                </Button>
              ))}
            </div>
          </div>
        )}

        {searchResults.length > 0 && (
          <div className="tt-stack" aria-label="Card search results">
            <span className="small dim">Matches</span>
            <div className="tt-row">
              {searchResults.slice(0, 8).map((res) => (
                <Button key={res.card.oracle_id} size="small" onClick={() => onPickCard(res)}>
                  {res.card.name}
                </Button>
              ))}
            </div>
          </div>
        )}

        {shownCard ? (
          <div className="tt-spot-card">
            <div className="tt-spot-hero">
              <ZoomableCard
                src={shownCard.image_normal ?? shownCard.image_small}
                zoomSrc={shownCard.image_normal}
                name={shownCard.name}
                className="tt-spot-img"
              />
              <div className="tt-stack">
                <div>
                  <h3>{shownCard.name}</h3>
                  <div className="tt-row small dim">
                    {shownCard.mana_cost && <ManaCost cost={shownCard.mana_cost} />}
                    <span>{shownCard.type_line}</span>
                  </div>
                </div>
                {(shownCard.power || shownCard.loyalty) && (
                  <p className="small">
                    <strong>
                      {shownCard.power && shownCard.toughness
                        ? `${shownCard.power}/${shownCard.toughness}`
                        : `Loyalty ${shownCard.loyalty}`}
                    </strong>
                  </p>
                )}
                {shownCard.artist && <p className="small dim">Art: {shownCard.artist}</p>}
              </div>
            </div>

            {shownCard.oracle_text && (
              <div className="tt-oracle-box">
                <OracleText text={shownCard.oracle_text} />
              </div>
            )}

            <ActionBar>
              <Button size="small" variant="primary" onClick={() => onSpotlight(shownCard, shownSeat, shownQuad, shownSource)}>
                Show to table
              </Button>
              {mySeat !== null && (
                <Button
                  size="small"
                  onClick={() => {
                    onPlaceMarker(shownCard);
                    setMarkerMode(true);
                  }}
                >
                  {markerMode ? "Added label" : "Pin to my mat"}
                </Button>
              )}
            </ActionBar>

            {shownRulings && shownRulings.length > 0 && (
              <Details label={`Rulings (${shownRulings.length})`}>
                <div className="tt-stack">
                  {shownRulings.slice(0, 8).map((r, idx) => (
                    <p key={idx} className="small">
                      <span className="dim">{r.published_at}: </span>
                      {r.comment}
                    </p>
                  ))}
                </div>
              </Details>
            )}
          </div>
        ) : (
          <EmptyState variant="compact" title="Click any card on camera or on the table">
            Card text, mana cost, and rulings appear here, and spotlight for everyone at the table.
          </EmptyState>
        )}

        {spotlightHistory.length > 0 && (
          <div className="tt-stack">
            <span className="small dim">Recently shown</span>
            <div className="tt-history-strip">
              {spotlightHistory.slice(0, 10).map((entry) => (
                <Button
                  key={entry.id}
                  size="small"
                  onClick={() =>
                    onPickCard({
                      card: entry.card,
                      rulings: entry.rulings,
                      score: 1,
                    })
                  }
                >
                  {entry.card.name}
                </Button>
              ))}
            </div>
          </div>
        )}
      </div>

      {log.length > 0 && (
        <div className="tt-log-list" aria-label="Table log">
          {log
            .slice(-6)
            .reverse()
            .map((entry) => (
              <div key={entry.seq}>{entry.text}</div>
            ))}
        </div>
      )}
    </aside>
  );
}
