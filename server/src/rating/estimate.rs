//! The look-alike estimate (docs/card-rating.md, "The estimate"; the plan's "New cards: rated by
//! what they play like", ported from its prototype `near.py`): what a card would rate, read from
//! the established cards (first printed two years or more before today) that play most like it,
//! and from cards of its kind. It rates a card before it has an EDHREC rank (one not out yet, or
//! just out), and goes into the new-card lines in a card's first weeks.
//!
//! - **Closeness** is half how many of Scryfall's role tags two cards share and half how much
//!   Oracle text they share, times e^(−¼ × the difference in mana value). Both halves are cosines
//!   of TF-IDF vectors, so rarer features count for more. Text features are runs of one to three
//!   words, after writing `~` for the card's own name, dropping reminder text and writing every
//!   colored mana symbol as `{c}`; the card types and a few subtypes count as words three times
//!   over. A tag on more than 4,000 cards or a run in more than 1,500 doesn't make two cards
//!   close. A card without tags (or a look-alike without them) is compared by text alone.
//! - **Its kind's rating:** the average rating index of established cards of the same main type,
//!   mana value (6 and up together) and rarest printing, pulled toward the average of all of them
//!   as if each kind had five more cards at that average.
//! - **Its look-alikes' rating:** the ten closest, each weighted by closeness to the fourth power,
//!   plus its kind's rating at a weight of 0.02.
//! - **Estimate** = half its look-alikes' rating + half its kind's rating, on the index scale.
//!
//! Measured in the plan on cards first printed 6 to 18 months before, rated only from cards two
//! years older (as on their release day): rank correlation 0.70 with their rating since, and 0.85
//! on picking the ones that became Playable. `yama-server card-rating-eval` prints the same checks.

use super::Facts;
use std::collections::hash_map::DefaultHasher;
use std::collections::{HashMap, HashSet};
use std::hash::{Hash, Hasher};

/// How many look-alikes, and how far a mana value apart counts against one.
const NEIGHBOURS: usize = 10;
const MV_DECAY: f64 = 0.25;
/// Half tags, half text.
const ALPHA: f64 = 0.5;
/// Features this common don't make two cards close.
const TEXT_MAX_DF: u32 = 1500;
const TAG_MAX_DF: u32 = 4000;
/// Look-alikes weigh by closeness to this power.
const POWER: i32 = 4;
/// The pull toward the card's kind among its look-alikes.
const SHRINK: f64 = 0.02;
/// Pseudo-cards at the overall average in each kind.
const KIND_PRIOR: f64 = 5.0;
/// Established: first printed this many days before today.
pub const ESTABLISHED_DAYS: i64 = 730;
/// A look-alike this close is named ("plays like Open the Armory").
pub const NAMED_CLOSENESS: f64 = 0.25;

const TYPE_WORDS: [&str; 13] = ["creature", "artifact", "enchantment", "instant", "sorcery", "land", "planeswalker", "battle", "equipment", "aura", "vehicle", "spacecraft", "saga"];
const MAIN_TYPES: [&str; 8] = ["Land", "Creature", "Planeswalker", "Artifact", "Enchantment", "Instant", "Sorcery", "Battle"];

fn h(s: &str) -> u64 {
    let mut x = DefaultHasher::new();
    s.hash(&mut x);
    x.finish()
}

/// A card's Oracle text as the closeness reads it: its own name as `~`, no reminder text,
/// lower case, colored mana as `{c}`.
pub fn norm_text(name: &str, text: &str) -> String {
    let mut t = text.to_string();
    for face in name.split(" // ") {
        if face.is_empty() {
            continue;
        }
        t = t.replace(face, "~");
        if let Some((short, _)) = face.split_once(',') {
            t = t.replace(short, "~");
        }
    }
    // Reminder text, in parentheses.
    let mut out = String::with_capacity(t.len());
    let mut depth = 0;
    for c in t.chars() {
        match c {
            '(' => {
                depth += 1;
                out.push(' ');
            }
            ')' if depth > 0 => depth -= 1,
            _ if depth > 0 => {}
            _ => out.push(c),
        }
    }
    let mut t = out.to_lowercase();
    for a in ['w', 'u', 'b', 'r', 'g'] {
        for b in ['w', 'u', 'b', 'r', 'g', 'p'] {
            t = t.replace(&format!("{{{a}/{b}}}"), "{c}");
        }
        t = t.replace(&format!("{{{a}}}"), "{c}");
    }
    t
}

fn word_char(c: char) -> bool {
    c.is_ascii_lowercase() || c.is_ascii_digit() || "+/~{}-'".contains(c)
}

