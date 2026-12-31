//! Cards that do the same job as a card, and cards that fit a deck (docs/card-rating.md, "Cards
//! like this one"). Bryan, 28 Dec 2026: "I really want to expand the level of cards that we use and
//! index too, especially when a card is very similar or equivalent, especially for the deck."
//!
//! - **Alike** is [`crate::rating::alike`]'s closeness, from Scryfall's role tags and the rules
//!   text, with the tags for what a card does ahead of those for how it does it. A card with the
//!   same words, colors, cost, type line and size under another name is marked the same card.
//! - **Which first:** closeness × (0.25 + rating / 100)^(2 × (1 − closeness)). How close a card is
//!   finds the ones that do the job; the rating says which of them do it well, and says less the
//!   closer they are.
//! - **Fitting a deck:** a card's rating, plus 50 points for each tenfold more it has of what the
//!   deck is about ([`traits`]). Of the cards 25 published precon upgrade guides add, 17% are
//!   in the first thirty, against 5% by the rating alone or with the closest cards
//!   (`yama-server deck-fits-eval`, [`eval`]).
//! - **Strong in most decks** comes beside it: the best rated cards of the deck's colors, which the
//!   order above no longer puts first.
//! - **What a deck may take:** no Game Changer that would take it past its bracket ([`Room`]), and
//!   nothing dearer than the price asked for, unless they have a free copy.
//! - **Yours first:** cards with a real copy no deck holds ([`free_copies`]) come apart from the
//!   rest, so an answer starts with what can go in today.
//!
//! The comparison is kept in memory ([`Cache`]): built from the card tables on first use and again
//! when the ratings are rebuilt. It holds public card data only; decks and copies are read for each
//! request, bound to their owner.

use crate::auth::CurrentUser;
use crate::brackets;
use crate::cards::{CARD_COLUMNS, Card, SearchCard, with_price_and_ownership};
use crate::decks::{Board, DeckCard};
use crate::error::{AppError, AppResult};
use crate::rating::{self, alike::{Alike, EVEN, JOB}};
use crate::routes::AppState;
use traits::{Shared, Traits};
use axum::extract::{Path, Query, State};
use axum::routing::get;
use axum::{Json, Router};
use serde::{Deserialize, Serialize};
use sqlx::{AssertSqlSafe, SqlitePool};
use std::collections::{HashMap, HashSet};
use std::hash::{DefaultHasher, Hash, Hasher};
use std::sync::{Arc, RwLock};

/// A card less close than this doesn't do the same job.
const CLOSE: f64 = 0.25;
/// How much the rating weighs in which of them comes first: this power for a card nothing like it,
/// none for one just like it.
const RATING_FLOOR: f64 = 0.25;
const RATING_POWER: f64 = 2.0;
/// What a tenfold more of what a deck is about is worth in rating points, the share of the best
/// that counts as none of it, and which card is the best: the one 1% of the cards it could take beat.
const FIT_POINTS: f64 = 50.0;
const FIT_FLOOR: f64 = 0.03;
const FIT_BEST: f64 = 0.99;
/// How far down the order a card of yours is still said to fit. A deck's colors hold thousands.
const FIT_DEPTH: usize = 400;
/// How many traits a suggestion names.
const REASONS: usize = 2;

/// How many cards each half of an answer holds, unless asked, and at most.
pub const SHOWN: usize = 12;
pub const MOST: usize = 40;

pub fn router() -> Router<AppState> {
    Router::new().route("/api/cards/{oracle_id}/similar", get(similar_to_card)).route("/api/decks/{id}/fits", get(fits_deck)).route("/api/decks/{id}/jobs", get(cuts::of_deck))
}

/// One card as the comparison keeps it.
struct Entry {
    oracle_id: String,
    identity: u8,
    land: bool,
    /// Its rating, or its estimate while it has none; 0 for a card nobody plays.
    rating: f64,
    /// The same before a rating is held to 0 to 100.
    points: f64,
    /// The same for two cards with the same words, colors, cost, type line and size. None for a
    /// card with no words of its own.
    twin: Option<u64>,
    name: String,
    game_changer: bool,
    /// Its first paper printing's day.
    first: Option<chrono::NaiveDate>,
    edhrec_rank: Option<i64>,
    /// Which of [`cuts::JOBS`] it does, a bit each, and whether it does one of those or another
    /// any deck wants.
    jobs: u8,
    handy: bool,
    /// Its cheapest paper printing's market price, any finish, and the price's day.
    cheapest: Option<(f64, String)>,
}

