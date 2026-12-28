//! List replacement values and separately identified sealed products. No seller/stock claims.
//!
//! A deck's singles have two market totals (Bryan, 8 Dec 2026: "I want to make sure that we say
//! a deck costs $2,000 but it might only cost like $100 if it was cheaper printings"):
//! - [`singles`], **at the cheapest printings**: each card at its cheapest eligible printing
//!   ([`query_cheapest`]), the same whoever owns the list. What the list costs to put together.
//! - [`at_printings`], **at its printings**: each copy at the printing the deck has for it, in
//!   that printing's finish ([`PrintingsValue::basis`] says whose printings those are); a copy
//!   with no printing of its own (a proxy, a card the list names no printing for) at its card's
//!   cheapest printing, counted apart.
//!
//! Both are TCGplayer market prices via Scryfall, dated, with unpriced copies counted (a missing
//! price stays missing, never $0). Neither is a store quote or a buylist offer (AGENTS.md, deck
//! valuation).
use crate::cards::search::REAL_CARD_SQL;
use crate::decks::{Board, PrintRef};
use crate::error::AppResult;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sqlx::SqlitePool;
use std::collections::{BTreeSet, HashMap};

/// The source both singles totals name.
pub const MARKET_SOURCE: &str = "TCGplayer market via Scryfall";

#[derive(Debug, Clone, Default, Serialize, PartialEq)]
pub struct SinglesValue {
    pub usd: Option<f64>,
    pub priced_copies: i64,
    pub unpriced_copies: i64,
    pub oldest_date: Option<String>,
    pub newest_date: Option<String>,
    pub source: &'static str,
}

#[derive(Debug, Clone, Serialize, sqlx::FromRow)]
pub struct SealedPrice {
    pub product_id: i64,
    pub product_name: String,
    pub usd: Option<f64>,
    pub price_date: String,
    pub source: String,
    pub url: String,
}

#[derive(Deserialize)]
struct Line {
    oracle_id: Option<String>,
    qty: i64,
    board: String,
}

pub type Prices = HashMap<String, (f64, String)>;

// Match the planner's paper-printing eligibility and freshness rule. The date belongs to the
// selected price, never MAX(date) from an unrelated (possibly unpriced) printing.
pub async fn prices(pool: &SqlitePool) -> AppResult<Prices> {
    query_prices(pool, None).await
}

/// The same prices for just these cards, for one deck's page without pricing the whole catalog.
pub async fn prices_for(pool: &SqlitePool, oracle_ids: &[&str]) -> AppResult<Prices> {
    Ok(as_prices(&cheapest_for(pool, oracle_ids).await?))
}

/// The printing behind a card's price: the cheapest eligible one (see [`query_cheapest`]).
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Cheapest {
    pub usd: f64,
    pub date: String,
    pub scryfall_id: String,
    pub set_code: String,
    pub set_name: String,
    pub collector_number: String,
}

/// Each card's cheapest eligible printing with its price, for a deck page that names it.
pub async fn cheapest_for(pool: &SqlitePool, oracle_ids: &[&str]) -> AppResult<HashMap<String, Cheapest>> {
    query_cheapest(pool, Some(serde_json::to_string(oracle_ids).map_err(anyhow::Error::from)?)).await
}

pub fn as_prices(cheapest: &HashMap<String, Cheapest>) -> Prices {
    cheapest.iter().map(|(id, c)| (id.clone(), (c.usd, c.date.clone()))).collect()
}

async fn query_prices(pool: &SqlitePool, only: Option<String>) -> AppResult<Prices> {
    Ok(as_prices(&query_cheapest(pool, only).await?))
}

async fn query_cheapest(pool: &SqlitePool, only: Option<String>) -> AppResult<HashMap<String, Cheapest>> {
    let filter = if only.is_some() { "AND p.oracle_id IN (SELECT value FROM json_each(?))" } else { "" };
    let sql = format!(
        "WITH cur AS MATERIALIZED (
           SELECT p.oracle_id, ps.usd, ps.date, p.scryfall_id, p.set_code, p.set_name, p.collector_number FROM printings p
           JOIN price_latest ps ON ps.scryfall_id = p.scryfall_id
           WHERE {REAL_CARD_SQL} {filter}
         ), fresh AS (SELECT oracle_id, MAX(date) AS newest FROM cur GROUP BY oracle_id),
         ranked AS (
           SELECT cur.*, ROW_NUMBER() OVER (PARTITION BY cur.oracle_id ORDER BY usd, date DESC, scryfall_id) AS rn
           FROM cur JOIN fresh USING (oracle_id)
           WHERE usd IS NOT NULL AND usd >= 0 AND date >= date(fresh.newest, '-3 days')
         ) SELECT oracle_id, usd, date, scryfall_id, set_code, set_name, collector_number FROM ranked WHERE rn = 1"
    );
    let mut q = sqlx::query_as::<_, (String, f64, String, String, String, String, String)>(sqlx::AssertSqlSafe(sql));
    if let Some(ids) = only {
        q = q.bind(ids);
    }
    let rows = q.fetch_all(pool).await?;
    Ok(rows
        .into_iter()
        .map(|(id, usd, date, scryfall_id, set_code, set_name, collector_number)| {
            (id, Cheapest { usd, date, scryfall_id, set_code, set_name, collector_number })
        })
        .collect())
}

/// The list at the cheapest printings: each commander and main-deck copy at its card's cheapest
/// eligible printing (`prices`, from [`prices_for`]).
pub fn singles(cards: &Value, prices: &Prices) -> SinglesValue {
    let mut total = Total::default();
    if let Ok(lines) = serde_json::from_value::<Vec<Line>>(cards.clone()) {
        for c in lines.into_iter().filter(|c| c.board != "side" && c.qty > 0) {
            match c.oracle_id.as_ref().and_then(|id| prices.get(id)) {
                Some((usd, date)) => total.add(c.qty, *usd, date),
                None => total.value.unpriced_copies += c.qty,
            }
        }
    }
    total.finish()
}

/// Same as [`singles`], directly over parsed [`crate::decks::DeckCard`] slices without a
/// `serde_json::Value` round-trip.
pub fn singles_cards(cards: &[crate::decks::DeckCard], prices: &Prices) -> SinglesValue {
    let mut total = Total::default();
    for c in cards.iter().filter(|c| c.board != Board::Side && c.qty > 0) {
        match prices.get(&c.oracle_id) {
            Some((usd, date)) => total.add(c.qty, *usd, date),
            None => total.value.unpriced_copies += c.qty,
        }
    }
    total.finish()
}

/// A running singles total: the sum, the copies with and without a price and the dates.
#[derive(Default)]
struct Total {
    value: SinglesValue,
    sum: f64,
}

