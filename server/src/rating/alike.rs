//! How alike two cards play (docs/card-rating.md, "How alike two cards are"): what the look-alike
//! estimate reads its neighbours from. Closeness runs from 0 to 1: half the role tags two cards
//! share and half the Oracle text, less for a mana value apart and for another card type.
//!
//! - **Role tags** are Scryfall's (`card_tags`), each with the broader tags above it
//!   (`card_tag_parents`), so "tutor-equipment" also counts as "tutor". Tags that say nothing of
//!   what a card does (its cycle, its name, its errata) are left out ([`FAMILIES_OUT`]).
//! - **Text** is runs of one to three words, after writing `~` for the card's own name, dropping
//!   reminder text and writing every colored mana symbol as `{c}`; the card types and a few
//!   subtypes count as words three times over.
//! - Each half weighs a feature by how rare it is (TF-IDF; a tag by the square root of that, so a
//!   card's main job, a common tag, isn't lost behind a rare side one). It is a cosine with the other card's
//!   length counted by its square root only, so a card that does the same thing and something
//!   besides isn't pushed far down for the something.
//! - Times e^(−0.2 × the difference in mana value), and times 0.7 for another card type (an
//!   instant and a sorcery count as one).
//!
//! Measured on 28 Dec 2026 against pairs players matched by hand: of StrictlyBetter's voted
//! better-or-worse pairs, 49% are now in a card's ten closest (39% with v5's closeness), on 500
//! cards the settings weren't chosen on.
//!
//! "Cards like this one" and a deck's fits ([`crate::similar`]) read the same tags and text with
//! [`Alike::for_swaps`], where a tag for how a card does its job counts a quarter of one for what
//! the job is ([`says_how`]). The look-alike estimate doesn't: it wasn't measured with that.

use super::Facts;
use std::collections::hash_map::DefaultHasher;
use std::collections::{HashMap, HashSet};
use std::hash::{Hash, Hasher};

/// How much a role tag's rarity counts: its square root. A card's main job is often a common tag
/// ("removal-creature"), which full weight would put behind a rare side one.
const TAG_RARITY: f64 = 0.5;
/// What another card type leaves of the closeness.
const OTHER_TYPE: f64 = 0.7;
/// What a tag that [`says_how`] counts for in [`Alike::for_swaps`].
const HOW_WEIGHT: f64 = 0.25;

/// How the tags, the text and the mana values make one closeness.
pub struct Mix {
    /// The tags' part; the text has the rest.
    tags: f64,
    /// How far a mana value apart counts against a card.
    mv_decay: f64,
}

/// Half tags, half text: the look-alike estimate and a deck's fits.
pub const EVEN: Mix = Mix { tags: 0.5, mv_decay: 0.2 };
/// For "Cards like this one": mostly the job, as players name the cards they'd swap (docs/card-rating.md).
pub const JOB: Mix = Mix { tags: 0.7, mv_decay: 0.15 };

const TYPE_WORDS: [&str; 13] = ["creature", "artifact", "enchantment", "instant", "sorcery", "land", "planeswalker", "battle", "equipment", "aura", "vehicle", "spacecraft", "saga"];
const MAIN_TYPES: [&str; 8] = ["Land", "Creature", "Planeswalker", "Artifact", "Enchantment", "Instant", "Sorcery", "Battle"];

/// Tag families that say nothing of what a card does: a tag here, or under one here, is left out.
const FAMILIES_OUT: [&str; 20] = [
    "cycle", "draft-signpost", "digital-only-mechanics", "type-errata", "un-design", "card-names", "face-commander", "alt-commander", "staple-with-set-s-mechanic", "deprecated-mechanics",
    "meme", "rules-nightmare", "notorious-templating", "color-break", "cheaper-than-mv", "more-expensive-than-mv", "keyword-errata", "token-errata", "unique-keyword", "mechanical-foreshadow",
];

