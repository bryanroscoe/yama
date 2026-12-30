# Running Yama on saget

Yama and its advisor/Forge sidecars run on saget, Bryan's Unraid server on his LAN. It follows the same pattern as the house site (see `~/Developer/sagetserver/docs/HOUSE-DEPLOYMENT.md`):

- **Directory:** `/mnt/user/appdata/yama` on the cache SSD. Files are fine to read there, but never open `yama.db` through that path (AGENTS.md): use `/mnt/cache/appdata/yama/data/yama.db`, as the container does. It holds `compose.yaml`, a server-local `yama.env` (not in git), and `data/` (the SQLite database, engine card data and backups).
- **Reaching saget:** the scripts here read its address and SSH user (`YAMA_DEPLOY_HOST`, `YAMA_DEPLOY_USER`, default `root`) from the environment, then this checkout's `deploy/.env` (gitignored; copy [`deploy/.env.example`](.env.example)), then this machine's `~/.config/yama/deploy.env` (mode 600; `YAMA_DEPLOY_ENV` names another file), and stop if it is unset. The machine's file is the one to keep: every checkout and new worktree reads it, so nothing has to be set up again (Bryan, 11 Nov 2026). Saget's address is never written in a tracked file. In the commands below, `ssh saget` means `ssh $YAMA_DEPLOY_USER@$YAMA_DEPLOY_HOST`; a `Host saget` entry in `~/.ssh/config` makes them work as written.
- **LAN:** port 8099 on saget's LAN address (`http://$YAMA_DEPLOY_HOST:8099`). The container listens on 8787. Compose publishes the port on `YAMA_LAN_ADDRESS` from a server-local `.env` beside `compose.yaml` (`/mnt/user/appdata/yama/.env`, not in git; for example `YAMA_LAN_ADDRESS=` saget's LAN address), so only the LAN interface answers. Without it the port listens on every IPv4 interface. Until the updated `host.py` is installed on saget, its health check still expects the LAN address, so keep `YAMA_LAN_ADDRESS` unset or equal to it; the updated gate checks whatever address the running container publishes.
- **Public:** joins the existing `novalyst_default` Docker network, so the existing Cloudflare tunnel (`novalyst-cloudflared`) can route a hostname to `http://yama:8787`. No router ports are opened. Never restart `novalyst-cloudflared` or any other container for a Yama deploy.
- **Bot protection (2026-11-11; Free plan since 2026-11-24):** yama.ing runs Cloudflare's basic Bot Fight Mode. The apps, script keys (commander-decks' `publish.py`/`pull.py`), lab workers, `/mcp` and OAuth get through, and a WAF skip rule keeps Browser Integrity Check off requests with an `Authorization` header (ARCHITECTURE.md, "Guest play and bot protection"). Check any new non-browser client against production: Bot Fight Mode can't be skipped by a rule. Guest play's Turnstile keys are `YAMA_TURNSTILE_SITE_KEY` and `YAMA_TURNSTILE_SECRET` in `yama.env`.
- **Shared-table relay:** not on saget. It runs on Cloudflare (`relay.yama.ing`, Workers Free) so tables keep working while saget is down; it deploys separately, by hand: [`relay/README.md`](../relay/README.md).
- **Container hardening:** runs as `99:100`, read-only filesystem, all capabilities dropped, 5 GB memory cap. The rules engine uses about 720 MB; the lab's game threads and live games take the rest. At its cap a container doesn't fail, it slows down: every allocation waits on the kernel reclaiming pages. That is how 3 GB once turned minute-long lab games into time-outs.

## Rules (from the sagetserver repo)

Automatic releases after successful current-main CI are authorized (Bryan, 2026-10-28). Other server changes still need Bryan's request. Read-only checks (`docker ps`, `ss`, `df`) are fine. The deployment and setup scripts change the server. `./deploy/deploy.sh --check` and `sh deploy/check-release.sh` only check local/GitHub release state; `pull-db.sh` without `--fresh` only reads from saget.

