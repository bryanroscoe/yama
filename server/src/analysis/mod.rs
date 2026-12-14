//! Deck analysis: five vectors (Speed, Consistency, Interaction, Mana base, Threats), the
//! deck's themes and an estimate on the older 1-10 power-level scale, with every card's points.
//!
//! The shape follows the published method of ScryCheck (scrycheck.com/docs): cards earn points
//! in categories, categories add up to vectors normalized to 0-100, combos from Commander
//! Spellbook add to Threats, and a weak mana base or a strategy without compact wins caps the
//! score. Every rule, point and threshold here is Yama's own, calibrated on 2026-11-08 against
//! 174 stock precons, Bryan's Bracket 2/3/4 builds and two cEDH lists, and since 2026-11-30 set
//! so the stock precons read on ScryCheck's published scale (docs/deck-analysis.md, "Tracking
//! ScryCheck"). It reads card text, not how the deck plays.

pub mod classify;
pub mod eval;
pub mod history;
pub mod lands;
pub mod summary;
mod text;
pub mod themes;
#[cfg(test)]
mod tests;

use crate::cards::Card;
use crate::deck_checks::CheckResult;
use crate::decks::{Board, DeckCard};
use classify::{Cat, Points, Vector};
use serde::Serialize;
use std::collections::HashMap;

/// Bumped whenever a rule or number changes, so a stored or cached result says which it was.
pub const METHOD: &str = "2026-12-01";

/// What the analysis reads of a card.
#[derive(Debug, Clone, Default)]
pub struct Facts {
    pub name: String,
    pub cmc: f64,
    pub mana_cost: String,
    pub type_line: String,
    pub oracle_text: String,
    pub power: Option<String>,
    pub color_identity: String,
    pub produced_mana: Option<String>,
    /// Scryfall's Game Changer flag. `None` when the card data hasn't loaded it.
    pub game_changer: Option<bool>,
    /// Scryfall's EDHREC rank: 1 is the card most Commander decks play. `None` for a card too
    /// new or too rare to be ranked.
    pub edhrec_rank: Option<i64>,
}

impl Facts {
    pub fn from_card(c: &Card, produced: Option<&str>) -> Facts {
        Facts {
            name: c.name.clone(),
            cmc: c.cmc,
            mana_cost: c.mana_cost.clone().unwrap_or_default(),
            type_line: c.type_line.clone(),
            oracle_text: c.oracle_text.clone(),
            power: c.power.clone(),
            color_identity: c.color_identity.clone(),
            produced_mana: produced.map(String::from),
            game_changer: c.game_changer,
            edhrec_rank: c.edhrec_rank,
        }
    }
}

#[derive(Serialize, Debug, Clone, PartialEq)]
pub struct CardPoints {
    pub name: String,
    /// Each copy's points: every copy counts toward the vector.
    pub points: f64,
    /// Copies in the deck (basics, Relentless Rats).
    pub copies: i64,
}

#[derive(Serialize, Debug, Clone, PartialEq)]
pub struct Group {
    pub key: &'static str,
    pub label: &'static str,
    pub cards: Vec<CardPoints>,
}

#[derive(Serialize, Debug, Clone, PartialEq)]
pub struct VectorScore {
    pub key: Vector,
    pub label: &'static str,
    /// 0-100: about 40 is a typical stock precon, 75 a typical Bracket 4 build, 95 cEDH.
    pub score: f64,
    pub band: &'static str,
    pub groups: Vec<Group>,
}

#[derive(Serialize, Debug, Clone, PartialEq)]
pub struct ComboLine {
    pub cards: Vec<String>,
    pub results: Vec<String>,
    /// 0-1: a two-card line that ends the game is 1.
    pub weight: f64,
}

#[derive(Serialize, Debug, Clone, PartialEq)]
pub struct Combos {
    /// Whether a Commander Spellbook check was there to read.
    pub checked: bool,
    pub lines: Vec<ComboLine>,
    /// Families of lines that share a card, each scored by its best line plus a little for
    /// each other, best four added up.
    pub score: f64,
    pub families: usize,
    /// Families whose best line is compact and ends the game or nearly (weight 0.8 or more).
    pub compact: usize,
    /// Deck cards Spellbook didn't know, whose combos it couldn't find.
    pub unrecognized: usize,
}

#[derive(Serialize, Debug, Clone, PartialEq)]
pub struct Cap {
    pub at: f64,
    pub reason: &'static str,
    pub note: &'static str,
}

/// Card quality: how widely Commander decks play the list's nonland cards (Scryfall's EDHREC
/// rank), with the deck's colors. ScryCheck counts card quality beside its vectors; on the
/// stock precons it explains more of ScryCheck's reading than the vectors do
/// (docs/deck-analysis.md, "Card quality"). Popularity isn't proof a card is strong: it
/// counts for half of the power reading's distance to this one, and less above 7.
#[derive(Serialize, Debug, Clone, PartialEq)]
pub struct Quality {
    /// The average card's score, 0-1: 1 for the most played card, 0 from rank 20,000 on.
    pub average: f64,
    /// The power level this card quality reads as on its own, on the 1-10 scale.
    pub reading: f64,
    /// How far it moved the power level shown: the level with it less the level without it,
    /// both after the caps.
    pub moved: f64,
    /// Nonland cards with a rank, of all nonland cards in the main deck (cards the card data
    /// lacks count as unranked).
    pub ranked: i64,
    pub nonland: i64,
}

