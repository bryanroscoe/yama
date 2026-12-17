//! Limits that keep one account (or one address) from wearing out what everyone shares, written
//! for open sign-up (YAMA_OPEN_SIGNUP): an in-memory rate limiter, the client's address for
//! per-address limits, and the limits themselves.
//!
//! **Which address counts.** The TCP peer, unless the peer is a trusted proxy
//! (YAMA_TRUSTED_PROXIES), in which case Cloudflare's `CF-Connecting-IP` header. On saget the
//! public route is the Cloudflare tunnel: its connector (`novalyst-cloudflared`) reaches Yama over
//! the `novalyst_default` Docker network, so Bryan sets YAMA_TRUSTED_PROXIES to that network's
//! range. Cloudflare writes `CF-Connecting-IP` itself and replaces any value a visitor sends, so a
//! request that came through the tunnel carries the visitor's real address. A request from
//! anywhere else (the LAN port, which Docker hands over with the LAN client's own address, or a
//! peer outside the list) could carry any header, so the header is ignored and the peer counts.
//! With no list, every tunnel request counts as the connector's address; the first such request
//! logs a warning saying so. IPv6 addresses count by their /64, which one home or server holds
//! whole, so walking through a /64 doesn't give fresh attempts.
//!
//! The limiter is per process and forgets everything on restart, which is fine for slowing down
//! guessing and scripted floods. It is not a quota; lasting allowances (the lab's daily games, open
//! online games) are counted in the database where they're enforced.

use crate::auth::User;
use crate::error::{AppError, AppResult};
use crate::routes::AppState;
use axum::extract::{ConnectInfo, FromRequestParts};
use axum::http::request::Parts;
use std::collections::{HashMap, VecDeque};
use std::convert::Infallible;
use std::net::{IpAddr, Ipv6Addr, SocketAddr};
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

const MINUTE: Duration = Duration::from_secs(60);
const DAY: Duration = Duration::from_secs(24 * 60 * 60);

/// Sign-in attempts (Google and password together), per address and per email.
pub const SIGN_IN_ATTEMPTS: usize = 10;
pub const SIGN_IN_WINDOW: Duration = Duration::from_secs(10 * 60);
/// New open sign-up accounts per address per day, and from everywhere per hour.
pub const NEW_ACCOUNTS_PER_ADDRESS: usize = 3;
pub const NEW_ACCOUNTS_PER_HOUR: usize = 60;

/// Tool calls on `/mcp` one account may make in a minute, and in a day when it joined through
/// open sign-up (docs/mcp-design.md, Limits).
pub const MCP_CALLS_PER_MINUTE: usize = 120;
pub const MCP_CALLS_PER_DAY: usize = 200;

/// Keys kept before stale ones are swept out.
/// Adds and removes on one account's wish list in ten minutes: room to add a whole deck's
/// missing cards one press at a time, twice over.
pub const WISH_WRITES: usize = 240;
/// Recent collection scan lookups (`GET /api/collection/recent`), per account per minute,
/// and how many may run at the same time per account and across the whole server.
pub const COLLECTION_RECENT_PER_MINUTE: usize = 60;
pub const COLLECTION_RECENT_PER_USER: usize = 2;
pub const COLLECTION_RECENT_GLOBAL: usize = 4;
const SWEEP_AT: usize = 10_000;

/// A sliding-window counter: at most `max` hits per key in any `window`. A refused hit isn't
/// counted, so hammering while refused doesn't push the wait back.
pub struct RateLimiter {
    /// What is counted, for the message: "sign-in attempts".
    what: &'static str,
    max: usize,
    window: Duration,
    hits: Mutex<HashMap<String, VecDeque<Instant>>>,
}

impl RateLimiter {
    pub fn new(what: &'static str, max: usize, window: Duration) -> Self {
        Self { what, max, window, hits: Mutex::new(HashMap::new()) }
    }

    /// Count a hit for `key`, or refuse it with a 429 that says how long to wait.
    pub fn check(&self, key: &str) -> AppResult<()> {
        self.check_at(key, Instant::now(), true)
    }

    /// Count a hit for `key` that has already happened, whatever the count: for something
    /// checked with `allows` beforehand and counted only once it really happened.
    pub fn record(&self, key: &str) {
        let mut hits = self.hits.lock().unwrap_or_else(|e| e.into_inner());
        hits.entry(key.to_string()).or_default().push_back(Instant::now());
    }

    /// Whether a hit for `key` would be allowed, without counting it: for checking several
    /// limits before counting any (`record` or `check` once all allow), so one refusal doesn't use up
    /// another's allowance.
    pub fn allows(&self, key: &str) -> AppResult<()> {
        self.check_at(key, Instant::now(), false)
    }

