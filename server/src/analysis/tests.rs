//! The Rust analysis must reproduce the calibration prototype's numbers (cases.json: per-card
//! points, land quality and six whole decks), plus a few rules worth naming on their own.

use super::classify::{Cat, card_points};
use super::*;
use crate::deck_checks::Combo;
use serde_json::Value;

const CASES: &str = include_str!("cases.json");

fn facts(v: &Value) -> Facts {
    let s = |k: &str| v[k].as_str().map(String::from);
    Facts {
        name: s("name").unwrap(),
        cmc: v["cmc"].as_f64().unwrap_or(0.0),
        mana_cost: s("mana_cost").unwrap_or_default(),
        type_line: s("type_line").unwrap_or_default(),
        oracle_text: s("oracle_text").unwrap_or_default(),
        power: s("power"),
        color_identity: s("color_identity").unwrap_or_default(),
        produced_mana: s("produced_mana"),
        game_changer: v["game_changer"].as_bool(),
        edhrec_rank: v["edhrec_rank"].as_i64(),
    }
}

fn cases() -> Value {
    serde_json::from_str(CASES).unwrap()
}

#[test]
fn every_card_scores_as_calibrated() {
    let mut wrong = vec![];
    for c in cases()["cards"].as_array().unwrap() {
        let f = facts(&c["facts"]);
        let Some(want) = c["points"].as_object() else { continue };
        let got = card_points(&f, false);
        let got_keys: Vec<&str> = got.iter().map(|(k, _)| k.key()).collect();
        let mut want_keys: Vec<&str> = want.keys().map(|k| k.as_str()).collect();
        want_keys.sort_by_key(|k| Cat::from_key(k).unwrap());
        let close = got_keys == want_keys && got.iter().all(|(k, v)| (v - want[k.key()].as_f64().unwrap()).abs() < 0.011);
        if !close {
            wrong.push(format!("{}: got {:?}, want {:?}", f.name, got.iter().map(|(k, v)| (k.key(), *v)).collect::<Vec<_>>(), want));
        }
    }
    assert!(wrong.is_empty(), "{} cards differ:\n{}", wrong.len(), wrong.join("\n"));
}

#[test]
fn every_land_scores_as_calibrated() {
    let mut wrong = vec![];
    for c in cases()["cards"].as_array().unwrap() {
        let f = facts(&c["facts"]);
        for (k, want) in c["lands"].as_object().unwrap() {
            let (label, q) = lands::quality(&f, k.parse().unwrap());
            if label != want[0].as_str().unwrap() || (q - want[1].as_f64().unwrap()).abs() > 1e-9 {
                wrong.push(format!("{} ({k} colors): got {label} {q}, want {want}", f.name));
            }
        }
    }
    assert!(wrong.is_empty(), "{}", wrong.join("\n"));
}

fn check(combos: &Value) -> Option<CheckResult> {
    let list = combos.as_array()?;
    let strings = |v: &Value| v.as_array().unwrap().iter().map(|s| s.as_str().unwrap().to_string()).collect::<Vec<_>>();
    Some(CheckResult {
        checked_at: String::new(),
        bracket_tag: "C".into(),
        bracket_label: "",
        bracket: Some(2),
        game_changers: vec![],
        mld: vec![],
        extra_turns: vec![],
        combos: list
            .iter()
            .map(|x| Combo {
                id: String::new(),
                cards: strings(&x["cards"]),
                templates: strings(&x["templates"]),
                results: strings(&x["results"]),
                definitely_two_card: x["definitely_two_card"].as_bool().unwrap(),
                arguably_two_card: x["arguably_two_card"].as_bool().unwrap(),
                mana_needed: None,
                flags: vec![],
                bracket_tag: None,
            })
            .collect(),
        unrecognized: vec![],
    })
}

#[test]
fn whole_decks_score_as_calibrated() {
    let cases = cases();
    let facts_by_id: HashMap<String, Facts> =
        cases["cards"].as_array().unwrap().iter().map(|c| (c["facts"]["oracle_id"].as_str().unwrap().to_string(), facts(&c["facts"]))).collect();
    for d in cases["decks"].as_array().unwrap() {
        let name = d["name"].as_str().unwrap();
        let list: Vec<DeckCard> = serde_json::from_value(d["list"].clone()).unwrap();
        let entries: Vec<Entry> = list.iter().map(|c| Entry { card: c, facts: facts_by_id.get(&c.oracle_id) }).collect();
        let check = check(&d["combos"]);
        let a = analyze(&entries, check.as_ref(), &mut Cache::default());
        let want = &d["expected"];
        assert!((a.power - want["power"].as_f64().unwrap()).abs() < 0.11, "{name}: power {} vs {}", a.power, want["power"]);
        for v in &a.vectors {
            let key = serde_json::to_value(v.key).unwrap();
            let w = want["vectors"][key.as_str().unwrap()].as_f64().unwrap();
            assert!((v.score - w).abs() <= 1.0, "{name}: {} {} vs {w}", v.label, v.score);
        }
        let themes: Vec<&str> = a.themes.iter().map(|t| t.label.as_str()).collect();
        let want_themes: Vec<&str> = want["themes"].as_array().unwrap().iter().map(|t| t.as_str().unwrap()).collect();
        assert_eq!(themes, want_themes, "{name}: themes");
        assert_eq!(a.combos.checked, check.is_some(), "{name}");
    }
}

fn card(name: &str, cmc: f64, type_line: &str, text: &str) -> Facts {
    Facts { name: name.into(), cmc, type_line: type_line.into(), oracle_text: text.into(), ..Facts::default() }
}

#[test]
fn reads_this_type_as_the_card_itself() {
    // Current Oracle text says "this artifact", not the card's name.
    let stone = card("Mind Stone", 2.0, "Artifact", "{T}: Add {C}.\n{1}, {T}, Sacrifice this artifact: Draw a card.");
    let pts = card_points(&stone, false);
    assert_eq!(pts.iter().map(|(c, _)| c.key()).collect::<Vec<_>>(), ["rocks", "cantrips"], "{pts:?}");
}

#[test]
fn counts_one_color_of_a_choice() {
    // "{R} or {W}" is one mana, so a two-mana Talisman is a rock, not fast mana.
    let t = card("Talisman of Conviction", 2.0, "Artifact", "{T}: Add {C}.\n{T}: Add {R} or {W}. This artifact deals 1 damage to you.");
    assert_eq!(card_points(&t, false), vec![(Cat::Rocks, 5.0)]);
}