impl Total {
    fn add(&mut self, qty: i64, usd: f64, date: &str) {
        let v = &mut self.value;
        v.priced_copies += qty;
        self.sum += usd * qty as f64;
        if v.oldest_date.as_deref().is_none_or(|d| date < d) {
            v.oldest_date = Some(date.to_string());
        }
        if v.newest_date.as_deref().is_none_or(|d| date > d) {
            v.newest_date = Some(date.to_string());
        }
    }

    fn finish(mut self) -> SinglesValue {
        self.value.source = MARKET_SOURCE;
        if self.value.priced_copies > 0 {
            self.value.usd = Some((self.sum * 100.0).round() / 100.0);
        }
        self.value
    }
}

/// A deck at its own printings: each commander and main-deck copy at the market price of the
/// printing the deck has for it, in that printing's finish. Shown beside [`SinglesValue`] (the
/// cheapest printings), never in place of it.
#[derive(Debug, Clone, Default, Serialize, PartialEq)]
pub struct PrintingsValue {
    #[serde(flatten)]
    pub value: SinglesValue,
    /// Whose printings these are:
    /// - "deck": the owner's own deck. Their real copies of each card, one by one (the deck's box
    ///   first; each copy counted once across the deck), then the printing the imported list
    ///   named for the rest (`decks::line_pieces`).
    /// - "shared": a shared deck's page: the printing the list names, else the owner's real copies
    ///   when their collection is shared, as the page shows them.
    /// - "box": a precon, the printing in the box: the card's printing in the precon's own set
    ///   (the English one with the lowest collector number, in its usual finish).
    ///
    /// Copies none of that covers (a proxy, a card the list names no printing for, a precon card
    /// its set doesn't print) count at their card's cheapest printing (`cheapest_copies`).
    pub basis: &'static str,
    /// Copies priced at the printing of a real copy the owner has.
    pub own_copies: i64,
    /// Copies priced at the printing the list names: an imported list's, or a precon's own set.
    pub listed_copies: i64,
    /// Copies with no printing of their own, priced at their card's cheapest printing.
    pub cheapest_copies: i64,
}

/// Some copies of a deck line at one printing ([`at_printings`]).
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Piece {
    pub qty: i64,
    #[serde(flatten)]
    pub print: PrintRef,
}

/// One printing's market prices by finish, from Scryfall's newest file, with that file's date.
#[derive(Debug, Clone, PartialEq)]
pub struct PrintingPrice {
    pub usd: Option<f64>,
    pub usd_foil: Option<f64>,
    pub usd_etched: Option<f64>,
    pub date: String,
}

impl PrintingPrice {
    /// The price for a copy in this finish. No price in that finish is unknown: another finish's
    /// price never stands in for it.
    pub fn for_finish(&self, finish: &str) -> Option<f64> {
        match finish {
            "foil" => self.usd_foil,
            "etched" => self.usd_etched,
            _ => self.usd,
        }
        .filter(|p| p.is_finite() && *p >= 0.0)
    }
}

/// Printing prices by (oracle id, set code in lower case, collector number).
pub type PrintingPrices = HashMap<(String, String, String), PrintingPrice>;

/// The market prices of these printings of these cards (oracle id, set code, collector number).
/// Where Scryfall has a set and number in several languages, the English printing's price (a
/// price reference for the printing; a copy's language and condition aren't priced), else another
/// language's that has one. A printing Yama has no price for is left out.
///
/// A slice, not an iterator: a borrowing closure held across the query fails axum's Send check.
pub async fn printing_prices(pool: &SqlitePool, printings: &[(&str, &PrintRef)]) -> AppResult<PrintingPrices> {
    let keys: BTreeSet<(String, String, String)> = printings.iter().map(|(oracle, p)| key(oracle, p)).collect();
    if keys.is_empty() {
        return Ok(HashMap::new());
    }
    let keys = serde_json::to_string(&keys.iter().map(|(o, s, n)| [o, s, n]).collect::<Vec<_>>()).map_err(anyhow::Error::from)?;
    let rows: Vec<(String, String, String, Option<f64>, Option<f64>, Option<f64>, String)> = sqlx::query_as(
        "SELECT p.oracle_id, p.set_code, p.collector_number, pl.usd, pl.usd_foil, pl.usd_etched, pl.date
         FROM json_each(?) j
         JOIN printings p ON p.set_code = json_extract(j.value, '$[1]') AND p.collector_number = json_extract(j.value, '$[2]')
           AND p.oracle_id = json_extract(j.value, '$[0]')
         JOIN price_latest pl ON pl.scryfall_id = p.scryfall_id
         ORDER BY (pl.usd IS NULL AND pl.usd_foil IS NULL AND pl.usd_etched IS NULL), p.lang <> 'en', p.scryfall_id",
    )
    .bind(keys)
    .fetch_all(pool)
    .await?;
    let mut out = HashMap::new();
    for (oracle, set, number, usd, usd_foil, usd_etched, date) in rows {
        out.entry((oracle, set.to_lowercase(), number)).or_insert(PrintingPrice { usd, usd_foil, usd_etched, date });
    }
    Ok(out)
}

/// Every printing these lines name, for [`printing_prices`].
pub fn wanted<'a>(lines: impl IntoIterator<Item = (&'a str, &'a [Piece])>) -> Vec<(&'a str, &'a PrintRef)> {
    lines.into_iter().flat_map(|(oracle, pieces)| pieces.iter().map(move |p| (oracle, &p.print))).collect()
}

fn key(oracle: &str, p: &PrintRef) -> (String, String, String) {
    (oracle.to_string(), p.set_code.to_lowercase(), p.collector_number.clone())
}

/// The price of one copy of a card at a printing, in its finish, with the price's date.
pub fn printing_price(prices: &PrintingPrices, oracle: &str, p: &PrintRef) -> Option<(f64, String)> {
    let found = prices.get(&key(oracle, p))?;
    Some((found.for_finish(&p.finish)?, found.date.clone()))
}

/// One line of a list for [`at_printings`]: its copies, board, card and the copies of it at
/// printings of their own (any more copies than those count at the card's cheapest printing).
pub type PricedLine<'a> = (i64, &'a Board, &'a str, &'a [Piece]);

/// The list at its printings: each commander and main-deck line's `pieces` at their printings'
/// prices ([`printing_prices`]), and its other copies at the card's cheapest printing (`cheapest`,
/// from [`prices_for`]). A copy whose printing has no price in its finish, or with no printing and
/// no cheapest price, counts as unpriced.
pub fn at_printings<'a>(lines: impl IntoIterator<Item = PricedLine<'a>>, prices: &PrintingPrices, cheapest: &Prices, basis: &'static str) -> PrintingsValue {
    let mut total = Total::default();
    let (mut own, mut listed, mut rest) = (0, 0, 0);
    for (qty, board, oracle, pieces) in lines {
        if *board == Board::Side || qty <= 0 {
            continue;
        }
        let mut left = qty;
        for piece in pieces {
            let n = piece.qty.min(left);
            if n <= 0 {
                continue;
            }
            left -= n;
            if piece.print.from == "owned" {
                own += n;
            } else {
                listed += n;
            }
            match printing_price(prices, oracle, &piece.print) {
                Some((usd, date)) => total.add(n, usd, &date),
                None => total.value.unpriced_copies += n,
            }
        }
        if left > 0 {
            rest += left;
            match cheapest.get(oracle) {
                Some((usd, date)) => total.add(left, *usd, date),
                None => total.value.unpriced_copies += left,
            }
        }
    }
    PrintingsValue { value: total.finish(), basis, own_copies: own, listed_copies: listed, cheapest_copies: rest }
}