    /// Hits counted for `key` in the window that ends now, without counting one: for showing
    /// what is left of an allowance.
    pub fn used(&self, key: &str) -> usize {
        let now = Instant::now();
        let hits = self.hits.lock().unwrap_or_else(|e| e.into_inner());
        hits.get(key).map_or(0, |q| q.iter().filter(|t| now.saturating_duration_since(**t) < self.window).count())
    }

    /// Per-account limits leave admins out.
    pub fn check_user(&self, user: &User) -> AppResult<()> {
        if user.is_admin { Ok(()) } else { self.check(&user.id) }
    }

    /// `n` hits at once for an account (admins left out): all counted, or none and a 429, checked
    /// and counted under one lock, so two requests at once can't both spend what's left.
    pub fn check_user_n(&self, user: &User, n: usize) -> AppResult<()> {
        if user.is_admin || n == 0 {
            return Ok(());
        }
        let now = Instant::now();
        let mut hits = self.hits.lock().unwrap_or_else(|e| e.into_inner());
        let q = hits.entry(user.id.clone()).or_default();
        while q.front().is_some_and(|t| now.saturating_duration_since(*t) >= self.window) {
            q.pop_front();
        }
        if q.len() + n > self.max {
            let wait = q.front().map_or(self.window, |t| self.window.saturating_sub(now.saturating_duration_since(*t)));
            return Err(AppError::TooManyRequests {
                message: format!("That needs {n} of your {} {} in {} minutes; try again in {} minutes or with fewer cards.", self.max, self.what, self.window.as_secs() / 60, wait.as_secs().div_ceil(60).max(1)),
                retry_after: wait.as_secs().max(1),
            });
        }
        q.extend(std::iter::repeat_n(now, n));
        Ok(())
    }

    fn check_at(&self, key: &str, now: Instant, count: bool) -> AppResult<()> {
        let mut hits = self.hits.lock().unwrap_or_else(|e| e.into_inner());
        if hits.len() >= SWEEP_AT {
            let window = self.window;
            hits.retain(|_, q| q.back().is_some_and(|t| now.saturating_duration_since(*t) < window));
        }
        let q = hits.entry(key.to_string()).or_default();
        while q.front().is_some_and(|t| now.saturating_duration_since(*t) >= self.window) {
            q.pop_front();
        }
        if q.len() >= self.max {
            let wait = self.window.saturating_sub(now.saturating_duration_since(q[0]));
            return Err(AppError::TooManyRequests {
                message: format!("Too many {}. Try again in {}.", self.what, wait_text(wait)),
                retry_after: wait.as_secs().max(1),
            });
        }
        if count {
            q.push_back(now);
        }
        Ok(())
    }
}

/// Bounds how many expensive reads run at the same time — per key and across the whole server —
/// using a short sync lock and an RAII permit that releases on drop (including early cancellation
/// or panic).
pub struct InFlightGate {
    what: &'static str,
    per_key: usize,
    global: usize,
    state: Mutex<InFlightState>,
}

#[derive(Default)]
struct InFlightState {
    total: usize,
    by_key: HashMap<String, usize>,
}

pub struct InFlightPermit<'a> {
    gate: &'a InFlightGate,
    key: String,
}

impl Drop for InFlightPermit<'_> {
    fn drop(&mut self) {
        let mut s = self.gate.state.lock().unwrap_or_else(|e| e.into_inner());
        s.total = s.total.saturating_sub(1);
        if let Some(n) = s.by_key.get_mut(&self.key) {
            *n = n.saturating_sub(1);
            if *n == 0 {
                s.by_key.remove(&self.key);
            }
        }
    }
}

impl InFlightGate {
    pub fn new(what: &'static str, per_key: usize, global: usize) -> Self {
        Self { what, per_key, global, state: Mutex::new(InFlightState::default()) }
    }

    pub fn try_enter(&self, key: &str) -> AppResult<InFlightPermit<'_>> {
        let mut s = self.state.lock().unwrap_or_else(|e| e.into_inner());
        let mine = s.by_key.get(key).copied().unwrap_or(0);
        if mine >= self.per_key || s.total >= self.global {
            return Err(AppError::TooManyRequests {
                message: format!("Too many {} at once. Try again in a moment.", self.what),
                retry_after: 1,
            });
        }
        s.total += 1;
        *s.by_key.entry(key.to_string()).or_insert(0) += 1;
        Ok(InFlightPermit { gate: self, key: key.to_string() })
    }
}

pub(crate) fn wait_text(wait: Duration) -> String {
    match wait.as_secs() {
        0..=59 => "under a minute".into(),
        60..=119 => "a minute".into(),
        s @ 120..=7199 => format!("{} minutes", s.div_ceil(60)),
        s => format!("{} hours", s.div_ceil(3600)),
    }
}