#[test]
fn lords_and_team_boosts_earn_points() {
    let pts = |name: &str, cmc: f64, ty: &str, text: &str| card_points(&card(name, cmc, ty, text), false);
    let payoff = |p: &Points| p.iter().find(|(c, _)| *c == Cat::Payoffs).map(|(_, v)| *v);
    // A typed lord, old wording and new, and the size of the bonus.
    assert_eq!(payoff(&pts("Predatory Sliver", 2.0, "Creature — Sliver", "Sliver creatures you control get +1/+1.")), Some(2.5));
    assert_eq!(payoff(&pts("Bonesplitter Sliver", 4.0, "Creature — Sliver", "All Sliver creatures get +2/+0.")), Some(3.5));
    assert_eq!(payoff(&pts("Crucible of Fire", 4.0, "Enchantment", "Dragon creatures you control get +3/+3.")), Some(4.5));
    assert_eq!(payoff(&pts("Icon of Ancestry", 3.0, "Artifact", "As this artifact enters, choose a creature type.\nCreatures you control of the chosen type get +1/+1.")), Some(2.5));
    assert_eq!(payoff(&pts("Skeleton Crew", 4.0, "Creature — Skeleton Pirate", "Each other creature you control that's a Skeleton or Pirate gets +1/+1.")), Some(2.5));
    // Keywords handed to the team, and a bonus with a keyword.
    assert_eq!(payoff(&pts("Galerider Sliver", 1.0, "Creature — Sliver", "Sliver creatures you control have flying.")), Some(2.5));
    assert_eq!(payoff(&pts("Bonescythe Sliver", 4.0, "Creature — Sliver", "Sliver creatures you control have double strike.")), Some(4.0));
    assert_eq!(payoff(&pts("Hofri Ghostforge", 5.0, "Legendary Creature — Dwarf Cleric", "Spirits you control get +1/+1 and have trample and haste.")), Some(3.0));
    assert_eq!(payoff(&pts("Shifting Sliver", 4.0, "Creature — Sliver", "Slivers can't be blocked except by Slivers.")), Some(2.5));
    // A creature type whose plural has no "s", and a keyword beside protection.
    assert_eq!(payoff(&pts("Lord of Atlantis", 2.0, "Creature — Merfolk", "Other Merfolk get +1/+1 and have islandwalk.")), Some(3.0));
    assert_eq!(payoff(&pts("Test Myr", 3.0, "Artifact Creature — Myr", "Myr you control get +1/+1.")), Some(2.5));
    let shelob = pts("Test Spider", 6.0, "Legendary Creature — Spider Demon", "Other Spiders you control have deathtouch and ward {2}.");
    assert_eq!(shelob, vec![(Cat::Protection, 3.5), (Cat::Payoffs, 2.5)], "{shelob:?}");
    // The whole team taps for mana: a mana creature. The whole team is protected: protection.
    assert_eq!(pts("Manaweft Sliver", 2.0, "Creature — Sliver", "Sliver creatures you control have \"{T}: Add one mana of any color.\""), vec![(Cat::Dorks, 4.0)]);
    assert_eq!(pts("Crystalline Sliver", 2.0, "Creature — Sliver", "All Slivers have shroud."), vec![(Cat::Protection, 3.5)]);
    // A kind of creature given haste is haste, as the whole team's is.
    assert_eq!(pts("Test Warchief", 3.0, "Creature — Goblin", "Goblins you control have haste."), vec![(Cat::Haste, 2.0)]);
    let shredder = pts("Test Shredder", 3.0, "Creature — Sliver", "Sliver creatures you control have flying and haste.");
    assert_eq!(shredder, vec![(Cat::Haste, 2.0), (Cat::Payoffs, 2.5)], "{shredder:?}");
    // What helps the opponents' creatures is no team boost.
    assert_eq!(pts("Test Taunt", 3.0, "Enchantment", "Creatures your opponents control get +1/+0 and attack each combat if able."), vec![]);
    assert_eq!(pts("Test Gift", 3.0, "Enchantment", "Creatures your opponents control have hexproof."), vec![]);
    // A pump for one turn is a finisher's business, one creature's bonus is nobody's team, and
    // things that aren't creatures aren't a team.
    assert_eq!(payoff(&pts("Trumpet Blast", 3.0, "Instant", "Attacking creatures get +2/+0 until end of turn.")), None);
    assert_eq!(payoff(&pts("Test Aura", 2.0, "Enchantment — Aura", "Enchant creature\nEnchanted creature gets +2/+2 and has flying.")), None);
    assert_eq!(payoff(&pts("Test Hoard", 5.0, "Creature — Dragon", "Treasures you control have \"{T}, Sacrifice this artifact: Add two mana of any one color.\"")), None);
    let lantern = pts("Test Lantern", 3.0, "Artifact", "Lands you control have \"{T}: Add one mana of any color.\"\n{T}: Add one mana of any color.");
    assert_eq!(lantern.iter().map(|(c, _)| c.key()).collect::<Vec<_>>(), ["rocks"], "{lantern:?}");
}

#[test]
fn proliferate_and_planeswalker_support_earn_points() {
    let payoff = |name: &str, ty: &str, text: &str| card_points(&card(name, 3.0, ty, text), false).iter().find(|(c, _)| *c == Cat::Payoffs).map(|(_, v)| *v);
    assert_eq!(payoff("Test Spell", "Instant", "Draw a card. Proliferate."), Some(2.0));
    assert_eq!(payoff("Test Sage", "Creature — Elf Druid", "Landfall — Whenever a land you control enters, proliferate."), Some(3.0));
    assert_eq!(payoff("Test Veil", "Legendary Artifact", "{4}, {T}: For each planeswalker you control, you may activate one of its loyalty abilities once this turn as though none of its loyalty abilities had been activated this turn."), Some(3.0));
    assert_eq!(payoff("Test Summons", "Sorcery", "Look at the top seven cards of your library. Put up to two planeswalker cards from among them onto the battlefield."), Some(4.0));
    // Shutting loyalty abilities off is no support for them.
    assert_eq!(payoff("Test Sun", "Legendary Artifact", "Players can't activate planeswalkers' loyalty abilities."), None);
}

#[test]
fn three_more_themes_are_named() {
    let entry = |i: usize, f: &Facts| (DeckCard { oracle_id: format!("o{i}"), name: f.name.clone(), qty: 1, board: Board::Main }, f.clone());
    let keys = |cards: Vec<Facts>| -> Vec<String> {
        let list: Vec<(DeckCard, Facts)> = cards.iter().enumerate().map(|(i, f)| entry(i, f)).collect();
        let entries: Vec<Entry> = list.iter().map(|(c, f)| Entry { card: c, facts: Some(f) }).collect();
        analyze(&entries, None, &mut Cache::default()).themes.into_iter().map(|t| t.key).collect()
    };
    let many = |n: usize, ty: &str, text: &str| -> Vec<Facts> { (0..n).map(|i| card(&format!("Card {i}"), 3.0, ty, text)).collect() };
    assert_eq!(keys(many(6, "Legendary Planeswalker — Test", "+1: Draw a card.")), ["planeswalkers"]);
    assert_eq!(keys(many(6, "Enchantment", "Whenever you cast a legendary spell, draw a card.")), ["legends"]);
    assert_eq!(keys(many(6, "Sorcery", "Goad target creature.")), ["goad"]);
    // Proliferate on its own is a counters deck, or poison: no planeswalker theme.
    assert_eq!(keys(many(6, "Instant", "Proliferate.")), Vec::<String>::new());
    // Cards that only name planeswalkers or legends in passing make no theme.
    assert_eq!(keys(many(6, "Instant", "Destroy target creature or planeswalker.")), Vec::<String>::new());
    assert_eq!(keys(many(6, "Sorcery", "Return target creature or planeswalker card from your graveyard to your hand.")), ["graveyard"]);
    assert_eq!(keys(many(6, "Instant", "This spell costs {2} less to cast if it targets a legendary creature. Destroy target creature.")), Vec::<String>::new());
    // "You or planeswalkers you control" is how a card keeps attackers off you: table politics,
    // not a planeswalker theme.
    assert_eq!(keys(many(6, "Enchantment", "Creatures can't attack you or planeswalkers you control unless their controller pays {2}.")), ["goad"]);
}

