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
//! - **Fitting a deck:** a card's rating, plus 40 points for each tenfold it is closer to the five
//!   cards of the deck it is most like. On Bryan's twenty planned decks it put half of what the
//!   plans added in the first hundred cards of the deck's colors (44% by the rating alone).
//! - **Yours first:** cards with a real copy no deck holds ([`free_copies`]) come apart from the
//!   rest, so an answer starts with what can go in today.
//!
//! The comparison is kept in memory ([`Cache`]): built from the card tables on first use and again
//! when the ratings are rebuilt. It holds public card data only; decks and copies are read for each
//! request, bound to their owner.

use crate::auth::CurrentUser;
use crate::cards::{CARD_COLUMNS, Card, SearchCard, with_price_and_ownership};
use crate::decks::{Board, DeckCard};
use crate::error::{AppError, AppResult};
use crate::rating::{self, alike::{Alike, EVEN, JOB}};
use crate::routes::AppState;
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
/// How many of a deck's cards a card is compared with (its closest), the closeness that counts as
/// none, and what a tenfold of it is worth in rating points.
const DECK_NEAR: usize = 5;
const FIT_FLOOR: f64 = 0.03;
const FIT_POINTS: f64 = 40.0;

/// How many cards each half of an answer holds, unless asked, and at most.
pub const SHOWN: usize = 12;
pub const MOST: usize = 40;

pub fn router() -> Router<AppState> {
    Router::new().route("/api/cards/{oracle_id}/similar", get(similar_to_card)).route("/api/decks/{id}/fits", get(fits_deck))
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
}

/// Every card a Commander deck may hold (and those not out yet), ready to be compared.
pub struct Index {
    built_from: String,
    cards: Vec<Entry>,
    at: HashMap<String, usize>,
    alike: Alike,
}

/// A card near another.
#[derive(Debug, Clone, Copy, PartialEq)]
struct Like {
    card: usize,
    closeness: f64,
    same: bool,
}