/// Every rate limit, shared by the whole server (`AppState::limits`). Per-account limits leave
/// admins out; they are set well above what a person at a screen does, so only scripts meet them.
pub struct Limits {
    /// Public precon reference reads, per client address (including signed-in visitors).
    pub public_precons: RateLimiter,
    /// Google and password sign-in, per client address.
    pub sign_in_address: RateLimiter,
    /// Google and password sign-in, per email (password guessing on one account).
    pub sign_in_email: RateLimiter,
    /// `/api/cards/search`, per account.
    pub search: RateLimiter,
    /// `/api/guest/cards/search`: commander lookups from the life counter without an account,
    /// per client address.
    pub guest_search: RateLimiter,
    /// `/api/public/deck-check`: a pasted list checked without an account (`list_check.rs`), per
    /// client address. Someone editing a list checks it again with each change; a script checks
    /// hundreds.
    pub public_deck_checks: RateLimiter,
    /// The same checks from everywhere together, so a flood from many addresses (or past the bot
    /// check, which lets a request with an `Authorization` header through) still stops.
    pub public_deck_checks_all: RateLimiter,
    /// New accounts through open sign-up, per client address: a person makes one, a script many.
    pub new_accounts_address: RateLimiter,
    /// New accounts through open sign-up from everywhere together, so a flood from many addresses
    /// still stops (invited people are never counted or refused).
    pub new_accounts: RateLimiter,
    /// Held while one sign-up checks both new-account limits, makes the account and counts it,
    /// so sign-ups arriving together can't all pass the checks before any is counted.
    pub new_account_gate: tokio::sync::Mutex<()>,
    /// `/api/cards/autocomplete`, per account (it runs while someone types).
    pub autocomplete: RateLimiter,
    /// Player searches by handle and their public decks (Log a game, New game), per account.
    pub people: RateLimiter,
    /// The 5 MB offline card bundle, per account.
    pub offline_cards: RateLimiter,
    /// Joining a playgroup or an online game by code, right or wrong, per account: a 6-letter
    /// code can't be found by guessing at this pace.
    pub join_codes: RateLimiter,
    /// New playgroups, guests, renames and new join codes, per account.
    pub playgroup_writes: RateLimiter,
    /// Changes to your own account's details (the name you go by), per account.
    pub profile_writes: RateLimiter,
    /// Mythic Tools CSV, collection and plan file imports, per account.
    pub imports: RateLimiter,
    /// Previews of a collection import (collection/import.rs), per account. The page previews
    /// again on each change and nothing is written, so this allows more than `imports`.
    pub collection_previews: RateLimiter,
    /// Collection changes (batches of ops, and making, renaming and deleting containers), per
    /// account. A scanning session sends a batch per card, so this allows one a second.
    pub collection_writes: RateLimiter,
    /// Recent scan history reads (`GET /api/collection/recent`), per account.
    pub collection_recent: RateLimiter,
    /// Concurrent recent scan history replays, per account and server-wide.
    pub collection_recent_in_flight: InFlightGate,
    /// Checklist ticks (checklists.rs), per account: batches from a device's outbox, one a second.
    pub checklist_marks: RateLimiter,
    /// Scan photos kept for improving the scanner (scan_samples.rs), per account: one per card the
    /// scanner names, and a label change when the person answers later. One a second, as for
    /// collection changes: a box scanned with Keep going names a card every two or three seconds
    /// (Bryan, 22 Nov 2026: 41 cards in four minutes).
    pub scan_samples: RateLimiter,
    /// Scanner diagnostics (scan_diagnostics.rs), per account: one per card the scanner struggled with.
    pub scan_diagnostics: RateLimiter,
    /// Scanner diagnostics' timing records (scan_timings.rs), per account: one per card settled.
    pub scan_timings: RateLimiter,
    /// Scanner speed tests (scan_speed.rs), per account: one per press of Test scanner speed.
    pub scan_speed_tests: RateLimiter,
    /// Mythic Tools bridge game previews and imports, per account (bridges/mythic). The page
    /// previews again on each change, so this allows more than `imports`.
    pub mythic_bridge: RateLimiter,
    /// New decks (pasted, from a precon or from a plan list), saved versions and list previews,
    /// per account (each save also queues a Commander Spellbook check).
    pub deck_writes: RateLimiter,
    /// Table and logged games saved through `POST /api/games`, per account. A phone running a
    /// game sends it again with each batch of taps, so this is set for a flood, not for play.
    pub game_saves: RateLimiter,
    /// Games new to Yama among those, per account (a phone back online may bring a night's worth).
    pub game_creates: RateLimiter,
    /// Copies of shared plans saved to an account ("Save a copy"), per account.
    pub research_copies: RateLimiter,
    /// New online games, per account (each one can start a rules engine thread).
    pub play_creates: RateLimiter,
    /// Questions to the advisor, per account (each one is a Claude request).
    pub advisor: RateLimiter,
    /// New watched all-AI games, per account (each one starts a rules engine thread).
    pub watch_creates: RateLimiter,
    /// Lab runs asked for (new, again, more games) and card-support checks, per account: every
    /// account may ask since 12 Nov 2026, and each request reads decks and asks the engine about
    /// cards before the allowance in `lab/experiments.rs` is counted.
    pub lab_requests: RateLimiter,
    /// OAuth app registrations (`oauth/`), per address: each one stores a client.
    pub oauth_register: RateLimiter,
    /// OAuth token and revocation requests, per address. claude.ai's come from Anthropic's few
    /// addresses, so this is set for a flood, not for one person.
    pub oauth_token: RateLimiter,
    /// Approving or denying an app on the consent page, per account (each yes stores a code).
    pub oauth_approve: RateLimiter,
    /// MPC Autofill image searches for a MakePlayingCards order (mpc.rs), per account.
    pub mpc_images: RateLimiter,
    /// Print project saves and shares (print.rs), per account: the builder saves a second or two after each change.
    pub print_saves: RateLimiter,
    /// Custom proxy card pack imports (print/custom.rs), per account: allows importing a full 1,000-card pack without blocking print autosaves.
    pub custom_card_imports: RateLimiter,
    /// Browser-computed custom proxy card scanner vectors (`PUT /api/scan/custom-embeddings`), per account.
    pub custom_scan_writes: RateLimiter,
    /// The print builder's card and printing lookups (print.rs), per account.
    pub print_lookups: RateLimiter,
    /// Tool calls on `/mcp`, per account: an assistant at work makes a few dozen in a burst, a
    /// loop that never ends makes hundreds.
    pub mcp_calls: RateLimiter,
    /// Tool calls on `/mcp` in a day, for an account that joined through open sign-up
    /// (`User::limited`). Invited accounts and admins have no daily count.
    pub mcp_calls_daily: RateLimiter,
    /// Guest players made from one address in a day (`guests.rs`), counted once Turnstile passed.
    pub new_guests_address: RateLimiter,
    /// Guest players made on the whole server in an hour.
    pub new_guests: RateLimiter,
    /// Guest checks (Turnstile tokens sent to Cloudflare) from one address, passed or not.
    pub guest_checks_address: RateLimiter,
    /// Reports of a shared deck or profile (`moderation.rs`) sent from one address; no account
    /// is needed to send one.
    pub reports_address: RateLimiter,
    /// Reports stored on the whole server in an hour.
    pub reports: RateLimiter,
    /// Cards and sealed products added to or taken off one account's wish list from the page
    /// (`plan/wants.rs`). Every account reaches the list from the Collection tab (12 Nov 2026);
    /// the caps on its size don't stop someone adding and removing without end.
    pub wish_writes: RateLimiter,
    /// Archidekt sign-ins and decks sent there (`archidekt.rs`), per account: each send makes
    /// several requests to Archidekt, which allows about 80 a minute from one address.
    pub archidekt: RateLimiter,
    /// The same from the whole server, which is one address to Archidekt.
    pub archidekt_all: RateLimiter,
    /// New Tabletop video/digital sandbox rooms (`tabletop/`), per client address.
    pub tabletop_rooms: RateLimiter,
    /// Card recognition & lookup calls inside Tabletop rooms (`tabletop/`), per client address.
    pub tabletop_scans: RateLimiter,
}