/// How far card quality moves a level of `base` toward its `reading`. Below the fade it's half
/// the distance, at most a point. Through the fade the level follows the straight line from
/// where 7.0 would land to 8.5 unmoved, kept between `base` and the full move: so a stronger
/// base never shows a lower level, and the move never goes away from the reading or past it.
fn quality_shift(base: f64, reading: f64) -> f64 {
    let (lo, hi) = QUALITY_FADE;
    let full = |b: f64| (QUALITY_WEIGHT * (reading - b)).clamp(-QUALITY_MAX_MOVE, QUALITY_MAX_MOVE);
    if base <= lo {
        full(base)
    } else if base >= hi {
        0.0
    } else {
        let at_lo = lo + full(lo);
        let line = at_lo + (base - lo) * (hi - at_lo) / (hi - lo);
        let target = base + full(base);
        line.clamp(base.min(target), base.max(target)) - base
    }
}

/// What card quality did to the level shown, for pages that explain it; None under a tenth.
pub fn quality_note(q: &Quality) -> Option<String> {
    if q.moved.abs() < 0.05 {
        return None;
    }
    let how = if q.moved > 0.0 { "raised" } else { "lowered" };
    Some(format!(
        "How widely Commander decks play these cards reads as {:.1} on its own, so it {how} the power level by {:.1}. Popular isn't the same as strong, so it counts for half.",
        q.reading,
        q.moved.abs()
    ))
}

/// The power level from the vectors' level (`base`), card quality and the caps: (power, the
/// caps that held it down, how far card quality moved the level shown).
fn settle(base: f64, reading: Option<f64>, caps: &[Cap]) -> (f64, Vec<Cap>, f64) {
    let cap = caps.iter().map(|c| c.at).fold(10.0, f64::min);
    let shown = |pl: f64| (pl.clamp(1.0, cap) * 10.0).round() / 10.0;
    let uncapped = base + reading.map_or(0.0, |r| quality_shift(base, r));
    let power = shown(uncapped);
    let moved = ((power - shown(base)) * 10.0).round() / 10.0;
    (power, caps.iter().filter(|c| c.at < uncapped).cloned().collect(), moved)
}

/// Threats points for each synergy piece (a card with no points of its own that shares a
/// theme of 10 or more copies with the commander, `themes::with_commander`).
const SYNERGY_POINTS: f64 = 2.0;

/// Rank 20,000 and beyond score 0; rank 1 scores 1, on a log scale.
const QUALITY_FLOOR_RANK: f64 = 20_000.0;
/// Card quality to the 1-10 scale (intercept, per unit of average quality, per color): fit on
/// the 178 stock precons against ScryCheck's readings of 2026-11-30, then widened to the spread
/// of ScryCheck's readings and centred on their median, so the blend doesn't squeeze the scale.
const QUALITY_MAP: (f64, f64, f64) = (0.45, 14.8, 0.33);
/// Share of the distance from the vectors' reading to the quality reading that counts.
const QUALITY_WEIGHT: f64 = 0.5;
/// The most card quality moves the power level either way. On the 178 precons and Bryan's 83
/// lists it moved at most 0.87; the limit is for lists of staples with little else.
const QUALITY_MAX_MOVE: f64 = 1.0;
/// The quality pull fades from full at 7.0 to nothing at 8.5, so it never moves cEDH.
const QUALITY_FADE: (f64, f64) = (7.0, 8.5);

/// (average, reading, ranked, nonland). `unknown`: main-deck copies the card data lacks, counted
/// as unranked nonland cards.
fn quality(main: &[(&DeckCard, &Facts)], ncol: usize, unknown: i64) -> Option<(f64, f64, i64, i64)> {
    let (mut sum, mut ranked, mut nonland) = (0.0, 0, unknown);
    for (c, f) in main {
        if c.board != Board::Main || text::is_land(f) {
            continue;
        }
        nonland += c.qty;
        if let Some(r) = f.edhrec_rank.filter(|r| *r > 0) {
            ranked += c.qty;
            sum += c.qty as f64 * (1.0 - (r as f64).ln() / QUALITY_FLOOR_RANK.ln()).max(0.0);
        }
    }
    // Too few ranked cards (a set in prerelease, card data without ranks) says nothing.
    if nonland == 0 || (ranked as f64) < 0.5 * nonland as f64 {
        return None;
    }
    let average = sum / ranked as f64;
    let (a, b, per_color) = QUALITY_MAP;
    Some((average, (a + b * average + per_color * ncol as f64).clamp(1.0, 10.0), ranked, nonland))
}

