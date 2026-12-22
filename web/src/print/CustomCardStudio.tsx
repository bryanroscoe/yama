// Custom proxy card studio: live high-DPI canvas editor for reskinning real Magic cards (with
// automatic Godzilla-style nickname bar and Oracle rules prefill) or building custom cards and
// tokens from scratch. Used both at `/print/custom/:id` (`/print/custom/new`) and inside a Dialog
// launched directly from PrintBuilder / ArtPicker.
import {
  cleanCustomCardSpec,
  CUSTOM_COLORS,
  CUSTOM_FONT_STYLES,
  CUSTOM_FRAMES,
  CUSTOM_RARITIES,
  DEFAULT_ART_TRANSFORM,
  defaultCustomSpec,
  specFromSeed,
  type CardSeed,
  type CustomCard,
  type CustomCardSpec,
  type CustomColor,
  type CustomFontStyle,
  type CustomFrame,
  type CustomRarity,
} from "@yama/core/print";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { useNavigate, useParams, useSearchParams } from "react-router";
import { api, ApiError } from "../api";
import { HelpPopover } from "../components/HelpPopover";
import { ActionBar, BackLink, Button, Dialog, EmptyState, ErrorText, Field, Loading, PageHeader, Segmented, StatusPill } from "../components/ui";
import { saveFile } from "../download";
import { UnsavedPrompt, useUnsavedChanges } from "../unsaved";
import { customCardKey, customCardsKey, getCardSeed, getCardSeedByName, getCustomCard, invalidateCustomPreview, saveCustomCard } from "./customApi";
import { renderCustomCardBlob, renderCustomCardCanvas } from "./customRender";
import { syncOneCustomCard } from "./customScanSync";
import { newLineId } from "./fill";
import { getUpload, putUpload } from "./images";
import "./print.css";

type EditorTab = "card" | "art" | "frame";

const FRAME_LABELS: Record<CustomFrame, string> = {
  borderless: "Borderless full-art",
  showcase: "Dark showcase",
  modern: "Classic modern",
  extended: "Extended art",
  "fullart-land": "Full-art land",
};

const COLOR_LABELS: Record<CustomColor, string> = {
  auto: "Auto (from cost)",
  W: "White",
  U: "Blue",
  B: "Black",
  R: "Red",
  G: "Green",
  gold: "Multicolor gold",
  artifact: "Artifact steel",
  land: "Land bronze",
  colorless: "Colorless",
};

const RARITY_LABELS: Record<CustomRarity, string> = {
  none: "None",
  common: "Common",
  uncommon: "Uncommon",
  rare: "Rare",
  mythic: "Mythic",
  special: "Special",
};

const FONT_LABELS: Record<CustomFontStyle, string> = {
  classic: "Classic serif",
  gothic: "Gothic serif",
  clean: "Clean display",
};

const QUICK_MANA = ["{W}", "{U}", "{B}", "{R}", "{G}", "{C}", "{1}", "{2}", "{X}", "{T}"] as const;

const isMissing = (e: unknown) => e instanceof ApiError && e.status === 404;

