//! What a deck is about, read from its own cards (docs/card-rating.md, "What would fit this deck?").
//!
//! A card's **traits** are its role tags (what it does, not how: [`alike::says_how`] tags are left
//! out), the words of its type line and its keywords. A trait stands out in a deck when more of the
//! deck's cards have it than would in a deck you'd usually meet: the larger of the share of all
//! nonland cards that have it and the average share over the stock precons. The second keeps what
//! every deck plays (ramp, removal, card draw) from reading as what this one is about.
//!
//! For a deck of weight n (each nonland card once, a commander three times) where cards of weight k
//! have a trait whose usual share is u:
//!
//! - lift = ln((k + 10u) / (n + 10) / u), never under 0, and 0 when k is under 2;
//! - the trait's weight = √k × lift²;
//! - a card's score = the weights of its traits, summed, over the square root of how many traits it
//!   has (at least 3), so a card isn't better for having a long list of them.

use crate::rating::{Facts, alike};
use std::collections::{HashMap, HashSet};

/// How many cards a commander counts for.
const LEAD: f64 = 3.0;
/// How many cards of the usual make-up stand beside the deck's own, so a few cards aren't a theme.
const STEADY: f64 = 10.0;
/// A trait on less than this of the deck isn't one of the deck's.
const LEAST: f64 = 2.0;
/// The fewest traits a card is read as having.
const FEW: f64 = 3.0;

/// Every card's traits, and how common each is in general.
pub struct Traits {
    names: Vec<String>,
    of: Vec<Vec<u32>>,
    usual: Vec<f64>,
}

/// How much each trait stands out in one deck, and how many of its cards have it.
pub struct Reading {
    weight: Vec<f64>,
    cards: Vec<u32>,
}

/// One of a deck's traits that a card shares, in words, and how many of the deck's cards have it.
#[derive(Debug, Clone, PartialEq, serde::Serialize)]
pub struct Shared {
    pub what: String,
    pub cards: u32,
}

impl Traits {
    /// `keywords` by oracle id, as Scryfall lists them; `stock` the precons' cards, as places in `cards`.
    pub fn new(cards: &[Facts], tags: &HashMap<String, Vec<String>>, keywords: &HashMap<String, Vec<String>>, stock: &[Vec<usize>]) -> Self {
        let mut names: Vec<String> = Vec::new();
        let mut at: HashMap<String, u32> = HashMap::new();
        let of: Vec<Vec<u32>> = cards
            .iter()
            .map(|f| {
                let tags = tags.get(&f.oracle_id).map(|ts| alike::own_job(ts).filter(|t| !alike::says_how(t)).map(|t| format!("g:{t}")).collect::<Vec<_>>()).unwrap_or_default();
                let types = f.type_line.split(|c: char| !(c.is_ascii_alphabetic() || c == '\'' || c == '-')).filter(|w| !w.is_empty() && *w != "Legendary").map(|w| format!("y:{}", w.to_lowercase()));
                let keywords = keywords.get(&f.oracle_id).into_iter().flatten().map(|k| format!("k:{}", k.to_lowercase()));
                let mut mine: Vec<u32> = tags
                    .into_iter()
                    .chain(types)
                    .chain(keywords)
                    .map(|t| {
                        *at.entry(t).or_insert_with_key(|t| {
                            names.push(t.clone());
                            names.len() as u32 - 1
                        })
                    })
                    .collect();
                mine.sort_unstable();
                mine.dedup();
                mine
            })
            .collect();
        let shares = |cards: &mut dyn Iterator<Item = usize>| -> (Vec<f64>, usize) {
            let (mut have, mut n) = (vec![0.0; names.len()], 0);
            for c in cards {
                n += 1;
                for t in &of[c] {
                    have[*t as usize] += 1.0;
                }
            }
            have.iter_mut().for_each(|h| *h /= n.max(1) as f64);
            (have, n)
        };
        let (mut usual, nonland) = shares(&mut (0..cards.len()).filter(|c| !cards[*c].is_land()));
        // A trait on one card in the whole game would make any deck with it look built around it.
        usual.iter_mut().for_each(|u| *u = u.max(2.0 / nonland.max(1) as f64));
        let mut in_stock = vec![0.0; names.len()];
        let mut decks = 0;
        for deck in stock {
            let deck: HashSet<usize> = deck.iter().copied().filter(|c| !cards[*c].is_land()).collect();
            if deck.is_empty() {
                continue;
            }
            decks += 1;
            for (sum, share) in in_stock.iter_mut().zip(shares(&mut deck.into_iter()).0) {
                *sum += share;
            }
        }
        for (u, sum) in usual.iter_mut().zip(in_stock) {
            *u = u.max(sum / f64::from(decks.max(1)));
        }
        Self { names, of, usual }
    }