/// One deck line at its printings, for its row on the deck page and in the deck analysis.
#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct LinePrice {
    /// The line's copies with a price, together; `None` when none has one (unknown, never 0).
    pub usd: Option<f64>,
    pub unpriced: i64,
    /// The newest date among its prices.
    pub date: Option<String>,
    /// Copies at printings of their own, each printing with one copy's price in its finish.
    pub printings: Vec<PiecePrice>,
    /// Copies at the card's cheapest printing (no printing of their own).
    pub cheapest_copies: i64,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct PiecePrice {
    #[serde(flatten)]
    pub piece: Piece,
    pub usd_each: Option<f64>,
}

/// [`LinePrice`] for one commander or main-deck line; `None` for the sideboard.
pub fn line_price(qty: i64, board: &Board, oracle: &str, pieces: &[Piece], prices: &PrintingPrices, cheapest: &Prices) -> Option<LinePrice> {
    if *board == Board::Side || qty <= 0 {
        return None;
    }
    let v = at_printings([(qty, board, oracle, pieces)], prices, cheapest, "deck");
    let mut left = qty;
    let printings = pieces
        .iter()
        .filter_map(|p| {
            let n = p.qty.min(left);
            left -= n.max(0);
            (n > 0).then(|| PiecePrice { piece: Piece { qty: n, print: p.print.clone() }, usd_each: printing_price(prices, oracle, &p.print).map(|x| x.0) })
        })
        .collect();
    Some(LinePrice { usd: v.value.usd, unpriced: v.value.unpriced_copies, date: v.value.newest_date, printings, cheapest_copies: v.cheapest_copies })
}

/// Whose printings a [`PrintingsValue`] priced, in words: "your copies' printings for 60 copies,
/// the printings the list names for 10, the cheapest printing for 30 with no printing of their own".
pub fn printings_basis_text(v: &PrintingsValue) -> String {
    let copies = |n: i64| if n == 1 { "1 copy".to_string() } else { format!("{n} copies") };
    let parts: Vec<String> = [
        (v.own_copies, "your copies' printings".to_string(), ""),
        (v.listed_copies, if v.basis == "box" { "the printing in the precon's own set".to_string() } else { "the printings the list names".to_string() }, ""),
        (v.cheapest_copies, "the cheapest printing".to_string(), if v.basis == "box" { " its set doesn't print" } else { " with no printing of their own (proxies, cards the list names none for)" }),
    ]
    .into_iter()
    .filter(|(n, _, _)| *n > 0)
    .map(|(n, what, why)| format!("{what} for {}{why}", copies(n)))
    .collect();
    parts.join(", ")
}

/// Both totals in a sentence for an assistant, each with what it counts:
/// "$2,012.40 at its printings (...) and $104.10 at the cheapest printings (...). TCGplayer
/// market via Scryfall, 2026-12-06 to 2026-12-08; market references, not store quotes or
/// buylist offers." `at` is `None` where a list has no printings of its own (a pasted list).
pub fn totals_text(at: Option<&PrintingsValue>, cheapest: &SinglesValue) -> String {
    let amount = |v: &SinglesValue| v.usd.map_or_else(|| "no price".to_string(), |u| format!("${u:.2}"));
    let copies = |n: i64| if n == 1 { "1 copy".to_string() } else { format!("{n} copies") };
    let counted = |v: &SinglesValue| match (v.priced_copies, v.unpriced_copies) {
        (0, 0) => "no cards".to_string(),
        (_, 0) => "every copy priced".to_string(),
        (0, n) => format!("no price for any of {}", copies(n)),
        (p, n) => format!("partial: {} priced, {n} without a price", copies(p)),
    };
    let mut out = String::new();
    let mut dates: Vec<&str> = vec![];
    if let Some(at) = at {
        let basis = printings_basis_text(at);
        out.push_str(&format!("{} at its printings ({}{})", amount(&at.value), counted(&at.value), if basis.is_empty() { String::new() } else { format!("; {basis}") }));
        dates.extend(at.value.oldest_date.as_deref());
        dates.extend(at.value.newest_date.as_deref());
        out.push_str(" and ");
    }
    out.push_str(&format!("{} at the cheapest printings ({})", amount(cheapest), counted(cheapest)));
    dates.extend(cheapest.oldest_date.as_deref());
    dates.extend(cheapest.newest_date.as_deref());
    dates.sort_unstable();
    let when = match (dates.first(), dates.last()) {
        (Some(a), Some(b)) if a != b => format!(", {a} to {b}"),
        (Some(a), _) => format!(", {a}"),
        _ => String::new(),
    };
    out.push_str(&format!(". {MARKET_SOURCE}{when}; market references, not store quotes or buylist offers."));
    out
}

/// A precon list's cards, for [`box_printings`].
pub struct BoxList<'a> {
    pub set_code: &'a str,
    pub cards: &'a [crate::lab::PreconCard],
}

