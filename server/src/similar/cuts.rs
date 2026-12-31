//! What a deck has of each job beside what decks of its colors usually run, and its cards likeliest
//! to come out (docs/card-rating.md, "What could come out?").
//!
//! - **Jobs:** lands, and nonland cards by Scryfall's role tags: ramp, card draw, removal (not a
//!   board wipe as well), board wipes, protection. The usual counts are Playgroup.gg's ([`USUAL`]),
//!   which it reads from the same tags.
//! - **What could come out:** the card's rating, plus 20 points for each tenfold more it has of what
//!   the rest of the deck is about ([`super::traits`], read without the card), lowest first. Of the
//!   first ten in 25 precons, published upgrade guides cut six, against three or four by chance
//!   (`yama-server deck-fits-eval`). Having more of a job than usual was measured too and tells
//!   nothing more about what comes out, so it is said as a reason and doesn't move a card.
//! - Never offered: a commander, a land, a card of a combo the deck has, or one with no rating to
//!   go by.

use super::*;
use crate::rating::{Facts, alike::own_job};

/// What a tenfold more of what the deck is about is worth here, in rating points, and which of the
/// deck's cards counts as having all of it: the one a tenth of them beat.
const THEME_POINTS: f64 = 20.0;
const THEME_BEST: f64 = 0.9;
/// Less than this of that is little in common with the deck.
const LITTLE: f64 = 0.1;
/// How many cards are offered.
const OFFERED: usize = 10;
/// The usual counts are of whole decks: a list with fewer cards isn't held to them, and nothing has
/// to come out of it.
pub(super) const WHOLE: i64 = 95;

/// The jobs counted by tag, in the order of [`USUAL`] after lands.
pub const JOBS: [&str; 5] = ["ramp", "draw", "removal", "wipes", "protection"];

