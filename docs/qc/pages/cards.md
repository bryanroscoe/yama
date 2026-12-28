---
title: Cards and a card
routes:
  - /cards
files:
  - web/src/pages/Cards.tsx
  - web/src/pages/CardView.tsx
  - web/src/pages/CardSearchBox.tsx
  - web/src/pages/CardInDecks.tsx
  - web/src/pages/CardRating.tsx
  - web/src/pages/cards.css
  - web/src/pages/cardQuery.ts
  - web/src/components/cards.css
  - web/src/components/Upcoming.tsx
  - web/src/components/calendar.css
  - web/src/components/calendar.ts
  - web/src/components/PriceHistory.tsx
  - web/src/components/Rulings.tsx
  - web/src/cardDetail.ts
  - web/src/offline/
looked: 2026-12-28 00c068ac9f7b laptop and phone, two cards with a theme rating (Elvish Archdruid, Dáin), public card data only
worked: never
---

Card search, the release calendar, and a card's own sheet with its printings and prices. Works offline from the card list on the device.

## Works

- Search by name, by syntax, and by something it can't read: the last is explained in a sentence.
- Cut the connection and search again.
- A card opens beside the results, Back closes it, and its link opens the same card.
- Add a printing in each finish, then undo it.
- A missing price says No price, and every price has its date.

## Look for

- Cards with two faces, split cards, a card named differently as printed, and one not out yet.
- Next opens the new page at its top.