/// Every card a Commander deck may hold (and those not out yet), ready to be compared.
pub struct Index {
    built_from: String,
    cards: Vec<Entry>,
    at: HashMap<String, usize>,
    alike: Alike,
    traits: Traits,
}

/// A card near another.
#[derive(Debug, Clone, Copy, PartialEq)]
struct Like {
    card: usize,
    closeness: f64,
    same: bool,
}

/// A card that fits a deck, and how well, in rating points.
#[derive(Debug, Clone, Copy, PartialEq)]
struct Fit {
    card: usize,
    points: f64,
}

impl Index {
    async fn load(pool: &SqlitePool, built_from: String) -> anyhow::Result<Self> {
        let today = chrono::Utc::now().date_naive();
        let facts: Vec<rating::Facts> = rating::load_facts(pool).await?.into_iter().filter(|f| rating::in_commander(f, today)).collect();
        let tags = rating::load_tags(pool).await?;
        let rows: Vec<(String, Option<f64>, Option<f64>, Option<f64>)> = sqlx::query_as(
            "SELECT oracle_id, rating, play_term + price_term + combo_term + precon_term + land_term, estimate FROM card_ratings",
        )
        .fetch_all(pool)
        .await?;
        let rated: HashMap<String, (f64, f64)> = rows
            .into_iter()
            .filter_map(|(id, rating, index, estimate)| {
                let rating = rating.or(estimate)?;
                Some((id, (rating, index.map_or(rating, rating::points_of))))
            })
            .collect();
        type Printed = (Option<String>, Option<String>, Option<String>, Option<String>);
        let mut printed: HashMap<String, Printed> = HashMap::new();
        let mut keywords: HashMap<String, Vec<String>> = HashMap::new();
        let mut game_changers: HashSet<String> = HashSet::new();
        #[allow(clippy::type_complexity)]
        let rows: Vec<(String, Option<String>, Option<String>, Option<String>, Option<String>, Option<String>, Option<bool>)> =
            sqlx::query_as("SELECT oracle_id, mana_cost, power, toughness, loyalty, keywords, game_changer FROM cards").fetch_all(pool).await?;
        for (id, cost, power, toughness, loyalty, words, changer) in rows {
            if changer == Some(true) {
                game_changers.insert(id.clone());
            }
            if let Some(words) = words.and_then(|w| serde_json::from_str::<Vec<String>>(&w).ok()).filter(|w| !w.is_empty()) {
                keywords.insert(id.clone(), words);
            }
            printed.insert(id, (cost, power, toughness, loyalty));
        }
        let stock: Vec<String> = sqlx::query_scalar("SELECT cards FROM precons").fetch_all(pool).await?;
        // The text work takes a second or two: off the server's request threads.
        Ok(tokio::task::spawn_blocking(move || {
            let at: HashMap<String, usize> = facts.iter().enumerate().map(|(i, f)| (f.oracle_id.clone(), i)).collect();
            #[derive(Deserialize)]
            struct Stock {
                oracle_id: Option<String>,
            }
            let stock: Vec<Vec<usize>> = stock
                .iter()
                .filter_map(|list| serde_json::from_str::<Vec<Stock>>(list).ok())
                .map(|list| list.into_iter().filter_map(|c| at.get(&c.oracle_id?).copied()).collect())
                .collect();
            let traits = Traits::new(&facts, &tags, &keywords, &stock);
            let cards: Vec<Entry> = facts
                .iter()
                .map(|f| {
                    let (jobs, handy) = cuts::jobs_of(f, tags.get(&f.oracle_id).map_or(&[], Vec::as_slice));
                    let (rating, points) = rated.get(&f.oracle_id).copied().unwrap_or_default();
                    // Its mana symbols as printed: the closeness reads every color of mana alike,
                    // and Azorius Signet isn't Boros Signet.
                    let words = rating::alike::plain_text(&f.name, &f.text);
                    let twin = (!words.trim().is_empty()).then(|| {
                        let mut h = DefaultHasher::new();
                        (words.split_whitespace().collect::<Vec<_>>(), f.identity, &f.type_line, printed.get(&f.oracle_id)).hash(&mut h);
                        h.finish()
                    });
                    Entry {
                        oracle_id: f.oracle_id.clone(),
                        identity: f.identity,
                        land: f.is_land(),
                        rating,
                        points,
                        twin,
                        name: f.name.clone(),
                        game_changer: game_changers.contains(&f.oracle_id),
                        first: f.first,
                        edhrec_rank: f.rank,
                        jobs,
                        handy,
                        cheapest: f.usd.zip(f.usd_date.clone()),
                    }
                })
                .collect();
            Index { built_from, alike: Alike::for_swaps(&facts, &tags), cards, at, traits }
        })
        .await?)
    }