/// Whether a tag names what a card does, by its own name. Its broader tags are asked too
/// ([`super::load_tags`]).
pub fn says_what_it_does(slug: &str) -> bool {
    !(FAMILIES_OUT.contains(&slug) || ["cycle-", "unique-", "old-", "deprecated"].iter().any(|p| slug.starts_with(p)) || slug.ends_with("-name"))
}

/// Tags for how a card does its job (what it costs, what it gives away, how it's worded or scales)
/// and not what the job is. Cards players swap for one another keep the job's tags and lose these:
/// Swords to Plowshares is a card that exiles a creature before it is one that gains its controller life.
const HOW: [&str; 46] = [
    "drawback", "alternative-cost", "additional-cost", "cost-ignorer", "life-payment", "alternate-cost-life", "phyrexian-mana", "triggered-ability", "activated-ability", "intervening-if-clause",
    "delayed-trigger", "cast-trigger", "cast-trigger-you", "modal", "charm", "command", "multiple-targets", "single-target-instant-sorcery", "swap-removal", "exile-self", "exile-on-resolution",
    "sacrifice-self", "hate-regenerate", "power-matters", "mana-value-matters", "castable-from-nonhand", "castable-from-exile", "castable-from-graveyard", "unexile", "out-of-color-token",
    "opponent-lifegain", "inverted-effects", "flavors-of-vanilla", "french-vanilla", "virtual-french-vanilla", "virtual-vanilla", "cast-on-resolution", "uninspired", "refund", "mini-refund",
    "full-refund", "manaless-value", "repeatable-crime", "synergy-commander", "protects-self", "donate",
];

pub fn says_how(slug: &str) -> bool {
    HOW.contains(&slug) || slug.starts_with("scales-with-") || slug.starts_with("donate-")
}

/// A card's own job: a removal spell that hands its target's controller a land (Path to Exile) is
/// tagged as ramp and a land tutor for it, which it isn't for whoever casts it.
pub fn own_job(tags: &[String]) -> impl Iterator<Item = &String> {
    let gives_land = tags.iter().any(|t| t == "donate-rampant-growth") && tags.iter().any(|t| t.starts_with("removal") || t == "sweeper" || t == "strip-mine");
    tags.iter().filter(move |t| !(gives_land && (["ramp", "land-ramp", "multi-land-ramp"].contains(&t.as_str()) || t.starts_with("tutor"))))
}

fn h(s: &str) -> u64 {
    let mut x = DefaultHasher::new();
    s.hash(&mut x);
    x.finish()
}

/// A card's Oracle text without what differs between two names for one card: its own name as `~`,
/// no reminder text, lower case.
pub fn plain_text(name: &str, text: &str) -> String {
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
    out.to_lowercase()
}

/// A card's Oracle text as the closeness reads it: its [`plain_text`], with colored mana of any
/// color as `{c}`.
pub fn norm_text(name: &str, text: &str) -> String {
    let mut t = plain_text(name, text);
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

/// The front face's main type, by [`MAIN_TYPES`]' order; "Other" for none of them.
pub fn main_type(type_line: &str) -> &'static str {
    let front = type_line.split("//").next().unwrap_or("");
    MAIN_TYPES.iter().find(|t| front.contains(*t)).copied().unwrap_or("Other")
}

/// Every card's features of one sort, weighed, with each feature's cards.
struct Vectors {
    rows: Vec<Vec<(u32, f32)>>,
    norms: Vec<f32>,
    cards: Vec<Vec<(u32, f32)>>,
}