/// A card's text features with their counts: runs of one to three words within a line or
/// sentence, and its main face's types three times over.
pub fn text_features(name: &str, text: &str, type_line: &str) -> HashMap<u64, f64> {
    let mut out: HashMap<u64, f64> = HashMap::new();
    let t = norm_text(name, text);
    for line in t.split(['\n', '.']) {
        let words: Vec<&str> = line.split(|c: char| !word_char(c)).filter(|w| !w.is_empty()).collect();
        for n in 1..=3 {
            for w in words.windows(n) {
                *out.entry(h(&format!("t:{}", w.join(" ")))).or_default() += 1.0;
            }
        }
    }
    let main = type_line.split("//").next().unwrap_or("").to_lowercase();
    for tok in main.split(|c: char| !c.is_ascii_lowercase()).filter(|w| TYPE_WORDS.contains(w)) {
        *out.entry(h(&format!("y:{tok}"))).or_default() += 3.0;
    }
    out
}

/// TF-IDF vectors, unit length, over features seen on more than one card; and each feature's
/// card count.
fn idf(raw: &[HashMap<u64, f64>]) -> (Vec<Vec<(u64, f64)>>, HashMap<u64, u32>) {
    let mut df: HashMap<u64, u32> = HashMap::new();
    for v in raw {
        for k in v.keys() {
            *df.entry(*k).or_default() += 1;
        }
    }
    let n = raw.len().max(1) as f64;
    let vecs = raw
        .iter()
        .map(|v| {
            let mut vec: Vec<(u64, f64)> = v.iter().filter(|(k, _)| df[*k] > 1).map(|(k, c)| (*k, (1.0 + c.ln()) * (n / df[k] as f64).ln())).collect();
            let norm = vec.iter().map(|(_, x)| x * x).sum::<f64>().sqrt();
            if norm > 0.0 {
                for e in &mut vec {
                    e.1 /= norm;
                }
            }
            vec
        })
        .collect();
    (vecs, df)
}

fn main_type(type_line: &str) -> &'static str {
    let front = type_line.split("//").next().unwrap_or("");
    MAIN_TYPES.iter().find(|t| front.contains(*t)).copied().unwrap_or("Other")
}

/// A card's kind: main type, mana value (6 and up together) and rarest printing.
pub fn kind_of(f: &Facts) -> (&'static str, i64, u8) {
    (main_type(&f.type_line), (f.cmc.max(0.0) as i64).min(6), f.rarity)
}

/// One look-alike: closeness and the card's index in the pool.
pub type Near = (f64, usize);

/// Everything the estimate needs, built once per rebuild.
pub struct Estimator<'a> {
    cards: &'a [Facts],
    text: Vec<Vec<(u64, f64)>>,
    tags: Vec<Vec<(u64, f64)>>,
    has_tags: Vec<bool>,
    inv_text: HashMap<u64, Vec<(usize, f64)>>,
    inv_tags: HashMap<u64, Vec<(usize, f64)>>,
}

impl<'a> Estimator<'a> {
    /// `cards` are the pool (every card that may be a look-alike or be estimated); `tags` each
    /// card's role tags by oracle id.
    pub fn new(cards: &'a [Facts], tags: &HashMap<String, Vec<String>>) -> Self {
        let raw_text: Vec<HashMap<u64, f64>> = cards.iter().map(|f| text_features(&f.name, &f.text, &f.type_line)).collect();
        let raw_tags: Vec<HashMap<u64, f64>> = cards.iter().map(|f| tags.get(&f.oracle_id).map(|ts| ts.iter().map(|t| (h(t), 1.0)).collect()).unwrap_or_default()).collect();
        let has_tags: Vec<bool> = raw_tags.iter().map(|t| !t.is_empty()).collect();
        let (text, tdf) = idf(&raw_text);
        // The tags' document frequency counts only the cards with tags, as the prototype did.
        let tagged: Vec<HashMap<u64, f64>> = raw_tags.iter().filter(|t| !t.is_empty()).cloned().collect();
        let (_, gdf) = idf(&tagged);
        let n_tagged = tagged.len().max(1) as f64;
        let tag_vecs: Vec<Vec<(u64, f64)>> = raw_tags
            .iter()
            .map(|v| {
                let mut vec: Vec<(u64, f64)> = v.keys().filter(|k| gdf.get(*k).is_some_and(|d| *d > 1)).map(|k| (*k, (n_tagged / gdf[k] as f64).ln())).collect();
                let norm = vec.iter().map(|(_, x)| x * x).sum::<f64>().sqrt();
                if norm > 0.0 {
                    for e in &mut vec {
                        e.1 /= norm;
                    }
                }
                vec
            })
            .collect();
        let index = |vecs: &[Vec<(u64, f64)>], df: &HashMap<u64, u32>, max: u32| {
            let mut inv: HashMap<u64, Vec<(usize, f64)>> = HashMap::new();
            for (i, v) in vecs.iter().enumerate() {
                for (k, x) in v {
                    if df.get(k).is_some_and(|d| *d <= max) {
                        inv.entry(*k).or_default().push((i, *x));
                    }
                }
            }
            inv
        };
        let inv_text = index(&text, &tdf, TEXT_MAX_DF);
        let inv_tags = index(&tag_vecs, &gdf, TAG_MAX_DF);
        Self { cards, text, tags: tag_vecs, has_tags, inv_text, inv_tags }
    }