const safeFile = (name: string) => name.replace(/[\\/:*?"<>|]+/g, "").trim() || "custom-card";

/** Interactive live canvas stage with drag-to-pan artwork and optional 3 mm bleed / trim guides. */
function CardStage({
  spec,
  onTransform,
  bleedPreview,
  onOverflow,
}: {
  spec: CustomCardSpec;
  onTransform: (t: CustomCardSpec["artTransform"]) => void;
  bleedPreview: boolean;
  onOverflow?: (overflowed: boolean) => void;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [rendering, setRendering] = useState(false);
  const drag = useRef<{ x: number; y: number; origX: number; origY: number } | null>(null);

  useEffect(() => {
    let live = true;
    const timer = window.setTimeout(() => {
      setRendering(true);
      void renderCustomCardCanvas(spec, {
        dpi: 280,
        bleedMm: bleedPreview ? 3.175 : 0,
        showGuides: bleedPreview,
        onMetrics: (m) => {
          if (live) onOverflow?.(m.overflowed);
        },
      })
        .then((rendered) => {
          if (!live || !canvasRef.current) {
            rendered.width = 0;
            rendered.height = 0;
            return;
          }
          const dst = canvasRef.current;
          dst.width = rendered.width;
          dst.height = rendered.height;
          const ctx = dst.getContext("2d");
          ctx?.drawImage(rendered, 0, 0);
          rendered.width = 0;
          rendered.height = 0;
        })
        .finally(() => {
          if (live) setRendering(false);
        });
    }, 45);
    return () => {
      live = false;
      window.clearTimeout(timer);
    };
  }, [spec, bleedPreview]);

  const hasArt = spec.art.src !== "none";

  return (
    <div className="cc-stage-frame">
      <canvas
        ref={canvasRef}
        className={["cc-canvas", bleedPreview ? "has-bleed" : "is-trimmed", hasArt && "is-draggable"].filter(Boolean).join(" ")}
        aria-label={`Preview of ${spec.name}`}
        onPointerDown={(e) => {
          if (!hasArt) return;
          e.currentTarget.setPointerCapture(e.pointerId);
          drag.current = { x: e.clientX, y: e.clientY, origX: spec.artTransform.x, origY: spec.artTransform.y };
        }}
        onPointerMove={(e) => {
          if (!drag.current || !canvasRef.current) return;
          const rect = canvasRef.current.getBoundingClientRect();
          if (rect.width <= 0 || rect.height <= 0) return;
          const dx = ((e.clientX - drag.current.x) / rect.width) * 2;
          const dy = ((e.clientY - drag.current.y) / rect.height) * 2;
          onTransform({
            ...spec.artTransform,
            x: Math.max(-1, Math.min(1, Math.round((drag.current.origX + dx) * 1000) / 1000)),
            y: Math.max(-1, Math.min(1, Math.round((drag.current.origY + dy) * 1000) / 1000)),
          });
        }}
        onPointerUp={(e) => {
          if (drag.current) {
            drag.current = null;
            if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
          }
        }}
      />
      {rendering && <span className="cc-render-dot" aria-hidden="true" />}
    </div>
  );
}

/** Shared editor workbench used both on `/print/custom/:id` and inside `CustomCardDialog`. */
export function CustomCardEditor({
  cardId,
  initialSpec,
  initialVersion,
  deleted = false,
  seedOracleId,
  seedCardName,
  seedFace = "front",
  saveLabel = "Save",
  onSaved,
  onCancel,
  onUnsaved,
}: {
  cardId: string;
  initialSpec: CustomCardSpec;
  initialVersion: number;
  /** The saved card is gone, so a save makes it anew. */
  deleted?: boolean;
  seedOracleId?: string | null;
  seedCardName?: string | null;
  seedFace?: "front" | "back";
  saveLabel?: string;
  onSaved?: (saved: CustomCard) => void;
  onCancel?: () => void;
  /** Told whether closing now would lose edits, for the page's or dialog's own guard. */
  onUnsaved?: (unsaved: boolean) => void;
}) {
  const qc = useQueryClient();
  const [spec, setRawSpec] = useState<CustomCardSpec>(() => cleanCustomCardSpec(initialSpec));
  const editGen = useRef(0);
  const [unsaved, setUnsaved] = useState(false);
  useEffect(() => onUnsaved?.(unsaved), [unsaved, onUnsaved]);
  const setSpec = (next: CustomCardSpec | ((cur: CustomCardSpec) => CustomCardSpec)) => {
    editGen.current += 1;
    setUnsaved(true);
    setRawSpec(next);
  };
  const [version, setVersion] = useState(initialVersion);
  const [tab, setTab] = useState<EditorTab>("card");
  const [bleedPreview, setBleedPreview] = useState(false);
  const [textOverflow, setTextOverflow] = useState(false);
  const [statusNote, setStatusNote] = useState<string | null>(null);
  const [exporting, setExporting] = useState(false);
  const [artError, setArtError] = useState<unknown>(null);
  const [artDims, setArtDims] = useState<{ w: number; h: number } | null>(null);

  // "Start from a Magic card" quick lookup.
  const [lookup, setLookup] = useState("");
  const [lookupBusy, setLookupBusy] = useState(false);
  const [lookupError, setLookupError] = useState<unknown>(null);
  const [seededPrinting, setSeededPrinting] = useState<string | null>(null);
  const [seededArtist, setSeededArtist] = useState<string | null>(null);
  const [seededArtFace, setSeededArtFace] = useState<"front" | "back">("front");
  const seededOfficialName = useRef<string | null>(null);
  const realNameCleared = useRef(false);
  const autoSuggestions = useQuery({
    queryKey: ["cards-autocomplete", lookup.trim()],
    queryFn: ({ signal }) => api<string[]>(`/api/cards/autocomplete?q=${encodeURIComponent(lookup.trim())}`, { signal }),
    enabled: lookup.trim().length >= 2,
    staleTime: 60_000,
  });

  const applySeed = (seed: CardSeed, face: "front" | "back" = "front", preserveArt = true) => {
    setSeededPrinting(seed.printing_id);
    setSeededArtist(seed.artist ?? null);
    setSeededArtFace(face);
    const faceIdx = face === "back" && seed.faces.length > 1 ? 1 : 0;
    seededOfficialName.current = seed.faces[faceIdx]?.name ?? seed.name;
    realNameCleared.current = false;
    setSpec((cur) => {
      const next = specFromSeed(seed, {
        face,
        frame: cur.frame,
        group: cur.group,
        useScryfallArt: !preserveArt && cur.art.src === "none",
      });
      return {
        ...next,
        art: preserveArt && cur.art.src !== "none" ? cur.art : next.art,
        artTransform: preserveArt && cur.art.src !== "none" ? cur.artTransform : { ...DEFAULT_ART_TRANSFORM },
        artist: preserveArt && cur.artist ? cur.artist : next.artist,
        setCode: cur.setCode,
        collectorNumber: cur.collectorNumber,
        footerNote: cur.footerNote,
        fontStyle: cur.fontStyle,
        textBoxOpacity: cur.textBoxOpacity,
      };
    });
    setStatusNote(`Loaded ${seed.name}. Rename it to show "${seed.name}" in the nickname bar.`);
  };

  // Prefill from an existing card when launched from PrintBuilder ("Customize Buster Sword").
  const didSeed = useRef(false);
  useEffect(() => {
    if (didSeed.current || initialVersion > 0 || (!seedOracleId && !seedCardName)) return;
    const ctrl = new AbortController();
    const load = seedOracleId ? getCardSeed(seedOracleId, ctrl.signal) : getCardSeedByName(seedCardName!, ctrl.signal);
    void load
      .then((seed) => {
        if (ctrl.signal.aborted || editGen.current > 0) return;
        didSeed.current = true;
        applySeed(seed, seedFace, true);
        // The card's own words, nothing typed yet: closing now loses nothing.
        setUnsaved(false);
      })
      .catch((e: unknown) => {
        // A line may be named after an uploaded picture: no such card is no error then.
        if (!ctrl.signal.aborted && !isMissing(e)) setLookupError(e);
      });
    return () => ctrl.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [seedOracleId, seedCardName, seedFace, initialVersion]);

  const fileInput = useRef<HTMLInputElement>(null);

  const uploadKey = spec.art.src === "upload" ? spec.art.key : null;
  const [artMissing, setArtMissing] = useState(false);
  useEffect(() => {
    setArtMissing(false);
    if (!uploadKey) return;
    let live = true;
    void getUpload(uploadKey).then((blob) => {
      if (live) setArtMissing(!blob);
    });
    return () => {
      live = false;
    };
  }, [uploadKey]);

  // The credit "Use Scryfall art" filled in goes when that art does; one typed by hand stays.
  const filledArtist = useRef<string | null>(null);
  const artistWithoutScryfallArt = (s: CustomCardSpec) =>
    s.art.src === "scryfall" && s.artist === filledArtist.current ? undefined : s.artist;

  const handleArtFile = async (file: File) => {
    setArtError(null);
    try {
      const bmp = await createImageBitmap(file);
      const dims = { w: bmp.width, h: bmp.height };
      bmp.close();
      const key = await putUpload(file, file.name);
      setArtDims(dims);
      setArtMissing(false);
      setSpec((s) => ({
        ...s,
        art: { src: "upload", key, name: file.name },
        artist: artistWithoutScryfallArt(s),
        artTransform: { ...DEFAULT_ART_TRANSFORM },
      }));
      setStatusNote(`Loaded ${file.name} (${dims.w} × ${dims.h} px). Drag the preview to reposition.`);
    } catch (e) {
      setArtError(e);
    }
  };

  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => void (mounted.current = false);
  }, []);

  const save = useMutation({
    mutationFn: (vars: { spec: CustomCardSpec; version: number; gen: number }) => saveCustomCard(cardId, vars.spec, vars.version),
    onSuccess: (saved, vars) => {
      setVersion(saved.version);
      invalidateCustomPreview(saved.id);
      qc.setQueryData(customCardKey(saved.id), saved);
      void qc.invalidateQueries({ queryKey: customCardsKey });
      void syncOneCustomCard(saved);
      if (editGen.current === vars.gen) {
        setRawSpec(cleanCustomCardSpec(saved.spec));
        setUnsaved(false);
        setStatusNote("Saved.");
        // Left while it saved: don't pull them back or change the card they left.
        if (mounted.current) onSaved?.(saved);
      } else {
        setStatusNote("Saved earlier version — you have newer unsaved edits.");
      }
    },
    onError: (e) => {
      // Deleted elsewhere since it opened: the next save makes it anew.
      if (isMissing(e)) setVersion(0);
    },
  });

  const downloadPng = async (withBleed: boolean) => {
    setExporting(true);
    setArtError(null);
    try {
      const blob = await renderCustomCardBlob(spec, {
        dpi: 1200,
        bleedMm: withBleed ? 3.175 : 0,
        format: "image/png",
        strictArt: true,
        strictText: true,
      });
      await saveFile(blob, `${safeFile(spec.name)}${withBleed ? "-bleed" : ""}-1200dpi.png`);
      setStatusNote(`Downloaded 1200 dpi PNG${withBleed ? " with 3.175 mm bleed" : ""}.`);
    } catch (e) {
      setArtError(e);
    } finally {
      setExporting(false);
    }
  };

  const handleNameChange = (nextName: string) => {
    setSpec((cur) => {
      // When reskinning a real card, automatically preserve the seeded official card name in the
      // nickname bar once the title differs, unless the user explicitly cleared the nickname bar.
      const official = seededOfficialName.current;
      const shouldSetReal =
        !!official && !realNameCleared.current && !cur.realName && nextName.trim().toLowerCase() !== official.toLowerCase();
      // Back to the card's own name: the nickname bar would only repeat the title.
      const repeatsTitle = !!official && cur.realName === official && nextName.trim().toLowerCase() === official.toLowerCase();
      return { ...cur, name: nextName, ...(shouldSetReal ? { realName: official } : repeatsTitle ? { realName: undefined } : {}) };
    });
  };

  const useSeedByName = async (name: string) => {
    const trimmed = name.trim();
    if (!trimmed) return;
    setLookupBusy(true);
    setLookupError(null);
    try {
      const seed = await getCardSeedByName(trimmed);
      applySeed(seed, "front", true);
      setLookup("");
    } catch (e) {
      setLookupError(e);
    } finally {
      setLookupBusy(false);
    }
  };

  const effectiveArtDpi = artDims ? Math.round(Math.min(artDims.w / 63, artDims.h / 88) * 25.4) : null;

  return (
    <div className="cc-studio">
      <div className="cc-stage">
        <CardStage
          spec={spec}
          bleedPreview={bleedPreview}
          onTransform={(artTransform) => setSpec((s) => ({ ...s, artTransform }))}
          onOverflow={setTextOverflow}
        />
        <div className="cc-stage-controls">
          <Segmented
            label="Preview"
            value={bleedPreview ? "bleed" : "trim"}
            options={[
              ["trim", "Card"],
              ["bleed", "With 3 mm bleed"],
            ]}
            onChange={(v) => setBleedPreview(v === "bleed")}
            compact
          />
          {spec.art.src !== "none" && (
            <Field label={`Art zoom (${Math.round(spec.artTransform.scale * 100)}%)`} className="cc-zoom-field">
              <input
                type="range"
                min={0.5}
                max={3}
                step={0.02}
                value={spec.artTransform.scale}
                onChange={(e) => setSpec((s) => ({ ...s, artTransform: { ...s.artTransform, scale: Number(e.target.value) } }))}
              />
            </Field>
          )}
          <ActionBar>
            <Button size="small" variant="outline" disabled={exporting || textOverflow} onClick={() => void downloadPng(false)}>
              {exporting ? "Rendering…" : "PNG (1200 dpi)"}
            </Button>
            <Button size="small" variant="outline" disabled={exporting || textOverflow} onClick={() => void downloadPng(true)}>
              PNG with bleed
            </Button>
          </ActionBar>
          {textOverflow && (
            <p className="small" role="alert">
              <StatusPill tone="warn">Check</StatusPill> Rules or flavor text overflows the text box. Shorten it or lower Text size in the Frame tab before exporting.
            </p>
          )}
          {!!artError && tab !== "art" && <ErrorText error={artError} small />}
        </div>
      </div>

      <div className="cc-controls">
        <div className="cc-controls-head">
          <Segmented
            label="Editor section"
            value={tab}
            options={[
              ["card", "Card"],
              ["art", "Art"],
              ["frame", "Frame"],
            ]}
            onChange={setTab}
            compact
          />
          <HelpPopover label="Custom cards">
            <p>
              Start from any Magic card to prefill its rules and mana symbols, then rename it to add a nickname plate automatically. Custom art stays in this browser; the card
              recipe saves to your account and prints at native 1200 dpi.
            </p>
          </HelpPopover>
        </div>

        <div className="cc-controls-body">
          {tab === "card" && (
            <div className="cc-fields">
              <form
                className="cc-seed-row"
                onSubmit={(e) => {
                  e.preventDefault();
                  void useSeedByName(lookup);
                }}
              >
                <Field label="Start from a Magic card">
                  <input
                    value={lookup}
                    onChange={(e) => setLookup(e.target.value)}
                    placeholder="Buster Sword, Syr Gwyn, Sol Ring…"
                    list="cc-card-suggestions"
                    maxLength={150}
                  />
                </Field>
                <datalist id="cc-card-suggestions">
                  {(autoSuggestions.data ?? []).slice(0, 12).map((n) => (
                    <option key={n} value={n} />
                  ))}
                </datalist>
                <Button type="submit" disabled={!lookup.trim() || lookupBusy}>
                  {lookupBusy ? "Loading…" : "Load card"}
                </Button>
              </form>
              {!!lookupError && <ErrorText error={lookupError} small />}

              <div className="cc-two">
                <Field label="Card name">
                  <input value={spec.name} maxLength={150} onChange={(e) => handleNameChange(e.target.value)} placeholder="Dragonslayer" />
                </Field>
                <Field label="Mana cost">
                  <input
                    value={spec.manaCost ?? ""}
                    maxLength={80}
                    onChange={(e) => setSpec((s) => ({ ...s, manaCost: e.target.value || undefined }))}
                    placeholder="{3}{R}{W}{B}"
                  />
                </Field>
              </div>

              <div className="cc-mana-chips" aria-label="Insert mana symbol">
                {QUICK_MANA.map((sym) => (
                  <Button
                    key={sym}
                    size="small"
                    variant="quiet"
                    onClick={() => setSpec((s) => ({ ...s, manaCost: `${s.manaCost ?? ""}${sym}` }))}
                  >
                    {sym}
                  </Button>
                ))}
              </div>

              <Field label="Official card name (nickname bar)">
                <input
                  value={spec.realName ?? ""}
                  maxLength={150}
                  onChange={(e) => {
                    realNameCleared.current = !e.target.value.trim();
                    setSpec((s) => ({ ...s, realName: e.target.value || undefined }));
                  }}
                  placeholder="Optional: e.g. Buster Sword"
                />
              </Field>

              <Field label="Type line">
                <input
                  value={spec.typeLine}
                  maxLength={160}
                  onChange={(e) => setSpec((s) => ({ ...s, typeLine: e.target.value }))}
                  placeholder="Legendary Artifact — Equipment"
                />
              </Field>

              <Field label="Rules text">
                <textarea
                  rows={5}
                  value={spec.rulesText ?? ""}
                  maxLength={2000}
                  onChange={(e) => setSpec((s) => ({ ...s, rulesText: e.target.value || undefined }))}
                  placeholder={"Equipped creature gets +3/+2.\nEquip {2}"}
                />
              </Field>

              <Field label="Flavor text">
                <textarea
                  rows={2}
                  value={spec.flavorText ?? ""}
                  maxLength={600}
                  onChange={(e) => setSpec((s) => ({ ...s, flavorText: e.target.value || undefined }))}
                  placeholder="Optional italic flavor text"
                />
              </Field>

              <div className="cc-three">
                <Field label="Power">
                  <input value={spec.power ?? ""} maxLength={12} onChange={(e) => setSpec((s) => ({ ...s, power: e.target.value || undefined }))} placeholder="5" />
                </Field>
                <Field label="Toughness">
                  <input value={spec.toughness ?? ""} maxLength={12} onChange={(e) => setSpec((s) => ({ ...s, toughness: e.target.value || undefined }))} placeholder="5" />
                </Field>
                <Field label="Loyalty">
                  <input value={spec.loyalty ?? ""} maxLength={12} onChange={(e) => setSpec((s) => ({ ...s, loyalty: e.target.value || undefined }))} placeholder="4" />
                </Field>
              </div>
            </div>
          )}

          {tab === "art" && (
            <div className="cc-fields">
              <input
                ref={fileInput}
                type="file"
                accept="image/png,image/jpeg,image/webp"
                aria-label="Choose custom artwork"
                hidden
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  e.target.value = "";
                  if (f) void handleArtFile(f);
                }}
              />
              <div
                className="cc-dropzone"
                onDragOver={(e) => e.preventDefault()}
                onDrop={(e) => {
                  e.preventDefault();
                  const f = e.dataTransfer.files?.[0];
                  if (f && f.type.startsWith("image/")) void handleArtFile(f);
                }}
              >
                <ActionBar>
                  <Button variant="primary" size="small" onClick={() => fileInput.current?.click()}>
                    Choose artwork
                  </Button>
                  {seededPrinting && (
                    <Button
                      size="small"
                      variant="outline"
                      onClick={() => {
                        filledArtist.current = seededArtist;
                        setSpec((s) => ({
                          ...s,
                          art: { src: "scryfall", id: seededPrinting, face: seededArtFace },
                          artTransform: { ...DEFAULT_ART_TRANSFORM },
                          ...(seededArtist ? { artist: seededArtist } : {}),
                        }));
                      }}
                    >
                      Use Scryfall art
                    </Button>
                  )}
                  {spec.art.src !== "none" && (
                    <Button size="small" variant="quiet" onClick={() => setSpec((s) => ({ ...s, art: { src: "none" }, artist: artistWithoutScryfallArt(s) }))}>
                      Clear art
                    </Button>
                  )}
                </ActionBar>
                <p className="small dim">
                  {artMissing
                    ? "This artwork isn't in this browser. Choose it again, or import the pack it came in."
                    : spec.art.src === "upload"
                      ? `Uploaded art${spec.art.name ? `: ${spec.art.name}` : ""}${effectiveArtDpi ? ` (${effectiveArtDpi} dpi on card)` : ""}. Stays in this browser.`
                      : spec.art.src === "scryfall"
                        ? "Using Scryfall's art crop."
                        : "Drop a PNG, JPEG or WebP here, or choose one. Drag the preview to reframe."}
                </p>
              </div>
              {!!artError && <ErrorText error={artError} small />}

              <Field label={`Zoom (${Math.round(spec.artTransform.scale * 100)}%)`}>
                <input
                  type="range"
                  min={0.5}
                  max={4}
                  step={0.02}
                  value={spec.artTransform.scale}
                  onChange={(e) => setSpec((s) => ({ ...s, artTransform: { ...s.artTransform, scale: Number(e.target.value) } }))}
                />
              </Field>
              <div className="cc-two">
                <Field label={`Horizontal (${Math.round(spec.artTransform.x * 100)}%)`}>
                  <input
                    type="range"
                    min={-1}
                    max={1}
                    step={0.01}
                    value={spec.artTransform.x}
                    onChange={(e) => setSpec((s) => ({ ...s, artTransform: { ...s.artTransform, x: Number(e.target.value) } }))}
                  />
                </Field>
                <Field label={`Vertical (${Math.round(spec.artTransform.y * 100)}%)`}>
                  <input
                    type="range"
                    min={-1}
                    max={1}
                    step={0.01}
                    value={spec.artTransform.y}
                    onChange={(e) => setSpec((s) => ({ ...s, artTransform: { ...s.artTransform, y: Number(e.target.value) } }))}
                  />
                </Field>
              </div>
              <ActionBar>
                <Button size="small" variant="quiet" onClick={() => setSpec((s) => ({ ...s, artTransform: { ...DEFAULT_ART_TRANSFORM } }))}>
                  Reset framing
                </Button>
              </ActionBar>

              <Field label="Artist credit">
                <input
                  value={spec.artist ?? ""}
                  maxLength={100}
                  onChange={(e) => setSpec((s) => ({ ...s, artist: e.target.value || undefined }))}
                  placeholder="Artist name"
                />
              </Field>
            </div>
          )}

          {tab === "frame" && (
            <div className="cc-fields">
              <div className="cc-two">
                <Field label="Frame style">
                  <select
                    value={spec.frame}
                    onChange={(e) => {
                      const nextFrame = e.target.value as CustomFrame;
                      setSpec((s) => ({
                        ...s,
                        frame: nextFrame,
                        textBoxOpacity: nextFrame === "modern" ? 0.96 : s.frame === "modern" ? 0.78 : s.textBoxOpacity,
                      }));
                    }}
                  >
                    {CUSTOM_FRAMES.map((f) => (
                      <option key={f} value={f}>
                        {FRAME_LABELS[f]}
                      </option>
                    ))}
                  </select>
                </Field>
                <Field label="Frame colour">
                  <select value={spec.color} onChange={(e) => setSpec((s) => ({ ...s, color: e.target.value as CustomColor }))}>
                    {CUSTOM_COLORS.map((c) => (
                      <option key={c} value={c}>
                        {COLOR_LABELS[c]}
                      </option>
                    ))}
                  </select>
                </Field>
              </div>

              <div className="cc-three">
                <Field label="Legendary crown">
                  <select
                    value={spec.legendary === undefined ? "auto" : spec.legendary ? "yes" : "no"}
                    onChange={(e) =>
                      setSpec((s) => ({
                        ...s,
                        legendary: e.target.value === "auto" ? undefined : e.target.value === "yes",
                      }))
                    }
                  >
                    <option value="auto">Auto</option>
                    <option value="yes">On</option>
                    <option value="no">Off</option>
                  </select>
                </Field>
                <Field label="Rarity gem">
                  <select value={spec.rarity} onChange={(e) => setSpec((s) => ({ ...s, rarity: e.target.value as CustomRarity }))}>
                    {CUSTOM_RARITIES.map((r) => (
                      <option key={r} value={r}>
                        {RARITY_LABELS[r]}
                      </option>
                    ))}
                  </select>
                </Field>
                <Field label="Typography">
                  <select value={spec.fontStyle} onChange={(e) => setSpec((s) => ({ ...s, fontStyle: e.target.value as CustomFontStyle }))}>
                    {CUSTOM_FONT_STYLES.map((f) => (
                      <option key={f} value={f}>
                        {FONT_LABELS[f]}
                      </option>
                    ))}
                  </select>
                </Field>
              </div>

              <div className="cc-two">
                <Field label={`Text box opacity (${Math.round(spec.textBoxOpacity * 100)}%)`}>
                  <input
                    type="range"
                    min={0.2}
                    max={1}
                    step={0.02}
                    value={spec.textBoxOpacity}
                    onChange={(e) => setSpec((s) => ({ ...s, textBoxOpacity: Number(e.target.value) }))}
                  />
                </Field>
                <Field label={`Text size (${Math.round(spec.fontScale * 100)}%)`}>
                  <input
                    type="range"
                    min={0.75}
                    max={1.25}
                    step={0.02}
                    value={spec.fontScale}
                    onChange={(e) => setSpec((s) => ({ ...s, fontScale: Number(e.target.value) }))}
                  />
                </Field>
              </div>

              <div className="cc-three">
                <Field label="Deck or set group">
                  <input value={spec.group ?? ""} maxLength={80} onChange={(e) => setSpec((s) => ({ ...s, group: e.target.value || undefined }))} placeholder="Berserk" />
                </Field>
                <Field label="Set code">
                  <input value={spec.setCode ?? ""} maxLength={16} onChange={(e) => setSpec((s) => ({ ...s, setCode: e.target.value || undefined }))} placeholder="BSK" />
                </Field>
                <Field label="Collector #">
                  <input
                    value={spec.collectorNumber ?? ""}
                    maxLength={24}
                    onChange={(e) => setSpec((s) => ({ ...s, collectorNumber: e.target.value || undefined }))}
                    placeholder="001/100"
                  />
                </Field>
              </div>

              <Field label="Footer notice">
                <input
                  value={spec.footerNote ?? ""}
                  maxLength={80}
                  onChange={(e) => setSpec((s) => ({ ...s, footerNote: e.target.value }))}
                  placeholder="Proxy · Not for sale (leave blank to hide)"
                />
              </Field>
            </div>
          )}
        </div>

        <div className="cc-controls-foot">
          {statusNote && (
            <p className="small dim" role="status">
              {statusNote}
            </p>
          )}
          {!!save.error && (isMissing(save.error) ? <DeletedNote /> : <ErrorText error={save.error} small />)}
          <ActionBar align="end">
            {onCancel && (
              <Button variant="quiet" onClick={onCancel}>
                Cancel
              </Button>
            )}
            <Button
              variant="primary"
              disabled={save.isPending || !spec.name.trim()}
              onClick={() => save.mutate({ spec, version: deleted ? 0 : version, gen: editGen.current })}
            >
              {save.isPending ? "Saving…" : saveLabel}
            </Button>
          </ActionBar>
        </div>
      </div>
    </div>
  );
}

