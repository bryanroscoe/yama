//! The look-alike estimate (docs/card-rating.md, "The estimate"; the plan's "New cards: rated by
//! what they play like", ported from its prototype `near.py`): what a card would rate, read from
//! the established cards (first printed two years or more before today) that play most like it
//! ([`super::alike`]), and from cards of its kind. It rates a card before it has an EDHREC rank
//! (one not out yet, or just out), and goes into the new-card lines in a card's first weeks.
//!
//! - **Its kind's rating:** the average rating index of established cards of the same main type,
//!   mana value (6 and up together) and rarest printing, pulled toward the average of all of them
//!   as if each kind had five more cards at that average.
//! - **Its look-alikes' rating:** the ten closest, each weighted by closeness to the fourth power,
//!   plus its kind's rating at a weight of 0.02.
//! - **Estimate** = half its look-alikes' rating + half its kind's rating, on the index scale.
//!
//! Measured on cards first printed 6 to 18 months before, rated only from cards two years older
//! (as on their release day): rank correlation 0.69 with their rating since, 11 points off on
//! average, and 0.86 on picking the ones that became Playable. `yama-server card-rating-eval`
//! prints the same checks.

use super::Facts;
use super::alike::{Near, main_type};
use std::collections::HashMap;

/// How many look-alikes.
pub const NEIGHBOURS: usize = 10;
/// Look-alikes weigh by closeness to this power.
const POWER: i32 = 4;
/// The pull toward the card's kind among its look-alikes.
const SHRINK: f64 = 0.02;
/// Pseudo-cards at the overall average in each kind.
const KIND_PRIOR: f64 = 5.0;
/// Established: first printed this many days before today.
pub const ESTABLISHED_DAYS: i64 = 730;
/// A look-alike this close is named ("plays like Open the Armory").
pub const NAMED_CLOSENESS: f64 = 0.3;

/// A card's kind: main type, mana value (6 and up together) and rarest printing.
pub fn kind_of(f: &Facts) -> (&'static str, i64, u8) {
    (main_type(&f.type_line), (f.cmc.max(0.0) as i64).min(6), f.rarity)
}

/// The established cards' average index by kind, pulled toward the overall average.
pub struct Kinds {
    means: HashMap<(&'static str, i64, u8), f64>,
    overall: f64,
    /// Each kind's sum and count, and the whole set's, to leave one card out.
    sums: HashMap<(&'static str, i64, u8), (f64, f64)>,
    total: f64,
    n: f64,
}

impl Kinds {
    pub fn new<'f>(established: impl Iterator<Item = (&'f Facts, f64)>) -> Option<Self> {
        let mut sums: HashMap<(&'static str, i64, u8), (f64, f64)> = HashMap::new();
        let (mut total, mut n) = (0.0, 0.0);
        for (f, ix) in established {
            let e = sums.entry(kind_of(f)).or_default();
            e.0 += ix;
            e.1 += 1.0;
            total += ix;
            n += 1.0;
        }
        if n == 0.0 {
            return None;
        }
        let overall = total / n;
        let means = sums.iter().map(|(k, (s, c))| (*k, (s + KIND_PRIOR * overall) / (c + KIND_PRIOR))).collect();
        Some(Self { means, overall, sums, total, n })
    }

    pub fn of(&self, f: &Facts) -> f64 {
        self.means.get(&kind_of(f)).copied().unwrap_or(self.overall)
    }

    /// Its kind's average without the card itself (index `ix`), for a check that rates an
    /// established card from the others: its own rating mustn't feed its estimate.
    pub fn without(&self, f: &Facts, ix: f64) -> f64 {
        if self.n <= 1.0 {
            return self.overall;
        }
        let overall = (self.total - ix) / (self.n - 1.0);
        match self.sums.get(&kind_of(f)) {
            Some((s, c)) => (s - ix + KIND_PRIOR * overall) / (c - 1.0 + KIND_PRIOR),
            None => overall,
        }
    }
}

/// Its look-alikes' rating: their index weighted by closeness to the fourth power, with the
/// card's kind at a small weight.
pub fn lookalikes(nb: &[Near], ix: &dyn Fn(usize) -> f64, kind: f64) -> f64 {
    let (mut num, mut den) = (SHRINK * kind, SHRINK);
    for (s, o) in nb.iter().filter(|(s, _)| *s > 0.0) {
        let w = s.powi(POWER);
        num += w * ix(*o);
        den += w;
    }
    num / den
}

/// The estimate, on the index scale.
pub fn estimate(nb: &[Near], ix: &dyn Fn(usize) -> f64, kind: f64) -> f64 {
    0.5 * lookalikes(nb, ix, kind) + 0.5 * kind
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::rating::alike::{Alike, tests::tutors};

    #[test]
    fn reads_a_card_from_its_near_twin_and_its_kind() {
        let (cards, tags) = tutors();
        let nb = Alike::new(&cards, &tags).closest(1, NEIGHBOURS, &|_| true);
        let ix = |o: usize| [-1.0, -3.0, -0.5, -2.0, -1.5][o];
        let kinds = Kinds::new(cards.iter().enumerate().filter(|(i, _)| *i != 1).map(|(i, f)| (f, ix(i)))).unwrap();
        let est = estimate(&nb, &ix, kinds.of(&cards[1]));
        // Half its near twin's -1.0 (pulled a little to its kind), half its kind's average.
        assert!(est > -1.7 && est < -0.9, "{est}");
        // Left out of its kind, a card's own rating doesn't count: Open the Armory's kind is then
        // Rampant Growth's -1.5 alone, pulled to the average of the other three.
        let all = Kinds::new(cards.iter().enumerate().map(|(i, f)| (f, ix(i)))).unwrap();
        let rest = Kinds::new(cards.iter().enumerate().filter(|(i, _)| *i != 0).map(|(i, f)| (f, ix(i)))).unwrap();
        assert!((all.without(&cards[0], ix(0)) - rest.of(&cards[0])).abs() < 1e-12);
    }
}