#[test]
fn the_commander_counts_half_again() {
    let engine = card("Tymna the Weaver", 3.0, "Legendary Creature — Human Cleric", "Lifelink\nAt the beginning of your postcombat main phase, you may pay X life, where X is the number of opponents that were dealt combat damage this turn. If you do, draw X cards.");
    let alone = card_points(&engine, false);
    let commanding = card_points(&engine, true);
    assert_eq!(alone.len(), commanding.len());
    for ((_, a), (_, c)) in alone.iter().zip(&commanding) {
        assert!((c - a * 1.5).abs() < 1e-9);
    }
}

#[test]
fn an_empty_list_scores_the_bottom_with_a_wide_margin() {
    let a = analyze(&[], None, &mut Cache::default());
    assert_eq!(a.power, 1.0);
    assert!(!a.combos.checked);
    assert!(a.margin >= 0.5, "no combo check widens it: {}", a.margin);
    assert_eq!(a.power_bracket, 2);
}

#[test]
fn every_copy_shows_and_counts() {
    let rock = card("Test Rock", 2.0, "Artifact", "{T}: Add {C}.");
    let deck = |qty| DeckCard { oracle_id: "o-rock".into(), name: "Test Rock".into(), qty, board: Board::Main };
    let speed = |a: &DeckAnalysis| a.vectors.iter().find(|v| v.key == classify::Vector::Speed).unwrap().clone();
    let (one, three) = (deck(1), deck(3));
    let a1 = analyze(&[Entry { card: &one, facts: Some(&rock) }], None, &mut Cache::default());
    let a3 = analyze(&[Entry { card: &three, facts: Some(&rock) }], None, &mut Cache::default());
    let rocks = &speed(&a3).groups[0].cards[0];
    assert_eq!((rocks.name.as_str(), rocks.copies, rocks.points), ("Test Rock", 3, 5.0));
    assert!(speed(&a3).score > speed(&a1).score, "three copies count three times");
}

#[test]
fn cards_spellbook_did_not_know_widen_the_margin() {
    let mut r = check(&serde_json::json!([])).unwrap();
    let known = analyze(&[], Some(&r), &mut Cache::default());
    r.unrecognized = vec!["Homebrew One".into(), "Homebrew Two".into()];
    let partial = analyze(&[], Some(&r), &mut Cache::default());
    assert_eq!(partial.combos.unrecognized, 2);
    assert!((partial.margin - known.margin - 0.2).abs() < 1e-9, "{} vs {}", partial.margin, known.margin);
}

#[test]
fn unresolved_names_count_as_unknown_cards() {
    let rock = card("Test Rock", 2.0, "Artifact", "{T}: Add {C}.");
    let one = DeckCard { oracle_id: "o-rock".into(), name: "Test Rock".into(), qty: 1, board: Board::Main };
    let r = check(&serde_json::json!([])).unwrap();
    let mut a = analyze(&[Entry { card: &one, facts: Some(&rock) }], Some(&r), &mut Cache::default());
    let before = a.margin;
    add_unresolved(&mut a, &["Sol Rnig".into(), "Homebrew".into()]);
    assert_eq!(a.unknown_cards, ["Sol Rnig", "Homebrew"]);
    assert!((a.margin - before - 0.2).abs() < 1e-9, "{} vs {before}", a.margin);
    assert_eq!(a.confidence, "medium");
    // One card that can't be read is already not "every card read".
    let mut one = analyze(&[Entry { card: &one, facts: Some(&rock) }], Some(&r), &mut Cache::default());
    assert_eq!((one.margin, one.confidence), (0.7, "high"), "everything read: the measured base");
    add_unresolved(&mut one, &["Sol Rnig".into()]);
    assert_eq!((one.margin, one.confidence), (0.8, "medium"));
}