    /// The cards that do card `i`'s job, best first: the same card under another name, then by
    /// closeness and rating.
    fn like(&self, i: usize, allowed: &dyn Fn(usize) -> bool) -> Vec<Like> {
        let twin = self.cards[i].twin;
        let mut out: Vec<Like> = self
            .alike
            .near(i, &JOB, allowed)
            .into_iter()
            .map(|(closeness, card)| Like { card, closeness, same: twin.is_some() && self.cards[card].twin == twin })
            .filter(|l| l.same || l.closeness >= CLOSE)
            .collect();
        let worth = |l: &Like| l.closeness * (RATING_FLOOR + self.cards[l.card].rating / 100.0).powf(RATING_POWER * (1.0 - l.closeness));
        out.sort_by(|a, b| b.same.cmp(&a.same).then(worth(b).total_cmp(&worth(a))).then(a.card.cmp(&b.card)));
        out
    }

    /// The deck's nonland cards, each once, for [`Traits::read`]. What lands a deck wants is a
    /// matter of its colors, not of what its cards do, so lands are neither read nor offered.
    fn nonland(&self, deck: &[Held]) -> Vec<(usize, bool)> {
        let mut out: Vec<(usize, bool)> = deck.iter().filter(|h| !self.cards[h.card].land).map(|h| (h.card, h.leads)).collect();
        // A commander listed in the main deck as well is still the commander.
        out.sort_by(|a, b| a.0.cmp(&b.0).then(b.1.cmp(&a.1)));
        out.dedup_by_key(|c| c.0);
        out
    }

    /// The cards a deck could take, best fit first: those with most of what it is about, weighed
    /// with their rating. `allowed` rules out more than lands and what the deck has.
    fn fits(&self, deck: &[Held], allowed: &dyn Fn(usize) -> bool) -> Vec<Fit> {
        let about = self.traits.read(&self.nonland(deck));
        let inside: HashSet<usize> = deck.iter().map(|h| h.card).collect();
        let scored: Vec<(usize, f64)> = (0..self.cards.len()).filter(|c| !self.cards[*c].land && !inside.contains(c) && allowed(*c)).map(|c| (c, self.traits.score(&about, c))).collect();
        let best = best_of(scored.iter().map(|s| s.1).collect(), FIT_BEST);
        let mut out: Vec<Fit> = scored
            .into_iter()
            .map(|(card, score)| {
                let share = if best > 0.0 { score / best } else { 0.0 };
                Fit { card, points: self.cards[card].points + FIT_POINTS * (share + FIT_FLOOR).log10() }
            })
            .collect();
        out.sort_by(|a, b| b.points.total_cmp(&a.points).then(a.card.cmp(&b.card)));
        out
    }

    /// Each card's closest nonland cards of the deck, up to `most`, closest first.
    fn closest_in(&self, deck: &[Held], most: usize, allowed: &dyn Fn(usize) -> bool) -> HashMap<usize, Vec<(f64, usize)>> {
        let mut near: HashMap<usize, Vec<(f64, usize)>> = HashMap::new();
        for (d, _) in self.nonland(deck) {
            for (closeness, c) in self.alike.near(d, &EVEN, allowed) {
                let best = near.entry(c).or_default();
                if best.len() < most || closeness > best[best.len() - 1].0 {
                    let at = best.partition_point(|(b, _)| *b >= closeness);
                    best.insert(at, (closeness, d));
                    best.truncate(most);
                }
            }
        }
        near
    }
}

/// The score a share of `at` of them are under: what counts as having all of what a deck is about.
fn best_of(mut scores: Vec<f64>, at: f64) -> f64 {
    scores.sort_by(f64::total_cmp);
    let Some(top) = scores.last() else { return 0.0 };
    // Between the two places the share falls between.
    let at = (scores.len() - 1) as f64 * at;
    let (low, high) = (scores[at.floor() as usize], scores[at.ceil() as usize]);
    let best = low + (high - low) * at.fract();
    // A few cards may be the only ones that share anything.
    if best > 0.0 { best } else { *top }
}

