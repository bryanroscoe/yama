//! What a card rates in the decks its theme is for (docs/card-rating.md, "In its theme").
//!
//! The rating asks how many of the decks that could run a card do. A card for one kind of deck
//! (Lord of the Unreal, for Illusions) reads low there however good it is in that deck. So a card
//! whose role tags name a theme ("typal-elf", "synergy-equipment") also gets a rating read partly
//! against that theme's decks: the share of reported games whose commander has the same tag and
//! could run the card.
//!
//! lift = log10(color share ÷ (theme share + 0.004)), from the broadest of the card's themes,
//! never under 0 nor past every one of those decks running it. Theme index = index + 0.3 × lift.
//!
//! It stands beside the rating, never in it: it found the cards Bryan's plans add among the ones
//! they cut better (0.930 against 0.915, 28 Dec 2026), and cEDH's cards and Game Changers worse.

use super::{Terms, identity_bits};
use std::collections::{HashMap, HashSet};

const WEIGHT: f64 = 0.3;
/// Keeps a theme hardly anyone reports from lifting its cards without end.
const PRIOR: f64 = 0.004;
/// Themes too wide or too vague to be a kind of deck: any creature, colors, basic lands.
const NOT_A_DECK: [&str; 29] = [
    "typal-creature", "typal-legendary-creature", "typal-coupling", "typal-coupling-distinct", "typal-choose", "typal-share", "typal-exclusion", "typal-non-share",
    "synergy-commander", "synergy-token-creature", "synergy-low-power", "synergy-target", "synergy-activated-ability", "synergy-tapped", "synergy-basic",
    "synergy-color-choose", "synergy-color-share", "synergy-color-each", "synergy-multicolor", "synergy-white", "synergy-blue", "synergy-black", "synergy-red", "synergy-green",
    "synergy-plains", "synergy-island", "synergy-swamp", "synergy-mountain", "synergy-forest",
];

fn is_theme(tag: &str) -> bool {
    (tag.starts_with("typal-") || tag.starts_with("synergy-")) && !NOT_A_DECK.contains(&tag)
}

/// One commander's (or pair's) reported games.
#[derive(Debug, Clone)]
pub struct Commander {
    pub oracle_ids: Vec<String>,
    pub identity: u8,
    pub games: u64,
}

/// How often each theme's decks are played, by commander color identity.
#[derive(Debug, Default)]
pub struct Themes {
    games: HashMap<String, [u64; 32]>,
    total: u64,
}

impl Themes {
    pub fn new(commanders: &[Commander], tags: &HashMap<String, Vec<String>>) -> Self {
        let mut out = Self::default();
        for c in commanders {
            out.total += c.games;
            let themes: HashSet<&String> = c.oracle_ids.iter().filter_map(|id| tags.get(id)).flatten().filter(|t| is_theme(t)).collect();
            for t in themes {
                out.games.entry(t.clone()).or_insert([0; 32])[c.identity as usize & 31] += c.games;
            }
        }
        out
    }

    /// The share of games by a commander of this theme that could run a card of `identity`.
    fn share(&self, theme: &str, identity: u8) -> f64 {
        let Some(by) = self.games.get(theme).filter(|_| self.total > 0) else { return 0.0 };
        by.iter().enumerate().filter(|(i, _)| *i as u8 & identity == identity).map(|(_, g)| *g).sum::<u64>() as f64 / self.total as f64
    }

    /// The card's theme and what being rated in it adds to its index. The broadest of its themes
    /// is read, the most cautious choice; none when no reported commander shares one.
    pub fn lift(&self, tags: &[String], identity: u8, color_share: f64, terms: &Terms) -> Option<(String, f64)> {
        let (theme, share) = tags
            .iter()
            .filter(|t| is_theme(t))
            .map(|t| (t, self.share(t, identity)))
            .filter(|(_, s)| *s > 0.0)
            .max_by(|a, b| a.1.total_cmp(&b.1).then(b.0.cmp(a.0)))?;
        let lift = (color_share / (share + PRIOR)).log10().min(-terms.play);
        (lift > 0.0).then(|| (theme.clone(), WEIGHT * lift))
    }
}

