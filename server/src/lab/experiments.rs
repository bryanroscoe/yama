//! "Try a change" and its relatives: a user's own experiments, played by the server's lab worker.
//!
//! Four modes ([`Mode`]), all stored and limited the same way:
//! - **change**: a base list and a changed copy of it play the same pods (see [`super::pairing`]):
//!   `games` = 2 x pods.
//! - **compare**: two different lists play the same pods the same way (the second list is the
//!   "variant"), so the difference is between the decks.
//! - **solo**: one list as it is plays every pod once (`games` = pods): its win rate against the
//!   field.
//! - **versus**: 2 to 4 lists play each other directly, in pods of four (precons fill empty seats)
//!   or 1v1, each rotated through every seat (`games` = games). The lists are frozen into the experiment when it is
//! created (cards, and the opponents' cards too), so a later edit to a deck or a re-imported
//! precon catalog never changes an experiment part way through.
//!
//! Who: every signed-in account may start, repeat or extend an experiment, within its allowance
//! ([`Tier`]; 12 Nov 2026). From 2026-10-31 until then only admins and power users (`User::power`)
//! could, and everyone else read their own earlier runs.
//!
//! Isolation: every query binds the owner; another user's experiment is "not found". Allowances,
//! all Easy or Medium except an admin's:
//! - **full** (a power user with an invite): 100, 200 or 400 games, one experiment playing plus
//!   two waiting;
//! - **standard** (a power user who signed up with Google, `User::limited`): 100 games, one
//!   experiment at a time, and a daily number of games (YAMA_LAB_OPEN_DAILY_GAMES);
//! - **short** (every other account): one short run a day: [`SHORT_GAMES`] games on Phase, one
//!   experiment at a time, and YAMA_LAB_SHORT_DAILY_GAMES games in 24 hours (20, so one run; 0
//!   turns simulations off for these accounts);
//! - **admin**: any even number of games up to 2,000, any AI level, and no cap.
//!
//! The day's games are counted from `lab_usage`, which deleting an experiment doesn't touch, in
//! the transaction that stores the experiment, so requests arriving together can't both pass.
//! Games waiting or playing are capped for everyone but admins together (YAMA_LAB_QUEUE_GAMES),
//! within that for the standard and short accounts together (YAMA_LAB_OPEN_QUEUE_GAMES), and
//! within that for the short accounts together (half of it, [`SHORT_QUEUE_SHARE`]), so a crowd of
//! new accounts can't fill the queue or shut the standard power users out of their share. A
//! disabled account's waiting games aren't counted (the worker doesn't play them).
//!
//! Sizes are checked before any expensive work: a request body of at most 256 KB, a pasted list of
//! at most 64 KB and 300 card lines, at most 200 cards to add and cut, at most 100 copies on a line
//! and 250 cards in a list. The rules engine only ever looks cards up by name here (it never
//! expands quantities), and a deck with a problem that stops a simulation is never sent to it.

use super::pairing::{self, LIMITS, Limits, POD};
use super::stats::{BASE_ID, BuildGames, Summary, VARIANT_ID};
use super::worker::Simulator;
use super::{Art, PreconCard, RunLabel, latest_global_ratings_run, ratings_for};
use crate::auth::{CurrentUser, User};
use crate::cards::{CARD_COLUMNS, Card, RELEASES_ON};
use crate::config::LabQuota;
use crate::decks::{self, Board, DeckCard};
use crate::error::{AppError, AppResult};
use crate::routes::AppState;
use crate::util::{new_id, now, sha256_hex};
use axum::body::Bytes;
use axum::extract::{DefaultBodyLimit, Path, State};
use axum::http::StatusCode;
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sqlx::{AssertSqlSafe, SqliteConnection, SqlitePool};
use std::collections::hash_map::Entry;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::Arc;
use super::forge::{self, EngineMode, Engines, ForgeAccess, ForgeCards};
use yama_play::lab::{ENGINE, GameSpec, RUNNER};

/// What an experiment compares (see the module docs).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Mode {
    #[default]
    Change,
    Compare,
    Solo,
    Versus,
    Tournament,
}

impl Mode {
    fn parse(s: Option<&str>) -> AppResult<Mode> {
        match s.map(str::trim).unwrap_or("change") {
            "" | "change" => Ok(Mode::Change),
            "compare" => Ok(Mode::Compare),
            "solo" => Ok(Mode::Solo),
            "versus" => Ok(Mode::Versus),
            "tournament" => Ok(Mode::Tournament),
            other => Err(AppError::bad(format!("mode {other:?}: use change, compare, solo or versus"))),
        }
    }
}

/// Lists in a head-to-head experiment.
pub const MIN_ENTRANTS: usize = 2;
pub const MAX_ENTRANTS: usize = 4;
pub const MAX_TOURNAMENT_ENTRANTS: usize = 256;

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/lab/experiments", get(list_handler).post(create_handler))
        .route("/api/lab/experiments/{id}", get(detail_handler).delete(delete_handler))
        .route("/api/lab/experiments/{id}/cancel", post(cancel_handler))
        .route("/api/lab/experiments/{id}/again", post(again_handler))
        .route("/api/lab/experiments/{id}/more", post(more_handler))
        .route("/api/lab/experiments/{id}/pods", get(pods_handler))
        .route("/api/lab/experiments/{id}/tables", get(tables_handler))
        .route("/api/lab/pace", get(pace_handler))
        .route("/api/lab/engines/check", post(engines_check_handler))
        .layer(DefaultBodyLimit::max(MAX_BODY_BYTES))
}

/// The 503 message when this server has no engine card data.
pub const NO_CARD_DATA: &str = "Simulations need the engine card data on this server";
/// Games an experiment may have, for anyone but an admin.
pub const GAME_CHOICES: [u32; 3] = [100, 200, 400];
/// Most games an admin's experiment may have.
pub const ADMIN_MAX_GAMES: u32 = 2_000;
/// Unfinished experiments (one playing plus two waiting) a user who isn't an admin may have.
pub const MAX_UNFINISHED: i64 = 3;
/// Games an experiment may have on the standard allowance ([`Tier::Standard`]).
pub const OPEN_GAME_CHOICES: [u32; 1] = [100];
/// Unfinished experiments an account on the standard or short allowance may have: one at a time,
/// none waiting.
pub const OPEN_MAX_UNFINISHED: i64 = 1;
/// Games in the short run every account gets ([`Tier::Short`]): 10 pods of a change, a fifth
/// of the smallest run a power user starts.
pub const SHORT_GAMES: u32 = 20;
pub const SHORT_GAME_CHOICES: [u32; 1] = [SHORT_GAMES];
/// The short accounts together may fill one part in this many of the smaller queue share
/// (YAMA_LAB_OPEN_QUEUE_GAMES): half, so 200 games waiting by default, ten short runs.
pub const SHORT_QUEUE_SHARE: i64 = 2;

/// What an account may run (see the module docs).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Tier {
    /// No caps.
    Admin,
    /// A power user with an invite.
    Full,
    /// A power user who signed up with Google (`User::limited`).
    Standard,
    /// Every other account: one short run a day.
    Short,
}

pub fn tier(user: &User) -> Tier {
    if user.is_admin {
        Tier::Admin
    } else if !user.power {
        Tier::Short
    } else if user.limited {
        Tier::Standard
    } else {
        Tier::Full
    }
}

/// The game counts `user` may choose.
pub fn game_choices(user: &User) -> &'static [u32] {
    match tier(user) {
        Tier::Admin | Tier::Full => &GAME_CHOICES,
        Tier::Standard => &OPEN_GAME_CHOICES,
        Tier::Short => &SHORT_GAME_CHOICES,
    }
}

/// Experiments `user` may have unfinished at once, and the games they may ask for in 24 hours
/// (`None`: no limit).
pub fn caps(user: &User, quota: &LabQuota) -> (Option<i64>, Option<i64>) {
    match tier(user) {
        Tier::Admin => (None, None),
        Tier::Full => (Some(MAX_UNFINISHED), None),
        Tier::Standard => (Some(OPEN_MAX_UNFINISHED), Some(quota.open_daily_games)),
        Tier::Short => (Some(OPEN_MAX_UNFINISHED), Some(quota.short_daily_games)),
    }
}

/// Why a simulation is refused on a server that gives the short allowance no games.
pub const NO_SHORT_RUNS: &str = "Simulations on this server need access that an admin turns on for an account. To ask for it, use the contact on the About page.";

/// Whether `user` has an allowance to start a run at all: everyone, unless the server gives the
/// short allowance less than one short run a day (YAMA_LAB_SHORT_DAILY_GAMES).
pub fn may_start(user: &User, quota: &LabQuota) -> bool {
    tier(user) != Tier::Short || quota.short_daily_games >= i64::from(SHORT_GAMES)
}

/// Refuse an account with no allowance to start a run ([`may_start`]).
pub fn require_allowance(user: &User, quota: &LabQuota) -> AppResult<()> {
    if may_start(user, quota) { Ok(()) } else { Err(AppError::Forbidden(NO_SHORT_RUNS.into())) }
}

/// Refuse Forge on the short allowance: it plays on its own worker and counts double, so it
/// stays with power users.
pub fn require_engine(user: &User, forge: bool) -> AppResult<()> {
    if forge && tier(user) == Tier::Short {
        return Err(AppError::bad(format!("Your account's simulations play on Phase only. {}", crate::auth::ASK_FOR_MORE)));
    }
    Ok(())
}

/// Whether `user` may start a run on these engines at all, before sizes and the day's count.
fn check_may_start(user: &User, engines: &Engines, quota: &LabQuota) -> AppResult<()> {
    require_allowance(user, quota)?;
    require_engine(user, engines.mode.forge())
}
/// AI levels anyone may choose; admins may choose any level the engine has.
const USER_DIFFICULTIES: [&str; 2] = ["Easy", "Medium"];
const DEFAULT_DIFFICULTY: &str = "Easy";
/// Field size for the "strongest" and "nearest in strength" precon fields when none is given.
pub const DEFAULT_FIELD: usize = 20;
pub const MIN_FIELD: usize = 3;
const MAX_FIELD: usize = 200;
const MAX_NAME: usize = 120;
/// Most bytes in a request to these endpoints (two pasted lists fit four times over).
const MAX_BODY_BYTES: usize = 256 * 1024;
/// Most bytes in a pasted list, and most card lines in it (sideboard lines not counted).
pub const MAX_TEXT_BYTES: usize = 64 * 1024;
pub const MAX_TEXT_LINES: usize = 300;
/// Most copies of one card on a line: more than a Commander deck holds.
pub const MAX_LINE_QTY: u32 = 100;
/// Most cards in a list (a game needs exactly 100).
pub const MAX_LIST_CARDS: u64 = 250;
/// Most cards to add and cut, together.
pub const MAX_CHANGES: usize = 200;

// ── lists ───────────────────────────────────────────────────────────────────

/// One card line of a list as the lab plays it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LabCard {
    pub name: String,
    /// Yama's oracle id when Yama knows the card; the engine resolves by it first, then by name.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub oracle_id: Option<String>,
    pub qty: u32,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub commander: bool,
}

/// A frozen list in an experiment.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct LabList {
    /// The deck id its games use: "base", "variant", "precons/<slug>" or "deck/<id>".
    pub id: String,
    pub label: String,
    /// Where it came from: {kind: precon|deck|list|change, id?, version?}.
    pub source: Value,
    /// sha256 of the list's text (commander lines first), to tell lists apart.
    pub sha256: String,
    pub cards: Vec<LabCard>,
    /// The combos known in the list when the run was made ([`attach_combos`]), for the computer
    /// seats that play it: frozen with the list, so every game of the run is told the same.
    /// Missing on runs from before 13 Nov 2026 and on lists with none.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub combos: Vec<LabCombo>,
}

/// A combo known in a frozen list: Commander Spellbook's id for it, its cards as the list names
/// them, and what rehearsing it before any game showed (`crate::combo_plans`), when the list had
/// been rehearsed under the running engine as the run was made. Every game of the run tells its
/// seat the same; without a plan the seat rehearses in the game. The play crate's type, so the
/// command-line runners read the same JSON from a list's combos file (`lab::COMBOS_FILE`).
pub use yama_play::lab::LabCombo;

/// Freeze into each of `spec`'s lists the combos known in it, from Yama's copy of Commander
/// Spellbook's combos (`crate::combos`): none until that has been imported. A lookup that fails
/// leaves the list without combos; the run still plays.
///
/// With them go what rehearsing them before any game showed (`crate::combo_plans`), but only
/// when every list in the run with combos has been rehearsed under the running engine: otherwise
/// one arm's seats would know their combos from the start and another's would rehearse in the
/// game, and a paired difference would mix the card change with that. Without plans every seat
/// rehearses in the game, as before.
async fn attach_combos(pool: &SqlitePool, spec: &mut ExperimentSpec) {
    // Only Phase's AI is told about combos.
    if !spec.engines.mode.phase() {
        return;
    }
    // The same list often sits in a run more than once (an entrant that is also the base).
    let mut known: HashMap<String, Vec<LabCombo>> = HashMap::new();
    let mut every_list_planned = true;
    let lists = std::iter::once(&mut spec.base).chain(spec.variant.iter_mut()).chain(spec.entrants.iter_mut()).chain(spec.opponents.iter_mut().map(|o| &mut o.list));
    for list in lists {
        if let Some(found) = known.get(&list.sha256) {
            list.combos = found.clone();
            continue;
        }
        let deck: Vec<DeckCard> = list
            .cards
            .iter()
            .map(|c| DeckCard { oracle_id: c.oracle_id.clone().unwrap_or_default(), name: c.name.clone(), qty: i64::from(c.qty), board: if c.commander { Board::Commander } else { Board::Main } })
            .collect();
        list.combos = match crate::combos::in_list(pool, &deck, yama_play::MAX_SEAT_COMBOS).await {
            Ok(Some(found)) => {
                let mut combos: Vec<LabCombo> = found.into_iter().map(|f| LabCombo { id: f.id, cards: f.cards, plan: None }).collect();
                let kept = crate::combo_plans::stored(pool, &crate::deck_checks::list_hash(&deck)).await.ok().flatten().unwrap_or_default();
                every_list_planned &= combos.iter().all(|c| kept.iter().any(|k| k.id == c.id));
                for combo in combos.iter_mut() {
                    combo.plan = kept.iter().find(|k| k.id == combo.id).and_then(|k| k.plan.clone());
                }
                combos
            }
            Ok(None) => Vec::new(),
            Err(error) => {
                tracing::warn!(list = %list.id, %error, "couldn't look up a lab list's combos; it plays without them");
                Vec::new()
            }
        };
        known.insert(list.sha256.clone(), list.combos.clone());
    }
    if !every_list_planned {
        let lists = std::iter::once(&mut spec.base).chain(spec.variant.iter_mut()).chain(spec.entrants.iter_mut()).chain(spec.opponents.iter_mut().map(|o| &mut o.list));
        for combo in lists.flat_map(|list| list.combos.iter_mut()) {
            combo.plan = None;
        }
    }
}

/// An opponent and how many pods it sits in.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Opponent {
    #[serde(flatten)]
    pub list: LabList,
    pub pods: usize,
}

fn key(c: &LabCard) -> (bool, String) {
    (c.commander, c.oracle_id.clone().unwrap_or_else(|| c.name.to_lowercase()))
}

/// Merge repeated lines (the first line's name and id kept) and order the list: commanders first,
/// then by name. Linear in the lines, plus the sort.
pub fn normalize(cards: Vec<LabCard>) -> Vec<LabCard> {
    let mut out: Vec<LabCard> = Vec::with_capacity(cards.len());
    let mut at: HashMap<(bool, String), usize> = HashMap::with_capacity(cards.len());
    for c in cards {
        if c.qty == 0 {
            continue;
        }
        match at.entry(key(&c)) {
            Entry::Occupied(e) => {
                let o = &mut out[*e.get()];
                o.qty = o.qty.saturating_add(c.qty);
            }
            Entry::Vacant(e) => {
                e.insert(out.len());
                out.push(c);
            }
        }
    }
    // Stable: lines with the same name keep their order, as before.
    out.sort_by_cached_key(|c| (!c.commander, c.name.to_lowercase()));
    out
}

/// What makes a list too big to work with, from its (name, copies) lines: too many lines, too many
/// copies on one line, or too many cards. Checked before anything expands or looks up the list.
fn size_problem<'a>(lines: impl IntoIterator<Item = (&'a str, u64)>) -> Option<String> {
    let mut count = 0usize;
    let mut total = 0u64;
    for (name, qty) in lines {
        count += 1;
        if qty > u64::from(MAX_LINE_QTY) {
            return Some(format!("{qty} copies of {name}; a line can have at most {MAX_LINE_QTY}"));
        }
        total += qty;
    }
    if count as u64 > MAX_LIST_CARDS || total > MAX_LIST_CARDS {
        return Some(format!("{total} cards on {count} lines; a list can have at most {MAX_LIST_CARDS} cards (a game needs exactly 100)"));
    }
    None
}

/// Which list a problem is about, and its key in a 400's details: "base list" or "changed list"
/// (change), deck A or B (compare, solo), or the nth deck of a head to head.
#[derive(Clone, Copy)]
enum Which {
    Base,
    Variant,
    /// compare: the two decks.
    DeckA,
    DeckB,
    /// versus: 0-based.
    Entrant(usize),
}

impl Which {
    fn label(self) -> String {
        match self {
            Which::Base => "base list".into(),
            Which::Variant => "changed list".into(),
            Which::DeckA => "first deck".into(),
            Which::DeckB => "second deck".into(),
            Which::Entrant(i) => format!("deck {}", i + 1),
        }
    }
}

/// A 400 for a problem with one list, in the shape of the other per-list problems.
fn list_problem(which: Which, problem: String) -> AppError {
    let details = match which {
        Which::Base | Which::DeckA => json!({"problems": {"base": [problem.clone()], "variant": []}}),
        Which::Variant | Which::DeckB => json!({"problems": {"base": [], "variant": [problem.clone()]}}),
        Which::Entrant(i) => json!({"problems": {"base": [], "variant": [], "entrants": {i.to_string(): [problem.clone()]}}}),
    };
    AppError::Invalid { message: format!("The {}: {problem}", which.label()), details }
}

/// `cards`, refused with a 400 when the list is too big to work with.
fn sized(which: Which, cards: Vec<LabCard>) -> AppResult<Vec<LabCard>> {
    match size_problem(cards.iter().map(|c| (c.name.as_str(), u64::from(c.qty)))) {
        Some(p) => Err(list_problem(which, p)),
        None => Ok(cards),
    }
}

/// A stored quantity as a lab quantity; one that doesn't fit is too many copies anyway.
fn copies(qty: i64) -> u32 {
    u32::try_from(qty).unwrap_or(u32::MAX)
}

/// A list in the lab runner's deck format (`yama_play::lab::parse_deck`).
pub fn list_text(cards: &[LabCard]) -> String {
    let line = |c: &LabCard| format!("{} {}\n", c.qty, c.name);
    let commanders: String = cards.iter().filter(|c| c.commander).map(line).collect();
    let main: String = cards.iter().filter(|c| !c.commander).map(line).collect();
    format!("Commander\n{commanders}\nDeck\n{main}")
}

/// The fingerprint a precon's stock list has as a lab list, to recognise it among a run's entrants.
pub fn precon_list_sha(cards: Vec<PreconCard>) -> String {
    sha256_hex(&list_text(&normalize(from_precon_cards(cards))))
}

fn make_list(id: &str, label: &str, source: Value, cards: Vec<LabCard>) -> LabList {
    let cards = normalize(cards);
    LabList { id: id.into(), label: label.into(), source, sha256: sha256_hex(&list_text(&cards)), cards, combos: Vec::new() }
}

/// Lines the changed list has more of (added) and fewer of (cut) than the base.
pub fn diff(base: &[LabCard], variant: &[LabCard]) -> (Vec<LabCard>, Vec<LabCard>) {
    let mut qty: BTreeMap<(bool, String), (i64, Option<&LabCard>)> = BTreeMap::new();
    for c in base {
        let e = qty.entry(key(c)).or_insert((0, Some(c)));
        e.0 -= i64::from(c.qty);
    }
    for c in variant {
        let e = qty.entry(key(c)).or_insert((0, Some(c)));
        e.0 += i64::from(c.qty);
        e.1 = Some(c);
    }
    let (mut added, mut cut) = (Vec::new(), Vec::new());
    for (d, card) in qty.into_values() {
        let Some(card) = card else { continue };
        let line = |n: i64| LabCard { qty: n as u32, ..card.clone() };
        if d > 0 {
            added.push(line(d));
        } else if d < 0 {
            cut.push(line(-d));
        }
    }
    let by_name = |a: &LabCard, b: &LabCard| a.name.to_lowercase().cmp(&b.name.to_lowercase());
    added.sort_by(by_name);
    cut.sort_by(by_name);
    (added, cut)
}