/// A card of a deck, by its place in the index, and whether it is a commander.
#[derive(Debug, Clone, Copy)]
struct Held {
    card: usize,
    leads: bool,
}

/// The one [`Index`], kept while the ratings it was built from are the current ones.
#[derive(Default)]
pub struct Cache {
    kept: RwLock<Option<Arc<Index>>>,
    building: Arc<tokio::sync::Mutex<()>>,
}

impl Cache {
    fn kept(&self) -> Option<Arc<Index>> {
        self.kept.read().unwrap_or_else(|e| e.into_inner()).clone()
    }

    async fn build(&self, pool: &SqlitePool, built_from: String) -> AppResult<Arc<Index>> {
        let started = std::time::Instant::now();
        let index = Arc::new(Index::load(pool, built_from).await?);
        *self.kept.write().unwrap_or_else(|e| e.into_inner()) = Some(index.clone());
        tracing::info!(cards = index.cards.len(), ms = started.elapsed().as_millis() as u64, "ready to compare cards");
        Ok(index)
    }

    /// The index. The first call builds it and waits. After a rebuild of the ratings the old one
    /// answers while the new one is made.
    pub async fn get(self: &Arc<Self>, pool: &SqlitePool) -> AppResult<Arc<Index>> {
        let from: Option<String> = sqlx::query_scalar("SELECT MAX(computed_at) FROM card_ratings").fetch_one(pool).await?;
        let from = from.unwrap_or_default();
        if let Some(kept) = self.kept() {
            if kept.built_from != from
                && let Ok(building) = self.building.clone().try_lock_owned()
            {
                let (cache, pool) = (self.clone(), pool.clone());
                tokio::spawn(async move {
                    let _building = building;
                    if let Err(e) = cache.build(&pool, from).await {
                        tracing::warn!("comparing cards by the new ratings: {e:?}");
                    }
                });
            }
            return Ok(kept);
        }
        let _building = self.building.lock().await;
        match self.kept() {
            Some(kept) => Ok(kept),
            None => self.build(pool, from).await,
        }
    }
}

/// A card as both answers give it: a search hit, with how many real copies no deck holds.
#[derive(Serialize)]
pub struct Found {
    #[serde(flatten)]
    pub hit: SearchCard,
    /// Real copies (no proxies) no deck holds ([`free_copies`]).
    pub free: i64,
    /// How close it is to the card asked about, 0 to 1.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub closeness: Option<f64>,
    /// The same card under another name: the same words, colors, cost, type line and size.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub same: bool,
    /// For a deck: the cards in it that this one is most like.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub like: Vec<String>,
    /// For a deck: what the deck is about that this card has too.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub shares: Vec<Shared>,
    /// For a deck: its cheapest paper printing's market price in any finish, and the price's day.
    /// `usd` is the default printing's, or another's when that has none.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cheapest_usd: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cheapest_date: Option<String>,
}

/// Cards with a free copy, and the rest, each best first and no card in both.
#[derive(Serialize)]
pub struct Answer {
    pub yours: Vec<Found>,
    pub others: Vec<Found>,
}

/// What a deck may take, by the two answers and the room for Game Changers they were found with.
#[derive(Serialize)]
pub struct Fits {
    /// Best fit first, the ones with a free copy apart.
    pub yours: Vec<Found>,
    pub others: Vec<Found>,
    /// The best rated of the rest, whatever the deck is about.
    pub staples: Vec<Found>,
    /// The bracket the deck is kept to: the one its owner gave it, else the least its own Game
    /// Changers allow.
    pub bracket: i64,
    /// Whether every Game Changer is left out, because one more would take it past that.
    pub no_game_changers: bool,
}

/// What an answer says of a card beside the card itself.
#[derive(Default)]
struct Pick {
    card: usize,
    closeness: Option<f64>,
    same: bool,
    like: Vec<usize>,
    shares: Vec<Shared>,
    priced: bool,
}

