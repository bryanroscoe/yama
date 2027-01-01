// Choosing a face's picture: MPC Autofill's community-made images (the sharpest, best first), Scryfall's
// printings (every frame Wizards printed, at about 300 dpi), or your own upload. Also the card
// back, from MPC Autofill's card backs or an upload.
import type { MpcImage } from "@yama/core/plan";
import { backFromSetting, imageKey, isMagicBack, isOdd, isYamaPicture, MAGIC_BACK, MAX_COPIES, mixAdd, mixRemove, mixStep, mixTotal, mixWithTotal, qualityOf, rankImages, settingForBack, type CustomCard, type ImageOrder, type ImageRef, type MixRow, type PrintCard, type PrintSettings } from "@yama/core/print";
import { useQuery, type QueryClient } from "@tanstack/react-query";
import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { HelpPopover } from "../components/HelpPopover";
import { ActionBar, Button, CheckRow, Dialog, EmptyState, ErrorText, Field, Loading, Segmented, StatusPill } from "../components/ui";
import { UnsavedPrompt, useUnsavedChanges, type UnsavedGuard } from "../unsaved";
import { getPrintings, MPC_PER_CARD, printingsKey, searchMpc, searchMpcWide, type MpcAnswer, type Printing } from "./api";
import { customCardsKey, listCustomCards } from "./customApi";
import { CustomCardDialog } from "./CustomCardStudio";
import { fromMpc, newLineId } from "./fill";
import { putUpload, sourceLine, uploadDpi, YAMA_BACK_LIST } from "./images";
import { PrintImage } from "./PrintImage";
import { QualityPill } from "./Quality";
import { knownStamp, useStamp } from "./stamps";
import { ZoomButton, ZoomDialog } from "./Zoom";

type Source = "mpc" | "scryfall" | "custom" | "upload";

/** What the picker is choosing for. */
export type Target = { kind: "face"; card: PrintCard; face: "front" | "back"; /** Open on Different pictures. */ mix?: boolean } | { kind: "back"; current: ImageRef | null };

/** Different pictures on one card's copies: its lines now, how many more lines the project holds, and what to do with the answer. */
export interface Mix {
  rows: MixRow[];
  room: number;
  onUse: (rows: MixRow[], before: MixRow[]) => void;
}

/** With Different pictures on: how many of the card's copies have a picture, for its tile. */
const Copies = createContext<((image: ImageRef) => number) | null>(null);

export const mpcKey = (name: string, token: boolean) => ["print-mpc", token ? "token" : "card", name.toLowerCase()] as const;
export const backsKey = ["print-mpc-backs"] as const;

/**
 * Keep a bulk answer's images by name, so the picker shows them without searching again: MPC
 * Autofill searches are limited per account (30 in 10 minutes), and one search covers a deck.
 */
export function seedMpc(qc: QueryClient, a: MpcAnswer | null) {
  if (!a) return;
  for (const [name, list] of Object.entries(a.cards)) qc.setQueryData(mpcKey(name, false), list);
  for (const [name, list] of Object.entries(a.tokens ?? {})) qc.setQueryData(mpcKey(name, true), list);
  if (a.cardbacks.length) qc.setQueryData(backsKey, a.cardbacks);
}

/** A picture in words that tell it from the card's others: its file's name and its source. */
const pictureWords = (ref: ImageRef | null) => (ref ? [ref.src === "mpc" && ref.name ? fileName(ref.name) : null, sourceLine(ref, { quality: false })].filter(Boolean).join(", ") : "No picture");

const copiesWords = (n: number) => `${n} ${n === 1 ? "copy" : "copies"}`;

/** A picture being looked at closely, and how to choose it from there. */
type Look = { image: ImageRef; name: string; facts: string; pick?: () => void };

function Choice({ image, name, chosen, onPick, facts, pills, onLook }: { image: ImageRef; name: string; chosen: boolean; onPick: () => void; facts: string; pills?: ReactNode; onLook: (l: Look) => void }) {
  const copies = useContext(Copies)?.(image);
  const on = copies === undefined ? chosen : copies > 0;
  return (
    <li className="pp-choice-item">
      <Button className={["pp-choice", on && "is-chosen"].filter(Boolean).join(" ")} aria-pressed={on} onClick={onPick} title={facts}>
        <PrintImage image={image} name={name} className="pp-choice-img" />
        {(!!copies || pills) && (
          <span className="pp-choice-pills">
            {!!copies && <StatusPill tone="good">{copiesWords(copies)}</StatusPill>}
            {pills}
          </span>
        )}
        <span className="pp-choice-facts small">{facts}</span>
      </Button>
      <ZoomButton name={name} onClick={() => onLook({ image, name, facts, pick: onPick })} />
    </li>
  );
}

