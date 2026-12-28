//! A rating for every card: how much players want it in the decks that can run it (8 Dec 2026;
//! docs/card-rating.md, built from stages 1 and 2 of docs/plans/card-rating.md).
//!
//! ```text
//! play share = decks(rank) / (7.8 million × color share × age share), held between 0.000001 and 1
//! index      = log10(play share)
//!            + 0.75 × log10(price + 0.25)        price held between $0.50 and $60, missing = $0.50
//!            + 0.3  × log10(1 + popular combos)
//!            − 0.2  × log10(1 + precon printings)
//!            − 0.25 for a land
//! rating     = 94 + 20 × index, held to 0–100
//! ```
//!
//! - `decks(rank)` is a curve through five deck counts read by hand from public EDHREC pages on
//!   23 Nov 2026, guessed past rank 5,000 ([`ANCHORS`]). EDHREC's terms rule out fetching them.
//! - Color share: the share of the public commander records' games (/commanders) played by
//!   commanders whose color identity holds the card's ([`ColorShares`]).
//! - Age share: months since the first paper printing over 18, between 25% and 100%.
//! - Price: the cheapest paper printing's market price in any finish (Scryfall's, from
//!   TCGplayer). A missing price stays missing: rated at the $0.50 floor and shown as no price.
//! - Popular combos: Commander Spellbook's combos of two or three cards the card is part of that
//!   enough decks run ([`popular_combos`]).
//!
//! New cards (Bryan's decision 6, 8 Dec 2026): for its first 16 weeks a card's rank is read for its
//! age, not against cards that have had years. The final rank cards of its rank and weeks out
//! reached in the backtest on four years of archived Scryfall files ([`predict_final_rank`])
//! takes the place of today's rank and the age share. Such a card is marked Looks playable when
//! that rank is in the top 5,000 and today's isn't, and its place in its own release is kept.
//! A card not out yet is marked so, with its release date. Every card with a row that is under six
//! months out, and every card not out yet, has the look-alike estimate ([`estimate`]); past 16
//! weeks it stands beside the rating and doesn't feed it. When Card Kingdom is buying one of those
//! cards, the reason says so, with its best nonfoil offer and the day ([`load_offers`]); that never
//! feeds the rating either.
//!
//! A card for one kind of deck also gets a rating read against that theme's decks ([`theme`]),
//! beside its rating and never in it. How alike two cards play is [`alike`]'s.
//!
//! The table is derived: [`refresh`] rebuilds it whole after each card import and price update,
//! and at startup when [`METHOD`] changed. Bump [`METHOD`] whenever a number in here changes;
//! `yama-server card-rating-eval` prints the plan's checks to compare before and after.

pub mod alike;
pub mod estimate;
pub mod eval;
pub mod theme;

use chrono::NaiveDate;
use serde::{Deserialize, Serialize};
use sqlx::SqlitePool;
use std::collections::HashMap;

/// The formula that wrote a row. Bump on any change to a number below. v2 (8 Dec 2026): the
/// look-alike estimate, and the new-card lines that read it. v3 (8 Dec 2026): the estimate for
/// every card under six months out ([`ESTIMATE_MONTHS`]), not only under 16 weeks; ratings
/// unchanged. v4 (23 Dec 2026): the combo term counts combos of two or three cards that decks
/// really run ([`popular_combos`]), not every two-card combo on file. v5 (27 Dec 2026): a card
/// under six months out has Card Kingdom's offer in its reason ([`load_offers`]); ratings unchanged.
/// v6 (28 Dec 2026): a better measure of how alike two cards play ([`alike`]), which moves the
/// estimate and with it a new card's rating a little; and the rating in a card's theme ([`theme`]).
/// The rating of a card 16 weeks out or more is unchanged.
pub const METHOD: &str = "card-rating-v6";

/// Sol Ring's EDHREC page on 23 Nov 2026: 6.54 million decks, 83.8% of the decks that could.
pub const TOTAL_DECKS: f64 = 7.8e6;
/// (rank, log10 decks): Sol Ring, Swords to Plowshares, Assassin's Trophy, Narset, Parter of
/// Veils and Batterskull read from EDHREC on 23 Nov 2026 (the last two from older snapshots);
/// the tail past 5,092 is a guess.
pub const ANCHORS: [(f64, f64); 8] = [(1.0, 6.82), (11.0, 6.30), (121.0, 5.77), (993.0, 5.15), (5092.0, 4.45), (10000.0, 3.9), (20000.0, 3.0), (32800.0, 1.5)];

const PRICE_W: f64 = 0.75;
const PRICE_FLOOR: f64 = 0.5;
const PRICE_CAP: f64 = 60.0;
const COMBO_W: f64 = 0.3;
/// A combo counts once this many decks run it (Commander Spellbook's `popularity`).
const COMBO_DECKS: f64 = 1000.0;
/// The most cards a counted combo is made of.
const COMBO_CARDS: i64 = 3;
const PRECON_W: f64 = 0.2;
const LAND_OFF: f64 = 0.25;

/// The tiers (Bryan's decision 2, 8 Dec 2026): Top, Strong and Playable, in place of Staple and
/// Played. Game Changer stays a separate mark.
pub const TOP: f64 = 80.0;
pub const STRONG: f64 = 68.0;
pub const PLAYABLE: f64 = 55.0;

/// A card's first weeks, when its rank is read for its age.
pub const NEW_CARD_WEEKS: f64 = 16.0;
/// Under this many months a rating is marked provisional: still settling.
pub const PROVISIONAL_MONTHS: f64 = 6.0;
/// A rated card under this many months out keeps its look-alike estimate, beside its rating
/// once it is past [`NEW_CARD_WEEKS`] (the same six months as [`PROVISIONAL_MONTHS`]) (the plan's stage 1: "the estimate for every card under six
/// months old"). `commander-decks`' box rule reads a new card's estimate as long
/// (`piles.NEW_CARD_MONTHS`, months of 30.4375 days, as here).
pub const ESTIMATE_MONTHS: f64 = 6.0;
/// Card Kingdom's buylist is read for this long after the last day Yama has of it; past that a
/// reason says nothing of it rather than give an old offer as today's.
pub const OFFER_DAYS: i64 = 7;
/// MTGJSON's series for what Card Kingdom pays for a nonfoil copy (prices/mtgjson.rs).
const OFFER_SERIES: i64 = 23;
/// Looks playable: a new card whose rank, read for its age, points inside this.
pub const LOOKS_PLAYABLE_RANK: i64 = 5000;
/// Looks playable before a card has a rank: an estimate this high. In the plan's check on cards
/// first printed 6 to 18 months before, 82% of those estimated 55 or more became Playable.
pub const LOOKS_PLAYABLE_ESTIMATE: f64 = 55.0;
/// A theme rating is said in a card's reason from here up, when it is this far over its own.
const THEME_SAID: f64 = 50.0;
const THEME_CLEAR: f64 = 5.0;

/// Decks running the card at this EDHREC rank: straight between [`ANCHORS`] on log scales.
pub fn decks(rank: i64) -> f64 {
    let rank = rank.max(1) as f64;
    let lr = rank.log10();
    for w in ANCHORS.windows(2) {
        let ((r0, y0), (r1, y1)) = (w[0], w[1]);
        if rank <= r1 {
            let t = (lr - r0.log10()) / (r1.log10() - r0.log10());
            return 10f64.powf(y0 + t * (y1 - y0));
        }
    }
    10f64.powf(ANCHORS[ANCHORS.len() - 1].1)
}

/// The shortest the age allowance gets.
const MIN_AGE_SHARE: f64 = 0.25;