fn from_deck_cards(cards: Vec<DeckCard>) -> Vec<LabCard> {
    cards
        .into_iter()
        .filter(|c| c.board != Board::Side && c.qty > 0)
        .map(|c| LabCard { name: c.name, oracle_id: Some(c.oracle_id), qty: copies(c.qty), commander: c.board == Board::Commander })
        .collect()
}

fn from_precon_cards(cards: Vec<PreconCard>) -> Vec<LabCard> {
    cards
        .into_iter()
        .filter(|c| c.board != Board::Side)
        .map(|c| LabCard { name: c.name, oracle_id: c.oracle_id, qty: c.qty, commander: c.board == Board::Commander })
        .collect()
}

/// Oracle ids and Yama's canonical names for `names`; names Yama doesn't know come back apart.
/// One lookup per distinct name.
async fn resolve(pool: &SqlitePool, names: &[String]) -> AppResult<(HashMap<String, (String, String)>, Vec<String>)> {
    let mut seen = HashSet::new();
    let names: Vec<String> = names.iter().filter(|n| seen.insert(n.as_str())).cloned().collect();
    let ids = crate::cards::resolve_names(pool, &names).await?;
    let wanted: Vec<&String> = ids.values().collect();
    let canonical: HashMap<String, String> =
        sqlx::query_as::<_, (String, String)>("SELECT oracle_id, name FROM cards WHERE oracle_id IN (SELECT value FROM json_each(?))")
            .bind(serde_json::to_string(&wanted).map_err(anyhow::Error::from)?)
            .fetch_all(pool)
            .await?
            .into_iter()
            .collect();
    let mut found = HashMap::new();
    let mut unknown = Vec::new();
    for n in names {
        match ids.get(&n).and_then(|oid| canonical.get(oid).map(|c| (oid.clone(), c.clone()))) {
            Some(hit) => {
                found.insert(n, hit);
            }
            None => unknown.push(n),
        }
    }
    Ok((found, unknown))
}

/// A pasted list: lines as the deck editor reads them (first card is the commander when there's
/// no Commander section), sideboards ignored. Names Yama doesn't know come back apart. Too long a
/// text, too many lines or cards are refused before any name is looked up.
async fn parse_text(pool: &SqlitePool, text: &str, which: Which) -> AppResult<(Vec<LabCard>, Vec<String>)> {
    if text.len() > MAX_TEXT_BYTES {
        return Err(list_problem(which, format!("the pasted text is {} KB; at most {} KB", text.len().div_ceil(1024), MAX_TEXT_BYTES / 1024)));
    }
    let lines: Vec<decks::ParsedLine> = decks::parse_list(text, true).into_iter().filter(|l| l.board != Board::Side).collect();
    if lines.len() > MAX_TEXT_LINES {
        return Err(list_problem(which, format!("{} card lines; a pasted list can have at most {MAX_TEXT_LINES}", lines.len())));
    }
    if let Some(p) = size_problem(lines.iter().map(|l| (l.name.as_str(), u64::try_from(l.qty).unwrap_or(u64::MAX)))) {
        return Err(list_problem(which, p));
    }
    let names: Vec<String> = lines.iter().map(|l| l.name.clone()).collect();
    let (found, unknown) = resolve(pool, &names).await?;
    let cards = lines
        .into_iter()
        .filter_map(|l| {
            let (oid, name) = found.get(&l.name)?.clone();
            Some(LabCard { name, oracle_id: Some(oid), qty: copies(l.qty), commander: l.board == Board::Commander })
        })
        .collect();
    Ok((cards, unknown))
}

/// The base list with `cut` taken out and `add` put in, one copy per entry (repeat a name for more
/// copies). Entries are (oracle id, canonical name). Cut entries must be in the base's main deck.
pub fn apply_change(base: &[LabCard], add: &[(String, String)], cut: &[(String, String)]) -> Result<Vec<LabCard>, Vec<String>> {
    let mut cards = base.to_vec();
    let mut problems = Vec::new();
    let same = |c: &LabCard, oid: &str, name: &str| c.oracle_id.as_deref() == Some(oid) || (c.oracle_id.is_none() && c.name.eq_ignore_ascii_case(name));
    for (oid, name) in cut {
        if let Some(c) = cards.iter_mut().find(|c| !c.commander && c.qty > 0 && same(c, oid, name)) {
            c.qty -= 1;
        } else if cards.iter().any(|c| c.commander && same(c, oid, name)) {
            problems.push(format!("{name} is the commander; to change the commander, paste the whole changed list"));
        } else {
            problems.push(format!("{name} isn't in the base list (or not that many copies)"));
        }
    }
    for (oid, name) in add {
        match cards.iter_mut().find(|c| !c.commander && same(c, oid, name)) {
            Some(c) => c.qty += 1,
            None => cards.push(LabCard { name: name.clone(), oracle_id: Some(oid.clone()), qty: 1, commander: false }),
        }
    }
    if problems.is_empty() { Ok(normalize(cards)) } else { Err(problems) }
}

/// Card details for every oracle id in the lists (for checks, commanders and art).
async fn card_info(pool: &SqlitePool, lists: &[&[LabCard]]) -> AppResult<HashMap<String, Card>> {
    let ids: Vec<&str> = lists.iter().flat_map(|l| l.iter().filter_map(|c| c.oracle_id.as_deref())).collect::<HashSet<_>>().into_iter().collect();
    Ok(sqlx::query_as::<_, Card>(AssertSqlSafe(format!("SELECT {CARD_COLUMNS}, {RELEASES_ON} FROM cards WHERE oracle_id IN (SELECT value FROM json_each(?))")))
        .bind(serde_json::to_string(&ids).map_err(anyhow::Error::from)?)
        .fetch_all(pool)
        .await?
        .into_iter()
        .map(|c| (c.oracle_id.clone(), c))
        .collect())
}

/// What the deck checks say about a list, split the lab's way.
#[derive(Debug, Default)]
pub struct Checked {
    /// Problems that stop a simulation: the size (exactly 100) and the commander rules (one or
    /// two commanders, each able to be one, a legal pairing).
    pub blocking: Vec<String>,
    /// Everything else the checks find (singleton, colour identity, bans, unknown cards): shown,
    /// but the game is simulated anyway.
    pub warnings: Vec<String>,
    pub commanders: Vec<String>,
    pub color_identity: String,
}

/// Whether a finding of `decks::validate` stops a simulation: the deck's size and the commander
/// rules. Matched on validate's exact wording (a test pins it), so a card's name can't make a
/// singleton, colour or legality finding look like one.
fn blocks_simulation(e: &str) -> bool {
    e == "no commander chosen"
        || e.ends_with(" commanders; the most is two")
        || e.ends_with(" can't be a commander")
        || e.starts_with("two commanders need ")
        || e.ends_with(" cards; Commander decks have exactly 100 including the commander")
}

/// "Legal-ish": the deck module's Commander validation, blocking only on size and commanders.
pub fn check_list(cards: &[LabCard], info: &HashMap<String, Card>) -> Checked {
    let deck: Vec<DeckCard> = cards
        .iter()
        .map(|c| DeckCard {
            oracle_id: c.oracle_id.clone().unwrap_or_default(),
            name: c.name.clone(),
            qty: i64::from(c.qty),
            board: if c.commander { Board::Commander } else { Board::Main },
        })
        .collect();
    let v = decks::validate(&deck, info);
    let mut out = Checked { color_identity: v.color_identity, ..Default::default() };
    out.commanders = cards.iter().filter(|c| c.commander).map(|c| c.name.clone()).collect();
    for e in v.errors {
        if blocks_simulation(&e) {
            out.blocking.push(e);
        } else {
            out.warnings.push(e);
        }
    }
    out.warnings.extend(v.warnings);
    out
}

// ── requests ────────────────────────────────────────────────────────────────

#[derive(Debug, Deserialize)]
pub struct NewExperiment {
    pub name: Option<String>,
    /// Client-generated: a retried create returns the experiment the first one made.
    pub op_id: Option<String>,
    /// "change" (the default), "compare", "solo" or "versus".
    #[serde(default)]
    pub mode: Option<String>,
    /// The list to start from (change, solo), deck A (compare). Versus uses `entrants` instead.
    #[serde(default)]
    pub base: Option<BaseChoice>,
    /// change only.
    #[serde(default)]
    pub variant: VariantChoice,
    /// compare only: deck B.
    #[serde(default)]
    pub other: Option<BaseChoice>,
    /// Versus: 2 to 4 lists. Tournament: selected lists, optionally extended by `field`.
    #[serde(default)]
    pub entrants: Vec<BaseChoice>,
    /// versus only: 4 (the default; precons from `field` fill empty seats) or 2 (1v1, two lists).
    #[serde(default)]
    pub pod: Option<usize>,
    /// The opponents. Versus needs it only to fill empty seats.
    #[serde(default)]
    pub field: Option<FieldChoice>,
    /// Games per engine; tournament mode uses appearances per unique deck per engine.
    pub games: u32,
    pub difficulty: Option<String>,
    /// "phase" (the default), "forge" or "both" (every pod on each engine, side by side).
    #[serde(default)]
    pub engine: Option<String>,
    /// Forge's AI profile when Forge plays: Default (the default), Cautious, Reckless or
    /// Experimental.
    #[serde(default)]
    pub forge_ai: Option<String>,
    /// Where Phase plays an admin's run: "auto" (the default: their lab workers when one is
    /// online, else saget), "saget" or "workers" (`remote::Route`). Ignored for anyone else.
    #[serde(default)]
    pub runner: Option<String>,
}

/// kind: "deck_version" (id: a version of one of your decks), "deck" (id: one of your decks, its
/// current version), "precon" (id: a precon slug) or "list" (text: a pasted list, with an optional
/// `label` such as "Riders of Rohan, now" for a list taken from a plan).
#[derive(Debug, Deserialize)]
pub struct BaseChoice {
    pub kind: String,
    pub id: Option<String>,
    pub text: Option<String>,
    #[serde(default)]
    pub label: Option<String>,
}

/// Either a whole changed list (`text`) or changes to the base (`add`, `cut`: card names, one copy
/// each).
#[derive(Debug, Default, Deserialize)]
pub struct VariantChoice {
    pub text: Option<String>,
    #[serde(default)]
    pub add: Vec<String>,
    #[serde(default)]
    pub cut: Vec<String>,
}

/// kind: "precons_all", "precons_top" (strongest n in the newest global rating run),
/// "precons_near" (n nearest in strength to the base precon, or to ids[0]), "precons_ids", or
/// "my_decks" (ids, or all your decks).
#[derive(Debug, Deserialize)]
pub struct FieldChoice {
    pub kind: String,
    pub n: Option<usize>,
    #[serde(default)]
    pub ids: Vec<String>,
    /// For a pick of fewer than three decks (my_decks, precons_ids): the precons that fill the
    /// other seats, "precons_near" or "precons_top". Unset: nearest in strength when the list has
    /// a rated precon to go by, else the strongest.
    #[serde(default)]
    pub fill: Option<String>,
}

// ── the stored spec ─────────────────────────────────────────────────────────

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct RunRef {
    pub id: String,
    pub name: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct FieldInfo {
    pub kind: String,
    pub n: Option<usize>,
    pub ids: Vec<String>,
    /// The first this-many opponents sit in every pod (a pick of fewer than three decks, topped up
    /// with precons for the other seats).
    #[serde(default)]
    pub every_pod: usize,
    /// e.g. "Strongest 20 precons in rating run precons-1".
    pub label: String,
    /// The rating run the field was chosen from, for precons_top and precons_near.
    pub run: Option<RunRef>,
    pub decks: usize,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ListDisplay {
    pub label: String,
    pub commanders: Vec<String>,
    pub color_identity: String,
    /// The commander's Scryfall art_crop, shown behind the experiment (loaded by the browser).
    pub art: Option<Art>,
    pub source: Value,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct VariantDisplay {
    pub label: String,
    pub added: Vec<LabCard>,
    pub cut: Vec<LabCard>,
}

/// What lists show without reading the whole spec.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Display {
    #[serde(default)]
    pub mode: Mode,
    pub base: ListDisplay,
    /// change and compare (in compare, `added` and `cut` are empty: the lists are whole decks).
    #[serde(default)]
    pub variant: Option<VariantDisplay>,
    /// compare: deck A then deck B; versus: every list in order. Empty otherwise.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub entrants: Vec<ListDisplay>,
    pub field: FieldInfo,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ExperimentSpec {
    pub version: u32,
    #[serde(default)]
    pub mode: Mode,
    pub seed: u64,
    /// Players per game (4, or 2 for a 1v1 head to head).
    pub pod: usize,
    /// Pod templates (change, compare, solo) or games (versus).
    pub pods: usize,
    /// Tournament only: requested appearances per deck, before seat-rotation rounding.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub games_per_deck: Option<u32>,
    pub difficulty: String,
    pub limits: Limits,
    pub display: Display,
    /// The list tested (change, solo), deck A (compare), the first entrant (versus).
    pub base: LabList,
    /// change and compare only.
    #[serde(default)]
    pub variant: Option<LabList>,
    /// versus: every list, in order (ids "e0".."e3"; `base` is a copy of the first).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub entrants: Vec<LabList>,
    pub opponents: Vec<Opponent>,
    pub warnings: Vec<String>,
    /// Which engines play its games (missing on runs from before Forge: phase).
    #[serde(default)]
    pub engines: Engines,
}

/// What decides whether a list can be simulated in a run: phase's card support (unless only
/// Forge plays) and, when Forge plays, the Forge worker's answers about card names.
pub(crate) struct Check<'a> {
    pub sim: &'a dyn Simulator,
    pub phase: bool,
    pub forge: Option<&'a ForgeCards>,
}

impl Check<'_> {
    /// Names in `cards` an engine of the run can't play.
    pub fn unknown(&self, cards: &[LabCard]) -> Vec<String> {
        let mut out = if self.phase { self.sim.unknown(cards) } else { vec![] };
        if let Some(f) = self.forge {
            for n in f.unknown(cards, false) {
                if !out.contains(&n) {
                    out.push(n);
                }
            }
        }
        out
    }
    pub fn card_data(&self) -> String {
        self.sim.card_data()
    }
}

/// One scheduled game and the engine that plays it.
pub(crate) struct EngineGame {
    pub game: pairing::ScheduledGame,
    pub engine: &'static str,
}

/// The games of a run for its engines. Forge copies get Forge's longer wall-clock limit; in a
/// "both" run they get their own ids ("…-f") and come after every phase game, at an even offset,
/// so a pod's two games stay adjacent in both halves.
pub(crate) fn for_engines(games: Vec<pairing::ScheduledGame>, mode: EngineMode) -> Vec<EngineGame> {
    let offset = (games.iter().map(|g| g.ord).max().unwrap_or(-1) + 2) & !1;
    for_engines_at(games, mode, offset)
}

/// [`for_engines`] with a "both" run's Forge copies `forge_offset` (even) after their phase games
/// in play order: the offset the run was made with, when games are added to it later.
fn for_engines_at(games: Vec<pairing::ScheduledGame>, mode: EngineMode, forge_offset: i64) -> Vec<EngineGame> {
    let forge_copy = |mut g: pairing::ScheduledGame| {
        g.spec.max_seconds = forge::FORGE_MAX_SECONDS;
        g
    };
    match mode {
        EngineMode::Phase => games.into_iter().map(|game| EngineGame { game, engine: "phase" }).collect(),
        EngineMode::Forge => games.into_iter().map(|g| EngineGame { game: forge_copy(g), engine: "forge" }).collect(),
        EngineMode::Both => {
            let offset = forge_offset;
            let forge: Vec<EngineGame> = games
                .iter()
                .cloned()
                .map(|g| {
                    let mut g = forge_copy(g);
                    g.game = format!("{}-f", g.game);
                    g.spec.game = g.game.clone();
                    g.ord += offset;
                    EngineGame { game: g, engine: "forge" }
                })
                .collect();
            games.into_iter().map(|game| EngineGame { game, engine: "phase" }).chain(forge).collect()
        }
    }
}

// ── building an experiment ──────────────────────────────────────────────────

/// A base list and what's known about where it came from.
struct Base {
    list: LabList,
    precon: Option<String>,
    deck: Option<String>,
    unknown: Vec<String>,
}

fn need<'a>(v: &'a Option<String>, what: &str) -> AppResult<&'a str> {
    v.as_deref().map(str::trim).filter(|s| !s.is_empty()).ok_or_else(|| AppError::bad(format!("{what} is required")))
}

async fn base_list(pool: &SqlitePool, owner: &str, b: &BaseChoice) -> AppResult<Base> {
    pick_list(pool, owner, b, BASE_ID, Which::Base).await
}

/// One chosen list, frozen under deck id `id`; problems name it as `which`.
async fn pick_list(pool: &SqlitePool, owner: &str, b: &BaseChoice, id_as: &str, which: Which) -> AppResult<Base> {
    match b.kind.as_str() {
        "deck" | "deck_version" => {
            let id = need(&b.id, "base.id")?;
            let row: Option<(String, String, String, String)> = if b.kind == "deck" {
                sqlx::query_as(
                    "SELECT d.id, d.name, v.id, v.cards FROM decks d JOIN deck_versions v ON v.id = d.current_version_id
                     WHERE d.id = ? AND d.owner_id = ? AND d.archived = 0",
                )
                .bind(id)
                .bind(owner)
                .fetch_optional(pool)
                .await?
            } else {
                sqlx::query_as("SELECT d.id, d.name, v.id, v.cards FROM deck_versions v JOIN decks d ON d.id = v.deck_id WHERE v.id = ? AND d.owner_id = ?")
                    .bind(id)
                    .bind(owner)
                    .fetch_optional(pool)
                    .await?
            };
            let (deck_id, name, version, cards) = row.ok_or(AppError::NotFound("deck"))?;
            let cards: Vec<DeckCard> = serde_json::from_str(&cards).map_err(anyhow::Error::from)?;
            let source = json!({"kind": "deck", "id": deck_id, "version": version});
            let cards = sized(which, from_deck_cards(cards))?;
            Ok(Base { list: make_list(id_as, &name, source, cards), precon: None, deck: Some(deck_id), unknown: vec![] })
        }
        "precon" => {
            let id = need(&b.id, "base.id")?;
            let (name, cards): (String, String) =
                sqlx::query_as("SELECT name, cards FROM precons WHERE id = ?").bind(id).fetch_optional(pool).await?.ok_or(AppError::NotFound("precon"))?;
            let cards: Vec<PreconCard> = serde_json::from_str(&cards).map_err(anyhow::Error::from)?;
            let source = json!({"kind": "precon", "id": id});
            let cards = sized(which, from_precon_cards(cards))?;
            Ok(Base { list: make_list(id_as, &name, source, cards), precon: Some(id.to_string()), deck: None, unknown: vec![] })
        }
        "list" => {
            let text = need(&b.text, "base.text")?;
            let (cards, unknown) = parse_text(pool, text, which).await?;
            let label: String = b.label.as_deref().map(str::trim).filter(|l| !l.is_empty()).map(|l| l.chars().take(MAX_NAME).collect()).unwrap_or_else(|| "Pasted list".into());
            let source = if label == "Pasted list" { json!({"kind": "list"}) } else { json!({"kind": "list", "label": label}) };
            Ok(Base { list: make_list(id_as, &label, source, cards), precon: None, deck: None, unknown })
        }
        other => Err(AppError::bad(format!("base.kind {other:?}: use deck_version, deck, precon or list"))),
    }
}

/// The changed list, the names Yama doesn't know, and problems applying the changes.
async fn variant_list(pool: &SqlitePool, base: &LabList, v: &VariantChoice) -> AppResult<(LabList, Vec<String>, Vec<String>)> {
    match (&v.text, v.add.is_empty() && v.cut.is_empty()) {
        (Some(_), false) => Err(AppError::bad("variant: give either text or add/cut, not both")),
        (Some(text), true) => {
            let (cards, unknown) = parse_text(pool, text, Which::Variant).await?;
            Ok((make_list(VARIANT_ID, "Changed list", json!({"kind": "list"}), cards), unknown, vec![]))
        }
        (None, true) => Err(AppError::bad("variant: give the changed list as text, or cards to add and cut")),
        (None, false) => {
            if v.add.len() + v.cut.len() > MAX_CHANGES {
                return Err(list_problem(Which::Variant, format!("{} cards to add and cut; at most {MAX_CHANGES}", v.add.len() + v.cut.len())));
            }
            let names: Vec<String> = v.add.iter().chain(&v.cut).map(|n| n.trim().to_string()).filter(|n| !n.is_empty()).collect();
            let (found, unknown) = resolve(pool, &names).await?;
            let pick = |list: &[String]| -> Vec<(String, String)> { list.iter().filter_map(|n| found.get(n.trim()).cloned()).collect() };
            let (add, cut) = (pick(&v.add), pick(&v.cut));
            let (cards, problems) = match apply_change(&base.cards, &add, &cut) {
                Ok(cards) => (sized(Which::Variant, cards)?, vec![]),
                Err(p) => (base.cards.clone(), p),
            };
            let source = json!({"kind": "change", "add": v.add, "cut": v.cut});
            Ok((make_list(VARIANT_ID, "Changed list", source, cards), unknown, problems))
        }
    }
}