    /// What stands out in a deck of these cards (nonland, each once; true for a commander).
    pub fn read(&self, deck: &[(usize, bool)]) -> Reading {
        let (mut k, mut cards, mut n) = (vec![0.0; self.names.len()], vec![0u32; self.names.len()], 0.0);
        for &(c, leads) in deck {
            let w = if leads { LEAD } else { 1.0 };
            n += w;
            for t in &self.of[c] {
                k[*t as usize] += w;
                cards[*t as usize] += 1;
            }
        }
        let weight = k
            .iter()
            .zip(&self.usual)
            .map(|(&k, &u)| {
                if k < LEAST {
                    return 0.0;
                }
                let lift = ((k + STEADY * u) / (n + STEADY) / u).ln().max(0.0);
                k.sqrt() * lift * lift
            })
            .collect();
        Reading { weight, cards }
    }

    /// How much of what the deck is about this card has.
    pub fn score(&self, deck: &Reading, card: usize) -> f64 {
        let mine = &self.of[card];
        mine.iter().map(|t| deck.weight[*t as usize]).sum::<f64>() / (mine.len() as f64).max(FEW).sqrt()
    }

    /// The `most` traits the card shares with the deck that stand out furthest, of those with
    /// words a player would use. A trait only one of its cards has isn't said.
    pub fn shared(&self, deck: &Reading, card: usize, most: usize) -> Vec<Shared> {
        let mut mine: Vec<usize> = self.of[card].iter().map(|t| *t as usize).filter(|t| deck.weight[*t] > 0.0 && deck.cards[*t] >= 2).collect();
        mine.sort_by(|a, b| deck.weight[*b].total_cmp(&deck.weight[*a]).then(self.names[*a].cmp(&self.names[*b])));
        let mut out: Vec<Shared> = Vec::new();
        for t in mine {
            if out.len() == most {
                break;
            }
            let Some(what) = in_words(&self.names[t]) else { continue };
            // "Dinosaur" the type and "typal-dinosaur" the tag are one reason, and so are sacrifice
            // outlets and free sacrifice outlets.
            if out.iter().all(|s| !s.what.contains(&what) && !what.contains(&s.what)) {
                out.push(Shared { what, cards: deck.cards[t] });
            }
        }
        out
    }
}