function DeletedNote() {
  return (
    <p className="small">
      <StatusPill tone="warn">Deleted</StatusPill> That saved custom card was deleted — saving will create a fresh copy.
    </p>
  );
}

/** Modal studio launched from PrintBuilder or ArtPicker to design/edit a custom card in place. */
export function CustomCardDialog({
  title,
  existing,
  existingId,
  seedOracleId,
  seedCardName,
  seedFace,
  defaultGroup,
  onSaveAndUse,
  onClose,
}: {
  title: string;
  existing?: CustomCard | null;
  existingId?: string | null;
  seedOracleId?: string | null;
  seedCardName?: string | null;
  seedFace?: "front" | "back";
  defaultGroup?: string;
  onSaveAndUse: (saved: CustomCard) => void;
  onClose: () => void;
}) {
  const needsFetch = !!existingId && !existing;
  const loaded = useQuery({
    queryKey: customCardKey(existingId ?? ""),
    queryFn: ({ signal }) => getCustomCard(existingId!, signal),
    enabled: needsFetch,
  });
  const resolved = existing ?? loaded.data ?? null;
  const missingExisting = needsFetch && isMissing(loaded.error);
  const idRef = useRef(existing?.id ?? existingId ?? newLineId());
  if (resolved) idRef.current = resolved.id;
  const [unsaved, setUnsaved] = useState(false);
  const guard = useUnsavedChanges(unsaved, { onLeave: onClose });
  const close = () => guard.close(onClose);
  // Once the editor is up, no refetch replaces it and what's typed in it.
  const opened = useRef(false);

  // Asked even before the editor is up: this guard answers for the page under it too.
  const prompt = <UnsavedPrompt guard={guard} what="your changes" />;

  if (needsFetch && loaded.isPending && !opened.current) {
    return (
      <Dialog title={title} onClose={onClose} className="cc-dialog">
        <Loading>Loading the custom card…</Loading>
        {prompt}
      </Dialog>
    );
  }
  if (needsFetch && loaded.error && !loaded.data && !missingExisting && !opened.current) {
    return (
      <Dialog title={title} onClose={onClose} className="cc-dialog">
        <ErrorText error={loaded.error} retry={() => void loaded.refetch()} />
        {prompt}
      </Dialog>
    );
  }

  const initialSpec = resolved
    ? cleanCustomCardSpec(resolved.spec)
    : defaultCustomSpec({
        name: seedCardName || "Untitled card",
        ...(defaultGroup ? { group: defaultGroup } : {}),
      });
  opened.current = true;
  return (
    <Dialog title={title} onClose={close} className="cc-dialog">
      <div className="stack">
      {missingExisting && <DeletedNote />}
      <CustomCardEditor
        key={resolved ? resolved.id : idRef.current}
        cardId={idRef.current}
        initialSpec={initialSpec}
        initialVersion={resolved?.version ?? 0}
        deleted={missingExisting}
        seedOracleId={resolved ? null : seedOracleId}
        seedCardName={resolved ? null : seedCardName}
        seedFace={seedFace}
        saveLabel="Save and use on card"
        onSaved={(saved) => {
          onSaveAndUse(saved);
          onClose();
        }}
        onCancel={close}
        onUnsaved={setUnsaved}
      />
      <UnsavedPrompt guard={guard} what="your changes to this card" />
      </div>
    </Dialog>
  );
}

