use crate::limits::Cidr;
use anyhow::Context;
use std::path::PathBuf;

/// A Cloudflare Turnstile widget: its public site key and the secret the server checks tokens with.
#[derive(Clone)]
pub struct Turnstile {
    pub site_key: String,
    pub secret: String,
}

impl std::fmt::Debug for Turnstile {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Turnstile").field("site_key", &self.site_key).field("secret", &"…").finish()
    }
}

#[derive(Clone, Debug)]
pub struct Config {
    pub database_url: String,
    pub bind: String,
    /// Built web app to serve at `/`. Optional: in development Vite serves the UI.
    pub web_dist: Option<PathBuf>,
    /// phase's own board (its web client, built with PHASE_BASE_PATH=/board/), served at /board/.
    pub board_dist: Option<PathBuf>,
    /// OAuth client IDs whose Google ID tokens we accept (web, iOS, Android).
    pub google_client_ids: Vec<String>,
    /// Always allowed to sign in, and allowed to invite others.
    pub admin_emails: Vec<String>,
    /// Enables `/api/auth/dev`, which signs in by email with no password. Local use only.
    pub dev_login: bool,
    /// Where downloaded bulk files go before import.
    pub data_dir: PathBuf,
    /// Set the session cookie `Secure` flag (true behind HTTPS).
    pub secure_cookies: bool,
    /// Extra origins allowed to call the API: the phone apps (`capacitor://localhost`, `https://localhost`).
    pub cors_origins: Vec<String>,
    /// Refresh Scryfall data in the background (prices daily, rules weekly), and reread the store
    /// stock sourcing pages want (`plan/stock/live.rs`).
    pub auto_import: bool,
    /// Check each saved deck version with Commander Spellbook in the background (bracket
    /// estimate, flagged cards, combos). On unless `YAMA_DECK_CHECKS=0`; sends deck lists there.
    pub deck_checks: bool,
    /// Tell a computer's seat about the combos Commander Spellbook lists in the list it plays
    /// (`play::seat_combos`), so its AI can look for a winning line with them, and with
    /// `auto_import` keep Yama's copy of Spellbook's combos fresh (`combos.rs`). No list is sent
    /// anywhere. On unless `YAMA_AI_COMBOS=0`, which stops both for games started from then on.
    pub ai_combos: bool,
    /// The scanner's art supplement (scan_art.rs): embed artworks the pinned bundle doesn't know
    /// from Scryfall's art crops, and offer them to the scanner. On unless `YAMA_SCAN_SUPPLEMENT=0`.
    pub scan_supplement: bool,
    /// The printing look's vectors (scan_look.rs): embed each printing's Scryfall picture once per
    /// look model, so phones ask for them instead of fetching and embedding every picture. On unless
    /// `YAMA_SCAN_LOOKS=0`, which stops making them (those made are still served).
    pub scan_looks: bool,
    /// The scanner's MPC proxy vectors (scan_mpc.rs): embed the MPC Autofill images people's print
    /// projects use, and MPC Autofill's card backs, so the scanner knows those proxies by their art.
    /// On unless `YAMA_SCAN_MPC=0`, which stops making them (those made are still served).
    pub scan_mpc: bool,
    /// Yama's own query embedders for the scanner's art match (scan.rs, `QUERY_MODEL`): offered,
    /// and the art slot's default, when they fit the bundle's gallery. On unless
    /// `YAMA_SCAN_QUERY_MODEL=0`, which withdraws every art model of ours (the bundle's own
    /// `embed.onnx` runs).
    pub scan_query_model: bool,
    /// Scanner model options withdrawn by id (`YAMA_SCAN_WITHDRAW=look-v0,paddle`; scan.rs,
    /// `MODELS`): not offered, so phones that chose one run its slot's default, until it's put back.
    pub scan_withdrawn: Vec<String>,
    /// Scan photos (scan_samples.rs) aren't kept while the data directory's disk has less than this
    /// many bytes free: they're worth having, not worth filling the server for.
    /// `YAMA_SCAN_PHOTOS_MIN_FREE_GB`, default 50.
    pub scan_photos_min_free: u64,
    /// The Mythic Tools bridge (`bridges/mythic`): import games from Mythic Tools. Off unless
    /// `YAMA_MYTHIC_BRIDGE=1`; Mythic's API is private and can change, and the bridge may go.
    pub mythic_bridge: bool,
    /// The rules engine's card data (phase card-data.json). Online play is off without it.
    pub engine_card_data: Option<PathBuf>,
    /// Cloudflare Access team name (`<team>.cloudflareaccess.com`) and application audience
    /// tag. With both set, people signed in by Access are signed in to Yama.
    pub cf_access_team: Option<String>,
    pub cf_access_aud: Option<String>,
    /// Isolated game processes for lab experiments (YAMA_LAB_THREADS, default 1). 0 turns
    /// the lab off: experiments can be read but no new ones start.
    pub lab_threads: usize,
    /// Anyone with a verified Google account may make an account (YAMA_OPEN_SIGNUP=1; off by
    /// default). Invites still matter: an account that isn't invited gets the smaller allowance
    /// (`auth::User::limited`), and can't use Yama at all once this is off again.
    pub open_signup: bool,
    /// Password sign-in for accounts given a password with `yama-server user add`. On unless
    /// YAMA_PASSWORD_LOGIN=0. Nothing ever makes a password account except that command.
    pub password_login: bool,
    /// The life counter for people who haven't signed in (2026-11-01): card search for their
    /// commanders, per address (`/api/guest/cards/search`). On unless YAMA_GUEST_MODE=0, which is
    /// the switch to turn it off if it's abused; their phones then keep counting with typed names.
    pub guest_mode: bool,
    /// Cloudflare Turnstile for guest play (YAMA_TURNSTILE_SITE_KEY and YAMA_TURNSTILE_SECRET,
    /// both needed): someone with no account may play the computer online once a Turnstile check
    /// passes (`guests.rs`). Without them, or with guest mode or open sign-up off, play needs an
    /// account as before.
    pub turnstile: Option<Turnstile>,
    /// Peers whose `CF-Connecting-IP` header is believed (YAMA_TRUSTED_PROXIES: addresses or
    /// CIDR ranges, comma-separated). Set it to the Cloudflare tunnel connector's Docker network;
    /// without it, per-address limits count the connector's address (see `limits.rs`).
    pub trusted_proxies: Vec<Cidr>,
    /// The lab's caps on queued games and on what the smaller allowances may ask for in a day.
    pub lab_quota: LabQuota,
    /// "Ask Claude" (`advisor/`): where the sidecar is, and who may use the server's subscription.
    pub advisor: AdvisorConfig,
    /// Forge as a second Lab engine (`lab/forge.rs`): where its worker container is.
    pub forge: ForgeConfig,
    /// Yama's public address, as people and Claude's connectors reach it (YAMA_PUBLIC_URL, e.g.
    /// `https://yama.ing`): an origin, with no path or trailing slash. OAuth sign-in for
    /// the tools (`oauth/`) is off without it. Its issuer, endpoints and the `/mcp` resource are
    /// built from this, never from a request's Host header.
    pub public_url: Option<String>,
    /// Hosts an OAuth app may send people back to over https (YAMA_OAUTH_REDIRECT_HOSTS,
    /// comma-separated; `DEFAULT_OAUTH_REDIRECT_HOSTS` when unset). Loopback `http` redirects
    /// are always allowed; everything else is refused at registration (`oauth/redirect.rs`).
    pub oauth_redirect_hosts: Vec<String>,
    /// The tokens OpenAI's and Google's app directories check this address with
    /// (YAMA_OPENAI_APPS_CHALLENGE, YAMA_GOOGLE_CONNECTED_APPS; `directory_proofs.rs`).
    pub openai_apps_challenge: Option<String>,
    pub google_connected_apps: Option<String>,
    /// Requests slower than this many milliseconds are logged as warnings and listed in Admin,
    /// Server (YAMA_SLOW_REQUEST_MS, default 500; `perf.rs`).
    pub slow_request_ms: u64,
    /// SQL statements slower than this many milliseconds are logged as warnings and listed there
    /// too (YAMA_SLOW_QUERY_MS, default 200).
    pub slow_query_ms: u64,
    /// Nothing reaches an outside service (YAMA_OFFLINE=1; for a local copy of production's data,
    /// scripts/dev-local.sh). The background imports, deck checks, the Forge worker, Google and
    /// Cloudflare Access sign-in and the advisor's health check are off whatever their own settings
    /// say, and what a request would fetch (a card preview, the scanner's files, an
    /// MTGJSON precon list, a store check, Ask Claude, the research tools, a deck link) answers
    /// "unavailable offline" instead (`error::offline`).
    pub offline: bool,
    /// Archidekt links (`archidekt.rs`): Archidekt's API, where a deck page sends the deck to its
    /// owner's own Archidekt account for a link (YAMA_ARCHIDEKT_API, default
    /// `https://archidekt.com/api`; a test points it at a stand-in). `None` turns the feature off
    /// (YAMA_ARCHIDEKT=0). It also needs YAMA_ADVISOR_KEY_SECRET, which encrypts the sign-ins.
    pub archidekt_api: Option<String>,
    /// WebRTC ICE server list for Tabletop rooms (`YAMA_ICE_SERVERS_JSON`, JSON array of
    /// RTCIceServer objects; defaults to Cloudflare and Google public STUN servers).
    pub ice_servers: serde_json::Value,
}