/// A precon in the catalog with its rating in the newest global run.
struct PreconEntry {
    slug: String,
    lab_id: String,
    name: String,
    commanders: Vec<String>,
    cards: Vec<LabCard>,
    strength: Option<f64>,
    rank: Option<i64>,
}

async fn load_precons(pool: &SqlitePool) -> AppResult<(Option<RunLabel>, Vec<PreconEntry>)> {
    let run = latest_global_ratings_run(pool).await?;
    let ratings = match &run {
        Some(r) => ratings_for(pool, &r.id).await?,
        None => HashMap::new(),
    };
    let rows: Vec<(String, String, String, String, String)> =
        sqlx::query_as("SELECT id, lab_id, name, commanders, cards FROM precons ORDER BY name, id").fetch_all(pool).await?;
    let mut out = Vec::with_capacity(rows.len());
    for (slug, lab_id, name, commanders, cards) in rows {
        let cards: Vec<PreconCard> = serde_json::from_str(&cards).map_err(anyhow::Error::from)?;
        let r = ratings.get(&lab_id);
        out.push(PreconEntry {
            slug,
            name,
            commanders: serde_json::from_str(&commanders).unwrap_or_default(),
            cards: normalize(from_precon_cards(cards)),
            strength: r.and_then(|r| r.strength),
            rank: r.and_then(|r| r.rank),
            lab_id,
        });
    }
    Ok((run, out))
}

struct Field {
    opponents: Vec<LabList>,
    info: FieldInfo,
    warnings: Vec<String>,
}

fn field_size(c: &FieldChoice) -> AppResult<usize> {
    let n = c.n.unwrap_or(DEFAULT_FIELD);
    if !(MIN_FIELD..=MAX_FIELD).contains(&n) {
        return Err(AppError::bad(format!("field.n must be {MIN_FIELD} to {MAX_FIELD}")));
    }
    Ok(n)
}

fn shown(names: &[String]) -> String {
    let first: Vec<&str> = names.iter().take(5).map(String::as_str).collect();
    if names.len() > first.len() { format!("{}, and {} more", first.join(", "), names.len() - first.len()) } else { first.join(", ") }
}

/// The opponents for `choice`, topped up when a pick of decks (my_decks, precons_ids) is too small
/// to fill a pod: the picked decks then sit in every pod (`FieldInfo::every_pod`) and precons fill
/// the other seats (nearest in strength, else the strongest, else any).
async fn field_for(pool: &SqlitePool, owner: &str, choice: &FieldChoice, base: &Base, others: &[&Base], base_commanders: &[String], sim: &Check<'_>) -> AppResult<Field> {
    let field = build_field(pool, owner, choice, base, others, base_commanders, sim).await?;
    let picked = matches!(choice.kind.as_str(), "my_decks" | "precons_ids");
    if !picked || field.opponents.is_empty() || field.opponents.len() >= MIN_FIELD {
        return Ok(field);
    }
    let kinds: Vec<&str> = match choice.fill.as_deref() {
        Some("precons_top") => vec!["precons_top", "precons_all"],
        Some("precons_near") | None => vec!["precons_near", "precons_top", "precons_all"],
        Some(other) => return Err(AppError::bad(format!("field.fill {other:?}: use precons_near or precons_top"))),
    };
    let mut last_err = None;
    let mut fill = None;
    for kind in kinds {
        let c = FieldChoice { kind: kind.into(), n: Some(DEFAULT_FIELD), ids: vec![], fill: None };
        match build_field(pool, owner, &c, base, others, base_commanders, sim).await {
            Ok(f) => {
                fill = Some(f);
                break;
            }
            Err(e) => last_err = Some(e),
        }
    }
    let Some(fill) = fill else { return Err(last_err.unwrap_or_else(|| AppError::bad("No precons to fill the other seats"))) };
    let picked_ids: HashSet<String> = field.opponents.iter().map(|o| o.id.clone()).collect();
    let k = field.opponents.len();
    let names: Vec<String> = field.opponents.iter().map(|o| o.label.clone()).collect();
    let fillers: Vec<LabList> = fill.opponents.into_iter().filter(|o| !picked_ids.contains(&o.id)).collect();
    if k + fillers.len() < MIN_FIELD {
        return Err(AppError::bad(format!("The field needs at least {MIN_FIELD} decks to fill the pods; this one has {}", k + fillers.len())));
    }
    let fill_label = {
        let l = &fill.info.label;
        let mut c = l.chars();
        c.next().map(|f| f.to_lowercase().collect::<String>() + c.as_str()).unwrap_or_default()
    };
    let label = format!("{} in every pod, with {fill_label} filling the other seats", names.join(" and "));
    let mut warnings = field.warnings;
    warnings.extend(fill.warnings);
    let mut opponents = field.opponents;
    opponents.extend(fillers);
    let info = FieldInfo { every_pod: k, label, decks: opponents.len(), run: fill.info.run, ..field.info };
    Ok(Field { opponents, info, warnings })
}

/// The opponents for `choice`. `base` sets "similar strength"; it and `others` (the other lists
/// being tested) are never in the field.
async fn build_field(pool: &SqlitePool, owner: &str, choice: &FieldChoice, base: &Base, others: &[&Base], base_commanders: &[String], sim: &Check<'_>) -> AppResult<Field> {
    if choice.ids.len() > MAX_FIELD {
        return Err(AppError::bad(format!("field.ids: at most {MAX_FIELD} decks")));
    }
    if choice.kind == "my_decks" {
        let tested: Vec<&str> = std::iter::once(base).chain(others.iter().copied()).filter_map(|b| b.deck.as_deref()).collect();
        return my_decks_field(pool, owner, choice, &tested, sim).await;
    }
    if !["precons_all", "precons_top", "precons_near", "precons_ids"].contains(&choice.kind.as_str()) {
        return Err(AppError::bad(format!("field.kind {:?}: use precons_all, precons_top, precons_near, precons_ids or my_decks", choice.kind)));
    }
    let (run, all) = load_precons(pool).await?;
    let mut warnings = Vec::new();
    let playable = |p: &PreconEntry| sim.unknown(&p.cards);
    let is_base = |p: &PreconEntry| std::iter::once(base).chain(others.iter().copied()).any(|b| b.precon.as_deref() == Some(p.slug.as_str()));
    let run_ref = run.as_ref().map(|r| RunRef { id: r.id.clone(), name: r.name.clone() });
    let need_run = || {
        run.as_ref().ok_or_else(|| AppError::bad("No precon ratings are imported on this server yet, so there's no strength to choose by. Pick precons, or play all of them."))
    };
    // Candidates in the order the field wants them, then the first n the engine can play.
    let (ordered, n, label, run_used): (Vec<&PreconEntry>, Option<usize>, Box<dyn Fn(usize) -> String>, Option<RunRef>) = match choice.kind.as_str() {
        "precons_all" => (all.iter().filter(|p| !is_base(p)).collect(), None, Box::new(|k| format!("All {k} precons")), None),
        "precons_top" => {
            let n = field_size(choice)?;
            let r = need_run()?;
            let mut rated: Vec<&PreconEntry> = all.iter().filter(|p| p.rank.is_some() && !is_base(p)).collect();
            rated.sort_by_key(|p| (p.rank, p.name.clone()));
            let name = r.name.clone();
            (rated, Some(n), Box::new(move |k| format!("Strongest {k} precons in rating run {name}")), run_ref.clone())
        }
        "precons_near" => {
            let n = field_size(choice)?;
            need_run()?;
            let anchor: &PreconEntry = if let Some(p) = base.precon.as_deref().and_then(|s| all.iter().find(|p| p.slug == s)).filter(|p| p.strength.is_some()) {
                p
            } else if let Some(id) = choice.ids.first() {
                let p = all.iter().find(|p| &p.slug == id).ok_or(AppError::NotFound("precon"))?;
                if p.strength.is_none() {
                    return Err(AppError::bad(format!("{} has no rating in the newest rating run; pick another precon to set the power level", p.name)));
                }
                p
            } else {
                // A precon with the same commanders as the base, if one is rated.
                let mine: HashSet<&str> = base_commanders.iter().map(String::as_str).collect();
                all.iter()
                    .find(|p| p.strength.is_some() && !mine.is_empty() && p.commanders.iter().map(String::as_str).collect::<HashSet<_>>() == mine)
                    .ok_or_else(|| AppError::bad("Pick a precon about as strong as your list to set the power level: the list you start from has no rating"))?
            };
            let a = anchor.strength.expect("checked").ln();
            let mut near: Vec<&PreconEntry> = all.iter().filter(|p| p.strength.is_some() && !is_base(p) && p.slug != anchor.slug).collect();
            near.sort_by(|x, y| {
                let d = |p: &PreconEntry| (p.strength.expect("filtered").ln() - a).abs();
                d(x).total_cmp(&d(y)).then_with(|| x.name.cmp(&y.name))
            });
            let anchor_name = anchor.name.clone();
            (near, Some(n), Box::new(move |k| format!("{k} precons nearest in strength to {anchor_name}")), run_ref.clone())
        }
        _ => {
            // precons_ids: exactly these, each playable.
            let mut picked: Vec<&PreconEntry> = Vec::new();
            let mut missing = Vec::new();
            for id in &choice.ids {
                match all.iter().find(|p| &p.slug == id || &p.lab_id == id) {
                    Some(p) if is_base(p) => warnings.push(format!("{} is one of the lists being tested, so it isn't in the field", p.name)),
                    Some(p) if !picked.iter().any(|q| q.slug == p.slug) => picked.push(p),
                    Some(_) => {}
                    None => missing.push(id.clone()),
                }
            }
            if !missing.is_empty() {
                return Err(AppError::Invalid { message: format!("Unknown precons: {}", shown(&missing)), details: json!({"unknown_precons": missing}) });
            }
            let mut bad = serde_json::Map::new();
            for p in &picked {
                let u = playable(p);
                if !u.is_empty() {
                    bad.insert(p.slug.clone(), json!(u));
                }
            }
            if !bad.is_empty() {
                return Err(AppError::Invalid {
                    message: "Some chosen precons have cards the simulator can't play".into(),
                    details: json!({"unplayable_precons": bad}),
                });
            }
            (picked, None, Box::new(|k| format!("{k} chosen precons")), None)
        }
    };
    let mut chosen: Vec<&PreconEntry> = Vec::new();
    let mut skipped: Vec<String> = Vec::new();
    for p in ordered {
        if n.is_some_and(|n| chosen.len() >= n) {
            break;
        }
        if choice.kind != "precons_ids" && !playable(p).is_empty() {
            skipped.push(p.name.clone());
            continue;
        }
        chosen.push(p);
    }
    if !skipped.is_empty() {
        warnings.push(format!("Left out {} precons with cards the simulator can't play: {}", skipped.len(), shown(&skipped)));
    }
    if let Some(n) = n
        && chosen.len() < n
    {
        warnings.push(format!("Only {} precons fit, not {n}", chosen.len()));
    }
    let opponents: Vec<LabList> =
        chosen.iter().map(|p| make_list(&p.lab_id, &p.name, json!({"kind": "precon", "id": p.slug}), p.cards.clone())).collect();
    let info = FieldInfo {
        kind: choice.kind.clone(),
        n,
        ids: choice.ids.clone(),
        every_pod: 0,
        label: label(opponents.len()),
        run: run_used,
        decks: opponents.len(),
    };
    Ok(Field { opponents, info, warnings })
}

async fn my_decks_field(pool: &SqlitePool, owner: &str, choice: &FieldChoice, tested: &[&str], sim: &Check<'_>) -> AppResult<Field> {
    let explicit = !choice.ids.is_empty();
    let mut rows: Vec<(String, String, String)> = Vec::new();
    let mut warnings = Vec::new();
    if explicit {
        for id in &choice.ids {
            let row: Option<(String, String, String)> = sqlx::query_as(
                "SELECT d.id, d.name, v.cards FROM decks d JOIN deck_versions v ON v.id = d.current_version_id
                 WHERE d.id = ? AND d.owner_id = ? AND d.archived = 0",
            )
            .bind(id)
            .bind(owner)
            .fetch_optional(pool)
            .await?;
            let row = row.ok_or(AppError::NotFound("deck"))?;
            if !rows.iter().any(|r| r.0 == row.0) {
                rows.push(row);
            }
        }
    } else {
        rows = sqlx::query_as(
            "SELECT d.id, d.name, v.cards FROM decks d JOIN deck_versions v ON v.id = d.current_version_id
             WHERE d.owner_id = ? AND d.archived = 0 ORDER BY IFNULL(d.folder, ''), d.name, d.id",
        )
        .bind(owner)
        .fetch_all(pool)
        .await?;
    }
    let lists: Vec<(String, String, Vec<LabCard>)> = rows
        .into_iter()
        .filter(|(id, name, _)| {
            let is_tested = tested.contains(&id.as_str());
            if is_tested && explicit {
                warnings.push(format!("{name} is one of the lists being tested, so it isn't in the field"));
            }
            !is_tested
        })
        .map(|(id, name, cards)| Ok((id, name, from_deck_cards(serde_json::from_str(&cards).map_err(anyhow::Error::from)?))))
        .collect::<AppResult<_>>()?;
    // A deck too big to work with is set aside before its cards are merged, looked up or checked.
    let mut oversized: Vec<(String, String, String)> = Vec::new();
    let lists: Vec<(String, String, Vec<LabCard>)> = lists
        .into_iter()
        .filter_map(|(id, name, cards)| match size_problem(cards.iter().map(|c| (c.name.as_str(), u64::from(c.qty)))) {
            Some(p) => {
                oversized.push((id, name, p));
                None
            }
            None => Some((id, name, normalize(cards))),
        })
        .collect();
    let all_cards: Vec<&[LabCard]> = lists.iter().map(|l| l.2.as_slice()).collect();
    let info = card_info(pool, &all_cards).await?;
    let mut opponents = Vec::new();
    let mut problems = serde_json::Map::new();
    let mut skipped = Vec::new();
    for (id, name, p) in oversized {
        if explicit {
            problems.insert(id, json!({"name": name, "problems": [p]}));
        } else {
            skipped.push(name);
        }
    }
    for (id, name, cards) in lists {
        let mut why = check_list(&cards, &info).blocking;
        // Only a deck that could be simulated is sent to the rules engine.
        if why.is_empty() {
            let unknown = sim.unknown(&cards);
            if !unknown.is_empty() {
                why.push(format!("cards the simulator can't play: {}", unknown.join(", ")));
            }
        }
        if why.is_empty() {
            opponents.push(make_list(&format!("deck/{id}"), &name, json!({"kind": "deck", "id": id}), cards));
        } else if explicit {
            problems.insert(id, json!({"name": name, "problems": why}));
        } else {
            skipped.push(name);
        }
    }
    if !problems.is_empty() {
        return Err(AppError::Invalid { message: "Some of the chosen decks can't be simulated".into(), details: json!({"unplayable_decks": problems}) });
    }
    if !skipped.is_empty() {
        warnings.push(format!("Left out {} of your decks that aren't 100 cards with a commander, or have cards the simulator can't play: {}", skipped.len(), shown(&skipped)));
    }
    let info = FieldInfo {
        kind: choice.kind.clone(),
        n: None,
        ids: choice.ids.clone(),
        every_pod: 0,
        label: format!("{} of your decks", opponents.len()),
        run: None,
        decks: opponents.len(),
    };
    Ok(Field { opponents, info, warnings })
}

fn default_name(base: &str, variant: &VariantDisplay, text_variant: bool) -> String {
    if text_variant {
        return format!("{base} vs a pasted list");
    }
    let line = |sign: &str, c: &LabCard| if c.qty > 1 { format!("{sign}{} {}", c.qty, c.name) } else { format!("{sign}{}", c.name) };
    let mut parts: Vec<String> = variant.cut.iter().map(|c| line("\u{2212}", c)).collect();
    parts.extend(variant.added.iter().map(|c| line("+", c)));
    let mut name = format!("{base}: ");
    for (i, p) in parts.iter().enumerate() {
        if name.chars().count() + p.chars().count() > MAX_NAME - 12 {
            name.push_str(&format!("and {} more", parts.len() - i));
            return name;
        }
        if i > 0 {
            name.push_str(", ");
        }
        name.push_str(p);
    }
    name
}

/// A new run's seed: random, so no two runs play the same pods.
fn new_seed() -> u64 {
    // A test that asserts a simulated verdict names the seed, so its pods are the same every time.
    #[cfg(test)]
    if let Some(seed) = test_seed::take() {
        return seed;
    }
    u64::from_le_bytes(uuid::Uuid::new_v4().as_bytes()[..8].try_into().expect("8 bytes"))
}

/// Tests only: the seed of the next run created on this thread. A verdict is statistics over the
/// run's pods, and the pods' seeds come from the run's seed, so with a random seed a test that
/// asserts "better" fails once in a while (50 pods of the tests' fake simulator: about 1 run in
/// 175). Each test has its own thread, so one test's seed never reaches another.
#[cfg(test)]
pub(crate) mod test_seed {
    thread_local! {
        static NEXT: std::cell::Cell<Option<u64>> = const { std::cell::Cell::new(None) };
    }

    pub fn set(seed: u64) {
        NEXT.with(|next| next.set(Some(seed)));
    }

    pub(super) fn take() -> Option<u64> {
        NEXT.with(|next| next.take())
    }
}

/// [`create_with`] under the default lab caps (tests; the server passes its configured caps).
#[cfg(test)]
pub async fn create(pool: &SqlitePool, user: &User, req: NewExperiment, sim: &dyn Simulator) -> AppResult<ExperimentDetail> {
    create_with(pool, user, req, sim, &LabQuota::default(), &ForgeAccess::default()).await
}

/// The experiment with this owner's op id, if a create already used it.
async fn by_op_id(pool: &SqlitePool, user: &User, op_id: Option<&str>) -> AppResult<Option<ExperimentDetail>> {
    let Some(op) = op_id else { return Ok(None) };
    if op.len() > 100 {
        return Err(AppError::bad("op_id is too long"));
    }
    let existing: Option<String> = sqlx::query_scalar("SELECT id FROM lab_experiments WHERE owner_id = ? AND op_id = ?").bind(&user.id).bind(op).fetch_optional(pool).await?;
    match existing {
        Some(id) => Ok(Some(detail(pool, &user.id, &id).await?)),
        None => Ok(None),
    }
}

/// Whether `user` may ask for `games` games.
pub(crate) fn check_games(user: &User, games: u32) -> AppResult<()> {
    let ok = if user.is_admin { games >= 2 && games <= ADMIN_MAX_GAMES && games % 2 == 0 } else { game_choices(user).contains(&games) };
    if ok {
        return Ok(());
    }
    Err(AppError::bad(match tier(user) {
        Tier::Admin => format!("games must be an even number from 2 to {ADMIN_MAX_GAMES}"),
        Tier::Full => "games must be 100, 200 or 400".to_string(),
        Tier::Standard => format!("games must be {} on your account. {}", OPEN_GAME_CHOICES[0], crate::auth::ASK_FOR_MORE),
        Tier::Short => format!("games must be {SHORT_GAMES} on your account, which runs one short simulation a day. {}", crate::auth::ASK_FOR_MORE),
    }))
}

/// Names per list as a 400's details: base and variant (and entrants by index, for versus).
fn per_list(per: &[(Which, Vec<String>)]) -> Value {
    let (mut base, mut variant, mut entrants) = (Vec::<String>::new(), Vec::<String>::new(), serde_json::Map::new());
    for (w, v) in per {
        match w {
            Which::Base | Which::DeckA => base.extend(v.iter().cloned()),
            Which::Variant | Which::DeckB => variant.extend(v.iter().cloned()),
            Which::Entrant(i) => {
                entrants.insert(i.to_string(), json!(v));
            }
        }
    }
    let mut out = json!({"base": base, "variant": variant});
    if !entrants.is_empty() {
        out["entrants"] = Value::Object(entrants);
    }
    out
}