impl Default for Limits {
    fn default() -> Self {
        Self {
            public_precons: RateLimiter::new("public precon requests", 120, MINUTE),
            sign_in_address: RateLimiter::new("sign-in attempts from this address", SIGN_IN_ATTEMPTS, SIGN_IN_WINDOW),
            sign_in_email: RateLimiter::new("sign-in attempts for this email", SIGN_IN_ATTEMPTS, SIGN_IN_WINDOW),
            search: RateLimiter::new("card searches", 120, MINUTE),
            guest_search: RateLimiter::new("card searches from this address", 60, MINUTE),
            public_deck_checks: RateLimiter::new("deck checks from this address", 40, 10 * MINUTE),
            public_deck_checks_all: RateLimiter::new("deck checks on Yama just now", 1200, 10 * MINUTE),
            new_accounts_address: RateLimiter::new("new accounts from this address", NEW_ACCOUNTS_PER_ADDRESS, DAY),
            new_accounts: RateLimiter::new("new accounts on Yama just now", NEW_ACCOUNTS_PER_HOUR, 60 * MINUTE),
            new_account_gate: tokio::sync::Mutex::new(()),
            autocomplete: RateLimiter::new("card name lookups", 300, MINUTE),
            people: RateLimiter::new("player searches", 120, MINUTE),
            offline_cards: RateLimiter::new("offline card downloads", 10, 60 * MINUTE),
            join_codes: RateLimiter::new("join codes tried", 20, 10 * MINUTE),
            playgroup_writes: RateLimiter::new("playgroup changes", 60, 10 * MINUTE),
            profile_writes: RateLimiter::new("account changes", 30, 10 * MINUTE),
            imports: RateLimiter::new("imports", 60, 60 * MINUTE),
            collection_previews: RateLimiter::new("import previews", 200, 60 * MINUTE),
            collection_writes: RateLimiter::new("collection changes", 600, 10 * MINUTE),
            collection_recent: RateLimiter::new("recent scan lookups", COLLECTION_RECENT_PER_MINUTE, MINUTE),
            collection_recent_in_flight: InFlightGate::new("recent scan lookups", COLLECTION_RECENT_PER_USER, COLLECTION_RECENT_GLOBAL),
            checklist_marks: RateLimiter::new("checklist ticks", 600, 10 * MINUTE),
            scan_samples: RateLimiter::new("scan photos", 600, 10 * MINUTE),
            scan_diagnostics: RateLimiter::new("scanner diagnostics", 200, 60 * MINUTE),
            scan_timings: RateLimiter::new("scanner timings", 2000, 60 * MINUTE),
            scan_speed_tests: RateLimiter::new("scanner speed tests", 30, 60 * MINUTE),
            mythic_bridge: RateLimiter::new("Mythic Tools imports", 200, 60 * MINUTE),
            deck_writes: RateLimiter::new("deck saves", 120, 10 * MINUTE),
            game_saves: RateLimiter::new("game saves", 1200, 10 * MINUTE),
            game_creates: RateLimiter::new("new games", 120, 10 * MINUTE),
            research_copies: RateLimiter::new("saved copies", 30, 10 * MINUTE),
            play_creates: RateLimiter::new("new online games", 30, 60 * MINUTE),
            advisor: RateLimiter::new("questions to Claude", 6, MINUTE),
            watch_creates: RateLimiter::new("new watched games", 30, 60 * MINUTE),
            lab_requests: RateLimiter::new("simulation requests", 120, 10 * MINUTE),
            oauth_register: RateLimiter::new("app registrations from this address", 30, 60 * MINUTE),
            oauth_token: RateLimiter::new("token requests from this address", 300, 10 * MINUTE),
            oauth_approve: RateLimiter::new("app sign-ins", 30, 10 * MINUTE),
            mpc_images: RateLimiter::new("print image searches", 30, 10 * MINUTE),
            print_saves: RateLimiter::new("print project saves", 600, 10 * MINUTE),
            custom_card_imports: RateLimiter::new("custom card pack imports", 1200, 10 * MINUTE),
            custom_scan_writes: RateLimiter::new("custom scanner vector saves", 120, 10 * MINUTE),
            print_lookups: RateLimiter::new("print card lookups", 300, 10 * MINUTE),
            mcp_calls: RateLimiter::new("tool calls", MCP_CALLS_PER_MINUTE, MINUTE),
            mcp_calls_daily: RateLimiter::new("tool calls today", MCP_CALLS_PER_DAY, DAY),
            new_guests_address: RateLimiter::new("guest games from this address today", 6, DAY),
            new_guests: RateLimiter::new("guest players on Yama just now", 60, 60 * MINUTE),
            guest_checks_address: RateLimiter::new("tries to start as a guest from this address", 20, 60 * MINUTE),
            reports_address: RateLimiter::new("reports from this address", 5, 60 * MINUTE),
            reports: RateLimiter::new("reports on Yama just now", 120, 60 * MINUTE),
            wish_writes: RateLimiter::new("wish list changes", WISH_WRITES, 10 * MINUTE),
            archidekt: RateLimiter::new("Archidekt requests", 10, 10 * MINUTE),
            archidekt_all: RateLimiter::new("Archidekt requests on Yama just now", 10, MINUTE),
            tabletop_rooms: RateLimiter::new("new tabletop rooms", 30, 60 * MINUTE),
            tabletop_scans: RateLimiter::new("card lookups", 240, MINUTE),
        }
    }
}