pub fn default_ice_servers() -> serde_json::Value {
    serde_json::json!([{ "urls": ["stun:stun.cloudflare.com:3478", "stun:stun.l.google.com:19302"] }])
}

/// The https hosts OAuth apps may redirect to when YAMA_OAUTH_REDIRECT_HOSTS isn't set:
/// Claude's connectors, OpenAI's ChatGPT/Codex plugin connection flow, and Gemini's custom apps
/// (Google's account-linking hosts, on which only its callback paths are taken).
/// Native clients can also use a loopback callback (see oauth::redirect).
pub const DEFAULT_OAUTH_REDIRECT_HOSTS: [&str; 6] = [
    "claude.ai",
    "claude.com",
    "chatgpt.com",
    "oauth-redirect.googleusercontent.com",
    "oauth-redirect-sandbox.googleusercontent.com",
    "oauth-redirect-test.googleusercontent.com",
];

/// A directory's token from the environment: printable, on one line, and short, or a startup error.
fn directory_token(key: &str) -> anyhow::Result<Option<String>> {
    let Some(token) = std::env::var(key).ok().map(|v| v.trim().to_string()).filter(|v| !v.is_empty()) else { return Ok(None) };
    anyhow::ensure!(token.len() <= 1000 && token.bytes().all(|b| (0x20..0x7f).contains(&b)), "{key} must be the directory's token: one line of plain text, at most 1,000 characters");
    Ok(Some(token))
}