/// The owner's real copies of each card that no deck holds: not in a deck's box, a container a live
/// deck of theirs is linked to or keeps its swappable spares in, or a section inside one of those.
async fn free_copies(pool: &SqlitePool, owner: &str) -> AppResult<HashMap<String, i64>> {
    let rows: Vec<(String, i64)> = sqlx::query_as(
        "WITH RECURSIVE held(id) AS (
             SELECT id FROM containers WHERE owner_id = ?1 AND kind = 'deck'
             UNION SELECT container_id FROM decks WHERE owner_id = ?1 AND archived = 0 AND container_id IS NOT NULL
             UNION SELECT spares_container_id FROM decks WHERE owner_id = ?1 AND archived = 0 AND spares_container_id IS NOT NULL
             UNION SELECT c.id FROM containers c JOIN held h ON c.parent_id = h.id WHERE c.owner_id = ?1
         )
         SELECT p.oracle_id, SUM(i.qty) FROM collection_items i
           JOIN printings p ON p.scryfall_id = i.scryfall_id
          WHERE i.owner_id = ?1 AND i.proxy = 0 AND i.qty > 0
            AND NOT EXISTS (SELECT 1 FROM held WHERE held.id = i.container_id)
          GROUP BY p.oracle_id",
    )
    .bind(owner)
    .fetch_all(pool)
    .await?;
    Ok(rows.into_iter().collect())
}

/// The first `limit` picks the owner has a free copy of, and the first `limit` others.
fn halves(index: &Index, free: &HashMap<String, i64>, picks: impl Iterator<Item = Pick>, limit: usize) -> (Vec<Pick>, Vec<Pick>) {
    let (mut yours, mut others) = (Vec::new(), Vec::new());
    for p in picks {
        let half = if free.contains_key(&index.cards[p.card].oracle_id) { &mut yours } else { &mut others };
        if half.len() < limit {
            half.push(p);
        }
        if yours.len() == limit && others.len() == limit {
            break;
        }
    }
    (yours, others)
}

/// Each list of picks as the answer gives them: with its card, price and copies.
async fn found<const N: usize>(pool: &SqlitePool, owner: &str, index: &Index, free: &HashMap<String, i64>, lists: [Vec<Pick>; N]) -> AppResult<[Vec<Found>; N]> {
    let ids: Vec<&str> = lists.iter().flatten().flat_map(|p| std::iter::once(p.card).chain(p.like.iter().copied())).map(|c| index.cards[c].oracle_id.as_str()).collect();
    let cards: Vec<Card> = sqlx::query_as(AssertSqlSafe(format!("SELECT {CARD_COLUMNS} FROM cards WHERE oracle_id IN (SELECT value FROM json_each(?))")))
        .bind(serde_json::to_string(&ids).map_err(anyhow::Error::from)?)
        .fetch_all(pool)
        .await?;
    let names: HashMap<String, String> = cards.iter().map(|c| (c.oracle_id.clone(), c.name.clone())).collect();
    let mut hits: HashMap<String, SearchCard> = with_price_and_ownership(pool, owner, cards).await?.into_iter().map(|h| (h.card.oracle_id.clone(), h)).collect();
    // No card is in two of the lists, so each hit is taken once.
    Ok(lists.map(|list| {
        list.into_iter()
            .filter_map(|p| {
                let entry = &index.cards[p.card];
                let cheapest = entry.cheapest.clone().filter(|_| p.priced);
                Some(Found {
                    hit: hits.remove(&entry.oracle_id)?,
                    free: free.get(&entry.oracle_id).copied().unwrap_or(0),
                    closeness: p.closeness.map(|c| (c * 100.0).round() / 100.0),
                    same: p.same,
                    like: p.like.iter().filter_map(|d| names.get(&index.cards[*d].oracle_id).cloned()).collect(),
                    shares: p.shares,
                    cheapest_usd: cheapest.as_ref().map(|c| c.0),
                    cheapest_date: cheapest.map(|c| c.1),
                })
            })
            .collect()
    }))
}

/// One of the owner's decks as both answers read it.
pub struct Deck {
    pub name: String,
    version: String,
    /// The colors its cards may be: its commanders', or with none those of its main deck.
    identity: u8,
    cards: Vec<DeckCard>,
    room: Room,
}

/// The Game Changers a deck may still take without leaving its bracket.
struct Room {
    /// The bracket its owner gave it, else the least the Game Changers in it allow.
    bracket: i64,
    /// Those in it.
    has: Vec<String>,
}

impl Room {
    fn new(given: Option<i64>, has: Vec<String>) -> Self {
        Self { bracket: given.unwrap_or_else(|| brackets::game_changer_floor(&has)), has }
    }

    fn takes(&self, game_changer: &str) -> bool {
        let mut with = self.has.clone();
        with.push(game_changer.to_string());
        brackets::game_changer_floor(&with) <= self.bracket
    }
}

