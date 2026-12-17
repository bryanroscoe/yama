# Scanning proxies: the art decides, and a photo when nothing matches

Status: In progress. Stage 1 built 28 Nov 2026; stage 3 and MPC proxies (below) built 10 Dec
2026 (updated 14 Dec 2026: PNG decoding in `scan_mpc`, plain black-border printing selection, cascade stage-1 inclusion for MPC frames, `More → Scan proxies` + `Proxies` pill, and collector-line proxy-cue hardening; updated 16 Dec 2026: custom-card browser vector sync, title/nickname OCR + 180° proxy fallback, Deck Check/Scan `Proxies` toggle, and global `.ympc` MPC Fill fallback gallery); stage 2 is proposed, and its open decisions wait on Bryan. Asked for by Bryan, 28 Nov 2026.

Bryan, 28 Nov 2026: "we need a new way to scan proxy cards in because they're not going to have
the printing number on them all the time... Some of them aren't going to have anything on them
down there. Some of them will have the wrong thing. Some will say 'not for sale.' ... We just need
to have something that handles the correct art matching so it looks correct. We might want to
even take a picture of ones that we have as a proxy when we can't match it."

## The problem

The scanner names a card by its art (and its title), then settles the printing among those that
share the art, mostly from the collector line (docs/scanner.md, "Card first, printing after", "The
number that matters"). Proxies break that second step:

- **Nothing there.** The line is blank or cropped off. The scanner reads frame after frame, then
  asks for a close-up of a line that doesn't exist, then leaves the picker.
- **The wrong thing.** A proxy printed from one printing's picture with another's line, or a
  made-up line. If it happens to name another printing of the same art, the scanner files that
  printing, sure of it.
- **"Not for sale", "Proxy", "Playtest".** The text reader finds no number, so it's the same as
  nothing there.
- **Art no printing has.** Altered, custom or drawn proxies. The art recognizer finds nothing, the
  title read names the card, and the person has to pick a printing that doesn't look like their card.

The scanner already has Proxy as a finish (Scan settings and each copy's finish), but until now it
changed only how the copy is filed (`proxy` on the collection row, no price), not how the printing
is found.

## What a proxy needs

What matters for a proxy is that it looks right: the copy in Yama shows the picture the card in
the hand shows. So for a proxy the art (and the rest of the picture) is the evidence and the
collector line is never used. Among printings that share an artwork, any of them looks right, and
the printing look (docs/scanner.md, "The printing look") picks the one whose whole picture is
closest.

## Stage 1: Proxy finish means the art decides (built 28 Nov 2026)

With the finish set to Proxy in the collection scanner:

- **The collector line isn't read.** No first read, no hold and read, no close-up of the line, no
  "Read the collector number up close". A text read of the line from the card's naming isn't
  weighed either, so a wrong or "Not for sale" line can't settle or reorder anything.
- **The border isn't read** to rule printings out. A proxy's border is whatever its maker printed (since 28 Nov, later, a looser read of it orders the choice; see below).
- **The art settles it.** One printing with the art: that one, as before. Several: the look
  compares them and the closest is settled (`how: "art"`, look.ts `proxyPick`), with no lead
  needed, since printings sharing an artwork all look right for a proxy. With the look off, not
  loaded, or unable to score two of them, the first in the list (English, newest first) is
  settled. Wrong printing reopens the list as for any printing the scanner settled.
- **Card first, printing after** doesn't run for proxies: there is nothing left to read once the card
  has gone, and the printing settles within the look's second.
- **Tie by price** already never ran for a proxy.
- **The scan photo** names only the card, as a tie by price does: nobody read which printing it is.
- **Records.** Timing records file the printing as `art` (the server accepts it beside `look` and
  the others), so how often a proxy's printing is then called wrong can be read.

- **The finish changed with a card on the sheet.** Made a proxy: a read under way is dropped, a
  close-up of the line closes, and the art settles it. Made a real copy again: a printing the art
  alone settled is unsettled and its line read as any card's.

**Later the same day** (docs/scanner.md, "Proxies: what the card shows"): measured on 392 of Bryan's 437 proxy photos (in-sample), the closest by look alone had the card's frame on 82.7%. Now the plainest printing within 0.10 of the look's best, of the border colour the card's edge shows (read by most of its sides), is filed: 90.6%, with nothing added to the scan's time. And a proxy is named when its art and a fairly clear title read agree.

Not changed for real cards: a card named by its title alone (printings with different art) shows the picker in Regular and Fast printing; since 16 Dec 2026 in Proxy finish, title-named proxies auto-settle onto an ordinary black-bordered stand-in printing flagged `inferredPrinting: true` (excluded from box printing reconciliation).
Naming the card is unchanged too: a card whose art isn't known can still be named from its
collector line when its title can't be read (pipeline.ts `decide`), so a custom-art proxy whose
line names another card is named as that card. Stage 3's hints are where that gets caught.

## Stage 2: a photo for a proxy no printing looks like (proposed)

When the card is named but no printing's art is its art (named by its title or typed, or "None of
these look like it" on the picker), the copy is filed as a proxy of that card and keeps the scan's
whole-card photo (the 1,100 px `card` crop the scanner already cuts) as its own picture. That
picture is shown wherever its owner sees the copy (collection, its box, their deck's card), never
on a public page or to anyone else, matching "Nothing public ever exposes proxies".

How it's stored, so a picture outlives the training corpus's caps:

- A new table `proxy_pictures` (`id` client-generated, `owner_id`, `card_id`, `created_at`, bytes),
  files under `proxy-pictures/<owner>/<id>.jpg` beside `scan-samples/`, and a nullable
  `collection_items.picture_id`. Not scan photos: those are a corpus shared with the developer,
  switchable off and pushed out by caps; a copy's picture is the person's own record.
- The scanner uploads the picture first with its client-generated id, then the collection op carries
  `picture_id`, so the write stays an idempotent op (applied_ops) and works offline (the picture
  waits in the outbox with it).
- Bound to the owner in every query, deleted with the copy (its row gone) and with the account. A
  cap like the photos' (an invited account 5,000 pictures, an open one 500; about 150 to 250 kB
  each [inferred from the card crop's size]).
- The card page of an existing proxy copy gets "Take a picture" (camera or file) to set or change
  it later, and "Use Scryfall's picture" to drop it.

Rows merge by their printing, finish, proxy flag and box, so two custom proxies of one card in one
box are one row with one picture: open decision 2.

## Stage 3: a proxy in a pile of real cards (built 10 Dec 2026)

Scanning a mixed pile with the finish at Regular, the scanner can notice a likely proxy and ask,
without filing it as one on its own:

- the collector line reads "NOT FOR SALE", "PROXY" or "PLAYTEST" (real promos carry some of these
  stamps too [inferred], so it's a question, never a verdict); or
- it reads, exactly, a set and number that is a real printing of another artwork or another card
  than the art found.

Then the sheet says "This might be a proxy" with "File as a proxy" beside the usual buttons, and
the collector line's read doesn't settle the printing.

Built 10 Dec 2026 (`web/src/scanner/proxyCues.ts`), as proposed, answering open decision 3 the
proposed way (a question, never filed as a proxy by itself). Where it runs: a real card's line read
exactly (not with the finish at Proxy, not Fast printing, not an MPC match), on the first read and
on each hold-and-read. The stamps are matched as the reader misreads them (O for 0, I or 1 for L),
PROXY only as a word of its own. A set and number count only when two reads of the same frame agree
on them (or, before a line settles anything, one exact crop: review of #285), and only a real English printing in a set Yama knows (the set lock's list) is weighed: a
line naming another card's printing asks; one naming another artwork of the same card asks and
settles nothing (the line's verdict is kept from settling that printing). That check runs before
every collector-line settlement, Card first's rows and the close-up included, and a stamp read with
such a line doesn't hide it (the two are kept apart). "File as a proxy" files
that one card as a proxy, whatever the finish, and its printing is then worked out as a proxy's.
Recorded in the scan's diagnostics (`proxyCue`, `fileAsProxy`). Later, once kept scan photos are labelled
with the finish filed (a small addition to the photo's label), the lab can measure whether a model
tells printed proxies from real cards by the print itself; nothing is promised there.

## MPC proxies (built 10 Dec 2026)

Most of Bryan's proxies are MPC Autofill images, printed from Yama's own Print proxies or ordered
from MakePlayingCards. Many have art or a frame no real printing has (an extended frame, an
artist's alter), so the bundle's gallery may not know them. The scanner now learns them:

- **Tier 1, your own.** Every MPC Autofill image in your print projects (each face, a back face
  named by its line, the project's and lines' card backs) is fetched once by the server, its art box
  embedded with the bundle's own graph, and only the vector kept (`server/src/scan_mpc.rs`,
  `mpc_embeddings`; your project's own words for an image stay in your project, and deleting your
  account drops the vectors only your projects named). A vector is kept per image and frame, so
  two people cutting the same image differently (one tags it extended art) each get their own, and
  the catalog's card back never shares one with a project's other cut. Saving a project queues its
  images; the scanner asking queues anything left, and while some are still being made it asks
  again a few times (3 s to 15 s apart) so they arrive without reopening it. A row is only made
  while a project names its image, and one no project names any more is dropped before it's fetched.
  The scanner fetches yours (`GET /api/scan/mpc-supplement`, signed in, yours only) and scores them
  beside the gallery: with the finish at Proxy, or when no real printing's art comes close (a
  genuine match under 0.65 and more than 0.10 behind: `regularTop` in mpc.ts), a match files the
  printing the project's line names, as a proxy, with MPC Autofill's picture and maker on the sheet,
  and the line isn't read; with the art of a real printing it's that real card, read as any. An
  answer for another embedding model or vector size than the gallery loaded is ignored, and so is
  any answer while either isn't known. A card whose title read confirmed it is never swapped for
  another card's close art: if its MPC match is too close to a real printing's to file as a proxy,
  it's read as that card's real printing. Signed out, offline or with
  no projects, nothing changes.
- **Tier 2, MPC Autofill's card backs** (all 487 on 8 Dec 2026), the same for everyone
  (`GET /api/scan/mpc-backs`, also in the bundle's info, refreshed daily or with `yama-server
  scan-mpc-backs`). A card face down whose art is one of them, at 0.75 or more and 0.05 ahead of
  any card's art, says "MPC proxy card back — turn over to scan" and offers the Proxy finish,
  before any card's art or title is accepted from that frame or photo, and before the card just
  added is read again; it wins over the standard back's colour test when both fire. Only catalog rows
  (`in_catalog`) are served here; a back only someone's project names stays in their tier 1.

The art box: an MPC image has about 3 mm of bleed (found as the print pages find it, from its
size), and once that is off, the art cut boxes match `CardWarp` (`MODERN_ART` 8.0–92.0% across
and 11.43–55.14% down, `OLD_ART` 12.0–88.0% and 10.0–53.71%, and `EXTENDED_ART` 0–100% and
12.0–56.0% down). Extended-art/borderless/full-art images use `EXTENDED_ART`; retro/old-border
slots use `OLD_ART`.

Pacing: one image at a time, 150 ms apart, Yama's User-Agent, at most 600 a run; four unavailable
answers in a row end a run without counting against the images; a failed image waits an hour,
doubling up to a week, and is given up after five tries. No image is stored anywhere.

Not yet: a proxy made of another site's images without Custom card sync (stage 2's photo would cover those);
measured accuracy on Bryan's printed MPC proxies (needs his phone).

## Custom proxies, Deck Check/Scan proxies, and Global MPC Fill fallback (16 Dec 2026)

To support fast scanning of third-party MPC prints, custom reskins, and uploads inside both the collection scanner and deck verification (`DeckCheckPage` / `DeckScanPage`):

- **Deck Check & Deck Scan `Proxies` mode:** Persisted (`yama.deckScan.proxies`) directly on the scanner (`More → Scan proxies` / `Proxies` pill), jumping immediately to title OCR on unknown art (`unknownFrames >= 1`), skipping wasted collector OCR (`skipCollector`), and auto-settling title-named or global-MPC proxies onto black-bordered stand-ins flagged `inferredPrinting: true` (never used for box printing reconciliation in `PrintingFixes.tsx`).
- **Title & nickname OCR hardening:** `NameIndex` (`fuzzy.ts`) filters multi-word type/footer lines (`"Forest Plains"`) and caps prefixed basic-land fragments (`<= 0.5`). `readTitles` (`pipeline.ts`) searches the Godzilla/UB nickname bar (`NICKNAME_REGION`) and flips 180° when upright reads fail (`extended: proxyHere`); `/api/scan/aliases` merges English `printed_name` and owner custom card reskins into an owner-scoped local cache (`yama-scan-aliases-v2`, 1.5 s timeout, cleared on logout/401).
- **Browser-only Custom card vectors:** Custom cards render off-screen and compute 128-d float16 vectors in a browser worker using the bundle's `embed.onnx`, syncing vectors-only (with `card_version` checks, `accountSignal()` cancellation, and obsolete-frame cleanup) to `PUT /api/scan/custom-embeddings` (`0128_custom_scan_embeddings.sql`) and merging into `supplement()` without ever uploading user images.
- **Global `.ympc` fallback gallery:** Built strictly from public catalog priorities (`cards.edhrec_rank` / English `printings` count — never private decks, collections, or print projects) and public `mpcfill.com` metadata/thumbnails decoded in memory (`scanner-lab/mpc_gallery.py`, obeying `Content-Signal: search=yes,ai-train=no,use=reference` with frozen `embed.onnx`, zero training, and zero stored images), deduplicated against Scryfall + server supplement (`cos >= 0.90`) and intra-card (`cos >= 0.93`), capped per card (12) and total bytes (32 MB), adjusted with non-negative same-card-exclusive CSLS hub penalties `[0.0, 0.15]`, clustered via `sqrt(n)` spherical IVF + int8 `.ympc`, validated against `shared = 1` scan photos using the default query model before atomic publish, downloads lazily in the background once Proxy finish (`finish === "proxy"`) is active, and is searched only on fallback when primary recognition does not settle (`score >= 0.68`).

## Open decisions for Bryan

1. **Several frames with one artwork** (a regular and an extended-art printing, say): stage 1 files
   the closest without asking. Keep that, or ask when the look's lead is small?
2. **Two custom proxies of one card in one box:** one row with one picture (simplest), or a row per
   picture so each keeps its own?
3. **Mixed piles:** a question on the sheet (as above), or file a "Not for sale" card as a proxy by
   itself? Built as a question (10 Dec 2026); filing by itself is still open.
4. **Who sees a proxy's photo:** its owner only (proposed), or also friends looking at their decks?