/// YAMA_PUBLIC_URL as an origin (`https://host[:port]`, lower case, no default port), or why not.
pub fn public_origin(raw: &str) -> anyhow::Result<String> {
    let parsed = url::Url::parse(raw.trim()).map_err(|e| anyhow::anyhow!("YAMA_PUBLIC_URL {raw:?} isn't a URL: {e}"))?;
    anyhow::ensure!(matches!(parsed.scheme(), "https" | "http"), "YAMA_PUBLIC_URL must start with https:// (or http:// for local testing)");
    anyhow::ensure!(parsed.host_str().is_some_and(|h| !h.is_empty()), "YAMA_PUBLIC_URL has no host");
    anyhow::ensure!(
        matches!(parsed.path(), "" | "/") && parsed.query().is_none() && parsed.fragment().is_none() && parsed.username().is_empty() && parsed.password().is_none(),
        "YAMA_PUBLIC_URL must be just the address, like https://yama.ing (no path, query or login)"
    );
    Ok(parsed.origin().ascii_serialization())
}

/// The Forge worker's settings. Forge runs are off unless both are set.
#[derive(Clone, Debug, Default)]
pub struct ForgeConfig {
    /// The worker's address on the private Docker network (YAMA_FORGE_URL, e.g.
    /// `http://yama-forge:8791`).
    pub url: Option<String>,
    /// Shared with the worker as FORGE_SECRET (YAMA_FORGE_SECRET, at least 32 characters).
    pub secret: Option<String>,
}

impl ForgeConfig {
    pub fn enabled(&self) -> bool {
        self.url.is_some() && self.secret.is_some()
    }
}

