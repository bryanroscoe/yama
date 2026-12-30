---
title: Public pages: precons, commanders, shared decks and profiles
routes:
  - /precons
  - /precons/methodology
  - /precons/:slug
  - /commanders
  - /d/:token
  - /d/:token/report
  - /u/:handle
  - /u/:handle/collection
  - /u/:handle/wants
  - /u/:handle/report
  - /r/:token
  - /r/:token/:deck
  - /print/s/:token/report
files:
  - server/src/public_page.rs
  - server/src/public_precons/html.rs
  - server/src/public_commanders/html.rs
  - server/src/sharing/html.rs
  - server/src/sharing/wants.rs
  - server/src/sharing/report.rs
  - server/src/sharing/research.rs
  - web/public/precons.css
  - web/public/site-frame-v1.css
  - web/public/public-list-v1.js
  - web/public/card-preview-v1.js
  - web/public/share-copy-v1.js
  - web/public/want-list-v1.js
  - web/public/select-chevron-v1.svg
looked: 2026-12-29 c28d50cbafbe precon list, a ranked and an estimated deck, method, commanders; laptop and phone, local copy; not shared decks or profiles
worked: never
---

The pages the server draws, for strangers and search engines. Often the first page anyone sees. They share no components with the app, so they drift from it unless they're compared.

## Works

- Each works signed out and with JavaScript off (sorting may need it).
- Report a deck without an account.
- Sort and search the precon and commander tables.

## Look for

- Beside the app at the same width: the same frame, buttons, type and spacing.
- Nothing private: no email, price paid, box, note, plan or game.

## Open

- On a profile, color dots touch the deck's name (27 Dec 2026).
- The commander ranking's games filter cuts its own choice short (100 or more game) (phone, 27 Dec 2026).
- The commander ranking sorts by raw win rate, so 82.7% over 162 games leads it; a short record should be pulled in or marked, as the precons are (29 Dec 2026).