/// How many lands, ramp, card draw, removal, board wipes and protection decks usually run: the
/// count a quarter of them are under, the middle one, and the count a quarter are over. By color
/// identity as [`rating::identity_bits`] has it, from Playgroup.gg's deck template
/// (<https://playgroup.gg/commander/deck-template>, 355,898 decks, read 30 Dec 2026, CC BY 4.0).
const USUAL: [[(i64, i64, i64); 6]; 32] = [
    [(34, 36, 38), (21, 24, 28), (10, 13, 15), (9, 13, 16), (2, 3, 4), (3, 4, 6)], // C
    [(34, 36, 38), (7, 8, 11), (7, 10, 14), (6, 8, 10), (2, 3, 4), (6, 9, 13)], // W
    [(34, 36, 38), (7, 11, 13), (13, 17, 22), (4, 6, 8), (1, 2, 3), (1, 2, 4)], // U
    [(34, 36, 37), (7, 9, 12), (10, 13, 16), (5, 7, 9), (1, 2, 3), (3, 5, 8)], // WU
    [(34, 36, 38), (8, 12, 15), (7, 10, 13), (8, 10, 14), (2, 3, 4), (1, 3, 4)], // B
    [(35, 36, 37), (6, 9, 12), (7, 10, 12), (8, 10, 12), (2, 3, 4), (3, 5, 9)], // WB
    [(35, 36, 38), (7, 9, 12), (8, 11, 14), (6, 8, 10), (1, 3, 4), (1, 2, 3)], // UB
    [(35, 37, 38), (9, 11, 14), (10, 13, 16), (7, 8, 11), (2, 3, 4), (2, 4, 5)], // WUB
    [(34, 36, 38), (11, 16, 20), (3, 5, 7), (8, 12, 14), (2, 3, 5), (1, 2, 3)], // R
    [(35, 36, 37), (8, 12, 16), (5, 7, 10), (7, 9, 11), (1, 3, 4), (4, 7, 10)], // RW
    [(34, 36, 38), (9, 13, 16), (11, 13, 17), (7, 9, 12), (1, 2, 4), (1, 2, 3)], // UR
    [(36, 37, 38), (9, 10, 13), (10, 14, 17), (7, 8, 10), (2, 3, 4), (3, 5, 7)], // URW
    [(35, 36, 38), (9, 13, 18), (5, 7, 10), (10, 13, 16), (2, 3, 4), (1, 2, 3)], // BR
    [(35, 36, 37), (9, 11, 15), (6, 9, 11), (8, 10, 12), (2, 3, 4), (2, 4, 7)], // RWB
    [(35, 37, 38), (10, 12, 16), (9, 12, 14), (7, 9, 11), (2, 3, 4), (1, 2, 3)], // UBR
    [(36, 38, 39), (13, 15, 16), (11, 15, 15), (8, 8, 10), (2, 6, 6), (3, 5, 5)], // WUBR
    [(35, 37, 39), (14, 19, 24), (7, 11, 14), (5, 7, 9), (0, 0, 1), (4, 5, 7)], // G
    [(34, 36, 38), (11, 14, 17), (6, 10, 13), (6, 7, 10), (1, 2, 3), (5, 6, 9)], // GW
    [(35, 37, 38), (13, 17, 22), (10, 13, 16), (5, 7, 9), (1, 2, 3), (2, 3, 5)], // GU
    [(35, 37, 38), (12, 14, 16), (10, 12, 17), (5, 7, 9), (1, 2, 3), (4, 6, 8)], // GWU
    [(35, 36, 38), (12, 15, 18), (7, 9, 11), (7, 10, 13), (1, 2, 3), (1, 3, 5)], // BG
    [(35, 37, 38), (12, 14, 17), (7, 9, 12), (6, 8, 10), (2, 3, 4), (2, 4, 5)], // WBG
    [(35, 37, 38), (12, 15, 19), (8, 10, 12), (5, 7, 9), (1, 2, 3), (1, 3, 4)], // BGU
    [(34, 36, 38), (11, 14, 17), (8, 11, 14), (6, 8, 11), (2, 3, 4), (2, 4, 6)], // WUBG
    [(35, 37, 38), (14, 19, 25), (6, 8, 11), (7, 9, 12), (1, 2, 3), (2, 3, 6)], // RG
    [(35, 37, 38), (11, 15, 18), (7, 9, 10), (6, 8, 11), (1, 2, 4), (4, 6, 8)], // RGW
    [(35, 37, 38), (15, 17, 21), (9, 11, 15), (6, 9, 11), (1, 2, 3), (1, 3, 4)], // GUR
    [(36, 37, 38), (13, 15, 21), (11, 12, 17), (6, 8, 9), (1, 2, 5), (3, 4, 6)], // WURG
    [(36, 38, 39), (12, 18, 22), (7, 10, 12), (9, 12, 15), (2, 3, 5), (0, 1, 3)], // RGB
    [(35, 36, 37), (11, 14, 17), (6, 9, 12), (7, 9, 11), (1, 2, 3), (3, 5, 9)], // WBRG
    [(35, 36, 38), (14, 17, 21), (8, 11, 15), (5, 7, 9), (1, 2, 3), (1, 2, 4)], // UBRG
    [(35, 37, 38), (12, 16, 20), (8, 11, 14), (6, 9, 12), (1, 2, 4), (2, 4, 6)], // WUBRG
];
pub const USUAL_AS_OF: &str = "2026-12-30";

/// The jobs a card does, a bit for each of [`JOBS`], and whether it does one of them or another any
/// deck wants: finding a card, or answering a spell or a permanent.
pub(super) fn jobs_of(card: &Facts, tags: &[String]) -> (u8, bool) {
    if card.is_land() {
        return (0, false);
    }
    let tags: HashSet<&str> = own_job(tags).map(String::as_str).collect();
    // Scryfall doesn't tag every mana rock (Arcane Signet) as ramp. The front only: a land on the
    // back is a land drop.
    let mana = card.text.split("\n//\n").next().is_some_and(|t| t.contains("{T}: Add "));
    let sweeps = tags.contains("sweeper");
    let does = [tags.contains("ramp") || mana, tags.contains("draw"), tags.contains("spot-removal") && !sweeps, sweeps, tags.contains("protection")];
    let jobs = does.iter().enumerate().fold(0, |bits, (i, d)| bits | u8::from(*d) << i);
    (jobs, jobs != 0 || ["tutor", "counterspell", "removal"].iter().any(|t| tags.contains(t)))
}

/// How much of one job a deck has.
#[derive(Debug, Serialize)]
pub struct Job {
    /// "lands" or one of [`JOBS`].
    pub job: &'static str,
    pub count: i64,
    /// A quarter of decks in its colors run fewer than `low`, a quarter more than `high`.
    pub low: i64,
    pub typical: i64,
    pub high: i64,
    /// The cards that do it, by name. Lands aren't listed.
    pub cards: Vec<String>,
}