/// The advisor's settings. The advisor is off unless both `url` and `secret` are set.
#[derive(Clone, Debug)]
pub struct AdvisorConfig {
    /// The sidecar's address on the private Docker network (YAMA_ADVISOR_URL, e.g.
    /// `http://yama-advisor:8790`).
    pub url: Option<String>,
    /// Shared with the sidecar as ADVISOR_SECRET (YAMA_ADVISOR_SECRET, at least 32 characters).
    pub secret: Option<String>,
    /// Accounts that may use the server's Claude subscription (YAMA_ADVISOR_SUBSCRIPTION_EMAILS,
    /// comma-separated; empty by default). Anthropic doesn't allow sharing one person's
    /// subscription with other people, so this is the subscription owner's own account(s) only.
    pub subscription_emails: Vec<String>,
    /// Encrypts users' own API keys at rest (YAMA_ADVISOR_KEY_SECRET, at least 32 characters).
    /// Without it nobody can save a key, so only subscription accounts can ask.
    pub key_secret: Option<String>,
    /// Where the sidecar reaches Yama's tools for Claude (`mcp/`), on the same private network
    /// (YAMA_ADVISOR_TOOLS_URL, e.g. `http://yama:8787/mcp`). Without it Ask Claude answers from
    /// the context alone, with no tools.
    pub tools_url: Option<String>,
    /// The shared API key (`advisor/shared.rs`): the most its questions may cost together in one
    /// calendar month, UTC, in USD (YAMA_ADVISOR_SHARED_MONTHLY_USD, default 10). The key itself is
    /// only in the sidecar; 0 pauses shared questions.
    pub shared_monthly_usd: f64,
    /// Models a shared-key question may use (YAMA_ADVISOR_SHARED_MODELS, comma-separated ids from
    /// `advisor::MODELS`; default Haiku only, the cheapest).
    pub shared_models: Vec<String>,
    /// Whose key it is, for "On Bryan's shared key" (YAMA_ADVISOR_SHARED_OWNER_NAME). Without it,
    /// the display name of the admin who granted the account.
    pub shared_owner_name: Option<String>,
}

impl Default for AdvisorConfig {
    fn default() -> Self {
        Self {
            url: None,
            secret: None,
            subscription_emails: vec![],
            key_secret: None,
            tools_url: None,
            shared_monthly_usd: 10.0,
            shared_models: vec![crate::advisor::DEFAULT_MODEL.to_string()],
            shared_owner_name: None,
        }
    }
}

impl AdvisorConfig {
    pub fn enabled(&self) -> bool {
        self.url.is_some() && self.secret.is_some()
    }
}

/// YAMA_ADVISOR_SHARED_MODELS: model ids the advisor offers, or Haiku alone when unset.
pub(crate) fn shared_models(raw: Option<&str>) -> anyhow::Result<Vec<String>> {
    let ids: Vec<String> = raw.unwrap_or_default().split(',').map(|s| s.trim().to_lowercase()).filter(|s| !s.is_empty()).collect();
    if ids.is_empty() {
        return Ok(vec![crate::advisor::DEFAULT_MODEL.to_string()]);
    }
    for id in &ids {
        anyhow::ensure!(
            crate::advisor::MODELS.iter().any(|(m, ..)| m == id),
            "YAMA_ADVISOR_SHARED_MODELS: {id:?} isn't one of {}",
            crate::advisor::MODELS.iter().map(|m| m.0).collect::<Vec<_>>().join(", ")
        );
    }
    Ok(ids)
}

/// YAMA_ADVISOR_SHARED_MONTHLY_USD: dollars, at least 0, or 10 when unset.
pub(crate) fn monthly_usd(raw: Option<&str>) -> anyhow::Result<f64> {
    match raw.map(str::trim).filter(|s| !s.is_empty()) {
        None => Ok(10.0),
        Some(v) => {
            let n: f64 = v.trim_start_matches('$').parse().with_context(|| format!("YAMA_ADVISOR_SHARED_MONTHLY_USD {v:?} must be a number of dollars"))?;
            anyhow::ensure!(n.is_finite() && n >= 0.0, "YAMA_ADVISOR_SHARED_MONTHLY_USD can't be negative");
            Ok(n)
        }
    }
}