/// A theme as people say it: "Elf decks", "equipment decks".
pub fn decks_words(theme: &str) -> String {
    let words = |s: &str| s.replace('-', " ");
    if let Some(kind) = theme.strip_prefix("typal-") {
        let mut c = kind.chars();
        let first = c.next().map(|f| f.to_uppercase().collect::<String>()).unwrap_or_default();
        return format!("{first}{} decks", words(c.as_str()));
    }
    match theme.strip_prefix("synergy-").unwrap_or(theme) {
        "graveyard-cast" => "cast-from-the-graveyard decks".into(),
        "exile-cast" => "cast-from-exile decks".into(),
        "library-cast" => "cast-from-the-library decks".into(),
        "land-graveyard" => "lands-in-the-graveyard decks".into(),
        "blocker" | "blocker-self" => "blocking decks".into(),
        "legendary" => "legends decks".into(),
        "solo-attack" => "attack-alone decks".into(),
        "1-1" => "1/1 creature decks".into(),
        "dice" => "dice-rolling decks".into(),
        other => format!("{} decks", words(other)),
    }
}

/// Commander color identity as the ranking writes it ("WUB") for [`Commander`].
pub fn commander(key: &str, identity: &str, games: u64) -> Commander {
    Commander { oracle_ids: key.split('+').map(str::to_string).collect(), identity: identity_bits(identity), games }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::rating::terms;

    fn tags(of: &[(&str, &[&str])]) -> HashMap<String, Vec<String>> {
        of.iter().map(|(id, ts)| (id.to_string(), ts.iter().map(|t| t.to_string()).collect())).collect()
    }

    #[test]
    fn a_card_for_one_kind_of_deck_is_lifted_and_a_card_for_any_isnt() {
        let t = tags(&[
            ("elf-lord", &["typal-elf", "synergy-green"]),
            ("artificer", &["synergy-artifact"]),
            ("anyone", &["typal-creature"]),
            ("pair-a", &["typal-elf"]),
            ("pair-b", &["typal-elf"]),
        ]);
        let games = [commander("elf-lord", "G", 20), commander("artificer", "UR", 300), commander("anyone", "WUBRG", 670), commander("pair-a+pair-b", "BG", 10)];
        let themes = Themes::new(&games, &t);
        // Both halves of a pair have the tag: its games count once.
        assert_eq!(themes.share("typal-elf", identity_bits("G")), 0.03);
        assert_eq!(themes.share("typal-elf", identity_bits("BG")), 0.01);
        let green = 0.5;
        let own = terms(12_000, green, 1.0, Some(0.5), 0, 0, false);
        let (theme, lift) = themes.lift(&["typal-elf".into(), "synergy-green".into()], identity_bits("G"), green, &own).unwrap();
        assert_eq!(theme, "typal-elf");
        assert!((lift - 0.3 * (0.5f64 / 0.034).log10()).abs() < 1e-9, "{lift}");
        // The broadest theme is read, not the narrowest.
        let (theme, less) = themes.lift(&["typal-elf".into(), "synergy-artifact".into()], identity_bits(""), 1.0, &own).unwrap();
        assert_eq!(theme, "synergy-artifact");
        assert!(less < 0.3 * (1.0f64 / 0.034).log10());
        // No theme, one that isn't a kind of deck, or one no reported commander has.
        for t in [vec![], vec!["removal".to_string()], vec!["typal-creature".into()], vec!["synergy-green".into()], vec!["typal-myr".into()]] {
            assert_eq!(themes.lift(&t, 0, 1.0, &own), None, "{t:?}");
        }
        // Already in every deck of its colors: nothing to add.
        let everywhere = terms(1, 0.05, 1.0, None, 0, 0, false);
        assert_eq!(themes.lift(&["typal-elf".into()], identity_bits("G"), 0.05, &everywhere), None);
        assert_eq!(Themes::default().lift(&["typal-elf".into()], 0, 1.0, &own), None);
    }

    #[test]
    fn themes_read_as_people_say_them() {
        assert_eq!(decks_words("typal-elf"), "Elf decks");
        assert_eq!(decks_words("typal-non-human"), "Non human decks");
        assert_eq!(decks_words("synergy-equipment"), "equipment decks");
        assert_eq!(decks_words("synergy-artifact-creature"), "artifact creature decks");
        assert_eq!(decks_words("synergy-exile-cast"), "cast-from-exile decks");
    }
}