/// Role tags as players say them. One that isn't here still counts, and isn't given as a reason:
/// Scryfall's slugs are made for searching ("nightveil-theft", "thingfall").
const WORDS: [(&str, &str); 101] = [
    ("anthem", "bigger creatures all round"),
    ("attack-trigger", "attack triggers"),
    ("attacking-matters", "attacking"),
    ("blink", "blinking"),
    ("blood-artist-ability", "draining when creatures die"),
    ("burn-player", "burn"),
    ("buttstrike", "damage by toughness"),
    ("card-types-in-graveyard-matter", "card types in graveyards"),
    ("cards-in-graveyard-matter", "cards in graveyards"),
    ("cast-trigger", "casting triggers"),
    ("charge-counters-matter", "charge counters"),
    ("copy", "copying"),
    ("copy-artifact", "copying artifacts"),
    ("copy-creature", "copying creatures"),
    ("copy-instant", "copying spells"),
    ("copy-sorcery", "copying spells"),
    ("copy-spell", "copying spells"),
    ("cost-reducer-artifact", "cheaper artifacts"),
    ("cost-reducer-creature", "cheaper creatures"),
    ("cost-reducer-enchantment", "cheaper enchantments"),
    ("cost-reducer-instant-sorcery", "cheaper instants and sorceries"),
    ("counter-fuel-energy", "energy"),
    ("counters-matter", "counters"),
    ("creaturefall", "creatures entering"),
    ("death-trigger", "death triggers"),
    ("discard-matters", "discarding"),
    ("discard-outlet", "discarding"),
    ("drain-life", "draining life"),
    ("draw-matters", "drawing cards"),
    ("enchantment-engine", "cards from enchantments"),
    ("enchantmentfall", "enchantments entering"),
    ("energy-generator", "energy"),
    ("evasion", "evasion"),
    ("extra-combat-phase", "extra combats"),
    ("extra-land", "extra land drops"),
    ("extra-untap", "untapping"),
    ("flicker-creature", "blinking"),
    ("force-attacker", "making them attack"),
    ("free-sacrifice-outlet", "free sacrifice outlets"),
    ("gives-castable-from-exile", "casting from exile"),
    ("gives-m1-m1-counters", "-1/-1 counters"),
    ("gives-p1-p1-counters", "+1/+1 counters"),
    ("group-slug", "damage to every opponent"),
    ("impulsive-draw", "casting from exile"),
    ("keyword-anthem", "keywords for the team"),
    ("land-count-matters", "land count"),
    ("landfall", "landfall"),
    ("lands-in-graveyard-matter", "lands in the graveyard"),
    ("lands-matter", "lands"),
    ("leaves-body-behind", "creatures that leave one behind"),
    ("life-loss-matters", "losing life"),
    ("lifegain", "gaining life"),
    ("lifegain-matters", "gaining life"),
    ("loot", "looting"),
    ("low-mana-value-matters", "cheap cards"),
    ("m1-m1-counters-matter", "-1/-1 counters"),
    ("mana-dork", "mana creatures"),
    ("mass-reanimation", "mass reanimation"),
    ("mill", "mill"),
    ("mill-self", "filling your graveyard"),
    ("multi-land-ramp", "land ramp"),
    ("opponent-life-loss-matters", "opponents losing life"),
    ("opponent-loses-life", "opponents losing life"),
    ("p1-p1-counters-matter", "+1/+1 counters"),
    ("pillowfort", "pillow fort"),
    ("play-additional-land", "extra land drops"),
    ("power-boost-to-all", "bigger creatures all round"),
    ("power-matters", "high power"),
    ("quick-equip", "cheap equipping"),
    ("reanimate", "reanimation"),
    ("reanimate-creature", "reanimation"),
    ("reanimate-land", "lands from the graveyard"),
    ("recursion", "getting cards back"),
    ("recursion-artifact", "getting artifacts back"),
    ("recursion-creature", "getting creatures back"),
    ("recursion-land", "lands from the graveyard"),
    ("repeatable-artifact-tokens", "artifact tokens"),
    ("repeatable-creature-tokens", "creature tokens"),
    ("repeatable-enchantment-tokens", "enchantment tokens"),
    ("repeatable-lifegain", "gaining life"),
    ("repeatable-p1-p1-counters", "+1/+1 counters"),
    ("repeatable-proliferate", "proliferate"),
    ("repeatable-token-generator", "tokens"),
    ("repeatable-treasures", "Treasures"),
    ("sacrifice-matters", "sacrificing"),
    ("sacrifice-outlet", "sacrifice outlets"),
    ("sacrifice-outlet-artifact", "sacrificing artifacts"),
    ("sacrifice-outlet-creature", "sacrifice outlets"),
    ("sacrifice-outlet-land", "sacrificing lands"),
    ("second-draw-matters", "a second draw each turn"),
    ("tap-outlet", "tapping creatures"),
    ("tax", "taxing opponents"),
    ("tax-attack", "taxing attacks"),
    ("temporary-token", "temporary tokens"),
    ("theft", "taking opponents' cards"),
    ("theft-cast", "casting opponents' cards"),
    ("token-increaser", "more tokens"),
    ("toughness-boost-to-all", "bigger creatures all round"),
    ("toughness-matters", "high toughness"),
    ("trigger-doubler", "doubled triggers"),
    ("undergrowth", "creatures in graveyards"),
];