/// Each precon card's printing in the box, by (precon set code in lower case, oracle id): the
/// card's printing in the precon's own set (Yama's stock lists keep no printings; a Commander
/// precon's cards are printed in its set): the English one with the lowest collector number, in
/// its usual finish (nonfoil when it has one). A card the set doesn't print in English (basics
/// from the main set, say) has none here and counts at its cheapest printing.
pub async fn box_printings(pool: &SqlitePool, lists: &[BoxList<'_>]) -> AppResult<HashMap<(String, String), PrintRef>> {
    let wanted: BTreeSet<(String, String)> = lists
        .iter()
        .flat_map(|l| l.cards.iter().filter_map(|c| c.oracle_id.clone()).map(|o| (l.set_code.to_lowercase(), o)))
        .collect();
    let mut out: HashMap<(String, String), PrintRef> = HashMap::new();
    if wanted.is_empty() {
        return Ok(out);
    }
    let sets: BTreeSet<&str> = wanted.iter().map(|(s, _)| s.as_str()).collect();
    let rows: Vec<(String, String, String, String)> = sqlx::query_as(
        "SELECT p.set_code, p.oracle_id, p.collector_number, p.finishes FROM printings p
         WHERE p.set_code IN (SELECT value FROM json_each(?)) AND p.lang = 'en'",
    )
    .bind(serde_json::to_string(&sets).map_err(anyhow::Error::from)?)
    .fetch_all(pool)
    .await?;
    // The lowest collector number by its digits first ("9" before "10"), then as written.
    let order = |n: &str| {
        let digits: String = n.chars().take_while(char::is_ascii_digit).collect();
        (digits.parse::<u64>().unwrap_or(u64::MAX), n.len(), n.to_string())
    };
    let mut best: HashMap<(String, String), (String, String)> = HashMap::new();
    for (set, oracle, number, finishes) in rows {
        let key = (set.to_lowercase(), oracle);
        if !wanted.contains(&key) {
            continue;
        }
        match best.get(&key) {
            Some((n, _)) if order(n) <= order(&number) => {}
            _ => {
                best.insert(key, (number, finishes));
            }
        }
    }
    for ((set, oracle), (number, finishes)) in best {
        let finish = crate::decks::plain_finish_of(&finishes).to_string();
        out.insert((set.clone(), oracle), PrintRef { set_code: set, collector_number: number, finish, from: "box" });
    }
    Ok(out)
}

/// The precon lists at the box's printings ([`box_printings`]), by the index in `lists`; a card
/// with no printing in the set at its cheapest printing (`cheapest`, from [`prices_for`]).
pub async fn box_values(pool: &SqlitePool, lists: &[BoxList<'_>], cheapest: &Prices) -> AppResult<Vec<PrintingsValue>> {
    let prints = box_printings(pool, lists).await?;
    let pieces: Vec<Vec<Vec<Piece>>> = lists
        .iter()
        .map(|l| {
            let set = l.set_code.to_lowercase();
            l.cards
                .iter()
                .map(|c| {
                    c.oracle_id
                        .as_ref()
                        .and_then(|o| prints.get(&(set.clone(), o.clone())))
                        .map(|p| vec![Piece { qty: i64::from(c.qty), print: p.clone() }])
                        .unwrap_or_default()
                })
                .collect()
        })
        .collect();
    let want = wanted(lists.iter().zip(&pieces).flat_map(|(l, ps)| l.cards.iter().zip(ps).map(|(c, p)| (c.oracle_id.as_deref().unwrap_or_default(), p.as_slice()))));
    let prices = printing_prices(pool, &want).await?;
    Ok(lists
        .iter()
        .zip(&pieces)
        .map(|(l, ps)| at_printings(l.cards.iter().zip(ps).map(|(c, p)| (i64::from(c.qty), &c.board, c.oracle_id.as_deref().unwrap_or_default(), p.as_slice())), &prices, cheapest, "box"))
        .collect())
}

pub async fn sealed(pool: &SqlitePool) -> AppResult<HashMap<String, SealedPrice>> {
    let rows: Vec<(String, i64, String, Option<f64>, String, String, String)> = sqlx::query_as(
        "SELECT precon_id, product_id, product_name, usd, price_date, source, url FROM sealed_deck_prices"
    ).fetch_all(pool).await?;
    Ok(rows
        .into_iter()
        .map(
            |(id, product_id, product_name, usd, price_date, source, url)| {
                (
                    id,
                    SealedPrice {
                        product_id,
                        product_name,
                        usd,
                        price_date,
                        source,
                        url,
                    },
                )
            },
        )
        .collect())
}

// Require a single exact stock-deck reference. Bundles, cases and collector editions must
// never inherit the standard deck's price. Ambiguous products stay unpriced.
fn product_for<'a>(set: &'a Value, code: &str, name: &str) -> Option<&'a Value> {
    let products: Vec<_> = set["sealedProduct"]
        .as_array()?
        .iter()
        .filter(|p| {
            p["category"].as_str() == Some("deck")
                && !p["name"]
                    .as_str()
                    .unwrap_or("")
                    .to_lowercase()
                    .contains("collector")
                && !p["name"]
                    .as_str()
                    .unwrap_or("")
                    .to_lowercase()
                    .contains("minimal packaging")
                && p["contents"]["deck"].as_array().is_some_and(|decks| {
                    decks.len() == 1
                        && decks[0]["name"]
                            .as_str()
                            .is_some_and(|n| n.eq_ignore_ascii_case(name))
                        && decks[0]["set"]
                            .as_str()
                            .is_some_and(|s| s.eq_ignore_ascii_case(code))
                        && decks[0]["count"].as_i64().unwrap_or(1) == 1
                })
        })
        .collect();
    if products.len() == 1 {
        Some(products[0])
    } else {
        None
    }
}

async fn fetch(http: &reqwest::Client, url: &str) -> anyhow::Result<Value> {
    Ok(http
        .get(url)
        .timeout(std::time::Duration::from_secs(90))
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?)
}

pub async fn refresh(pool: &SqlitePool, http: &reqwest::Client) -> anyhow::Result<()> {
    refresh_from(
        pool,
        http,
        "https://tcgcsv.com",
        "https://mtgjson.com/api/v5/SetList.json",
    )
    .await
}