#[test]
fn the_bracket_reading_keeps_power_and_the_card_rules_apart() {
    let names = |v: &[&str]| v.iter().map(|s| s.to_string()).collect::<Vec<_>>();
    // A stock precon holding one Game Changer: it plays like Bracket 2, and the rules say 3.
    let precon = reading(3.8, 0.7, Some(&names(&["Narset, Parter of Veils"])), None, false);
    assert_eq!((precon.plays_like, precon.rules), ([2, 2], Some(3)));
    assert_eq!(precon.flags, ["1 Game Changer: Narset, Parter of Veils"]);
    // A tuned list with none: the rules allow Bracket 2, and the margin reaches Bracket 3.
    let tuned = reading(4.6, 0.7, Some(&[]), None, false);
    assert_eq!((tuned.plays_like, tuned.rules, tuned.flags.len()), ([2, 3], Some(2), 0));
    // Four Game Changers (up to six) are Bracket 4 by the rules; seven are Bracket 5 (Unlimited).
    assert_eq!(reading(5.5, 0.7, Some(&names(&["a", "b", "c", "d"])), None, false).rules, Some(4));
    assert_eq!(reading(5.5, 0.7, Some(&names(&["a", "b", "c", "d", "e", "f"])), None, false).rules, Some(4));
    assert_eq!(reading(5.5, 0.7, Some(&names(&["a", "b", "c", "d", "e", "f", "g"])), None, false).rules, Some(5));
    // Even one Permanent Fast Mana Game Changer requires Bracket 4; four require Bracket 5.
    let fast = reading(5.5, 0.7, Some(&names(&["Ancient Tomb"])), None, false);
    assert_eq!(fast.rules, Some(4));
    assert_eq!(fast.flags, ["1 Game Changer (1 Permanent Fast Mana): Ancient Tomb"]);
    assert_eq!(reading(5.5, 0.7, Some(&names(&["Ancient Tomb", "Chrome Mox", "Mox Opal", "Mox Amber"])), None, false).rules, Some(5));
    // No flags in the card data and no check: the rules can't be read.
    assert_eq!(reading(7.5, 0.7, None, None, false), Reading { plays_like: [3, 4], rules: None, flags: vec![] });

    // A Spellbook check adds what it flags: mass land denial is Bracket 5 under December 2026 rules.
    let mut r = check(&serde_json::json!([])).unwrap();
    r.mld = names(&["Ruination"]);
    (r.bracket_tag, r.bracket) = ("R".into(), Some(4));
    let ruined = reading(3.0, 0.7, Some(&[]), Some(&r), false);
    assert_eq!((ruined.plays_like, ruined.rules), ([2, 2], Some(5)));
    assert_eq!(ruined.flags, ["Mass land denial: Ruination"]);
    (r.bracket_tag, r.bracket) = ("C".into(), Some(2));
    r.mld.clear();
    // One extra-turn card alone fits Brackets 1-3 (0-1 intentional extra turns); two require Bracket 4.
    r.extra_turns = names(&["Time Warp"]);
    let one_turn = reading(3.0, 0.7, Some(&[]), Some(&r), false);
    assert_eq!(one_turn.rules, Some(2));
    assert!(one_turn.flags[0].contains("Time Warp"));
    // When a higher Spellbook tag raises the rules alongside a single extra-turn card, Spellbook's reason is still shown.
    (r.bracket_tag, r.bracket_label, r.bracket) = ("S".into(), "Spicy", Some(3));
    let one_turn_spicy = reading(3.0, 0.7, Some(&[]), Some(&r), false);
    assert_eq!(one_turn_spicy.rules, Some(3));
    assert!(one_turn_spicy.flags.iter().any(|f| f.contains("Commander Spellbook's estimate: Spicy")));
    (r.bracket_tag, r.bracket_label, r.bracket) = ("C".into(), "Core", Some(2));
    r.extra_turns = names(&["Time Warp", "Temporal Manipulation"]);
    assert_eq!(reading(3.0, 0.7, Some(&[]), Some(&r), false).rules, Some(4));
    r.extra_turns.clear();
    // Any definitely two-card combo requires Bracket 4 (even if Spellbook tagged it Spicy / 3).
    (r.bracket_tag, r.bracket_label, r.bracket) = ("S".into(), "Spicy", Some(3));
    r.combos = vec![crate::deck_checks::Combo {
        id: "1".into(),
        cards: names(&["Exquisite Blood", "Sanguine Bond"]),
        templates: vec![],
        results: names(&["Infinite lifeloss"]),
        definitely_two_card: true,
        arguably_two_card: true,
        mana_needed: None,
        flags: vec![],
        bracket_tag: Some("S".into()),
    }];
    assert_eq!(reading(3.0, 0.7, Some(&[]), Some(&r), false).rules, Some(4));
    r.combos.clear();
    (r.bracket_tag, r.bracket) = ("C".into(), Some(2));
    assert_eq!(reading(3.0, 0.7, Some(&names(&["Rhystic Study"])), Some(&r), false).rules, Some(3));
    // A tag raised by something the flags don't list still says whose reading it is.
    (r.bracket_tag, r.bracket_label, r.bracket) = ("S".into(), "Spicy", Some(3));
    let spicy = reading(3.0, 0.7, Some(&[]), Some(&r), false);
    assert_eq!((spicy.rules, spicy.flags.as_slice()), (Some(3), ["Commander Spellbook's estimate: Spicy".to_string()].as_slice()));
    (r.bracket_tag, r.bracket_label, r.bracket) = ("C".into(), "Core", Some(2));
    // Without Yama's own flags, Spellbook's list of Game Changers stands in.
    r.game_changers = names(&["Rhystic Study", "The One Ring"]);
    let stand_in = reading(3.0, 0.7, None, Some(&r), false);
    assert_eq!((stand_in.rules, stand_in.flags.as_slice()), (Some(3), ["2 Game Changers: Rhystic Study, The One Ring".to_string()].as_slice()));
}

#[test]
fn a_list_reads_its_own_game_changers_and_a_wider_margin_moves_what_it_plays_like() {
    let study = Facts { game_changer: Some(true), ..card("Test Study", 3.0, "Enchantment", "Whenever an opponent casts a spell, you may draw a card.") };
    let rock = Facts { game_changer: Some(false), ..card("Test Rock", 2.0, "Artifact", "{T}: Add {C}.") };
    let cards = [
        DeckCard { oracle_id: "o-study".into(), name: "Test Study".into(), qty: 1, board: Board::Main },
        DeckCard { oracle_id: "o-rock".into(), name: "Test Rock".into(), qty: 1, board: Board::Main },
    ];
    let mut a = analyze(&[Entry { card: &cards[0], facts: Some(&study) }, Entry { card: &cards[1], facts: Some(&rock) }], None, &mut Cache::default());
    assert_eq!((a.bracket.plays_like, a.bracket.rules), ([2, 2], Some(3)));
    assert_eq!(a.bracket.flags, ["1 Game Changer: Test Study"]);
    assert_eq!(a.power_bracket, 2);
    // A card with no flag yet: no count, so no rules reading.
    let unflagged = card("Test Rock", 2.0, "Artifact", "{T}: Add {C}.");
    let b = analyze(&[Entry { card: &cards[0], facts: Some(&study) }, Entry { card: &cards[1], facts: Some(&unflagged) }], None, &mut Cache::default());
    assert_eq!(b.bracket.rules, None);
    // What was found stands when part of the list can't be read; "nothing found" does not.
    let missing = DeckCard { oracle_id: "o-missing".into(), name: "Not In The Data".into(), qty: 1, board: Board::Main };
    let partly = analyze(&[Entry { card: &cards[0], facts: Some(&study) }, Entry { card: &missing, facts: None }], None, &mut Cache::default());
    assert_eq!(partly.bracket.rules, Some(3));
    let clean = analyze(&[Entry { card: &cards[1], facts: Some(&rock) }], None, &mut Cache::default());
    assert_eq!(clean.bracket.rules, Some(2));
    let unread = analyze(&[Entry { card: &cards[1], facts: Some(&rock) }, Entry { card: &missing, facts: None }], None, &mut Cache::default());
    assert_eq!(unread.bracket.rules, None, "the missing card could be a Game Changer");
    let mut pasted = clean.clone();
    add_unresolved(&mut pasted, &["Rhystic Stuudy".into()]);
    assert_eq!(pasted.bracket.rules, None);
    // The reading follows the margin when unresolved names widen it.
    a.power = 4.4;
    add_unresolved(&mut a, &["Sol Rnig".into(), "Homebrew".into(), "Another".into(), "More".into(), "Again".into()]);
    assert_eq!(a.bracket.plays_like, [2, 3], "margin {}", a.margin);
    assert_eq!(a.bracket.rules, Some(3), "a Game Changer that was found still counts");
}

const CALIBRATION: &str = include_str!("calibration.json");