/// The age allowance: a card out under 18 months has had fewer decks to be in.
pub fn age_share(months: f64) -> f64 {
    (months / 18.0).clamp(MIN_AGE_SHARE, 1.0)
}

/// How many of a card's combos enough decks run, given how many decks run each. A young card's
/// combos have had fewer decks to be in too, so the bar comes down with [`age_share`]. Counting
/// every combo on file rewarded cards that technically combine with dozens of others in decks
/// nobody plays (Mirror-Mad Phantasm, 87 two-card combos, none in 1,000 decks) over the ones
/// people build around (docs/card-rating.md, "Measured").
pub fn popular_combos(combo_decks: &[i64], months: Option<f64>) -> i64 {
    let enough = COMBO_DECKS * months.map_or(1.0, age_share);
    combo_decks.iter().filter(|d| **d as f64 >= enough).count() as i64
}

/// For a new card, the final EDHREC rank cards of its rank and weeks out reached, from lines
/// fitted on the backtest's 6,148 readings of 20 releases (September 2022 to August 2025, final
/// rank read 6 Dec 2026): log10(final) = slope × log10(rank) − intercept, by weeks out. Held
/// out one archived file at a time they rank cards' final order at 0.58, 0.67, 0.89 and 0.92;
/// the first two bands rest on two releases each, so their level is the fragile part. The rank
/// history (`card_rank_history`) is what they are refit from as it grows.
///
/// (weeks out up to, intercept, slope, the best early rank the backtest saw in that band). A
/// slope over 1 bends the line away from the middle, so past the best early rank seen it isn't
/// extended: a card ranked better than any of them improves by the same factor as the best did
/// on the line (about 5× in the first fortnight), not by more.
pub const NEW_CARD_LINES: [(f64, f64, f64, f64); 4] = [(2.0, 5.2677, 2.1874, 6859.0), (4.0, 3.26, 1.7343, 3380.0), (8.0, 3.8062, 1.8721, 1476.0), (16.0, 2.7605, 1.6519, 1007.0)];

/// The same lines with the look-alike estimate in them (on the index scale), and from two weeks
/// the price (log10 of the cheapest printing's, or −1 with none), as the plan recommends: the
/// estimate adds a little in a card's first four weeks (held out, 0.58 to 0.60 and 0.67 to 0.74),
/// price a little within a release. (weeks out up to, intercept, rank, estimate, price, best early
/// rank seen); log10(final) = rank × log10(rank) − intercept − estimate × e − price × p.
pub const NEW_CARD_LINES_ESTIMATE: [(f64, f64, f64, f64, f64, f64); 4] =
    [(2.0, 4.6446, 1.9716, 0.0862, 0.0, 6859.0), (4.0, 1.8502, 1.32, 0.0685, 0.1142, 3380.0), (8.0, 3.3192, 1.725, 0.0306, 0.0261, 1476.0), (16.0, 2.5951, 1.5933, 0.0199, 0.0091, 1007.0)];

pub fn predict_final_rank_with(weeks_out: f64, rank: i64, estimate: f64, usd: Option<f64>) -> i64 {
    let &(_, intercept, slope, w_est, w_price, best_seen) = NEW_CARD_LINES_ESTIMATE.iter().find(|l| weeks_out <= l.0).unwrap_or(&NEW_CARD_LINES_ESTIMATE[3]);
    let price = usd.filter(|p| *p > 0.0).map_or(-1.0, f64::log10);
    let line = |r: f64| 10f64.powf(slope * r.log10() - intercept - w_est * estimate - w_price * price);
    let rank = rank.max(1) as f64;
    let read = if rank < best_seen { line(best_seen) * rank / best_seen } else { line(rank) };
    read.round().max(1.0) as i64
}

pub fn predict_final_rank(weeks_out: f64, rank: i64) -> i64 {
    let &(_, intercept, slope, best_seen) = NEW_CARD_LINES.iter().find(|(upto, ..)| weeks_out <= *upto).unwrap_or(&NEW_CARD_LINES[3]);
    let line = |r: f64| 10f64.powf(slope * r.log10() - intercept);
    let rank = rank.max(1) as f64;
    let read = if rank < best_seen { line(best_seen) * rank / best_seen } else { line(rank) };
    read.round().max(1.0) as i64
}

// ── color share ────────────────────────────────────────────────────────────

/// A color identity as bits: W 1, U 2, B 4, R 8, G 16.
pub fn identity_bits(identity: &str) -> u8 {
    identity.chars().fold(0, |m, c| {
        m | match c.to_ascii_uppercase() {
            'W' => 1,
            'U' => 2,
            'B' => 4,
            'R' => 8,
            'G' => 16,
            _ => 0,
        }
    })
}

/// Reported games by commanders' exact color identity in the public commander records of
/// 23 Nov 2026 (4,082 commanders, 5.1 million games), used when the records the server holds
/// have fewer than [`MIN_RECORD_GAMES`] (a new or test server).
const RECORDS_23_NOV: [(&str, u64); 32] = [
    ("RW", 165565), ("GU", 206076), ("BR", 194257), ("", 32934), ("G", 142754), ("RU", 183642), ("B", 162772), ("R", 182998),
    ("GW", 149353), ("W", 138072), ("BGRUW", 399513), ("BUW", 230853), ("GR", 182084), ("U", 93849), ("UW", 111673), ("BGU", 182529),
    ("GRU", 155109), ("BW", 195023), ("RUW", 245913), ("BU", 171562), ("BG", 250519), ("BRU", 238773), ("BRUW", 27869), ("GUW", 186661),
    ("BGR", 184820), ("GRW", 271388), ("BGUW", 32339), ("BGW", 115162), ("GRUW", 38045), ("BRW", 234122), ("BGRU", 2106), ("BGRW", 2551),
];
/// Fewer games than this in the records and the 23 Nov 2026 figures are used instead.
pub const MIN_RECORD_GAMES: u64 = 100_000;

/// Games by commanders' exact color identity, and where they came from.
#[derive(Debug, Clone)]
pub struct ColorShares {
    games: [u64; 32],
    total: u64,
    /// "commander records" (the server's own, live) or "commander records of 23 Nov 2026".
    pub source: String,
    /// The same records commander by commander, for the themes they play ([`theme::Themes`]).
    /// Empty with the 23 Nov 2026 figures: no card gets a theme rating then.
    pub commanders: Vec<theme::Commander>,
}

impl ColorShares {
    pub fn from_games<'a>(rows: impl IntoIterator<Item = (&'a str, u64)>, source: &str) -> Self {
        let mut games = [0u64; 32];
        for (identity, g) in rows {
            games[identity_bits(identity) as usize] += g;
        }
        Self { total: games.iter().sum(), games, source: source.to_string(), commanders: Vec::new() }
    }

    pub fn fallback() -> Self {
        Self::from_games(RECORDS_23_NOV, "commander records of 23 Nov 2026")
    }

    /// Share of games by commanders whose identity holds `identity` (every game for colorless).
    pub fn share(&self, identity: u8) -> f64 {
        if self.total == 0 {
            return 1.0;
        }
        let allowed: u64 = (0..32usize).filter(|k| (*k as u8) & identity == identity).map(|k| self.games[k]).sum();
        // A color combination nobody's commander has (none today) isn't divided by zero.
        (allowed as f64 / self.total as f64).max(1e-4)
    }

    pub fn total(&self) -> u64 {
        self.total
    }
}