    /// The closest cards to card `i` among `allowed`, closest first.
    pub fn neighbours(&self, i: usize, allowed: &dyn Fn(usize) -> bool) -> Vec<Near> {
        let mut acc_t: HashMap<usize, f64> = HashMap::new();
        let mut acc_g: HashMap<usize, f64> = HashMap::new();
        for (k, x) in &self.text[i] {
            for (o, y) in self.inv_text.get(k).into_iter().flatten() {
                *acc_t.entry(*o).or_default() += x * y;
            }
        }
        for (k, x) in &self.tags[i] {
            for (o, y) in self.inv_tags.get(k).into_iter().flatten() {
                *acc_g.entry(*o).or_default() += x * y;
            }
        }
        let me = &self.cards[i];
        let mut out: Vec<Near> = acc_t
            .keys()
            .chain(acc_g.keys())
            .copied()
            .collect::<HashSet<usize>>()
            .into_iter()
            .filter(|o| *o != i && allowed(*o))
            .map(|o| {
                let t = acc_t.get(&o).copied().unwrap_or(0.0);
                let s = if self.has_tags[i] && self.has_tags[o] { ALPHA * acc_g.get(&o).copied().unwrap_or(0.0) + (1.0 - ALPHA) * t } else { t };
                (s * (-MV_DECAY * (self.cards[o].cmc - me.cmc).abs()).exp(), o)
            })
            .collect();
        out.sort_by(|a, b| b.0.total_cmp(&a.0).then(a.1.cmp(&b.1)));
        out.truncate(NEIGHBOURS);
        out
    }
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

    #[test]
    fn reads_text_as_the_prototype_did() {
        assert_eq!(
            norm_text("Federation Resupply", "Search your library for an Aura card. (Reminder.) Federation Resupply costs {1}{W}{W/U}."),
            "search your library for an aura card.   ~ costs {1}{c}{c}."
        );
        assert_eq!(norm_text("Kellan, the Fae-Blooded // Birthright Boon", "Kellan attacks."), "~ attacks.");
        let f = text_features("X", "Draw a card.", "Instant");
        assert!(f.contains_key(&h("t:draw a card")) && f.contains_key(&h("t:a")));
        assert_eq!(f[&h("y:instant")], 3.0);
    }

    fn card(id: &str, text: &str, cmc: f64) -> Facts {
        Facts { oracle_id: id.into(), name: id.to_uppercase(), type_line: "Sorcery".into(), text: text.into(), cmc, rarity: 2, ..Facts::default() }
    }

    #[test]
    fn finds_the_card_that_plays_alike() {
        let cards = vec![
            card("armory", "Search your library for an Aura or Equipment card, reveal it, put it into your hand, then shuffle.", 2.0),
            card("resupply", "Search your library for an Aura, Equipment or Spacecraft card, reveal it, put it into your hand, then shuffle.", 2.0),
            card("bolt", "Lightning deals 3 damage to any target.", 1.0),
            card("shock", "This deals 2 damage to any target.", 1.0),
            card("growth", "Search your library for a basic land card, put it onto the battlefield tapped, then shuffle.", 2.0),
        ];
        let mut tags = HashMap::new();
        for (id, t) in [("armory", "tutor-equipment"), ("resupply", "tutor-equipment"), ("growth", "ramp"), ("bolt", "burn"), ("shock", "burn")] {
            tags.insert(id.to_string(), vec![t.to_string()]);
        }
        let e = Estimator::new(&cards, &tags);
        let nb = e.neighbours(1, &|_| true);
        assert_eq!(nb[0].1, 0, "{nb:?}");
        assert!(nb[0].0 > 0.5);
        // Only allowed cards, and never itself.
        assert!(e.neighbours(1, &|o| o != 0).iter().all(|(_, o)| *o != 0 && *o != 1));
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