/// Twelve stock precons, picked evenly across ScryCheck's range, against the power level
/// ScryCheck's public precon directory showed for each on 2026-11-30 (docs/deck-analysis.md,
/// "Tracking ScryCheck"). Before that day Yama read the same twelve 1.7 lower on average.
#[test]
fn stock_precons_track_scrycheck() {
    let cal: Value = serde_json::from_str(CALIBRATION).unwrap();
    let by_id: HashMap<String, Facts> = cal["cards"].as_array().unwrap().iter().map(|c| (c["oracle_id"].as_str().unwrap().to_string(), facts(c))).collect();
    let mut gaps = vec![];
    let mut pairs = vec![];
    for d in cal["decks"].as_array().unwrap() {
        let list: Vec<DeckCard> = serde_json::from_value(d["list"].clone()).unwrap();
        let entries: Vec<Entry> = list.iter().map(|c| Entry { card: c, facts: by_id.get(&c.oracle_id) }).collect();
        assert!(entries.iter().all(|e| e.facts.is_some()), "{}: a card without facts", d["name"]);
        let a = analyze(&entries, None, &mut Cache::default());
        gaps.push((d["name"].as_str().unwrap().to_string(), a.power - d["scrycheck"].as_f64().unwrap()));
        pairs.push((a.power, d["scrycheck"].as_f64().unwrap()));
    }
    let n = gaps.len() as f64;
    let bias = gaps.iter().map(|g| g.1).sum::<f64>() / n;
    let mae = gaps.iter().map(|g| g.1.abs()).sum::<f64>() / n;
    let near = gaps.iter().filter(|g| g.1.abs() <= 0.75).count();
    let report = format!("bias {bias:+.2}, mean error {mae:.2}, {near} of {n} within 0.75: {gaps:?}");
    assert!(bias.abs() <= 0.4 && mae <= 0.8 && near >= 8, "{report}");
    assert!(gaps.iter().all(|g| g.1.abs() <= 2.5), "{report}");
    // Near the middle isn't enough: a scale that gave every list the same number would pass the
    // checks above. Yama's twelve must spread out and rise with ScryCheck's.
    let mean = |xs: &[f64]| xs.iter().sum::<f64>() / xs.len() as f64;
    let (ys, ss): (Vec<f64>, Vec<f64>) = pairs.iter().copied().unzip();
    let (my, ms) = (mean(&ys), mean(&ss));
    let sd = |xs: &[f64], m: f64| (xs.iter().map(|x| (x - m).powi(2)).sum::<f64>() / xs.len() as f64).sqrt();
    let r = ys.iter().zip(&ss).map(|(y, s)| (y - my) * (s - ms)).sum::<f64>() / (ys.len() as f64 * sd(&ys, my) * sd(&ss, ms));
    assert!(sd(&ys, my) >= 0.4 && r >= 0.3, "spread {:.2}, correlation {r:.2}: {report}", sd(&ys, my));
}

fn points(name: &str, cmc: f64, ty: &str, text: &str) -> Points {
    card_points(&card(name, cmc, ty, text), false)
}

fn pts_of(p: &Points, cat: Cat) -> Option<f64> {
    p.iter().find(|(c, _)| *c == cat).map(|(_, v)| *v)
}

#[test]
fn equipment_and_auras_that_win_are_threats() {
    let v = |name: &str, cmc: f64, ty: &str, text: &str| pts_of(&points(name, cmc, ty, text), Cat::Voltron);
    let embercleave = v("Embercleave", 6.0, "Legendary Artifact — Equipment", "Flash\nThis spell costs {1} less to cast for each attacking creature you control.\nWhen Embercleave enters, attach it to target creature you control.\nEquipped creature gets +1/+1 and has double strike and trample.\nEquip {3}").unwrap();
    let kaldra = v("Kaldra Compleat", 7.0, "Legendary Artifact — Equipment", "Living weapon\nIndestructible\nEquipped creature gets +5/+5 and has first strike, trample, indestructible, haste, and \"Whenever this creature deals combat damage to a creature, exile that creature.\"\nEquip {7}").unwrap();
    let hammer = v("Colossus Hammer", 1.0, "Artifact — Equipment", "Equipped creature gets +10/+10 and loses flying.\nEquip {8}").unwrap();
    let bonesplitter = v("Bonesplitter", 1.0, "Artifact — Equipment", "Equipped creature gets +2/+0.\nEquip {1}").unwrap();
    assert_eq!(kaldra, 7.0, "the most it gets");
    assert!(embercleave > hammer && hammer > bonesplitter && bonesplitter >= 2.0, "{embercleave} {hammer} {bonesplitter}");
    // A Sword's combat trigger counts on top of its bonus; its draw and damage still count where they did.
    let sword = points("Sword of Fire and Ice", 3.0, "Artifact — Equipment", "Equipped creature gets +2/+2 and has protection from red and from blue.\nWhenever equipped creature deals combat damage to a player, this Equipment deals 2 damage to any target and you draw a card.\nEquip {2}");
    assert!(pts_of(&sword, Cat::Voltron).is_some_and(|p| p >= 4.0), "{sword:?}");
    assert!(pts_of(&sword, Cat::DrawEngines).is_some() && pts_of(&sword, Cat::Removal).is_some(), "{sword:?}");
    // An Aura for your own creature counts, a little under the same Equipment.
    let rancor = v("Rancor", 1.0, "Enchantment — Aura", "Enchant creature\nEnchanted creature gets +2/+0 and has trample.\nWhen this Aura is put into a graveyard from the battlefield, return it to its owner's hand.").unwrap();
    assert!(rancor > 2.0, "{rancor}");
    // Haste and protection alone are Protection's business; Auras for an opponent's creature
    // aren't voltron.
    assert_eq!(v("Lightning Greaves", 2.0, "Artifact — Equipment", "Equipped creature has haste and shroud.\nEquip {0}"), None);
    assert_eq!(v("Darksteel Plate", 3.0, "Artifact — Equipment", "Indestructible\nEquipped creature has indestructible.\nEquip {2}"), None);
    assert_eq!(v("Pacifism", 2.0, "Enchantment — Aura", "Enchant creature\nEnchanted creature can't attack or block."), None);
    assert_eq!(v("Parasitic Impetus", 3.0, "Enchantment — Aura", "Enchant creature\nEnchanted creature gets +2/+2 and is goaded.\nWhenever enchanted creature attacks, its controller loses 2 life and you gain 2 life."), None);
    // An Equipment that goes on an opponent's creature, and keywords that are named but not given.
    assert_eq!(v("Bloodthirsty Blade", 1.0, "Artifact — Equipment", "Equipped creature gets +2/+0 and is goaded.\n{1}: Attach this Equipment to target creature an opponent controls. Activate only as a sorcery."), None);
    let named = |text: &str| v("Test Gear", 2.0, "Artifact — Equipment", &format!("{text}\nEquip {{1}}"));
    assert_eq!(named("Equipped creature has hexproof and \"{T}: Destroy target creature with flying.\""), None, "hexproof alone; the flying is someone else's");
    assert_eq!(named("Equipped creature gets +1/+0 and loses trample and flying."), named("Equipped creature gets +1/+0."));
    assert_eq!(named("Equipped creature has first strike and loses double strike."), named("Equipped creature has first strike."));
    assert!(named("Equipped creature has first strike.").is_some());
    // An Aura whose draw names the creature's controller is still yours to win with.
    assert!(v("Righteous Authority", 5.0, "Enchantment — Aura", "Enchant creature\nEnchanted creature gets +1/+1 for each card in its controller's hand.\nAt the beginning of the draw step of enchanted creature's controller, that player draws an additional card.").is_some());
    // Base power and toughness, landwalk and an attack trigger in quotes all count.
    assert!(v("Octopus Umbra", 5.0, "Enchantment — Aura", "Enchant creature\nEnchanted creature has base power and toughness 8/8 and has \"Whenever this creature attacks, you may tap target creature with power 8 or less.\"\nUmbra armor").is_some_and(|p| p >= 4.0));
    assert!(v("Trailblazer's Boots", 2.0, "Artifact — Equipment", "Equipped creature has nonbasic landwalk.\nEquip {2}").is_some());
    // Another ability that hits an opponent's creature doesn't make the Equipment theirs.
    assert!(v("Bat'leth", 2.0, "Artifact — Equipment", "When this Equipment enters, target creature an opponent controls gets -2/-2 until end of turn.\nEquipped creature gets +2/+0.\nEquip {2}").is_some());
    // Keywords come from what the holder gains, not from tokens an attack makes.
    assert_eq!(named("Equipped creature loses defender and gains flying."), named("Equipped creature has flying."));
    assert_eq!(
        named("Equipped creature gets +3/+1.\nWhenever equipped creature attacks, create two 1/1 white Spirit creature tokens with flying that are tapped and attacking."),
        named("Equipped creature gets +3/+1.\nWhenever equipped creature attacks, create two 1/1 white Spirit creature tokens that are tapped and attacking."),
    );
    // Cards that make Equipment better are payoffs.
    let balan = points("Balan, Wandering Knight", 4.0, "Legendary Creature — Cat Knight", "First strike\nBalan has double strike as long as two or more Equipment are attached to it.\n{1}{W}: Attach all Equipment you control to Balan.");
    assert_eq!(pts_of(&balan, Cat::Payoffs), Some(3.0), "{balan:?}");
    let danitha = points("Danitha Capashen, Paragon", 3.0, "Legendary Creature — Human Knight", "First strike, vigilance, lifelink\nAura and Equipment spells you cast cost {1} less to cast.");
    assert_eq!((pts_of(&danitha, Cat::Reducers), pts_of(&danitha, Cat::Payoffs)), (Some(2.0), Some(3.0)), "{danitha:?}");
}