/// Why a card could come out.
#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum Why {
    /// It has little in common with the rest of the deck and does no job any deck wants.
    Apart,
    /// The deck has more of a job it does than decks of its colors usually run.
    Crowded { job: &'static str, count: i64, high: i64 },
    /// Neither: its rating, for how much of the deck it shares, is among the lowest.
    Weaker,
}

/// A card that could come out.
#[derive(Serialize)]
pub struct Cut {
    #[serde(flatten)]
    pub found: Found,
    pub why: Why,
    /// It has little in common with the rest of the deck, whatever the reason given. When it has
    /// more, `shares` says what.
    pub little: bool,
    /// How many of the deck's other cards compared are rated higher, of how many.
    pub rated_above: usize,
    pub of: usize,
}

/// `GET /api/decks/{id}/jobs`.
#[derive(Serialize)]
pub struct Answer {
    /// Cards in the commander and main boards. The usual counts are for whole decks, so with
    /// `whole` false nothing is said to be short, and nothing is offered to come out.
    pub cards: i64,
    pub whole: bool,
    pub jobs: Vec<Job>,
    pub usual_as_of: &'static str,
    /// The likeliest first.
    pub cuts: Vec<Cut>,
    /// Cards left out of `cuts` because a combo the deck has uses them.
    pub in_combos: usize,
    /// Whether the deck's combos could be looked for: by Yama's weekly copy of Commander
    /// Spellbook's, or the deck's own check. With neither, `cuts` may name a piece of one.
    pub combos_known: bool,
}

/// A card of the deck as the order has it.
pub(super) struct Ranked {
    pub card: usize,
    pub points: f64,
    /// How much of what the rest of the deck is about it has, 1 for the most.
    share: f64,
}

impl Index {
    /// The deck's nonland cards that aren't its commander, likeliest to come out first.
    pub(super) fn cuts(&self, deck: &[Held]) -> Vec<Ranked> {
        let nonland = self.nonland(deck);
        let mut scored: Vec<(usize, f64)> = Vec::new();
        for &(card, leads) in &nonland {
            // No rating, estimate or rank to go by: nobody knows yet.
            if leads || (self.cards[card].rating == 0.0 && self.cards[card].points == 0.0) {
                continue;
            }
            // Read without the card, or everything it does would be something the deck is about.
            let rest: Vec<(usize, bool)> = nonland.iter().copied().filter(|(c, _)| *c != card).collect();
            scored.push((card, self.traits.score(&self.traits.read(&rest), card)));
        }
        let best = best_of(scored.iter().map(|s| s.1).collect(), THEME_BEST);
        let mut out: Vec<Ranked> = scored
            .into_iter()
            .map(|(card, score)| {
                let share = if best > 0.0 { score / best } else { 0.0 };
                Ranked { card, points: self.cards[card].points + THEME_POINTS * (share + FIT_FLOOR).log10(), share }
            })
            .collect();
        out.sort_by(|a, b| a.points.total_cmp(&b.points).then(a.card.cmp(&b.card)));
        out
    }
}

/// Its lands, and how many of its other cards do each job: every copy of one counts, as the usual
/// counts have it, and it is named once.
fn jobs(index: &Index, played: &[&DeckCard], identity: u8, lands: i64) -> Vec<Job> {
    let usual = USUAL[usize::from(identity & 31)];
    let mut copies: HashMap<usize, i64> = HashMap::new();
    for c in played {
        if let Some(&at) = index.at.get(&c.oracle_id) {
            *copies.entry(at).or_default() += c.qty;
        }
    }
    let mut out = vec![("lands", lands, Vec::new())];
    out.extend(JOBS.iter().enumerate().map(|(i, job)| {
        // A land does none of them (`jobs_of`).
        let does = || copies.iter().filter(|(c, _)| index.cards[**c].jobs & (1 << i) != 0);
        let mut cards: Vec<String> = does().map(|(c, _)| index.cards[*c].name.clone()).collect();
        cards.sort();
        (*job, does().map(|(_, qty)| qty).sum(), cards)
    }));
    out.into_iter().zip(usual).map(|((job, count, cards), (low, typical, high))| Job { job, count, low, typical, high, cards }).collect()
}