/// How much of the lab anyone but an admin may take. Admins have no caps.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct LabQuota {
    /// Most games waiting or playing at once for everyone but admins together
    /// (YAMA_LAB_QUEUE_GAMES, default 2,000).
    pub queue_games: i64,
    /// Most of those from accounts on the standard or short allowance, together
    /// (YAMA_LAB_OPEN_QUEUE_GAMES, default 400).
    pub open_queue_games: i64,
    /// Games a power user on the standard allowance (signed up with Google, no invite) may ask
    /// for in 24 hours (YAMA_LAB_OPEN_DAILY_GAMES, default 300: three 100-game runs).
    pub open_daily_games: i64,
    /// Games an account that isn't a power user may ask for in 24 hours
    /// (YAMA_LAB_SHORT_DAILY_GAMES, default 20: one short run; 0 gives those accounts none).
    pub short_daily_games: i64,
}

impl Default for LabQuota {
    fn default() -> Self {
        Self { queue_games: 2_000, open_queue_games: 400, open_daily_games: 300, short_daily_games: 20 }
    }
}

impl Config {
    pub fn from_env() -> anyhow::Result<Self> {
        let _ = dotenv_file(".env");
        let list = |key: &str| -> Vec<String> {
            std::env::var(key)
                .unwrap_or_default()
                .split(',')
                .map(|s| s.trim().to_lowercase())
                .filter(|s| !s.is_empty())
                .collect()
        };
        let flag = |key: &str| matches!(std::env::var(key).as_deref(), Ok("1" | "true" | "yes"));
        let off = |key: &str| matches!(std::env::var(key).as_deref(), Ok("0" | "false" | "no"));
        let number = |key: &str, default: i64| -> anyhow::Result<i64> {
            match std::env::var(key) {
                Ok(v) if !v.trim().is_empty() => {
                    let n: i64 = v.trim().parse().with_context(|| format!("{key} {v:?} must be a whole number"))?;
                    anyhow::ensure!(n >= 0, "{key} can't be negative");
                    Ok(n)
                }
                _ => Ok(default),
            }
        };
        let trusted_proxies = std::env::var("YAMA_TRUSTED_PROXIES")
            .unwrap_or_default()
            .split(',')
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| Cidr::parse(s).map_err(|e| anyhow::anyhow!("YAMA_TRUSTED_PROXIES: {e}")))
            .collect::<anyhow::Result<Vec<_>>>()?;
        let defaults = LabQuota::default();
        let lab_quota = LabQuota {
            queue_games: number("YAMA_LAB_QUEUE_GAMES", defaults.queue_games)?,
            open_queue_games: number("YAMA_LAB_OPEN_QUEUE_GAMES", defaults.open_queue_games)?,
            open_daily_games: number("YAMA_LAB_OPEN_DAILY_GAMES", defaults.open_daily_games)?,
            short_daily_games: number("YAMA_LAB_SHORT_DAILY_GAMES", defaults.short_daily_games)?,
        };
        let data_dir = PathBuf::from(std::env::var("YAMA_DATA_DIR").unwrap_or_else(|_| "data".into()));
        std::fs::create_dir_all(&data_dir).with_context(|| format!("creating {}", data_dir.display()))?;
        let engine_card_data = std::env::var("YAMA_ENGINE_CARD_DATA")
            .map(PathBuf::from)
            .unwrap_or_else(|_| data_dir.join("engine/card-data-7d6f7bdc1ae02a2c.json"));
        let bind = std::env::var("YAMA_BIND").unwrap_or_else(|_| "127.0.0.1:8787".into());
        // Dev login lets anyone in as anyone, so it only works on a server only this machine can reach.
        let loopback = bind.parse::<std::net::SocketAddr>().is_ok_and(|a| a.ip().is_loopback());
        let dev_login = flag("YAMA_DEV_LOGIN") && {
            if !loopback {
                eprintln!("YAMA_DEV_LOGIN ignored: YAMA_BIND {bind} is reachable from other machines. Use `yama-server user add` instead.");
            }
            loopback
        };
        let secret = |key: &str| -> anyhow::Result<Option<String>> {
            match std::env::var(key) {
                Ok(v) if !v.trim().is_empty() => {
                    anyhow::ensure!(v.trim().len() >= 32, "{key} must be at least 32 characters (try `openssl rand -hex 32`)");
                    Ok(Some(v.trim().to_string()))
                }
                _ => Ok(None),
            }
        };
        let advisor = AdvisorConfig {
            url: std::env::var("YAMA_ADVISOR_URL").ok().map(|s| s.trim().trim_end_matches('/').to_string()).filter(|s| !s.is_empty()),
            secret: secret("YAMA_ADVISOR_SECRET")?,
            subscription_emails: list("YAMA_ADVISOR_SUBSCRIPTION_EMAILS"),
            shared_monthly_usd: monthly_usd(std::env::var("YAMA_ADVISOR_SHARED_MONTHLY_USD").ok().as_deref())?,
            shared_models: shared_models(std::env::var("YAMA_ADVISOR_SHARED_MODELS").ok().as_deref())?,
            shared_owner_name: std::env::var("YAMA_ADVISOR_SHARED_OWNER_NAME").ok().map(|s| s.trim().to_string()).filter(|s| !s.is_empty()),
            key_secret: secret("YAMA_ADVISOR_KEY_SECRET")?,
            tools_url: std::env::var("YAMA_ADVISOR_TOOLS_URL").ok().map(|s| s.trim().to_string()).filter(|s| s.starts_with("http://") || s.starts_with("https://")),
        };
        let public_url = match std::env::var("YAMA_PUBLIC_URL") {
            Ok(v) if !v.trim().is_empty() => Some(public_origin(&v)?),
            _ => None,
        };
        // Unset means the default; set but empty means loopback redirects only.
        let oauth_redirect_hosts = match std::env::var("YAMA_OAUTH_REDIRECT_HOSTS") {
            Ok(_) => list("YAMA_OAUTH_REDIRECT_HOSTS"),
            Err(_) => DEFAULT_OAUTH_REDIRECT_HOSTS.iter().map(|h| h.to_string()).collect(),
        };
        let forge = ForgeConfig {
            url: std::env::var("YAMA_FORGE_URL").ok().map(|s| s.trim().trim_end_matches('/').to_string()).filter(|s| s.starts_with("http://") || s.starts_with("https://")),
            secret: secret("YAMA_FORGE_SECRET")?,
        };
        let ice_servers = match std::env::var("YAMA_ICE_SERVERS_JSON") {
            Ok(v) if !v.trim().is_empty() => {
                let parsed: serde_json::Value = serde_json::from_str(v.trim()).context("YAMA_ICE_SERVERS_JSON must be valid JSON")?;
                anyhow::ensure!(parsed.is_array(), "YAMA_ICE_SERVERS_JSON must be a JSON array");
                parsed
            }
            _ => default_ice_servers(),
        };
        Ok(Self {
            database_url: std::env::var("DATABASE_URL")
                .unwrap_or_else(|_| format!("sqlite://{}/yama.db", data_dir.display())),
            bind,
            web_dist: std::env::var("YAMA_WEB_DIST").ok().map(PathBuf::from),
            board_dist: std::env::var("YAMA_BOARD_DIST").ok().map(PathBuf::from).filter(|d| board_matches_engine(d)),
            // Client IDs are case-sensitive; don't lowercase them.
            google_client_ids: std::env::var("YAMA_GOOGLE_CLIENT_IDS")
                .unwrap_or_default()
                .split(',')
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .collect(),
            admin_emails: list("YAMA_ADMIN_EMAILS"),
            dev_login,
            data_dir,
            secure_cookies: flag("YAMA_SECURE_COOKIES"),
            cors_origins: list("YAMA_CORS_ORIGINS"),
            auto_import: flag("YAMA_AUTO_IMPORT") && !flag("YAMA_OFFLINE"),
            deck_checks: !off("YAMA_DECK_CHECKS") && !flag("YAMA_OFFLINE"),
            ai_combos: !off("YAMA_AI_COMBOS"),
            scan_supplement: !off("YAMA_SCAN_SUPPLEMENT"),
            scan_looks: !off("YAMA_SCAN_LOOKS"),
            scan_mpc: !off("YAMA_SCAN_MPC"),
            scan_query_model: !off("YAMA_SCAN_QUERY_MODEL"),
            scan_withdrawn: list("YAMA_SCAN_WITHDRAW"),
            scan_photos_min_free: match std::env::var("YAMA_SCAN_PHOTOS_MIN_FREE_GB") {
                Ok(v) if !v.trim().is_empty() => v.trim().parse::<u64>().with_context(|| format!("YAMA_SCAN_PHOTOS_MIN_FREE_GB {v:?} must be a whole number"))?.saturating_mul(1 << 30),
                _ => 50 << 30,
            },
            mythic_bridge: flag("YAMA_MYTHIC_BRIDGE"),
            engine_card_data: Some(engine_card_data),
            cf_access_team: std::env::var("YAMA_CF_ACCESS_TEAM").ok().filter(|s| !s.is_empty()),
            cf_access_aud: std::env::var("YAMA_CF_ACCESS_AUD").ok().filter(|s| !s.is_empty()),
            lab_threads: match std::env::var("YAMA_LAB_THREADS") {
                Ok(v) if !v.trim().is_empty() => v.trim().parse().with_context(|| format!("YAMA_LAB_THREADS {v:?} must be a whole number"))?,
                _ => 1,
            },
            open_signup: flag("YAMA_OPEN_SIGNUP"),
            password_login: !off("YAMA_PASSWORD_LOGIN"),
            guest_mode: !off("YAMA_GUEST_MODE"),
            turnstile: match (std::env::var("YAMA_TURNSTILE_SITE_KEY"), std::env::var("YAMA_TURNSTILE_SECRET")) {
                (Ok(site_key), Ok(secret)) if !site_key.trim().is_empty() && !secret.trim().is_empty() => {
                    Some(Turnstile { site_key: site_key.trim().into(), secret: secret.trim().into() })
                }
                _ => None,
            },
            trusted_proxies,
            lab_quota,
            advisor,
            forge,
            public_url,
            oauth_redirect_hosts,
            openai_apps_challenge: directory_token("YAMA_OPENAI_APPS_CHALLENGE")?,
            google_connected_apps: directory_token("YAMA_GOOGLE_CONNECTED_APPS")?,
            slow_request_ms: number("YAMA_SLOW_REQUEST_MS", crate::perf::SLOW_REQUEST_MS as i64)? as u64,
            slow_query_ms: number("YAMA_SLOW_QUERY_MS", crate::perf::SLOW_QUERY_MS as i64)? as u64,
            offline: flag("YAMA_OFFLINE"),
            archidekt_api: if off("YAMA_ARCHIDEKT") {
                None
            } else {
                Some(std::env::var("YAMA_ARCHIDEKT_API").ok().map(|s| s.trim().trim_end_matches('/').to_string()).filter(|s| s.starts_with("https://") || s.starts_with("http://")).unwrap_or_else(|| "https://archidekt.com/api".into()))
            },
            ice_servers,
        })
    }
}

