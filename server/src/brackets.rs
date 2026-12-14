//! Official Commander Brackets definitions, Game Changer categories, and card-list rule floors
//! from Wizards of the Coast's December 14, 2026 Commander Brackets Beta Update.
//!
//! Source: https://magic.wizards.com/en/news/announcements/commander-brackets-beta-update-december-14-2026
//!
//! Card-list rules are baseline expectations, not a complete bracket assignment: intent, speed,
//! consistency, and pregame conversation still govern where a deck plays. Yama reads Scryfall's
//! `game_changer` flag for membership (so future additions/removals follow card imports) and uses
//! this module for Wizards' five Game Changer categories (which Scryfall does not carry) and for
//! the December 14 bracket rule thresholds.

use crate::deck_checks::Combo;
use serde::Serialize;

/// Date of the Wizards Commander Brackets update reflected by these names, categories, and rules.
pub const BRACKETS_AS_OF: &str = "2026-12-14";

/// Official Commander bracket names (December 14, 2026 update).
pub fn name(bracket: i64) -> &'static str {
    match bracket {
        1 => "Exhibition",
        2 => "Battlecruiser",
        3 => "Clash",
        4 => "High-Power",
        5 => "Unlimited",
        _ => "",
    }
}

/// Wizards' five Game Changer categories (introduced December 14, 2026).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize)]
pub enum GameChangerCategory {
    Disruption,
    Tutors,
    ResourceAdvantage,
    PermanentFastMana,
    ComboPieces,
}

impl GameChangerCategory {
    pub const fn label(self) -> &'static str {
        match self {
            Self::Disruption => "Disruption",
            Self::Tutors => "Tutors",
            Self::ResourceAdvantage => "Resource Advantage",
            Self::PermanentFastMana => "Permanent Fast Mana",
            Self::ComboPieces => "Combo Pieces",
        }
    }
}

/// The 59 Game Changers and their official categories as of December 14, 2026.
/// Front-face names are stored so double-faced cards (`Tergrid, God of Fright // Tergrid's Lantern`)
/// match whether passed as the full Oracle name or the front face.
pub const GAME_CHANGER_CATEGORIES: &[(&str, GameChangerCategory)] = &[
    // Disruption (17)
    ("Aura Shards", GameChangerCategory::Disruption),
    ("Braids, Cabal Minion", GameChangerCategory::Disruption),
    ("Cyclonic Rift", GameChangerCategory::Disruption),
    ("Drannith Magistrate", GameChangerCategory::Disruption),
    ("Farewell", GameChangerCategory::Disruption),
    ("Fierce Guardianship", GameChangerCategory::Disruption),
    ("Force of Will", GameChangerCategory::Disruption),
    ("Glacial Chasm", GameChangerCategory::Disruption),
    ("Grand Arbiter Augustin IV", GameChangerCategory::Disruption),
    ("Humility", GameChangerCategory::Disruption),
    ("Narset, Parter of Veils", GameChangerCategory::Disruption),
    ("Notion Thief", GameChangerCategory::Disruption),
    ("Opposition Agent", GameChangerCategory::Disruption),
    ("Orcish Bowmasters", GameChangerCategory::Disruption),
    ("Teferi's Protection", GameChangerCategory::Disruption),
    ("Tergrid, God of Fright", GameChangerCategory::Disruption),
    ("The Tabernacle at Pendrell Vale", GameChangerCategory::Disruption),
    // Tutors (15)
    ("Crop Rotation", GameChangerCategory::Tutors),
    ("Demonic Consultation", GameChangerCategory::Tutors),
    ("Demonic Tutor", GameChangerCategory::Tutors),
    ("Enlightened Tutor", GameChangerCategory::Tutors),
    ("Entomb", GameChangerCategory::Tutors),
    ("Gamble", GameChangerCategory::Tutors),
    ("Gifts Ungiven", GameChangerCategory::Tutors),
    ("Imperial Seal", GameChangerCategory::Tutors),
    ("Intuition", GameChangerCategory::Tutors),
    ("Mystical Tutor", GameChangerCategory::Tutors),
    ("Natural Order", GameChangerCategory::Tutors),
    ("Survival of the Fittest", GameChangerCategory::Tutors),
    ("Tainted Pact", GameChangerCategory::Tutors),
    ("Vampiric Tutor", GameChangerCategory::Tutors),
    ("Worldly Tutor", GameChangerCategory::Tutors),
    // Resource Advantage (11)
    ("Bolas's Citadel", GameChangerCategory::ResourceAdvantage),
    ("Field of the Dead", GameChangerCategory::ResourceAdvantage),
    ("Griselbrand", GameChangerCategory::ResourceAdvantage),
    ("Jeska's Will", GameChangerCategory::ResourceAdvantage),
    ("Mana Drain", GameChangerCategory::ResourceAdvantage),
    ("Necropotence", GameChangerCategory::ResourceAdvantage),
    ("Rhystic Study", GameChangerCategory::ResourceAdvantage),
    ("Seedborn Muse", GameChangerCategory::ResourceAdvantage),
    ("Smothering Tithe", GameChangerCategory::ResourceAdvantage),
    ("Sylvan Primordial", GameChangerCategory::ResourceAdvantage),
    ("The One Ring", GameChangerCategory::ResourceAdvantage),
    // Permanent Fast Mana (12)
    ("Ancient Tomb", GameChangerCategory::PermanentFastMana),
    ("Chrome Mox", GameChangerCategory::PermanentFastMana),
    ("Gaea's Cradle", GameChangerCategory::PermanentFastMana),
    ("Gemstone Caverns", GameChangerCategory::PermanentFastMana),
    ("Grim Monolith", GameChangerCategory::PermanentFastMana),
    ("Lion's Eye Diamond", GameChangerCategory::PermanentFastMana),
    ("Mana Vault", GameChangerCategory::PermanentFastMana),
    ("Mishra's Workshop", GameChangerCategory::PermanentFastMana),
    ("Mox Amber", GameChangerCategory::PermanentFastMana),
    ("Mox Diamond", GameChangerCategory::PermanentFastMana),
    ("Mox Opal", GameChangerCategory::PermanentFastMana),
    ("Serra's Sanctum", GameChangerCategory::PermanentFastMana),
    // Combo Pieces (4)
    ("Ad Nauseam", GameChangerCategory::ComboPieces),
    ("Displacer Kitten", GameChangerCategory::ComboPieces),
    ("Thassa's Oracle", GameChangerCategory::ComboPieces),
    ("Underworld Breach", GameChangerCategory::ComboPieces),
];

