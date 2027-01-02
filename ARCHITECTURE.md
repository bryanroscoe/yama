# Yama architecture

Yama (Yet Another Magic App) is a free Magic: The Gathering app for Commander players. It runs
in the browser, as an installable web app, and as a sideloaded Android app that updates itself. It
does two jobs on one account: a **companion** for game night (life
counter, playgroups and stats, cards, collection, prices, decks) and **online play** against
friends or AI, with every game stored as a replay. New decks are public by default
(12 November 2026; every account since 30 December); everything else personal stays private to the
account unless its owner shares it ([Public by default and the navigation](#public-by-default-and-the-navigation-2026-11-12)).

This document has two parts:

1. **[How Yama works today](#how-yama-works-today)** describes the system as it runs now, with
   diagrams. Read this part to find your way around.
2. **[The decision record](#decision-record)** is the plan of record: the original proposal of
   17 October 2026 and every dated decision since, with the reasons. When the two parts
   disagree, the newest dated decision is right and the overview needs fixing.

What works today, feature by feature, is in [docs/features.md](docs/features.md). The repository
layout is in the [README](README.md#repository-layout).

## How Yama works today

### Store sourcing data

Explicit store refreshes cache complete public Shopify catalogs in SQLite. Card checks reuse the dated catalog and read variant-selected stock badges. Search-tile totals never become condition or finish quantities. Private saved source reports remain a separate snapshot, updated only through their normal read/save workflow. For Shopify stores read card by card, a background reader per store keeps the cards a sourcing page wants fresh (public listings shared by every account), and the page shows those answers in place of the report's quotes for that store ([Live store stock, 13 November 2026](#live-store-stock-13-november-2026)).

```mermaid
flowchart LR
  refresh["Explicit catalog refresh"] --> feed["Public Shopify product pages"]
  feed --> cache[("Complete dated catalog cache")]
  cache --> check["Card and variant stock checks"]
  check --> quotes[("Owner's dated store snapshots")]
  reports[("Owner's saved source report")] --> shop["All-decks sourcing page"]
  shop -- "wanted cards" --> live[("Live stock per store and card")]
  reader["One slow reader per store"] --> live
  live -- "newest answers" --> shop
  quotes --> trip["Active plan store trip"]
```

### The system at a glance

```mermaid
flowchart LR
  subgraph devices["People's devices"]
    app["Web app and Android app<br/>one React build, offline-first"]
    assistants["AI assistants<br/>Claude, ChatGPT, Gemini, Codex"]
    scripts["Scripts and lab workers"]
  end

  subgraph cf["Cloudflare"]
    tunnel["Tunnel<br/>yama.ing"]
    relay["Table relay<br/>relay.yama.ing"]
  end

  subgraph host["Home server"]
    subgraph yama["yama container"]
      server["yama-server<br/>Rust, Axum, sqlx"]
      live["Live online games<br/>Phase engine, in process"]
      labproc["Lab games<br/>isolated child processes"]
      hist["Historical runtime<br/>child process"]
      data[("/data volume<br/>SQLite, engine card data,<br/>backups, logs")]
    end
    subgraph sidecars["Sidecars"]
      advisor["yama-advisor<br/>Claude Agent SDK"]
      forge["yama-forge<br/>Forge JVMs, no internet"]
    end
  end

  subgraph outside["Outside services"]
    anthropic["Anthropic API"]
    scryfall["Scryfall<br/>card data and images"]
    feeds["MTGJSON, TCGCSV,<br/>Commander Spellbook,<br/>deck and store sites"]
    archidekt["Archidekt<br/>a person's own account"]
    google["Google sign-in"]
    ghrel["GitHub releases<br/>scanner models"]
  end

  app -->|HTTPS, WebSocket| tunnel
  assistants -->|MCP with OAuth| tunnel
  scripts -->|HTTPS with a key| tunnel
  app -.->|shared table| relay
  tunnel --> server
  server --- live
  server --- labproc
  server --- hist
  server --- data
  server --> advisor
  server --> forge
  advisor --> anthropic
  server --> scryfall
  server --> feeds
  server --> archidekt
  server --> google
  server --> ghrel
```

The home server runs three containers under Docker Compose: `yama`, and two sidecars that only
`yama` can reach, each on its own private network. Three things are left out of the picture to
keep it readable: card images go from Scryfall's CDN straight to the device (and, for Print
proxies, MPC Autofill's images from its image service; the server only asks mpcfill.com which
scans a card name has, as "deck and store sites" above; the first AI upscale downloads its pinned
model from Hugging Face and its GPU runtime from jsDelivr into the browser); the advisor calls
back into the server's own MCP tools; and releases arrive by a separate path, shown under
[Delivery](#delivery).

| Piece | Where it runs | What it does | Code |
|---|---|---|---|
| Web app | Browser, installed web app, Android shell | The whole interface. Works offline for the life counter, card search, collection edits and plans. | `web/`, `packages/core/` |
| `yama-server` | `yama` container | JSON API, WebSockets, MCP and its OAuth server, public pages, static files, scheduled imports, the Lab's scheduler. | `server/` |
| Phase engine | Inside `yama-server`, and in child processes | Rules for online games and Lab games. A pinned fork, built from source. | `play/`, [yama-phase](https://github.com/bryanroscoe/yama-phase) |
| Historical runtime | Child process of `yama-server` | Reopens games saved on an engine version the current build no longer parses. | `runtime/` |
| SQLite | `/data` volume | Everything durable: accounts, cards, prices, collections, decks, games, replays, plans, Lab runs. | `server/migrations/` |
| Advisor | `yama-advisor` container | Runs Claude for "Ask Claude". Only the server can reach it. | `advisor/` |
| Forge worker | `yama-forge` container | A second engine for Lab games. No route to the internet. | `forge-worker/` |
| Table relay | Cloudflare Worker | Lets the phones at a table share one life counter without the home server. | `relay/` |
| Release gate | Home server, outside the containers | Decides whether a commit may go live, then builds and switches. | `deploy/host.py` |

### Clients

One React and TypeScript codebase serves the browser, the installable web app and the Android
app (a Capacitor shell around the same build, in `web/android/`, installed from GitHub and
keeping itself up to date; not in a store). Logic that needs no interface
lives in `packages/core`, so it can be tested without a browser: the life counter's reducer,
the offline card search, deck list parsing and stats, sample hands, and every derived view of a
plan.

Three things run on the device so that game night needs no connection:

- **A service worker** caches the app shell.
- **An offline card store** (a 5 MB download, about 24 MB in IndexedDB) answers card searches
  and lookups in a web worker. It is refreshed with a conditional request about once a day.
- **The scanner** recognises a card by its art with ONNX models in a web worker
  (`onnxruntime-web`), and reads the collector line when the art is not enough (PaddleOCR in
  browsers, ML Kit in the Android app). On Android with the camera plugin, CameraX draws the preview
  behind a transparent web view and hands frames to the page in memory. The browser camera serves web
  installs and Android devices without the plugin, with the option off, or when CameraX fails to open.
  With the app's camera on arm64-v8a and x86_64 APKs, the card finder runs in native code too (ONNX
  Runtime for Android, the same model file the web worker loads), on every frame the camera analyses,
  and draws the card's outline natively; each frame reaches the page with the card's corners, and the
  art is read there too (the art model's own file, on the crop the worker would read), while the web
  worker searches what it gives and decides as before. A failure gives the finding or the reading back
  to the web worker for the session. The search and everything after stay in the web build. Besides the pinned art bundle it loads the server's small
  supplement of newer artworks, and embeds what the camera sees with Yama's own fine-tuned query
  model in place of the bundle's embedding graph. Each of its models can be switched on a device
  from the options the server lists, and the server can withdraw a broken one. When several
  printings share the art, a look model in a second worker orders the printing list by comparing
  the card with each printing's Scryfall picture; the server embeds those pictures once and serves
  the vectors, so the phone embeds only what the server hasn't.

Card images load from Scryfall's CDN straight to the device, where the service worker may keep
a bounded cache of them. Yama's server never stores, proxies or alters them. The only card images
Yama ships are static files in the web build for the print builder's built-in 1200 dpi card backs:
its own scan of the Magic card back, its "Proxy: The Gathering" / "PROXYMASTER" variant built
from that scan, and six bleed-tolerant borderless / seamless-pattern backs designed to survive
±2–3+ mm duplex alignment shifts ([The scanned card back](#the-scanned-card-back-10-december-2026)).

An online game can also be played on Phase's own board client, built to WASM from the same
pinned engine and served under `/board/`.

### Server

`yama-server` is one Rust binary (Axum 0.8, Tokio, sqlx 0.9 on SQLite). The same binary is the
command-line tool for imports, invites and account management. As a server it has six jobs:

- **API.** JSON over HTTPS under `/api/`. Sessions are a cookie in the browser and a bearer
  token in the Android app. Sign-in is a Google ID token that the server verifies. Password
  accounts exist only from the command line, a development login works only on localhost, and
  Cloudflare Access sign-in can be configured.
- **WebSockets** for live online games (`/api/play/{id}/ws`), watching AI games
  (`/api/watch/{id}/ws`), the server's own table relay (`/api/table/{game_id}/ws`) which
  local development and self-hosted copies use in place of Cloudflare's, and live
  webcam/hybrid Tabletop rooms (`/api/tabletop/{id}/ws`, carrying peer-to-peer WebRTC SDP/ICE
  signaling and shared table/spotlight state).
- **MCP** at `/mcp`, with its own OAuth authorization server (`server/src/oauth`), so an
  assistant can act for one account. See [Assistants](#assistants).
- **Public pages.** The precon reference, the commander ranking, and the decks, collections,
  plans and profiles their owners chose to share are rendered by the server as plain HTML before the app's sign-in gate
  (`server/src/public_page.rs`, `public_precons`, `public_commanders`, `sharing`).
- **Static files.** The built web app, with content-addressed assets.
- **Background jobs.** Scheduled card, price and release-calendar imports from Scryfall, MTGJSON
  and TCGCSV (with `YAMA_AUTO_IMPORT=1`), bracket checks against Commander Spellbook after a
  deck is saved, the Lab's scheduler, and the scanner's art supplement: after each card import
  it downloads Scryfall's art crops of artworks the scanner's bundle lacks, embeds them with the
  bundle's own model (tract, in process) and keeps only the vectors (`server/src/scan_art.rs`).
  Beside it, the printing look's vectors: each printing picture of an artwork several printings
  share, embedded once per look model the same way the phone would (`server/src/scan_look.rs`).
  And MPC proxies' art (`server/src/scan_mpc.rs`): the MPC Autofill images in each account's print
  projects and MPC Autofill's card backs, fetched one at a time from `img.mpcautofill.com`, embedded
  the same way and kept only as vectors and their names.
  The scanner's models themselves are downloaded once from GitHub releases and checked against
  pinned SHA-256 sums: ManaVault's bundle, and Yama's own query model from this repository's
  `scanner-art-…` releases (`server/src/scan.rs`). Phones get them from the server, never GitHub.

Sign-in, searches, imports, new games and the other costly routes are rate-limited per account
or per client address (`server/src/limits.rs`). With `YAMA_LOG_DIR` set, as in production, every
write request is logged to daily files on the data volume.

### Data

There is one SQLite database in WAL mode, next to the server process. At this scale one file
is simpler to run and to back up than a database server, and the schema avoids anything that
would make a later move a rewrite. The schema is the numbered migrations in
`server/migrations/`.

- **Every private row carries its owner.** Queries bind the caller's ID. The planner and
  research tables go further: their cascading links use composite `(id, owner_id)` foreign
  keys, so the database itself refuses a cross-owner link.
- **Prices are dated.** Each price carries its date and source. History stores a row only when
  a value changes. A missing price is `NULL` and is shown as "no price", never as 0.
- **Games are event logs.** An in-person game is a list of table events; an online game is a
  seed and an action log. Both use the same `games` table, so stats cover both.
- **Files beside the database: scanner diagnostics and scan photos only.** Diagnostics'
  images (a card's full-resolution bottom strip and set symbol, and a 640 px photo, per record)
  are files under the data directory, `scan-diagnostics/<owner>/<id>/`, with a metadata row in
  `scan_diagnostics`; a scan photo and its full-resolution crops (its set symbol, collector strip
  and whole card) are files under `scan-samples/<owner>/<id>/`, listed in its `scan_samples` row
  (photos kept before 22 November 2026 stay in the row). Deleting the row, the record, the photo
  or the account removes them ([Scanner diagnostics](#scanner-diagnostics-15-november-2026),
  [Scanner timings and full-resolution crops](#scanner-timings-and-full-resolution-crops-20-november-2026),
  [A training corpus from every card the scanner names](#a-training-corpus-from-every-card-the-scanner-names-22-november-2026)).
- **Scanner bundles and proxy vectors beside the database.** The scanner's bundle directory
  (`data/scan-bundle/<BUNDLE_VERSION>/`) holds public ONNX models, `arts.slim.json`, server
  supplements, and any offline-built global MPC `.ympc` gallery indexed by `mpc-gallery.current`
  (`scanner-lab/mpc_gallery.py`, reading only public `cards`/`printings` tables and explicitly
  shared `scan_samples` from SQLite without storing card images or reading private user data).
  Browser-computed custom proxy card vectors upload as L2-normalised float16 numbers only
  (`PUT /api/scan/custom-embeddings` -> `custom_scan_embeddings`) with zero artwork leaving the
  device ([Custom proxy scanning](#custom-proxy-scanning-nickname-ocr-and-the-global-mpc-fill-vector-gallery-16-december-2026)).
- **Backups.** The release gate copies an existing database before every activation. A nightly job on
  the host keeps verified snapshots for 14 days, and another copies the live database offsite.

### Online play

The server is the authority. A client never sees the whole game, and never decides whether a
move is legal.

```mermaid
sequenceDiagram
  autonumber
  participant P as Player's browser
  participant S as yama-server
  participant E as Phase engine
  participant D as SQLite
  participant O as Other seats and spectators

  P->>S: Open the game's WebSocket (session checked, seat chosen)
  S-->>P: Your view: only what your seat may see
  P->>S: An action, with the revision it was chosen at
  S->>E: Is it one of the legal actions?
  E-->>S: Yes: the new state
  S-->>P: Your new view
  S-->>O: Their views, filtered per seat
  S->>D: Save the replay with the new action
  Note over P,O: AI seats act on the server, through the same legal-action path
  Note over P,O: After a restart, live games are rebuilt from their replays
```

`play/` wraps the engine (`Engine`, `Match`) and adds what a person needs to play: the board
view, payment, turn controls, the game log and the decisions several players take together. A
saved game records the exact engine version and card-data hash it was played on. When the
engine is upgraded, games saved on the preserved v0.113 version are routed to the historical
runtime, a frozen build in its own process with no database handle or credentials. A game
saved on any other old version is replayed on the current engine at startup and moves to it
only if the replay checks out against what was saved; otherwise it is closed without a winner,
so an upgrade never silently reinterprets an old replay
([decision](#games-left-on-an-old-engine-2026-11-12)). Details: [engine integration](docs/engine-integration.md),
[play engines and saved game points](docs/game-engines-and-checkpoints.md),
[saved-game runtimes](runtime/README.md).

### Offline-first writes

Anything a person can do at the table works without a connection. A change made offline is not
a new copy of the record; it is an operation with an ID the device made up.

```mermaid
flowchart LR
  subgraph phone["A device, online or not"]
    change["A change in the app"] --> op["Operation with a<br/>client-made ID"]
    op --> queue["Local queue"]
  end
  queue -->|when online| post["Sent to the server"]
  post --> seen{"ID already<br/>applied?"}
  seen -->|no| apply["Apply and record the ID<br/>in one transaction"]
  seen -->|yes| same["Answer as already applied"]
```

Because the server applies each ID once, a retry after a lost reply is always safe. Quantity
changes are deltas, so two devices editing the same card merge. Plain fields are last writer
wins. Collection edits, plan answers and ticks, checklist marks, and table game events all
follow this rule (the `applied_ops` table, `plan_inputs.op_id`, a checklist step's last few op
ids, and a game event's `(game_id, seq)`), and any new sync path has to keep it.

### The shared table

The life counter is a pure reducer in `packages/core`: `apply(tableState, event)`. On one phone
it needs nothing else. When every phone at the table joins, they meet on a relay, and the relay
is on Cloudflare so that game night does not depend on the home server or its internet
connection.

```mermaid
sequenceDiagram
  participant H as Host phone
  participant R as Relay room
  participant G as Guest phones
  participant S as yama-server

  H->>R: Connect as host, proving the game's secret
  Note over H,G: The QR code carries a share key derived one way from that secret
  G->>R: Connect with the share key (no account needed)
  G->>R: A tap: change a life total
  R->>H: The tap
  H->>R: The table's new snapshot
  R->>G: The snapshot
  H-->>S: The finished game, as events, once online
```

The host phone holds the game; the relay only forwards messages and keeps the newest snapshot
for late joiners. It admits as host only whoever holds the secret behind the share key, so it
needs no account data to decide who may host. The host phone can hand the game to a signed-in
phone following it (27 November 2026, [below](#handing-the-shared-table-to-another-phone-27-november-2026)):
that phone opens a room of its own, Yama records its account as the game's keeper, and the old
room's last snapshot sends everyone there. Rate limits in front of and inside the Worker keep
it within Cloudflare's free plan. Details: [relay/README.md](relay/README.md) and
[section 8](#8-table-mode-life-counter).

### Lab

The Lab answers "is this deck better with this change?" by playing AI-against-AI games in bulk.
Every account may start one short run a day (20 games on Phase); admins and the accounts they
mark as power users get full-size runs and Forge. Results stay visible.

```mermaid
flowchart LR
  exp["Experiment<br/>deck lists, seeds,<br/>games per deck"] --> sched["Scheduler in yama-server<br/>frozen inputs, pods of four"]
  sched --> phase["Phase games<br/>isolated child processes"]
  sched --> forge["Forge games<br/>yama-forge container"]
  sched -.->|an admin's runs, when online| remote["Lab workers<br/>the owner's own machines,<br/>or GitHub Actions"]
  phase --> results["Results, each with its engine,<br/>card-data and runner identity"]
  forge --> results
  remote --> results
  results --> stats["Rankings and paired differences,<br/>with intervals"]
```

Every game runs outside the server process, so a game that hangs or crashes cannot take the
site down. An admin's Phase games play on their own machine's worker whenever it is online (many
at once, over outbound HTTPS, with leases), and come back to saget if it goes quiet. Results carry the identity of the build that produced them, and results from
different builds are never pooled silently. A change is judged on paired games (the same seeds
with and without it), not on a single win rate. Phase and Forge are kept as separate evidence;
`referee/` runs scripted rules scenarios through both to find where they disagree. Details:
[lab workers](docs/lab-workers.md), [forge-worker/README.md](forge-worker/README.md),
[referee/README.md](referee/README.md), [datasets](docs/datasets.md).

### Assistants

Yama is its own MCP server. An assistant connects to `https://yama.ing/mcp`, the person signs in
and approves it through Yama's OAuth server, and the assistant then works on that one account.

- **Reads** return the person's decks, collection, games and plans, with Yama's card data and
  dated prices.
- **Writes are staged.** A write tool creates a pending change that waits in Yama until its
  owner applies or discards it. Saving research notes and making a note's build a deck's plan
  (`track_build`; nobody approves a plan since 20 November 2026) are the exceptions; neither
  changes a deck, collection, order or game.
- **Everything a tool returns is data.** Deck names, notes and outside sources are text typed
  by people, and are labelled as such.

"Ask Claude" inside the app (for admins and power users) works the same way: the server calls
the advisor sidecar, which runs Claude with Yama's read tools as its only tools and calls back
into `/mcp` with a token scoped to that one question. Details:
[MCP design](docs/mcp-design.md), [capabilities](docs/mcp-parity.md),
[UI and MCP parity](docs/ui-mcp-parity.md).

### Privacy and isolation

- **Owner isolation at every boundary.** Queries bind the owner; worker keys, script keys and
  leased Lab work are scoped to their owner; deleting an account removes its dependent data.
- **Public pages are a separate projection.** They read only what is public. New decks are
  public by default (12 November 2026; every account since 30 December, unless it chose
  otherwise); no existing deck changes without its owner, collection and wish list are opt-in,
  and playgroups, games and stats are never public
  ([Public by default and the navigation](#public-by-default-and-the-navigation-2026-11-12)). They never show account details, prices paid, notes, containers, proxies or games,
  and a shared plan never shows its owner's answers, ownership or shopping evidence.
- **Which build a device runs is the account's own.** The app's `X-Yama-Client` header is kept
  per account and sign-in for its assistant (`list_devices`) and admins, never shown publicly
  ([Which build each device runs](#which-build-each-device-runs-15-november-2026)).
- **Scanner diagnostics are their owner's alone.** Opt-in per device; owner-only routes and MCP
  tools; never shared with an admin, unlike shared scan photos. Their timing records (one per card
  settled) are the same
  ([Scanner diagnostics](#scanner-diagnostics-15-november-2026),
  [Scanner timings and full-resolution crops](#scanner-timings-and-full-resolution-crops-20-november-2026)).
  So are scanner speed tests, sent only when the person presses Test scanner speed
  ([The scanner speed test](#the-scanner-speed-test-21-november-2026)).
- **A list checked without an account belongs to nobody.** `POST /api/public/deck-check` takes
  no session, reads card data and market prices only, stores nothing and sends the list to no
  other service ([Check a deck without an account](#check-a-deck-without-an-account-2026-11-12)).
- **Hidden information stays on the server.** Each seat in an online game receives its own
  filtered view.
- **Outside sign-ins are encrypted and never read back.** A person's own Anthropic key and the
  Archidekt sign-in token for Archidekt links are encrypted at rest with the account id bound
  in, used only by the server for that person's own request, and removed with the account
  ([Archidekt links](#archidekt-links-11-december-2026)). An Archidekt password is never stored.
- **Credentials stay where they are used.** The advisor's token lives only in its container.
  The Forge container has no route out. The `yama` container runs read-only with every
  capability dropped. The application's secrets and the database never enter an image, a log or a CI
  job; the deploy job holds only its restricted SSH key and its Access token.
- **No self-hosted CI runner.** The repository is public, and a fork's pull request could
  rewrite a workflow to run on one.

### Delivery

```mermaid
flowchart TB
  subgraph before["Before merge"]
    direction LR
    branch["Branch in a worktree"] --> pr["Pull request"]
    pr --> review["Review, then fixes"]
    pr --> ci["CI on GitHub-hosted runners<br/>web, Rust and Python jobs, only those a change needs"]
    review --> merge["Merge to main"]
    ci --> merge
  end

  subgraph after["After merge: the release"]
    direction LR
    push["Push CI on main"] --> deploy["Deploy workflow<br/>hosted job, SSH over<br/>Cloudflare Access"]
    deploy --> gate["Release gate on the host<br/>checks the commit and its<br/>CI run on GitHub for itself"]
    gate --> build["Builds images tagged<br/>with the full commit,<br/>then backs up SQLite"]
    build --> health["Activates, and succeeds<br/>only when all three<br/>containers are healthy"]
  end

  before --> after
```

Merging to `main` is the release decision. The deploy job's key can run only the gate on the
host, and the gate trusts nothing the job says: it asks GitHub whether the commit
is on `main` and whether its push CI passed. Production never moves to an older commit. A failed build
or backup leaves the running release untouched. A failure after activation is recorded and left
for a person to inspect; the gate never restores a database or reverses a migration by itself.
The gate itself is installed on the host by hand after review; merging a change to it does not install
it. Details: [CI](docs/ci.md), [releasing](deploy/RELEASING.md),
[the deploy runner and gate](deploy/RUNNER.md), [running on the host](deploy/README.md),
[release trains](docs/release-trains.md).

After each successful deploy, `android-release.yml` publishes the Android app's web build for the
commit the deploy's receipt names (and a new signed APK when the native code changed) to the repository's `android-app` release on GitHub;
installed apps fetch them from there ([The Android app, sideloaded (13 November 2026)](#the-android-app-sideloaded-13-november-2026)).

Scanner models are released by hand. Yama's query model is trained with `scanner-lab/` on a
developer's machine and published as an asset of a `scanner-art-<date>` release, never marked
latest; a pull request then pins its URL, size and SHA-256 in `server/src/scan.rs`, and the server
downloads it after the deploy ([Yama's own query embedder for the scanner (18 November 2026)](#yamas-own-query-embedder-for-the-scanner-18-november-2026)).
A model that breaks is withdrawn without new code: `YAMA_SCAN_WITHDRAW=<option id>` in the
server's `yama.env` and recreating the container (`docker compose up -d`) put every phone that chose it back on its slot's
default ([Scanner models you can switch (20 November 2026)](#scanner-models-you-can-switch-20-november-2026)).

## Decision record

Everything below is the plan of record. Sections 1 to 12 are the proposal of 17 October 2026
(building started the next day), amended in place where a decision changed. The dated sections
record later decisions with their reasons and the request that led to them. They are not in
strict date order, so use the topic index. Some describe a state that has since moved on; each
says when it was written, and the newest one on a topic stands.

Two things in the original proposal read differently now. The code layout sketched in section 2
was the plan; what was built is in the [README](README.md#repository-layout). The diagram in
section 4 is the first sketch; the current system is [above](#the-system-at-a-glance).

- **The proposal, section by section:** [1. What we're building](#1-what-were-building), [2. Apps and code layout](#2-apps-and-code-layout), [3. Rules engine (Play)](#3-rules-engine-play), [4. Backend](#4-backend), [5. Offline-first data (Table, Collection, Cards)](#5-offline-first-data-table-collection-cards), [6. Scanner](#6-scanner), [7. AI opponents (Play)](#7-ai-opponents-play), [8. Table mode (life counter)](#8-table-mode-life-counter), [9. Data model (first cut)](#9-data-model-first-cut), [10. Milestones](#10-milestones), [Progress (2026-10-18)](#progress-2026-10-18), [11. Risks](#11-risks), [12. Questions for Bryan](#12-questions-for-bryan), [Sources](#sources).
- **Repository, releases and operations:** [Repository and licence (11 November 2026)](#repository-and-licence-11-november-2026), [Open sign-up (2026-10-20)](#open-sign-up-2026-10-20), [Admin area (2026-10-22)](#admin-area-2026-10-22), [Bug reports (12 November 2026)](#bug-reports-12-november-2026), [View as (2026-10-22)](#view-as-2026-10-22), [Power users and the semi-public release (2026-10-31)](#power-users-and-the-semi-public-release-2026-10-31), [More for signed-in accounts (2026-11-12)](#more-for-signed-in-accounts-2026-11-12), [Polish runs (2026-10-31)](#polish-runs-2026-10-31), [Database backups (2026-11-02)](#database-backups-2026-11-02), [Faster first load, caching and cache busting (2026-11-02)](#faster-first-load-caching-and-cache-busting-2026-11-02), [Performance and operations (2026-11-02)](#performance-and-operations-2026-11-02), [CI runs only what a change needs (15 November 2026)](#ci-runs-only-what-a-change-needs-15-november-2026).
- **Online play and the engine:** [How online play ended up working](#how-online-play-ended-up-working), [Watch the AIs play (2026-10-22)](#watch-the-ais-play-2026-10-22), [Drag and drop on the online board (2026-10-22)](#drag-and-drop-on-the-online-board-2026-10-22), [Board motion (2026-10-22)](#board-motion-2026-10-22), [phase's own board (2026-10-29)](#phases-own-board-2026-10-29), [Engine choice and direct restoration (2026-10-30)](#engine-choice-and-direct-restoration-2026-10-30), [PR 29 historical runtime supervision and provenance follow-up (30 October 2026)](#pr-29-historical-runtime-supervision-and-provenance-follow-up-30-october-2026), [Phase board release integration (1 November 2026)](#phase-board-release-integration-1-november-2026), [Online game startup isolation (2026-11-10)](#online-game-startup-isolation-2026-11-10), [Playing mode recovery and presentation (2026-11-10)](#playing-mode-recovery-and-presentation-2026-11-10), [Games left on an old engine (2026-11-12)](#games-left-on-an-old-engine-2026-11-12).
- **Lab and evidence:** [Simulation lab (2026-10-19)](#simulation-lab-2026-10-19), [Forge as a second Lab engine (2026-10-22)](#forge-as-a-second-lab-engine-2026-10-22), [Lab time-outs (2026-10-23)](#lab-time-outs-2026-10-23), [Referee: phase checked against Forge (2026-10-24)](#referee-phase-checked-against-forge-2026-10-24), [Shared-field tournaments (2026-10-26)](#shared-field-tournaments-2026-10-26), [Lab execution targets (2026-10-27)](#lab-execution-targets-2026-10-27), [Lab runs on your own machine (9 December 2026)](#lab-runs-on-your-own-machine-9-december-2026), [Phase retry-tail progress (2026-10-28)](#phase-retry-tail-progress-2026-10-28), [Lab: off the write lock, and its cost (2026-11-02)](#lab-off-the-write-lock-and-its-cost-2026-11-02), [Historical evidence datasets (2026-10-28)](#historical-evidence-datasets-2026-10-28), [Precon evidence from datasets (2026-10-29)](#precon-evidence-from-datasets-2026-10-29), [Public precon reference (2026-10-27)](#public-precon-reference-2026-10-27), [Precon upgradeability (2026-10-27)](#precon-upgradeability-2026-10-27), [Public commander ranking (2026-11-01)](#public-commander-ranking-2026-11-01), [Precon power comparison (2026-11-09)](#precon-power-comparison-2026-11-09), [Star Trek stock catalog (2026-11-09)](#star-trek-stock-catalog-2026-11-09).
- **Shopping:** [Live store stock (13 November 2026)](#live-store-stock-13-november-2026).
- **The Android app:** [The Android app, sideloaded (13 November 2026)](#the-android-app-sideloaded-13-november-2026), [Which build each device runs (15 November 2026)](#which-build-each-device-runs-15-november-2026).
- **Game night:** [Deck power on the score screen (14 December 2026)](#deck-power-on-the-score-screen-14-december-2026), [Handing the shared table to another phone (27 November 2026)](#handing-the-shared-table-to-another-phone-27-november-2026), [Table and playgroup stats (2026-10-19)](#table-and-playgroup-stats-2026-10-19).
- **The scanner:** [Custom proxy scanning, nickname OCR, and the global MPC Fill vector gallery (16 December 2026)](#custom-proxy-scanning-nickname-ocr-and-the-global-mpc-fill-vector-gallery-16-december-2026), [Scanner v2: whole-card models, an int8 gallery and `.tflite` files (10 December 2026)](#scanner-v2-whole-card-models-an-int8-gallery-and-tflite-files-10-december-2026), [Surge foil art model, turn guard and surge sheen subtype (2 December 2026)](#surge-foil-art-model-turn-guard-and-surge-sheen-subtype-2-december-2026), [A training corpus from every card the scanner names (22 November 2026)](#a-training-corpus-from-every-card-the-scanner-names-22-november-2026), [Scan photos shared with the developer (15 November 2026)](#scan-photos-shared-with-the-developer-15-november-2026), [The scanner's own art supplement (15 November 2026)](#the-scanners-own-art-supplement-15-november-2026), [Yama's own query embedder for the scanner (18 November 2026)](#yamas-own-query-embedder-for-the-scanner-18-november-2026), [Scanner models you can switch (20 November 2026)](#scanner-models-you-can-switch-20-november-2026), [The scanner's printing look (20 November 2026)](#the-scanners-printing-look-20-november-2026), [The printing look's vectors from the server (21 November 2026)](#the-printing-looks-vectors-from-the-server-21-november-2026), [Scanner diagnostics (15 November 2026)](#scanner-diagnostics-15-november-2026), [Scanner timings and full-resolution crops (20 November 2026)](#scanner-timings-and-full-resolution-crops-20-november-2026), [The scanner speed test (21 November 2026)](#the-scanner-speed-test-21-november-2026), [A scanner's row before its printing, and a tie by price (22 November 2026)](#a-scanners-row-before-its-printing-and-a-tie-by-price-22-november-2026), [The scanner's faster models as the defaults, and the live finder's speed (22 November 2026)](#the-scanners-faster-models-as-the-defaults-and-the-live-finders-speed-22-november-2026).
- **Cards, collection and prices:** [Mana symbols (2026-11-12)](#mana-symbols-2026-11-12), [Release calendar and What's new (2026-10-19)](#release-calendar-and-whats-new-2026-10-19), [A deck's cards in the collection, and Mythic re-imports (2026-10-23)](#a-decks-cards-in-the-collection-and-mythic-re-imports-2026-10-23), [Deck market values (2026-10-27)](#deck-market-values-2026-10-27), [A deck's price two ways (8 December 2026)](#a-decks-price-two-ways-8-december-2026), [Scan this deck (2026-10-29)](#scan-this-deck-2026-10-29), [Mythic Tools bridge (2026-10-31, proposal)](#mythic-tools-bridge-2026-10-31-proposal), [Store trips (2026-11-01)](#store-trips-2026-11-01), [Deleting collection containers (2026-11-02)](#deleting-collection-containers-2026-11-02), [Sell lists for store buylists (2026-11-02)](#sell-lists-for-store-buylists-2026-11-02), [Local buylist offers (2026-11-02)](#local-buylist-offers-2026-11-02), [Price history (2026-11-02)](#price-history-2026-11-02), [New cards' EDHREC rank history (2026-12-06)](#new-cards-edhrec-rank-history-2026-12-06), [A rating for every card (8 December 2026)](#a-rating-for-every-card-8-december-2026), [Recording printed copies in a deck box (2026-11-02)](#recording-printed-copies-in-a-deck-box-2026-11-02), [Sections in boxes, and scanning a box (16 November 2026)](#sections-in-boxes-and-scanning-a-box-16-november-2026).
- **Decks, plans and sharing:** [A double-faced card prints twice, both two-sided (31 December 2026)](#a-double-faced-card-prints-twice-both-two-sided-31-december-2026), [Studio cut files for A4 (29 December 2026)](#studio-cut-files-for-a4-29-december-2026), [Printers, papers and cutters (28 December 2026)](#printers-papers-and-cutters-28-december-2026), [Calibrating a profile, not a project (28 December 2026)](#calibrating-a-profile-not-a-project-28-december-2026), [A meter for the cutter: reading the cut test sheet (27 December 2026)](#a-meter-for-the-cutter-reading-the-cut-test-sheet-27-december-2026), [Recommended choices in the print layout (27 December 2026)](#recommended-choices-in-the-print-layout-27-december-2026), [Same end first by hand, and calibration kept by how a sheet feeds (22 December 2026)](#same-end-first-by-hand-and-calibration-kept-by-how-a-sheet-feeds-22-december-2026), [Front in deck + two-sided in clear sleeve as the default for double-faced prints (18 December 2026)](#front-in-deck--two-sided-in-clear-sleeve-as-the-default-for-double-faced-prints-18-december-2026), [Reprint projects (1 January 2027)](#reprint-projects-1-january-2027), [Sheet offset labels, outer-margin back cut guides, and trailing-edge + downward positioning (17 December 2026)](#sheet-offset-labels-outer-margin-back-cut-guides-and-trailing-edge--downward-positioning-17-december-2026), [Selective card reprints in Print proxies (17 December 2026)](#selective-card-reprints-in-print-proxies-17-december-2026), [Finished proxy batches in the collection, and adding to a print project (16 December 2026)](#finished-proxy-batches-in-the-collection-and-adding-to-a-print-project-16-december-2026), [Silhouette Electrostatic Mat, direct .studio3 export and Card Maker alignment (15 December 2026)](#silhouette-electrostatic-mat-direct-studio3-export-and-card-maker-alignment-15-december-2026), [Custom proxy cards (14 December 2026)](#custom-proxy-cards-14-december-2026), [Archidekt links (11 December 2026)](#archidekt-links-11-december-2026), [Print builder workbench and WYSIWYG feed directions (10 December 2026)](#print-builder-workbench-and-wysiwyg-feed-directions-10-december-2026), [The scanned card back (10 December 2026)](#the-scanned-card-back-10-december-2026), [Printing and cutting at home, the second day (8 December 2026)](#printing-and-cutting-at-home-the-second-day-8-december-2026), [What the first cut on a Cameo 5 Alpha taught (7 December 2026)](#what-the-first-cut-on-a-cameo-5-alpha-taught-7-december-2026), [Silhouette Card Maker layouts (7 December 2026)](#silhouette-card-maker-layouts-7-december-2026), [Print proxies: quality, upscaling, holo stamps, profiles and the print log (7 December 2026)](#print-proxies-quality-upscaling-holo-stamps-profiles-and-the-print-log-7-december-2026), [Printing proxies at home (6 December 2026)](#printing-proxies-at-home-6-december-2026), [Swap and sort checklists (4 December 2026)](#swap-and-sort-checklists-4-december-2026), [Where a plan came from (21 November 2026)](#where-a-plan-came-from-21-november-2026), [Plans don't wait for approval (20 November 2026)](#plans-dont-wait-for-approval-20-november-2026), [Swappable spares in the deck box (15 November 2026)](#swappable-spares-in-the-deck-box-15-november-2026), [Brackets, deck stats and exports (2026-10-19)](#brackets-deck-stats-and-exports-2026-10-19), [Deck import (2026-10-22)](#deck-import-2026-10-22), [Sharing and deck configurations (2026-10-28)](#sharing-and-deck-configurations-2026-10-28), [Review, installed decks and the Lab tab (2026-10-28)](#review-installed-decks-and-the-lab-tab-2026-10-28), [Check this deck (2026-11-01)](#check-this-deck-2026-11-01), [Deck configurations and quieter editing (2026-11-03)](#deck-configurations-and-quieter-editing-2026-11-03), [One plan page (2026-11-04)](#one-plan-page-2026-11-04), [Printing with MakePlayingCards (2026-11-05)](#printing-with-makeplayingcards-2026-11-05), [Plans: one plan per deck (2026-11-06)](#plans-one-plan-per-deck-2026-11-06), [Site design pass (2026-11-08)](#site-design-pass-2026-11-08), [Public by default and the navigation (2026-11-12)](#public-by-default-and-the-navigation-2026-11-12), [Check a deck without an account (2026-11-12)](#check-a-deck-without-an-account-2026-11-12).
- **Assistants:** [Ask Claude, the advisor (2026-10-22)](#ask-claude-the-advisor-2026-10-22), [Yama's tools for Claude (MCP, 2026-10-22)](#yamas-tools-for-claude-mcp-2026-10-22).
- **Navigation:** [Public pages drawn by the app (30 December 2026)](#public-pages-drawn-by-the-app-30-december-2026), [Pages in the rail (27 December 2026)](#pages-in-the-rail-27-december-2026), [The slim rail and workspace pages (7 December 2026)](#the-slim-rail-and-workspace-pages-7-december-2026), [Navigation frame (2026-11-12)](#navigation-frame-2026-11-12).

### The proposal (17 October 2026)

A free Magic app, on Android phones and in the browser (iOS shelved: no Apple account, section 12). A new account's decks are public by default and everything else personal stays private to each account unless its owner shares it (Sharing, 2026-10-28; Public by default, 2026-11-12); the public precon reference is described below (2026-10-27). It does two jobs on one account:

- **Play:** Commander online against friends or AI, with every game stored and replayable.
- **Companion:** what Mythic Tools does today (life counter, playgroups and stats, card scanner, collection, prices, card lookup and decks), plus links to Play that Mythic Tools can't offer.

Status: proposal written 2026-10-17; building started 2026-10-18. See [docs/features.md](docs/features.md) for what works today. Repo and app-store facts below were checked on 2026-10-17.

**Changed 2026-10-18:** the database is SQLite (WAL mode), not Postgres. At friend-group scale one file next to one server process is simpler to run and back up (e.g. Litestream to object storage), and this machine has no Docker. The schema avoids Postgres-only features, so moving later is a migration, not a rewrite.

## Custom proxy scanning, nickname OCR, and the global MPC Fill vector gallery (16 December 2026)

Custom proxies (custom cards, reskins, third-party alt-art MPC prints, and custom deck boxes) previously stalled or misidentified during fast deck verification (`DeckCheckPage` / `DeckScanPage`) and Collection proxy scans because type lines (`"Forest Plains"`) false-matched basic lands in `NameIndex`, Godzilla/UB nickname bars and 180°-rotated Wizards-copyrightless backs were not read, deck scans forced exact real-card paths and ignored `Proxies`, browser-rendered custom cards had no vector path, and personal MPC indexing only covered cards inside the user's own `print_projects`. Decided:

- **Title OCR guards, nickname bar, and proxy orientation fallback (`web/src/scanner/fuzzy.ts`, `pipeline.ts`, `serverCatalog.ts`, `ScannerView.tsx`).** `NameIndex` rejects multi-word type/footer lines (`isTypeOrFooterLine`) and caps prefixed basic-land fragments (`"est Plains"` <= 0.5). `readTitles` tries the Godzilla/UB nickname band (`NICKNAME_REGION`) and a 180° flip for proxies (`extended: proxyHere`); `skipCollector` omits wasted collector OCR during proxy and identity-only scans; `GET /api/scan/aliases` merges English `printings.printed_name` (cached server-side by `import_runs`) and owner `custom_cards` reskin aliases into an owner-scoped local cache (`yama-scan-aliases-v2`, cleared on logout/401/account change and guarded by a 1.5 s timeout, never overriding standalone card names case-insensitively). In Proxy finish, unknown art jumps to title OCR on frame 1 (`unknownFrames >= 1`), `DeckCheckPage` / `DeckScanPage` persist a `Proxies` mode toggle (`yama.deckScan.proxies`), and title-named or global-MPC proxies settle onto an ordinary black-bordered stand-in printing flagged `inferredPrinting: true` (excluded from box reconciliation in `PrintingFixes.tsx`) without stalling on a printing picker.
- **Browser-computed custom proxy card vectors (`0128_custom_scan_embeddings.sql`, `server/src/scan_mpc.rs`, `web/src/print/customEmbed.worker.ts`, `customScanSync.ts`).** Custom artwork never leaves the device. After saving, duplicating, importing a `.yama.zip` pack, or clicking **Sync to scanner**, the browser renders the custom card off-screen, runs the pinned bundle's `embed.onnx` in a WASM worker, and uploads only L2-normalised 128-d IEEE-754 float16 vectors (`PUT /api/scan/custom-embeddings`, bound to `accountSignal()`, sending `card_version`, rate-limited in `server/src/limits.rs` on both PUT and DELETE, and capped at 1,000 rows per account per model version) into `custom_scan_embeddings`. Server-side, `put_custom_embeddings_route` checks `custom_cards.version` inside the transaction and replaces obsolete frames, while `print/custom.rs` (`save` & `delete`) and `admin/delete.rs` purge superseded rows. Server `supplement()` merges them into `/api/scan/mpc-supplement` (with the API schema also permitting `upload:` keys alongside wired `custom:` sync), and `PrintImage.tsx` renders `custom:` thumbnails inside an active `QueryClientProvider`.
- **Exact shared art boxes (`server/src/scan_mpc.rs`, migration `0128`) and `frame_sql` tightening.** Updated `MODERN_ART` (`[0.080, 0.1143, 0.920, 0.5514]`), `OLD_ART` (`[0.120, 0.100, 0.880, 0.5371]`), and `EXTENDED_ART` (`[0.0, 0.120, 1.0, 0.560]`) to match `CardWarp` cut boxes (and cleared existing `mpc_embeddings` vectors in migration `0128` so server-side MPC cards and catalog backs re-embed cleanly under the updated geometry), preserved `"old"` in `owner_uses`, and restricted `frame_sql` retro/old matching to explicit tags and slot labels.
- **Global deduplicated MPC Fill `.ympc` fallback gallery (`scanner-lab/mpc_gallery.py`, `scan_mpc::global_gallery_info`, `web/src/scanner/mpcGallery.ts`, `recognizer.ts`, `art.worker.ts`).** Obeys `mpcfill.com/robots.txt` (`Content-Signal: search=yes,ai-train=no,use=reference`): extracts frozen `embed.onnx` visual-search index vectors in memory (`search=yes`) without training or fine-tuning models (`ai-train=no`), stores/ships zero images, uses sequential >= 180 ms pacing, and derives card priority strictly from public catalog signals (`cards.edhrec_rank`, English `printings` count — never reading private `decks`, `collection_items`, `custom_cards`, or `print_projects`). Deduplicates against both Scryfall `search.onnx` and active server `supplement` (`cos >= 0.90`) plus intra-card (`cos >= 0.93`), caps rows per card (default 12) and total bytes (default 32 MB), computes non-negative same-card-exclusive CSLS hub penalties `[0.0, 0.15]`, clusters per frame via spherical k-means (`k ~ 2*sqrt(n)` capped at 2048), validates against shared `scan_samples` (`shared = 1`) using the default query model (`query-a9545c3fbf02.onnx`) with strict `.ympc` bounds verified across Python/TS/Rust before atomic `export --publish`, begins downloading lazily in the background when Proxy finish (`finish === "proxy"`) is active, and is **searched** only on fallback when primary recognition does not settle (`GLOBAL_MPC_FLOOR = 0.68`).

## Finished proxy batches in the collection, and adding to a print project (16 December 2026)

Bryan, 16 Dec 2026: completed home proxy print projects go into inventory, and projects still in
progress are filled out. Two changes, both owner-only and covered by the existing account deletion
(`print_batches` joins `print_projects` there).

- **A finished batch** (`print/batch.rs`, table `print_batches`): on a project marked done, "Add to
  collection" (the page) or `record_print_batch` (the MCP, staged like every collection change)
  adds whole sets of every card as proxies, unfiled or in one of the owner's containers. Nothing
  records one implicitly: not marking done, not printing, not exporting fronts or backs, and not an
  earlier done. Each card line is filed under the Scryfall printing it pictures, else Yama's
  reference printing of the card (an MPC Autofill scan names no printing), said so on the preview
  and the receipt; a line Yama knows no card for (an upload, a custom card of nothing real) is left
  out and listed. A double-faced card is one copy. The batch is keyed by a hash of the owner and
  the caller's id (the page's, made once per dialog; the MCP's staged change id), and written in
  one write transaction with its collection ops, so a resend, a double click or a second apply
  adds nothing; an id reused for a different batch is refused. A project with a batch recorded
  asks before another (a tick on the page, `another` on the MCP). The page sends the version it
  previewed, so a project changed since is refused. The MCP may credit copies already entered by
  hand (`already_recorded`), each checked against the proxies of that card in the destination; a
  batch credited in full is recorded with nothing added, marking a hand-reconciled project
  received.
- **Adding to a project** (`add_to_print_project`): cards appended to the end of a project in
  progress, its lines, pictures, card back, order and settings unchanged, new faces picked as
  `make_print_project` picks them. The caller names the version it read; the new lines' ids come
  from its `op_id`, so a retry finds them and adds nothing. A project already printed takes cards
  only in print order "Added", and only after every printed sheet is full of the cards before them
  (the caller says the last sheet printed, `printed_sheets`, at least the print log's), so no
  printed sheet changes. `get_print_projects` now gives a project's version, its sheet's grid and
  slots (worked out as `layout.ts` does; a test on each side checks the same cases), where
  double-faced backs print and how many slots the last sheet leaves, and its recorded batches.

## One-time back alignment from a flatbed front scan (16 December 2026)

Bryan, after a front sheet fed crooked through his Epson ET-8550: "should we set up some sort of
thing where I can scan with the Epson printer? Something I think was printed kind of crooked and it
set one-time values for the print easily because I have one that printed kind of crooked... Yeah we
can use the Silhouette corner marks and some sort of math based off the resolution of the thing to
figure things out... We'll probably have to do a file-drop-only and a suggestion for what scan
resolution would be fastest and easiest."

**What was decided.**

- **Pure browser-side mark detection and rigid alignment (`packages/core/src/print/frontScan.ts`,
  `web/src/print/frontScanBrowser.ts`).** Runs 100% client-side on a dropped PNG/JPEG/WebP flatbed
  scan (recommended at 200 dpi — fast ~3 s scan on the ET-8550, small file, sub-0.05 mm mark
  accuracy; 300 dpi works too, and oversized high-DPI scans downscale cleanly to ≤ 3400 px). Reads
  physical DPI directly from PNG `pHYs` or JPEG EXIF/JFIF headers (preferring EXIF over JFIF because
  Epson Scan 2 and macOS Image Capture often leave JFIF at 72 dpi while writing real DPI in EXIF),
  falling back to paper-size aspect matching, standard flatbed width snapping (e.g. Letter scanned
  on an A4 glass), or an inline manual DPI override.
- **Orientation-agnostic Silhouette mark locking.** Coarse matched-filter templates with white-halo
  rejection locate the 6×6 mm solid square and 1 mm L-brackets even beside dark card corners and
  auto-orient 3-mark scans across all four quarter-turns (`0°/90°/180°/270°`), followed by full-res
  connected-component centroiding (square) and perpendicular stroke-tracking + robust line
  intersection (L-marks). A 2D Kabsch rigid fit recovers the front's rotation and centre shift,
  checks rigid spread (> 0.35 mm warning) and print scale (> 0.8% warning to catch accidental Fit to
  Page), anchors oversized full-bed scans to the flush edge, mirrors the front delta through the
  sheet (`mirrorColumns` and reversed rotation handedness), and composes it with the profile's
  existing back alignment.
- **Optional per-scanner straight-front baseline in `localStorage`.** Saving one straight front scan
  (scoped to profile + page/mark layout) subtracts both the flatbed's fixed glass-edge margin and
  the printer's normal front-pass drift automatically, with no dark backing sheet and no server
  schema change.
- **One-time back override in Print (`web/src/print/FrontScanPanel.tsx`, `ExportDialog.tsx`).**
  Under `Backs only`, `One-time back adjustment (crooked front)` displays an upright verification
  overlay with green crosshairs on the detected marks, populates temporary `Backs right`, `Backs
  down` and `Turn the backs` values (also editable manually), warns when more than one sheet is
  selected, and applies them only to that PDF build (including its back margin label) without
  mutating the project, print profile or calibration log.

## Silhouette Electrostatic Mat, direct .studio3 export and Card Maker alignment (15 December 2026)

Bryan, after finishing physical cardstock and Cameo 5 + Electrostatic Mat calibration in his Card
Maker app: "Did we learn everything we could from the card project? It was doing some stuff. We are
now to align everything as well as make the silhouette cutter work with the electrostatic thing."

**What was missing before.** Yama already had Card Maker's back skew gauges, low-ink 2-page
calibration sheet with whole-page rigid least-squares solver, and per-profile calibration log, but
had not yet picked up Card Maker's later physical printing/cutting lessons: Yama could not export a
ready-to-open `.studio3` document (or configure Silhouette's Cameo 5 Electrostatic 12 × 12 in Mat),
offered no R12 `.dxf` fallback for Silhouette Studio Free Edition on non-Letter sheets, embedded
registration marks inside its SVG cut template (which Studio treats as lines to cut), lacked a Cut
Test Sheet and `cutShiftX`/`cutShiftY` cut-offset calibration, capped Cameo force at 33 instead of
50, left corner clearing and custom mark arm lengths off in custom Silhouette mode, omitted
turn-over feed arrows and active back alignment settings from back sheets, and still told people to
calibrate card stock on plain paper (which feeds in the opposite vertical direction from heavy
250g card stock on the Epson ET-8550 rear feed).

**What was decided.**

- **Direct `.studio3` export with Standard sticky and Electrostatic 12 × 12 in Mat support
  (`packages/core/src/print/studio3.ts`, `studio3Template.ts`, `cutMat` setting).** Fills in an
  MIT-licensed Studio 5 base template (`letter-jumbo-v2.studio3`, from Silhouette Card Maker,
  credited in `COPYRIGHT`) for US Letter (portrait or landscape; A4 too since 29 December, see
  [Studio cut files for A4](#studio-cut-files-for-a4-29-december-2026)), CAMEO 5, 3 marks at 10 mm inset,
  rounded or square corners (`0.2 mm` minimum Bézier corner so square cuts stay valid in GPGL),
  honouring skipped slots and Cut offset. Switching `cutMat` to `"electrostatic"` patches all three
  PageSetup copies in Section 0 (six `electrostatic_12x12` mat string occurrences, `324.8 × 335.4`
  mat size, `[10.0, 19.2]` margins, active `304.8 × 297.0 mm` grid, `3.9 mm` vertical page offset
  adjustment, and all enclosing record lengths), writes `TG12` instead of `TG1` in Section 6's
  cached GPGL `sendJob`, and sets `ints[96] = 0` instead of `2` in Section 4 (`jobInfo`), verified
  against real Studio 5 exports for the Cameo 5 Electrostatic Mat. On 16 December 2026,
  disassembling Silhouette Studio 5 (`CuttingMat_for_silhouette_studio.!e12x12` and
  `Scene_page_module.metrics.compute_values`) showed that Studio hardcodes `force_portrait = true`
  on `electrostatic_12x12` and enforces `width <= height`, silently snapping any `279.4 × 215.9`
  landscape Letter page back to Portrait and ignoring the Landscape toggle. For landscape Letter on
  the Electrostatic Mat, `cutTemplateStudio3` therefore writes a square `custom` `279.4 × 279.4 mm`
  (`11 × 11 in`) virtual page (`matPos = (12.70, 8.80) mm`, `portraitFlag = 1`, polygon transforms
  using `virtualH = 279.4`) with `bottom inset = 73.5076 mm` (`2.894 in`) in both legacy `PageSetup`
  (`ps + 0x16`) and `Scene_regmarks.defn_media` (`media + 0x44`), placing all three marks, the red
  cut border (`259.4 × 195.9 mm`), all cut lines, and the `TG12` / `TB123,3918,5188` GPGL job at
  the exact coordinates of a landscape Letter sheet aligned to the top-left of the virtual page.
- **R12 DXF export and clean SVG cut templates (`packages/core/src/print/dxf.ts`, `layout.ts`).**
  `cutTemplateDxf` writes an `AC1009` millimetre DXF (`CUT` layer, no registration marks) that
  opens in Silhouette Studio Free Edition on any paper size, paired with `cutPlacement` guidance
  (`Open: As-is`, `Center to Page` or `Move To`). Fixed `cutTemplateSvg` to emit card cut outlines
  only (no embedded registration marks) and apply `cutShiftX`/`cutShiftY`.
- **Cut Test Sheet, cut offset (`cutShiftX`, `cutShiftY`) and cut-border checks.** `cutTestPages`
  (`sheet.ts`) generates a plain-paper PDF with registration marks, card trim lines, and ±2.5 mm
  0.5 mm scales staggered at 35% / 65% along both vertical and horizontal card edges (so adjacent
  cards in 4×2 or 3×3 proxy grids never overlap) plus wrapped instructions. Entering `Landed right`
  / `Landed down` (±3 mm) shifts `.studio3`, `.dxf` and `.svg` cut lines back by `(-cutShiftX,
  -cutShiftY)`. `slotsOutsideCutBorder` and `cutBorderProblem` flag cards or shifted cuts crossing
  Studio's cut border (10 mm inset).
- **Custom Silhouette mode parity and Cameo 5 force 1–50.** Added `registrationLength` (5–20 mm,
  default 8.89 mm), aligned custom Silhouette marks to centred corner-line geometry matching Studio
  and `sheetSizes`, extended `cornerClearing` (adaptive bleed preservation down to 0.5 mm) and
  `ScmSteps` to custom Silhouette mode, and raised `cutForce` / print-log / MCP `force` max to 50.
- **Dual-sided turn-over notes, Epson edge safety and cardstock calibration stock tracking.**
  `feedNote` and `sheetChrome` now print turn-over notes and hand-flip arrows on backs too
  (`PAGE <frontPage>:` / `FRONTS:` / `PAGE 1:` on calibration backs), keep `labelOps` and
  `scmLabelOps` clear of bordered printers' 3.5 mm edge (`PRINTER_EDGE`), lead regular back labels
  with `backSettingsWords` whenever back corrections are non-zero, keep back skew gauges and
  calibration paper gauges clear of the back feed note, and record optional `paper` stock on
  `CalibrationRecord` (API, MCP `record_print_calibration` / `get_print_profiles`, and
  `CalibrationReader`, with a `Mixed paper` warning so plain-paper runs are never averaged with
  heavy card stock). Cutting and printing steps now include macOS ICC preset Scale-to-Fit checks,
  the Epson ET-8550 single-sheet Rear Paper Feed Slot 20 mm margin trap, keeping colour sliders at
  0 with ICC profiles, outside-edge mark measurements, Electrostatic Mat bed setup, and checking a
  card corner before unloading the mat.

- **Open PDF / Open in Preview (`web/src/download.ts`, `web/vite.config.ts`).** Print proxies'
  dialog, Calibration sheet, and Cut test sheet offer `Open PDF` (or `Open in Preview` in local
  Vite dev on macOS) alongside download. On `yama.ing`, `openPendingPdfTab` opens a placeholder tab
  synchronously on click so popup blockers allow navigating it to the built PDF blob URL once ready
  (falling back to download if blocked). Under local macOS dev (`npm run local`), a dev-only
  same-origin localhost Vite middleware (`/__local/open-preview`, validated `%PDF-` header, never
  bundled in production) hands the PDF straight to macOS `Preview.app`.

**One copy of what both apps use (22 December 2026).** Bryan: "make sure that any changes we do to
like printing and calibration stuff stays synced between this repo and the yama card printing repo".
The two apps' copies had drifted: fixes made here never reached Card Maker. What doesn't depend on
either app's layout (fitting a calibration sheet's readings, the calibration log and its summary,
parsing a reading, and writing the `.studio3` file) now lives in `packages/core/src/print/shared/`,
which imports nothing outside itself. It is changed here only; Card Maker copies the folder with
`npm run sync:print`. Layout, sheet drawing and which settings a Studio file supports stay per app.

## Custom proxy cards (14 December 2026)

Bryan: "I want to create a way to make custom cards too, especially for printing and proxies. For
example I would love to be able to make all of my Berserk deck. I would love for it to have custom
art on it, specifically like Buster Sword should be Gut Sword, etc., etc."

**What was decided.**

- **Recipes on the server, artwork in the browser.** Custom card recipes live privately per account
  in SQLite (`custom_cards`, migration `0121_custom_cards.sql`, `server/src/print/custom.rs`, up to
  1,000 cards per account, deleted with the account in `admin/delete.rs`). Each recipe stores its
  validated JSON spec (`CustomCardSpec` in `packages/core/src/print/custom.ts`: custom title,
  optional Godzilla-style `realName` nickname plate, linked `oracleId`, mana cost, type line, rules
  text with inline `{...}` symbols and reminder italics, flavor text, P/T or loyalty, frame style,
  color scheme, legendary crown, rarity gem, typography style, set/collector/artist/footer fields,
  and art pan/zoom transform). Consistent with Yama's "no card images stored on the server" rule,
  uploaded custom artwork stays in the owner's browser IndexedDB (`yama-print/uploads`, keyed by
  SHA-256), and optional Scryfall `art_crop` references load from Scryfall at runtime.
- **Native print-DPI rendering in the browser.** `web/src/print/customRender.ts` renders five frame
  styles (`borderless`, `showcase`, `modern`, `extended`, `fullart-land`) using bundled SIL OFL
  typography (`@fontsource/cinzel`, `@fontsource/eb-garamond`, plus Yama's existing fonts) and
  Scryfall's CORS-enabled SVG mana symbols loaded at runtime (`svgs.scryfall.io`, with an offline
  canvas fallback). A print project references a custom card as `{ src: "custom", id, rev?, name? }`
  (`ImageRef` in `packages/core/src/print/types.ts`). When building a PDF or ZIP (`render.ts`),
  custom cards render directly at the sheet's exact DPI (up to 1200 dpi) and requested bleed mm so
  borders, frames, mana symbols and text stay vector-sharp with no upscaling loss.
- **Privacy and sharing.** Custom card rows are strictly owner-only, and `server/src/print.rs`
  `shared()` strips `src: "custom"` faces into `ownPicture` just like `src: "upload"`, keeping
  unmoderated custom text and artwork off public/shared project pages. A reskin's line there shows
  the real card's catalog name and type, not the ones its owner typed, also once another picture
  replaces the custom one (22 Dec 2026).
- **Portable `.yama.zip` packs.** `packages/core/src/print/zip.ts` adds a bounded ZIP reader
  (`unzipEntries`) alongside `zipStore`, so `/print/custom` exports and imports `.yama.zip` packs
  (`manifest.json` + deduplicated `art/<sha256>.*` files) to move whole themed decks between
  devices or load generated starter packs in one click.
- **Prefilling and MCP.** `GET /api/print/card-seed/{oracle_id}` and `/api/print/card-seed-by-name`
  prefill any real Magic card's Oracle rules, mana cost, type line and stats (automatically setting
  the Godzilla nickname bar when renamed). MCP tools `list_custom_cards` and `save_custom_card`
  (`server/src/mcp/print.rs`) let assistants list and draft private custom card recipes directly.

## Print builder workbench and WYSIWYG feed directions (10 December 2026)

Bryan, while printing backs on his Epson ET-8550: "This shit, this fucking shit the visualization
should show exactly what the PDF is going to show." And on the builder's scrolling: "We need a lot
of polish on the design of the printing page. One problem is you have to scroll. You can only scroll
down so far. There are issues with scrolling as well. You can scroll the page and you can scroll the
subboxes but the subboxes are longer potentially so you can't get them all there."

**What went wrong before.** `SheetPreview` drew cards, guides and marks in layout coordinates, never
applying `turnedToPortrait` or drawing the PDF's sheet label and turn-over feed note, so what showed
on screen did not match the exported PDF. `feedNote` silently dropped the note whenever a margin was
tighter than 4.6 mm or hit a Cameo 5 Alpha 4-mark scan band, with no switch or explanation in the
builder. On desktop, the builder scrolled as an outer document while the sticky Layout panel had its
own `100dvh` scroll container with `overscroll-behavior: contain` and sticky `<summary>` headings
under a padded panel header, so short projects ran out of outer scroll before the bottom of Layout
reached the screen and scrolled headings bled through the top gap.

**What was decided.**

- **One source of truth for PDF and preview (`sheetChrome`, `packages/core/src/print/sheet.ts`).**
  `sheetChrome` computes each page's sheet label ops, turn-over note and arrow ops, and the note's
  exclusion box for both `sheetPages` (PDF) and `SheetPreview` (browser). When `turnedToPortrait` is
  true, `SheetPreview` rotates the sheet 90° CCW identically to `pdf.ts`, showing the solid square
  mark, sheet label and feed arrows in the exact corners they print.
- **Explicit feed-note control, fallback and visual guide.** Added `feedNotes: boolean` (default
  `true`) to `PrintSettings` and `server/src/print.rs` (`SETTINGS`). For non-hand duplex turns
  (`long` and `short`), `feedNote` falls back from `bottom` to `left` or `top` when the bottom
  margin is too tight or inside a Cameo 5 Alpha scan band, moving the sheet label clear of it. When
  a note still cannot fit while enabled, `feedNoteProblem` explains why in `Layout → Backs` and the
  print dialog. `feedGuide` (`layout.ts`) and `FeedGuide` (`web/src/print/FeedGuide.tsx`) draw a
  compact Page 1 → rear-feed Page 2 diagram with the exact corner-square orientation (`■` end first
  vs last) for every layout and flip mode, shown in `Layout → Backs`, the print dialog, and as a
  one-line cue when previewing Backs.
- **Viewport-locked workbench and five inspector tabs.** On laptops and desktops (`>= 900px`), the
  builder (`PrintBuilder.tsx`, `styles.css`, `print.css`) locks to `100dvh` with zero outer scroll:
  each pane has a non-scrolling header and its own scrolling body (`flex: 1; min-height: 0`), the
  sheet stage uses `container-type: size` so Fit always fills the available canvas without clipping,
  and a single-line footer carries the site links and Wizards unofficial notice. Narrow laptops
  (`< 1060px` builder width) switch the side pane between `Cards (N)` and `Layout` instead of
  burying Layout below the cards; phones keep ordinary document scroll with the sheet on top.
  `LayoutPanel` replaces eight stacked `<Details>` accordions with five compact tabs (`Sheet`,
  `Backs`, `Cutter`, `Quality`, `Profiles`), one `?` `HelpPopover` per tab, a direct duplex
  alignment test button in `Backs`, and `ScmSteps` folded behind one disclosure in `Cutter` (updated
  with Bryan's 10 Dec 2026 cutting lessons: blade depth 5–6 for thick cardstock, peeling a sticky
  mat face-down away from the cards, and Cameo 5 Alpha's Electrostatic Mat).

## The scanned card back (10 December 2026)

Bryan scanned a real Magic card back at 2400 dpi on his Epson ET-8550 (Epson Scan 2), after a
1200 dpi pass from Yama's side showed the printed halftone dots, and asked for it in Yama: "You
upload it and make it one of the ones that anybody can choose please." Asked whether the builder
should go to 2400 dpi for it, he chose to keep 1200: Epson's drivers resample to 720 ppi before
printing, 1200 already resolves the dots (about 7 px apart), and a 2400 dpi card is about 50 MP,
past mobile Safari's canvas limit.

- **What ships.** `web/src/print/backs/magic-back-1200.jpg`: the scan placed on a 63 × 88 mm card
  (straightened and fitted against Yama's 1200 dpi scan of eight backs), downsampled to
  2976 × 4157 (1200 dpi), JPEG quality 95, plus a 488 × 680 copy to show. Vite bundles both under
  `/assets/` with a content hash, so they cache for good, and the service worker doesn't fetch them
  ahead (only code is precached): the full file loads when a sheet is printed with it. On 16 Dec
  2026 Bryan flagged that Epson Scan 2's raw capture was washed out with coarse halftone dots and a
  grey-lifted outer border, so both `magic-back-1200.jpg` (~6.1 MB) and `proxy-back-1200.jpg`
  (~6.8 MB) were 2D FFT-descreened (removing the periodic 7 px halftone pattern while keeping paper
  and leather detail), color-graded to match Scryfall's official real-card palette, and given a pure
  `#000000` outer border.
- **How a project names it.** A picture of its own kind, `{ src: "yama", id: "magic-back" }`
  (`YAMA_PICTURES` in `packages/core/src/print/types.ts`), not a made-up Scryfall id: it is the
  card exactly (no bleed), 1200 dpi, and the server keeps only ids listed in `YAMA_PICTURES`
  (`server/src/print.rs`, `clean_image`). The default-back setting `cardBack` takes `"magic-scan"`
  for it beside `"magic"` (Scryfall's) and `"proxy-back"`, for the page and `make_print_project`
  alike. The picker lists both Yama backs after Scryfall's back; MakePlayingCards orders still
  refuse all three, since MPC takes only Drive ids.
- **What it changes.** Yama had shipped no card images and, under Wizards' Fan Content Policy, no
  Wizards logos. The back carries the Magic: The Gathering logo, so this is the one place Yama
  publishes a Wizards logo from its own site and its public repository. Bryan decided it with
  that named; the "unofficial, not endorsed by Wizards" notice stays.
- **Built-in "Proxy: The Gathering" back (16 December 2026).** Bryan asked for a proxy card back
  looking as close to the real Magic card back as possible, with `PROXY` in place of `MAGIC` and
  `PROXYMASTER` at the bottom ("I like the Proxy Master or nothing at the bottom. I want it to
  look more like the actual one. I just want to say proxy the Gathering as close to the original
  card as possible. Just proxy instead of Magic"), and chose the Scryfall/real-card palette after
  reviewing MPC-graded vs Scryfall-graded revisions. Built directly from `magic-back-1200.jpg`
  (`web/src/print/backs/proxy-back-1200.jpg`, 2976 × 4157, 1200 dpi, plus `proxy-back-normal.jpg`,
  488 × 680) with FFT descreening, Scryfall/real-card color grading, and a pure `#000000` outer
  border so the frame, rivets, oval, pips, and `The Gathering` stay authentic while replacing
  `MAGIC` with fractured 1993-style stone `PROXY` (with `™` removed) and `DECKMASTER` with
  `PROXYMASTER` inside the original plaque. Stored as `{ src: "yama", id: "proxy-back" }`
  with `cardBack` setting `"proxy-back"` (`YAMA_PICTURES` in `packages/core/src/print/types.ts` and
  `server/src/print.rs`, kept in step by `server-sync.test.ts`), listed in the card-back picker
  right after the scanned official back; the picker filter also ignores punctuation such as `:` so
  searching `Proxy: The Gathering` finds both Yama's back and MPC Autofill's.
- **Bleed-tolerant borderless and seamless-pattern card backs (16 December 2026).** Bryan asked for
  a set of card backs that stay clean when home duplex alignment drifts a couple millimetres
  ("a new set of card backs that can be off by a fair bit... Basically the bleed is all legit card
  backs"), noting MPC Autofill's 1220 dpi backs (which turned out to be standard ~3 mm bleed cards
  that still carry rectangular borders and corner rivets). Two failure modes break ordinary backs
  at ±2–3 mm shift: (1) outer rectangular frames become visibly lopsided or get sliced off, and
  (2) on tightly-packed sheets (such as Silhouette Card Maker's 0.625 mm interior bleed between
  cards), a 2–3 mm shift crosses into the neighbouring card's cell and exposes a hard seam unless
  the perimeter is edge-matched or the pattern tiles continuously in sheet coordinates. Six new
  1200 dpi built-in backs (`YAMA_PICTURES` in `packages/core/src/print/types.ts` and
  `server/src/print.rs`) solve both:
  - **Three borderless 6 mm real-bleed backs (`75 × 100 mm`, `3543 × 4724` px):**
    `proxy-back-bleed` (Yama's `Proxy: The Gathering` oval, logo, pips and `PROXYMASTER` plaque
    scaled to ~85.5% with no outer border, frame or rivets over a seamless edge-matched weathered
    leather field), `magic-back-bleed` (the same borderless treatment on Yama's scanned Magic back),
    and `mana-compass-bleed` (a centered burnished antique-gold WUBRG compass medallion on a
    seamless matte obsidian-linen field). `render.ts` (`asIsYamaBleed` / `ownCard`) passes their
    real 6 mm bleed straight into the PDF without re-encoding at 800–1200 dpi with default colour
    (re-encoding only when downsampling to 300–600 dpi, applying colour adjustments, or resizing for
    non-Magic card dimensions), and `SheetPreview` scales their 6 mm bleed proportionally to the
    card trim.
  - **Three mathematically toroidal seamless sheet-pattern backs (`25.4 mm` repeat, `1208 × 1208` px
    including a 4 px wrapped apron to avoid PDF viewer hairlines):** `arcane-filigree-tile`
    (antique-gold Baroque damask on charcoal-espresso), `celestial-weave-tile` (midnight-navy &
    gold astrolabe lattice), and `dark-leather-tile` (warm diamond-tooled espresso leather with
    antique gold studs). `sheet.ts` (`cardOps`) tiles them continuously in sheet coordinates
    anchored to the page centre inside each slot's `printedArea` (with a 0.2 mm underlap or bounded
    seam strip across touching same-back slots to avoid rotated-clip anti-aliasing hairlines), so
    touching same-back slots share exact pattern phase across interior seams while outer coverage
    follows `printedArea` (`bleed + backOuterBleed`, e.g. 2.625 mm on Silhouette Card Maker at the
    default 2 mm `Outer back bleed` up to 5.625 mm at 5 mm; gaps, reduced per-card bleed, or
    differing neighbouring backs still bound each slot). Because sheet-space tiling intentionally
    gives cards at different positions different pattern phases after cutting, unsleeved decks that
    need identical backs should use the centered 6 mm backs (or opaque sleeves). `SheetPreview` and
    `Zoom` render them with matching sheet-space SVG `<pattern>` tiles; `render.ts` passes the tile
    straight through at 800–1200 dpi without colour adjustments (re-encoding with a wrapped toroidal
    apron at lower DPI or with colour adjustments), and `buildZip` renders full-bleed standalone
    cards capped to `MAX_PIXELS`.
  All six work as `cardBack` defaults in print profiles and MCP `make_print_project` (canonicalizing
  raw `"magic-back"` to `"magic-scan"`), carry `Bleed-tolerant` (and `Seamless` for tiled patterns)
  pills in `ArtPicker`, and are filterable with a `Bleed-tolerant only` switch.

## Printing proxies at home (6 December 2026)

Bryan: "We're going to need a tool that's like Proxied but uses the high-quality cards from Make
MPC because that one has much higher cards. We're not to add in our own AI upscaling because that
guy's trying to charge $1/month for his shit ... Just go to Proxied and basically copy every
feature and we'll make our own printer thingy ... The data will be attached to your user account
but it can be publicly available too."

Proxxied (proxxied.com, looked at the same day) lays proxy sheets out for a home printer: a pasted
list, Scryfall or MPC Autofill pictures per card, page and card sizes, grid, spacing and offsets,
bleed (its own or made), cut guides, Silhouette marks, duplex with a back offset and alignment
tool, PDF at a chosen dpi, card pictures as a ZIP, saved projects, and paid extras (cloud uploads,
presets, AI upscaling). Yama already asked MPC Autofill for images to fill a MakePlayingCards order
(Printing with MakePlayingCards, 2026-11-05); this puts the same images on a home printer's sheets. MPC Autofill makes none of them: it
indexes about 280 community Google Drive folders, most of them cards rebuilt from clean frames and
art (Proxyshop, Photoshop templates) at 800 to 1200 dpi, some alters, some upscaled; each image
names its source.

**What was decided.**

- **A print project** (`print_projects`, migration 0111; `server/src/print.rs`) is one JSON
  document (`doc`: card lines, each face's picture, the card back, the layout; shape in
  `packages/core/src/print/types.ts`) with a name, a version and a visibility. The server checks
  the document's shape (known fields only, pictures named only as Yama names them, sizes and
  counts bounded) rather than its meaning; the web cleans it again on read. A project's id is made
  by the client, so a retried first save makes it once, and each save names the version it was
  made from: a save from a stale copy is refused (409) and the page asks which copy to keep, so
  two tabs can't silently overwrite each other. Writes are online only (no outbox): a project is
  edited at a desk with the pictures loading from the internet anyway.
- **No images stored, anywhere in Yama.** A picture is a name: an MPC Autofill image's Google Drive
  id, a Scryfall printing's id and face (its PNG, 745 × 1040, about 300 dpi, is derived from the
  id), or the SHA-256 of an upload. Uploads stay in the uploader's browser (IndexedDB) and are
  never sent; elsewhere they show as missing. This keeps Yama out of hosting card scans.
- **The PDF is made in the browser.** `packages/core/src/print/` lays the sheets out (all in mm:
  grid, mirrored backs for a long- or short-edge duplex printer, cut guides that never cross a
  card, Silhouette type 1 marks), finds a picture's own bleed from its shape (MPC Autofill's are
  69 × 94 mm for a 63 × 88 card) and writes the PDF itself (`pdf.ts`, a small writer: JPEG
  images as DCTDecode, clipping, lines). A JPEG with enough bleed and not far above the asked dpi
  goes in untouched (MPC Autofill's image service resizes to the dpi asked, CORS open), clipped to
  the bleed; anything else is redrawn on a canvas with its edge stretched, mirrored or black
  (`web/src/print/render.ts`). A picture printed many times is stored once, and the file is
  joined as a Blob so a deck's scans aren't copied into one buffer. No AI upscaling.
- **Sharing** follows plans: private, link (`/print/s/<token>`, read through
  `GET /api/public/print/<token>`, no account) or public (that, and listed on the profile under
  Proxy sheets). Shared names, card names and every picture's words (file name, source, set,
  number: saved as the client sent them) go through the public text filter, an upload's file
  name is left out, the owner shows by handle only, and a disabled account shares nothing. A shared
  project's page has its own Report link (`/print/s/<token>/report`, drawn by the server like a
  deck's), whose report is filed against the owner naming the project and its link, since an
  owner may have no handle and so no profile to report; there is no takedown of one project, as
  for plans: an admin turns the account off. Anyone can make the PDF from a shared project; signed in, they can save a copy.
- **Where the pictures come from.** MPC Autofill's search goes through the server as before
  (`/api/mpc/images`, now with tokens searched as tokens), signed in and rate limited. Names are
  looked up in Yama's card data (`/api/print/resolve`): a double-faced card gets its back face, a
  token is marked; a project prefers MPC Autofill (its best image, else Scryfall's printing) or
  Scryfall. A deck's printing note is used only for Scryfall, since Moxfield exports name a
  printing on every line.
- The same project can go to MakePlayingCards (`mpcOrder`, the Yama print helper or `order.xml`)
  when every face is an MPC Autofill image, and an `order.xml` can be read back into a project.
- Projects go with the account (admin/delete.rs); 200 projects, 1,000 lines and 100 copies a line
  at most. The layout an account saves as its defaults is `users.print_defaults`.

**Not done yet:** MCP tools for print projects (docs/ui-mcp-parity.md), building a project without
an account (the builder needs one for MPC Autofill's search and saving), Proxxied's other games'
catalogues, and its Plus extras (cloud uploads, AI upscaling). Proxxied's "darken pixels" and
non-AI resampling options were left out: the scans are print resolution already. (Superseded on 7
December 2026: AI and standard upscaling, colour controls and the MCP tools are in; see the next
section.)

## Print proxies: quality, upscaling, holo stamps, profiles and the print log (7 December 2026)

Bryan, the day after Print proxies shipped: "Can we make sure that we have an easy way to know the
quality of the image? We also need to have good upscalers, including AI upscalers potentially, and
all the standard upscalers ... Ideally we would stick to 1,200 ... figure out which ones don't have
the stupid shiny sticker thing on there ... have a separate agent work on being able to cover up
that shiny sticker thing ... store and save printing profiles ... guides and settings that I can
save for prints, and maybe a log for prints as well as printer settings ... I don't know why
there's no AI upscaling ... make proxies for this deck and record that they're in progress versus
done ... the most important one I want is high quality." (The first request's "We're not to add in
our own AI upscaling" was a mishearing of the opposite.) A review council (Codex, Gemini 4 Neon, and
a Claude agent comparing Proxxied and MPC Autofill) read the shipped feature first; its findings
are fixed in the same change.

**What was decided.**

- **Quality is a picture's dpi on the card**, shown everywhere a picture is (a pill on each line,
  in the picker, a summary over the cards, the print dialog): 1200 and up best, 800 great, 600
  good, below that low (`packages/core/src/print/quality.ts`). MPC Autofill's index gives each
  image's dpi, size and tags (now kept: `mpc.rs`); Scryfall's PNG is about 300; an upload's is
  measured from its pixels when it's added. An image MPC Autofill tags "Upscaled Scan" (a scan of
  a printed card blown up) counts as 600, whatever its file says.
- **The default pick is the sharpest, not MPC Autofill's first.** MPC Autofill ranks by source,
  so its first image was often an odd one (a Gundam-themed Treasure). Yama ranks a card's images:
  the card as printed before other art (tags such as Custom Art, AI Art, Alternate Name, Textless),
  then dpi up to 1200, then the larger file, then MPC Autofill's order. "Most picked on Yama" (how
  many accounts use an image in a project: `print_image_uses`, rewritten on each save, counts only)
  and MPC Autofill's own order are the other choices; MPC Autofill publishes no popularity of its
  own. The search asks for English images only. The server ranks the same way for the MCP tools
  (`mpc::best_first`; a test reads the Rust tag list to keep the two in step).
- **Holo stamps are found in the browser** (`stamp.ts`, built by a separate agent): a small copy of
  each image (MPC Autofill's service at 100 dpi, 18 KB, CORS open) is scanned at the bottom centre
  for an oval or triangle of the right size and place, with a frame edge running out on both sides.
  On 157 held-out MPC Autofill images it found every stamp with no false alarm; about 4% of the
  index has one at all. Answers are kept in the browser (IndexedDB, versioned by the detector). A
  project prefers stamp-free images by default: a picked image with a stamp gives way to the best
  without one if that's as sharp or one step down (1200 with a stamp loses to 800 without, not to
  600), as one undo step; images chosen by hand (`picked`) are left alone. "Paint out" (off by
  default) covers any stamp left when the PDF is made, re-finding it on the full picture and
  filling the notch so the frame's edge runs straight.
- **A spot for a sticker (27 December 2026).** Bryan, printing on foil stock: "I want a spot for the
  oval sticker still though ... I want the border for it. Want that to be an option too but not to
  have the oval itself still in there." So `coverStamp` has a third value, `"spot"` (the old `true`
  and `false` mean what they did): the stamp's own outline is looked for where every real stamp prints
  (within 0.6 mm of the card's middle, 81 to 83 mm down) at a real one's size (ovals 4.6 to 6.2 mm
  wide, triangles 5 to 6.8), and only that is filled, from the ring of notch round it. The notch, its
  border and the break in the frame line stay. With no outline that reads as a stamp's, the picture
  is left as it is and not counted as emptied. Checked on 38 stamped Scryfall pictures and one MPC
  Autofill picture, whose stamp it left alone.
- **Stray edge lines are mended before the bleed is made (27 December 2026).** Some Scryfall scans
  have an outermost row or column much lighter than the border (TRK #550 to 557, top and right).
  Stretched into the bleed it printed a grey band round a black card. `mendEdges` (`resample.ts`)
  replaces one or two such lines with the line inside them: only when most of the edge steps away
  from its neighbour and that neighbour agrees with the next, so a real border, a gradient or art to
  the edge stays as it is. Only pictures with no bleed of their own, and up to 3 million pixels (a
  Scryfall PNG is 0.8 million; a bigger file isn't one of those scans).
- **A colour test sheet, not an automatic fix, for foil (27 December 2026).** Bryan: "Do we need to
  do any kind of correction for printing on foil cards by the way? Should we have any sort of
  built-in preprocessing to brighten them up at all since it prints on gray, to auto-correct for
  that?" A home printer has no white ink, so a light part of the picture is bare foil, and how grey
  that looks differs by foil, ink and driver settings; no one number is right. So one card prints at
  eight settings (`COLOUR_TRIES`, `colourTest.ts`: mostly brightness and saturation, one gamma, A
  unchanged as the control), each named on the card, once on each stock, and the best is picked by
  eye. The pick is saved in a print profile for that stock and applies only when that profile is
  picked, never because a card is foil. The sheet gets its picture once, upscales it at up to 600 dpi
  without the AI (its colour is what's judged), then colours it eight ways with the same code a
  print uses.
- **Upscaling to the PDF's resolution, 1200 dpi by default.** Below it, a picture is brought up
  (`web/src/print/upscale.worker.ts`, off the page's thread): Lanczos (the standard sharp
  resampler, `resample.ts`), the browser's bicubic, or AI (the default: Real-ESRGAN's
  realesr-general-x4v3, BSD-3, for pictures under 600 dpi and 3 million pixels: it makes one four
  times the size first, more memory than a phone's tab has past that; Lanczos for the rest). The AI
  runs in the browser with onnxruntime-web, on the GPU (WebGPU) where it can, else on the CPU (about
  40 s a Scryfall picture; also when the GPU runtime won't download, as the CPU's is in Yama's
  build). Neither the model (4.9 MB) nor the GPU runtime (28.7 MB, 6 MB compressed) is
  in Yama's build, which would add them to every Android web update: the first AI upscale downloads
  them from Hugging Face (a commit, not a branch) and jsDelivr (onnxruntime-web at the installed
  version), checks each by SHA-256 and keeps it in the Cache API (`yama-upscale-v1`, kept by the
  service worker). The model was checked when it was pinned: every tensor equals the official
  release's weights exactly, and its output matches the PyTorch reference. A test keeps the pinned
  runtime equal to node_modules' bytes.
- **Colour** (brightness, contrast, saturation, gamma) is applied with the upscaling, for printers
  that print darker than the screen. An MPC Autofill JPEG still goes into the PDF untouched when
  nothing needs doing (its shape, bleed and dpi already right, no colour, no stamp to paint).
- **Print profiles** (`print_profiles`, `print/profiles.rs`): named sheet settings with the
  printer, paper and the printer's own settings in the owner's words; one is the default new
  projects start with. The old `users.print_defaults` became each account's "My defaults" profile,
  and `/api/print/defaults` reads and writes the default profile. Since 28 Dec 2026 a profile names a
  printer, a paper and a cutter, and the measured numbers are theirs ("Printers, papers and cutters").
- **The print log** (`print_log`, `print/log.rs`): each PDF the owner makes from a project, written
  by the browser under its own id (a retry lands once), with mode, sheets, cards, dpi and the
  profile used; the owner adds a note and "came out well" or "needs a reprint" afterwards. It keeps
  a deleted project's name, at most 5,000 entries.
- **Status**: a project is in progress or done (`print_projects.status`, `done_at`), on the page,
  the list and the deck's More menu (a project made from a deck now keeps the deck's id and name).
- **MCP**: `get_print_projects` (with pictures' quality, missing faces and the print log),
  `make_print_project` (from a deck or a list, the server's own ranking; holo stamps are looked at
  when the page opens) and `update_print_project` (status, name) save directly, like checklists.
- **Layout fixes from the council**: a duplex back printed where the printer mirrors rows (landscape
  on the long edge, portrait on the short) is turned half way round so it reads upright when the cut
  card is turned over; the backs can be turned a fraction of a degree; a double-faced card's back
  face prints beside its front by default (it was dropped from fronts-only prints); fronts still
  print when only the backs' offset runs off the page; a registration mark that would print on a
  card stops the PDF; Silhouette marks sit at least 10 mm in; the PDF tells the print dialog
  actual size and the duplex edge, and the alignment test has a 50 mm ruler.
- **Sharing fixes from the council**: sharing saves first and shares only that version (the server
  refuses another), and reads and writes the link in one transaction, so a reset link can't come
  back; a shared document carries no upload key at all (another account in the same browser could
  have found the picture); every word a shared page shows, card types and settings included, goes
  through the public text filter, and settings outside Yama's own are dropped; reports on one
  shared project are capped apart from the owner's profile's and their other projects'.
- **MPC Autofill politeness**: one upstream search at a time server-wide (a second tab's identical
  search waits and then finds the answer kept), a search costs one rate-limit point per 100 names
  not already kept, and a whole search gives up after 150 s.

**Not done yet** (from the council, for later): Cricut layouts (Silhouette Card Maker's came the
same day, below), deck links and CSV import, MPC Autofill's `t:`/`b:`/`name@id` list syntax, a deck's
tokens added for it, drag and drop and bulk edits, margins and inches, a draft (thumbnail) PDF.

## Printing and cutting at home, the second day (8 December 2026)

Bryan printed and cut eight cards at home on 8 December with a locally patched Silhouette Card
Maker (its "v6" sheet, `silhouette-8up-cards-v6-3mark-clear-corners`): Letter, 3 marks, an Epson
ET-8550 taking card stock from the rear feed, a Cameo 5 Alpha set to CAMEO 5. Four things came of
it.

- **The cards' black borders read as marks.** On SCM's layout a card's bleed corner sits about
  1 mm from the nearest L, and the Alpha kept taking the border for the mark. His patch whitened,
  in a 35 mm square at each page corner, everything more than 0.5 mm outside each card's rounded
  cut (the cut grown by 0.5 mm, its corner radius 3 + 0.5 mm): the square bleed corners and any
  bleed past that. The nearest black went to about 2.6 mm and every mark read. Yama does the same
  on SCM fronts by default (`scmClearCorners`, `cornerClearing` in layout.ts, a white even-odd
  fill over the cards and under the marks in the PDF, and on the preview), with a switch in the
  SCM panel. Measured on Yama's Letter PDF with real MPC Autofill scans: 0.98 mm before, 2.59 mm
  after (v6: 2.56 and 2.68 mm); a test measures every SCM layout and checks none gets nearer.
- **Backs turned over by hand.** He never uses duplex: page 1, the sheet turned over, the other
  end into the printer first, page 2. Yama forced SCM sheets to long-edge duplex, which mirrors a
  landscape layout's rows and turns its backs upside down; turned by hand (an end-for-end turn of
  a sheet fed portrait) the columns mirror and the backs stay upright, as v6 has them. A third
  turn, `flip: "hand"`, does that, and SCM's layout starts with it (laid out again, a turn chosen
  stays). A landscape layout turned by hand prints on portrait pages (the paper goes in portrait;
  a note on the long edge was no use to him), its drawing turned a quarter anticlockwise as v6's,
  and each front says "PAGE n: TURN THE SHEET OVER, PUT THIS END INTO THE PRINTER FIRST" with ▼
  arrows at the end that goes in last (where the margin has room and it isn't an Alpha scan
  band). The PDF asks the dialog for no duplex. Backs carry no marks, as before.
- **The feed note on every print with backs (9 December 2026).** Bryan: "we're missing the feed
  instructions when we do the duplex print or any of the prints to print backs". The note was
  only on sheets turned by hand, and only with 6 mm below the cards, so Letter 3 × 3 (4.7 mm) and
  every duplex turn went without. Now every front whose backs follow says how to turn it: by hand
  as above, else "PAGE n: TURN THE SHEET OVER ITS LONG EDGE" (or SHORT; no arrows, as no end
  goes in first). It sits between the printer's unprintable 3 mm (`MARGIN`) and the cards, its
  text sized to that band, comma tails included (5 pt at least), so it needs 4.6 mm (`feedNote`).
  The guides clear its box only when it prints, and a note too long for the end at 5 pt is left
  off.
- **The steps.** Open only the `.studio3` template in Studio, never the PDF (it already has the
  cut lines); the printer at High quality, a thick matte paper type, High Speed off, card stock
  from the rear feed; banding (thin lines at regular spacing across the feed) is the printer's
  paper advance, fixed with its Horizontal Alignment, and blurry or doubled text with its
  Vertical Alignment; let the print dry overnight or at least several hours (his cut on a fresh
  print, force 25, blade 4, speed 4, didn't go through everywhere, and damp card stock tears);
  if a cut falls short, speed 3, then 2 passes (3 if still short), then more force, with misses
  in the same spots every time meaning lifting or a mat not gripping and random ones more force.
  The sticky-note step is gone: the Alpha doesn't pause between reading the marks and cutting, so
  there's no moment to peel it off, and the cleared corners make it unneeded; a mark that still
  misreads gets its nearest slot left empty.
- **Cuts tried, not only cuts that worked.** A print log entry keeps each cut tried on it
  (`print_log.cuts`, migration 0115): the settings, whether it went through (through, only in
  places, not at all) and a note, at most 20, each under its own id so a retry lands once. The
  print log page notes one ("Note a cut", starting from the last try's settings), and
  `update_print_project` takes `cut`, `print_note` and `print_outcome` for a project's newest
  print (or one named by `print`), which `get_print_projects` lists. The project's cut settings
  stay the ones to use.
- **The sheet's label on SCM fronts.** "Label each sheet" did nothing on an SCM sheet: its layout
  turned labels off, and SCM fronts drew none. Now they carry v6's label: the project's name, the
  day the PDF was made, "sheet n of m", the side and the template with its marks (other layouts
  name their grid). On an SCM front it runs along a margin between the marks, starting past the
  35 mm corner squares, never in an Alpha scan band or the hand-turn note's margin: the top first,
  then the bottom, then up a side (4 marks on Letter: up the right). The SVG cutting template
  rounds an SCM sheet's corners as SCM's template does, whatever the round-corners switch says.

## What the first cut on a Cameo 5 Alpha taught (7 December 2026)

Bryan, the same evening, after a long first try at cutting nine test cards on his Cameo 5 Alpha in
another thread ("Nine Cards for a Test Print"): "It learned a lot. Maybe use some of its findings to
make a better printer."

What went wrong there, in order: a borderless paper size enlarged the print about 4.5% and pushed
the marks off the page; a sheet with Silhouette Card Maker's 3 marks met Studio set to the Alpha's
4; on copy paper the default settings only scored it and the new mat tore it; Test Cut landed
5–6 mm off, which was taken for a registration fault (it reads no marks); and then a sheet with the
right 4 marks scanned cleanly but cut up to 5.5 mm off, growing across the sheet. A Codex review of
the photos and Studio's screenshot found the cause of the last: SCM's borderless Letter sheet
prints its top and bottom rows about 5 mm into the bands Studio hatches for the Alpha's 4 marks
(the whole width, down to the marks' ends), and Silhouette's troubleshooting says printing there
gives a scan that looks right and a cut that lands wrong. SCM's own guide tells Alpha owners to
choose CAMEO 5 in Studio and use its 3 marks, which "most Cameo 5 Alpha users still prefer ... for
reliability". The ordinary 8-card Letter sheet, which leaves 0.66 mm before the bands, was next.

**What was decided.**

- `scmAlphaBands` (`packages/core/src/print/silhouette.ts`) draws those bands for SCM's 4 marks,
  and `slotsInAlphaBands` finds the cards in them. The layout panel warns with "Use 3 marks" and
  the print dialog won't make the PDF while any card on the chosen sheets is in them. With 4 marks
  these SCM sheets print in the bands: Letter's and Tabloid's borderless ones, Legal's Japanese
  ones, A4's ordinary Magic and poker ones, A3's ordinary Magic and Japanese ones and Arch B's
  Magic and poker ones (a test lists them). The rest are clear, Letter's ordinary 8-card sheet
  included. 3 marks stay the default and are described as the Alpha's tested way. Only the top
  and bottom bands are drawn: the screenshot shows none down the sides. An SCM sheet's fronts
  never print cut guides, margin marks or labels (they would sit in the bands, and the machine can
  read one as a mark); its backs still can.
- The cutting steps (`web/src/print/ScmSteps.tsx`, in the layout panel and the print dialog): the
  machine to choose in Studio for the sheet's marks and what Studio should then show; the plain
  paper size at 100%, Scale to Fit off (for a borderless template too, when it prints the marks
  whole, and the printer's borderless mode only without enlarging); the sizes to measure before
  cutting (`sheetSizes`: a full sheet of fronts' printed cards edge to edge, and the marks' corner
  lines apart, middle to middle); fronts up on the mat, long edge first for a landscape sheet,
  against the grid's corner or 6.5 mm in; a light sticky note over the card next to the bottom-left
  L, peeled off once the marks are read (SCM's guide); Test Cut on a scrap because it reads no
  marks; cancel when Studio reports a failed scan.
- Cut settings that worked (Studio's material, blade, force, speed, passes) are settings like any
  other, so a print profile keeps them with its paper and the print dialog repeats them. Yama
  doesn't suggest numbers: the two reviews' starting points differed, and the paper decides.
- The backs' outer edges get 2 mm more bleed by default (`backOuterBleed`, SCM's
  `--extend_bleed_backs`): the cut follows the fronts, so a back shifted on the second pass shows
  white only where no card's back is beside it, at the sheet's outside or next to an empty slot
  (a last sheet the cards don't fill, a slot left empty), and that's where it goes. A picture printed on the backs needs that much bleed: an MPC Autofill JPEG
  with less is redrawn rather than going in as it is. Saved projects and profiles pick up the 2 mm.
- Back skew gauges (13 Dec 2026, after the same tool in Bryan's Card Maker app;
  `packages/core/src/print/gauge.ts`): measuring the back's error off the cut sheet instead of
  guessing Turn the backs, Backs right and Backs down. They rely on the cut following the fronts,
  which every flow does (the machine reads the fronts' marks; a trimmer follows the fronts' guides,
  so the panel says to cut along those and warns when the fronts have none). Yama has no per-card
  back moves, so the fit keeps a shift per card (robust to a sheet that stretches in the feed) and
  applies their average, saying how far apart the cards sat. The rulers sit on a white patch, since
  the default backs are dark; the patch starts on the cut, so a back that lands off it can show a
  sliver at a card's edge, so the switch is off by default, never saved into a print profile
  and ignored when matching one.
  Letters come from a full sheet, so a short last sheet keeps them. Nothing changes until "Use
  these numbers", and readings are dropped when the back settings change, so a correction is
  never worked out from settings the sheet wasn't printed with.
  *(Superseded 16 Dec 2026: Bryan hit white gauge bars showing through inside the back bleed on a
  shifted test cut — "Let's also fix those fucking bars that are all in the middle of the bleed
  section. I don't want them to show through." Removed `backGauges` / `gauge.ts` / `BackGauges.tsx`
  from real proxy sheets and dropped `"backGauges"` from `PrintSettings` and `server/src/print.rs`
  `SETTINGS` so saved projects stop printing them automatically; base back alignment uses the
  low-ink calibration sheet and one-off crooked sheets use the flatbed front scan.)*
- The calibration sheet replaces the duplex alignment test (13 Dec 2026, after Bryan's Card Maker
  app; `packages/core/src/print/calibration.ts`, `web/src/print/CalibrationReader.tsx`). Bryan, on
  the per-card offsets the gauges suggested: "We won't be able to offset a single card like that
  by the way. We'll have to somehow adjust the entire piece of paper. I think adjusting it per card
  is probably wrong." The printer prints the back page as one piece, so the reader fits one rigid
  move of the whole back page (a shift and a small turn about the page's middle, Turn the backs'
  pivot) to every scale reading and never moves a card alone; on Card Maker's sheet that one move
  explained all 8 real readings to about 0.13 mm, within what a photo can read. A reading is
  measured against the front's pointer at the perfect place (no back settings), so it is the
  correction from the settings the sheet was printed with; the new offsets carry the old ones round
  by the new turn (the backs are moved, then turned about the page's middle), so a sheet printed
  with any settings on a perfect printer reads back as their exact undo. It prints no registration
  marks (nothing is cut) and is logged as the print log's `alignment` mode, now "a duplex test
  sheet". The skew gauges stay for reading a real cut sheet.
  Bryan, the same day: "We should probably make it so that the corrections can apply, if we want
  them to, to the calibrations sheet. Then we can make sure the calibration is working." So the
  sheet prints with the back corrections (default, `calibrationCorrected`) to check them, or raw to
  measure the printer from scratch, and the reader works from whichever it was printed with
  (`calibrationBase`: the current settings, or 0). Like the skew-gauge switch it is the project's
  own, not a printer's, so it is never saved into a print profile and is ignored when matching one.
- The calibration log lives on the print profile (14 Dec 2026, Bryan: "Let's make sure Yama knows
  about these ratings"; after Card Maker's log, which keeps it per card). Calibration belongs to the
  printer, so each profile has its own `calibration_log` column (migration 0122), not a setting:
  a project's settings never hold it, so saving them into a profile, "My defaults" or a new project
  can't clear or copy it, and a shared project can't show it. The page adds a sheet with `POST
  /api/print/profiles/{id}/calibration` and skips or removes one by its id (`PUT`/`DELETE
  .../calibration/{record}`), one sheet at a time so a sheet added meanwhile is never overwritten;
  the MCP reads it with `get_print_profiles`
  and adds a sheet with `record_print_calibration` (direct save, `op_id` for a retry), optionally
  setting the profile's back alignment to the log's average. The average is what to use: the
  ET-8550's rear slot lands each sheet about ±0.5 mm differently, so one sheet over-corrects.
- A redrawn picture is saved at JPEG 100 by default, as SCM saves (Bryan: "make sure it's at 100
  now not 95"), with 92 kept as a smaller choice. MPC Autofill's JPEGs that need nothing still go in
  as they are.

## Silhouette Card Maker layouts (7 December 2026)

Bryan, later the same day: "We're also going to need to do something to have a silhouette card
profile cutter thingy with something like Silhouette Card Maker."

Silhouette Card Maker (SCM, github.com/Alan-Cha/silhouette-card-maker, MIT, by Alan Cha) lays
cards out for Silhouette cutting machines and publishes a Silhouette Studio template for each paper
and card size; its SPECIFICATION.md is written for other tools to make PDFs its templates cut.
Yama's own Silhouette mode needed Studio's paid edition (the free one opens no SVG) and the
person's own cut lines; SCM's templates open in every edition.

**What was decided.** A third registration choice, Silhouette Card Maker
(`packages/core/src/print/silhouette.ts`): Yama lays the sheet out exactly as SCM does for the
project's paper and card (its `layouts.json`, copied for Letter, Legal, Tabloid, A4, A3, Arch B and
Magic, poker and Japanese cards, normal and borderless: page turn, columns and rows, cards
centred 1.25 mm apart with 0.625 mm of bleed, long-edge duplex, no guides or labels near the marks)
and draws SCM's registration marks (a square and two Ls, or four Ls for the Cameo 5 Alpha; corners
10 mm in, 3.5 mm borderless; arm lengths per layout, clamped to 5-20 mm as its drawing code
clamps them, matching it to the half millimetre of line thickness). Where SCM has no template (Super
B or custom paper, a custom card, borderless on A3 or Arch B) no marks are drawn and the PDF waits;
borderless on such paper lays out SCM's ordinary sheet. A borderless sheet goes on the mat 6.5 mm in
from the grid's top and left edges (its template's page is 13 mm larger), which the steps say. The
layout panel and the print dialog name the template (`letter-standard-v6.studio3`) with a link to
SCM's repository; Yama doesn't copy the templates. A test runs every layout through Yama's grid:
each fits, holds SCM's count of cards and keeps every card clear of the marks with no layout
warning (cards keep 0.5 mm from a mark: SCM's layouts leave about 0.6 mm). Arch B paper was added
for it. SCM's notice is in COPYRIGHT; its SPECIFICATION.md asks tools that use its templates to
credit it with links to its site and repository, keep the templates' file names and point to its
Discord, which the panel and the print dialog do.

## Swap and sort checklists (4 December 2026)

Bryan: "we need a way of handling the swaps of cards natively in Yama so I can have my laptop out
and be doing it. I'm not sure it's really going to be possible because nothing really beats
multiple sheets of paper but we need some way of showing, say, all the cards that need to come out
and maybe where they go, stuff like that. A way to show them quickly and easily and mark them off
as they're done. Mark things you don't want to do. Mark things that are missing, etc., etc."

Until now the sheets for physical card work (proxy swaps, spares pulls, sort sheets) were written
by an assistant in `commander-decks` as Markdown and HTML and printed; Bryan ticked boxes on paper
and told the assistant when a deck was done, and it moved the cards in Yama. Yama's own swap sheet
covered only the prints arriving, and its ticks were read-only.

**What was decided.**

- A **checklist** (`checklists`, `checklist_steps`; migration 0108) is one sheet. Its steps are
  the rows Bryan ticks: one card moving (`from` → `to`), or a swap of an `out` card and an `in`
  card, each with its printing, the name as printed and free-text places (a box path, a deck, a
  pile). Places are text, not container ids: sheets name piles that aren't boxes in Yama ("Sell
  pile", "Pack A") and decks before they exist.
- A step's **mark** is open, done, skipped or missing, plus Bryan's note. A mark is one operation
  with a client-made id and the time it was made, sent from the device's queue
  (`web/src/checklist/outbox.ts`, `POST /api/checklists/<id>/marks`); the server keeps the newest
  by time, then id, so a retry is a no-op and two devices settle the same way. This follows the
  offline-first rule (see [Offline-first writes](#offline-first-writes)) as last-writer-wins on the
  whole mark. A step keeps the ids of its last eight ops with its mark (`recent_ops`), so a retry is
  a duplicate even after another device has marked the step since (a retried tick from a fast
  clock, counted as "now", can't win twice); the history is per step and capped rather than a row
  per op in `applied_ops`, so ticks can't grow the database past the checklist's own size (Codex
  security review). Times compare to the millisecond, as stored. The device's queue is shared by its tabs (each change
  reads and writes it in one go), sends from any page, and the checklists opened on the device
  are kept in IndexedDB so one opens again without a connection; both leave on sign-out.
- **Marks never move a card in Yama.** A done tick is Bryan's claim about cardboard; the
  collection changes only when an assistant stages `move_cards` (or `swap_in_prints`) from the
  done steps and Bryan applies it. This keeps one reviewed path into the collection.
- **Who makes them:** assistants, with `make_checklist` (a direct private write, like
  `save_research`; replacing a checklist keeps a step's mark, and its `uid`, only when the step moves the same cards from and to the same places; a tick sent with an older `uid` is refused), and the
  swap sheet's Make a checklist. `get_checklist` reads them back, filtered by mark. Bryan's notes
  are his text and are returned as data.
- Private to the owner, deleted with the account, read only while viewing as someone.
- **Paper stays first-class** (Bryan, same day: "It should probably also have the ability to print
  like the styles that the other one was using as well"). Print lays the shown steps out as
  commander-decks' printable sheets do (`.claude/skills/printable-sheets/SKILL.md` there): piles to
  set out, Take out then Put in A–Z per deck, one A–Z table per source box, printed names, colors,
  reasons, and a footer with name, version, date and page numbers (`web/src/checklist/sheet.ts`).
  For that a card also carries its frame, the server adds each card's color on read, and a
  checklist has a version that goes up when an assistant replaces its steps.

**Assistants mark steps too (5 December 2026).** Bryan, of a finished sort: "You can close out
the Yama move list as well too", and no tool could. `mark_checklist` marks chosen steps (by id), or
every step still open, done, skipped, missing or open, as a direct private write like
`make_checklist`: a record of physical work Bryan says is finished, moving no card. Each mark is an
ordinary mark op timed now, through the same last-writer-wins path as a tick, so a tick made after
it wins and a replace keeps it exactly as it keeps his; a named step the checklist doesn't have
refuses the whole call. The step records who made its mark (`checklist_steps.marked_by`, migration
0109: NULL for his own, `assistant`), and the page says "Marked by an assistant" on it. A note given
replaces the step's note; none keeps his.

**Not done yet:** applying the done steps' moves from the page itself, and making a checklist from
a Yama deck plan's swaps without the swap sheet.

## Handing the shared table to another phone (27 November 2026)

Bryan: "Make a thing to migrate the host of a match." The host phone of a shared life-counter
game was the only device that could keep it: if it was leaving or running low, the game went
with it, and "Continue on this device" only worked for the creator's own devices, stranding the
phones following it.

**How.** A signed-in phone following the table asks Yama for a claim code (`POST
/api/table/:id/claim`, held in memory for five minutes) and sends it to the host phone through
the relay, inside an ordinary guest event (`{"type":"hand_over", code, key, relay}`), with the
share key of the room it will host, derived from a secret of its own as for any game. The relay
forwards it to the host only; the host phone never dispatches it as a tap. The host phone asks
Yama whose account the code belongs to (`GET /claim/:code`, only for the account keeping the
game) and asks its holder. On yes it stops recording, uploads every event it has (the tap still
settling too), and calls `POST /hand-over` with the newest event it has. Yama refuses if it has a
newer one (another device of the account saved it), and otherwise sets `games.kept_by` to the
asking account (NULL when that is the creator) only while the caller still writes the game. Then
it sends the old room one last snapshot with `next: {gameId, key, relay}` and `moved: true`; if
its connection dropped meanwhile it keeps reconnecting, recording nothing, until it can. The Cloudflare
relay stores a snapshot with `next` at once, so the relay needed no change and a phone asleep
through the hand-over follows when it reconnects. The asking phone recognises its own key,
resumes the game from that snapshot (already all on Yama) and starts hosting; every other phone
follows the new key in the same seat; the old host lets the game go without finishing or
deleting it and follows too.

**Who writes the record.** `COALESCE(kept_by, created_by)` writes an in-person game (`games::writer`):
events, saves and the finish, and shares it on either relay. The keeper's saves are checked as the
creator's (seats, lent decks and playgroup resolve as they did when the game started), so the
game reads exactly as if the creator's phone had kept it. The creator's own stale copies are
refused while someone else keeps it. The writer is checked again inside each write transaction,
so a save can't land for an account that lost the game a moment before. The creator still owns
it: only they delete or edit it, and they may take it back (`POST /take-back`) for a phone that
died with it. An account that stops keeping a game (handing it on, or having it taken back) is
remembered in `deleted_games` for that game, as a deletion is, so the copy left on its phone
can never come back as a game of its own; deleting a kept game does the same for its keeper.
On the server's own relay (local development) a room keeps accepting the last few hosts' keys,
since every host of a game meets in the same room there. The keeper may see the
game's page while it keeps it (it already had the whole game on its screen). Deleting the keeper's
account gives the game back to its creator; an heir that keeps the game simply becomes its writer.

**Left out.** A signed-out phone can't take a game (there would be no account to upload it), and
nor can a host phone that can't reach Yama, since the record must move with the game. A dead
host phone's game is taken back from Game history by its creator rather than claimed by a guest:
nobody but the host can vouch for who should have it. A rematch started on the keeping device is
that device's own game, and one whose account isn't in the game's playgroup plays it without the
group. If the creator's account is deleted while another account keeps the game and the
playgroup goes with it (no other account in it), the keeper inherits a game whose group is gone
and its phone's next save is refused; that phone's game is then on Yama up to its last save.

## Phase board release integration (1 November 2026)

The release composes the reviewed Phase board with the accepted engine fixes merged as
`1847875ae46e7f896cd9656dc0524a0177c70938` in the public fork. `deploy/phase-rev` is the
single full source pin for the native runtime, browser WASM/client and runtime identity;
its final value must be a published, reviewed merge. Earlier dated pins and acceptance
records below are historical evidence rather than current release claims. The public
history rewrite preserved upstream commits and source trees; historical source now uses
`7f211371581f169f82a8b66d2525b321631587c4` while retaining the saved game's original engine
identity and immutable data hash.

Local Cargo builds verify the sibling Phase checkout is clean and its HEAD equals the pin
before stamping that identity. Git-less committed-source builds must explicitly supply the
exported Phase revision; the production exporter supplies the exact published source.
Both board interfaces load account defaults for player connections while preserving controls
restored from the game's replay. Phase spectator attachment does not initialize a player's
controls. Explicit player preference changes remain authoritative. Accepted Phase-board Full control
and stop changes also update that seat's account defaults for later games. Each write changes
only the chosen field, preserving mana settings and concurrent changes to other controls;
temporary passing, holds and game-specific yields are not account defaults.

The production image builds the pinned client and both WASM roots under `/board/` and
serves authenticated, viewer-filtered games over Yama's board socket. It includes source
and font licenses, text icons, runtime Scryfall image metadata, and an exact pin marker.
Audio and board backgrounds remain available; preview recordings are excluded. The shared
client bundle helper serves both the isolated local builder and the production image.
The Phase entrypoint is offered only in same-origin web builds; remote-API/Capacitor
builds use the existing board until an authenticated hosted-board handoff is available.
The separately installed host entrypoint must be reviewed and installed before merging
this release: it exports the full public Phase inputs and validates the actual candidate
board marker and mounts before activation, alongside both engine-data/runtime probes.

Hosted card illustrations keep their original pixels and opacity. Crops require the artist
for that exact printing and face; unresolved credits show a text fallback. Separate readable
washes over art remain allowed. External account avatars keep their own identity. Hosted
mode retains card motion, uses glyphs where a crop credit cannot fit, and avoids image-tinting
canvas effects. This is a board integration, not interactive Forge support: player engine
choice, ongoing engine switching and native arbitrary-point restoration remain specified
but unimplemented in [the checkpoint contract](docs/game-engines-and-checkpoints.md).

Source checks, native candidate acceptance, exact-image packaging/preflight, host installation,
main CI and live play/reconnect checks are separate release gates. A merged Phase PR or
component browser fixture alone proves neither Yama deployment nor live match behavior.

## Repository and licence (11 November 2026)

Bryan wanted a friend to fork Yama, and free GitHub-hosted CI, without releasing it for anyone to
reuse. `github.com/bryanroscoe/yama` is public and source-available: [LICENSE](LICENSE) reserves all
rights, and named people get written permission on PolyForm Noncommercial 1.0.0 terms. History was
rewritten once on the move to remove a work email from a patch header; the pre-rewrite repository,
with its PRs, issues and Actions logs, stays private as `bryanroscoe/yama-archive`. CI runs on
GitHub-hosted runners and deploys over Cloudflare Access; no self-hosted runner is ever registered
on the public repository, because a fork's pull request could rewrite a workflow to run on it.
The move happened on 11 November 2026: old main `7950d7df` became new main `a7ef2db5` with the
same tree. `runtime/historical.json` keeps pinning old SHAs; saget's deploy checkout keeps that
history under `refs/archive/private-main`, and local clones get it from the `archive` remote.

## The scanner's own art supplement (15 November 2026)

Bryan, 15 November: "none of the Star Trek cards scan by art". The pinned ManaVault bundle
(scan.rs) knows only artworks published before it, so every new set fell back to reading names
until someone moved the pin. The 6 November bundle (PR #141) fixed Star Trek; this keeps the next
set from waiting. Yama now extends the gallery itself (docs/scanner.md, "Extending the gallery").

- **A new server job, in process.** `server/src/scan_art.rs` runs after each `default_cards`
  import (the scheduler's nudge, and `import-cards`), at start and every six hours. It finds English
  paper illustrations in `printings` that the bundle's `arts.json` lacks, downloads each one's
  Scryfall art crop (one request at a time, 100 ms apart, Yama's User-Agent), embeds it, and keeps
  128 numbers per artwork in `scan_arts` (migration 0095), keyed by bundle version. No image is
  stored or served: Scryfall's images still load on the device straight from Scryfall.
- **The bundle's own model, run by tract.** The vectors come from the embedding half of the
  pinned `embed.onnx`, cut at its normalised input and run by `tract-onnx` (pure Rust, pinned
  exactly), on the art crop prepared as ManaVault prepares a gallery row (OpenCV `INTER_AREA` to
  128 × 128, ImageNet normalisation). Chosen over a Node job (the production image has no Node
  binary or `node_modules`; adding them is about 150 MB and a second runtime to keep in step)
  and over the `ort` crate (a native ONNX Runtime library to download at build time and ship in
  the image). Each run re-embeds three artworks the bundle has and serves nothing new unless
  they match the bundle's rows (cosine 0.97 or more), so a future bundle whose model changes
  can't silently produce vectors that don't compare.
- **Served next to the bundle, content-addressed.** `supplement-<hash>.json` in
  `data/scan-bundle/<version>/`, immutable like the bundle; `GET /api/scan/bundle` names it. The
  art worker scores its rows with the same formula the search graph uses (dot product with the
  embedding for the row's frame, less its penalty) and merges them into the top matches by score;
  the set lock's pool includes them. Rows have the frame from oracle's `frame_of` and the 0.02
  rare-frame penalty, but no hub penalty (that needs ManaVault's 3,000 background scans).
- **Versioned per bundle.** Rows embedded with one bundle's weights are deleted when the pin
  moves, and the job re-embeds whatever the new bundle still lacks.
- **Safe to run anywhere, once.** Runs are one at a time across processes (an advisory lock in
  `data/scan-bundle/`), files are published by unique temporary file, sync and rename (pointer
  last, damaged content-addressed files rewritten), and Scryfall being rate-limited or down stops
  a run without charging any artwork (review of #147).
- **Switch:** `YAMA_SCAN_SUPPLEMENT=0` stops the job and the scanner stops loading it. On by
  default, after the held-out eval in docs/scanner.md.

## Yama's own query embedder for the scanner (18 November 2026)

Bryan's real scans are mostly sleeved cards in a blue deck box, and the bundle's model scores them
far lower than the synthetic eval (median 0.78 against 0.97; docs/scanner.md, "Art that leads
settles the card"). The lead rule shipped the same day (PR #166): on one saved photo per card, the
photo's scores qualify for it on 84.7% of his 124 photos (live, a card must lead on two frames
in a row). Yama now trains a model of its own for the phone's side of the match, the first
model Yama makes and publishes (docs/scanner.md, "Yama's query embedder").

- **Query side only.** `yama-art-20261118.onnx` is the bundle's `embed.onnx` with its embedding
  half fine-tuned on simulated sleeved, glare and blue-box captures, against the bundle's frozen
  gallery vectors. Same inputs and output, same front half (warp and frame cuts). The gallery side
  stays the bundle's: `search.onnx`, `arts.json`, and the art supplement, which keeps embedding new
  art with the bundle's original `embed.onnx` because its vectors stand in gallery rows. On the
  real photos one saved photo's scores qualify for the lead rule on 94.4% of cards, none wrong
  (one photo's eligibility, not a live time: live needs two leading frames, not yet timed); on 1,840 held-out simulated captures
  scored as the phone scores them, the lead rule's wrong locks go from 10 to 0 and its locks of
  unknown cards from 28 to 9, so the lead rule is safer with it than with the bundle's model.
  Bare cards are no worse.
- **A new artifact and download source.** Published as an asset of this repository's release
  `scanner-art-20261118`, not marked latest (the Android app reads its `android-app` release by
  tag, so nothing there changes). `server/src/scan.rs` pins its URL, size and SHA-256
  (`QUERY_MODEL`), downloads it once into the bundle's folder as `query-<sha>.onnx` (never over
  `embed.onnx`), checks it as it checks the bundle, and drops the files of earlier pins. Phones
  still fetch only from Yama's server.
- **Served only where it fits.** `GET /api/scan/bundle` names it as `files.embed` when the
  bundle's manifest names the recogniser checkpoint it was trained against (`recogniser.sha256`
  `eb655846…`; moving the pin to a bundle from a newer checkpoint, such as ManaVault's
  `retrain-20261117…`, turns it off until it's trained again), `YAMA_SCAN_QUERY_MODEL` allows it
  (on by default; `0` turns it off) and it's downloaded. Otherwise, as before, the bundle's
  `embed.onnx`. A failed download only means the bundle's model a while longer; the next scanner
  open (or server start) at least ten minutes later tries again. The phone's cache is keyed by
  URL, so it downloads the new file once, and the art worker, once a load has succeeded, drops
  cached files the server no longer names (and only then keeps the bundle info for offline use).
  Kept scan photos and diagnostics carry the bundle and embed file the phone's recognizer ran,
  and the server records them as `<version>+yama-art-20261118` for the query model, to tell the
  models apart later.
- **Reproducible in the repository.** `scanner-lab/` holds the simulation, training, export and
  evaluation scripts with their pinned package versions; from the run's checkpoint they make the
  published file byte for byte. The real photos and the database copy they're measured with are
  people's data and stay outside the repository. CollectorVision (AGPL), used once for a private
  comparison, is not in it.
- **Licence.** Derived from ManaVault's MPL-2.0 weights, so the model file is MPL-2.0; the release
  notes carry the notice and the link to ManaVault.
- **Not yet measured:** a live phone check. Speed should be unchanged (the same architecture and
  size).

## Scanner models you can switch (20 November 2026)

Bryan (20 Nov 2026): "We should have the ability to switch scanners on the fly if need be by the
way we want to be able to try a lot of things here and switch between models when things break."
More models are coming (a printing look model, possibly CollectorVision's once its licence is
granted, models made to match CardVision), so the server keeps a registry of them rather than one
pin and one switch each (docs/scanner.md, "Models you can switch").

- **Slots and options.** The scanner's parts are slots: the art match's query model, the printing
  look, the text reader and the rule that settles a card by its art. `MODELS` in
  `server/src/scan.rs` lists each slot's options with their pinned files (URL, size, SHA-256),
  licence, label and note, the bundle recogniser a query model fits, a default and a base (what
  the slot does with nothing of ours, never withdrawn). The server downloads and checks each file
  as it did the one query model, into the bundle's folder, and `GET /api/scan/bundle` lists the
  options on offer and each slot's default; `files.embed` stays the art default for older builds.
- **Chosen per device, applied at once.** Scan settings' "Models" part offers each slot's default
  or a named option, kept on the device like the other scan settings. The art worker swaps its
  embed graph without reloading the rest, the text reader restarts with the next read, and the
  lock rule applies from the next frame; the scan in progress is kept.
- **Withdrawn without new code.** `YAMA_SCAN_WITHDRAW=<ids>` takes options off offer (and
  `YAMA_SCAN_QUERY_MODEL=0` every art model of ours): phones that chose one run the slot's default
  until it's listed again. A recreated container (`docker compose up -d`), not a deploy.
- **Recorded.** Kept scan photos and diagnostics carry each slot's choice (`models`, a column next
  to `bundle`), so results can be compared by model later. No new data leaves the phone: the
  choice names options, not anything about the person.

## The scanner's printing look (20 November 2026)

When several printings share a card's art, a look model of Yama's compares the card with each
printing's own Scryfall picture and orders the printing list by it (docs/scanner.md, "The printing
look"). On 98 real sleeved photos the right printing comes first 86.7% of the time with the
look model v1, the default since later that day (v0, the first, 57.1%), against 40.8% for the
newest-first order the list had.

- **A second scanner worker.** The look runs in its own worker (`look.worker.ts`, onnxruntime-web)
  beside the art worker, which only keeps copies of its last few frames with a card in them and
  hands them over; so comparing never slows the camera loop. Identity-only scanners don't start it.
- **The phone fetches each candidate printing's `normal` picture from Scryfall's CDN** (as the
  list's thumbnails already come from there; cards.scryfall.io allows CORS), a few at a time, and
  keeps only a 1 KB embedding per printing and model in a capped Cache API of its own (the
  pictures themselves aren't added to the offline image cache). Nothing goes to Yama's server but
  the scores in a diagnostics record, when the owner has those on.
- **Ordering only, by default.** It never settles a printing or overrides the collector line; the
  evidence for that would be full-resolution scans, measured first. An opt-in option does settle
  the sure ones (below, "Settling the printing by look, opt-in").
- **Models of Yama's, pinned like the art model** (`look-v1`, the look slot's default until 28 Nov
  2026, when `look-v1-sure`, the same weights settling when sure, became it; and `look-v0` in
  `MODELS`, `scanner-look-20261120` release assets);
  `YAMA_SCAN_WITHDRAW=look-v0,look-v1,look-v1-sure` withdraws them (`look-v1-sure,look-v1` puts the
  default back on v0, which also stands in while v1 downloads; `look-v1` alone leaves apps that
  settle on `look-v1-sure`, the same weights, so withdraw both if the weights are at fault). Their base weights are torchvision's
  (BSD-3-Clause); the notice is in COPYRIGHT and docs/scanner.md.

## Settling the printing by look, opt-in (20 November 2026)

Bryan (20 Nov 2026): "We can get more… get all of these merged and move it along as much as you
can", and "we want to be able to try a lot of things here and switch between models when things
break". The lab found a rule an app can run: when the look model v1's closest printing leads the
next by 0.10 or more, it was right on all 45 of the 98 shared-art test photos it would have settled
(docs/scanner.md, "Settling by look").

- **An option, not the default** (the default since 28 Nov 2026: "The set symbol settles printings
  by default", below). `look-v1-sure` in the scanner's model registry runs v1's own
  file and settles the printing by itself under that rule; v1, which only orders the list, stays
  the default. The evidence is one tester's 98 sleeved photos at 640 px: 0 wrong of 45 still
  allows about one in 15 wrong, and the threshold was chosen on those photos.
- **The collector line wins.** The look never settles against anything the collector line has
  read pointing to another printing, waits for its first read, leaves its settles as they are, and
  needs every printing in the list scored. A look settle is shown and filed like a collector-line
  settle, with Wrong printing, and stops the collector line's reading.
- **Measured before it's the default.** Scanner diagnostics' timing records mark a look settle
  (`printing: "look"`) with its lead; under every look option they keep what the rule said and
  whether the look's closest printing was filed, and they count corrections of look settles;
  `get_scan_timings` compares look options. It becomes the default only once those records from
  real scans support it.
- **The option running now decides.** A switch in Scan settings while a look runs applies to that
  card: only an option that settles, on the model the look ran on, settles it.
- **Old builds aren't offered it** (`?can=settle`), so a record naming it ran the rule, except on
  an older build opened offline from bundle info a newer one kept on the device (an Android app
  rolled back), which would run it as plain v1. No new data leaves the phone beyond the lead, the
  rule's yes or no and whether the look's closest was filed, under the same owner-only rules.

## The collector line: the number that matters (21 November 2026)

Bryan (21 Nov 2026): "when it's reading the bottom left text, I think it's trying to be too
perfect… Even though it sees the number, like the 286, if that's enough to know for a particular
card, we're good. We just need to have a pretty good idea of what it is." The evidence rule had
needed the set code and the number both, so a card whose number was read cleanly frame after
frame still wasn't settled while the set code was misread.

- **The number alone settles a printing when it's enough** (`numberAlone` in
  `web/src/scanner/evidence.ts`): no other candidate printing's number reads the same through OCR's
  lookalikes or lies one edit from it (86 or 287 against 286), counting the printings with that
  art that a set lock left out of the candidates; the number was read exactly in its
  printed form (three characters or more, so glued power and toughness don't count) on two frames;
  nothing read names another candidate's set code (even through lookalikes) or its number
  exactly; and no set code read before the language contradicts the leader's. The twin guards
  stay as they were (The List, a promo suffix and Mystery Booster still go to the picker). Such a
  settle is shown and filed like any other collector-line settle, with Wrong printing, and its
  verdict in Scanner diagnostics says `alone: true` so these can be counted apart.
- **What OCR's spacing hides is read too:** a zero-padded number split by a space ("02 86") and a
  rarity letter glued to the number ("0286M"). A set code split in two or glued to its language
  through the bullet or the brush mark ("MOMEENJRYAN") is never proof (it could be the rarity and
  number, or an artist's name); it only holds a number-only settle back when it names another set.
- **The hold-and-read attempt waits longer:** 6 s without the card in view, not 2.5 s, before it
  stops, and 12 s, not 8 s, before the close-up box takes over (`HOLD_BUDGET`).
- **The sheet shows what matters:** each printing to pick leads with its number, then its set code
  and year; the close-up says what was read rather than the raw text, which changed with every
  stray space (raw text with Scanner diagnostics on).
- **The card's outline is drawn without re-rendering the scanner.** Finding the corners is the art
  recognizer's own first step and costs nothing extra; drawing the box through React state had
  re-rendered the whole scanner on every frame.
- **Not measured on real strips:** there are no full-resolution collector strips to replay yet
  (kept photos are 640 px, where the line is about 7 px). The rule is covered by `evidence.test.ts`;
  Scanner diagnostics' records from real scans are what to check it against.

## The scanner speed test (21 November 2026)

Bryan, 21 Nov 2026: the scanner should be as fast as CardVision, and "It should work on any phone
but mostly [care] about the Pixel one for now". Every speed number so far came from Chrome on an
M3 Pro (`scanner-lab/speed/`); the phone's were guesses, and a stack of scans would measure the
camera loop, not each model.

- **One tap, no camera.** "Test scanner speed" in Scan settings draws synthetic 640 × 1138 frames
  of eight gallery cards' Scryfall pictures (fetched at runtime, never shipped) and runs them
  through a fresh art worker, the scanner's own code and messaging, for the device's model
  choices, the defaults and the faster options in turn, one worker at a time, then times the
  printing look in a look worker of its own that leaves the printings' cache alone. Scan settings
  holds the scanner's loop paused, and closing it stops the test.
- **Per graph.** `recognizer.ts` now times each graph run of a frame (`timings.runs`), so the test
  reports a card finder pass, the art embedding and the search apart, as the lab bench does, as
  well as the whole frame from the page.
- **Kept for the owner, by a press only.** The report (`scan_speed_tests`, migration 0103: the
  stats, the frames' times, the browser's user agent and hints, cores, memory, threads and WebGPU
  adapter) goes to `POST /api/scan/speed-tests` when the test ends, never in the background.
  Owner-only routes and the MCP tool `get_scan_speed_tests`, refused to View as, the newest 50
  per account, deleted by the owner and with the account. No pictures leave the phone.
- **Only reported, not used: WebGPU.** The test says whether the browser offers WebGPU and its
  adapter, to judge the GPU route on a phone; the scanner still runs onnxruntime-web's WASM build
  on one thread.

## The printing look's vectors from the server (21 November 2026)

Bryan (21 Nov 2026) wants scanning as fast as CardVision (app.mtgscan.org), where a card is read as
soon as it's down. The printing look made the phone fetch and embed each candidate printing's
Scryfall picture: about half a second a picture on a cold connection, plus the embedding, for a
typical four printings a card. The server now embeds each picture once per look model and keeps
the vectors (docs/scanner.md, "Vectors from the server").

- **Computed on the server, from the pinned model files.** A background job in `yama-server`
  (`scan_look.rs`) embeds every printing picture of an artwork two or more printings share, for the
  look slot's default model, after each card import and every six hours; anything a phone asked for
  that wasn't made (a new printing, another look model on offer) goes first. So a new set and a new
  look model need no step of their own. One embedding at a time on a blocking thread, the art
  supplement's Scryfall fetching and pace shared with it (one image request at a time between the
  two, each 100 ms after the last ended), pictures dropped once embedded. About 80,000 pictures (some 10 GB downloaded
  once) and 40 MB of vectors per model (float16, `scan_looks`, keyed by the model file's SHA-256
  and the picture's URL). `YAMA_SCAN_LOOKS=0` stops making them.
- **The same numbers as the phone.** The pictures are Scryfall's WebP `grid` ones (older rows
  JPEG). The server decodes them as Chrome and Android's WebView do, onto a canvas: a WebP with
  libwebp's pixels, then the canvas's premultiply-and-back that changes the card's translucent
  corners; a JPEG with libjpeg-turbo's code (MozJPEG's decoder, built from source, no SIMD), where
  the image crate's decoder differs on about 8% of values, enough to change one photo's ranking of
  98. Safari's own decoders may differ a little. tract runs the model split at its
  GridSample warp, which the server samples itself as onnxruntime's kernel does (tract's own takes
  about 290 ms an image, the rest 10 ms). Every load is checked against onnxruntime's outputs in
  the repository's parity files, and a model without one gets no vectors here. On 644 real
  Scryfall pictures the vectors match Chrome and onnxruntime-web to a cosine of 1.000000.
- **The phone asks first, never waits long.** `GET /api/scan/looks` (signed in, as the other scan
  routes; at most 64 printings) returns the vectors made for the printings this device hasn't got,
  and the phone uses one only for the very picture URL it would fetch. The look waits for the
  answer at most until 0.4 s after it began, then fetches what's still missing, and a late answer
  still stops those fetches. Offline or failed, the look runs as before; slow, it loses at most the
  part of those 0.4 s the card's own embedding doesn't take. Nothing new
  leaves the phone: the printings it asks about are those it already asked `/api/scan/printings`
  for, and the server keeps no record of the ask (the request log keeps writes only).
- **Recorded:** the look's diagnostics note and its timing record say how many vectors came from
  the server, the device's cache and the phone's own embedding, and `get_scan_timings` gives the
  look times with and without any made on the phone.

## Sections in boxes, and scanning a box (16 November 2026)

Bryan, 15 to 16 November, after sorting his bulk by color into one big box: "I have a separate
section for each land color btw, let's also make a feature to scan boxes or sections as well.
Also a side note is that I have most of these in one box with lots of dividers and some of those
dividers have sub sections as well."

- **A container can sit in another.** `containers.parent_id` (migration 0098) is the container a
  section is in; NULL is the top level. Cards stay filed in exactly one container; counts and
  values roll up to the parents in `GET /api/containers` (`total_*`), which lists the tree depth
  first (`collection/sections.rs`). Nesting stops at eight levels; a container can't go into
  itself or one of its own sections; one that still has sections can't be deleted (409), so no
  section is ever left without a parent, and a deleted section's cards go into the container it
  was in (they are still in that box). A section of a deck box defaults to a box: a "deck"
  container's cards count as in a deck.
- **Names are unique among siblings**, not across the account: two boxes can each have a
  "Plains". SQLite can't drop the old `UNIQUE(owner_id, kind, name)`, so 0098 rebuilds the
  table with foreign keys off (`-- no-transaction`, its own `BEGIN`/`COMMIT`): dropping the old
  table with them on would have unfiled every card through `ON DELETE SET NULL`. Every existing
  container became top level, so none could clash. Lookups by name that imports, deck boxes and
  swap-ins make still find a container wherever it was moved (`ensure_container` prefers the top
  level, then the oldest).
- **Paths for assistants.** MCP container arguments take an id, a path ("Big box/Bulk
  Basic/Plains") or a name only one container has; an ambiguous name is refused with the paths.
  `update_container` reparents and renames; `move_cards` takes up to 500 moves as one change,
  applied in one transaction (the per-card form cost about a thousand calls on 15 November).
- **Deleting a container over MCP only deletes an empty one (16 November 2026).**
  `delete_container` is refused for a container with any card row or section, for a deck box
  and for a name that only nearly matches; the apply checks again inside the delete's own
  transaction (`collection::Contents::MustBeEmpty`), so a staged delete never unfiles a card even
  if cards arrive after staging. The page's Delete still unfiles a box's cards. A deck that used
  the box (as its box or its swappable spares) loses the link, and the change says so.
- **Scanning a box is like Check this deck**: identity first, worked out on the device, nothing
  saved but the moves, adds and "missing" marks tapped, which are ordinary collection ops. A
  missing card moves to a top-level "Missing" box rather than leaving the collection.

## Live store stock (13 November 2026)

Bryan, comparing Yama's saved sourcing report with instock.cards: "it would be cool to have our
own thing that slowly scrapes the sites without getting rate-limited and also refreshes it before
opening the order page. It can cache this aggressively too."

Until now the server read a store only when a person asked. This adds the one background read:
`server/src/plan/stock/live.rs` rereads the cards a sourcing page wants at the Shopify stores
Yama reads card by card, and the page shows those answers in place of the saved report's quotes
for that store. The design is in docs/shopping-design.md, "Live stock". The decisions:

- **Shared, public data.** `store_live` is keyed by store and card, not by account: a store's
  listings are public, so one read serves everyone, and who wanted a card is never stored. It
  holds no cart, plan or collection, so account deletion has nothing to remove.
- **Load is bounded by pace, not by demand.** One request at a time per store, four seconds
  apart, behind the same per-host lock and Retry-After hold as every store check. More accounts
  lengthen the queue; they never speed it up. Only names in Yama's card data are sent to a store.
- **It stops on its own.** A card is reread every 8 hours for 14 days after a page last asked.
- **The cart is checked before it is opened.** Cards in the page's carts are read first.
- **Only where the store's own site answers per card.** TCGplayer Pro catalogs (no conditions)
  and YesTCG (an aggregator, asked only on request) are not read in the background.
- **The saved report is not rewritten**, and assistants still read the report (a recorded MCP
  gap in docs/ui-mcp-parity.md).

## The Android app, sideloaded (13 November 2026)

Bryan: "there's no use in having it if we don't use the proper native OCR... this could honestly
just be a sideloaded app as long as we can get it to auto-update. Don't need a Play listing right
away. I would like the Android workflow to be automated." He wanted the full app, Play included.
How it works is in docs/mobile.md, "Updates"; the decisions:

- **Native OCR is the reason for the app.** Inside the app the scanner reads text with ML Kit
  (`TextReaderPlugin.java`, model bundled in the APK) behind the same `OcrEngine` seam; Tesseract
  stays the engine in browsers and the fallback in an APK without the plugin.
- **Sideloaded, from GitHub.** The app is installed from the repository's `android-app` release
  (`yama.apk`), not Google Play. The release key (`~/.config/yama/android`, 1Password, GitHub
  secrets `ANDROID_RELEASE_*`) is the app's identity: Android installs an update only if it is
  signed with the same key, so it is never the debug key that is checked into the repository. If
  the app goes to Play later, Play App Signing can take this key so installs carry over.
- **Two kinds of update.** The web build is published after every successful production deploy,
  so the app's screens never run ahead of the server, and installed apps take it without asking:
  it starts the next time the app opens, or at once on Reload. A web build carries the hash of the
  native code it was built against (`web/scripts/android-native-hash.mjs`) and runs only on an app
  with that hash, so new screens never call a native plugin the installed APK lacks. A new APK is
  built only when that hash changes; the app offers it with an Update button and Android's
  installer asks the person to confirm.
- **Our own updater, not a library.** Capgo's live-update plugin is about 17,000 lines and reports
  to Capgo's servers unless configured not to. `UpdaterPlugin.java` (a few hundred lines) uses
  Capacitor's own server-path switch, checks every download's SHA-256 and the APK's package and
  version, takes updates only over HTTPS from github.com or yama.ing, and rolls a web build back
  if it doesn't report that it started within 30 seconds or before the next launch.
- **Trust boundary.** Anyone who can write the repository's releases can change what installed
  apps run. Only workflows on `main` (with `contents: write`) and the repository owner can; fork
  pull requests can't reach the release key or the release. The APK holds nothing the public site
  doesn't serve.

## Which build each device runs (15 November 2026)

Bryan: agents must be able to tell which build is on his Pixel 10 Pro without the phone; the
server logged nothing about app versions. The decisions:

- **The client says its build in a header.** `X-Yama-Client` on API requests
  (`web/src/clientBuild.ts`): `android/0.2.100 (100) web/638954329799 native/<hash>` in the app,
  `web/<commit>` in a browser. The app sends nothing until `Updater.info()` answers, so one start
  never reports two builds, and sends it only with its bearer token: those requests are already
  preflighted, so the header (added to the CORS allow list in `routes.rs`) costs no round trip.
  Cloudflare's bot rule is unaffected: the app's requests already pass on `Authorization`.
- **The server treats it as data.** At most 160 bytes of letters, digits, spaces and `._/()+-`,
  else ignored (`client_builds.rs`). Only a request signed in with a session records it (the
  sign-in extractor), keyed by account and a key derived from the session token's hash, so each
  sign-in is a device. The User-Agent is reduced to a short device name and not kept.
- **Cheap writes.** One upsert per device at most every five minutes, or at once when the build
  changes (an in-memory note of the last write); a change, or a new device, is logged. At most 20
  devices per account are kept, the most recently seen.
- **Who sees it.** The account itself, through its assistant (`list_devices`, read only, bound to
  the caller), and admins on People. Nothing public shows it; rows go with the account
  (`admin/delete.rs`), and the privacy policy says it is kept.

## Bug reports (12 November 2026)

Bryan asked for "a bug report button for any logged-in player on any screen", with a way to
"select a particular part of the screen and then report a bug via a context dialog", and a little
bug icon on practically every pop-up and page.

- **Where the button is.** `DialogHead` (so every titled dialog), `PageHeader`, `AreaHead` (Decks,
  Plans and Lab heads), the admin head, and Report a bug at the foot of the laptop rail. The
  buttons read a context that `BugReportProvider` (App.tsx) fills only for someone signed in as
  themselves; signed out, viewing as someone, or in a test without the provider they draw nothing,
  and the heads keep their old markup. Full-screen pages without a head (the life counter, the
  online board) don't carry it yet.
- **Pointing.** Point at it swaps the form for a full-screen layer: a drag draws a box, a tap picks
  the element under it (hovering outlines it). The box is described in words, not pixels: the text
  whose lines show inside it, the names of controls and the alt text of pictures (card names) that
  overlap it, and the element path that holds them. A screenshot library was left out: it would
  copy card images and other players' names and art into our database, add weight to every page,
  and break on cross-origin images. Dialogs make the page under them inert, which also hides it
  from hit testing; the picker lifts `inert` only for the synchronous `elementsFromPoint` call.
- **Storage.** `bug_reports` (migration 0084): owner, page, message, a JSON context of at most
  16 KB, `resolved_at`. Only admins read them (`/api/admin/bug-reports`, the same 404 for anyone
  else as the other admin routes); they are deleted with the account and the privacy policy says
  what a report keeps. 20 reports per account per day.

## 1. What we're building

| Area | Features | Matches Mythic Tools | Beyond Mythic Tools |
|---|---|---|---|
| **Play** | Online Commander (2 to 4 players), AI seats, lobby and invites, replays | n/a | The whole area |
| **Table** (life counter) | Life, poison, commander damage, monarch, initiative, day/night, energy and other counters, turn timer and chess clock, themes | ✓ | Every phone at the table joins one shared game by QR code. Works offline. |
| **Playgroups and stats** | Friends, guest players with no account, game log, win rates by deck, player and commander | ✓ | In-person and online games feed the same stats |
| **Scanner** | Camera scanning straight into the collection, with set, finish and condition | ✓ | Open model, runs on the phone |
| **Collection** | Containers (binders, decks, lists, boxes), condition, finish, language, purchase price, bulk edit, CSV import and export | ✓ | Imports Mythic Tools CSV losslessly. Shows owned/needed for each deck, spares and proxies. |
| **Prices** | Daily market prices from Scryfall (TCGplayer, Cardmarket), with history | ✓ | Dated snapshots kept, never shown as $0 when missing (same rules as `commander-decks`) |
| **Cards** | Scryfall-style search, Oracle text, rulings, legality | ✓ | Works offline |
| **Decks** | Deck list, folders, precons, coverage check, playtesting | ✓ | Test a deck against AI with the real rules engine (Play); open EDHREC's per-precon guide and related articles. |

Getting off Mythic Tools has to be painless. Mythic Tools has no API, but its CSV export (`commander-decks/data/collection/mythic-tools-export-*.csv`) has everything we need: Scryfall ID, set, collector number, quantity, condition, finish, language, altered/signed/misprint/proxy flags, container type and name, and purchase price. Import should map every column and make no guesses.

## 2. Apps and code layout

**Interface copy (2026-11-02):** use direct, plain language. Delete redundant explanations
before adding help; headings and controls should explain routine actions. Keep necessary
action consequences beside the decision, and useful methods in labeled, collapsed disclosures.
The copy guidance lives in `design/tokens.md`.

**Interface polish (2026-10-28):** keep field labels, errors, result confidence,
missing-data states and dated source attribution visible. The React app and public HTML
share `web/src/controls.css` for inset native-select chevrons and 44 px disclosure targets;
public content-addressed styles include those rules. Public result panels keep figures, sample
counts, dates and confidence labels visible, with intervals, rank ranges and explanations in
one collapsed result disclosure. Upgradeability keeps package coverage and commander-specific
assessments in separate disclosures, with caveats beside the evidence they qualify.
`web/src/art-framing.css` is also shared: page headers contain the full Scryfall art composition
in a right-aligned window capped at 626 px, so wide banners cannot crop off faces. Compact
art tiles favour the top of the image. Images remain unfiltered and credited. See `design/tokens.md` for copy and spacing.

**One React and TypeScript codebase for web and mobile, with Capacitor available to wrap it as an Android app.** (iOS was in the first plan; it is shelved with no Apple account, section 12.)

Why not the alternatives:

- **React Native or Expo** gives better native camera access. But the game board we want to reuse from phase is React DOM (Tailwind, Framer Motion). We would end up writing the UI twice.
- **Tauri mobile** is what phase uses for Android. Its plugin ecosystem (camera, Google sign-in, offline database, push) is thinner than Capacitor's.
- **PWA only** can't get offline storage or the camera reliably enough on iOS for a scanner and life counter people rely on.

Capacitor lets us drop to native code where the web view is too slow. The scanner is the one likely place (section 6).

The layout as first planned (what was built differs: there is no `apps/`, `packages/api` or `packages/board`, the engine is a sibling repository and not a submodule, and the scanner lives in `web/src/scanner`; see the [README](README.md#repository-layout)):

```
yama/
  apps/web/            React + Vite: the whole UI
  apps/mobile/         Capacitor shell: same build + native plugins (camera, SQLite, Google sign-in, haptics, keep-awake)
  packages/core/       TS domain logic: life counter state machine, collection ops, deck validation, search query parser
  packages/api/        TS types generated from the Rust server (tsify / OpenAPI)
  packages/board/      Game board, forked from phase's client
  server/              Rust workspace: api, game-host, jobs (card data, prices, scanner catalog)
  engine/              phase-rs fork (git submodule), pinned
  scanner/             Model, catalog build pipeline, eval set of our own card photos
```

**Distribution:**

- **Install offer:** a dismissible banner above page content throughout the app, only in mobile browsers (including iPadOS). Desktop browsers keep manual installation in the Table menu. Installed and native apps show no install offer.
- **Android:** the installable web app, and since 13 November 2026 a sideloaded Capacitor app that updates itself ("The Android app, sideloaded (13 November 2026)"). Google Play (planned 2026-10-31, steps in docs/mobile.md) is not needed for now.
- **iOS:** shelved. TestFlight would need the Apple Developer Program, and there is no Apple account.
- **Web:** everything works in the browser too.

Today Yama is in no public store, which keeps it lower-profile for the legal side (section 11). The Google Play release (planned 2026-10-31) starts on the closed testing track; whether its build includes online Play is still Bryan's call (docs/mobile.md).

## 3. Rules engine (Play)

**Online play is alpha (Bryan, 2026-11-02):** "the play page is super, super, super slow... it's not even alpha stage. We need to make sure we market it as that." Play stays, with an Alpha tag wherever it's reached (the nav, Play online, Watch AIs play, the lobby and the board) and one sentence on Play online and its sign-in page: "Online play is in alpha: expect bugs and slow turns." (`web/src/components/AlphaTag.tsx`). Its polling was cut the same day: the games list every 30 s (10 s while a table of yours waits for players) instead of 5 s; the Continue hero's board, 25 to 100 KB, when the game changes in that list and otherwise once a minute (`updated_at` counts whole seconds) instead of every 10 s; watched games every 15 s while one plays, once a minute while one is paused (another tab can resume it), every 5 minutes while only finished ones are listed (the server keeps them 30 minutes); the lobby every 4 s instead of 2 s. All of them pause while the page is hidden and catch up when it comes back. The server could make the hero free: `turn`, `active` seat and `your_move` in `/api/play`'s list.

**Engine source (Bryan, 2026-10-27; public 2026-10-31):** maintain the engine in the public
`bryanroscoe/yama-phase` repository with upstream history and licenses preserved. Its `origin`
is the fork and `upstream` is `phase-rs/phase`. On 2026-10-31 the fork was republished as a new
public repository with a work email rewritten out of five commits; upstream SHAs are unchanged,
fork SHAs from before that date changed (old pin `8aff83e` is now `7f21137`), and the original
private repository with its PR history is `bryanroscoe/yama-phase-archive`. Yama's patch-export workflow is retired.
Development uses adjacent checkouts; releases fetch the repository in `deploy/phase-repo`,
require the full `deploy/phase-rev` SHA on its published main or on a published `archive/*` tag,
and archive that exact commit. (2026-10-30: rebasing the fork's main keeps the previous line under
an `archive/*` tag, so the deployed engine stays releasable until Yama bumps the pin.)
`YAMA_PHASE_DIR` can select another release checkout without changing its remotes or files.
Performance work targets 2–3× Forge throughput on matched workloads and resources while
preserving legal decisions, seeded results and honest failure counts; that target is not yet
an accepted benchmark result. The [27 October measurement](docs/phase-performance-2026-10-27.md)
records a preserving AI decision-preparation change, its one-case speedup and memory cost,
and the remaining gameplay failures and capped case.

**Saved-runtime compatibility (30 October 2026):** every recovery and final-board request
routes by the exact saved `games.engine_version` before parsing its replay. The current runtime
verifies the full SHA-256 of the bytes it parses. The v0.113 `a3bc47c9/cards-1e5608e6`
identity runs in an isolated historical process built from the frozen Yama adapter
`5fe8fed9c6fb4d6d818c94a7ad104275be36309e`, Phase
`8aff83ece446e16ecc12ad05066a0d62bc223cbd`, and verified `1e5608e6` data.
One process shares one verified database across server-keyed sessions (avoiding a roughly
0.7 GiB database copy per game); commands are serialized, matches and views remain per game.
The process retains that adapter's replay, human choices, AI, per-seat filtering,
turn controls, and final boards; it receives no database handle or account credentials.
The server authenticates and selects the viewer before routing; browsers cannot call the worker. Unknown identities
are explicitly unavailable with no saved-game mutation, and are never guessed from a filename
or replay syntax. The first saved record before continuation is retained in
`online_game_originals`, cascaded on game/account deletion; later writes are fenced by identity.
Historical boards stay in their original JSON wire schema, avoiding reinterpretation of old
engine actions by new types. Historical recovery restores logged controls before applying account defaults;
new continuations carry a versioned transport sidecar so temporary holds, standing preferences,
scoped stops and payment settings survive separately. Legacy Full modes are retained conservatively
because old logs did not distinguish a hold from a standing preference. Completed-board transport
failures return retryable unavailability and allow a fresh verified child on the next read; permanent
provenance/data/replay failures remain fail-closed. No uncertain action is automatically retried. A child-process/provenance/data failure pauses recovery and
preserves records. Runtime packaging and executable validation are in
[historical runtime](runtime/README.md). Shipping requires the historical binary and
its verified card data, not merely the existence of Git history. Guard-only rejection is not
compatibility for a known supported historical identity.

**Engine upgrade (11 November 2026):** Phase is synchronized with upstream v0.122
while retaining the fork's hosted board, AI and parser changes that are not
superseded upstream. A second frozen historical worker preserves the exact
v0.119 adapter at Yama `4146a91a` / Phase `19be58d4` and its `cbd552b4` data;
the existing v0.113 worker and source binding remain unchanged. Each generation
has an independent process cache, source/executable binding and exact identity
write fence. The v0.119 worker retains native controls, rewind and abandoned
results; it does not load the v0.113 control shim. A separately pinned Yama
result mapper derives public knockout facts and the win condition on that original
runtime; its source is covered by the export binding. Historical persistence also
clears knockouts removed by rewind. The original board carries
its versioned JSON; current Phase board actions cannot enter old runtimes.
Packaging supplies both historical binaries and host preflight verifies all
three data artifacts. The host exporter must be separately installed before
this application release. See [runtime packaging](runtime/README.md).

Forge uses the stable 2.0.16 release (`583714b8`) plus the preserved custom
patches and a team-combat blocker compatibility correction, at `559a7be0`.
The `yama4` package rebuilds the existing referee/JVM harness against that
source. Its content hash is pinned in `deploy/Dockerfile.forge-worker`; games
report `forge 2.0.16-559a7be0+yama4.c77b32eb`, keeping the new source distinct
from earlier `745401a4` results. Default, Experimental, Cautious and Reckless
profiles, persistent-JVM reset and timeout replacement retain their contracts.

**Game startup (2 November 2026):** loading the selected decks and account defaults
precedes the write transaction. The lobby claim, runtime identity, seed, seats and
initial replay commit together, so readers see a lobby until the saved game is
complete. A failed or interrupted preparation rolls the claim back. The claim
still compares the selected seats and only its winner constructs the match.
An owned task finishes the commit and publishes the live game even if the HTTP
request disconnects; no account-preference query separates those two operations.

The [simulator investigation](docs/simulator-performance-2026-10-27.md) separates database
loading, game elapsed time and whole-process CPU/wall time. `Engine::load` reads the complete
export into a temporary string and uses Phase's existing string deserializer; this avoids
reader overhead without reducing the card corpus or changing AI policy. Budget roughly one
export's size of additional transient memory (97 MiB for the measured export). Isolated
per-game children and their resource ceilings remain the execution model. Forge JVM tuning
is measured offline with `tools/bench_forge.py`; no production JVM defaults or seeded batch
semantics are changed by this investigation.

Build on **[phase-rs](https://github.com/phase-rs/phase)** (MIT or Apache-2.0). It's a Rust engine that compiles to WASM, with a React client. The current pin, its card data and the switch to it are recorded in [engine integration](docs/engine-integration.md); earlier validation is in [the recovery report](docs/engine-recovery-2026-10-25.md).

- The initial 17 October coverage snapshot reported support for 30,494 of 32,950 Commander cards (92.5%); current per-deck classifications are in [card coverage](docs/card-coverage.md).
- It has replays as seed plus action log, reconnect, spectators, and both heuristic and LLM AI seats.
- The 25 October recovery export clears Negative Zone Portal's explicit parser gap in Fantastic Four. Combat Celebrant in Riders of Rohan still has uncertain coverage. Card-level classifications and their limitations remain visible in the coverage report.

The alternatives:

- **Forge** (GPL-3.0, Java): the best AI and coverage, but a desktop app.
- **XMage** (MIT, Java): self-hostable, but a desktop client and a weak AI.
- **manabrew** (AGPL-3.0): a Rust port of Forge, still early.
- **Writing our own:** years of work before it can run real decks.

Put the engine behind a `RulesEngine` trait (new game, legal actions, apply, per-player view) so it can be swapped later.

Where our own rules work goes:

- Implementing the cards our decks need and sending them upstream.
- Our own multiplayer AI (section 7).
- House rules.

## 4. Backend

**Canonical domain (Bryan, 2026-10-28):** move web and MCP access to `https://yama.ing`,
using the existing Cloudflare tunnel, Yama service and database. `YAMA_PUBLIC_URL` supplies
public canonical links, OAuth issuer/endpoints and the `/mcp` resource. Keep the legacy
`yama.saget.org` ingress and Google origin available during the transition so old clients
can sync; do not redirect private writes or transfer browser credentials between origins.
Google sign-in uses the existing OAuth client with the new authorized origin. People sign
in again and migrate installed PWAs; OAuth connectors reconnect using `https://yama.ing/mcp`.
See [the migration runbook](deploy/README.md#domain-migration-2026-10-28).

**Default delivery workflow (Bryan, 2026-10-27):** requested repository changes continue through
a pushed feature branch, PR, Codex review, fixes, a subsequent independent agent review for
substantive changes, required verification and merge. Those scoped pushes/review requests/merges
have standing authorization; deployments and spending remain separate. Automatic Codex reviews
should be enabled for the repository. An unavailable cloud reviewer is disclosed and replaced
by an independent Codex agent review. Event-driven PR monitoring resumes pending work through
merge rather than leaving an unmonitored handoff. See `AGENTS.md` and `deploy/RELEASING.md`.

**Since the repository went public (November 2026)** CI runs on GitHub-hosted runners with
`CI_TESTS` on, deploys use the Cloudflare Access backend, and saget runners are never used
(Repository and licence, above). The next three paragraphs describe the private repository
(now `bryanroscoe/yama-archive`); their saget runner choices are private-only history.

**Test CI (Bryan, 2026-10-29):** `.github/workflows/ci.yml` runs automatically for same-repository
PRs into every base branch (including stacked feature PRs) and main pushes, with a manual trigger for diagnosis. Concurrency groups include the
event type so manual diagnostics cannot cancel deployment-authorizing push CI. Both jobs run on the separate
`saget-yama-ci` and `saget-yama-ci-2` containers after hosted jobs hit an account billing block.
Each runs one job at a time, capped at four CPUs/12 GiB within the eight-CPU/20-GiB pool, with preinstalled Rust 1.98.1 and Node 22. Locked Rust and
Python regressions plus clean-installed web tests/typecheck/build retain the same acceptance
checks. Rust builds the exact Phase pin through a read-only deploy key and real sibling
Cargo paths. A dedicated persistent Cargo/npm cache is separate from production; job checkouts,
dependencies and temporary files are removed after post-actions. No Docker socket, production
mounts or deployment key enter CI. Both jobs must pass on the actual PR before merge. Successful
main-push CI gates automatic production deployment; the opt-in hosted lab simulation workflow
remains separate. Setup, maintenance and evidence boundaries: `docs/ci.md`.

**CI tests off (Bryan, 2026-11-02):** hosted CI used 2,715 of the plan's 3,000 monthly Actions
minutes in two days, so the repository variable `CI_TESTS` switched the test jobs off until the move to public.
PR and main-push runs then start no hosted job; agents run the full local checks
(`scripts/local-ci.sh --no-amend`) on the final head before merging and report them as local
evidence. A no-op marker job (on the `CI_LINUX_RUNNER` backend) keeps push CI on main successful,
so automatic deployment and the host release gate work unchanged. Setting `CI_TESTS` to `on`
restores the test CI described above. See `docs/ci.md`, "Tests on or off".

**Automatic deployment (Bryan, 2026-10-28):** successful push CI on current GitHub main
triggers `.github/workflows/deploy.yml`, then on the dedicated saget production runner (since the
move to public, a GitHub-hosted job over Cloudflare Access). Merging
reviewed work to main now requests production release. The runner has no Docker socket,
production data/env mounts or general server shell. A restricted SSH command invokes the
server-owned `deploy/host.py`, which independently verifies a main commit and its successful
push CI (main may have moved on, while the commit stays on main; never older than production),
fetches a dedicated clean main checkout and the published Phase pin, and builds
committed exports on saget. The repository variable `DEPLOY_BACKEND` can move that request
from the saget runner to a one-use GitHub-hosted job that reaches the same gate over
Cloudflare Access SSH (deploy/RUNNER.md). Saget's address and deploy credentials live only in
the gitignored `deploy/.env` and Actions secrets, never in tracked files. While private, CI jobs could select saget or GitHub-hosted Linux using the repository
`CI_LINUX_RUNNER` JSON variable; the public repository uses GitHub-hosted only. On saget, a fast pre-job
hook records the reservation; the first normal workflow step waits for capacity
before checkout so runner reporting and cancellation stay responsive. The
personal-account CI fleet control plane lives in `bryanroscoe/sagetserver` with
separate per-project state/cache, an aggregate eight-CPU/20-GiB budget and two
execution slots with root-selected memory reservations. CI shares the production
release gate; production takes it exclusively. An authorized production request first holds the
fleet admission lock so existing CI finishes while new jobs wait, preventing release starvation.
GitHub summaries distinguish healthy activation from superseded requests.
GitHub concurrency and one host lock serialize automated and
manual deployments. A request activates while its commit is still on main, even after newer
commits pass CI (2026-11-02: superseding builds whenever a newer commit passed its one-minute
push CI starved production through four merges); a final GitHub check follows
backup and immediately precedes the live config switch. A superseded request's run carries a
"Not deployed" warning. Missing sidecar configuration
is bootstrapped once under the lock, preserving existing credentials. A mandatory SQLite
backup precedes activation of an existing database; only a genuinely empty first
installation can initialize without one; full-SHA image tags, the preserved server-local Compose override, all three
container health checks and exact image IDs plus plain-text HTTP health determine success.
Secrets/data stay server-local; prior images/config and backup provenance remain available
for deliberate recovery. Host entrypoint updates are separately installed after review.
`deploy/deploy.sh --check` still checks clean freshly fetched local main and Phase without
contacting saget; manual deployment calls the same server gate. See `deploy/RUNNER.md` and
`deploy/RELEASING.md`.

```
 Phone app (Capacitor)  ─┐                ┌─────────────────────────────────────────────┐
 Browser                ─┼── HTTPS ──────▶│ Rust server (Axum, Tokio, sqlx)             │
                         └── WebSocket ──▶│  api:       auth, users, playgroups, decks, │
                                          │             collection, sync, search        │
                                          │  game-host: live online games (one task     │
                                          │             each) and live table rooms      │
                                          │  jobs:      Scryfall cards (daily; rulings  │
                                          │             weekly),                        │
                                          │             price snapshot (daily),         │
                                          │             scanner catalog rebuild (per set)│
                                          └───────────────┬─────────────────────────────┘
                                                          │
                       SQLite ─ users, playgroups, games, events, decks, collection, cards, prices
                       Object storage (R2/S3) ─ scanner model + catalog, replay snapshots, CSV exports
                       Scryfall image CDN ─ card images (cached on device, never re-hosted)
```

The sketch above is the first plan. As built, nothing uses object storage, the server runs on a home server behind a Cloudflare tunnel, and sidecars were added for the advisor and Forge: see [the system at a glance](#the-system-at-a-glance).

- **One Rust server and one SQLite database.** At friend-group scale this runs on one Fly.io machine or a small VM.
- **Game state:** live games and table rooms sit in memory and are rebuilt from the event log after a restart. Tabletop rooms are the exception: they live only in memory and end when the server restarts.
- **Auth:** Google OIDC with an invite allowlist, or (with `YAMA_OPEN_SIGNUP=1`, 2026-10-20) open to any Google account with a verified email; see "Open sign-up" under Milestones. Native Google sign-in on mobile; the server checks the ID token and issues our own session token. Password accounts (argon2id) are created only from the server's command line (`yama-server user add`), for debugging, test players, or when Google is unavailable; no route creates one, and `YAMA_PASSWORD_LOGIN=0` turns password sign-in off. The email-only dev login works only when the server listens on localhost. Admins can disable an account.
- **Play is server-authoritative.** The server sends each seat only what that seat may see, which protects hidden information. Clients send `{expected_revision, action}`. The server checks the action against the engine's legal list, applies it, appends the event and broadcasts filtered views. Details are in the first draft and carry over unchanged.

**Recorded-game corrections (2026-11-02):** privileged operators use
`scripts/history/correct.py` ([workflow](docs/history-corrections.md)) for batched player
attribution and win-condition fixes on the recorder's finished in-person games. Migration
0059 adds a private `history_corrections` log: operation ID, recorder, operator attribution,
reason, before/after field values and optional undo link. Validation, changes and log insertion
share one immediate SQLite transaction; stable IDs make retries safe. Undo appends a reversing
entry only while the targeted values still match. Deck labels/results stay intact and foreign
private deck-version links are detached on account reassignment. Account/game deletion purges
affected audit batches. This replaces ad hoc rollback files for these corrections; ordinary
backups and gameplay events remain separate. The detail page projects corrected terminal
result facts into its displayed history without rewriting the stored events. Recorder account
seats without a group membership remain valid through correction and undo. It is not a public
editing API or a log of all SQL. Durable correction counters also fence legacy game resaves,
finish retries and event uploads inside their writing transactions (409). Corrected games
remain viewable/deletable; further editing uses the audited command rather than the old log
form, even after undo or a privacy purge.

## 5. Offline-first data (Table, Collection, Cards)

Game night has bad wifi, so the companion features must work without a connection.

- **Local store:** SQLite on mobile (Capacitor SQLite plugin) and IndexedDB on web, behind one TS repository interface in `packages/core`.
- **Writes are operations, not overwrites.** Each change is an op with a client-generated UUID, such as `{op_id, entity, kind: "adjust_qty", delta: +1, at}`. Ops queue locally and sync when online. The server applies each op once, so retries are safe. Quantity deltas merge cleanly when two devices edit the same card. Plain fields (condition, container) use last-writer-wins.
  - **What a client's ops may say (2026-11-11, `collection::check_client_op`).** `POST /api/collection/ops` checks every op before any is written: condition is one of NM, LP, MP, HP, DMG; finish nonfoil, foil or etched; language one of Scryfall's codes (or, for a code the list hasn't heard of, one card data has a printing in); a quantity, adjustment or split is at most 10,000 copies; an id at most 64 bytes; a purchase price is a number from 0 up and its currency a three-letter code; a note is at most 1,000 characters; a request carries at most 500 ops. An update may also set `altered` and `signed` (2026-11-11; left out, they stay as they are), which with `lang` and `split` is how the item sheet marks one copy of a row as signed, altered or in another language. Language is part of what the imports count a copy by (printing, finish, language, proxy), as finish is: a copy whose language is changed in Yama no longer stands for the same card in a later import of a file that still lists it under the old language, so that import adds it again. Signed and altered aren't part of that count. A refused batch writes nothing and uses up no op id. Requests share a per-account limit with container changes (600 per 10 minutes, about a scanned card a second). Yama's own callers of `apply_op` (the Mythic Tools import, deck boxes, staged changes) build their ops from values they read or check themselves; the Mythic file's condition and language are stored as the file has them, which is why the shared CSV defuses them (Sharing, Exports for friends).
  - **Containers.** A name is trimmed, not blank, one line and at most 80 characters, and an account makes at most 500 by hand (counted and inserted in one `BEGIN IMMEDIATE` transaction). Renaming to a name another container of the same kind has is a 409 (the unique index made it a 500). Renaming or deleting a container that isn't the caller's, or isn't there, is a 404 and changes nothing; the page reads a 404 on delete as already deleted, so a second try after a lost reply still ends well. Deleting, "Add to my collection" and the Mythic import open `BEGIN IMMEDIATE` when they write (their previews stay read-only), since each reads the collection before changing it.
  - **Import from a list or another app's file (2026-11-11, `collection/import.rs`).** `POST /api/collection/import` takes `{text, file_name, container_id, top_up, again, dry_run}`: a pasted list in any dialect the deck importer reads (through its parsers), or a CSV read by its column names (ManaBox, Moxfield, Archidekt, Deckbox, Dragon Shield, TCGplayer, Mythic Tools). A row's Scryfall id wins; otherwise the name finds the card and the set and number the printing, falling back to a regular printing that comes in the row's finish (`decks::collection_printing`) with a note. A name that matches no card is taken by its set and number only when it is close to that card's name (a typo), in another language or blank; otherwise the row stays unmatched with that card suggested. Condition, language, finish, signed, altered, proxy and the price paid are mapped where the file has them (a condition or language Yama doesn't know is said and filed as near mint or English; a price is read only from a form that can't be misread, 0 is unknown, and with no currency column it is taken as dollars and the report says so). Rows that match nothing come back in `unmatched`, as written, in the preview and the result, and rows that can't be read in `skipped`: never dropped. Every copy goes to one container of the caller's (checked by owner) or unfiled. Each line's op is `import:<hash of the text>:<row>`, so the same list again adds nothing (the report says when it was imported) while a line that matched no card then is still added once it does; `again` (a nonce from the page, for "Add them again") names a second set of ops. `top_up` adds only the copies beyond what the account has of each printing, finish and language (for a line that named no printing, of the card in any printing); without it the report still counts them (`already_owned`) so the page warns before a collection is doubled. Same size caps as the Mythic Tools import; the import shares its rate limit (`imports`) and previews have their own (`collection_previews`). The Mythic import stays the way to bring a Mythic export up to date with its boxes and decks.
  - **Purchase total.** `GET /api/collection/summary` adds up dollars paid over real copies with a dollar purchase price, and counts the copies it leaves out: `copies_without_purchase_price` and `copies_paid_in_other_currency`. Neither is added in as $0.
- **Offline card data:** a compact card database (Oracle text, types, color identity, legality, image URLs) ships with the app and updates with each set. Size not yet measured; it will be tens of MB. Search runs locally on it, using our own parser for the subset of Scryfall syntax we use (`t:`, `o:`, `id:`, `c:`, `cmc`, `f:`, `is:`).
  - **On the device (2026-11-02).** Bryan: "we'll still grab newer cards if they come out, right, and we should only grab them if they change." The list (about 24 MB in IndexedDB, 5 MB to download) is kept as two entries: a small description (`offline-cards-meta`: format, card data version, count, when it was saved and last checked, the server's ETag or Last-Modified) and the list (`offline-cards-list`). Opening the app no longer reads the list; the daily check reads only the description, and the list is read when an offline search, card lookup or scan needs it. A worker (`web/src/offline/cards.worker.ts`, `cardStore.ts`) downloads, parses, saves and searches it, and is let go after three idle minutes. For a signed-in account the copy is checked about once a day with a conditional request (`If-None-Match`, else `If-Modified-Since`) and the list comes down only when it changed; while the server sends no validator, a copy over a week old is downloaded again, and saved again only if its version changed. A copy saved in the old single entry is split on first use.
  - **What `GET /api/cards/offline` sends** (`server/src/cards/mod.rs`, since 2026-11-02): `ETag: "<OFFLINE_FORMAT>-<card data version>-<game_changers 0|1>"`, the version being the one the bundle already carries (it changes with every card import); `304 Not Modified` with that ETag and no body when `If-None-Match` matches, decided before the 24 MB answer is built; `Cache-Control: private, no-cache`. A 304 doesn't count against the 10-an-hour limit, and the encoded bundle is kept per version in memory.
- **Prices** download as a daily delta. Every price carries its date and source. A missing price stays missing (shown as "no price"); it never becomes 0.

## 6. Scanner

The proven approach is: find the card's four corners, straighten the image, turn it into an embedding (a compact numeric fingerprint), and look up the nearest match in a catalog of every printing. Optionally, OCR the collector number to break ties between printings.

- **[CollectorVision](https://github.com/HanClinto/CollectorVision)** does exactly this. ONNX models (portable neural-net files) for corner detection and 128-number embeddings, a catalog of about 108,000 printings keyed by Scryfall ID (53 MB), under 100 ms per scan on a laptop CPU, and an experimental in-browser scanner. Its catalog updates regularly ([CollectorVisionCatalog](https://github.com/HanClinto/CollectorVisionCatalog), MIT).
- **Catch:** the CollectorVision code is **AGPL-3.0**, with a commercial license available. Yama's source went public in November 2026 under an all-rights-reserved licence (LICENSE), which is not AGPL-compatible, so we either write our own pipeline (the approach isn't hard; the trained models are the valuable part) or contact the author. Decide before we use any of it.
- **Plan:**
  1. Spike in the web view with `onnxruntime-web` (WebGPU or WASM) on Bryan's phone. Target: under 250 ms per frame, with a live box around the card and a beep or haptic when it locks on.
  2. If that's too slow, move inference to a native Capacitor plugin: ONNX Runtime Mobile on Android.
- **Picking the right printing:** the embedding narrows it to a few printings. Then the collector-number and set-code OCR (Tesseract in the browser; ML Kit in a native Android app), the user's recent set, and a one-tap correction pick the right one. Finish (foil or etched) and condition are user toggles; foil detection from a camera is unreliable.
- **Eval set:** photograph our real cards (the October purchases are a ready-made labeled set: `data/purchases.json` lists set and collector number) and track accuracy on every model or catalog update.
- **Built (2026-10-28, docs/scanner.md):** the hybrid, without CollectorVision. ManaVault's MPL-2.0 detector, embedding and search graphs (one pinned bundle, downloaded and checked by the server, served from `/scan-bundle/`) run in a web worker on `onnxruntime-web` WASM with our own glue. The card can be anywhere in view; the art names it (96% right on simulated free-hand captures, no confident wrong answers, about 160 ms per frame on a laptop). The printing comes from the printings sharing that illustration (`printings.illustration_id`, `GET /api/scan/printings`): the only one, or the collector line read by Tesseract, or the person picks from thumbnails. A scan never files a guessed printing. OCR alone remains the fallback for cards newer than the bundle, battles, and when the bundle isn't available.
- **Set lock, Skip, flashlight and zoom, scan photos (2026-11-06, docs/scanner.md):** pick the sets being scanned and the recognizer also searches just their artworks (the search graph's gallery read into JavaScript, scored identically). In-set matches win while they're about as good as the best anywhere, and that set's printing is filed with no corner to read. A card outside the sets asks "Is it from another set?". Skip saves nothing (for checking a value), and Wrong card offers alternatives or a name. Flashlight and zoom are on the camera (the camera's own zoom where offered, else digital). Opt-in "Save scan photos" keeps the labelled crop of each added or corrected card in the account (`scan_samples`, capped at 2,000, deleted with the account) to build a real eval and training set.

## 7. AI opponents (Play)

AI seats run on the server and go through the same legal-action path as humans.

1. **Day one:** phase's heuristic and search AI.
2. **Our project:** an MCTS (Monte Carlo tree search) seat that guesses the hidden cards and simulates many games ahead, with 4-player threat assessment and deck-aware plans. We tune it by running AI-vs-AI games in bulk with our real decks, which also finds engine bugs.
3. **Opt-in Claude seat:** using phase's `phase-llm` pattern, the model picks the index of a legal option and the engine checks it again.

## 8. Table mode (life counter)

- **State:** a pure reducer in `packages/core`: `apply(tableState, event)`. Events: life ±n, poison, commander damage (source commander → player), counters, monarch and initiative, turn pass, timer ticks.
- **One device:** works fully offline. The event log goes into the sync queue as an in-person game.
- **Without an account (Bryan, 2026-11-01: "local life counter only, and then with login to share"):** signed out, the Table page and the counter work as they are (`web/src/guest.ts`; since 2026-11-01 inside the usual app, see "Signed out, the usual app" under Public precon reference): no playgroups, decks, history or sharing, and nothing is uploaded (`LocalGame.guest`; finished ones wait in `yama.table.guestGames`; a discard never reaches Yama). Each account's game going lives in its own slot too (`yama.table.current.<account>`; an older shared one moves in only for its own account), so someone signing in after another never sees or discards the other's game, and games remember their account (`owner`) and upload only while it's signed in. The game going without an account lives in its own slot (`yama.table.guestCurrent`), never mixed with an account's: after signing in on that phone, the Table page asks whether to save the guest games to the account or throw them away, and nothing uploads without a yes; the one still going joins the account only into an empty slot (with another game going it waits, and the question stays). Commander search uses `GET /api/guest/cards/search`: no account, 60 a minute per client address, owns nothing, and off with `YAMA_GUEST_MODE=0`, after which typed names still count. Joining someone's shared table by its code needs no account on the Cloudflare relay; hosting one needs an account.
- **Shared table:** one phone hosts and shows a QR code; the others join a room over a WebSocket relay. Each player updates their own totals, and everyone sees the shared state. If the server drops, the host phone keeps going and syncs later.
- **The relay runs on Cloudflare (Bryan, 2026-11-01: keep the table independent of saget and his home internet):** `relay/` is a Worker at `relay.yama.ing` with one Durable Object per shared game (hibernating WebSockets, SQLite storage, Workers Free plan). It speaks the same messages as the server's relay (`server/src/table_rooms.rs`, still used when `VITE_RELAY_URL` is unset: local development and self-hosted copies). The host phone keeps a random secret per game (`yama.host.<id>`); the share key in the QR code is derived from it one way (`packages/core/src/relayKey.ts`, SHA-256, synchronous so plain-http LAN pages work). The Worker names a room by game id and share key and admits as host only the secret behind that key, so no state decides who may host: a guest can't take the host's place, nobody can claim a room early, and a wrong key or secret leads to an empty room. Join links say which relay (`#k=<key>&r=cf` is Cloudflare; no `r`, the server's), so phones that loaded the app before a deploy and phones after it still meet: a guest goes where the link says, and a game already shared through the server (an old random `yama.share.<id>` key) stays there. Guests need only the key, no Yama account, so a Cloudflare join link renders before sign-in. A room keeps the newest snapshot (one storage write each; the host sends only changed snapshots) for late joiners, and forgets everything three days after its last connection. The host always gets in; guests are capped at 24 and to a burst of 30 taps then 8 a second each, so someone with the link can't lock the host out or run down the free allowance. The host also leaves the key with the server (`PUT /api/table/:id/live`, memory only, creator only, kept three minutes and refreshed every minute while sharing) so the creator's own other devices can follow; that part needs saget, the table doesn't. Pages still load from saget, so a phone that has never opened Yama needs saget up to load the join page; moving the app's files to Cloudflare is the next step.
- **Relay guards (2026-11-01, Bryan: don't let anyone spam it or use up the free plan):** a zone rate limiting rule in front of the Worker (`relay/waf-rule.py`, 4 requests per 10 s per IP on the relay's paths, `/table/*/ws` and `/health`, since the Free plan's one rule can match only the path) blocks a flood before it counts against the Worker's daily requests (other paths on relay.yama.ing still reach the Worker and get a 404; a Worker route on just those paths would close that); inside, the Worker counts connections per client address (IPv6 by its /64, as the server counts) and role (30 a minute, Workers rate limiting; hosts and guests apart, since a table shares one Wi-Fi address) before any room is touched; each connection may send a burst of 60 messages, then 20 a second, of any kind, and each client address 500 (host) and 300 (guest) a minute across all its sockets and rooms, the host phone sending the game at most 5 times a second however fast guests tap, budgeted with the rule in front so one address at both limits stays under the day (about 92,000 of 100,000) (Workers rate limiting, the address kept with each socket), or the socket is closed (binary frames are closed at once), since every incoming message counts against the daily allowance; and `GUEST_JOIN=off` refuses every phone joining by code. Both close the socket with a reason (4429, 4403) that the joining phone shows instead of retrying blindly. The rule in front counts every phone at a table together (the Free plan's one rule sees only the IP and the path), so guests spread their reconnects with jitter, and a host blocked for a moment gets in on its next try. Hosting is offered only to signed-in accounts in the app; the relay itself can't tell. These are sized so one address at every limit stays under the day, handshakes and messages alike, but Cloudflare's rate limiting is approximate (counted per location, and it can let some over), and an address with many sockets in many rooms can briefly burst each socket's allowance, so they make a flood slow and costly rather than impossible. A strict per-address count would cost a Durable Object request per message, as much as what it guards; many addresses together could use up the day too, and then the free plan stops serving for the rest of the day rather than charging, with `GUEST_JOIN` and the relay URL as the switches. Paying for a bigger Cloudflare plan waits until it's needed (Bryan, 2026-11-01).
- **Setup:** players are searched from the account's own circle (you, its playgroups' members, names from its recent games), never from all of Yama's users. Player selection offers Playgroup (No playgroup, or one of your playgroups) and Who's playing: the same circle as buttons; each tap seats that person in the next open seat (adding seats up to six), a second tap removes their seat and lowers the count, keeping at least one editable seat. Remaining people keep their order and decks; removing someone closes the seat sheet, keeps editor identity with each surviving seat and routes pending lookups by that identity, so an answer follows its player and is dropped if that seat was removed. A playgroup's members carry their accounts; friends sit as guests by name. Explicitly choosing a playgroup reconciles a plain friend seat with its unique member name, keeping the deck and selection. Ambiguous names, duplicate seats and known conflicting identities stay guests; your own account is never inferred from a name. Rebuilding saved games does not attach accounts by name. Commanders are searched with art; partners and Backgrounds get a second field. A seat's deck search (Bryan, 7 Nov 2026: the player's own decks first, then anyone's and the precons) starts with that player's decks: their public profile decks and every deck they played at games this account can already see (`GET /api/games` and, for the seat's playgroup, `?playgroup=`, each game once; `web/src/table/playedDecks.ts`, the way Mythic Tools knows a friend's decks, most played first), since most friends have no Yama account. Then the decks everyone else played there, then yours (lent, on someone else's seat), then precons once two letters are typed. Filters at the top of the list narrow it to All, the player's, Played, Yours or Precons (which browses the newest without typing); typing a player's name finds the decks they played. A played deck that has the name of one of yours, or of their public decks, is listed as that. A name nothing matches can be used as the deck's name ("Use ..."), and its commander is then named in the commander fields, which keep that name. A played deck stores only names, so picking it looks up the cards' art and colors. The deck search lists each of your decks once; a deck with configurations (stock, after prints) then offers "Which list" (2026-11-01). A deck listing commanders that can't share the command zone (a precon's face commander and its alternates) offers "Which commander" instead of pairing the first two (`canPair`: plain partners, Friends forever, Doctor and companion, a Background, or the two named by Partner with). The game type (Commander, a 20-life game, other) is picked before starting and sets the starting life. New game groups settings, player selection and deck editing in that order, with one Start game action below the seats. Restored setups are labelled plainly; mobile table-layout controls stay in a disclosure until needed.
- **Panels (2026-10-31):** each player count has named layouts (`web/src/table/layouts.ts`): two a side, one each side, one at the end and so on, plus everyone facing the screen. The choice is per device and per player count, picked at setup with miniatures and changeable in the table menu. Layouts are written for a portrait phone; on a landscape screen the whole picture turns a quarter, so every panel still faces its player.
- **Joining is offered at setup:** "Phones: everyone's own" opens the join code full screen as the game starts. "Save and play again" sends the phones following a game the next game's link, so a rematch needs no new scan. On the Cloudflare relay guests join without an account (Bryan, 2026-11-01); on the server's relay they still sign in.
- **Turns are optional (Bryan, 2026-10-31: whose turn it is isn't that useful):** counting turns is a per-device setting, off by default since 2026-11-01 ("Count turns" under This phone in the table menu). With it off there's no Pass the turn button and the hub is a menu button. Who goes first is still asked as each game opens (New game, Save and play again): tap a player, Pick at random, or Skip, recorded as `set_first`. The table counts turns only once someone passes the turn. Until then there's no active-player ring, the hub is a menu button, and the finish sends no turn count or elimination turns. A turn count is sent only if counting began on the first turn (before the first pass, only the starting player's totals changed); counting begun mid-game would undercount the game's length. Deletes queued offline remember the account that asked and wait for it to sign in again.
- **During a game:** a player who reaches 0 life, 10 poison or 21 combat damage from one commander gets an "Is X out?" prompt (CR 704.5a, 704.5c, 704.6c); the table confirms, since some cards change it. Commander damage goes in either way (2026-11-01): deal it from the attacker's panel (swords; every other panel becomes its counter), or take it Lifetap's way (shield on the panel taking damage; every other panel becomes its commander's, or both partners', damage to that player). A `seat` event changes a seat's commander mid-game; the server keeps the newest commander for that seat. A `player` event (2026-11-01) changes who sits there: a new name, or tied to a playgroup member or your own account, from the player sheet on the phone running the game (Change player or deck, which reuses the setup's seat editor). The upload sends each seat's current player with the game's new events in one request; the server accepts different players for a seat only while the game is in progress and only when a stored or arriving `player` event for that seat explains it, otherwise a retry with different players is still refused (409). Players of a finished table game stay as they are.
- **Return to a shared game (2026-11-02):** a joined phone keeps an account-scoped return address (game id, relay and share key, seat separately), never a local counter copy. Table offers it ahead of any saved local game for 24 hours; reconnecting reads the relay's current snapshot. If active discovery finds the same game with a new key or relay, that current address replaces the saved one. Old local games show their start date and remain available to resume or discard explicitly. Host sharing is remembered for that account's current game and resumes after a reload when browser locks are supported. A per-game browser lock prevents a second tab taking over: it follows the existing host, and its local copy cannot dispatch or upload. Storage notifications keep that copy current without writing it back. Older embedded browsers require explicitly starting sharing again. Finishing or discarding publishes an ended snapshot before closing; rematches retain the next game's address for sleeping phones. Every player, including the host, has a direct My seat / Whole table switch and a seat picker. Whole table uses the same counter component, layout, art and turn-count setting, with joined-phone taps sent through the host; finishing, discarding, undo and hosting stay host-only. Disconnected phones say to wait before changing totals.
- **Playgroup live games (2026-11-02):** starting an in-person game with a playgroup starts sharing and says so at setup. `GET /api/table/active` offers current shared games to their creator and current members/owner of that playgroup, with group/host name, start time and a join capability. It includes only in-progress in-person games whose host account is enabled and whose live room or unexpired relay registration exists. It exposes no saved log, notes, deck lists or account details; unrelated and former members see nothing. The Table page refreshes this list every 15 seconds while visible and on returning to the app. Games shared only by QR without a playgroup remain discoverable only to their creator; anyone holding the QR capability can still follow as before.
- **Other devices:** guests switch between their own seat and the whole table and may change anyone's totals; only the host ends the game. The game's creator can follow their own shared game from another device (the server hands them the share key, or on its own relay lets them in without one), or carry an unfinished game on from the server's log (`GET /api/games/:id` says `can_continue`). Only one device keeps a game at a time: an event the server already has under the same number with different contents is refused (409), never silently dropped. A `seat` event that changes the commander drops the seat's deck version (another commander is another deck) and records the commander it replaced for the history. The host picks whether full-table panels face each player or all face the screen (laptops default to the screen). Joined phones use that arrangement, turned for their own screen orientation; every player can switch to My seat.
- **Finding old games (2026-11-02):** Recent games links to personal Game history (`/table/games`), with Unicode-aware player/commander search, newest/oldest order and All games / Unfinished / Unnamed filters. `GET /api/games/history` applies owner/participant scope and filters before bounded 50-game pages, so it reaches beyond the recent list's 200-game cap. With `playgroup` (2026-11-11, for the MCP's `list_games`) it lists that playgroup's games, and its owner and members also get the ones they weren't in, as `GET /api/games?playgroup=` gives them; anyone else still gets only their own. Unfinished includes abandoned games; unnamed means an unnamed human or an exact numbered Player, Guest or Dude label (AI seats excluded), not a verdict that a game is broken. Review, continue and creator-only deletion stay on the existing game page; returning after deletion preserves the history filter. Player suggestions exclude these numbered temporary labels, using current seat names so a corrected Kelly stays Kelly. No games or memberships are automatically removed.
- **Deleting a game (2026-10-31):** whoever recorded an in-person game can delete it from its page (`DELETE /api/games/:id`, creator only; seats and events cascade; `GET /api/games/:id` says `can_delete`). Discarding a game in progress deletes any copy the server already has. Deletes made offline wait in a queue on the device and go with the next sync; lists leave those games out meanwhile. The server remembers deleted ids per account (`deleted_games`: id, the deleting account, time; removed with the account) and answers 410 to a re-upload, so a device that still has the game drops it instead of bringing it back. A tombstone only refuses uploads from the account that deleted it, since a game's id is in its join link. Deleting an id the server never had records it too (a game discarded before it was uploaded, still open in another tab); someone else's existing game stays not found and isn't recorded.
- **Other game types and matches (17 November 2026; Bryan: "a lot of the game... only focuses on commander... I was playing limited. I didn't have a good way to track that. I didn't have a good way to do best two of three either"):** game types are Commander (40), Constructed (20), Limited (20) and Other (20); `games.format` stays free text (`commander`, `standard`, `limited`, `other`). Outside Commander a seat names no commander or deck: it may pick its deck's colors by hand, which fill its panel and name it (Azorius) in place of commander art, and the commander tools (damage, tax, the commander-damage way to win) don't show. Two players can play a match, best of 3 or 5 (Limited defaults to best of 3 and two players). A match is not a new kind of record: each game is still a game, counted one by one in every stat, and the match only ties them together. Its place rides in the game's setup (`TableSetup.match`: match id, game number, length, wins so far by seat, draws, and who chooses play or draw), so a game in a match works offline and phones following it see the score; `packages/core/src/table.ts` (`matchAfter`, `nextMatchGame`) decides the next game and the winner, carrying wins to the right seats after a swap of places. The server stores the match id, game number and length, and the score before the game as the table had it, by that game's seats (`games.match_id`, `match_game`, `match_best_of`, `match_wins`, `match_draws`, migration 0100): seats are renumbered between games and players can be renamed mid-match, so a score rebuilt from winners' names would drift. A game's page shows where the match stood after it and lists the match's games (`match_games` on `GET /api/games/:id`: games with that id recorded by the same account, each one the viewer could open). A seat's picked deck colors are kept too (`game_seats.colors`), so a game carried on from its page keeps them. The loser of a game chooses to play or draw in the next (the chooser after a draw is the one who chose before). Match records in playgroup stats, logging a whole match after the fact, and online play outside Commander are not built.
- **Ending a game:** the table menu leads with Finish the game, which asks who won (each player's art as a big tile, or It was a draw) and then the optional questions; a player's sheet has "X won" too. Leave the table keeps the game going on the device; Discard game deletes it. The app can be installed (Install Yama on the Table page and in the menu where the browser offers it; on an iPhone or iPad, Share then Add to Home Screen) and the menu has Full screen where the browser supports it.
- **Saving a table game (2026-11-03):** each finished result gets its own durable local save before clearing the active counter, including while an earlier upload is still running. Bulk queues are rebuilt from these records after a restart or another window's overlapping write; a small account-scoped ended marker prevents a stale counter returning after upload acknowledgment. The create/resave response also returns game status, so a restored local counter is retired when the server already has its finished result. An active-counter conflict with no unconfirmed local events can check the recorder-only detail before retiring it; edits made during that request stay on the phone. Ended markers also fence stale legacy guest queues after explicit discard/adoption, and auxiliary queue-write failures cannot stall uploads of durable records. Finished table histories admit exact event retries but reject newly appended events; explicit logged-game edits remain separate. Successful upload or explicit discard removes the detailed local save; a permanent refusal keeps it with separate rejection metadata, so a late error cannot recreate an explicitly discarded immutable result. Guest results still require explicit account adoption. Successful partial adoptions are reconciled and uploaded even if a later adoption hits quota; an active guest slot is removed only after its account copy is durable. Current commanders, final events and the result upload in one `POST /api/games` transaction. Before writing bulk local state, each window also checks the full stored game and queue snapshots it observed, rather than only the game ID, to fence delayed writes before storage notifications arrive. Existing table games accept changed deck/commander snapshots only when the latest stored-or-arriving `seat` event explains the requested matchup; stale snapshots receive 409. Checked player reassignment may still detach the previous account's private deck version. Logged games without table events retain the explicit edit workflow.
- **Ending a game** records the winner, the decks (from the user's deck list), turn count and length, and optionally who went first, how it was won and each player's fun rating. In-person games use the same `games` table as online ones (`mode = in_person`), so stats cover both. Results can be exported to `commander-decks/data/games.json`.

## 9. Data model (first cut)

```
-- identity
users(id, google_sub, email, display_name, invited_by, created_at, disabled_at)
playgroups(id, name, owner_id) ; playgroup_members(playgroup_id, user_id NULL, guest_name NULL)

-- cards and prices
cards(oracle_id, name, type_line, color_identity, legalities jsonb, oracle jsonb, updated_at)
printings(scryfall_id, oracle_id, set_code, collector_number, lang, finishes, image_uris jsonb)
price_point(printing, series, day, cents)   -- price history, a row only when a value changes; NULL = no price (2026-11-02)
price_latest(scryfall_id, date, usd, usd_foil, usd_etched, eur, eur_foil, eur_etched, tix)  -- as of the newest file
price_series(id, feed, provider, kind, finish, currency, label)  -- 1-7 Scryfall; 20-28 Card Kingdom retail/buylist and Mana Pool via MTGJSON (2026-11-03)
-- price_snapshots and price_dates (the old daily tables) were retired in migration 0116 (2026-12-09)
card_rank_history(oracle_id, observed_on, edhrec_rank)  -- new cards' EDHREC rank, a row when it changes (2026-12-06)
card_ratings(oracle_id, status, rating, tier, edhrec_rank, read_rank, play_share, …, why, mark, method, computed_at, estimate, looks_like, ck_offer_usd, ck_offer_date, theme, theme_rating)  -- derived, rebuilt after each import (2026-12-08)
card_tags(slug, oracle_id)  -- Scryfall's role tags, replaced daily, for the rating's look-alike estimate (2026-12-08)
card_tag_parents(slug, parent)  -- the broader tags above each, replaced with them (2026-12-28)

-- collection
containers(id, owner_id, kind[binder|deck|list|box], name, parent_id → containers)   -- sections since 2026-11-16
collection_items(id, owner_id, scryfall_id, qty, condition, finish, lang, altered, signed, misprint,
                 proxy, container_id, purchase_price, purchase_currency, acquired_at, source jsonb)
collection_ops(op_id PK, owner_id, device_id, payload jsonb, applied_at)          -- sync dedupe
mythic_imports(owner_id, file_hash, imported_at, report)   -- Mythic Tools files already imported (0021)

-- decks
decks(id, owner_id, name, folder, commander_oracle_ids, current_version_id, container_id NULL,
      bracket NULL)                                      -- declared by the owner, 1-5
deck_versions(id, deck_id, cards jsonb, created_at, engine_coverage jsonb)
deck_prints(deck_id, oracle_id, set_code, collector_number, finish, proxy)   -- what an import named (0013, proxy 0021)
deck_version_checks(version_id, source, requested_at, checked_at, bracket_tag, game_changers jsonb,
      mld jsonb, extra_turns jsonb, combos jsonb, unrecognized jsonb, attempts, error)  -- outside estimates
precon_checks(list_hash, source, precon_id, checked_at, result jsonb, attempts, last_attempt_at, error)
      -- the same estimate for a public stock precon list, by the list asked about (0077); never mixed with a person's

-- release calendar
calendar_sets(code, name, set_type, released_at, card_count, printed_size NULL, parent_set_code, checked_at)
calendar_watches(user_id, set_code, created_at)
calendar_precons(file_name, set_code, name, variant_of NULL, release_date, source_url, first_seen_at, commanders jsonb,
      list_text, list_cards, list_fetched_at, list_error, list_tried_at)   -- MTGJSON Commander decks

-- games (online and in-person)
games(id, mode[online|in_person], playgroup_id, status, format, engine_version NULL, seed NULL,
      started_at, ended_at, turns, winner_seat, first_seat NULL, win_condition NULL)
game_seats(game_id, seat, user_id NULL, member_id NULL, guest_name NULL, ai_kind NULL,
           deck_version_id NULL, final_life, eliminated_turn, eliminated_by_seat, fun NULL)  -- fun 1-5
game_events(game_id, seq, actor_seat, kind, payload jsonb, created_at)  -- engine actions or table events
game_snapshots(game_id, seq, state bytea)
play_prefs(user_id, stops jsonb NULL, full_control, updated_at)   -- online play stops, per account (0022)
```

A seat's `deck_version_id` is kept only if it's a version of the seated account's own decks or, on a guest seat (no account), of the decks of the person logging the game (a deck they lent). Anything else, another person's list or a version that doesn't exist, is dropped rather than refused, so an offline phone's game still uploads, and no game points at someone else's version (2026-10-19; it was a 404 on 2026-10-18).

**Deck planner** (migration `0006_planner.sql`, `server/src/plan/`; design in `docs/planner-design.md`, file format in `docs/plan-format.md`). Every user gets the same tables on their own rows:

```
plan_meta(owner_id, revision, head_import_id, head_hash, ...)    -- head; revision is part of the bundle cache key
plan_imports(id, owner_id, content_hash, meta, via, report, document_gz)   -- the newest 10 keep their upload
plan_settings, plan_stores, plan_decks(key, source import|yama, status, commander, bracket, groups, notes)
plan_states(plan_deck_id, state, content_hash, cards, log, current)        -- lists, kept once per distinct list
plan_orders, plan_order_items, plan_swaps(ext_key, stage, role, src, got, ...), plan_key_aliases, plan_quotes
plan_inputs(seq global, op_id, kind, for_export, status), plan_reviews, plan_marks   -- taps as ops (slice 4)
api_tokens(owner_id, token_hash, scopes, expires_at, revoked_at)                  -- script keys (slice 4)
```

- An import is idempotent against the head only. The key is the SHA-256 of the exact bytes of the file's `plan` value. The same hash writes nothing; any other hash applies, even an older file.
- Rows keep their ids across imports by key. A row missing from a newer file is retired (decks are archived) and restored if it comes back. Answers and ticks are keyed by text and follow renamed keys through aliases.
- Planner rows store card names, never oracle ids. Names are resolved when the bundle is built, so a card Scryfall adds later resolves without a new import. A list's identity is its `[board, name, qty]` set.
- `GET /api/plan/bundle?rev=` returns everything the plan pages need. `rev` combines the plan revision with the finish time of the latest card or price import, so a daily price import makes phones fetch again, plus a tag for the owner, so one person's cached bundle never counts as current for another. The planner never writes `price_snapshots`. Its market price is the cheapest non-foil price among printings priced within three days of the card's newest price, given with its date and source. Only real, tournament-legal paper printings count: gold-bordered World Championship Decks and Pro Tour Collector Set cards, Collectors' Edition, 30th Anniversary Edition and oversized cards are left out by a fixed set list, because the printings table has no border, oversized or set-type column.
- Every query binds the caller's id. Cascading links use composite `(id, owner_id)` foreign keys, so the database refuses cross-owner links. `SET NULL` links are owner-checked in code.
- The pages (slice 3, read-only) live under the Decks tab: a Decks | Plans | Lab control (`web/src/components/DeckTabs.tsx`; a section is one line), `/decks/plan` and `/decks/plan/d/:key`. Every derived view (copy text, diffs, change groups and statuses, bracket builds, the proposed build, "where it came from" sentences) is pure TypeScript in `packages/core/src/plan`, imported as `@yama/core/plan`. The bundle is cached in IndexedDB as `plan:<user id>`, so the pages open offline; signing out deletes it first, because it holds prices paid. Plan files are uploaded byte for byte.
- The Changes tab (2026-10-25) searches both sides of swaps, notes and attached stand-ins, ignoring case and accents. It sorts within the existing plan groups by plan order, incoming card (either direction), outgoing card or tier (natural order, missing values last). The installation filter uses the same planner records and local tick overlay as the checkboxes; skipped swaps are excluded from "Still to put in". Search and sorting use the cached bundle and work offline; they never change the saved plan. Swap rows show the addition rationale and the recorded cut rationale directly, outside More; a missing cut rationale is explicitly marked as not recorded.
- Taps on the plan pages are ops with client-made ids (`POST /api/plan/inputs`): review answers, installed ticks, "bought it" marks and ideas. The web outbox keeps them in localStorage per user until the server has them, so answers survive no signal; a retried op is answered `duplicate`. Each op runs in its own savepoint, so a bad one is stored as rejected and never blocks the rest. Answers and marks are full records, last writer wins: the later UTC `at` (whole seconds, clamped to five minutes after arrival), then Yama over an import, then the larger op id, so the result doesn't depend on arrival order. A clear is a tombstone. "Bought it" is a claim and never becomes an order by itself.
- Ops on an imported deck (or a key that matches nothing) are for the export side. Its scripts (commander-decks' `publish.py` and `pull.py`) use a script key: `yama_pat_` plus 64 hex digits, stored hashed in `api_tokens` with the scope `plan:sync`, accepted only by the `SyncUser` extractor on `/api/plan/import`, `/api/plan/head`, `/api/plan/inbox` and `/api/plan/inbox/ack`. `CurrentUser` never accepts one (it looks tokens up in `sessions`), so a key gets 401 everywhere else, including WebSockets; keys are never admin and can't make keys. People make and revoke keys in Plans, Settings; revoking someone's invite revokes theirs. The inbox cursor (`plan_meta.pulled_through`) lives in Yama, so the repo keeps none, and `seq` is a global AUTOINCREMENT.
- Buy, Prints and Spares (slice 5) are views computed on the device from the bundle (`packages/core/src/plan/{buy,prints,spares,rules,overview}.ts`), so they work in a store with no signal. The buy list takes proposals to buy that weren't answered no and planned buys with no order, and puts each in the store with the cheapest listing that can go in a cart, from each store's newest stock check (a newer "sold out" beats an older "in stock"). Totals add only known prices and count the rest as "without a listed price", never as $0. Price flags come from the owner's dated rule sets: a price is judged by the set in force on its check date (a purchase, on its order date), against Yama's price for the listing's own printing, else the cheapest non-foil copy, else the plan's recorded benchmark, and every flag names the price it used and its date. A market price more than three days older than Yama's newest price is shown as "last priced", and the Buy page says when Yama's prices stopped updating. Spares are read from the stored lists the way commander-decks' `library.py` builds them (stock with the owner's own changes, minus now; now minus after), so a card counts as out only when its list says so; a stand-in's recorded later cut is shown as a suggestion, not applied. Installed ticks and "bought it" marks are ops (above); a marked card leaves the buy list's totals and carts but isn't an order until the plan records one.
- Two routes change no plan content, so they work on imported plans too: `PATCH /api/plan/decks/{key}` links the owner's Yama deck (a plan's order stays with its export, 409), and `POST /api/plan/decks/{key}/yama-deck` makes a Yama deck in the folder "Plans" from a stored list. It refuses lists with cards Yama doesn't know (400 with the names), and its version note names the list's content hash, so asking twice returns the same deck.

**Bracket swap cards (2026-10-29):** `/decks/plan/swap-cards` prints a 2.5 by 3.5 inch card per plan deck for its deck box, nine to a US-letter page with dashed cut lines (`?deck=<key>` prints one deck's card). Each card has the deck and commander, "In the box: Bracket N" (the plan's optional `bracket.box`, else `bracket.target`), an Out → In table for each step down from the full build (empty bags are skipped), the optional `bracket.extras` as "Bracket 4 extras (not in any build)", and "GC" on Game Changers from the plan's list plus the deck's own per-bracket lists. The content matches commander-decks' `swapcards.py`; the logic is `packages/core/src/plan/swapcards.ts`. Every size inside a card is in em with 1em = 0.1 inch on paper, so the screen shows the same layout scaled to the phone's width. On paper everything that neither is nor holds the cards is `display: none`, so the app's layout can't add blank pages; the page uses `@page swap-cards` with 0.25 inch margins, plus an unnamed `@page` added while the page is open, because the swap sheet's wider margins would push the third row over. Links: "Print all swap cards" under Your plans, and "Print swap card" on a deck's Brackets tab and Bracket bags panel.

**Plans from notes (2026-11-04).** Bryan: "I would expect plans to be part of the MCP", and notes and plans "are hard to use today". Until now only a plan file (commander-decks' export) could make a plan, so nobody else could use Buy, Trip, prints, marks or the MCP plan tools. Now a person sees one thing, a plan: a saved note holds its content (builds, swaps and reasons, acquisition evidence), and tracking one of a deck's builds makes it that deck's plan. Storage stays the planner's (option b, agreed with the pages thread): `server/src/plan/notes.rs` makes a Yama-made plan deck (`source = 'yama'`, migration 0067 `note_id`, `note_deck_key`, `note_build_id`; one per note deck) and derives its swaps (`n|<note>|<deck>|<build>|<swap id>`, planned), the note's dated store offers as quotes (origin `yama`) and its stock, now and after lists from the build. A swap's source is the note's evidence: owned, kept, transferred, an arrived print or a basic is `owned` (`got: {how: "owned", detail}`, the detail shown on owner pages only); a buy is `buy`; a print is `print`; projected sealed stock or no evidence is `buy` with a note saying so. Stock undoes every swap, now applies the owned ones, after is the build's list. `POST /api/plan/from-note {note_id, deck_key, build_id, deck_id?, op_id?}` tracks or switches (idempotent by `op_id` in `applied_ops`; a switch retires the earlier build's swaps, keeping their marks for a switch back); `DELETE /api/plan/from-note/{key}` stops (archives). The linked Yama deck defaults to the only live main deck with the note deck's name. Saving the note re-derives its tracked plans in the same transaction; a deck or build the note drops stops being tracked. An import that uses a tracked note's key moves the note plan to `<key>-note` rather than refusing. The bundle (shape 8) gives each such deck `note: {id, deck, build}`. MCP: `overview` lists note decks with their builds and tracked build beside the plans (the newest few by default, all of them in its `notes` section since 2026-11-11), `plan_deck` answers for an untracked note deck, and `track_build` stages tracking, switching or stopping (change kind `track_build`). Research review answers stay feedback on the note; a tracked swap's state is the planner's.

**Swap sheets and card checks (2026-10-25):** `/decks/plan/prints/swap` keeps the incoming-print sorting sheet and adds takeout sheets A to Z, either grouped by deck or across all decks, with a deck checklist for any subset, Select all and Clear controls, and printing of the selected view. Repeated `deck` URL parameters preserve a selection and existing single-deck links; `deckScope=selected` distinguishes an empty selection from the default of all decks. The checklist filters the sorting checklist, copy counts, swap/takeout tables, typed checks and scanner together; cross-deck destinations remain visible even when the destination deck is excluded. Selecting no decks disables Print. Print options select instructions, the sorting checklist and deck swap tables independently in the full sheet, plus card pictures and add/cut reasons in every view. When reasons are selected, the add rationale is under the incoming card and the cut rationale under the outgoing card, in both full and takeout tables; rows align at the top and the two card columns share the available width. Options are kept in the URL and the page previews the selected content; omitting pictures removes image requests from print preparation. An empty section selection disables Print, and deck-only sheets start without a blank first page. Every row is a physical copy from the same now-to-after difference (`packages/core/src/plan/swapsheet.ts`), including the actual stand-in or basic holding a slot, cross-deck moves, destinations and installed marks with aliases followed. Each plan deck links directly to its own takeout sheet and scanner. Scanning either the incoming or outgoing card shows all matching changes in the selected deck (or all decks), the recorded add and cut reasons, the cut card's destination and installed status. Matching uses card identity and either face, never the printing; an original cut replaced by a stand-in is not treated as the card currently coming out. The scanner is lazy-loaded; it recognises the card by its art (or, as a fallback, reads its text against the saved card catalog plus plan names), without server printing or price lookups. A photo and typed-name check are fallbacks. These checks cover only the now-to-after-prints sheet, change no plan or collection data, and do not mark a swap installed. Camera access needs HTTPS or localhost; offline recognition needs the recognition bundle (or the OCR assets) cached on the device.

**Swap PDF pictures (2026-10-25):** sheet thumbnails load eagerly, including rows never scrolled into view, with the full-card URL as a fallback when a bundle has no thumbnail URL. The Print button waits for the selected sheet's images to load and decode and for fonts to be ready. A failed or timed-out picture is named on screen and stops that print attempt; trying Print again retries failed requests. Images still come directly from Scryfall at runtime.

Linking a deck to a container is what powers owned/needed: each deck list is checked against the collection, so you see what's in the binder, what's in another deck, and what still has to be bought or printed. That's the job the `commander-decks` scripts do today (`docs/spares.md`, scan checks). Yama could take it over later.

## 10. Milestones

0. **Now, no code:** keep using Mythic Tools and play on phase-rs.dev or XMage. Note what annoys us.
1. **Foundation:** monorepo; Rust server; Google login with allowlist; Scryfall card import; card search and lookup on web.
2. **Companion v1 (quick wins on mobile):** the installable web app (Capacitor optional), the offline life counter (single device), playgroups, guest players, game logging and stats.
3. **Collection:** Mythic Tools CSV import and export, containers, bulk edit, daily prices with history, decks with owned/needed. Import `commander-decks` deck lists.
4. **Play v1:** solo game vs AI in the browser, then 4-player online with friends: lobby, invites, reconnect, timers.
5. **Scanner:** web-view spike, then native fallback if needed; eval set from our purchases.
6. **Shared table mode and replays:** multi-phone life counter; replay viewer; stats across online and in-person games.
7. **Depth:** our own MCTS AI; Claude seat; card fixes upstream; deck playtesting from the deck page.

Companion comes before Play because it's smaller and we'd use it every game night. The foundation (auth, cards, decks) serves both.

### Progress (2026-10-18)

| Milestone | State |
|---|---|
| 1 Foundation | Done |
| 2 Companion v1 | Done on the web and as an installable web app. A native Android app (APK or Google Play) is optional; iOS is shelved |
| 3 Collection | Done, except bulk edit and a price-history view (the history is stored) |
| 4 Play v1 | Working: lobby, friends by code, AI seats, reconnect, restart recovery. No turn timers yet |
| 5 Scanner | Art recognition plus collector-line OCR built 2026-10-28; live phone check pending (docs/scanner.md) |
| 6 Shared table and replays | Shared table done. Final boards are rebuilt from replays; a step-through viewer isn't built |
| 7 Depth | Sample hands done; the rest not started |

### How online play ended up working

- **Engine:** upstream Phase v0.143.0 (main `79f04113`, synchronized 14 Dec 2026 and in Yama since 28 Dec; v0.141.0 from 6 Dec, v0.122.0 from 11 Nov) with Yama's custom commits rebased on top, in the public `bryanroscoe/yama-phase` repository (`../yama-phase` locally), wrapped by `play/` (`Engine`, `Match`). `deploy/phase-rev` and `deploy/engine-data.json` record the exact fork commit and card export. The fork carries the stable build, AI, stall, layer dependency, card and recovery fixes once kept as `patches/phase` (retired); the earlier v0.113.0-based fork is tagged `archive/pre-sync-20261028`, and the stacks it replaced since are `archive/pre-sync-20261030` (`ebb64e3`, 29 Oct) and `archive/pre-sync-20261030-2` (`b7520eb`), `archive/pre-sync-20261111`, `archive/pre-sync-20261205` (`8e319097`, the 16 Nov pin) and `archive/pre-sync-20261214` (`d419c7d0`, holding every pin from 6 to 10 Dec). Deploys fetch `deploy/phase-repo` and build the exact published commit in `deploy/phase-rev`; production changes move the card export and replay version with that pin. A preserving optimization or test-only checkpoint may retain the preceding runtime version when the relevant inputs and replay behavior are unchanged. Simulation results carry their engine, card-data and runner identities, so different builds are not silently pooled. `soak` checks replay determinism. Historical measurements and remaining gaps are in [the recovery report](docs/engine-recovery-2026-10-25.md).
- **Board:** until 2026-10-29 we didn't fork phase's 1,400-file client (now superseded: see "phase's own board" below). Since 2026-10-19 it follows the Night table artboards (design/screens/PlayBoard and PlayBoardPhone): opponents in turn order on their commander art, a turn strip with the stop ladder, square art tiles (a tapped tile turns its art, never its name), the hand fan and a right rail with the stack and one big button whose label says what it will do. Each decision is the engine's own option list (`AiDecisionContract`), the same list the AI chooses from, shown as plain-language buttons. Tapping a card filters the list to options for that card. The server sends each card's full-size image and rules text with every view, so any card can be read at full size (hover preview on desktop, a card sheet on phones). Every option is legal by construction, every engine decision type works from day one, and the UI can grow special cases (drag to attack, mana payment) later.
- **Smart stops:** the server passes for a person unless:
  - it's their main phase,
  - someone else's spell or ability is on top of the stack and they could answer it (land abilities alone don't count),
  - or they could cast a spell at an opponent's end step.

  Their own spell or ability on top resolves without asking them (PP-07, Bryan's decision of 2026-10-23); the others still get to respond. A full-control switch turns this off. The board's stop ladder (2026-10-19) lets a person choose their own stops by step, on their turns and on opponents' turns. Their own stops replace the main-phase and end-step rules; the stack rule, full control and every non-priority decision work as before. The server also passes for people before it sends the board after a move, so the board doesn't flash a stop that is passed a moment later.
- **Turn controls (2026-10-23, the review's build plan section 6; `play/src/turns.rs`, `web/src/play/turns.ts` and `TurnControls.tsx`):**
  - **One pass layer, Yama's.** phase's own `SetAutoPass` sessions aren't used. Yama needs its Commander smart stops anyway (phase's recommendation holds at nearly every window where a spell could be cast), phase's sessions stop only at phase stops, "pass the rest of this turn" has no engine session, and an engine turn session also declares no attackers for you. Every pass Yama makes is an ordinary logged `PassPriority`, so nothing new is needed to replay. What phase's own stack sessions read stays in the engine, as logged preference actions: full control and "Hold priority" set `SetPriorityPassingMode`, so a session another seat's pass started never passes a held window, and trigger yields are phase's `SetPriorityYield`, which the pass rules read.
  - **Stops and full control are saved per account** (`play_prefs`, the `prefs` message) and apply to a game when it starts or resumes and whenever the person connects; the board shows what the game holds (`View::turns`). Settings an older board kept on the device go to the account once, if it has none.
  - **Ways to pass (GPriority):** pass once (Space); pass until something happens (Enter: someone else's spell or your stops end it, and it lasts this turn); pass the rest of this turn (Shift+Enter on someone else's turn: only your stops end it); End turn (Shift+Enter on your own turn: past your own stops, someone else's spell still stops you); pass to my turn (P); full control (F). A mode in force shows as a chip with Stop and outranks full control. The main button's partner follows GButtons: End turn in your first main phase, Pass to my turn on someone else's turn, More ways to pass with something on the stack, and Hold priority while you wait with your own spell on the stack (you're then asked whenever priority comes back while the stack isn't empty, until you pass with your own spell on top).
  - **Resolve all** sends phase's `BeginResolveAll` in its table-wide form: each other seat is asked in turn (`ResolveAllConsent`, answered Agree or Keep priority; AI seats agree at once), and everyone's view carries who asked and who has agreed (`View::resolve_all`). Anything new on the stack ends it.
  - **Game settings (GSettings):** trigger yields (added from the card reader of a trigger on the stack), the answers the engine remembers with Turn off (`SetMayTriggerAutoChoice`, `SetReplacementAutoChoice`), hand order (`ReorderHand`) and conceding behind a red warning. These preference actions go through `act` with no revision, at any time. Each "may" the engine answers from memory at resolution adds a log line only that seat sees, with Turn off. A remembered "no" usually keeps the trigger off the stack, and phase reports nothing then, so those uses aren't logged. A concession shows on every seat (`PlayerView::conceded`, a log line) and is read back from the replay log.
- **Attacks and blocks (2026-10-19):** the engine's option list holds only a sample of declarations (no attack, each single attacker, everyone at one defender), so the board builds the declaration itself. A declaring seat's decision carries the engine's own lists (`valid_attacker_ids` with the targets each attacker may attack, `valid_blocker_ids` with the attackers each may block), and the board sends `attack` or `block` with the chosen pairs. The server applies it to a copy of the game through the engine's normal action path, which validates it (menace and the like) and refuses an illegal one with the reason in card names, read from that seat's view. Accepted declarations go into the replay log like any other action.
- **Shared game deck picker (2026-11-09):** Table's searchable art-and-color deck browser is the shared `components/DeckPicker` used by Table, starting and joining online games, and watching AIs. Desktop uses its combobox; touch opens the same full-screen searchable list without summoning the keyboard first. Saved-deck selection groups configurations under the parent and keeps the exact selected list ID. Online Play offers only saved decks; the watch precon picker offers its supplied catalog. These constrained sources neither offer free-text/historical/public decks nor fetch Table history or precons. Table retains its player/history/profile/precon sources, named decks and commander choices. The generic picker primitives and styles live with the shared component.
- **Gameplay readability and combat cues (2026-11-09):** Yama's board starts with its details rail collapsed. Stack, recent events and advanced options remain available through Details; active choices still open automatically. Larger tiles use wrapping full card names, with room for readable keyword labels. Desktop strips and dialogs confirm inside the prompt, and settings closes or confirms concession inside its own dialog. Source art is a disclosure; image hover also works inside dialogs and on flipped card faces. A presentation-only queue shows new attack, block and damage events in order, with an explicit warning for attacks at you and source/recipient/actual damage text. It does not delay server state or alter legal actions, skips attachment history and hidden-tab catch-up, and uses static cues for reduced motion. Phase remains the interactive rules engine; AI difficulty is chosen per computer before starting and identified on the board. Interactive engine switching remains unimplemented.
- **Full answers through `act` (2026-10-23, the review's build plan section 2):** where the option list is only a sample (scry, search, dig, discards, the mulligan bottom, trigger order, modes, X, targets, may prompts, unless-costs, named choices, replacement order, combat damage and divided damage), the seat's decision carries `pending`: the decision in the shape the design's generic widgets read (`kind` yesno, pick, order, split, number or text; the source card; the engine's question; the options with ids; min, max, `upTo` and the engine's default answer; camelCase on the wire), built from that seat's filtered view so it names only cards that seat may see. The server adds the cards' images, art, artists and Oracle text, and only to that seat. The board answers with `act`, a whitelist of engine actions (`yama_play::act::Act`; nothing else parses, so a debug action can't be sent). The server checks the answer against `pending`, applies it to a copy of the game through the engine's action path, and records it in the replay log; a refused answer comes back as a plain sentence and leaves the game as it was. Every decision `pending` doesn't describe keeps the option buttons. The soak sends every AI answer of these kinds through the same path.
- **The decision widgets (2026-10-23, the review's build plan sections 3, 7 and 8):** `pending` is answered with the design's generic widgets (`web/src/play/Decide.tsx`, logic and wording in `answer.ts`; design/README.md, "Generic decision widgets"), in place of the plain chooser. A "may" is a strip over the live board, with "Remember for this card" only where the engine itself can remember the answer (`remember: "engine"`; `act` takes `decide_optional_effect_and_remember` and `choose_replacement_and_remember`); since 2026-10-23 it remembers for every copy of the card where the engine allows (`rememberSameCard`), else for this one. On a laptop, picks of cards in your hand or on the battlefield happen on the board (amber ring, then a white ring and number), a split sits on its targets as steppers when each has a tile or pane of its own (rows otherwise), and the rest open a dialog over the table: zone picks with the "N of M cards qualify" line and the other cards named, scry piles, card and trigger order (drag or arrows), numbers with a keypad (a list of consecutive numbers counts as one) or X with Max and the engine's cost, card names from Yama's card list with cards in play first, modes in the card's Oracle words, replacement order, soulbond (`choose_pair`). On a phone the dock grows into a sheet for each of them, with GScryPhone's rows so any number of cards fits. The main button in the rail or dock is the only confirm; Esc puts the draft back; right-click or a long press reads a card.
- **Decisions that survive other seats' moves (2026-10-23, PP-06):** a decision's `revision` is the revision it was issued at, kept while other seats act and that seat's options don't change (two people sorting their opening hands at once). An answer sent at that revision is still taken; one sent for a decision that changed is refused as stale. The board keeps a selection or a plan in progress until its decision changes.
- **The stack and targets (2026-10-24, the review's build plan section 4; GRespond, GTarget, GTargetsMore):**
  - **Stack items** carry what they target, an ability's own words, the modes chosen and whether they're still being cast, from phase's derived views (`derive_filtered_views`) and the declared targets of the spell or ability. They're read from each seat's own board: a target in a hidden zone (a library, someone else's hand) is only "a card", with no id. A spell's words are its Oracle text, which the board already has.
  - **On the board:** each item is outlined in its controller's seat colour with target chips; the cards and players it targets get a ring and a "Targeted by Sam" line in that colour, and an arrow runs from the stack row to each of them (yours blue). A targeted card stands apart from its pile.
  - **Choosing targets** is a pick on the board through `pending` and `act`: amber rings on what may be picked (cards, players, spells on the stack), a white ring and number once picked, the banner with its count, and an arrow from the spell. Nothing goes until the main button ("Next target", then "Cast it"), one target slot at a time, since the engine works out each slot's legal targets after the one before; Esc takes a pick back, then cancels the spell (`CancelCast`). Piles of tokens open up while you choose. Phones pick on the board too, with the banner on top and "N targets" on the opponent tabs. Every choice is also listed in the rail.
  - **More targets (GTargetsMore):** any number of targets (`MultiTargetSelection`), a copy's new targets one at a time (`CopyRetarget`; picking the target it has keeps it, and "Keep all targets" keeps the rest), and a new target for a spell with one target (`RetargetChoice`, answered with `retarget_spell`). Changing several targets at once, or a change the engine forces, keeps the buttons. Divided damage (`DistributeAmong`) keeps its steppers on the targets, now with arrows to them.
- **Combat (2026-10-24, the review's build plan section 5; GAttack, GBlock, GCombatView, GCombatMore):**
  - **The engine's rules come with each declaration:** must attack (and whom), can't attack, must block, can't block, the cards behind each, attackers that need more than one blocker (menace), and the attack tax each target would cost (`compute_attack_tax` per attacker and target). Battlefield cards carry their keyword badges (`battlefield_keyword_badges`, in words: "Deathtouch", "Crew 1"), the attackers they block (`blocker_assignment_pairs`), and the planeswalker or battle they attack.
  - **Attacking:** each attacker carries a small chip of whom it attacks (the player's commander art, or the planeswalker's); each opponent's pane says how many attack them and which one you're aiming at; the rail has "Attack with everything at" each opponent (A does it for the one you aim at), the plan by defender with its printed power, the attack tax and "Lethal if nothing is blocked" or commander damage reaching 21. A creature that must attack starts in the plan and stays there; one that can't says why, in red. Planeswalkers and battles are aimed at by clicking them.
  - **Blocking:** creatures attacking you move into an "Attacking you" lane over your board, in the attacker's colour, and the rail counts what still reaches you, your life after combat and commander damage, from printed power and toughness only (double strike, trample, deathtouch and infect counted; no triggers or tricks). Menace shows "Needs 2 blockers", in red when a plan gives it too few.
  - **Everyone's combat** is drawn: attacks and blocks in the colours of the players who made them, the defender's pane ringed in the attacker's colour, and "Choosing blockers" with a dot that pulses three times.
  - **Through `act`:** the attack tax (`CombatTaxPayment`, a yes or no with the engine's total), exert (`ExertChoice`), enlist and crew and saddle (`EnlistChoice`, `CrewVehicle`, `SaddleMount`: picks on the board, crew with each creature's crew power from the engine and the total it needs). Crewing starts from the vehicle's "Crew" option at priority.
- **Paying by hand (2026-10-24, the review's build plan section 9; GPay, GPayPhone, GCast, GMana, GCosts; `play/src/pay.rs`, `web/src/play/pay.ts` and `PaymentPanel.tsx`):**
  - **"Tap mana for me"** is saved with the turn controls (`play_prefs.tap_mana`, migration 0023): automatic but asking before sacrificing (the engine's own choice for each spell, as casting worked before), always automatic, or by hand. The board casts spells through `act` (`cast_spell`) with it; Game settings and the paying rail change it.
  - **While the engine waits for payment** (`ManaPayment`, or a mana ability's own `ManaAbilityManaPayment`), the decision carries `payment`: the cost with its symbols filled from the pool (matched greedily, for the board only; the engine settles the payment), the pool, every source with what each of its choices makes and what it costs beyond the tap in the engine's own classification (damage, life, the source itself), the sources the engine can untap (only those that just make mana, CR 605.3b), and what was tapped by hand that can't be undone. Sources are amber on the board: a click taps one (`tap_mana`, matched back to the engine's own action by its source and a key read from that action), opens a small menu for one with several choices (GCast's Command Tower menu), or untaps one (`untap_mana`). A phone lists the sources in the dock's sheet.
  - **The main button** says "Pay the rest" until the pool covers the cost, then "Cast X"; both send the engine's pass, which pays whatever is left. **Cancel** first untaps what the engine can give back, so its mana leaves the pool, then sends `CancelCast`; a painland's damage or a sacrificed Treasure stays, and the rail says so in red.
  - **Questions while paying** are `pending` decisions with their own widgets: the sacrificial source ("Sacrifice it" or "Keep it", `ManaSourceSelection`, on the board), a colour of mana (`ChooseManaColor`), a mana ability's hybrid cost (`PayManaAbilityMana`), Phyrexian mana (one switch per symbol, with your life after; `PhyrexianPayment`), kicker and other optional costs, multikicker included (`OptionalCostChoice`), cards or permanents as a cost (`PayCost`), an activation's alternative costs and a type to behold (`ActivationCostOneOfChoice`, `CostTypeChoice`), and ward (its unless-payment carries a red "your spell is countered" line, then `WardDiscardChoice`, `WardSacrificeChoice` or `UnlessBounceChoice`). Convoke and delve are taps in the payment (`TapForConvoke`); delve's graveyard cards are listed in the rail.
  - **The auto-tap preview** (GCast's "Will tap"): pointing at or dragging a card you could cast asks the server (`preview`, answered at most every 100 ms; the board waits for the pointer to settle and asks once per card and board), which runs the engine's `preview_auto_payment_sources` on a copy of the game. It's a white dashed outline, never amber, since it isn't a choice. The engine previews only spells that pay before any other question, so a spell with a target or a kicker shows nothing.
  - Not yet: mana abilities at priority (floating mana before casting), pinning pool mana (`SpendPoolMana`), and assist.
- **Reading cards, zones and reveals (2026-10-24, the review's build plan section 10; GInspector, GInspectorPhone, GZones; `web/src/play/Inspector.tsx`, `Zones.tsx`, `Reveal.tsx`):**
  - **The card reader** opens from a right-click or a long-press anywhere (a dialog over the table on a laptop, a sheet on a phone). Three tabs: the card's Oracle text, what it is on the battlefield (power and toughness against its base when something changed them, damage, counters, controller and owner, commander tax, what's attached to it or what it's attached to, when it entered), and its rulings from Yama's card data with their dates. Keyword chips are the engine's battlefield badges; a two-faced card flips (a transformed one starts on its back). It keeps the card's options ("What you can do with it"), the same ones the rail offers. Nothing is written about a card by Yama.
  - **Zones:** any player's graveyard, exile and command zone, a tab each with its count, from anyone's graveyard or exile count, at any time. The library tab only says how many cards it holds. A type filter, and under each card how it got there as this viewer saw it ("Destroyed, turn 8", "Cast, turn 7", "Left the game with its owner, turn 7"). A face-down card in exile is named only for a seat whose projection names it (a card it foretold); `CardView.face_down` says it's face down.
  - **Reveals:** cards revealed to everyone (`CardsRevealed`), and cards one seat looks at privately (a "look at target player's hand" left in `private_look_ids`), come from the event feed below, so only the seats allowed see them. A run of reveals by one player shows as one panel, which stays until dismissed (Esc too) and is kept in the log. A reconnect doesn't replay old ones. Revealed cards carry names only: a revealed card usually goes back to a hand or library, and no id lets anyone follow it there.
- **What happened, per seat (2026-10-24, PP-02 and the review's build plan section 11; GLog, GKnockout, GRareRules, GGameOver; `play/src/feed.rs`, `web/src/play/feed.ts`, `GameLog.tsx`, `Endings.tsx`):**
  - **The feed:** every action's `ActionResult.events` goes through `Feed::record` inside `Match::accepted`, so the AI's batches and auto-passes are covered step by step. For each seat, and once for spectators, the engine's own `filter_events_for_viewer` decides which events that viewer receives, and names come from that viewer's projection (`filter_state_for_viewer`, made only when a batch has something to tell). Since 2026-10-24 a card a spectator can name is named from the spectator's projection, made once per batch for every viewer (it's public, so everyone names it the same), and a viewer's own projection is made only for a card the spectator can't name: each projection is a copy of the game, and making five per action was most of an action's cost. What's left becomes Yama's small `Happening` list (a cast, a land, a move between zones with the engine's reason, damage with the life it cost, attacks, blocks, tokens, counters, reveals, draws, automatic answers, knockouts, the end), in a ring buffer of 1,000 per viewer; each view carries the newest 300. A move into a hidden zone drops the card's id, draws are named only for the player drawing (everyone else gets the count), and a move neither side of which was face up is told to nobody (as the engine's own log does). Tests run an AI game step by step and check no viewer is ever pointed at a card it can't see.
  - **Restarts:** resuming a game steps through the replay log the way `ReplayPlayer::seek` does (the same `apply` calls), keeping each action's events, so the feed, captions, knockouts and numbers come back exactly; a log with Resolve All boundaries (Yama writes none) is only sought, without them.
  - **The log** (GLog): each turn's lines under a heading, with the card's art and a "You" tag, filters for since your last turn (everything after your last turn ended: a list of events, never a summary), about you, spells, combat and the whole game, and automatic answers tagged with Turn off. The rail's Recent shows the last three lines.
  - **Knockouts:** the engine's `PlayerEliminated` carries no reason, so each knockout keeps the board as it went out: 21 commander damage from one commander, 10 poison, 0 life, an empty library, or Yama's own record of a concession. Every cause but a concession is marked as Yama's reading of the board. The game record gets them too (`server/src/play/results.rs`, since 2026-11-11): each knockout's turn goes to `game_seats` when it happens (and is taken back by a rewind), with who did it only where it reads one way: the last thing to happen to the player was combat damage that turn from a creature the feed shows a player declaring as an attacker, which took them to zero or reached 21 from a commander, so whoever attacked with it did it (the feed's own "by" for damage is whoever controls the source after the action, which for a stolen spell or a stolen creature that died in the same combat is its owner again, so it isn't used, and a blocker's combat damage can be redirected to a player, so the turn alone isn't enough; burn, a blocker's damage, a drain, poison, an empty library and a concession name nobody), and a finished game's `win_condition` is read from the knockouts that ended it (commander damage, poison, concession, or combat when the last hit was combat damage; an empty library and "you win the game" are left unrecorded for the game-over screen to say). People in the game's playgroup are seated as its members (`game_seats.member_id`), so playgroup stats read an online game like a table game. Opponents out shrink to one-line strips across the top, in the order they went out; a note in the middle of the table says who just went out, until dismissed. When you're out and the game goes on, a panel shows the standings and the main button keeps watching (hands stay hidden) or leaves.
  - **The end** (GGameOver): who won (or "Drawn game" when the last players go out together, sharing first place), everyone's place and how they went out, the game's length, turns, the damage you dealt (your commanders' combat damage when they dealt any) and the spells you cast, counted from the events, and whether it counts toward a group's stats, read-only (chosen when the game was made). The host's Rematch makes a new table with the same seats, decks and group (`POST /api/play/{id}/rematch`; `online_games.rematch_id`, migration 0024); the other players get "Join the rematch" with the deck they played. "See the final board" puts the screen away.
  - **Not done:** board motion still compares one board with the next (`BoardMotion.tsx`); playing it from the events in order is left for later.
- **Ways to cast, permanents and counters (2026-10-24, the review's "Engine decisions with no design"; GCastWays, GPermanents, GCounters; `play/src/ways.rs`, `web/src/play/Decide.tsx`, `answer.ts`):**
  - **Ways to cast:** a cascade, discover or ripple offer shows the cards the engine went through and the one it found (exiled cards are face up, so the other seats see them in exile and in their feed; nothing else of the library is named), with "Cast it free" and "Don't cast" (discover: "Put it into your hand"). Madness and miracle show the card and cast for that cost, paying as "Tap mana for me" says; when the engine can't pay, only the no is offered, with a red line saying so. An adventurer card's two halves, a modal card's two spell faces (a land face keeps the buttons), the mana cost beside a keyword's cost (warp, evoke, overload, bestow, mutate and the rest), several ways from one zone (`CastingVariantChoice`) and mutate's over or under are tiles with each face's own cost, type line and Oracle text (the server now sends a card's faces with its details). All are answered through `act` (`cast_offer`, `choose_adventure_face`, `choose_modal_face`, `choose_alternative_cast`, `choose_casting_variant`, `choose_mutate_side`), checked against the engine's own offers.
  - **From other zones:** cards you can cast or use from exile or your graveyard sit beside your hand, captioned with the zone (PP-21), and their options say how: "Cast Bonecrusher Giant from exile", "Cast Saw It Coming for its foretell cost {1}{U}", "Cast Faithless Looting with flashback"; foretelling reads "Foretell Saw It Coming for {2}".
  - **Permanents on the board:** the legend rule ("Keep" on the one picked, "To graveyard" in red on the rest), a clone's choice (its "you may" first, as "Copy" or "Don't copy"), equip when the engine asks for the creature (arrow from the Equipment), the Ring-bearer (the current one marked), empower Jace (each Jace token's loyalty and what it becomes; piles of tokens open up), populate, explore and a token's host. Phones pick them as art tiles in the dock's sheet.
  - **Counters:** proliferate picks any number of permanents and players, each showing the counters it has and what they become; moving counters and removing them as a cost are steppers on the permanents (an arrow from where they come off), capped by what each has and, for moves, what there is of each kind; removing them as an ability resolves is a row per kind. Answered with `select_targets`, `move_counters`, `remove_counters` and `remove_counter_cost`, by the engine's key for each kind.
  - Not covered (the buttons answer them): paradigm, a free-cast window, a paid cast from a graveyard, a modal card with a land face, and copying nothing (the engine has no answer for it).
- **Everyone takes part, choosing a player, and the library (2026-10-24, the review's "Engine decisions with no design"; GTogether, GRareRules' "Choosing a player", GLibrary; `play/src/together.rs`, `library.rs`, `web/src/play/Decide.tsx`, `Everyone.tsx`, `together.ts`):**
  - **Votes** (Council's Judgment, Coercive Portal): each voter in turn, for a permanent (by its place in the engine's list, `submit_vote_candidate`, so two with one name stay apart) or a word (`choose_option`). The vote is a dialog of art tiles with whose each is, the dots of who voted for it and its count, beside the voting order and what leads so far.
  - **Piles** (Fact or Fiction): with two or more opponents the caster picks who separates (a seat picker); that player splits the cards with a click moving a card between pile A and pile B (`submit_pile_partition`, the picked cards are pile A); the caster takes one (`choose_pile`).
  - **A villainous choice** (Ensnared by the Mara) and any other "choose A or B" as it resolves: rows in the engine's own words for each branch (`choose_branch`), and who else faces it.
  - **Coins and dice** (Krark's Thumb; "roll two d20s and ignore the lower"): each result as a coin or a die, amber where it may be chosen; only the rolls the engine lists may be ignored (`select_coin_flips`, `select_die_rolls`). The card shown is the one whose effect is resolving (the engine names no replacement source). Krark's Other Thumb isn't implemented in phase, so a die is asked only on a tie.
  - **What every seat sees** (`View::together`): the votes cast and who votes next (a secret vote's ballots are scrubbed by the engine's own filter), who splits and who chooses the piles and the piles' cards, who has faced a villainous choice (Yama keeps who faced it from the first prompt, since the engine keeps only who is choosing and who is still to choose; it's rebuilt on resume), and a clash's revealed cards. Each is read from that seat's filtered view, so a hidden card stays hidden. A clash's cards are revealed (CR 701.30a) but phase's filtered views don't name them, so Yama names only those cards, from the game itself, while the clash is placed. The rail (laptop) or dock (phone) shows it while someone else decides; the deciding player's dialog shows it beside their choice. AI seats answer their part at once.
  - **Choosing a player:** a gift's recipient, who a permanent enters under, which opponent chooses, separates or clashes, and who announces a target of an opponent's choice: each player on their commander's art with their life and the art's credit. One answer, `choose_player`, stands for the engine's six actions by the decision it answers.
  - **The library:** top or bottom of a library (its owner decides; a clash's card too, with every clashing card shown), the Cultivate split (two places, a click moves a card, "Swap them"), a dig's rest split between the top and the bottom in order (Telling Time; when the split was someone else's, only the order within each pile can change), revealing a card from your hand (a reveal land), what a reveal-until found with the cards it went past, manifest dread, and learn (discard a card to draw, or don't). A reveal-until whose rest goes to the bottom at random asks nothing; your own reveal stays up with "Done looking" on the main button.
  - **Art credits under every battlefield:** a compact line under your battlefield, each opponent's pane and a phone's boards names the artists of the tiles it shows.
  - Not covered (the buttons answer them): a real-time contest (`PhysicalContest`, no engine answer), and a dig's pick and its rest order stay two steps (the engine asks twice).
- **The rarer cards and rules, and answers Yama remembers (2026-10-24, the review's "Engine decisions with no design"; GRareCards, GRareRules; `play/src/rare.rs`, `remember.rs`, `web/src/play/rare.ts`, `Decide.tsx`):**
  - **Face-down cards:** casting a morph face down is the engine's "pay the mana cost, or cast it face down" (`AlternativeCastChoice`, purpose `face_down`), shown with what you'll see of it and what everyone else will (a 2/2 with no name), main button "Cast face down for {3}", the other "Cast face up for ...". phase's own `PlayFaceDown` action puts the card onto the battlefield without paying {3} and without the stack, and its AI never offers it, so Yama doesn't use it. A face-down tile on the battlefield or a face-down spell on the stack carries `under`, the card underneath, only in the views the engine's projection names it in: its controller's (CR 708.5), and everyone's once the game is over (CR 708.9); right-click reads that card for its controller. Turning it face up is an option labelled with its morph, megamorph or disguise cost (or a manifested creature's mana cost), sent as `turn_face_up`.
  - **Special actions** the engine offers at priority or at the mulligan are options with their own kind (`ninjutsu`, `face_up`, `foretell`, `companion`, `serum_powder`) and cost, and are sent as their own `act` (`ninjutsu`, `turn_face_up`, `foretell`, `companion_to_hand`, `use_serum_powder`), matched to the engine's offered option. A ninja's options (one per attacker it could return) are one button that starts a pick on the board: your attackers, amber where the engine lets the ninja return them (unblocked), "Blocked" under the rest. The usual stops never reach the step after blockers, so a person who could activate ninjutsu there is stopped (`Window::ninjutsu`), unless a way to pass is running.
  - **Companion:** a deck's companion is the first card on its sideboard with the keyword (`SeatDeck::companion`, the engine's dedicated companion slot); the engine offers to reveal it before the game only when the deck meets its condition (a card with the companion, "No companion"). Revealed companions are public (`PlayerView::companion`): yours sits beside your commander with its {3} while you could take it.
  - **Decisions:** meld's pair (only asked when there's more than one; with one pair the engine melds without asking), what a permanent entering attacking attacks, cipher's creature (on the board), the dungeon to venture into (each dungeon card from Scryfall with its first room) and the next room (the engine's map of every room laid out as on the card, the room you're on in your seat colour, the rooms it leads to amber; a list on a phone), time travel (remove one, leave or add one per card, sent as the engine's two steps in order), "you may repeat this process" (a yes or no), and loop shortcuts: proposing the loop the engine found with one of its own counts, accepting or shortening someone's proposal (a stopping place below its count), and phase's finite pre-cast shortcut; everyone sees a proposal being answered (`TogetherView::Shortcut`). phase raises loop shortcuts only with its loop detection on (`LoopDetectionMode`, default off), which online games and watched games turn on (see "Loops" below).
  - **Answers Yama remembers** (Bryan's decision 4): paying an unless-cost in mana (Rhystic Study, Smothering Tithe), per source card, whose card it is and the cost; and your commander going to the command zone, per commander. The decision's `remember` is "yama"; "Always pay", "Never pay", "Always command zone" are answered with `remember_answer`. Yama gives the answer in the pass loop (`Match::answer_remembered`, so before a board goes out), as an ordinary engine action in the replay log, with a log line and a feed line only that person sees, carrying the answer's id for Turn off; "Always pay" waits for the person when the engine couldn't pay from their untapped mana. They're listed with the engine's in Game settings ("Yama answers for you") and turned off with `forget_answer`. They last for the game (saved in `online_games.answers`, migration 0025), not the account: whether to pay for someone's Rhystic Study depends on the table, and the design keeps every remembered answer per game.
  - Not covered (the buttons answer them): a turn-face-up cost with {X} (phase offers none), the room of a Room card (`ChooseRoomDoor`), a permanent type slot, and assist.
- **Seat art:** each seat in the lobby, the games list and the board carries its commander's art crop and artist (looked up by the commander's name, the first partner for "A and B"). Commanders are public, so this hides nothing. The board no longer guesses from the command zone, except for older servers.
- **Loops (2026-10-24, Bryan's goals of that day: deterministic, fast and correct; `play/src/lib.rs` `Setup`, `loop_tests.rs`):**
  - **Online games and watched games use phase's `LoopDetectionMode::Interactive`** (`yama_play::PLAY_LOOPS`): a loop nobody can break that wins ends the game at once (CR 732.2a); one somebody could break is offered to the player with priority as a shortcut, which each other player accepts or shortens (CR 732.2b, c); a loop of mandatory actions in which nobody can win or lose is a draw (CR 732.4, 104.4b). phase's AI proposes, declines, accepts and shortens on its own (a seat that could break the loop shortens), and answers "repeat this process".
  - **Saved with the game:** the setting is in the replay log's header (`MatchConfig::loop_detection`), so a resumed or replayed game uses the mode it started with. A log from before it has no such key and reads as off, so older games replay exactly as they did.
  - **Every pass is an ordinary `PassPriority` in these games**, for people and AI seats (`Match::plain_passes`). phase's verified AI pass starts a stack-resolution session carrying the ids of the stack entries it covers, and its loop detection compares whole positions with it, so with sessions no position of a loop ever repeats and a mandatory loop is never found to be a draw. Games with loop detection off (games made before, and lab games played with `--no-loops`) pass as before.
  - **The AI searches a copy of the game with loop detection off** unless the decision is about a loop (or, since 13 Nov, one where a combo line may open; see "The computer knows its deck's combos"): its look-ahead otherwise paid for the detector on every simulated resolution (Hard decisions took about 60% longer). Its choice is still checked and applied on the real game.
  - **A turn that never ends:** after 3,000 actions in a row that change nothing on the board (`STALL_ACTION_LIMIT`: life, poison and the size of every zone, the turn and the step), or 12,000 in one turn whatever they do (`TURN_ACTION_LIMIT`, about the lab's 3,000 without loop detection once every pass is its own action; the lab's own cap with it is the same 12,000), the AI stops and a log line tells the table the engine is repeating something without end; people can concede. A long turn that keeps changing the board goes on up to the second limit (Scute Swarm doubling its copies on every landfall ran past 50 minutes in a soak game before it existed, and was still short of it after 15 minutes with it: each action gets slower as the board grows). Only an engine loop the detector doesn't catch gets there: phase v0.113.0 re-stacks the rest of Zaffai, Thunder Conductor's magecraft trigger after its scry, for ever (Prismari Performance; an engine fix is needed).
  - **The lab plays with it too, since 13 Nov 2026** (Bryan, 12 Nov: "We should definitely have loop detection on"; until then it stayed off so results stayed comparable). `lab::GameOptions::loops` is on by default, for the server's runs and the `lab` runner alike, and the lab's engine label (`lab::ENGINE`) now ends in "+loops". Games played without it (`lab --no-loops`, and every result of this pin from before) carry the label without the suffix (`lab::ENGINE_WITHOUT_LOOPS`). What keeps the two apart: a finished run with earlier games is run again, not added to (the "earlier engine" rule); the operator's chosen simulation pools only games that played the way its newest game did (`precon_evidence_simulation.loops`, migration 0090), so a choice made before keeps to the earlier games until it is made again. Not covered: a run that was queued or running across the deploy keeps its finished games and plays the rest the new way, as across any engine change (paired pods are replayed whole, `SPLIT_PODS`; solo, versus and tournament runs are not). The lab's AI looks ahead on the copy with loop detection off, as live games do (`ai_search_state`), and a game with loop detection gets four times its per-turn action cap (`lab::LOOPS_TURN_ACTIONS`), since every pass is then its own action. The frozen acceptance scenarios (`lab_regressions*`) still play without it, as they were recorded.
- **The computer knows its deck's combos (2026-11-13).** Bryan, 12 Nov: the AI should know the combos Commander Spellbook lists for the deck it plays, and play them. Before this it never played the first lap of a loop (0 wins in 32 games with eight assembled combos on the fork's bench, `docs/AI-COMBOS.md` there).
  - **Where the combos come from:** Yama's own copy of Commander Spellbook's combos, so no list is sent anywhere. Spellbook publishes every combo as one file and asks tools that want them all to read that file on their own schedule; with `YAMA_AUTO_IMPORT=1` the server downloads it weekly (`server/src/combos.rs`, `yama-server import-combos` by hand) and keeps each usable combo's id, popularity and cards (`spellbook_combos`, about 107,000 of them; migration 0089). At the start of an online or watched game, each computer's seat is given the stored combos made only of cards on the list it plays (`play::seat_combos`), whatever the list is: fewest cards first, then the most popular, at most 100. Kept are combos Spellbook marks OK and Commander-legal that need named cards alone; one that also needs something that isn't a named card (Spellbook's templates) is left out, as is one that needs a card to be the commander (about one in a hundred) and one naming a card the engine doesn't know. Until an import has finished, nothing stored is read. A person's seat gets none. Until the first import, a seat reads the answer Yama keeps from the deck checks instead: its deck version's own check (`deck_version_checks`), or the stock precon's (`precon_checks`, by the list's hash), never one for the other.
  - **What the AI does with them:** `yama_play::SeatCombo` names the cards as the engine does; `Match::set_seat_combos` hands them to phase-ai's session. In its own main phase with an empty stack, once the seat has every card of a combo in hand, on the battlefield, in a graveyard, in exile or in the command zone, phase-ai looks for a line of play with those cards that wins (`combo::certify`): it plays lines out on copies of the game, opponents passing and accepting, and keeps only one the engine carried through to a won game. It then plays that line a step at a time, checking the board before each; if the game leaves the line (an opponent answers), it drops it and plays as before. Yama tells it which cards go together, never what they do.
  - **Where it has combo work to do, the AI decides on the game itself,** not on the copy with loop detection off: the search needs to see that the game offers loop shortcuts (`ai_search_state`). Since 15 Nov phase-ai says when that is (`phase_ai::combo::combo_work_due`): the seat's own main phase with an empty stack, and either a combo to rehearse this turn or a line to look for that it has not already looked for from this position. Before that Yama guessed, and every such decision of a seat holding a whole combo paid for the loop detector (about 60% longer on Hard). Every other decision still uses the copy.
  - **The computer rehearses its combos and looks for the pieces (2026-11-15).** Bryan, 14 Nov: the AI should learn the deck before it plays and then play toward what it learned. For up to four combos a game (one a turn until 28 Dec 2026, since then as it decides whether to keep its opening hand), a seat not told its list's plans sets a combo out on a copy of the game as though it had already drawn and played it, with some of its own lands, and looks for a win there. A combo that only makes endless mana is tried again with the deck's X spells in hand, and the one that wins is remembered with it. From then on a library search takes a card that combo is missing ahead of any other, and a spell whose search could find one is worth more to cast. A combo it could not win with in rehearsal is not looked for, so it does not spend a tutor on a combo it cannot play. All of this is phase-ai's (`combo/plan.rs`, fork PR 16); Yama only hands the AI the game itself when a rehearsal is due. What a seat learned is kept for the game, not saved with it: after a restart or a rewind it rehearses again. A rehearsal costs up to three line searches at one decision (the combo set out, set out again with every card in hand, and once more with X spells), each bounded by work, not by the clock: Yama's games run the AI unclocked. Until 16 Nov that was paid in every game, by every seat that was told combos, for its first four turns (now only until its list has been learned, below), and nothing bounds a single decision's time, so lab games with several such seats run longer against their CPU cap. After a rewind or a restart a seat starts its four again. On a turn another player controls, the seat's decisions are made on the game itself and nothing is rehearsed. It did not yet weigh mulligans, hold pieces back or protect the turn it goes off; it does since (below, and the opening hand since 28 Dec 2026).
  - **Each list's combos are rehearsed once, before any game (2026-11-16).** Rehearsing in every game cost each seat up to three line searches a turn for four turns, depended on the hand it happened to hold, and covered only four combos. Now `yama_play::Engine::learn_combos` plays a practice game of the list against itself to its first main phase and rehearses up to 40 of its combos there (`MAX_LEARNED_COMBOS`, two-card and popular ones first), each with a clean hand of just its own cards; `server/src/combo_plans.rs` does that in the background, one list at a time, and keeps the answer per list hash and engine version (`combo_plans`, migration 0099). A game or watched game started after that hands each seat its combos with their plans (`SeatCombo::plan`): the seat doesn't rehearse them, chases every combo the practice game won with, and holds back the cards its winning line casts. One started before the answer is in plays as before and asks for it (`Planner`: one list at a time, at most 16 waiting, a failed list not retried until restart). A list with more than 40 combos still rehearsed up to four of the rest in each game until the re-pin on 28 Dec 2026. Since then those, and a combo whose rehearsal ran out of work before it had an answer, are kept as finding no win, marked `undecided`, so no game rehearses a list that has its plans; and a seat of a list without them rehearses as it decides whether to keep its opening hand, up to four combos at once ([engine re-pin](docs/engine-integration.md#engine-v01430-sync-and-an-ai-that-plays-from-its-own-view-28-december-2026)). The plans are saved with the game beside its combos, so a resumed game knows them. A lab run freezes them with its lists (`LabCombo::plan`) only when every list in the run has them, so paired arms never differ in what their seats were told. The deck analysis (MCP `get_deck_analysis`, `computer_plan`) shows the plan: which combos it can win with (with any payoff to set out first, since 9 Dec), which loop without a payoff to spend what they make, which it can't, which it has no answer for; for a saved deck it asks for the rehearsal when there's none yet, for a pasted list it only looks. Old rows go when a list is learned again on a new engine. `YAMA_AI_COMBOS=0` turns all of it off. Not yet on the deck page.
  - **Saved with the game:** the combos each seat was given are in the saved replay beside the engine's log (`yama_combos`, version 1), so a game resumed after a restart plays on with them; a game without any writes no key. A line in progress, the AI's memory of what it has searched and the turn it held a line back (since 10 Dec 2026) are not saved: after a restart or a rewind the AI plays on without the line and may look again, so a seat with combos need not decide as the uninterrupted game would have (the determinism note below holds for seats without them).
  - **Off switch:** `YAMA_AI_COMBOS=0` gives no seat any combos in games started from then on.
  - **In the lab:** a run's lists are frozen with the combos known in them when the run is made (`LabList::combos`, from the same copy of Spellbook's combos; `attach_combos` in `lab/experiments.rs`), so every game of the run tells its seats the same, on this server or a remote worker, and a run made again gets the combos known then. The `lab` and `labtrace` command-line runners read a list's frozen combos, plans included, from `<deck id>.combos.json` beside its `.txt` (`yama_play::lab::COMBOS_FILE`; since 5 Dec 2026, before which they gave no seat any) and build each seat's combos with the server's own function (`lab::seat_combos`), so a server game whose seats were told combos replays the same there once those files are saved; MCP `list_lab_games` with `game` prints them. Without the file a seat gets none, as before. Combos don't change the engine label on either side. `YAMA_AI_COMBOS=0` doesn't reach the lab.
  - **Not yet:** combos with templates. Known misses are in the fork's `docs/AI-COMBOS.md`: Kiki-Jiki with Restoration Angel (its loop is offered with the last Angel trigger still on the stack, so the attack is never made), token loops in a game of more than two seats or against more than one untapped blocker, tokens without haste (Midnight Guard with Presence of Gond), and Mikaeus with Triskelion (an engine gap: the lap is never offered as a loop). Since the re-pin on 28 Dec 2026 Thassa's Oracle with Tainted Pact is found when no two cards of the library share a name, so that its hidden order can't matter; with two that do it is still a miss. Since the re-pin on 10 Dec 2026 a seat that holds every card of a combo it rehearsed and won with, within a land drop of casting them, keeps its counterspells and protection for the combo turn, casting them only on what would remove, sweep, edict or steal a combo card or would make it lose; and a newly found line is held back at most one turn a game when, from what the seat can see (hand sizes, open mana, cards shown, never a hidden card), it puts the chance of an answer at one in four or more, and the seat has no cover and the opponents' creatures together have less power than its life ([engine re-pin](docs/engine-integration.md#re-pin-for-combo-protection-and-when-to-go-off-10-december-2026)). Since a second re-pin on 9 Dec 2026 the AI's search values progress toward a combo it rehearsed and won with: a position scores more the fewer cards the nearest such combo still needs (a tutor in hand that can find a piece makes it half a step, one cast in the line that found it no step), so a simulated tutor takes the missing piece and the seat keeps a piece it has no other copy of when made to discard. The score reads only what the seat could see where it began deciding (the fork's `combo/progress.rs` lists the known exceptions). A seat without a rehearsed win scores as before ([engine re-pin](docs/engine-integration.md#re-pin-for-combo-progress-in-the-search-9-december-2026-later)). Since the first re-pin on 9 Dec 2026 the rehearsal reads only what the seat knows: it starts from the seat's own view of the game, fills the library it can't see with cards of its registered deck list, uses a fixed-seed generator and certifies no win that rests on a random result, so a hidden card never changes what a seat learns (a seat without a registered deck list gets no rehearsal; Yama's seats all have one). It also tries payoffs that aren't X spells: a loop that finds no win gets the list's permanents that could spend what it makes set out on the battlefield first, one at a time (a drain on deaths, damage as a creature enters, a repeatable mana sink). A win that needed one names it as the plan's `setup`, and the seat tutors for it like a combo piece but plays it like any other permanent, never holding it; a loop that made something no payoff turned into a win is kept as `ComboPlan::Makes` and shown as such in the deck analysis. Plans stored under an older engine aren't read: Yama's store is keyed by engine; a game's record and a lab run's lists keep what their seats were told ([engine re-pin](docs/engine-integration.md#re-pin-for-combo-payoffs-on-the-battlefield-9-december-2026)). Since the re-pin on 8 Dec 2026 a token loop that makes hasty creatures (Kiki-Jiki with Felidar Guardian, Zealous Conscripts or Deceiver Exarch; Splinter Twin on Pestermite) wins by attacking in a two-seat game: after the line search's own passes find nothing, it takes the loop in its precombat main phase and attacks only if the engine's combat witness shows a win through every legal block, assuming the opponent passes priority. A seat with a rehearsed winning combo also keeps that combo's pieces, payoff and tutors wherever it has to give cards up (cleanup discard, dig, surveil, forced sacrifices, sacrifice, discard and exile costs, the mulligan's bottom) ([engine re-pin](docs/engine-integration.md#re-pin-for-token-loops-and-keeping-combo-pieces-8-december-2026)). Since a second re-pin on 7 Dec 2026 the AI's line search tries the answers of a long lap in the order that closes it, so Phyrexian Altar with Gravecrawler and Blood Artist is found, and a seat's rehearsed combos steer only its own decisions, never an opponent's in its search or a turn another player controls ([engine re-pin](docs/engine-integration.md#re-pin-for-long-combo-laps-7-december-2026-later)). Since the first re-pin that day the AI answers a card-name prompt by what the name is for, from what its seat can see: a line that wins by revealing its own library (Thassa's Oracle with Demonic Consultation) names a card it owns none of ([engine re-pin](docs/engine-integration.md#re-pin-for-card-name-prompts-7-december-2026)). The AI searches without the clock, so a search that finds nothing can take a few seconds of an AI turn; it is tried at most three times a turn.
- **Determinism (2026-10-24):** the replay log reproduces any game whatever the AI did. Beyond that, the same seed and the same moves by people now give the same game:
  - AI seats search to phase's node and depth budgets only, not its 1.5-second wall-clock budget (`AI_CLOCK` off, as the lab does), so a busy server can't change (or weaken) their choices. The cost is the rare long decision on Hard (docs/play-performance.md).
  - Each AI decision's randomness comes from the game's seed and the replay log's length (`ai_rng`), so a game resumed from its log decides as the uninterrupted one would have (a seat given combos aside: its line and search memory aren't saved).
  - What goes on the wire is in a fixed order (stops and card details are sorted).
  - `play/tests/determinism.rs` (ignored; run in release with the card data) plays full games on Bryan's decks twice at once and resumes them part way, comparing every action, every seat's view and the final state.
- **Runtime:** one OS thread per live game with a 32 MiB stack, because the AI search recurses deeply. Views go out over a `watch` channel and WebSocket. The replay log and public log lines are saved after every change (during the computer's turns, every 40 actions of its moves and the passes made for people, and when a person has a decision: `ai_batch`), and live games resume after a restart by replaying the log.
- **Card support:** the deck page and the new-game form say how many of a deck's cards the engine supports ("Online play: 97/100 cards supported") and name the rest in three groups, checking every face:
  - cards it doesn't know (left out of the game);
  - cards with an unimplemented part (phase's `card_face_has_unimplemented_parts`, the test behind its `is_card_playable`);
  - cards that "may not work fully": nothing is marked unimplemented, but the parser left warnings on the text (Combat Celebrant's swallowed exert clause) or phase's per-face coverage check (`card_face_gaps`) found a gap.

  Only cards in none of the groups count as supported. It's computed on request (`GET /api/decks/{id}/online-support`) rather than stored per version, so it follows engine upgrades. phase's coverage dashboard also runs resolver, dropped-text and subtype checks that aren't public per card; on 2026-10-19 those flagged 128 more of its 35,925 faces, none of them in Bryan's decks. On 2026-10-19 both full lists showed 99/100: Fantastic Four (Negative Zone Portal, unimplemented) and Riders of Rohan (Combat Celebrant, may not work fully).
- **Hidden information:** Yama's own view type never includes libraries or opponents' hands. phase's filtered state still names opponents' library cards internally, so never send the raw engine state to a client.

### Brackets, deck stats and exports (2026-10-19)

- **Declared and estimated brackets stay apart.** `decks.bracket` is what the owner says at the table (1-5, set on the deck's bracket panel). Estimates live in `deck_version_checks`, one row per version and source, and are always labelled "estimate, checked DATE" with their source. Chips show both side by side on the deck list, the table's seat setup and the online lobby (the lobby keeps the declared bracket from when the deck took its seat, and the estimate of the exact version seated).
- **The estimate comes from Commander Spellbook** (as built 2026-10-19; what it sends changed on 30 Dec 2026, see "Spellbook's verdicts" below) (`POST https://backend.commanderspellbook.com/estimate-bracket`, cards by Scryfall oracle id, commander and main deck only). One call returns its bracket tag, the cards it flags (Game Changer, mass land denial, extra turn) and the combos it finds. Yama interprets its tags as starting suggestions: E (Spellbook’s fallback, named Exhibition) becomes provisional Core 2, Core and Oddball 2, Powerful and Spicy 3, Ruthless 4; B means a banned card. E is not evidence of theme-over-power intent, so Yama never automatically suggests 1 or 5. Raw tags stay stored for attribution, and all read paths apply this mapping, correcting existing saved checks without rechecking or rewriting the database. The browser also normalizes cached E/1 responses. A tag Yama doesn't know is stored as sent, logged and shown as unknown, never as banned. Combos are grouped by Spellbook's own `definitelyTwoCard` and `arguablyTwoCard`, not a recount of the cards: Spellbook leaves the commander out (it's always available) and counts a notable prerequisite as a piece. Cards Spellbook doesn't know are dropped silently on its side, so Yama lists them.
- **Saving never waits on Spellbook.** `insert_version` queues a row in the same transaction; one background worker (`server/src/deck_checks.rs`) sends one request at a time, at least 4 s apart in the research tools' Spellbook lane (Spellbook's guideline is about 80 a minute), honours `Retry-After` on 429, and retries failures after 1 min, 5 min, 30 min, 2 h and 12 h before stopping until someone presses "Check again" (refused within 10 minutes of an answer or 1 minute of a failed try). The check view says `pending` only while a try is due or running (the page polls every 3 s then); while a failed try waits out its pause it's `retrying` with `next_try_at`, the panel shows the error and that time, and the page asks again just after it. Only a live deck's current version is checked; a version replaced before its turn waits, and an archived deck is never shown as pending and refuses "Check again". `YAMA_DECK_CHECKS=0` turns it off, since it sends deck lists to a third party; with it on, the bracket panel says that the list goes to Spellbook. Spellbook asks for credit and a link, which the panel gives.
- **The same list, the same answer (2026-11-02).** A check depends only on the cards sent (the commander and main cards, each oracle id with its quantity: `list_hash`, migration 0062). A save whose list matches one answered in the last 14 days (a new printing, a reverted list, a precon many people have) takes that answer at once with no request; the worker gives a pending check the answer for the same list if one came back since it was requested. Answers are shared across accounts, safely: what's kept is Spellbook's answer as sent (`estimate`), summarized again against the receiving deck's own cards, so every name shown comes from that deck or from Spellbook, never from the deck or account that asked first. A reused answer records no try, so it doesn't count toward the hourly limit.
- **Spellbook's verdicts (2026-12-31).** Spellbook's 8.0 (30 Dec 2026) dropped the bracket tag, the flagged cards and the combos from `/estimate-bracket`, which broke every new check. It now sends a verdict for each bracket (allowed, a judgement call, not allowed) and the rules behind them, naming cards and combo ids. So:
  - A check is two questions: `/estimate-bracket`, then `/find-my-combos` for the combos a list holds, each waiting its turn in the same lane. The combos a card short, sent with them, are dropped. Both answers are kept as one (`estimate`); answers stored before still read.
  - **The starting suggestion** is the lowest bracket Spellbook allows outright, or the one under it when that is a judgement call. A combo that is arguably two cards leaves Brackets 1 to 3 to one, so it still suggests 3, as it did. Spellbook's own `bracket` (the lowest not ruled out) would now say 1 for those. `bracket_tag` holds E, 3, 4, 5 or B for new checks and Spellbook's letters for old ones.
  - Spellbook names only the cards that trip a rule: not a single extra-turn card, nor a list's other Game Changers when one is fast mana. Those come from Yama's own card data (Scryfall's flag, the card's text). It no longer says which cards it doesn't know.
  - The commander now counts as a combo piece, so the commander and two more cards read as arguably two-card, not two-card.
  - **Stock precon lists are asked about once.** Spellbook's [terms](https://commanderspellbook.com/terms/) of 30 Dec 2026 allow a check a person's deck asks for, kept with that deck, and rule out running the tools in bulk. Asking about all 178 lists again every 30 days would be that. Their Game Changers follow Yama's daily card data instead (`precons::refresh_game_changers`), so a change by Wizards shows without asking.
- **Bracket guidance (rechecked 2026-10-25):** Game Changers set ordinary deck-building limits (none in 1 and 2, up to three in 3, unlimited in 4 and 5), not a complete bracket assignment. Exhibition allows thematic exceptions by pregame agreement. Intent, speed, consistency, game-ending combos, extra-turn chains and mass land denial still matter; no Game Changers does not establish Core, and a Spellbook Exhibition tag cannot establish theme-over-power intent. The UI calls the result a **starting suggestion** and explains its interpretation beside it, with a button to choose the declared bracket and a collapsed, sourced guide. The provisional Core default is Yama’s starting heuristic, not an official classification or proof that an unflagged deck belongs at Core. Wizards removed the precon/Core benchmark in October 2025; the February 2026 addition of Farewell to Game Changers applies to stock precons containing it too. Source links: [current overview](https://magic.wizards.com/en/formats/commander), [October 2025](https://magic.wizards.com/en/news/announcements/commander-brackets-beta-update-october-21-2025), [February 2026](https://magic.wizards.com/en/news/announcements/commander-brackets-beta-update-february-9-2026). With no outside result the panel shows the local Game Changer count, without guessing a bracket.
- **Deck analysis: power level and vectors (2026-11-08).** Bryan, after ScryCheck: "we can copy their methodology best we can", with history across versions and configurations. `server/src/analysis/` follows the method ScryCheck's public docs describe, with Yama's own rules and numbers. ScryCheck is closed source and its terms forbid scraping, reverse-engineering and bulk automated submissions, so nothing is fitted to its outputs. Each nonland card's Oracle text earns 0-10 points in categories (fast mana, rocks, ramp, tutors, draw engines, removal, wipes, protection, finishers, payoffs and more). The categories add up to Speed, Consistency, Interaction and Threats. Lands score Mana base by what they do. Spellbook's combos from the version's stored check add to Threats. Each vector is anchored on reference lists (40 is a typical stock precon, 75 a typical Bracket 4 build, 95 cEDH), and the weighted vectors map to an unofficial 1-10 power level with a ± margin, a confidence and caps (weak mana base, high curve, strategy ceiling). The analysis also names themes and the bracket whose usual range holds the score (never 1 or 5). It needs no Spellbook check: without one, combos just don't count and the margin widens. Calibration is in `docs/deck-analysis.md` (precons 3.3, Bryan's Bracket 2/3/4 builds 5.1/5.5/7.5, cEDH 9.4), and `server/src/analysis/cases.json` locks it in tests. `GET /api/decks/{id}/analysis` gives the current list's analysis plus a summary per saved version (newest 60) and per configuration. The deck page shows a power panel: score, radar, vector bars, themes, "How it adds up" with every card's points, power over time and configurations side by side. It also shows the score beside the brackets, and has "Check it on Scrycheck", which copies the list and opens ScryCheck to paste it; nothing is sent until the person does. The shared deck page and MCP `deck_analysis` (`analysis`) show the same analysis from the same Rust. It replaced the older bracket-band estimate (`power_level.rs`, `packages/core/src/powerLevel.ts`, removed), so the score is computed on the server only. Land quality is now a factor, judged by what a land does, never by the Reserve List.
- **Two bracket readings, kept apart (2026-11-11).** Bryan, on whether one Game Changer makes a precon Bracket 3: "I don't think game changers are a perfect representation." Measured with `yama-server power-eval` (docs/deck-analysis.md): the stock precons holding a Game Changer win no more than the rest, and the power band alone names the bracket a reference list was built for 56% of the time. So the analysis gives two readings and neither overrides the other: what the list plays like (the power band, as a range when power ± margin reaches the next band) and the least bracket Wizards' card rules allow (Game Changers, and what a Spellbook check flags). The margin starts at the measured ±0.7. Stock precon lists get their own Spellbook check (`precon_checks`), asked by the deck-check worker when no person's deck is due. A scoring change ships with `power-eval` output before and after.
- **Commander's record beside the power level (2026-11-13).** Bryan: "The commander's real record is useful too. I think that's a good level of power too potentially." A deck shows its commander's observed win rate over every list recorded under it, with its place among commanders with 100 or more games and the middle commander's rate (`public_commanders::Record`, the figures `/commanders` ranks by): on the Stats tab, the shared deck page, precon pages and MCP `get_deck_analysis`. It is a separate reading, not a term in the 1 to 10: it describes the commander across everyone's lists, not this list. Measured against stock precons' real results (Mythic Tools' commander figure against Playgroup.gg's stock-list rates, two separate services) it is the strongest signal Yama has measured (docs/deck-analysis.md, "Commander's record"). A commander under 100 games gets its rate with a warning and no place, as `/commanders` leaves it out by default.
- **Lords, team boosts and three more themes (2026-11-13, method 2026-11-13).** Bryan: "I think we should have the themes." The text rules now score what a card does for the whole team (lords, anthems, team keywords, team mana, team protection), proliferate and planeswalker support, and themes name planeswalkers, legends matter, and goad and politics. Sliver Swarm, whose lords earned nothing, goes from 1.8 (lowest of 178 precons) to 2.6. Measured before and after: the link to real precon results is unchanged, coverage of the reference lists' brackets rises a little, no deck scores lower. A flat credit for theme cards and new vector weights were measured and not adopted (docs/deck-analysis.md, "Lords, team boosts and three more themes").
- **Power level tracks ScryCheck's scale (2026-11-30, method 2026-11-30).** Bryan, after ScryCheck read his Berserk list 6.5 and Yama 5.1: "I do think that Yama isn't properly accounting for a lot of stuff like ScryCheck is." The 2026-11-08 decision not to fit anything to ScryCheck's outputs is relaxed this far: the 1-10 curve is set so the stock precons' spread matches the readings ScryCheck publishes in its public precon directory (read by hand once; nothing is sent to it, its code and per-card points still aren't copied). Equipment and Auras for your own creatures score as threats, with payoffs for cards that help them; rituals, typal cost reducers, multi-target removal, drains, growing creatures and Clues score too. Basics in two- and three-color decks count as fair lands, and Threats weighs 0.20 (was 0.12). The 178 precons go from 1.5 under ScryCheck to 0.1 under it, 58% within half a point; no deck scores lower. Strong Bracket 2 builds now play like Bracket 3 by power, as ScryCheck reads them; the card rules' reading is unchanged. `server/src/analysis/calibration.json` holds twelve of the precons with ScryCheck's readings in a test (docs/deck-analysis.md, "Tracking ScryCheck").
- **Card quality and synergy pieces in the power level (2026-12-01, method 2026-12-01).** Bryan: "get us as close to Scry check as possible". On the 178 stock precons, how widely Commander decks play a list's cards (Scryfall's EDHREC rank, already in the card data) with its color count tracks ScryCheck's readings better than Yama's vectors do (+0.60 against +0.41). The power level now moves half the way toward that card-quality reading, at most a point, fading out from 7.0 to 8.5; popularity isn't proof of strength, and the vectors still separate a deck's brackets. Unscored cards in a theme the commander shares score as synergy pieces under Threats. Precons within half a point of ScryCheck go from 58% to 72%, rank correlation from 0.40 to 0.63; Bryan's bracket ladders keep their order. A list's power can now drift slightly between card imports as EDHREC ranks change (docs/deck-analysis.md, "Card quality and synergy pieces").
- **Reserve List count (2026-11-07).** Bryan: "mention how many cards in a deck are off the reserve list too and maybe we incorporate that into the power level too." Scryfall's `reserved` flag comes in with oracle_cards (migration 0070, importer version 4, so a running server re-reads the file once) into `cards.reserved`; NULL is unknown, never false, as with Game Changers. `decks::reserved_list` names the commander and main-deck cards on the list, or `None` while any of them lacks a flag. The deck page lists them under Game Changers with the data's date, the shared deck page has a Reserve List panel, and the MCP deck text and `deck_analysis` carry them. The power level leaves them out: the list says a card is scarce, not strong. The offline card copy doesn't carry the flag.
- **Deck stats** are computed in the browser from the deck view (`packages/core/src/deckStats.ts`). Land sources use Scryfall's `produced_mana` (new `cards.produced_mana`, oracle importer version 3); fetch lands count only when a matching target exists in the list, and "a basic land card" uses its basics. A spell-front land-back card is potential mana access but is not a land target in the library. Hybrid pips count for each color. The former one-source-per-three-pips shortage rule was removed (2026-10-26): total pips do not establish the source count needed to cast a particular spell on time. While any land in the deck has no `produced_mana` yet, sources aren't counted at all (a missing count, not a zero) and nothing is flagged.
- **Stats presentation (2026-10-26):** a summary strip shows lands, average nonland mana value and creatures. The stacked curve and mana-color counts share a row when the panel is wide enough, stacking on narrow panels. Pips and land-access columns have separate scales for comparing colors within each column, with numeric labels, mana-color identity dots and explicit missing-data states. Comparing their bar lengths does not imply a recommended pip/source ratio. Counts are labelled as potential land access, with no shortage verdict or target ratio. The page explains repeated mana use, hybrid choices, conditional/tapped sources, omitted nonland ramp and why a castability estimate needs per-spell, per-turn assumptions. Curve values remain keyboard-readable and available as a table. Method, limitations and first-party product research are in `docs/deck-stats.md`.
- **Exports** (`packages/core/src/deckExport.ts`): names only under Commander and Deck headings (the commander-decks EDHbots lists), Moxfield with the set and number of your own copy (the one in the deck's container first, real before proxy), else a paper printing with its own finish (Scryfall's default if it's on paper and nonfoil, then regular sets, English, newest; `printings.digital` and `set_type` from default_cards importer version 2), so MTGO and Arena printings such as Vintage Masters never land in a paper deck, and MTG Arena (names only, front faces for double-faced cards).
- **Version history** lists every saved version; any two can be compared (added, removed and count changes, per board).

### Table and playgroup stats (2026-10-19)

- **Art behind each life panel.** The panel draws the commander's art crop (`PlayerSetup.art`, a Scryfall URL loaded at runtime) inside the player's own rotated box, under a dark radial wash that is darkest behind the number, with the mana colors kept as a 5 px strip. Art is drawn only from `cards.scryfall.io` and only when the artist is known, because Scryfall asks for the artist and copyright wherever an art crop shows: each art panel carries "Art by …, © Wizards of the Coast" along its bottom edge, and the player sheet repeats it. A knocked-out player's art keeps its colors under a heavier scrim with faded text (Scryfall's rules forbid desaturating its images); mana-color panels still go gray. A per-device switch in the table menu (`yama.table.art`) falls back to the mana colors. Measured on very bright art, the brightest pixel behind the digits still leaves the life total at 5.8:1 contrast.
- **First player.** A `set_first` table event (Roll for first, "X goes first" in the table menu, or the finish sheet if nobody said earlier) records who took the first turn; before anyone has passed it also makes it their turn. Passing the turn never records a first player: the app can't tell who pressed it, and a table that rolled real dice may just be moving the marker to the winner. Without a `set_first` the finish sheet asks, and the turn counter counts rounds from whoever held the turn at the first pass (a guess it never saves). Once someone says, rounds count from the first player. The finish body carries `first_seat` from the replayed log, so a retry sends the same value. Online games store the engine's starting player (`Match::starting_seat`, phase's `current_starting_player`) when they finish. Log a game asks too. The question offers "Don't remember" (2026-10-31): said out loud, it stays unrecorded like skipping, so turn order stats only count games that know.
- **End-of-game capture.** The finish event carries an optional `winCondition` (combat, commander damage, combo, alternate win, mill, poison, concession, other) and optional fun ratings 1-5 per seat; Log a game asks the same. Both are optional and missing means not recorded, never a default. "Knock out" asks who did it, which fills `eliminated_by_seat`. The server checks a finish against the game's stored seats and the allowed values, refuses start and end times that aren't RFC 3339, and range-checks turns, life totals, starting life and seat numbers (2026-11-11). A game that has finished keeps its result: the same finish again (a retry) changes nothing, and a different one is refused with 409, so a second device with an old copy can't change who won; only a logged game saved again from Log a game takes the form's new result. An online table that hasn't started (a `games` row with no seats) is left out of the game lists. Online setup matches Watch and the table where the engine allows (2026-11-11): the host chooses who goes first or leaves it to the engine's roll (`first` on `POST /api/play`, kept in `games.first_seat` until the game starts; phase starts only seat 0 or 1 on request, so a chosen first player becomes seat 0 and the table is numbered from them, in the same order round the table, as Watch does; from the start `first_seat` is who took the first turn), and a computer's seat can play a stock precon instead of one of the host's decks (`precon_id`; the seat's `deck_id` is `precon:<id>` with no deck version, so the game is on no deck's record). Starting life other than 40 is not offered: the engine wrapper's `Setup` has no starting-life option, and adding one is an engine change. The online game-over screen asks what the table's finish sheet asks (2026-11-11, `POST /api/play/{id}/result`, reusing `GameCapture`): a seated player says how the game was won (filled in already where the engine could tell) and rates their own seat's fun, each answer optional and saved as it's given, one save at a time in the order given; the engine's result itself is never theirs to change. Any player may say how the game was won while nothing is recorded; once something is (the engine's reading or a player's answer) only the host changes or clears it, as whoever recorded a table game writes its finish. The host can close such a table or delete a game that's over (`DELETE /api/play/{id}`; a game being played is refused), and the limit on open online games says how many tables are waiting and how many games are being played, and how to close each. Since 2026-11-11 Log a game also asks the game type and starting life (it used to carry them only from a copied game), who was knocked out (tick a player; the turn and who did it are each optional, so rivalries count a knockout whose turn nobody remembers), and takes a real note; the table's finish sheet and the online game-over screen (its host) take a note too (`Finish.note`, at most 1,000 characters; a finish without one keeps the game's note). The fixed note "Logged after the game" that every logged game used to get is no longer written and is not shown as a note. Log a game works offline (2026-11-11, `web/src/table/loggedQueue.ts`): when Yama can't be reached the game is kept on the device under its own id and goes up with the table's uploads (`store.ts` `sync`: on reconnecting, every 20 seconds, when the app opens), only while the account that logged it is signed in. Each waiting game is its own storage entry (`yama.table.logged.<game id>`) with a revision, so two windows can't overwrite each other's games, the newest save of a game replaces the one waiting, and an upload that finishes after the game was saved again leaves the newer save waiting; a save that reaches Yama directly removes an older one still waiting. The logger's own decks are credited when the game is sent, with the version that was current on the day played and saved no later than when the game was logged (a deck deleted since leaves the seat credited to no list). The account is checked again right before each game is posted. A connection problem, a server error or a rate limit keeps the game (the form keeps it for those too); an expired session stops the run; a game deleted on another device (410) is dropped; a game Yama refuses stays with the reason until it is discarded. A logged game that can't go up never holds back the games behind it or the game on the table, and isn't reported as the table's own saving problem. Log a game asks for the winner or "It was a draw" and won't save without one (no answer isn't a draw), nor a winner on a seat left blank. Any seat can be removed (2026-10-31); the winner, first player and fun answers about it go with it, and the rest follow their seats. A logged game can be edited (2026-10-31): its page offers Edit this game to whoever logged it (`can_edit`: in person, finished, no table events), which opens the same form filled in and saves it again under the game's id. Only a game stored as logged takes new players that way: a table game still going keeps its seats even before its first event uploads. The detail's `your_decks` names the seats that played your own decks (never anyone else's), so the edit credits the version for the day again; a changed day keeps 8 pm as a new log does, an unchanged one keeps the stored time. To log a run of games (2026-10-31), "Save and log another" saves and keeps the playgroup, day, players and decks under a new id with nothing answered, and a table game's page offers "Log another like this", which starts a new log from it the same way (a playgroup you aren't in is dropped, its members becoming names).
- **Who sits where.** A seat is tied to your account only when you say so: "This is me" (no playgroup) or your own row in the playgroup's list. Typing another name over your seat unties it and drops your deck, so a game you only watched isn't put on your record. A person sits once.
- **Finding players and decks (2026-10-31).** Bryan: "ideally we can search users of the site ... we can search their decks if we connect to them ... we should be able to also search pre-con decks and our own decks, not just the commander name ... It's like an either/or." A seat's player field (New game and Log a game) also finds anyone on Yama by their profile handle (`GET /api/people?q=`, `server/src/people.rs`: handle prefixes only, never display names or emails, not your own, not disabled accounts, 120 a minute per account). A handle is already a public profile, so picking one shows no more than `/u/<handle>` does. Someone found that way sits as a guest named "@handle": finding someone isn't consent to put games on their record, so only a playgroup member's seat carries their account (`resolve_seat`), and choosing a playgroup they're in turns the handle seat into their member row. Playgroup members carry their handle when they have one. The seat's Deck field searches, in order, the player's public decks (`GET /api/people/{handle}/decks`, what their profile lists, each public configuration as a deck of its own, on someone else's seat), your decks (on another seat they're lent) and the precon catalog (two letters or more; a reprinted list once). It works as a dropdown too: its arrow, focus or the down key list every one of theirs and yours (typed, the first twenty matches). Picking a deck fills its commanders; with no deck, the commander fields are the other way to say what the seat played. Your deck is stored as its version on the day played; someone else's public deck as its current version, which the server keeps only on its owner's own seat (a playgroup member), so a stranger's results never change. A deck you lend keeps its name on the seat, since its list stays only on a guest's seat. The seat label (`deck_label`) names the precon, public or lent deck picked, except that a pair of commanders always travels as "Commander and Partner" so another device can rebuild it.
- **Retries.** Creating a game again with the same id is how an offline phone retries. A table game's retry must name the same players in the same seats; otherwise it's refused (409) instead of numbering the finish against the wrong seats. A logged game (a finish and no table events) is only what the form said, so saving it again stores what the form says now, which covers a Save whose answer was lost and an edit made before saving again. Online game ids are refused: only the rules engine writes those.
- **Membership and join codes (2026-11-11, `server/src/playgroups.rs`).** A join code is the whole invitation: any account holding it can join and read the group's games and stats. It is made at creation and changes when the owner removes an account (the person removed knows the old one; removing a guest or leaving by choice doesn't change it) or asks for a new one (`POST /api/playgroups/{id}/code`). Any member adds guests and may leave (`POST .../leave`, or `DELETE .../members/{their own row}`); only the owner renames (`PATCH`), removes others, hands the group on (`POST .../owner` with an account member's row) and deletes it. Leaving and deleting follow account deletion: an owner who leaves passes the group to its longest-standing other account member that can sign in (`playgroups::heir`, shared with account deletion, which falls back to an account that is turned off so the group lives on), and an owner with nobody to take it can't leave it to nobody. An account that is turned off can't be handed a group. Each write checks the caller inside its `BEGIN IMMEDIATE` transaction and answers with the group as read there, and `GET /api/playgroups/{id}` checks membership in the statement that reads the code, so someone just removed never receives the code that replaced theirs. `DELETE /api/playgroups/{id}` is refused (409) while another account is in the group, since the history is theirs too; once the owner is the only account, the group, its guests and its stats go, and its games stay in each player's own history without the group, guest seats keeping their names (`playgroups::delete_rows`, the same code account deletion runs). A removed or departed member's seats in past games keep the name. Everyone outside the group gets the same 404 on every one of these routes; a member who isn't the owner gets a 403. Names are trimmed, never blank, free of control characters and capped (60 characters for a group, 40 for a guest); a group holds at most 100 members and an account owns at most 25 groups. The Playgroup page's Members section (`web/src/pages/GroupMembers.tsx`) lists everyone with their role and calls these routes.
- **Stats are computed on request** from finished games (`server/src/stats.rs`: one load, then pure functions with unit tests). A player is their account if they have one, else their playgroup member, else the typed name. Unlike things stay apart (2026-11-11): the computer isn't a player, so its seats take no row and no rivalry, but it can win, so the by-chance share stays 1/N over every seat and a game it wins is a loss for everyone; a game with fewer than two people (solo against the computer) is in nobody's record and the playgroup's page leaves it out of every figure, counting it apart (`solo_games`); a deck's games against the computer alone are counted apart from its record (`results_against_computer`, "Against the computer: 4-1" on the deck page, left out of the deck list's record); `games.turns` counts rounds at the table and every player's turn online, so they are averaged separately (`average_turns`, `average_online_turns`); and the commander table reads Commander games only (a Constructed game has no commander). Rules: every rate carries its count; under 5 games it's faded and marked provisional; win rates sit beside the share a player would win by chance (1/N averaged over their pods); turn order uses only games with a known first player and a winner, per pod size, with playgroup.gg's 4-player figures (29.2, 25.7, 23.6, 21.5%, 284,950 games, computed 2026-10-19) shown until the group has 20 4-player games of its own; win-condition shares are of the games that say how, with the rest counted as not recorded; first out is the earliest recorded knockout turn and last out the losers still standing at the end (else the last knocked out), ties counting for everyone, each out of that player's own games with at least one recorded knockout (for last out, ones with a winner too), and players with none aren't listed; streaks are wins in a row or games without a win (draws aren't wins); average minutes skip logged games, whose start and end are the same. The page says when it was computed.
- **Results per deck version** (`GET /api/decks/{id}/results`) count finished games where the deck's owner played that version. Seats the computer played don't count (online games put the host's decks in AI seats), so a mirror match counts once. A seat keeps a deck version of its own account's decks, and a guest seat one the logger lent (section 9); a lent deck's games aren't its owner's results, because only seats where the owner played the deck count. Log a game credits the version that was current on the day played (local day), and none if the deck had no saved version yet.
- **Game export** (`GET /api/games/export.json` and `.csv`, optional `playgroup`, and the browser's IANA `tz` so each game's date is the local day it started, with that day's daylight saving; `offset` in minutes is the fallback, and the file says which zone it used in `time_zone`). Deck names, version labels and version notes appear only for the exporter's own decks; other people's seats show what the table typed (deck label and commander), since their deck pages are private. JSON format `yama-games/1`: a top-level `games` list as commander-decks' `data/games.json` expects, each game leading with that README's fields (date, deck, version, player_count, result, notes) from the exporting player's seat, then the whole game with every seat. CSV: one row per seat, with spreadsheet formulas in names, notes and times defused. Both carry each game's `format` and `starting_life` and each seat's `ai` flag (2026-11-11); in the CSV they are the last three columns, since new columns only ever go at the end.

### Release calendar and What's new (2026-10-19)

- **Upcoming sets** come from Scryfall's `/sets` (every set in one list, about 630 KB; `has_more` pages are followed 100 ms apart). Yama keeps sets releasing on or after the day before today, every watched set, and the sets under a watched set (`parent_set_code`: Star Trek Commander, `trc`, sits under Star Trek, `trk`; both release 2026-11-13 per Scryfall on 2026-10-19). `card_count` is what Scryfall has so far, shown as "41 cards on Scryfall so far"; a total is shown only when Scryfall gives `printed_size`, which upcoming sets don't, so there's no made-up progress bar. The Cards page asks with the reader's local date, so "out today" and "in 25 days" follow their day; the server holds that date to within a day of its UTC date (every zone's local date is), so an old date can't show past sets that are only kept for someone else's watch. Tokens, promos, one-card bonus sheets and digital sets sit behind "Show N more" unless watched directly or holding precons.
- **Watching** is per person (`calendar_watches`); PUT and DELETE `/api/calendar/watch/{code}` are idempotent. Watching a set covers the sets under it. Only a set the calendar shows the person can be watched: one releasing from the day before today (server UTC) on, or one they already watch directly or through the set above. A past set kept for someone else's watch answers 404 like an unknown code.
- **Precon lists** come from MTGJSON (MIT). `DeckList.json` (about 70 KB compressed) names every preconstructed deck MTGJSON has a list for, by set code and release date; Yama keeps the `Commander Deck` entries (198 on 2026-10-19). A Collector's Edition (16 of them then: 40K, M3C, FIC and MSC have one per deck) is the base deck in other printings, so it's stored with `variant_of` naming its base (same set, and the file name without `CollectorSEdition` or the deck name without "Collector's Edition") and shown under that deck as "Collector's Edition: start from its list"; counts are of decks, not files. A deck the index stops naming (renamed or withdrawn, common in preview season) is deleted at the next good refresh; an index with no Commander decks at all is logged as a failed run and deletes nothing. A deck's own file (`decks/<fileName>.json`, about 540 KB of full card data) is downloaded only for watched sets (by the daily pass, at most 16 a pass, one a second; again after 7 days in case Wizards corrects a list, until 28 days after the deck's release; Collector's Editions only once someone has started one) or when someone presses "Start a deck" (`GET /api/precons/{file_name}`, which only serves decks from MTGJSON's own index and won't ask again within a minute of a failed download). It's kept as a pasteable list: Commander and Deck sections, one `1 Name (SET) 123` line per printing; tokens, planes and schemes are left out. Names are Scryfall's: MTGJSON writes every multi-face card "Front // Back", which is Scryfall's name too except for meld cards (Gisela, the Broken Blade) and reversible cards (Sol Ring // Sol Ring is Sol Ring); for those two layouts the list uses MTGJSON's `faceName`. Checked against all 198 Commander deck files in MTGJSON 5.3.0+20261018: these were the only names Yama's card data didn't match (three Secret Lair decks, including all four of their commanders).
- **"These precons are out"**: once a watched set's lists are in MTGJSON's index, the Cards page names each deck, its commander once the list is downloaded, and MTGJSON's source (usually Wizards' decklist article), with "Start a deck". That opens Add a deck pre-filled with the name and stock list for the person to check and save, through the normal deck import, so nothing is created behind their back. Cards Yama's card data doesn't match are listed before saving (brand-new cards arrive with the daily oracle import; anything else is a name to check). A deck with the same name, or the name of its Collector's Edition, shows as "In your decks", and Add a deck warns before making a second deck with a name already in use. After the save the new deck replaces the `?precon=` page in history, so Back doesn't reopen the filled-in sheet. The card leads the Cards page until the set has been out for 28 days, or is out and the person has a deck for every list; then it folds into a closed "Star Trek Commander precons" section below the calendar, and the watch stays.
- **Refresh**: with `YAMA_AUTO_IMPORT=1` a background task wakes hourly and refreshes each source once it's 20 hours old, waiting 55 minutes after a failure; `yama-server import-calendar` runs everything once. Runs are logged in `import_runs` (kinds `scryfall_sets`, `mtgjson_decklist`; for MTGJSON `source_updated_at` holds its build date), and the page shows when each was last checked and whether the latest try failed. Without auto import the page says it hasn't checked, rather than showing an empty calendar as if nothing were coming.
- **What's new** (`web/src/whatsNew.ts`, page at `/new`) lists shipped features newest first in plain sentences, ending with the unofficial-fan-software notice and data credits. Each device remembers the newest entry it has seen (`yama.whatsNew.seen`) and shows a one-line notice above every page until then: "N updates since you last looked" once it has a seen entry, and "Yama keeps a list of what's new" on a device that has never opened the page. Add an entry when something people will notice ships.

### Simulation lab (2026-10-19)

Bryan wants to know how the Commander precons do against each other, and to test his own deck changes. The design and analysis live in commander-decks (`docs/deck-lab-plan.md`, `scripts/sim/`); Yama plays the games and shows the results.

Each precon page links to `https://edhrec.com/precons/{slug}`, EDHREC's matching precon page with its recommendations and any published primers, upgrade guides or reviews. Yama stores neither EDHREC article text nor its ratings; the link uses the precon catalog slug and opens EDHREC's current content.

- **Core:** `play/src/lab.rs` plays one all-AI game from a schedule line (`GameSpec`) and returns its result line (`GameResult`). It covers the turn, action and per-turn loop caps, the per-thread CPU-time cap, and panic isolation on a named 32 MiB thread. A watchdog can write off a hung game from what the game last published (`Live`). The JSON-lines schedule and result formats are the contract with the Python analysis. A result line for a given schedule line must not change under a refactor (apart from `ms`, and `runner`, which names the build).
- **Batch runner:** `play/src/bin/lab.rs` is a thin CLI over the core. It adds threads, resume (`--skip-done`), the hang watchdog with clean restarts, and deck loading. It runs on the Mac and on saget (`deploy/lab.sh`).
- **Tables** (migration 0007):
  - `precons` is the global catalog, imported from commander-decks' `data/sim/decks/index.json` with `yama-server import-precons`. Precons that repeat an earlier list are left out of that index (Bryan, 2026-10-19), so they're never imported.
  - `lab_runs` and `lab_ratings` hold analysed runs (`summary.json` from `analyze.py`), imported with `yama-server import-lab`. A run with no owner is global; a run with an owner is visible to that owner only. A global run may only rate precons: the import refuses a summary that names any other deck (in its ratings, matrix or paired comparison) unless it has an owner, and precon matchups only list catalog precons. Each rating's `extra` keeps the deck's whole summary entry, and the run keeps its whole summary, so analyze.py's simulation confidence (a per-deck `confidence` with a level and reasons, and the run's `confidence` block) needs no column of its own.
  - `lab_experiments` and `lab_experiment_games` are for "Try a change" (below): a user's own paired runs, played by the server on the core, one row per scheduled game so a restart resumes.
- **APIs:** `GET /api/precons` (the latest global precon-ratings run joined in), `GET /api/precons/{id}` (list, rating, 1v1 matchups from the run's matrix), `POST /api/precons/{id}/deck` (a Yama deck from the stock list, idempotent with `op_id`; the op record and the deck commit in one transaction), `GET /api/lab/runs` and `GET /api/lab/runs/{id}` (global and own; anyone else's is a 404). The release calendar's MTGJSON precon lists are a different thing and live at `GET /api/calendar/precons/{file_name}`. A paired run (one of Bryan's batch runs, imported with `--owner`) also comes with `paired`: each list's win rate with its Wilson interval, and each comparison named, with analyze.py's bootstrap interval and a verdict worded as "Try a change" words it. Every rating also carries `confidence` (`{level: ok|doubtful|unreliable, reasons}`, read leniently: a level this build doesn't know reads as doubtful), every run label the run's `confidence` block (counts per level, the method in the analysis's words, the reference run), and every paired list the confidence of its rating in the same run.
- **Try a change** (`server/src/lab/`): a user's own paired experiment, played inside the server.
  - `POST /api/lab/experiments` takes a base (one of your deck versions or decks, a precon, or a pasted list), a change (a whole list, or cards to add and cut), a field (all precons, the strongest n or the n nearest in strength in the newest global rating run, chosen precons, or your own decks), games and an AI level (Easy by default). Both lists must resolve in Yama and in the engine (unknown names come back per list), have 100 cards and a valid commander. Other deck-check findings (colour identity, singleton, bans) are warnings: it is a simulation. The field needs 3 decks. Lists and opponents are frozen into the experiment's spec when it is created.
  - Paired design (`pairing.rs`): games = 2 x pods. Pod t has three field decks, picked least-used first with a seeded tie-break and seated to balance seats, the tested list in seat t % 4 (seat 0 goes first, as in the batch runner), and a seed. The base and the changed list each play that exact pod and seed, as adjacent games, so a part-played experiment stays paired. Limits are schedule.py's 4-player defaults (120 turns, 200,000 actions, 600 CPU seconds) plus the core's loop guard.
  - Limits: anyone but an admin gets 100, 200 or 400 games, Easy or Medium, and one experiment playing plus two waiting (409 beyond, checked before anything is built). Admins: any even number up to 2,000, any level, no queue limit. `op_id` makes a retried create return the first experiment.
  - Sizes are checked before any expensive work, so one small request can't exhaust memory or CPU: a body of at most 256 KB (413), and per list at most 64 KB of pasted text, 300 card lines, 100 copies on a line and 250 cards, with at most 200 cards to add and cut (400s that name the list). The engine is only asked which names it knows, one lookup per line; it never expands quantities while checking. A deck in a field of your own decks that can't be simulated isn't sent to it at all. Merging repeated lines is linear.
  - Worker (`worker.rs`, `process.rs`): YAMA_LAB_THREADS isolated game processes (default 1; 0 pauses Phase). The play hub's engine handles support lookups; each child loads the same card export, receives only its frozen game/decks/limits, and starts without server credentials or database access. Linux enforces a 2 GiB data/heap limit, a CPU ceiling, no core dumps and bounded output; the parent enforces a deadline and always kills/reaps unfinished children. Abort, stack overflow, allocation failure and an unresponsive step therefore become unscored game errors rather than web-server restarts. The execution-policy suffix is part of the runner build identity, so the existing pair-replay gate does not combine halves from different execution policies. Children retain the existing 32 MiB game stack and frozen gameplay limits. Production uses one worker under the existing 5 GiB container limit; raising concurrency requires budgeting the children plus the web engine. First in, first out by experiment across users; a non-admin's next experiment waits for their current one. Each result line is stored with the experiment's progress and summary in one transaction, only where no result is stored yet. Unplayed games are played on the next pass, so after a restart queued and running experiments resume, replaying only games that were in flight. Games play under the limits frozen into the experiment. Every start is counted (`attempts`): a game interrupted by two external server stops before a result is stored is written off; child failures themselves are recorded immediately without ending the web server. A game with no move for 300 s is written off as an error. Its child process is stopped when the result is returned, and the worker slot becomes available again. A phase game cut short by the machine (the CPU cap, a hang, the wall-clock safety net) isn't stored the first time: it goes back in the queue once (`retried`, migration 0027), behind the run's other games, with its attempts reset. A game replays move for move from its schedule line, so on a healthy server the retry is the game's real result, and a game that really is that long ends the same way again. Retries use a fresh child; the previous child has exited or been killed, so it cannot retain a core or heap. Cancel stops new games; running ones finish and count. Cancel recounts in the same immediate transaction as its status change, so it serialises with a result being stored. A cancelled experiment's summary is marked final only when none of its games is playing: at once when none is, otherwise when the worker stores the last one, and at startup for any a stopped server left open. A game is claimed in memory before the write that starts it, and that write skips experiments no longer queued or running, so no game can start after a cancel has found nothing playing. Delete removes the experiment and its games.
  - Builds: every game plays on the server's current build (engine, card data, runner) and its result line says so. A deploy or a card-data refresh part way through doesn't split a pod: a pod with one game stored from another build has that game cleared and both games replay on this build (checked once per experiment per process). Pods split anyway (stored before this rule) are left out of the paired difference and counted as `split_builds`. The summary lists every build with its games, and the experiment's label (engine, card data, runner) comes from the result lines, naming every build used; before the first game it shows the build the experiment was created on.
  - Summary (`stats.rs`), scored as analyze.py does (time caps, panics and errors unscored; turn and action caps count as no winner): each list's win rate with a Wilson 90% interval and average place, and the paired difference over pods where both games were scored, with the Agresti-Min 90% interval for matched pairs. That interval is closed-form rather than a bootstrap: the same results always give the same interval, it keeps a sensible width when few pods differ, and it agrees with analyze.py's bootstrap over templates to about a point at these sizes. The verdict reads "Probably better (+4 points, 90% interval +1 to +7)", "Probably worse (...)" or "Can't tell yet: run more games" (also with fewer than 10 paired pods). While it can't tell, `paired.settle_pods` projects the counted pods that would settle it if the difference and the share of pods where only one list won stayed as they are (normal interval for matched pairs, aiming a quarter point past the verdict's rounding; none under 2 points or past 20,000). Finished runs summarized before it get it once at startup. It goes by the interval as shown in whole points: better only when the low end reads +1 or more, worse only when the high end reads −1 or less, so the words never sit beside an interval that reaches 0. Progress has an ETA from the lab's recent pace: in whole minutes for admins, rounded up to 5 minutes for anyone else. The exact number of games queued ahead (anyone's) is shown to admins only, since it would tell other users about each other's experiments; the rounding keeps an ETA, the expected times and your own pending games from being combined into that number (an ETA still shows roughly how long the queue is).
  - `GET /api/lab/experiments` (own, newest first, 20 at a time with `limit` and `before`, each versus summary without its meetings since 2026-11-02), `GET /api/lab/experiments/{id}`, `GET /api/lab/experiments/{id}/pods` (every pod with its seats and both lists' games: how each ended, the tested list's place, turns, seconds), `POST /api/lab/experiments/{id}/cancel`, `POST /api/lab/experiments/{id}/more {games, seen_pods}` (more pods for a finished change, compare or solo run: the same seed's schedule continued past the pods played, the same frozen lists, opponents, limits and engines, a "both" run's Forge copies at the offset it was made with; one summary for old and new games; refused when the run's games came from another engine label than this server's or the Forge worker's, since those are never pooled; `seen_pods` makes a repeated request a no-op; its cost is a `lab_usage` row of its own, at most 4,000 games per engine in a run), `DELETE /api/lab/experiments/{id}`; anyone else's is a 404. Without the engine card data every experiment endpoint returns 503 "Simulations need the engine card data on this server".
  - `GET /api/lab/pace` (never a 503) says whether a new experiment can start and why not, the lab's threads, the games your own unfinished experiments still have to play, and the expected time for each size the page offers (100, 200, 400 games) after those. The pace behind it is seconds per game: from games finished in the last hour, else the mean length of the latest experiments' games spread over the threads. It counts everyone's games, so only admins get it exactly (seconds per game, its basis and sample, times in whole minutes); anyone else gets the times rounded up to 5 minutes, like their ETAs. The recent pace only counts games finished in the last hour, so a resumed experiment's older games don't slow the estimate (or the ETA).
- **Labels:** every simulated number travels with its run's engine, card data, runner, AI level, games and dates. The visible line names the engine, AI level, games and date; the card data and runner hashes sit in a collapsed Details under it (since 2026-10-19, as with plan hashes, commits and file names on the plan pages). It is shown apart from real-game stats. playgroup.gg numbers carry their own source and fetch date.
- **Pages** (`web/src/lab/`, the Lab tab since 2026-10-28 (it was a segment of Decks; `/decks/lab/...` links redirect, in the server and the app), with a sub-nav of Precons, Try a change, Compare decks, My runs and Datasets):
  - Precons (`/lab`): every precon with its simulated rank, strength and 4-player win rate as interval bars on fixed axes (log scale for strength, the line at average), games, and playgroup.gg's real-game rank in its own dashed column; search, colour (includes, exactly, within) and year filters and sorts in the URL. Phones get a compact list. The run label, the caveat naming the run's engine ("AI vs AI games on the phase engine: evidence about the simulation, not your table"; an imported Forge run says Forge), the analysis's own notes and a method note sit above it. Ranks are out of the run's own ranked decks (`ranked` on the run label), which can be more than the catalogue's precons, so the page says so when some ranks are skipped. Nothing is counted until the list is in.
  - Precon (`/lab/p/:id`): commander art (Scryfall art_crop at runtime, artist credited), the rating with its rank out of the run's decks, rank range and raw games, real games apart, best and worst one-on-one odds with a searchable full list, the decklist by type with the engine's partly implemented cards marked, "Make this a Yama deck" (one op id per precon visited: the page starts afresh on another precon) and "Try a change".
  - Try a change (`/lab/try`, `?precon=` or `?deck=`, or "Try again" state): a base (a precon, one of your decks at its latest version, or a pasted list), cards added from the card search (limited to the commander's colours by default) and cut by tapping the list, the live diff and 100-card count, the field and games with expected times from `/api/lab/pace`, then Run. Per-list errors from the server are listed. "Similar strength" from a precon with no rating yet (one added since the last rating run) asks for a precon to set the level, as for a deck. An unknown `?precon=` shows the precon search again, and the bare page link starts afresh.
  - Run (`/lab/runs/:id`): progress and ETA, polled every 5 s while it plays (and after a cancel until its last games are in); the verdict, the difference with its interval, "How the games count" in sentences (pods played, games that didn't finish and why, the pods left out, how many of the counted pods decide it, what "out of time" and "error" mean, and the pods that would settle an unclear one), "Add games" on a finished run (preselecting the size that should settle it, allowing for the pods lost so far), both win rates with Wilson intervals, the pod counts, the label (with the games played, out of those planned), the change and opponents, every game pod by pod (folded, loaded on opening); cancel, delete, try again.
  - A run with no scored game yet (cancelled at once, say) shows no results rather than empty charts; a cancelled run doesn't ask for more games, and its unplayed games read "cancelled".
  - My runs (`/lab/runs`): your experiments with status, headline and the same label (engine, AI level, games, date, with card data under Details), and your paired batch runs ("Batch runs", `/lab/runs/batch/:id`) with each comparison's verdict.
  - Simulation confidence (2026-10-20; commander-decks `scripts/sim/confidence.py` and `docs/lab/sim-blind-spots-2026-10-19.md`): the simulator misjudges some decks badly (phase's AI gives Omo's everything counters to opponents, so Tricky Terrain's numbers mean nothing). Such a deck carries a "sim unreliable" mark (`--bad`, sparingly) and a lesser warning "sim doubtful" (`--warn`) beside its name; hover shows the reasons, a tap opens them in a sheet (`lab/confidence.tsx`). On the precon table, a sort by a simulated number (rank, model win rate, strength) lists the decks it can't judge last under their own heading, so the top of the table is never a deck it is known to misjudge; other sorts leave them in place. "Hide decks the simulation can't judge" (`?h=1`) is off by default, so every precon stays listed and counted. A precon page with an unreliable rating leads its rating with a note and the reasons, fades the figures and points to real games; batch runs, a plan deck's "Three versions" and Lab tab mark unreliable versions and say "The simulator can't judge this deck yet, so these numbers say little about real games." "Try a change" judges a base by its precon, or by the rated precon on the same commanders, and warns before the run and beside its verdict.
  - Styles are in `lab.css`, on the Night table tokens in `styles.css` only, so a new token set restyles the lab with no edits there. Charts use one accent (`--text`) for what's measured, `--dim` for its comparison, hairline references, and text colours for every number. The Decks | Plans | Lab control is one component (`web/src/components/DeckTabs.tsx`, the shared `.segmented` pill) used by the Decks list, the plan pages and the lab pages.

- **Modes** (2026-10-22, `lab/experiments.rs` `Mode`, stored in the spec so no migration was needed; old specs read as "change"): **change** (as before), **solo** (the base alone, every pod once: `games` = pods, `pairing::schedule_solo`; the verdict compares its win rate with the no-edge share of 1/pod, `stats::solo_verdict`), **compare** (two whole lists on the same pods, the second as the "variant"; both stay out of the field) and **versus** (2 to 4 lists, ids `e0`..`e3`, at one table in pods of four with precons filling empty seats, or 1v1 for two; `pairing::schedule_versus` keeps a block of `pod` games on one seating and one set of fillers and rotates it a seat at a time, so every list sits in every seat; `stats::summarize_versus` gives win shares, who finished ahead of whom and game length). Solo and versus games use play order 2g, so the split-build replay never pairs them. A pick of fewer than three decks for the field (`my_decks`, `precons_ids`) is topped up: the picked decks sit in every pod (`FieldInfo.every_pod`, `pairing::templates_with`) and precons nearest in strength (else the strongest, else any) fill the other seats. `POST /api/lab/experiments/{id}/again {games, op_id}` replays a finished run's frozen lists and opponents with a new seed and the same checks and limits. Pages: "Try a change" makes Swap the main gesture (a picker under the card with the plan's swaps and free spares first, then the card search with owned counts), keeps unpaired adds and cuts, shows the Changes panel with the count and colour and singleton notes, offers the plan's next list or chosen plan swaps when the base is a plan list or a deck a plan is linked to, and with no swaps offers "Run as it is". Run never sits silently disabled: the reasons show beside it, each with a link to the step that fixes it. "Compare decks" (`/lab/compare`) has the compare and versus modes; the run page and My runs speak each mode's language.

### Lab execution targets (2026-10-27)

Bryan approved three execution targets: saget, his laptop, and GitHub-hosted Actions. Saget owns
the queue and results; external workers claim frozen work and upload over authenticated outbound
HTTPS. The opt-in admin Phase pilot (`lab/remote.rs`, migration 0033, `tools/lab_worker.py`) uses
durable, expiring leases with stale-upload fencing and whole-pod validation/commit. Worker keys
are target-specific and owner-scoped. Native laptop and Linux isolation policies remain explicit;
source, engine and card data must match. Existing runs retain the built-in worker and Forge keeps
its existing separate worker. Explicitly routed Phase runs are excluded from the built-in dispatcher.

Auto selects compatible, online, ready workers using measured pace; it does not provision an
offline worker. Comparison copies are diagnostic and never affect deck ratings. The manual-only
Actions workflow reuses a hash-verified Linux executable and engine export from the server, avoiding
a cold Rust build per batch. GitHub work admission requires a positive minute reservation; actual
account spending controls and authorized workflow dispatch remain separate. This is local source
implementation until checked, published, deployed and witnessed. Contract, controls, platform limits
and operating steps are in [lab workers](docs/lab-workers.md).

### Lab runs on your own machine (9 December 2026)

Bryan, with a 32-core build host newly reachable: "set up the longer, heavier runs on that
computer instead of the other server because it's a lot faster." Asked how, he chose: his runs
go there automatically whenever its worker is online ("Prefer it, and clean up after the jobs"),
one scoped worker key on that machine, 16 games at once, always on.

- **Routed at creation.** The pilot routed a run only before saget's worker started it, which in
  practice meant pausing saget's lab. Now an experiment's route is decided in the transaction that
  stores it: an admin's run goes to their own-machine workers when one asked for work in the last
  two minutes (`runner`: auto, the default; saget; workers). Other accounts' runs never leave
  saget, since worker keys see only their owner's jobs.
- **Given back when quiet.** A routed run whose owner's workers leased, finished or held nothing
  for ten minutes returns to saget, its open leases fenced. A stopped or broken worker therefore
  delays a run by ten minutes instead of stalling it.
- **Built at lease time.** A routed job stores no copy of its decks until it is leased and drops
  it once its result is stored: a 19,000-game run would otherwise have stored about four deck
  lists per game in the database.
- **Slots and deploys.** One machine runs many worker processes under one key, sharing one
  downloaded runtime; the scheduler treats a key's idle slots as one machine. A long-running
  worker follows each deploy by checking the server's runtime and swapping in the new one.
- **The key stays on the machine.** The worker makes its own key and the server registers only
  its SHA-256 (`yama-server user worker-key`), so no secret crosses chat, SSH or the agents.
- **Not changed:** Forge stays on saget's Forge worker; LLM pilots stay on saget; results keep the
  runner label of the machine that played them (`.../worker-rss-2048m-v1`), so builds are never
  pooled silently. Contract and operation: [lab workers](docs/lab-workers.md).

### Public precon reference (2026-10-27)

**Landing discovery (2026-10-27):** the signed-out `/` view presents Precons and the MCP guide
as primary public destinations, with a methodology link and a separate account-feature overview.
`web/src/pages/Landing.tsx` wraps the existing sign-in controls; public links use full document
navigation to their server/static pages. On phones discovery comes before sign-in, with a
header link to the form. OAuth and private deep links use a focused sign-in view
with public navigation. Authentication, signup eligibility and private routes keep their existing
server checks. Runtime Scryfall art retains its artist credit and overlay wash.

**Signed out, the usual app (Bryan, 2026-11-01: "more centric on not having to log in"):**
nobody has to pick "without an account" any more. Signed out, the app opens with its normal
nav: the Table page and the life counter as before (the guest slot, nothing uploaded), Cards
searching through `GET /api/guest/cards/search` (the card page shows what the search returned;
printings, prices and copies need an account, since `/api/cards/:id` does), and What's new. Every
other page in the nav is wrapped in `RequireAccount` (`web/src/components/RequireAccount.tsx`),
which shows what the section keeps and the sign-in controls in the page's place, and the page
itself once signed in, at the same address. The laptop rail's foot is a Sign in link. The landing
page with the sign-in controls moved from `/` to `/signin`, which returns to its `next` (a path on
Yama only) once signed in. Full-screen pages that need an account (an app asking to connect, an
online game, a table on the server's relay) still put the focused sign-in view in front. The
server's checks are unchanged: this only stops the app hiding everything behind sign-in.

**One header and footer on every public page (2026-11-11; the header became the app's tabs on 12 November, see [Navigation frame](#navigation-frame-2026-11-12)).** The precon and commander reference,
shared decks, profiles and plans, the static pages (`/about/`, `/privacy/`, `/tos/`,
`/delete-account/`, `/docs/mcp/`) and the sign-in page had six different frames. There is one now:
the wordmark (home), Precons, Commanders, MCP guide, About, and Open Yama (Sign in on the sign-in
page); the footer has About, How we rank, Help and contact, Privacy and Terms above the rights
notice. `server/src/public_page.rs` (`site_header`, `site_footer`, `SITE_NAV`, `SITE_FOOT`) renders
it for the server's pages. The static pages under `web/public` are plain files, so each carries a
copy of that markup and a Rust test compares every copy with what the server renders; the sign-in
page builds it from `web/src/components/siteFrame.ts`, which a web test compares with the Rust
tables. The styles are one file, `web/public/site-frame-v1.css`: static pages and the app link or
import it, and the server compiles it into its content-addressed stylesheet. It is linked by name,
so a change an already-cached page could not use gets a new name (`-v2`). On phones the header is
two rows (wordmark and button, then the four places) so no link wraps. The text pages share
`web/public/site-prose-v1.css`.

Bryan wants some information available without signing in, starting with stock Commander precons and their simulation rankings. An experimental meta ranking combines the existing real-game evidence with explicitly published simulation sources; commander rankings are deferred. This changes the original private-app-only product scope, while the repository and every user's personal data stay private. Public pages remain free and keep the unofficial notice and runtime Scryfall images with art credits.

`server/src/public_precons.rs` and `public_precons/html.rs` implement `/precons`, `/precons/:slug`, `/precons/methodology`, stock-list downloads, `/api/public/precons` and its detail route, and a public-only sitemap. The pages are server-rendered HTML with GET form filters; they do not load the private React app or depend on `/api/me`. Their design uses the Night table typography, wordmark, pill controls, credited runtime commander art, interval graphics and compact mobile comparisons. Stable self-hosted font assets are copied from the same Fontsource dependencies during web dev/build; no card art is bundled. Public HTML references a content-hashed stylesheet URL computed from both shared tokens and public CSS. Only the matching immutable asset is served; the legacy stylesheet URL remains compatible. This prevents long browser/CDN CSS caching from pairing new markup with older layout rules. The HTML catalog is paginated at 24 decks; public JSON remains complete. Public reads use dedicated typed projections and explicit published snapshots (migration 0031), with ETags, bounded caching and per-address limits. `owner_id IS NULL` still means shared inside the app; it is not automatic publication consent. Personal decks, collections, plans, experiments, mixed private/public tournaments, advisor conversations and account data remain authenticated and owner-scoped. Creating a deck or starting a simulation still requires Google sign-in and the existing limits.

Publication is a deliberate CLI action (`publish-precons MANIFEST`), validating a global four-player stock benchmark against the operator-supplied original index/lists, catalog membership, commanders, build labels and analysis consistency. Reviewed labels and public notes are separate from raw summary text. The snapshot survives later run imports/deletion; a changed stock list loses its old rating. `withdraw-precons` removes the current public ranking while leaving the catalog. Missing results/prices remain missing. Source and price caches have their own dates; no new scraper is enabled. A manifest may reference one additional reviewed comparison manifest, validated in the same transaction. At most one run per engine family contributes, so overlapping Phase runs cannot add votes. A rejected comparison preserves the previous publication; withdrawal removes all published engines together. Older single-source snapshots remain readable.

The experimental `common-cohort-percentiles-v1` meta rank is computed before display filters on stock lists with at least 20 real-game records and 20 appearances in every published engine, with a minimum of four eligible decks. Each source is re-ranked within this common cohort using average-rank percentiles; fitted simulation strength and four-player-normalised real win rates are the inputs. Real-game ordering gets half the score; the mean engine ordering gets half. This is a declared editorial consensus, not validated predictive weighting. Missing evidence stays unranked, tied scores share a rank, and confidence warnings remain visible without affecting cohort selection or weights because they can already use real-game residuals. No blended win probability or meta confidence interval is claimed. Meta scores use the current dated real-game cache and can change after a source refresh; simulation snapshots remain immutable. Phase, Forge and human win-rate evidence retain their separate fields, dates and intervals. Different original simulation fields remain a limitation even after common-cohort re-ranking. Legacy summaries carry an index date rather than per-game list hashes, so operators must preserve the real original inputs and rerun/reanalyse when those are unavailable.

Bryan also requested “all rights reserved” (2026-10-27). The shared site notice reserves rights in Yama’s original software, written analysis and presentation, while preserving third-party ownership and the unofficial Wizards notice; `/tos/#rights` explicitly excludes ownership claims over facts, game rules, ideas, card lists and third-party material. The notice appears on public pages, sign-in, the app shell and the existing static information pages. Public pages bypass account/view-as resolution and are excluded from the service worker’s private offline-shell cache.

Operating steps, source research and the path to a combined ranking are in [docs/public-precons.md](docs/public-precons.md). These are source implementation facts; publication/deployment and live verification are separate actions.

### Sharing and deck configurations (2026-10-28)

Bryan (2026-10-28): "I want to send my friends the decks I have ... mark all my stuff as public and then share my profile and just generally make the site a bit more open", with a handle you choose (his is saget), the collection shareable too, and a deck's builds ("Riders of Rohan" and its stock and after-prints lists) as a first-class, collapsible thing. Code: `server/src/sharing.rs` (+ `sharing/html.rs`, `sharing/tests.rs`), migration 0035.

- **Opt in, never by default** (superseded for new accounts' decks by [Public by default and the navigation](#public-by-default-and-the-navigation-2026-11-12), 12 November 2026; shipped that day. It stays the rule for existing accounts until they answer the one-time question, and for collections and wish lists). Every existing deck and collection stays private. `decks.visibility` is `private` (only the owner), `link` (anyone with `/d/<share_token>`) or `public` (that, and listed on the profile). `users.new_deck_visibility` is what a new deck starts as (`create_deck_in` reads it), so someone can choose "public" once; "Make all my decks public" (`POST /api/me/sharing/decks`) changes every live deck. `users.collection_public` adds the collection to the profile. Settings and a library of already-shared decks and research/build notes live at `/sharing`, reachable from the app-wide Sharing / Precons / Commanders links and Decks sections. Your name in the laptop rail opens the private `/profile` page; the app-wide Your profile link makes it reachable on phones too. It brings together collection, wish list (Get the cards), decks, plans, sharing/trades and playgroup links, with account settings below. The public profile has prominent view/copy actions and links to the collection and wish list only when shared. Without a handle it links to setup; navigation never changes visibility. Playgroup keeps a profile/account link at the old `#sharing` anchor. The library lists every shared configuration separately, offers public-page and copy-link actions plus owner editing links, and changes no visibility on navigation. Public destinations use full document navigation to the server-rendered pages. The Sharing library loads as its own lazy area with a Sharing stand-in, following the app loading model. Settings live on that Sharing page; each deck's Share sheet sets its own visibility and resets its link (`POST /api/decks/{id}/share-link`, a new random token of about 92 bits, so every old link ends).
- **Who can see a new deck, and the one-time question (12 Nov 2026).** The save step of adding a deck offers Public, Link only and Private; `POST /api/decks` takes the choice as `visibility` and stores it as `users.new_deck_visibility` in the same transaction, so it is remembered. A first public deck asks for a handle there and in its Share sheet; without one it is public by link and joins the profile when a handle is chosen. An account from before public-by-default (`users.public_listed_at` NULL) is asked once, on the Decks page and from Sharing settings, never while an admin views as it: "Yama decks are now public by default. Make yours public?" `POST /api/me/sharing/public-default` `{new_decks, existing, public_decks}` answers it in one transaction: either answer sets `public_listed_at` and what new decks start as; `existing` is required and is `keep` (no deck changes), `public` (every live deck, only beside public new decks) or `link` (the account's live public decks become link only, so none is listed). An account that has public decks must choose what happens to them, because answering lists them. `public_decks` is how many public decks the person was shown: an answer about another number than the account has now, and a second answer, are refused (409) and change nothing. The dialog sends the answer before a typed handle, so a new profile never lists decks the answer makes link only.
- **New accounts start public (12 Nov 2026, after report and takedown).** The three places that make an account (`auth.rs`: Google sign-up, `add_local_user`, `upsert_user`) write `new_deck_visibility = 'public'` beside `public_listed_at` for a new row only; an existing account keeps its setting until its owner answers the question. A deck made by the save step, a precon copy, a Mythic deck import or an assistant's `save_deck` reads the account's setting (`create_deck_in`). The ones without the save step's choice say what the deck starts as: `save_deck` writes "Who can see it" into the staged change and keeps that visibility in the change's payload (`sharing::who_can_see`), and the Mythic import page says it before Apply. The deck page's Share button names the deck's state ("Share: public"). A deck Yama makes from a collection box (the Mythic Tools collection import) or from a plan's list always starts private (`decks::create_private_deck`): there is no step where the person chooses, and the list is collection or plan data. An assistant's Apply takes the less visible of the staged visibility and the account's setting at Apply, so tightening the setting is never overruled by an older proposal. Pages that save without the choice (the Mythic deck import, the Lab's precon copy) say what the deck starts as and wait for the setting; Check a deck's save shows the choice itself and saves nothing until it is pressed.
- **Reports, takedown and the public text filter (2026-11-12, `server/src/moderation.rs`).** Public by default puts decks in front of people who don't know their builders, so moderation ships before the default changes. **Listed publicly:** `users.public_listed_at` (migration 0083) records when an account took on the wider meaning of "public" (Browse, commander and precon listings, the sitemap, search engines); accounts made from 12 Nov 2026 have it from sign-up, older ones stay NULL, and so on their profile only and `noindex`, until their owner answers the prompt. `sharing::LISTED` / `sharing::deck_listed` is the one condition every listing asks: public, live, not taken down, owner not turned off, with a handle and `public_listed_at`. **Reports:** every shared deck and profile page has a Report link to a form the server draws (`/d/<token>/report`, `/u/<handle>/report`; `sharing/report.rs`), no account or script needed. It posts to `/report` with the token in the body, so no share token reaches the write log, and comes back to the form's page with a thank-you. `content_reports` (migration 0085) keeps the page's owner, the deck, one of five reasons and up to 1,000 characters; nothing about the sender. Five an hour per address (every report its sender is thanked for, stored or not, so the limit never says whether a page was reported before) and 120 stored an hour for the server, admitted one at a time so reports arriving together cannot pass a limit before any is counted; at most 20 open per page, an identical open report stored once. Reports about an account's pages go when the account is deleted; a deck its owner deletes is only archived, so its reports stay for the admin. **Takedown:** in Admin, Moderation (`/api/admin/moderation`, admins only) an admin dismisses a report or takes a deck down with a reason. A takedown covers the deck's family (the main deck and every configuration, which share its name and most of its list), whichever of them was named: each becomes private with `decks.taken_down_at` set to the takedown's time, a configuration made afterwards starts with it too, and `deck_takedowns` records, against the main deck, the admin, the reason and the widest visibility the family had; their open reports resolve with it. While it stands, `PATCH /api/decks/{id}` refuses any visibility but private (the owner sees the reason there, and only there), "share all" skips the decks, and `shared_deck`, `profile_decks`, the signed-in profile list and `LISTED` skip them whatever their visibility says. Restoring lifts the lock from every deck that carries that takedown's time; they stay private until their owner shares them again. The lock is on those decks: a fresh import of the same list is a new deck, a shared plan that carries the list is not covered, and an account that keeps coming back is turned off in People. Deleting an account removes reports about its pages and takedowns of its decks; what it decided as an admin stays without it. **Text filter** (`moderation/text.rs`), applied where public pages are drawn (`shared_deck`, `profile_decks`, the signed-in profile deck list), never to what is stored: a short list of slurs and threats, matched as whole words after folding case, accents, digit spellings and invisible characters, shows as `***` in deck names, descriptions, configuration labels and the plan titles on a profile; choosing a handle that contains one is refused (looking one up is not, so a handle someone already has keeps working). Ordinary swearing, and words that are also ordinary words, names or numbers somewhere, are left alone to keep false positives low. Links in a public deck's name and description show as `[link removed]` (a scheme, `www.`, a host with one of a few endings that are not everyday words, or any host followed by a path); a deck shared by link keeps its links. Shared plans (`/r/<token>`) are opt-in documents with their own sources and are not filtered beyond their titles on a profile.
- **Browse (2026-11-12, `server/src/sharing/browse.rs`, `web/src/browse/`).** `/decks/browse` in the app, open to everyone signed in or not, lists the decks that are listed publicly (`sharing::LISTED`), newest saved list first, 24 to a page: search by deck or commander name, filters for commander, colors the deck includes (C alone: colorless), declared bracket and "started from a precon". A tile shows the name (through the public text filter), commanders, colors, the commander's art with its artist credited under the grid, the declared bracket, the card count, the builder's handle and the precon; it opens the deck's server-drawn page `/d/<token>`, and "Save a copy" starts the import as before. `GET /api/public/browse` reads no account and returns nothing of one but the handle. What a tile shows of a list is read once per deck version and kept (`deck_version_faces`, migration 0086; versions never change, so a row is read again only after a week, for card data and precon list changes); whether a deck is listed is asked of the live tables on every request, so a deck made private, taken down or archived, or an account turned off, leaves the listing at once. A deck's configurations are listed under their main deck's page, not as tiles of their own, unless the main deck isn't listed. "Started from a precon" is worked out from the list, since Yama never recorded where a deck came from: the precon with the most of its own cards (basic lands aside) still in the list, if that is at least half of them.
- **Listings and indexing (2026-11-12).** A precon's page shows up to six listed public decks that started from it, with a link to the rest in Browse, and each commander on the ranking carries a count of listed public decks that links into Browse (Yama has no per-commander pages). A deck's server-drawn page drops `noindex` and names its canonical address only when the deck is listed publicly (`sharing::deck_listed`); listed decks are in `/sitemap.xml`. Link-only decks, the decks of accounts that have not answered the one-time question, profiles and downloads stay `noindex`. `/robots.txt` and `/sitemap.xml` are server routes with their own content type and cache header, so a missing static file can never be answered with the app's page and cached. The assistant tool `browse_public_decks` reads the same listing with the same filters and returns only what a tile shows.
- **A shared deck's printings (2026-11-12).** Which printing of a card someone owns is collection data, and the collection is opt-in. A shared deck's page and exports name the printing the deck itself names (an import's chosen printing), else the default paper printing. The owner's own copies name a card's printing and finish only when `users.collection_public` is on and the account has a handle, so the collection really is shared on a profile; a proxy never does, whether it is a copy or a printing the deck names for a proxy; and the copy is picked in one fixed order, not by the deck's box (`sharing::shared_deck`). The owner's own deck page and exports still use their copies. A list that names its own printings (a Mythic Tools deck import, a pasted export) keeps them: those belong to the deck.
- **Handles, not names.** A profile is `/u/<handle>`: 3 to 30 of a-z, 0-9, - and _, starting with a letter, stored lowercase, unique, a short reserved list refused. Without a handle there is no profile; link sharing still works. Pages never show the Google display name (often a full real name) or email.
- **A separate public projection.** Shared pages are rendered by the Rust server before the app's sign-in gate, like the precon reference, with its stylesheet, notice and Content-Security-Policy. They read only: a deck's name, current card list, the printing its exports name (the import's chosen printing, else a paper printing; the owner's own copy names it only when their collection is shared on a profile, and a proxy never does: see "A shared deck's printings" below), commander art with the artist credited, declared bracket, the date of its current list and its *public* configurations (a link-only configuration is never listed from another deck's page); for the collection, real (non-proxy) copies grouped by printing, finish, language and condition. Never prices paid, notes, containers, proxies, ownership counts, versions' notes, plans, games, playgroups or account details. Private, archived and unknown decks and disabled accounts are the same 404. `sharing::tests` checks this from a signed-out client.
- **The deck page, in public (2026-10-28).** Bryan: "make sure the deck view is as similar as possible to the one inside the actual Yama app", with the reasons and brackets. A shared deck page shows what the app's deck page shows about the list, from what's stored (viewing never starts a check or a run): Commander legality with its problems, the declared bracket beside Yama's starting suggestion from the version's stored Commander Spellbook check, why, and the Game Changers, mass land denial, extra turns and combos behind it; stacks of card images or a list (two radio buttons and CSS, no script); deck stats (`server/src/deck_stats.rs`, the counting rules of `packages/core` deckStats, shared with the MCP analysis); the list's market value; and, only if the owner turns on "Show simulated win rates on shared decks" (`users.share_lab_results`, migration 0038, off by default: sharing a deck isn't consent to publish plan results), the newest paired lab run of the deck's plan (`lab::paired_for_plan`, as `web/src/lab/paired.ts` finds it), limited to the lists this deck and its listed configurations stand for (a main deck is "now", "stock" is stock, "after prints" is after): raw simulated win rates with intervals and their paired differences, labelled as AI pods, not a forecast. No run names, other lists, plan swaps or real games. The shared HTML pieces (escaping, headers, identity pips, card lines and stacks, these sections) are `server/src/public_page.rs`, used by the precon pages too. On wide screens both the app's deck hero and the public heroes contain Scryfall's full art composition in a window on the right capped at 626 pixels, washed into the page on the left, instead of stretching it soft across the screen.
- **The Considering list (maybeboard, 11 Nov 2026).** Cards a deck's owner is thinking about are kept with each saved version in `deck_versions.maybe` (migration 0081: a JSON array of `{oracle_id, name, qty}`, NULL for none), not as a fourth board in the version's `cards`. So everything that reads a deck's list (legality, stats, prices, ownership, exports, games, the lab, the MCP, shared pages) leaves them out without knowing about them, and `Board` keeps its three values. Only two things touch the column: `GET /api/decks/{id}` returns `maybe` (each card with its facts and what you own, nothing else), and a save may send `maybe` (`PUT /api/decks/{id}`, `POST /api/decks`): present replaces it and an empty list clears it, absent keeps the deck's own. Every other way a version is saved (a scan, an agent's staged change, a plan's swaps, restoring an older version) copies the current version's list forward in the INSERT itself (`insert_saved_version_in`). In the editor the text stays the source of truth: the list is a section under a "Considering" (or "Maybeboard") heading, which the import preview already reads (`maybe: true`); `toSave` now sends those lines as `maybe` where they used to be saved as sideboard cards. A save writes the version and its list in one transaction. A new list made from a deck (`new_configuration`) starts with the deck's list, and `POST /api/decks` with `text` files a Considering section there too (`split_considering`); `parse_list` itself still reads the heading as the sideboard for the callers with nowhere else to keep it (the MCP's saves, lab lists, the command line's `import-decks`). In the editor a text with no Considering section at all (a chosen file, a pasted list) sends no `maybe`, so the deck keeps its list unless the person unticks "Keep the deck's Considering list"; a section that is there, even empty, is the deck's word. The list is kept per version but shown and restored per deck: restoring an older version keeps the current list. A shared deck's page doesn't show it.
- **A deck's description (11 Nov 2026).** The owner may write a short text about a deck (`decks.description`, migration 0078; plain text, 2,000 characters, control characters refused; `PATCH /api/decks/{id}` with `description`, null or blank clearing it). It is the one piece of free text besides the name that a shared deck carries: the deck's shared page shows it under "About this deck", HTML-escaped with paragraphs and line breaks and nothing else, and the sheet it is written in says "Shown to anyone who can see this deck" with the deck's sharing as it stands. Nothing is ever copied into it: a version's note stays private. It shows on the deck's own page only, not the profile's deck list, the copy API or a download.
- **Exports for friends.** `/d/<token>/{names,moxfield,arena}.txt` match `packages/core/src/deckExport.ts`. So do the deck page's other formats (11 Nov 2026), folded under "More formats" on the page: `/d/<token>/archidekt.txt`, `mtgo.dek`, `cockatrice.cod` and `csv.csv` (`sharing::export_file`), each with its own media type and file name. The Magic Online and Cockatrice files keep the commander in the sideboard and leave the deck's own sideboard out; cards go by name, since Yama has no Magic Online catalog numbers. The collection page reads one page of lines (200) from the database and searches there (`sharing::shared_collection_page`: a name match anywhere, ignoring case; an ASCII search is SQLite's `LIKE`, and one with other letters, which `LIKE` doesn't fold, is matched against the collection's card names first), since anyone can open it without signing in; the want list's cache key counts the owner's applied ops and lists their containers instead of reading every copy. The downloads read the whole collection. The collection downloads as `collection.txt` (Moxfield-style lines) and `collection.csv` (Count, Name, Edition, Collector Number, Foil, Condition, Language; condition and language, the two columns a client or an imported file chose, get the game export's leading apostrophe when a spreadsheet would read them as a formula). "Save a copy in Yama" opens `/decks/import?shared=<token>`, which reads `GET /api/public/decks/<token>` (the only new public API, exempt from view-as like the precon API) and goes through the ordinary import and its limits.
- **Fresh, not cached.** Shared responses send `Cache-Control: private, no-cache` with an ETag, so turning sharing off takes effect at once, plus `noindex` (header and meta) and no sitemap entry, except for a deck that is listed publicly, which since 12 November 2026 is indexable and in the sitemap ("Listings and indexing" above). Reads count against the public reference's 120/minute per address. The service worker leaves `/u/`, `/d/` and `/r/` out of the app-shell cache. On deployment, the public hostname must let `/u/`, `/d/`, `/r/` and `/api/public/decks/` through without Google sign-in, as for `/precons`.
- **Research notes (2026-10-31).** Bryan: make suggestions for a friend's decks "that I can then link to him", and "make it so that these suggestions can be public so I can share them with other people too." A research note (`research_reports`, migration 0045) has the same `visibility` and `share_token` as a deck: private by default, `/r/<token>` when shared by link, also listed on the profile when public, a new token on Reset link, both kept when the note is refreshed. The pages (`server/src/sharing/research.rs`) render an allow-listed projection of the document (`deck_research::public_view`): the guide, builds, swaps with reasons, pilot notes and full lists, never review answers, ownership, acquisition evidence, scenarios, `method` (acquisition rules and price ceilings live there) or fields added later; free text in the fields shown is published as written, and the Share panel tells the owner to read it first. Card images come from Yama's card data by name; a name it doesn't know stays in the list and is named under it. The owner shares from the note page or, on the server, `yama-server research share`. The service worker and dev proxy leave `/r/` to the server, as `/d/` and `/u/`.
- **Looking for, and trading with friends (2026-11-08).** Bryan: "all the cards that I'm looking for to have a public buy list that I can send to my friends. Then maybe we can compare collections to see what each other has." `users.wants_public` (migration 0072, off by default; Sharing settings, "Show what I'm looking for on my profile") puts the shopping list on the profile at `/u/<handle>/wants`, with `wants.txt` ("1 Name" lines, needed first). The list is the store trip's (`plan::trip::trip_wants`: planned buys without an order, proposals they said they want, cards added by hand, the real-card wishlist; never an undecided proposal), one line per card (by oracle id, under the card's own name), cached per owner on the plan bundle's key (`bundle::rev`) so a visit never reloads the bundle, grouped into "Looking for" (needed) and "Also on the list"; each card shows only its name, copies, and its dated cheapest non-foil market price (a missing price says so, never $0). Never which deck it's for, what it replaces, why, stores, rules or price limits. Code: `server/src/sharing/wants.rs`. **Compare** (`/sharing/compare/<handle>` in the app, `GET /api/sharing/compare/<handle>`, signed in, counted with the handle lookups, and Claude's `compare_with_friend`): the cards on their shared list you own real copies of (with how many are in deck boxes), and the cards on your shopping list in their shared collection, with printings, finishes and conditions as their collection page lists them. It reads only through those two public projections, each only when that person turned it on, against the viewer's own data, so it exposes nothing their pages don't. The profile, the want list and the Sharing page's "Trade with friends" link to it; signed out, the app's account gate asks to sign in first.
- **Want-list completeness and inventory (2026-11-09).** The want list is separate from the store trip: missing real copies across saved main decks and approved buy/print upgrades contribute automatically, with configurations excluded and real collection copies allocated once across deck targets. Purchase/order marks do not prove ownership; cards remain wanted until their real collection copies are recorded. Manual wishes and the real-copy wish list remain. Search and collection filters use a compact aligned card list; dated per-card market references replace misleading large headline totals. Unapproved upgrades appear privately to the owner by default; the opt-in `users.wants_include_pending` setting (migration 0073, also on the want-list page) adds their card names and quantities to the public list, labelled as pending. This never approves a plan or enters the shopping trip. Public HTML remains account-independent; `/api/sharing/wants/<handle>/owned` returns only the viewer's real copies, proxies and counts in deck boxes, plus pending card names only to their owner, with `private, no-store`. Public list cache keys include collection changes. Private overlays clear on page restore and account changes.
- **Configurations.** `decks.parent_id` points a configuration at its main deck (same owner, one level: a configuration can't have configurations, `check_parent`), and `decks.configuration` is its label ("stock"; on a main deck, the name of its own list, else "Current"). Each configuration is an ordinary deck with its own versions, games, plan link and sharing. The deck library shows one tile per family; the deck page has a configuration switcher that keeps the current configuration on screen while the next loads (and starts loading on hover) and "New configuration" (`POST /api/decks/{id}/configurations`, idempotent by `op_id` through `applied_ops`, copying the current list and chosen printings and the source deck's visibility, never the more open default for new decks). Deck settings moves a deck under a main deck or out again. **Deleting (2026-11-08).** Bryan: "make sure there's a way to delete decks and configurations both in the UI and through the MCP and make sure it's obvious how to do it." The deck page's More menu ends with "Delete deck", or "Delete configuration" on a configuration opening a sheet that says what goes; a main deck with configurations asks whether to keep them as decks of their own (the default) or delete them too (`DELETE /api/decks/{id}?configurations=true`). A delete is an archive (`decks::delete`): the deck leaves the list and its share link 404s, its versions stay so games already played keep their record, and account deletion removes them. **Creating through the MCP (2026-12-03).** An assistant couldn't save a deck's Bracket 2, 3 and 4 builds as configurations: `save_deck` only makes a standalone deck. `new_configuration` stages the deck page's New configuration (change kind `new_configuration`); the web route and the apply share `decks::create_configuration_in`. It pins what was reviewed: the version it copies (applied even if the deck moved on, since versions never change) or a complete validated list of its own, and refuses a label the deck already has, when staged and again inside the apply's transaction. By either path, a deck carrying a takedown that isn't its main deck's (a configuration moved under another deck since) can't be copied: a copy carries one mark, its family's, and `moderation::restore` frees decks by mark. A copy made while its family is taken down carries the family's mark and starts private, so lifting the takedown never shares it without its owner. Two takedowns of one owner's decks stamped in the same second can still be confused by restore, which this doesn't change. The MCP `delete_deck` stages the same delete (change kind `delete_deck`, Suggested changes shows "Delete" instead of Apply); with `configurations` it pins the configurations named when staged and refuses to apply if they changed. Migration 0035 grouped existing "Name (label)" decks beside a live "Name" of the same owner, keeping their names. Ask Claude and the MCP `overview` name each deck's configuration and sharing.

### Review, installed decks and the Lab tab (2026-10-28)

Bryan (2026-10-28): Review "shows reviewing of stuff but a lot of them act like they're already
reviewed. Then I go into them and I haven't reviewed them"; installed status: "We should definitely
store them on the actual decks themselves. There should be the one that's currently implemented,
and then there should be an easy way to swap back to other versions of the deck."

- **Review is one to-do list.** The cause: Review listed every live swap, planned and proposed, and
  its deck chips and "Not decided" filter counted planned swaps without an answer (Riders of Rohan:
  46 planned, 7 proposed), while the overview and deck pages counted only unanswered proposals.
  Planned swaps showed "Open" next to answers imported from commander-decks. Now `reviewItems`
  puts each item in a section (`reviewSectionOf`): proposals with no decision ("Waiting for your
  answer") first, then answered proposals, then swaps already in the plan, the last two closed. A
  note or cut alone doesn't answer. One sentence at the top says what an answer does: want means an
  agent moves the swap into the plan; unsure and don't want keep it out and agents read the note.
  On laptops an answer moves on to the next proposal waiting. The MCP `review_queue` and `plan_deck`
  list proposals the same way (waiting first, answered after); since 2026-11-11 `review_queue`
  lists the waiting ones a page at a time and only counts the answered ones unless asked.
- **Installed comes from the deck** (`server/src/plan/installed.rs`). A plan deck's Yama deck is the
  main deck of its linked deck's group (a link to the "stock" configuration still reads the main
  deck, the list in the box), else the one live main deck with its name. A planned swap is installed
  when that deck's current list has more copies of the card in than stock and fewer of the card out
  than stock (none, if stock never had it), so basics and owner changes work. The bundle carries
  `swaps[].deck_installed` and `decks[].yama_deck`, its key includes the owner's newest deck change,
  and `installedState` uses it before ticks and `upgrade` (kept as the fallback with no deck, and
  for `skipped`). The plan's tick becomes "In the deck" or "Not in the deck yet" with a link to the
  deck. The MCP `plan_deck` and Ask Claude say which deck they read.
- **Switching lists.** The main deck's page says "This is the list in your deck" and lists its
  configurations with "Put this list in the deck"; a configuration's page says it is a saved list.
  `POST /api/decks/{id}/use` with `from` (a deck of the same configuration group) or `version` (one
  of the deck's own versions, History's "Restore this list") saves that list as a new version,
  idempotent by `op_id` (`applied_ops`, kind `deck.use`); the replaced list stays in History. The
  source's chosen printings fill only cards the deck has no printing for.
- **The Lab tab.** The Lab is a top-level tab (`/lab`, rail and phone bar, seven tabs on phones);
  `/decks/lab/...` redirects (308 from the server, `OldLabRedirect` in the app).

### Open sign-up (2026-10-20)

Bryan (2026-10-20): "we can also open up signups to anybody. I don't really care as long as it's secure with Gmail, that is, not with the username/password." Built behind `YAMA_OPEN_SIGNUP=1`, off by default, so nothing changes until it is set. Operating steps (publishing the Google consent screen, `YAMA_TRUSTED_PROXIES`) are in deploy/README.md.

- **Who gets in** (`server/src/auth.rs`): a Google ID token signed by Google (RS256 only, keys from Google's JWKS) for one of our client IDs, with `iss`, `aud`, `exp` and `sub` all required (jsonwebtoken only insists on `exp` by default, and skips the issuer and audience checks for a token that lacks them) and `email_verified` true (the old string form "true" is read too). With the flag off the email must be an admin's or invited, as before. With it on, anyone may make an account. An account is tied to its Google `sub` on first sign-in: a different Google account with the same email is refused (a recreated non-Gmail account can't take over), the same `sub` under a new email is the same account, and open sign-up never gives a Google sign-in an existing account that was made another way (password, Cloudflare Access, dev login) unless that email is invited. Unknown key ids refetch Google's keys at most once a minute. Cloudflare Access is unchanged (its policy is the invite list); its tokens now must carry `exp`, `iss` and `aud` too.
- **Limited accounts:** `User::limited` is computed on every request, not stored: a Google-linked account that isn't an admin, has no command-line password and isn't on the invite list (`auth::limited_sql!`). So inviting someone lifts the limits at once, withdrawing an invite applies them, and accounts made by Cloudflare Access, dev login or `user add` are never limited. While the flag is off, a limited account's sessions and script keys are refused (`may_use_yama`), so turning open sign-up off shuts out everyone who came in through it without touching their data.
- **Disabled accounts:** `users.disabled_at` (migration 0009), set by `yama-server user disable EMAIL` or an admin in Admin, People (`/api/admin/users`, `/api/admin/users/{id}/disable|enable`; not yourself, and another admin only from the command line). Disabling deletes the sessions; every sign-in path, `CurrentUser`, script keys and Cloudflare Access refuse the account; the lab worker skips its experiments until it is enabled. Open WebSockets (a live online game, a shared table) aren't cut; they end at the next reconnect.
- **Rate limits** (`server/src/limits.rs`, in memory, per process; per-account ones skip admins): sign-in 10 tries per 10 minutes per client address and per email (Google and password together, checked before any token or password work); card search 120 a minute and name lookups 300 a minute; the offline card bundle 10 an hour; join codes for playgroups and online games 20 per 10 minutes; new playgroups, guests, renames and new join codes 60 per 10 minutes; Mythic CSV and plan imports 60 an hour; deck creates, saves and parse previews 120 per 10 minutes; new online games 30 an hour; table and logged game saves 1,200 per 10 minutes, of which games new to Yama 120 (a phone sends its game again with each batch of taps, so only new ids meet the smaller number); copies of shared plans 30 per 10 minutes. A refusal is a 429 with `Retry-After`. A shared table's relay is bounded in memory as well (`table_rooms.rs`): guests' events wait for the host in a queue of 256, each at most 16 KB, 300 per guest in each ten-second window (past any of those an event is dropped), and 32 phones following a table (a 33rd isn't let in); a room is forgotten when its last phone leaves. Expired sessions are deleted when someone signs in, at most every ten minutes (`auth::sweep_sessions`). `applied_ops` is never pruned: the count of an owner's ops is a stamp that must only grow (`collection::op_stamp`, the want list's cache key).
- **New accounts (2026-11-01, Bryan: guard against account spam):** open sign-up makes at most 3 accounts per client address a day and 60 an hour from everywhere together (`limits::NEW_ACCOUNTS_*`, counted only when a sign-in would make a new, uninvited account). An invited email is never counted or refused; anyone with an account still signs in. In memory like the other limits, so a restart forgets them; `YAMA_OPEN_SIGNUP` off remains the switch that stops open sign-up altogether.
- **Client address:** the TCP peer (axum `ConnectInfo`), unless the peer is in `YAMA_TRUSTED_PROXIES`, in which case Cloudflare's `CF-Connecting-IP`. Cloudflare sets that header and overwrites any value a visitor sends, so it is the visitor's address only when the request came through the tunnel; on saget the tunnel connector reaches Yama over the `novalyst_default` Docker network, so that network's range is the list. LAN requests (Docker hands over the LAN client's own address on port 8099) and anything else outside the list keep the peer and ignore the header. IPv6 addresses count by their /64. With no list, all tunnel traffic counts as one address and the first such request logs a warning.
- **Shared resources:** from 2026-10-31 only admins and power users could start simulations, watched AI games or Ask Claude at all (see "Power users and the semi-public release"); since 12 Nov 2026 every account may watch and start one short simulation a day ("More for signed-in accounts"), and Ask Claude stays with power users. The lab (`lab/experiments.rs`, `Tier`): a power user with an invite gets 100, 200 or 400 games and one experiment playing plus two waiting; a limited power user 100-game experiments, one at a time, and `YAMA_LAB_OPEN_DAILY_GAMES` (300) games per 24 hours; every other account 20-game experiments on Phase, one at a time, and `YAMA_LAB_SHORT_DAILY_GAMES` (20, so one run) per 24 hours. The day's games are counted from `lab_usage` (one row per experiment, kept when the experiment is deleted, so deleting runs doesn't reset the day). Games waiting or playing are capped for everyone but admins together (`YAMA_LAB_QUEUE_GAMES`, 2,000) and, within that, for every account with a daily number of games together (`YAMA_LAB_OPEN_QUEUE_GAMES`, 400). All checks run before anything is built and again inside the transaction that stores the experiment. `/api/lab/pace` returns `game_choices` and the `allowance`, and "Try a change" offers only those sizes. Online play: at most 10 unfinished hosted games for anyone but an admin, 3 for a limited account (2 until 12 Nov 2026) and 20 for all limited accounts together, since each live game holds a thread and its match. Commander Spellbook: at most 20 checks an hour per deck owner (the rest wait their turn; the worker's global pace of one request per 4 s is unchanged). Imports: Mythic CSV up to 4 MB (1 MB limited), plan files up to 8 MB (2 MB limited). Shared tables: 4 hosted at once per account, and a 16-snapshot backlog per room instead of 64. Card searches longer than 1,000 characters are refused.
- **Privacy:** every per-user route already binds the caller's id and answers "not found" for anyone else's row. `server/src/privacy_tests.rs` checks it end to end from a limited account's session (decks and versions, deck checks and results, collection with prices paid, containers, CSV export, logged games and the game export, playgroups without and with a join code, online games, script keys, plan imports and bundle, owned lab runs, admin routes); plans, lab experiments, search ownership and game exports also have their own tests. `server/src/signup_tests.rs` covers the token checks, open and closed sign-up, account binding, disabling, password sign-in and the sign-in limits, and checks that only `auth.rs` touches `password_hash` and only the command line calls `add_local_user`.
- **UI:** the sign-in page says "Anyone with a Google account can join. Yama is free, unofficial and private to its users." when sign-up is open, instead of "Yama is invite-only", and keeps the unofficial notice. In the admin area (`/admin`, People; it was Group, You until 2026-10-22), admins see "Who can sign in" explain that an invite now means the full allowance, and the accounts list (newest first, with how each came in and Disable, Enable, Invite and Delete).

### Guest play and bot protection (2026-11-11)

Bryan (2026-11-11): "Can we make the public play page public? Want to make as much of this public as possible but we need to put some bot protection in place", then "We need a super bot fight. We have to pay for something": guests may play the computer after a Turnstile check, behind Cloudflare's bot protection.

Plan change (2026-11-24): the 2026-11-11 move to Cloudflare Pro ($25 a month) for Super Bot Fight Mode was a mistake. The request was dictated and Bryan meant the free Bot Fight Mode; the agent bought Pro without confirming. Pro was cancelled on 2026-11-11 and ended on 2026-11-24, and the zone is on the Free plan with basic Bot Fight Mode. On 2026-11-24 MCP, bearer API calls, OAuth discovery, health checks, the lab worker and agents' checks were all checked and got through; a bare curl of a page is still challenged.

- **Who:** `/play` is open to everyone. Signed out, it offers "Play as a guest" beside signing in. Pressing it passes Cloudflare Turnstile (widget "Yama guest play", managed, mostly invisible); the server checks the token with Cloudflare's siteverify (action `guest-play`, the visitor's address), then makes a throwaway `users` row (`guest = 1`, migration 0080, email `guest-<id>@guest.yama.invalid`, name "Guest") and a 7-day session in its own cookie, `yama_guest` (`server/src/guests.rs`). Guest play is on only with `YAMA_GUEST_MODE` on, `YAMA_OPEN_SIGNUP=1` and both `YAMA_TURNSTILE_SITE_KEY` and `YAMA_TURNSTILE_SECRET` set. The Android app sends no cookies, so it offers only signing in.
- **Isolation:** only the `guests::Player` extractor reads `yama_guest`, and only the play routes (`/api/play/*`, the board data, `/api/precons`) take it. `auth::user_for_token` and `user_by_id` refuse a guest's session however it is sent (cookie, bearer, WebSocket token), so a guest has no `/api/me`, decks, collection, playgroups, watch, Ask Claude, script keys or MCP. The web app stays signed out for a guest everywhere but Play. Admin account lists and `yama-server user list` leave guests out.
- **What a guest can do:** play the computer with its own seat on a precon (the host's own seat may now play a precon for anyone; an account with no decks gets precons everywhere instead of a dead end). No friend seats and no joining by code. A guest is `limited` (`limited_sql!`), hosts one unfinished game (`GUEST_MAX_OPEN_GAMES`), and guests together six (`GUEST_MAX_OPEN_GAMES_ALL`), inside the open sign-up pool.
- **Limits and lifetime:** at most 6 new guests per address a day and 60 an hour from everywhere (`limits.rs`, counted only once Turnstile passed); every try, passed or not, counts against 20 an hour per address, and at most 8 Turnstile checks wait on Cloudflare at once. An hourly sweep deletes guests older than 7 days with everything they made (`admin::delete::delete_account`); "Stop, and delete my guest games" does it at once. Signing in with Google doesn't carry a guest's games over.
- **Cloudflare (zone yama.ing, Free since 2026-11-24):** basic Bot Fight Mode on (`fight_mode`, JavaScript detections on). It has no settings and Cloudflare says a WAF rule can't skip it, but the clients below were checked and pass. A WAF custom rule ("let non-browser clients past Super Bot Fight Mode", kept from Pro) skips the Super Bot Fight Mode phase, which no longer runs, and Browser Integrity Check, which blocks the default Python-urllib User-Agent the lab worker sends (error 1010). It matches `relay.yama.ing`, `/mcp`, `/mcp/chat` (added 2026-12-30; without it ChatGPT, Claude and Gemini got a 403), `/.well-known/*`, `/oauth/register|token|revoke`, `/api/health`, `/health`, any request with an `Authorization` header (the apps, script keys, lab workers, polish on production), WebSocket upgrades carrying `?token=` (the apps' sockets), and requests with the agents' check header `x-yama-check` (its value only in `~/.config/yama/edge-check-header` on Bryan's Mac, for production checks and polish). A bare curl of a page gets a challenge. A new non-browser client must be checked against Bot Fight Mode: if it's challenged, the fixes on Free are an IP Access allow rule for a fixed source address (it also bypasses the WAF and rate limits for that address) or turning Bot Fight Mode off. Changing these settings needs the zone token in `~/.config/cloudflare/yama-security-token` (Bot Management, Firewall Services and Zone WAF on yama.ing only); the Turnstile secret is in `~/.config/cloudflare/yama-turnstile-secret` and saget's `yama.env`.
- **Turning Super Bot Fight Mode back on:** Pro costs $25 a month; buying it needs Bryan's explicit yes to that plan and price. On Pro, set `bot_management` to `sbfm_definitely_automated: managed_challenge`, `sbfm_verified_bots: allow`, `sbfm_static_resource_protection: false`, `enable_js: true` (and `fight_mode: false`). These ran from 2026-11-11 to 2026-11-24 with no tunnel trouble, but Cloudflare warns that challenging definitely automated traffic can break a Cloudflare Tunnel (`websocket: bad handshake`); if the tunnel or the deploy path fails after turning it on, set `sbfm_definitely_automated: allow` first. Keep the skip rule in `http_request_firewall_custom`: action `skip`, `action_parameters` `{"phases": ["http_request_sbfm"], "products": ["bic"]}`, expression `(http.host eq "relay.yama.ing") or (http.request.uri.path in {"/mcp" "/mcp/chat"}) or starts_with(http.request.uri.path, "/.well-known/") or (http.request.uri.path in {"/oauth/register" "/oauth/token" "/oauth/revoke" "/api/health" "/health"}) or (len(http.request.headers["authorization"]) gt 0) or (any(http.request.headers["upgrade"][*] eq "websocket") and http.request.uri.query contains "token=") or any(http.request.headers["x-yama-check"][*] eq "<value of ~/.config/yama/edge-check-header>")`.

### Check a deck without an account (2026-11-12)

Bryan, 11 November 2026: "A lot of these sites let you just type in decks. Maybe they're thrown away right away or saved publicly but you can sign in to save stuff." Approved 12 November with the rest of [Public by default and the navigation](#public-by-default-and-the-navigation-2026-11-12): guest decks stay in the browser, with no anonymous saving on the server.

- **The page:** `/check` (`web/src/check/`), open to everyone. Paste a list, choose a text file or drop one; the result is the deck page's own parts fed from one answer: the hero with legality, the Cards tab, Why this bracket, and the Stats tab's power level, curve, colors, themes, Game Changers and Reserve List, and market value with its source and dates. Sample hands are dealt on the device. Nothing about owning cards shows, because nobody's collection is read.
- **The endpoint:** `POST /api/public/deck-check` (`server/src/list_check.rs`) with `{ text, commanders }`. It reads the list with the reader the MCP tool `check_deck_list` uses (`list_check::read`: `decks::parse_list`, two indexed lookups per line, the caps a stored list has), then `decks::validate`, the Scryfall flags, `deck_prices` and `analysis::analyze`, the same functions the deck page and a shared deck's page call. The import screen's reader was not used here: it loads the whole name index and runs an edit-distance search for every unknown line, too much to offer without an account.
- **It binds no owner and stores nothing.** The handler takes no session, so the answer is the same signed in or not, and it writes no row. Request bodies are never logged; the write log has one line per check with the path and status, no address. Bounds: 64 KiB of body, 300 lines, 1,000 copies of a card, 40 checks per address in 10 minutes (`Limits::public_deck_checks`, which needs `YAMA_TRUSTED_PROXIES` on the host to tell visitors apart, as the sign-in limit does) and 1,200 in 10 minutes from everywhere together (`public_deck_checks_all`: the bot check lets a request with an `Authorization` header through, so the route has its own ceiling); off with `YAMA_GUEST_MODE=0`. While an admin is viewing as someone the request is refused like any other write-shaped request.
- **The commander:** a Commander heading names it. Without one the check takes the first card if it can lead a deck (`decks::can_lead`, the rule `validate` uses), else the only card that can; otherwise none, and the page asks. The page's Commander and Partner pickers send `commanders` (oracle ids), which win over the list's own heading; they show whenever the list holds a card that could lead it besides the commanders it names.
- **Nothing goes to Commander Spellbook.** A saved deck's list is sent there in the background; an anonymous list is not, and the stored answer of anyone's saved deck is not read for it either, since those rows belong to accounts' deck versions. So the analysis runs without combos (`combos.checked` is false, the margin is wider) and the page says combos, mass land denial and extra turns are checked once the deck is saved. The bracket shown is the analysis's two readings: what the list plays like, and the least bracket the card rules allow from its Game Changers. The privacy page says the same.
- **In the browser:** one list per browser in `localStorage` (`yama.check.deck`: the text, a name, the commander picked and a save id). Where the browser won't keep it, the list is held for the page load (so it survives the trip to sign-in and back) and the page says it is gone on a reload. The answer is not kept; each visit asks again, so prices and legality are current. Clearing removes it.
- **Saving:** signed in, "Save to your decks" posts the cards as read to `POST /api/decks` under the list's own op id (a retry makes one deck; a rename or another commander is a new save with a new id, since the server refuses an id sent again for something else) and removes the browser's copy, if it is still that list; the list can't be edited or cleared while the save is on its way. The save carries who can see the deck: signed in, the page shows the save step's own choice (`decks/VisibilityChoice.tsx`: Public, Link only or Private, starting at the account's setting and remembered for the next deck) and, for a first public deck, the handle field, and Save waits until that setting has loaded. After the save the deck's visibility is set once more on the deck itself (`PATCH /api/decks/{id}`): a save tried again after a lost answer names the deck the first try made, as it was saved then, and the deck must end up as chosen on the last try. The choice, a typed handle and a save's error are per account (the page's result is keyed by who is signed in). Nothing is saved before Save is pressed with the choice on screen: "Sign in to save this deck" only goes to sign-in and back (first built to save by itself within 15 minutes of asking; changed the same day, once new accounts' decks became public by default, so no deck is made public without its owner choosing).

### Ask Claude, the advisor (2026-10-22)

Bryan (2026-10-22): "get advice from an agent from within the website… I have to log in with my subscription over there or something." Operating steps are in deploy/README.md, "Ask Claude".

- **Whose Claude** (`server/src/advisor/mod.rs`, `access`, the one place that decides, in this order): Anthropic doesn't allow an app to share one person's Claude subscription (or its limits) with other people. So (1) an account whose email is in `YAMA_ADVISOR_SUBSCRIPTION_EMAILS` (Bryan's) asks on the subscription token, which only the sidecar holds (`CLAUDE_CODE_OAUTH_TOKEN` from `claude setup-token`); being an admin doesn't grant it. (2) Anyone else with their own Anthropic API key asks with it (`advisor/keys.rs`: ChaCha20-Poly1305 under `YAMA_ADVISOR_KEY_SECRET`, the user id as associated data, a fresh nonce each time; never returned by any route, only its last four characters). (3) An account an admin granted the shared key asks on it (below). Otherwise the advisor is unavailable and says why (for an ungranted account, as before: add your own key).
- **The shared key** (2026-10-22; Bryan: "let Matt use my key as well"; `advisor/shared.rs`, migration 0019): a separate, pay-per-use Anthropic API key Bryan creates at console.anthropic.com and bills himself, never the subscription. It lives only in the sidecar (`ANTHROPIC_SHARED_API_KEY` in `advisor.env`, put there by `deploy/advisor-shared-key.sh`); Yama sends `mode: "shared"` and no key, and the sidecar's `/health` says whether it holds one. Who: `advisor_shared_access` rows (user, granting admin, when, optional daily cap), set in Admin, People ("Ask Claude on the shared key", a toggle and a cap per account, with this month's spend; Admin, Usage shows who asks on it) or by `yama-server advisor share EMAIL [--daily N]` / `unshare` / `shared`. Their own key wins if they add one; a listed email always stays on the subscription; a granted account whose sidecar has no shared key sees the usual "add your own key". Limits: the grant's daily cap, else 30 or 150 (admins too, on this key only); only `YAMA_ADVISOR_SHARED_MODELS` (Haiku by default; the model picker shows only those); and a server-wide monthly cap, `YAMA_ADVISOR_SHARED_MONTHLY_USD` (default 10), summed from the `cost_usd` the sidecar reports for each answer (`advisor_usage.cost_usd`, kept after conversations are deleted). Once it's reached, shared questions are refused until the next calendar month (UTC); the Console's own spend limit is the backstop for answers that stop before reporting a cost. The panel says "On Bryan's shared key, with Claude Haiku 5.5. 4 of 30 questions in the last 24 hours." (the owner's name from `YAMA_ADVISOR_SHARED_OWNER_NAME`, else the granting admin's display name). View as can't ask (every advisor route is hidden and every write refused), deleting the account deletes its grant, and a grant does nothing while the account can't sign in.
- **The sidecar** (`advisor/` at the repo root, `deploy/Dockerfile.advisor`): Node with the Claude Agent SDK, on a private Docker network with yama only, behind a shared secret. Each question is one `query()` with `tools: []`, no setting sources, no MCP servers, `maxTurns: 1`, no saved session, our own system prompt instead of Claude Code's, in a throwaway home directory, with an environment built from nothing that carries exactly one credential (the subscription token, the user's key, or in shared mode the sidecar's shared key as `ANTHROPIC_API_KEY`; a missing one is the error `no_subscription` or `no_shared_key`, never a fallback). It streams NDJSON back and logs no content.
- **Context** (`advisor/context.rs`): rebuilt from the asker's own rows on every question, with the same owner checks as the pages (another person's plan deck, deck or experiment is a 404, and nothing is sent). Kinds: general, plan deck (stock list and the now and after lists as differences, planned and proposed swaps with reasons and review answers, shopping rules, the newest paired lab run with confidence, real games of the linked deck), Review, deck, precon (catalog list, playgroup.gg, the global rating, matchups) and experiment. The instructions say what the lab can and can't show (weak agreement with real results, paired differences only, unreliable decks), treat the data as data, and ask for suggested swaps in fenced `suggestion` blocks.
- **Read-only:** the advisor changes nothing. The panel (`web/src/advisor/AskClaude.tsx`) offers "Save as an idea" for a suggestion on a plan deck, which sends the planner's own `idea` op through the outbox, as "Suggest a change" does.
- **Storage** (migration 0010): `advisor_conversations` and `advisor_messages` (owner-scoped, deletable one by one or all; `mode` is subscription, own_key or shared since 0019), `advisor_settings` (model: Haiku 5.5 by default since 2026-10-22 for speed, Sonnet 5.5 or Opus 5.5), `advisor_keys`, and `advisor_usage`, one row per question kept after deletes for the daily allowance, with its mode and (0019) its reported cost. Answers stream to the browser as server-sent events (exempt from compression); an answer is saved when it ends, as stopped if the browser leaves, and leaving stops Claude.
- **Limits:** 6 questions a minute per account and one at a time; 150 a day for invited accounts, 30 for open sign-up accounts, none for admins (on the shared key: the grant's cap or 30/150 for everyone, and the monthly USD cap). The sidecar takes 3 questions at once.

### Watch the AIs play (2026-10-22)

Bryan (2026-10-22): "I'd love to have two AIs playing each other here too." Play online, Watch AIs play (`/play/watch`) seats 2 to 4 decks, the user's own or any precon in the lab's catalog, each with phase's Easy, Medium or Hard AI, and shows the game live (`/play/watch/:id`).

- **Server** (`server/src/watch.rs`): games live only in memory (`WatchHub`), never in `online_games` or `games`, so they touch no stats, recent games or playgroup records, and a restart ends them. Each runs on its own 32 MiB thread and drives its `Match` one AI action at a time. After an action that changes something visible (cards, life, hands, the stack, the log or the turn; whose priority it is and the step alone don't count) it publishes the board, then waits for the speed: about 1 s, 0.45 s or 0.18 s at 1x, 2x and 4x; "to the end" plays without waiting and publishes every 0.3 s. The socket (`/api/watch/{id}/ws`) sends the play socket's `view` message plus `watch` (playing, speed, hands face up, idle, actions, why it stopped, finished) and takes `play`, `pause`, `step` (until the next visible change), `speed`, `reveal` and `stop`. "Watch again" (`POST /api/watch/{id}/again`) replays the same request.
- **Match support** (`play/src/lib.rs`): `new_match_first` chooses who goes first (phase's setup honours only seat 0 or 1, so the server rotates the seats to put the first player at 0; turn order is the same cycle); `set_ai_fallback` answers with phase's `fallback_action` when the AI finds none, as the lab does, instead of stopping; `settle_ai_contest` settles a coin flip or die roll every seat is in; `view_revealed` adds `hands` (every hand) for the owner's "Show every hand".
- **Limits:** every signed-in account may watch (12 Nov 2026; admins and power users only before). Unfinished games per account: 3 for an invited power user, 1 for everyone else (the small allowance, `watch::small_allowance`); 8 for everyone together and 3 for all accounts with the small allowance together; admins aren't counted. An account that isn't a power user may start 10 games in 24 hours (`WATCH_GAMES_PER_DAY`, Watch again included), counted in memory like the games themselves, so a restart starts the day again; the caps on unfinished games are what protect the server. The caps and the day's count are checked before anything is loaded and again where the game is kept, under the hub's one lock (`WatchHub::spawn`), so requests arriving together can't all pass, and a refused game uses up none of the day. `GET /api/watch/allowance` tells the page what the account may start and what it has started today. New games 30 an hour per account (`limits.rs`). The lab's per-turn loop guard (3,000 actions), 60 turns, 60,000 actions and 15 minutes of thread CPU end a game that would run on. Nobody watching for 45 s pauses a game; 10 minutes ends it; a finished game's board stays 30 minutes after its last viewer leaves. A panic in the engine ends the game with a message, not the server.
- **Privacy:** only the owner can list, open, stop or rematch a game; everyone else gets "not found". Decks are the owner's (`deck_for_seat`) or public precons.
- **Board:** the online board with `watch` (`web/src/play/Board.tsx`): the spectator layout with no hand or decision area. `WatchControls` sits where the decision would be (play and pause on Space, Next move on the right arrow, speed, Show every hand, Watch from any seat) and becomes the end card with the winner's commander art, Watch again and Set up another. With hands face up, the bottom seat's hand shows in the fan and every opponent's hand count opens their hand.
- **LLM seats:** `watch::ExternalPilot` is the hook. Every seat also has phase's AI; a seat with a pilot is asked first whenever it must decide, and phase's AI answers when the pilot returns nothing or the engine refuses its choice, so a slow or confused pilot can't stall the game. Nothing implements it yet, and the API refuses `{"kind":"llm"}` seats.

### Drag and drop on the online board (2026-10-22)

Bryan (2026-10-22): "You should be able to drag and drop the cards too." Laptop board only (phones keep taps, where a drag would fight scrolling the hand sheet); mouse, pen and touch through one Pointer Events path. The pure decisions are in `web/src/play/drag.ts` (tested), the overlay in `DragLayer.tsx`, the listeners in `Board.tsx` (`track`).

- **Casting (PP-25):** drag a hand card (or your commander) up past a line 64 px above the hand and let go to play it, through the same option a double-click sends. A card with several ways to play is selected so the options list shows them; one that can't be played springs back with the reason ("You can play X when the game gets to you"). The lifted card follows the pointer (transform only), the battlefield rings green or red, and Esc or letting go below the line puts it back.
- **Targets (PP-26):** while choosing a target, an arrow runs from the card you just cast (it stays parked where you dropped it) or the top of the stack to the pointer, snapping to a legal target; click it or drag onto it. Options now carry their exact target (`OptionView.target`, `play/src/lib.rs`), and targets that would read the same say whose they are ("Target Savannah Lions (yours)"), so two cards with one name stay apart.
- **Combat (PP-40, PP-41):** drag an attacker onto an opponent's pane (or a planeswalker or battle tile), or a blocker onto an attacker (a stack of attackers gets spread blocks first). The attacks and blocks being built keep their arrows (`PlanArrows`) until they're sent.

### Board motion (2026-10-22)

Bryan (2026-10-22): "work on animations for the table play to make it a bit better." The server sends whole boards, not events, so motion comes from comparing one board with the next (`web/src/play/motion.ts`, tested; phase keeps a card's id when it changes zone) and plays with the Web Animations API on `transform` and `opacity` only (`BoardMotion.tsx`, `useBoardMotion`):

- **Cards move as one piece (FLIP):** hand to battlefield, a spell into the stack and a resolved permanent out of it, an opponent's card from their header, draws from your library (staggered), and the rest of a row sliding over when a card leaves. A card leaving the battlefield lifts and flies to its pile (graveyard, exile, hand, command zone) instead of vanishing.
- **Life:** totals count to the new value (`Tick`), the number pops and a floating "−3" or "+2" rises from it; losing 5 or more at once flashes the screen edge.
- **The stack:** new items slide in, a resolved item slides out, and an opponent's spell shows large for a moment first (normal speed only).
- **Turns and the end:** a "Your turn" banner (every seat's when watching at normal speed), the active seat's pane and portrait breathe, steps and the turn chip change softly, your attackers step forward, and the winner gets a moment.
- **Never in the way:** each board settles at once and the animations play over it (nothing waits on them or blocks input); 150 to 360 ms at normal speed, about a third when watching at 4x, none "to the end", with reduced motion or in a hidden tab.

### Pacing the computer, and looking back (2026-11-17)

Bryan (2026-11-17), playing the computer: "Things are going by way too fast. I just got attacked… Oh, it's on slow. This is slow. That's insane." The game thread ran the computer's whole turn in batches of up to eight actions and sent only the board each batch ended on, so on any speed an attack, its blocks and its damage could arrive as one board, and the board's play speed only stretched the animations over it.

- **The server paces the computer.** The board sends its play speed (`pace`: Slow, Normal, Fast, Instant; Instant while the tab is hidden) when it connects and when it changes. While any connection of the game has asked for a pace, `ai_batch` runs the computer one action at a time and ends the batch at the first action that shows a watching seat something worth seeing (`yama_play::beat_ms`, from that seat's own feed, so nothing hidden sets the rhythm); the board goes out, is saved, and the game thread rests for that beat times the slowest connection's multiple (Slow 2, Normal 1, Fast 0.6), answering reads (previews, phase's board), rewinds and ending the game meanwhile. A faster speed chosen during a rest shortens it. With no connection, or all on Instant, it batches as before. People's own decisions are never held: a batch still ends at a real decision.
- **Turns as the table counts them.** The engine numbers every player's turn; the feed records each turn's own count for its player (`turns_taken`), and views carry `round` and `[turn, round]` pairs so the board says "Worf, turn 4" where the engine says 14. Saved records (games.turns, knockout turns) keep the engine's numbers.
- **What did it.** A move off the battlefield names its cause where the engine's events allow (an explicit source, the next destroy, exile, bounce, sacrifice or control effect's completion, or the damage a creature died of) and whose it was. A callout tells you when another player did something to you, and "What just happened" steps back through everything since your last turn. Replaying earlier boards themselves is [a plan](docs/plans/play-replay.md).

### Power users and the semi-public release (2026-10-31)

Bryan (2026-10-31), planning a semi-public release on Google Play: the simulations are "so intensive" that starting them should be "locked to admins and power users ... people that I allow", with their output shown to everybody; and "hide any sort of AI tools from these people. Remove all Ask Claude buttons ... This is primarily just a tracking system for them". The same rules hold in the web app and the Android app, and the server enforces them.

- **Who:** `User::power` is true for an admin or an account with `users.power_user` set (migration 0047, default off; nobody was granted by the migration). Admins grant and withdraw it in Admin, People ("Make power user", `POST`/`DELETE /api/admin/users/{id}/power`, admin-only like every admin route; an admin's own flag isn't changed there because admins always are power users). Being a power user doesn't change the allowance: an invite still does (Open sign-up, below).
- **Simulations** (changed 12 Nov 2026: every account now starts one short run a day, see "More for signed-in accounts"; what follows is how it stood): `create_with`, `again_with` and `more_with` in `lab/experiments.rs` refuse anyone else with a 403 (`auth::POWER_ONLY`), so the HTTP routes, tournaments and applying a staged MCP lab run are all covered in one place; so does `POST /api/lab/engines/check`. Runs already queued when an account loses the grant finish. Everyone keeps reading their own earlier runs, the in-app Lab precon pages and the public `/precons` reference.
- **Watched AI games:** `watch::start` (new game and Watch again) refused anyone else until 12 Nov 2026; since then every signed-in account may watch within a daily number of games ("More for signed-in accounts", below, and "Watch the AIs play").
- **Ask Claude:** every `/api/advisor/*` route except the deletes takes `PowerUser` (403 for anyone else, 401 signed out), and `advisor::access` answers `PowerOnly` (`power_only`) for them, so the admin usage page says why. People can still delete a key or conversations they stored before.
- **MCP:** connecting Claude to your own data stays open to every account, "kept a lot lower": `start_lab_run`, `more_lab_games` and `run_lab_again` were missing from `tools/list` for anyone but power users, a call to one was an unknown tool, and staging one refused too (until 12 Nov 2026: they are now listed for every account, which has a short run a day to spend). Reading runs and `cancel_lab_run` stay.
- **Web:** `/api/me` carries `power`; `usePower()` hides every Ask Claude button and the advisor settings. Until 12 Nov 2026 it also hid the Lab's Try a change and Compare decks pages, Again/More games/Edit on a run, Try a change on precon and plan pages, and the Watch AIs play setup and Watch again; those are now open to every account, and the pages say the account's allowance.

**Distribution plan:** Google Play only (no Apple account), as a Capacitor app with the web build bundled in it, so native features (camera control and ML Kit text recognition for the scanner, native Google sign-in) are available and the app isn't a bare website wrapper. Release through Play's closed testing track first: that is the semi-public release (friends opt in by email or Google Group; nobody else can find it), then open testing or production if it goes well. Bryan has a personal Play Console account, made before the closed-test rule; Play requires 12 testers opted in for 14 days only from personal accounts created after 13 Nov 2023, and the Console dashboard shows the requirement if it applies. Steps and what's still open are in [docs/mobile.md](docs/mobile.md).

### More for signed-in accounts (2026-11-12)

Bryan (11 November 2026): "We want logged-in users to be able to do more by default." He approved the proposal's section 4 on 12 November 2026. The tiers stay as they are (`User::limited`: anyone who signed up with Google, the standard allowance; an invited account, the larger one; `User::power`; admins), and what the standard tier gets grows. Player-facing text says what a limit is, never how the account joined.

- **Online play:** an account with the standard allowance hosts up to 3 unfinished games (`play::OPEN_MAX_OPEN_GAMES`, 2 before); an invited account 10, a guest 1, an admin any number. The refusal names what is open and the limit ("the limit is 3 open games at a time"). The shared cap of 20 unfinished games across all standard accounts is unchanged.
- **Precon seats:** your own seat or a computer's can play a stock precon (`SeatRequest::precon_id`, built with guest play on 11 November 2026), and an account with no decks gets precons on its own seat and every computer seat (a friend who joins brings their own deck), so a new account can play the computer before importing a deck. Nothing new was needed.
- **Watch the computer play:** every signed-in account may start a watched game (`watch::start` asked for a power user before). An account that isn't a power user has one unfinished game at a time and 10 new games in 24 hours (`watch::WATCH_GAMES_PER_DAY`, Watch again included); power users keep 3 at a time with an invite and 1 without, and have no daily count. The count is in memory, like the games, so a restart starts the day again: the caps on unfinished games (8 for everyone, 3 for the accounts with the small allowance together) are what protect the server, and the daily count bounds how many games one account starts. The caps and the count are checked, and the game kept, under the hub's one lock, so requests arriving together can't all pass (they were checked before the decks loaded and the game kept after). `GET /api/watch/allowance` gives the page the limit and what is left, and every refusal says the limit. Details under "Watch the AIs play".
- **Try a change:** every signed-in account may start, repeat or extend a simulation (`create_with`, `again_with`, `more_with` asked for a power user before). `lab::experiments::Tier` names the four allowances: admin (no cap), full (a power user with an invite: 100, 200 or 400 games, one playing and two waiting), standard (a limited power user: 100 games, one at a time, `YAMA_LAB_OPEN_DAILY_GAMES` a day) and short (every other account: 20 games on Phase, one at a time, `YAMA_LAB_SHORT_DAILY_GAMES` in 24 hours; 20 by default, so one run a day, and 0 gives those accounts none, as before). 20 games are 10 pods of a change, about a fifth of the smallest run a power user starts: at the 20 seconds a Phase game averaged in production, about 7 minutes of one core. Forge stays with power users (its worker is never asked for a short account, and the Try page offers it no Forge). The day's games are read from `lab_usage` and checked twice: before anything is built, and again inside the transaction that stores the run, after its first write has taken SQLite's write lock, so of several requests arriving together only one is stored and charged (`the_daily_short_run_holds_when_requests_arrive_together`). Short and standard accounts share the smaller part of the queue (`YAMA_LAB_OPEN_QUEUE_GAMES`, 400 games waiting), and the short accounts together keep to half of it (`SHORT_QUEUE_SHARE`: ten short runs waiting), so a crowd of new accounts can't shut the standard power users out; a disabled account's waiting games, which the worker doesn't play, no longer count toward any of the queue caps. The lab's HTTP routes that start work are rate-limited per account (`limits.lab_requests`), since every account can now reach them.
- **MCP:** `start_lab_run`, `add_lab_games` and `rerun_lab_run` are offered to every account (`Offer::Power` is gone) and, like the lab's reading tools, are listed once the account has a run or may start one (`Has::load`, `lab::experiments::may_start`), which is every account unless the server gives the short allowance no games. Staging one checks the allowance and the engine first; applying it goes through the same `create_with`. No tool was renamed or removed, so connected clients need nothing.
- **Wording:** the web app and the admin area name the allowance (standard, or the larger one an invite gives) and say the limit; `web/src/wording.test.ts` refuses "without an invite" and "smaller allowance" everywhere, the admin pages included. The Try a change and Compare decks pages say "Your account runs one short simulation a day, of 20 games" and whether today's is used; refusals say the limit and what was used. `auth::POWER_ONLY` is now about Ask Claude alone, the one feature still kept to power users.

### phase's own board (2026-10-29)

Bryan (2026-10-29): "I want to copy and paste as much of the stuff as we can from their web presentation of playing against AI" (phase is MIT or Apache-2.0). This replaces the 2026-10-19 decision not to fork phase's client (the **Board** entry under "How online play ended up working"). Decided with Bryan the same day: Yama's server speaks phase's own protocol, so phase's board runs over its WebSocket adapter; phase's look is copied first and moved toward Night table later.

- **What runs where.** The game stays on Yama's game thread, with Yama's AI seats, the passes Yama makes for people, the replay log, saves, stats and loop handling. phase's web client, built from the pinned fork revision, is served at `/board/` (`YAMA_BOARD_DIST`); its game page is the whole presentation: battlefield, hand, stack, targeting arrows, combat, mana payment, every decision modal, log, HUD, animations.
- **The protocol** (`play/src/board.rs`, `server/src/play/board.rs`, `/api/play/{id}/board`): the board opens a socket, Yama sends `ServerHello` (plain JSON text: no gzip envelope, heartbeat contract or command correlation offered), and the board resumes with `Reconnect`. Each viewer gets phase-server's `GameStarted` and then a `StateUpdate` after every change, built with phase-server's own functions on the game thread (the engine needs its 32 MiB stack), only for viewers with a board open. A board's `Action` or `Interaction` is applied to a copy of the game first (`Match::submit`, `Match::submit_interaction`) and logged as an ordinary action, then Yama passes for people and lets the AI move as after any other move; a refusal comes back as `ActionRejected`. Mana-payment and interaction previews answer "not available" for now.
- **Hidden information.** Every frame is filtered for its viewer with `server_core::filter_state_for_player` (every library and every other hand are "Hidden Card"), events with `filter_events_for_player` immediately after each accepted action, and only the deciding seat gets legal actions, costs and per-card actions; log entries marked as naming hidden cards are left out for everyone (phase-server sends them as they are). `play/src/board_tests.rs` checks a frame never names another seat's hand or library cards.
- **Event visibility over time.** Once the first Phase board opens, each accepted action captures event projections for every seat and the spectator using that action's post-state. Publications batch those already-filtered buffers; later turn-control or reveal changes never re-filter earlier events. Each viewer's buffer is bounded to 2,000 events, only public log entries are retained, and absent viewer projections produce no events. Games that have never opened a Phase board do not pay this projection cost or retain prior animations.
- **Ordered delivery.** Phase sockets use a bounded broadcast feed of 16 publications, with a bounded 16-frame socket outbox. The game thread captures the initial frame and subscribes to future publications together, preserving animations and public log entries when the original board's latest-state watch coalesces updates. A socket that falls behind the retained feed is closed with code 1013 and reconnects for a fresh state; it never silently continues across a history gap. Incoming frames and messages are limited to 1 MiB.
- **Runtime compatibility.** Game metadata exposes `phase_board` only for live games on the exact matching current runtime when the bundle is installed. Older preserved runtimes keep their original board and wire schema. The Phase socket rejects other identities before forwarding commands, and historical workers do not forward current Phase commands.
- **Who connects.** As for `/api/play/{id}/ws`: the signed-in account by cookie, the board being on the same origin. A socket may mutate a game only after attaching as the same seat authenticated by its cookie. Spectator attachments remain read-only even for seated accounts, and unattached sockets cannot submit moves or concessions; the reconnect token phase keeps is only a label. Raw submissions use the engine's canonical authorized owners, including controlled turns and frozen consent-revocation authority. Each candidate owner is validated on a copy; exactly one must accept the action. Ambiguous raw payloads require the existing opaque interaction ID, whose authorization and owner are validated by the engine without a narrower priority precheck. Debug and sandbox actions are refused (`board::screen`), as are phase's oversized payloads (`guard_game_action_payload`). Raw engine concessions are also refused: the dedicated concession message uses `Match::concede`, including its controls cleanup, public announcement and replay bookkeeping.
- **Opening it.** "Phase board" beside Settings on Yama's board (when `/api/play/status` says `board`) writes phase's resume session (`phase-ws-session` in localStorage, `web/src/play/phaseBoard.ts`) and opens `/board/game/{id}?mode=online`. Yama's service worker leaves `/board/` alone; phase's has its own scope there.
- **Priority preferences.** Accepted Phase Full control and scoped phase-stop actions also update the same actor's Yama turn controls before automatic passing. AllTurns, OwnTurn and OpponentsTurns retain their scope; clearing stops restores the usual smart stops. Selecting a priority mode replaces transient pass/hold modes from the original board. Raw and opaque submissions share this bridge, with one logged engine action per preference.
- **Saved turn controls.** Private replay saves carry version 1 `yama_turn_controls` alongside the unchanged engine log: per-seat full control, scoped stops, temporary pass/hold state and payment preference. Resume restores these without applying or logging another engine action. Older logs recover the priority-mode and phase-stop preferences their actions recorded, including explicit Standard mode and cleared stops. Game-thread startup fills only values absent from the save with account defaults; later explicit preference changes still apply. Unknown control versions and invalid seats are refused. Headless saves without controls retain the original engine-log shape.
- **Attachment preferences.** Yama's `GameStarted` envelope adds `gameplay_preferences` outside Phase's unchanged wire payload. The client adopts the host's standing full-control, stop and priority settings before installing the initial snapshot, without submitting bootstrap preference actions. Each accepted reconnect refreshes these settings even on the same adapter and game lifecycle; queued preference actions and late completions from the preceding attachment are discarded. A temporary hold remains distinct from standing Full control; changing stops does not clear a hold or pass mode. Later player changes use the ordinary accepted-action bridge. Spectator envelopes carry null and never synchronize device preferences; ordinary Phase servers omit the extension and retain local initialization. The client and server ship under the same verified fork pin.
- **Interaction authority.** The first Phase opening prepares a random server-owned namespace on the game thread before `GameStarted` and the update subscription are captured. It remains stable across connections to that live instance. A restored match prepares a fresh namespace after replay restoration, so abandoned capabilities are rejected. Preparation records no game action; headless initialization and replay inputs stay unchanged. A preparation failure returns an error without attaching a follower or publishing an unbound frame.
- **The fork's client patch:** serving under a base path (`PHASE_BASE_PATH=/board/`: Vite's `base`, the router's basename, and every root-absolute asset path through `import.meta.env.BASE_URL`), a commit on the fork (`bryanroscoe/yama-phase`) like the engine's, so `deploy/phase-rev` pins the client and the engine together.
- **Assets.** No card images or mana symbols are bundled. Mana images load from Scryfall; other font icons use Phase's text fallbacks. Bryan approved inclusion of Phase's audio and battlefield backgrounds on 2026-10-30; this records his inclusion decision, not new licensing evidence. Card-animation preview videos stay excluded. Packaging checks out the exact pin in a disposable clone, builds its bindings and dependencies there, and includes upstream licenses. The supplied checkout's tracked, untracked and ignored files remain untouched; an optional compiler cache must live outside it. Vite clears only a fresh staging directory. Publication rejects destinations containing either source checkout, all paths within Phase, and Yama source paths; only `board-dist` and `web/board-dist` are permitted within Yama. A nonempty destination must match its generated `.yama-board-files.json` inventory, including file hashes and directories; unmanaged or modified output is preserved. Publication rechecks ownership after building and retains the prior bundle until replacement succeeds. Default disposable Rust output uses supported cleanup before the staging clone is removed; a cleanup or publication refusal preserves any scratch needed for inspection.
- **Still to do:** the deployment image's board build, hosted-play validation and artist credits wherever Phase shows an art crop before readiness; then the gzip envelope, previews, watching, offline play against the AI in the browser (phase's WASM adapter), phase's settings and offline preparation, the Night table retheme, and retiring Yama's own board. The authenticated engine and Scryfall data endpoints for previews already exist.

### Engine choice and direct restoration (2026-10-30)

Bryan requested both Forge and Phase for interactive games, beginning with engine
selection at creation, plus resuming either engine at any recorded point without
replaying earlier actions. Switching an ongoing game is also a goal. Keep board
presentation separate from engine selection. Saved points contain complete private
native state and root immutable continuations; cross-engine switching requires
validated semantic export/import, including pending work. Existing seed/action
reconstruction does not satisfy direct restoration. The implementation contract,
privacy/consent rules and acceptance cases are in
[game engines and saved points](docs/game-engines-and-checkpoints.md). These are
new requirements; the Phase board integration does not implement them.
A build plan, in order with open decisions, is in
[Forge in multiplayer, and switching engines](docs/plans/forge-in-multiplayer.md) (proposed 2026-11-11).

### Database backups (2026-11-02)

Bryan (2026-11-02): Google Drive keeps history, so the server doesn't need to keep every
release copy; keep a couple of days' end copies. Three kinds of SQLite copy exist on saget:

- **Deploy copies**, `data/backups/*.db` in the app directory. Each activation takes one.
  After a healthy activation, `deploy/host.py` deletes the regular `*.db` files there older
  than 48 hours, always keeping the newest three, this release's copy, and the copies named
  by `previous.json` and `current.json`. Failed, refused and superseded attempts delete
  nothing. Retention is logged per file and in total, and it never fails a verified release.
- **Daily verified snapshots**, `/mnt/user/backups/yama/snapshot-*/yama.db`, written at 02:10
  by the sagetserver job and kept for 14 UTC dates. `deploy/pull-db.sh` prefers the newest.
- **Offsite:** the nightly Google Drive job copies the live database, not the deploy copies
  or the snapshots. Those exist only on saget.

Copies made before this change (`yama-<stamp>.db`, `pre-*.db`, `yama-before-*.db`) are older
than the window too, so the first run of the reviewed host removes them. Move any to keep
outside the folder first. The host entrypoint is installed on saget separately from merge
([RUNNER.md](deploy/RUNNER.md)), so this starts only when that installation happens.

### Admin area (2026-10-22)

Bryan (2026-10-22): "We'll probably need an admin-only area too, right?" With open sign-up, strangers can join, so `/admin` (laptop rail entry for admins; on phones, Your profile, Account settings, Admin) collects what an admin needs. Server: `server/src/admin/`.

- **Who reaches it:** every `/api/admin/*` route and the invite routes take `AdminUser`, which answers a signed-in non-admin with the same 404 as an unknown API path ("API route not found"); signed out is 401. `admin/tests.rs` checks every route.
- **People:** the accounts list (moved from Group, You), with search, how each signs in, invited or not, joined, last seen, disabled. Actions: invite or withdraw an invite, disable or enable (as before), and delete. "Who can sign in" and the invite form moved here too.
- **Last seen** (migration 0011): `users.last_seen_at`, written by the session check at most once an hour per account (the read carries the old value, and the update repeats the staleness test, so racing requests write once).
- **Deleting an account** (`admin/delete.rs`, one `BEGIN IMMEDIATE` transaction, after stopping its watched games and any live online game it is in): everything it owns goes, every `plan_*`, lab, advisor, deck, collection, key, OAuth connection and session row and its invite. Other people's records stay whole: a playgroup it owns passes to the longest-standing other account member (deleted if there is none); its membership elsewhere becomes a guest member, "Former member"; a game it logged stays, under another seated account or the group's owner, when another account sat in it or its group lives on, otherwise it is deleted; its seats in remaining games become "Former player" (member seats keep the member row, as "Former member"), even a name typed in when the game was logged, the history's "player" events on those seats, and on seats it left (`was.userId`, recorded by the table since 2026-11-02; an older change away from it keeps the old name), lose the account and every name it went by there, and the seats lose links to its deck versions; its shared-table sockets close (`Rooms::end_for`); online games it hosted or sat in lose their lobby, replay and log (a live one is marked abandoned). The route needs the account's email typed back, refuses your own account and other admins. **Changing your name (2026-11-11):** `PATCH /api/me` with `display_name` sets the name playgroup members and the people you play with see (it starts as the Google profile's name, which sign-in never writes again): trimmed, one line, at most 60 characters, 30 changes per 10 minutes, refused while an admin views as someone like every write. Shared pages go by the handle and never show it. In the app it's Your profile, Account settings, Change name. **Deleting your own account (2026-11-01, for Google Play):** `DELETE /api/me` runs the same deletion for the signed-in person (a Yama session only; script keys, OAuth tokens and Cloudflare Access alone can't, since Access would make the account again; never while an admin views as someone), with their own email typed back; it refuses an admin account, which `YAMA_ADMIN_EMAILS` would make again, and clears the session cookie. In the app it's Your profile, Account settings, Delete account, which also clears the device's plan data, token and cached user. Play's web link is the static `/delete-account/` page: the steps in Yama, the email route for anyone who can't sign in, and what is deleted and what stays without their name. Release backups (`deploy/host.py`, `data/backups/*.db`) are kept 48 hours and at least the newest three (see Database backups, 2026-11-02), so the pages say deleted data may stay in them until they're cleared. The server's log files (`data/logs`, kept `YAMA_LOG_DAYS`, 180 by default; `request_log.rs`) keep, for each write request, its path and the account id that sent it, so a lost or changed record can be traced; they hold no emails (hidden as `[email]`), names or request bodies, and once an account is deleted its id and its decks' ids match nothing. `USER_COLUMNS` lists every column that can hold an account id; a test compares it with the schema (foreign keys to `users` plus owner-like names), and the deletion test writes a row into every listed column before checking that none is left, so a new table that forgets deletion fails the tests. With foreign keys on, a missed reference also makes the final `DELETE FROM users` roll the transaction back.
- **Usage:** per account, decks, collection, games logged and played, plan, lab games in the last 24 hours and waiting, Ask Claude questions and whose Claude it uses (never a key), watched games running, and each allowance; the page lists who has used 80% of one. Totals include the lab's shared queue against its caps.
- **Server:** the deployed commit (`server/build.rs` stamps `YAMA_SERVER_VERSION` from git, or from the `YAMA_GIT_SHA`/`YAMA_GIT_DIRTY` build args `deploy/deploy.sh` passes, since the build context has no .git), start time, sign-in settings, the engine label, card count and card data file, Scryfall imports, the release calendar, database and WAL size, recent backups, the lab's threads and queue, Ask Claude (sidecar answering, subscription connected, own keys on, shared key on the advisor, accounts on it, this month's shared spend against its cap and its models; never a secret), and every watched game with a stop button.
- **Lab runs:** imported global runs, renamed or deleted (their ratings go with them). Importing stays on the command line.

### View as (2026-10-22)

Bryan (2026-10-22): "allow admins to impersonate other people to see their collections and stuff." Admin, People, View as shows Yama as that person sees it, read only (`server/src/view_as.rs`, `web/src/viewing.ts`).

- **Session:** a `yama_view` cookie beside the admin's own session, never replacing it. The `view_sessions` row (migration 0016) stores the hash of the session it was started from, so the cookie works only with that session. It lasts 30 minutes, and ends on Stop, sign-out, the admin's session ending or the admin losing admin. Starting another view ends the last.
- **Who may:** admins only (404 for anyone else, like every admin route); never another admin or yourself. Disabled accounts can be viewed.
- **Read only, in the server:** `view_as::guard` wraps the whole router. While a view is live it refuses every request but GET and HEAD on any path (the API and `/mcp`), except `/api/view/stop` and `/api/auth/logout`, and refuses every WebSocket. The refusal comes before routing, so new routes are covered. GETs the guard lets through carry `ViewAs`, and `CurrentUser` answers as the viewed person. Their last-seen time isn't touched.
- **Hidden:** script keys (`/api/me/tokens`), connected apps (`/api/me/connected-apps`; the OAuth consent check refuses a view itself) and all of Ask Claude (`/api/advisor/*`): the status shows a stored key's last characters, conversations are private, and asking would spend their key or mint a one-question MCP token.
- **Stale views:** a read with an ended view's cookie runs as the admin and clears the cookie; a write with one is refused, never run as the admin.
- **The device:** the web app pauses plan and table sync while viewing (`viewingFlag.ts`), shows a banner with Stop and the time left on every page, and on stop (or expiry, or sign-out) deletes the person's plan bundle and unsent taps from the device. Other open tabs reload.
- **Audit:** every view is a `view_sessions` row, listed in Admin, People, Viewing log, for admins only. Bryan (2026-10-23): too much auditability for an app made for friends, so the viewed person no longer sees a list under Group, You (`/api/me/viewed` is gone) and the privacy page no longer promises one; it still says admins can View as. Deleting either account deletes its rows (`admin/delete.rs`).

### Yama's tools for Claude (MCP, 2026-10-22)

**Private Codex/ChatGPT plugin (2026-11-05):** `plugins/yama/` packages the existing
hosted MCP endpoint with OAuth DCR and setup, deck-building, collection-planning
and Commander-research skills. It adds no server, credentials, user data, card
art or rules documents. `scripts/package_yama_plugin.py` builds a reproducible,
allowlisted ZIP for private account installation; this does not publish a public
listing. Defaults now allow `chatgpt.com` OAuth callbacks alongside Claude's hosts,
while preserving explicit host overrides, loopback support and exact registered
HTTPS URI matching. The skills retain owner privacy, separate research/ownership/
purchase/print/installation state and exact-change approval before applying.
See [package, authentication and verification](docs/codex-plugin.md).

**An add-on for ChatGPT, Claude and Gemini (2026-12-30):** Bryan: "I want to have the add-on type
thing for ChatGPT, Claude, and Gemini for Yama so people can use it from their web-based thingies."
One remote server serves all three; there is no add-on of ours to install. `/mcp/chat` is the
existing server with a fixed list of 22 tools, because a directory reviews a list once and holds an
app to it, and flags servers with dozens. A sign-in that names `/mcp/chat` doesn't open `/mcp`, and
the short list sees and applies only the kinds of change its own tools stage. An app that names no
address, as Gemini may, gets a sign-in for both, and the consent page lists what that opens. Google's
redirect hosts joined the allowlist so Gemini can connect, and Google's grants alone keep one
refresh token, as its guide requires. EDHREC recommendations and Moxfield or Archidekt imports
stay on `/mcp`: the directories want an app to serve its own data. `plugins/yama-public/` is the
package for OpenAI's directory; `directory_proofs.rs` serves the domain tokens. Submitting needs
Bryan's identity and a reviewer account. See [assistant-listings.md](docs/assistant-listings.md)
and [mcp-design.md](docs/mcp-design.md).

**Public guide (2026-10-27):** `/docs/mcp/` is a static, signed-out guide in
`web/public/docs/mcp/`, served independently of the authenticated React app. It documents the
complete tool catalog, Commander workflows, Claude/Codex setup, sources, privacy and proposal
approval. About, the shared site footer, connection settings, What's new and the sitemap link
to it. The service worker excludes public documentation from the private app-shell cache.
Update the guide when capabilities or connection instructions change.
The production app registers `/sw.js` with a content-derived version query, computed by Vite,
so CDN retention of an older worker cannot delay new public-page cache exclusions. Its root
scope and existing offline caches are preserved.

Bryan asked for "a full MCP" to work on his decks, for Ask Claude and for outside clients, from one toolset; Claude may change everything, but should recommend review before editing. Design and slices: `docs/mcp-design.md`. Slice 1 (read tools), slice 2 (staged changes, below) and slice 3 (OAuth sign-in, below) are built:

- **One endpoint** (`server/src/mcp/`): `POST /mcp`, MCP's Streamable HTTP transport, stateless, plain JSON replies (no server-sent events, no session id); `initialize`, `ping`, `tools/list`, `tools/call`, notifications get 202, `GET` is 405. A browser `Origin` other than the server's own is refused. Logs carry the tool name and outcome, never arguments or results.
- **Two credentials, no sessions:** a script key with the new `mcp` scope (Decks, Plans, Settings, "For Claude"; `plan:sync` keys can't use the tools and `mcp` keys can't sync), or a one-question token (`yama_ask_`, in memory, hashed) that `ask_route` mints for each question when `YAMA_ADVISOR_TOOLS_URL` is set and drops when the answer ends (15 minutes at most). Both resolve to the account through `auth::user_by_id`, which applies the disabled and open sign-up rules.
- **Tools** (`mcp/tools.rs`), read-only, owner-checked like the pages: `overview`, `deck` (by name or id, with Commander checks and Game Changers), `plan_deck`, `review_queue`, `find_cards` (the search grammar, through `cards::search`, shared with the search page), `card` (Oracle text, legality, Game Changer, dated prices of the default and cheapest playable printing, the copies they own and where, rulings on request), `check_list` (validate a list without saving), `lab_runs`, `lab_run` (each engine's result in words: the paired difference and interval, the verdict, the unscored games by reason, the settle estimate with what adds the pods, and live progress; admins also see the count of earlier Phase games in the shared queue, without other accounts' run or deck details; for both-engine runs the ETA and queue position are Phase-only), `lab_games` (one engine's games pod by pod, or `only: unscored`; with `game`, its schedule line, result line and every seat's list in the lab runner's deck format, so a game can be replayed locally; for head to head and tournaments, `deck` or `table` gives those tables game by game), `precon`. The longer ones reuse `advisor::context::build`. `find_cards` and `card` count against the search rate limit.
- **Ask Claude with tools:** the sidecar gives `query()` exactly one MCP server, `{type: "http", url, Authorization: Bearer <question token>}`, allows only `mcp__yama`, keeps `tools: []` (none of Claude Code's own tools) and `strictMcpConfig`, and allows 16 turns instead of 1. It streams a `tool` event (the tool's short name only) that the panel shows as "Looking up cards…". The instructions tell Claude to check a card with `card` before recommending it.
- **Outside clients:** `claude mcp add --transport http yama https://yama.ing/mcp`, then `/mcp` and Authenticate (OAuth, below), or a claude.ai custom connector with the same URL, which also shows up in Claude Code and the phone app. A key still works for clients that can't sign in: `--header "Authorization: Bearer <key>"` (Settings shows that command once, with the key).

**Small default answers (2026-11-11).** `overview` on a large account outgrew what a client accepts (62,304 characters on Bryan's), so the tools' default answers now have a budget, checked by `mcp/tests_budget.rs` against a fixture account larger than his: 20,000 characters, 8,000 for `overview`. `overview` (`mcp/overview.rs`) counts decks, plans and notes and lists the first few of each, with a deck's configurations under it instead of as decks of their own; `section` lists one kind in full, a bounded number of bounded rows at a time. `review_queue` and `changes` page the same way (`limit` plus an opaque `cursor`, `mcp/page.rs`, tied to the list it came from); `changes` gives one change whole by `id`; `games` lists 10 and keeps its `offset`. JSON answers are compact.

**What the app does that had no tool (2026-11-11).** Five more staged tools and one filter: `update_deck` (a deck's name and declared bracket), `remove_wish`, `create_container`, `edit_copies` (a finish or proxy mark for some or all of a card's copies in one container, a note or price paid for all of them, since the collection keeps one of each for a row of identical copies) and `remove_from_collection` (the change pins the exact rows and how many leave each; copies that are not all alike have to be told apart by set and number, finish or proxy); `list_games` takes `playgroup` and lists that playgroup's games for a member, including ones they weren't in (membership is checked in the history query, `games::history_page`). The collection and wish tools apply through the code the app's own routes use (`collection::apply_op`, `collection::insert_container`, `plan::wants::remove`); `update_deck` has its own UPDATE and shares the name check (`decks::deck_name`). Each binds the owner in every query and re-reads the rows when applied. A collection change marks itself applied inside its own transaction (`first_apply`, a row in `applied_ops`), so a retry after a crash between that commit and the change's status does nothing; `move_cards` had the same hole and has the same mark. `assistant_changes.kind` no longer has a CHECK (migration 0076): the tool table names every kind and what applies it. Still without a tool: logging or correcting a game, moving a deck to a box, deleting a container, changing a copy's printing (docs/ui-mcp-parity.md; all but the games have one since).

**Staging safety (2026-11-11).** Four gaps the project review found are closed. Every staging tool takes an optional `op_id`: a call repeated with it and the same arguments answers with the change already staged (`assistant_changes.op_id` and `op_hash`, migration 0075, unique per owner), so a retry after a lost reply stages once; an op id reused for a different request is refused. `save_research` refuses a document that would stop a plan (it no longer has the deck or build the plan tracks) unless the call passes `stop_plans: true`, which Ask Claude can't; its annotation now says it can destroy. Tool calls are counted per account in memory: 120 a minute for everyone but admins, 200 a day for open sign-up accounts, refused as a tool result that says how long to wait; reading a resource counts as a call. Applying and discarding lock per account instead of one lock for everyone.

**One tool registry (2026-11-11).** Every tool is one `registry::Tool` (`server/src/mcp/registry.rs`): name, aliases, title, description, kind, who is offered it, schema, handler and, for a staging tool, the stored kind with its apply function. The list, the call and the apply of a staged change read the same entry, replacing two tool tables and three hand-written matches. Arguments go through one set of helpers (`mcp/args.rs`); a value that is too long now says so instead of "is missing". `store_stock` used its own copy of the store lookup, which matched retired stores; every store tool now uses `changes::their_store`. Research read tools' annotations no longer carry the two hints that only apply to writes.

**Results and paging (2026-11-11).** Every list pages with `cursor` and `next_cursor`, with the older `page` and `offset` arguments still accepted. JSON answers declare an `outputSchema` and are also given as `structuredContent`; `find_cards` answers with rows. `detail: "summary"` shortens `games` and `collection_cards`. A missing price is `null` beside a `null` date. An answer over 40,000 characters is cut with a `chunk` for the rest instead of being refused (`registry::respond`). Answers carrying outside or other people's text say so.

**Tool names (2026-11-11).** The tools follow one convention (`list_`, `get_`, `search_` for reads, a verb and a noun for writes; `deck`, `plan`, `run_id`, `card`, `reason`, `as_of`, `query`, `limit`, `cursor` for arguments). 37 tools were renamed; the table is in `docs/mcp-design.md`, "Names". Every older tool name and argument name still works (`registry::Tool::aliases` and `renamed`), so a connected client needs nothing; only `tools/list` changed. Stored change kinds are unchanged. Paragraphs in this file written before that date use the names the tools had then.

**A deck and the cards it is made of (2026-12-27).** Two precons Bryan had bought couldn't be recorded through the MCP: one deck's box had another name than the deck, and the other held one basic land in two arts. Four gaps closed (`mcp/changes.rs`, `mcp/changes/collect.rs`, `collection/deck_box.rs`):

- `update_deck` takes `box` (a container by name, path or id; null unlinks) and writes `decks.container_id`, nothing else. It refuses another live deck's box, which the deck's settings page allows, because an assistant naming the wrong box is likelier than two decks sharing one; and any live deck's swappable spares, as the page does. The apply asks the same function again (`box_taken`) and refuses when the deck's link changed meanwhile.
- `collect_deck` stages the deck page's Add to my collection. Its dry run writes the summary, and the change keeps what that run would do: the deck's version, the box, and each printing with the copies added, left out and moved, by collection row. The apply runs the same code twice in one immediate transaction, first dry: if the result isn't what was reviewed, it refuses and the change stays pending. `first_apply` marks it done in that transaction, so a retry after a crash adds nothing.
- **Exact copies** (`deck_box::ExactCopies`). `deck_prints` keeps one printing per card, and several would reach the deck page, prices, exports and the print pages for the sake of a few basics. So the exact copies are said when the cards are collected (`collect_deck`'s `copies`, a pasted list), checked to be the deck's list card for card, and kept only as collection rows. What's missing is still counted by card in any printing, so a box is never overfilled.
- `save_deck` read lists with `decks::parse_list`, which drops "(SET) 123 *F*". It still takes the cards from there (names must match exactly), and now the printings from `deck_import::read_list`, saved in the version's transaction.
- `edit_copies` takes `set`, `number` and `current_finish`, since a box can hold two printings of a card with only one of them really foil. The change names the printing it takes, and the apply refuses if it would take other copies (another printing, finish, condition or proxy mark) than it was staged for. Changes staged before this carry neither field and apply as they did.


**Read, stage and apply scopes (2026-11-11).** The OAuth consent page offers what an app asked for or less: read only (`mcp:read`), read and suggest changes (`mcp:stage`), or everything (`mcp`, as every earlier connection has and keeps). The token says the scope given, `tools/list` shows only what it allows, and Connected apps says each app's level. No migration: the scope was already stored per grant.

**Tools for anyone's account (2026-11-11).** `tools/list` shows the store, dataset and lab tools only to an account that has stores, a dataset, or lab runs or the access to start them (`registry::Needs`). The server instructions and the longest descriptions were rewritten to describe the tools for any account and shortened; the longer notes are the resource `yama://guide/tool-notes` (`docs/mcp-tool-notes.md`, copied into the image build like the other embedded documents). `get_game` returns an online game's log as the caller saw it.

#### Persistent deck research and review (2026-10-27)

Shown under **Plans** since 2026-11-04 (see "One plan page" below); before that as **Agent notes**
from 2026-10-28 (Bryan asked whether Research is "essentially just state
for you to base, like an MCP context"; it is). The index and each note say so: notes are what agents
save with `save_research` for the next agent, they change nothing and need nothing from him, a
note's deck is flagged when that Yama deck (main deck, same name) changed after the note was saved,
and anything he should decide is in Review. The URL stays `/decks/research`.

Research is an owner-scoped document and separate review operations (`0032_research.sql`),
served under `/decks/research`. A research scenario tagged `purpose: permanent_real_wishlist`
is a standing genuine-card wishlist, displayed outside acquisition choices and excluded from
order totals. It records printed-copy history without inferring a purchase quantity or a local
quote; all card/reason/detail fields use the existing validated scenario item schema.
Research stores complete alternatives, concrete gameplay profiles,
combos, sources and dated acquisition allocations. It does not replace installed decks or
approve planner changes. `save_research` and `review_research` (and, since 20 November 2026, `track_build`) are explicit exceptions to staged MCP writes:
they directly store research notes and stated preferences only; `research` reads them and their answers. Session import and
the CLI share validation/storage. Upsert is idempotent by content hash; owner-bound reviews
have client op ids, expected versions and target fingerprints, with old/retired answers kept.
See [the bounded format and APIs](docs/research-format.md). No research URLs are fetched by
import, raw HTML is never rendered, and all user queries bind the authenticated owner.

Card references share a lazy hover/focus and pinned tap preview across deck, collection, plan,
research and change-review surfaces. They resolve exact names in the local catalog first;
`GET /api/cards/preview?name=...` falls back for newly revealed names through the existing
bounded and paced public Scryfall cache. It forwards one card name, no private list or user
credentials, and writes no cards or collection records. Public stock lists enhance their
sanitized image links with `/card-preview-v1.js`; their CSP permits self-hosted scripts only.
The `/precons` and `/commanders` lists filter as you type and load the next page on scroll
with `web/public/public-list-v1.js` (Bryan, 1 Nov 2026), served content-addressed at
`/precons/assets/list-<sha256>.js` like the stylesheet: it fetches the same server-rendered page and
swaps or extends its `#results`, so the HTML stays the one rendering and the form and Next link
still work without script. The CSP's `connect-src 'self'` allows only those same-origin fetches.
Research accounting distinguishes all 100 cards (commander, main and repeated basics), exact
swap differences, and acquisition supply including projected sealed stock. Gameplay profiles
and GC slot reasons replace unexplained numeric power ranges. Sealed purchase prerequisites
stay separate from singles quotes and print requirements.

#### Bracket build choices and reversible inserts (2026-10-30)

`/decks/builds` brings owner-scoped saved decks, plan bracket builds and full research lists
into one selector. Buildable now (the default) and Aspirational are separate tracks. Only research
with an explicit `acquisition.track: owned_now` allocation is shown as buildable now; old plans
without that audit remain available under Other saved versions, explicitly availability unchecked;
that mode also permits Stock, Current and Legacy as destinations. Arrived prints count once, planned
orders do not. Brackets 2/3/4 are explicit choices; different plans and playgroup modes keep
their source, date/revision and guide links. A research starting snapshot is Legacy, never the
current sleeved deck. Current is loaded from the live saved list. Stock stays visible;
old now/after-prints configurations are collapsed under Legacy without deleting versions,
changing games, changing sharing, or marking installs. No source lists or approvals are mutated.

Two selected complete lists produce quantity- and board-aware differences (including repeated
basics and commander moves). The print view is a portrait US-Letter duplex sheet: 2.5 × 3.5 inch
inserts, nine slots on each side, .5 inch horizontal and .25 inch vertical margins. Fronts show
A to B; backs reverse each row and mirror columns for long-edge flipping. Partial sheets retain
blank slots. Long changes continue on numbered inserts at 3–6 swaps per insert; detected overflow
blocks printing. Source revisions and saved version identifiers travel on the inserts. Labels
remain assessments from their source, not a fresh legality, combo or physical-install assertion.

#### UI and MCP parity (2026-11-09)

Bryan: anything a person can do in the UI they should be able to do through the MCP, and the
reverse, for the most part. `docs/ui-mcp-parity.md` is the map of record: each capability, which
side has it, the backlog of gaps and the capabilities that need a design before they get a UI.
Read tools share the page's function (refactored to take the pool and owner id); MCP writes stay
staged for review. Some things stay one-sided on purpose (camera, live table, files, credentials,
sharing settings, admin).

#### Commander research and workflow parity (2026-10-27)

Bryan asked to bring the useful capabilities of other Magic MCPs into Yama, using independently
written implementations rather than copying their code. Scope and provenance are in
`docs/mcp-parity.md`. Native tools in `server/src/mcp/research/` add full online Scryfall search,
a card's printings (from Yama's own card data and latest prices since 2026-11-02, no outside
request), EDHREC recommendations, Spellbook public/deck combo discovery, public Moxfield and
Archidekt lists (only from sites `YAMA_DECK_LINK_SOURCES` enables, as for deck import),
current official numbered rules, consolidated deck/ownership/budget analysis,
comparison, history, collection filtering, seeded hands, exact source-draw probabilities and an
explicitly bounded lands-only mana sequencing model. The existing offline search is unchanged.

One public HTTP client has fixed provider hosts, no redirects or credentials, bounded streamed
responses and request timeouts, paced requests and Retry-After cooldown. Since 2026-11-02 a request
takes its provider's next turn without holding anything while it waits, and is refused if that turn
is more than 8 s off; each person may make 60 outside requests in 15 minutes (answers already held
don't count), apart from the 120-a-minute card search limit. GET answers are kept in memory (32
entries / 16 MiB, least recently used out first) and in `research_cache` (migration 0061, 32 MiB),
for as long as each provider's answers stay useful (Scryfall 6 h, public decks 3 h, EDHREC and
Spellbook searches a day, the rules page a day, a dated rules text 30 days), so restarts and other
people reuse them, and every answer carries its provider and fetch time. Identical requests in
flight share one fetch, and the rules are parsed once per edition. Private deck POSTs are never
cached. The deck checks pace their Spellbook requests in the same lane, so a 429 from either holds
both off. Sending a list to Spellbook
requires the person's requested lookup and `share_list=true`, respects `YAMA_DECK_CHECKS=0`, and
sends only card names/quantities. Personal filtering of EDHREC candidates stays local. External
content is data, not instructions. Rules are discovered on Wizards' current rules page and fetched
at runtime, never bundled. Live market observations and stored snapshot dates remain distinct;
missing prices stay missing. Descriptive roles/mana counts and simplified seeded rates make no
claim of actual castability or improved win rate.

`save_deck` stages a complete validated Commander list for creation or replacement, using the
existing `edit_deck` change kind with a `complete_list` payload. It pins the list and base version;
Apply rechecks ownership, current version and validation. The deck/version and applied change
marker commit in one transaction. Ask Claude cannot apply its own proposals. Immutable versions
provide snapshots and restores without a second deck store. Both Ask Claude and outside clients
use the same tools. `prompts/list`/`prompts/get` expose review, construction and rules workflows;
`resources/list`, `resources/templates/list` and `resources/read` expose sources and owner-checked
deck/card resources under the same MCP authentication. No separate external MCP is installed.

#### Staged changes (slice 2, 2026-10-23)

"Recommend review before editing" is a rule in the tools (`server/src/mcp/changes.rs`, migration 0020, `web/src/advisor/Changes.tsx`):

- **Write tools stage, never change.** `edit_deck`, `propose_swap`, `answer_review`, `mark_bought`, `mark_installed`, `start_lab_run`, `more_lab_games`, `run_lab_again`, `cancel_lab_run`, `add_to_collection`, `move_cards` and `set_condition` check their arguments against the caller's rows (card names resolve, with close names when they don't; the swap exists, found by plan and card in, and card out when several match; containers are theirs; the game count is one they may choose) and insert a pending row in `assistant_changes` (kind, one-line summary, details, the payload applying needs, `via` question/key/oauth, and for Ask Claude the conversation and answer ids). At most 50 pending per account. `edit_deck` refuses an edit that adds a Commander problem the list didn't have (a second copy, a 100-card deck left short; a deck already the wrong size may still grow) and records the version it was made against. Tool annotations: read tools `readOnlyHint`; staging tools not read-only and not destructive; `apply_change`/`discard_change` destructive.
- **Applying** (`POST /api/assistant/changes/{id}/apply`, or `apply_change` for a key or OAuth caller) runs the change through the pages' own code: a deck edit is `decks::insert_version` with the note "Suggested change: …" (after `deck_writes` and the same new-problem check), only if the deck's current version is still the one it was made against; plan changes are planner ops through `plan::inputs::apply_ops` (an idea, a review answer, a bought or installed mark, device `claude`), so imported plans get them through the repo's `pull.py` like a tap; a lab run is `lab::experiments::create_with` under the person's allowance (`start_lab_run` takes every mode the pages do: change, compare, solo and versus, lists as their decks, precons or pasted text, the field, the engines and both AI levels); more games are `more_with` against the pod count seen when staged (a second change staged at the same time fails with the new count instead of adding twice), again is `again_with`, cancel is `cancel` (lab tool kinds: migration 0028, 2026-10-24, Bryan: Claude should be able to keep running the lab itself); collection changes are collection ops (`collection::apply_op`; a move takes whole rows with an update and splits a row with an adjust plus an add). Plan, lab and collection ops use `claude-<change id>` as their op id, so a second apply can't repeat them; one apply runs at a time on the server. A failure stays on the change as `error` and the change stays pending; success stores `result` (a label and the page that shows it).
- **Who may apply:** Ask Claude's question tokens get no `apply_change`/`discard_change` (not listed, and calling them is an unknown tool); the person presses Apply. Keys and OAuth sign-ins get both; their descriptions and the server instructions say to apply only a change the person said yes to in the conversation.
- **Where it shows:** the answer that staged it in the Ask Claude panel (the advisor makes the answer's id before asking, and the question token carries it), refreshed after each tool call and when the answer ends; Decks, Suggested changes (`/decks/changes`, pending by source, then "Decided lately"); and a banner on Decks while any wait. `GET /api/assistant/changes` lists pending ones, `?status=all` the last 100, `?conversation=` one conversation's. Deleting an account deletes its changes; deleting a conversation leaves them on the list.
- **Proposal presentation (2026-10-27):** Changes are provider-neutral in the UI: Suggested changes, with source labels for Yama’s assistant, script-key MCP clients and external OAuth apps. The owner-scoped changes API projects an allowlisted `preview` from existing stored deck-edit and plan-idea payloads, with target, separate additions/removals, quantities, reasons and optional deck-check text. Card metadata is resolved in a batch; images are Scryfall runtime URLs with full-card zoom. The preview never sends the execution payload or infers pairings from array order. Existing pending proposals work without restaging or a migration. Reasons render as escaped paragraphs and lists above the action buttons; deck checks are a disclosure. Complete-list `save_deck` proposals retain their full-list text and checks rather than implying swaps. Other change kinds and older servers retain readable text. Apply/discard, ownership and stale-version checks are unchanged; stable operation IDs retain their historical prefix.
- **Not built:** Bryan turning `apply_change` off for keys (Claude Code's permission prompt shows every call). The daily cap on tool calls for open sign-up accounts was built on 2026-11-11 ("Staging safety" above).

#### OAuth sign-in for the tools (slice 3, 2026-10-22)

Bryan wanted Claude to connect without pasting a key, from Claude Code and from claude.ai's connectors (`server/src/oauth/`, migration 0018, `web/src/oauth/`).

- **Discovery:** `/mcp`'s 401 carries `WWW-Authenticate: Bearer resource_metadata="<base>/.well-known/oauth-protected-resource/mcp", scope="mcp"` (plus `error="invalid_token"` when a token came). The protected resource metadata (RFC 9728, also at the root path) names `<base>/mcp` and the issuer `<base>`; the authorization server metadata (RFC 8414) lists the endpoints, `code` only, `authorization_code` and `refresh_token`, S256 only, `none`/`client_secret_basic`/`client_secret_post`, scopes `mcp` and `offline_access`, and `authorization_response_iss_parameter_supported`. `<base>` is `YAMA_PUBLIC_URL`, never the Host header; without it every OAuth route is a 404 and the challenge is a bare `Bearer`. No Client ID Metadata Documents: fetching a URL a client names is a server-side request we don't need, and without the flag Claude registers through DCR.
- **Registration** (RFC 7591, `POST /oauth/register`): redirect URIs must be loopback (`http://localhost`, `127.0.0.1`, `[::1]`, any port) or https on `YAMA_OAUTH_REDIRECT_HOSTS` (claude.ai, claude.com, chatgpt.com and, since 2026-12-30, Google's three account-linking hosts by default; an explicit value replaces the list), else `invalid_redirect_uri`; an open https redirect would let anyone collect a Yama grant with a link (`oauth/redirect.rs`). Claude registers as a public client (`none`); RFC 7591's default `client_secret_basic` gets a secret, stored hashed. Names are the app's claim: hidden characters stripped, 80 characters, shown only as text. 30 an hour per address, 500 waiting for a first sign-in, 5,000 in all; ones never used are swept after a day, ones with no connection left after 30 days.
- **Consent:** `/oauth/authorize` is a page of the web app outside the shell (the normal sign-in first; the address is kept). It asks `GET /api/oauth/authorize?…` to check the client, the redirect URI (exact, or loopback with any port and loopback host), `response_type=code`, an S256 challenge, the scope, `state` and `resource`. A bad client or redirect URI is an error on Yama's page, never a redirect; the app's other mistakes go back to it (`error`, `state`, `iss`). The page shows the app's name, where it sends you back (loopback says "a program on this computer"), the account, what the tools allow (read, and suggest changes that wait for the person's Apply) and a caution. Allow and Deny `POST /api/oauth/authorize` with the session (Origin must be `<base>`); the answer is the redirect with `code`, `state` and `iss` (RFC 9207) or `error=access_denied`. Refused while an admin views as someone (the view guard refuses the POST before routing, and the check refuses the GET itself), and for accounts `may_use_yama` rejects.
- **Codes:** random, SHA-256 in `oauth_codes`, single use, 2 minutes, bound to the client, the exact redirect URI, the challenge, the account, the scope and the resource. A failed exchange (wrong verifier, redirect or client) leaves the code alone; a second exchange of a used code revokes the grant it made.
- **Tokens** (`POST /oauth/token`, form-encoded, `no-store`, RFC 6749 errors): `yama_oat_` access tokens (1 hour) and `yama_ort_` refresh tokens (30 days), stored hashed in `oauth_tokens` under a grant (`oauth_grants`: account, client, scope, resource, created, last used, revoked and why). Exchanging a code replaces the account's earlier grant for the same client. Refresh tokens rotate; a used one presented again revokes the grant, except within 10 seconds of its first use (two refreshes racing after a 401). `resource`, when sent, must be `<base>/mcp` in canonical form. `POST /oauth/revoke` (RFC 7009) revokes the token's grant if it's the caller's.
- **Where tokens work:** `mcp::caller` accepts a live access token (`Via::OAuth`) and resolves the account through `auth::user_by_id` (disabled and open sign-up rules), recording the grant's last use at most once a minute; tool calls go through the same tools and limits as a key. `CurrentUser` refuses any `yama_oat_`/`yama_ort_` bearer outright, without falling back to the cookie, so every other route is a 401.
- **Connected apps** (Decks, Plans, Settings, "Connect Claude"): the Claude Code command and the claude.ai steps, then each live grant (name, kind, connected, last used) with Disconnect, which revokes it. Script keys stay below. Hidden while an admin views as the person. Withdrawing an invite or deleting the account ends its connections (`admin/delete.rs` deletes grants, their tokens and codes); a disabled account's tokens are refused while it stays disabled.
- **Logs:** ids and outcomes (registered, approved, denied, connected, revoked and why, replay or reuse warnings), never a token, code, verifier or secret.

### Scan this deck (2026-10-29)

Bryan (2026-10-29): scan all 100 cards of a physical Commander deck with Yama's camera scanner and save the result as a new version of that deck. Code: `server/src/deck_scan.rs` (+ `deck_scan/tests.rs`), `web/src/decks/DeckScanPage.tsx`, `deckScan.ts`.

- **On the deck page**, "Scan this deck" (under More actions on phones) opens `/decks/:id/scan`. The camera is the scanner in `identityOnly` mode: only the card's name matters, so no printing lookups or picker, and Keep adding adds each card the camera knows unless its art looks like another card. "Use a photo" and typing a name are the fallbacks. The page counts physical cards toward 100, shows whether the deck's commander has been scanned (with "Add it without scanning" for one kept outside the box), flags a second copy of anything but a basic, and lets each card be fixed (one copy renamed) or removed. The scan in progress is kept in the device's localStorage (`yama.deckScan.<deck>`) until it is saved, so a reload or a locked phone doesn't lose it.
- **Check before saving** (`POST /api/decks/{id}/scan/check`, saves nothing): the names are read like an import's (`cards::resolve_names`), compared with the current list by copies of each card over the commander and main deck (in, out, unchanged, and a changed commander), and given `decks::validate`'s Commander checks (100 cards, singleton counted across commander and main deck, color identity, legality from the last card import). Problems are shown, not enforced: the scan records what is in the box. Unknown names block saving.
- **Saving** (`POST /api/decks/{id}/scan`) always adds a version, never overwrites one. "Make this the deck's list" (on by default) makes it current, so the deck page, games and plan installs (`plan::installed`, which reads the current list) follow it; the replaced list stays in History, where "Restore this list" switches back. Unticked, it is saved in History only (`decks::insert_saved_version_in`: not current, no outside check queued, `deck_versions.history_only` set by migration 0040). Restoring it saves a new current version, so a history-only version is never the deck's list itself; logging a game (`web/src/table/versions.ts`) skips it when crediting the list played on a day, and History labels it "scan saved in History". If the deck's current list changed after the check (`based_on`), saving either way is refused with 409 (the new version is built on the list checked, including its sideboard) and the page asks to check again. A scan the same as the current list saves nothing. Idempotent by `op_id` (`applied_ops`, kind `deck.scan`). The scan covers the commander and main deck; the current version's sideboard is carried over.
- **The collection isn't changed by a scan.** Scanning identifies cards, not printings, finishes or which binder a copy came from, so writing copies from it would invent data and could duplicate copies already filed elsewhere. After a scan becomes the list, the page links to the existing "Add to my collection" preview (`collection::deck_box`), which counts the box's copies of each card in any printing, so a card the box already holds is never added twice, and shows what it would move or add before it does. Copies of cards that left the list stay in the box until moved by hand, as that preview reports.

### Check this deck (2026-11-01)

Bryan (2026-11-01): "Check without saving could be useful. It could just tell me like what cards I need to swap or what card shouldn't be in the deck as I'm going through and it could like highlight or make a sound." Code: `web/src/decks/DeckCheckPage.tsx`, `deckCheck.ts` (verdicts), `checkTargets.ts` (what to check against), `checkSound.ts`. No server code: it reads what the deck page, History, plans and research already serve.

- **On the deck page**, "Check this deck" sits next to "Scan this deck" (under More actions on phones) and opens `/decks/:id/check`.
- **What the box should match:** the deck's current list (the default); its other configurations and, on a configuration, the main deck's list; earlier versions from History; the linked plan's lists (stock, now, after prints) and bracket builds (`bracketBuilds`); and research bracket builds matched to the deck. The choices come from `buildFamilies` (`buildCatalog.ts`, the same catalogue as the bracket-builds page) plus `/api/decks/:id/versions`, so there is no second model of a deck's builds. Research starting snapshots aren't offered: they are dated baselines, not builds.
- **Verdicts on the device:** the chosen list is loaded once (the deck's own list is already there; another saved list or version is one request), then each card scanned is classified locally (`classify`): belongs, take out (not in the list, or a basic beyond the list's count) or already seen (a second copy of a non-basic). Names match by front face in any case. No request per card.
- **What goes in instead** (`insteadOf`): the known swaps for the deck, either way round, whose other card is in the list: the chosen build's own swaps (plan slots' `replaces`, research `card_out`/`card_in`), then the plan's planned swaps and bracket bags. Where that card is comes from the plan's source sentence (`swapSource`, `bagSource`, `slotSource`), a research swap's acquisition record, or, for a saved list, where your copies are (`locations`).
- **Signals:** a big verdict block over the camera and on the page, in the status tones (good, bad, warn). Web Audio tones made on the device (`checkSound.ts`), unlocked by the first tap; vibration where the browser has it (not iOS Safari, whose silent switch also mutes the tones). Mute is a device setting (`yama.deckCheck.mute`).
- **Nothing is saved** to the deck, plan, collection or installs. The check in progress (cards and chosen target) is kept in localStorage (`yama.deckCheck.<deck>`) like a scan draft, using the scan draft's shape so `addCard`, `fixCard` and `removeCard` work on it. "Save as a deck scan" copies its cards into the deck scan's draft (asking first if one is in progress) and opens Scan this deck, which checks and saves as usual.

### Deck import (2026-10-22)

Bryan (2026-10-22): "we need to work on importing decks. Make that better." Add a deck is a page now (`/decks/import`, `web/src/decks/ImportPage.tsx`); docs/deck-import.md has the sources and what each site allows.

- **Getting the list out:** a guide per source (Moxfield, Archidekt, Arena, MTGO, ManaBox, Mythic Tools, TappedOut, Deckstats, EDHREC, MTGGoldfish, typed), in `web/src/decks/guides.ts`. In: paste, files (.txt, .dek, .csv, .json; several at once), drag and drop, the clipboard button, and Android's share sheet (the manifest's `share_target` opens `/decks/import?text=&url=&title=`).
- **Reading it** (`server/src/deck_import/`, `POST /api/decks/import/preview`): `formats.rs` reads every format into one shape; `names.rs` matches names (exact, then forgiving, then suggestions); `links.rs` recognizes deck links and fetches only from sites switched on in `YAMA_DECK_LINK_SOURCES` (none by default: Moxfield doesn't allow it, Archidekt's terms need permission). Nothing is saved by the preview.
- **Checking it** (`web/src/decks/importLogic.ts`): count to 100, commander (marked, guessed or picked), colour identity, extra copies, unknown names with "did you mean" buttons. Count, colours and copies warn; only unknown names and a missing name block saving.
- **Saving:** the deck routes, with the cards and the printings the source named (`prints`, kept in `deck_prints`, migration 0013; exports prefer an owned copy, then this printing, then a paper default). Edit list on a deck's page (`/decks/:id/edit`) saves a new version, or a new list, and shows what goes in and out first, as pairs of cards.

### Deleting collection containers (2026-11-02)

Selecting a binder, box, deck box or list in Collection exposes a delete action beside its heading. A confirmation explains that cards become loose cards and saved decks remain. The owner-scoped delete transaction merges matching loose rows through collection ops, unlinks saved decks and removes the container. The page refreshes collection totals, containers and deck ownership views after success; failed requests keep the confirmation open for retry.

### A deck's cards in the collection, and Mythic re-imports (2026-10-23)

Bryan (2026-10-23): "there should be an option to add all the cards from a deck you imported to your collection". His collection came from a Mythic Tools export of his bulk boxes only, so his decks showed 13 to 33 of 100 cards as owned; and a newer Mythic export added every row again. Both are fixed for everyone (`server/src/collection/deck_box.rs`, `server/src/collection/mythic.rs`, migration 0021). Server-planned bulk changes are applied as ordinary collection ops in one transaction; their ids carry the count of the owner's applied ops (`collection::op_stamp`), so a retried request applies once and a later run after any change gets fresh ids.

- **Add to my collection** (deck page button; the deck import offers it after saving, `/decks/{id}?collect=1`; `GET`/`POST /api/decks/{id}/collect`; `yama-server collection add-deck`). The target is a state: the deck's box holds its list (commander and main deck, not the sideboard). The box is the container `decks.container_id` links, or a new `deck` container named after the deck (" (2)" when another live deck has a box by that name), then linked. Each missing card is added in the printing `deck_prints` names, else `decks::collection_printing` (paper, not a promo or gold-bordered or other side product, nonfoil, Scryfall's default, English, newest). A card the deck marks as a proxy (`deck_prints.proxy`, from a CSV's Proxy column or an Archidekt "Proxy" category) is added as a proxy. Copies of exactly that printing, finish and proxy-ness outside deck boxes can be moved in (the web's default), left with new copies added, or left with the card left out; a container of kind `deck`, or any container a live deck links, is never a source. The deck's list is never changed and nothing re-syncs it from the box. The preview says how many copies the box holds that the list no longer has; adding never removes them. The command line leaves same-printing copies where they are unless `--move-same-printing`, because a box imported from elsewhere may hold other physical copies.
- **Mythic Tools re-imports count copies.** A copy kind is printing, finish, language and proxy (condition is noisy between scans; altered, signed and misprint are rare and don't count either). F is the file's total of a kind, Y Yama's total across every container and unfiled. F > Y adds F − Y to the containers the file names, where the file has more than Yama, matching Yama's copies to the file's rows by condition first. F ≤ Y adds nothing, so copies moved in Yama (into a deck box) stay put. Copies in a container the file names beyond what the file lists there are "no longer in this export": shown, and removed only with the checkbox or `--remove-missing`, before adds, so a move between two named containers follows. Unfiled copies and containers the file doesn't name are never touched. The same file again adds nothing (`mythic_imports` by SHA-256, and the old `mythic:<hash>:<row>` op ids for files from before). A container Mythic retyped (Bryan's "bulk" was a list on 2026-10-09 and a box by 10-18) is the same container when Yama has one of that name in another type (decks excepted); it takes the file's type. The web shows a dry run (`?dry_run=1`) before importing; `yama-server import-mythic` does the same.
- **Deck containers in a Mythic file** still make or update decks (`decks::sync_deck_from_container`), which now keeps the deck's existing commanders while they're in the container, so a deck with several legends no longer loses the one its owner picked. Only decks the sync made (folder "Mythic Tools") follow their container: a deck made another way whose box the file names (imported on the web, then "Add to my collection") keeps its list, since the box can hold more than the list.
- **Command line for fixing someone's decks:** `import-decks DIR --update` makes a file whose name matches a live deck (any case) a new version of it, read and saved with its printings the way the web import does (`deck_import::read_list`), and adds no version when the cards are the same. Without `--update` a name a live deck already has exactly is skipped, as before. `deck archive` and `deck rename` match names in any case and refuse a name two live decks share. `deck configure` (29 Dec 2026) adds a configuration to a deck from one list file, for an account the MCP can't reach. It makes it in one transaction with `decks::create_configuration_in`, as the deck page and `new_configuration` do, so visibility and takedowns follow the same rules; then it saves the printings and proxy marks the file names. It holds the list to the assistant's check (no unknown card, a legal 100) and refuses a label the deck's lists already have, which is what makes a rerun safe, as it has no op id. `--dry-run` runs the same transaction and rolls it back.
- **Command line for an account's sharing** (29 Dec 2026, `server/src/sharing/cli.rs`): `deck share` sets the visibility of one live deck or all of them, and `user profile` sets the handle and the name an account goes by, so an admin can set an account up when its owner asks. Viewing as someone on the web stays read-only (`view_as.rs`). The commands share the web's code rather than repeat it: `sharing::set_deck` (the deck's `PATCH`), `set_live_decks` (`POST /api/me/sharing/decks`), `set_handle` (`PUT /api/me/sharing`) and `auth::chosen_name` (`PATCH /api/me`), so takedowns, reserved and filtered handles and share tokens work the same. `new_deck_visibility` and `public_listed_at` never change here: an account from before public by default is still listed only once its owner answers. Each command is one transaction, rolled back for `--dry-run`, and is recorded as every command is, by its line in the server's log.

### Sell lists for store buylists (2026-11-02)

Bryan (2026-11-02): "I need the ability to grab cards from my collection that I might want to sell in the formats allowed by these stores." Local buylists run on platforms that take a file or a pasted list and quote each card before anything is sent; Yama writes that file and never contacts a store.

- **Sell list** (Collection page, `web/src/pages/SellSheet.tsx`) takes the cards of the current view: a container, loose cards or every card, with the name filter. Choosing by hand means putting the cards in a list container and opening it. The sheet narrows by a minimum market price (copies with no price are left out unless asked for, never judged as $0) and leaves out deck boxes unless the view is one; every row can be unticked or sold in part. Proxies and printings missing from Yama's card data never go in a list, and are named under "Left out".
- **Formats** (`web/src/pages/sellList.ts`, from each platform's documentation read on 2026-11-02): SortSwift's buylist CSV (Scryfall ID, name, set, number, quantity, condition with DMG as DM, printing Normal/Foil/Etched, language in its codes (ZH-S, KR; a language it does not list is left out), signed/altered/misprint in Notes); Storepass Bulk Submission's pasted lines ("2 Lightning Bolt", printings merged, chosen on the store's page); Card Kingdom's sell-list CSV (headerless "Title", set name, foil 1/0, quantity; English only, and no etched foils, which it can't tell from foils; a warning past 500 lines or 5,000 cards). The total is market value with its date, labelled as not an offer.
- Written in the browser from the rows already loaded, so it needs no server route and works offline. MCP has no sell-list tool yet; `collection_cards` reads the same rows.

### Local buylist offers (2026-11-02)

Collection's Sell list adds an explicit Mothership check for the chosen English, ordinary real
copies. The server reads Storepass's public settings and search endpoints, restricted to
Mothership's fixed host and store id, with no login or sale submission. Searching by front-face
name **and set code** avoids paging through thousands of basic-land printings. A match requires
name, exact collector number (including suffixes), verified English language, finish and condition. Numeric-only SKUs without language metadata remain uncertain. Unnumbered and duplicate
listings remain uncertain; they never enter a confirmed total. Customer acceptance uses the
store's current floor and corresponding variant retail guard, not a retail/market estimate.

`server/src/sell.rs` provides authenticated GET history / POST check at
`/api/sell/mothership/{printing}` (finish and condition are explicit). `sell_offers`, migration
0064, stores private append-only normalized observations with source, date, product/variant ids,
status, cash, credit and quantity cap. Account deletion cascades them. A check reuses the same
account's observation for six hours, preserving its original date; errors leave prior checks
untouched. Responses, pages, elapsed time and concurrent provider work are bounded. Offline
servers can read saved history but cannot fetch new offers. This history is separate from
Scryfall market history and shopping retail quotes.

The client checks sequentially, shows progress, stops on the first provider error, and supports
Stop. Leaving the sheet stops further requests. Completed observations survive in the account.
Totals apply one product/variant limit across all selected containers and recalculate when the
selection changes; expired checks stay out of totals and history never promotes a past price into a current offer. Use offered copies narrows the existing export to those capped quantities
and chooses the Storepass list format. Deck boxes remain excluded by default, as in the existing sell export.
A check or export never moves cards, records a sale or submits a store cart. This first connector
is Mothership only; other stores require their own verified buylist adapters, not retail feeds.
Future sale receipts can link observations to actual proceeds without changing quoted history.


### Lab time-outs (2026-10-23)

**Gameplay acceptance (2026-10-27):** worker containment and gameplay correctness are separate checks. Default `cargo test` skips full-game tests. Before describing gameplay as validated, explicitly run the full-data determinism and `lab_regressions` integration targets in release (see `docs/gameplay-validation.md`). A repeated AI stop is a test failure, even if the stop is deterministic; an explicitly requested run with missing card data fails. The frozen live regressions assert normal completion and preserve a successful result as a control. Their known failures are unresolved engine/AI defects, not passing worker-isolation checks.

Run 7cc7910c (Fantastic Four against its upgrade, 400 games on both engines) left 22 of its 200 phase games unscored: 19 out of time, 3 hung. Replayed on the batch runner on a Mac, 19 of the 22 played to a normal end (one that ran out of time at turn 7 on saget won at turn 54 in 158 s); one is a long game that runs out of time at turn 71 there too, and two stall the same way every time. The yama container had reached its 3 GB cap with 2.5 GB held while one lab game played (0.7 GB at start); at the cap every allocation waits on reclaim, which counts as the game's CPU time. A game written off as hung was still spinning hours after the run ended. The server now uses mimalloc, as the batch runner does (glibc keeps freed memory in per-thread arenas), the cap is 5 GB, and games cut short by the machine get one retry (above). Both stalls were phase bugs, fixed 2026-10-24 (`patches/phase/0010-0011`, engine label "+stallfix"):
- Game 21 ("Bag of Holding" at turn 44): the seat at 1 life kept projecting the opponent's combat, which always ends with it dead. `AiSession::get_or_project` threw away a projection that bailed and worked it out again, dozens of times a minute, with no clock to stop it. A bail is now cached like a result (except one the clock caused). That decision went from over 600 s to 4 s; the game ends in 77 s. Recomputing gave the same answer, so no other game changes.
- Game 82 (priority at turn 50): the prospective payment search (`finish_payment_terminal`) could take its application allowance below zero, wrap it to a huge number and so lift the limit (35+ minutes in one decision). It now stops at the allowance: 31 s for that decision, 166 s for the game. This can change AI choices, but only in searches that used to run past their allowance, so results under the new label aren't pooled with the old.

### Forge as a second Lab engine (2026-10-22)

Bryan (2026-10-22): "we also need to allow more engines for running rules. Maybe support Forge too." Every Lab run (Try a change, as is, Compare decks, head to head) now picks its engines: phase (the default), Forge, or both side by side.

- **Separate program, separate container.** Forge (GPL-3.0) runs as its own program in `yama-forge` (deploy/Dockerfile.forge-worker), one long-lived JVM per slot since yama3 (below; one JVM per game before), read by the deck lab's batch runner (`forge-worker/forge_runner.py`, a copy of commander-decks `scripts/sim/forge_runner.py`) behind a small HTTP front (`forge-worker/worker.py`). No Forge code is in Yama. Yama calls the worker, never the other way round, on an internal Docker network (`yama_forge`, no internet) with a shared secret (`x-forge-secret`); the worker publishes no port.
- **Games and engines** (`server/src/lab/forge.rs`, migration 0017): every scheduled game names its engine (`lab_experiment_games.engine`). The lab threads play phase games only; `LabWorker::run_forge` hands Forge games to the worker up to the slots it reports, oldest run first, one run at a time per person. Forge games get Forge's wall-clock limit (900 s). A "both" run has each pod twice, its Forge copies after every phase game (ids `…-f`, an even ord offset, so pods stay paired in both halves); `summary` holds the phase half and `summary_forge` the Forge half, never pooled. `stats::agreement` says whether the halves agree: opposite verdicts or intervals that don't overlap are a disagreement.
- **A worker that's down:** nothing is claimed while it doesn't answer, so its games wait; the run page says "Forge worker offline". A game whose request fails goes back in the queue; after 3 failed tries it is written off as an error labelled as Forge.
- **Cards Forge doesn't know:** the worker checks names against Forge's card scripts (`/check`); Yama keeps the answers per worker version. A tested list with such cards is refused, and precons with them are left out of a Forge field (as phase's unknown cards are). `POST /api/lab/engines/check` shows both engines' gaps before a run.
- **Build label:** Forge results carry `yama forge-worker <tree>-<hash>`: the git tree of `forge-worker/` and a hash of its Python files, so a deploy that doesn't change the worker keeps the label and doesn't split the pods of a run playing across it (it carried Yama's commit until 2026-10-24).
- **Patch set (Bryan, 2026-10-29: "patch the server"; replaced by yama2 below):** the worker ran Forge 2.0.15 with Yama's speed fixes overlaid on the release jar (`forge-worker/patch_jar.py`), engine label `forge 2.0.15+yama1.4c30ae81` (the patch set's name and the first 8 digits of its jar's SHA-256). yama1 skips Forge's full static-ability recompute for a spell no stack-zone static can affect (convoke/cascade grants made it 50-60% of a game's CPU) and picks the AI's preferred opponent, a full combat simulation, only when a targeted curse needs it. The first replays stock games exactly; the second keeps every decision but shifts Forge's random stream. Measured on pilot games: up to 1.8x on affected games, one big-board game 411 s to 106 s. The compiled classes are Forge code, so they stay in the private forge-referee repo and reach the build as a local image on saget (`deploy/forge-patch.sh install`); the Dockerfile pins their SHA-256, and a changed jar gets a new label on its own. When the label changes during a run, nothing is cleared or replayed: paired differences leave out pods split across the two Forge builds (games in flight at the restart split theirs), while per-list rates and tournament standings combine both builds and list each.
- **Yama's Forge build (yama2, Bryan 2026-10-29: "ship yama1 now, then yama2"; yama3 below is the same Forge source):** the worker runs Forge master 3ead7e68 built from source with fixes, engine label `forge 2.0.16-745401a4+yama2.5aca6b2e` (the yama2 branch commit on top of master, the patch set, and the first 8 digits of the tarball's SHA-256, so another tarball never shares it). On top of master: yama1's two fixes, Card-Forge/forge#11314 (combat-forecast shortcuts, merged by hand onto master's AI timeout tracker), #11964 (empty trait-list fast path), and forced-attacker checks run in attacker order instead of on a thread pool, whose timing made the same seed play different games (2 of 9 pilot games on master). master already caches static and replacement abilities (#12297), so #11931 isn't needed. Measured on 60 precon pods, 4 at a time: mean game 92 s on master to 67 s, slowest 906 s (time cap) to 368 s, CPU -22%, the same game lengths and no Forge errors; first player and seat mapping checked on all 60. The build (desktop jar and res/, Forge code) comes from forge-referee's `dist/build-dist.sh` and reaches the image as a local image on saget (`deploy/forge-dist.sh install`), pinned by SHA-256; there is no Forge download any more. master games use more memory than 2.0.15's (peak RSS about 1.8 GB per JVM against 1.0 GB, same 1536 MB heap): production runs 6 slots under a 13 GB cap (saget's compose override), about 10.8 GB at peak; compose.yaml's own 3 slots / 7 GB leave about 200 MB per JVM over its heap + 512 MB rule.
- **Long-lived JVMs (yama3, Bryan 2026-10-30: "keep iterating and make it as fast as you can"):** each worker slot keeps one Forge JVM that plays its games one after another (`forge-worker/forge_serve.py`; the Java side, `yama-serve.jar`, is Forge code and ships in Yama's Forge build from forge-referee `serve/`). It sets each game up as `forge sim` does and puts back the process-wide state a fresh JVM starts with (Forge's static id counters, AI cache, seed), so the card database loads once and the JIT stays warm. On 9 pilot games: CPU 663 s to 318 s, 8 game logs identical to one JVM per game and the ninth varying between two fresh JVMs as well. A JVM is replaced after a game at Forge's time limit (its game thread may still run), a setup exception, a crash or kill, 200 games, or a heap past 80% of `FORGE_XMX` after a full GC; `FORGE_SERVE=0` goes back to one JVM per game and labels its results `... one-jvm-per-game`, so the two never pool. Forge's lazy card loading is left off: it made a game depend on which cards earlier games in the JVM had loaded (7 of 9 games changed). yama3's Forge is yama2's source; the label is `forge 2.0.16-745401a4+yama3.54567890`.
- **Seeds:** Yama's seeds are 64-bit; the worker hands Forge the low 63 bits (a negative Java long reads as a flag on Forge's command line) and the result keeps Yama's seed.
- **Limits:** a Forge game counts as 2 against the daily allowance (`FORGE_WEIGHT`); a "both" run counts 1 + 2 per pod game.
- **Admin, Server** shows the worker: answering or not, engine, slots, games playing and waiting.

### Referee: phase checked against Forge (2026-10-24)

Bryan (2026-10-24) wants Forge as a black-box referee for phase, run like unit tests, with fixes made clean-room so they can go upstream to phase. Details and the scenario format are in `referee/README.md`.

- **Scenarios** (`referee/scenarios/*.json`): a board placed directly (nothing triggers for it), a script of casts and activations played when their seat has priority, and every other decision left to each engine's AI. Each engine prints the final state in one JSON shape; `referee/compare.py` diffs them (exit 1 on any difference or error). `referee/run.sh` runs both.
- **phase side:** `play/src/bin/referee.rs`, using only phase's public API (no `test-support`).
- **Forge side:** `~/Developer/forge-referee`, outside this repo and never distributed: a small Java program compiled against the Forge release jar that loads the board with Forge's own `GameState` loader and drives its game loop with scripted AI controllers. Forge's `sim` command can't load a board, which is why this exists.
- **Clean room:** whoever keeps the Forge runner (and reads Forge's source) doesn't write specs or phase fixes. A spec writer works from the difference, Oracle text and the Comprehensive Rules (`referee/specs/`); an implementer fixes phase from the spec alone, with a phase test that doesn't need Forge. A difference is a question for the rules, not a verdict: Forge can be the one that's wrong.
- **Hand-written scenarios** (`referee/scenarios/`): replacement effects, layers and timestamps, simultaneous death triggers, persist under Solemnity, Platinum Angel, Doubling Season. The first run found phase making the Island a Swamp under Blood Moon and Urborg; fixed clean-room (layer-4 dependency, CR 613.8; phase patch 0009).
- **Card sweep** (`referee/sweep.py`): one generated scenario per card in the corpus of real decks (174 precons and Bryan's decks, 6,547 cards, most-played first): a fixed two-player board, the lands for the card's cost, cast it. phase picks every target, mode and named choice by a fixed rule and writes them into the scenario (`resolved`), and Forge replays them, so both engines make the same choices; other decisions (may, scry, which card to discard) are each engine's own AI. X spells are skipped. 2026-10-24: 5,895 of 6,363 cards agree; with the triaged differences that are only AI choices, randomness or Forge bugs, 6,036 (94.9%) behave as the rules say; 137 are phase rules bugs, written up as clean-room specs (`referee/specs/`, ranked in `INDEX.md`). Five triage agents classified the 367 differences (phase-bug 155, choice 146, harness 36, forge-bug 19).
- **Parser gaps:** 412 corpus cards have text phase can't parse yet; `referee/parser-queue.md` groups them into fix patterns, ranked by the decks they unlock.
- **Speed:** the time in a game is phase's AI, not the rules: in a profile of an Easy lab game, the AI's decision is ~62% and listing legal actions (mostly "can this spell be paid for") ~54%, trigger collection after each action ~45% (these overlap); layers under 10%. Easy games run ~9–35 ms per action, Medium ~160 ms. Optimisations must reproduce every benchmark game exactly (same seed, same result line).
- **Forge card scripts as a fallback: tried and dropped (2026-10-24).** phase's optional `forge` feature (now compiling again, branch `forge-bridge-compile-fix` in the fork) took Commander-legal cards with unparsed text from 1,760 to 1,619 and the corpus's from 412 to 387, but broke 70 cards phase parsed itself, and its translations are partial and untested. Not used; the Forge scripts were deleted again. Parser work is the path to coverage.
- **Not yet:** combat, multiplayer, X spells, and Forge-side errors (76 cards, mostly the runner's divided damage and per-opponent targets).


### Historical evidence datasets (2026-10-28)

Bryan requested historical Playgroup recovery, commander evidence and future dataset
ingestion, and accepted an initial 180-day exponential half-life. `datasets/` and
migration 0037 add private account-owned datasets with immutable compressed documents,
source provenance and indexed records. Local `import-dataset` and session-admin HTTP
uploads share validation and atomic, content-hash-idempotent import; known old retries
never roll back the active revision. Owner-checked APIs and read-only MCP tools expose
paged evidence and sources. Existing MCP/OAuth grants gain no admin upload power.
Account deletion removes the dataset and every revision/record. Imports never write
decks, collection, game history, research grades or public ranking snapshots.

The recovery converter retains performance aggregates, catalog entries, weekly
activity, sanitized commander histories, archetype references and source tables.
Raw recovery evidence stays separately retained; source URLs are not fetched on
import. Month summaries weight compatible complete calendar-month source rates by
reported samples and exponential recency at their midpoints. They are descriptive
averages, not pooled win probabilities or validated predictions. Duplicate months
count once; conflicting, partial, flagged, future and zero-sample months are excluded.
Cumulative snapshots, rolling windows, unknown periods and ELO sequence positions
never become independently dated games. Original history stays unweighted.

The signed-in site exposes `/lab/datasets` in the Lab's sub-nav, for admins and for
accounts that have a dataset (Bryan, 4 Nov 2026: the evidence behind precon and commander
pages belongs with the Lab, not Decks; it was `/decks/datasets` until then, and old links
redirect in the server and the app).
It supports name/type filters, paged source evidence and provenance, original gzip
downloads, and entity history with half-life/evaluation-date controls. Navigation
pins a revision for consistent reads. Session admins can upload a prepared dataset
into their own account; View as hides uploads and the server still enforces the guard.

Theme/strategy/style matching has no hard card-overlap cutoff. Scoped unattended
collectors, explicit dataset publication, public commander ranks
and outcome-to-list upgrade analysis remain follow-ons. Format, limits, APIs,
attribution and the exact recency method are in [docs/datasets.md](docs/datasets.md).

### Precon evidence from datasets (2026-10-29)

Bryan approved combining the datasets with the precon pages, with the requirement that new
uploads flow through. `precon_evidence/` and migration 0039 add that first step. An admin
switches a source on for their own datasets (`precon_evidence_sources`, the Datasets page or
`yama-server precon-evidence use SOURCE --owner EMAIL`). That row is the explicit choice that
derived per-precon figures may show on the signed-in precon pages; the datasets stay private.
Nothing is copied: every read derives the figures from the active revision of each dataset with
that source name. A new revision, or another dataset from the same source, updates them, and a
snapshot two datasets share counts once.

Each catalog precon links to one source precon by an operator's manual link, then the catalog's
own source URL, then its name, then its slug. A name or slug that fits several precons is
refused and reported, never guessed; `exclude` forbids a pair. Bryan accepted differencing the
source's cumulative precon snapshots, labelled approximate: consecutive snapshots imply the rate
over the games between them, pooled to at least 40 new games, then weighted by games and the
180-day half-life at each interval's midpoint for a recent rate, with a games-weighted trend from
three intervals. A falling game count restarts the chain; conflicting, partial-capture, flagged,
future and out-of-range figures are left out with a note. Precons the source doesn't rate show
the commander's 180-day figure separately, labelled as all lists; it never enters the precon's
real-game rate. The Lab precon page, Ask Claude and MCP `precon` show this with the source,
attribution, licence and dataset revisions.

Tournament summaries add a fitted strength (`lab/strength.rs`) for three or more decks: the
multiplayer Bradley–Terry (Luce) model of who won each pod given who sat in it, fitted by
minorize–maximize with one half-won pseudo-game per deck against a strength-1 deck, scaled so the
field's geometric mean is 1, with a 90% interval from the observed information on log strength.
Pods with a filler seat or no winner aren't used. Win shares and meetings are unchanged.

`precon_evidence/calibration.rs` is the time-split test (admin `GET /api/admin/precon-calibration`,
`yama-server precon-evidence calibrate [--split DATE] [--owner EMAIL]`; default split six weeks
back). Everything known at the split predicts each precon's implied rate on the later games:
real games alone, the simulation alone (log strength mapped to a rate by games-weighted least
squares on pre-split rates), the meta rank's even split (ranks only) and rating v2 (the real rate
and mapped simulation weighted by precision, the simulation's variance being the mapping's
residual beyond the real rates' sampling noise). Scores are rank correlation with a 90% bootstrap
interval over precons and held-out error weighted by held-out games. Sources are the newest global
precon-ratings runs and, for the caller, their own tournaments, summarised afresh from their games
and matched to catalog precons by stock-list fingerprint. A private tournament never feeds a
shared page. A source made after the split is scored for description but can't pass the gate,
since it could reflect what was learnt after the split; a tournament counts only the games it had
finished by the split. Global strengths count only for precons whose catalog list still matches
the stock reference. Real-rate variance adds one pseudo-win and one pseudo-loss, so a 0% or 100%
rate on few games is never treated as exact. Real snapshots are dated by the source's own
`source_as_of`, not by when a dataset was imported: recovered archives are what the source had
published before the split, so a later import of them is still pre-split evidence. Each enabled source name is derived on its
own and keeps its own label; a precon shows the source with the newest snapshot, the others
beside it.

Rating v2 (`evidence-weighted-v2.1` since 29 Dec 2026, "Ranks need real stock games" below; `GET /api/precons/rating-v2`, the Lab precon page, Ask Claude and
MCP `precon`) uses the datasets and the newest global run. The simulation counts beside real games
only if that run passed the time-split test (v2's error interval below real-only's); otherwise
real games stand alone and the simulation ranks only precons without them. Each estimate carries a
90% interval, its share of weight from real games and a rank range from 1000 redraws
([proposal](https://claude.ai/artifact/7LrgZeGYy3dZLaFuRbsdmu)).

**Public pages use rating v2 (Bryan, 2026-10-30).** Once a real-game source is enabled, `/precons`
ranks by rating v2 by default. The public pages read only the published benchmark as their
simulation, never an unpublished run, so publication stays a deliberate step. Every source's
attribution and licence (Playgroup.gg's is CC BY 4.0) appears beside the ranks. A
change to the inputs (an enabled source, a dataset's current revision, a link, a catalog import or a
publication) re-derives the ranks on the next request; unchanged inputs are reused for 10 minutes.
With no enabled source the pages fall back to meta rank v1, which stays documented on the
methodology page.

**Rating v2 reads Forge, not Phase (Bryan, 2026-10-31).** Phase's results track real games poorly
(rank correlation with Playgroup.gg's all-time rates 0.14 over 87 precons in the 30 Oct stock
tournament, against 0.30 for Forge with a third of its games played), so the published Phase
benchmark no longer feeds rating v2. Its simulation is the operator's explicit choice of one engine's
games from one or more tournaments (`precon-evidence simulate EXPERIMENT... --owner EMAIL --engine forge [--build
PREFIX]`, stored in `precon_evidence_simulation`; only the operator's own tournaments, all at one AI setting), pooled into one fit by stock-list hash and re-read
as they play. Only pods of four current catalog stock lists count, so nobody's own list shapes a
public strength, and only games whose engine version starts with the chosen build (default: the
newest game's version without its `+` harness suffix), so Forge's speed-only harness rebuilds (yama2,
yama3) pool while Forge 2.0.15 doesn't. The public sees a generic label, never an experiment's name.
A choice that stops qualifying drops the simulation, not the rating. With nothing chosen, the public
pages rank with real games alone; the signed-in Lab falls back to the newest global run. The
published benchmark still shows as its own simulation result. Rating v2 ranks by the low end of each
precon's 90% interval (Bryan, same day), so a precon with a few lucky games can't top the list.

**Every column sorts, and Mythic Tools shows by commander (Bryan, 2026-11-07: "not just have our meta rank but … sort it by real games and phase models … we're still missing the data from Mythic Tools even though we have it in the database").**
The `/precons` table's Meta rank, Phase model and Real games headings sort the table (best first, decks
without the figure last), as does the sort menu: Meta rank, Phase model, Real games for stock lists, and
Real games for any list under the commander. The Real games cell shows the stock list's figure from the
enabled dataset (the newest snapshot rating v2 reads), else the catalog's cached Playgroup.gg figure.
Mythic Tools (enabled with `precon-evidence use "Mythic Tools"` since 5 Nov) records games by commander,
not by stock list, so `precon_evidence::load` reads per-commander records (`kind = 'commander'`, through
`public_commanders::precon_source_figures`) from each enabled source that rates no stock list and matches
them to a precon by its exact commander set (sorted Oracle ids, a partner pair as a pair). The figure is
wins over every reported game under that commander, stock and upgraded lists and every pod size mixed, so
it is labelled "any list". It never changes a precon with stock games. For precons without them (87 of
174 on 7 Nov), Bryan agreed the same day to let real data in where it helps ("If there's any real data we can
put in there, that's fine"): rating v2 fits real stock rates on the simulation's log strength and the
commander figure together (weighted least squares, like the simulation's own mapping, residual beyond
sampling noise as its variance), on the precons with stock games, and uses that fit for precons without
them only while it beats the simulation alone with each of those precons left out in turn
(`calibration::fit`, `loo_error`; `RatingV2.commander` reports both errors). Mythic has one snapshot, so the
time-split test can't judge it; leave-one-out is its test, re-run on every rebuild. On prod data Mythic's
figure tracks the Playgroup.gg stock rates with rank correlation 0.44 over the 87 precons with both
(0.59 on the 47 best sampled), against 0.30 for Forge in the earlier check. The time-split test and the
precons with stock games are unchanged. A source that rates stock lists (Playgroup.gg) isn't repeated by commander. The
public JSON carries it as `commander_games`; the Lab precon page, Ask Claude and MCP `precon` as the
evidence's `all_lists`. The ranking's sources each say whether they rate stock lists, so only those are
named as the rank's inputs; every source is still credited with its attribution and licence.

**Standing: ahead of, in or behind the pack (2026-11-13).** Bryan, 12 Nov: "We need to understand how
strong these are versus each other. We need to understand generally what tier they are." Measured that
day on the 85 precons with 40 or more stock games: their rates spread SD 4.2 points, of which sampling
noise is 3.1, so real strengths spread about 2.8 points around 21%. Letter tiers cut from raw rates
(as Playgroup.gg's S to D) are mostly noise, and a rank alone overstates the differences. So each precon
with at least 40 recorded stock games gets a standing (`calibration::field`, `standing`,
`V2Estimate.standing`, `RatingV2.field`), read from its all-time record with every game at full weight
(see the correction below): its rate is pulled toward the field's games-weighted average by
its own sampling variance against the field's spread (observed variance less mean sampling variance,
never under one point), and it is `ahead` or `behind` only when the 90% interval of that shrunk rate
clears the average; otherwise `pack`. Under 40 games it is `thin` and not placed; a precon
without stock games has no standing. The rank and estimate are unchanged by it. Wizards publishes no
ranking or tier of its precons, and since Oct 2025 no longer ties them to Bracket 2.

The same day the rating stopped reading a recent rate that rests on too few games: the recency-weighted
rate counts only when the games between snapshots number at least 40 (`real_estimate`), else the
source's all-time rate does, trusted as no more than 40 games. Before, two new games between snapshots
stood in for a precon with 72 on record and gave it an estimate of 37.6% with an interval of 0 to 98%.
The cap matters: counted in full, an old record outranks every fresh one, because recency-weighted
precons rest on a median of 116 effective games out of 268 on record (a 184-game precon with 16 new
games came out first in a dry run). On the data of 12 Nov 2026, 18 of the 88 precons with stock games
switch to the all-time rate; the ten best-ranked precons stay the same, the 18 move by a median of 28
places (Legends' Legacy from 157th to 22nd on its 29.2% all-time record), and no other precon moves
more than 13. A precon with one snapshot keeps its all-time figure in full, as before. The time-split
test picks its training figures by the same rule.

**Standing reads the whole record (corrected the same day).** As first shipped, a standing was read
from the rating's own estimate, which is recency-weighted. Live, that placed nobody: 78 precons in the
pack, none ahead or behind. The recency-weighted rates rest on a median of 116 effective games, and
across the 60 precons with 40 or more their variance was 14.6 against 14.3 of sampling noise, so the
spread fell to its one-point floor and every rate was pulled almost all the way to the average. The
all-time records have the games: variance 17.6 against 10.0 of noise over 85 precons, a spread of 2.8
points. A standing is therefore read from the source's all-time record, every game at full weight
(`rating_v2_from`, `records`), and says so on the page; the rank and estimate beside it stay
recency-weighted, so a precon can rank low on recent games and stand ahead on its record. On the data
of 13 Nov 2026 that gives 5 ahead (Planeswalker Party, Tricky Terrain, Multiverse Reforged, Lorehold
Spirit, Veloci-Ramp-Tor), 9 behind, 71 in the pack and 3 with too few games.

**Ranks need real stock games, and those games carry the weight (Bryan, 2026-12-29).** Bryan, looking at
2013's Nature of the Beast and Power Hungry in first and second place: "Doesn't seem like there's any real
data here"; then, on the fix: "You can maybe even add a check flag that moves them to an estimated one. We
should definitely weight the stock win rate pretty heavily for sure." What was wrong, on that day's data:

- *No stock games behind the top.* 82 of 178 ranked precons had no recorded stock-list games. Their rate
  came from the simulation and Mythic Tools' figure for any list under the commander, fitted on precons
  released since April 2022 and used on ones back to 2011. Forge and Phase both put Nature of the Beast
  near last; 525 people's own Marath decks put it first.
- *Made-up certainty.* The simulation's and the fit's error was the plain residual spread less the plain
  average sampling noise. A few thinly played precons' noise swamped it, so every estimate used the 1.0
  floor (±1.6 points, worth about 1,700 games). Measured properly, the simulation's error is about 6.
- *Most of the record thrown away.* The rate read only games between snapshots, halved every 180 days.

What `evidence-weighted-v2.1` does instead: a precon's real rate is its whole stock record at full weight
(`precon_evidence::record`; a stock list never changes, so old games still describe it). `calibration::fit`
measures a predictor's own error with Paule and Mandel's estimator, and that sets how far the simulation
pulls a record: with 500 or more games the record has about 75% of the weight, with 100 to 300 about 40%.
Only precons with 40 or more recorded stock games are ranked. The others get an estimate with `rank: null`,
listed after the ranked ones, or among them when "Mix estimated decks into the ranking" (`est=1`) is
ticked. An estimate uses a commander's figure only for precons released since the oldest one it was tested
on; older ones use the simulation alone, which plays the stock list itself.

Checked by freezing the snapshots at five dates and scoring on the games played after each (52 to 71
precons a date). Squared error, old method then new, each including the later games' own sampling noise:

| Frozen at | Old | New |
|---|---|---|
| 7 Aug | 17.4 | 12.1 |
| 7 Sep | 13.7 | 8.6 |
| 29 Oct | 52.5 | 30.4 |
| 18 Nov | 19.7 | 14.9 |
| 1 Dec | 20.1 | 16.2 |

The Forge strengths are the current ones at every date; they come from simulated games only. This replaces
the recency weighting and the 40-game cap described above, for the rating, the time-split test and the
standing alike. Recent rates and trends are still shown. Mythic's figure alone predicts the later games
about as well, but it describes the commander, so it stays out of the ranks.

### Polish runs (2026-10-31)

`npm run polish` (`web/scripts/polish/`, docs/polish.md) screenshots every page at laptop, tablet and phone sizes, scrolling down each one and opening its menus, sheets, tabs and disclosures, and checks layout and copy as it goes (overflow, clipped or overlapping text, small targets, the Night table rules, copy slips, off-scale spacing). It's for Claude's polish passes and for Bryan to page through. A run is read-only: writes are blocked at the browser, so it can run on production as Bryan with a short session minted on the server (`yama-server user session`).

### Staged single-game Mythic import (2026-11-27)

MCP `import_mythic_game` accepts one already exported explicit game through the existing
Mythic bridge planner, and stages a missing-game import in `assistant_changes`. Preview-only
calls show identity mappings and duplicate candidates without staging. Applying revalidates
membership, identities, candidates and saved state before using the bridge's atomic game/link/
private-note writer in one transaction with its identity mappings. Preview reads share one database
snapshot. The root subjects list lets account deletion purge retained identities and the shared
staging guard refuse a subject deleted since preview. An identical completed import satisfies a retried apply; edits require a
fresh preview. The tool cannot update existing games or link accounts. Mythic credentials and
server-side fetching remain outside this boundary; the bridge flag gates both stage and apply.

### Mythic Tools bridge (2026-10-31, proposal)

Bryan (2026-10-31): "productionize it on the site so people who use this site can import data from there", then "I would love to be able to export my Yama data back into Mythic Tools … some sort of way of matching up data and be able to upsert", because friends still use Mythic. "This might be something that we get rid of later so it should be written in a way that we can easily rip this out." Mythic Tools has no public API or export for games; its web app (mythic.tools, Nuxt) talks to a private REST API with a Firebase sign-in. Endpoints, request signing and what was learnt exporting Bryan's own account are in [docs/mythic-bridge.md](docs/mythic-bridge.md). The API can change without notice, so everything here is best-effort and says so in the UI.

- **One removable module.** Server code in `server/src/bridges/mythic/`, web code in `web/src/bridges/mythic/`, one migration adding only bridge tables, one route registration, one nav entry, and `YAMA_MYTHIC_BRIDGE=1` to switch it on (off by default). No Mythic columns in core tables. Removing it is deleting those folders and lines and dropping the tables; core games, decks and collection rows it created stay as ordinary Yama data. The existing Mythic collection file import (`collection/mythic.rs`, section above) predates the bridge and stays where it is; the bridge calls it rather than copying it.
- **Mythic credentials never reach Yama's server.** Mythic answers only its own site, so the bridge runs in the user's browser on mythic.tools (a bookmarklet, with a console snippet as the fallback) using the page's own session. Yama issues a short-lived, single-purpose bridge token (15 minutes, bridge endpoints only, owner-bound, like an upload grant), and only the bridge endpoints answer CORS for `https://mythic.tools`. A JSON file the user downloads and uploads on Yama is the no-CORS fallback for the same import.
- **Links make it an upsert.** `mythic_links` (owner, kind: game, deck, list or player, Yama id, Mythic id, Mythic's last-changed value, the Yama version or op it last matched, synced at; unique per owner on (kind, Mythic id) and on (kind, Yama id)). A second run updates what it linked before instead of adding it again, in either direction. Yama ids for imported records are derived from the Mythic id (a name-based UUID from SHA-256 of the owner and `mythic:<kind>:<id>`), so a retried import applies once, keeping the offline-first idempotency rule. Account deletion removes every owner-scoped bridge row: links, the owner-only notes and tags, bridge tokens and sync history, including for games kept because another account sat in them. The bridge's deletion test covers each bridge table.
- **Import (Mythic to Yama), first.**
  - Built so far (2026-10-31): games, from the file the snippet saves on mythic.tools (`web/src/bridges/mythic/snippet.ts`), at Playgroup, Import from Mythic Tools. The bookmarklet, bridge token and CORS route come later; the collection after decks. Games only in another format than Commander, or not finished in Mythic, are listed and skipped. A game matched to one already in Yama keeps what was logged there; only games the bridge made are updated from Mythic. One deleted in Yama stays deleted. A seat logged with a typed name matches the member with that name. Mythic sometimes saves one game twice under new ids: an identical game in the same file is offered as a copy and skipped unless the person imports it.
  - Decks, both ways (2026-11-01, Bryan: "send this deck to Mythic Tools and it could also link a deck to a Mythic tool deck"). The same file carries the person's Mythic decks with their main lists. On import, a Mythic deck with the same commanders as one unlinked Yama deck is linked to it, others come in as new decks in the "Mythic Tools" folder with the printings Mythic names, and a linked deck whose Mythic list changed gets a new Yama version. Each link remembers the list both sides had when they last matched, so the preview says which side changed and asks when both did. A deck's page sends it to Mythic with a second snippet: it makes the Mythic deck (private unless the person picks otherwise) or brings the linked one in step (name, commanders, main deck by card and count; cards it adds go at the printing the deck page names, and printings already in the Mythic deck stay, since Yama's is often only a default), then opens Yama's `/mythic/sent` with the Mythic deck's id and a print of the list Mythic now has. A one-time code from Yama (`mythic_pushes`, a day, owner-bound) in the snippet is what links the deck, so a stray link can't. The first send was tried on a private test deck in Bryan's account, then deleted.
  - Games become logged games (finish with winner, seats, deck labels, start and end times). Mythic's notes and tags don't go in `games.note`, which every seated account can read once a matched member has a Yama account; they stay in the bridge's own owner-only table, shown only to the importer beside the game and dropped with the bridge. The user's own Mythic seat is "This is me". Other Mythic players are matched once per owner to playgroup members (a `player` link the user confirms), else they keep the typed name. A game both sides already have, by the same people within minutes, is offered as a match, never merged silently. Only games the importer logged (`created_by`, what `games::can_write` allows) can be linked both ways. A game another seated account logged that the importer can see is linked only so the import skips it and a push can carry it to Mythic; the bridge never writes it.
  - Decks become Yama decks in the "Mythic Tools" folder with their main list, printings and commander. A linked deck whose Mythic list changed gets a new Yama version (shown first, like "Update from a list"); an unlinked one with the same name and commander is offered as a match.
  - The collection goes through the existing Mythic import, from Mythic's own export file fetched by the bridge instead of downloaded by hand.
  - Every import is a dry run first, then Apply, like the existing Mythic and deck imports.
- **Export (Yama to Mythic), second.** Yama computes a push plan (what's new or changed since each link's last sync) and the bridge carries it out with Mythic's own create and update calls, then reports the new Mythic ids back so they're linked. Games first, then decks; collection only if friends need it. Pushing a game names other Mythic users, who may be asked to confirm their seat, so the plan lists who would be notified and pushes nothing without the user's Apply. The first push is tried on one test record with Bryan before any batch.
- **Conflicts are shown, not resolved silently.** When both sides changed since the last sync, the preview shows both and the user picks; there's no background two-way merge.
- **Commander signal.** Bryan (2026-10-31) chose to use Mythic's per-commander platform aggregates (`/deck/{id}/platform-meta`) as an input to commander results: derived scores and win rates only, not a copy of Mythic's data. A clean-room collection outside the repo produced scores for 174 commanders (the faces of catalog precons). Mythic shows the aggregate only through a deck, so on 2 Nov 2026 Bryan approved writes to his own account to cover every commander ("We need commander data from Mythic tools for all commanders"), knowing the volume and the ban risk: for each commander-legal card, the clean room makes one private deck with that commander, reads its aggregate and deletes the deck, one deck at a time. Mythic counts that deck, so the hand-off's deck counts take it off again. Changing an existing deck's commander answers 404, and no read-only parameter selects another commander. On 1 Nov 2026 he decided they feed a public commander ranking combined with Playgroup.gg ("Public commander ranking" below), not the precon pages. Users' imports may later add the platform figures for their own decks' commanders.

### Public commander ranking (2026-11-01)

Bryan (2026-11-01): "let's just make a new commander ranking page … it has nothing to do with precons. We'll combine the Mythic and Playgroup.gg data", public on the site. `/commanders` (`server/src/public_commanders.rs`, migration 0053) ranks commanders by real games alone: no simulations, no precon lists. A commander that leads a catalog precon links to it with the precon's own rank.

- **Sources are datasets.** An admin enables dataset sources separately from the precon pages. Active revisions feed the ranking and invalidate its cache. Playgroup.gg supplies recorded wins and games. Mythic's clean-room delivery supplies derived observed win rates, game counts and its existing adjusted scores, converted by `scripts/mythic-commander-dataset.py`. Raw Mythic responses stay outside Yama and git. The completed November snapshot covers 5,178 single commanders plus five catalog partner pairs; 3,801 identities have reported games (including one with draws only), while 1,382 have no rate.
- **Observed win rates (Bryan, 3 Nov 2026).** Lead with actual percentages. Per source: recorded wins divided by all reported games, including draws. Combined: the game-weighted average of available observed source rates, equivalent to total recorded wins divided by total reported games. Only sources with an observed rate enter this denominator; old score-only imports stay unknown, never inferred from adjusted scores. A single available source passes through. The list ranks by combined observed rate and defaults to at least 100 contributing game records. Search, colors and source filters narrow the list without recalculating rates or global ranks. Draw-only observations have a genuine 0% win rate; zero-game observations have no rate.
- **Presentation.** The main table shows commander, combined percentage, contributing game count and related precons. Expand a row's source count to see each named source's actual rate and sample size, or “Not covered” / “Win rate unavailable”. Attribution, licences, coverage links and the calculation remain in collapsed “Method and sources”; source selection is under “More filters”. Bryan asked to make sources less prominent, not remove their provenance. Live search and infinite scrolling remain.
- **Adjusted scores.** Existing cohort-relative Beta/posterior calculations are retained internally for historical datasets and operator reports. They are not percentages and no longer lead the public page or supply missing observed rates.
- **Limits.** Reported games can overlap across services; no deduplication or unique-game claim. These are self-reported stock and upgraded lists across pod sizes and power levels, not forecasts for a particular table. Source details retain sample sizes; the default minimum reduces tiny-sample extremes without replacing observed rates with estimates.

### Faster first load, caching and cache busting (2026-11-02)

Bryan (2026-11-02): "React lazy, showing placards right there before they do, and having stand-ins is great. If we're going to mark things as cacheable, we need to make sure we have built-in cache busting."

- **Pages load with their area.** `web/src/App.tsx` loads each area (Play, the Lab with its datasets, plans, admin, Decks, Collection, Group, research, the bridges, the life counter...) as one module the first time one of its pages opens (`web/src/lazyPages.tsx`); its stylesheet comes with it. The Table home, card search and What's new stay in the main bundle: they're where Yama opens and what works offline before anything else has loaded. The life counter's code is fetched while the Table home is open. The main entry went from 1,620 KiB (464 KiB gzipped) to about 330 KiB (103 KiB).
- **Stand-ins.** Until an area's code arrives its page shows a stand-in shaped like it (`components/StandIn.tsx`): the page's real title, then flat grey blocks for its toolbar, rows, tiles or board, pulsing gently unless reduced motion is asked for. No card images. A page that fails to load (offline and never saved, or broken) says so with a Reload button instead of a blank screen.
- **Stylesheets that leaned on load order.** With every stylesheet in one file, a rule could win just by coming later. Three such rules were made explicit so each page looks as it did: the plan pages' `.plan-group` (the board's rule of the same name used to win; the board's is now `.combat-plan-group`), `.tag.warn` and `.rail-foot`. Research details and the Collection's scan choices import the stylesheets they use.
- **No blank screen.** The app opens as the account this device last saw (`yama.me`) and asks `/api/me` in the background; a 401 signs out and forgets it, and any page request answered 401 asks again. A device with no saved account shows the nav and a stand-in until the server answers. `main.tsx` keeps `guest.ts` and the life counter's game slot in step with `/api/me` as its answer changes, before any page renders with it, instead of App setting them while it renders. When the first answer never comes (offline, server down), pages that open don't ask again in a loop; it's asked again when the connection returns.
- **Stale tabs.** A tab opened before a release that asks for code the server no longer has reloads once (`vite:preloadError`; a second failure within a minute shows the error).
- **Service worker** (`web/public/sw.js`, caches `yama-shell-v2`, `yama-assets-v2`, `yama-images-v2`; the v1 caches are deleted). A page load takes the network's shell if it answers within 3 seconds, otherwise the saved one, and a late answer still replaces the saved shell. Every build lists its files in `/assets/precache-<hash>.json`, named by `<meta name="yama-precache">` in `index.html` (`precacheList` in `web/vite.config.ts`). When a new shell arrives the worker saves every JS, CSS and woff2 file it lists, so pages never opened still work offline, and drops build files that neither this shell nor the one before it lists (a tab opened before a release keeps working). Build files are kept only when they are what their address says: a JS address answered with HTML is passed on but never saved. Saved files are matched by address alone (`ignoreVary`), since the server sends `Vary: Origin`. Card images from `cards.scryfall.io` are fetched with CORS (Scryfall allows any origin) and kept only when they arrive whole; opaque responses hid failures and counted several MB each against the quota. The image cache is trimmed once when the worker starts and then every 50 new images. Installed apps, starting a life counter game and saving the card list by hand ask the browser to keep Yama's storage (`navigator.storage.persist`, `web/src/storage.ts`).
- **The OCR engine** is copied to `/ocr/<version>/`, the version derived from its packages' versions (`web/scripts/ocr-version.mjs`), and tesseract's own saved model is keyed by it, so a new engine is fetched rather than an old copy kept.
- **Compression.** The web build writes `.br` and `.gz` beside every compressible file over 1 KiB (`precompress` in `web/vite.config.ts`; skipped for the Android build).

**What the server sends for the web app's files** (`server/src/web_files.rs`, since 2026-11-02; outside the API's CORS and compression layers, and timed like any request):

| Path | `Cache-Control` | Notes |
|---|---|---|
| `/assets/*` (content-hashed JS, CSS, fonts, WASM, `precache-<hash>.json`) | `public, max-age=31536000, immutable` | A missing file is a `404` with `Cache-Control: no-store`, never `index.html` |
| `/ocr/<version>/*` | `public, max-age=31536000, immutable` | Missing: `404`, `no-store` |
| `/`, `/index.html` and every app route (the shell) | `no-cache` | With `ETag` or `Last-Modified`, so a check is a `304` |
| `/sw.js` | `no-cache` | Registered as `/sw.js?v=<hash of its source>` |
| `/manifest.webmanifest`, `/icon*.svg`, `/icon-*.png`, `/apple-touch-icon.png` | `no-cache` | Fixed names; the shell asks for them with `?v=2` |
| `/select-chevron-v1.svg`, `/card-preview-v1.js`, `/share-copy-v1.js`, `/public-list-v1.js`, `/precons.css`, `/site-frame-v1.css`, `/site-prose-v1.css`, `/site-notice.html`, `/precon-fonts/*` | `no-cache` | Fixed names used by the server-rendered pages. Later: content-address them as `/precons/assets/` already does for the stylesheet and list script |
| `/about/`, `/privacy/`, `/tos/`, `/delete-account/`, `/docs/mcp/*` | `no-cache` | Static pages |

- Only addresses that aren't files fall back to `index.html`; a missing file anywhere (a last segment ending in an extension the build ships, such as `.js`, `.css`, `.woff2`, `.png` or `.json`, and everything under `/assets/` and `/ocr/`) is a `404` with `no-store`. Other dots are routes: a plan's deck key may be `deck.v1` (`web_files::FILE_EXTENSIONS`). On 2026-11-02 Cloudflare kept a fallback `index.html` served for a `.js` address for 4 hours.
- Precompressed files: serve `x.br` or `x.gz` for `x` when the request accepts it (tower-http `ServeDir::precompressed_br().precompressed_gzip()`), with `Content-Encoding` and `Vary: Accept-Encoding`; the compression layer leaves responses that already carry `Content-Encoding` alone.
- Static files need no CORS headers; the CORS layer covers only what the phone apps fetch from their own origin, `/api/` and `/scan-bundle/` (the scanner's files), which drops `Vary: Origin` from the rest. It lets them send `If-None-Match` and `If-Modified-Since` and read `ETag` and `Last-Modified`.
- Cloudflare's browser cache TTL setting must respect the origin's headers.
- The offline card list (`GET /api/cards/offline`, web PR #111) carries `ETag: "<format>-<card data version>-<game changers 0|1>"` and `Cache-Control: private, no-cache`; a matching `If-None-Match` is a `304` decided before the 24 MB list is built, and doesn't count against the hourly limit. The encoded list is kept per version.

### Performance and operations (2026-11-02)

Bryan (2026-11-02): "We should add some logging into this or something somewhere to find slowness ... robust logging that we can then check." A read-only review of main found the slowness in specific queries, caching and client loading, not in the stack.

- **Stay on SQLite** (Bryan asked 2026-11-02 whether to move to Postgres or the cloud). At 4 users on one server it's faster than a networked database and simpler to run and back up; the slowness found was query, caching and client-loading design, not SQLite. Revisit if Yama needs more than one server process or host, sustained concurrent writers, or managed hosting off saget (then Postgres, or a SQLite-based option such as LiteFS or Turso).
- **Finding slowness** (`server/src/perf.rs`, deploy/README.md "Finding slowness"). Every request is timed by the route it matched (method and template, never the path or query string); one over `YAMA_SLOW_REQUEST_MS` (500) is a `slow request` warning. sqlx logs a statement over `YAMA_SLOW_QUERY_MS` (200) as a `slow statement` warning with its SQL on one line, cut at 300 characters; bound values are never logged. Imports, deck checks, public page rebuilds, store checks, lab result stores, backups and SQLite maintenance each log one `job finished` line with their time, or `slow job` past their own limit. Admin, Server, Response times shows each route's count, median, 95th percentile and slowest over the last hour, the jobs, and the last 200 slow requests and statements, in memory only.
- **Table statistics.** The database had none (no `sqlite_stat1`), so the planner guessed every table's size. The server runs `PRAGMA optimize=0x10012` at start, daily and after each card import; it analyses only tables never analysed or ten times bigger or smaller since, reading at most about 2,000 rows of each index. Without that limit (the 0x10002 form) an analysis reads whole indexes while holding the one writer, which the growing price table would turn into stalled writes. The first full run on a copy of production's 625 MB analysed 74 tables in half a second. After a card import a passive checkpoint folds the write-ahead log back in without blocking writers, and `journal_size_limit` cuts the file back to 64 MB whenever the log starts over.
- **Connection settings** (`server/src/db.rs`). A 32 MB page cache per connection (eight connections) and a memory map just under 2 GiB, which covers the whole file. Saget's appdata share goes through Unraid's FUSE layer (`/mnt/user`), which made the same warm reads 4 to 10 times slower than the cache pool's own path (`MAX(date)` over prices 0.42 s against 0.10 s); mapping the whole file brought the FUSE path down to the direct path's time. A map only uses page cache the reads would fill anyway. The container's volume has pointed at `/mnt/cache/appdata/yama/data` since 2026-12-09.
- **Indexes** (migration 0057), each checked with `EXPLAIN QUERY PLAN` against the queries that use it: decks by owner, deck versions by deck, seats by player and by deck version, games by creator and by playgroup, sessions by account, collection copies by container. SQLite indexes primary keys and unique columns, not foreign keys, so deleting a parent row or listing a parent's children read the whole child table.
- **A fixed number of queries per page (2026-11-02).** The pages that read a list now read it in a few grouped queries instead of one per deck, card, game or box: the deck list (129 statements for 31 decks to 8; ownership counted per card in SQL, every version's cards, check estimates, game results and commanders each in one), the deck page (206 to 12; card facts, mana, printing choices and your copies of just these cards, grouped once), the shared deck and its page (208 to 13), the games list (seats for every game at once), the containers list (art from the rows it already reads) and the Lab's runs list (103 to 6). On a copy of production, debug build: the deck list 70 to 44 ms, the deck page 41 to 19, the shared deck page 38 to 19.
- **Card search on indexes (2026-11-02, migration 0063).** The default name order walks `cards_name` (NOCASE, so it now sorts as the offline search does) and the EDHREC and mana value orders have their own indexes, so a page of a broad search stops at its sixtieth card; the price and first-release orders (2026-11-11) sort every match instead: a price lookup per card, and one seek per card in `printings_oracle_released` (migration 0079) for its first printing date; a page that isn't full gives the total without a count; autocomplete answers names that start with what's typed from `card_names` (faces included), then fills with names that contain it. `cards_fts` went: it was rebuilt on every import and never queried, and a trigram index that could serve substrings measured no faster than the scan for 28.6 MB. Typical searches 17-28 ms to 4-14 ms; autocomplete 10 ms to under 1 ms.
- **Summaries the pages asked for (2026-11-02).** `GET /api/research-builds` gives every note's builds, with just the fields the build choices and the deck check read (`build_summary`), in one request instead of every note in full (1.8 MB to 331 KB compressed on the copy, the same families). `/api/lab/runs` carries each paired list's rating, so the Lab's "Your lists" makes no request per run. `/api/play` list items carry the live board's `turn`, `active` and `your_move`, so the Play headline needs no board.
- **One pool, for now.** Eight connections share one writer, waiting up to 10 s (`busy_timeout`). A separate single-connection write pool would queue writes in the server instead of in SQLite's retry loop, but every write call would have to move to it; not worth it before the logs show writers waiting. If `slow statement` lines show small inserts and updates taking long, move the background writers (lab, imports, deck checks) to a write pool first, with `BEGIN IMMEDIATE` for transactions that read before they write. The Lab's summary refresh, the longest writer, moves out of its write transaction separately (2026-11-02).
- **Measured** on a copy of production's database (a debug build on a Mac, warm, median of five): deck list 116 to 80 ms, a deck 71 to 40 ms, collection 63 to 51 ms, its boxes and binders 34 to 14 ms, collection summary 31 to 13 ms, card search 33-39 to 14-17 ms, data status 56 to 1 ms, the precon list 530 to 393 ms. The first deck list after a start went from 1.2 s to 0.4 s. Still slow: the public precon page's first request rebuilds its ranking (1.4 s here, 7 s on saget) and `/api/precons` takes 0.4 s every time; they're for the public page cache.
- **Cheap fixes.** The newest price date comes from `price_observation` (`price_dates` until migration 0116) and the cards' last change from `import_runs`, instead of `MAX()` over 1.6 million price rows and every card. The games list asks for games someone created or sat in with an `IN`, so both sides can use their index.

- **Public pages never wait for a rebuild** (`server/src/derived.rs`). The public precon catalog and its rating v2, the commander ranking and the Lab's precon list (`/api/precons`, whose answer is kept encoded) are each kept by a fingerprint of everything they read, plus the UTC day for those that read today's date and every 100 games of a chosen tournament still playing; the old ten-minute timers are gone. A request whose fingerprint changed gets the kept page while one rebuild runs in the background. A prewarmer builds them all at startup, every minute after (so a publication or import from the command line is picked up) and right after an import or dataset change in the server. Before, `/precons` took 7 s on saget for the first request after its timer ran out and `/api/precons` 0.4 s every time.
- **Outside requests can't hang or repeat needlessly (2026-11-02).** The shared HTTP client gives a connection 10 s and a request two minutes unless it sets its own; Scryfall's bulk files and the scanner bundle may take an hour but give up after a minute without a byte (`util::next_chunk`). Google's and Cloudflare Access's signing keys are kept for the provider's Cache-Control max-age, and a failed refresh keeps the keys held for up to a day past it rather than sign everyone out. A Scryfall import that keeps failing waits 2, 4, 8, 16, then 24 hours between tries instead of downloading the file again every hour. Store checks share each store answer across accounts for 45 minutes once it reads right (a card's listings are public; JSON that parses and that its connector understands, or a search page with products on it) and honour `Retry-After` in full, holding that store's later requests from every check; a check that would wait more than a minute gives up without asking again. The advisor logs the prompt-cache tokens it read and wrote per request (`cache_read`, `cache_write`).
- **YAMA_OFFLINE=1** (for a copy of production's data; `scripts/dev-local.sh` sets it): nothing reaches an outside service. The background imports, deck checks, Forge worker, Google and Cloudflare Access sign-in and the advisor's health check are off whatever their settings say, and what a request would fetch (card previews, the scanner's files, MTGJSON precon lists, store checks, Ask Claude, the research tools, deck links) answers "Unavailable offline" with a 503 instead.

### Lab: off the write lock, and its cost (2026-11-02)

Bryan (2026-11-02): "The lab thing needs to be kind of rethought... it's not providing that much value right now... but it is slowing things down. Whatever you can do to fix that."

- **What slowed the site.** Outside tournaments, every stored game re-read and parsed every game of its run, and a versus run refitted strengths, inside the write transaction and on a Tokio worker thread: quadratic in the run's games, and every other writer waited. The run list read every game row of every run for its Forge counts (no index) and sent every summary whole: 8.5 MB of JSON for 15 runs, 2.1 MB of the biggest tournament's 2.2 MB being its pairwise meetings, polled every 5 s while a run played.
- **Now** (`lab/worker.rs`, `store`). A result and its progress count (`games_done`, exact for every mode) are one short transaction. The summary is rewritten after 25 more results, or 5 s after the last one (ten times the last one's own time for a big run), and always at an engine's last game, the run's last game and for a run no longer queued or running. It's read in a read transaction, worked out on its own thread at nice 10, and written in a short transaction only while the run is still queued or running with the games planned it was read with and no result cleared since; it never touches the progress count, so later results stay counted, and it finishes a run only with exactly the results it read. Every attempt, written or not, counts toward the wait. A run whose every game is in but which still says running (its last summary failed) is finished by the worker's next pass, and at startup every queued or running run's summary is brought up to date (`LabWorker::catch_up`). A cancelled run's summary, and the results of games that were playing when it was cancelled, are written inside an immediate transaction, as are settles, added games and replayed pods. Timings: `lab result store` (warns over 1 s) and `lab summary` (over 2 s).
- **The run list** reads its counts from indexes (migration 0058) and pages 20 runs at a time (`active=true` gives the runs still to play, however old, for "Running now"); a versus summary comes without its meetings, which only the run's page shows. On a copy of production: 8.56 MB of summaries to 0.34 MB, and its query from 284 ms cold and 55 ms warm to 28 and 17 ms.
- **Priority.** Phase games run in child processes that lower their own priority to nice 10 on Linux before the game starts (runner `isolated-linux-2g-v2`, so the pods of a run playing across the deploy replay on one runner).
- **What it costs** (2026-11-02, production's backup): 45,408 games in ten days. Phase: 22,704 games averaging 20 s, 127 game-hours on saget's CPU at `YAMA_LAB_THREADS=2`. Forge: 22,704 games averaging 95 s, 597 game-hours in `yama-forge`. Idle, the server used 0.79 GB and `yama-forge` 1.2 GB, both near 0% CPU; while playing, each phase child may use up to 2 GiB and each Forge slot a 1.5 GiB JVM. The lab's tables are about 75 MB of the 625 MB database.
- **Options for Bryan to choose from later.** Keep it as it is: with the changes above it costs requests only CPU at a lower priority. Run it only on demand: `YAMA_LAB_THREADS=0` and the Forge worker stopped until a run is queued, freeing the Forge container's 1.2 GB; a run then waits for someone to start them. Move the games off saget: the remote workers (Lab execution targets, above; the Mac or the Windows PCs) already claim frozen work over HTTPS, so saget would keep only the queue, results and summaries. No feature was removed.

### Price history (2026-11-02)

Bryan (2026-11-02) asked for price history that lasts and doesn't fill the disk. The design, measured on a copy of production, is in the task notes (`price-history-design.md`); the lead's decisions: one file, the TCGplayer notice now, the old table kept for rollback.

- **Change-only rows** (migration 0060, `server/src/prices/`). `price_point(printing, series, day, cents)` keeps a row only when a series' value changes, including a change to "no price" (NULL), as whole cents read from Scryfall's text. Series are TCGplayer market (nonfoil, foil, etched), Cardmarket (nonfoil, foil, etched; etched is new) and Cardhoarder tickets, each labelled with its source (`price_series`). `price_observation` records each day a file was read, so a day nobody read is a gap. The value on an observed day is the newest row on or before it.
- **Size.** On a copy of production (15 days, 1,619,956 old rows): 1,227,851 rows in 19.1 MB, plus 10 MB of printing keys and 10 MB for the latest prices, against 232 MB for the old table and its index. About 1 MB a day, 0.37 GB a year. One file: the history lives in `yama.db` and its backups, and a split is for when it passes about 2 GB.
- **Latest prices.** `price_latest` keeps each printing's prices as of the newest file, with the column names the pages already read; every reader joins it instead of `MAX(date)` over the old table. A printing Scryfall stops pricing, or drops from its file, gets no price dated with that file: on the copy, 40 printings had shown an old price as current (17-Year Cicadas at $65.00 from 23 Oct), and the whole-catalog deck prices price 34,396 cards instead of 34,402.
- **Writing.** The printings import stages each batch's prices (`price_stage`) in that batch's transaction, works out what changes in a temporary table before taking the write lock (2026-12-22: finding the changes among 11 million rows inside the publish held every other writer for up to 21 s; MTGJSON's days do the same), then publishes the whole file in one transaction: the changes, the latest prices, a sweep (every printing the file left out loses its price; a second file for the same day is told apart by `price_latest.file`) and the observation. A reader sees a file whole or not at all, and an import that stops part way, a second one for a day already read included, changes nothing; the next writer clears what it staged. Days go in order under one writer: a lock in the process and a lease in `price_meta` that a writer in another process (`import-cards`, `prices import-mtgjson`) waits for, renewed every 20 s and lapsing a minute after a writer stops; the publish checks the lease in its transaction. A file older than the newest observed day still imports its printings but writes no prices. Every batch transaction checks the lease too, so a writer that lost it stops before writing more; each price transaction starts with `BEGIN IMMEDIATE`, so no other connection commits between that check and its writes. The printings upsert now rewrites only rows that changed (136 of 117,181 between two days' files). *(Before migration 0116 dropped `price_snapshots`, the publish transaction also dual-wrote the old daily table.)*
- **The old table (historical — dropped 9 December 2026, migration 0116).** `price_snapshots` and `price_dates` were kept written beside the history during rollout so a server rolled back read every day, with startup replay and daily parity checks (`yama-server prices verify`). After 52 consecutive clean daily checks with zero mismatches and zero stale rows (18 Oct – 8 Dec 2026), migration 0116 dropped both tables and retired dual-writing, startup replay, and the `prices backfill`/`prices verify` subcommands (see [Retire `price_snapshots` and fix SQLite/caching bottlenecks](#retire-price_snapshots-and-fix-sqlitecaching-bottlenecks-9-december-2026)).
- **Reading.** `GET /api/printings/{id}/prices` keeps its shape (one point per observed day from the first price, gaps left out) with Cardmarket foil and etched and tickets added, and optional `from`/`to`. The MCP `price_history` tool gives a printing's change points over up to 1,000 days with the low, high and dates, and `card` adds the price 30 days before.
- **More providers (2026-11-03, migration 0065, `server/src/prices/mtgjson.rs`).** MTGJSON's daily `AllPricesToday` adds Card Kingdom's retail and buylist prices and Mana Pool's lowest listings (series 20 to 28, one feed per provider: `mtgjson:cardkingdom`, `mtgjson:manapool`), mapped to Yama's printings by `cardIdentifiers.csv`; MTGJSON's copies of TCGplayer, Cardmarket and Cardhoarder aren't read, since Scryfall gives those. Each value keeps its provider, kind (retail, buylist, lowest listing), finish and date; providers are never combined into one number, and none is a store quote. A provider missing from a day's file leaves a gap for it; a printing it stops listing gets no price from that day. A card's faces share a Scryfall id: their one value is used, and if they disagree that day has none. The hourly scheduler asks a 113-byte `Meta.json` whether there's a new day; a successful file is read at most once per source day even if a provider is absent, so its gap does not trigger hourly bulk downloads; the first import replays MTGJSON's last 90 days (`AllPrices`, 147 MB compressed, read twice as a stream, about 430 MB at its peak on a debug build) while the feeds have nothing observed. On a copy of production: 88 days, 4,623,383 rows, `price_point` 20.1 MB to 103.3 MB (Card Kingdom about 45 MB, Mana Pool about 39 MB, under the design's 150 MB per provider); a day adds about 47,000 rows, 0.85 MB, 0.31 GB a year. MTGJSON's two files can disagree for the same day on a few printings (7 rows of 47,000 on 2 Nov), so a day comes from whichever file was read first. Interrupted backfill batches remain unpublished, and a replay or first daily import clears those abandoned rows before publishing its own snapshot. `yama-server prices import-mtgjson` and `prices backfill-mtgjson` run them by hand; `GET /api/printings/{id}/price-series` and the MCP `price_history` tool's `source` read each series on its own feed's days.
- **Deck valuation (AGENTS.md, 2026-11-03 review correction).** The deck page leads with dated Card Kingdom buylist references for real owned copies, matched by printing, finish and near-mint English condition. Each physical copy is counted once across commander/main rows; proxies are excluded and missing prices stay unknown. All priced printings are listed individually, including premium basics and penny offers. The public feed cannot establish which copies are economical to sell, so the API and UI do not sum these references into saleable cash or invent a fixed bulk cutoff. Review ordinary basics, bulk, premium printings, quantity limits and selling costs before a realistic valuation. The market replacement estimate and private live Sell-list offers remain separate.
- **Real copies only (27 December 2026, issue #344).** A price that stands for a card, rather than for one printing, never comes from a copy no format allows: Scryfall's `memorabilia` sets (World Championship decks, Collectors' Edition, 30th Anniversary Edition, oversized commanders and display cards) and any other gold border (`cards::search::REAL_CARD_SQL`). Search, sort and the shown price had fallen back to the lowest of *any* other printing when the default printing has no dollar price, which it hasn't for about 60 old cards whose default is a Magic Online set: City of Traitors showed $51.93, a World Championship copy, instead of $556.89. Card totals, plan markets and the assistant's deck analysis kept their own lists of such sets, which had missed the oversized Helvault promos, and `get_cards`' cheapest printing left out Unfinity's Commander-legal cards; all of them now read the one rule. The card page picks its cheapest price and the printing Add to collection adds on the device, from the printings it was sent, by the same rule (`CardView.tsx`); it had offered to add the World Championship copy. Ten oversized Magic Player Rewards promos still pass it, since Scryfall files them as ordinary promos (issue #355). A card with no real copy priced (Mox Emerald) has no price, not its Collectors' Edition one. The default printing's own price still leads when it has one, so a card can be cheaper in another printing.
- **TCGplayer.** US market prices are TCGplayer's, via Scryfall, so the site notice now carries TCGplayer's required line: "This product uses TCGplayer data but is not endorsed or certified by TCGplayer."

### New cards' EDHREC rank history (2026-12-06)

Bryan (2026-12-06) asked for a way to rank a card as playable before the lists catch up, naming Star Trek's Federation Resupply ("a card that will soon be ranked well but is likely not on any lists yet"). The rating itself is still a proposal ([docs/plans/card-rating.md](docs/plans/card-rating.md), "New cards"), but one input can't wait for it: Scryfall's oracle file holds only today's EDHREC rank, so a new card's first weeks, when its rank moves most, are lost unless kept as they happen.

- **What's kept** (migration 0110, `cards/import.rs`, `record_new_card_ranks`). After each daily oracle import of a file Scryfall dated, every card first printed on paper in the last 18 months with a rank gets a `card_rank_history(oracle_id, observed_on, edhrec_rank)` row when its rank differs from its last row, dated with the file's day. The same day imported again corrects that day's row; an older day writes nothing behind a newer row; a file given by hand (`import-cards --oracle`) records nothing, since its day isn't known. The value on a day is the newest row on or before it, and the days read are the successful `oracle_cards` rows in `import_runs`. A failure to record is a warning and doesn't fail the import, so that day reads as unchanged. Public card data only.
- **Size.** About 4,000 cards are under 18 months old at any time. A rank is a position, and moves when anything above it does, so expect most of them to change on most days: up to 4,000 rows a day, about 1.5 million rows and up to about 100 MB a year. Count the real rows a day after the first week. Rows stay after a card ages out, for later checks.
- **Nothing reads it yet.** A backtest on archived Scryfall files (6 Dec 2026, the plan's "Backtest") showed a new card's early rank, read against cards of its own age, is the best early sign of where it ends up. With about two months of history, the plan refits those age lines week by week and measures a Rising mark.

### A rating for every card (8 December 2026)

Bryan, 8 Dec 2026: "Every card that we scan or have should have the EDHrex in there probably too. I think that those news rules you said are probably pretty good. Can you go ahead?"; "It'd be nice to be able to have a little rank symbol or power symbol or something next to every card in Yama as we're not only scanning them but looking at them so we kind of understand."; and "What about pre-release, by the way, too? Some of these cards come out before release so that'd be useful to know too." That approved stages 1 and 2 of [docs/plans/card-rating.md](docs/plans/card-rating.md) with its recommendations on price (in the rating, at weight 0.75), the tier words (Top 80, Strong 68, Playable 55 in place of Staple and Played, Game Changer apart) and new cards; cEDH data stays out of the number (6 Dec 2026). What was built and how it measured is [docs/card-rating.md](docs/card-rating.md).

- **A derived table, rebuilt whole** (migration 0113, `server/src/rating/`). `card_ratings` holds every rated card's rating, tier, terms, inputs, reason and a small JSON `mark`, written in one transaction after each Scryfall card or price import, each Commander Spellbook import, and at startup when it's over a day old or `rating::METHOD` changed (1.5 s for 32,600 rows on a copy of production). It reads only public card data and the public commander records; no account appears. A missing price stays missing (read at the $0.50 floor, said as "no price"). Every card list reads the mark with one keyed lookup per row (`cards::CARD_COLUMNS`, the collection's `ITEM_SELECT`), and the offline card list carries it in short keys so the scanner needs no request; the list's version includes the ratings' rebuild time, so devices download it again after a rebuild.
- **New cards** are read for their age for 16 weeks with lines fitted on the plan's backtest, with their place in their own release, Looks playable for a reading in the top 5,000, and "Not released yet" for a card still to come. Looks playable always sits inside `commander-decks`' new-card bar, which a test holds.
- **The look-alike estimate** (second PR, same day; migration 0114, `rating/estimate.rs`, a port of the plan's `near.py`). Scryfall's `oracle_tags` bulk file is a fourth daily Scryfall import, into `card_tags`; its failure in `import-cards` is a warning and leaves the cards imported. The estimate reads the established cards (two years or more out) that play most like a card, by those tags and its rules text, and cards of its kind; it goes into the new-card lines (and price from two weeks, as the plan recommends), and stands alone, said as an estimate with the closest card named, for a card not out yet or not ranked yet. `rating::METHOD` went to v2. Its checks reproduce the plan's (0.75 and 0.71 rank correlation on its two checks). A third PR the same day kept it for every rated card under six months out, as the plan's stage 1 says and `commander-decks`' box rule reads it: past 16 weeks it is stored and said beside the rating and doesn't change it (`rating::ESTIMATE_MONTHS`, `rating::METHOD` v3). A card out 16 weeks or more with no rank still gets no row.
- **Checks ship with the formula.** `yama-server card-rating-eval [--lists DIR] [--cedh FILE]` rates every card in memory and prints the plan's familiar cards and six checks; on production's data of 8 Dec 2026 every check is within 0.01 of the plan's. Bump `rating::METHOD` with any change to a number and compare before and after.
- **Popular combos (23 December 2026, `rating::METHOD` v4).** Bryan: "being part of a combo is also probably good sognal". The combo term counted every two-card combo on file, which paid most to cards that technically combine with dozens of others in decks nobody plays. It now counts combos of two or three cards that 1,000 decks run, fewer for a card under 18 months old by its age share, at weight 0.3. Five of the six checks rise a little and Game Changers is all but unchanged (0.904 to 0.903); the figures and what was left alone are in [docs/card-rating.md](docs/card-rating.md), "Checked again".
- **Card Kingdom is buying it (27 December 2026, migration 0131, `rating::METHOD` v5).** Bryan, 6 Dec 2026: "it is in the list of cards that card kingdom is buying btw so that might be a good signal". The plan measured the buylist and found it a reason, not a number: it reads demand about as well as the market price the rating already has, and whether it sees ahead of the rank was mixed. So `rating::load_offers` reads Card Kingdom's best nonfoil offer (`price_point` series 23, through MTGJSON) for cards under six months out or not out yet, and the reason gains a second sentence with the offer and its day; the rating, tier and Looks playable don't read it, which a test holds. No offer on file, or a list last read over a week ago, says nothing. Ratings are still rebuilt after the Scryfall import, not after MTGJSON's too: a rebuild makes every device download the card list again. The offer is as fresh as the last rebuild, and says its own day.
- **Closeness redone, and a rating in its theme's decks (28 December 2026, migration 0132, `rating::METHOD` v6).** Bryan: "do some deeper research this time on how to rank the cards" and "I really want to expand the level of cards that we use and index too, especially when a card is very similar or equivalent". Two parts changed, both measured first ([docs/card-rating.md](docs/card-rating.md), "Checked again, 28 December 2026"). How alike two cards are (`rating/alike.rs`) now reads the broader tags above each role tag (`card_tag_parents`, from the same Scryfall file), leaves out tags that don't say what a card does, and no longer punishes a card for doing more; players' own better-or-worse pairs from StrictlyBetter land in a card's ten closest 49% of the time against 39%. And a card made for one kind of deck gets a second number, what it rates in those decks (`rating/theme.rs`), from the commander records and the commanders' own role tags; it stands beside the rating and never enters it, because it finds what Bryan's plans add but does worse on cEDH and Game Changers. The formula for the rating itself didn't change: price stays in it (it foresees a later rank with today's held fixed), and win rates stay out (Playgroup.gg's 167,426 games with lists can't tell 32 of 58 Game Changers from no effect).
- **Cards like this one (28 December 2026, `server/src/similar.rs`).** Bryan, the same day: "especially when a card is very similar or equivalent, especially for the deck". The same closeness now answers two questions: what does this card's job, and what would fit this deck, each with the owner's free real copies apart from the rest. It weighs closeness with the rating, and for a deck adds 40 rating points for each tenfold a card is closer to the five cards of the deck it is most like; the weights and how they were measured are in [docs/card-rating.md](docs/card-rating.md), "Cards like this one". The comparison is an in-memory index of public card data, built on first use and rebuilt behind the old one when the ratings change; decks and copies are read per request and bound to their owner. It suggests and never changes a list, and it is Yama's own data: nothing about a deck is sent anywhere. In the MCP it is one tool, `find_similar_cards`. What fits a deck was replaced three days later ("Suggestions read what a deck is about", 31 December).
- **Sources are credited where the reason shows**: Scryfall (EDHREC rank, prices), Commander Spellbook (combos), and the commander records (`/commanders`, which carries Playgroup.gg's and Mythic Tools' attributions).

## 11. Risks

- **Legal and IP:**
  - Stay inside Wizards' Fan Content Policy: free, non-commercial, an "unofficial, not endorsed by Wizards" notice, no Wizards logos, and no card images or rules documents shipped. (Changed 10 December 2026: Yama ships its own scan of the Magic card back, logo and all, for printing proxies; [The scanned card back](#the-scanned-card-back-10-december-2026).) Images come from Scryfall at runtime, under its rules (read 2026-10-19 at scryfall.com/docs/api): don't cover, crop or clip the copyright or artist name on card images; don't distort, skew or stretch them; don't blur, sharpen, desaturate or color-shift them; with an art crop, show the artist name and copyright in the same interface; no paywall. The life panels scale the art crop to cover the panel without distorting it (an art crop has no artist name or copyright to cut off) and lay a separate translucent scrim over it for legibility; the image itself gets no filter.
  - Companion apps like Mythic Tools are common in the app stores. A full game client in a public store listing is a bigger target. Today the game client is on the web only. Whether a Google Play build includes it (the ordinary web build does) is Bryan's call before any Play release; if not, that build needs a companion-only route gate (docs/mobile.md).
- **Engine maturity:** phase is seven months old, mostly from one maintainer, with about 1,559 open issues. Pin it, run AI soak tests before each upgrade, and keep the trait boundary.
- **Replay drift:** a replay only reproduces on the engine version that recorded it. Store `engine_version` and keep old WASM builds or snapshots.
- **Scanner:**
  - License (AGPL), and accuracy on foils, sleeves and bad lighting, especially when telling printings apart.
  - The eval set and one-tap correction contain this.
- **Scryfall changes:** Scryfall changed its platform three times in 2026 (JSON Lines bulk files in July, WebP images on 2026-10-14). The `small`, `large`, `border_crop` and `art_crop` JPEGs stop on 2027-01-01, so the import reads `thumb`, `grid` and `art` (falling back to the JPEG keys) and keeps the old column names. Image URLs always come from the card JSON, never from `format=image` redirects.
- **Prices:** Scryfall prices are market reference prices, not availability or checkout quotes. Label them that way. As far as I know, TCGplayer's own API is closed to new developers (not rechecked), so Scryfall is our price source.
- **Scope:** this is several apps. The milestones deliver something usable at each step; stop wherever it's good enough.

## 12. Questions for Bryan

Answered 2026-10-18:

- **Engine:** phase.
- **Repo:** private, with local git only.
- **Hosting:** Bryan's Unraid server, saget. The public route uses the existing Cloudflare tunnel; see deploy/README.md.
- **Phones:** Android only, with no Apple account. The installable web app is the phone app; Capacitor stays optional. Update 2026-10-28: Bryan can publish on Google Play, so a Play Store Android app is an option, first for the scanner if the web camera and OCR aren't good enough (docs/scanner.md; what Play needs is in docs/mobile.md). Still no Apple account. Update 2026-10-31: Google Play is the plan, as a Capacitor app with the web build bundled, through closed testing first; Bryan's Play Console account is personal (section 10, "Power users and the semi-public release").
- **Simulations and AI tools (2026-10-31):** starting simulations, watched AI games and Ask Claude are for admins and power users; results stay visible to everyone; MCP stays open without the simulation-starting tools. Update 12 Nov 2026: every account may watch the computer play (10 games a day) and start one short simulation a day, with the MCP tools to match; Ask Claude stays with power users ("More for signed-in accounts").
- **Sign-in:** Google sign-in (set up 2026-10-18; deploy/README.md). Open sign-up for any Google account is allowed (Bryan, 2026-10-20), never with a username and password; it's off until `YAMA_OPEN_SIGNUP=1` and the Google consent screen is published.

Still open:

1. Which Mythic Tools features do your friends actually use?
2. Should Yama eventually replace the `commander-decks` scripts, or stay separate and only export?
3. Mythic bridge: may Yama keep your own Mythic token on saget for a scheduled sync of your account only (everyone else stays browser-side)?
4. Mythic bridge: may the Mythic commander signal ever feed the public precon ranks, or only private and signed-in views?

## Sources

- phase-rs: <https://github.com/phase-rs/phase>; coverage data `https://data.phase-rs.dev/coverage-data.json` (downloaded 2026-10-17)
- Forge <https://github.com/Card-Forge/forge>; XMage <https://github.com/magefree/mage>; manabrew <https://github.com/witchesofthehill/manabrew>
- Mythic Tools App Store listing: <https://apps.apple.com/app/id1669698500>
- CollectorVision: <https://github.com/HanClinto/CollectorVision>; catalog <https://github.com/HanClinto/CollectorVisionCatalog>
- Other scanners reviewed: <https://github.com/matteot11/open-card-collector> (MIT), <https://github.com/cfbender/oracle> (MPL-2.0), <https://github.com/GrimbiXcode/mtgscan> (GPL-3.0), <https://github.com/fortierq/mtgscan> (MIT)
- Scryfall API and bulk data: <https://scryfall.com/docs/api>, <https://scryfall.com/docs/api/bulk-data>
- playgroup.gg turn order (read 2026-10-19; "Computed 19 Oct 2026 from 577,284 finished multiplayer games", 4-player figures from 284,950 single-winner games): <https://playgroup.gg/commander/turn-order>
- Scryfall sets API (read 2026-10-19): <https://scryfall.com/docs/api/sets>; MTGJSON deck list and deck files (read 2026-10-19): <https://mtgjson.com/api/v5/DeckList.json>, <https://mtgjson.com/data-models/deck/>
- Commander Spellbook API guidelines and bracket tags (read 2026-10-19): <https://github.com/SpaceCowMedia/commander-spellbook-backend/blob/master/docs/api.md>, `backend/spellbook/models/variant.py` (BracketTag, estimate_bracket); schema <https://backend.commanderspellbook.com/schema/>. Since 30 Dec 2026 (API 8.0, read 2026-12-31) `/estimate-bracket` answers with verdicts and reasons and `/find-my-combos` has the combos; see "Spellbook's verdicts"
- Scryfall, "New WebP images + JPEG Deprecations" (2026-10-14; read 2026-10-18): <https://scryfall.com/blog/new-webp-images-jpeg-deprecations-237>
- Wizards Fan Content Policy: <https://company.wizards.com/en/legal/fancontentpolicy>
- Comprehensive Rules: <https://magic.wizards.com/en/rules> (latest edition found: effective 2026-06-19)


### Shared-field tournaments (2026-10-26)

Lab Compare includes a tournament mode: one owner-private experiment freezes 4–256 distinct lists (chosen decks/versions and optional precon benchmarks). Stock benchmark lists are scored entrants, not filler seats. Identical lists are removed by their normalized fingerprint, with a warning, so a saved stock deck and its precon cannot overweight the field. Existing change/compare/solo/versus behavior stays separate.

`games` in tournament mode is a target of appearances per unique deck per engine. The seeded scheduler chooses the least-used decks, breaks ties by the fewest prior meetings, and plays each quartet in four seat rotations with fresh shuffle seeds. Appearances round up to four; uneven fields can overshoot by four. Every seat is equally represented for each deck. Both engines receive the exact same schedule, and quotas charge every actual scheduled game on every engine. Non-admin per-experiment ceilings still apply to total games per engine, including rotation rounding; tournament size does not bypass them. Experiments retain snapshots, independent engine summaries, unscored-game reporting and retry/cancel/idempotency controls. Rerunning preserves the frozen field and uses a new seed.

The existing multiplayer summary now supports a varying field: each deck's denominator includes only games it played, pairwise finish-ahead statistics only shared scored games, and all participants contribute. Pair updates visit the six pairs actually at a four-player table instead of every possible field pair for every game. Rankings show win shares and intervals, not official brackets or real-table forecasts; a sparse pair is not an inferred duel result. Large matchup tables are filterable and paginated. Tournament progress updates after every result; full summaries refresh every 25 games, at either engine’s completion, and on cancellation, so large fields do not reparse their entire history after every game.

**Versions of one deck keep apart (2026-10-29, Bryan).** A field can hold one deck several times (a deck, its stock list, an "after prints" version and the catalog precon are different lists, so the fingerprint check keeps them all). Seating two of them at one table measures a deck against itself and skews both, as the 190-deck run of 2026-10-27 did at 21 of 2,375 tables. Lists with the same commanders share a family (`deck_families`, by oracle id), and the scheduler ranks candidates by appearances first (so every deck stays within four appearances of every other, and ends between the target rounded up to a multiple of four and four past that: 98 gives 100 to 104), then whether their family is already at the table, then the biggest families first (so their versions spread over the tables), then meetings and the seeded tie-break. Versions share a table only when the equally used candidates leave no other choice. Some fields force it: in A, A, B, C, D the As can't always sit apart unless B, C and D play twice as often. A field with a few versions among many decks never does. A slack rule that let a more-used deck in to keep versions apart was tried in review and dropped: it broke the target bound (an independent review replayed a field ending at 108 of 100). Runs made before keep their stored schedules; "Run again" uses the new rule.

**Tables, decks and games (2026-10-29, Bryan: "dig through the data and see exactly what happened").** `GET /api/lab/experiments/{id}/tables?engine=&entrant=&table=` (head to head and tournaments only, owner-checked) groups an engine's games by table, numbered from 1 in play order over the whole run (both schedules play game g at ord 2g in blocks of `pod` games with one set of decks, a seat apart), so a filter keeps the numbers. Each game carries its seats, who went first, the winner, every seat's place, knockout turn and final life, its end, turns and CPU time; the response names every deck it mentions with its commanders and art (fillers' art is looked up from their commander cards). One table or one deck's tables are filtered in SQL, and the pages poll while a run plays. Pages: the run's standings and head to head link to a deck's page (`/lab/runs/:id/decks/:deck`, `?vs=` for a pair, `?engine=` for a "both" run's half): its record over its tables (win share with a Wilson 90% interval from the same games, average place, finishing places; a tie counts at the place it starts, so a winner and three survivors at the cap are 1st and tied 2nd), who it sat with (finish order against each deck it met, "too few to tell" under 12 games), and every table with its commanders' art and the deck's place in each game, filterable by "won a game", "won none" and a rival. A table's page (`/lab/runs/:id/tables/:n`) has the four decks as art panels with their record there, then each game's finish order with who went when and how each seat ended. "Every game" links each game to its table. The head-to-head rows say "A finished higher than B in 3 of 4", whoever won the game, and mark small samples. Nothing new is stored: it is the result lines. There is no turn-by-turn log; that would need recording at play time (option 2 of the same conversation, not built). MCP `lab_games` takes `deck` (name or entrant id) or `table` and prints the same tables in words.

### Store trips (2026-11-01)

Bryan asked for the shopping work in commander-decks to move into Yama. Design and slices:
The private portfolio sourcing preview (`/decks/plans/get/sourcing`, November 11)
combines a selected research report's `local_sources` across recipients without
activating unapproved builds. It groups stable copy wishes once across bracket
alternatives, separates optional real replacements, and builds combined store
carts from confirmed or known quantities. Conflicting copy identities are excluded.
This is a dated research preview, separate from the approved-plan trip and its live
stock snapshots. The existing owner-scoped research API supplies the same evidence
to the page and MCP `research(id, full=true)`; `yama://shopping/workflow` documents
the handoff. `store_stock` preserves exact listing URLs and cart variant IDs for
explicit-card checks, including unapproved build previews. No new write path or
approval is introduced.
[docs/shopping-design.md](docs/shopping-design.md). Slice 1: each person's store preferences
(`plan_store_prefs`, migration 0050: usual store, fine, maybe, won't go; set on the Trip page,
never by an import), the real-card wishlist (research scenarios with `purpose:
permanent_real_wishlist`) and preferences in the plan bundle, and the trip (`packages/core`
`planTrip`, page `/decks/plan/trip`): the fewest stores that cover the most planned and wanted buys
under the person's dated `local_buy` rule, with what comes along, what to print and why, and the
wishlist by price tier. Claude's `shopping_trip` tool runs a Rust port (`server/src/plan/trip.rs`)
checked against the same fixture. Listings were the plan's dated `plan_quotes` until slice 2
(below).

Account rules and store preferences v2 (2026-11-01, same design note): the buy rule and sealed
cap are edited in Plan settings (`server/src/plan/shopping.rs`, `packages/core` `shoprules.ts`)
and saved as a new dated rule set with `origin = 'yama'`; a plan import never replaces a Yama-made
set, and an imported set dated after one warns the first time it arrives. Migration 0051 renames
the usual store to `favorite` (on every trip it has a card for) and adds `hassle` (the person's
order of how easy stores are to get to) and `premium_usd` (a favourite gets a card when it costs at
most that much more than the cheapest). The Trip page also takes the stores going this time, a
list to copy per store, search links for TCGplayer Pro storefronts (which have no cart link) and a
TCGplayer Mass Entry link for what's left (`carts.ts`). Claude reads it with `shopping_settings`
and stages `set_shopping_rules` and `set_store_preference`.

Store stock snapshots (slice 2, 2026-11-01): `server/src/plan/stock.rs`, migration 0055
(`store_snapshots`, `store_listings`). The server reads a store's stock only when the person asks
(the Trip page's "Check stores", `POST /api/plan/stock/check`, or Claude's staged `check_stores`
once applied), in the background: Shopify stores on a fixed list (Pat's Games, Mothership) card by
card through `suggest.json` and `/products/<handle>.js`, `<name>.tcgplayerpro.com` storefronts as a
whole catalog (`POST /api/catalog/search`, lowest price per product only), and optionally YesTCG's
Austin search for the person's stores it covers (matched by host; condition and quantity). Hosts
come from that fixed list, never from a URL a person types. One request at a time per host with a
pause, one running check per account, 24 store reads a day, the newest 20 snapshots per store
(raw responses gzipped for the newest 10). A card whose request failed is unknown, not absent.
`yama-store-snapshot/1` files import through `POST /api/plan/stock/import`. The bundle carries the
newest answer per store and card as `store_quotes` (shaped like stock checks, `checked` the fetch
time, so a same-day snapshot beats a plan quote) and the snapshot list as `snapshots`; the trip
(both ports) reads `store_quotes` beside `quotes`. Claude reads one store with `store_stock`.

One shopping list (slice 3, same migration): `shopping_wants`, cards and sealed products added by
hand on the Trip page or by an applied `add_wish` (`server/src/plan/wants.rs`). They join the
trip's wants (each copy its own want; "need" ones decide the stores, "along" ones come along), so
a deck that isn't in a plan (the cEDH deck) gets its local buys on the same trip. A Yama deck's
cards the collection lacks (`GET /api/plan/wants/deck-gaps/{deck}`) are listed to pick from, never
added automatically. Claude reads it with `shopping_list`.

Sealed precons (slice 4, migration 0056, `server/src/plan/sealed.rs`): a sealed want is matched to
a precon by name; stores' dated prices for it (`sealed_quotes`, typed on the Trip page, since no
store Yama reads lists sealed product online) are shown against the sealed cap in force, the
sealed market and the singles inside at market (`deck_prices`).

### Deck market values (2026-10-27)

Saved deck lists and the precon catalog show a singles replacement estimate alongside the existing cost to finish. `server/src/deck_prices.rs` uses the planner's cheapest eligible nonfoil paper-printing policy, with snapshots within three days of each card's newest snapshot. Commander and main quantities count, including basics; sideboards do not. This estimates the card list independent of ownership and proxies, not the resale value of the user's actual printings. Totals include priced copies only, are null when none are priced, count missing copies explicitly, and carry the oldest and newest contributing dates and TCGplayer/Scryfall provenance.

**Prices view (2026-11-07).** Bryan: "I'd find it nice to be able to see the breakdown of the cards: how much they cost, what the proxies are, and what's the cheapest version maybe I could buy them for", for a friend asking about a deck's proxies. The deck page has a fourth layout, Prices (`web/src/decks/DeckPriceList.tsx`, logic in `priceList.ts`), beside Stacks, List and Text: every commander and main-deck card, priciest first or A to Z, with whether the deck plays it as a real copy, a proxy or not owned (the server's split: real copies first, then proxies), its cheapest eligible printing (`cheapest_printing` on each entry, the same row `deck_prices::cheapest_for` prices, linked to its Scryfall page) and your own printing when it differs. Figures for the whole deck, proxies, real cards and still need sit above it and filter it; known prices only, the count without a price named, basics left out of still need as on the hero. Copy as text gives the shown list with its source and date for a chat. Each card's price keeps its own date (`cheapest_printing.date`; the freshness rule lets a deck's prices be up to three days apart, Codex review, 8 Nov): the view and the text name the range, and a card priced earlier than the newest says its date. Bryan, the same day: "be able to take out certain things, maybe just without the lands, and how much it is too." A Leave out row toggles any of the deck's groups (Lands, Creatures, Artifacts and so on, the front face deciding as on the page); a group left out leaves the list, the figures and the copied text, and its own total is named beside them. The choice is kept on the device for every deck. The page is the owner's only: proxies stay off shared deck pages.

Precons separately show the sealed deck's TCGplayer market via TCGCSV. The backend joins MTGJSON SetList's single-deck contents (exact name and set) to TCGplayer product and group IDs. Bundles, multi-deck products, collector editions, minimal-packaging variants and ambiguous matches are excluded. `import-deck-prices` refreshes once; `YAMA_AUTO_IMPORT=1` also schedules it daily, with a persisted 24-hour successful-import guard. Imports check TCGCSV's last-updated timestamp, pause at least 100 ms between group requests, cache group responses within the run, and replace sealed snapshots atomically only after a successful refresh. Failure preserves dated prior data. The UI reads only Yama's cache. Missing prices remain missing; references carry source, date and product link and never claim stock or a seller quote. Sources: https://tcgcsv.com/docs and https://mtgjson.com/data-models/sealed-product/.

### A deck's price two ways (8 December 2026)

Bryan: "when we're guessing the price of a deck, let's also have the lowest printing price too ... I want to make sure that we say a deck costs $2,000 but it might only cost like $100 if it was cheaper printings." Until then every deck total was the cheapest-printing estimate above, the same whoever owned the list, so a deck of Alpha and foil copies read like its cheapest reprints.

Every place that prices a deck now gives two totals, labelled, each with its dates and unpriced copies (`server/src/deck_prices.rs`):

- **At the cheapest printings** (`singles_value`, unchanged): each card at its cheapest eligible nonfoil paper printing. What the list costs to put together.
- **At its printings** (`printings_value`, `deck_prices::at_printings`): each copy at the market price of a printing of its own, in that printing's finish (`price_latest.usd`, `usd_foil` or `usd_etched`), looked up by card, set and number with the English printing's price first (`printing_prices`). A printing with no price in its finish is unpriced: another finish's price never stands in. Copies with no printing of their own count at the card's cheapest printing, apart (`cheapest_copies`). `basis` says whose printings they are, and `own_copies` and `listed_copies` count the rest:
  - `deck`, the owner's deck (deck page, Decks list, MCP `get_deck`, `get_deck_analysis`, `compare_decks`): `decks::line_pieces` takes the owner's real copies one by one (the deck's box first, then by printing; a copy counts once across the deck's lines), then the printing the imported list named (`deck_prints`, not a proxy's) for the rest. Proxies and cards the list names no printing for count at the cheapest. Pricing one chosen copy for a whole line was wrong: one foil full-art Island priced thirty Islands (independent review of #264). Batched for the Decks list (`decks::deck_printings`: copies, named printings and prices, three queries however many decks).
  - `shared`, a shared deck's page: the printing the list names, else the owner's real copies only when their collection is shared, as the page shows them, so the total exposes nothing the page doesn't.
  - `box`, a precon (Lab, public `/precons`, MCP `get_precon`, the shopping list's sealed products): stock lists keep no printings, so each card's English printing in the precon's own set with the lowest collector number, in its usual finish (a foil-only face commander as foil); a card the set doesn't print in English, such as a basic from the main set, at its cheapest (`deck_prices::box_printings`, one query by set). It is the box's printings as near as the catalog can say; MTGJSON's deck files would name them exactly.
- A pasted list (`/check`, the MCP tools' `list`) is read by name only, so it has no printings of its own: it keeps the cheapest total alone and says so (`market.at_its_printings` is null).

The cheapest stands in rather than Yama's export printing (`paper_printing`) for a copy with no printing of its own: that printing is a guess, and it can be one Scryfall lists before release, with no price. Both totals remain TCGplayer market via Scryfall, never a buylist offer or store quote (AGENTS.md, deck valuation); condition and language aren't priced. The owner's split (real cards owned, proxies, still to get) and the per-card cheapest column stay at the cheapest printings; the Cards tab's Table view adds each line at its printings (`DeckEntry.at_printings`). The MCP deck analysis puts both in `market.summary` and each card's `at_its_printings`, and its note tells assistants to say both when they say what a deck costs. Its cheapest prices are still its own per-card query (`analysis::cheapest`, nonfoil printings only), which the copies with no printing of their own use too, so one answer agrees with itself.

## Precon upgradeability (2026-10-27)

Public reference, private Lab and MCP share commander-specific assessments plus a complete in-box inventory. Method v4 inventories 619 colour-compatible configurations across 174 frozen stock lists, including explicitly checked commander-pair rules. Six configurations contain banned stock cards and three require a pregame colour-choice input not yet represented by the simulator list format; 610 in-box lists plus the outside Koma option are prepared inputs. Runtime derives inventory-only alternatives only when the roster's reference fingerprint matches the frozen assessment input; it assigns no inherited grade, rationale or audit date. Eighteen configurations have supported grades. Whole-package summaries name the highest supported in-box grade and show assessed/total coverage; outside swaps are excluded and unassessed commanders may be stronger. Individual grades, source dates, whole-box publisher reviews, raw commander observations and exact-list game results remain separate. No private data, card images or rules documents are bundled. See [rubric, inventory and refresh procedure](docs/precon-upgradeability.md).

MCP `start_lab_run` accepts labelled pasted `entrant_lists` in tournament/versus mode, combined with named entrants under the existing total entrant cap. This allows commander-specific stock configurations in one frozen shared field without creating saved decks. Applying retains normal list validation, owner isolation, budget charging, duplicate-list collapsing and engine/seed provenance. Prepared or queued lists do not become results or influence published stock ranks.

Build catalog identity: saved roots use their stable deck IDs, and configurations follow their
parent ID. Explicit plan links resolve to those roots; unlinked plans have their own plan key.
Exact-name fallback is allowed only when unambiguous. Research with an ambiguous name stays
in an unlinked research family scoped by report ID and deck key rather than merging live decks
or independent reports. Research and printer section headers accept optional trailing colons.
Saved and plan entry links use
IDs/keys; duplicate display names include a source/identity suffix in the deck selector.

Builds reads the existing `usePlan(userId)` cache, including its abort/sign-out guard and
owner-specific offline copy. It does not keep a second plan query outside the plan-clearing
prefixes. Research index/detail queries use the same owner-specific keys as Research, so
imports and review changes invalidate both surfaces consistently.


### PR 29 historical runtime supervision and provenance follow-up (30 October 2026)

Historical sessions share a process with serialized pipe I/O and a 64-request queue.
A full queue is typed retryable Busy. Admitted work gets a 60-second queue wait; expiry
atomically cancels it before any retry response. Actual I/O has a separate 60-second deadline
from dispatch, supervised independently of pipes. Successfully opened sessions have a reserved
FIFO close lane ahead of ordinary traffic; failed opens owe no close, and saturation never kills
unrelated sessions. Each active operation/close is bounded and new traffic cannot starve cleanup.
Process termination/reaping uses a separate handle; no request lock or destructor blocks it. Current saved games
recover first. Historical transport/provenance startup failures are cached for the recovery pass; Busy is retried. Completed-view Busy returns HTTP503 without caching failure. Live Busy preserves filtered boards and command receivers; reply-bearing commands get an explicit retry and fire-and-forget concede is retained for admission. A gameplay AI
fault retains its filtered board and safe commands such as concede; transport and provenance
failures invalidate the affected runtime sessions without guessing a replacement runtime.

The historical package now binds actual exported source bytes to reviewed
`runtime/historical-source.json`, verifies them before a locked build, and independently
records the built executable's SHA256. Server startup validates that artifact before reading
its greeting or any replay. The image also provides `--verify-data` for isolated host preflight;
this reads only verified historical data, never games or SQLite. See runtime/README.md for the
CLI and artifact contract. No local mock test is evidence of an actual candidate image probe.


The three candidate engine failures have fixes on the existing private Phase feature
branch, based on `dd276b0`: speculative mana payment must use the shared mana reducers inside
the enclosing announcement, and post-resolution priority must select a surviving seat while
preserving the departed active player's turn (CR 800.4j). The reduced tests exercise actual
Adventure faces, targeted casting with filter lands, and Valgavoth after active-player departure.
The `announcement_triggers.rs:336` assertion remains enabled. No parser grammar change or adapter
fallback is part of these fixes. Three pre-existing production lints and seven test-only stable-Clippy lints receive equivalent
expression-only corrections in a separate commit; the trace witness explicitly forbids the
removed nested filter-mana boundary while retaining positive trace checks. These acceptance
fixes do not change `deploy/phase-rev`. This board branch pins `bc89c35` from Phase PR #13;
the acceptance fixes still require their own private-fork review, merge and published pin.
Feature-branch validation alone does not establish deployment readiness. Exported patches
are provenance, not an alternative release input. The parent owns acceptance-fix integration
and independent review.

The exact mana probe also completes the subtype-only intrinsic fallback through
`collect_completed_mana_frame_events`, the same authority as manual payment taps.
Its returned prompt remains authoritative; unsupported choices still fail closed.
Indexed abilities and color-choice continuations already own their completed frames
and receive no second delayed-bonus scan. A prepared-state branch witness distinguishes
this legacy source shape from normal layer-synthesized indexed abilities, with
no-bonus and double-bonus controls. This adds no parser, protocol or card-data schema.

Local acceptance on the private Phase feature head now passes all five original candidate
scenarios and the strict 20-seed debug soak, including replay/snapshot checks and zero refused
answers. A small current-adapter correction accepts a one-slot retarget keep only when that
exact answer is engine-issued; it does not alter the frozen historical adapter. The original
control tuples and fixtures remain intact. See [head-bound acceptance evidence](docs/engine-acceptance-fixes-2026-10-30.md).
The full Phase library-test compile remains blocked by the local memory guard, and an actual
Docker image/probe remains unverified. These are not waived by the passing focused checks.

The frozen adapter has a distinct Cargo package identity (`yama-play-historical`) while
retaining its original Rust library name. This prevents its Git-less build-script output from
aliasing the current package in the single shared target. Candidate acceptance rejects missing
or mismatched compiled Yama revision provenance before simulation. Historical rules/replay
source and both control expectations remain unchanged.

### Phase retry-tail progress (2026-10-28)

Experiment progress exposes only that experiment's remaining Phase count and deferred retry count. When all remaining Phase games are retries of machine timeouts/hangs, suppress the ordinary recent-completion ETA: easy first attempts do not predict this tail. Web and MCP explain that retries can take minutes and remain unscored; the web labels a finished Phase half separately while Forge continues. This changes reporting only, preserving seeds, budgets, retry policy and scores.


### Recording printed copies in a deck box (2026-11-02)

Saving a deck list does not establish collection ownership. The deck’s “Add to my collection”
sheet lets its owner mark each missing card as a printed proxy before adding it. Imported proxy
flags remain the default; an explicit selection can set or clear them for the copies being added.
GET `/api/decks/{id}/collect` accepts optional comma-separated `proxies` Oracle IDs; POST accepts
that selection as an array. Omitting it preserves imported flags; an empty selection means real
copies. The server validates the selection against that owner’s commander/main list and uses the
same choice for previews, same-printing matches and transactional collection ops. Existing copies
keep their classification, other decks’ copies are never moved, and repeating the action adds
nothing once the box is full. Deck lists and printing preferences do not change. Collection
coverage includes real copies and proxies by Oracle ID, regardless of printing.

### Deck configurations and quieter editing (2026-11-03)

The saved configuration selector is the primary deck-version navigation: Current, Stock and
named bracket builds. Stock means the saved starting list; it does not certify an unmodified
retail precon. Now/after-prints snapshots stay in a collapsed Older snapshots section, including
on public profiles and shared deck pages. Saving a researched build as a configuration never
replaces the current deck, installs swaps or changes the source note's acquisition requirements.
Lower-friction and optimized research guides are reachable from Playgroup variants on the deck.

The deck hero keeps Play, Sample hand, Edit list and Share visible; secondary actions are under
More. **Edit the list (`/decks/:id/edit`, 8 Nov 2026)** is the one place to change a deck's cards:
it replaced the deck page's Text layout, the Edit deck sheet's list and Update from a list
(`/decks/import?deck=:id` now redirects there; `/decks/import` stays for adding decks). It starts
from the list in the box, Stock, Bracket 3 or Bracket 2 (only those that exist; a plan's swap bag
first), or Another list (a search over every build choice and saved version); reads the text
through the import preview; shows the changes as pairs of cards (the start list's own swaps first,
then by group and mana value); and saves either as a new version of this list or as a new list
(`POST /api/decks/{id}/configurations`, then `PUT` its cards). Unknown names block saving with
"did you mean"; loading a source cannot overwrite newer typing, stale preview responses cannot
re-enable saving an old list, and saving over a list that changed elsewhere since the page opened
is refused. Deck settings ("Name, box and ownership") holds the name, ownership, deck box and
whether the deck is a list of another; the declared bracket is set in place on the bracket panel.
Art attribution remains accessible at the bottom in a disclosure.

**Deck saves check their card rows (2026-11-11, `decks::checked_cards`).** `POST /api/decks` and
`PUT /api/decks/{id}` take card rows that the editor and the import page send back, and a request
can be made by anything. Each row must name a card Yama knows by its oracle id and is stored under
that card's canonical name, never the name sent (analysis, legality and prices go by the id; a
shared page prints the name). Unknown ids are a 400 that names them and saves nothing. Rows for one
card on one board merge. A list holds at most 2,000 different cards and 1,000 copies of one card
over all its boards, and pasted text is capped the same way, before any line is looked up and
again once its lines are added up. A deck's name is at most 120 characters without line breaks
(create, and rename when the name changes: the settings page sends the name with every save, and
a deck named another way, such as a configuration's built name, can still change its box), its
folder the same, a version's note 500. The shared projections (`sharing::shared_deck` for a
deck's page, exports and public API, `sharing::deck_face` for the profile) also name each card
from card data by its id, which covers lists stored before the check.

**Deck writes are safe to send twice and to send together (2026-11-11).** `POST /api/decks` takes
an optional client-made `op_id` (`applied_ops`, kind `deck.create`, as new configurations and
"use a list" already do): the deck, its printings and the op's record commit in one `BEGIN
IMMEDIATE` transaction, a request sent again gets the first answer (the deck's id and the names
it couldn't read) while that deck exists, before its cards are read again, and the same id for a
different name, folder, rows, text or printings is a 409 (the request is fingerprinted as sent,
so card data changing between two sends doesn't make a retry look like another deck). The import page sends one id per deck as it would be saved
(`web/src/decks/saveOps.ts`), so a lost reply or "Add all" run again after one deck failed makes
no duplicates; its "Update one of your decks" sends `base_version`, so a list changed elsewhere
since the page read it is refused instead of replaced. `PATCH /api/decks/{id}` reads everything
it leaves alone (name, deck box, folder, bracket, visibility, parent, label) inside its write
transaction, so changing one field can't put back a name or box changed meanwhile. A new
configuration, "use a list" and delete also open `BEGIN IMMEDIATE` and read the list they copy
or compare inside it: a deferred transaction that reads first can't upgrade to a write once
another commit lands, and failed with a 500.

Private `decks.acquisition_status` (migration 0066) records the owner's statement, owned or
planned, on the main deck; its configurations read that same status, independently of collection overlap. Unset stays unknown; marking a deck owned adds
no cards, and marking it planned removes none. It is omitted from all public projections.
A planned deck is labelled as such instead of implying that overlapping collection cards mean
the deck has been acquired. Real cards and arrived proxies remain separate collection records.

Open browser tabs compare the app shell's hashed build manifest on focus, return online and
periodically while visible. A newer build offers Reload after saving edits; it never reloads
an editing session automatically. Service-worker update checks bypass the HTTP cache and run
when the app returns to the foreground. Existing offline shell and image caches remain usable.

Editor interaction regressions run with `node web/scripts/check-deck-editor.mjs` against a
local Vite server. The script intercepts every API request with synthetic fixtures and blocks
WebSockets; it never accesses a real account. It checks initial prefill, identical configurations,
late source/preview responses, reviewed saves, and draft retention across layouts/configurations.

### One plan page (2026-11-04)

Superseded on 2026-11-06 by "Plans: one plan per deck" below. The pages, addresses, Review, Buy, Trip,
Prints and Spares described here are gone; old addresses redirect.

Bryan (2026-11-04): copied public notes looked "all broken" and "nothing like the other ones"; the
plans, Buy, Trip and Spares pages are "very confusing right now and not consistent"; the public
shared plan (`/r/<token>`) is the more useful one, and plans "should be consistent and reusable for
all users". Then: "be more consistent, they are hard to use today", and "I would expect plans to be
part of the MCP".

- **A plan is a note.** What people see as a plan is a `yama-research/1` note (saved by an agent,
  imported, or a copy of a shared one). The Decks tab's sections are Decks, Sharing, Swap cards and
  Plans (Datasets moved to the Lab the same day); Agent notes moved under Plans, and Plans is current on `/decks/research/...`. The
  Plans page lists every plan as a tile (four commanders' art, `GET /api/research-plans`) above the
  tracked decks (the planner: Review, Buy, Trip, Prints, Spares). `/decks/research` redirects there,
  keeping `?copy=` for Save a copy. Import on Plans takes either file: a note, or a planner export.
- **The same page, public or private.** The app's plan pages show the shared pages' sections in
  their order: the plan's decks as art tiles with their builds, the shopping list and the deck lists;
  a deck's art hero, its builds, the build's case, the deck, Game Changers, Good to know, Mechanics,
  Limits, How to pilot, How it plays, Sources, the changes (from the starting list or another build),
  the shopping list and the decklist. Their numbers come from the same Rust as `/r/`
  (`server/src/sharing/research.rs`): `GET /api/research/{id}/view` (each deck's art and the
  shopping list for the build choice) and `/api/research/{id}/view/{deck}` (changes with images,
  shopping, the list as cards), read for the owner from the whole note, private or not. The owner
  adds what only they see: sharing, answers for the agent (a preferred build; Want, Unsure or Don't
  want beside each change), and the agent's evidence (allocations, store quotes, local searches,
  store checks, combos, its research), each shown only when the note has it, so a copy shows no
  empty sections.
- **Tracking, with the plan as its face** (PR 2, 2026-11-05, on the server side "Plans from
  notes" adds). A plan's deck page offers "Track this build" (`research/Tracking.tsx`): `POST
  /api/plan/from-note` with the note's `content_hash` (now in the research bundle), so a note
  changed since the page loaded isn't tracked (409, "reload"). Once tracked, the panel says so
  and links the tracked plan, another build offers Switch to this build, and Stop tracking is
  `DELETE /api/plan/from-note/{key}`; the server's warnings show beside it. Each change in the
  table shows where its card is now from the plan bundle's `n|note|deck|build|swap` swaps, every
  copy its own (In the deck, Bought, To buy, To print). The tracked plan's page links back to its
  plan at that build. A plan's shopping list starts at the account's own buy limit when its rule
  in force names one (`localBuyRule`, "your shopping rule from …"), else the shared pages' $2.
  Suggested changes tag plan changes (`track_build` and the other plan kinds) "Plan". People
  never see "promote" or "planner".
- **Swap cards** (Bryan, same day: "this swaps page called builds is also odd"). The Decks section
  and page `/decks/builds` are called Swap cards, after what they make. Builds are named once and
  plainly: "Bracket 2: Buildable now", "Stock", "Current (saved deck)", never "[2] …"; a researched
  build's source is its plan ("From the plan “…”, saved 31 Oct 2026") and the deck check groups
  them as "Plan: <title>". Then (Bryan: "I would expect the build page to be more like that public
  page") it is laid out as a plan's deck page: every deck as an art tile; a deck's art hero, its
  builds as chips (its own lists, then each plan's; older snapshots folded), a pill for where the
  build's cards come from (checked against your cards, needs buying or printing, or not checked),
  "Changes from <list>", Print swap cards and the decklist. The changes are the plan pages' Add/Cut/Why table: each cut is
  paired with the card its plan puts in and why (`pairChanges`: the target build's own swap, an
  undone swap, or both builds replacing the same starting card; the rest pair in order), and the
  printed cards use the same pairs.
- **How to use them** (Bryan: "most of them are blank pages with no way to interact with them").
  Plans and Swap cards open with a "How … work" panel (`components/HowTo.tsx`): the steps, then
  buttons that do them (Connect your assistant opens the MCP sign-in steps in a sheet; Ask Claude
  where the advisor is on; Import a plan file; Get a plan). It is open on an empty page and folded
  to one line otherwise. A plan's pages say what to do next in a line, linking the deck of the same
  name's Update from a list and its swap cards. Without a tracked deck, Plans still offers Trip
  (the shopping list) and Settings (connecting an assistant, shopping rules); Review, Buy, Prints
  and Spares appear once a deck is tracked. Datasets, which only admins can fill, shows in the
  Decks sections for admins only (its address still works). Then (Bryan: "If they are mcp only
  they should say so etc etc, nothin is user freindly") every Plans page (Review, Buy, Trip,
  Prints, Spares, Settings) and Suggested changes say what the page is for, where what's on it
  comes from and what to do there (`plan/howto.tsx`, one place for the copy). What only an
  assistant connected through MCP makes (plans, swap proposals, suggested changes) is labelled
  "Needs your assistant", says Yama doesn't make it by itself, and offers Connect your assistant.
- Dates: `fmtDate` shows a moment (a time with its zone) on the reader's calendar; a bare date stays
  as written.
- **Plans by deck** (Bryan, 2026-11-05: plans "supersetted into a bigger plan" were confusing; "I
  don't like the review one as much. I like the review thing you built into the deck plan"; no
  pictures on the swaps; Trip's checkboxes "massive"). A deck is what you open. The Plans page has
  a tile per deck (`deckGroups` in `research/PlanTiles.tsx`, grouped by deck name, since a tracked
  copy's key can differ): a tracked one shows its counts and opens what it tracks (a note's deck
  page at the tracked build, or a plan file's deck page), any other the newest note's plan for it,
  and the line under it says which plan and how many more. `GET /api/research-plans` lists each
  note's decks for this (builds, recommended, the owner's pick, the changes left to answer in the
  build to make, commander art). The notes themselves are lines under "Where they came from" (their
  page has the shopping list across decks and sharing). Each deck's plan pages, note or tracked,
  show "Plans for this deck" chips to switch between them. You answer beside each change on the
  deck's page: a plan's changes take Want, Unsure or Don't want and a note (which says where it's
  saved: with the plan, private, read by your assistant through Yama's tools), and a tracked deck's
  proposals take the same (`PlanAnswer`, plus a different cut), so Review is the list of decks with
  answers waiting, a line per plan, to where you give them. A plan's changes table leads each card
  with its picture, as the shared page's script always did (Scryfall's small image). Checkboxes and radios are
  a fixed 20 px box beside their words everywhere (the global field rule made a box grow with the
  room left in its row).

### Printing with MakePlayingCards (2026-11-05)

Bryan (2026-11-05): MPC Autofill's desktop app "saves a lot of files locally" and is "kind of
terrible to use"; could Yama do it? Then "the current way sucks", and yes to a helper that fills
in the order in his own browser.

- **What MPC Autofill does.** Its desktop tool (github.com/chilli-axe/mpc-autofill, GPL-3.0) reads
  an `order.xml` from mpcfill.com's editor (a Google Drive file id per image, its slots, stock,
  project size, foil, card back), downloads every full image into a local folder, and drives a
  Chrome window through MakePlayingCards' project editor with MPC's own page functions. MPC has no
  API. Yama doesn't copy its code; it reimplements the steps.
- **Yama picks the images.** `/decks/plan/prints/mpc` (`web/src/plan/MpcPrint.tsx`, from "Print with
  MakePlayingCards" on the Prints page's next order) asks `POST /api/mpc/images` (`server/src/mpc.rs`)
  for each card name and each double-faced card's back face. The server asks mpcfill.com's public
  search with its default settings (every source in its order, no NSFW) and returns up to 12 images (40 since 6 Dec 2026, for Print proxies' picker)
  per name, best first, with their source and dpi, plus card backs; answers are kept in memory for a
  day, and only card names are sent. It goes through the server because mpcfill.com's API sends no
  CORS headers. Signed in, 30 searches per 10 minutes per account, off with `YAMA_OFFLINE`. The page
  shows MPC Autofill's own thumbnails (`img.mpcautofill.com`) at runtime with each source named, as
  Scryfall images load; Yama stores no image. Choices, card stock and foil are kept in this
  browser's storage (per viewer). `packages/core/src/plan/mpc.ts` builds the order (one slot per
  print line, the smallest MPC project size, MPC's sizes as listed on 5 Nov 2026) and refuses one
  with a card or back face without an image, so nothing prints blank.
- **The Yama print helper** (`extension/mpc`, Chrome, loaded unpacked; its README has install and
  use). The page sends the order with `postMessage`; the helper's script on yama.ing passes only
  that page's message to its background worker, which checks it (known fields, Drive-id images only,
  every slot filled once) and opens MPC. On MPC a panel waits for **Fill in**, then the helper walks
  the editor (stock and size; card count and different images; upload each image once and place it
  in its slots, retrying a slot until MPC shows it; the common card back plus double-faced backs; the
  text steps skipped) and stops on Preview & Add to Cart. Images go from MPC Autofill's image service
  (`cdn.mpcautofill.com`, 800 dpi, CORS open) straight into the MPC tab. MPC names an upload by the
  SHA-1 of its bytes, so Continue skips what's in place. Signed in to MPC, it saves the project after
  each face. It never ticks MPC's copyright confirmation or adds to the cart: that's the person's.
- **Fallback.** Download order.xml writes MPC Autofill's own format for its desktop tool.
- **Evidence.** On 5 Nov 2026 the helper, loaded in Chromium, filled a 3-card guest project (two
  copies of one card, one double-faced back, a common card back) through to MPC's preview with every
  slot right, and refused an order whose card back wasn't a Drive id; nothing was added to a cart.
  MPC can change its pages without notice; the helper then stops and says where.

### Plans: one plan per deck (2026-11-06)

Bryan approved the plans redesign (design canvas "Yama plans redesign", 6 Nov 2026): too many plan
options and no clear current proposal. This replaces the "plan is a note" model above. Its
approval step (Approve, skip, Keep version N, Undo, the cut checks and open questions before
approving, `approve_plan`) is superseded by [Plans don't wait for approval (20 November
2026)](#plans-dont-wait-for-approval-20-november-2026); one plan per deck, versions, archive and
Get the cards stand.

- **One plan per deck, in one state.** Every deck has one current plan: a Bracket 4 build plus swap
  bags back to Bracket 3 and 2. Its state is waiting for your OK, in progress, done or archived
  (`server/src/plan/versions.rs`, migration 0069; "empty" when it has no changes yet). The bundle
  (shape 9) carries each deck's `plan` and every decided version (`versions`); the MCP tools say the
  same (`overview`, `plan_deck`, `review_queue`).
- **Approve is one decision.** Before approving you can skip any change and must answer the deck's
  open questions. Approving is one `plan` op (`POST /api/plan/inputs`, idempotent by op id): every
  kept change becomes a `want` answer and every skipped one a `no` in `plan_reviews`, the answers
  Review always wrote, so the shopping list, prints and the plan file's export side read them
  unchanged. For a deck from a plan file each answer is also an inbox op (`<op id>/<n>`), so
  commander-decks' `pull.py` promotes them as before, and the plan op itself carries the version,
  the skips and the question answers. A key list that isn't exactly what's waiting (the plan
  changed since the page loaded) is refused. Undo restores the answers from before; Keep the version
  before answers no to every change in the new one; Archive and Restore set `plan_decks.archived_at`,
  which an import never writes, so a later plan file can't bring an archived plan back.
- **Cuts are checked before approving** (design board "New version", 6 Nov 2026). Each waiting
  swap's cut is your chosen cut, else the plan's (`next.cuts`). An approval is refused, on the page,
  by the op and by `approve_plan`, while a kept change names no card to cut, cuts a card the plan
  in force already takes out ("out of date"; such a change starts skipped), or cuts the same card
  as another kept change. Basic lands and the copies of one note swap are exempt. Skipping settles
  it. Server `versions::problems` and core `planProblems` are the same rule.
- **Both cards on every change** (Bryan, 8 Nov 2026). A change shows the card going in, an arrow,
  then the card it replaces, small (52 px wide, 34 px on a phone), each opening the full card; the
  text says "replaces". A change with no cut shows a dashed empty slot.
- **Versions.** A decision is a numbered version of the deck's plan (`plan_versions`, counted per deck
  name). Every plan deck that already had planned swaps became version 1; one that is only
  proposals (Multiverse Reforged, and the decks commander-decks proposed on 5 Nov) has none and waits
  for your OK. Proposals that reach a plan in progress, unanswered, are its next version, waiting
  for your OK, while the version before keeps going. Approving a plan replaces any other live plan
  for the same deck (archived as "Replaced by version N"); earlier versions stay readable.
- **Notes are archived plans.** Research notes are kept for reference and are never a current plan.
  Using a deck from one (`POST /api/plan/from-note` with `proposed: true`, or `track_build`) makes
  that build's changes proposals: the deck's next version, waiting for your OK. `approve_plan`
  stages a whole-plan approval for Claude, applied by the person like any other change.
- **Pages and addresses** (`web/src/plan`). Plans (`/decks/plans`, `Plans.tsx`) lists each deck once
  by its plan's state: where to start (the plan waiting longest), Get the cards, waiting for your
  OK (new plans and new versions), in progress (n of m in, the next step), done, decks with no plan
  and decks you don't have yet, and the archive. A deck's plan (`/decks/plans/<key>`, or
  `/decks/plans/d/<key>` when the key is `get`, `settings`, `archived` or `d`; `planHref`) is one page
  whatever its state (`PlanPage.tsx`): skip, answer, Approve plan, the bracket picker with the
  Bracket 3 and 2 bags, a new version beside the plan in progress with Keep version N, what's left,
  what's in the deck, the lists to copy and the Lab, Undo and Archive. Get the cards
  (`/decks/plans/get`, `GetCards.tsx`) replaces Buy, Trip, Prints and Spares: buy (the store trip's
  stops, a tick per card), print, move between decks with the spares, put in, for every plan in
  force or one (`?deck=`); its tools are the store trip, MakePlayingCards, the swap sheet and the
  swap cards (`get/trip`, `get/mpc`, `get/swap-sheet`, `get/swap-cards`). Archived
  (`/decks/plans/archived`) holds research notes (their pages under `/decks/plans/archived/<id>`,
  with Use a deck from it), earlier versions and plans set aside; Settings is a link
  (`/decks/plans/settings`). Only plans in force feed anything that buys, prints or swaps
  (core `inForceBundle`; the server's `shopping_trip`). Every old address (`/decks/plan`, its
  `d/<key>`, Review, Buy, Trip, Prints, Spares, the print tools, `/decks/research/<id>[/<deck>]`)
  redirects (`OldPlanRedirect.tsx`); `/decks/research?copy=` still saves a shared copy.
- **Publishing from commander-decks** needs no format change: a deck exported as `proposals_only`
  with its proposals and bags arrives as one plan waiting for your OK, not 496 separate Review items.
  `pull.py` lists the plan decisions with their answers.

### Site design pass (2026-11-08)

Bryan (8 Nov 2026): "the whole site needs another pass"; the pill buttons are too big on a laptop,
inline expanders and stacked folds are hard to use, controls touch what's above them, and there is
too much micro copy ("a rule for the whole design philosophy"). Design only so far; nothing here is
built yet.

- **Rules.** `design/tokens.md`, "Density, actions and page structure": two densities (36 px
  controls on a laptop, 44 px on phones), one primary plus up to three secondaries and a floating
  More menu, gaps instead of margins (16 px above any action row), sticky section tabs instead of
  stacked folds, no micro copy (one "?" per section), both card pictures on every change, compact
  laptop heroes, phone mirroring laptop. They apply to every page from now on, the built Plans pages
  included.
- **Canvas and system.** One canvas, "Yama redesign" (pages Design language, Plans, Deck page),
  mirrored in `design/screens/redesign-2026-11/`; the "Yama Night table" design system, mirrored in
  `design/system/`. `design/README.md` links both.
- **Deck page (designed, not built).** Edit list as the primary action, then Check cards (scan,
  check the box, or compare with the collection) and Share; Play, Sample hand and the rest in More.
  Tabs Cards, Stats, Plan, History: Cards keeps every list control visible, a type bar and Why this
  bracket; Stats holds the curve, color balance, themes, combos and the power analysis
  (`GET /api/decks/{id}/analysis`, built the same day; not on the boards yet, the next deck pass adds it); Plan is the deck's plan hub (current plan,
  up next, earlier, a link to its plan page); History lists earlier lists as card pairs. One list
  picker replaces the list pills (and the bracket switch an earlier pass drew; none has shipped). Spec and audit: `docs/redesign/deck-page/`.
- **The rest of the site** goes area by area (`docs/redesign/site-plan.md`), each starting with an
  audit of its menus, dropdowns and tasks.

### Precon power comparison (2026-11-09)

Public stock precons show the existing card-text power estimate, margin and estimated
bracket alongside simulation and real-game evidence (`public_precons/power.rs`). The
estimate reuses `analysis::METHOD`, reads only catalog/card data, and has no stock combo
check or private account input. It is cached with the catalog's import fingerprint.
Power and bracket can sort the table but do not change published ranks. Full-catalog
scatterplots compare it with each engine model and stock real games separately using
Spearman correlation (complete card data, at least 20 games). This is descriptive,
not validation on unseen decks or an official bracket assignment.

### Star Trek stock catalog (2026-11-09)

The public benchmark catalog was still the 174-list import and omitted Star Trek.
At server startup `lab::seed::missing_stock` now inserts the four missing TRC stock
lists from reviewed MTGJSON deck files (`resources/star-trek-precons.json`, checked
against Wizards' published decklists). Collector's Editions repeat these lists and
are not separate ranked decks. Every list has 100 cards, its commander, Oracle IDs,
source and November 13 release date. Existing rows are preserved; later catalog
imports remain authoritative. No simulation publication or real-game evidence is
created. Computed power reads the same stock cards as every other catalog row.

### Online game startup isolation (2026-11-10)

Construct the initial engine match and serialize its replay on a dedicated 32 MiB
stack before taking SQLite's write transaction. Then compare-and-set the original
lobby seats and commit the identity, seats and replay together; only the winning
candidate becomes live. Cold setup must not hold the database writer or block an
async request worker. Failed or cancelled preparation leaves the lobby retryable. A single setup slot
serializes candidates through publication; its permit stays with a cancelled
request's worker until that worker exits. Waiting for the slot has a 10-second
deadline and reports a temporary-unavailability response.

### Playing mode recovery and presentation (2026-11-10)

Smart stops count nonmana land activations, including fetch lands, as real actions.
Starting a pass mode checks the current transport revision and keeps its originating
turn; End turn requests a mode rather than a single priority pass. Pass to my turn
passes spell-response priority too, while blockers and required choices still wait.
Voluntarily starting a new play cancels passing; required answers do not.

The original board keeps up to eight recent human-decision checkpoints in a solo
match. Rewind restores the last choice and subsequent computer responses, including
resolved spells, targets, life/mana payments, searches, discards and combat declarations;
repeated rewinds walk backward through the retained choices. It is explicitly a solo
practice affordance: revealed information cannot be unlearned. The confirmation explains
this before submitting. Shared games retain the conservative own-main-phase, empty-stack
Go back checkpoint; effects, triggers, revealed information or another human decision
invalidate that checkpoint. No player can use solo history to erase another human's action.

Snapshots are bounded, flat and shared immutably across command rollback copies; they
are captured only for accepted human gameplay inputs through both board protocols, not
preferences, automatic passes or rejected inputs. Restoration resets AI caches, cancels
adapter and engine automatic passing, preserves current priority mode and phase stops,
advances transport/feed sequences and refreshes Phase interaction authority before
durable save and publication. Older checkpoints remain available after a rewind, and a
new choice branches from the restored state. Discard selection can also be reset locally
before confirmation. Checkpoints last in the live process, including browser reconnect;
a server restart or finished game ends availability. The saved replay retains discarded
actions as private `yama_rewinds` audit metadata, plus a monotonic `yama_revision`; those
actions are not replayed as current game actions. The restored replay is saved before
acknowledgment; failed persistence restores the original live match and its history.
Rewind is admitted between bounded AI batches and stops automatic progression. Its optional solo checkpoint
token stays valid through computer-only progress, while a newer human choice invalidates
it; legacy/shared requests still require the exact current transport revision.

A host who is the only human may explicitly End game. It stops the driver immediately,
saves `yama_abandoned` in the replay and records abandoned/no winner in history; it
never mass-concedes AI seats or terminates a table containing other humans. Rematches
preserve setup but remain in the lobby until Start.

Presentation speed is a device preference, separate from engine thinking and shared
match progression. Bounded cues consume action-time viewer-filtered events to show
casts and arrivals that occur inside one server batch. Hidden/reconnected clients do
not replay old cues. The response panel shows the full card, controller, ability text
and targets beside the action; only visible stack/card elements anchor target lines.

Optional basic-land-search prompts distinguish the pending search from an earlier
mandatory exile, preserve the complete card text and label accepting/declining by
what the player does (Search for a basic land / Skip search). Presentation only
recognizes the complete supported instruction; other choices keep their engine wording.

Named player/opponent choices use their engine-supplied seat domain and named player
picker, preserving the original ChooseOption token. Numeric seat IDs never become
a number range. An unambiguous public control-transfer sequence names the recipient
and source in the question; other player choices keep a general player/opponent question.


Local sourcing shopping rows default to Near Mint and expose deck/bracket recipients, store/condition/card filters, per-printing dated market provenance and same-printing condition minima where saved. Bulk requested carts may include stock-count-unknown listings, explicitly marked unconfirmed; a stock-count filter excludes unknown counts using the same bulk-add action. Neither action orders or marks bought. Search links open storefront searches and do not claim a stock refresh.

Sourcing exposes a per-card dollar ceiling initialized from the current account rule. Changing it recalculates row/manual/bulk-cart eligibility against retained quotes and the remaining market limits, without rewriting research. Explicit Save persists a dated account rule through the existing settings API, preserving market tiers and sealed limits (an always-okay threshold above a lowered ceiling is narrowed to that ceiling). Generic or non-price rejections remain excluded.

Sourcing leaves out copies already ordered (13 November 2026; Bryan: "make sure that they don't show up as being bought again or buyable again"). A saved report is a snapshot and knows nothing of an order placed after it. `web/src/plan/sourcing-orders.ts` takes one use off a card for each copy in a real plan order, placed or received, that the report doesn't count (`orders_counted` when the report has it, otherwise an order dated after the day in `generated_at`), and for each "bought it" mark made since on a swap with no order. The order line's deck goes first, then the report's own order of uses. The page names what was left out and why; the report itself is never rewritten, and a card with no use left is no longer asked of stores.

Sourcing has one bulk-add action. Exclude unknown stock counts is a filter on offers and all cart calculations, rather than a second Add button with different hidden eligibility. Missing count is distinct from no stock; quantities and quote dates remain visible.

### Navigation frame (2026-11-12)

Bryan approved the navigation in the public-by-default proposal on 12 November 2026: one frame for the app and the public pages, five tabs (Play, Decks, Cards, Collection, Playgroup), You behind the avatar and a Workshop for the planning and simulation tools. `web/src/nav.tsx` is the one table: each tab, the pages it lists, and the address prefixes that belong to it. The laptop rail, the phone's bottom tabs and the strip of a tab's pages (`components/TabSections.tsx`) read it, so adding a page to a tab is one line; `nav.test.tsx` fails for a route in `App.tsx` that belongs to no tab. No address changed: a page moved between tabs by changing which tab its address belongs to (`/lab` and a precon's page under Decks; plans, Swap cards, simulations and datasets under Workshop; `/sharing`, `/new` and `/admin` under You; trading with a friend at `/collection/trade` under Collection). The strip above every page (Your profile, Sharing, Precons, Commanders) and the Decks | Sharing | Swap cards | Plans control are gone. You is a page (`/profile`), not a popover: it works on a phone and gives the public pages' header one address to link.

- **Home.** Home is `/` (`web/src/pages/Home.tsx`) and belongs to no tab. The life counter's setup, which was `/`, is `/play/table`; `/table` redirects there, and everything that meant "the setup page" links there (leaving or finishing a game, a guest signing in, "Count life without an account"). Opening Yama at `/` with a life counter game in progress goes straight to it (`web/src/table/resume.ts`): once per visit, on the first look at Home, and only if the game was touched in the last 12 hours, so a game left on the device from another night shows as a "Saved game on this device" card on Home instead of taking over every visit. Home's signed-out list of what works without an account is the `HOME_LINKS` table, one line per page. Home's games list is `/api/games` (the games the account created or sat in), so it is headed "Your latest games".
- **The public pages' frame.** `site_header` draws the wordmark (home), the five tabs (`SITE_TABS`: the app's names and addresses, each with the app's icon), search and You (`/profile`); the footer gained Connect an assistant, which was the header's MCP guide. A laptop shows the tabs as a row of words; under 720 px the header is a top bar (wordmark, search, You) and the tabs are fixed along the bottom with their icons, as in the app. A page that belongs to the Decks tab (the precon and commander reference, a shared deck) lights Decks and gets the strip of its pages (`DECKS_PAGES`); profiles, shared plans and the text pages belong to no tab. The server cannot tell who is signed in on a cached page, so every tab is a plain link to the app's page, which asks for sign-in where it needs an account, and the last slot is You rather than Sign in. `web/src/nav.test.tsx` holds `SITE_TABS`, `DECKS_PAGES` and the icons to the app's table. The stylesheet kept its name (`site-frame-v1.css`): a page cached with the old header still draws under it.
- **Advanced.** `users.advanced` (NULL automatic, 1 on, 0 off; migration `0087_users_advanced.sql`) and `advanced` in `/api/me` (`auth::advanced`): the account's own choice from You, Settings, or, until it makes one, on for an admin, a power user and an account that already has a plan or note, a lab run, a Mythic link or a wish. `PATCH /api/me` takes `advanced` as well as `display_name` (either or both). It hides navigation only (the Workshop tab, the You page's Workshop row, the Playgroup page's Mythic Tools entry); every page behind it is still served to its owner, so it is not a permission and no server check reads it. Mythic Tools (`/group/mythic`, `/mythic/sent`) belongs to the Workshop tab, listed where the server's Mythic bridge is set up. The Collection tab's Wish list (`/collection/wishlist`) is the plan bundle's `shopping_wants` under `PlanLayout`, for every account.
- **Start here.** `web/src/pages/StartHere.tsx`: four steps on the signed-in Home, each done from the account's own data (a deck; a copy in the collection; a playgroup; a game the account sat in), shown only with current answers to all four and until all are done. "Hide this list" is kept on the device (`localStorage`, `yama.starthere.hidden.<userId>`), so there is no server state for it.

### The slim rail and workspace pages (7 December 2026)

Bryan, 7 December 2026, looking at the print builder: "we don't always need the nav for the app
shown in full glory. I think we need a way to make it smaller or something because it's taking up
too much space, especially on stuff like this. It's meant to be more full-page. Other apps, like a
left and a right side version of this."

- **Two rails.** The laptop rail (900 px and wider) is full (232 px: the wordmark, the tabs by
  name, you at the foot) or slim (72 px: the mark from `design/logo/yama-icon.svg`, the tabs'
  icons, the bug and your avatar). `.shell[data-rail]` sets `--rail-w`, which the shell's left
  padding and the card page's left edge already followed, so nothing else had to learn the width.
  The toggle is a `Button` beside the wordmark (under the mark when slim) named Collapse sidebar
  or Expand sidebar, with `aria-expanded`. Slim, each item keeps its words for a screen reader
  (visually hidden) and `data-tip` names it beside the rail on hover or keyboard focus
  (`components/RailTip.tsx`: one fixed label, because the rail scrolls in a short window and would
  clip anything drawn outside it; Escape, a click or a scroll puts it away). The avatar shows
  initials there, as the phone's top bar does: art would need its artist's credit, and there is
  no room for it.
- **The choice is the device's.** `web/src/rail.ts` keeps it in `localStorage` (`yama.rail`, read
  and written inside try/catch, so blocked storage only means it lasts until the page closes) and
  follows another tab's change. Until someone presses the toggle, a workspace page opens slim and
  every other page full; once they press it, their choice holds everywhere, workspaces included.
- **Workspace pages.** `isWorkspace` in `rail.ts` names them: for now a print project
  (`/print/<id>`, not `/print/new`, `/print/log`, `/print/calibrate`, `/print/custom` or a shared `/print/s/<token>`).
  `.shell[data-workspace]` lifts the column cap (`--content-w`) and narrows the gutter, so the
  page, the strip of the tab's pages and the footer all span the window.
- **The print builder's three columns.** The builder is a query container
  (`container: pp-builder / inline-size`, `web/src/print/print.css`) and goes to cards, sheet and
  layout at 1,060 px of its own width rather than at a window width, so the rail's width counts:
  about 1180 px wide with the rail slim, 1350 px with it full. A window breakpoint for the full
  rail would have been a fourth layout width (the conventions test allows 600, 900 and 1200), and
  three columns at 1200 px beside the full rail left the sheet 234 px wide. `container-type`
  doesn't make the builder the containing block of its fixed dialogs (checked in Chrome 158).
  The DOM order is the three columns' order (cards, sheet, layout), so Tab follows them there; in
  two columns Tab goes from the cards to the sheet and back to the layout under the cards, and on
  a phone (sheet first) from the cards up to the sheet, as it did before. The
  sticky sheet is sized to fit the window under its bar (`--pp-ratio`, the page's width over its
  height), and the layout column scrolls on its own when taller than the window.

### Pages in the rail (27 December 2026)

Bryan, 27 December 2026, with a picture of the rail: "On desktop I think we can start splitting
stuff out into more and more sidebar things, especially the printing and stuff like that. There
are just too many subparts of the site to not do that." The Workshop was one tab whose strip had
grown to ten entries, with custom cards and the print log not listed at all. This replaces the
single Workshop tab and the strip on a laptop of the 12 November frame; no address changed.

- **The full rail lists the open tab's pages** under the tab (`RailPages` in
  `components/TabSections.tsx`), from the same `sections` in `nav.tsx` as the strip. Only the open
  tab's: every tab's at once would be about 30 rows. They stay on a page the strip leaves out (a deck,
  a plan's deck), with none marked. The strip remains on phones, beside the slim rail, and on a
  laptop page whose tab the rail doesn't have (a print project opened with Advanced off).
- **Workshop is a heading over three tabs** (`WORKSHOP_TABS`): Plans, Print and Simulations. Print
  gained Custom cards and Print log. Mythic Tools moved under Playgroup, since it brings a
  playgroup's games over; it still needs Advanced and the server's bridge.
- **Phones keep the Workshop whole.** `WORKSHOP` in `nav.tsx` is the row on the You page and its one
  strip, built from the same tabs' sections. Where the two screens' strips differ both are
  drawn, and the stylesheet hides the other's with `display: none`, so a screen reader meets one.
- **Short windows.** The tabs scroll in a list of their own (`.nav-list`) between the wordmark and
  you, so neither ever covers a tab. The list fades at its end while there is more below (a rule
  where scroll-driven animations or motion are off), and opening a tab low in it scrolls its pages
  into view.

### Public store catalog cache (2026-11-11)

Explicit Shopify catalog refreshes walk the public product feed with per-host pacing and existing account stock-check limits. A complete, bounded crawl replaces one compressed public cache per allowlisted storefront in SQLite; partial crawls preserve the old cache. Future card checks reuse it with its original date, then read variant-specific quantity evidence. Private reports, carts, account choices and market references are not part of this shared cache. The sourcing page displays all filtered rows and only bulk-allocates recorded quantities across eligible printings; unknown quantities require an explicit request.

### Public by default and the navigation (2026-11-12)

Bryan, 11 November 2026: "This feels like it's just my personal tool and not that useful for the
average person… We're changing our stance to make this more of a public-by-default site. We want
logged-in users to be able to do more by default. A lot of these sites let you just type in decks."
On 12 November he approved the proposal written from that: "We already decided to make play
against computer public by the way. Collection, play groups, and stats are linked to a user so
they can't be. But everything else, I agree." This replaces "private unless shared" (Sharing,
2026-10-28) for decks only.

Status: shipped 12 November 2026 in pull requests #72 to #100, all live by 18:21 UTC except the
Start here list and one layout fix, which followed in the next release. How each part was built
is under [Navigation frame](#navigation-frame-2026-11-12),
[Check a deck without an account](#check-a-deck-without-an-account-2026-11-12),
[More for signed-in accounts](#more-for-signed-in-accounts-2026-11-12) and the 12 November
bullets of [Sharing and deck configurations](#sharing-and-deck-configurations-2026-10-28).
Where the build differs from this record: there are no per-commander pages, so the count of
public decks sits under each commander on the ranking; profiles stay `noindex`; a precon for
any seat needed no change (guest play had added it); and decks Yama makes from a collection box
or a plan's list start private whatever the account's setting.

**Who can do what.**

| | No account | Signed in |
|---|---|---|
| Life counter, shared table | yes | yes, with games saved to history and the playgroup |
| Card search, card pages, precons, commanders | yes | plus what you own and "start a deck from this" |
| Play against the computer | yes, after a Turnstile check (guest play) | yes |
| Check a deck: paste a list and get the full deck page | yes; the list stays in the browser | saved, versioned, shared |
| Browse public decks | yes | plus save a copy |
| Collection, playgroups, stats | no: they belong to an account | yes |

**What is public.**

- A new account's new decks are public: on its profile, in Browse, on the commander's and the
  precon's page, and indexable by search engines. The save step offers Public, Link only and
  Private and remembers the choice. `decks.visibility` and `users.new_deck_visibility` are
  unchanged as the model.
- An account that existed before this keeps its default and its decks. It is asked once ("Yama
  decks are now public by default. Make yours public?"); existing decks change only if it ticks
  that. Its decks were made public while the privacy page said shared pages are not indexed, so
  until it answers (`users.public_listed_at` is NULL) they keep the old meaning: on the profile
  only, `noindex`, not in Browse or the sitemap.
- Nothing is stored on the server for a visitor without an account. A guest's deck lives in the
  browser, as guest games do, and moves into the account on sign-in. Anonymous public saving was
  rejected: user-typed text on public pages with nobody accountable means spam and takedowns.
- Plans and notes stay private. Collection and wish list stay opt-in. Games, playgroups and
  stats stay with their members. Account details, email, Google name, prices paid, notes,
  containers and proxies are never public.
- Public text needs moderation, shipped before the default changes: a Report link on public
  pages, an admin takedown that sets a deck to private, and a filter on public names and
  descriptions. Likes, comments, follows and view counts are not built.

**More for every signed-in account.** Three open games against the computer instead of two, a
precon for any seat so a new account can play before importing a deck, Watch with a daily cap,
and one short "Try a change" simulation a day. The full simulation allowance and Ask Claude (it
costs API money) stay with power users. Connecting your own assistant over MCP stays open to all.

**Navigation.** One frame for the app and the public pages; the wordmark goes Home.

| Tab | Holds |
|---|---|
| Play | Life counter, Play online, Watch, game history |
| Decks | My decks, Browse, Precons, Commanders, Check a deck |
| Cards | Search, release calendar |
| Collection | Cards, Wish list, Sell, Trade with a friend |
| Playgroup | Stats, members, game log |
| You (avatar) | Public profile, Sharing settings, Settings, Connect an assistant, What's new, Help, Admin |
| Workshop (Advanced only) | Plans, Get the cards, Swap cards, Lab runs and Try a change, Datasets, Mythic Tools, buylist offers, script keys |

- Home is `/`. Signed out it says what Yama is and offers Check a deck, Start a game, Browse and
  Precons. Signed in it shows a game in progress first, then Start a game, recent decks, the
  playgroup's latest games and a Start here list until it is done. The life counter setup moves
  to `/play/table`; old addresses redirect.
- Advanced is a switch in Settings, on automatically for admins, power users and any account
  that already has a plan, a lab run or a Mythic link. Everyone else sees no Workshop unless they
  turn it on.
- Each deck has its own Share control; the account-wide switches are in You.
- Names: Playgroup, Life counter, and "the computer" in player-facing text.

**Privacy page and analytics.** The page said Yama "uses no analytics or tracking" while
Cloudflare Web Analytics collected visit and page-speed measurements through a beacon in the
browser. The page now says what Cloudflare does (carries traffic, checks for automated visitors,
counts visits and measures page speed without cookies). Yama itself
runs no analytics.

### Mana symbols (2026-11-12)

Bryan asked that mana costs and other symbols show as symbols across the site, not as `{2}{G}` text. One component, `web/src/components/ManaSymbols.tsx`, draws them: `ManaCost` for a cost, `SymbolText` for any text carrying `{…}` (rules text, prompts, choices, the game log). We still ship no symbol art: each symbol loads from Scryfall's symbol server (`svgs.scryfall.io/card-symbols/`) at runtime, as card images do, and the service worker keeps the ones seen for offline play. A symbol that fails to load, or a code Scryfall doesn't serve, falls back to its `{…}` text. Each image's alt text is the usual notation so copied text keeps `{G}`; screen readers hear its name ("green or blue"). Colour identity keeps its drawn dots (`Pips`), which are Yama's own and not text. The embedded Phase board bundle draws its own text fallbacks and is unchanged.

### Games left on an old engine (2026-11-12)

Bryan (12 Nov 2026): people will leave a game and come back to it after an engine upgrade,
so no game may be left in a state nobody can play or finish. At startup, each live game
saved on an engine version this server can't run (neither the current engine nor the
preserved v0.113 runtime, or no recorded version) is replayed on the current engine with
`Engine::resume_checked`. Every recorded action must apply, the replay must not end the game,
and the public log lines it writes must match the saved ones from the end (the saved log
keeps only the latest lines; one seat's lines and Yama's own are skipped). A game that checks
out takes the current engine version, gets a log line saying it moved, and runs. One that
doesn't is closed: stage `over`, status `abandoned`, no winner, a log line saying why, and
its old engine version left as it was. Both keep the original record in
`online_game_originals` ("unrecorded" when no version was saved). If the current engine
isn't available at startup the game waits; until then it is stranded (takes no place among
open games, and its host may delete it), as since PR #69. Games on the v0.113 runtime and
games that fail on their own current engine are unchanged. The log check is conservative: a
change only in how the engine words a line closes the game.

### CI runs only what a change needs (15 November 2026)

Bryan, 15 Nov 2026: "If we didn't change Rust in a particular release, can we make it so that
we don't run all the Rust tests… We should make it smarter so that we only run the correct set
of tests." CI ran the 7 to 20 minute Rust job for every PR not entirely under `web/` or
`packages/`, counted any `.css` or `.html` as Rust, and re-ran everything on main whenever a
merge's tree differed from its PR run's.

CI now has three test jobs (web, Rust, Python, the last split out of the Rust job since it needs
no build), and the gate (`scripts/ci/gate.py`) runs only those a change needs: the area that
owns each file plus every area whose code names the file, found by scanning the sources rather
than by a list, so a web stylesheet the server embeds still runs Rust and one it doesn't, doesn't.
Main's push CI compares with the last main commit whose push CI passed, so a red main stays red
until fixed. Anything the gate can't read runs everything. Details:
[docs/ci.md](docs/ci.md#only-what-changed). No process, service or trust boundary changed: the
gate still runs main's own copy, reading main's sources as data.

## Scan photos shared with the developer (15 November 2026)

Bryan, 15 Nov 2026: make "Save scan photos" on by default, then "Yeah that's fine. I want them
to send it to me." The scanner's misreads can only be tuned on real photos, and his own are too
few. So:

- The switch is on unless a device turned it off (a device that had turned it off keeps it off).
- The photos it saves are shared with Yama's developer. The switch, What's new and the privacy
  page say so plainly, and turning the switch off stops it.
- Only the card photo is shared (at most 640 px, cut from the frame around the card), with what
  the person said it was and what the scanner guessed. Full camera frames are never collected from
  other people; the scanner diagnostics that keep them are opt-in and readable by their owner only.
- A photo is shared only when the scanner that saved it showed the new text (it sends
  `shared: true`; migration 0092). Photos saved before, when the switch promised they would be
  shown to no one, stay private: no admin route or export returns them.
- This is a new trust boundary: an admin reads other accounts' shared scan photos through
  `/api/admin/scan-samples` (the admin area's Scan photos page) or `yama-server
  scan-samples-export` on the server. Nothing else about the account comes with them beyond its id
  and display name. They are still capped per account and deleted with it or on request.

## Scanner diagnostics (15 November 2026)

Bryan, 15 Nov 2026: printings were being read wrong on his Pixel 10 Pro, and the scanner consult's
first item was a replayable record of what the scanner saw: the kept 640 px scan photos put the
collector line at about 7 px, too small to replay a printing read. So, a new data flow:

- **Opt-in, per device, owner-only.** "Scanner diagnostics" in Scan settings is off by default.
  While it's on, the scanner sends a record (`POST /api/scan/diagnostics`) for each card it
  struggled with: the printing picked from the list, Wrong card, Wrong printing, a read that gave
  up, the close-up taking over, a title overruling the art. Nothing is sent for a card that went
  smoothly. Records are readable by their owner only (owner-bound routes, and the MCP tools
  `list_scan_diagnostics` and `get_scan_diagnostic`, which give the images as MCP image content or
  base64); no admin route or export reads them, and an admin's View as is refused them (`view_as.rs`,
  `HIDDEN`). A record goes out only under the account that started it and only while the switch is
  on; its card photo is the card alone, never the frame around it. This differs from shared scan photos on purpose:
  they hold more (the camera, every read).
- **What a record holds.** The card's bottom strip at the camera's full resolution, both collector
  corners, warped upright (`strip`, and `strip-last` from the last frame read); a 640 px photo
  (`card`); and JSON: every frame's reads per crop with its sharpness, glare, card height in
  pixels, zoom and the evidence after it; the art's top matches; the title reads; the candidate
  printings; the camera's settings and capabilities; how it ended. Never a full camera frame.
- **Images out of the main database.** They are files under the data directory,
  `scan-diagnostics/<owner>/<id>/<name>.jpg`, written before the metadata row
  (`scan_diagnostics`, migration 0096) is committed and removed if it isn't. Only names the record
  lists are served, and ids are the server's UUIDs, so no request reaches another path.
- **Bounded.** At most 200 records and 200 MB of images per account (the oldest go, files and
  all), 1.5 MB an image, 4 MB a record, 200 uploads an hour. Deleted one at a time or all on
  request ("Delete them" in Scan settings, `DELETE /api/scan/diagnostics`) and with the account
  (the row in `admin/delete.rs`, then the account's folder after the commit).
- **Replay.** `web/src/scanner/eval/real.test.ts` replays exported records (and kept photos with
  their art scores) through today's evidence, hold budgets, collector-line crops and title/art
  fusion, and reports right, wrong and filed, unsettled, and frames to settle.

Since 20 November 2026 a record also keeps the set symbol's area, and a timing record is sent
for every card settled, not only the struggles: see
[Scanner timings and full-resolution crops](#scanner-timings-and-full-resolution-crops-20-november-2026).

## Scanner timings and full-resolution crops (20 November 2026)

Bryan, 20 Nov 2026: "We can get more. I think we should… get all of these merged and move it
along." Two things blocked measuring and training the scanner's next models
(docs/plans/scanner-models.md): the diagnostics kept only scans that struggled, so nothing
measured how fast ordinary scans settle (the lead rule and Yama's art model couldn't be measured
live); and the kept scan photos are 640 px, so the set symbol a printing model needs is about
20 px. So, two data flows:

- **A timing record for every card settled, under Scanner diagnostics.** While the switch is on,
  each card the scanner names sends one small record with no images (`POST
  /api/scan/diagnostics/timings`, `scan_timings`, migration 0102): the time from the card
  appearing to it being named and the frames read, the rule that named it, the art's top score
  and lead, how the printing was settled and how long that took, the camera's resolution, the
  art model and each scanner slot's choice (`models`). Same privacy as the struggle records: owner-only routes and the MCP tool
  `get_scan_timings` (a summary: medians, the share settled by each rule, by art model), refused
  to View as (they're under `/api/scan/diagnostics`), sent only under the account that started
  them while the switch is on, deleted by "Delete them" and with the account. Their own cap
  (2,000 records and 2 MB per account, 2,000 uploads an hour), so they never push the struggle
  records out. The scanner notes when a card appeared only while the switch is on: nothing extra
  per frame otherwise.
- **Full-resolution crops with each scan photo.** When a scan photo is kept, the scanner also cuts
  the set symbol's area (card y 0.50 to 0.63, x 0.70 to 1, at most 800 px wide) and the collector
  strip from the frame the card was found in, warped upright from its corners at the card's own
  resolution there: only the card, once per photo kept. They follow their photo exactly: the same
  switch, the same sharing with Yama's developer (`/api/admin/scan-samples/{id}/crops/{name}`, the
  Scan photos page, and `yama-server scan-samples-export`, which writes them with their sizes in
  the manifest), deleted with it by the caps, "Delete them" and account deletion. They're files
  beside the database (`scan-samples/<owner>/<id>/<name>.jpg`), written before the row and removed
  if it isn't committed, the work done in a task of its own so a client gone mid-request can't
  stop it halfway; a folder left with no row (a server stopped in between) goes at the account's
  next "Delete them". The caps count them: 2,000 photos, 100 MB of photos in the database as
  before, and 400 MB of photos and crops together, as a crop pair is estimated at two to four times
  a photo (docs/scanner.md, "Full-resolution crops with each scan photo"). The switch and the
  privacy page say so. Struggle records keep the same symbol crop as `symbol`, beside `strip`.
- **"Delete them" wins over uploads on their way.** The scanner sends photos and records in the
  background, so one could arrive after the deletion returned. "Delete them" now records its
  moment per account and kind (`scan_clears`, deleted with the account), and an upload that began
  at or before it is refused in the transaction that would have saved it (after its insert, which
  holds SQLite's write lock), its files removed (`server/src/scan_clears.rs`).

## Swappable spares in the deck box (15 November 2026)

Bryan, 15 November 2026: a deck's cards live in three places: the deck itself (its 100), swappable
spares kept in the deck box on top of the 100 (bracket-bag cards and ready swaps, such as Talisman
of Creativity in the Riders of Rohan box, which comes in for Thought Vessel at Bracket 4), and the
deck's spares section in a bulk container ("<deck> spares"). Yama had no model for the second; the
plan's swap-in made loose boxes called "<deck> swap bag".

- **A linked container, not a flag on copies.** `decks.spares_container_id` names one box, binder or
  list of the owner's that holds the main deck's swappable spares (a configuration shares its main
  deck's, as it shares the physical box). The 100 stay in `decks.container_id`. Keeping them apart
  means nothing that reads the deck's list or its box (size, legality, analysis, prices, the lab,
  "Add to my collection", Mythic Tools sync) has to learn to skip them, and moving a copy in or out
  is the collection's ordinary move, offline ops included. A flag on `collection_items` would have
  needed a new copy identity and a change to every reader of a deck box.
- **What each swaps for** comes from the plan's bracket bags (read live, never copied) and the
  owner's own note per card (`deck_spare_swaps`), for swaps a plan doesn't hold.
- **Never taken by another deck:** "Add to my collection" and Swap in the prints treat a spares
  container like a deck box and never move copies out of it. `list_collection_cards` with
  `outside_decks` leaves them out too. Swap in the prints puts its bracket-bag cards in the deck's
  spares, and makes the "<deck> swap bag" box those spares when it has to make one.
- **Migration 0097** links each existing "<deck> swap bag" box to its deck when exactly one live main
  deck of that owner has the name. It writes only the link: no copy moves and no container changes,
  so `UPDATE decks SET spares_container_id = NULL` undoes it. On 15 November that is Riders of
  Rohan (7 copies) and World Shaper (3).
- **Where it shows:** the deck page's Swappable spares section (set up, link another box, stop, and
  say what a card swaps for); the collection names those copies "<deck>'s box (swappable)"; the MCP's
  `move_cards` takes `to_deck_spares`/`from_deck_spares` (with `swaps_for` and `bracket`),
  `list_collection_cards` gives `spares_of_deck`, and `get_deck` lists the spares.

## Plans don't wait for approval (20 November 2026)

Bryan, 20 Nov 2026: "I don't think myself or anybody likes the approve options for the plans. It's
confusing and nobody really likes it and the UI is terrible. There's no auto-approve all. Can we
just get rid of it? Can the MCP just update the plans itself instead of having to have a useless
UI do it?" That day 13 of his 20 plans sat waiting for an OK, some for two weeks. This supersedes
the approval step of [Plans: one plan per deck](#plans-one-plan-per-deck-2026-11-06).

- **Changes go in when they arrive.** `plan::versions::settle` takes every unsettled version into
  its plan in the transaction of the write that brought it: a plan file import, tracking a note's
  build (the page's Use a deck from it, or `track_build`), saving a note a plan follows, and plan
  ops (a restore, or an answer cleared). It writes what a press of Approve did: a `want` per change
  in `plan_reviews`, a `plan_versions` row, and for a plan file's deck the answers and an
  `approve` plan op (`auto: true`) in the export side's inbox, so commander-decks' `pull.py`
  promotes them as before. Every reader (the shopping list, prints, spares, the want list, the
  trip, installed state) reads the same answers unchanged. The server settles every account once
  as it starts (`settle_all`), which took in the plans that were waiting.
- **Clashing cuts are left out, not blocked.** The checks that held back Approve (no card named to
  cut, a cut the plan in force already makes, two changes cutting one card; basics and the copies
  of one note swap exempt), and an optional extra that cuts nothing, now leave the change out: it's answered `unsure` with "Yama left this
  out: …" in its note (a note you wrote is kept), the version lists it with the reason, and
  `track_build` names it. The first change in plan order keeps a shared cut, so nothing is bought
  twice for one slot. `unsure` rather than `no`, so the export side isn't told Bryan rejected it.
- **Left out means out of the deck's lists too.** A note plan's now and after lists (what Swap in
  the prints puts in the deck, and Copy the finished deck) undo every proposal answered no or
  unsure (`versions::kept_out`), and are derived again after settling when that set moved, and
  after any planner answer or restore on that plan (`notes::restate_deck`). A plan file's lists
  already hold only its planned swaps.
- **Your answers stand.** A proposal answered no or unsure stays out, even when a plan file or a
  saved note edits it later: nobody looks before it goes in now, so it never goes in over a
  person's word (settle writes the same answer again for the new wording). Only Yama's own
  left-outs are looked at again when their change is edited. To put one in, answer want on it
  (`answer_review`, staged as before) or change it. Open questions no longer block anything;
  they're shown for the assistant to settle.
- **Answers count as fresh.** Settle stamps its answers now, or at the change's last edit, never
  later, so a change it took in is never new again on the next write and a settled answer never
  outranks the next one a person gives (a device clock may run a few minutes fast). It writes over
  the answer on the live key; a change whose newest answer is a future-dated one under an alias
  waits for a later write. Its op ids (`!settle-…`) sort first, so a person's answer in the same
  second wins.
- **Newest wins.** Settling a deck's version replaces any other live plan for the same deck name,
  as approving did, newest proposals first; tracking a build does too, even when it brought
  nothing new. A plan another one replaced isn't current, so tracking its build again brings it
  back.
- **The MCP updates plans itself.** `track_build` applies directly (a `Write` tool, like
  `save_research`) and answers with what went in and what was left out; stopping is direct too.
  On a connection the person limited to staging (`mcp:stage`, and Ask Claude) it still stages,
  because that consent says nothing staged is applied (`registry::ALSO_STAGED` keeps its applier).
  `approve_plan` is gone. A `track_build` staged before still applies; a staged `approve_plan` is
  refused with a reason to discard it. `answer_review`, `propose_swap`, the marks and Swap in the
  prints stay staged: they record the person's own word or change a deck and the collection.
  Saving a note (`save_research`, allowed at the staging level) still moves the plans that follow
  it, and their new changes now go in.
- **The pages.** The plan page shows the plan in force, what's left to do, and a Left out list with
  each reason; Approve, Skip, Keep version N, Undo, the Plans page's Waiting for your OK section,
  the Workshop's count badge and the deck page's Up next are gone. A page from before that sends
  approve, keep or undo is refused ("Plans don't wait for approval any more"). Archive and Bring
  it back stay. The Sharing setting that showed friends "pending upgrades" is gone with them: no
  plan is pending (the server field is left, unread by the page).

## The scanner's camera moves into native code in the Android app (21 November 2026)

Bryan, 21 Nov 2026, after trying CardVision's Android beta: "Maybe we need to make a better app here,
like a native app for that portion of the app instead of the web view… The rest of it might be able to
be a web app… Let's make a list here and just try to match it."

Decided: in the Android app the scanner's camera loop (the camera, its preview, and in later stages
the card finder, the outline and the art read) moves into a native Capacitor plugin. Everything after
the card is named stays in the web app: the search, the printing rules, the sheet, and the collection,
deck check and box check behind it. Browsers keep the web scanner. Nothing of CardVision's is used
(code, models or index); its behaviour is the yardstick. The list, the stages and the open decisions
are in [docs/plans/scanner-match-cardvision.md](docs/plans/scanner-match-cardvision.md).

The Pixel comparison on 21 Nov supported making CameraX the Android default where the plugin is
available. Keep a device's saved camera choice and fall back to the WebView camera if CameraX fails
to open. The comparison and its limits are in [docs/scanner.md](docs/scanner.md#the-camera-source-and-the-apps-own-camera-2026-11-21).

## The card finder runs in the Android app (22 November 2026)

Bryan, 22 Nov 2026, after the native camera ("it is night and day"): "let's go ahead and do all of
this", approving the plan's stages 3 and 4 and its proposal on app size: ONNX Runtime for Android
ships in the APK for arm64-v8a and x86_64 only, and 32-bit ARM phones keep the web scanner.

Decided, stage 3: with the app's own camera open, the card finder runs in native code on every frame
the camera analyses (ONNX Runtime for Android on the CPU, the window logic of `recognizer.ts` ported
to Java and checked against it), and the outline is drawn natively from the latest corners. The page
is handed each frame with the corners found on it and matches the art there (`matchAt`), reading it
upside down only when upright is doubtful. The model is the one the Card finder slot names, handed
over from the page's cache once and kept in the app's private files; the art worker keeps it loaded
too, so any failure to load or run in the app gives the finding back to the web view for the session,
and the timing records say which ran (`<option>-native`). It is on by default where it can run, and a
per-device switch in Scan settings, Models. The native libraries are stored compressed in the APK
(about 30 MB of download for ONNX Runtime's two). The parity checks, the numbers and what still needs
a phone are in [docs/scanner.md](docs/scanner.md#the-card-finder-in-the-app-2026-11-22).

Decided, stage 4 (the same day): the art is read in the app too, on the CPU, with the Art match
slot's own file on exactly the crop the web worker would read (recognizer.ts's `cardWindow`, from
the frame the finder looked at), so its answers are the worker's; the worker keeps the cascade's
decision and the search, and asks the page for each embedding. A cut at more of the full frame's
pixels, and the GPU through LiteRT, wait on measurements. On by default where the finder runs in
the app, a per-device switch, and named in the records (`<option>-native`, `art_ms`).

## The scanner's faster models as the defaults, and the live finder's speed (22 November 2026)

Bryan, 22 Nov 2026, after scanning with app 0.2.104 on his Pixel: "it's a little bit slower than I want it
to be. I'm not sure what we can do to speed it up even more. It's massively better and is resolving
pretty much every card."

Decided: Yama's card finder (`yama-corners-20261120`) and Yama's art model with two cuts first
(`yama-art-20261118-cascade`) are the scanner's default models.

- The bundle's card finder and the whole art model stay options per device. A choice a device has saved stands.
- An option that needs something an app may lack (the cascade's `cuts`) may now be a default only
  if something every app runs stands in for it (`STANDS_IN`). Older web builds, `files.embed`, and
  records from phones that don't say which model they ran all get the whole model.
- The cascade's first stage asks for 0.70 rather than 0.68 before it answers alone.
- The evidence: the Pixel's speed test (finder 41 → 15 ms, art read 51 → 28 ms), one tester's 124 real
  photos (within a photo of the old pair), and 1,840 simulated frames (more found and locked right, as
  many wrong on known cards, and 11 locks on cards the gallery doesn't know against 8, within noise). At
  0.68, 3 first stages between 0.68 and 0.70 named the wrong card; none did at 0.70 or above. The details
  are in [docs/scanner.md](docs/scanner.md#the-faster-models-as-the-defaults-2026-11-22).
- Withdrawing both ids puts everyone back on the old pair.

Fixed the same day: the Android app's card finder ran one Java priority below normal, which Android makes
a niceness of 10, so it ran three to five times slower while scanning than in the speed test. It now runs
at normal priority, and the camera's quarter-turned 4K frame is scaled for it in tiles, to the same bytes
([docs/scanner.md](docs/scanner.md#the-finders-speed-on-the-live-camera-2026-11-22)). The page still
takes each found frame's pixels, since the card back, the gate, the look, the border and scan photos read
them; taking only the corners is the plan's next step (docs/plans/scanner-match-cardvision.md, stage 6).

## A scanner's row before its printing, and a tie by price (22 November 2026)

Bryan, 22 Nov 2026, approving stage 5 of [the CardVision plan](docs/plans/scanner-match-cardvision.md):
"let's go ahead and do all of this".

Decided: the scanner's rule about printings holds, worded as what it always meant: a scan never files a
printing that no rule the person can see settled, and every settle can be undone. Two things build on it.
With "Card first, printing after" (an option, off by default) the collection scanner hands a card to the
page as a provisional row the moment it's named; the row is in the session and the strip, but nothing of
it reaches the collection until its printing settles by those rules or a pick, and taking it back out
before then saves nothing. "Tie by price" (an option, off by default) is a new rule of that kind: printings
the scanner couldn't tell apart, every one priced within 15% of the others in the finish it would be filed
in, settle as the dearest, marked "by price" wherever the card shows; a missing price is never close to
another. The border colour read from the card's edge only rules printings out, and only when it plainly
differs from the table. Details and measurements are in
[docs/scanner.md](docs/scanner.md#card-first-printing-after-border-tie-and-feedback-by-price-2026-11-22).

## Where a plan came from (21 November 2026)

Bryan, 21 Nov 2026, after asking why three changes from an October request were in his Riders of
Rohan plan, and finding that nobody could say without digging through old conversations: "in the
future, maybe record where these plans came from. Maybe update the MCP to make sure it knows so it
can have the history of that and the ability to find it in the future easily and quickly, right?
We've kind of got too messy in a lot of these."

- **A plan has a history.** `plan_history` (migration 0105) holds what an assistant recorded about
  a plan: what happened, the person's request in their own words, the day it happened, where the
  conversation is (a thread's link or title, a session id) and where the work is (a commit, a file,
  a note), and optionally the proposal group and the changes (by card) it's about. Group and card
  names are checked against the plan and stored as the plan spells them. An entry is private to
  its owner, cascades with its plan and goes with the account.
- **Yama's own record isn't copied.** `plan::history` reads the rest from where it already lives:
  the plan's first import or note, each version (`plan_versions`, whose source now also keeps the
  plan file's commit and date) with what it took in and what it left out and why, every answer that
  came through Yama as it arrived (`plan_inputs`, renamed keys followed, with who gave it: the
  person in Yama, an assistant, or Yama taking a version in) and the plan file's own answer when
  it's the one that stands, archiving, and the deck's other plans (one replaced by another). One
  timeline puts the two together.
- **The MCP.** `get_plan_history` answers where a plan came from (the request behind it, its
  groups with what's recorded about each, and the timeline), or with `card`, one change's whole
  story. `record_plan_history` saves an entry directly, as notes are saved (`Write`, offered to
  every connection that may stage), with `replaces` to correct one and `op_id` so a retry records
  it once. `track_build` takes `asked` and `conversation` and records them with the build.
  `get_plan` says how many entries there are and points to the history. The server instructions
  ask assistants to record the request whenever they make or change a plan's proposals.
- **Who records it.** The agent that makes the proposals, at the time: a commander-decks agent for
  a group in the plan file (that repository's AGENTS.md), any assistant tracking a note's build.
  The plan file's format is unchanged: the history is about the conversation, not the plan's
  content, and recording it through the MCP doesn't need a publish.
- **Not yet on the pages.** The plan page doesn't show the history; it's MCP only until it has a
  design (docs/ui-mcp-parity.md).
- **What isn't dated.** Archive and Bring it back pressed on a page are plan ops, so each press is in
  the timeline; they name the plan by its key, so a plan counts only presses since it was made, and
  a note plan an import moved to another key loses the ones from before the move. A plan file's
  answers are written over by the next import, with no trail, so only the one that stands shows.
  An entry about changes keeps their keys as well as their cards, so it stays theirs when a plan
  file renames a card. A plan archived by its status alone (a note's build stopped being tracked, or a
  plan file or note that dropped it or marked it archived) records no time of its own: the timeline
  dates it by the plan's last change, and an earlier such archive that was undone leaves no trace.

## Bug bash (21 November 2026)

Bryan (21 Nov 2026): "It's bug bash time. There's a lot of small rough edges in this app that need
to be fixed, a lot of small things that need to be designed better. We need to think through human
workflows and if people will be happy with the way things work." Five auditors walked the app on a
phone and a laptop (game night, a new person's first hour, decks, cards and collection, online
play) and about a hundred findings were fixed in one change; docs/features.md has them under each
area ("since 21 Nov 2026"). The decisions in it that change how something works:

- **Undo after sync.** The life counter's Undo used to stop at whatever the server already had.
  An event the server has is still never rewritten: Undo now records its opposite as a new event
  (`inverseOf` in web/src/table/store.ts), so the op log stays append-only and idempotent. The
  game remembers each take-back and the event it cancelled as a pair (`cancelled`, kept on the
  device with the game), and Undo walks back past pairs and past events that changed nothing, so
  an Undo is never itself undone. Events with no opposite (a passed turn, who goes first, a
  changed player or commander) stop Undo, and the menu says why. An "un-pass" event would need
  `packages/core` and the server. Pairs aren't sent to the server, so a game carried on from
  another device doesn't know that device's take-backs.
- **A playgroup's game is shared without the QR sheet.** Choosing a playgroup still shares the
  game with its members from the start; the QR code opens at start only for "Separate devices".
- **Typical game length is a median** (`stats::typical_minutes`), under the JSON name
  `average_minutes` the page and the MCP already read.
- **A guest can't take a name already in the playgroup**, a guest's or a member's, ignoring case
  (409 from `add_guest`).
- **List reading.** A blank line after the Commander heading's cards ends that section unless a
  heading that names the main deck (Deck, Main, Mainboard, Maindeck) comes further down, and a
  count may follow the name ("Forest x12") when it comes straight after it, before any set code
  or marker, in `parse_list`, the import's `parse_text` and `packages/core/src/decklist.ts` alike. A rule marker still sets no floor under "plays like"
  (the 11 Nov decision stands); `/check` words the rule instead.
- **The bracket filter** on Decks and Browse matches the declared bracket, or the suggested one
  when none is declared (it used to match declared only, and found nothing for most accounts).
- **Printing for an add by name.** `collection_printing` ranks a printing released after today
  behind every one that is out; the card page does the same and prefers a priced printing.
- **Public header.** The server-drawn pages' header ends with "Open Yama" to `/`, not "You": a
  cached page can't know who is reading it.
- **Install offer** on Home only, as a secondary button.
- **Sell list store check** shows only to accounts that have that store among theirs.
- **Android Back** closes the top open sheet before it goes back a page (`escapeTopLayer`). In a
  browser, Back with a sheet open still leaves the page: answering it in the shared Dialog isn't
  safe with the router's unsaved-changes blockers, and needs sheet state in the address.

Left for Bryan to decide (not built): editing a table game's result, a guest taking over their
history when they make an account, one front door for `/` and `/signin`, the order and retirement
of Start here, one bracket number per deck, the Precons page as a picker, "Save a copy" defaulting
to Private, a wish-list-only sharing choice, "from $X" prices in card search, and several online
play choices (attack button, callouts, joining on a precon).

## Scan tab, test scan and moving a scan session (22 November 2026)

Bryan, 22 Nov 2026: "the card explorer is not that interesting, lets replace that with a scanner
button ... an easy way to add all the things recently scanned to a different box that was
selected and maybe even clear the current scan list ... a test scan mode for me so I can back to
back scan cards without having to save them ... make sure all of these options work for all
versions of the scanner."

- **The phone's bottom bar** is Play, Decks, Scan, Collection, Playgroup (`PHONE_TABS` in
  `web/src/nav.tsx`). Scan is `/scan` (`ScanPage` in `pages/Collection.tsx`): the collection's
  scanner opens at once, and closing it leaves a page with Scan again and where the other scans
  are. The laptop rail and the public pages' header keep Cards (`MAIN_TABS`, the server's
  `SITE_TABS` unchanged): search on a phone is the top bar's magnifier, and a visitor on a public
  page has no collection to scan into. The app's frame draws one list (`FRAME_TABS`) and the
  stylesheet hides `nav-scan` on a laptop and `nav-cards` on a phone.
- **Test scan** lives in the scanner, not its hosts: `ScannerView` runs every host's props through
  `useTestScan` (`web/src/scanner/testScan.tsx`). Off, they pass unchanged; on, Add, Undo, Wrong
  printing and the strip go to a list on the screen, Keep adding is on, and the host's own
  `onAccept`, `onUndo` and `onCorrect` are never called, so no host can save a test card. It is not
  remembered: each scanner opens with it off, so a forgotten switch never drops a real session.
  Switching it starts the camera screen afresh (a `key` on `ScannerScreen`), so a card found or
  still being read under one mode is never filed under the other. No scan photo is kept for a
  test card (it was never confirmed, so it would be a wrong label); Scanner diagnostics, when on,
  still time test cards and mark them `test_scan`.
- **Clear the list** is the host's `onClear`: the collection's list keeps only entries whose write
  isn't confirmed (`afterClear`); the deck scan, deck check and box scan ask, then start over.
- **Moving a session to another box** is a fix like any other (`boxFix`): a `container` on `Fix`
  takes this session's copies out of their row and adds them to the new box's, so copies owned
  before the session never move, and entries still saving are left where they are.

## A training corpus from every card the scanner names (22 November 2026)

Bryan, 22 Nov 2026: "Can we turn on the saving [by default] so we can have a better corpus of
training photos? let's go ahead and do all of this." Save scan photos was already on by default, but
kept a photo only when a card was filed, corrected or marked wrong; in his last session 41 of 42
cards ended with Skip or Scan next and nothing was kept. Decided:

- **Every card the scanner names keeps one photo** while the switch is on, in every scanner: a card
  let go without filing is kept as `unconfirmed`, with the scanner's guess, its scores and the rule
  that named it; filed, corrected and wrong as before. One photo per card placed in view, never per
  frame: a later answer about the same card relabels it (`PATCH /api/scan/samples/{id}`, owner-bound)
  instead of keeping a second. Same sharing as before: the switch, the privacy page and What's new
  say every card the scanner names is kept and shared with Yama's developer; a device that turned it
  off stays off; photos saved before 15 November 2026 are never shown to an admin.
- **A third crop, the whole card** (at most 1,100 px tall, never enlarged), cut like the others from
  the full camera frame (on the app's own camera through its region request), for a whole-card art
  model and the printing look. The cutting moves into a worker of its own (`photo.worker.ts`), so the
  camera's frames never wait on it.
- **Photos are files now**, beside their crops (`scan-samples/<owner>/<id>/photo.jpg`); those kept
  before stay in the database. The per-account caps rise to the newest 20,000 photos and 8 GB of
  photos and crops for an invited account (2,000 and 800 MB for one without an invite), and nothing
  new is kept while the data disk has under 50 GB free, so open sign-up can't fill the server. The
  upload limit is one a second (600 in ten minutes) to fit box scans.
- **Measured and exported**: counts by kind, camera, rule and crop, with bytes, for the owner (Scan
  settings, `get_scan_photos`) and for the admin (the Scan photos page); `scan-samples-export` gives
  the new crop, kind and scores, with `--since` matching relabels too; `scanner-lab/corpus_pull.sh`
  pulls it over ssh into a lab folder outside the repository.

No new process, service or trust boundary: the admin's read of shared photos is the one decided on
15 November 2026, and the worker is the page's own. Details: [docs/scanner.md](docs/scanner.md),
"Scan photos of every card named: a training corpus".

## The card finder trained on piles (24 November 2026)

Bryan, 24 Nov 2026: "The next thing we need to fix is the ability to identify cards and stacks of cards as
you're tossing them on top of each other, as well as identify their borders better."

Decided: Yama's card finder fine-tuned on cards tossed onto piles, and on cards with strong lines inside
their frames (Sagas, Classes, Cases, split, adventure and flip cards), `yama-corners-20261124`, is the card
finder slot's default. The 20 Nov finder stays an option and stands in for it (`STANDS_IN`) while a server
downloads it or if it's withdrawn, rather than ManaVault's.

- Why: the 20 Nov finder votes each corner over the window's cells, and on a pile the corners of the cards
  beneath vote too, so its outline spanned cards (within 10% of the top card on 10% of simulated frames on
  piles of three or more). The new one: 97%, with the right card locked on 93% against 50%.
- The same graph, input and outputs as the 20 Nov finder, so nothing else changes: the web view and the
  app's own finder run the file they're given, at the same speed, and no APK update is needed. What the
  scanner decides from an outline (the shape check, holds, the lead rule) is unchanged.
- The evidence and what wasn't kept (snapping the outline to image edges made it worse) are in
  [docs/scanner.md](docs/scanner.md#cards-on-a-pile-and-their-borders-2026-11-24-later). Not yet checked on
  a phone with real piles.

## The collector line from sharp frames, full resolution only where it's read (25 November 2026)

Bryan, 25 Nov 2026: "we still struggle to quickly find a high-quality version of the card number... I'm
guessing it's a focusing issue", and "could we speed things up by starting at a lower resolution and only
upping the resolution as we need to for things like the card number... make this more dynamic and as fast
as possible".

Decided: the scanner points the camera's focus nowhere and leaves it to the camera's continuous autofocus;
a camera's collector strip under a sharpness bar that depends on the card's size in pixels (150 for a
phone's 4K frame) isn't read, the first read included (a photo always is); a frame's crops start with the
wide cut and stop once the evidence says they settle the printing on its number and set code (a frame
they don't settle is read whole, the bottom right included, as before); and only the card's bottom 60% is
cut from the full frame for the line. The camera's stream stays 4K.

- Why: in his Scanner diagnostics of 22 to 25 Nov, no strip under 150 read the number (0 of 30), each
  still costing a frame's crops (about 0.7 s); frames after the scanner's focus point (a focus scan, then
  the lens held 5 s) were soft on 20 of 22 where the card had moved and 25 of 72 where it hadn't, against
  1 of 33 once autofocus was its own again; the wide cut held the number on 103 of 142 frames, the bottom
  right on 1.
- Lower resolution: naming a card already runs on the camera's 640 px frame (median 0.53 s); only the
  collector line, the title and the close-ups touch the full frame, and now only the part they read. A
  lower stream would halve the line's pixels, and changing it while a card is held restarts focus. A
  1080p stream with a full-resolution still of the corner when the line is needed is the next step if his
  records still show the line slow; it needs an APK and a phone.
- Web only: no APK, server or model change. Evidence and tables in
  [docs/scanner.md](docs/scanner.md#the-number-sharp-and-sooner-2026-11-25). Not yet checked on a phone.

## Autofocus on the collector line, continuous and unlocked (27 November 2026)

Bryan, 27 Nov 2026: "It really struggles to find that text in the bottom left corner and read it and it
always looks a little fuzzy. I'm not sure if it's properly focusing on that text. I don't know if you can
easily make the autofocus focus just on that text".

Decided: in collection scans the Android app's camera moves its autofocus region (Camera2
`CONTROL_AF_REGIONS`) onto the card's collector corner as the app's card finder sees the card, or as the
hold finds the card while its sheet is open and the finder rests, mapped to the sensor in native code
(`LineFocus.java`), and leaves autofocus in its continuous mode: no focus scan, no lens held. Only with the
lens on Automatic and focus not held by hand; a region nobody keeps up for 6 s lapses; a per-device switch
in Scan settings turns it off. Each frame reply now carries
what the camera said of that frame (autofocus state, focus distance, exposure time, whether the region was
on the line) in its header's four spare bytes, and Scanner diagnostics keep it with each collector-line read.

- Why: the camera's autofocus judged the middle of the picture, the art, and at scanning distance a
  phone's main lens keeps only millimetres sharp [inferred], so a slightly tilted card's line could be
  soft while its art was sharp. The earlier way of pointing focus (CameraX's `FocusMeteringAction`, 15 to
  25 Nov) locked the lens for 5 s and went soft whenever the card moved (25 November 2026, above): a
  region with continuous autofocus follows the card instead.
- Not for a lens chosen by itself: which camera's coordinates a phone reads a region in for CameraX's
  physical camera isn't documented [inferred]. The header's bytes are zero from an older APK, and an older
  APK ignores the request, so pages and APKs of either age work together.
- APK and web; no server or model change. Evidence, records to check and what wasn't checked in
  [docs/scanner.md](docs/scanner.md#focus-on-the-collector-line-2026-11-27). Not yet checked on a phone.

### 2026-11-27: Staged playgroup splits

`split_playgroup` creates a subset group and moves explicit finished in-person games in one transaction. Only the source owner and game recorder can apply it; all seats must be exactly the selected existing account members. The proposal captures membership and game identity and rechecks them under the write lock. Seat member IDs are remapped, results/events preserved, and the existing history correction audit and player revision fences prevent stale sync and stale player undos. This audit kind is not undoable through the player correction CLI. Applying retries uses the staged change operation ID.

### Recorded history corrections in the app (2026-11-28)

Finished in-person games have an online correction path shared by bulk group assignment and individual player editing: `GET/POST /api/games/history/manage`. Only the recorder can preview or change these records; a destination group must include that account. Group members can read the group's full paginated history through the existing history query. The group page passes its selected group into that query rather than linking to personal history.

Preview reads each batch under one SQLite read transaction. Save holds `BEGIN IMMEDIATE`, rechecks ownership, destination membership, and fingerprints of the reviewed identities, membership names and correction revisions, and commits identity remaps, group assignment, audit records and revision fences together. Account identities are matched by ID, never guessed from names. Explicit player changes may select a current group member or a typed guest; reassignment drops a deck-version link when the resulting player does not own it or, for a guest, it was not lent by the recorder. Results and gameplay events are immutable through this path.

A client-generated operation ID and exact stored request make committed retries idempotent. Audit subjects include old and new accounts, using the existing account/game deletion lifecycle. Revision targets continue fencing legacy phone snapshots and older correction undo; the fresh online correction path remains usable after earlier corrections. The client freezes the reviewed snapshot and retains the submitted operation across network failures until explicit reload.

### Staged existing-group game assignment (28 November 2026)

MCP `assign_games_to_playgroup` snapshots up to 50 explicitly selected recorded games
and resolves optional seat corrections solely against an existing destination group's members
in one read transaction. Its root `subjects` records every retained old and selected new account
identity; account deletion purges proposals in every state before anonymization. Apply uses the
same atomic history correction service as the online editor: source fingerprints and selected
member identity/name are rechecked under `BEGIN IMMEDIATE`, private deck links are checked,
and an exact committed operation is recovered before charging another save. Results/events stay
immutable and correction revisions fence old offline saves and undo. Player/group text is
untrusted in assistant responses. No account search or new-group creation is involved.

### 2026-11-28: Games first in playgroups

The playgroup page separates Games and Stats through its `view` URL parameter, defaulting to Games. Games embeds the existing paginated history query scoped to the selected group, with commander art and collapsed search/management. Game details return to that group view. Membership and export controls, and secondary stats, are expandable. Read permissions and history writes retain their existing boundaries.

### Proxies are scanned by their art (28 November 2026)

Bryan, 28 Nov 2026: proxies "aren't going to have the printing number on them all the time... Some
of them will have the wrong thing. Some will say 'not for sale.' ... We just need to have something
that handles the correct art matching so it looks correct." With the scanner's finish at Proxy, the
collector line and border are never read or weighed (the finish is read again at each step, so a
switch while the printings load counts), and among the printings sharing the card's art the one the
printing look finds closest is settled (`how: "art"`), with no lead needed; with no look, the first in
the list. Switching to Proxy mid-card sets aside a printing the line, border, look or price settled
and settles it by art; switching back unsettles an art-only printing. Timing records accept `art`.
Web and one server constant; no schema change. The rest of [the plan](docs/plans/proxy-scanning.md)
(a photo for a proxy no printing looks like, hints in mixed piles) waits on Bryan's four decisions
there. Details: [docs/scanner.md](docs/scanner.md#proxies-the-art-decides-2026-11-28).

### MPC proxies known by their art, and proxy cues on the collector line (10 December 2026)

A proxy printed from MPC Autofill is usually a card rebuilt with another artist's art or an
extended frame, so the bundle's gallery may not know it. The server now embeds the art box of each
MPC Autofill image an account's print projects use (tier 1) and of MPC Autofill's card backs
(tier 2) with the bundle's own embedding graph, in process (tract, as `scan_art.rs`), and keeps only
the vector, the image's Google Drive id and frame (`mpc_embeddings`, keyed by the id and the
bundle's model, so a new bundle embeds again); a catalog card back's row also keeps MPC Autofill's
name, maker and tags for it. A project's own words for an image (its card name, maker and tags) are
never kept on that shared, ownerless row: the supplement reads them from the asking account's own
projects. Deleting an account drops every non-catalog row no remaining project names; a catalog
sync that lists an image a project queued in another frame takes the catalog's frame and makes its
vector again. No image is stored: each is fetched from
`img.mpcautofill.com` (its small thumbnail, the one the print pages show), decoded in memory and
dropped. The fetcher waits 150 ms between requests, sends Yama's User-Agent, stops a run on four
unavailable answers in a row without charging the images, and a failed image waits an hour,
doubling to a week, and is given up after five tries. Saving a print project queues its images;
the scanner asking for the supplement queues anything missing. Tier 1 is private:
`GET /api/scan/mpc-supplement` needs an account and reads only that account's print projects (the
rule that nothing public exposes proxies); a card back only a project names stays there. Tier 2 is
MPC Autofill's public catalog, the same for everyone: only rows its catalog sync marks
(`in_catalog`) are served, and `GET /api/scan/mpc-backs` needs no account (the art worker fetches it like the bundle's
files), is cached by an ETag and named in `/api/scan/bundle` as `mpc_backs`; `yama-server
scan-mpc-backs` refreshes and embeds it by hand, and the job does daily. `YAMA_SCAN_MPC=0` turns
the job off. The image client follows no redirect, reads each body in chunks up to 8 MB whatever
`Content-Length` says, and decodes under `image::Limits` (6,000 px a side).

On the phone, a person's own MPC face is scored beside the gallery and merged by score; with the
finish at Proxy, or when no real printing's art comes close (a genuine match under 0.65 and over
0.10 behind), a match files that printing as a proxy without reading its line; otherwise it's the
real card, its line read. An answer for another embedding model or vector size than the gallery
loaded is ignored. An MPC card back, known surely, is said before any card's art or title is
accepted from that frame or photo ("MPC proxy card back — turn over to scan") and offers the Proxy
finish. And stage 3 of the proxy plan: on a real card's
collector line, "NOT FOR SALE", "PROXY" or "PLAYTEST", or a set and number that two reads agree
name another card's or another artwork's printing, shows "This might be a proxy" with "File as a
proxy"; it's a question, never a verdict, and a line naming another artwork's printing settles
nothing: that check runs before every collector-line settlement (Card first's rows and the close-up
too), from one exact crop, and a stamp read with it doesn't hide it. Details: [docs/plans/proxy-scanning.md](docs/plans/proxy-scanning.md).

### Old cards: no collector line to read (28 November 2026)

Bryan, 28 Nov 2026: "it's really not handling the old cards well at all." Printings released before
Exodus (15 June 1998) carry no collector number, so when no printing left to choose from carries one
the scanner skips the line (first read, hold and read, close-up) and leaves the list in the printing
look's order. Web only. What 37 real scans showed and the next steps (border read for old cards,
front twins, one picture under two artwork ids, rules text, corners):
[docs/plans/old-card-scanning.md](docs/plans/old-card-scanning.md).

### The set symbol settles printings by default (28 November 2026)

Bryan, 28 Nov 2026: "Ideally we should be able to recognize that little symbol on the right-hand side
of the type". The printing look (mostly a set-symbol model) now settles a printing by itself when the
closest leads the next by 0.10 (`look-v1-sure` is the look slot's default; apps that can't run the
rule get plain v1 through `STANDS_IN`). Evidence: 54 real scans with that lead under the old default,
none filed as another printing, plus the lab's 45 of 98 with none wrong. Withdraw `look-v1-sure`
(`YAMA_SCAN_WITHDRAW`) to go back. Also: the picker scrolls to "Looks closest", and a proxy's art may
name it from 0.60 rather than 0.65 with the same lead
([docs/scanner.md](docs/scanner.md#settling-by-look-2026-11-20-the-default-since-2026-11-28)).

### Surge foil art model, turn guard and surge sheen subtype (2 December 2026)

Bryan, 1–2 Dec 2026, after real surge foil scans stalled repeatedly: "the surge foils were near
impossible to scan" and "Maybe consider some synthetic data as well". Decided:

- **New default art embedder (`yama-art-20261202-cascade` / `yama-art-20261202`).** Fine-tuned from
  `yama-art-20261118` against ManaVault's frozen gallery using 65% existing sleeved/glare crops, 27%
  three-mode synthetic surge foils (metallic dulling + sparse flashes, blown-out specular hotspot +
  micro-grain, and parallel diagonal rainbow streaks) and 8% heavy traditional foil glare, with a
  teacher cosine anchor on sleeved crops and all 477 held-out evaluation card names masked out
  (`scanner-lab/surge_synth_train.py`, release `scanner-art-20261202`, MPL-2.0). `STANDS_IN` chains
  `yama-art-20261202-cascade` → `yama-art-20261202` → `yama-art-20261118-cascade` → `yama-art-20261118`,
  so older apps and rolling deploys degrade cleanly, and `YAMA_SCAN_WITHDRAW=yama-art-20261202-cascade,yama-art-20261202`
  reverts every phone.
- **Half-turn guard in `matchAt` (`web/src/scanner/recognizer.ts`).** Previously, trying the card
  upside down flipped an upright quad whenever upside-down noise barely beat upright noise (e.g.
  0.51 vs 0.50), breaking title OCR and collector-line reads on glared surge foils. `matchAt` now
  flips only when the half-turned read settles, leads, or clears both `TURN_FLOOR` (0.62) and
  `TURN_MARGIN` (0.05) over upright.
- **Internal surge-foil subtype detection (`web/src/scanner/foil.ts`).** Uses diagonal Lab chroma-step
  anisotropy on the existing 32 × 12 text-box sheen grid (`SURGE_EXCESS` 2.0, `SURGE_ANISO` 1.3; zero
  extra pixel reads) to tag `FoilVerdict.subtype = "surgefoil"` internally (28/31 real text-box surge
  foils detected, 0/404 false positives across regular foils, non-foils and striped old frames) and
  surface `", surge foil"` in `ScannerView` when the printing supports it.

Evidence and full held-out benchmarks: [docs/scanner.md](docs/scanner.md#surge-foils-2026-12-02).

### Retire `price_snapshots` and fix SQLite/caching bottlenecks (9 December 2026)

Bryan, 9 Dec 2026, after production requests stalled for 15–35 s: approved backing up the live
database, dropping the legacy `price_snapshots` table and tuning SQLite, queries and `saget` host
storage. Decided:

- **Drop `price_snapshots` and `price_dates` (migration `0116`).** The price history (`price_point`,
  `price_latest`) had passed 52 consecutive daily parity checks (18 Oct – 8 Dec 2026) with zero
  mismatches and zero stale rows, while `price_snapshots` consumed 788 MiB (~48% of the file),
  pushed active tables past the 1 GiB `mmap_size` cap, and added ~19.5 s of exclusive write lock
  plus a 12.9 s verify query to every daily Scryfall import. An immutable pre-drop snapshot is
  archived on `saget` before retirement.
- **SQLite connection tuning and covering metadata indexes (`server/src/db.rs`, migration `0116`).**
  Raised `MMAP_BYTES` from 1 GiB to bundled SQLite's 2 GiB ceiling (`0x7fff0000`, ~2.5× the
  compacted ~850 MiB file), enabled `PRAGMA temp_store = MEMORY`, kept 2 warm connections with a
  1-hour idle timeout and 6-hour `max_lifetime` to stop slow `PRAGMA` reconnect storms,
  added covering indexes for metadata columns stored after large blobs (`evidence_dataset_revisions`,
  `research_reports`, `lab_experiments`, `deck_version_checks`, `precons`), and ran a bounded
  `ANALYZE` (`analysis_limit = 2000`) to refresh `sqlite_stat1`.
- **Eliminate write-lock full scans and uncached hot paths.** Guarded
  `prices::mtgjson::clear_unpublished` with an `EXISTS` check on `price_observation` (eliminating a
  28.9 s write-locked full scan of `price_point`), skipped redundant same-day deletes on the first
  daily Scryfall file in `prices::write::publish`, cached `precon_evidence::load` and `rating_v2`
  via `derived::Kept` for MCP `get_precon` and `/api/precons/{id}`, narrowed `public_precons` /
  `public_commanders` / `public_precons::v2` `import_runs` fingerprints to card/printing imports,
  and replaced `ITEM_SELECT` over-fetching in `collection::summary_for`, `containers_for`, and
  `decks::deck_printings` (plus the `serde_json::Value` round-trip in `decks.rs`).
- **Idle JVM reaping in `forge-worker` (`FORGE_IDLE_SECONDS`, default 1800 s).** Long-lived Forge
  JVMs now start lazily on first game and stop after 30 minutes idle so `yama-forge` no longer parks
  ~3.5 GiB in `saget`'s spinning-disk swap between Lab runs.
- **SQLite kept for now; defragment on `chattr +C` (`NOCOW`) and bypass Unraid FUSE.** Bryan asked
  whether Yama should move off SQLite to a full database server; we recommended keeping SQLite
  first because every observed stall came from BTRFS CoW fragmentation (236,812 extents without
  `+C`), Unraid `shfs` FUSE overhead past the 1 GiB mmap cap, self-inflicted batch locks, uncached
  hot paths and host swap contention rather than SQLite limits. Keeping SQLite preserves
  single-file online backups, local prod snapshots (`npm run local`) and zero extra database-server
  RAM on `saget`; compaction (`VACUUM INTO`) runs during the host `chattr +C` defragmentation
  window so the file shrinks from ~1.71 GiB to ~850 MiB.

### The scanner's models on a phone's NPU or GPU, never trusted unchecked (10 December 2026)

Track A of the scanner speed work ([docs/plans/scanner-hardware-accel.md](docs/plans/scanner-hardware-accel.md)).
Decided:

- **LiteRT 2.4.1 in the Android app.** The packages are `litert`, `litert-gpu` and the Google
  Tensor, Qualcomm and MediaTek NPU runtimes, all from Google Maven. They add 9.67 MB to the release
  APK. The libraries are arm64-v8a, plus the CPU library for x86_64. Play's model delivery is
  unused, and its foreground-service permissions are removed from the manifest.
- **A model runs on the first tier that agrees with the CPU.** In the app: NPU, then GPU, then CPU
  (`AcceleratorChain`). In the web view: WebGPU, then WASM (`accel.ts`). A tier is kept only if its
  warm-up has no NaN and a cosine of at least 0.99 with the CPU's (0.97 for INT8); a card finder's
  corners, direction, centre and size are checked value by value instead, within 0.05 plus 2% of
  each output's scale (5% for INT8). A failure, a NaN or a lost GPU device later (even mid-run)
  hands every run to the CPU for the rest of the session, and the page hears it at once. Every tier tried
  shows, with why not, in Scan settings, the speed test (report version 3) and the timing records.
  LiteRT's own silent CPU fallback is off.
- **The card's warp stays outside the graph.** `CardWarp.java` does it, matched to the released
  `front.onnx` by a JUnit parity fixture, so an NPU or GPU only ever runs the network.
- **The web view tries its GPU tier by default** (superseded 14 Dec 2026: it's opt-in, "Try the GPU
  in the browser" in Scan settings, since it ran slower than the CPU on Bryan's phone), with "CPU
  only" in Scan settings to turn it off on a device (review of #286: Bryan asked to "attempt to do
  all and let us know which one it's working on"). It reuses the print upscaler's pinned WebGPU runtime, which the service worker
  doesn't save up front, and it accepts only a hardware adapter, whose own device onnxruntime-web
  is handed in each session's options. A graph WebGPU can run only in part is reported as
  `onnxruntime-web-webgpu+cpu`, and only when its warm-up gave the GPU work; one it runs none of
  stays on the WASM build.
- **`GET /api/scan/bundle?can=`** also understands `tflite`, `whole224`, `litert-npu`, `litert-gpu`
  and `webgpu`. An option is listed only to a device that names everything it `needs`.
- Today's models are `.onnx`, so they still run on the CPU in the app. The app's GPU and NPU tiers
  wait for `.tflite` v2 models. The Pixel's TPU is likely closed to a sideloaded app (`error 16`),
  and its timings must never be published. Four decisions are open in the plan.

### Scanner v2: whole-card models, an int8 gallery and `.tflite` files (10 December 2026)

Track E of the scanner speed work ([docs/scanner.md](docs/scanner.md), "Scanner v2"). It answers
open decisions 2 and 3 of [docs/plans/scanner-hardware-accel.md](docs/plans/scanner-hardware-accel.md).
Decided:

- **A second art space.** The v2 art models take the whole warped card (`card` [1, 3, 224, 224],
  capability `whole224`) and return one 256-number `embeddings`. They search their own gallery
  (`yama-art-v2-gallery-20261210.ygv2`: int8 rows, a scale and a hub penalty per row), pinned by
  SHA-256 like every model file and listed with the option (`v2` in `OptionInfo`). The bundle's
  vectors, MPC backs and personal supplement belong to the old space, so a v2 read never mixes them
  in. All three tiers share one gallery, so fast and balanced escalate to accurate without another
  download.
- **Each `.tflite` file rides with its `.onnx` twin (decision 3).** One option per model. The web
  view runs the `.onnx`; a device that names `tflite` gets the FP16 `.tflite` twin for LiteRT's GPU
  and NPU tiers. The INT8 files are published but not listed until one has run on a phone.
- **INT8 isn't one recipe.** Full 8-bit activations failed the 0.97 floor on every art model and
  crashed XNNPACK on the card finder. The accurate model uses 16-bit activations and the others
  weight-only INT8; the release says which.
- **No default changed.** v2 rejects other games' cards far better than `yama-art-20261202`, but
  doesn't name more of Bryan's held-out real photos or lock as many proxies and recent sessions.
  The rule stays: a default changes only for a model that beats the current one on the real strata
  with no regression on other games' cards. The fine-tuned card finder (`yama-corners-20261210`)
  is an option too: it is better on simulated captures but there is no real-photo corner truth.
- **Real photos stay on saget.** Training, export and evaluation ran there. Per-photo results never
  leave it; only counts are published. The evaluation's artworks and names were excluded from primary training labels and logits (in the 10 Dec run, ~0.36% of quick renders could borrow an excluded card's outer frame or title via `frame_mix`; `train.py` now restricts donor draws to `train_rows` and `export.py` applies the same exclusion list to INT8 calibration).

### Archidekt links (11 December 2026)

Bryan, 11 Dec 2026: "Let's make a deck link creator for Archidekt and that way I can get a URL
for it quickly and easily … I want to be able to get it and copy and paste into another one very
quickly", mainly into Convoke, which takes deck links. Archidekt has no link that opens a pasted
list, so a link means a deck on an Archidekt account. Offered a local script on his Mac or a button
in Yama (the latter told up front that it puts Yama on Archidekt's unofficial API for every
account), he chose the button.

- **What it does.** Deck page, More, "Archidekt link": the first time, the person signs in to
  Archidekt in the dialog; after that one press makes an unlisted Commander deck on their own
  Archidekt account (anyone with the link can see it) and shows its `archidekt.com/decks/<id>` link
  with Copy link focused (the shared CopyButton; pages don't write the clipboard themselves). A later press replaces that deck's cards, so the link stays the same; an unchanged
  list returns the link without contacting Archidekt. Lines Archidekt has no card for are named and
  left out. `server/src/archidekt.rs`; the requests are in [docs/archidekt.md](docs/archidekt.md).
- **The list is the server's.** The deck's saved list (commander, main deck, sideboard) is read
  on the server for the owner only; the page only suggests each line's printing, the one its
  export names. Main-deck cards go in their main type's category, the commander in a premier
  "Commander" category, the sideboard in one left out of the deck.
- **The sign-in.** Yama sends the email or username and password to Archidekt once and keeps
  only the refresh token it answers with, encrypted with ChaCha20-Poly1305 under a key derived
  from YAMA_ADVISOR_KEY_SECRET with its own label, the account id as associated data
  (`archidekt_accounts`). Each send trades it for an access token; a refused one is dropped and the
  dialog asks again. Disconnect removes it too. Which Yama deck went to which Archidekt deck
  (`archidekt_decks`) is kept with the Archidekt account's id, so signing in to the same account
  again keeps every link already pasted elsewhere; signing in to another account drops them, and
  deleting the Yama account removes both. An admin's View as doesn't show the Archidekt account.
- **Archidekt's terms.** They forbid scripts making automated requests and reverse engineering
  the site (archidekt.com/terms, sections 2.2(b) and 3.2). The deck import still doesn't fetch
  Archidekt links. This feature only acts on a person's press, for their own account, and stays
  small: 10 sends or sign-ins per account in ten minutes and 10 a minute from the whole server
  (Archidekt was measured at about 80 requests a minute per address; a send makes five to eight).
  `YAMA_ARCHIDEKT=0` turns it off; `YAMA_ARCHIDEKT_API` points it elsewhere (tests).

### Commander Brackets update (14 December 2026)

Wizards of the Coast and the Commander Format Panel published the [December 14, 2026 Commander Brackets Beta Update](https://magic.wizards.com/en/news/announcements/commander-brackets-beta-update-december-14-2026) (alongside unbanning Griselbrand and Sylvan Primordial straight onto the Game Changers list). Yama updates its bracket definitions, Game Changer categories and card-list rule floors in `server/src/brackets.rs` and `packages/core/src/brackets.ts`:

- **New bracket names.** 1 Exhibition, 2 Battlecruiser (was Core), 3 Clash (was Upgraded), 4 High-Power (was Optimized), 5 Unlimited (was cEDH; now includes cEDH without being limited to it). Unflagged decks still start provisionally at Battlecruiser (2), never Exhibition (1).
- **Five Game Changer categories.** Scryfall carries the boolean `game_changer` flag (and updates via Yama's daily `oracle_cards` import, which handles future additions and removals without a code release), but does not carry Wizards' five categories. Yama keeps the December 14, 2026 category map (`Disruption`, `Tutors`, `Resource Advantage`, `Permanent Fast Mana`, `Combo Pieces`) for all 59 Game Changers (matching double-faced cards like `Tergrid, God of Fright // Tergrid's Lantern` by front face), shows the category on card pages, deck panels and MCP tools, and leaves unknown future additions uncategorized rather than guessing.
- **Updated card-list rule floors.** Applied on reads of stored Commander Spellbook checks (`deck_checks::suggested_bracket`), in deck analysis (`analysis::reading`), in `power-eval` (`analysis::eval::floor`), and in the UI and public pages without rewriting stored check rows or waiting for Spellbook's tags to change (Game Changer membership and unbans follow Scryfall's daily oracle import, and stored Spellbook checks keep their previously flagged card lists until re-checked):
  - Bracket 1 (Exhibition): theme over power with flexible rules guided by the "rule of cool"; 0 Game Changers, 0–1 intentional extra turns, no two-card combos, no mass land denial (~9 turns of setup).
  - Bracket 2 (Battlecruiser): 0 Game Changers, 0–1 intentional extra turns, no two-card combos, no mass land denial (~8 turns of setup).
  - Bracket 3 (Clash): 0–3 Game Changers, **none from Permanent Fast Mana**, 0–1 intentional extra turns, **no two-card combos** (the "before turn six" exception is retired), no mass land denial (~7 turns of setup).
  - Bracket 4 (High-Power): **0–6 Game Changers, up to 3 from Permanent Fast Mana**, extra turns and two-card combos allowed, **no mass land denial** (~5 turns of setup).
  - Bracket 5 (Unlimited): no deck restrictions (7+ Game Changers, 4+ Permanent Fast Mana Game Changers, or mass land denial all raise the card-rules floor and starting suggestion to 5; cEDH and other no-holds-barred builds under those counts are still declared 5 by the player).
- **Power level unchanged.** The 1–10 card-text power score and its ScryCheck-calibrated curve stay separate from the card-rules floor (`Two bracket readings, kept apart`, 2026-11-11).

### Deck power on the score screen (14 December 2026)

Bryan asked for Yama to show each deck's computed power in its current form on the in-person life counter ("the score screen", `/table/play`) and table setup (`/play/table`).

- **Exact list, never a precon fallback.** `server/src/analysis/summary.rs` exposes a compact `PowerSummary` (`power`, `margin`, `power_bracket`, `plays_like`, `label`) computed by `analysis::analyze` for the exact list on each deck version or stock precon: on `GET /api/decks` (`DeckSummary`), `GET /api/people/{handle}/decks` (`PublicDeck`), `GET /api/precons` (`PreconItem`, already cached in `PRECON_LIST`), and `GET /api/games/{id}` (`Seat.deck_power`). In-person seats playing an unmodified catalog precon also record `game_seats.precon_id` (migration `0120_seat_precon_id.sql`, mutually exclusive with `deck_version_id`) so cross-device game resumes restore stock precon power without guessing by name. Lists with no recognized cards return `None`; commander-only or custom-typed seats never show a power reading.
- **Fast batching and bounded caching.** `summary.rs` loads only the 11 card columns `analysis::analyze` needs in one query, runs the scorer inside `tokio::task::spawn_blocking` with `skip_themes: true`, and keeps a bounded in-process cache (`4096` entries) keyed by `(version_id, list_hash, check_stamp)` and invalidated whenever the analysis method, database path or `import_runs` (`oracle_cards` / `default_cards`) epoch changes. Stock precon checks read only public `precon_checks`, never private `deck_version_checks`.
- **Owner isolation on games, events and account deletion.** `GET /api/games/{id}` populates `deck_power` only for deck versions the caller owns or that are currently the live version of a public, non-archived, non-taken-down, share-tokenized deck on an enabled account with a public handle, and strips `deckPower` from mid-game `"seat"` event payloads referencing any deck version the caller cannot read. Account deletion (`server/src/admin/delete.rs`) scrubs `deckVersionId` and `deckPower` from retained `"seat"` events referencing the deleted account's decks. List endpoints (`GET /api/games`) omit `deck_power`.
- **Offline and shared-table relay.** `PlayerSetup` and `CommanderPick` in `packages/core/src/table.ts` carry an optional `deckPower` field validated by `parseDeckPower`. Table setup refreshes owned decks from live `/api/decks` on start (falling back to the stored `deckPower` offline), updates or clears `deckPower` on mid-game `"seat"` events, and broadcasts it through the table snapshot so guest phones following on the relay render every seat's power with zero private API calls.

### Scanner WebGPU opt-in, speed gate, and printing-settlement speed (14 December 2026)

Production scanner timings from Bryan's Pixel 11 Pro on 14 Dec 2026 showed PR #286's default-on WebGPU and PR #285's per-read proxy cue lookups causing ~25 s startup and much slower per-card printing settlement (`row_ms` median 166 ms → 626 ms, hold-and-read `locateMs` 111 ms → 350 ms, `mark_ms` median 422 ms): all three default `.onnx` graphs (`detector`, `embed`, `look-v1`) failed strict WebGPU, compiled twice into `onnxruntime-web-webgpu+cpu`, read and hashed the 28.7 MB Asyncify WASM in both workers, warmed Dawn shaders (heating the phone into `finder_thermal: 1`), and ran 3× slower on CPU↔GPU partitioned ops. Decided:

- **WebGPU is opt-in and speed-gated.** `accel.ts` returns WebGPU to opt-in (`"Try the GPU in the browser (WebGPU)"` in Scan settings, default off) and adds `slowerThanCpu()` so neither `accel.ts` nor Android's `AcceleratorChain.choose()` ever replaces CPU with a slower tier (requiring partial `webgpu+cpu` to beat CPU by at least 20%). `ortWebgpu.ts` verifies cached runtime bytes against their SHA-256 pin on Cache API reads and keeps verified bytes in memory for repeated loads in the same worker.
- **Faster startup and single-pass native inspection.** `recognizer.ts` warms `embed` only on first-stage cuts (instead of all 17 cuts + double blank search); `ScannerView.tsx` loads Android native finder/art models as soon as bundle constants arrive instead of waiting behind the web worker's `mode === "art"`; and `LiteRtRuntime.inputFloats` checks all candidate tensor names in one CPU compile (`LiteRtEmbedder`).
- **Faster printing settlement and diagnostics.** `GET /api/scan/printings` includes `illustration_id` and `back_illustration_id` (`SetPrinting` in `server/src/scan.rs`) so `cueOf` settles claims against the card's already-loaded printings without fetching `/api/scan/set`. `proxyCues` deduplicates agreed claims, `setPrintingsForCue` skips unknown set codes via `scanSets()` and negative-caches HTTP 404s, finish-mark OCR starts eagerly alongside `printingOptions()` when `foilBySheen` will inspect the mark and caps mark-only reads to bottom-left crops (`skipRight`, `maxLeft`), and `ScanRecord.setShot`/`latestShot` defer full-resolution RGBA warps lazily until `send()` actually sends a struggle record.
- **Serialized worker inference, safe GPU demotion, and clean art-hold release.** `art.worker.ts` serializes ONNX/recognizer mutations in a FIFO queue (keeping `embed-reply`, `accel`, `sample`, `keep-frames`, and `frames` out-of-band so remote native reads never deadlock) and `look.worker.ts` serializes `embedLook` behind parallel Scryfall fetches so `ort-wasm-simd-threaded.jsep.mjs` never raises `Session already started`. `Accelerated` (`accel.ts`) defers `g.release()` until any in-flight GPU run settles, and `artClient.ts` rejects immediately after `worker.onerror`. In `ScannerView.tsx`, `readWhileHeld` stays off on the render `lookSettles` already settles (preventing a race between speculative hold-and-read `identify` and post-file scanning), and `stillHeld` yields when a different card beats the held card by `>= LEAD_MARGIN` at `>= LOCK_TWICE`.
- **Immediate scanner audio unlock.** Scanner entry buttons (`App.tsx` Scan tab, `Collection.tsx`, `DeckScanPage.tsx`, `CollectionItemSheet.tsx`) call `unlockSound()` on tap, `ScannerView.tsx` unlocks on mount and uses `onPointerDownCapture`, `holdSound()` / `playTone()` (`sound.ts`) resume a suspended `AudioContext` (dropping delayed chimes past 250 ms or after unmount), and `MainActivity.java` enables `setMediaPlaybackRequiresUserGesture(false)` in Android's WebView so first-card auto-adds chime right away.
- **Set-lock dialog and shared scanner modal layer.** `ScanOverlay` (`web/src/components/ui.tsx`) wraps `ScanToCollection` (`Collection.tsx`), `BoxCheckPage`, and `CollectionItemSheet` rescans in `useModalLayer` alongside the deck and swap scanners, and `SetLockPicker` (`ScannerView.tsx`) renders inside a `<Dialog>` modal layer above `ScanOverlay` (with `"Any set"` both clearing and closing, and `ScannerView`'s `Escape` handler closing inline closeups/reports/wrong-card prompts first) so closing set-locked scanning via Back, Close, the scrim, or `"Any set"` leaves the scanner open instead of backing out or exiting the Android app.
- **Remembered scan folder and server-backed Recent scans.** `ScanToCollection` remembers its chosen `Put in` folder per account in `localStorage` (`recentScans.ts`, `yama.scan.container`) across scanner closes and app restarts while clearing deleted IDs and scoping box scans to the open box (`initialContainer`, using `""` for Loose cards so the remembered box is not applied). Migration `0125_printing_printed_name.sql` (`default_cards` importer v6) stores Scryfall's `flavor_name`/`printed_name` on `printings.printed_name` whenever the physical card's name differs from the Oracle `name`. `GET /api/collection/recent` (`server/src/collection.rs`; migration `0124_reset_mpc_png_errors.sql` resets retryable MPC PNG errors) uses the partial ascending index `applied_ops_owner_at` (`0123_applied_ops_at.sql`) scanned backwards with zero temp B-tree, streams collection ops in a single pass inside one SQLite read snapshot up to `add_window` or a cumulative row/byte budget (`30,000` ops / `12 MiB` raw payload bytes), drops zero-qty no-op mutations from retained replay state, skips loading `collection_items` when no recent adds are found, halts conservatively before any legacy mutation lacking `_effect` (including legacy serialized `Update` rows where absent `container_id` cannot be distinguished from explicit `null`; modern metadata-only `Update`s write `_effect` with `qty: 0`), tracks per-row depleting LIFO copy stacks (including pre-window carries and reversed `for_ops` ordering, with `emptied_source` and per-op carry budgets) in a forward pass, reverses `_effect`/`for_ops` provenance, exposes `printed_name` alongside `name`, emits unique per-row selection IDs across splits, and is protected in `server/src/limits.rs` by per-account rate limiting (`collection_recent`, 60/min) and a per-account/global in-flight concurrency gate (`collection_recent_in_flight`, 2 per account / 4 server-wide). `RecentScans.tsx` keeps reconciliation state (`needs`, `reconciling`, `owner`, `activeMoves`, `gen`) per `QueryClient` across remounts and concurrent observers—deferring reconciliation while writes are in flight (including `ScanToCollection.write` mutations tracked through `trackRecentScansWrite` so Undo/fix/add keeps recent moves blocked until a post-write recent refresh completes), invalidating collection and container queries once per Recent scans write (with `ScanToCollection`'s debounced `refreshNow` excluding `collection-recent` and `reconcileStore` only re-invalidating after an ambiguous Recent scans move) before the observer-independent refresh GET, and unlocking only after a completed fresh read populates the cache—locks active `ScanToCollection` session rows via `activeRowKeys` and `scannerRowKey` (matching `findRow` identity so foil proxies stay distinct from nonfoil proxies), retires cleared/settled `rowSeen` and `unsure` entries via `pruneRowTracking` when `clearList` or settled writes drop rows (while keeping pending/checking entries), serializes moves through `serializeWrite={enqueue}` so open-session fixes cannot race in-flight moves, shows each card's physical `printed_name` ahead of its Oracle `name` when they differ, displays distinct finish and treatment labels on proxies alongside non-proxy dated TCGplayer market attribution (leaving missing prices omitted), and groups scans by 15-minute session on `/scan` (mounting the page-level `RecentScans` list only while the camera is closed so per-card writes mark history stale without firing per-card history GETs or bypassing the 1.5 s collection debounce), under `More → Recent scans`, and from `Review all → Earlier scans` for bulk moves into existing or newly created folders.

### Two-sided double-faced cards by default and one-time opposite-face backs (16 December 2026)

On 7 December 2026 `DEFAULT_SETTINGS.dfcBacks` was changed to `"beside"` so fronts-only prints would not omit a double-faced card's back face. Printing double-sided proxies at home showed this was the wrong default: a modal or transforming card like `Clearwater Pathway // Murkwater Pathway` quietly split into two separate front-sheet cards with the common card back unless the user dug into `Layout → Backs`. Decided (Bryan, 16 Dec 2026):

- **Two-sided by default (`dfcBacks: "behind"`).** `DEFAULT_SETTINGS.dfcBacks` is `"behind"` (`packages/core/src/print/types.ts`). Existing projects and profiles that explicitly saved `dfcBacks: "beside"` keep `"beside"` on load (and migration `0127_print_empty_settings_dfc_beside.sql` pins `"beside"` on legacy empty-settings DFC projects created during the 7–16 Dec 2026 `"beside"` window) so already-printed front sheets stay on the same slots, while `PrintBuilder` shows a split-faces banner with a one-click switch to two-sided (`Behind front (two-sided)`), `CardsPanel` labels each double-faced line's back placement and matches `backName` in its filter, `ExportDialog` warns when printing fronts/duplex with split faces (and quietly notes in fronts-only mode when `dfcBacks` is `"behind"` that back faces print on the backs pass), and MCP `get_print_projects` / `get_print_profiles` report split vs two-sided placement.
- **One-time opposite-face backs for already-printed split sheets.** `sheet.ts` (`pictureAt`, `nameAt`, `imagesNeeded`, `missingFaces`, `sheetChrome`, `sheetPages`) and `render.ts` (`buildPdf`) accept a per-print `pairSplitBacks` override (`boolean | ReadonlySet<string>` of `placedKey`s) that maps each selected split double-faced slot's back to its opposite face (`card.back` behind a front slot, `card.front` behind a back slot) with full back-bleed preparation, mirroring and 180° row-mirror rotation while leaving sheet pagination and saved settings untouched. `ExportDialog` exposes this exclusively under **Backs only** when the selected sheets have split double-faced slots, with per-slot checkboxes, a live single-sheet `SheetPreview` and full composition with `FrontScanPanel`'s one-time crooked-front alignment override.

### Tabletop webcam and hybrid card-click rooms (16 December 2026)

Bryan, 16 Dec 2026: "why don't we try to look into whether we can't do something like Convoke Games and make our own game server thing for playing Magic that recognizes cards and decks? You can immediately just use your Yama decks for it as well... just to have somebody join and be able to click on the cards, right? ... it would be dope just to be able to scan a QR code and have it add that video aspect."

- **Ephemeral rooms with zero-ceremony invites.** `server/src/tabletop/` keeps active Tabletop rooms in memory (`TabletopHub` in `AppState`, bounded to 64 active rooms, 4 per creator key, 6 seats per room, 24 peers per room, idle expiry of 3 h, 10 minutes when nobody is connected, max age 24 h; at a creator's 4, their longest-empty room makes way), reachable at `/play/tabletop` (`#/key=...` invite links, or `/play/tabletop/:id/cam#seat=...&cam=...` for dedicated phone rear-camera streams). Guests without an account may create or join rooms when `guest_mode` is enabled; signed-in owners can also load any of their Yama decks directly into their seat (and account deletion closes rooms hosted by that account or releases claimed seats).
- **Peer-to-peer WebRTC media over WebSocket signaling.** Audio and video never transit `yama-server`: the server relays compact SDP/ICE messages between peers in the same room and hands out `YAMA_ICE_SERVERS_JSON` (defaulting to free STUN). Each seat holds both a rotating secret `seat_token` and a separate revocable `cam_token` (`RotateCamToken`), allowing a phone scanning the QR code to stream rear-camera video for that seat without exposing hand contents (`PeerRole::Camera` always receives redacted views) and allowing the room URL hash to keep room/camera tokens out of HTTP referrers.
- **Client-side click-to-identify with decklist prior.** Clicking anywhere on a seat's live video crops the clicked neighborhood in browser `<canvas>` space (`web/src/tabletop/coords.ts`, accounting for `object-fit: cover`/`contain` and optional 180° mat rotation), runs Yama's existing `ArtRecognizer` locally with `reset` + `locate` + `matchAt(..., { turn: true })` (plus a wider fallback crop for close-up cams and optional `assist_scan` fallback to the camera host), and sends the top scryfall-id candidates to `POST /api/tabletop/:id/resolve-scan`. The server merges matching decklist cards as a mild disambiguation prior (`DECK_PRIOR_MAX_GAP = 0.14`, `DECK_PRIOR_MIN_SCORE = 0.50`) without revealing unplayed cards in the seat's deck, then broadcasts the spotlighted card and rulings to the table.
- **Hybrid digital sandbox with per-seat redaction.** Any seat can switch between physical camera mode and an interactive digital board (with command zone, shuffled library, hand, battlefield, graveyard, exile, tokens, and face-down cards). `Room::view_for(viewer_seat)` redacts other seats' hands, libraries, and face-down card identities on every serialized broadcast.
- **Staying connected (22 December 2026).** WebRTC signaling has its own budget per socket and per room, sized for six seats with a laptop and a phone each reconnecting together, because one dropped offer leaves a black video; clients batch ICE candidates, leave the first offer to one side, and restart ICE when a connection fails. People without a seat spend separate command and signaling budgets, so they can't crowd out the players, and signaling counts by size. An offer nobody answers within 5 s is sent again. The server pings every 25 s and drops a socket silent for 80 s, and a seat's newest connection carries its video and audio. A tab that lost its seat token gets its seat back only by being signed in to the account that holds it.
- **What people in a room can see of each other (22 December 2026).** Media is peer to peer with no TURN relay, so everyone in a room, watching or seated, can learn the others' IP addresses. The invite says so, and the room shows how many are watching without a seat.

### Double-faced cards on their own sheets and Sleeve + two-sided mode (17 December 2026)

Bryan, 17 Dec 2026: "Let's have an option to move all double-sided cards to their own page so they can be worked on easily… We could also have the two-sided cards print twice as well: one with a normal front and then one double-sided because you can't really put a double-sided card in the sleeve that easily, right?"

- **Sleeve + two-sided mode (`dfcBacks: "both"`).** `PrintSettings.dfcBacks` adds `"both"` alongside `"behind"` (default) and `"beside"`. For each copy of a double-faced card, `paginate` (`packages/core/src/print/layout.ts`) emits both a normal-backed sleeve copy (`Placed.sleeveCopy = true`, front = `card.front`, back = `project.back`) to stay sleeved in the deck and a true two-sided copy (front = `card.front`, back = `card.back`) to keep in a clear sleeve outside the deck. `placedKey` distinguishes `:sleeve` copies, `isTwoSidedDfc` isolates true two-sided slots across `pictureAt`, `nameAt`, `missingFaces`, `SheetPreview`, `ExportDialog` (`blankBacks` and `mpcOrderOf`), and `server/src/print.rs` (`DfcBacks::Both`) / `server/src/mcp/print.rs` (`sheet_words`, `slots_used`, `profile_words`).
- **Dedicated double-faced sheets (`dfcOwnSheet: boolean`, default `false`).** When enabled, `paginate` places all regular-backed cards first (including every normal-backed sleeve copy in `"both"` mode so all regular sheets share the uniform card back) and starts double-faced cards (the two-sided copies in `"both"` mode) on a fresh sheet at the end, printing `fronts (two-sided)` / `backs (two-sided)` in the sheet margin label (`sheetChrome`). `PrintBuilder` shows per-sheet two-sided cues with one-click `Move to own sheet` and `Two-sided sheet` jump buttons, `ExportDialog` provides `All` / `Regular backs` / `Two-sided` quick range picks plus an inline **How to print double-faced cards** guide, and MCP `add_to_print_project` refuses appending to an already-printed project with `dfcOwnSheet` enabled so printed sheets never shift.

### Selective card reprints in Print proxies (17 December 2026)

Bryan, 17 Dec 2026: "some cards are going to fail or break while we're printing them, right? We need a way to just print, check, and print some of them easily. For example I have about 8 to 10 cards I need to reprint due to issues with cutting, etc."

- **Private per-slot reprint marks (`PrintCard.reprints`).** Stored on card lines in the owner's `print_projects.doc` as a deduplicated, sorted list of exact slot keys (`"<copy>"` for single-faced cards `0..MAX_COPIES-1`, or `"<copy>:<part>"` with `part` in `"front" | "back" | "two_sided"` on double-faced cards; omitted when unset; `REPRINT_PARTS` synced between `packages/core/src/print/types.ts` and `server/src/print.rs` via `server-sync.test.ts`). Tracking exact copy indices and DFC parts keeps multi-copy sheet toggling, cross-sheet whole-sheet selection, and asymmetric DFC sleeve/two-sided marks accurate across Fronts → dry overnight → Backs only → Cut → Inspect cycles and across devices without shifting a single slot on the full project's sheets or changing `copies` / `print_batches`. `server/src/print.rs` `shared()` strips `reprints` (plus legacy/runtime fields) so private print progress never leaks on shared or public links; `list()` summarizes `reprints` for `/print` and MCP `get_print_projects`.
- **Derived reprint sheet packing (`packages/core/src/print/reprint.ts`).** `buildReprint(project)` derives a temporary `PrintProject` named `<name> (reprint)` containing only the marked copies/parts with the exact same artwork, card back, bleed, skip slots, sort order, and cutter settings (normalizing `dfcBacks: "both"` to `"behind"` with explicit sleeve and/or two-sided entries so reprinting only a sleeve copy never creates an unwanted two-sided sheet, preserving split-face provenance via runtime-only `besideFace?: "front" | "back"` in `paginate` so single-face `"beside"` reprints keep `pairSplitBacks` and `missingFaces` intact, and mapping every derived card id back to its original card for art picking). Feeding this derived project through the existing `paginate`, `sheetPages`, `cutSlotsFor`, `buildPdf`, and `.studio3`/`.dxf`/`.svg` pipeline ensures reprint PDFs, margin labels, and Silhouette cut files cover strictly the occupied reprint slots. Reprints always turn `dfcOwnSheet` off (Bryan, 22 Dec 2026: "reprint should share a sheet"): with own sheets on by default, one normal card and one two-sided card took two sheets. Each slot still prints its own back.
- **Three-point selection UX and safe print-log tracking.** Users can check/adjust reprints directly in `CardsPanel` (with a `To reprint` filter and undoable `Clear`), visually on `SheetPreview` via `Pick to reprint` (including per-slot DFC sleeve/two-sided toggling and `Mark whole sheet`, plus a **Reprints** sheet preview mode that hides original-project layout mutations like `Move to own sheet`), or inline inside `ExportDialog` under **Selected cards** (persisting via `onChange` on owned projects or overlaying local slot marks by card id onto live `project.cards` on shared projects, and resetting one-time back alignment / split-pairing / range state on scope switches or selection clears). Reprint exports log `pages: "reprint"` (or `"reprint <range>"`), formatted cleanly in `PrintLog` and MCP `get_print_projects` while ignored by `add_to_print_project`'s printed-sheet watermark guard (`full_printed`) so subset reprints never advance the full-project watermark or block appending to an otherwise unprinted project. Marks never auto-clear on PDF export; users uncheck passing cards as they inspect or click **Clear reprint marks** when done.

### Reprint projects (1 January 2027)

Bryan, 1 Jan 2027: "When reprinting cards let's make it easy to add the reprinting cards to a new reprint project or something like that so I can combine them up to 8 cards". Marks (above) reprint one project's cards at a time, so two failures in each of four projects took four sheets. He had been making "Reprint 01" and "Reprint 02" by hand.

- **A project like any other, with a mark.** `doc.forReprints: true` says a project was made to collect reprints, so it's offered first, listed as Reprints and has no Add to collection (its cards replace ones counted already). There is no migration: it is one more field `clean_doc` keeps. `PrintCard.from` names the project a card was marked in, so a sheet of mixed cards can be sorted after it's cut. Both are private and come off shared links, as `reprints` does.
- **Cards go in as what they physically are (`reprintLines`).** A double-faced card becomes a card with its back face as its own back, no longer a double-faced card that the other project's setting could print twice. The settings stay the profile's own: turning `dfcBacks` to "behind" instead would have shown the project as changed from its profile, one press of Update profile from changing what new projects do. What it costs: changing that back picture in the reprint project offers card backs, not that face's pictures.
- **A card back that differs from the reprint project's goes with the card;** one that matches follows the project.
- **One sheet at a time.** `fillSheet` takes lines in order while no new sheet is needed. The rest keep their marks. Projects already printed aren't offered, since adding to them would change a sheet that's on paper.
- **One save for all of it (`PUT /api/print/projects`).** The cards go in and their marks come off in one transaction, each project with the version it was loaded at, so a card is never in both places and never in neither. Any project changed elsewhere, done or printed meanwhile refuses them all, and the dialog shows what is marked now. The first version made two saves, cards then marks; review found four ways a failure between them printed cards twice, and matching ids up afterwards didn't close them. An answer lost on its way back is settled by reading the reprint project: it has just these cards or it doesn't.
- **Combine reprints leaves Done projects out.** Marks stay until someone clears them, and on the day this shipped two of Bryan's finished projects still had 22, which would have filled his first sheet.
- **Undo doesn't bring the marks back.** In an open project they come off its undo steps too (`saveWith`): the cards are in the reprint project, and marks that came back would put them in again. To reprint one again, mark it again.

### Different pictures on one card's copies (1 January 2027)

Bryan, 1 Jan 2027: "We need the ability to have multiple different arts for a card in a print. They don't all need to have the same art". It could already be done by duplicating a line, changing its picture and fixing both counts, which nobody found.

- **Each picture stays a line of its own.** No new field: layout, prices, reprint marks, the collection batch, lists and order.xml all read lines, and every one of them already handles two lines of one card. `mix.ts` only shares a card's copies out among its lines (`mixAdd`, `mixStep`, `mixRemove`) and writes them back in one undo step (`applyMix`), new lines beside the card's own so no other card moves on the sheets.
- **The lines shared out together are the same print otherwise:** same card, back, bleed and source project. A double-faced card's lines may have different back faces, since each art has its own.
- **Fronts only,** in the page and for an assistant (`copies` on a `set_print_project_art` pick). A double-faced card's new line starts with the back it was split from, and that is picked on the line.

### What we know about offsets, kept where an assistant reads it (2 January 2027)

Bryan, 2 Jan 2027: "save off all the stuff we need to know about doing offsets and all of this as proper stuff that MCP and Skills can do". Two cut calibration sheets on one paper, two days apart, said 1.75 mm apart. What that took to work out was in one conversation, and Yama's own advice ("the average beats any one sheet") would have set backs right for neither sheet.

- **One guide, [docs/print-alignment.md](docs/print-alignment.md),** served by `get_print_profiles` (`guide`) and as `yama://guide/print-alignment`, so an assistant in any repository reads the same text. The server's instructions don't mention it (they are at their limit); the descriptions of the tools that read and change offsets do.
- **Sheets more than 1.5 mm apart aren't averaged** (core `CALIBRATION_TOO_FAR`, server `TOO_FAR`). A feeder's own wander averages out: Card Maker's four sheets were 1.1 mm apart and their average printed right. Two places between the side guides don't, and turning the sheet over doubles the difference. The page won't use the average until the odd sheets are unticked, and `use_average` is refused. Giving the numbers by hand still works.
- **The server does the sums on a cut sheet** (`cut_backs`, `fit_cut_backs`), since an assistant working them out by hand got the sign of an upside-down card back wrong. It is core's `fitBackPage` on each card's middle, less the cutter's average miss on the fronts.
- **Measuring stays outside the server,** in the skill `yama-print-offsets` (`read_cut.py`): it lines each card's photo up with the PDF and draws the edges with a scale. A person or an assistant reads the edge; finding it automatically was wrong by up to 0.8 mm.

### Sheet offset labels, outer-margin back cut guides, and trailing-edge + downward positioning (17 December 2026)

Bryan, 17 Dec 2026: "make sure that any offsets we have are printed on the sheet that's tiled so we know when we're doing offsets as well. And then outside of the black border, you can print some guides as well too. I also want to experiment with moving the cards forward on the sheet so they print as close to the leading edge as possible because consistently at the tail end of the print it's messing up on the paper and the text looks like shit." Followed up with: "Given the issues we keep having with the tail end of the page, I think it would be really useful to be able to shift the print further away from the trailing edge (as well as maybe down a bit on the page). With those two changes I think that it would be further away from the mark over there and would also help out considerably with some other stuff and move that one little section of text away from there. It's just the last 1.5 inches of the paper that has issues and it's pretty consistent."

- **All active offsets printed on sheet labels, kept out of corner scan zones and the trailing 1.5 inches (`sheetOffsetsWords`, `sheetOffsetsCompact` in `packages/core/src/print/layout.ts`, `labelOps`, `scmLabelOps` & `sheetChrome` in `sheet.ts`, `calibration.ts`).** Whenever grid offsets (`offsetX`, `offsetY`), cutter offsets (`cutShiftX`, `cutShiftY`), or (on backs) back alignment (`backRotate`, `backOffsetX`, `backOffsetY`) are non-zero, `sheetChrome` leads the printed sheet label with them on both fronts and backs (and `calibrationPages` and `cutTestPages` record them too). `labelOps` / `scmLabelOps` prefer a wider margin, step text down to 5.5 pt, or switch to compact formatting before truncating active offsets so no offset value is lost on narrow margins. On custom Silhouette fronts with cleared corners, `labelOps` keeps horizontal runs clear of the `35 mm+` corner-clearing zones, prefers the spacious `top` margin when cards are shifted downward, and on hand-flipped landscape fronts (`turnedToPortrait`, where layout `x = 0` is the trailing end of Page 1) anchors horizontal labels toward the leading end so margin text stays completely out of the trailing 1.5-inch (`38.1 mm`) zone and away from the left-side registration marks.
- **Independent outer-margin back cut guides (`backMarginGuides` in `types.ts` / `server/src/print.rs`, `rawGuides`, `guideLines`, `scmSettings`, `LayoutPanel.tsx`).** `backMarginGuides` is a dedicated back-only setting independent of front `guides`, `marginMarks`, and `guidesOnBacks`. `rawGuides` measures outer printed ink bounds from the sheet's actual occupied `slots` (passing `filled` to `printedArea` so partial/reprint back sheets respect `backOuterBleed` on open sides), `sheetChrome` exposes `labelBox` so both `sheetPages` and `SheetPreview` clip guides clear of both the feed note and the printed offset label, and `scmSettings` enables `backMarginGuides: true` while keeping `guides: "none"`, `marginMarks: false`, and `guidesOnBacks: false` so Silhouette fronts stay 100% mark-clean while every back sheet gets crisp cut-line ticks in the white margin outside the black border. `Layout → Backs` adds a one-click **Print cut guides outside the black border on backs** toggle.
- **2D trailing-edge + downward positioning and 1.5-inch clearance (`TRAILING_EDGE_ZONE_MM`, `frontFeedEdges`, `customSilhouetteFromScm`, `validCustomSilhouetteFromScm`, `leadingEdgeShift`, `trailingEdgeShift`, `trailingClearLandscapePreset`, `leadingEdgePortraitPreset` in `layout.ts`, `cornerRadius` in `types.ts` / `server/src/print.rs`, `LayoutPanel.tsx`, `ScmSteps.tsx`).** On rear-fed inkjets (such as the Epson ET-8550 on heavy card stock), the final 1.5 inches (`38.1 mm`) of paper exits after releasing from the main feed pinch roller, causing variable tail lift/slip that static printer or duplex calibration cannot cancel. `frontFeedEdges` identifies the exact trailing and leading edges of Page 1 (`left` trailing / `right` leading on hand-flipped landscape sheets rotated 90° CCW to portrait PDFs; `bottom` trailing / `top` leading on portrait and square sheets), and `Layout → Sheet` reports live trailing-edge clearance in both `mm` and `in` relative to the `1.5 in` (`38.1 mm`) roller-handoff zone. Manual `Move right` / `Move down` edits on SCM sheets disclose the template mismatch and offer a validated one-click **Keep layout (custom Silhouette)** action (`validCustomSilhouetteFromScm`, preserving `scmClearCorners`, `backMarginGuides`, and the SCM template's `3 mm` / Japanese `1 mm` `cornerRadius` without changing existing non-SCM custom Silhouette projects, while rejecting un-cuttable borderless conversions). `trailingEdgeShift` evaluates the exact `0.1 mm` 2D grid (pruned in O(1) by closed-form front/back/cut bounds), moving landscape grids both away from the trailing edge and downward below the two top registration marks (`■` top-left and `┐` top-right) toward the mark-free bottom-right corner while preserving front/back 3.5 mm printable margins, cut borders, and multi-sheet turn-over feed notes across every page on both axes. When a 4-column landscape grid spans more than 9.5 inches, `trailingClearLandscapePreset` offers one-click **Landscape 3 × 2 clear of trailing 1.5 in** (~77 mm / 3.0 in clear trailing margin on US Letter, keeping landscape orientation, hand-flip workflow, and `.studio3` support intact; or explicit left/right clearance presets on auto-duplex landscape sheets) alongside `leadingEdgePortraitPreset` (**Portrait 3 × 2 at leading edge** on US Letter, **Portrait 2 × 2** on A4).

### Recommended choices in the print layout (27 December 2026)

Bryan, 27 Dec 2026: "Is there a recommended way to do this stuff? On all these things I have a bunch
of options. We should probably have 'recommended' somewhere, right?" One list, `RECOMMENDED` in
`web/src/print/LayoutPanel.tsx`, marks a choice only where one answer suits nearly everyone; what
depends on the printer, paper or cutter is said at the top of the tab's "?" instead. The marked
choices are the defaults, checked by a test, but for one: By hand, same end first is recommended
while the defaults keep their turn until it has been measured on Bryan's printer (the 22 December
entry below: steadier is expected, not yet measured). The turn is marked though a printer that turns
card stock itself is better left to it, which its "?" says. Marking never changes a project, profile or default: a changed turn needs a new
calibration.

### Same end first by hand, and calibration kept by how a sheet feeds (22 December 2026)

Bryan, 22 Dec 2026, after finding the ET-8550 hard to calibrate: see how other proxy printers do
it and "borrow every trick in the book". Silhouette Card Maker, Fabricard's ET-8500 guide and
j0nas/mtg-proxy all turn the sheet so the same short end goes in first for both sides. Yama's hand
turn puts the other end in first, so a sheet that feeds long or short by some amount misses by
twice that, and the paper's own length adds to it. Bryan's four sheets (13 and 14 December) fit
that: 0.5 mm apart across the page, 1.1 mm apart along the feed.

- **A second hand turn, `flip: "hand-same"`.** The backs mirror as a long-edge duplex turn of the
  sheet as it feeds. A landscape layout prints both pages turned to portrait, its backs half way
  round. The note and arrows sit at the end that goes in first (the top, or a landscape layout's
  right). `hand` stays the default for Silhouette layouts until Bryan has printed sheets both ways:
  that same end first is steadier on his printer is expected, not yet measured.
- **Calibration by feed.** Each way of feeding lands the backs differently, so a sheet records its
  turn and orientation (`fed`), and the page and the MCP average only the sheets fed as the
  settings feed. Sheets logged before this don't say; they count for every turn but same end
  first, which didn't exist.
- **The front scan's origin.** A scan up to 3 mm off the paper's size was taken as centred, so ten
  blank rows at one side read as a 0.6 mm shift. The person now chooses the corner the sheet was
  pushed into (kept in the browser), and until then such a scan changes nothing.

### A meter for the cutter: reading the cut test sheet (27 December 2026)

Bryan, 27 Dec 2026: "I think there should also be some sort of meter on them for cutting ... I
should have one that I take a picture of and send to you to get the numbers. I should have another
one where I then cut it so I should have the cutting symbols on it. Then we should know by how much
it's off on the cutter and if the cutter needs to be adjusted." Asked whether that is two sheets or
one, he chose one sheet photographed twice: before cutting (the printer) and after (the cutter).

- **The sheet.** The Cut Test Sheet keeps its scales and now numbers every card (grey, in its top
  left corner, matching `cutSlotsFor`) and prints lettered paper gauges (`paperGauges.ts`, moved out
  of `calibration.ts` so the cut sheet can use it without an import cycle): a blue line 4 mm in from
  the paper's edge with a 0.5 mm scale, placed clear of cards, marks, the cut border and the scales,
  before any label is placed. Numbers and letters go by the full sheet's slots, whichever are cut,
  so the reader and a sheet exported for one page always agree on them.
- **The reading (`shared/cutFit.ts`, `cutCheck.ts`).** Every card's four scales are fitted by least
  squares to a shift, a small turn about the page's middle and a stretch on each axis (falling back
  to turn-and-shift, then shift alone, unless the readings still pin it down with any one left
  out, so a misread always shows). Cut offset gets the
  mean shift, the best single move; what the turn and stretch move beyond it is the `bend`, and over
  0.3 mm the page says no offset cancels it and where to look: a turn is the sheet crooked on the mat
  or a mark misread, a stretch the print not at 100% or the cutter's distance setting. A misfit over
  0.35 mm, or one reading 0.75 mm out, points at the worst reading, and reading only part of the
  sheet says so, since a turn there looks like a shift. The gauges give where the print sits on the paper, its scale
  from opposite edges, and its turn from two gauges on one edge, taken off the rest first so an
  unread gauge can't pass a turn off as scaling; over 0.4 mm per 100 mm is a scaled
  print, the one paper fault that does move the cut, since the cutter finds the marks, not the paper.
- **The cut log.** Like the calibration log, it is the print profile's (`cut_log`, migration 0130),
  written one sheet at a time (`POST /api/print/profiles/{id}/cuts`, `PUT`/`DELETE .../cuts/{record}`)
  and read and added to by the MCP (`get_print_profiles`, `record_cut_check`). Sheets are kept by
  mat, since each mat holds the sheet differently, and only sheets cut on the profile's mat are
  averaged. A sheet whose readings run off its scales, or whose turn or stretch is more than a
  cutter makes, is shown but not logged, and the server refuses it. The server works out what a
  sheet says from its readings, never taking a caller's word, and a retried add changes nothing, so
  it can't put back an offset corrected since. The calibration log's retry now does the same.
- **On the calibration sheet too.** The first release put all this on the Cut Test Sheet alone, a
  separate one-page PDF. Bryan, the same day, holding the calibration sheet: "it still doesn't seem
  to have ... the ruling or whatever, on the edges of the cards on the front and the back. It also
  doesn't seem to have the silhouette marks on it." So that one sheet now does both jobs: its front
  prints the project's registration marks and the Cut Test Sheet's own scales (`cutTestScales`, the
  same places and card numbers, so the same reader reads either), and its back a scale across every
  back's edges (`backEdgeScales`). A scale that would sit under the turn-over note moves along its
  edge, or is left off where the note covers all of it; the label moves into a card when the scales
  take its margin. Read against a light first, then cut. The back's edges, less the cut's own error
  from the front's, are what the light would show there (`readBackEdges`, fitted by the same
  `fitBackPage`), so the back alignment can be read on stock too thick or shiny to see through.
  Those numbers are set with Cut offset but not logged: the calibration log's keys name
  the see-through scales, which read the other way on each edge. The one-page Cut Test Sheet stays
  for sheets without backs.
  The reader works a calibration sheet out from what it was printed and cut with, shown as `Printed
  and cut with` to check against the back's label and the cut file's name (it starts as the last
  sheet made in this browser, `sheetMade.ts`, else the settings when the sheet was picked, and stays
  put while the readings are used): the light reading has usually moved the back alignment before the
  same sheet is cut, and adding the edges to that would count it twice. Reading more of a sheet
  replaces its record in the cut log, so one sheet counts once. The sheet has its own cut file, since
  the project's cuts only the places its cards fill. It
  shows every card's scales even when the project fills fewer, and asks for fronts in opposite
  corners before it reads the backs, since a cut's turn worked out from one card is mostly misread.
- **The corners.** Both sheets first drew the cards with square corners. Bryan, the same day: "is
  there any reason the card areas are squares instead of the normal magic curve ... It might affect
  calibration to check the curves." The scales sit on straight edges, so they can't show a blade
  dragging through a turn or a curve of the wrong size. Each corner now has the cut file's own curve
  (`cutRadius`) in red, front and back, with curves 0.5 and 1 mm inside and outside it
  (`cornerCurveOps`), kept inside the card's own corner so tight cards never share one. They are
  looked at, not typed in: no offset fixes a corner, so a reading would have nothing to set.
- **How other cutters do it.** Silhouette Studio's Print & Cut calibration (Send, right-click the
  machine, Calibration) fixes an offset that is the same distance all round the image, and
  Silhouette says needing it should be rare; its Cut Line Distance calibration is a different
  thing (the length of a cut). Cricut has the cutter cut across numbered lines and asks which line
  it hit, repeating until centred; Brother ScanNCut has the person pick a numbered line and confirm
  with a test cut. Silhouette Card Maker offsets only the backs against the fronts, never the cut.
  So the shift belongs in one place: Yama's Cut offset, kept per profile and mat, or Studio's
  machine calibration, never both. If both mats read the same shift, it is the machine's.
- **Issue #325.** Item 2: a cut offset on a borderless Card Maker sheet is now checked against its
  3.5 mm border. Item 3, the order of turn and shift: `fitBackPage` was already right
  (`R(-a)·o0 + t` re-prints within 0.01 mm on a simulated printer; the suggested `R(-a)·(o0 + t)`
  misses by about 0.2 mm at a 2–2.5° turn with 4–5 mm offsets), and a test keeps it. The front scan
  was wrong, as the issue said: its crookedness is measured on the paper, after the printer's own
  error, so the new offset is `R(-dθ)·(o0 + dt)`. The old order missed by 0.145 mm at 2° with a
  5 mm offset, next to nothing at small ones. Item 4 needs a Studio-saved electrostatic landscape
  file from Bryan.

### Calibrating a profile, not a project (28 December 2026)

Bryan, 28 Dec 2026: "the setting for printing or for doing the calibration is a little wonky because
I've got to go into a project to do it (which seems kind of odd to me)." The logs were already the
print profile's; only the way in and the numbers being set were a project's.

- **A page of its own.** `/print/calibrate` (`web/src/print/Calibrate.tsx`), in the rail under Print,
  works on one print profile (`?profile=`, else the default) with the readers a project's Layout uses
  (`ProfileReaders.tsx`), laid out in full rather than folded.
- **It saves to the profile at once.** Use these numbers changes only the back alignment, Cut offset
  and mat (`PATCH /api/print/profiles/{id}`, one transaction on the server's copy), so a change made
  elsewhere is kept. Numbers typed by hand wait for Save, and a failed save leaves them in the form.
  No sheet or cut file is made while a save is on its way: if it failed, the sheet would be read
  from numbers it wasn't printed with.
- **Projects are left alone.** A project keeps its own copy of the settings, as before, and shows
  Changed with Reset to profile. Rewriting saved projects behind a calibration would change a sheet
  half printed. The readers stay in Layout for a fix meant for one project.
  (Later the same day: new projects follow their profile's numbers. The next section says how, and
  why the ones made before still don't until asked.)

### Printers, papers and cutters (28 December 2026)

Bryan, 28 Dec 2026: "Can we save these different offsets to the concept of a printer, cutter, and/or
paper to make it more extensible?", then "we should save notes on them as well, too, for what the
printer settings are potentially as well, too, and what print profile to use as well on my computer".
Measured the same day on one printer and one cutter: after the cutter was recalibrated, the cut
landed the same on two papers (it follows the cutter), while the backs were a millimetre apart (they
follow the paper).

- **What belongs to what** (`server/src/print/gear.rs`, migration 0133). Cutter: Cut offset, for each
  mat, and every cut sheet read. Printer and paper: back alignment, for each way the sheet is turned
  (flip and orientation), with its calibration sheets; colour; what to choose in the computer's print
  dialog. Paper and cutter: material, depth, force, speed and passes. Paper: its page size. Each has
  notes. A **print profile** is a printer, a paper, a cutter and a sheet layout.
  (29 Dec 2026: the size is the paper's, the layout the profile's or project's. Add a paper lays the
  new profile out for the paper's size, `paperSize.ts`; where a saved profile or a project has another
  page than its paper, the pages say so and never change it. 30 Dec 2026: `save_print_profile` lays a new
  profile out the same way, `print/paper_size.rs`, and refuses a layout that doesn't carry over plainly.)
- **Not set is not 0.** A number nobody measured has no row. A profile on a new paper gets the
  cutter's offset at once, and its backs say `unset` ("not calibrated for this paper yet"). Another
  paper's numbers are never filled in unasked (30 Dec 2026: Add a paper on Calibrate can copy a similar
  paper's backs when the owner picks it, never over the paper's own, and the profile's notes say they
  weren't measured on it); when an app that knows no gear copies them along with a
  profile, they are kept and asked about.
- **A profile's own number.** `print_profiles.own` marks a group a profile keeps for itself: `ask`
  until the owner says which is right, `keep` once they chose to. Questions are asked, never settled
  by the server. Any other change to a number is made on the gear and reaches every profile on it.
- **A change names the numbers it changes.** The rest stay as they are on the gear, mat or turn the
  change goes to, never as they were on the one it leaves; with nothing measured there yet, one not
  named is as if nobody set it (0, or none). The answer always shows them all.
- **A whole save is not a measurement.** An app that knows no gear, or a save sent again late, sends
  every number as it last read it. When the gear already has another, that one stays and the sent one
  becomes the profile's own, asked about, even with no other profile on the gear.
- **A measured number says where it was measured.** A change to a profile's numbers, and a sheet added
  to a log, may carry `at`: the printer, paper or cutter, and the mat or turn, the page showed
  (`Account::still_at`). It is compared, in the same transaction, with where the profile was before the
  change; if it has other gear, mat or turn by then, the answer is a 409 that says what it has now,
  nothing is saved, and the page reads the profile again with what was typed or read still there. A
  sheet kept that way is still worked out from what it was printed and cut with, and its numbers are
  for the mat, turn and paper it was read on; one read for another printer or cutter goes to the one
  the profile has now, once the owner presses again.
  Yama's pages always send it; without it a change saves as before. A sheet that names its mat or turn
  never sets the number of another. An answer to a question names the gear itself.
- **A 0 somebody typed is a number.** The page sends only what was typed, a 0 too. An app that saves a
  whole new profile can't say which of its 0s it meant, so all 0 there is as if not said; the MCP can
  (`Profile.given`), and its 0 is treated as any other number.
- **Stored twice on purpose.** A profile's `settings` always hold the numbers it uses, rewritten with
  every change, so new projects, the MCP and an installed app that knows nothing of gear read them as
  before. An account's gear is small, so each change loads all of it, changes it in memory and writes
  what differs in one `BEGIN IMMEDIATE` transaction.
- **The migration moves nothing that prints or cuts.** Names merge only when they're the same to the
  letter; a blank name stays unnamed, and that profile's numbers and sheets stay its own. An account
  that cuts gets one "My cutter", since a profile never named its machine. A number the profiles on a
  printer, paper or cutter agree on becomes theirs; where they differ each keeps its own, marked
  `ask`. The saved number is kept, never replaced by an average. The one exception: a Cut offset of 0
  with no cut sheet logged on that mat was never measured, so it takes the cutter's measured offset
  and isn't raised as a conflict. Other numbers at 0 that would change are asked about instead. The
  two old log columns stay as they were, unread.
- **Which sheets count** (`Account::sheets`). A sheet that names its own paper is that paper's, even
  when it was printed from another paper's profile; one that names none stays with its profile's and
  says so (`profilePaper`). One sheet logged on two profiles has two ids, so a copy is told by its
  content (day, readings, printed or cut with, feed, mat, result): exactly the same counts once, and
  both records are kept. A near match is two sheets, and so are two that each say another time or
  another paper.
- **Studio's own calibration.** Yama can't read or change it. The owner notes the day, and the time
  if they like, on the cutter; cut sheets from before stay in the log, marked `beforeStudio`, and
  leave the average, and each mat in use needs a new cut test. On the same day each calibration is
  decided alone, by all copies of the sheet together: the owner's word that it was after, then the
  clock when both have a time, then whether it was logged before the change was noted. A sheet before
  any calibration is before.
- **Presets are notes.** For a printer and paper: the preset's name and computer, media, ICC profile,
  quality, feed, thick paper, drying time, colour management, scale and free notes, every one
  optional, with one marked as the one to use. Yama shows them and changes nothing on the computer.
- **Merging** two printers, papers or cutters is the owner's to do. The one kept keeps its numbers
  and takes the other's where it had none; a profile whose number would change keeps its own and asks.
  The merged one's id still finds the one it became.
- **Projects follow their profile's numbers, group by group.** `settings.liveBacks`, `liveColour`,
  `liveCutOffset` and `liveCutSettings` say which of a project's numbers are its profile's as they
  are now. A project still holds the numbers themselves, filled in when it is read (server and page)
  and once more just before a file is made, so an older app prints right too. New projects follow in
  all four. **One made before keeps its own copy**, with nothing moved, until its owner presses "Use
  the profile's" or asks through the MCP (`use_current_numbers`); its Layout says when the two
  differ. A number typed in a project makes that group the project's own, and it says so.
- **"Update profile" saves the layout only.** A number reaches the gear by being measured, or by
  "Save these to the profile", which says who else it changes.
- **Cut files are noted** (`print_cut_files`, migration 0134): the project, mat, offset and day of
  each one downloaded, the last per project and kind. When the profile's offset for that mat is
  another one now, the print log and the MCP say to make the file again, until a newer one is made
  or the owner dismisses it. Nothing can reach a file already downloaded.
- **The last calibration sheet made in a browser** is remembered for the whole combination: printer,
  paper, turn, cutter and mat. One paper's or mat's sheet is never read with another's numbers.
- **Privacy.** Everything is behind the owner's id and goes with the account
  (`admin/delete.rs`). A shared project shows its layout and none of what was measured: no back
  alignment, colour, cut offset or cutter settings, no profile, gear, notes or computer names.

### Studio cut files for A4 (29 December 2026)

Bryan prints 8 cards to a sheet and cuts them on a CAMEO 5 Alpha, and one of his card stocks is A4.
Yama's `.studio3` file was for US Letter only, so an A4 sheet had only the DXF, with the page, mat
and marks to set by hand.

- **What an A4 file is.** The same file as Letter's with A4's own page: Silhouette Card Maker's
  3-mark layouts (8 Magic or poker cards, 4 × 2 on landscape A4, a Magic sheet 20.6 mm in from the
  sides and 16.4 mm from the top and bottom; 9 Japanese cards on portrait A4) or a custom layout with
  a 10 mm mark inset, on either mat, with the Cut offset of that mat. The calibration sheet's and the
  cut test sheet's files come from the same function, so they came with it. `studioPaper` in
  `shared/studio3Writer.ts` is the one list of papers; anything else keeps its reason and the DXF.
- **Where the values come from.** The page (exactly 210 × 297 mm), its name in the file
  (`constant:a4`), its cut border and its place on the sticky mat are those of the A4 documents inside
  Silhouette Studio 5. Landscape was compared with Silhouette Card Maker's `a4-standard-v5.studio3`,
  and portrait with its `a4-japanese-v4.studio3`, both made in Studio: written on their page size,
  every curve is within one cutter step (0.05 mm).
- **Landscape on the Electrostatic Mat.** Studio keeps that mat's page no wider than it is tall, so,
  as for Letter (15 December), the file has a square page the sheet fills the top of: 297 × 297 mm,
  with the marks' bottom inset 97 mm. The mat's active area is 304.8 × 297 mm, so the page takes its
  whole height, as the 295 × 297 mm page of Studio's own Electrostatic Mat document does. The sheet
  is only 210 mm of that, so nothing is lost at the edge: the lowest cut is 193.6 mm down. Across,
  the sheet has 3.9 mm of mat on each side.
- **Not proved.** No A4 file from Yama had been opened in Studio or cut when this was written. Three
  things are inferred: `constant:a4` together with the Electrostatic Mat (portrait), the 297 mm
  square page with its 97 mm inset, and that Studio takes a page exactly as tall as that mat when
  marks are on. The pages say to make the first A4 sheet plain paper (`studio3Untried`); take that
  out once one is cut.
- **Letter is untouched.** `studio3.test.ts` holds hashes of Letter files made before this change,
  across both mats, both ways up and three Cut offsets. `studio3A4.test.ts` reads A4 files back and
  compares their cuts and marks with what the calibration and cut test sheets print.
- **Left out.** Nine Magic cards on portrait A4: their corners meet the marks, so that would be a
  layout of its own.

### Front in deck + two-sided in clear sleeve as the default for double-faced prints (18 December 2026)

Since 31 December 2026 the default is two two-sided cards ("A double-faced card prints twice, both two-sided"); this way is still a choice.

Bryan, 18 Dec 2026: "When we print duial sided cards we need just the fron of th ecard in the deck and then the dual sided outside the deck in a clear sleeve so lets cahnge the options to that" (confirming code defaults and UI only, leaving existing saved projects and print profiles untouched, and adding the same option/default to Plan → MakePlayingCards).

- **Default in Print proxies (`dfcBacks: "both"`, `dfcOwnSheet: true`) without shifting saved projects or profiles.** `DEFAULT_SETTINGS` (`packages/core/src/print/types.ts`, used by `newProject`) and MCP creation paths (`make_print_project` when the account has no default profile and `save_print_profile` when not cloning from an existing profile in `server/src/mcp/print.rs`) explicitly initialize new projects and profiles with `dfcBacks: "both"` and `dfcOwnSheet: true`, so each double-faced card prints 1 regular-backed front copy on the regular deck sheets plus 1 true two-sided copy on its own final sheet(s) for a clear sleeve. When reading existing saved settings (`cleanSettings`, `server/src/print.rs` `sheet()` and `list()`, and MCP readers), omitted `dfcBacks` / `dfcOwnSheet` keep their historical fallbacks (`"behind"`, `false`) so existing saved projects and profiles never shift pagination or reprint counts. `add_to_print_project` (`server/src/mcp/print.rs`) allows safe appends on printed `dfcOwnSheet` projects whenever the printed watermark falls strictly within full regular-backed sheets, while still refusing appends that could shift printed partial or dedicated double-faced sheets.
- **Clearer UI options and Plan → MakePlayingCards support.** `Layout → Backs` puts **Front in deck + two-sided (2 cards)** first alongside **Two-sided only (1 card)** and **Separate faces (2 cards)**, `PrintBuilder` promotes **Front in deck + two-sided (own sheet)** as the primary switch on the split-faces banner, and `CardsPanel` / `SheetPreview` / `ExportDialog` / MCP labels use consistent deck-front + two-sided clear-sleeve wording. `packages/core/src/plan/mpc.ts` (`expandMpcCards`, `MpcDfcMode`, optional `dfcMode` on `mpcOrder`), `packages/core/src/plan/prints.ts` (`printPlan` physical-card `printedCount`, tier, and estimate), `web/src/plan/MpcPrint.tsx`, and `web/src/plan/GetCards.tsx` add the same **Front in deck + two-sided in clear sleeve (2 cards)** default (grouping regular-backed deck copies ahead of two-sided clear-sleeve copies) alongside **Two-sided only (1 card)**, remembered in `localStorage` (`yama.mpc`).

### Checking every page, and a design that keeps up (27 December 2026)

Bryan, 27 Dec 2026: "Design a way and project memory for how to QC the look and working of every
page, lots of small mistakes over time compound. Also we probably need a consistent design over time
that will get updated as features are added." The method is [docs/qc/README.md](docs/qc/README.md).

- **The memory is in the repository, one file a page** (`docs/qc/pages`): what the page is for, how to
  tell it works, what is wrong with it, what looks wrong but is meant, and when it was last looked at
  and worked. Every agent and tool reads the same notes, and they change in the same commit as the
  page. `npm test` fails when an address or component belongs to no file.
- **A check is a fingerprint of the page's own files, not a commit.** `npm run qc -- due` compares it
  with the code now, so a rebase or squash changes nothing and any edit makes the page due. Checks
  also go stale after 90 days, since data, browsers and shared pieces move.
- **Due pages don't fail CI.** Two branches that touch one page would each record a fingerprint the
  merge makes wrong, turning main red and stopping releases. What is owed stays listed instead.
- **The design is drawn by the app.** `/admin/design` renders the real components, so it can't fall
  behind them as a picture or a canvas does. Tests hold the component list, that page and
  `tokens.json` to the code.
- **Drift only goes down.** 57 stylesheets hold 715 spacing values, 235 corners and 170 solid colors off the
  scales. (Washes and shadows, which have an opacity, and spacing in em aren't counted.) Rewriting them at once would risk every page, so each file's count is a ceiling
  (`design/system/drift.json`) that is lowered as pages are touched.

### Public pages drawn by the app (30 December 2026)

Bryan, 30 December 2026: "I really want the public commander pages to look a lot more like the
private commander pages. It's kind of lame they look like they do. Also there needs to be an easier
way to browse public decks and to browse public users and find decks. Also let's default everybody
to having their decks be public please."

**A shared deck and a profile are the app's pages.** `/d/<token>` and `/u/<handle>` were Rust HTML
with their own stylesheet, and drifted from the deck page they stood for. The server now answers
with the app's own document: the page's title, description, canonical address, `noindex` where it
applies and link-preview tags in the head, and its old page inside `<noscript>`, so a search engine,
a link preview and a reader without JavaScript lose nothing. The app then draws the page from
`GET /api/public/decks/{token}/page` and `GET /api/public/people/{handle}` with the same components
as the owner's deck page (`web/src/shared/`). Those answers are built from the same public
projection as before: no account detail, price paid, box, note, proxy, plan, game or ownership.
The subpages (report forms, downloads, a shared collection or want list) stay server pages.

**Why not restyle the server's page.** A second copy of the hero, the card views and the Stats tab
in Rust is what had drifted; each change to the deck page would have to be made twice.

**The rest keep their markup and take the app's frame.** Precons, commanders, shared notes and the
text pages have the app's left rail from 900 px up, in CSS alone (`web/public/site-frame-v1.css`),
with the Decks pages listed under the tab. Their page titles are the app's size.

**Browse has people.** `/decks/browse/people` lists accounts with a handle and at least one listed
deck: the handle, how many decks, and the newest few. It shows nothing the profile doesn't. Browse
also sorts, and finds decks by @handle. Home shows the newest public decks.

**Everyone's default is public.** Migration 0135 covers the accounts from before 12 November that
never answered the question, were still on Private and had no public deck: new decks start public,
and the account counts as having taken it on. Private was what every account then started with, so
one chosen on purpose there can't be told apart; the save step still shows the choice each time.
Three things don't change: an answer someone gave or a Link only setting, every existing deck's own
setting, and an older account that already had public decks,
which is still asked, because its decks were shared when the privacy page said they weren't listed.

### A double-faced card prints twice, both two-sided (31 December 2026)

Bryan, 31 Dec 2026: "Let's make a new default option for double-sided cards: they should just print
two as an option. They should both be double-sided: one to go in the deck, one to stay in the deck
box there's no reason for one to be single-sided."

- **`dfcBacks: "pair"` is the default**, in place of `"both"` (18 December). Each copy of a
  double-faced card prints as two of the same two-sided card: `paginate` places the deck's copy, then
  the deck box's (`Placed.boxCopy`), next to each other. With `dfcOwnSheet` (still on by default) both
  are on the double-faced sheets, and the regular sheets have none. It takes as many slots as `"both"`.
- **`"both"` stays a choice.** Saved projects use it, and changing what it means would move cards on
  sheets already printed. Nothing saved changes: a project or profile keeps the way it has, and a
  missing setting still reads as `"behind"`.
- **Reprints keep the same keys.** `<copy>:front` is the deck's copy and `<copy>:two_sided` the deck
  box's, so marks survive a change between the two ways. The two are the same card, so a reprint sheet
  prints one line of as many as are marked.
- **The same default** in Plan, MakePlayingCards and in projects and profiles made over MCP.
  `save_print_profile` takes `double_faced` to change a saved profile. The MakePlayingCards choice is
  kept in the browser as `dfcMode` now: the older `dfc` was written along with any other choice, so its
  `"both"` says nothing about what someone picked.
- **Importing an `order.xml`** into a project that prints pairs reads two of the order's cards as one
  copy. A project has no way to hold half a pair, so an odd card gets its pair, and the import says how
  many more print than the order had.

### Suggestions read what a deck is about (31 December 2026)

Bryan, 30 December 2026, asking for a look at other Magic apps: "See if there are any features that
would be nice to make our deck building and suggestions more accurate"; and the next day, on fixing
what it found: "Yeah let's do some of this stuff here."

**Measured before changed.** `yama-server deck-fits-eval` asks how many of the cards people really
added to a deck are near the top of what Yama would offer it. On 25 precons' published upgrade guides
the order of 28 December found 5% of them in its first thirty, no better than the rating alone.

**A deck's own traits, against the usual.** Cards that fit a deck are now scored by the tags, types
and keywords the deck has more of than stock precons do, weighed with the rating. That finds 17%.
The formula, the numbers and what was tried and dropped are in
[docs/card-rating.md](docs/card-rating.md), "What would fit this deck?".

**Two lists, not one.** Staples are shown apart, as strong in most decks. One blended order hid which
cards were for this deck and which are good anywhere, and spent the first places on the second kind.

**Within the deck's bracket and price.** Suggestions leave out a Game Changer that would take the deck
past its bracket, and anything over a price the person picks.

**No outside deck data.** EDHREC, Moxfield, Archidekt and ScryCheck know what other people play with a
commander, and their terms rule out taking it. The guides are used to measure, never to suggest, and
aren't kept in the repository.

**What could come out, with a reason.** A swap has two halves, so Edit the list also offers up to ten
of the deck's own cards to take out, by the same reading of the deck: of the first ten, six in ten
were cards the guides cut, against one in three by chance. It never changes a list, and leaves out
the commander, lands and the pieces of combos the deck has.

**What a deck has of each job is shown, not scored.** The Stats tab counts ramp, draw, removal, wipes
and protection beside the middle half of decks of the same colors, from Playgroup.gg's published
deck template (CC BY 4.0, a dated copy in `server/src/similar/cuts.rs`, credited on the page).
Being outside a range moved neither the adds nor the cuts people really made, so it is said and
moves nothing.