impl Vectors {
    /// Weighs each feature by its rarity among the cards that have any, to the power `rarity`, times
    /// its `part`. One only a single card has can't make two alike, so it is left out.
    fn new(raw: Vec<HashMap<u64, f64>>, rarity: f64, part: impl Fn(u64) -> f64) -> Self {
        let mut seen: HashMap<u64, u32> = HashMap::new();
        for k in raw.iter().flat_map(|v| v.keys()) {
            *seen.entry(*k).or_default() += 1;
        }
        let n = raw.iter().filter(|v| !v.is_empty()).count().max(1) as f64;
        // Numbered in the order cards first have them, by their hash within a card.
        let mut number: HashMap<u64, u32> = HashMap::new();
        let mut cards: Vec<Vec<(u32, f32)>> = Vec::new();
        let mut rows = Vec::with_capacity(raw.len());
        let mut norms = Vec::with_capacity(raw.len());
        for (i, v) in raw.into_iter().enumerate() {
            let mut features: Vec<(u64, f64)> = v.into_iter().filter(|(k, _)| seen[k] > 1).collect();
            features.sort_unstable_by_key(|(k, _)| *k);
            let row: Vec<(u32, f32)> = features
                .into_iter()
                .map(|(k, count)| {
                    let f = *number.entry(k).or_insert_with(|| {
                        cards.push(Vec::new());
                        cards.len() as u32 - 1
                    });
                    let w = ((1.0 + count.ln()) * (n / f64::from(seen[&k])).ln().powf(rarity) * part(k)) as f32;
                    cards[f as usize].push((i as u32, w));
                    (f, w)
                })
                .collect();
            let norm = row.iter().map(|(_, w)| w * w).sum::<f32>().sqrt();
            norms.push(if norm > 0.0 { norm } else { 1.0 });
            rows.push(row);
        }
        Self { rows, norms, cards }
    }

    /// Card `i`'s product with every card.
    fn products(&self, i: usize) -> Vec<f32> {
        let mut out = vec![0.0f32; self.rows.len()];
        for (f, w) in &self.rows[i] {
            for (o, x) in &self.cards[*f as usize] {
                out[*o as usize] += w * x;
            }
        }
        out
    }

    /// How much of card `i` card `o` has: 1 for a card of the same features and length.
    fn share(&self, product: f32, i: usize, o: usize) -> f64 {
        f64::from(product) / (f64::from(self.norms[i]).powf(1.5) * f64::from(self.norms[o]).sqrt())
    }
}

/// One card near another: how close, and its place in the pool.
pub type Near = (f64, usize);

/// Every card of a pool, ready to be compared.
pub struct Alike {
    cmc: Vec<f64>,
    /// The main type, an instant and a sorcery alike.
    kind: Vec<&'static str>,
    text: Vectors,
    tags: Vectors,
    has_tags: Vec<bool>,
}

impl Alike {
    /// `cards` are the pool; `tags` each card's role tags by oracle id ([`super::load_tags`]).
    pub fn new(cards: &[Facts], tags: &HashMap<String, Vec<String>>) -> Self {
        Self::with(cards, |f| tags.get(&f.oracle_id).map(|ts| ts.iter().map(|t| (h(t), 1.0)).collect()).unwrap_or_default(), |_| 1.0)
    }

    /// The same for finding what does a card's job: a tag for how counts less, and only a card's own job counts.
    pub fn for_swaps(cards: &[Facts], tags: &HashMap<String, Vec<String>>) -> Self {
        let how: HashSet<u64> = tags.values().flatten().filter(|t| says_how(t)).map(|t| h(t)).collect();
        Self::with(cards, |f| tags.get(&f.oracle_id).map(|ts| own_job(ts).map(|t| (h(t), 1.0)).collect()).unwrap_or_default(), |t| if how.contains(&t) { HOW_WEIGHT } else { 1.0 })
    }

    fn with(cards: &[Facts], tags_of: impl Fn(&Facts) -> HashMap<u64, f64>, part: impl Fn(u64) -> f64) -> Self {
        let raw_tags: Vec<HashMap<u64, f64>> = cards.iter().map(tags_of).collect();
        Self {
            cmc: cards.iter().map(|f| f.cmc).collect(),
            kind: cards
                .iter()
                .map(|f| match main_type(&f.type_line) {
                    "Sorcery" => "Instant",
                    t => t,
                })
                .collect(),
            has_tags: raw_tags.iter().map(|t| !t.is_empty()).collect(),
            text: Vectors::new(cards.iter().map(|f| text_features(&f.name, &f.text, &f.type_line)).collect(), 1.0, |_| 1.0),
            tags: Vectors::new(raw_tags, TAG_RARITY, part),
        }
    }

