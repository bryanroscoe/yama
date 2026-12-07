// Choosing a face's picture: MPC Autofill's community-made images (the sharpest, best first), Scryfall's
// printings (every frame Wizards printed, at about 300 dpi), or your own upload. Also the card
// back, from MPC Autofill's card backs or an upload.
import type { MpcImage } from "@yama/core/plan";
import { imageKey, isOdd, qualityOf, rankImages, type ImageOrder, type ImageRef, type PrintCard, type PrintSettings } from "@yama/core/print";
import { useQuery, type QueryClient } from "@tanstack/react-query";
import { useRef, useState, type ReactNode } from "react";
import { Button, CheckRow, Dialog, EmptyState, ErrorText, Field, Loading, Segmented, StatusPill } from "../components/ui";
import { getPrintings, printingsKey, searchMpc, type MpcAnswer, type Printing } from "./api";
import { fromMpc } from "./fill";
import { putUpload, sourceLine, uploadDpi } from "./images";
import { PrintImage } from "./PrintImage";
import { QualityPill } from "./Quality";
import { knownStamp, useStamp } from "./stamps";

type Source = "mpc" | "scryfall" | "upload";

/** What the picker is choosing for. */
export type Target = { kind: "face"; card: PrintCard; face: "front" | "back" } | { kind: "back"; current: ImageRef | null };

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

function Choice({ image, name, chosen, onPick, facts, pills }: { image: ImageRef; name: string; chosen: boolean; onPick: () => void; facts: string; pills?: ReactNode }) {
  return (
    <li>
      <Button className={["pp-choice", chosen && "is-chosen"].filter(Boolean).join(" ")} aria-pressed={chosen} onClick={onPick} title={facts}>
        <PrintImage image={image} name={name} className="pp-choice-img" />
        {pills && <span className="pp-choice-pills">{pills}</span>}
        <span className="pp-choice-facts small">{facts}</span>
      </Button>
    </li>
  );
}