#[test]
fn cards_the_text_rules_used_to_miss() {
    // Rituals are Speed, in their own category: no land source, no fast mana for the caps.
    assert_eq!(points("Seething Song", 3.0, "Instant", "Add {R}{R}{R}{R}{R}."), vec![(Cat::Rituals, 4.5)]);
    assert_eq!(pts_of(&points("Brightstone Ritual", 1.0, "Instant", "Add {R} for each Goblin on the battlefield."), Cat::Rituals), Some(4.5));
    assert_eq!(points("Test Filter", 2.0, "Instant", "Add {R}{R}."), vec![], "no more than it costs");
    // A creature type's cost reducer.
    assert_eq!(pts_of(&points("Herald's Horn", 3.0, "Artifact", "As this artifact enters, choose a creature type.\nCreature spells you cast of the chosen type cost {1} less to cast."), Cat::Reducers), Some(2.5));
    // A discount every player gets counts half.
    assert_eq!(pts_of(&points("Helm of Awakening", 2.0, "Artifact", "Spells cost {1} less to cast."), Cat::Reducers), Some(1.5));
    assert_eq!(pts_of(&points("Urza's Incubator", 3.0, "Artifact", "As this artifact enters, choose a creature type.\nCreature spells of the chosen type cost {2} less to cast."), Cat::Reducers), Some(1.25));
    // Several targets at once.
    let hex = pts_of(&points("Hex", 6.0, "Sorcery", "Destroy six target creatures."), Cat::Removal).unwrap();
    let single = pts_of(&points("Test Kill", 6.0, "Sorcery", "Destroy target creature."), Cat::Removal).unwrap();
    assert!(hex > single, "{hex} {single}");
    let two = pts_of(&points("Sylvan Reclamation", 2.0, "Instant", "Exile up to two target artifacts and/or enchantments."), Cat::ArtEnch).unwrap();
    let one = pts_of(&points("Test Shatter", 2.0, "Instant", "Exile target artifact or enchantment."), Cat::ArtEnch).unwrap();
    assert!(two > one, "{two} {one}");
    assert!(pts_of(&points("Fleshbag Marauder", 3.0, "Creature — Zombie Warrior", "When this creature enters, each player sacrifices a creature of their choice."), Cat::Removal).is_some());
    // Team pumps that say it another way.
    assert_eq!(pts_of(&points("Overwhelming Stampede", 5.0, "Sorcery", "Until end of turn, creatures you control gain trample and get +X/+X, where X is the greatest power among creatures you control."), Cat::Wincons), Some(5.0));
    assert_eq!(pts_of(&points("Mirror Entity", 3.0, "Creature — Shapeshifter", "Changeling\n{X}: Until end of turn, creatures you control have base power and toughness X/X and gain all creature types."), Cat::Wincons), Some(5.0));
    // A death trigger that drains a target player.
    assert_eq!(pts_of(&points("Blood Artist", 2.0, "Creature — Vampire", "Whenever this creature or another creature dies, target player loses 1 life and you gain 1 life."), Cat::Payoffs), Some(5.0));
    // One drain trigger is a payoff, not group damage as well.
    assert_eq!(points("Zulaport Cutthroat", 2.0, "Creature — Human Rogue Ally", "Whenever this creature or another creature you control dies, each opponent loses 1 life and you gain 1 life."), vec![(Cat::Payoffs, 5.0)]);
    // A separate drain on the same card still counts.
    let both = points("Test Reaper", 3.0, "Creature — Vampire", "When this creature enters, each opponent loses 2 life.\nWhenever another creature you control dies, each opponent loses 1 life.");
    assert_eq!((pts_of(&both, Cat::Payoffs), pts_of(&both, Cat::Drain)), (Some(5.0), Some(1.0)), "{both:?}");
    // A creature that grows every turn.
    assert!(pts_of(&points("Managorger Hydra", 3.0, "Creature — Hydra", "Trample\nWhenever a player casts a spell, put a +1/+1 counter on this creature."), Cat::Beaters).is_some());
    // Clues and shared draws are card draw, at a discount.
    let tracker = pts_of(&points("Tireless Tracker", 3.0, "Creature — Human Scout", "Landfall — Whenever a land you control enters, investigate.\nWhenever you sacrifice a Clue, put a +1/+1 counter on this creature."), Cat::DrawEngines).unwrap();
    assert!(tracker > 3.0 && tracker < 6.0, "{tracker}");
    let crusader = pts_of(&points("Stormfist Crusader", 2.0, "Creature — Human Knight", "Menace\nAt the beginning of your upkeep, each player draws a card and loses 1 life."), Cat::DrawEngines).unwrap();
    assert_eq!(crusader, 3.5);
    // A Clue you may target yourself for is yours; an opponent's is theirs.
    assert_eq!(pts_of(&points("Panther Pounce", 2.0, "Instant", "Target creature you control fights target creature you don't control. Target player investigates."), Cat::Cantrips), Some(1.5));
    // Exiled and given back is no removal; given back only when the card leaves still is.
    assert_eq!(points("Ghostly Flicker", 3.0, "Instant", "Exile two target artifacts, creatures, and/or lands you control, then return those cards to the battlefield under your control."), vec![]);
    let blink = pts_of(&points("Turn to Mist", 2.0, "Instant", "Exile target creature. Return that card to the battlefield under its owner's control at the beginning of the next end step."), Cat::Removal).unwrap();
    let ring = pts_of(&points("Oblivion Ring", 3.0, "Enchantment", "When this enchantment enters, exile another target nonland permanent.\nWhen this enchantment leaves the battlefield, return the exiled card to the battlefield under its owner's control."), Cat::Removal).unwrap();
    let gust = pts_of(&points("Parting Gust", 1.0, "Instant", "Exile target nontoken creature. If the gift wasn't promised, return that card to the battlefield under its owner's control with a +1/+1 counter on it at the beginning of the next end step."), Cat::Removal).unwrap();
    assert!(blink < 3.0 && ring > 5.0 && gust > 7.0, "{blink} {ring} {gust}");
    // An opponent's Clue is theirs.
    assert_eq!(points("Fateful Absence", 2.0, "Instant", "Destroy target creature or planeswalker. Its controller investigates."), vec![(Cat::Removal, 6.9)]);
    // A basic land to the hand is a card, not ramp.
    assert_eq!(points("Armillary Sphere", 2.0, "Artifact", "{2}, {T}, Sacrifice this artifact: Search your library for up to two basic land cards, reveal them, put them into your hand, then shuffle."), vec![(Cat::Selection, 1.5)]);
    // Thirteen tokens are many tokens.
    assert_eq!(pts_of(&points("Army of the Damned", 8.0, "Sorcery", "Create thirteen tapped 2/2 black Zombie creature tokens."), Cat::Tokens), Some(2.5));
}