/// How a list reads against the Commander brackets. Two separate readings, and neither
/// overrides the other: the bracket its power plays like, and the least bracket Wizards' card
/// rules allow it. One Game Changer in a stock precon makes it a Bracket 3 list by the rules
/// without making it play like one (docs/deck-analysis.md, "Bracket reading").
#[derive(Serialize, Debug, Clone, PartialEq)]
pub struct Reading {
    /// The lowest and highest bracket that power ± margin reaches (2-4): the same number twice
    /// when the margin stays inside one band. Never 1 or 5, as with `power_bracket`.
    pub plays_like: [i64; 2],
    /// The least bracket the card rules allow (December 14, 2026): none of the Game Changers in
    /// Bracket 2, up to three non-fast-mana Game Changers in Bracket 3, up to six Game Changers
    /// (up to three Permanent Fast Mana) in Bracket 4, and 7+ Game Changers, 4+ Permanent Fast
    /// Mana or mass land denial in Bracket 5 (Unlimited); with a Commander Spellbook check,
    /// two-card combos or multiple extra turns require at least Bracket 4, and at least the
    /// bracket Spellbook's tag names. `None` when the card data has no Game Changer flags and
    /// there is no check, and when nothing was found but some of the list couldn't be read (a card
    /// missing from the card data, a name that matched nothing).
    pub rules: Option<i64>,
    /// What the rules look at that this list holds, in words: its Game Changers, and from a
    /// Spellbook check its mass land denial, extra turns and two-card combos.
    pub flags: Vec<String>,
}

/// The band a power number falls in: 2 up to 5, 3 up to 7, 4 above.
pub fn band_of(power: f64) -> i64 {
    if power <= 5.0 {
        2
    } else if power <= 7.0 {
        3
    } else {
        4
    }
}

impl Reading {
    /// "Bracket 2" or "Bracket 2 to 3".
    pub fn plays(&self) -> String {
        let [low, high] = self.plays_like;
        if low == high { format!("Bracket {low}") } else { format!("Bracket {low} to {high}") }
    }
}

/// What a confidence level says in words: how complete the inputs were, not how right the
/// score is.
pub fn inputs_note(confidence: &str) -> &'static str {
    match confidence {
        "high" => "every card read",
        "medium" => "some inputs missing",
        _ => "many inputs missing",
    }
}

fn plays_like(power: f64, margin: f64) -> [i64; 2] {
    [band_of(power - margin), band_of(power + margin)]
}

/// The bracket reading. `game_changers` are the list's, from Yama's own card data (`None`
/// when it has no flags yet, and Spellbook's list stands in if there is a check). `incomplete`
/// when some of the list couldn't be read at all: what was found still stands, since a rule
/// can only ask for more, but "nothing found" is then no reading.
fn reading(power: f64, margin: f64, game_changers: Option<&[String]>, check: Option<&CheckResult>, incomplete: bool) -> Reading {
    let plural = |n: usize| if n == 1 { "" } else { "s" };
    let changers: Option<Vec<String>> = game_changers.map(<[String]>::to_vec).or_else(|| check.map(|c| c.game_changers.clone()));
    let mut rules = changers.as_ref().map(|g| crate::brackets::game_changer_floor(g));
    let mut flags = vec![];
    if let Some(g) = changers.as_ref().filter(|g| !g.is_empty()) {
        let fast = crate::brackets::permanent_fast_mana(g).len();
        let fast_note = if fast > 0 { format!(" ({fast} Permanent Fast Mana)") } else { String::new() };
        flags.push(format!("{} Game Changer{}{fast_note}: {}", g.len(), plural(g.len()), g.join(", ")));
    }
    if let Some(c) = check {
        let mut raised_by_flag = false;
        let raise = |rules: &mut Option<i64>, floor: i64| {
            *rules = Some(rules.map_or(floor, |r| r.max(floor)));
        };
        if !c.mld.is_empty() {
            flags.push(format!("Mass land denial: {}", c.mld.join(", ")));
            raise(&mut rules, 5);
            raised_by_flag = true;
        } else {
            let mld_combos: Vec<String> = c.combos.iter().filter(|x| x.flags.iter().any(|f| f == "mass land denial")).map(|x| x.cards.join(" + ")).collect();
            if !mld_combos.is_empty() {
                flags.push(format!("Mass land denial combo{}: {}", plural(mld_combos.len()), mld_combos[..mld_combos.len().min(3)].join("; ")));
                raise(&mut rules, 5);
                raised_by_flag = true;
            }
        }
        if !c.extra_turns.is_empty() {
            if c.extra_turns.len() > 1 {
                flags.push(format!("Extra turns: {}", c.extra_turns.join(", ")));
                raise(&mut rules, 4);
                raised_by_flag = true;
            } else {
                flags.push(format!("Extra turn (1, allowed in Brackets 1 to 3 if not repeated): {}", c.extra_turns[0]));
            }
        }
        let turn_combos: Vec<String> = c.combos.iter().filter(|x| x.flags.iter().any(|f| f == "extra turns")).map(|x| x.cards.join(" + ")).collect();
        if !turn_combos.is_empty() {
            if c.extra_turns.len() <= 1 {
                flags.push(format!("Extra-turn combo{}: {}", plural(turn_combos.len()), turn_combos[..turn_combos.len().min(3)].join("; ")));
            }
            raise(&mut rules, 4);
            raised_by_flag = true;
        }
        let two: Vec<String> = c.combos.iter().filter(|x| x.definitely_two_card).map(|x| x.cards.join(" + ")).collect();
        if !two.is_empty() {
            let more = if two.len() > 3 { format!(" and {} more", two.len() - 3) } else { String::new() };
            flags.push(format!("Two-card combo{}: {}{more}", plural(two.len()), two[..two.len().min(3)].join("; ")));
            raise(&mut rules, 4);
            raised_by_flag = true;
        }
        if let Some(b) = c.bracket {
            // Its tag can come from something not listed above (a combo that is arguably
            // two cards, a Game Changer Yama's data doesn't flag yet): say whose reading it is.
            if rules.is_none_or(|r| b > r) && b > 2 && !raised_by_flag {
                flags.push(format!("Commander Spellbook's estimate: {}", c.bracket_label));
            }
            raise(&mut rules, b);
        }
    }
    Reading { plays_like: plays_like(power, margin), rules: rules.filter(|r| !incomplete || *r > 2), flags }
}