/// A cached board from an earlier engine revision must not be offered to players.
fn board_matches_engine(dir: &std::path::Path) -> bool {
    if !dir.join("index.html").is_file() {
        return false;
    }
    let revision = std::fs::read(dir.join("yama-board.json"))
        .ok()
        .and_then(|bytes| serde_json::from_slice::<serde_json::Value>(&bytes).ok());
    let matches = revision.as_ref().and_then(|v| v.get("phase_revision")).and_then(|v| v.as_str())
        == Some(include_str!("../../deploy/phase-rev").trim());
    if !matches {
        tracing::warn!(path = %dir.display(), "ignoring Phase board built for a different or unknown engine revision");
    }
    matches
}

#[cfg(test)]
mod board_tests {
    use super::*;

    #[test]
    fn a_board_needs_the_servers_exact_engine_revision() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("index.html"), "board").unwrap();
        assert!(!board_matches_engine(dir.path()));
        let marker = dir.path().join("yama-board.json");
        std::fs::write(&marker, "broken").unwrap();
        assert!(!board_matches_engine(dir.path()));
        std::fs::write(&marker, r#"{"phase_revision":"old"}"#).unwrap();
        assert!(!board_matches_engine(dir.path()));
        std::fs::write(&marker, serde_json::to_vec(&serde_json::json!({
            "phase_revision": include_str!("../../deploy/phase-rev").trim(),
        })).unwrap()).unwrap();
        assert!(board_matches_engine(dir.path()));
    }
}

/// Minimal `.env` loader: KEY=VALUE lines, `#` comments, existing env wins.
fn dotenv_file(path: &str) -> std::io::Result<()> {
    let text = std::fs::read_to_string(path)?;
    for line in text.lines() {
        let line = line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        if let Some((k, v)) = line.split_once('=') {
            let (k, v) = (k.trim(), v.trim().trim_matches('"'));
            if std::env::var_os(k).is_none() {
                // SAFETY: called once at startup before any other threads read the environment.
                unsafe { std::env::set_var(k, v) };
            }
        }
    }
    Ok(())
}