/// The server's public commander records (/commanders), or the 23 Nov 2026 figures when it has
/// too few games.
pub async fn color_shares(pool: &SqlitePool) -> ColorShares {
    match crate::public_commanders::derive(pool).await {
        Ok(r) => {
            let mut live = ColorShares::from_games(r.commanders.iter().map(|c| (c.color_identity.as_str(), c.win_rate_games)), "commander records");
            live.commanders = r.commanders.iter().map(|c| theme::commander(&c.key, &c.color_identity, c.win_rate_games)).collect();
            if live.total >= MIN_RECORD_GAMES { live } else { ColorShares::fallback() }
        }
        Err(e) => {
            tracing::warn!(error = %e, "couldn't read the commander records for the card rating; using 23 Nov 2026's");
            ColorShares::fallback()
        }
    }
}

// ── one card ───────────────────────────────────────────────────────────────

/// What the rating reads about one card.
#[derive(Debug, Clone, Default)]
pub struct Facts {
    pub oracle_id: String,
    pub name: String,
    pub type_line: String,
    pub identity: u8,
    /// Commander legality as Scryfall gives it ("legal", "banned", "not_legal").
    pub commander: Option<String>,
    pub layout: Option<String>,
    pub rank: Option<i64>,
    /// First paper printing, and the set it came in.
    pub first: Option<NaiveDate>,
    pub first_set: Option<String>,
    /// Cheapest paper printing's market price, any finish, and its day.
    pub usd: Option<f64>,
    pub usd_date: Option<String>,
    pub precon_printings: i64,
    /// How many decks run each of its combos of two or three cards ([`popular_combos`]).
    pub combo_decks: Vec<i64>,
    /// What the look-alike estimate reads: Oracle text, mana value, and the rarest paper
    /// printing (common 0, uncommon 1, rare and special 2, mythic 3; 1 when unknown).
    pub text: String,
    pub cmc: f64,
    pub rarity: u8,
    /// What Card Kingdom pays for a nonfoil copy, at most, and the day it was read
    /// ([`load_offers`]). Said in the reason; the rating never reads it.
    pub offer: Option<(f64, String)>,
}

impl Facts {
    fn front_type(&self) -> &str {
        self.type_line.split("//").next().unwrap_or("")
    }
    pub fn is_land(&self) -> bool {
        self.front_type().contains("Land")
    }
}

/// Layouts that aren't cards in a deck.
const NOT_CARDS: [&str; 8] = ["token", "double_faced_token", "emblem", "art_series", "vanguard", "scheme", "planar", "reversible_card_token"];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Status {
    /// Out 16 weeks or more: rated from its EDHREC rank.
    Rated,
    /// Under 16 weeks: its rank read for its age.
    New,
    /// Out under 16 weeks, no EDHREC rank yet.
    Unranked,
    /// Not out yet.
    Prerelease,
}

impl Status {
    pub fn as_str(self) -> &'static str {
        match self {
            Status::Rated => "rated",
            Status::New => "new",
            Status::Unranked => "unranked",
            Status::Prerelease => "prerelease",
        }
    }
}

/// Whether a card is one a Commander deck chooses: legal, or not out yet. Not a basic land, a
/// banned card or a layout that isn't a card in a deck.
pub fn in_commander(f: &Facts, today: NaiveDate) -> bool {
    let card = !f.front_type().contains("Basic") && !f.layout.as_deref().is_some_and(|l| NOT_CARDS.contains(&l));
    card && match f.commander.as_deref() {
        Some("banned") => false,
        Some("legal") => true,
        _ => f.first.is_some_and(|d| d > today),
    }
}

/// Which kind of row a card gets, if any. Cards not [`in_commander`] and established cards without
/// a rank get none.
pub fn status_of(f: &Facts, today: NaiveDate) -> Option<Status> {
    if !in_commander(f, today) {
        return None;
    }
    if f.first.is_some_and(|d| d > today) {
        return Some(Status::Prerelease);
    }
    let weeks = f.first.map(|d| (today - d).num_days() as f64 / 7.0);
    match (f.rank, weeks) {
        (None, Some(w)) if w < NEW_CARD_WEEKS => Some(Status::Unranked),
        (None, _) => None,
        (Some(_), Some(w)) if w < NEW_CARD_WEEKS => Some(Status::New),
        (Some(_), _) => Some(Status::Rated),
    }
}

/// The index's terms for a card read at `read_rank`.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Terms {
    pub play_share: f64,
    pub play: f64,
    pub price: f64,
    pub combo: f64,
    pub precon: f64,
    pub land: f64,
}

impl Terms {
    pub fn index(&self) -> f64 {
        self.play + self.price + self.combo + self.precon + self.land
    }
    pub fn rating(&self) -> f64 {
        rating_of(self.index())
    }
}

pub fn rating_of(index: f64) -> f64 {
    points_of(index).clamp(0.0, 100.0)
}

/// The rating before it is held to 0 to 100, so the best cards and the least played still have an
/// order among themselves.
pub fn points_of(index: f64) -> f64 {
    94.0 + 20.0 * index
}

pub fn terms(read_rank: i64, color_share: f64, age_share: f64, usd: Option<f64>, combos: i64, precon_printings: i64, land: bool) -> Terms {
    let play_share = (decks(read_rank) / (TOTAL_DECKS * color_share * age_share)).clamp(1e-6, 1.0);
    let price = usd.unwrap_or(PRICE_FLOOR).clamp(PRICE_FLOOR, PRICE_CAP);
    Terms {
        play_share,
        play: play_share.log10(),
        price: PRICE_W * (price + 0.25).log10(),
        combo: COMBO_W * (1.0 + combos.max(0) as f64).log10(),
        precon: -PRECON_W * (1.0 + precon_printings.max(0) as f64).log10(),
        land: if land { -LAND_OFF } else { 0.0 },
    }
}

pub fn tier_of(rating: f64) -> Option<&'static str> {
    if rating >= TOP {
        Some("top")
    } else if rating >= STRONG {
        Some("strong")
    } else if rating >= PLAYABLE {
        Some("playable")
    } else {
        None
    }
}

/// A tier as it reads: "Top", "Strong", "Playable".
pub fn tier_word(tier: &str) -> &'static str {
    match tier {
        "top" => "Top",
        "strong" => "Strong",
        "playable" => "Playable",
        _ => "",
    }
}

/// One row of `card_ratings`.
#[derive(Debug, Clone, Serialize, sqlx::FromRow, PartialEq)]
pub struct Row {
    pub oracle_id: String,
    pub status: String,
    pub rating: Option<f64>,
    pub tier: Option<String>,
    pub edhrec_rank: Option<i64>,
    pub read_rank: Option<i64>,
    pub play_share: Option<f64>,
    pub color_share: Option<f64>,
    pub age_share: Option<f64>,
    pub price_usd: Option<f64>,
    pub price_date: Option<String>,
    pub combos: i64,
    pub precon_printings: i64,
    pub land: bool,
    pub play_term: Option<f64>,
    pub price_term: Option<f64>,
    pub combo_term: Option<f64>,
    pub precon_term: Option<f64>,
    pub land_term: Option<f64>,
    pub first_printed: Option<String>,
    pub weeks_out: Option<f64>,
    pub set_name: Option<String>,
    pub set_place: Option<i64>,
    pub set_size: Option<i64>,
    pub looks_playable: bool,
    pub provisional: bool,
    pub why: String,
    #[serde(skip)]
    pub mark: String,
    pub method: String,
    pub computed_at: String,
    /// The look-alike estimate on the 0–100 scale, for a card under six months out or not out
    /// yet. Past 16 weeks it stands beside the rating and doesn't feed it.
    #[sqlx(default)]
    pub estimate: Option<f64>,
    /// Its closest established cards, closest first, up to three.
    #[sqlx(default, json(nullable))]
    pub looks_like: Option<Vec<LookAlike>>,
    /// Card Kingdom's best buylist offer for a nonfoil copy and its day, for a card under six
    /// months out or not out yet. `None` is no offer on file, never 0. It stands beside the rating
    /// as a reason and doesn't feed it.
    #[sqlx(default)]
    pub ck_offer_usd: Option<f64>,
    #[sqlx(default)]
    pub ck_offer_date: Option<String>,
    /// The kind of deck the card is for, as its role tag ("typal-elf"), and what it rates read
    /// against how often those decks are played ([`theme`]). `None` for a card with no such theme
    /// or one that doesn't raise it. Beside the rating, never in it.
    #[sqlx(default)]
    pub theme: Option<String>,
    #[sqlx(default)]
    pub theme_rating: Option<f64>,
}