#[derive(Serialize, Debug, Clone, PartialEq)]
pub struct DeckAnalysis {
    pub method: &'static str,
    /// 1-10, one decimal.
    pub power: f64,
    /// The score's ± range. It starts at the error measured against reference lists
    /// (`power-eval`, docs/deck-analysis.md) and widens with unknown cards, no combo check or
    /// many cards the text rules don't recognize.
    pub margin: f64,
    pub confidence: &'static str,
    pub label: &'static str,
    pub description: &'static str,
    /// The bracket whose usual power range holds the score: 2 up to 5, 3 up to 7, 4 above.
    /// Never 1 or 5: those depend on intent and the cEDH metagame, not card text.
    pub power_bracket: i64,
    /// What it plays like with the margin counted, and what the card rules allow.
    pub bracket: Reading,
    pub vectors: Vec<VectorScore>,
    /// The caps that held the score down.
    pub caps: Vec<Cap>,
    /// How widely played the deck's cards are, and how much of the power reading it moved.
    /// `None` when too few cards are ranked to say.
    pub quality: Option<Quality>,
    /// The vectors' level before card quality and the caps, and every cap that applies: what
    /// `add_unresolved` needs to settle the level again.
    #[serde(skip)]
    base: f64,
    #[serde(skip)]
    all_caps: Vec<Cap>,
    pub combos: Combos,
    pub themes: Vec<themes::Theme>,
    /// Average mana value of nonland cards, the commander left out.
    pub average_mana_value: Option<f64>,
    pub lands: i64,
    /// Nonland copies the text rules gave no points (for the margin); a synergy piece still
    /// counts here.
    pub unscored: i64,
    pub nonland: i64,
    /// Cards missing from Yama's card data, which can't be scored.
    pub unknown_cards: Vec<String>,
}

/// Raw points to 0-100, anchored on the reference lists (see the module docs).
const ANCHORS: [(Vector, &[(f64, f64)]); 4] = [
    (Vector::Speed, &[(0.0, 0.0), (41.0, 40.0), (61.5, 75.0), (82.0, 95.0), (110.0, 100.0)]),
    (Vector::Consistency, &[(0.0, 0.0), (39.0, 40.0), (75.0, 75.0), (107.0, 95.0), (140.0, 100.0)]),
    (Vector::Interaction, &[(0.0, 0.0), (45.5, 40.0), (73.0, 75.0), (90.5, 95.0), (115.0, 100.0)]),
    (Vector::Threats, &[(0.0, 0.0), (30.0, 35.0), (55.0, 55.0), (80.0, 78.0), (110.0, 95.0), (150.0, 100.0)]),
];
/// The lands' average quality that scores 0 and 100 on Mana base. Before 2026-11-30, 0.38 and
/// 0.9: only a list of nothing but fetches, duals and shocks reached 100.
const MANA_FLOOR: f64 = 0.40;
const MANA_TOP: f64 = 0.82;
/// Each next-best card in a vector counts a little less than the one before.
const DECAY: f64 = 0.965;
/// Threats went from 0.12 to 0.20 on 2026-11-30 (Consistency 0.30 to 0.27, Interaction 0.28 to
/// 0.23), when the cards a deck wins with started to earn points (docs/deck-analysis.md).
const WEIGHTS: [(Vector, f64); 4] = [(Vector::Speed, 0.30), (Vector::Consistency, 0.27), (Vector::Interaction, 0.23), (Vector::Threats, 0.20)];
/// The weighted vector score (0-100) to the 1-10 scale. Since 2026-11-30 the stock precons'
/// spread maps onto ScryCheck's published readings of the same lists (median 4.8, 10th to
/// 90th percentile 4.2 to 5.8), and the top is where it was: Bracket 4 builds about 7, cEDH 9.4.
const CURVE: &[(f64, f64)] = &[(0.0, 1.0), (25.0, 2.6), (39.0, 4.2), (46.0, 4.8), (56.0, 5.9), (64.0, 6.6), (72.0, 7.6), (86.0, 9.0), (100.0, 10.0)];