#[test]
fn basics_in_a_three_color_deck_are_fair_lands() {
    let basic = Facts { type_line: "Basic Land — Plains".into(), ..card("Plains", 0.0, "Basic Land — Plains", "({T}: Add {W}.)") };
    assert_eq!(lands::quality(&basic, 2).1, 0.72);
    assert_eq!(lands::quality(&basic, 3).1, 0.62);
    // Good duals with basics read well; the same with taplands for duals reads worse.
    // Lands that cover the commander's three colors between them.
    let pairs = [("WB", "Plains Swamp", "{W} or {B}"), ("BR", "Swamp Mountain", "{B} or {R}"), ("WR", "Mountain Plains", "{R} or {W}")];
    let dual = |i: usize| {
        let (made, types, _) = pairs[i % 3];
        Facts { produced_mana: Some(made.into()), ..card(&format!("Dual {i}"), 0.0, &format!("Land — {types}"), "") }
    };
    let tapland = |i: usize| {
        let (made, _, add) = pairs[i % 3];
        Facts { produced_mana: Some(made.into()), ..card(&format!("Tapland {i}"), 0.0, "Land", &format!("This land enters tapped.\n{{T}}: Add {add}.")) }
    };
    let basics = [("Plains", "{W}"), ("Swamp", "{B}"), ("Mountain", "{R}")].map(|(n, add)| card(n, 0.0, &format!("Basic Land — {n}"), &format!("({{T}}: Add {add}.)")));
    let commander = Facts { color_identity: "WBR".into(), ..card("Test Commander", 3.0, "Legendary Creature — Knight", "") };
    let mana_of = |lands: &[Facts]| {
        let mut list: Vec<(DeckCard, Facts)> = vec![(DeckCard { oracle_id: "c".into(), name: commander.name.clone(), qty: 1, board: Board::Commander }, commander.clone())];
        for (i, f) in lands.iter().enumerate() {
            list.push((DeckCard { oracle_id: format!("l{i}"), name: f.name.clone(), qty: 1, board: Board::Main }, f.clone()));
        }
        for i in 0..14 {
            let b = &basics[i % 3];
            list.push((DeckCard { oracle_id: format!("b{i}"), name: b.name.clone(), qty: 1, board: Board::Main }, b.clone()));
        }
        let entries: Vec<Entry> = list.iter().map(|(c, f)| Entry { card: c, facts: Some(f) }).collect();
        analyze(&entries, None, &mut Cache::default()).vectors.iter().find(|v| v.key == classify::Vector::Mana).unwrap().score
    };
    let good = mana_of(&(0..22).map(dual).collect::<Vec<_>>());
    let slow = mana_of(&(0..22).map(tapland).collect::<Vec<_>>());
    assert!(good >= 85.0 && slow < 50.0, "{good} {slow}");
}

/// A deck of `n` copies of one nonland card under a Knight commander, each card ranked `rank`.
fn ranked_deck(n: usize, text: &str, type_line: &str, rank: Option<i64>) -> DeckAnalysis {
    let commander = Facts { color_identity: "WB".into(), ..card("Test Knight Lord", 3.0, "Legendary Creature — Human Knight", "Other Knights you control get +1/+1.") };
    let mut list = vec![(DeckCard { oracle_id: "c".into(), name: commander.name.clone(), qty: 1, board: Board::Commander }, commander)];
    for i in 0..n {
        let f = Facts { edhrec_rank: rank, ..card(&format!("Card {i}"), 3.0, type_line, text) };
        list.push((DeckCard { oracle_id: format!("o{i}"), name: f.name.clone(), qty: 1, board: Board::Main }, f));
    }
    let entries: Vec<Entry> = list.iter().map(|(c, f)| Entry { card: c, facts: Some(f) }).collect();
    analyze(&entries, None, &mut Cache::default())
}

#[test]
fn card_quality_pulls_toward_its_own_reading() {
    // No ranks: no reading, and the power level is the vectors' alone.
    let unranked = ranked_deck(30, "Draw a card.", "Instant", None);
    assert!(unranked.quality.is_none());
    // Staples read high and pull the level up; cards nobody plays read low and pull it down.
    let staples = ranked_deck(30, "Draw a card.", "Instant", Some(50));
    let obscure = ranked_deck(30, "Draw a card.", "Instant", Some(19_000));
    let (s, o) = (staples.quality.clone().unwrap(), obscure.quality.clone().unwrap());
    assert!(s.average > 0.55 && o.average <= 0.02, "{s:?} {o:?}");
    assert!(s.reading > o.reading && s.moved > 0.0, "{s:?} {o:?}");
    assert!(staples.power > unranked.power && staples.power > obscure.power);
    // Half the distance, and never more than a point.
    assert!(s.moved <= 1.0 && staples.power - unranked.power <= 1.05, "{s:?}");
}

#[test]
fn synergy_pieces_join_the_commanders_theme() {
    // Vanilla Knights earn nothing from their text; under a Knight commander they are the deck's tribe.
    let knights = ranked_deck(16, "", "Creature — Knight", None);
    let synergy = knights.vectors.iter().find(|v| v.key == classify::Vector::Threats).unwrap().groups.iter().find(|g| g.key == "synergy");
    assert_eq!(synergy.map(|g| g.cards.len()), Some(16));
    // The same cards under a commander that isn't a Knight aren't its synergy.
    let mut a = ranked_deck(16, "", "Creature — Soldier", None);
    let threats = a.vectors.remove(4);
    assert!(threats.groups.iter().all(|g| g.key != "synergy"));
}