fn front_face(name: &str) -> std::borrow::Cow<'_, str> {
    let front = name.split(" // ").next().unwrap_or(name).trim();
    if front.contains('’') {
        std::borrow::Cow::Owned(front.replace('’', "'"))
    } else {
        std::borrow::Cow::Borrowed(front)
    }
}

/// Wizards' category for a Game Changer card name, or `None` if it isn't in the December 14, 2026
/// category table (for example, a card added in a later update before Yama's table is refreshed).
pub fn game_changer_category(card_name: &str) -> Option<GameChangerCategory> {
    let target = front_face(card_name);
    GAME_CHANGER_CATEGORIES
        .iter()
        .find(|(listed, _)| listed.eq_ignore_ascii_case(&target))
        .map(|(_, cat)| *cat)
}

/// Whether a card name is in Wizards' Permanent Fast Mana Game Changer category.
pub fn is_permanent_fast_mana(card_name: &str) -> bool {
    game_changer_category(card_name) == Some(GameChangerCategory::PermanentFastMana)
}

/// The Permanent Fast Mana Game Changers in `game_changers`, in their given order.
pub fn permanent_fast_mana(game_changers: &[String]) -> Vec<&str> {
    game_changers
        .iter()
        .filter(|name| is_permanent_fast_mana(name))
        .map(String::as_str)
        .collect()
}

/// The least bracket Wizards' December 14, 2026 Game Changer guidelines allow:
/// - 0 Game Changers: Bracket 2 (Battlecruiser)
/// - 1–3 Game Changers, none Permanent Fast Mana: Bracket 3 (Clash)
/// - 1–3 Game Changers with 1–3 Permanent Fast Mana, or 4–6 Game Changers with 0–3 Permanent Fast Mana: Bracket 4 (High-Power)
/// - 7+ Game Changers or 4+ Permanent Fast Mana Game Changers: Bracket 5 (Unlimited)
pub fn game_changer_floor(game_changers: &[String]) -> i64 {
    let total = game_changers.len();
    if total == 0 {
        return 2;
    }
    let fast = permanent_fast_mana(game_changers).len();
    if total > 6 || fast > 3 {
        5
    } else if total > 3 || fast > 0 {
        4
    } else {
        3
    }
}