async fn refresh_from(
    pool: &SqlitePool,
    http: &reqwest::Client,
    tcgcsv: &str,
    set_list: &str,
) -> anyhow::Result<()> {
    // Enforce the provider's daily cache policy across process restarts and manual imports.
    let recent: bool = sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM deck_price_imports WHERE id = 'sealed' AND checked_at > datetime('now', '-24 hours'))")
        .fetch_one(pool).await?;
    if recent {
        return Ok(());
    }
    let decks: Vec<(String, String, String)> =
        sqlx::query_as("SELECT id, set_code, name FROM precons")
            .fetch_all(pool)
            .await?;
    if decks.is_empty() {
        return Ok(());
    }
    let stamp = http
        .get(format!("{tcgcsv}/last-updated.txt"))
        .timeout(std::time::Duration::from_secs(30))
        .send()
        .await?
        .error_for_status()?
        .text()
        .await?;
    let date = stamp
        .trim()
        .get(..10)
        .filter(|d| chrono::NaiveDate::parse_from_str(d, "%Y-%m-%d").is_ok())
        .ok_or_else(|| anyhow::anyhow!("invalid TCGCSV date"))?;
    let previous: Option<String> =
        sqlx::query_scalar("SELECT source_updated_at FROM deck_price_imports WHERE id = 'sealed'")
            .fetch_optional(pool)
            .await?;
    if previous.as_deref() == Some(stamp.trim()) {
        sqlx::query(
            "UPDATE deck_price_imports SET checked_at = datetime('now') WHERE id = 'sealed'",
        )
        .execute(pool)
        .await?;
        return Ok(());
    }
    let sets = fetch(http, set_list).await?;
    let sets = sets["data"]
        .as_array()
        .ok_or_else(|| anyhow::anyhow!("invalid MTGJSON SetList"))?;
    let mut groups: HashMap<i64, Value> = HashMap::new();
    let mut rows = Vec::new();
    for (id, code, name) in decks {
        let Some(set) = sets.iter().find(|s| {
            s["code"]
                .as_str()
                .is_some_and(|s| s.eq_ignore_ascii_case(&code))
        }) else {
            continue;
        };
        let Some(product) = product_for(set, &code, &name) else {
            continue;
        };
        let Some(product_id) = product["identifiers"]["tcgplayerProductId"]
            .as_str()
            .and_then(|s| s.parse::<i64>().ok())
        else {
            continue;
        };
        let Some(group) = set["tcgplayerGroupId"].as_i64() else {
            continue;
        };
        if !groups.contains_key(&group) {
            tokio::time::sleep(std::time::Duration::from_millis(100)).await;
            let data = fetch(http, &format!("{tcgcsv}/tcgplayer/1/{group}/prices")).await?;
            anyhow::ensure!(
                data["success"] == true && data["results"].is_array(),
                "invalid TCGCSV response for {group}"
            );
            groups.insert(group, data);
        }
        let matches: Vec<_> = groups[&group]["results"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|p| {
                p["productId"].as_i64() == Some(product_id)
                    && p["subTypeName"].as_str() == Some("Normal")
            })
            .collect();
        let usd = if matches.len() == 1 {
            matches[0]["marketPrice"]
                .as_f64()
                .filter(|p| p.is_finite() && *p >= 0.0)
        } else {
            None
        };
        rows.push((
            id,
            product_id,
            product["name"].as_str().unwrap_or(&name).to_owned(),
            usd,
        ));
    }
    let mut tx = pool.begin().await?;
    // A successful refresh clears mappings that disappeared or became ambiguous.
    sqlx::query("DELETE FROM sealed_deck_prices")
        .execute(&mut *tx)
        .await?;
    for (id, product, name, usd) in rows {
        sqlx::query("INSERT INTO sealed_deck_prices (precon_id, product_id, product_name, usd, price_date, source, url) VALUES (?, ?, ?, ?, ?, 'TCGplayer market via TCGCSV', ?)")
            .bind(id).bind(product).bind(name).bind(usd).bind(date).bind(format!("https://www.tcgplayer.com/product/{product}"))
            .execute(&mut *tx).await?;
    }
    sqlx::query("INSERT OR REPLACE INTO deck_price_imports (id, checked_at, source_updated_at) VALUES ('sealed', datetime('now'), ?)").bind(stamp.trim()).execute(&mut *tx).await?;
    tx.commit().await?;
    Ok(())
}