/// The owner's own live deck, or "not found": nobody else's list is read.
async fn deck(pool: &SqlitePool, owner: &str, id: &str) -> AppResult<Deck> {
    let row: Option<(String, String, String, Option<i64>)> = sqlx::query_as(
        "SELECT d.name, v.id, v.cards, d.bracket FROM decks d JOIN deck_versions v ON v.id = d.current_version_id AND v.deck_id = d.id
          WHERE d.id = ? AND d.owner_id = ? AND d.archived = 0",
    )
    .bind(id)
    .bind(owner)
    .fetch_optional(pool)
    .await?;
    let (name, version, cards, given) = row.ok_or(AppError::NotFound("deck"))?;
    let cards: Vec<DeckCard> = serde_json::from_str(&cards).map_err(anyhow::Error::from)?;
    let lead = if cards.iter().any(|c| c.board == Board::Commander) { Board::Commander } else { Board::Main };
    let of: Vec<&str> = cards.iter().filter(|c| c.board == lead).map(|c| c.oracle_id.as_str()).collect();
    // From the card data, not the index: that leaves out basic lands and banned cards, and a list
    // of Forests is green.
    let colors: Vec<String> = sqlx::query_scalar("SELECT color_identity FROM cards WHERE oracle_id IN (SELECT value FROM json_each(?))")
        .bind(serde_json::to_string(&of).map_err(anyhow::Error::from)?)
        .fetch_all(pool)
        .await?;
    let played: Vec<&str> = cards.iter().filter(|c| c.board != Board::Side).map(|c| c.oracle_id.as_str()).collect();
    let changers: Vec<String> = sqlx::query_scalar("SELECT name FROM cards WHERE game_changer = 1 AND oracle_id IN (SELECT value FROM json_each(?)) ORDER BY name")
        .bind(serde_json::to_string(&played).map_err(anyhow::Error::from)?)
        .fetch_all(pool)
        .await?;
    Ok(Deck { name, version, identity: colors.iter().fold(0, |a, c| a | rating::identity_bits(c)), cards, room: Room::new(given, changers) })
}

impl Deck {
    /// Its commanders and main deck, as places in the index.
    fn inside(&self, index: &Index) -> Vec<Held> {
        self.cards.iter().filter(|c| c.board != Board::Side).filter_map(|c| Some(Held { card: *index.at.get(&c.oracle_id)?, leads: c.board == Board::Commander })).collect()
    }
}

/// Cards that do `oracle_id`'s job; with a deck, only ones that could go in it and aren't in it.
pub async fn similar(st: &AppState, owner: &str, oracle_id: &str, deck_id: Option<&str>, limit: usize) -> AppResult<(Answer, Option<Deck>)> {
    let within = match deck_id {
        Some(id) => Some(deck(&st.pool, owner, id).await?),
        None => None,
    };
    let known: bool = sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM cards WHERE oracle_id = ?)").bind(oracle_id).fetch_one(&st.pool).await?;
    if !known {
        return Err(AppError::NotFound("card"));
    }
    let index = st.similar.get(&st.pool).await?;
    // A banned card, a token or a basic land has no place in the index, so nothing to compare.
    let Some(&i) = index.at.get(oracle_id) else { return Ok((Answer { yours: vec![], others: vec![] }, within)) };
    let of_deck: Option<(u8, HashSet<usize>)> = within.as_ref().map(|d| (d.identity, d.inside(&index).into_iter().map(|h| h.card).collect()));
    let near = {
        let index = index.clone();
        tokio::task::spawn_blocking(move || {
            index.like(i, &|c| of_deck.as_ref().is_none_or(|(identity, inside)| index.cards[c].identity & !identity == 0 && !inside.contains(&c)))
        })
        .await
        .map_err(anyhow::Error::from)?
    };
    let picks = near.into_iter().map(|l| Pick { card: l.card, closeness: Some(l.closeness), same: l.same, ..Pick::default() });
    let free = free_copies(&st.pool, owner).await?;
    let (yours, others) = halves(&index, &free, picks, limit.clamp(1, MOST));
    let [yours, others] = found(&st.pool, owner, &index, &free, [yours, others]).await?;
    Ok((Answer { yours, others }, within))
}