/// One of a card's closest established cards.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct LookAlike {
    pub oracle_id: String,
    pub name: String,
    /// 0 to 1.
    pub closeness: f64,
    pub rating: f64,
}

/// What every card list shows beside a card (`card_ratings.mark`, and `rating` on a card).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Mark {
    /// rated | new | unranked | prerelease
    pub status: String,
    /// 0–100, one decimal; none while there's nothing to rate it by.
    pub rating: Option<f64>,
    /// top | strong | playable; none under 55.
    pub tier: Option<String>,
    pub why: String,
    #[serde(default)]
    pub looks_playable: bool,
    #[serde(default)]
    pub provisional: bool,
    /// Weeks since its first paper printing, for a card under 16 weeks out.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub weeks_out: Option<f64>,
    /// A card not out yet: its first release date (YYYY-MM-DD).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub releases_on: Option<String>,
    /// The look-alike estimate, 0–100, for a card under six months out or not out yet: alone
    /// before a card has a rank, beside its rating after.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub estimate: Option<f64>,
}

impl Row {
    pub fn mark(&self) -> Mark {
        let status = self.status.as_str();
        Mark {
            status: self.status.clone(),
            rating: self.rating,
            tier: self.tier.clone(),
            why: self.why.clone(),
            looks_playable: self.looks_playable,
            provisional: self.provisional,
            weeks_out: self.weeks_out.filter(|_| status == "new" || status == "unranked").map(|w| (w * 10.0).round() / 10.0),
            releases_on: self.first_printed.clone().filter(|_| status == "prerelease"),
            estimate: self.estimate,
        }
    }
}

/// Every card's row, as of `today`. `tags` are each card's role tags by oracle id, for the
/// look-alike estimate. `at` is the computed-at stamp.
pub fn compute(cards: &[Facts], shares: &ColorShares, tags: &HashMap<String, Vec<String>>, today: NaiveDate, at: &str) -> Vec<Row> {
    let mut rows: Vec<(Row, u8)> = Vec::new();
    let themes = theme::Themes::new(&shares.commanders, tags);
    // Which rows wait for the estimate, by their card: every card not rated from its own rank
    // yet, and rated ones still under six months out, which keep theirs beside the rating.
    let mut waiting: Vec<(usize, &Facts, Status)> = Vec::new();
    for f in cards {
        let Some(status) = status_of(f, today) else { continue };
        let mut row = blank_row(f, status, today, at);
        if let (Some(rank), Status::Rated) = (f.rank, status) {
            rate(&mut row, f, shares, rank, today, None);
        }
        if status != Status::Rated || months_out(f, today).is_some_and(|m| m < ESTIMATE_MONTHS) {
            waiting.push((rows.len(), f, status));
        }
        rows.push((row, f.identity));
    }

    // The look-alike estimate, from the cards rated above that were first printed two years
    // or more ago, for every card that waits on it.
    let established_by = today - chrono::Duration::days(estimate::ESTABLISHED_DAYS);
    let index_of: HashMap<&str, f64> = rows.iter().filter_map(|(r, _)| Some((r.oracle_id.as_str(), r.index()?))).collect();
    let waits: std::collections::HashSet<&str> = waiting.iter().map(|(_, f, _)| f.oracle_id.as_str()).collect();
    let pool: Vec<Facts> = cards.iter().filter(|f| index_of.contains_key(f.oracle_id.as_str()) || waits.contains(f.oracle_id.as_str())).cloned().collect();
    let established: Vec<Option<f64>> = pool.iter().map(|f| f.first.filter(|d| *d <= established_by).and(index_of.get(f.oracle_id.as_str()).copied())).collect();
    let kinds = estimate::Kinds::new(pool.iter().zip(&established).filter_map(|(f, ix)| Some((f, (*ix)?))));
    let at_pool: HashMap<&str, usize> = pool.iter().enumerate().map(|(i, f)| (f.oracle_id.as_str(), i)).collect();
    let near = (!waiting.is_empty() && kinds.is_some()).then(|| alike::Alike::new(&pool, tags));
    for (at_row, f, status) in waiting {
        let mut est = None;
        if let (Some(near), Some(kinds), Some(&i)) = (&near, &kinds, at_pool.get(f.oracle_id.as_str())) {
            let nb = near.closest(i, estimate::NEIGHBOURS, &|o| established[o].is_some());
            let ix = |o: usize| established[o].unwrap_or(0.0);
            let value = estimate::estimate(&nb, &ix, kinds.of(f));
            est = Some(value);
            let row = &mut rows[at_row].0;
            row.estimate = Some(round1(rating_of(value)));
            row.looks_like = Some(
                nb.iter()
                    .take(3)
                    .map(|(s, o)| LookAlike { oracle_id: pool[*o].oracle_id.clone(), name: pool[*o].name.clone(), closeness: (s * 100.0).round() / 100.0, rating: round1(rating_of(ix(*o))) })
                    .collect(),
            );
        }
        let row = &mut rows[at_row].0;
        match (status, f.rank) {
            (Status::New, Some(rank)) => rate(row, f, shares, rank, today, est),
            // Rated from its own rank already: the estimate only stands beside it.
            (Status::Rated, _) => {}
            // No rank to read: the estimate stands alone, and marks a card that looks playable.
            _ => row.looks_playable = row.estimate.is_some_and(|e| e >= LOOKS_PLAYABLE_ESTIMATE),
        }
    }

    let at_card: HashMap<&str, &Facts> = cards.iter().map(|f| (f.oracle_id.as_str(), f)).collect();
    for (row, identity) in &mut rows {
        let (Some(own), Some(tags)) = (row.terms(), tags.get(&row.oracle_id)) else { continue };
        let color = at_card.get(row.oracle_id.as_str()).map_or(1.0, |f| shares.share(f.identity));
        if let Some((theme, lift)) = themes.lift(tags, *identity, color, &own) {
            let rating = round1(rating_of(own.index() + lift));
            if Some(rating) > row.rating {
                (row.theme, row.theme_rating) = (Some(theme), Some(rating));
            }
        }
    }

    place_new_cards(&mut rows, cards);
    rows.into_iter()
        .map(|(mut row, identity)| {
            row.why = why(&row, identity);
            row.mark = serde_json::to_string(&row.mark()).unwrap_or_default();
            row
        })
        .collect()
}

fn round1(v: f64) -> f64 {
    (v * 10.0).round() / 10.0
}

/// Months since a card's first paper printing (of 30.4375 days), as of `today`.
fn months_out(f: &Facts, today: NaiveDate) -> Option<f64> {
    f.first.map(|d| (today - d).num_days() as f64 / 365.25 * 12.0)
}