pub fn spawn_scheduler(pool: SqlitePool, http: reqwest::Client) {
    tokio::spawn(async move {
        loop {
            let job = crate::perf::Job::start("sealed deck prices", std::time::Duration::from_secs(300));
            let result = refresh(&pool, &http).await;
            if let Err(e) = &result {
                tracing::warn!(error = %e, "sealed deck price import failed");
            }
            job.finish(&result, "daily import");
            crate::derived::nudge();
            tokio::time::sleep(std::time::Duration::from_secs(24 * 3600)).await;
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn list_value_counts_copies_and_missing_without_sideboards() {
        let prices = HashMap::from([
            ("ring".into(), (1.25, "2026-10-26".into())),
            ("basic".into(), (0.10, "2026-10-25".into())),
        ]);
        let v = singles(
            &json!([
                {"oracle_id":"ring", "qty":1, "board":"commander"},
                {"oracle_id":"basic", "qty":30, "board":"main"},
                {"oracle_id":null, "qty":2, "board":"main"},
                {"oracle_id":"ring", "qty":4, "board":"side"}
            ]),
            &prices,
        );
        assert_eq!(v.usd, Some(4.25));
        assert_eq!((v.priced_copies, v.unpriced_copies), (31, 2));
        assert_eq!(v.oldest_date.as_deref(), Some("2026-10-25"));
        assert_eq!(v.newest_date.as_deref(), Some("2026-10-26"));
        let unknown = singles(
            &json!([{"oracle_id":null,"qty":100,"board":"main"}]),
            &prices,
        );
        assert_eq!(unknown.usd, None);
        assert_eq!(unknown.unpriced_copies, 100);
        assert_eq!(singles(&json!([]), &prices).usd, None);
    }

    #[test]
    fn sealed_mapping_rejects_bundles_collectors_wrong_sets_and_ambiguity() {
        let product = json!({"name":"Commander Deck Riders of Rohan", "category":"deck", "contents":{"deck":[{"name":"Riders of Rohan","set":"ltc"}]}});
        assert!(
            product_for(
                &json!({"sealedProduct":[product.clone()]}),
                "LTC",
                "Riders of Rohan"
            )
            .is_some()
        );
        let mut bundle = product.clone();
        bundle["category"] = json!("bundle");
        let mut collector = product.clone();
        collector["name"] = json!("Riders of Rohan Collector Edition");
        assert!(
            product_for(
                &json!({"sealedProduct":[bundle, collector]}),
                "LTC",
                "Riders of Rohan"
            )
            .is_none()
        );
        assert!(
            product_for(
                &json!({"sealedProduct":[product.clone()]}),
                "CMD",
                "Riders of Rohan"
            )
            .is_none()
        );
        assert!(
            product_for(
                &json!({"sealedProduct":[product.clone(), product]}),
                "LTC",
                "Riders of Rohan"
            )
            .is_none()
        );
    }

    #[tokio::test]
    async fn saved_deck_prices_are_consistent_and_private() {
        use crate::decks::{Board, DeckCard};
        use axum::http::{Method, StatusCode};
        let (app, pool) = crate::testutil::app().await;
        let (owner, token) = crate::testutil::user(&pool, "owner@example.com").await;
        let (_, other) = crate::testutil::user(&pool, "other@example.com").await;
        let id = crate::decks::create_deck_with_cards(
            &pool,
            &owner,
            "My deck",
            None,
            vec![
                DeckCard {
                    oracle_id: "a".into(),
                    name: "Commander".into(),
                    qty: 1,
                    board: Board::Commander,
                },
                DeckCard {
                    oracle_id: "unknown".into(),
                    name: "Unknown".into(),
                    qty: 99,
                    board: Board::Main,
                },
                DeckCard {
                    oracle_id: "a".into(),
                    name: "Commander".into(),
                    qty: 4,
                    board: Board::Side,
                },
            ],
        )
        .await
        .unwrap();
        sqlx::query("INSERT INTO printings (scryfall_id, oracle_id, name, set_code, set_name, collector_number, lang, updated_at) VALUES ('p', 'a', 'Commander', 'cmd', 'Commander', '1', 'en', '2026-10-27')").execute(&pool).await.unwrap();
        sqlx::query(
            "INSERT INTO price_latest (scryfall_id, date, usd) VALUES ('p', '2026-10-26', 2.5)",
        )
        .execute(&pool)
        .await
        .unwrap();
        let (status, list) =
            crate::testutil::send(&app, Method::GET, "/api/decks", Some(&token), None).await;
        assert_eq!(status, StatusCode::OK);
        let (status, detail) = crate::testutil::send(
            &app,
            Method::GET,
            &format!("/api/decks/{id}"),
            Some(&token),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(list[0]["singles_value"], detail["singles_value"]);
        assert_eq!(detail["singles_value"]["usd"], 2.5);
        assert_eq!(detail["singles_value"]["unpriced_copies"], 99);
        let (status, _) = crate::testutil::send(
            &app,
            Method::GET,
            &format!("/api/decks/{id}"),
            Some(&other),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::NOT_FOUND);
        let (_, list) =
            crate::testutil::send(&app, Method::GET, "/api/decks", Some(&other), None).await;
        assert_eq!(list, json!([]));
    }

    #[test]
    fn at_printings_prices_each_copy_at_its_own_printing_and_finish() {
        let piece = |qty: i64, set: &str, n: &str, finish: &str, from: &'static str| Piece { qty, print: PrintRef { set_code: set.into(), collector_number: n.into(), finish: finish.into(), from } };
        let prices: PrintingPrices = HashMap::from([
            (("a".into(), "ltc".into(), "1".into()), PrintingPrice { usd: Some(1.0), usd_foil: Some(40.0), usd_etched: None, date: "2026-12-07".into() }),
            (("b".into(), "cmd".into(), "2".into()), PrintingPrice { usd: Some(0.5), usd_foil: None, usd_etched: None, date: "2026-12-08".into() }),
        ]);
        let cheapest: Prices = HashMap::from([("a".into(), (0.25, "2026-12-08".into())), ("b".into(), (0.1, "2026-12-08".into()))]);
        // A set code in capitals finds its printing. A finish with no price is unknown, never
        // another finish's price. Copies past the pieces count at the cheapest printing. The
        // sideboard isn't priced, and a card with no price anywhere is unknown.
        let foil = [piece(1, "LTC", "1", "foil", "owned")];
        let etched = [piece(2, "ltc", "1", "etched", "chosen")];
        let thirty = [piece(10, "cmd", "2", "nonfoil", "owned")];
        let v = at_printings(
            [
                (1, &Board::Commander, "a", &foil[..]),
                (2, &Board::Main, "a", &etched[..]),
                (30, &Board::Main, "b", &thirty[..]),
                (4, &Board::Side, "b", &thirty[..]),
                (1, &Board::Main, "c", &[][..]),
                // Another card's printing number is never this card's price.
                (1, &Board::Main, "c", &thirty[..]),
            ],
            &prices,
            &cheapest,
            "deck",
        );
        assert_eq!(v.value.usd, Some(47.0), "40 for the foil, 10 at 0.50 and 20 at the cheapest 0.10");
        assert_eq!((v.value.priced_copies, v.value.unpriced_copies), (31, 4));
        assert_eq!((v.own_copies, v.listed_copies, v.cheapest_copies), (12, 2, 21));
        assert_eq!((v.value.oldest_date.as_deref(), v.value.newest_date.as_deref()), (Some("2026-12-07"), Some("2026-12-08")));
        assert_eq!((v.basis, v.value.source), ("deck", MARKET_SOURCE));
        let none = at_printings([(100, &Board::Main, "z", &[][..])], &prices, &cheapest, "deck");
        assert_eq!((none.value.usd, none.value.unpriced_copies, none.cheapest_copies), (None, 100, 100));
        assert_eq!(totals_text(Some(&PrintingsValue { basis: "deck", ..Default::default() }), &SinglesValue::default()), "no price at its printings (no cards) and no price at the cheapest printings (no cards). TCGplayer market via Scryfall; market references, not store quotes or buylist offers.");
        let text = totals_text(Some(&v), &SinglesValue { usd: Some(3.0), priced_copies: 34, unpriced_copies: 0, oldest_date: Some("2026-12-08".into()), newest_date: Some("2026-12-08".into()), source: MARKET_SOURCE });
        assert!(text.starts_with("$47.00 at its printings (partial: 31 copies priced, 4 without a price; your copies' printings for 12 copies, the printings the list names for 2 copies, the cheapest printing for 21 copies with no printing of their own"), "{text}");
        assert!(text.contains("and $3.00 at the cheapest printings (every copy priced). TCGplayer market via Scryfall, 2026-12-07 to 2026-12-08; market references, not store quotes or buylist offers."), "{text}");
        // One line, as its row shows it.
        let line = line_price(30, &Board::Main, "b", &thirty, &prices, &cheapest).unwrap();
        assert_eq!((line.usd, line.unpriced, line.cheapest_copies, line.printings.len(), line.printings[0].usd_each), (Some(7.0), 0, 20, 1, Some(0.5)));
        assert_eq!(line_price(1, &Board::Side, "b", &thirty, &prices, &cheapest), None);
    }

    /// A card, its printings and their prices, for the tests below: (scryfall id, oracle id, set,
    /// number, language, finishes, nonfoil price, foil price).
    async fn seed_printings(pool: &SqlitePool, rows: &[(&str, &str, &str, &str, &str, &str, Option<f64>, Option<f64>)]) {
        for (id, oracle, set, number, lang, finishes, usd, foil) in rows {
            sqlx::query("INSERT OR IGNORE INTO cards (oracle_id, name, layout, color_identity, colors, cmc, updated_at) VALUES (?, ?, 'normal', '', '', 0, '2026-12-01')")
                .bind(oracle)
                .bind(oracle)
                .execute(pool)
                .await
                .unwrap();
            sqlx::query("INSERT INTO printings (scryfall_id, oracle_id, name, set_code, set_name, collector_number, lang, finishes, digital, set_type, released_at, updated_at) VALUES (?, ?, ?, ?, 'Set', ?, ?, ?, 0, 'commander', '2026-01-01', '2026-12-01')")
                .bind(id)
                .bind(oracle)
                .bind(oracle)
                .bind(set)
                .bind(number)
                .bind(lang)
                .bind(finishes)
                .execute(pool)
                .await
                .unwrap();
            if usd.is_some() || foil.is_some() {
                sqlx::query("INSERT INTO price_latest (scryfall_id, date, usd, usd_foil) VALUES (?, '2026-12-08', ?, ?)").bind(id).bind(usd).bind(foil).execute(pool).await.unwrap();
            }
        }
    }

    #[tokio::test]
    async fn a_precon_is_priced_at_its_own_set_and_at_the_cheapest_printings() {
        let pool = crate::db::test_pool().await;
        seed_printings(
            &pool,
            &[
                ("sol-ltc", "sol", "ltc", "10", "en", r#"["nonfoil","foil"]"#, Some(1.5), Some(3.0)),
                // The collector-booster variant numbers higher; a Japanese printing shares the number.
                ("sol-ltc-ext", "sol", "ltc", "350", "en", r#"["nonfoil","foil"]"#, Some(9.0), Some(20.0)),
                ("sol-ltc-ja", "sol", "ltc", "10", "ja", r#"["nonfoil"]"#, Some(50.0), None),
                ("sol-cmd", "sol", "cmd", "1", "en", r#"["nonfoil"]"#, Some(0.8), None),
                // A face commander printed foil only in the box.
                ("cmdr-ltc", "cmdr", "ltc", "2", "en", r#"["foil"]"#, None, Some(12.0)),
                ("cmdr-c99", "cmdr", "c99", "5", "en", r#"["nonfoil"]"#, Some(4.0), None),
                // A basic the set doesn't print: its cheapest printing.
                ("island-ltr", "island", "ltr", "262", "en", r#"["nonfoil","foil"]"#, Some(0.25), Some(1.0)),
            ],
        )
        .await;
        let card = |id: Option<&str>, qty: u32, board: Board| crate::lab::PreconCard { name: id.unwrap_or("Unknown").into(), oracle_id: id.map(String::from), qty, board };
        let cards = vec![card(Some("cmdr"), 1, Board::Commander), card(Some("sol"), 1, Board::Main), card(Some("island"), 30, Board::Main), card(None, 1, Board::Main)];
        let market = prices(&pool).await.unwrap();
        let at_box = box_values(&pool, &[BoxList { set_code: "LTC", cards: &cards }], &market).await.unwrap().remove(0);
        assert_eq!(at_box.value.usd, Some(21.0), "12 for the foil commander, 1.50 for LTC 10 in English, 30 basics at their cheapest 0.25");
        assert_eq!((at_box.value.priced_copies, at_box.value.unpriced_copies), (32, 1));
        assert_eq!((at_box.basis, at_box.listed_copies, at_box.cheapest_copies, at_box.own_copies), ("box", 2, 31, 0));
        let cheapest = singles(&serde_json::to_value(&cards).unwrap(), &market);
        assert_eq!(cheapest.usd, Some(12.3), "4 + 0.80 + 30 at 0.25");
        // The English printing's price for a set and number, never a missing finish's neighbour.
        let print = |set: &str, n: &str| PrintRef { set_code: set.into(), collector_number: n.into(), finish: "nonfoil".into(), from: "box" };
        let (sol, cmdr, none) = (print("LTC", "10"), print("ltc", "2"), print("ltc", "999"));
        let p = printing_prices(&pool, &[("sol", &sol), ("cmdr", &cmdr), ("sol", &none), ("sol", &cmdr)]).await.unwrap();
        assert_eq!(printing_price(&p, "sol", &sol), Some((1.5, "2026-12-08".into())));
        assert_eq!(printing_price(&p, "cmdr", &cmdr), None, "no nonfoil price for a foil-only printing");
        assert_eq!(p.len(), 2, "no price for a printing Yama doesn't have, or another card's number");
    }

    #[tokio::test]
    async fn a_deck_is_priced_at_its_printings_beside_the_cheapest() {
        use crate::decks::{Board, DeckCard};
        use axum::http::{Method, StatusCode};
        let (app, pool) = crate::testutil::app().await;
        let (owner, token) = crate::testutil::user(&pool, "owner@example.com").await;
        let (_, other) = crate::testutil::user(&pool, "other@example.com").await;
        seed_printings(
            &pool,
            &[
                ("sol-cmd", "sol", "cmd", "1", "en", r#"["nonfoil"]"#, Some(0.8), None),
                ("sol-lea", "sol", "lea", "270", "en", r#"["nonfoil"]"#, Some(2000.0), None),
                ("bolt-m10", "bolt", "m10", "146", "en", r#"["nonfoil","foil"]"#, Some(1.0), Some(5.0)),
                ("bolt-2x2", "bolt", "2x2", "117", "en", r#"["nonfoil","foil"]"#, Some(0.5), Some(2.5)),
                ("cmdr-c99", "cmdr", "c99", "5", "en", r#"["nonfoil"]"#, Some(4.0), None),
                ("island-m21", "island", "m21", "264", "en", r#"["nonfoil","foil"]"#, Some(0.25), Some(0.5)),
                ("island-unf", "island", "unf", "235", "en", r#"["nonfoil","foil"]"#, Some(3.0), Some(12.0)),
            ],
        )
        .await;
        let line = |id: &str, qty: i64, board: Board| DeckCard { oracle_id: id.into(), name: id.into(), qty, board };
        let cards = vec![line("cmdr", 1, Board::Commander), line("sol", 1, Board::Main), line("bolt", 1, Board::Main), line("island", 30, Board::Main), line("sol", 1, Board::Side)];
        let id = crate::decks::create_deck_with_cards(&pool, &owner, "Pricey", None, cards.clone()).await.unwrap();
        // Their own Sol Ring is an Alpha one, and they have one foil full-art Island; a proxy of an
        // Alpha Island is no real copy; the list names a foil Bolt; the commander has neither.
        for (item, printing, finish, proxy) in [("alpha", "sol-lea", "nonfoil", 0), ("fancy", "island-unf", "foil", 0), ("fake", "sol-lea", "nonfoil", 1)] {
            sqlx::query("INSERT INTO collection_items (id, owner_id, scryfall_id, qty, condition, finish, lang, altered, signed, misprint, proxy, created_at, updated_at) VALUES (?, ?, ?, 1, 'NM', ?, 'en', 0, 0, 0, ?, 'now', 'now')")
                .bind(item)
                .bind(&owner)
                .bind(printing)
                .bind(finish)
                .bind(proxy)
                .execute(&pool)
                .await
                .unwrap();
        }
        crate::deck_import::save_prints(&pool, &id, &[crate::deck_import::DeckPrint { oracle_id: "bolt".into(), set_code: "M10".into(), collector_number: Some("146".into()), finish: "foil".into(), proxy: false }])
            .await
            .unwrap();
        let (status, detail) = crate::testutil::send(&app, Method::GET, &format!("/api/decks/{id}"), Some(&token), None).await;
        assert_eq!(status, StatusCode::OK);
        let at = &detail["printings_value"];
        // One foil Island is one copy at its price; the other 29 have no printing of their own.
        assert_eq!(at["usd"], 2028.25, "2000 for the Alpha Sol Ring, 5 for the foil Bolt, 4 for the commander, 12 for the foil Island and 29 Islands at 0.25");
        assert_eq!(
            (at["basis"].as_str(), at["own_copies"].as_i64(), at["listed_copies"].as_i64(), at["cheapest_copies"].as_i64(), at["unpriced_copies"].as_i64()),
            (Some("deck"), Some(2), Some(1), Some(30), Some(0))
        );
        assert_eq!(detail["singles_value"]["usd"], 12.8, "0.80 + 0.50 + 4 + 30 at 0.25 at the cheapest printings");
        let row = |oracle: &str, board: &str| detail["cards"].as_array().unwrap().iter().find(|c| c["oracle_id"] == oracle && c["board"] == board).unwrap().clone();
        let bolt = row("bolt", "main");
        assert_eq!((bolt["at_printings"]["usd"].as_f64(), bolt["at_printings"]["date"].as_str()), (Some(5.0), Some("2026-12-08")));
        let island = row("island", "main");
        assert_eq!((island["at_printings"]["usd"].as_f64(), island["at_printings"]["cheapest_copies"].as_i64()), (Some(19.25), Some(29)));
        assert_eq!((island["at_printings"]["printings"][0]["set_code"].as_str(), island["at_printings"]["printings"][0]["usd_each"].as_f64()), (Some("unf"), Some(12.0)));
        assert!(row("sol", "side")["at_printings"].is_null(), "the sideboard isn't priced");
        // The deck list says the same, and nobody else sees either.
        let (_, list) = crate::testutil::send(&app, Method::GET, "/api/decks", Some(&token), None).await;
        assert_eq!(list[0]["printings_value"], detail["printings_value"]);
        assert_eq!(list[0]["singles_value"], detail["singles_value"]);
        let (status, _) = crate::testutil::send(&app, Method::GET, &format!("/api/decks/{id}"), Some(&other), None).await;
        assert_eq!(status, StatusCode::NOT_FOUND);
        // What the assistant's get_deck says: both, from the same prices.
        let (cheapest, at) = crate::decks::deck_values(&pool, &owner, &id, &cards).await.unwrap();
        assert_eq!((cheapest.usd, at.value.usd), (Some(12.8), Some(2028.25)));
        let text = totals_text(Some(&at), &cheapest);
        assert!(text.starts_with("$2028.25 at its printings (every copy priced; your copies' printings for 2 copies, the printings the list names for 1 copy, the cheapest printing for 30 copies"), "{text}");
        assert!(text.contains("and $12.80 at the cheapest printings (every copy priced)"), "{text}");
    }

    #[tokio::test]
    async fn market_uses_eligible_recent_printing_and_its_own_date() {
        let pool = crate::db::test_pool().await;
        sqlx::query("INSERT INTO cards (oracle_id, name, layout, color_identity, colors, cmc, updated_at) VALUES ('a','A','normal','','',0,'2026-10-27')").execute(&pool).await.unwrap();
        // The oversized promo's set is in no list of names: Scryfall files it as memorabilia.
        for (id, set, set_type, date, usd) in [
            ("gold", "wc99", "memorabilia", "2026-10-27", Some(0.01)),
            ("oversized", "phel", "memorabilia", "2026-10-27", Some(0.015)),
            ("stale", "cmd", "commander", "2026-09-01", Some(0.02)),
            ("valid", "cmd", "commander", "2026-10-25", Some(1.25)),
            ("newest", "cmd", "commander", "2026-10-27", Some(2.0)),
            ("missing", "cmd", "commander", "2026-10-27", None),
        ] {
            sqlx::query("INSERT INTO printings (scryfall_id, oracle_id, name, set_code, set_name, set_type, collector_number, lang, updated_at) VALUES (?, 'a', 'A', ?, 'Set', ?, '1', 'en', '2026-10-27')")
                .bind(id).bind(set).bind(set_type).execute(&pool).await.unwrap();
            sqlx::query("INSERT INTO price_latest (scryfall_id, date, usd) VALUES (?, ?, ?)")
                .bind(id)
                .bind(date)
                .bind(usd)
                .execute(&pool)
                .await
                .unwrap();
        }
        let market = prices(&pool).await.unwrap();
        assert_eq!(market.get("a"), Some(&(1.25, "2026-10-25".into())));
    }
}

#[cfg(test)]
mod import_tests {
    use super::*;
    use axum::{Json, Router, routing::get};
    use serde_json::json;
    use std::sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    };

    #[tokio::test]
    async fn sealed_import_is_cached_and_atomic_and_apis_expose_both_values() {
        let pool = crate::db::test_pool().await;
        sqlx::query("INSERT INTO precons (id, lab_id, name, set_code, commanders, cards, source, content_sha256, imported_at) VALUES ('rohan','precons/rohan','Riders of Rohan','LTC','[]', ?, 'fixture','hash','2026-10-27')")
            .bind(json!([{"name":"Unknown", "oracle_id":null,"qty":100,"board":"main"}]).to_string()).execute(&pool).await.unwrap();
        let calls = Arc::new(AtomicUsize::new(0));
        let n = calls.clone();
        let app = Router::new()
            .route("/last-updated.txt", get(|| async { "2026-10-26T20:05:56+0000" }))
            .route("/sets", get(|| async { Json(json!({"data":[{"code":"LTC","tcgplayerGroupId":23071,"sealedProduct":[
                {"name":"Commander Deck Riders of Rohan", "category":"deck", "contents":{"deck":[{"name":"Riders of Rohan","set":"ltc"}]}, "identifiers":{"tcgplayerProductId":"488296"}},
                {"name":"Commander Deck Riders of Rohan Minimal Packaging", "category":"deck", "contents":{"deck":[{"name":"Riders of Rohan","set":"ltc"}]}, "identifiers":{"tcgplayerProductId":"999"}}
            ]}]})) }))
            .route("/tcgplayer/1/23071/prices", get(move || { let n = n.clone(); async move {
                if n.fetch_add(1, Ordering::SeqCst) == 0 {
                    Json(json!({"success":true,"results":[{"productId":488296,"marketPrice":81.13,"subTypeName":"Normal"}]}))
                } else { Json(json!({"success":false,"results":[]})) }
            }}));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let server = tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });
        let http = crate::routes::http_client();
        refresh_from(&pool, &http, &base, &format!("{base}/sets"))
            .await
            .unwrap();
        let first = sealed(&pool).await.unwrap();
        assert_eq!(first["rohan"].usd, Some(81.13));
        assert_eq!(first["rohan"].product_id, 488296);
        assert_eq!(first["rohan"].price_date, "2026-10-26");
        refresh_from(&pool, &http, &base, &format!("{base}/sets"))
            .await
            .unwrap();
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        // An old local check but unchanged provider timestamp also avoids downloading groups.
        sqlx::query("UPDATE deck_price_imports SET checked_at = '2000-01-01'")
            .execute(&pool)
            .await
            .unwrap();
        refresh_from(&pool, &http, &base, &format!("{base}/sets"))
            .await
            .unwrap();
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        // Failure part-way through a new build preserves the previous dated snapshot.
        sqlx::query(
            "UPDATE deck_price_imports SET checked_at = '2000-01-01', source_updated_at = 'old'",
        )
        .execute(&pool)
        .await
        .unwrap();
        assert!(
            refresh_from(&pool, &http, &base, &format!("{base}/sets"))
                .await
                .is_err()
        );
        assert_eq!(sealed(&pool).await.unwrap()["rohan"].usd, Some(81.13));
        let list = crate::lab::precon_list(&pool).await.unwrap();
        let detail = crate::lab::precon_detail(&pool, "rohan").await.unwrap();
        for item in [&list.precons[0], &detail.precon] {
            assert_eq!(item.singles_value.usd, None);
            assert_eq!(item.singles_value.unpriced_copies, 100);
            assert_eq!(item.sealed_price.as_ref().unwrap().usd, Some(81.13));
        }
        server.abort();
    }
}