/// A card that fits a deck: how well, in rating points, and the deck's cards it is most like.
#[derive(Debug, Clone, PartialEq)]
struct Fit {
    card: usize,
    points: f64,
    like: Vec<usize>,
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
        let printed: HashMap<String, (Option<String>, Option<String>, Option<String>, Option<String>)> =
            sqlx::query_as::<_, (String, Option<String>, Option<String>, Option<String>, Option<String>)>("SELECT oracle_id, mana_cost, power, toughness, loyalty FROM cards")
                .fetch_all(pool)
                .await?
                .into_iter()
                .map(|(id, cost, power, toughness, loyalty)| (id, (cost, power, toughness, loyalty)))
                .collect();
        // The text work takes a second or two: off the server's request threads.
        Ok(tokio::task::spawn_blocking(move || {
            let cards: Vec<Entry> = facts
                .iter()
                .map(|f| {
                    let (rating, points) = rated.get(&f.oracle_id).copied().unwrap_or_default();
                    // Its mana symbols as printed: the closeness reads every color of mana alike,
                    // and Azorius Signet isn't Boros Signet.
                    let words = rating::alike::plain_text(&f.name, &f.text);
                    let twin = (!words.trim().is_empty()).then(|| {
                        let mut h = DefaultHasher::new();
                        (words.split_whitespace().collect::<Vec<_>>(), f.identity, &f.type_line, printed.get(&f.oracle_id)).hash(&mut h);
                        h.finish()
                    });
                    Entry { oracle_id: f.oracle_id.clone(), identity: f.identity, land: f.is_land(), rating, points, twin }
                })
                .collect();
            let at = cards.iter().enumerate().map(|(i, c)| (c.oracle_id.clone(), i)).collect();
            Index { built_from, alike: Alike::for_swaps(&facts, &tags), cards, at }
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

    /// The cards that go best with a deck's, best first. Lands are neither read nor offered: what
    /// lands a deck wants is a matter of its colors, not of what its cards do.
    fn fits(&self, deck: &[usize], allowed: &dyn Fn(usize) -> bool) -> Vec<Fit> {
        let inside: HashSet<usize> = deck.iter().copied().collect();
        let allowed = |c: usize| !self.cards[c].land && !inside.contains(&c) && allowed(c);
        // Each card's closest cards of the deck, closest first.
        let mut near: HashMap<usize, Vec<(f64, usize)>> = HashMap::new();
        let mut read: Vec<usize> = inside.iter().copied().filter(|d| !self.cards[*d].land).collect();
        read.sort_unstable();
        for d in read {
            for (closeness, c) in self.alike.near(d, &EVEN, &allowed) {
                let best = near.entry(c).or_default();
                if best.len() < DECK_NEAR || closeness > best[best.len() - 1].0 {
                    let at = best.partition_point(|(b, _)| *b >= closeness);
                    best.insert(at, (closeness, d));
                    best.truncate(DECK_NEAR);
                }
            }
        }
        let mut out: Vec<Fit> = near
            .into_iter()
            .map(|(card, best)| {
                let closeness = best.iter().map(|(c, _)| c).sum::<f64>() / DECK_NEAR as f64;
                Fit {
                    card,
                    points: self.cards[card].points + FIT_POINTS * (closeness + FIT_FLOOR).log10(),
                    like: best.iter().filter(|(c, _)| *c >= CLOSE).take(2).map(|(_, d)| *d).collect(),
                }
            })
            .collect();
        out.sort_by(|a, b| b.points.total_cmp(&a.points).then(a.card.cmp(&b.card)));
        out
    }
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
}

/// Cards with a free copy, and the rest, each best first and no card in both.
#[derive(Serialize)]
pub struct Answer {
    pub yours: Vec<Found>,
    pub others: Vec<Found>,
}

/// What an answer says of a card beside the card itself.
struct Pick {
    card: usize,
    closeness: Option<f64>,
    same: bool,
    like: Vec<usize>,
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
            AND (i.container_id IS NULL OR i.container_id NOT IN (SELECT id FROM held))
          GROUP BY p.oracle_id",
    )
    .bind(owner)
    .fetch_all(pool)
    .await?;
    Ok(rows.into_iter().collect())
}

/// The first `limit` picks the owner has a free copy of, and the first `limit` others.
async fn answer(pool: &SqlitePool, owner: &str, index: &Index, picks: impl Iterator<Item = Pick>, limit: usize) -> AppResult<Answer> {
    let free = free_copies(pool, owner).await?;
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
    let ids: Vec<&str> = yours.iter().chain(&others).flat_map(|p| std::iter::once(p.card).chain(p.like.iter().copied())).map(|c| index.cards[c].oracle_id.as_str()).collect();
    let cards: Vec<Card> = sqlx::query_as(AssertSqlSafe(format!("SELECT {CARD_COLUMNS} FROM cards WHERE oracle_id IN (SELECT value FROM json_each(?))")))
        .bind(serde_json::to_string(&ids).map_err(anyhow::Error::from)?)
        .fetch_all(pool)
        .await?;
    let names: HashMap<String, String> = cards.iter().map(|c| (c.oracle_id.clone(), c.name.clone())).collect();
    let mut hits: HashMap<String, SearchCard> = with_price_and_ownership(pool, owner, cards).await?.into_iter().map(|h| (h.card.oracle_id.clone(), h)).collect();
    let mut found = |half: Vec<Pick>| -> Vec<Found> {
        half.into_iter()
            .filter_map(|p| {
                let id = &index.cards[p.card].oracle_id;
                Some(Found {
                    hit: hits.remove(id)?,
                    free: free.get(id).copied().unwrap_or(0),
                    closeness: p.closeness.map(|c| (c * 100.0).round() / 100.0),
                    same: p.same,
                    like: p.like.iter().filter_map(|d| names.get(&index.cards[*d].oracle_id).cloned()).collect(),
                })
            })
            .collect()
    };
    Ok(Answer { yours: found(yours), others: found(others) })
}

/// One of the owner's decks as both answers read it.
pub struct Deck {
    pub name: String,
    /// The colors its cards may be: its commanders', or with none those of its main deck.
    identity: u8,
    cards: Vec<DeckCard>,
}

/// The owner's own live deck, or "not found": nobody else's list is read.
async fn deck(pool: &SqlitePool, owner: &str, id: &str) -> AppResult<Deck> {
    let row: Option<(String, String)> = sqlx::query_as(
        "SELECT d.name, v.cards FROM decks d JOIN deck_versions v ON v.id = d.current_version_id AND v.deck_id = d.id
          WHERE d.id = ? AND d.owner_id = ? AND d.archived = 0",
    )
    .bind(id)
    .bind(owner)
    .fetch_optional(pool)
    .await?;
    let (name, cards) = row.ok_or(AppError::NotFound("deck"))?;
    let cards: Vec<DeckCard> = serde_json::from_str(&cards).map_err(anyhow::Error::from)?;
    let lead = if cards.iter().any(|c| c.board == Board::Commander) { Board::Commander } else { Board::Main };
    let of: Vec<&str> = cards.iter().filter(|c| c.board == lead).map(|c| c.oracle_id.as_str()).collect();
    // From the card data, not the index: that leaves out basic lands and banned cards, and a list
    // of Forests is green.
    let colors: Vec<String> = sqlx::query_scalar("SELECT color_identity FROM cards WHERE oracle_id IN (SELECT value FROM json_each(?))")
        .bind(serde_json::to_string(&of).map_err(anyhow::Error::from)?)
        .fetch_all(pool)
        .await?;
    Ok(Deck { name, identity: colors.iter().fold(0, |a, c| a | rating::identity_bits(c)), cards })
}

impl Deck {
    /// Its commanders and main deck, as places in the index.
    fn inside(&self, index: &Index) -> Vec<usize> {
        self.cards.iter().filter(|c| c.board != Board::Side).filter_map(|c| index.at.get(&c.oracle_id).copied()).collect()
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
    let of_deck: Option<(u8, HashSet<usize>)> = within.as_ref().map(|d| (d.identity, d.inside(&index).into_iter().collect()));
    let near = {
        let index = index.clone();
        tokio::task::spawn_blocking(move || {
            index.like(i, &|c| of_deck.as_ref().is_none_or(|(identity, inside)| index.cards[c].identity & !identity == 0 && !inside.contains(&c)))
        })
        .await
        .map_err(anyhow::Error::from)?
    };
    let picks = near.into_iter().map(|l| Pick { card: l.card, closeness: Some(l.closeness), same: l.same, like: vec![] });
    Ok((answer(&st.pool, owner, &index, picks, limit.clamp(1, MOST)).await?, within))
}

/// Cards not in one of the owner's decks that would go in it: its colors, best fit first.
pub async fn fits(st: &AppState, owner: &str, deck_id: &str, limit: usize) -> AppResult<(Answer, Deck)> {
    let within = deck(&st.pool, owner, deck_id).await?;
    let index = st.similar.get(&st.pool).await?;
    let (identity, inside) = (within.identity, within.inside(&index));
    let fits = {
        let index = index.clone();
        tokio::task::spawn_blocking(move || index.fits(&inside, &|c| index.cards[c].identity & !identity == 0)).await.map_err(anyhow::Error::from)?
    };
    let picks = fits.into_iter().map(|f| Pick { card: f.card, closeness: None, same: false, like: f.like });
    Ok((answer(&st.pool, owner, &index, picks, limit.clamp(1, MOST)).await?, within))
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
}

/// `GET /api/decks/{id}/fits?limit=`: the caller's own deck only.
async fn fits_deck(State(st): State<AppState>, CurrentUser(user): CurrentUser, Path(id): Path<String>, Query(p): Query<FitParams>) -> AppResult<Json<Answer>> {
    Ok(Json(fits(&st, &user.id, &id, p.limit.unwrap_or(SHOWN)).await?.0))
}

#[cfg(test)]
mod tests;