fn interp(x: f64, pts: &[(f64, f64)]) -> f64 {
    for w in pts.windows(2) {
        let ((x0, y0), (x1, y1)) = (w[0], w[1]);
        if x <= x1 {
            return y0 + (y1 - y0) * (x - x0) / (x1 - x0);
        }
    }
    pts.last().map_or(0.0, |p| p.1)
}

fn band(score: f64) -> &'static str {
    match score {
        s if s >= 85.0 => "Very strong",
        s if s >= 65.0 => "Strong",
        s if s >= 45.0 => "Average",
        s if s >= 25.0 => "Light",
        _ => "Very light",
    }
}

const SCALE: [(&str, &str); 10] = [
    ("Light on staples", "Few of the cards this score counts: ramp, card draw, interaction and finishers. A deck built around its own theme can play better than this reads."),
    ("Early build", "The plan is there, but ramp, draw and interaction need work."),
    ("Precon", "Where the weaker stock precons read: a plan, with little ramp, draw or interaction behind it."),
    ("Upgraded precon", "Where most stock precons read, and precons with a few upgrades: gaps left in speed or consistency."),
    ("Focused casual", "A steady plan with chosen cards, at a moderate speed."),
    ("Tuned", "A tuned shell that finds its pieces and lines up its turns."),
    ("Optimized", "Efficient cards in most slots: quick and hard to stop."),
    ("High power", "Fast, consistent and resilient, built to win early."),
    ("Fringe cEDH", "Close to competitive play, with compact wins and heavy interaction."),
    ("cEDH", "Built for the competitive metagame."),
];

/// Weight of a combo line by what it does: ending the game counts most, infinite resources
/// next, locks and loops of value least.
fn outcome_weight(results: &[String]) -> f64 {
    let r = results.join(" ").to_lowercase();
    let has = |p: &fancy_regex::Regex| p.is_match(&r).unwrap_or(false);
    if has(text::rx!(r"win the game|infinite damage|infinite lifeloss|infinite life loss|opponents? lose|infinite combat damage|infinite combat phases|infinite turns|lose the game|infinite mill|infinite poison")) {
        1.0
    } else if has(text::rx!(r"infinite (?:colored |colorless )?mana|infinite (?:creature )?(?:tokens|etb|ltb|death|sacrifice|cast|storm|magecraft|draw|card draw|untap)")) {
        0.6
    } else if has(text::rx!(r"lock|can't|skip")) {
        0.45
    } else {
        0.3
    }
}

pub fn combos(check: Option<&CheckResult>) -> Combos {
    let Some(r) = check else {
        return Combos { checked: false, lines: vec![], score: 0.0, families: 0, compact: 0, unrecognized: 0 };
    };
    let lines: Vec<ComboLine> = r
        .combos
        .iter()
        .map(|x| {
            let size = if x.definitely_two_card {
                1.0
            } else if x.arguably_two_card {
                0.8
            } else if x.cards.len() + x.templates.len() <= 3 {
                0.55
            } else {
                0.35
            };
            ComboLine { cards: x.cards.clone(), results: x.results.clone(), weight: size * outcome_weight(&x.results) }
        })
        .collect();
    // Families: lines that share a card.
    let mut parent: Vec<usize> = (0..lines.len()).collect();
    fn find(p: &mut [usize], mut i: usize) -> usize {
        while p[i] != i {
            p[i] = p[p[i]];
            i = p[i];
        }
        i
    }
    let mut seen: HashMap<&str, usize> = HashMap::new();
    for (i, l) in lines.iter().enumerate() {
        for n in &l.cards {
            match seen.get(n.as_str()) {
                Some(&j) => {
                    let (a, b) = (find(&mut parent, i), find(&mut parent, j));
                    parent[a] = b;
                }
                None => {
                    seen.insert(n, i);
                }
            }
        }
    }
    let mut fams: Vec<(usize, Vec<f64>)> = vec![];
    for (i, l) in lines.iter().enumerate() {
        let root = find(&mut parent, i);
        match fams.iter_mut().find(|(r, _)| *r == root) {
            Some(f) => f.1.push(l.weight),
            None => fams.push((root, vec![l.weight])),
        }
    }
    let mut compact = 0;
    let mut scores: Vec<f64> = fams
        .into_iter()
        .map(|(_, mut ws)| {
            ws.sort_by(|a, b| b.total_cmp(a));
            if ws[0] >= 0.8 {
                compact += 1;
            }
            (ws[0] + 0.25 * ws[1..].iter().sum::<f64>()).min(1.5 * ws[0])
        })
        .collect();
    scores.sort_by(|a, b| b.total_cmp(a));
    let families = scores.len();
    Combos { checked: true, lines, score: scores.iter().take(4).sum(), families, compact, unrecognized: r.unrecognized.len() }
}