// ── client address ──────────────────────────────────────────────────────────

/// An address or a CIDR range, for YAMA_TRUSTED_PROXIES.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Cidr {
    net: IpAddr,
    prefix: u8,
}

impl Cidr {
    /// `172.18.0.0/16`, `10.0.0.5` (a /32), `fd00::/8`.
    pub fn parse(s: &str) -> Result<Self, String> {
        let (addr, prefix) = match s.split_once('/') {
            Some((a, p)) => (a, Some(p)),
            None => (s, None),
        };
        let net: IpAddr = addr.trim().parse().map_err(|_| format!("{s:?} isn't an IP address or range"))?;
        let net = net.to_canonical();
        let max = if net.is_ipv4() { 32 } else { 128 };
        let prefix = match prefix {
            Some(p) => p.trim().parse::<u8>().ok().filter(|p| *p <= max).ok_or_else(|| format!("{s:?} has a bad prefix length"))?,
            None => max,
        };
        Ok(Self { net, prefix })
    }

    pub fn contains(&self, ip: IpAddr) -> bool {
        match (self.net, ip.to_canonical()) {
            (IpAddr::V4(net), IpAddr::V4(ip)) => {
                let mask = if self.prefix == 0 { 0 } else { u32::MAX << (32 - self.prefix) };
                u32::from(net) & mask == u32::from(ip) & mask
            }
            (IpAddr::V6(net), IpAddr::V6(ip)) => {
                let mask = if self.prefix == 0 { 0 } else { u128::MAX << (128 - self.prefix) };
                u128::from(net) & mask == u128::from(ip) & mask
            }
            _ => false,
        }
    }
}