/** Full-page route `/print/custom/new` and `/print/custom/:id`. */
export function CustomCardPage() {
  const { id } = useParams();
  const [search] = useSearchParams();
  const navigate = useNavigate();
  const isNew = !id || id === "new";
  const newIdRef = useRef(newLineId());
  const cardId = isNew ? newIdRef.current : id;

  const q = useQuery({
    queryKey: customCardKey(cardId),
    queryFn: ({ signal }) => getCustomCard(cardId, signal),
    enabled: !isNew,
  });

  const seedName = search.get("card");
  const seedOracle = search.get("oracle");
  const group = search.get("group") ?? undefined;
  const [unsaved, setUnsaved] = useState(false);
  const guard = useUnsavedChanges(unsaved);

  if (!isNew && q.isPending) return <Loading page>Loading the custom card…</Loading>;
  // Only when it never loaded: a failed refetch mustn't replace the editor and what's typed in it.
  if (!isNew && q.error && !q.data) {
    return (
      <main className="page">
        <BackLink to="/print/custom" label="Back to custom cards" text="Custom cards" />
        {isMissing(q.error) ? <EmptyState variant="panel" title="No such custom card">It may have been deleted.</EmptyState> : <ErrorText error={q.error} retry={() => void q.refetch()} />}
      </main>
    );
  }

  const deleted = !isNew && isMissing(q.error);
  const initialSpec = q.data
    ? cleanCustomCardSpec(q.data.spec)
    : defaultCustomSpec({
        name: seedName || "Untitled card",
        ...(group ? { group } : {}),
      });

  return (
    <main className="page cc-page">
      <BackLink to="/print/custom" label="Back to custom cards" text="Custom cards" />
      <PageHeader
        title={q.data ? q.data.name : "New custom card"}
        sub={
          q.data?.real_name ? (
            <p className="small dim">
              <StatusPill>Reskin</StatusPill> {q.data.real_name}
            </p>
          ) : undefined
        }
      />
      {deleted && <DeletedNote />}
      <CustomCardEditor
        key={cardId}
        cardId={cardId}
        initialSpec={initialSpec}
        initialVersion={q.data?.version ?? 0}
        deleted={deleted}
        seedOracleId={isNew ? seedOracle : null}
        seedCardName={isNew ? seedName : null}
        saveLabel="Save custom card"
        onSaved={(saved) => {
          guard.allow();
          if (isNew) navigate(`/print/custom/${encodeURIComponent(saved.id)}`, { replace: true });
        }}
        onUnsaved={setUnsaved}
      />
      <UnsavedPrompt guard={guard} what="your changes to this card" />
    </main>
  );
}