    /// Every card that is anything like card `i` and is `allowed`, in no order.
    pub fn near(&self, i: usize, mix: &Mix, allowed: &dyn Fn(usize) -> bool) -> Vec<Near> {
        let (text, tags) = (self.text.products(i), self.tags.products(i));
        (0..self.cmc.len())
            .filter(|&o| o != i && (text[o] > 0.0 || tags[o] > 0.0) && allowed(o))
            .map(|o| {
                let t = self.text.share(text[o], i, o);
                // A card with no tags yet is compared by its text alone.
                let s = if self.has_tags[i] && self.has_tags[o] { mix.tags * self.tags.share(tags[o], i, o) + (1.0 - mix.tags) * t } else { t };
                let s = s * (-mix.mv_decay * (self.cmc[o] - self.cmc[i]).abs()).exp() * if self.kind[o] == self.kind[i] { 1.0 } else { OTHER_TYPE };
                (s.min(1.0), o)
            })
            .collect()
    }

    /// The `n` closest, closest first.
    pub fn closest(&self, i: usize, n: usize, allowed: &dyn Fn(usize) -> bool) -> Vec<Near> {
        let mut out = self.near(i, &EVEN, allowed);
        out.sort_by(|a, b| b.0.total_cmp(&a.0).then(a.1.cmp(&b.1)));
        out.truncate(n);
        out
    }
}

#[cfg(test)]
pub mod tests {
    use super::*;

    #[test]
    fn reads_text_as_the_prototype_did() {
        assert_eq!(
            norm_text("Federation Resupply", "Search your library for an Aura card. (Reminder.) Federation Resupply costs {1}{W}{W/U}."),
            "search your library for an aura card.   ~ costs {1}{c}{c}."
        );
        // Which color the mana is stays in the plain words: it tells one signet from another.
        assert_eq!(plain_text("Azorius Signet", "{1}, {T}: Add {W}{U}. (Reminder.)").trim(), "{1}, {t}: add {w}{u}.");
        assert_eq!(norm_text("Kellan, the Fae-Blooded // Birthright Boon", "Kellan attacks."), "~ attacks.");
        let f = text_features("X", "Draw a card.", "Instant");
        assert!(f.contains_key(&h("t:draw a card")) && f.contains_key(&h("t:a")));
        assert_eq!(f[&h("y:instant")], 3.0);
    }

    fn card(id: &str, text: &str, cmc: f64) -> Facts {
        Facts { oracle_id: id.into(), name: id.to_uppercase(), type_line: "Sorcery".into(), text: text.into(), cmc, rarity: 2, ..Facts::default() }
    }

    fn tagged(tags: &[(&str, &[&str])]) -> HashMap<String, Vec<String>> {
        tags.iter().map(|(id, ts)| (id.to_string(), ts.iter().map(|t| t.to_string()).collect())).collect()
    }

    /// Two near twins (0 and 1), two burn spells and a ramp spell.
    pub fn tutors() -> (Vec<Facts>, HashMap<String, Vec<String>>) {
        let cards = vec![
            card("armory", "Search your library for an Aura or Equipment card, reveal it, put it into your hand, then shuffle.", 2.0),
            card("resupply", "Search your library for an Aura, Equipment or Spacecraft card, reveal it, put it into your hand, then shuffle.", 2.0),
            card("bolt", "Lightning deals 3 damage to any target.", 1.0),
            card("shock", "This deals 2 damage to any target.", 1.0),
            card("growth", "Search your library for a basic land card, put it onto the battlefield tapped, then shuffle.", 2.0),
        ];
        (cards, tagged(&[("armory", &["tutor-equipment"]), ("resupply", &["tutor-equipment"]), ("growth", &["ramp"]), ("bolt", &["burn"]), ("shock", &["burn"])]))
    }