/// Reuses card scores across the versions and configurations one request reads.
#[derive(Default)]
pub struct Cache {
    points: HashMap<(String, bool), Points>,
    lands: HashMap<(String, usize), (&'static str, f64)>,
    /// Leave themes out (the history's summaries don't show them).
    pub skip_themes: bool,
}

/// One deck entry with its card facts (None when the card data lacks it).
pub struct Entry<'a> {
    pub card: &'a DeckCard,
    pub facts: Option<&'a Facts>,
}

pub fn analyze(entries: &[Entry], check: Option<&CheckResult>, cache: &mut Cache) -> DeckAnalysis {
    let main: Vec<&Entry> = entries.iter().filter(|e| e.card.board != Board::Side && e.card.qty > 0).collect();
    let unknown_cards: Vec<String> = main.iter().filter(|e| e.facts.is_none()).map(|e| e.card.name.clone()).collect();
    let known: Vec<(&Entry, &Facts)> = main.iter().filter_map(|e| e.facts.map(|f| (*e, f))).collect();
    let mut colors: Vec<char> = vec![];
    for (e, f) in &known {
        if e.card.board == Board::Commander {
            for ch in f.color_identity.chars() {
                if !colors.contains(&ch) {
                    colors.push(ch);
                }
            }
        }
    }
    let ncol = colors.len();

    let mut per_vector: HashMap<Vector, Vec<f64>> = HashMap::new();
    let mut cat_cards: HashMap<Cat, Vec<CardPoints>> = HashMap::new();
    let (mut nonland, mut unscored, mut mv_sum, mut mv_n) = (0, 0, 0.0, 0);
    let mut ramp_entries: usize = 0;
    for (e, f) in &known {
        if text::is_land(f) {
            continue;
        }
        let commander = e.card.board == Board::Commander;
        nonland += e.card.qty;
        if !commander {
            mv_sum += f.cmc * e.card.qty as f64;
            mv_n += e.card.qty;
        }
        let pts = cache.points.entry((e.card.oracle_id.clone(), commander)).or_insert_with(|| classify::card_points(f, commander)).clone();
        let ty = text::front(&f.type_line);
        if !(ty.starts_with("Instant") || ty.starts_with("Sorcery")) {
            ramp_entries += pts.iter().filter(|(c, _)| [Cat::FastMana, Cat::Rocks, Cat::Dorks, Cat::LandRamp].contains(c)).count();
        }
        if pts.is_empty() {
            unscored += e.card.qty;
        }
        for (cat, p) in &pts {
            cat_cards.entry(*cat).or_default().push(CardPoints { name: f.name.clone(), points: (p * 10.0).round() / 10.0, copies: e.card.qty });
        }
        for (v, _) in WEIGHTS {
            let mut ps: Vec<f64> = pts.iter().filter(|(c, _)| c.vector() == v).map(|(_, p)| *p).collect();
            if ps.is_empty() {
                continue;
            }
            ps.sort_by(|a, b| b.total_cmp(a));
            let val = ps[0] + 0.3 * ps[1..].iter().sum::<f64>();
            per_vector.entry(v).or_default().extend(std::iter::repeat_n(val, e.card.qty.max(0) as usize));
        }
    }
    // Synergy pieces: a card the text rules give nothing that joins one of the deck's main
    // themes with the commander (its tribe, its Equipment, its +1/+1 counters) still does the
    // deck's work. ScryCheck credits such cards; Yama gives each a small Threats score.
    let facts: Vec<(&Facts, i64)> = known.iter().map(|(e, f)| (*f, e.card.qty)).collect();
    let commanders: Vec<&Facts> = known.iter().filter(|(e, _)| e.card.board == Board::Commander).map(|(_, f)| *f).collect();
    let synergy = themes::with_commander(&facts, &commanders);
    for (e, f) in &known {
        if e.card.board != Board::Main || text::is_land(f) || !synergy.contains(&f.name) {
            continue;
        }
        let pts = &cache.points[&(e.card.oracle_id.clone(), false)];
        if !pts.is_empty() {
            continue;
        }
        cat_cards.entry(Cat::Synergy).or_default().push(CardPoints { name: f.name.clone(), points: SYNERGY_POINTS, copies: e.card.qty });
        per_vector.entry(Vector::Threats).or_default().extend(std::iter::repeat_n(SYNERGY_POINTS, e.card.qty.max(0) as usize));
    }
    let combos = combos(check);
    if combos.score > 0.0 {
        per_vector.entry(Vector::Threats).or_default().push(14.0 * combos.score.min(3.0));
    }
    let mut scores: HashMap<Vector, f64> = HashMap::new();
    for (v, anchors) in ANCHORS {
        let mut ps = per_vector.remove(&v).unwrap_or_default();
        ps.sort_by(|a, b| b.total_cmp(a));
        let raw: f64 = ps.iter().enumerate().map(|(i, p)| p * DECAY.powi(i as i32)).sum();
        scores.insert(v, interp(raw, anchors));
    }

    // Mana base: the lands' average quality, then a land count that's too low (counting rocks,
    // dorks and ramp half) takes some off.
    let mut land_groups: Vec<Group> = vec![];
    let (mut nl, mut qsum) = (0, 0.0);
    for (e, f) in &known {
        if !text::is_land(f) {
            continue;
        }
        let (label, q) = *cache.lands.entry((e.card.oracle_id.clone(), ncol)).or_insert_with(|| lands::quality(f, ncol));
        nl += e.card.qty;
        qsum += q * e.card.qty as f64;
        let entry = CardPoints { name: f.name.clone(), points: (q * 100.0).round() / 10.0, copies: e.card.qty };
        match land_groups.iter_mut().find(|g| g.label == label) {
            Some(g) => g.cards.push(entry),
            None => land_groups.push(Group { key: label, label, cards: vec![entry] }),
        }
    }
    let q = if nl > 0 { qsum / nl as f64 } else { 0.0 };
    // Instants and sorceries are one burst of mana, not a source (Dark Ritual, Jeska's Will).
    let ramp_n = ramp_entries;
    let sources = nl as f64 + 0.5 * ramp_n as f64;
    let cf = if sources >= 36.0 {
        if sources <= 46.0 { 1.0 } else { 0.9 }
    } else if sources >= 33.0 {
        0.95
    } else if sources >= 30.0 {
        0.85
    } else {
        0.7
    };
    let mana = 100.0 * ((q - MANA_FLOOR) / (MANA_TOP - MANA_FLOOR)).clamp(0.0, 1.0) * cf;
    scores.insert(Vector::Mana, mana);
    let average_mana_value = (mv_n > 0).then(|| mv_sum / mv_n as f64);

    // Power.
    let s = |v: Vector| scores.get(&v).copied().unwrap_or(0.0);
    let core: f64 = WEIGHTS.iter().map(|(v, w)| w * s(*v)).sum();
    let mut pl = interp(core, CURVE) + 0.5 * combos.score.min(2.5);
    if mana < 60.0 {
        pl -= 0.6 * (60.0 - mana) / 60.0;
    }
    let pairs: Vec<(&DeckCard, &Facts)> = known.iter().map(|(e, f)| (e.card, *f)).collect();
    let unknown_copies: i64 = main.iter().filter(|e| e.facts.is_none() && e.card.board == Board::Main).map(|e| e.card.qty).sum();
    let mut quality = quality(&pairs, ncol, unknown_copies)
        .map(|(average, reading, ranked, nonland)| Quality { average: (average * 100.0).round() / 100.0, reading, moved: 0.0, ranked, nonland });
    let mut caps: Vec<Cap> = vec![];
    if mana < 25.0 {
        caps.push(Cap { at: 6.5, reason: "mana", note: "Tapped and off-color lands keep this deck at 6.5 or below." });
    } else if mana < 45.0 {
        caps.push(Cap { at: 8.0, reason: "mana", note: "The mana base keeps this deck at 8 or below." });
    }
    if average_mana_value.is_some_and(|a| a > 4.0) {
        caps.push(Cap { at: 6.0, reason: "curve", note: "An average mana value over 4 keeps this deck at 6 or below." });
    }
    let fast = cat_cards.get(&Cat::FastMana).map_or(0, |v| v.len());
    let tutors = cat_cards.get(&Cat::Tutors).map_or(0, |v| v.iter().filter(|c| c.points >= 5.0).count());
    let counters = cat_cards.get(&Cat::Counters).map_or(0, |v| v.len());
    let compact = combos.compact;
    if !(compact >= 1 && tutors >= 3 && fast >= 3) {
        caps.push(Cap { at: 8.5, reason: "strategy", note: "Above 8.5 takes a compact combo plus tutors and fast mana to find and cast it." });
    } else if !(compact >= 2 && tutors >= 5 && fast >= 5 && counters >= 4) {
        caps.push(Cap { at: 9.4, reason: "strategy", note: "The top of the scale takes several compact wins, many tutors, fast mana and counterspells." });
    }
    let base = pl;
    let all_caps = caps;
    let (power, caps, moved) = settle(base, quality.as_ref().map(|q| q.reading), &all_caps);
    if let Some(q) = &mut quality {
        q.moved = moved;
    }

    let (margin, confidence) = spread(unknown_cards.len(), &combos, unscored, nonland);
    let (label, description) = SCALE[(power.floor() as usize).clamp(1, 10) - 1];
    let power_bracket = band_of(power);
    // Scryfall's flag for each card, or no count at all when any card lacks one.
    let game_changers: Option<Vec<String>> = known.iter().map(|(_, f)| f.game_changer.map(|g| g.then(|| f.name.clone()))).collect::<Option<Vec<_>>>().map(|names| {
        let mut names: Vec<String> = names.into_iter().flatten().collect();
        names.sort();
        names.dedup();
        names
    });
    let bracket = reading(power, margin, game_changers.as_deref(), check, !unknown_cards.is_empty());

    let mut vectors = vec![];
    for v in [Vector::Speed, Vector::Consistency, Vector::Interaction, Vector::Mana, Vector::Threats] {
        let groups = if v == Vector::Mana {
            std::mem::take(&mut land_groups)
        } else {
            Cat::ALL
                .iter()
                .filter(|c| c.vector() == v)
                .filter_map(|c| {
                    let mut cards = cat_cards.remove(c)?;
                    cards.sort_by(|a, b| b.points.total_cmp(&a.points).then(a.name.cmp(&b.name)));
                    Some(Group { key: c.key(), label: c.label(), cards })
                })
                .collect()
        };
        let score = s(v).round();
        vectors.push(VectorScore { key: v, label: v.label(), score, band: band(score), groups });
    }
    DeckAnalysis {
        method: METHOD,
        power,
        margin,
        confidence,
        label,
        description,
        power_bracket,
        bracket,
        vectors,
        caps,
        quality: quality.map(|q| Quality { reading: (q.reading * 10.0).round() / 10.0, ..q }),
        base,
        all_caps,
        combos,
        themes: if cache.skip_themes { vec![] } else { themes::themes(&facts) },
        average_mana_value: average_mana_value.map(|a| (a * 100.0).round() / 100.0),
        lands: nl,
        unscored,
        nonland,
        unknown_cards,
    }
}