/** An MPC Autofill file's name without its extension: makers often put the set, artist or treatment in it. */
const fileName = (name: string) => name.replace(/\.(png|jpe?g|webp)$/i, "").trim();

/** Strip common search punctuation (like hyphens, colons, trailing periods and quotes in "Bleed-tolerant" or "Proxy: The Gathering") while keeping decimal numbers and normalizing apostrophes. */
const cleanSearch = (s: string) =>
  s
    .toLowerCase()
    .replace(/[‘’]/g, "'")
    .replace(/(?<=\d)\.(?!\d)|(?<!\d)\.|[-–—:;,!?"“”()[\]]+/g, " ")
    .replace(/(?<![a-z0-9])'+|'+(?![a-z0-9])/g, " ");

/** Whether every word typed is in the image's file name, maker or tags. */
export function narrows(img: Pick<MpcImage, "name" | "source" | "tags">, typed: string): boolean {
  const hay = cleanSearch([img.name, img.source, ...(img.tags ?? [])].join(" "));
  return cleanSearch(typed)
    .split(/\s+/)
    .filter(Boolean)
    .every((w) => hay.includes(w));
}

/** Words that find Magic's own back in the backs' filter. */
const MAGIC_BACK_WORDS = "magic the gathering official real wizards card back";

/** One of MPC Autofill's images: its resolution, tags, holo stamp (looked at as it shows) and how many on Yama picked it. */
function MpcChoice({
  img,
  asked,
  current,
  onPick,
  onLook,
  back = false,
  isDefault = false,
}: {
  img: MpcImage;
  asked: string;
  current: ImageRef | null;
  onPick: (r: ImageRef) => void;
  onLook: (l: Look) => void;
  /** A card back: not looked at for a holo stamp (backs have none, and hundreds would be fetched). */
  back?: boolean;
  isDefault?: boolean;
}) {
  const stamp = useStamp(img.id, !back);
  const ref = fromMpc(img, true);
  const tags = (img.tags ?? []).filter((t) => t !== "Upscaled Scan").slice(0, 3);
  // The file's own name when it says more than the card's (a set code, an artist, "borderless").
  const file = fileName(img.name);
  const named = file && file.toLowerCase() !== asked.toLowerCase() ? `"${file}"` : null;
  const facts = [named, img.source, qualityOf(ref).words, ...tags, img.picks ? `picked ${img.picks}× on Yama` : null].filter(Boolean).join(", ");
  return (
    <Choice
      onLook={onLook}
      image={ref}
      name={img.name || asked}
      chosen={current?.src === "mpc" && current.id === img.id}
      onPick={() => onPick({ ...ref, ...(typeof stamp === "boolean" ? { stamp } : {}) })}
      facts={facts}
      pills={
        <>
          <QualityPill image={ref} />
          {stamp === true && <StatusPill tone="warn">Holo stamp</StatusPill>}
          {stamp === false && <StatusPill tone="good">No stamp</StatusPill>}
          {!back && isOdd(img) && <StatusPill>Other art</StatusPill>}
          {isDefault && <StatusPill>Your default</StatusPill>}
        </>
      }
    />
  );
}

const ORDERS: [ImageOrder, string][] = [
  ["quality", "Best quality"],
  ["popular", "Most picked on Yama"],
  ["mpc", "MPC Autofill's order"],
];

function MpcChoices({
  name,
  token,
  current,
  onPick,
  backs = false,
  settings,
  onLook,
}: {
  name: string;
  token: boolean;
  current: ImageRef | null;
  onPick: (r: ImageRef) => void;
  backs?: boolean;
  settings: Pick<PrintSettings, "imageOrder" | "avoidStamp" | "cardBack">;
  onLook: (l: Look) => void;
}) {
  const [asked, setAsked] = useState(name.trim());
  const [typed, setTyped] = useState(name.trim());
  const [narrow, setNarrow] = useState("");
  const [order, setOrder] = useState<ImageOrder>(settings.imageOrder);
  const [noStamp, setNoStamp] = useState(false);
  const [sharpest, setSharpest] = useState(false);
  const [bleedOnly, setBleedOnly] = useState(false);
  const q = useQuery({
    queryKey: backs ? backsKey : mpcKey(asked, token),
    queryFn: async () => {
      if (backs) return (await searchMpc([], [], true)).cardbacks;
      const a = await searchMpc(token ? [] : [asked], token ? [asked] : []);
      return (token ? a.tokens?.[asked] : a.cards[asked]) ?? [];
    },
    staleTime: 30 * 60_000,
  });
  // Show all: every image of the name (up to 400), for finding one printing among a staple's hundreds.
  const [wide, setWide] = useState(false);
  const w = useQuery({
    queryKey: ["print-mpc-wide", token ? "token" : "card", asked.toLowerCase()],
    queryFn: async () => {
      const a = await searchMpcWide(asked, token);
      return (token ? a.tokens?.[asked] : a.cards[asked]) ?? [];
    },
    enabled: wide && !backs,
    staleTime: 30 * 60_000,
  });
  // Re-ranked as stamps come in, so a stamp-free image moves up. Card backs aren't looked at.
  useStamp(null, !backs);
  const all: MpcImage[] = (wide && w.data) || q.data || [];
  // Up to this many tiles at first: MPC Autofill has hundreds of card backs.
  const [shown, setShown] = useState(120);
  const list =
    backs && bleedOnly
      ? []
      : rankImages(all, order, { avoidStamp: settings.avoidStamp && !backs, stamp: (id) => knownStamp(id) ?? undefined }).filter(
          (img) => (backs || !noStamp || knownStamp(img.id) !== true) && (!sharpest || (img.dpi ?? 0) >= 1150) && narrows(img, narrow),
        );
  // Card backs: Scryfall's official back, then Yama's built-in 1200 dpi backs (classic + bleed-tolerant), while the filter fits them.
  const scryfallBack = backs && !sharpest && !bleedOnly && narrows({ name: MAGIC_BACK_WORDS, source: "Scryfall", tags: [] }, narrow);
  const yamaBacks = backs
    ? YAMA_BACK_LIST.filter((b) => (!bleedOnly || b.bleedTolerant) && narrows({ name: `${b.name} ${b.words}`, source: "Yama", tags: [] }, narrow))
    : [];
  const magic = scryfallBack || yamaBacks.length > 0;
  const defaultBack = settingForBack(backFromSetting(settings.cardBack));
  const isDefault = (id: string) => defaultBack === id;
  // Yama's and Scryfall's, so offered whatever MPC Autofill answers (or doesn't).
  const magicChoice = (
    <>
      {scryfallBack && (
        <Choice
          image={MAGIC_BACK}
          name="Official Magic card back"
          chosen={isMagicBack(current)}
          onPick={() => onPick(MAGIC_BACK)}
          onLook={onLook}
          facts="Official Magic card back, from Scryfall, 300 dpi"
          pills={
            <>
              <StatusPill tone="good">Official</StatusPill>
              {isDefault("magic") && <StatusPill>Your default</StatusPill>}
            </>
          }
        />
      )}
      {yamaBacks.map((b) => (
        <Choice
          key={b.id}
          image={b.ref}
          name={b.name}
          chosen={isYamaPicture(current, b.id)}
          onPick={() => onPick(b.ref)}
          onLook={onLook}
          facts={b.facts}
          pills={
            <>
              {b.id !== "magic-back" && <QualityPill image={b.ref} />}
              {b.official && <StatusPill tone="good">Official</StatusPill>}
              {b.bleedTolerant ? <StatusPill tone="good">Bleed-tolerant</StatusPill> : !b.official && <StatusPill tone="good">Yama</StatusPill>}
              {b.tiled && <StatusPill>Seamless</StatusPill>}
              {isDefault(b.settingId) && <StatusPill>Your default</StatusPill>}
            </>
          }
        />
      ))}
    </>
  );
  return (
    <>
      {!backs && (
        <form
          className="pp-search"
          onSubmit={(e) => {
            e.preventDefault();
            if (typed.trim()) setAsked(typed.trim());
          }}
        >
          <Field label="Search MPC Autofill by name">
            <input value={typed} onChange={(e) => setTyped(e.target.value)} maxLength={150} />
          </Field>
          <Button type="submit">Search</Button>
        </form>
      )}
      {backs && (q.isPending || q.error) && <ul className="pp-choices">{magicChoice}</ul>}
      {q.isPending ? (
        <Loading small>Asking MPC Autofill…</Loading>
      ) : q.error ? (
        <ErrorText error={q.error} retry={() => void q.refetch()} small />
      ) : !all.length && !backs ? (
        <EmptyState variant="compact">MPC Autofill has no image of {asked}. Try Scryfall, another name, or upload one.</EmptyState>
      ) : (
        <>
          <div className="pp-picker-filters">
            <Field label={backs ? `Find a back (${all.length})` : `Filter ${all.length} images`} className="pp-picker-narrow">
              <input
                type="search"
                value={narrow}
                onChange={(e) => setNarrow(e.target.value)}
                placeholder={backs ? "Bleed-tolerant, seamless, Proxy: The Gathering, a maker" : "A set code, an artist, a maker, a tag"}
                maxLength={100}
              />
            </Field>
            <Field label="Order" className="pp-num">
              <select value={order} onChange={(e) => setOrder(e.target.value as ImageOrder)}>
                {ORDERS.map(([v, label]) => (
                  <option key={v} value={v}>
                    {label}
                  </option>
                ))}
              </select>
            </Field>
            {!backs && (
              <CheckRow checked={noStamp} onChange={(e) => setNoStamp(e.target.checked)}>
                No holo stamp
              </CheckRow>
            )}
            <CheckRow checked={sharpest} onChange={(e) => setSharpest(e.target.checked)}>
              1200 dpi only
            </CheckRow>
            {backs && (
              <CheckRow checked={bleedOnly} onChange={(e) => setBleedOnly(e.target.checked)}>
                Bleed-tolerant only
              </CheckRow>
            )}
            {backs ? (
              <HelpPopover label="Bleed-tolerant card backs">
                <p>
                  Bleed-tolerant backs drop the outer rectangular border and carry either 6 mm of real edge-matched bleed or a seamless pattern tiled continuously across touching back slots, so cards stay clean when hand-fed backs shift 2–3 mm. Pair with <b>Sheet → Outer back bleed</b> (up to 5 mm) for outer cards. Seamless patterns intentionally land at different pattern phases by sheet position after cutting — use a centered 6 mm back (or opaque sleeves) if unsleeved backs need to look identical.
                </p>
              </HelpPopover>
            ) : (
              <HelpPopover label="Finding a printing">
                <p>To find a printing, type its set code, artist or frame (borderless, showcase) in the filter: MPC Autofill's makers often put them in the file name.</p>
              </HelpPopover>
            )}
          </div>
          {list.length || magic ? (
            <ul className="pp-choices">
              {magic && magicChoice}
              {list.slice(0, shown).map((img) => (
                <MpcChoice key={img.id} img={img} asked={asked} current={current} onPick={onPick} onLook={onLook} back={backs} isDefault={isDefault(img.id)} />
              ))}
            </ul>
          ) : (
            <EmptyState variant="compact">None of its {all.length} images fit those filters.</EmptyState>
          )}
          {list.length > shown && (
            <Button size="small" onClick={() => setShown((n) => n + 120)}>
              Show more ({list.length - shown} left)
            </Button>
          )}
          {!backs && (wide || all.length >= MPC_PER_CARD) && (
            <div className="small dim action-bar">
              {!wide && all.length >= MPC_PER_CARD && (
                <Button size="small" variant="quiet" onClick={() => setWide(true)}>
                  Search all of its images
                </Button>
              )}
              {wide && w.isFetching && <Loading small>Asking MPC Autofill for every image of {asked}…</Loading>}
              {wide && w.data && <span>All {w.data.length} of its images.</span>}
            </div>
          )}
          {wide && !!w.error && <ErrorText error={w.error} retry={() => void w.refetch()} small />}
        </>
      )}
    </>
  );
}

const treatment = (p: Printing) =>
  [p.full_art && "full art", p.border === "borderless" && "borderless", ...p.frame_effects.filter((f) => ["showcase", "extendedart", "etched", "inverted"].includes(f)).map((f) => (f === "extendedart" ? "extended art" : f)), p.promo_types.includes("serialized") && "serialized"]
    .filter(Boolean)
    .join(", ");

function ScryfallChoices({ oracleId, face, current, onPick, digital, onLook }: { oracleId: string; face: "front" | "back"; current: ImageRef | null; onPick: (r: ImageRef) => void; digital: boolean; onLook: (l: Look) => void }) {
  const q = useQuery({ queryKey: printingsKey(oracleId), queryFn: ({ signal }) => getPrintings(oracleId, signal), staleTime: 30 * 60_000 });
  const list = (q.data?.printings ?? []).filter((p) => (digital || !p.digital) && (face === "front" ? p.image : p.back_image));
  if (q.isPending) return <Loading small>Loading its printings…</Loading>;
  if (q.error) return <ErrorText error={q.error} retry={() => void q.refetch()} small />;
  if (!list.length) return <EmptyState variant="compact">Yama has no printing of this {face === "back" ? "face" : "card"} with a picture.</EmptyState>;
  return (
    <ul className="pp-choices">
      {list.map((p) => {
        const ref: ImageRef = { src: "scryfall", id: p.id, face, set: p.set, number: p.number, picked: true };
        const extra = treatment(p);
        return (
          <Choice
            key={p.id}
            onLook={onLook}
            image={ref}
            name={`${p.set_name} ${p.number}`}
            chosen={current?.src === "scryfall" && current.id === p.id && (current.face ?? "front") === face}
            onPick={() => onPick(ref)}
            facts={`${p.set.toUpperCase()} ${p.number}${extra ? `, ${extra}` : ""}, about 300 dpi`}
          />
        );
      })}
    </ul>
  );
}

function CustomChoices({
  card,
  face,
  name,
  current,
  onPick,
  onLook,
}: {
  card: PrintCard | null;
  face: "front" | "back";
  name: string;
  current: ImageRef | null;
  onPick: (r: ImageRef) => void;
  onLook: (l: Look) => void;
}) {
  const q = useQuery({ queryKey: customCardsKey, queryFn: ({ signal }) => listCustomCards({ signal }), staleTime: 60_000 });
  const [filter, setFilter] = useState("");
  const [editing, setEditing] = useState<{ mode: "new" } | { mode: "edit"; card: CustomCard } | null>(null);
  const all = q.data?.cards ?? [];
  const currentCustom = current?.src === "custom" ? all.find((c) => c.id === current.id) ?? null : null;
  const lower = name.toLowerCase();
  const isMatch = (c: CustomCard) =>
    (!!card?.oracleId && c.oracle_id === card.oracleId) ||
    (!!c.real_name && c.real_name.toLowerCase() === lower) ||
    c.name.toLowerCase() === lower;
  const needle = filter.trim().toLowerCase();
  const list = [...all]
    .filter((c) => !needle || [c.name, c.real_name ?? "", c.group_name, c.spec.typeLine].join(" ").toLowerCase().includes(needle))
    .sort((a, b) => Number(isMatch(b)) - Number(isMatch(a)) || b.updated_at.localeCompare(a.updated_at));

  return (
    <div className="pp-custom-tab">
      <ActionBar>
        <Button variant="primary" size="small" onClick={() => setEditing({ mode: "new" })}>
          Design custom card for {name}
        </Button>
        {currentCustom && (
          <Button size="small" variant="outline" onClick={() => setEditing({ mode: "edit", card: currentCustom })}>
            Edit {currentCustom.name}
          </Button>
        )}
      </ActionBar>
      {q.isPending ? (
        <Loading small>Loading your custom cards…</Loading>
      ) : q.error ? (
        <ErrorText error={q.error} retry={() => void q.refetch()} small />
      ) : !all.length ? (
        <EmptyState variant="compact">You have no saved custom cards yet. Design one above with your own art and frame.</EmptyState>
      ) : (
        <>
          <Field label={`Find among ${all.length} custom cards`}>
            <input type="search" value={filter} onChange={(e) => setFilter(e.target.value)} placeholder="Name, official card, group…" />
          </Field>
          {!list.length ? (
            <EmptyState variant="compact">No custom cards match that search.</EmptyState>
          ) : (
            <ul className="pp-choices">
              {list.map((c) => {
                const ref: ImageRef = { src: "custom", id: c.id, rev: c.version, name: c.name };
                const matched = isMatch(c);
                const facts = [c.real_name ? `Reskin of ${c.real_name}` : null, c.group_name || null, "1200 dpi, best"].filter(Boolean).join(", ");
                return (
                  <Choice
                    key={c.id}
                    image={ref}
                    name={c.name}
                    chosen={current?.src === "custom" && current.id === c.id}
                    onPick={() => onPick(ref)}
                    onLook={onLook}
                    facts={facts}
                    pills={
                      <>
                        {matched && <StatusPill tone="good">Matches card</StatusPill>}
                        {c.group_name && <StatusPill>{c.group_name}</StatusPill>}
                      </>
                    }
                  />
                );
              })}
            </ul>
          )}
        </>
      )}
      {editing && (
        <CustomCardDialog
          title={editing.mode === "edit" ? `Edit ${editing.card.name}` : `Custom card for ${name}`}
          existing={editing.mode === "edit" ? editing.card : null}
          seedOracleId={editing.mode === "new" ? card?.oracleId : null}
          seedCardName={editing.mode === "new" ? name : null}
          seedFace={face}
          onSaveAndUse={(saved) => onPick({ src: "custom", id: saved.id, rev: saved.version, name: saved.name })}
          onClose={() => setEditing(null)}
        />
      )}
    </div>
  );
}

function UploadChoice({ onPick, card }: { onPick: (r: ImageRef) => void; card: { w: number; h: number } }) {
  const input = useRef<HTMLInputElement>(null);
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  return (
    <div className="pp-upload">
      <div className="help-heading pp-help-line">
        <p className="dim">It stays in this browser: Yama never uploads it, so on another device it shows as missing.</p>
        <HelpPopover label="Uploading a picture">
          <p>A picture of the card, ideally with about 3 mm of bleed around it (MPC Autofill's size, 69 × 94 mm for a 63 × 88 card). Yama finds the bleed from its shape.</p>
        </HelpPopover>
      </div>
      <input
        ref={input}
        type="file"
        accept="image/png,image/jpeg,image/webp"
        aria-label="Choose a picture"
        hidden
        onChange={async (e) => {
          const f = e.target.files?.[0];
          e.target.value = "";
          if (!f) return;
          setBusy(true);
          setError(null);
          try {
            const dpi = await uploadDpi(f, card.w, card.h);
            onPick({ src: "upload", key: await putUpload(f, f.name), name: f.name, ...(dpi ? { dpi } : {}) });
          } catch (err) {
            setError(err);
          } finally {
            setBusy(false);
          }
        }}
      />
      <Button disabled={busy} onClick={() => input.current?.click()}>
        {busy ? "Reading it…" : "Choose a picture"}
      </Button>
      {!!error && <ErrorText error={error} small />}
    </div>
  );
}

/**
 * Pictures chosen and not used yet: closing the picker, Back or a reload asks first. Only there
 * while there are some, as the page's own guard saves the project on the way out and mustn't be
 * answered for by this one.
 */
function MixGuard({ guard, onLeave }: { guard: { current: UnsavedGuard | null }; onLeave: () => void }) {
  const own = useUnsavedChanges(true, { onLeave });
  useEffect(() => {
    guard.current = own;
    return () => {
      guard.current = null;
    };
  });
  return <UnsavedPrompt guard={own} what="the pictures you chose" />;
}

/** The pictures a card's copies have, each with its share, and how many copies in all. */
function MixRows({ rows, total, step, remove, setTotal, onLook }: { rows: MixRow[]; total: number; step: (id: string, by: 1 | -1) => void; remove: (id: string) => void; setTotal: (n: number) => void; onLook: (r: MixRow) => void }) {
  return (
    <div className="pp-mix">
      <ul className="pp-mix-rows" aria-label="Pictures on its copies">
        {rows.map((r) => {
          const said = pictureWords(r.front);
          return (
            <li key={r.id} className="pp-mix-row">
              {r.front ? (
                <Button className="pp-mix-pic" onClick={() => onLook(r)} title={`Look closer: ${said}`} aria-label={`Look closer: ${said}`}>
                  <PrintImage image={r.front} name={said} />
                </Button>
              ) : (
                <PrintImage image={null} name={said} className="pp-mix-pic" />
              )}
              <span className="pp-reprint-qty">
                <Button size="small" variant="quiet" aria-label={`One fewer with ${said}`} disabled={rows.length < 2 || r.count <= 1} onClick={() => step(r.id, -1)}>
                  −
                </Button>
                <span aria-label={`${copiesWords(r.count)} with ${said}`}>{r.count}</span>
                <Button size="small" variant="quiet" aria-label={`One more with ${said}`} disabled={!rows.some((x) => x.id !== r.id && x.count > 1)} onClick={() => step(r.id, 1)}>
                  +
                </Button>
              </span>
              <Button size="small" variant="quiet" aria-label={`Take out ${said}`} disabled={rows.length < 2} onClick={() => remove(r.id)}>
                Take out
              </Button>
            </li>
          );
        })}
      </ul>
      <div className="pp-reprint-qty">
        <span>Copies in all</span>
        <Button size="small" variant="quiet" aria-label="One copy fewer in all" disabled={total <= rows.length} onClick={() => setTotal(total - 1)}>
          −
        </Button>
        <span aria-label={`${copiesWords(total)} in all`}>{total}</span>
        <Button size="small" variant="quiet" aria-label="One copy more in all" disabled={total >= rows.length * MAX_COPIES} onClick={() => setTotal(total + 1)}>
          +
        </Button>
      </div>
    </div>
  );
}

/**
 * The picker. `onPick` gets the picture and, for a card's face, whether to use it on every line
 * of the same card; for the card back, whether new projects start with it too.
 */
export function ArtPicker({
  target,
  onPick,
  onClose,
  settings,
  digital = false,
  mix,
}: {
  target: Target;
  onPick: (image: ImageRef | null, everyLine: boolean) => void;
  onClose: () => void;
  settings: PrintSettings;
  digital?: boolean;
  /** For a card's front: its copies can have different pictures. */
  mix?: Mix;
}) {
  const isBack = target.kind === "back";
  const card = target.kind === "face" ? target.card : null;
  const face = target.kind === "face" ? target.face : "front";
  const name = card ? (face === "back" && card.backName ? card.backName : card.name) : "Card back";
  const current = target.kind === "face" ? (face === "front" ? target.card.front : (target.card.back ?? null)) : target.current;
  const [everyLine, setEveryLine] = useState(false);
  const [look, setLook] = useState<Look | null>(null);
  const [mixing, setMixing] = useState(!!mix && target.kind === "face" && !!target.mix);
  const [before] = useState<MixRow[]>(mix?.rows ?? []);
  /** The pictures now, and the copies wanted in all: more pictures than that add copies, until some are taken out again. */
  const [draft, setDraft] = useState(() => ({ rows: before, wanted: mixTotal(before) }));
  const { rows, wanted } = draft;
  // An upload is read before it's added: it goes in beside what was pressed meanwhile.
  const latest = useRef(draft);
  const put = (next: Partial<typeof draft>) => {
    latest.current = { ...latest.current, ...next };
    setDraft(latest.current);
    setFull(false);
  };
  const [full, setFull] = useState(false);
  const changed = JSON.stringify(rows) !== JSON.stringify(before);
  const showing = (list: MixRow[], image: ImageRef) => list.filter((r) => r.front && imageKey(r.front) === imageKey(image));
  const copiesOf = (image: ImageRef) => mixTotal(showing(rows, image));
  /** A picture pressed with Different pictures on: it gets a share of the copies, or gives them back. */
  const pickMixed = (image: ImageRef) => {
    const { rows: now, wanted: all } = latest.current;
    const has = showing(now, image);
    // The same file chosen again is being added, so it stays.
    if (has.length) return image.src === "upload" ? undefined : put({ rows: has.reduce((left, r) => mixRemove(left, r.id, all), now) });
    // A line with no picture yet, or an older save of the same design, gets this picture.
    const stale = now.find((r) => !r.front || (image.src === "custom" && r.front.src === "custom" && r.front.id === image.id));
    if (stale) return put({ rows: now.map((r) => (r === stale ? { ...r, front: image } : r)) });
    // One taken out and put back is its own line again, with the back and marks it had.
    const again = showing(before, image).find((r) => !now.some((x) => x.id === r.id));
    // Lines taken out make room for as many new ones.
    if (now.length - before.length >= (mix?.room ?? 0)) return setFull(true);
    put({ rows: mixAdd(now, { id: again?.id ?? newLineId(), front: image }, all) });
  };
  const pick = (r: ImageRef | null) => {
    if (mixing && r) {
      pickMixed(r);
      return setLook(null);
    }
    onPick(r, everyLine);
    onClose();
  };
  const guard = useRef<UnsavedGuard | null>(null);
  const close = () => (guard.current ? guard.current.close(onClose) : onClose());
  // A card back, or a plain card's own back, has no Scryfall picture.
  const ownBack = isBack || (face === "back" && !card?.backName);
  // A back's list holds MPC Autofill's backs and Magic's own (a Scryfall picture), so it has no Scryfall tab.
  const sources: [Source, string][] = ownBack
    ? [["mpc", "Card backs"], ["upload", "Upload"]]
    : [["mpc", "MPC Autofill"], ["scryfall", "Scryfall"], ["custom", "Custom card"], ["upload", "Upload"]];
  const [source, setSource] = useState<Source>(
    current?.src === "upload" ? "upload" : current?.src === "custom" && !ownBack ? "custom" : current?.src === "scryfall" && !ownBack ? "scryfall" : "mpc",
  );
  const picker = (
    <Dialog title={isBack ? "Card back" : face === "back" && !card?.backName ? `Own back for ${name}` : `Picture for ${name}`} onClose={close} className="pp-picker">
      <div className="stack">
      {mix && (
        <Segmented
          label="Pictures on its copies"
          value={mixing}
          options={[
            [false, before.length > 1 ? "Change this one" : "One picture"],
            [true, "Different pictures"],
          ]}
          onChange={setMixing}
        />
      )}
      {mixing ? (
        <MixRows
          rows={rows}
          total={mixTotal(rows)}
          step={(id, by) => put({ rows: mixStep(rows, id, by) })}
          remove={(id) => put({ rows: mixRemove(rows, id, wanted) })}
          setTotal={(n) => put({ rows: mixWithTotal(rows, n), wanted: n })}
          onLook={(r) => r.front && setLook({ image: r.front, name, facts: sourceLine(r.front) })}
        />
      ) : (
      <div className="pp-picker-head">
        {current ? (
          <Button className="pp-picker-current" onClick={() => setLook({ image: current, name, facts: sourceLine(current) })} title="Look closer" aria-label={`Look closer at the picture now: ${name}`}>
            <PrintImage image={current} name={name} size="large" />
          </Button>
        ) : (
          <PrintImage image={current} name={name} size="large" className="pp-picker-none" />
        )}
        <div className="pp-picker-now">
          <p className="small dim">{current ? sourceLine(current) : isBack ? "No card back: the sheets print fronts only, and double-faced cards their own backs." : "No picture yet."}</p>
          {card && (
            <CheckRow checked={everyLine} onChange={(e) => setEveryLine(e.target.checked)}>
              Use for every {name} in this project
            </CheckRow>
          )}
          {isBack && (
            <CheckRow checked={everyLine} onChange={(e) => setEveryLine(e.target.checked)}>
              New projects start with the back I pick (saved in your default print profile)
            </CheckRow>
          )}
          {isBack && current && (
            <Button variant="quiet" size="small" onClick={() => pick(null)}>
              No card back
            </Button>
          )}
        </div>
      </div>
      )}
      <Segmented label="Where the picture comes from" value={source} options={sources} onChange={setSource} />
      <div className="pp-picker-body">
        {/* A card back, or a plain card's own back: MPC Autofill's card backs. A double-faced card's back face: its own images. */}
        {source === "mpc" && <MpcChoices key={name} name={name} token={!!card?.token} current={current} onPick={pick} backs={ownBack} settings={settings} onLook={setLook} />}
        {source === "scryfall" &&
          (card?.oracleId ? (
            <ScryfallChoices oracleId={card.oracleId} face={face} current={current} onPick={pick} digital={digital} onLook={setLook} />
          ) : (
            <EmptyState variant="compact">No Scryfall printings: Yama doesn't recognise this name.</EmptyState>
          ))}
        {source === "custom" && <CustomChoices card={card} face={face} name={name} current={current} onPick={pick} onLook={setLook} />}
        {source === "upload" && <UploadChoice onPick={pick} card={{ w: settings.cardW, h: settings.cardH }} />}
      </div>
      {mixing && mix && (
        <div className="pp-mix-bar">
          <span role="status">
            {copiesWords(mixTotal(rows))}, {rows.length} {rows.length === 1 ? "picture" : "pictures"}
            {full ? ". This project has no room for another." : ""}
          </span>
          <Button
            variant="primary"
            disabled={!changed}
            onClick={() => {
              mix.onUse(rows, before);
              onClose();
            }}
          >
            Use these pictures
          </Button>
        </div>
      )}
      </div>
    </Dialog>
  );
  return (
    <>
      <Copies.Provider value={mixing ? copiesOf : null}>{picker}</Copies.Provider>
      {changed && <MixGuard guard={guard} onLeave={onClose} />}
      {look && (
        <ZoomDialog
          image={look.image}
          name={look.name}
          facts={look.facts}
          onClose={() => setLook(null)}
          action={
            look.pick && (
              <Button variant="primary" onClick={look.pick}>
                {!mixing ? "Use this picture" : copiesOf(look.image) ? "Take this picture out" : "Add this picture"}
              </Button>
            )
          }
        />
      )}
    </>
  );
}

/** Whether two pictures are the same one. */
export const samePicture = (a: ImageRef | null | undefined, b: ImageRef | null | undefined) => (a && b ? imageKey(a) === imageKey(b) : !a && !b);