/// Refuse lists with cards Yama or the rules engine doesn't know (`known` adds the names a pasted
/// list already couldn't find).
fn refuse_unknown(lists: &[(Which, &LabList, &[String])], sim: &Check<'_>) -> AppResult<()> {
    let mut per: Vec<(Which, Vec<String>)> = Vec::new();
    for (w, list, known) in lists {
        let mut u: Vec<String> = known.to_vec();
        for n in sim.unknown(&list.cards) {
            if !u.contains(&n) {
                u.push(n);
            }
        }
        per.push((*w, u));
    }
    if per.iter().all(|(_, u)| u.is_empty()) {
        return Ok(());
    }
    let mut all: Vec<String> = Vec::new();
    for n in per.iter().flat_map(|(_, u)| u) {
        if !all.contains(n) {
            all.push(n.clone());
        }
    }
    Err(AppError::Invalid {
        message: format!("These cards can't be simulated (Yama or the rules engine doesn't know them): {}", shown(&all)),
        details: json!({"unknown": per_list(&per)}),
    })
}

/// Refuse lists a game can't be played with (size, commanders).
fn refuse_blocking(checked: &[(Which, &Checked)]) -> AppResult<()> {
    if checked.iter().all(|(_, c)| c.blocking.is_empty()) {
        return Ok(());
    }
    let first: Vec<String> = checked.iter().flat_map(|(w, c)| c.blocking.iter().map(move |e| format!("{}: {e}", w.label()))).collect();
    let per: Vec<(Which, Vec<String>)> = checked.iter().map(|(w, c)| (*w, c.blocking.clone())).collect();
    Err(AppError::Invalid {
        message: format!("A simulated game needs 100 cards and a valid commander. {}", first.join("; ")),
        details: json!({"problems": per_list(&per)}),
    })
}

fn list_display(list: &LabList, checked: &Checked, info: &HashMap<String, Card>) -> ListDisplay {
    let art = list.cards.iter().find(|c| c.commander).and_then(|c| info.get(c.oracle_id.as_deref()?)).and_then(|card| {
        Some(Art { url: card.image_art_crop.clone()?, artist: card.artist.clone(), card: card.name.clone() })
    });
    ListDisplay { label: list.label.clone(), commanders: checked.commanders.clone(), color_identity: checked.color_identity.clone(), art, source: list.source.clone() }
}

/// A group per list for the tournament schedule: lists with the same commanders are versions of
/// one deck (yours, its stock precon, a variant) and share a group. A list without a commander
/// is its own.
fn deck_families<'a>(lists: impl Iterator<Item = &'a LabList>) -> Vec<usize> {
    let mut groups: HashMap<Vec<String>, usize> = HashMap::new();
    lists
        .enumerate()
        .map(|(i, l)| {
            let mut key: Vec<String> = l.cards.iter().filter(|c| c.commander).map(|c| c.oracle_id.clone().unwrap_or_else(|| c.name.to_lowercase())).collect();
            if key.is_empty() {
                key.push(format!("#{i}"));
            }
            key.sort();
            let next = groups.len();
            *groups.entry(key).or_insert(next)
        })
        .collect()
}

/// The opponents some game uses, with how many games (pods) each sits in.
fn used_opponents(field: Vec<LabList>, games: &[pairing::ScheduledGame], per_pod: bool) -> Vec<Opponent> {
    field
        .into_iter()
        .filter_map(|list| {
            let n = games.iter().filter(|g| (!per_pod || g.ord % 2 == 0) && g.spec.decks.contains(&list.id)).count();
            (n > 0).then_some(Opponent { list, pods: n })
        })
        .collect()
}

/// A name of at most MAX_NAME characters.
fn clip(name: &str) -> String {
    name.chars().take(MAX_NAME).collect()
}

/// The field a request asks for, required for every mode but versus with no empty seat.
fn field_choice(req: &NewExperiment) -> AppResult<&FieldChoice> {
    req.field.as_ref().ok_or_else(|| AppError::bad("field is required: choose who the lists play against"))
}

/// An experiment ready to store: its spec, name and games.
struct Built {
    spec: ExperimentSpec,
    name: String,
    games: Vec<pairing::ScheduledGame>,
}

/// Check the request, freeze the lists and the field, schedule the games and store it all. With an
/// `op_id` the owner already used, returns that experiment unchanged.
pub async fn create_with(
    pool: &SqlitePool,
    user: &User,
    req: NewExperiment,
    sim: &dyn Simulator,
    quota: &LabQuota,
    fa: &ForgeAccess,
) -> AppResult<ExperimentDetail> {
    let op_id = req.op_id.as_deref().map(str::trim).filter(|s| !s.is_empty()).map(String::from);
    // A retry of a create that already happened answers with it, even after the grant is gone.
    if let Some(d) = by_op_id(pool, user, op_id.as_deref()).await? {
        return Ok(d);
    }
    let mode = Mode::parse(req.mode.as_deref())?;
    let route = super::remote::Route::parse(req.runner.as_deref()).map_err(AppError::bad)?;
    let engines = engines_for(&req, fa)?;
    check_may_start(user, &engines, quota)?;
    check_games(user, req.games)?;
    let difficulty = canonical_difficulty(req.difficulty.as_deref().unwrap_or(DEFAULT_DIFFICULTY))?;
    if !user.is_admin && !USER_DIFFICULTIES.contains(&difficulty.as_str()) {
        return Err(AppError::bad("difficulty must be Easy or Medium"));
    }
    let cost = engines.mode.cost(req.games);
    // Refuse a user at the limit before building anything; it is checked again where it counts,
    // in the transaction that stores the experiment.
    check_allowance(&mut *pool.acquire().await?, user, cost, quota, false).await?;

    // With Forge playing, Forge's answers about every card a field could use (precons and the
    // owner's decks), so precons Forge can't play are left out like phase's.
    let (forge_cards, forge_warning) = if engines.mode.forge() { forge_cards_for(pool, &user.id, fa).await? } else { (None, None) };
    let chk = Check { sim, phase: engines.mode.phase(), forge: forge_cards.as_deref() };
    let id = new_id();
    let seed = new_seed();
    let mut built = match mode {
        Mode::Change => build_change(pool, user, &req, &chk, &id, seed, &difficulty).await?,
        Mode::Solo => build_solo(pool, user, &req, &chk, &id, seed, &difficulty).await?,
        Mode::Compare => build_compare(pool, user, &req, &chk, &id, seed, &difficulty).await?,
        Mode::Versus | Mode::Tournament => build_versus(pool, user, &req, &chk, &id, seed, &difficulty).await?,
    };
    // A pasted list's names weren't asked about yet: ask now, and refuse what Forge can't play.
    if let (Some(cards), Some(client)) = (&forge_cards, &fa.client) {
        refuse_forge_unknown(client.as_ref(), cards, &built.spec).await?;
    }
    built.spec.warnings.extend(forge_warning);
    built.spec.engines = engines;
    let name = req.name.as_deref().map(str::trim).filter(|n| !n.is_empty()).map(clip).unwrap_or(built.name);
    let mode = built.spec.engines.mode;
    let cost = mode.cost(built.games.len() as u32);
    let games = for_engines(built.games, mode);
    attach_combos(pool, &mut built.spec).await;
    store_new(pool, user, &id, op_id.as_deref(), &name, &built.spec, &games, cost, &chk, quota, fa.engine.as_deref(), route).await
}

/// The engines a request asks for. Forge needs this server's Forge worker (it may be offline:
/// its games then wait).
fn engines_for(req: &NewExperiment, fa: &ForgeAccess) -> AppResult<Engines> {
    let mode = EngineMode::parse(req.engine.as_deref()).map_err(AppError::bad)?;
    if !mode.forge() {
        return Ok(Engines { mode, forge_ai: None });
    }
    if fa.client.is_none() {
        return Err(AppError::Unavailable("Forge isn't set up on this server, so runs use Phase only".into()));
    }
    Ok(Engines { mode, forge_ai: Some(forge::canonical_profile(req.forge_ai.as_deref()).map_err(AppError::bad)?) })
}

/// Every card name a field for `owner` could use: the precons and the owner's decks.
async fn field_names(pool: &SqlitePool, owner: &str) -> AppResult<Vec<String>> {
    let mut names: Vec<String> = sqlx::query_scalar(
        "SELECT DISTINCT json_extract(c.value, '$.name') FROM precons p, json_each(p.cards) c WHERE json_extract(c.value, '$.name') IS NOT NULL",
    )
    .fetch_all(pool)
    .await?;
    let decks: Vec<String> = sqlx::query_scalar(
        "SELECT DISTINCT json_extract(c.value, '$.name') FROM decks d JOIN deck_versions v ON v.id = d.current_version_id, json_each(v.cards) c
         WHERE d.owner_id = ? AND d.archived = 0 AND json_extract(c.value, '$.name') IS NOT NULL",
    )
    .bind(owner)
    .fetch_all(pool)
    .await?;
    names.extend(decks);
    Ok(names)
}

/// Forge's answers about every name a field could use, or a warning when they can't be had (the
/// worker is offline: the run is made anyway, and its Forge games wait for the worker).
async fn forge_cards_for(pool: &SqlitePool, owner: &str, fa: &ForgeAccess) -> AppResult<(Option<Arc<ForgeCards>>, Option<String>)> {
    const UNCHECKED: &str = "games with cards Forge doesn't know will end as errors";
    let (Some(client), Some(cards)) = (&fa.client, &fa.cards) else {
        return Ok((None, Some(format!("The Forge worker is offline, so Forge's card support wasn't checked: {UNCHECKED}. Its games wait until it is back."))));
    };
    match forge::ensure_cards(client.as_ref(), cards, field_names(pool, owner).await?).await {
        Ok(()) => Ok((Some(Arc::clone(cards)), None)),
        Err(e) => Ok((None, Some(format!("Forge's card support couldn't be checked ({e}): {UNCHECKED}.")))),
    }
}

/// The lists a run tests, as the error details name them.
fn tested_lists(spec: &ExperimentSpec) -> Vec<(Which, &LabList)> {
    match spec.mode {
        Mode::Versus | Mode::Tournament => spec.entrants.iter().enumerate().map(|(i, l)| (Which::Entrant(i), l)).collect(),
        Mode::Compare => std::iter::once((Which::DeckA, &spec.base)).chain(spec.variant.iter().map(|v| (Which::DeckB, v))).collect(),
        _ => std::iter::once((Which::Base, &spec.base)).chain(spec.variant.iter().map(|v| (Which::Variant, v))).collect(),
    }
}

/// Refuse a run whose tested lists have cards Forge doesn't know (asking the worker about any
/// name it hasn't been asked about). A failed check refuses nothing: the games will say so.
async fn refuse_forge_unknown(client: &dyn forge::ForgeClient, cards: &ForgeCards, spec: &ExperimentSpec) -> AppResult<()> {
    let lists = tested_lists(spec);
    let names: Vec<String> = lists.iter().flat_map(|(_, l)| l.cards.iter().map(|c| c.name.clone())).collect();
    if forge::ensure_cards(client, cards, names).await.is_err() {
        return Ok(());
    }
    let per: Vec<(Which, Vec<String>)> = lists.iter().map(|(w, l)| (*w, cards.unknown(&l.cards, false))).collect();
    if per.iter().all(|(_, u)| u.is_empty()) {
        return Ok(());
    }
    let mut all: Vec<String> = Vec::new();
    for n in per.iter().flat_map(|(_, u)| u) {
        if !all.contains(n) {
            all.push(n.clone());
        }
    }
    Err(AppError::Invalid {
        message: format!("Forge can't play these cards ({} doesn't know them): {}. Run on Phase only, or swap them out.", cards.engine(), shown(&all)),
        details: json!({"unknown": per_list(&per), "engine": "forge"}),
    })
}

async fn build_change(pool: &SqlitePool, user: &User, req: &NewExperiment, sim: &Check<'_>, id: &str, seed: u64, difficulty: &str) -> AppResult<Built> {
    let base_choice = req.base.as_ref().ok_or_else(|| AppError::bad("base is required"))?;
    let base = base_list(pool, &user.id, base_choice).await?;
    let (variant, variant_unknown, change_problems) = variant_list(pool, &base.list, &req.variant).await?;
    refuse_unknown(&[(Which::Base, &base.list, &base.unknown), (Which::Variant, &variant, &variant_unknown)], sim)?;
    if !change_problems.is_empty() {
        return Err(AppError::Invalid { message: change_problems.join("; "), details: json!({"problems": {"base": [], "variant": change_problems}}) });
    }
    let info = card_info(pool, &[&base.list.cards, &variant.cards]).await?;
    let (cb, cv) = (check_list(&base.list.cards, &info), check_list(&variant.cards, &info));
    refuse_blocking(&[(Which::Base, &cb), (Which::Variant, &cv)])?;
    if base.list.sha256 == variant.sha256 {
        return Err(AppError::bad("The changed list is the same as the base list"));
    }
    let (added, cut) = diff(&base.list.cards, &variant.cards);
    let field = field_for(pool, &user.id, field_choice(req)?, &base, &[], &cb.commanders, sim).await?;
    if field.opponents.len() < MIN_FIELD {
        return Err(AppError::bad(format!("The field needs at least {MIN_FIELD} decks to fill the pods; this one has {}", field.opponents.len())));
    }
    let mut warnings = field.warnings.clone();
    warnings.extend(cb.warnings.iter().map(|w| format!("Base list: {w}")));
    warnings.extend(cv.warnings.iter().filter(|w| !cb.warnings.contains(w)).map(|w| format!("Changed list: {w}")));
    let text_variant = req.variant.text.is_some();
    let variant_display = VariantDisplay { label: variant.label.clone(), added, cut };
    let name = default_name(&base.list.label, &variant_display, text_variant);
    let pods = (req.games / 2) as usize;
    let templates = pairing::templates_with(field.opponents.len(), field.info.every_pod, pods, seed);
    let field_ids: Vec<String> = field.opponents.iter().map(|o| o.id.clone()).collect();
    let games = pairing::schedule(&id[..8], &templates, &field_ids, difficulty, &LIMITS);
    // Opponents no pod uses aren't stored (a big field with few pods).
    let opponents = used_opponents(field.opponents, &games, true);
    let spec = ExperimentSpec {
        version: 1,
        mode: Mode::Change,
        seed,
        pod: POD,
        pods,
        games_per_deck: None,
        difficulty: difficulty.to_string(),
        limits: LIMITS,
        display: Display { mode: Mode::Change, base: list_display(&base.list, &cb, &info), variant: Some(variant_display), entrants: vec![], field: field.info },
        base: base.list,
        variant: Some(variant),
        entrants: vec![],
        opponents,
        warnings,
        engines: Engines::default(),
    };
    Ok(Built { spec, name, games })
}

async fn build_solo(pool: &SqlitePool, user: &User, req: &NewExperiment, sim: &Check<'_>, id: &str, seed: u64, difficulty: &str) -> AppResult<Built> {
    let base_choice = req.base.as_ref().ok_or_else(|| AppError::bad("base is required"))?;
    let base = base_list(pool, &user.id, base_choice).await?;
    refuse_unknown(&[(Which::Base, &base.list, &base.unknown)], sim)?;
    let info = card_info(pool, &[&base.list.cards]).await?;
    let cb = check_list(&base.list.cards, &info);
    refuse_blocking(&[(Which::Base, &cb)])?;
    let field = field_for(pool, &user.id, field_choice(req)?, &base, &[], &cb.commanders, sim).await?;
    if field.opponents.len() < MIN_FIELD {
        return Err(AppError::bad(format!("The field needs at least {MIN_FIELD} decks to fill the pods; this one has {}", field.opponents.len())));
    }
    let mut warnings = field.warnings.clone();
    warnings.extend(cb.warnings.iter().map(|w| format!("The list: {w}")));
    let pods = req.games as usize;
    let templates = pairing::templates_with(field.opponents.len(), field.info.every_pod, pods, seed);
    let field_ids: Vec<String> = field.opponents.iter().map(|o| o.id.clone()).collect();
    let games = pairing::schedule_solo(&id[..8], &templates, &field_ids, difficulty, &LIMITS);
    let opponents = used_opponents(field.opponents, &games, false);
    let name = clip(&format!("{} as it is", base.list.label));
    let spec = ExperimentSpec {
        version: 1,
        mode: Mode::Solo,
        seed,
        pod: POD,
        pods,
        games_per_deck: None,
        difficulty: difficulty.to_string(),
        limits: LIMITS,
        display: Display { mode: Mode::Solo, base: list_display(&base.list, &cb, &info), variant: None, entrants: vec![], field: field.info },
        base: base.list,
        variant: None,
        entrants: vec![],
        opponents,
        warnings,
        engines: Engines::default(),
    };
    Ok(Built { spec, name, games })
}

async fn build_compare(pool: &SqlitePool, user: &User, req: &NewExperiment, sim: &Check<'_>, id: &str, seed: u64, difficulty: &str) -> AppResult<Built> {
    let a_choice = req.base.as_ref().ok_or_else(|| AppError::bad("base is required: the first deck"))?;
    let b_choice = req.other.as_ref().ok_or_else(|| AppError::bad("other is required: the second deck"))?;
    let a = pick_list(pool, &user.id, a_choice, BASE_ID, Which::DeckA).await?;
    let b = pick_list(pool, &user.id, b_choice, VARIANT_ID, Which::DeckB).await?;
    refuse_unknown(&[(Which::DeckA, &a.list, &a.unknown), (Which::DeckB, &b.list, &b.unknown)], sim)?;
    let info = card_info(pool, &[&a.list.cards, &b.list.cards]).await?;
    let (ca, cb) = (check_list(&a.list.cards, &info), check_list(&b.list.cards, &info));
    refuse_blocking(&[(Which::DeckA, &ca), (Which::DeckB, &cb)])?;
    if a.list.sha256 == b.list.sha256 {
        return Err(AppError::bad("The two decks are the same list; pick two different decks"));
    }
    let field = field_for(pool, &user.id, field_choice(req)?, &a, &[&b], &ca.commanders, sim).await?;
    if field.opponents.len() < MIN_FIELD {
        return Err(AppError::bad(format!("The field needs at least {MIN_FIELD} decks to fill the pods; this one has {}", field.opponents.len())));
    }
    let mut warnings = field.warnings.clone();
    warnings.extend(ca.warnings.iter().map(|w| format!("{}: {w}", a.list.label)));
    warnings.extend(cb.warnings.iter().map(|w| format!("{}: {w}", b.list.label)));
    let pods = (req.games / 2) as usize;
    let templates = pairing::templates_with(field.opponents.len(), field.info.every_pod, pods, seed);
    let field_ids: Vec<String> = field.opponents.iter().map(|o| o.id.clone()).collect();
    let games = pairing::schedule(&id[..8], &templates, &field_ids, difficulty, &LIMITS);
    let opponents = used_opponents(field.opponents, &games, true);
    let (da, db) = (list_display(&a.list, &ca, &info), list_display(&b.list, &cb, &info));
    let name = clip(&format!("{} vs {}", a.list.label, b.list.label));
    let spec = ExperimentSpec {
        version: 1,
        mode: Mode::Compare,
        seed,
        pod: POD,
        pods,
        games_per_deck: None,
        difficulty: difficulty.to_string(),
        limits: LIMITS,
        display: Display {
            mode: Mode::Compare,
            base: da.clone(),
            variant: Some(VariantDisplay { label: b.list.label.clone(), added: vec![], cut: vec![] }),
            entrants: vec![da, db],
            field: field.info,
        },
        base: a.list,
        variant: Some(b.list),
        entrants: vec![],
        opponents,
        warnings,
        engines: Engines::default(),
    };
    Ok(Built { spec, name, games })
}