/// The ± a fully read list gets. Measured, not chosen: on the reference lists built for a
/// named bracket, power ± 0.7 reaches that bracket for 91% and ± 0.5 for 76% (`power-eval`,
/// 11 Nov 2026), and lists built for the same bracket spread about 0.7 around their median.
const BASE_MARGIN: f64 = 0.7;

/// The ± range and its confidence. It widens with cards missing from the card data, with no
/// Spellbook check or cards Spellbook didn't know (their combos may be missing), and with many
/// nonland cards the text rules don't score. Confidence says how complete the inputs were,
/// not how right the score is: "high" only when nothing widened the margin (every card read,
/// a combo check that knew them all).
fn spread(unknown: usize, combos: &Combos, unscored: i64, nonland: i64) -> (f64, &'static str) {
    let mut margin = BASE_MARGIN + (0.1 * unknown as f64).min(0.5);
    if !combos.checked {
        margin += 0.2;
    }
    margin += (0.1 * combos.unrecognized as f64).min(0.3);
    let share = if nonland > 0 { unscored as f64 / nonland as f64 } else { 0.0 };
    if share > 0.35 {
        margin += (share - 0.35).min(0.3);
    }
    let margin = (margin * 10.0).round() / 10.0;
    // Margins are tenths: the cut-offs sit between them.
    let confidence = if margin <= BASE_MARGIN + 0.05 {
        "high"
    } else if margin <= BASE_MARGIN + 0.35 {
        "medium"
    } else {
        "low"
    };
    (margin, confidence)
}

