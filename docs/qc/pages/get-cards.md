---
title: Get the cards
routes:
  - /decks/plans/get
  - /decks/plans/get/trip
  - /decks/plans/get/sourcing
  - /decks/plans/get/mpc
  - /decks/plans/get/swap-sheet
  - /decks/plans/get/swap-cards
files:
  - web/src/plan/GetCards.tsx
  - web/src/plan/Trip.tsx
  - web/src/plan/Sourcing.tsx
  - web/src/plan/sourcing.css
  - web/src/plan/MpcPrint.tsx
  - web/src/plan/SwapSheet.tsx
  - web/src/plan/swapsheet.css
  - web/src/plan/SwapCards.tsx
  - web/src/plan/swapcards.css
  - web/src/plan/SwapIn.tsx
  - web/src/plan/SwapScanner.tsx
  - web/src/plan/SwapDetails.tsx
  - web/src/plan/sourcing-model.ts
  - web/src/plan/sourcing-orders.ts
  - web/src/plan/source-pricing.ts
  - web/src/plan/live-stock.ts
  - web/src/plan/useLiveStock.ts
looked: 2026-12-31 c7f6f1c78e01 laptop and phone, this branch on production data, read only: the MakePlayingCards page and Get the cards' Print section; that order has no double-faced cards; the other addresses not looked at
worked: never
---

Everything the plans still need: buy, print, pick up from a store, and swap in.

## Works

- Marking a card bought takes it off every list that counted it.
- A copy already ordered isn't offered again, and the page names the order.
- The swap sheet and swap cards print on paper as they look on screen.

## Look for

- Look at the print preview too: Letter paper, black on white.
- Each price says which store and when.

## Open

- The trip page's store rows on a phone (#61).
- Store trip shows a failed stock read as its raw address and HTTP code (27 Dec 2026).
- The printing page's title breaks inside the word MakePlayingCards (phone, 27 Dec 2026).
- Get the cards' deck filter fills a screen before the first card (phone, 27 Dec 2026).