async fn build_versus(pool: &SqlitePool, user: &User, req: &NewExperiment, sim: &Check<'_>, id: &str, seed: u64, difficulty: &str) -> AppResult<Built> {
    let tournament = Mode::parse(req.mode.as_deref())? == Mode::Tournament;
    let mode = if tournament { Mode::Tournament } else { Mode::Versus };
    let n = req.entrants.len();
    let (min, max) = if tournament { (1, MAX_TOURNAMENT_ENTRANTS) } else { (MIN_ENTRANTS, MAX_ENTRANTS) };
    if !(min..=max).contains(&n) {
        return Err(AppError::bad(format!("entrants: pick {min} to {max} decks to play each other")));
    }
    let pod = req.pod.unwrap_or(POD);
    if tournament && pod != POD { return Err(AppError::bad("Tournaments use four-player pods")); }
    if pod != POD && pod != 2 {
        return Err(AppError::bad("pod must be 4, or 2 for 1v1"));
    }
    if pod == 2 && n != 2 {
        return Err(AppError::bad("1v1 needs exactly two decks"));
    }
    let mut lists: Vec<Base> = Vec::with_capacity(n);
    for (i, c) in req.entrants.iter().enumerate() {
        lists.push(pick_list(pool, &user.id, c, &format!("e{i}"), Which::Entrant(i)).await?);
    }
    let mut tournament_warnings = Vec::new();
    let mut tournament_field = None;
    if tournament {
        if let Some(choice) = &req.field {
            let info = card_info(pool, &[&lists[0].list.cards]).await?;
            let c = check_list(&lists[0].list.cards, &info);
            let others: Vec<&Base> = lists[1..].iter().collect();
            let field = build_field(pool, &user.id, choice, &lists[0], &others, &c.commanders, sim).await?;
            tournament_warnings.extend(field.warnings);
            tournament_field = Some(field.info);
            lists.extend(field.opponents.into_iter().map(|o| Base { list: o, precon: None, deck: None, unknown: vec![] }));
        }
        // A stock deck also present as a benchmark must not get two votes in the field.
        let mut seen = HashSet::new();
        lists.retain(|b| {
            let keep = seen.insert(b.list.sha256.clone());
            if !keep { tournament_warnings.push(format!("{} is identical to an earlier entrant and was left out", b.list.label)); }
            keep
        });
        if !(POD..=MAX_TOURNAMENT_ENTRANTS).contains(&lists.len()) {
            return Err(AppError::bad(format!("A tournament needs 4 to {MAX_TOURNAMENT_ENTRANTS} distinct decks after duplicate lists are removed")));
        }
        for (i, b) in lists.iter_mut().enumerate() { b.list.id = format!("e{i}"); }
    }
    let n = lists.len();
    let unknown_input: Vec<(Which, &LabList, &[String])> = lists.iter().enumerate().map(|(i, b)| (Which::Entrant(i), &b.list, b.unknown.as_slice())).collect();
    refuse_unknown(&unknown_input, sim)?;
    let all_cards: Vec<&[LabCard]> = lists.iter().map(|b| b.list.cards.as_slice()).collect();
    let info = card_info(pool, &all_cards).await?;
    let checked: Vec<Checked> = lists.iter().map(|b| check_list(&b.list.cards, &info)).collect();
    let blocking_input: Vec<(Which, &Checked)> = checked.iter().enumerate().map(|(i, c)| (Which::Entrant(i), c)).collect();
    refuse_blocking(&blocking_input)?;
    for i in 0..n {
        for j in i + 1..n {
            if lists[i].list.sha256 == lists[j].list.sha256 {
                return Err(AppError::bad(format!("Deck {} and deck {} are the same list; pick different decks", i + 1, j + 1)));
            }
        }
    }
    let need = pod.saturating_sub(n);
    let mut warnings = tournament_warnings;
    let (fillers, field_info) = if need > 0 {
        let choice = req.field.as_ref().ok_or_else(|| AppError::bad("field is required: choose the precons that fill the empty seats"))?;
        let others: Vec<&Base> = lists[1..].iter().collect();
        let field = build_field(pool, &user.id, choice, &lists[0], &others, &checked[0].commanders, sim).await?;
        if field.opponents.len() < need {
            return Err(AppError::bad(format!("The field needs at least {need} decks to fill the empty seats; this one has {}", field.opponents.len())));
        }
        warnings.extend(field.warnings.clone());
        (field.opponents, field.info)
    } else {
        (vec![], FieldInfo { kind: "none".into(), n: None, ids: vec![], every_pod: 0, label: "No other decks".into(), run: None, decks: 0 })
    };
    for (b, c) in lists.iter().zip(&checked) {
        warnings.extend(c.warnings.iter().map(|w| format!("{}: {w}", b.list.label)));
    }
    let entrant_ids: Vec<String> = lists.iter().map(|b| b.list.id.clone()).collect();
    let filler_ids: Vec<String> = fillers.iter().map(|o| o.id.clone()).collect();
    if tournament && !user.is_admin {
        let limit = game_choices(user).iter().copied().max().unwrap_or(100) as usize;
        let minimum = (n * req.games as usize).div_ceil(POD);
        if minimum > limit {
            return Err(AppError::bad(format!("This tournament needs at least {minimum} games per engine; your experiment limit is {limit}. Choose fewer decks or a smaller per-deck target.")));
        }
    }
    let games = if tournament {
        let families = deck_families(lists.iter().map(|b| &b.list));
        pairing::schedule_tournament(&id[..8], &entrant_ids, &families, req.games as usize, seed, difficulty, &LIMITS)
    } else {
        pairing::schedule_versus(&id[..8], &entrant_ids, &filler_ids, pod, req.games as usize, seed, difficulty, &LIMITS)
    };
    let total_games = games.len();
    if tournament && !user.is_admin && total_games > game_choices(user).iter().copied().max().unwrap_or(100) as usize {
        return Err(AppError::bad("Seat rotation rounding exceeds your experiment limit; choose fewer decks"));
    }
    let field_info = tournament_field.unwrap_or(field_info);
    let opponents = used_opponents(fillers, &games, false);
    let displays: Vec<ListDisplay> = lists.iter().zip(&checked).map(|(b, c)| list_display(&b.list, c, &info)).collect();
    let labels: Vec<&str> = lists.iter().map(|b| b.list.label.as_str()).collect();
    let name = if tournament { format!("Tournament: {n} decks") } else { clip(&labels.join(" vs ")) };
    let entrants: Vec<LabList> = lists.into_iter().map(|b| b.list).collect();
    let spec = ExperimentSpec {
        version: 1,
        mode,
        seed,
        pod,
        pods: total_games,
        games_per_deck: tournament.then_some(req.games),
        difficulty: difficulty.to_string(),
        limits: LIMITS,
        display: Display { mode, base: displays[0].clone(), variant: None, entrants: displays, field: field_info },
        base: entrants[0].clone(),
        variant: None,
        entrants,
        opponents,
        warnings,
        engines: Engines::default(),
    };
    Ok(Built { spec, name, games })
}

/// Store a new experiment, its usage and its games in one transaction, after the op id and the
/// limits are checked again inside it.
#[allow(clippy::too_many_arguments)]
async fn store_new(
    pool: &SqlitePool,
    user: &User,
    id: &str,
    op_id: Option<&str>,
    name: &str,
    spec: &ExperimentSpec,
    games: &[EngineGame],
    cost: u32,
    sim: &Check<'_>,
    quota: &LabQuota,
    forge_engine: Option<&str>,
    route: super::remote::Route,
) -> AppResult<ExperimentDetail> {
    let total = games.len() as i64;
    let stamp = now();
    // The run's label until its first results are in (then the result lines' builds are shown).
    let forge_label = forge_engine.unwrap_or("forge");
    let (engine, card_data, runner, difficulty) = match spec.engines.mode {
        EngineMode::Phase => (ENGINE.to_string(), sim.card_data(), RUNNER.to_string(), spec.difficulty.clone()),
        EngineMode::Forge => (forge_label.to_string(), format!("{forge_label} card scripts"), "yama forge worker".to_string(), spec.engines.profile().to_string()),
        EngineMode::Both => (format!("{ENGINE}, {forge_label}"), sim.card_data(), RUNNER.to_string(), spec.difficulty.clone()),
    };
    let mut tx = pool.begin().await?;
    // Writing first takes SQLite's write lock: a concurrent create by the same owner waits, so the
    // op id and the limit below are checked one request at a time.
    let inserted = sqlx::query(
        "INSERT INTO lab_experiments (id, owner_id, op_id, name, kind, status, spec, games_total, games_done, engine, card_data, runner, difficulty,
            created_at, updated_at)
         VALUES (?,?,?,?, 'paired', 'queued', ?,?, 0, ?,?,?,?,?,?) ON CONFLICT DO NOTHING",
    )
    .bind(id)
    .bind(&user.id)
    .bind(op_id)
    .bind(name)
    .bind(serde_json::to_string(spec).map_err(anyhow::Error::from)?)
    .bind(total)
    .bind(engine)
    .bind(card_data)
    .bind(runner)
    .bind(difficulty)
    .bind(&stamp)
    .bind(&stamp)
    .execute(&mut *tx)
    .await?
    .rows_affected();
    if inserted == 0 {
        // The same op id, committed by a concurrent request after the check above.
        drop(tx);
        let id: String = sqlx::query_scalar("SELECT id FROM lab_experiments WHERE owner_id = ? AND op_id = ?").bind(&user.id).bind(op_id).fetch_one(pool).await?;
        return detail(pool, &user.id, &id).await;
    }
    check_allowance(&mut tx, user, cost, quota, true).await?;
    sqlx::query("INSERT INTO lab_usage (experiment_id, owner_id, games, created_at) VALUES (?,?,?,?)")
        .bind(id)
        .bind(&user.id)
        .bind(i64::from(cost))
        .bind(&stamp)
        .execute(&mut *tx)
        .await?;
    insert_games(&mut tx, id, games).await?;
    if spec.engines.mode.phase() {
        // In the same transaction, so saget's own worker never starts a game of a routed run.
        let llm = games.iter().any(|g| g.engine == "phase" && g.game.spec.pilots.iter().flatten().any(|p| p.starts_with("llm:")));
        let current = super::worker::current_build(sim.sim);
        super::remote::route_new(&mut tx, &user.id, user.is_admin, id, spec.mode, llm, route, &current).await?;
    }
    tx.commit().await?;
    detail(pool, &user.id, id).await
}

/// Write an experiment's scheduled games, unplayed.
async fn insert_games(conn: &mut SqliteConnection, id: &str, games: &[EngineGame]) -> AppResult<()> {
    const COLS: usize = 5;
    const CHUNK: usize = 200;
    for chunk in games.chunks(CHUNK) {
        let placeholders = vec!["(?,?,?,?,?)"; chunk.len()].join(",");
        debug_assert_eq!(placeholders.matches('?').count(), chunk.len() * COLS);
        let sql = format!("INSERT INTO lab_experiment_games (experiment_id, game, ord, spec, engine) VALUES {placeholders}");
        // Only placeholders are interpolated; every value is bound.
        let mut q = sqlx::query(AssertSqlSafe(sql));
        for g in chunk {
            q = q.bind(id).bind(&g.game.game).bind(g.game.ord).bind(serde_json::to_string(&g.game.spec).map_err(anyhow::Error::from)?).bind(g.engine);
        }
        q.execute(&mut *conn).await?;
    }
    Ok(())
}

/// A run's name without a " (N games)" ending that an earlier "again" added.
fn without_games_suffix(name: &str) -> &str {
    if let Some(at) = name.rfind(" (")
        && let Some(n) = name[at + 2..].strip_suffix(" games)")
        && !n.is_empty()
        && n.chars().all(|c| c.is_ascii_digit())
    {
        return &name[..at];
    }
    name
}

/// [`again_with`] under the default lab caps (tests).
#[cfg(test)]
pub async fn again(pool: &SqlitePool, user: &User, id: &str, games: u32, op_id: Option<&str>, sim: &dyn Simulator) -> AppResult<ExperimentDetail> {
    again_with(pool, user, id, games, op_id, sim, &LabQuota::default(), &ForgeAccess::default()).await
}

/// Run one of the owner's experiments again with `games` games: the same frozen lists, opponents,
/// AI level and mode, a new seed. Anyone else's experiment is "not found".
#[allow(clippy::too_many_arguments)]
pub async fn again_with(
    pool: &SqlitePool,
    user: &User,
    id: &str,
    games: u32,
    op_id: Option<&str>,
    sim: &dyn Simulator,
    quota: &LabQuota,
    fa: &ForgeAccess,
) -> AppResult<ExperimentDetail> {
    let op_id = op_id.map(str::trim).filter(|s| !s.is_empty());
    if let Some(d) = by_op_id(pool, user, op_id).await? {
        return Ok(d);
    }
    let (old_name, text): (String, String) = sqlx::query_as("SELECT name, spec FROM lab_experiments WHERE id = ? AND owner_id = ?")
        .bind(id)
        .bind(&user.id)
        .fetch_optional(pool)
        .await?
        .ok_or(AppError::NotFound("experiment"))?;
    let old: ExperimentSpec = serde_json::from_str(&text).map_err(anyhow::Error::from)?;
    check_may_start(user, &old.engines, quota)?;
    check_games(user, games)?;
    if !user.is_admin && !USER_DIFFICULTIES.contains(&old.difficulty.as_str()) {
        return Err(AppError::bad("difficulty must be Easy or Medium"));
    }
    let engines = old.engines.clone();
    if engines.mode.forge() && fa.client.is_none() {
        return Err(AppError::Unavailable("Forge isn't set up on this server any more; start a new run on Phase".into()));
    }
    let cost = engines.mode.cost(games);
    check_allowance(&mut *pool.acquire().await?, user, cost, quota, false).await?;
    // With Forge playing, ask the worker about every list's names first (when it's online).
    let mut forge_warning = None;
    let forge_cards = match (engines.mode.forge(), &fa.client, &fa.cards) {
        (true, Some(client), Some(cards)) => {
            let names = std::iter::once(&old.base).chain(old.variant.iter()).chain(old.entrants.iter()).chain(old.opponents.iter().map(|o| &o.list));
            match forge::ensure_cards(client.as_ref(), cards, names.flat_map(|l| l.cards.iter().map(|c| c.name.clone())).collect::<Vec<_>>()).await {
                Ok(()) => Some(Arc::clone(cards)),
                Err(e) => {
                    forge_warning = Some(format!("Forge's card support couldn't be checked ({e}): games with cards Forge doesn't know will end as errors."));
                    None
                }
            }
        }
        (true, _, _) => {
            forge_warning = Some("The Forge worker is offline, so Forge's card support wasn't checked. Its games wait until it is back.".to_string());
            None
        }
        _ => None,
    };
    let chk = Check { sim, phase: engines.mode.phase(), forge: forge_cards.as_deref() };
    let sim = &chk;
    // The engine may have changed since: every list must still be playable.
    let mut tested: Vec<(Which, &LabList, &[String])> = vec![];
    match old.mode {
        Mode::Versus | Mode::Tournament => tested.extend(old.entrants.iter().enumerate().map(|(i, l)| (Which::Entrant(i), l, &[][..]))),
        _ => {
            tested.push((Which::Base, &old.base, &[]));
            if let Some(v) = &old.variant {
                tested.push((Which::Variant, v, &[]));
            }
        }
    }
    refuse_unknown(&tested, sim)?;
    let field: Vec<LabList> = old.opponents.iter().map(|o| o.list.clone()).collect();
    let unplayable: Vec<String> = field.iter().filter(|l| !sim.unknown(&l.cards).is_empty()).map(|l| l.label.clone()).collect();
    if !unplayable.is_empty() {
        return Err(AppError::bad(format!("Some opponents now have cards the simulator can't play: {}", shown(&unplayable))));
    }
    let new_id = new_id();
    let seed = new_seed();
    let field_ids: Vec<String> = field.iter().map(|l| l.id.clone()).collect();
    // Decks kept in every pod are stored first, and every game uses them, so they're all still here.
    let every = old.display.field.every_pod.min(field.len()).min(POD - 1);
    let (pods, scheduled) = match old.mode {
        Mode::Change | Mode::Compare | Mode::Solo => {
            if field.len() < MIN_FIELD {
                return Err(AppError::bad("This run's field is too small to fill new pods; start a new run instead"));
            }
            if old.mode == Mode::Solo {
                let templates = pairing::templates_with(field.len(), every, games as usize, seed);
                (games as usize, pairing::schedule_solo(&new_id[..8], &templates, &field_ids, &old.difficulty, &LIMITS))
            } else {
                let pods = (games / 2) as usize;
                let templates = pairing::templates_with(field.len(), every, pods, seed);
                (pods, pairing::schedule(&new_id[..8], &templates, &field_ids, &old.difficulty, &LIMITS))
            }
        }
        Mode::Tournament => {
            let ids: Vec<String> = old.entrants.iter().map(|l| l.id.clone()).collect();
            let families = deck_families(old.entrants.iter());
            let scheduled = pairing::schedule_tournament(&new_id[..8], &ids, &families, games as usize, seed, &old.difficulty, &LIMITS);
            (scheduled.len(), scheduled)
        }
        Mode::Versus => {
            let entrant_ids: Vec<String> = old.entrants.iter().map(|l| l.id.clone()).collect();
            if field.len() < old.pod.saturating_sub(entrant_ids.len()) {
                return Err(AppError::bad("This run's field is too small to fill new pods; start a new run instead"));
            }
            (games as usize, pairing::schedule_versus(&new_id[..8], &entrant_ids, &field_ids, old.pod, games as usize, seed, &old.difficulty, &LIMITS))
        }
    };
    if old.mode == Mode::Tournament && !user.is_admin && scheduled.len() > game_choices(user).iter().copied().max().unwrap_or(100) as usize {
        return Err(AppError::bad("This tournament exceeds your experiment game limit; start a smaller field instead"));
    }
    let cost = engines.mode.cost(scheduled.len() as u32);
    let per_pod = matches!(old.mode, Mode::Change | Mode::Compare);
    let mut spec = ExperimentSpec { seed, pods, opponents: used_opponents(field, &scheduled, per_pod), limits: LIMITS, ..old };
    if spec.mode == Mode::Tournament { spec.games_per_deck = Some(games); }
    spec.warnings.extend(forge_warning);
    let suffix = format!(" ({games} games)");
    let stem = without_games_suffix(&old_name);
    let name = format!("{}{suffix}", stem.chars().take(MAX_NAME.saturating_sub(suffix.chars().count())).collect::<String>());
    let games = for_engines(scheduled, engines.mode);
    // Played again on this engine: with the combos known now, whatever the earlier run had.
    attach_combos(pool, &mut spec).await;
    store_new(pool, user, &new_id, op_id, &name, &spec, &games, cost, sim, quota, fa.engine.as_deref(), super::remote::Route::Auto).await
}

/// Most games one engine plays in a run that games are added to.
pub const MAX_RUN_GAMES: usize = 4_000;

/// [`more_with`] under the default lab caps (tests).
#[cfg(test)]
pub async fn more(pool: &SqlitePool, user: &User, id: &str, games: u32, seen_pods: usize, sim: &dyn Simulator) -> AppResult<ExperimentDetail> {
    more_with(pool, user, id, games, seen_pods, sim, &LabQuota::default(), &ForgeAccess::default()).await
}