fn blank_row(f: &Facts, status: Status, today: NaiveDate, at: &str) -> Row {
    let weeks = f.first.map(|d| (today - d).num_days() as f64 / 7.0);
    Row {
        oracle_id: f.oracle_id.clone(),
        status: status.as_str().to_string(),
        rating: None,
        tier: None,
        edhrec_rank: f.rank,
        read_rank: None,
        play_share: None,
        color_share: None,
        age_share: None,
        price_usd: f.usd,
        price_date: f.usd.and(f.usd_date.clone()),
        combos: popular_combos(&f.combo_decks, months_out(f, today)),
        precon_printings: f.precon_printings,
        land: f.is_land(),
        play_term: None,
        price_term: None,
        combo_term: None,
        precon_term: None,
        land_term: None,
        first_printed: f.first.map(|d| d.format("%Y-%m-%d").to_string()),
        weeks_out: weeks.filter(|w| *w >= 0.0),
        set_name: None,
        set_place: None,
        set_size: None,
        looks_playable: false,
        provisional: false,
        why: String::new(),
        mark: String::new(),
        method: METHOD.to_string(),
        computed_at: at.to_string(),
        estimate: None,
        looks_like: None,
        ck_offer_usd: f.offer.as_ref().map(|(usd, _)| *usd),
        ck_offer_date: f.offer.as_ref().map(|(_, day)| day.clone()),
        theme: None,
        theme_rating: None,
    }
}

/// Rate a ranked card: an established one from its rank and age share; a new one (under 16
/// weeks) from the rank its line reads for its age, with its estimate when there is one.
fn rate(row: &mut Row, f: &Facts, shares: &ColorShares, rank: i64, today: NaiveDate, estimate: Option<f64>) {
    let days = f.first.map(|d| (today - d).num_days() as f64);
    let weeks = days.map(|d| d / 7.0);
    let months = months_out(f, today);
    let color = shares.share(f.identity);
    let new = row.status == "new";
    let (read_rank, age) = match (new, weeks, estimate) {
        (true, Some(w), Some(e)) => (predict_final_rank_with(w, rank, e, f.usd), 1.0),
        (true, Some(w), None) => (predict_final_rank(w, rank), 1.0),
        // An undated card (no paper printing on file) counts as long out.
        _ => (rank, months.map_or(1.0, age_share)),
    };
    let t = terms(read_rank, color, age, f.usd, row.combos, f.precon_printings, row.land);
    // Kept to one decimal, and the tier read from that, so a mark that shows the whole
    // number (rounded down) never shows 80 beside Strong.
    let rating = round1(t.rating());
    row.rating = Some(rating);
    row.tier = tier_of(rating).map(str::to_string);
    row.read_rank = Some(read_rank);
    row.play_share = Some(t.play_share);
    row.color_share = Some(color);
    row.age_share = Some(age);
    row.play_term = Some(t.play);
    row.price_term = Some(t.price);
    row.combo_term = Some(t.combo);
    row.precon_term = Some(t.precon);
    row.land_term = Some(t.land);
    row.provisional = months.is_some_and(|m| m < PROVISIONAL_MONTHS);
    row.looks_playable = new && weeks.is_some_and(|w| new_card_looks_playable(w, rank, read_rank));
}

/// `commander-decks`' bar for a new card in its Playables box (scripts/collection/piles.py):
/// a rank in the top 20,000 under 8 weeks out, or the top 15,000 at 8 to 16.
pub fn box_bar(weeks_out: f64) -> i64 {
    if weeks_out < 8.0 { 20_000 } else { 15_000 }
}

/// Looks playable, for a ranked new card: read for its age its rank points into the top 5,000
/// while today's doesn't, and it is inside `commander-decks`' new-card bar, so the two never
/// disagree about a card Yama calls playable.
pub fn new_card_looks_playable(weeks_out: f64, rank: i64, read_rank: i64) -> bool {
    read_rank <= LOOKS_PLAYABLE_RANK && rank > LOOKS_PLAYABLE_RANK && rank <= box_bar(weeks_out)
}

impl Row {
    /// The terms its rating was made from, for a rated card.
    fn terms(&self) -> Option<Terms> {
        Some(Terms { play_share: self.play_share?, play: self.play_term?, price: self.price_term?, combo: self.combo_term?, precon: self.precon_term?, land: self.land_term? })
    }

    /// The rating's index (the sum of its terms), for a rated card.
    pub fn index(&self) -> Option<f64> {
        Some(self.terms()?.index())
    }

    /// " Rates 62 in Elf decks.": said when the theme is worth knowing, a rating of at least
    /// [`THEME_SAID`] that stands clear of the card's own.
    pub fn theme_words(&self) -> Option<String> {
        let (theme, inside, own) = (self.theme.as_deref()?, self.theme_rating?, self.rating?);
        (inside >= THEME_SAID && inside.floor() >= own.floor() + THEME_CLEAR).then(|| format!(" Rates {} in {}.", inside.floor(), theme::decks_words(theme)))
    }

    /// "Open the Armory (Strong)": the closest look-alike, when it's close enough to name.
    pub fn plays_like(&self) -> Option<String> {
        let near = self.looks_like.as_ref()?.first().filter(|l| l.closeness >= estimate::NAMED_CLOSENESS)?;
        Some(match tier_of(near.rating) {
            Some(t) => format!("{} ({})", near.name, tier_word(t)),
            None => format!("{} (rated {})", near.name, near.rating.floor()),
        })
    }
}

/// A new card's place by EDHREC rank among the ranked new cards first printed the same day,
/// named for the set most of that day's cards first came in.
fn place_new_cards(rows: &mut [(Row, u8)], cards: &[Facts]) {
    let set_of: HashMap<&str, &str> = cards.iter().filter_map(|f| f.first_set.as_deref().map(|s| (f.oracle_id.as_str(), s))).collect();
    let mut days: HashMap<String, (Vec<i64>, HashMap<String, usize>)> = HashMap::new();
    for (r, _) in rows.iter().filter(|(r, _)| r.status == "new" || r.status == "unranked") {
        let Some(day) = &r.first_printed else { continue };
        let e = days.entry(day.clone()).or_default();
        if r.status == "new"
            && let Some(rank) = r.edhrec_rank
        {
            e.0.push(rank);
        }
        if let Some(s) = set_of.get(r.oracle_id.as_str()) {
            *e.1.entry((*s).to_string()).or_default() += 1;
        }
    }
    for (ranks, _) in days.values_mut() {
        ranks.sort_unstable();
    }
    for (r, _) in rows.iter_mut().filter(|(r, _)| r.status == "new" || r.status == "unranked") {
        let Some((ranks, sets)) = r.first_printed.as_ref().and_then(|d| days.get(d)) else { continue };
        r.set_name = sets.iter().max_by(|a, b| a.1.cmp(b.1).then(b.0.cmp(a.0))).map(|(s, _)| s.clone());
        if let (Some(rank), "new") = (r.edhrec_rank, r.status.as_str()) {
            r.set_place = Some(ranks.partition_point(|x| *x < rank) as i64 + 1);
            r.set_size = Some(ranks.len() as i64);
        }
    }
}

// ── words ──────────────────────────────────────────────────────────────────