/// Cards not in one of the owner's decks that would go in it: its colors, best fit first. Nothing
/// whose cheapest printing is over `max_usd`, or has no price to tell by, unless they have a free copy.
pub async fn fits(st: &AppState, owner: &str, deck_id: &str, limit: usize, max_usd: Option<f64>) -> AppResult<(Fits, Deck)> {
    let limit = limit.clamp(1, MOST);
    let within = deck(&st.pool, owner, deck_id).await?;
    let index = st.similar.get(&st.pool).await?;
    let free = Arc::new(free_copies(&st.pool, owner).await?);
    let inside = within.inside(&index);
    let changers: HashSet<usize> = (0..index.cards.len()).filter(|c| index.cards[*c].game_changer && within.room.takes(&index.cards[*c].name)).collect();
    let no_game_changers = changers.is_empty();
    let identity = within.identity;
    let lists = {
        let (index, free) = (index.clone(), free.clone());
        tokio::task::spawn_blocking(move || {
            let have = |c: usize| free.contains_key(&index.cards[c].oracle_id);
            let affordable = |c: usize| max_usd.is_none_or(|most| have(c) || index.cards[c].cheapest.as_ref().is_some_and(|(usd, _)| *usd <= most));
            let in_colors = |c: usize| index.cards[c].identity & !identity == 0;
            // What a price or a bracket rules out is left out of the lists, not of the measure of
            // what the best fit is, so the order is the same whatever is asked for.
            let order: Vec<Fit> = index.fits(&inside, &in_colors);
            let may = |f: &&Fit| affordable(f.card) && (!index.cards[f.card].game_changer || changers.contains(&f.card));
            let picks = order.iter().filter(may).take(FIT_DEPTH).map(|f| Pick { card: f.card, priced: true, ..Pick::default() });
            let (mut yours, mut others) = halves(&index, &free, picks, limit);
            let shown: HashSet<usize> = yours.iter().chain(&others).map(|p| p.card).collect();
            let mut rest: Vec<&Fit> = order.iter().filter(may).filter(|f| !shown.contains(&f.card)).collect();
            rest.sort_by(|a, b| index.cards[b.card].points.total_cmp(&index.cards[a.card].points).then(a.card.cmp(&b.card)));
            let staples: Vec<Pick> = rest.into_iter().take(limit).map(|f| Pick { card: f.card, priced: true, ..Pick::default() }).collect();
            let about = index.traits.read(&index.nonland(&inside));
            let mut like = index.closest_in(&inside, REASONS, &|c| shown.contains(&c));
            for p in yours.iter_mut().chain(&mut others) {
                p.shares = index.traits.shared(&about, p.card, REASONS);
                p.like = like.remove(&p.card).into_iter().flatten().filter(|(c, _)| *c >= CLOSE).map(|(_, d)| d).collect();
            }
            [yours, others, staples]
        })
        .await
        .map_err(anyhow::Error::from)?
    };
    let [yours, others, staples] = found(&st.pool, owner, &index, &free, lists).await?;
    Ok((Fits { yours, others, staples, bracket: within.room.bracket, no_game_changers }, within))
}

#[derive(Deserialize)]
struct SimilarParams {
    deck: Option<String>,
    limit: Option<usize>,
}

/// `GET /api/cards/{oracle_id}/similar?deck=&limit=`.
async fn similar_to_card(State(st): State<AppState>, CurrentUser(user): CurrentUser, Path(oracle_id): Path<String>, Query(p): Query<SimilarParams>) -> AppResult<Json<Answer>> {
    Ok(Json(similar(&st, &user.id, &oracle_id, p.deck.as_deref(), p.limit.unwrap_or(SHOWN)).await?.0))
}

#[derive(Deserialize)]
struct FitParams {
    limit: Option<usize>,
    max_usd: Option<f64>,
}

/// `GET /api/decks/{id}/fits?limit=&max_usd=`: the caller's own deck only.
async fn fits_deck(State(st): State<AppState>, CurrentUser(user): CurrentUser, Path(id): Path<String>, Query(p): Query<FitParams>) -> AppResult<Json<Fits>> {
    if p.max_usd.is_some_and(|usd| !usd.is_finite() || usd <= 0.0) {
        return Err(AppError::bad("The most a card may cost has to be more than zero."));
    }
    Ok(Json(fits(&st, &user.id, &id, p.limit.unwrap_or(SHOWN), p.max_usd).await?.0))
}

pub mod cuts;
pub mod eval;
mod traits;

#[cfg(test)]
mod tests;
