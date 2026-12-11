# Archidekt: API notes

What Archidekt links (`server/src/archidekt.rs`; ARCHITECTURE.md, "Archidekt links") send to
archidekt.com. Archidekt has no public API or developer docs: this is what its own site does, as
read by open-source clients in December 2026 (basmith7/mtg `docs/apis.md`, TheUncleBen's
MTG-Assistant-Gateway `archidekt.py`, sloshy/ritual's Archidekt client, ChoKyuWon's
commander-forge uploader). It can change without notice; recheck before relying on more of it.

Archidekt's terms (archidekt.com/terms, sections 2.2(b) and 3.2) forbid reverse engineering the
site and scripts making automated requests. Yama only calls it when a person presses the button, for
their own account, within tight rate limits, and `YAMA_ARCHIDEKT=0` turns it off.

All paths are under `https://archidekt.com/api`. Signed-in requests send
`Authorization: JWT <access token>` (a `Bearer` token is treated as signed out).

| What | Request | Notes |
|---|---|---|
| Sign in | `POST /rest-auth/login/` `{username or email, password}` | `{access_token, refresh_token, user: {id, username}}`; 400 `non_field_errors` for a wrong password. |
| New access token | `POST /rest-auth/token/refresh/` `{refresh}` | `{access, access_token_expiration}`; 400/401 means sign in again. Yama keeps a rotated `refresh` if one comes back. |
| Cards by Scryfall id | `GET /cards/v2/?uids=<id>,<id>…&pageSize=50` | `results[]` with `id` (Archidekt's card id) and `uid` (Scryfall's); ids it lacks are left out. Avoid `?exact=true&name=`, which is limited to about one a second. |
| Make a deck | `POST /decks/v2/` | `{name, deckFormat: 3 (Commander), private: false, unlisted: true, description: "", extras: {…}, …}` → `{id}`. Cards in this body are ignored. |
| Read a deck | `GET /decks/{id}/` | `cards[]` (each `id` is the deck relation id), `categories[]` (`name`, `isPremier`, `includedInDeck`). 404 when it's gone. |
| Add a category | `POST /decks/createCategory/` | `{name, includedInDeck, includedInPrice, isPremier, id: null, deck}`. The premier category is the command zone. Not yet seen live; Yama carries on without it. |
| Set the cards | `PATCH /decks/{id}/modifyCards/v2/` | `{cards: [{action: "add", cardid, categories, patchId, modifications: {quantity, modifier: Normal/Foil/Etched, …}}, {action: "remove", deckRelationId, patchId}]}`. A `null` in `categories` fails the whole batch. |
| Rename | `PATCH /decks/{id}/update/` | `{name}` (also `private`, `unlisted`). |
| The deck's page | `https://archidekt.com/decks/{id}` | |

Archidekt allowed about 80 requests a minute from one address when measured (August 2026), and
answers 429 beyond that.