/// Plain-language summary of the Game Changer guidelines for a deck's flagged Game Changers.
/// Kept in step with `packages/core/src/brackets.ts` (`gameChangerFloorText`).
pub fn game_changer_floor_text(game_changers: &[String]) -> String {
    let total = game_changers.len();
    let fast = permanent_fast_mana(game_changers).len();
    let gc_word = if total == 1 { "Changer" } else { "Changers" };
    if total == 0 {
        return "No Game Changers. That alone doesn't establish a bracket: speed, consistency and combos still matter.".into();
    }
    if total > 6 && fast > 3 {
        return format!(
            "{total} Game {gc_word}, including {fast} Permanent Fast Mana: above Bracket 4's limits of six Game Changers and three Permanent Fast Mana, so Bracket 5 (Unlimited) under the usual guidelines."
        );
    }
    if total > 6 {
        return format!(
            "{total} Game {gc_word}: above Bracket 4's limit of six, so Bracket 5 (Unlimited) under the usual guidelines."
        );
    }
    if fast > 3 {
        return format!(
            "{total} Game {gc_word}, including {fast} Permanent Fast Mana: above Bracket 4's limit of three Permanent Fast Mana Game Changers, so Bracket 5 (Unlimited) under the usual guidelines."
        );
    }
    if total <= 3 && fast == 0 {
        return format!(
            "{total} Game {gc_word}, none from Permanent Fast Mana: within Bracket 3's limit, but the deck may belong higher."
        );
    }
    if total <= 3 {
        return format!(
            "{total} Game {gc_word}, including {fast} Permanent Fast Mana: Bracket 3 allows no fast-mana Game Changers, so Bracket 4 or 5 under the usual guidelines."
        );
    }
    let fast_note = if fast > 0 { format!(", including {fast} Permanent Fast Mana") } else { String::new() };
    format!(
        "{total} Game {gc_word}{fast_note}: within Bracket 4's limit of six (up to three Permanent Fast Mana), so Bracket 4 or 5 under the usual guidelines."
    )
}