Follow [Releasing Yama](RELEASING.md) before a first deploy or update: fetch GitHub, integrate the intended changes into main, check the merged result and publish main, then deploy from clean main matching freshly fetched `origin/main`. The deploy script enforces this and stops before any server call if it fails.

## First deploy

1. Run `./deploy/first-time.sh` from the verified source checkout. It creates the data
   directory, copies `yama.env.example` only when missing, and copies locally available
   pinned engine card data after checking its SHA-256. It does not regenerate that data.
2. Configure `yama.env` on saget: verified Google sign-in (`YAMA_GOOGLE_CLIENT_IDS`),
   the admin email(s), open Google sign-up (`YAMA_OPEN_SIGNUP=1`) and
   `YAMA_PASSWORD_LOGIN=0`. Use the existing approved Google OAuth client/origins;
   new accounts or provider configuration still require Bryan's request.
3. Install the reviewed host entrypoint and the Cloudflare deploy backend
   ([RUNNER.md](RUNNER.md#set-up-the-cloudflare-backend); never a self-hosted runner on the
   public repository). Once CI
   passes on current main, the workflow deploys; a requested manual release uses
   `./deploy/deploy.sh` from clean current main and the same host gate.
4. The first authorized release creates missing advisor/Forge env files and paired
   secrets under the release lock, without printing credentials. Existing secrets,
   encryption keys, tokens, API keys and custom URLs are preserved. A missing partner
   is recovered from the existing secret; conflicting or empty paired secrets require
   explicit repair and are never silently rotated.
5. A genuinely empty installation (no Yama container and no database/WAL files) can
   start without a backup when using the default database settings and standard /data
   bind. Custom database URLs/data mounts and a rebuild containing a database must first restore a running
   Yama container using the recovery instructions so its mandatory backup can succeed.
   A missing container never makes an existing database disposable. Builds and attempt
   records live under `/mnt/user/appdata/yama-release`, as described in the runner guide.
6. The existing Cloudflare tunnel routes the approved hostname to `http://yama:8787`.
   Adding/changing a hostname is a separate setup action; a Yama release never restarts
   the tunnel or unrelated applications.

## Current sign-in setup (2026-10-18; open sign-up added 2026-10-20, off until set)

- **Google sign-in:** Google Cloud project `yama-512101`, OAuth web client `228285497505-i6ocbd3fndfdrjim4t0p2grsmiglrkfo.apps.googleusercontent.com`, authorized origins `https://yama.ing` and the legacy `https://yama.saget.org`. The client ID is public and is set in the server's `yama.env`. Yama never needs the client secret; Bryan keeps the downloaded JSON.
  - While the OAuth consent screen is in **Testing** mode, only listed test users can sign in. Either add each friend there, or publish the app (the email and profile scopes need no Google review). Open sign-up needs it published (see "Open sign-up" below).
  - Friends also need a Yama invite: `ssh saget docker exec yama yama-server invite friend@gmail.com`. Admins (`YAMA_ADMIN_EMAILS`) can invite from the Group tab instead.
- **Password accounts:** for debugging on the server, test players, or if Google sign-in breaks. `ssh saget docker exec yama yama-server user add debug@example.com --admin` prints a generated password; the login screen then shows "Sign in with a password". `user list` shows every account; `user remove-password EMAIL` turns one off. Nobody can make a password account from the app: that command is the only way. `YAMA_PASSWORD_LOGIN=0` in `yama.env` turns password sign-in off altogether. `YAMA_GUEST_MODE=0` turns off card search for the life counter without an account (`/api/guest/cards/search`) if it's abused; those phones keep counting with typed names. Dev login (`YAMA_DEV_LOGIN`) never works here: the container listens on 0.0.0.0, so the server ignores it.
- **Cloudflare Access:** optional, and not set up yet. If it's turned on, commander-decks' `publish.py` and `pull.py` also need an Access service token: set `YAMA_CF_ACCESS_CLIENT_ID` and `YAMA_CF_ACCESS_CLIENT_SECRET` on the Mac, and allow that token in the Access policy. The Yama script key still decides whose plan it is.
- **Public route (2026-10-28):** `yama.ing` → `http://yama:8787` on the existing `novalyst` tunnel (proxied DNS CNAME to its `cfargotunnel.com` hostname). The legacy `yama.saget.org` route remains available during migration; other tunnel routes are unchanged.

## Domain migration (2026-10-28)

`https://yama.ing` is the canonical web address and `https://yama.ing/mcp` is the connector URL.
The same server and database serve both domains; no accounts or user data are copied.

- Add the new hostname to the existing Cloudflare tunnel and a proxied CNAME to the same tunnel.
  Preserve the old hostname and all unrelated ingress rules. No connector restart is needed.
- Add `https://yama.ing` to the existing Google web client's authorized JavaScript origins,
  retaining the old origin. In Google Auth Platform, update the app homepage, privacy policy and
  terms links to the new domain and keep both authorized domains during the transition.
- Deploy the reviewed main revision with `YAMA_PUBLIC_URL=https://yama.ing` (compose.yaml).
  Verify `/api/health`, Google sign-in, public canonical URLs, `/sitemap.xml`,
  `/.well-known/oauth-authorization-server` and `/.well-known/oauth-protected-resource/mcp`.
- Sign in again at the new domain. Browser sessions, installed PWAs and offline storage belong
  to their origin: sync any pending changes on the old site before switching and install the
  PWA from the new address. Keep the old route until those clients have migrated.
- Reconnect OAuth clients at the new `/mcp` URL: issuer and resource identifiers change with
  `YAMA_PUBLIC_URL`. Existing OAuth grants for the old resource are not portable. Script keys
  still belong to the same accounts; update their configured server URL.

Rollback: restore the previous compose public URL, recreate only Yama, and use the retained
old DNS/tunnel route and Google origin. Domain routing alone never requires a database restore.

## Open sign-up (anyone with a Google account)

Off unless `yama.env` says otherwise. To turn it on:

1. **Publish the Google consent screen.** In Google Cloud console, project `yama-512101`, open Google Auth Platform (APIs & Services, OAuth consent screen), Audience, and press **Publish app**. While it says **Testing**, only the listed test users can sign in with Google at all, whatever Yama allows. Yama asks only for the email and profile scopes, which need no Google review, so publishing takes effect straight away.
2. **Tell Yama to believe the tunnel's client address.** Sign-in attempts are limited per address (10 in 10 minutes), and behind the tunnel every request arrives from the `novalyst-cloudflared` container. Cloudflare passes the visitor's address in `CF-Connecting-IP`, but Yama only believes that header from peers listed in `YAMA_TRUSTED_PROXIES`, because anyone on the LAN could send it. Find the tunnel network's range (read-only):

   ```sh
   ssh saget "docker network inspect novalyst_default -f '{{range .IPAM.Config}}{{.Subnet}} {{end}}'"
   ```

   and put it in `yama.env`, for example `YAMA_TRUSTED_PROXIES=172.18.0.0/16`. LAN requests on port 8099 normally arrive from the LAN client's own address (Docker forwards published ports without changing the source), so they are counted per device and their header is ignored. If Docker's userland proxy hands them over from the network's gateway instead, a LAN device could set the header and pick its own count; to rule that out, list only the connector's address (`docker inspect novalyst-cloudflared -f '{{range .NetworkSettings.Networks}}{{.IPAddress}} {{end}}'`), which changes if that container is recreated. Without this setting the limits still work, but count every tunnel visitor as one address (Yama logs a warning the first time it sees the header from a peer it doesn't trust).
3. **Set `YAMA_OPEN_SIGNUP=1`** in `yama.env` and recreate the container (`./deploy/deploy.sh`, or `docker compose up -d` in the Yama directory).

What changes:

- Anyone whose Google account has a verified email can sign in, and gets an account. There is still no username and password sign-up.
- Invites still mean something: an invited account (and every admin) keeps the larger allowance. Every other account gets the standard one: at most 3 unfinished online games (10 with an invite); Mythic Tools CSVs up to 1 MB and plan files up to 2 MB (4 MB and 8 MB with an invite). Inviting someone later lifts it straight away.
- Every account may watch the computer play (10 new games a day, one at a time) and start one short simulation a day: 20 games on Phase, at most `YAMA_LAB_SHORT_DAILY_GAMES` games in 24 hours (default 20; `0` gives these accounts no simulations). Power users (Admin, People) get more: no daily count on watched games, and lab runs of 100 games, one at a time, at most `YAMA_LAB_OPEN_DAILY_GAMES` games a day (default 300), or 100, 200 or 400 games and three runs at once with an invite.
- Everyone but admins together may have at most `YAMA_LAB_QUEUE_GAMES` lab games waiting or playing (default 2,000), and the accounts with a daily number of games together at most `YAMA_LAB_OPEN_QUEUE_GAMES` (default 400), of which the short simulations may take half, so new accounts can't fill the lab's queue. A disabled account's waiting games aren't counted.
- An account is tied to its Google account the first time it signs in; a different Google account with the same email is refused. Open sign-up never hands an existing password or Cloudflare Access account to a Google sign-in: invite that email first.
- Turning `YAMA_OPEN_SIGNUP` off again shuts out every account that isn't invited (their sessions and script keys stop working at once). Their data stays; inviting them lets them back in.

To keep someone out: `docker exec yama yama-server user disable EMAIL` (or Admin, People, Disable). Their sessions end at once, sign-in is refused every way, their script keys stop working and their lab runs wait. `user enable EMAIL` undoes it. An admin can only be disabled from the command line. Withdrawing an invite while sign-up is open only moves that person to the smaller allowance.

To delete an account and its data, as the privacy policy (`/privacy/`) promises on request: Admin, People, Delete, then type the account's email. Its own data goes; games and playgroups it shared with others stay without its name (ARCHITECTURE.md, "Admin area"). Admin accounts can't be deleted there: take the email out of `YAMA_ADMIN_EMAILS` first.

Rate limits (per account, admins exempt, in memory so a restart clears them): sign-in 10 tries in 10 minutes per address and per email; card search 120 a minute; name lookups 300 a minute; the offline card download 10 an hour; join codes (playgroups and online games) 20 in 10 minutes; imports 60 an hour; deck saves 120 in 10 minutes; new online games 30 an hour. Commander Spellbook checks run at most 20 an hour per account (the rest wait their turn). One account can share at most 4 life-counter tables at once.

## Ask Claude (the advisor)

"Ask Claude" answers questions about your own decks, plans, Review proposals, precons and lab runs. It runs in a second container, `yama-advisor` (`advisor/` in this repo, `deploy/Dockerfile.advisor`): Node and the Claude Agent SDK, running Claude with no tools at all (no shell, files, web, MCP, skills or settings), one throwaway home directory per question. It has no published port and sits only on the private `yama_advisor` network with `yama`, which reaches it at `http://yama-advisor:8790` with a shared secret. It logs one line per question (mode, model, outcome, time, tokens), never a question, answer, key or token.

Whose Claude answers:

- **Bryan's account** (the first admin email, written to `YAMA_ADVISOR_SUBSCRIPTION_EMAILS` by `deploy.sh`) asks on Bryan's Claude subscription. Anthropic doesn't allow an app to share one person's subscription with other people, so only listed accounts ever use it; keep that list to the subscription owner.
- **Anyone else** may save their own Anthropic API key (Your profile, Account settings, Ask Claude). It is stored encrypted with `YAMA_ADVISOR_KEY_SECRET` (ChaCha20-Poly1305, bound to the account), used only for that person's questions, never shown again, and removable. Without a key the advisor says how to get one.
- **Friends Bryan chooses** may ask on the **shared key**: a separate Anthropic API key Bryan pays for per use (not his subscription). An admin turns it on per account (Admin, People, "Ask Claude on the shared key", with an optional daily cap) or on saget with `yama-server advisor share EMAIL [--daily N]`. Their own key comes first if they add one. The key lives only in the sidecar.
- Limits: 6 questions a minute and one at a time per account; 150 a day with an invite and 30 on the standard allowance (counted in the database, so deleting conversations doesn't reset it); none for admins. On the shared key: the grant's daily cap or else 30/150 (admins too), only `YAMA_ADVISOR_SHARED_MODELS` (default `claude-haiku-5-5`), and at most `YAMA_ADVISOR_SHARED_MONTHLY_USD` (default 10) a calendar month (UTC) for everyone together, from the cost each answer reports.

Setting it up:

1. The deployment host gate builds `yama-advisor` too, and on first authorized run writes the advisor's secrets on saget without printing them: `advisor.env` (`ADVISOR_SECRET`, mode 0600) and, in `yama.env`, `YAMA_ADVISOR_URL`, `YAMA_ADVISOR_SECRET`, `YAMA_ADVISOR_KEY_SECRET` and `YAMA_ADVISOR_SUBSCRIPTION_EMAILS`. It never overwrites them; changing `YAMA_ADVISOR_KEY_SECRET` later makes saved keys unreadable (people re-add them).
2. **Bryan connects his subscription:** `claude setup-token` on the Mac (browser sign-in; prints a token that lasts a year), then `./deploy/advisor-token.sh` and paste it. The token stays hidden, goes to saget over SSH's stdin, lands in `advisor.env` and restarts only `yama-advisor`. `./deploy/advisor-token.sh --remove` takes it off. Until then, Bryan's questions say the subscription isn't connected, and the You section says so too.

3. **The shared key (optional, only if Bryan wants friends on it):**
   1. At console.anthropic.com, create an API key (best in a workspace of its own for Yama). It's billed per use to Bryan's Anthropic account.
   2. Set a monthly spend limit there (the Console's Limits settings, for that workspace or the organization). Yama's own monthly cap (`YAMA_ADVISOR_SHARED_MONTHLY_USD`, $10 unless set in `yama.env`) stops shared questions first; the Console's limit catches anything that slips past, such as an answer stopped before it reported its cost.
   3. `./deploy/advisor-shared-key.sh` and paste the key. Like the token script: hidden paste, a check that it starts with `sk-ant-api` (a subscription token is refused), over SSH's stdin into `advisor.env` as `ANTHROPIC_SHARED_API_KEY` (mode 0600), and only `yama-advisor` restarts. `--remove` takes it off.
   4. Grant accounts: Admin, People, the account's "Ask Claude on the shared key". Or on saget: `docker exec yama yama-server advisor share matt@example.com` (`--daily 20` for a cap of its own; `advisor unshare EMAIL` to stop; `advisor shared` lists who has it and this month's spend). Admin, Server shows whether the advisor holds the key and the month's spend.

   Optional settings in `yama.env` (the defaults need nothing): `YAMA_ADVISOR_SHARED_MONTHLY_USD=10`, `YAMA_ADVISOR_SHARED_MODELS=claude-haiku-5-5` (comma-separated), `YAMA_ADVISOR_SHARED_OWNER_NAME=Bryan` (else the granting admin's display name shows: "On Bryan Roscoe's shared key").

Checks (read-only): `ssh saget 'docker logs --tail 20 yama-advisor'` (its start line says whether the subscription token and the shared key are set, never their values).

## Forge (a second engine for Lab runs)

- The deployment host gate builds `yama-forge` (deploy/Dockerfile.forge-worker, from Yama's pinned Forge build: see below) and makes `forge.env` on saget once (`FORGE_SECRET`, mode 0600, never printed), adding `YAMA_FORGE_SECRET` and `YAMA_FORGE_URL=http://yama-forge:8791` to `yama.env`.
- The worker sits on the internal `yama_forge` network with yama only: no published port, no internet. Read-only, every capability dropped, `/work` and `/tmp` as tmpfs.
- Size: `FORGE_SLOTS` games at once (3 in compose.yaml), each a JVM of `FORGE_XMX` (1536m) with 2 CPUs; the container gets 6 CPUs at a low share and 7 GB. Change all three together.
- Without the worker (or without `YAMA_FORGE_URL`/`YAMA_FORGE_SECRET`), the Lab offers phase only. With the worker down, Forge games wait and the run page says so; Admin, Server shows its state.
- Forge is GPL-3.0 and runs as a separate program; none of its code is in Yama. Private use.
- Forge build: the image unpacks Yama's own Forge build (`ARG FORGE_DIST`/`FORGE_DIST_SHA256` in the Dockerfile; label `forge <version>`, e.g. `forge 2.0.16-745401a4+yama3.54567890`: the Forge branch commit, the build's name and the tarball's hash). The tarball is Forge code: forge-referee's `dist/build-dist.sh <name> <forge checkout>` builds it (to `~/Developer/forge-engine/`), and it reaches the build as the local image `yama-forge-dist:<name>` on saget: `deploy/forge-dist.sh install` before merging a new pin (`status` to check). Without that image the release build fails for every service, not just Forge (Yama and the advisor don't deploy either), and production keeps running. Don't `docker image prune -a` it away.

## Claude's tools from outside Yama (OAuth sign-in)

Claude Code and claude.ai's custom connectors reach Yama's tools at `https://yama.ing/mcp` and sign in with OAuth, so nobody pastes a key (`server/src/oauth/`, docs/mcp-design.md slice 3).

- **Setting:** `YAMA_PUBLIC_URL`, set to `https://yama.ing` in `compose.yaml`. Every OAuth address (issuer, endpoints, the `/mcp` resource) comes from it, never from a request's Host header. Without it OAuth is off and only script keys work.
- **Where codes may go:** loopback (`http://localhost`, `127.0.0.1`, `[::1]`, any port: Claude Code) and https on `claude.ai`, `claude.com`, `chatgpt.com` (Claude connectors and OpenAI plugin connections) or Google's `oauth-redirect.googleusercontent.com` and its sandbox and test hosts (Gemini; only `/r/` and `/a/` paths). `YAMA_OAUTH_REDIRECT_HOSTS` in `yama.env` replaces that https list. Anything else is refused when the app registers, so a stranger's app can't collect someone's sign-in.
- **What must stay public:** claude.ai, ChatGPT and Gemini call `/mcp`, `/mcp/chat`, `/.well-known/*`, `/oauth/register`, `/oauth/token` and `/oauth/revoke` from their own servers (Anthropic's are `160.79.104.0/21`). If Cloudflare Access or a WAF rule is ever put in front of the hostname, leave those paths out of it. Claude Code calls them from the Mac.
- **Limits:** 30 registrations an hour and 300 token or revocation requests in 10 minutes per address (claude.ai's all come from Anthropic's addresses, so `YAMA_TRUSTED_PROXIES` matters here too), 30 sign-ins in 10 minutes per account, 20 connected apps per account, at most 500 registered apps waiting for a first sign-in. Unused registrations go after a day.
- **Ending a connection:** the person presses Disconnect in Decks, Plans, Settings. Withdrawing an invite or deleting the account ends its connections too; a disabled account's tokens are refused while it stays disabled.

## Updating

Successful push CI on current `main` automatically deploys through a GitHub-hosted job that
reaches saget's release gate over Cloudflare Access (the saget runner served the private repository). Follow [Releasing Yama](RELEASING.md) for reviews and merge, and [runner operation](RUNNER.md)
for setup, pause, status and recovery. One server lock serializes automatic and manual
releases. A request builds and activates its commit while that commit is still on main, even
if newer merges have passed CI meanwhile; they deploy after it. A superseded run (its commit left
main, or production is already newer) carries a "Not deployed" warning. The server builds committed exports, requires a SQLite backup before activation,
preserves local configuration/Compose overrides, and verifies exact image IDs plus health.
`./deploy/deploy.sh --check` still checks local source/engine readiness without contacting
saget; a requested manual retry uses `./deploy/deploy.sh` and the same server CI gate.

Where the copies live, and how long each is kept (2026-11-02, Bryan: Google Drive keeps
history, so the server keeps a couple of days' end copies):

- **Deploy copies**, `/mnt/user/appdata/yama/data/backups/*.db`, one before each activation.
  After a healthy activation the host deletes those older than 48 hours, always keeping the
  newest three, this release's copy, and the copies named by `previous.json` and
  `current.json`. Failed, refused and superseded attempts delete nothing, and nothing else in
  the folder is touched. This takes effect once the reviewed `host.py` is installed on saget
  ([RUNNER.md](RUNNER.md)).
- **Daily verified snapshots**, `/mnt/user/backups/yama/snapshot-*/yama.db`, written at 02:10
  by the sagetserver job and kept for 14 UTC dates.
- **Offsite:** the nightly Google Drive job copies the live database, not these folders. It
  skips `backups` directories and `/mnt/user/backups/yama`, so deploy copies and snapshots
  exist only on saget.

## Phones

Android only. The default is the installable web app, with no store; an optional Google Play app is described in [docs/mobile.md](../docs/mobile.md). It is built and published separately, not by `deploy.sh`.

- Open the Yama URL in Chrome and choose **Install app**.
- It runs full screen and works offline for the life counter and card search.
- It can use the camera for the scanner, because the public URL is HTTPS.

## Useful commands (read-only)

```sh
ssh saget 'docker logs --tail 50 yama'
./deploy/health.sh   # reads saget's LAN address from deploy/.env or the environment
```

## Who changed what

`docker logs` starts over whenever a deploy recreates the container, so the server also writes
its log to daily files on the data volume (2026-11-08, `server/src/request_log.rs`):
`/mnt/user/appdata/yama/data/logs/yama.YYYY-MM-DD.log` (UTC days), kept 180 days
(`YAMA_LOG_DAYS`). Besides everything `docker logs` shows, it has a line for every write request
(method, path without the query string, status, time and the account id that sent it), every
MCP tool call with its account, and every `yama-server` command run with `docker exec` (its
arguments, password and token values hidden). A write cut off before it was answered (the
client went away) is logged with status 499: it may still have changed something. Request
bodies are never logged, and email addresses are written as `[email]` in the files (`docker logs`
still shows them). The lines name account ids, so treat the files like the database: read them
on saget, don't copy them off. Run commands as the container's own user (no `docker exec -u 0`):
a day's file made by root can't be written by the server.

```sh
ssh saget 'grep -h "yama_server::writes" /mnt/user/appdata/yama/data/logs/yama.*.log | grep "user=ACCOUNT_ID" | tail -50'
ssh saget 'grep -h "path=/api/collection" /mnt/user/appdata/yama/data/logs/yama.2026-11-*.log'
ssh saget 'grep -h " command " /mnt/user/appdata/yama/data/logs/yama.*.log'   # imports and other commands
```

The collection's own history is also in the database: `applied_ops` keeps every collection
change applied, with its device and time.

## Finding slowness

The server times every request, slow SQL statement and background job (2026-11-02,
`server/src/perf.rs`). Nothing these timings log names a person (the write lines under "Who changed what" do): a request is its method and route
template (`GET /api/decks/{id}`, never the path or query string), a statement its SQL text with
`?` for every value, a job its name and a count.

```sh
ssh saget 'docker logs --since 24h yama 2>&1 | grep -E "slow request|slow statement|slow job|job failed"'
ssh saget 'docker logs --since 24h yama 2>&1 | grep "job finished"'   # every import, deck check, rebuild, backup
```

- `slow request method=GET route=/api/decks/{id} status=200 ms=812.4`: a request over
  `YAMA_SLOW_REQUEST_MS` (500 by default). Status 499 means the client gave up first. A WebSocket
  counts only its handshake (`websocket=true`). Every request is a `request` line at debug level,
  which saget's `RUST_LOG=info` leaves out.
- `slow statement: execution time exceeded alert threshold summary="SELECT MAX(date) FROM ..."
  db.statement="..." elapsed_secs=0.41`: one SQL statement over `YAMA_SLOW_QUERY_MS` (200 by
  default), including any wait for the database's one writer. The SQL is on one line, cut at 300
  characters; bound values are never logged.
- `job finished job="Scryfall import" ms=108003.1 note="default_cards, 117178 rows"`, and
  `slow job` or `job failed` for one over its own limit or ending in an error. Lab results are
  `lab result store` (over 1 s) and their runs' summaries `lab summary` (over 2 s), logged only
  when slow or failed.

Admin, Server, **Response times** shows the same in a table: each route's requests, median, 95th
percentile and slowest over the last hour, the background jobs, and the last 200 slow requests and
statements. It's in memory and starts empty after each restart. Both thresholds are set in
`yama.env` (`YAMA_SLOW_REQUEST_MS=500`, `YAMA_SLOW_QUERY_MS=200`) and apply after a restart.

SQLite keeps table statistics for its query planner: the server runs a bounded
`PRAGMA optimize=0x10012` at start, daily and after each card import, and folds the write-ahead
log back in after an import without blocking writers (`SQLite optimize` and `SQLite checkpoint`
job lines). Each connection has a 32 MB page cache, `temp_store = MEMORY`, and reads through a
2 GiB memory map (`0x7fff0000`, bundled SQLite's default ceiling; `server/src/db.rs`), with the
pool keeping 2 warm connections, a 1-hour idle timeout, and a 6-hour max lifetime. On
`saget`, the data directory lives on the NVMe cache pool with BTRFS `chattr +C` (`NOCOW`) set so
writes don't fragment `yama.db` into hundreds of thousands of CoW extents; `compose.override.yaml`
on the host (which `host.py` preserves across releases, overriding `deploy/compose.yaml`'s
portable `./data:/data` default) bind-mounts `/mnt/cache/appdata/yama/data:/data` directly,
matching the host backup scripts' source path so every reader shares the same WAL inode without
going through Unraid's `/mnt/user` FUSE layer.

## Debugging with real data

`./deploy/pull-db.sh` copies saget's newest verified daily snapshot to the local `data/yama.db`, or the newest deploy copy when there is no snapshot (read-only on saget; `--fresh` writes a new backup first and copies that one, which changes the server). See "Signing in" in [docs/development.md](../docs/development.md#signing-in).

## Rollback

Retag a previous image: `docker tag <image ID> yama:latest`, then `docker compose up -d` in the Yama directory. Take the ID from `/mnt/user/appdata/yama-release/previous.json` (the images that ran before the last release), not an old `yama:<rev>` tag: after each release the host keeps only the newest five distinct images' SHA tags (deploy/RUNNER.md). An image refuses to start on a database with a migration it doesn't have, so going back past one means undoing that migration first, or restoring the copy taken before the release.

The legacy daily price tables (`price_snapshots`, `price_dates`) were retired in migration 0116 (2026-12-09) after 52 clean daily parity checks; an immutable pre-drop verified snapshot is archived under `/mnt/user/backups/yama/` on `saget`. To restore data, stop the container, copy a backup over `data/yama.db`, and start it again. Taking Yama offline publicly only means removing its public hostname from the tunnel.

Pick the copy from the release record: `/mnt/user/appdata/yama-release/previous.json` names the copy taken before the last activation, and `current.json` names the one for the running release. Both are kept by the retention rule under "Updating". For anything older, use a daily snapshot in `/mnt/user/backups/yama` (14 days). Verify it first, and follow the recovery steps, in sagetserver's `docs/YAMA-BACKUP.md`.