/// The client's address: the peer, or `CF-Connecting-IP` when the peer is a trusted proxy.
pub fn client_address(peer: Option<IpAddr>, cf_connecting_ip: Option<&str>, trusted: &[Cidr]) -> Option<IpAddr> {
    let peer = peer.map(|p| p.to_canonical());
    match (peer, cf_connecting_ip) {
        (Some(p), Some(header)) if trusted.iter().any(|c| c.contains(p)) => {
            header.trim().parse::<IpAddr>().ok().map(|ip| ip.to_canonical()).or(Some(p))
        }
        _ => peer,
    }
}

/// The key per-address limits count under: an IPv4 address, or an IPv6 address's /64.
pub fn address_key(ip: Option<IpAddr>) -> String {
    match ip {
        Some(IpAddr::V4(v4)) => v4.to_string(),
        Some(IpAddr::V6(v6)) => {
            let s = v6.segments();
            format!("{}/64", Ipv6Addr::new(s[0], s[1], s[2], s[3], 0, 0, 0, 0))
        }
        None => "unknown".into(),
    }
}

static WARNED_UNTRUSTED: AtomicBool = AtomicBool::new(false);

/// Extractor: the client's address (see the module notes). `None` when the server wasn't started
/// with connection info, as in router tests.
pub struct ClientAddress(pub Option<IpAddr>);

impl FromRequestParts<AppState> for ClientAddress {
    type Rejection = Infallible;