    #[test]
    fn finds_the_card_that_plays_alike() {
        let (cards, tags) = tutors();
        let e = Alike::new(&cards, &tags);
        let nb = e.closest(1, 10, &|_| true);
        assert_eq!(nb[0].1, 0, "{nb:?}");
        assert!(nb[0].0 > 0.5 && nb[0].0 <= 1.0, "{nb:?}");
        // Only allowed cards, and never itself.
        assert!(e.closest(1, 10, &|o| o != 0).iter().all(|(_, o)| *o != 0 && *o != 1));
        assert_eq!(e.closest(1, 1, &|_| true).len(), 1);
    }

    #[test]
    fn a_card_that_does_more_stays_near_and_another_type_or_cost_is_farther() {
        let draw = "Draw two cards.";
        let mut cards = vec![
            card("plain", draw, 2.0),
            card("more", "Draw two cards. You gain 3 life. Create a Treasure token.", 2.0),
            card("costly", draw, 5.0),
            card("body", draw, 2.0),
            card("instant", draw, 2.0),
            card("other", "Destroy target artifact. You gain 3 life. Create a Treasure token.", 2.0),
            card("twin", draw, 2.0),
        ];
        cards[3].type_line = "Creature — Elf".into();
        cards[4].type_line = "Instant".into();
        let e = Alike::new(&cards, &HashMap::new());
        let at = |i: usize, o: usize| e.near(i, &EVEN, &|_| true).into_iter().find(|n| n.1 == o).unwrap().0;
        assert!(at(0, 4) > at(0, 3), "an instant is nearer a sorcery than a creature is");
        assert!(at(0, 6) > at(0, 2), "a mana value apart counts against it");
        // "more" has all of "plain" and other things: nearer to it than "plain" is to "more".
        assert!(at(0, 1) > at(1, 0));
    }

    #[test]
    fn a_swap_goes_by_the_job_before_how_it_is_done() {
        let cards: Vec<Facts> = [("swords", "Exile target creature."), ("path", "Get rid of it."), ("claim", "Break that thing."), ("growth", "Find a land."), ("draw", "Draw two cards."), ("bear", "Nothing.")]
            .into_iter()
            .map(|(id, text)| card(id, text, 1.0))
            .collect();
        let tags = tagged(&[
            ("swords", &["removal", "removal-creature", "opponent-lifegain", "scales-with-power"]),
            ("path", &["removal", "removal-creature", "donate-rampant-growth", "ramp", "tutor-land"]),
            ("claim", &["removal", "removal-artifact", "opponent-lifegain", "scales-with-power"]),
            ("growth", &["ramp", "tutor-land"]),
            ("draw", &["draw"]),
            ("bear", &["removal-artifact"]),
        ]);
        let first = |e: &Alike, i: usize| {
            let mut near = e.near(i, &JOB, &|_| true);
            near.sort_by(|a, b| b.0.total_cmp(&a.0));
            near.into_iter().map(|n| n.1).collect::<Vec<_>>()
        };
        let swaps = Alike::for_swaps(&cards, &tags);
        assert_eq!(first(&swaps, 0)[0], 1, "what it removes, over whose life goes up");
        assert_eq!(first(&Alike::new(&cards, &tags), 0)[0], 2, "the plain measure has it the other way");
        // The land is its target's controller's, so nothing else that finds one is like it.
        assert!(!first(&swaps, 1).contains(&3));
        assert!(first(&swaps, 3).is_empty());
    }

    #[test]
    fn tags_that_dont_say_what_a_card_does_are_left_out() {
        for t in ["cycle-som-spellbomb", "single-english-word-name", "unique-keyword", "old-templating", "meme", "type-errata"] {
            assert!(!says_what_it_does(t), "{t}");
        }
        for t in ["removal", "tutor-equipment", "typal-elf", "name-matters", "lifecycle"] {
            assert!(says_what_it_does(t), "{t}");
        }
    }
}