/// Names a pasted list had that matched no card: they're unknown cards too, so the margin
/// widens as it does for cards missing from the card data.
pub fn add_unresolved(a: &mut DeckAnalysis, names: &[String]) {
    if names.is_empty() {
        return;
    }
    a.unknown_cards.extend(names.iter().cloned());
    // Each name may be a nonland card without a rank: too few ranked cards say nothing.
    if let Some(q) = &mut a.quality {
        q.nonland += names.len() as i64;
    }
    if a.quality.as_ref().is_some_and(|q| (q.ranked as f64) < 0.5 * q.nonland as f64) {
        a.quality = None;
        let (power, caps, _) = settle(a.base, None, &a.all_caps);
        a.power = power;
        a.caps = caps;
        (a.label, a.description) = SCALE[(power.floor() as usize).clamp(1, 10) - 1];
        a.power_bracket = band_of(power);
    }
    (a.margin, a.confidence) = spread(a.unknown_cards.len(), &a.combos, a.unscored, a.nonland);
    a.bracket.plays_like = plays_like(a.power, a.margin);
    // A name that matched no card could be anything, a Game Changer included.
    a.bracket.rules = a.bracket.rules.filter(|r| *r > 2);
}

/// The facts for a list from loaded card data and produced mana.
pub fn facts_for(cards: &[DeckCard], info: &HashMap<String, Card>, produced: &HashMap<String, Option<String>>) -> HashMap<String, Facts> {
    cards
        .iter()
        .filter_map(|c| {
            let card = info.get(&c.oracle_id)?;
            Some((c.oracle_id.clone(), Facts::from_card(card, produced.get(&c.oracle_id).cloned().flatten().as_deref())))
        })
        .collect()
}