    async fn from_request_parts(parts: &mut Parts, state: &AppState) -> Result<Self, Self::Rejection> {
        let peer = parts.extensions.get::<ConnectInfo<SocketAddr>>().map(|c| c.0.ip());
        let header = parts.headers.get("cf-connecting-ip").and_then(|v| v.to_str().ok());
        let trusted = &state.cfg.trusted_proxies;
        if let (Some(p), Some(_)) = (peer, header)
            && !trusted.iter().any(|c| c.contains(p))
            && !WARNED_UNTRUSTED.swap(true, Ordering::Relaxed)
        {
            tracing::warn!(
                peer = %p,
                "a request came with CF-Connecting-IP from a peer outside YAMA_TRUSTED_PROXIES, so the header is ignored and \
                 per-address limits count the peer. If this is the Cloudflare tunnel, add its network to YAMA_TRUSTED_PROXIES"
            );
        }
        Ok(Self(client_address(peer, header, trusted)))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ip(s: &str) -> IpAddr {
        s.parse().unwrap()
    }

    #[test]
    fn a_limiter_allows_max_per_window_and_says_how_long_to_wait() {
        let l = RateLimiter::new("tries", 10, Duration::from_secs(600));
        let t0 = Instant::now();
        for i in 0..10 {
            l.check_at("a", t0 + Duration::from_secs(i), true).unwrap();
        }
        let Err(AppError::TooManyRequests { message, retry_after }) = l.check_at("a", t0 + Duration::from_secs(30), true) else { panic!("11th allowed") };
        assert_eq!(message, "Too many tries. Try again in 10 minutes.");
        assert_eq!(retry_after, 570);
        // Another key has its own count; refused hits weren't counted.
        l.check_at("b", t0 + Duration::from_secs(30), true).unwrap();
        // The oldest hit leaves the window at 600 s, which frees exactly one place.
        l.check_at("a", t0 + Duration::from_secs(600), true).unwrap();
        assert!(l.check_at("a", t0 + Duration::from_secs(600), true).is_err());
        l.check_at("a", t0 + Duration::from_secs(602), true).unwrap();
    }

    #[test]
    fn a_weighted_hit_counts_all_or_nothing() {
        let l = RateLimiter::new("card searches", 10, Duration::from_secs(600));
        let user = |admin: bool| crate::auth::User { id: "u1".into(), email: "u@example.com".into(), display_name: "U".into(), is_admin: admin, limited: false, power: false, guest: false };
        l.check_user_n(&user(false), 6).unwrap();
        // Five more don't fit in what's left (four): none of them are counted.
        assert!(matches!(l.check_user_n(&user(false), 5), Err(AppError::TooManyRequests { .. })));
        assert_eq!(l.used("u1"), 6);
        l.check_user_n(&user(false), 4).unwrap();
        assert_eq!(l.used("u1"), 10);
        assert!(l.check_user_n(&user(false), 1).is_err());
        l.check_user_n(&user(true), 50).unwrap();
        assert_eq!(l.used("u1"), 10, "an admin's searches aren't counted");
    }

    #[test]
    fn stale_keys_are_swept_once_there_are_many() {
        let l = RateLimiter::new("tries", 1, Duration::from_secs(1));
        let t0 = Instant::now();
        for i in 0..SWEEP_AT {
            l.check_at(&format!("k{i}"), t0, true).unwrap();
        }
        l.check_at("late", t0 + Duration::from_secs(2), true).unwrap();
        assert_eq!(l.hits.lock().unwrap().len(), 1);
    }

    #[test]
    fn ranges_parse_and_match() {
        let net = Cidr::parse("172.18.0.0/16").unwrap();
        assert!(net.contains(ip("172.18.4.2")));
        assert!(!net.contains(ip("172.19.0.1")));
        assert!(net.contains(ip("::ffff:172.18.0.9")), "IPv4-mapped IPv6 peers match IPv4 ranges");
        assert!(Cidr::parse("10.0.0.5").unwrap().contains(ip("10.0.0.5")));
        assert!(!Cidr::parse("10.0.0.5").unwrap().contains(ip("10.0.0.6")));
        assert!(Cidr::parse("fd00::/8").unwrap().contains(ip("fd12::1")));
        assert!(!Cidr::parse("fd00::/8").unwrap().contains(ip("10.0.0.1")));
        assert!(Cidr::parse("0.0.0.0/0").unwrap().contains(ip("8.8.8.8")));
        for bad in ["", "nope", "10.0.0.0/33", "10.0.0.0/x", "::/129"] {
            assert!(Cidr::parse(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn cf_connecting_ip_counts_only_from_a_trusted_proxy() {
        let tunnel = [Cidr::parse("172.18.0.0/16").unwrap()];
        let connector = Some(ip("172.18.0.7"));
        // Through the tunnel: the visitor's address.
        assert_eq!(client_address(connector, Some("203.0.113.9"), &tunnel), Some(ip("203.0.113.9")));
        // From the LAN, or any peer outside the list, the header is ignored.
        assert_eq!(client_address(Some(ip("192.0.2.17")), Some("203.0.113.9"), &tunnel), Some(ip("192.0.2.17")));
        // With no list nothing is trusted, so every tunnel visitor counts as the connector.
        assert_eq!(client_address(connector, Some("203.0.113.9"), &[]), connector);
        // A garbled header from the tunnel falls back to the peer; no header is the peer.
        assert_eq!(client_address(connector, Some("not an ip"), &tunnel), connector);
        assert_eq!(client_address(connector, None, &tunnel), connector);
        assert_eq!(client_address(None, Some("203.0.113.9"), &tunnel), None);
    }

    #[test]
    fn ipv6_addresses_count_by_their_64() {
        assert_eq!(address_key(Some(ip("2001:db8:1:2:aaaa::1"))), "2001:db8:1:2::/64");
        assert_eq!(address_key(Some(ip("2001:db8:1:2:bbbb::9"))), "2001:db8:1:2::/64");
        assert_eq!(address_key(Some(ip("203.0.113.9"))), "203.0.113.9");
        assert_eq!(address_key(None), "unknown");
    }

    /// Write routes that had no limit at all: saving a game and copying a shared plan.
    #[tokio::test]
    async fn game_saves_and_plan_copies_are_rate_limited_per_account() {
        use crate::testutil::{app, send, user};
        use axum::http::{Method, StatusCode};
        use serde_json::json;
        let (app, pool) = app().await;
        let (_, token) = user(&pool, "pat@example.com").await;
        let (_, other) = user(&pool, "sam@example.com").await;
        let game = |n: usize| json!({ "id": format!("6f1c2c43-6c1e-4d6c-9f55-{n:012}"), "seats": [{ "seat": 0, "guest_name": "Pat" }, { "seat": 1, "guest_name": "Sam" }] });

        // A game sent again (as a phone does with every batch of taps) isn't a new game.
        for _ in 0..150 {
            let (status, body) = send(&app, Method::POST, "/api/games", Some(&token), Some(game(0))).await;
            assert_eq!(status, StatusCode::OK, "{body}");
        }
        // New games stop at the limit; the game already there still saves, and so does
        // another account's.
        let mut made = 1;
        loop {
            let (status, _) = send(&app, Method::POST, "/api/games", Some(&token), Some(game(made))).await;
            if status == StatusCode::TOO_MANY_REQUESTS {
                break;
            }
            assert_eq!(status, StatusCode::OK);
            made += 1;
            assert!(made < 1_000, "new games were never limited");
        }
        assert_eq!(made, 120);
        let games: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM games").fetch_one(&pool).await.unwrap();
        assert_eq!(games, 120);
        assert_eq!(send(&app, Method::POST, "/api/games", Some(&token), Some(game(0))).await.0, StatusCode::OK);
        assert_eq!(send(&app, Method::POST, "/api/games", Some(&other), Some(game(5_000))).await.0, StatusCode::OK);

        // Copying a shared plan: tried 30 times in ten minutes, right or wrong.
        async fn copy(app: &axum::Router, token: &str) -> StatusCode {
            send(app, Method::POST, "/api/research/copy", Some(token), Some(json!({ "token": "0123456789abcdef0123" }))).await.0
        }
        for _ in 0..30 {
            assert_eq!(copy(&app, &token).await, StatusCode::NOT_FOUND);
        }
        assert_eq!(copy(&app, &token).await, StatusCode::TOO_MANY_REQUESTS);
        assert_eq!(copy(&app, &other).await, StatusCode::NOT_FOUND);
    }

    #[test]
    fn allows_checks_without_counting() {
        let l = RateLimiter::new("tries", 1, Duration::from_secs(60));
        let t0 = Instant::now();
        // Asking any number of times uses nothing up.
        for _ in 0..5 {
            l.check_at("a", t0, false).unwrap();
        }
        l.check_at("a", t0, true).unwrap();
        assert!(l.check_at("a", t0, false).is_err());
    }

    #[test]
    fn used_counts_the_hits_still_in_the_window() {
        let l = RateLimiter::new("tries", 3, Duration::from_secs(60));
        assert_eq!(l.used("a"), 0);
        l.check("a").unwrap();
        l.check("a").unwrap();
        l.check("b").unwrap();
        assert_eq!((l.used("a"), l.used("b"), l.used("c")), (2, 1, 0));
        // Asking counts nothing, and a hit from before the window isn't counted.
        assert_eq!(l.used("a"), 2);
        let old = RateLimiter::new("tries", 3, Duration::ZERO);
        old.record("a");
        assert_eq!(old.used("a"), 0);
    }

    #[test]
    fn in_flight_gate_bounds_per_key_and_global_and_releases_on_drop() {
        let gate = InFlightGate::new("recent scan lookups", 2, 4);
        let a1 = gate.try_enter("a").expect("a #1");
        let a2 = gate.try_enter("a").expect("a #2");
        assert!(matches!(gate.try_enter("a"), Err(AppError::TooManyRequests { retry_after: 1, .. })));

        let b1 = gate.try_enter("b").expect("b #1");
        let b2 = gate.try_enter("b").expect("b #2");
        assert!(matches!(gate.try_enter("c"), Err(AppError::TooManyRequests { retry_after: 1, .. })));

        drop(a1);
        let c1 = gate.try_enter("c").expect("c #1 after a drops one");
        assert!(matches!(gate.try_enter("c"), Err(AppError::TooManyRequests { retry_after: 1, .. })));

        drop((a2, b1, b2, c1));
        let s = gate.state.lock().unwrap();
        assert_eq!(s.total, 0);
        assert!(s.by_key.is_empty());
    }

    #[tokio::test]
    async fn recent_collection_reads_are_rate_limited_per_account() {
        use crate::testutil::{app, send, user};
        use axum::http::{Method, StatusCode};

        let (app, pool) = app().await;
        let (_, token) = user(&pool, "pat@example.com").await;
        let (_, other) = user(&pool, "sam@example.com").await;

        for _ in 0..COLLECTION_RECENT_PER_MINUTE {
            let (status, body) = send(&app, Method::GET, "/api/collection/recent", Some(&token), None).await;
            assert_eq!(status, StatusCode::OK, "{body}");
        }
        let (status, _) = send(&app, Method::GET, "/api/collection/recent", Some(&token), None).await;
        assert_eq!(status, StatusCode::TOO_MANY_REQUESTS);

        let (status, body) = send(&app, Method::GET, "/api/collection/recent", Some(&other), None).await;
        assert_eq!(status, StatusCode::OK, "{body}");
    }
}