/// "a quarter", "9%": a share as people say it.
pub fn share_words(p: f64) -> String {
    if p >= 0.95 {
        return "nearly all".into();
    }
    if p < 0.01 {
        return "under 1%".into();
    }
    const FRACTIONS: [(f64, &str); 7] = [(0.75, "three quarters"), (2.0 / 3.0, "two thirds"), (0.5, "half"), (0.4, "two fifths"), (1.0 / 3.0, "a third"), (0.25, "a quarter"), (0.2, "a fifth")];
    if p >= 0.18
        && let Some((_, w)) = FRACTIONS.iter().find(|(f, _)| (p / f - 1.0).abs() <= 0.08)
    {
        return format!("about {w}");
    }
    format!("about {}%", (p * 100.0).round() as i64)
}

/// "blue decks", "green-white decks": whose decks can run a card of this identity.
pub fn decks_words(identity: u8) -> String {
    const ONE: [(u8, &str); 5] = [(1, "white"), (2, "blue"), (4, "black"), (8, "red"), (16, "green")];
    // The usual order of each pair's colors.
    const TWO: [(u8, &str); 10] = [
        (1 | 2, "white-blue"),
        (2 | 4, "blue-black"),
        (4 | 8, "black-red"),
        (8 | 16, "red-green"),
        (16 | 1, "green-white"),
        (1 | 4, "white-black"),
        (2 | 8, "blue-red"),
        (4 | 16, "black-green"),
        (8 | 1, "red-white"),
        (16 | 2, "green-blue"),
    ];
    if identity == 0 {
        return "all decks".into();
    }
    if let Some((_, w)) = ONE.iter().chain(TWO.iter()).find(|(b, _)| *b == identity) {
        return format!("{w} decks");
    }
    "the decks that can run it".into()
}

pub fn ordinal(n: i64) -> String {
    let suffix = match (n % 10, n % 100) {
        (_, 11..=13) => "th",
        (1, _) => "st",
        (2, _) => "nd",
        (3, _) => "rd",
        _ => "th",
    };
    format!("{n}{suffix}")
}

/// 12,345
pub fn thousands(n: i64) -> String {
    let s = n.abs().to_string();
    let mut out = String::new();
    for (i, c) in s.chars().enumerate() {
        if i > 0 && (s.len() - i) % 3 == 0 {
            out.push(',');
        }
        out.push(c);
    }
    if n < 0 { format!("-{out}") } else { out }
}

/// "Feb 5, 2027", as the app writes dates (`fmtDate` in packages/core).
pub fn day_words(day: &str) -> String {
    NaiveDate::parse_from_str(day, "%Y-%m-%d").map(|d| d.format("%b %-d, %Y").to_string()).unwrap_or_else(|_| day.to_string())
}

fn weeks_words(w: f64) -> String {
    if w < 1.0 {
        "under a week out".into()
    } else {
        let n = w.floor() as i64;
        format!("{n} week{} out", if n == 1 { "" } else { "s" })
    }
}

/// Why a card rates as it does, in one sentence. A card its theme's decks want more gets a second
/// one, and so does a card under six months out that Card Kingdom is buying.
pub fn why(row: &Row, identity: u8) -> String {
    let mut said = rated_why(row, identity);
    if let Some(theme) = row.theme_words() {
        said.push_str(&theme);
    }
    if let (Some(usd), Some(day)) = (row.ck_offer_usd, &row.ck_offer_date) {
        said.push_str(&format!(" Card Kingdom is buying it, for up to ${usd:.2} ({}).", day_words(day)));
    }
    said
}

fn rated_why(row: &Row, identity: u8) -> String {
    // "; plays like Open the Armory (Strong), so an estimate of 49" for a card with no rank to read.
    let estimate = || match (row.estimate, row.plays_like()) {
        (Some(e), Some(like)) => format!("; plays like {like}, so an estimate of {}", e.floor()),
        (Some(e), None) => format!("; an estimate of {} from cards of its kind", e.floor()),
        _ => String::new(),
    };
    match row.status.as_str() {
        "prerelease" => match &row.first_printed {
            Some(d) => format!("Not released yet ({}){}.", day_words(d), estimate()),
            None => format!("Not released yet{}.", estimate()),
        },
        "unranked" => format!("{}, not ranked on EDHREC yet{}.", capitalize(&weeks_words(row.weeks_out.unwrap_or(0.0))), estimate()),
        "new" => {
            let mut s = capitalize(&weeks_words(row.weeks_out.unwrap_or(0.0)));
            if let (Some(place), Some(size)) = (row.set_place, row.set_size) {
                let set = row.set_name.as_deref().map(|n| format!("{n}'s")).unwrap_or_else(|| "its release's".into());
                s.push_str(&format!(" and {} of {set} {} by EDHREC rank", ordinal(place), thousands(size)));
            }
            if let Some(read) = row.read_rank {
                s.push_str(&format!("; cards at its rank and age ended near #{}", thousands(read)));
            }
            if let Some(like) = row.plays_like() {
                s.push_str(&format!("; plays like {like}"));
            }
            s.push('.');
            s
        }
        _ => {
            let share = row.play_share.unwrap_or(0.0);
            let mut s = format!("In {} of {}", share_words(share), decks_words(identity));
            if row.price_usd.is_none() {
                s.push_str("; no price, so read as $0.50");
            } else if row.price_usd.is_some_and(|p| p >= 100.0) {
                // Far over the cap, so the price shown isn't the one that counts.
                s.push_str("; its price counts as $60");
            } else if row.precon_printings >= 10 {
                s.push_str(&format!("; {} precon printings count against it", row.precon_printings));
            } else if row.combos >= 5 {
                s.push_str(&format!("; in {} popular combos", row.combos));
            }
            // Under six months out it keeps its estimate, said as one: it isn't what the rating
            // above reads.
            match (row.estimate, row.plays_like()) {
                (Some(e), Some(like)) => s.push_str(&format!("; estimate {} from what it plays like, {like}", e.floor())),
                (Some(e), None) => s.push_str(&format!("; estimate {} from cards of its kind", e.floor())),
                _ => {}
            }
            s.push('.');
            s
        }
    }
}

fn capitalize(s: &str) -> String {
    let mut c = s.chars();
    c.next().map(|f| f.to_uppercase().chain(c).collect()).unwrap_or_default()
}

// ── reading the database ───────────────────────────────────────────────────

/// Set types whose printings aren't cards for a deck: their prices and dates aren't the card's.
const NOT_DECK_SETS: &str = "('memorabilia','token','minigame')";
/// Set types a card's first printing is named after only when nothing else came out that day.
const SIDE_SETS: [&str; 2] = ["promo", "funny"];