/// Keywords nearly any deck has some of, that say little on their own.
const PLAIN_KEYWORDS: [&str; 9] = ["enchant", "equip", "fight", "scry", "treasure", "food", "clue", "transform", "surveil"];
/// Type words that aren't a kind of creature, or of anything a deck gathers.
const PLAIN_TYPES: [&str; 14] = ["creature", "artifact", "enchantment", "instant", "sorcery", "land", "planeswalker", "battle", "kindred", "tribal", "basic", "snow", "world", "human"];

/// A trait as a player would say it; None for one that would only puzzle.
fn in_words(name: &str) -> Option<String> {
    let (sort, slug) = name.split_once(':')?;
    let plain = slug.replace('-', " ");
    match sort {
        "y" => match slug {
            "aura" | "saga" | "vehicle" => Some(format!("{}s", capital(slug))),
            _ => (!PLAIN_TYPES.contains(&slug)).then(|| capital(slug)),
        },
        "k" => (!PLAIN_KEYWORDS.contains(&slug)).then(|| slug.to_string()),
        _ => match (slug.strip_prefix("typal-"), slug.strip_prefix("synergy-")) {
            // "typal-choose", "typal-creature" and the like name no kind of creature.
            (Some(kind), _) => (!["choose", "creature", "legendary-creature", "coupling", "coupling-distinct", "share", "exclusion", "non-share", "outlaw", "party"].contains(&kind) && !kind.starts_with("non-")).then(|| capital(kind)),
            (_, Some("instant" | "sorcery" | "instant-sorcery")) => Some("instants and sorceries".into()),
            (_, Some("land-graveyard")) => Some("lands in the graveyard".into()),
            (_, Some("graveyard-cast")) => Some("casting from the graveyard".into()),
            (_, Some("exile-cast")) => Some("casting from exile".into()),
            (_, Some("artifact" | "aura" | "colorless" | "enchantment" | "historic" | "noncreature" | "planeswalker" | "token" | "treasure" | "vehicle" | "saga")) => Some(match slug {
                "synergy-colorless" => "colorless cards".into(),
                "synergy-noncreature" => "noncreature spells".into(),
                "synergy-historic" => "historic cards".into(),
                "synergy-aura" | "synergy-treasure" | "synergy-vehicle" | "synergy-saga" => format!("{}s", capital(&slug["synergy-".len()..])),
                _ => format!("{}s", &slug["synergy-".len()..]),
            }),
            (_, Some("equipment")) => Some("Equipment".into()),
            (_, Some("artifact-creature")) => Some("artifact creatures".into()),
            (_, Some("token-creature")) => Some("creature tokens".into()),
            (_, Some("legendary")) => Some("legendary cards".into()),
            (_, Some("food" | "clue" | "desert")) => Some(format!("{}s", capital(&plain["synergy ".len()..]))),
            _ => WORDS.iter().find(|(tag, _)| *tag == slug).map(|(_, words)| (*words).to_string()),
        },
    }
}