/// One of the owner's decks: what it has of each job, and what could come out.
pub async fn read(st: &AppState, owner: &str, deck_id: &str) -> AppResult<Answer> {
    let within = deck(&st.pool, owner, deck_id).await?;
    let index = st.similar.get(&st.pool).await?;
    let played: Vec<&DeckCard> = within.cards.iter().filter(|c| c.board != Board::Side).collect();
    let cards: i64 = played.iter().map(|c| c.qty).sum();
    let whole = cards >= WHOLE;
    // From the card data: basic lands have no place in the index.
    let of: Vec<&str> = played.iter().map(|c| c.oracle_id.as_str()).collect();
    let lands: HashSet<String> = sqlx::query_as::<_, (String, String)>("SELECT oracle_id, COALESCE(type_line, '') FROM cards WHERE oracle_id IN (SELECT value FROM json_each(?))")
        .bind(serde_json::to_string(&of).map_err(anyhow::Error::from)?)
        .fetch_all(&st.pool)
        .await?
        .into_iter()
        .filter(|(_, line)| line.split("//").next().is_some_and(|front| front.contains("Land")))
        .map(|(id, _)| id)
        .collect();
    let lands: i64 = played.iter().filter(|c| lands.contains(&c.oracle_id)).map(|c| c.qty).sum();
    let inside = within.inside(&index);
    let jobs = jobs(&index, &played, within.identity, lands);
    let mut out = Answer { cards, whole, jobs, usual_as_of: USUAL_AS_OF, cuts: vec![], in_combos: 0, combos_known: false };
    if !whole {
        return Ok(out);
    }
    let front = |name: &str| name.split(" // ").next().unwrap_or(name).trim().to_lowercase();
    // The weekly copy knows a list nobody has checked yet. The check also has combos the copy
    // leaves out: those that need the commander, or a card of a kind.
    let copied = crate::combos::pieces(&st.pool, &of).await?;
    let checked = crate::deck_checks::results(&st.pool, std::slice::from_ref(&within.version)).await?.remove(&within.version);
    out.combos_known = checked.is_some() || crate::combos::imported(&st.pool).await?;
    let named: HashSet<String> = checked.into_iter().flat_map(|r| r.combos).flat_map(|c| c.cards).map(|n| front(&n)).collect();
    let piece = |c: &Entry| copied.contains(&c.oracle_id) || named.contains(&front(&c.name));
    let (ranked, about) = {
        let (index, inside) = (index.clone(), inside.clone());
        tokio::task::spawn_blocking(move || (index.cuts(&inside), index.traits.read(&index.nonland(&inside)))).await.map_err(anyhow::Error::from)?
    };
    let compared = ranked.len();
    // Ratings as they are shown: the order's points go past 100, and two cards that read the same
    // aren't one above the other.
    let shown = |c: usize| index.cards[c].rating.round();
    let all: Vec<f64> = ranked.iter().map(|r| shown(r.card)).collect();
    let (kept, free_to_go): (Vec<Ranked>, Vec<Ranked>) = ranked.into_iter().partition(|r| piece(&index.cards[r.card]));
    out.in_combos = kept.len();
    let offered: Vec<Ranked> = free_to_go.into_iter().take(OFFERED).collect();
    let picks: Vec<Pick> = offered.iter().map(|r| Pick { card: r.card, shares: if r.share < LITTLE { vec![] } else { index.traits.shared(&about, r.card, REASONS) }, ..Pick::default() }).collect();
    let free = free_copies(&st.pool, owner).await?;
    let [found] = found(&st.pool, owner, &index, &free, [picks]).await?;
    let mut found: HashMap<String, Found> = found.into_iter().map(|f| (f.hit.card.oracle_id.clone(), f)).collect();
    for r in offered {
        let card = &index.cards[r.card];
        let Some(found) = found.remove(&card.oracle_id) else { continue };
        let crowded = out.jobs.iter().skip(1).enumerate().filter(|(i, j)| card.jobs & (1 << i) != 0 && j.count > j.high).map(|(_, j)| j).max_by_key(|j| j.count - j.high);
        let little = r.share < LITTLE;
        let why = match crowded {
            _ if little && !card.handy => Why::Apart,
            Some(j) => Why::Crowded { job: j.job, count: j.count, high: j.high },
            None => Why::Weaker,
        };
        out.cuts.push(Cut { found, why, little, rated_above: all.iter().filter(|p| **p > shown(r.card)).count(), of: compared.saturating_sub(1) });
    }
    Ok(out)
}

/// The caller's own deck only.
pub(super) async fn of_deck(State(st): State<AppState>, CurrentUser(user): CurrentUser, Path(id): Path<String>) -> AppResult<Json<Answer>> {
    Ok(Json(read(&st, &user.id, &id).await?))
}