/// The least bracket allowed by Wizards' December 14, 2026 card-list rules given a list's flagged
/// Game Changers, mass land denial, extra-turn cards, and known combos:
/// - Mass land denial (card or combo): Bracket 5 (Unlimited)
/// - Any two-card combo (`definitely_two_card`): at least Bracket 4 (High-Power)
/// - More than one extra-turn card, or an extra-turn combo: at least Bracket 4 (High-Power)
/// - Game Changers & Permanent Fast Mana: [`game_changer_floor`]
pub fn rules_floor(game_changers: &[String], mld: &[String], extra_turns: &[String], combos: &[Combo]) -> i64 {
    let mut floor = game_changer_floor(game_changers);
    if !mld.is_empty() || combos.iter().any(|c| c.flags.iter().any(|f| f == "mass land denial")) {
        floor = floor.max(5);
    }
    if extra_turns.len() > 1 || combos.iter().any(|c| c.flags.iter().any(|f| f == "extra turns")) {
        floor = floor.max(4);
    }
    if combos.iter().any(|c| c.definitely_two_card) {
        floor = floor.max(4);
    }
    floor
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashSet;

    fn names(xs: &[&str]) -> Vec<String> {
        xs.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn bracket_names_match_december_2026_update() {
        assert_eq!(
            [1, 2, 3, 4, 5, 0, 6].map(name),
            ["Exhibition", "Battlecruiser", "Clash", "High-Power", "Unlimited", "", ""]
        );
    }

    #[test]
    fn all_59_december_2026_game_changers_are_categorized_uniquely() {
        assert_eq!(GAME_CHANGER_CATEGORIES.len(), 59);
        let unique: HashSet<&str> = GAME_CHANGER_CATEGORIES.iter().map(|(n, _)| *n).collect();
        assert_eq!(unique.len(), 59);
        let count = |cat: GameChangerCategory| GAME_CHANGER_CATEGORIES.iter().filter(|(_, c)| *c == cat).count();
        assert_eq!(count(GameChangerCategory::Disruption), 17);
        assert_eq!(count(GameChangerCategory::Tutors), 15);
        assert_eq!(count(GameChangerCategory::ResourceAdvantage), 11);
        assert_eq!(count(GameChangerCategory::PermanentFastMana), 12);
        assert_eq!(count(GameChangerCategory::ComboPieces), 4);
    }

    #[test]
    fn category_lookup_handles_dfcs_case_and_removed_cards() {
        assert_eq!(game_changer_category("Tergrid, God of Fright // Tergrid's Lantern"), Some(GameChangerCategory::Disruption));
        assert_eq!(game_changer_category("tergrid, god of fright"), Some(GameChangerCategory::Disruption));
        assert_eq!(game_changer_category("Gaea’s Cradle"), Some(GameChangerCategory::PermanentFastMana));
        assert_eq!(game_changer_category("Mox Opal"), Some(GameChangerCategory::PermanentFastMana));
        assert_eq!(game_changer_category("Mox Amber"), Some(GameChangerCategory::PermanentFastMana));
        assert_eq!(game_changer_category("Gemstone Caverns"), Some(GameChangerCategory::PermanentFastMana));
        assert_eq!(game_changer_category("Mana Drain"), Some(GameChangerCategory::ResourceAdvantage));
        assert_eq!(game_changer_category("Griselbrand"), Some(GameChangerCategory::ResourceAdvantage));
        assert_eq!(game_changer_category("Sylvan Primordial"), Some(GameChangerCategory::ResourceAdvantage));
        assert_eq!(game_changer_category("Entomb"), Some(GameChangerCategory::Tutors));
        assert_eq!(game_changer_category("Demonic Consultation"), Some(GameChangerCategory::Tutors));
        assert_eq!(game_changer_category("Tainted Pact"), Some(GameChangerCategory::Tutors));
        assert_eq!(game_changer_category("Displacer Kitten"), Some(GameChangerCategory::ComboPieces));
        // Removed December 14, 2026, plus Sol Ring (explicitly kept off the list).
        for off in ["Biorhythm", "Coalition Victory", "Consecrated Sphinx", "Panoptic Mirror", "Sol Ring"] {
            assert_eq!(game_changer_category(off), None, "{off} should not be categorized");
            assert!(!is_permanent_fast_mana(off));
        }
    }

    #[test]
    fn game_changer_floor_enforces_fast_mana_and_bracket_4_caps() {
        assert_eq!(game_changer_floor(&[]), 2);
        // 1–3 non-fast-mana Game Changers fit Bracket 3.
        assert_eq!(game_changer_floor(&names(&["Rhystic Study"])), 3);
        assert_eq!(game_changer_floor(&names(&["Rhystic Study", "Demonic Tutor", "Mana Drain"])), 3);
        // Even 1 Permanent Fast Mana Game Changer pushes the floor to Bracket 4.
        assert_eq!(game_changer_floor(&names(&["Ancient Tomb"])), 4);
        assert_eq!(game_changer_floor(&names(&["Mox Amber", "Rhystic Study"])), 4);
        // Up to 6 total with up to 3 Permanent Fast Mana fits Bracket 4.
        assert_eq!(
            game_changer_floor(&names(&["Ancient Tomb", "Chrome Mox", "Mox Opal", "Demonic Tutor", "Rhystic Study", "Mana Drain"])),
            4
        );
        // 7+ Game Changers or 4+ Permanent Fast Mana pushes the floor to Bracket 5 (Unlimited).
        assert_eq!(
            game_changer_floor(&names(&["Demonic Tutor", "Vampiric Tutor", "Imperial Seal", "Entomb", "Rhystic Study", "Mana Drain", "The One Ring"])),
            5
        );
        assert_eq!(
            game_changer_floor(&names(&["Ancient Tomb", "Chrome Mox", "Mox Opal", "Mox Amber"])),
            5
        );
    }

    #[test]
    fn rules_floor_covers_mld_two_card_combos_and_extra_turns() {
        let combo = |two: bool, flags: &[&str]| Combo {
            id: "1".into(),
            cards: names(&["A", "B"]),
            templates: vec![],
            results: names(&["Win"]),
            definitely_two_card: two,
            arguably_two_card: two,
            mana_needed: None,
            flags: names(flags),
            bracket_tag: None,
        };
        // One extra-turn card alone fits Brackets 1–3 (0–1 intentional extra turns).
        assert_eq!(rules_floor(&[], &[], &names(&["Time Warp"]), &[]), 2);
        // Two extra-turn cards or an extra-turn combo push to Bracket 4.
        assert_eq!(rules_floor(&[], &[], &names(&["Time Warp", "Temporal Manipulation"]), &[]), 4);
        assert_eq!(rules_floor(&[], &[], &[], &[combo(false, &["extra turns"])]), 4);
        // Any two-card combo pushes to Bracket 4 (no more "after turn 6" exception in Bracket 3).
        assert_eq!(rules_floor(&[], &[], &[], &[combo(true, &[])]), 4);
        // Mass land denial (card or combo) pushes to Bracket 5 (Unlimited).
        assert_eq!(rules_floor(&[], &names(&["Armageddon"]), &[], &[]), 5);
        assert_eq!(rules_floor(&[], &[], &[], &[combo(false, &["mass land denial"])]), 5);
    }

    #[test]
    fn game_changer_floor_text_names_the_limiting_rule() {
        assert!(game_changer_floor_text(&[]).contains("doesn't establish a bracket"));
        assert!(game_changer_floor_text(&names(&["Mana Drain"])).contains("within Bracket 3's limit"));
        assert!(game_changer_floor_text(&names(&["Ancient Tomb"])).contains("Bracket 3 allows no fast-mana Game Changers"));
        assert!(game_changer_floor_text(&names(&["Ancient Tomb", "Demonic Tutor", "Rhystic Study", "Mana Drain"])).contains("within Bracket 4's limit of six"));
        assert!(game_changer_floor_text(&names(&["Ancient Tomb", "Chrome Mox", "Mox Opal", "Mox Amber"])).contains("Bracket 5 (Unlimited)"));
        assert!(game_changer_floor_text(&names(&["A", "B", "C", "D", "E", "F", "G"])).contains("above Bracket 4's limit of six"));
    }
}