fn capital(word: &str) -> String {
    let mut c = word.chars();
    c.next().map(|f| f.to_uppercase().collect::<String>() + c.as_str()).unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn card(id: &str, type_line: &str) -> Facts {
        Facts { oracle_id: id.into(), name: id.into(), type_line: type_line.into(), ..Facts::default() }
    }

    fn tagged(tags: &[(&str, &[&str])]) -> HashMap<String, Vec<String>> {
        tags.iter().map(|(id, ts)| (id.to_string(), ts.iter().map(|t| t.to_string()).collect())).collect()
    }

    /// Twenty cards nobody asks about, then the ones a test names.
    fn pool(named: &[(&str, &str)]) -> Vec<Facts> {
        (0..20).map(|i| card(&format!("plain{i}"), "Creature — Bear")).chain(named.iter().map(|(id, t)| card(id, t))).collect()
    }

    #[test]
    fn a_deck_is_about_what_it_has_more_of_than_other_decks() {
        let cards = pool(&[("elf1", "Creature — Elf"), ("elf2", "Creature — Elf"), ("rock1", "Artifact"), ("rock2", "Artifact"), ("elf3", "Creature — Elf"), ("rock3", "Artifact"), ("forest", "Land")]);
        let tags = tagged(&[("rock1", &["mana-rock"]), ("rock2", &["mana-rock"]), ("rock3", &["mana-rock"]), ("elf1", &["drawback"])]);
        // Every stock deck is half mana rocks, so two of them say nothing of a deck.
        let stock = vec![vec![22, 23, 0, 1], vec![22, 23, 2, 3, 26], vec![]];
        let t = Traits::new(&cards, &tags, &HashMap::new(), &stock);
        let deck = t.read(&[(20, false), (21, false), (22, false), (23, false)]);
        assert!(t.score(&deck, 24) > 0.0, "a third Elf");
        assert!(t.score(&deck, 25) < t.score(&deck, 24) / 100.0, "a third rock");
        assert!(t.score(&deck, 0) < t.score(&deck, 24) / 100.0, "a Bear");
        assert_eq!(t.shared(&deck, 24, 2), [Shared { what: "Elf".into(), cards: 2 }]);
        // One Elf isn't a theme, unless it leads.
        assert!(t.score(&t.read(&[(20, false), (0, false)]), 24) < 0.01);
        assert!(t.score(&t.read(&[(20, true), (0, false)]), 24) > 0.1);
        assert!(!t.names.contains(&"g:drawback".to_string()), "how a card is worded isn't what a deck is about");
        // Nothing to read, nothing to say.
        assert_eq!(t.score(&t.read(&[]), 24), 0.0);
    }

    #[test]
    fn a_long_list_of_traits_is_no_better_than_the_one_that_counts() {
        let cards = pool(&[("a", "Creature — Elf"), ("b", "Creature — Elf"), ("short", "Creature — Elf"), ("long", "Creature — Elf Druid Wizard Rogue Pirate Cat")]);
        let t = Traits::new(&cards, &HashMap::new(), &HashMap::new(), &[]);
        let deck = t.read(&[(20, false), (21, false)]);
        assert!(t.score(&deck, 22) > t.score(&deck, 23));
    }

    #[test]
    fn reasons_are_words_a_player_would_use_and_said_once() {
        let cards = pool(&[("a", "Creature — Dinosaur"), ("b", "Creature — Dinosaur"), ("c", "Creature — Dinosaur")]);
        let tags = tagged(&[("a", &["typal-dinosaur", "thingfall"]), ("b", &["typal-dinosaur", "thingfall"]), ("c", &["typal-dinosaur", "thingfall"])]);
        let keywords = HashMap::from([("a".to_string(), vec!["Enrage".to_string()]), ("b".into(), vec!["Enrage".into()]), ("c".into(), vec!["Enrage".into()])]);
        let t = Traits::new(&cards, &tags, &keywords, &[]);
        let deck = t.read(&[(20, true), (21, false)]);
        let mut said: Vec<String> = t.shared(&deck, 22, 5).into_iter().map(|s| s.what).collect();
        said.sort();
        assert_eq!(said, ["Dinosaur", "enrage"]);
        for (name, words) in [("g:synergy-equipment", Some("Equipment")), ("g:synergy-aura", Some("Auras")), ("g:synergy-artifact", Some("artifacts")), ("g:typal-choose", None), ("g:typal-non-human", None), ("y:creature", None), ("g:recursion-land", Some("lands from the graveyard")), ("k:equip", None), ("nothing", None)] {
            assert_eq!(in_words(name).as_deref(), words, "{name}");
        }
        assert!(WORDS.windows(2).all(|w| w[0].0 < w[1].0), "in order, each once");
    }
}