/// Add `games` games (per engine) to one of the owner's finished experiments: more pods on the
/// same frozen lists, opponents, AI level and engines, continuing its schedule from the same seed
/// (new pods, new shuffles), so the results so far and the new ones make one summary. `seen_pods`
/// is the pod count the caller saw: a request repeated after it was applied changes nothing.
/// Change, compare and solo runs only, and only while the engine that played them is the one
/// this server has (results from another engine are never pooled; run it again instead).
/// Anyone else's experiment is "not found".
#[allow(clippy::too_many_arguments)]
pub async fn more_with(
    pool: &SqlitePool,
    user: &User,
    id: &str,
    games: u32,
    seen_pods: usize,
    sim: &dyn Simulator,
    quota: &LabQuota,
    fa: &ForgeAccess,
) -> AppResult<ExperimentDetail> {
    let (status, text): (String, String) = sqlx::query_as("SELECT status, spec FROM lab_experiments WHERE id = ? AND owner_id = ?")
        .bind(id)
        .bind(&user.id)
        .fetch_optional(pool)
        .await?
        .ok_or(AppError::NotFound("experiment"))?;
    let old: ExperimentSpec = serde_json::from_str(&text).map_err(anyhow::Error::from)?;
    if old.pods != seen_pods {
        // Applied already (a retried request), or changed since the page loaded.
        return detail(pool, &user.id, id).await;
    }
    // Only new games need an allowance: a retry above answers whatever the account may run now.
    check_may_start(user, &old.engines, quota)?;
    if status != "done" {
        return Err(AppError::Conflict(match status.as_str() {
            "queued" | "running" => "This run is still playing. Add games once it has finished.".into(),
            _ => "Only a finished run takes more games. Run this one again instead.".into(),
        }));
    }
    if matches!(old.mode, Mode::Versus | Mode::Tournament) {
        return Err(AppError::bad("A head-to-head run can't take more games yet. Run it again with more games instead."));
    }
    check_games(user, games)?;
    if !user.is_admin && !USER_DIFFICULTIES.contains(&old.difficulty.as_str()) {
        return Err(AppError::bad("difficulty must be Easy or Medium"));
    }
    let engines = old.engines.clone();
    if engines.mode.forge() && fa.client.is_none() {
        return Err(AppError::Unavailable("Forge isn't set up on this server any more; start a new run on Phase".into()));
    }
    let new_pods = if old.mode == Mode::Solo { games as usize } else { (games / 2) as usize };
    let pods = old.pods + new_pods;
    let per_engine = if old.mode == Mode::Solo { pods } else { pods * 2 };
    if per_engine > MAX_RUN_GAMES {
        return Err(AppError::bad(format!("A run holds at most {MAX_RUN_GAMES} games on each engine; run it again instead")));
    }
    // Pool results from one engine only: games played on an earlier engine say nothing about this one.
    let played: Vec<(String, Option<String>)> = sqlx::query_as(
        "SELECT DISTINCT engine, CASE WHEN json_valid(result) THEN json_extract(result, '$.engine') END
         FROM lab_experiment_games WHERE experiment_id = ? AND result IS NOT NULL",
    )
    .bind(id)
    .fetch_all(pool)
    .await?;
    let earlier = |which: &str, now: &str| played.iter().any(|(e, label)| e == which && label.as_deref().is_some_and(|l| l != now));
    if engines.mode.phase() && earlier("phase", ENGINE) {
        return Err(AppError::Conflict(format!(
            "This run's games were played on an earlier Phase engine than this server's ({ENGINE}), so new games can't join them. Run it again instead."
        )));
    }
    if let Some(now) = fa.engine.as_deref()
        && engines.mode.forge()
        && earlier("forge", now)
    {
        return Err(AppError::Conflict(format!(
            "This run's Forge games were played on another Forge version than the worker's ({now}), so new games can't join them. Run it again instead."
        )));
    }
    let cost = engines.mode.cost(games);
    check_allowance(&mut *pool.acquire().await?, user, cost, quota, false).await?;
    let chk = Check { sim, phase: engines.mode.phase(), forge: if engines.mode.forge() { fa.cards.as_deref() } else { None } };
    let mut tested: Vec<(Which, &LabList, &[String])> = vec![(Which::Base, &old.base, &[])];
    if let Some(v) = &old.variant {
        tested.push((Which::Variant, v, &[]));
    }
    refuse_unknown(&tested, &chk)?;
    let field: Vec<LabList> = old.opponents.iter().map(|o| o.list.clone()).collect();
    let unplayable: Vec<String> = field.iter().filter(|l| !chk.unknown(&l.cards).is_empty()).map(|l| l.label.clone()).collect();
    if !unplayable.is_empty() {
        return Err(AppError::bad(format!("Some opponents now have cards the simulator can't play: {}", shown(&unplayable))));
    }
    if field.len() < MIN_FIELD {
        return Err(AppError::bad("This run's field is too small to fill new pods; start a new run instead"));
    }
    // The schedule continues: the same seed's templates past the ones already played.
    let field_ids: Vec<String> = field.iter().map(|l| l.id.clone()).collect();
    let every = old.display.field.every_pod.min(field.len()).min(POD - 1);
    let templates: Vec<pairing::Template> = pairing::templates_with(field.len(), every, pods, old.seed).split_off(old.pods);
    let prefix: String = id.chars().take(8).collect();
    let scheduled = if old.mode == Mode::Solo {
        pairing::schedule_solo(&prefix, &templates, &field_ids, &old.difficulty, &old.limits)
    } else {
        pairing::schedule(&prefix, &templates, &field_ids, &old.difficulty, &old.limits)
    };
    let per_pod = old.mode != Mode::Solo;
    let mut spec = old;
    for o in &mut spec.opponents {
        o.pods += scheduled.iter().filter(|g| (!per_pod || g.ord % 2 == 0) && g.spec.decks.contains(&o.list.id)).count();
    }
    spec.pods = pods;
    let forge_offset: Option<i64> =
        sqlx::query_scalar("SELECT MIN(ord) FROM lab_experiment_games WHERE experiment_id = ? AND engine = 'forge'").bind(id).fetch_one(pool).await?;
    let added = for_engines_at(scheduled, engines.mode, forge_offset.unwrap_or(0));
    let stamp = now();
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    // Only the run as the caller saw it, finished: a concurrent add, cancel or delete wins.
    let updated = sqlx::query(
        "UPDATE lab_experiments SET spec = ?, games_total = games_total + ?, status = 'queued', finished_at = NULL, error = NULL, updated_at = ?
         WHERE id = ? AND owner_id = ? AND status = 'done' AND json_extract(spec, '$.pods') = ?",
    )
    .bind(serde_json::to_string(&spec).map_err(anyhow::Error::from)?)
    .bind(added.len() as i64)
    .bind(&stamp)
    .bind(id)
    .bind(&user.id)
    .bind(seen_pods as i64)
    .execute(&mut *tx)
    .await?
    .rows_affected();
    if updated == 0 {
        drop(tx);
        return detail(pool, &user.id, id).await;
    }
    check_allowance(&mut tx, user, cost, quota, true).await?;
    sqlx::query("INSERT INTO lab_usage (experiment_id, owner_id, games, created_at) VALUES (?,?,?,?)")
        .bind(format!("{id}+{seen_pods}"))
        .bind(&user.id)
        .bind(i64::from(cost))
        .bind(&stamp)
        .execute(&mut *tx)
        .await?;
    insert_games(&mut tx, id, &added).await?;
    // A run the owner's workers play keeps playing there: its new Phase games get jobs too.
    if let Some(run) = super::remote::routed_run(&mut tx, id).await? {
        super::remote::add_jobs(&mut tx, &run, id, spec.mode, &super::worker::current_build(sim)).await?;
    }
    super::worker::refresh(&mut tx, id, false).await?;
    tx.commit().await?;
    detail(pool, &user.id, id).await
}

/// The owner's queued and running experiments.
async fn unfinished<'c>(conn: impl sqlx::SqliteExecutor<'c>, owner: &str) -> AppResult<i64> {
    Ok(sqlx::query_scalar("SELECT COUNT(*) FROM lab_experiments WHERE owner_id = ? AND status IN ('queued','running')").bind(owner).fetch_one(conn).await?)
}

fn at_limit() -> AppError {
    AppError::Conflict("You can have one experiment playing and two waiting. Wait for one to finish, or cancel one.".into())
}

/// Games an account asked for in the last 24 hours, deleted experiments included.
async fn games_today(conn: &mut SqliteConnection, owner: &str) -> AppResult<i64> {
    let since = (chrono::Utc::now() - chrono::Duration::hours(24)).to_rfc3339_opts(chrono::SecondsFormat::Secs, true);
    Ok(sqlx::query_scalar("SELECT COALESCE(SUM(games), 0) FROM lab_usage WHERE owner_id = ? AND created_at > ?")
        .bind(owner)
        .bind(since)
        .fetch_one(conn)
        .await?)
}

/// Refuse a new experiment of `games` that would take `user` past their allowance, or the lab past
/// its queue caps. `stored`: the experiment row is already written in this transaction (so it
/// counts as unfinished) but its games and its `lab_usage` row aren't yet. Called with `stored`
/// inside the transaction that stores the experiment, after its first write has taken SQLite's
/// write lock, so of several requests arriving together each sees the ones before it.
async fn check_allowance(conn: &mut SqliteConnection, user: &User, games: u32, quota: &LabQuota, stored: bool) -> AppResult<()> {
    let small = match tier(user) {
        Tier::Admin => return Ok(()),
        Tier::Full => false,
        Tier::Standard | Tier::Short => true,
    };
    let (at_a_time, per_day) = caps(user, quota);
    let games = i64::from(games);
    let unfinished = unfinished(&mut *conn, &user.id).await? - i64::from(stored);
    if at_a_time.is_some_and(|n| unfinished >= n) {
        return Err(if small {
            AppError::Conflict(format!("Your account runs one experiment at a time. Wait for yours to finish, or cancel it. {}", crate::auth::ASK_FOR_MORE))
        } else {
            at_limit()
        });
    }
    if let Some(per_day) = per_day {
        let used = games_today(&mut *conn, &user.id).await?;
        if used + games > per_day {
            return Err(AppError::Conflict(format!(
                "Your account can run {per_day} games a day, and you've asked for {used} in the last 24 hours. Try again later. {}",
                crate::auth::ASK_FOR_MORE
            )));
        }
    }
    // Games waiting or playing: everyone's but admins', those of the standard and short accounts
    // (the SQL of `tier`: not invited, or not a power user), and those of the short accounts
    // alone. A disabled account's games aren't counted: the worker doesn't play them, so they
    // would hold places until someone cancelled them.
    let (all, open, short): (i64, i64, i64) = sqlx::query_as(concat!(
        "SELECT COUNT(*), COALESCE(SUM(small), 0), COALESCE(SUM(short), 0) FROM (SELECT (",
        crate::auth::limited_sql!(),
        " OR NOT ",
        crate::auth::power_sql!(),
        ") AS small, (NOT ",
        crate::auth::power_sql!(),
        ") AS short FROM lab_experiment_games g JOIN lab_experiments e ON e.id = g.experiment_id JOIN users u ON u.id = e.owner_id
           WHERE e.status IN ('queued','running') AND g.result IS NULL AND u.is_admin = 0 AND u.disabled_at IS NULL)"
    ))
    .fetch_one(&mut *conn)
    .await?;
    let busy = || AppError::Conflict("The lab has too many games waiting right now. Try again later.".into());
    // The short accounts keep to their part of that share, so a crowd of them can't shut the
    // power users on the standard allowance out of it.
    if tier(user) == Tier::Short && short + games > quota.open_queue_games / SHORT_QUEUE_SHARE {
        return Err(busy());
    }
    if small && open + games > quota.open_queue_games {
        return Err(busy());
    }
    if all + games > quota.queue_games {
        return Err(busy());
    }
    Ok(())
}

/// What an account on the standard or short allowance may run, as the Try page shows it.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Allowance {
    /// Games in one experiment.
    pub games: u32,
    /// Experiments at once.
    pub at_a_time: i64,
    pub games_per_day: i64,
    /// Games asked for in the last 24 hours.
    pub used_today: i64,
}

/// The allowance the Try page says: `None` for an account with no daily number of games (the
/// full allowance, and admins).
pub async fn allowance(pool: &SqlitePool, user: &User, quota: &LabQuota) -> AppResult<Option<Allowance>> {
    let (Some(at_a_time), Some(games_per_day)) = caps(user, quota) else { return Ok(None) };
    let used_today = games_today(&mut *pool.acquire().await?, &user.id).await?;
    Ok(Some(Allowance { games: game_choices(user)[0], at_a_time, games_per_day, used_today }))
}

/// "easy" -> "Easy", as the engine names its levels; unknown levels are refused.
fn canonical_difficulty(label: &str) -> AppResult<String> {
    let probe = GameSpec {
        game: "probe".into(),
        seed: 0,
        decks: vec!["a".into(), "b".into()],
        difficulty: label.trim().to_string(),
        max_turns: 1,
        max_actions: 1,
        max_seconds: 1,
        pilots: None,
    };
    let d = probe.check().map_err(|_| AppError::bad(format!("unknown difficulty {label:?}")))?;
    Ok(format!("{d:?}"))
}

// ── reading ─────────────────────────────────────────────────────────────────