/** One of MPC Autofill's images: its resolution, tags, holo stamp (looked at as it shows) and how many on Yama picked it. */
function MpcChoice({ img, asked, current, onPick }: { img: MpcImage; asked: string; current: ImageRef | null; onPick: (r: ImageRef) => void }) {
  const stamp = useStamp(img.id);
  const ref = fromMpc(img, true);
  const tags = (img.tags ?? []).filter((t) => t !== "Upscaled Scan").slice(0, 3);
  const facts = [img.source, qualityOf(ref).words, ...tags, img.picks ? `picked ${img.picks}× on Yama` : null].filter(Boolean).join(", ");
  return (
    <Choice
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
          {isOdd(img) && <StatusPill>Other art</StatusPill>}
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

function MpcChoices({ name, token, current, onPick, backs = false, settings }: { name: string; token: boolean; current: ImageRef | null; onPick: (r: ImageRef) => void; backs?: boolean; settings: Pick<PrintSettings, "imageOrder" | "avoidStamp"> }) {
  const [asked, setAsked] = useState(name.trim());
  const [typed, setTyped] = useState(name.trim());
  const [order, setOrder] = useState<ImageOrder>(settings.imageOrder);
  const [noStamp, setNoStamp] = useState(false);
  const [sharpest, setSharpest] = useState(false);
  const q = useQuery({
    queryKey: backs ? backsKey : mpcKey(asked, token),
    queryFn: async () => {
      if (backs) return (await searchMpc([], [], true)).cardbacks;
      const a = await searchMpc(token ? [] : [asked], token ? [asked] : []);
      return (token ? a.tokens?.[asked] : a.cards[asked]) ?? [];
    },
    staleTime: 30 * 60_000,
  });
  // Re-ranked as stamps come in, so a stamp-free image moves up.
  useStamp(null);
  const all: MpcImage[] = q.data ?? [];
  const list = rankImages(all, order, { avoidStamp: settings.avoidStamp, stamp: (id) => knownStamp(id) ?? undefined }).filter(
    (img) => (!noStamp || knownStamp(img.id) !== true) && (!sharpest || (img.dpi ?? 0) >= 1150),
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
      {q.isPending ? (
        <Loading small>Asking MPC Autofill…</Loading>
      ) : q.error ? (
        <ErrorText error={q.error} retry={() => void q.refetch()} small />
      ) : !all.length ? (
        <EmptyState variant="compact">MPC Autofill has no image of {asked}. Try Scryfall, another name, or upload one.</EmptyState>
      ) : (
        <>
          <div className="pp-picker-filters">
            <Field label="Order" className="pp-num">
              <select value={order} onChange={(e) => setOrder(e.target.value as ImageOrder)}>
                {ORDERS.map(([v, label]) => (
                  <option key={v} value={v}>
                    {label}
                  </option>
                ))}
              </select>
            </Field>
            <CheckRow checked={noStamp} onChange={(e) => setNoStamp(e.target.checked)}>
              No holo stamp
            </CheckRow>
            <CheckRow checked={sharpest} onChange={(e) => setSharpest(e.target.checked)}>
              1200 dpi only
            </CheckRow>
          </div>
          {list.length ? (
            <ul className="pp-choices">
              {list.map((img) => (
                <MpcChoice key={img.id} img={img} asked={asked} current={current} onPick={onPick} />
              ))}
            </ul>
          ) : (
            <EmptyState variant="compact">None of its {all.length} images fit those filters.</EmptyState>
          )}
        </>
      )}
    </>
  );
}

const treatment = (p: Printing) =>
  [p.full_art && "full art", p.border === "borderless" && "borderless", ...p.frame_effects.filter((f) => ["showcase", "extendedart", "etched", "inverted"].includes(f)).map((f) => (f === "extendedart" ? "extended art" : f)), p.promo_types.includes("serialized") && "serialized"]
    .filter(Boolean)
    .join(", ");

function ScryfallChoices({ oracleId, face, current, onPick, digital }: { oracleId: string; face: "front" | "back"; current: ImageRef | null; onPick: (r: ImageRef) => void; digital: boolean }) {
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

function UploadChoice({ onPick, card }: { onPick: (r: ImageRef) => void; card: { w: number; h: number } }) {
  const input = useRef<HTMLInputElement>(null);
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  return (
    <div className="pp-upload">
      <p className="dim">
        A picture of the card, ideally with about 3 mm of bleed around it (MPC Autofill's size, 69 × 94 mm for a 63 × 88 card). Yama finds the bleed from its
        shape. It stays in this browser: Yama never uploads it, so on another device it shows as missing.
      </p>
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
 * The picker. `onPick` gets the picture and, for a card's face, whether to use it on every line
 * of the same card.
 */
export function ArtPicker({
  target,
  onPick,
  onClose,
  settings,
  digital = false,
}: {
  target: Target;
  onPick: (image: ImageRef | null, everyLine: boolean) => void;
  onClose: () => void;
  settings: PrintSettings;
  digital?: boolean;
}) {
  const isBack = target.kind === "back";
  const card = target.kind === "face" ? target.card : null;
  const face = target.kind === "face" ? target.face : "front";
  const name = card ? (face === "back" && card.backName ? card.backName : card.name) : "Card back";
  const current = target.kind === "face" ? (face === "front" ? target.card.front : (target.card.back ?? null)) : target.current;
  const [source, setSource] = useState<Source>(current?.src ?? (isBack ? "mpc" : "mpc"));
  const [everyLine, setEveryLine] = useState(false);
  const pick = (r: ImageRef | null) => {
    onPick(r, everyLine);
    onClose();
  };
  // A card back, or a plain card's own back, has no Scryfall picture.
  const ownBack = isBack || (face === "back" && !card?.backName);
  const sources: [Source, string][] = ownBack ? [["mpc", "MPC Autofill"], ["upload", "Upload"]] : [["mpc", "MPC Autofill"], ["scryfall", "Scryfall"], ["upload", "Upload"]];
  return (
    <Dialog title={isBack ? "Card back" : face === "back" && !card?.backName ? `Own back for ${name}` : `Picture for ${name}`} onClose={onClose} className="pp-picker">
      <div className="pp-picker-head">
        <PrintImage image={current} name={name} size="large" className="pp-picker-current" />
        <div className="pp-picker-now">
          <p className="small dim">{current ? sourceLine(current) : isBack ? "No card back: the sheets print fronts only, and double-faced cards their own backs." : "No picture yet."}</p>
          {card && (
            <CheckRow checked={everyLine} onChange={(e) => setEveryLine(e.target.checked)}>
              Use it on every line of {name}
            </CheckRow>
          )}
          {isBack && current && (
            <Button variant="quiet" size="small" onClick={() => pick(null)}>
              No card back
            </Button>
          )}
        </div>
      </div>
      <Segmented label="Where the picture comes from" value={source} options={sources} onChange={setSource} />
      <div className="pp-picker-body">
        {/* A card back, or a plain card's own back: MPC Autofill's card backs. A double-faced card's back face: its own images. */}
        {source === "mpc" && <MpcChoices key={name} name={name} token={!!card?.token} current={current} onPick={pick} backs={ownBack} settings={settings} />}
        {source === "scryfall" &&
          (card?.oracleId ? (
            <ScryfallChoices oracleId={card.oracleId} face={face} current={current} onPick={pick} digital={digital} />
          ) : (
            <EmptyState variant="compact">Yama doesn't know this card, so it has no Scryfall printings for it.</EmptyState>
          ))}
        {source === "upload" && <UploadChoice onPick={pick} card={{ w: settings.cardW, h: settings.cardH }} />}
      </div>
    </Dialog>
  );
}

/** Whether two pictures are the same one. */
export const samePicture = (a: ImageRef | null | undefined, b: ImageRef | null | undefined) => (a && b ? imageKey(a) === imageKey(b) : !a && !b);