/// Every card's facts from the card data, prices and Spellbook's combos, by id: two cards equally
/// close to another are taken in that order, so an import that moves rows moves no estimate.
pub async fn load_facts(pool: &SqlitePool) -> sqlx::Result<Vec<Facts>> {
    #[allow(clippy::type_complexity)]
    let cards: Vec<(String, String, String, String, Option<String>, Option<String>, Option<i64>, String, f64)> = sqlx::query_as(
        "SELECT oracle_id, name, type_line, color_identity, json_extract(legalities, '$.commander'), layout, edhrec_rank, oracle_text, cmc FROM cards ORDER BY oracle_id",
    )
    .fetch_all(pool)
    .await?;
    // Paper printings, with each one's latest market prices.
    #[allow(clippy::type_complexity)]
    let printings: Vec<(String, Option<String>, String, Option<String>, Option<f64>, Option<f64>, Option<f64>, Option<String>, Option<String>)> = sqlx::query_as(sqlx::AssertSqlSafe(format!(
        "SELECT p.oracle_id, p.released_at, p.set_name, p.set_type, l.usd, l.usd_foil, l.usd_etched, l.date, p.rarity
           FROM printings p LEFT JOIN price_latest l ON l.scryfall_id = p.scryfall_id
          WHERE p.digital IS NOT 1 AND IFNULL(p.set_type, '') NOT IN {NOT_DECK_SETS}"
    )))
    .fetch_all(pool)
    .await?;
    // Combos under the youngest card's bar count for no card, so they aren't read.
    let combos: Vec<(String, i64)> = sqlx::query_as(
        "SELECT sc.oracle_id, s.popularity FROM spellbook_combo_cards cc
           JOIN spellbook_combos s ON s.n = cc.combo JOIN spellbook_cards sc ON sc.n = cc.card
          WHERE s.cards BETWEEN 2 AND ? AND s.popularity >= ?",
    )
    .bind(COMBO_CARDS)
    .bind(COMBO_DECKS * MIN_AGE_SHARE)
    .fetch_all(pool)
    .await?;
    let mut combo_decks: HashMap<String, Vec<i64>> = HashMap::new();
    for (oracle_id, decks) in combos {
        combo_decks.entry(oracle_id).or_default().push(decks);
    }

    #[derive(Default)]
    struct Agg {
        first: Option<NaiveDate>,
        first_sets: Vec<(String, bool)>,
        usd: Option<(f64, Option<String>)>,
        precon: i64,
        rarity: Option<u8>,
    }
    let mut agg: HashMap<String, Agg> = HashMap::new();
    for (oracle_id, released, set_name, set_type, usd, foil, etched, date, rarity) in printings {
        let a = agg.entry(oracle_id).or_default();
        if let Some(r) = rarity.as_deref().map(rarity_rank) {
            a.rarity = Some(a.rarity.map_or(r, |x| x.max(r)));
        }
        if set_type.as_deref() == Some("commander") {
            a.precon += 1;
        }
        for price in [usd, foil, etched].into_iter().flatten() {
            if a.usd.as_ref().is_none_or(|(p, _)| price < *p) {
                a.usd = Some((price, date.clone()));
            }
        }
        let Some(day) = released.as_deref().and_then(|d| NaiveDate::parse_from_str(d, "%Y-%m-%d").ok()) else { continue };
        let side = set_type.as_deref().is_some_and(|t| SIDE_SETS.contains(&t));
        match a.first {
            Some(f) if day > f => {}
            Some(f) if day == f => a.first_sets.push((set_name, side)),
            _ => {
                a.first = Some(day);
                a.first_sets = vec![(set_name, side)];
            }
        }
    }
    Ok(cards
        .into_iter()
        .map(|(oracle_id, name, type_line, identity, commander, layout, rank, text, cmc)| {
            let a = agg.remove(&oracle_id).unwrap_or_default();
            let mut sets = a.first_sets;
            // A deck set over a promo of the same day; then the first by name, so it's stable.
            sets.sort_by(|x, y| x.1.cmp(&y.1).then(x.0.cmp(&y.0)));
            Facts {
                combo_decks: combo_decks.remove(&oracle_id).unwrap_or_default(),
                oracle_id,
                name,
                type_line,
                identity: identity_bits(&identity),
                commander,
                layout,
                rank: rank.filter(|r| *r > 0),
                first: a.first,
                first_set: sets.into_iter().next().map(|(s, _)| s),
                usd: a.usd.as_ref().map(|(p, _)| *p),
                usd_date: a.usd.and_then(|(_, d)| d),
                precon_printings: a.precon,
                text,
                cmc,
                rarity: a.rarity.unwrap_or(1),
                offer: None,
            }
        })
        .collect())
}

/// Adds Card Kingdom's best buylist offer for a nonfoil copy to every card under six months out or
/// not out yet (Bryan, 6 Dec 2026: "it is in the list of cards that card kingdom is buying btw so
/// that might be a good signal"; measured in docs/plans/card-rating.md, "Card Kingdom's buylist").
/// Nonfoil only, as measured there: the 51 cards it bought only in foil on 27 Dec 2026 were mostly
/// bulk. A card with no offer on file keeps `None`: the store may not have listed its set yet, so
/// nothing is said of it.
pub async fn load_offers(pool: &SqlitePool, facts: &mut [Facts], today: NaiveDate) -> sqlx::Result<()> {
    let at: HashMap<String, usize> =
        facts.iter().enumerate().filter(|(_, f)| months_out(f, today).is_some_and(|m| m < ESTIMATE_MONTHS)).map(|(i, f)| (f.oracle_id.clone(), i)).collect();
    let cards = serde_json::to_string(&at.keys().collect::<Vec<_>>()).unwrap_or_default();
    let printings: Vec<(String, String)> = sqlx::query_as(sqlx::AssertSqlSafe(format!(
        "SELECT p.scryfall_id, p.oracle_id FROM printings p
          WHERE p.oracle_id IN (SELECT value FROM json_each(?)) AND p.digital IS NOT 1 AND IFNULL(p.set_type, '') NOT IN {NOT_DECK_SETS}"
    )))
    .bind(cards)
    .fetch_all(pool)
    .await?;
    let ids: Vec<&str> = printings.iter().map(|(id, _)| id.as_str()).collect();
    let (Some(day), offers) = crate::prices::current_values(pool, crate::prices::mtgjson::CARDKINGDOM, OFFER_SERIES, OFFER_SERIES, &ids).await? else {
        return Ok(());
    };
    if NaiveDate::parse_from_str(&day, "%Y-%m-%d").is_ok_and(|d| (today - d).num_days() > OFFER_DAYS) {
        return Ok(());
    }
    for (scryfall_id, oracle_id) in &printings {
        let Some(cents) = offers.get(&(scryfall_id.clone(), OFFER_SERIES)).filter(|c| **c > 0) else { continue };
        let offer = &mut facts[at[oracle_id]].offer;
        let usd = *cents as f64 / 100.0;
        if offer.as_ref().is_none_or(|(best, _)| usd > *best) {
            *offer = Some((usd, day.clone()));
        }
    }
    Ok(())
}

/// A printing's rarity as the estimate's kinds order it.
pub fn rarity_rank(r: &str) -> u8 {
    match r {
        "common" => 0,
        "uncommon" => 1,
        "rare" | "special" | "bonus" => 2,
        "mythic" => 3,
        _ => 1,
    }
}

/// Each card's Scryfall role tags that say what it does, by oracle id: its own (`card_tags`) and
/// the broader ones above them (`card_tag_parents`).
pub async fn load_tags(pool: &SqlitePool) -> sqlx::Result<HashMap<String, Vec<String>>> {
    let rows: Vec<(String, String)> = sqlx::query_as("SELECT oracle_id, slug FROM card_tags").fetch_all(pool).await?;
    let mut parents: HashMap<String, Vec<String>> = HashMap::new();
    for (slug, parent) in sqlx::query_as::<_, (String, String)>("SELECT slug, parent FROM card_tag_parents").fetch_all(pool).await? {
        parents.entry(slug).or_default().push(parent);
    }
    Ok(with_broader_tags(rows, &parents))
}

fn with_broader_tags(rows: Vec<(String, String)>, parents: &HashMap<String, Vec<String>>) -> HashMap<String, Vec<String>> {
    // A tag, then every tag above it. A loop in the file ends at the tag already seen.
    let line = |slug: &str| {
        let mut out = vec![slug.to_string()];
        let mut i = 0;
        while i < out.len() {
            for p in parents.get(&out[i]).into_iter().flatten() {
                if !out.contains(p) {
                    out.push(p.clone());
                }
            }
            i += 1;
        }
        out
    };
    // A tag under a family that says nothing of what the card does goes with it.
    let mut lines: HashMap<String, Vec<String>> = HashMap::new();
    let mut useful = |slug: &str| -> Vec<String> {
        if let Some(l) = lines.get(slug) {
            return l.clone();
        }
        let l: Vec<String> = line(slug).into_iter().filter(|t| line(t).iter().all(|a| alike::says_what_it_does(a))).collect();
        lines.insert(slug.to_string(), l.clone());
        l
    };
    let mut out: HashMap<String, std::collections::BTreeSet<String>> = HashMap::new();
    for (oracle_id, slug) in rows {
        out.entry(oracle_id).or_default().extend(useful(&slug));
    }
    out.into_iter().map(|(id, tags)| (id, tags.into_iter().collect())).collect()
}