/// What every simulated number in an experiment is shown with.
#[derive(Debug, Clone, Serialize)]
pub struct SimLabel {
    pub simulated: bool,
    /// Engine, card data and runner of the games stored so far, from their result lines (each
    /// value once, in order of first use, joined with ", " when the server changed part way).
    /// Until a game is in: the build the experiment was created on.
    pub engine: String,
    pub card_data: String,
    pub runner: String,
    /// Every build that played a stored game, with its games (empty until a game is in).
    pub builds: Vec<BuildGames>,
    pub difficulty: String,
    pub games: i64,
    pub pod: usize,
    pub created_at: String,
    pub started_at: Option<String>,
    pub finished_at: Option<String>,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct Progress {
    pub done: i64,
    pub total: i64,
    /// Seconds until this experiment's last game should be in, from the lab's recent pace: in
    /// whole minutes for admins, rounded up to ROUGH_SECONDS for anyone else (see `Pace`); null
    /// until a few games have finished, and once it's over.
    pub eta_seconds: Option<i64>,
    /// This experiment's unfinished Phase games, including deferred retries.
    pub phase_pending: i64,
    /// Pending Phase games already retried after a machine timeout or hang.
    pub phase_retries: i64,
    /// Games earlier experiments (anyone's) still have to play before this one's turn (FIFO).
    /// Admins only: for anyone else it is null, because it would show other users' queues.
    pub games_ahead: Option<i64>,
    /// Where Phase plays the run when not on saget's own worker alone: "workers" (the owner's lab
    /// workers, `remote::Route`) or "returned" (they went quiet and saget plays the rest). The
    /// ETA and queue position are saget's, so a run on workers has neither.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub played_by: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct ExperimentItem {
    pub id: String,
    pub name: String,
    /// queued, running, done, failed or cancelled.
    pub status: String,
    pub error: Option<String>,
    pub label: SimLabel,
    pub progress: Progress,
    /// change, compare, solo or versus.
    pub mode: Mode,
    pub base: Option<ListDisplay>,
    pub variant: Option<VariantDisplay>,
    /// compare: the two decks; versus: every deck. Empty otherwise.
    pub entrants: Vec<ListDisplay>,
    pub field: Option<FieldInfo>,
    /// Results so far (null until the first game is in). In a "both" run, phase's half.
    pub summary: Option<Summary>,
    /// Which engines play the run, and Forge's AI profile.
    pub engines: Engines,
    /// A "both" run's Forge half (null otherwise, and until its first game is in).
    pub summary_forge: Option<Summary>,
    /// A "both" run: whether the two engines agree, once both have results.
    pub agreement: Option<super::stats::Agreement>,
    /// Forge games played and scheduled (runs with Forge games only).
    pub forge_games: Option<GameCount>,
    /// The Forge worker, on runs with Forge games still to play (filled in by the handlers).
    pub forge: Option<forge::ForgeView>,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
pub struct GameCount {
    pub done: i64,
    pub total: i64,
}

impl ExperimentItem {
    /// Add the Forge worker's state to a run that still waits for Forge games.
    pub fn with_forge(&mut self, view: &forge::ForgeView) {
        if self.forge_games.is_some_and(|g| g.done < g.total) && matches!(self.status.as_str(), "queued" | "running") {
            self.forge = Some(view.clone());
        }
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct ExperimentDetail {
    #[serde(flatten)]
    pub item: ExperimentItem,
    pub lists: Lists,
    pub opponents: Vec<OpponentView>,
    pub warnings: Vec<String>,
    pub seed: u64,
    pub limits: Limits,
    pub games_per_deck: Option<u32>,
}

#[derive(Debug, Clone, Serialize)]
pub struct Lists {
    pub base: LabList,
    /// change and compare only.
    pub variant: Option<LabList>,
    /// versus: every list.
    pub entrants: Vec<LabList>,
}

#[derive(Debug, Clone, Serialize)]
pub struct OpponentView {
    pub id: String,
    pub label: String,
    pub source: Value,
    pub sha256: String,
    pub pods: usize,
}

#[derive(sqlx::FromRow)]
struct ExpRow {
    id: String,
    name: String,
    status: String,
    games_total: i64,
    games_done: i64,
    engine: String,
    card_data: String,
    runner: String,
    difficulty: String,
    summary: Option<String>,
    error: Option<String>,
    created_at: String,
    started_at: Option<String>,
    finished_at: Option<String>,
    updated_at: String,
    display: Option<String>,
    /// Players per game (missing on runs from before 1v1: four).
    pod: Option<i64>,
    /// The Forge half of a "both" run.
    summary_forge: Option<String>,
    /// The run's engines (missing on runs from before Forge).
    engines: Option<String>,
    forge_total: i64,
    forge_done: i64,
    phase_pending: i64,
    phase_retries: i64,
    played_by: Option<String>,
}

/// An experiment's columns. Every count reads an index (`lab_experiment_games_engine`, and the
/// pending ones), never the games' own rows: on 2026-11-02 the list read every game of every run.
const EXP_COLUMNS: &str = "e.id, e.name, e.status, e.games_total, e.games_done, e.engine, e.card_data, e.runner, e.difficulty, e.summary, \
    e.error, e.created_at, e.started_at, e.finished_at, e.updated_at, json_extract(e.spec, '$.display') AS display, json_extract(e.spec, '$.pod') AS pod, \
    e.summary_forge, json_extract(e.spec, '$.engines') AS engines, \
    (SELECT COUNT(*) FROM lab_experiment_games g WHERE g.experiment_id = e.id AND g.engine = 'forge') AS forge_total, \
    (SELECT COUNT(*) FROM lab_experiment_games g WHERE g.experiment_id = e.id AND g.engine = 'forge')
      - (SELECT COUNT(*) FROM lab_experiment_games g WHERE g.engine = 'forge' AND g.experiment_id = e.id AND g.result IS NULL) AS forge_done, \
    (SELECT COUNT(*) FROM lab_experiment_games g WHERE g.experiment_id=e.id AND g.engine='phase' AND g.result IS NULL) AS phase_pending, \
    (SELECT COUNT(*) FROM lab_experiment_games g WHERE g.experiment_id=e.id AND g.engine='phase' AND g.result IS NULL AND g.retried=1) AS phase_retries, \
    (SELECT CASE WHEN r.returned_at IS NOT NULL THEN 'returned' WHEN r.cancelled_at IS NULL THEN 'workers' END FROM lab_execution_runs r WHERE r.experiment_id=e.id AND r.comparison=0) AS played_by";

/// The lab's queue as `viewer` may see it: its recent pace and, per unfinished experiment, the
/// games ahead of it and its own.
struct Queue {
    /// Games per second over the last finished games, when recent.
    rate: Option<f64>,
    ahead: HashMap<String, (i64, i64, bool)>,
    /// Whether the viewer may see games_ahead (it counts other users' games).
    admin: bool,
}

async fn queue(pool: &SqlitePool, viewer: &str) -> AppResult<Queue> {
    let admin: bool = sqlx::query_scalar("SELECT is_admin FROM users WHERE id = ?").bind(viewer).fetch_optional(pool).await?.unwrap_or(false);
    let (rate, _) = recent_rate(pool).await?;
    let pending: Vec<(String, i64, i64)> = sqlx::query_as(
        "SELECT e.id, (SELECT COUNT(*) FROM lab_experiment_games g WHERE g.experiment_id = e.id AND g.result IS NULL AND g.engine = 'phase'),
         (SELECT COUNT(*) FROM lab_experiment_games g WHERE g.experiment_id=e.id AND g.result IS NULL AND g.engine='phase' AND g.retried=1)
         FROM lab_experiments e WHERE e.status IN ('queued','running')
         AND NOT EXISTS (SELECT 1 FROM lab_execution_runs r WHERE r.experiment_id=e.id AND r.comparison=0 AND r.cancelled_at IS NULL)
         ORDER BY e.created_at, e.rowid",
    )
    .fetch_all(pool)
    .await?;
    let mut ahead = HashMap::new();
    let mut before = 0;
    let mut retries_ahead = false;
    // The pace and the ETA are phase's: a run's Forge games are counted apart (`forge_games`).
    for (id, own, retries) in pending.into_iter().filter(|(_, own, _)| *own > 0) {
        ahead.insert(id, (before, own, retries_ahead));
        before += own;
        retries_ahead |= retries > 0;
    }
    Ok(Queue { rate, ahead, admin })
}

/// The lab's games per second over its last finished games (all threads together), when at least
/// four finished and the newest within the last hour; and how many games it was measured on.
async fn recent_rate(pool: &SqlitePool) -> AppResult<(Option<f64>, usize)> {
    // Only experiments touched in the last hour can have recent games, so the pace never scans the
    // whole lab's history. Games they finished earlier (before a restart, say) don't count.
    let since = (chrono::Utc::now() - chrono::Duration::hours(1)).to_rfc3339_opts(chrono::SecondsFormat::Secs, true);
    let times: Vec<String> = sqlx::query_scalar(
        "SELECT g.finished_at FROM lab_experiment_games g
         WHERE g.experiment_id IN (SELECT id FROM lab_experiments WHERE updated_at >= ?) AND g.finished_at >= ? AND g.engine = 'phase'
           AND NOT EXISTS (SELECT 1 FROM lab_execution_runs r WHERE r.experiment_id=g.experiment_id AND r.comparison=0 AND r.cancelled_at IS NULL)
         ORDER BY g.finished_at DESC LIMIT 40",
    )
    .bind(&since)
    .bind(&since)
    .fetch_all(pool)
    .await?;
    let parsed: Vec<chrono::DateTime<chrono::Utc>> =
        times.iter().filter_map(|t| chrono::DateTime::parse_from_rfc3339(t).ok().map(|d| d.with_timezone(&chrono::Utc))).collect();
    let rate = match (parsed.first(), parsed.last()) {
        (Some(newest), Some(oldest)) if parsed.len() >= 4 && chrono::Utc::now() - *newest < chrono::Duration::hours(1) => {
            let span = (*newest - *oldest).num_milliseconds() as f64 / 1000.0;
            (span > 0.0).then(|| (parsed.len() - 1) as f64 / span)
        }
        _ => None,
    };
    Ok((rate, if rate.is_some() { parsed.len() } else { 0 }))
}

/// Distinct values in order of first use, joined with ", ".
fn joined<'a>(values: impl Iterator<Item = &'a str>) -> String {
    let mut out: Vec<&str> = Vec::new();
    for v in values {
        if !out.contains(&v) {
            out.push(v);
        }
    }
    out.join(", ")
}

impl ExpRow {
    fn item(self, q: &Queue) -> ExperimentItem {
        let display: Option<Display> = self.display.as_deref().and_then(|d| serde_json::from_str(d).ok());
        let (games_ahead, eta) = match q.ahead.get(&self.id) {
            Some((before, own, retries_ahead)) => {
                // Fast first attempts do not predict the tail of deferred machine failures.
                let eta = if *retries_ahead || (self.phase_pending > 0 && self.phase_pending == self.phase_retries) { None } else { q.rate.map(|r| round_up((before + own) as f64 / r, time_step(q.admin))) };
                (q.admin.then_some(*before), eta)
            }
            None => (None, None),
        };
        let summary: Option<Summary> = self.summary.as_deref().and_then(|s| serde_json::from_str(s).ok());
        let summary_forge: Option<Summary> = self.summary_forge.as_deref().and_then(|s| serde_json::from_str(s).ok());
        let engines: Engines = self.engines.as_deref().and_then(|e| serde_json::from_str(e).ok()).unwrap_or_default();
        let mode = display.as_ref().map(|d| d.mode).unwrap_or_default();
        let agreement = match (&summary, &summary_forge) {
            (Some(p), Some(f)) => Some(super::stats::agreement(matches!(mode, Mode::Versus | Mode::Tournament), mode == Mode::Solo, p, f)),
            _ => None,
        };
        let mut builds = summary.as_ref().map(|s| s.builds.clone()).unwrap_or_default();
        builds.extend(summary_forge.as_ref().map(|s| s.builds.clone()).unwrap_or_default());
        let (engine, card_data, runner) = if builds.is_empty() {
            (self.engine, self.card_data, self.runner)
        } else {
            (
                joined(builds.iter().map(|b| b.build.engine.as_str())),
                joined(builds.iter().map(|b| b.build.card_data.as_str())),
                joined(builds.iter().map(|b| b.build.runner.as_str())),
            )
        };
        ExperimentItem {
            label: SimLabel {
                simulated: true,
                engine,
                card_data,
                runner,
                builds,
                difficulty: self.difficulty,
                games: self.games_total,
                pod: self.pod.and_then(|p| usize::try_from(p).ok()).unwrap_or(POD),
                created_at: self.created_at,
                started_at: self.started_at,
                finished_at: self.finished_at,
                updated_at: self.updated_at,
            },
            progress: Progress { done: self.games_done, total: self.games_total, eta_seconds: eta, games_ahead, phase_pending: self.phase_pending, phase_retries: self.phase_retries, played_by: self.played_by },
            summary,
            engines,
            summary_forge,
            agreement,
            forge_games: (self.forge_total > 0).then_some(GameCount { done: self.forge_done, total: self.forge_total }),
            forge: None,
            mode,
            base: display.as_ref().map(|d| d.base.clone()),
            variant: display.as_ref().and_then(|d| d.variant.clone()),
            entrants: display.as_ref().map(|d| d.entrants.clone()).unwrap_or_default(),
            field: display.map(|d| d.field),
            id: self.id,
            name: self.name,
            status: self.status,
            error: self.error,
        }
    }
}

/// Runs on one page of the list, unless the page asks for another number (at most [`MAX_PAGE`]).
pub const PAGE: i64 = 20;
pub const MAX_PAGE: i64 = 100;

/// One page of the list: how many, and the run the previous page ended with.
#[derive(Debug, Default, Deserialize)]
pub struct ListPage {
    pub limit: Option<i64>,
    pub before: Option<String>,
    /// Only runs still queued or playing (Try a change's "Running now"), however old.
    #[serde(default)]
    pub active: bool,
}

/// The owner's experiments, newest first, a page at a time (`before`: the id of the last run on
/// the page before). A versus run's summary comes without its meetings, by far the biggest part of
/// it (2.1 MB of a 2.2 MB tournament summary on 2026-11-02), which only the run's own page shows.
pub async fn list(pool: &SqlitePool, owner: &str, page: &ListPage) -> AppResult<Vec<ExperimentItem>> {
    let limit = page.limit.unwrap_or(PAGE).clamp(1, MAX_PAGE);
    let columns = EXP_COLUMNS
        .replacen("e.summary, ", "json_replace(e.summary, '$.versus.meetings', json('[]')) AS summary, ", 1)
        .replacen("e.summary_forge, ", "json_replace(e.summary_forge, '$.versus.meetings', json('[]')) AS summary_forge, ", 1);
    // A run that isn't the owner's (or is gone) starts the list again from the newest.
    let rows: Vec<ExpRow> = sqlx::query_as(AssertSqlSafe(format!(
        "SELECT {columns} FROM lab_experiments e
          WHERE e.owner_id = ?1 AND (?2 IS NULL OR NOT EXISTS (SELECT 1 FROM lab_experiments b WHERE b.id = ?2 AND b.owner_id = ?1)
                OR (e.created_at, e.rowid) < (SELECT b.created_at, b.rowid FROM lab_experiments b WHERE b.id = ?2))
            AND (NOT ?4 OR e.status IN ('queued','running'))
          ORDER BY e.created_at DESC, e.rowid DESC LIMIT ?3"
    )))
    .bind(owner)
    .bind(page.before.as_deref())
    .bind(limit)
    .bind(page.active)
    .fetch_all(pool)
    .await?;
    let q = queue(pool, owner).await?;
    Ok(rows.into_iter().map(|r| r.item(&q)).collect())
}

/// One of the owner's experiments; anyone else's is "not found".
pub async fn detail(pool: &SqlitePool, owner: &str, id: &str) -> AppResult<ExperimentDetail> {
    let row: ExpRow = sqlx::query_as(AssertSqlSafe(format!("SELECT {EXP_COLUMNS} FROM lab_experiments e WHERE e.id = ? AND e.owner_id = ?")))
        .bind(id)
        .bind(owner)
        .fetch_optional(pool)
        .await?
        .ok_or(AppError::NotFound("experiment"))?;
    let spec: String = sqlx::query_scalar("SELECT spec FROM lab_experiments WHERE id = ? AND owner_id = ?").bind(id).bind(owner).fetch_one(pool).await?;
    let spec: ExperimentSpec = serde_json::from_str(&spec).map_err(anyhow::Error::from)?;
    let q = queue(pool, owner).await?;
    Ok(ExperimentDetail {
        item: row.item(&q),
        opponents: spec
            .opponents
            .iter()
            .map(|o| OpponentView { id: o.list.id.clone(), label: o.list.label.clone(), source: o.list.source.clone(), sha256: o.list.sha256.clone(), pods: o.pods })
            .collect(),
        lists: Lists { base: spec.base, variant: spec.variant, entrants: spec.entrants },
        warnings: spec.warnings,
        seed: spec.seed,
        limits: spec.limits,
        games_per_deck: spec.games_per_deck,
    })
}

/// Stop an experiment's remaining games from starting. Games already playing finish and are kept.
/// Cancelling again, or cancelling a finished experiment, changes nothing. `playing` says whether
/// a game of an experiment is claimed or playing now (the worker's [`LabWorker::playing`]): the
/// summary is final at once when none is, and otherwise when the last one is in.
///
/// [`LabWorker::playing`]: super::worker::LabWorker::playing
pub async fn cancel(pool: &SqlitePool, owner: &str, id: &str, playing: &(dyn Fn(&str) -> bool + Sync)) -> AppResult<ExperimentDetail> {
    let stamp = now();
    // One immediate transaction: it waits for a result being stored and recounts with that result
    // in, and a result stored after it sees the cancel.
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    let changed = sqlx::query(
        "UPDATE lab_experiments SET status = 'cancelled', finished_at = ?, updated_at = ? WHERE id = ? AND owner_id = ? AND status IN ('queued','running')",
    )
    .bind(&stamp)
    .bind(&stamp)
    .bind(id)
    .bind(owner)
    .execute(&mut *tx)
    .await?
    .rows_affected();
    if changed > 0 {
        super::worker::refresh(&mut tx, id, !playing(id)).await?;
    }
    tx.commit().await?;
    detail(pool, owner, id).await
}

/// Delete one of the owner's experiments and its games. Results of games still playing are dropped
/// when they come in.
pub async fn delete(pool: &SqlitePool, owner: &str, id: &str) -> AppResult<()> {
    let n = sqlx::query("DELETE FROM lab_experiments WHERE id = ? AND owner_id = ?").bind(id).bind(owner).execute(pool).await?.rows_affected();
    if n == 0 { Err(AppError::NotFound("experiment")) } else { Ok(()) }
}

// ── games by pod, and the lab's pace ────────────────────────────────────────

/// One played game of a pod, as the run page lists it.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct GameView {
    pub game: String,
    /// win, draw, turn_cap, action_cap, time_cap, panic or error.
    pub end: String,
    /// Whether the game counts in the summary: false for time caps, panics and errors.
    pub scored: bool,
    /// Whether the tested list won.
    pub won: bool,
    /// The tested list's finishing place in a scored game (1 = first; tied players share the mean
    /// of their places).
    pub place: Option<f64>,
    pub turns: u32,
    pub seconds: f64,
    pub error: Option<String>,
    pub finished_at: Option<String>,
}

/// One pod: the same opponents, seats and shuffle for both lists.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct PodView {
    /// 1-based, in play order.
    pub pod: usize,
    /// The tested list's seat (0 takes the first turn).
    pub seat: u8,
    /// Seat by seat: the opponent's label, or null for the tested list's seat.
    pub seats: Vec<Option<String>>,
    /// Null until that game is played.
    pub base: Option<GameView>,
    pub variant: Option<GameView>,
    /// Head to head (mode "versus"): the one game of this row, every seat named in `seats`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub game: Option<VersusGame>,
}

/// One game of a head-to-head experiment.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct VersusGame {
    pub game: String,
    pub end: String,
    pub scored: bool,
    /// The winner's label (an entrant's or a filler precon's); null for no winner or unplayed.
    pub winner: Option<String>,
    /// Finishing place per seat in a scored game (tied players share the mean of their places).
    pub places: Vec<Option<f64>>,
    pub turns: u32,
    pub seconds: f64,
    pub error: Option<String>,
    pub finished_at: Option<String>,
}

fn game_view(game: &str, seat: u8, result: &str, finished_at: Option<String>) -> GameView {
    match serde_json::from_str::<yama_play::lab::GameResult>(result) {
        Ok(r) => {
            let scored = matches!(r.end, yama_play::lab::End::Win | yama_play::lab::End::Draw | yama_play::lab::End::TurnCap | yama_play::lab::End::ActionCap);
            let place = if scored { super::stats::placement_ranks(&r.placements).get(&seat).copied() } else { None };
            GameView {
                game: game.into(),
                end: r.end.as_str().into(),
                // A scored end without the seat placed is malformed and isn't scored (as in stats).
                scored: scored && place.is_some(),
                won: place.is_some() && r.winner == Some(seat),
                place,
                turns: r.turns,
                seconds: r.ms as f64 / 1000.0,
                error: r.error,
                finished_at,
            }
        }
        Err(e) => GameView {
            game: game.into(),
            end: "error".into(),
            scored: false,
            won: false,
            place: None,
            turns: 0,
            seconds: 0.0,
            error: Some(format!("unreadable result line: {e}")),
            finished_at,
        },
    }
}

fn versus_game(game: &str, seats: &[Option<String>], result: &str, finished_at: Option<String>) -> VersusGame {
    match serde_json::from_str::<yama_play::lab::GameResult>(result) {
        Ok(r) => {
            let scored = matches!(r.end, yama_play::lab::End::Win | yama_play::lab::End::Draw | yama_play::lab::End::TurnCap | yama_play::lab::End::ActionCap);
            let ranks = super::stats::placement_ranks(&r.placements);
            VersusGame {
                game: game.into(),
                end: r.end.as_str().into(),
                scored,
                winner: r.winner.and_then(|w| seats.get(usize::from(w)).cloned().flatten()),
                places: (0..seats.len()).map(|s| if scored { ranks.get(&(s as u8)).copied() } else { None }).collect(),
                turns: r.turns,
                seconds: r.ms as f64 / 1000.0,
                error: r.error,
                finished_at,
            }
        }
        Err(e) => VersusGame {
            game: game.into(),
            end: "error".into(),
            scored: false,
            winner: None,
            places: vec![None; seats.len()],
            turns: 0,
            seconds: 0.0,
            error: Some(format!("unreadable result line: {e}")),
            finished_at,
        },
    }
}

/// The owner's experiment game by game, pod by pod (base and changed list side by side); anyone
/// else's is "not found".
#[cfg(test)]
pub async fn pods(pool: &SqlitePool, owner: &str, id: &str) -> AppResult<Vec<PodView>> {
    pods_for(pool, owner, id, None).await
}

/// The games of one engine of the run by pod: `engine` "phase" or "forge", or the run's first
/// engine. Pods are numbered from 1 within each engine.
pub async fn pods_for(pool: &SqlitePool, owner: &str, id: &str, engine: Option<&str>) -> AppResult<Vec<PodView>> {
    if engine.is_some_and(|e| e != "phase" && e != "forge") {
        return Err(AppError::bad("engine: use phase or forge"));
    }
    let labels: Vec<(String, String)> = sqlx::query_as(
        "SELECT json_extract(o.value, '$.id'), json_extract(o.value, '$.label')
         FROM lab_experiments e, json_each(e.spec, '$.opponents') o WHERE e.id = ? AND e.owner_id = ?
         UNION ALL
         SELECT json_extract(o.value, '$.id'), json_extract(o.value, '$.label')
         FROM lab_experiments e, json_each(e.spec, '$.entrants') o WHERE e.id = ? AND e.owner_id = ?",
    )
    .bind(id)
    .bind(owner)
    .bind(id)
    .bind(owner)
    .fetch_all(pool)
    .await?;
    let mode: Option<Option<String>> =
        sqlx::query_scalar("SELECT json_extract(spec, '$.mode') FROM lab_experiments WHERE id = ? AND owner_id = ?").bind(id).bind(owner).fetch_optional(pool).await?;
    let Some(mode) = mode else {
        return Err(AppError::NotFound("experiment"));
    };
    let versus = matches!(mode.as_deref(), Some("versus" | "tournament"));
    let labels: HashMap<String, String> = labels.into_iter().collect();
    let engine: String = match engine {
        Some(e) => e.to_string(),
        None => sqlx::query_scalar("SELECT engine FROM lab_experiment_games WHERE experiment_id = ? ORDER BY ord LIMIT 1")
            .bind(id)
            .fetch_optional(pool)
            .await?
            .unwrap_or_else(|| "phase".to_string()),
    };
    let rows: Vec<(String, i64, String, Option<String>, Option<String>)> =
        sqlx::query_as("SELECT game, ord, spec, result, finished_at FROM lab_experiment_games WHERE experiment_id = ? AND engine = ? ORDER BY ord")
            .bind(id)
            .bind(&engine)
            .fetch_all(pool)
            .await?;
    // A "both" run's Forge games come after its phase games: number each engine's pods from 1.
    let first = rows.first().map_or(0, |r| r.1 - r.1 % 2);
    let mut out: Vec<PodView> = Vec::new();
    for (game, ord, spec, result, finished_at) in rows {
        let ord = ord - first;
        let Ok(spec) = serde_json::from_str::<GameSpec>(&spec) else { continue };
        if versus {
            let seats: Vec<Option<String>> = spec.decks.iter().map(|d| Some(labels.get(d).cloned().unwrap_or_else(|| d.clone()))).collect();
            let view = result.map(|r| versus_game(&game, &seats, &r, finished_at));
            out.push(PodView { pod: usize::try_from(ord / 2).unwrap_or(0) + 1, seat: 0, seats, base: None, variant: None, game: view });
            continue;
        }
        let Some((seat, is_variant)) = spec.decks.iter().enumerate().find_map(|(i, d)| match d.as_str() {
            BASE_ID => Some((i as u8, false)),
            VARIANT_ID => Some((i as u8, true)),
            _ => None,
        }) else {
            continue;
        };
        let pod = usize::try_from(ord / 2).unwrap_or(0) + 1;
        if out.last().is_none_or(|p| p.pod != pod) {
            let seats = spec
                .decks
                .iter()
                .map(|d| if d == BASE_ID || d == VARIANT_ID { None } else { Some(labels.get(d).cloned().unwrap_or_else(|| d.clone())) })
                .collect();
            out.push(PodView { pod, seat, seats, base: None, variant: None, game: None });
        }
        let view = result.map(|r| game_view(&game, seat, &r, finished_at));
        let p = out.last_mut().expect("pushed above");
        if is_variant {
            p.variant = view;
        } else {
            p.base = view;
        }
    }
    Ok(out)
}

/// A deck that sat at one of a head-to-head run's tables: an entrant, or a precon filling a seat.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct TableDeck {
    /// The id its games use ("e0".., or the filler's "precons/<slug>").
    pub id: String,
    pub label: String,
    pub commanders: Vec<String>,
    pub art: Option<Art>,
    /// Its place in the run's entrants (and in the summary's), or null for a filler.
    pub entrant: Option<usize>,
}

/// One game at a table, seat by seat (seat 0 is the engine's first seat; `first_seat` says who
/// took the first turn).
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct TableGame {
    pub game: String,
    /// Deck ids in seat order.
    pub seats: Vec<String>,
    /// False until the game is played; every field below is empty until then.
    pub played: bool,
    pub end: Option<String>,
    pub scored: bool,
    pub first_seat: Option<u8>,
    pub winner: Option<u8>,
    /// Finishing place per seat in a scored game (tied players share the mean of their places).
    pub places: Vec<Option<f64>>,
    /// The turn each seat was knocked out on (every player's turn counted), or null if it lasted.
    pub out_turn: Vec<Option<u32>>,
    pub final_life: Vec<Option<i32>>,
    pub turns: u32,
    pub seconds: f64,
    pub error: Option<String>,
    pub finished_at: Option<String>,
}

/// One table: the same decks for a block of games, a seat rotation apart.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct TableView {
    /// 1-based, in play order, counted over the whole run (filters keep the numbers).
    pub table: usize,
    /// Deck ids, in the first game's seat order.
    pub decks: Vec<String>,
    pub games: Vec<TableGame>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Tables {
    pub engine: String,
    /// Every deck the tables below name.
    pub decks: Vec<TableDeck>,
    pub tables: Vec<TableView>,
}

fn table_game(game: String, seats: Vec<String>, result: Option<&str>, finished_at: Option<String>) -> TableGame {
    let n = seats.len();
    let mut g = TableGame {
        game,
        seats,
        played: false,
        end: None,
        scored: false,
        first_seat: None,
        winner: None,
        places: vec![None; n],
        out_turn: vec![None; n],
        final_life: vec![None; n],
        turns: 0,
        seconds: 0.0,
        error: None,
        finished_at,
    };
    let Some(result) = result else { return g };
    g.played = true;
    match serde_json::from_str::<yama_play::lab::GameResult>(result) {
        Ok(r) => {
            let scored = matches!(r.end, yama_play::lab::End::Win | yama_play::lab::End::Draw | yama_play::lab::End::TurnCap | yama_play::lab::End::ActionCap);
            let ranks = super::stats::placement_ranks(&r.placements);
            g.end = Some(r.end.as_str().into());
            g.scored = scored;
            g.first_seat = r.first_seat;
            g.winner = r.winner;
            if scored {
                g.places = (0..n).map(|s| ranks.get(&(s as u8)).copied()).collect();
            }
            for e in &r.eliminations {
                if let Some(t) = g.out_turn.get_mut(usize::from(e.seat)) {
                    *t = Some(e.turn);
                }
            }
            g.final_life = (0..n).map(|s| r.final_life.get(s).copied()).collect();
            g.turns = r.turns;
            g.seconds = r.ms as f64 / 1000.0;
            g.error = r.error;
        }
        Err(e) => {
            g.end = Some("error".into());
            g.error = Some(format!("unreadable result line: {e}"));
        }
    }
    g
}