#[test]
fn a_stronger_base_never_shows_a_lower_level() {
    for reading in [1.0, 4.8, 7.5, 10.0] {
        let mut last = 0.0;
        for i in 0..=400 {
            let base = 5.0 + i as f64 * 0.01;
            let (power, _, _) = settle(base, Some(reading), &[]);
            assert!(power >= last, "reading {reading}: base {base} shows {power} after {last}");
            last = power;
        }
        // Full pull below the fade, none above it.
        assert_eq!(settle(9.0, Some(reading), &[]).0, 9.0);
    }
    // The move never goes away from the reading, nor past it, nor past half the distance.
    for reading in [6.0, 7.3, 7.7, 8.0, 9.5] {
        for i in 0..=300 {
            let base = 6.0 + i as f64 * 0.01;
            let shift = quality_shift(base, reading);
            let full = (0.5 * (reading - base)).clamp(-1.0, 1.0);
            assert!(shift * full >= 0.0 && shift.abs() <= full.abs() + 1e-9, "base {base}, reading {reading}: moved {shift}, half the way {full}");
        }
    }
    // What card quality moved is what shows: a cap that holds both readings moved nothing.
    let cap = [Cap { at: 6.0, reason: "curve", note: "" }];
    assert_eq!(settle(6.5, Some(9.0), &cap), (6.0, cap.to_vec(), 0.0));
}

#[test]
fn unresolved_and_unknown_cards_count_as_unranked() {
    // One ranked spell is all the list's nonland cards: card quality reads it.
    let mut a = ranked_deck(1, "Draw a card.", "Instant", Some(50));
    assert!(a.quality.is_some());
    // Two pasted names that matched no card might be nonland cards without a rank.
    add_unresolved(&mut a, &["Mystery One".into(), "Mystery Two".into()]);
    assert!(a.quality.is_none());
    assert_eq!(a.power, ranked_deck(1, "Draw a card.", "Instant", None).power);
    // Cards missing from the card data count the same way.
    let spell = Facts { edhrec_rank: Some(50), ..card("Ranked Spell", 2.0, "Instant", "Draw a card.") };
    let list = [
        DeckCard { oracle_id: "a".into(), name: spell.name.clone(), qty: 1, board: Board::Main },
        DeckCard { oracle_id: "b".into(), name: "Gone".into(), qty: 2, board: Board::Main },
    ];
    let entries = [Entry { card: &list[0], facts: Some(&spell) }, Entry { card: &list[1], facts: None }];
    assert!(analyze(&entries, None, &mut Cache::default()).quality.is_none());
    // A list that keeps its reading counts the names too, so names added in turns add up.
    let mut b = ranked_deck(10, "Draw a card.", "Instant", Some(50));
    add_unresolved(&mut b, &(0..6).map(|i| format!("Name {i}")).collect::<Vec<_>>());
    assert_eq!(b.quality.as_ref().map(|q| (q.ranked, q.nonland)), Some((10, 16)));
    add_unresolved(&mut b, &(6..12).map(|i| format!("Name {i}")).collect::<Vec<_>>());
    assert!(b.quality.is_none());
}

#[test]
fn synergy_reads_whole_creature_types_beyond_the_five_themes_shown() {
    let bat = Facts { color_identity: "B".into(), ..card("Test Bat Lord", 3.0, "Legendary Creature — Bat", "Flying") };
    let cards = |ty: &str| -> Vec<Facts> { (0..10).map(|i| card(&format!("Card {i}"), 3.0, ty, "")).collect() };
    let names = |others: &[Facts]| {
        let mut all: Vec<(&Facts, i64)> = vec![(&bat, 1)];
        all.extend(others.iter().map(|f| (f, 1)));
        themes::with_commander(&all, &[&bat])
    };
    assert_eq!(names(&cards("Creature — Bat")).len(), 11);
    assert!(names(&cards("Battle — Siege")).is_empty());

    // Five bigger themes push the Bats out of the five shown; they are still synergy pieces.
    let mut list: Vec<(DeckCard, Facts)> = vec![(DeckCard { oracle_id: "c".into(), name: bat.name.clone(), qty: 1, board: Board::Commander }, bat.clone())];
    let texts = [
        ("Sorcery", "Create a 1/1 white Soldier creature token."),
        ("Sorcery", "Put a +1/+1 counter on target creature."),
        ("Sorcery", "Return target card from your graveyard to your hand."),
        ("Instant", "You gain 3 life."),
        ("Sorcery", "Goad target creature."),
    ];
    for (t, (ty, text)) in texts.iter().enumerate() {
        for i in 0..12 {
            let f = card(&format!("Theme {t} card {i}"), 2.0, ty, text);
            list.push((DeckCard { oracle_id: format!("t{t}-{i}"), name: f.name.clone(), qty: 1, board: Board::Main }, f));
        }
    }
    for (i, f) in cards("Creature — Bat").into_iter().enumerate() {
        list.push((DeckCard { oracle_id: format!("b{i}"), name: f.name.clone(), qty: 1, board: Board::Main }, f));
    }
    let entries: Vec<Entry> = list.iter().map(|(c, f)| Entry { card: c, facts: Some(f) }).collect();
    let a = analyze(&entries, None, &mut Cache::default());
    assert!(a.themes.iter().all(|t| t.key != "tribe:Bat"), "{:?}", a.themes.iter().map(|t| &t.key).collect::<Vec<_>>());
    let synergy = a.vectors.iter().find(|v| v.key == classify::Vector::Threats).unwrap().groups.iter().find(|g| g.key == "synergy").map(|g| g.cards.len());
    assert_eq!(synergy, Some(10));
}

#[test]
fn a_changeling_is_no_equipment() {
    let chip = Facts { color_identity: "U".into(), ..card("Test Chip", 2.0, "Legendary Artifact Creature — Equipment Jellyfish", "") };
    let shapeshifters: Vec<Facts> = (0..12).map(|i| card(&format!("Shifter {i}"), 2.0, "Creature — Shapeshifter", "Changeling (This card is every creature type.)")).collect();
    let mut all: Vec<(&Facts, i64)> = vec![(&chip, 1)];
    all.extend(shapeshifters.iter().map(|f| (f, 1)));
    // They are all Jellyfish, as changelings, but not Equipment.
    assert_eq!(themes::with_commander(&all, &[&chip]).len(), 13);
    let equipment_chip = Facts { type_line: "Legendary Artifact Creature — Equipment".into(), ..chip.clone() };
    let mut only: Vec<(&Facts, i64)> = vec![(&equipment_chip, 1)];
    only.extend(shapeshifters.iter().map(|f| (f, 1)));
    assert!(themes::with_commander(&only, &[&equipment_chip]).is_empty());
}