/// What a rebuild did.
#[derive(Debug, Serialize)]
pub struct Summary {
    pub rows: usize,
    pub rated: usize,
    pub top: usize,
    pub strong: usize,
    pub playable: usize,
    pub new_cards: usize,
    pub looks_playable: usize,
    pub prerelease: usize,
    /// Rows with a look-alike estimate: every card under six months out or not out yet that an
    /// established card can be read for.
    pub estimated: usize,
    pub color_source: String,
    pub method: &'static str,
}

/// One rebuild at a time in this process.
static REFRESH: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// Rebuild `card_ratings` whole from the card data, prices and combos, as of today (UTC).
pub async fn refresh(pool: &SqlitePool) -> anyhow::Result<Summary> {
    let _one = REFRESH.lock().await;
    let job = crate::perf::Job::start("card ratings", std::time::Duration::from_secs(30));
    let result = rebuild(pool, chrono::Utc::now().date_naive()).await;
    job.finish(&result, "");
    result
}

async fn rebuild(pool: &SqlitePool, today: NaiveDate) -> anyhow::Result<Summary> {
    let mut facts = load_facts(pool).await?;
    load_offers(pool, &mut facts, today).await?;
    let tags = load_tags(pool).await?;
    let shares = color_shares(pool).await;
    let color_source = shares.source.clone();
    // The estimate's text work is a second or two of CPU: off the async threads.
    let at = crate::util::now();
    let rows = tokio::task::spawn_blocking(move || compute(&facts, &shares, &tags, today, &at)).await?;
    write(pool, &rows).await?;
    let count = |f: &dyn Fn(&Row) -> bool| rows.iter().filter(|r| f(r)).count();
    Ok(Summary {
        rows: rows.len(),
        rated: count(&|r| r.rating.is_some()),
        top: count(&|r| r.tier.as_deref() == Some("top")),
        strong: count(&|r| r.tier.as_deref() == Some("strong")),
        playable: count(&|r| r.tier.as_deref() == Some("playable")),
        new_cards: count(&|r| r.status == "new"),
        looks_playable: count(&|r| r.looks_playable),
        prerelease: count(&|r| r.status == "prerelease"),
        estimated: count(&|r| r.estimate.is_some()),
        color_source,
        method: METHOD,
    })
}

/// Rows per INSERT: 36 values each, well under SQLite's 32,766 bound parameters.
const WRITE_CHUNK: usize = 500;

/// Replace the table in one transaction, so a reader sees one rebuild or the other. Many rows
/// to a statement, so the write lock is held briefly.
pub async fn write(pool: &SqlitePool, rows: &[Row]) -> sqlx::Result<()> {
    // Reads the table's pages into memory first: with them on a busy disk, the DELETE alone has
    // held the lock for 15 seconds, past every other writer's timeout.
    sqlx::query("SELECT COUNT(*) FROM card_ratings").execute(pool).await?;
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    sqlx::query("DELETE FROM card_ratings").execute(&mut *tx).await?;
    for chunk in rows.chunks(WRITE_CHUNK) {
        let mut q = sqlx::QueryBuilder::<sqlx::Sqlite>::new(
            "INSERT INTO card_ratings (oracle_id, status, rating, tier, edhrec_rank, read_rank, play_share, color_share, age_share,
                price_usd, price_date, combos, precon_printings, land, play_term, price_term, combo_term, precon_term, land_term,
                first_printed, weeks_out, set_name, set_place, set_size, looks_playable, provisional, why, mark, method, computed_at,
                estimate, looks_like, ck_offer_usd, ck_offer_date, theme, theme_rating) ",
        );
        q.push_values(chunk, |mut b, r| {
            b.push_bind(&r.oracle_id)
                .push_bind(&r.status)
                .push_bind(r.rating)
                .push_bind(&r.tier)
                .push_bind(r.edhrec_rank)
                .push_bind(r.read_rank)
                .push_bind(r.play_share)
                .push_bind(r.color_share)
                .push_bind(r.age_share)
                .push_bind(r.price_usd)
                .push_bind(&r.price_date)
                .push_bind(r.combos)
                .push_bind(r.precon_printings)
                .push_bind(r.land)
                .push_bind(r.play_term)
                .push_bind(r.price_term)
                .push_bind(r.combo_term)
                .push_bind(r.precon_term)
                .push_bind(r.land_term)
                .push_bind(&r.first_printed)
                .push_bind(r.weeks_out)
                .push_bind(&r.set_name)
                .push_bind(r.set_place)
                .push_bind(r.set_size)
                .push_bind(r.looks_playable)
                .push_bind(r.provisional)
                .push_bind(&r.why)
                .push_bind(&r.mark)
                .push_bind(&r.method)
                .push_bind(&r.computed_at)
                .push_bind(r.estimate)
                .push_bind(r.looks_like.as_ref().and_then(|l| serde_json::to_string(l).ok()))
                .push_bind(r.ck_offer_usd)
                .push_bind(&r.ck_offer_date)
                .push_bind(&r.theme)
                .push_bind(r.theme_rating);
        });
        q.build().execute(&mut *tx).await?;
    }
    tx.commit().await
}

/// [`refresh`], logging rather than failing: the imports that call it have already succeeded.
pub async fn refresh_or_warn(pool: &SqlitePool) {
    match refresh(pool).await {
        Ok(s) => tracing::info!(rows = s.rows, rated = s.rated, looks_playable = s.looks_playable, "rebuilt the card ratings"),
        Err(e) => tracing::warn!(error = %format!("{e:#}"), "couldn't rebuild the card ratings"),
    }
}

/// At startup: rebuild in the background when the table is empty while cards exist, was written
/// by another method, or is over a day old (weeks out and new cards move with the date).
pub fn spawn_if_stale(pool: SqlitePool) {
    tokio::spawn(async move {
        let state: Result<(i64, i64, Option<String>), _> = sqlx::query_as(
            "SELECT (SELECT COUNT(*) FROM cards),
                    (SELECT COUNT(*) FROM card_ratings WHERE method <> ?),
                    (SELECT MIN(computed_at) FROM card_ratings)",
        )
        .bind(METHOD)
        .fetch_one(&pool)
        .await;
        let Ok((cards, other_method, oldest)) = state else { return };
        let old = oldest.as_deref().and_then(|t| chrono::DateTime::parse_from_rfc3339(t).ok()).is_none_or(|t| chrono::Utc::now() - t.with_timezone(&chrono::Utc) > chrono::Duration::hours(24));
        if cards > 0 && (other_method > 0 || old) {
            refresh_or_warn(&pool).await;
            crate::derived::nudge();
        }
    });
}


/// A card's whole row, for its page and the MCP tools.
pub async fn row_for(pool: &SqlitePool, oracle_id: &str) -> sqlx::Result<Option<Row>> {
    sqlx::query_as("SELECT * FROM card_ratings WHERE oracle_id = ?").bind(oracle_id).fetch_optional(pool).await
}

#[cfg(test)]
mod tests;