/// A head-to-head or tournament run's games grouped by table, for one engine (as `pods_for`
/// picks it): only the tables `entrant` sat at, or only table `table`, or all of them. The
/// owner's only; anyone else's is "not found", and other modes are refused.
pub async fn tables_for(pool: &SqlitePool, owner: &str, id: &str, engine: Option<&str>, entrant: Option<&str>, table: Option<usize>) -> AppResult<Tables> {
    if engine.is_some_and(|e| e != "phase" && e != "forge") {
        return Err(AppError::bad("engine: use phase or forge"));
    }
    let spec: Option<String> = sqlx::query_scalar("SELECT spec FROM lab_experiments WHERE id = ? AND owner_id = ?").bind(id).bind(owner).fetch_optional(pool).await?;
    let Some(spec) = spec else {
        return Err(AppError::NotFound("experiment"));
    };
    let spec: ExperimentSpec = serde_json::from_str(&spec).map_err(anyhow::Error::from)?;
    if !matches!(spec.mode, Mode::Versus | Mode::Tournament) {
        return Err(AppError::bad("Tables are for head-to-head and tournament runs"));
    }
    let engine: String = match engine {
        Some(e) => e.to_string(),
        None => sqlx::query_scalar("SELECT engine FROM lab_experiment_games WHERE experiment_id = ? ORDER BY ord LIMIT 1")
            .bind(id)
            .fetch_optional(pool)
            .await?
            .unwrap_or_else(|| "phase".to_string()),
    };
    // Both schedules play game g at ord 2g in blocks of `pod` games with one set of decks, a seat
    // apart (`schedule_versus`, `schedule_tournament`); a "both" run's Forge half is offset. The
    // filters go into the query, so one table or one deck's tables don't read the whole run.
    let first: i64 = sqlx::query_scalar("SELECT COALESCE(MIN(ord), 0) FROM lab_experiment_games WHERE experiment_id = ? AND engine = ?")
        .bind(id)
        .bind(&engine)
        .fetch_one(pool)
        .await?;
    let first = first - first % 2;
    let span = 2 * i64::try_from(spec.pod.max(1)).unwrap_or(4);
    let (lo, hi) = match table {
        Some(n) => {
            let n = i64::try_from(n).unwrap_or(i64::MAX).clamp(1, i64::MAX / 4 / span);
            (first + (n - 1) * span, first + n * span)
        }
        None => (i64::MIN, i64::MAX),
    };
    let rows: Vec<(String, i64, String, Option<String>, Option<String>)> = sqlx::query_as(
        "SELECT game, ord, spec, result, finished_at FROM lab_experiment_games g
         WHERE experiment_id = ? AND engine = ? AND ord >= ? AND ord < ?
           AND (? IS NULL OR EXISTS (SELECT 1 FROM json_each(g.spec, '$.decks') d WHERE d.value = ?))
         ORDER BY ord",
    )
    .bind(id)
    .bind(&engine)
    .bind(lo)
    .bind(hi)
    .bind(entrant)
    .bind(entrant)
    .fetch_all(pool)
    .await?;
    let pod = spec.pod.max(1);
    let mut tables: Vec<TableView> = Vec::new();
    for (game, ord, gspec, result, finished_at) in rows {
        let Ok(gspec) = serde_json::from_str::<GameSpec>(&gspec) else { continue };
        let n = usize::try_from((ord - first) / 2).unwrap_or(0) / pod + 1;
        if tables.last().is_none_or(|t| t.table != n) {
            tables.push(TableView { table: n, decks: gspec.decks.clone(), games: Vec::new() });
        }
        let g = table_game(game, gspec.decks, result.as_deref(), finished_at);
        tables.last_mut().expect("pushed above").games.push(g);
    }
    // The query did the filtering; this drops a table 0 (clamped to table 1's range above).
    tables.retain(|t| table.is_none_or(|n| t.table == n));
    let named: HashSet<&str> = tables.iter().flat_map(|t| t.decks.iter().map(String::as_str)).collect();
    let mut decks: Vec<TableDeck> = spec
        .entrants
        .iter()
        .enumerate()
        .filter(|(_, l)| named.contains(l.id.as_str()))
        .map(|(i, l)| {
            let d = spec.display.entrants.get(i);
            TableDeck {
                id: l.id.clone(),
                label: l.label.clone(),
                commanders: d.map(|d| d.commanders.clone()).unwrap_or_else(|| l.cards.iter().filter(|c| c.commander).map(|c| c.name.clone()).collect()),
                art: d.and_then(|d| d.art.clone()),
                entrant: Some(i),
            }
        })
        .collect();
    let fillers: Vec<&LabList> = spec.opponents.iter().map(|o| &o.list).filter(|l| named.contains(l.id.as_str())).collect();
    if !fillers.is_empty() {
        let lists: Vec<&[LabCard]> = fillers.iter().map(|l| l.cards.as_slice()).collect();
        let info = card_info(pool, &lists).await?;
        decks.extend(fillers.into_iter().map(|l| {
            let d = list_display(l, &check_list(&l.cards, &info), &info);
            TableDeck { id: l.id.clone(), label: l.label.clone(), commanders: d.commanders, art: d.art, entrant: None }
        }));
    }
    Ok(Tables { engine, decks, tables })
}

/// How fast the lab is playing, for the "expected time" before an experiment is created.
///
/// The pace is measured on everyone's games, so only admins get it exactly. Anyone else gets
/// expected times rounded up to ROUGH_SECONDS, like their experiments' ETAs: with an exact pace,
/// an ETA (which counts the games queued ahead) and your own pending games would give away how
/// many games other people have queued, and the recent sample how many they played.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Pace {
    /// Whether a new experiment can start now; `message` says why not.
    pub available: bool,
    pub message: Option<String>,
    /// Games the lab plays at once.
    pub threads: usize,
    /// Lab time for a new experiment of each size anyone may choose, after your own unfinished
    /// games (other people's can add to it): whole minutes for admins, rounded up to
    /// ROUGH_SECONDS for anyone else. Empty with nothing to go on (no game stored yet, or no
    /// threads).
    pub estimates: Vec<Estimate>,
    /// Admins only (null for anyone else): seconds of lab time per game, all threads together;
    /// null with nothing to go on.
    pub seconds_per_game: Option<f64>,
    /// Admins only: "recent": games finished in the last hour; "average": the mean length of the
    /// lab's latest stored games, spread over its threads; null: no game stored yet.
    pub basis: Option<String>,
    /// Admins only: games that measure is based on.
    pub sample: Option<usize>,
    /// Games your own queued and running experiments still have to play; they go first.
    pub your_pending: i64,
    /// Game counts this account may choose.
    pub game_choices: Vec<u32>,
    /// What an account on the standard or short allowance may run; null for anyone else.
    pub allowance: Option<Allowance>,
    /// The Forge worker (filled in by the handler): whether Forge can be chosen, and how it is.
    pub forge: forge::ForgeView,
    /// Mean length in seconds of the last Forge games (null before any): a Forge game's time.
    pub forge_seconds_per_game: Option<f64>,
    /// What a Forge game counts as against the daily allowance.
    pub forge_weight: u32,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Estimate {
    pub games: u32,
    pub seconds: i64,
}

/// Recent experiments whose games give the average game length.
const PACE_EXPERIMENTS: i64 = 10;
const PACE_GAMES: i64 = 400;

/// What a non-admin's expected times and ETAs are rounded up to.
pub const ROUGH_SECONDS: i64 = 5 * 60;

fn time_step(admin: bool) -> i64 {
    if admin { 60 } else { ROUGH_SECONDS }
}

/// Seconds rounded up to a whole number of `step`s.
fn round_up(seconds: f64, step: i64) -> i64 {
    (seconds / step as f64).ceil() as i64 * step
}

pub async fn pace(pool: &SqlitePool, viewer: &User, threads: usize, available: Result<(), String>) -> AppResult<Pace> {
    let (rate, recent) = recent_rate(pool).await?;
    let (seconds_per_game, basis, sample) = match rate {
        Some(r) => (Some(1.0 / r), Some("recent"), recent),
        None => {
            // Through the primary key of the newest few experiments only, never the whole history.
            // CASE, because SQLite may test the conditions in any order and json_extract fails on
            // an unreadable line.
            let ms: Vec<f64> = sqlx::query_scalar(
                "SELECT ms FROM (
                    SELECT CAST(CASE WHEN json_valid(g.result) THEN json_extract(g.result, '$.ms') END AS REAL) AS ms
                    FROM lab_experiment_games g
                    WHERE g.experiment_id IN (SELECT id FROM lab_experiments ORDER BY created_at DESC LIMIT ?) AND g.result IS NOT NULL AND g.engine = 'phase'
                 ) WHERE ms > 0 LIMIT ?",
            )
            .bind(PACE_EXPERIMENTS)
            .bind(PACE_GAMES)
            .fetch_all(pool)
            .await?;
            if ms.is_empty() || threads == 0 {
                (None, None, 0)
            } else {
                let mean = ms.iter().sum::<f64>() / ms.len() as f64 / 1000.0;
                (Some(mean / threads as f64), Some("average"), ms.len())
            }
        }
    };
    let your_pending: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM lab_experiment_games g JOIN lab_experiments e ON e.id = g.experiment_id
         WHERE e.owner_id = ? AND e.status IN ('queued','running') AND g.result IS NULL AND g.engine = 'phase'",
    )
    .bind(&viewer.id)
    .fetch_one(pool)
    .await?;
    // A Forge game's length, from the last few (anyone's: a game's length says nothing about whose).
    let forge_ms: Vec<f64> = sqlx::query_scalar(
        "SELECT ms FROM (
            SELECT CAST(CASE WHEN json_valid(g.result) THEN json_extract(g.result, '$.ms') END AS REAL) AS ms
            FROM lab_experiment_games g
            WHERE g.experiment_id IN (SELECT id FROM lab_experiments ORDER BY created_at DESC LIMIT ?) AND g.result IS NOT NULL AND g.engine = 'forge'
         ) WHERE ms > 0 LIMIT 40",
    )
    .bind(PACE_EXPERIMENTS)
    .fetch_all(pool)
    .await?;
    let forge_seconds_per_game = (!forge_ms.is_empty()).then(|| forge_ms.iter().sum::<f64>() / forge_ms.len() as f64 / 1000.0);
    let (available, message) = match available {
        Ok(()) => (true, None),
        Err(m) => (false, Some(m)),
    };
    let step = time_step(viewer.is_admin);
    let choices = game_choices(viewer);
    let estimates = match seconds_per_game {
        Some(spg) => choices.iter().map(|&games| Estimate { games, seconds: round_up((your_pending + i64::from(games)) as f64 * spg, step) }).collect(),
        None => Vec::new(),
    };
    let (seconds_per_game, basis, sample) = if viewer.is_admin { (seconds_per_game, basis.map(String::from), Some(sample)) } else { (None, None, None) };
    Ok(Pace {
        available,
        message,
        threads,
        estimates,
        seconds_per_game,
        basis,
        sample,
        your_pending,
        game_choices: choices.to_vec(),
        allowance: None,
        forge: forge::ForgeView::default(),
        forge_seconds_per_game,
        forge_weight: forge::FORGE_WEIGHT,
    })
}

// ── handlers ────────────────────────────────────────────────────────────────

#[derive(Debug, Deserialize)]
pub struct PodsQuery {
    /// "phase" or "forge": which half of a "both" run (default: the run's first engine).
    pub engine: Option<String>,
}

async fn pods_handler(
    State(st): State<AppState>,
    CurrentUser(user): CurrentUser,
    Path(id): Path<String>,
    axum::extract::Query(q): axum::extract::Query<PodsQuery>,
) -> AppResult<Json<Vec<PodView>>> {
    st.lab.check_available()?;
    Ok(Json(pods_for(&st.pool, &user.id, &id, q.engine.as_deref()).await?))
}

#[derive(Debug, Deserialize)]
pub struct TablesQuery {
    pub engine: Option<String>,
    /// Only the tables this deck id sat at.
    pub entrant: Option<String>,
    /// Only this table (1-based).
    pub table: Option<usize>,
}

async fn tables_handler(
    State(st): State<AppState>,
    CurrentUser(user): CurrentUser,
    Path(id): Path<String>,
    axum::extract::Query(q): axum::extract::Query<TablesQuery>,
) -> AppResult<Json<Tables>> {
    st.lab.check_available()?;
    Ok(Json(tables_for(&st.pool, &user.id, &id, q.engine.as_deref(), q.entrant.as_deref(), q.table).await?))
}

/// Most extra names in one card-support check, and most lists.
const MAX_CHECK_NAMES: usize = 400;
const MAX_CHECK_LISTS: usize = MAX_TOURNAMENT_ENTRANTS;

#[derive(Debug, Deserialize)]
pub struct EnginesCheck {
    /// The lists a run would test (yours, precons, pasted).
    #[serde(default)]
    pub lists: Vec<BaseChoice>,
    /// Other names, such as cards a change would add.
    #[serde(default)]
    pub names: Vec<String>,
}

/// The cards one list (or the extra names) has that each engine can't play.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct ListSupport {
    pub label: String,
    pub phase: Vec<String>,
    /// Null when Forge's answers can't be had (see `forge_note`).
    pub forge: Option<Vec<String>>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct EngineSupport {
    pub lists: Vec<ListSupport>,
    pub extra: ListSupport,
    pub forge_engine: Option<String>,
    /// Why Forge's column is missing: not set up here, or the worker is offline.
    pub forge_note: Option<String>,
}

/// The card support of the lists a run would test, per engine, before it is made. The lists are
/// read with the owner's checks, as a run would read them.
async fn engines_check_handler(State(st): State<AppState>, CurrentUser(user): CurrentUser, body: Bytes) -> AppResult<Json<EngineSupport>> {
    st.limits.lab_requests.check_user(&user)?;
    let sim = st.lab.simulator()?;
    let req: EnginesCheck = serde_json::from_slice(&body).map_err(|e| AppError::bad(format!("bad request body: {e}")))?;
    if req.names.len() > MAX_CHECK_NAMES || req.lists.len() > MAX_CHECK_LISTS {
        return Err(AppError::bad(format!("at most {MAX_CHECK_LISTS} lists and {MAX_CHECK_NAMES} names")));
    }
    let mut lists: Vec<LabList> = Vec::new();
    for (i, b) in req.lists.iter().enumerate() {
        lists.push(pick_list(&st.pool, &user.id, b, &format!("e{i}"), Which::Entrant(i)).await?.list);
    }
    let mut names: Vec<String> = req.names.into_iter().map(|n| n.trim().to_string()).filter(|n| !n.is_empty() && n.len() <= 200).collect();
    names.sort();
    names.dedup();
    let extra: Vec<LabCard> = names.iter().map(|n| LabCard { name: n.clone(), oracle_id: None, qty: 1, commander: false }).collect();
    // The short allowance plays on Phase only, so its accounts never ask the Forge worker.
    let fa = if tier(&user) == Tier::Short { ForgeAccess::default() } else { st.lab.forge_access() };
    let (forge, forge_note) = match (&fa.client, &fa.cards) {
        (None, _) if tier(&user) == Tier::Short => (None, Some("Your account's simulations play on Phase only".to_string())),
        (None, _) => (None, Some("Forge isn't set up on this server".to_string())),
        (Some(_), None) => (None, Some("The Forge worker is offline, so Forge's card support can't be checked right now".to_string())),
        (Some(client), Some(fc)) => {
            let all = lists.iter().flat_map(|l| l.cards.iter().map(|c| c.name.clone())).chain(names.iter().cloned());
            match forge::ensure_cards(client.as_ref(), fc, all.collect::<Vec<_>>()).await {
                Ok(()) => (Some(Arc::clone(fc)), None),
                Err(e) => (None, Some(format!("Forge's card support couldn't be checked: {e}"))),
            }
        }
    };
    let support = |label: String, cards: &[LabCard]| ListSupport { label, phase: sim.unknown(cards), forge: forge.as_ref().map(|f| f.unknown(cards, false)) };
    Ok(Json(EngineSupport {
        lists: lists.iter().map(|l| support(l.label.clone(), &l.cards)).collect(),
        extra: support("Cards added".into(), &extra),
        forge_engine: fa.engine.clone(),
        forge_note,
    }))
}

/// Never a 503: the page shows why experiments can't start instead.
async fn pace_handler(State(st): State<AppState>, CurrentUser(user): CurrentUser) -> AppResult<Json<Pace>> {
    let available = st.lab.simulator().map(|_| ()).map_err(|e| e.to_string());
    let mut p = pace(&st.pool, &user, st.lab.threads(), available).await?;
    p.allowance = allowance(&st.pool, &user, &st.cfg.lab_quota).await?;
    // The short allowance plays on Phase only: the page offers no Forge to choose.
    p.forge = if tier(&user) == Tier::Short { forge::ForgeView::default() } else { st.lab.forge_view() };
    Ok(Json(p))
}

async fn list_handler(
    State(st): State<AppState>,
    CurrentUser(user): CurrentUser,
    axum::extract::Query(page): axum::extract::Query<ListPage>,
) -> AppResult<Json<Vec<ExperimentItem>>> {
    st.lab.check_available()?;
    let mut items = list(&st.pool, &user.id, &page).await?;
    let view = st.lab.forge_view();
    for i in &mut items {
        i.with_forge(&view);
    }
    Ok(Json(items))
}

async fn create_handler(State(st): State<AppState>, CurrentUser(user): CurrentUser, body: Bytes) -> AppResult<Json<ExperimentDetail>> {
    st.limits.lab_requests.check_user(&user)?;
    let sim = st.lab.simulator()?;
    let req: NewExperiment = serde_json::from_slice(&body).map_err(|e| AppError::bad(format!("bad request body: {e}")))?;
    let created = create_with(&st.pool, &user, req, sim.as_ref(), &st.cfg.lab_quota, &st.lab.forge_access()).await?;
    st.lab.wake();
    st.lab.wake_forge();
    Ok(Json(created))
}

#[derive(Debug, Deserialize)]
pub struct Again {
    pub games: u32,
    pub op_id: Option<String>,
}

async fn again_handler(State(st): State<AppState>, CurrentUser(user): CurrentUser, Path(id): Path<String>, body: Bytes) -> AppResult<Json<ExperimentDetail>> {
    st.limits.lab_requests.check_user(&user)?;
    let sim = st.lab.simulator()?;
    let req: Again = serde_json::from_slice(&body).map_err(|e| AppError::bad(format!("bad request body: {e}")))?;
    let created = again_with(&st.pool, &user, &id, req.games, req.op_id.as_deref(), sim.as_ref(), &st.cfg.lab_quota, &st.lab.forge_access()).await?;
    st.lab.wake();
    st.lab.wake_forge();
    Ok(Json(created))
}

#[derive(Debug, Deserialize)]
pub struct More {
    /// Games per engine, as for a new run.
    pub games: u32,
    /// The run's pods as the page saw them (`label.games` / 2, or the games of a solo run).
    pub seen_pods: usize,
}

async fn more_handler(State(st): State<AppState>, CurrentUser(user): CurrentUser, Path(id): Path<String>, body: Bytes) -> AppResult<Json<ExperimentDetail>> {
    st.limits.lab_requests.check_user(&user)?;
    let sim = st.lab.simulator()?;
    let req: More = serde_json::from_slice(&body).map_err(|e| AppError::bad(format!("bad request body: {e}")))?;
    let mut d = more_with(&st.pool, &user, &id, req.games, req.seen_pods, sim.as_ref(), &st.cfg.lab_quota, &st.lab.forge_access()).await?;
    st.lab.wake();
    st.lab.wake_forge();
    d.item.with_forge(&st.lab.forge_view());
    Ok(Json(d))
}

async fn detail_handler(State(st): State<AppState>, CurrentUser(user): CurrentUser, Path(id): Path<String>) -> AppResult<Json<ExperimentDetail>> {
    st.lab.check_available()?;
    let mut d = detail(&st.pool, &user.id, &id).await?;
    d.item.with_forge(&st.lab.forge_view());
    Ok(Json(d))
}

async fn cancel_handler(State(st): State<AppState>, CurrentUser(user): CurrentUser, Path(id): Path<String>) -> AppResult<Json<ExperimentDetail>> {
    st.lab.check_available()?;
    let d = cancel(&st.pool, &user.id, &id, &|e: &str| st.lab.playing(e)).await?;
    st.lab.wake();
    Ok(Json(d))
}

async fn delete_handler(State(st): State<AppState>, CurrentUser(user): CurrentUser, Path(id): Path<String>) -> AppResult<StatusCode> {
    st.lab.check_available()?;
    delete(&st.pool, &user.id, &id).await?;
    st.lab.wake();
    Ok(StatusCode::NO_CONTENT)
}
