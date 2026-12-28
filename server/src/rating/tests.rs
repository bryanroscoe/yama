use super::*;
use std::collections::HashMap;

fn day(s: &str) -> NaiveDate {
    NaiveDate::parse_from_str(s, "%Y-%m-%d").unwrap()
}

/// The prototype's inputs for the plan's familiar cards (Scryfall's bulk files of 23 Nov 2026,
/// `~/Developer/.agent-tasks/yama-card-power-20261123/work/final.py`), and the rating it gave.
/// Sol Ring's one combo counts as a popular one here; the prototype gave it 0.2 where v4 gives
/// 0.3, so its rating is the prototype's 88.547 plus 2 × log10(2).
/// (name, rank, cheapest price, identity, first printing, popular combos, precon printings, land, rating)
const FAMILIAR: [(&str, i64, f64, &str, &str, usize, i64, bool, f64); 12] = [
    ("Rhystic Study", 46, 63.18, "U", "2000-06-05", 0, 0, false, 100.0),
    ("Eladamri's Call", 788, 10.45, "GW", "2001-02-05", 0, 0, false, 88.584),
    ("Sol Ring", 1, 1.16, "", "1993-08-05", 1, 72, false, 89.149),
    ("Assassin's Trophy", 121, 1.17, "BG", "2018-10-05", 0, 2, false, 84.744),
    ("Culling the Weak", 489, 8.03, "B", "1998-06-15", 0, 0, false, 82.89),
    ("Cultivate", 20, 0.32, "G", "2010-07-16", 0, 32, false, 77.775),
    ("Command Tower", 2, 0.2, "", "2011-06-17", 0, 67, true, 75.348),
    ("Path of Ancestry", 15, 0.22, "", "2017-08-25", 0, 33, true, 67.787),
    ("Commander's Sphere", 57, 0.15, "", "2014-11-07", 0, 36, false, 66.739),
    ("Murder", 906, 0.11, "B", "2012-07-13", 0, 2, false, 61.704),
    ("The Tabernacle at Pendrell Vale", 8784, 3619.5, "", "1994-06-01", 0, 0, true, 57.971),
    ("Batterskull", 5092, 3.42, "", "2011-05-13", 0, 0, false, 53.628),
];

fn familiar(i: usize) -> Facts {
    let (name, rank, usd, ci, first, combos, precon, land, _) = FAMILIAR[i];
    Facts {
        oracle_id: format!("o{i}"),
        name: name.into(),
        type_line: if land { "Land".into() } else { "Sorcery".into() },
        identity: identity_bits(ci),
        commander: Some("legal".into()),
        layout: Some("normal".into()),
        rank: Some(rank),
        first: Some(day(first)),
        first_set: Some("Alpha".into()),
        usd: Some(usd),
        usd_date: Some("2026-11-23".into()),
        precon_printings: precon,
        combo_decks: vec![1_000; combos],
        ..Facts::default()
    }
}

#[test]
fn reproduces_the_prototype_on_its_own_inputs() {
    let facts: Vec<Facts> = (0..FAMILIAR.len()).map(familiar).collect();
    let rows = compute(&facts, &ColorShares::fallback(), &HashMap::new(), day("2026-11-23"), "now");
    for (i, row) in rows.iter().enumerate() {
        let (name, .., want) = FAMILIAR[i];
        let got = row.rating.unwrap();
        // Kept to one decimal.
        assert!((got - want).abs() <= 0.05 + 1e-9, "{name}: {got:.3}, the prototype gave {want}");
        assert_eq!(row.status, "rated");
    }
    let tier = |i: usize| rows[i].tier.clone();
    assert_eq!(tier(0).as_deref(), Some("top"));
    assert_eq!(tier(5).as_deref(), Some("strong"));
    assert_eq!(tier(7).as_deref(), Some("playable"));
    assert_eq!(tier(11), None, "Batterskull is just under Playable");
}

#[test]
fn the_deck_curve_passes_through_its_anchors() {
    for (rank, log) in ANCHORS {
        assert!((decks(rank as i64).log10() - log).abs() < 1e-9);
    }
    assert!(decks(40_000) == 10f64.powf(1.5));
    assert!(decks(100) > decks(101));
}

#[test]
fn only_combos_decks_really_run_count() {
    // Mirror-Mad Phantasm on 23 Dec 2026: 87 two-card combos, the most played in 915 decks.
    let mirror_mad: Vec<i64> = (0..87).map(|i| 915 - i * 10).collect();
    assert_eq!(popular_combos(&mirror_mad, Some(180.0)), 0);
    // Demonic Consultation with Thassa's Oracle, Laboratory Maniac, Jace, Approach; then two not.
    assert_eq!(popular_combos(&[156_058, 15_268, 9_792, 2_202, 999, 686], Some(300.0)), 4);
    // A card out four months has had a quarter of the time to get into decks; at nine, half.
    let combos = [1_000, 600, 250, 249];
    assert_eq!(popular_combos(&combos, Some(4.0)), 3);
    assert_eq!(popular_combos(&combos, Some(9.0)), 2);
    assert_eq!(popular_combos(&combos, Some(18.0)), 1);
    // Undated counts as long out, as it does for the age share.
    assert_eq!(popular_combos(&combos, None), 1);
}

#[test]
fn color_shares_count_every_commander_that_can_run_the_card() {
    let s = ColorShares::from_games([("U", 10), ("UB", 30), ("WUBRG", 60), ("R", 100)], "test");
    assert!((s.share(identity_bits("")) - 1.0).abs() < 1e-12);
    assert!((s.share(identity_bits("U")) - 0.5).abs() < 1e-12);
    assert!((s.share(identity_bits("UB")) - 0.45).abs() < 1e-12);
    assert!((s.share(identity_bits("G")) - 0.3).abs() < 1e-12);
    // About a quarter of games for a pair, an eighth for three colors, in the 23 Nov records.
    let f = ColorShares::fallback();
    assert!((0.2..0.3).contains(&f.share(identity_bits("UB"))));
    assert!((0.1..0.17).contains(&f.share(identity_bits("WUB"))));
}

#[test]
fn which_cards_get_a_row() {
    let today = day("2026-12-08");
    let base = familiar(2);
    let with = |g: &dyn Fn(&mut Facts)| {
        let mut f = base.clone();
        g(&mut f);
        status_of(&f, today)
    };
    assert_eq!(with(&|_| {}), Some(Status::Rated));
    assert_eq!(with(&|f| f.type_line = "Basic Land — Forest".into()), None);
    assert_eq!(with(&|f| f.commander = Some("banned".into())), None);
    assert_eq!(with(&|f| f.commander = Some("not_legal".into())), None);
    assert_eq!(with(&|f| f.rank = None), None, "an old card without a rank isn't rated");
    assert_eq!(with(&|f| f.first = Some(day("2026-11-13"))), Some(Status::New));
    assert_eq!(with(&|f| f.first = Some(day("2026-08-01"))), Some(Status::Rated), "16 weeks or more");
    assert_eq!(
        with(&|f| {
            f.first = Some(day("2026-11-13"));
            f.rank = None
        }),
        Some(Status::Unranked)
    );
    // Not out yet: Scryfall calls it not legal until release, and it has no rank.
    assert_eq!(
        with(&|f| {
            f.first = Some(day("2027-02-05"));
            f.commander = Some("not_legal".into());
            f.rank = None
        }),
        Some(Status::Prerelease)
    );
    assert_eq!(with(&|f| f.layout = Some("token".into())), None);
}

#[test]
fn a_new_cards_rank_is_read_for_its_age() {
    // Federation Resupply on 6 Dec 2026: #15,961 at 3.3 weeks. The plan's two-to-four-week line
    // on the rank alone says about #10,700.
    let read = predict_final_rank(3.3, 15_961);
    assert!((10_500..10_900).contains(&read), "{read}");
    // Deep Space 9: #10,099 then, the line alone about #4,838.
    let ds9 = predict_final_rank(3.3, 10_099);
    assert!((4_700..5_000).contains(&ds9), "{ds9}");
    // Older bands bend less.
    assert!(predict_final_rank(12.0, 10_099) > predict_final_rank(1.0, 10_099));
    // Ranked better than any card the backtest saw at its age, a card improves by the factor the
    // best of them did, not by the line carried on: #1,000 in its first week reads near #194,
    // not #20; at the edge the two agree.
    let hyped = predict_final_rank(1.0, 1_000);
    assert!((180..210).contains(&hyped), "{hyped}");
    assert!((predict_final_rank(1.0, 6_859) - predict_final_rank(1.0, 6_860)).abs() <= 1);
    for weeks in [1.0, 3.0, 6.0, 12.0] {
        assert!(predict_final_rank(weeks, 50) >= 5, "{weeks} weeks: {}", predict_final_rank(weeks, 50));
    }
}

#[test]
fn a_hyped_first_week_card_isnt_rated_over_sol_ring() {
    let mut f = familiar(0);
    f.rank = Some(1_000);
    f.usd = Some(5.0);
    f.first = Some(day("2026-12-03"));
    let rows = compute(&[f, familiar(2)], &ColorShares::fallback(), &HashMap::new(), day("2026-12-08"), "now");
    assert_eq!(rows[0].status, "new");
    // Without the edge it read as #20 and rated 96.5. Here its only look-alike to read is Sol
    // Ring, which lifts its estimate, and it still reads past #100 and under 90.
    assert!(rows[0].read_rank.unwrap() > 100, "{:?}", rows[0].read_rank);
    assert!(rows[0].rating.unwrap() < 90.0, "{:?} against Sol Ring's {:?}", rows[0].rating, rows[1].rating);
}

#[test]
fn the_tier_goes_with_the_number_shown() {
    // Whatever the rounding, a rating of 80.0 or more is Top and one under it isn't.
    let facts: Vec<Facts> = (0..FAMILIAR.len()).map(familiar).collect();
    for r in compute(&facts, &ColorShares::fallback(), &HashMap::new(), day("2026-11-23"), "now") {
        let v = r.rating.unwrap();
        assert_eq!((v * 10.0).round() / 10.0, v, "one decimal");
        assert_eq!(r.tier.as_deref(), tier_of(v));
    }
}

#[test]
fn looks_playable_never_leaves_commander_decks_box_bar() {
    // commander-decks keeps a new card in Playables when its rank is in the top 20,000 under
    // 8 weeks, or the top 15,000 at 8 to 16 (scripts/collection/piles.py). Every card Yama
    // marks Looks playable must be inside that bar, whatever its estimate and price.
    for tenths in (0..160).step_by(5) {
        let weeks = tenths as f64 / 10.0;
        for estimate in [-6.0, -2.25, 0.0, 0.3] {
            for usd in [None, Some(0.1), Some(5.0), Some(200.0)] {
                for rank in (1_000..60_000).step_by(500) {
                    let read = predict_final_rank_with(weeks, rank, estimate, usd);
                    if new_card_looks_playable(weeks, rank, read) {
                        assert!(rank <= box_bar(weeks), "{weeks} weeks, #{rank}, estimate {estimate}, {usd:?}");
                    }
                }
            }
        }
        // The rank-alone lines stay inside it by themselves.
        let first_out = (1..60_000).find(|r| predict_final_rank(weeks, *r) > LOOKS_PLAYABLE_RANK).unwrap();
        assert!(first_out <= box_bar(weeks), "at {weeks} weeks a card at #{first_out} would still look playable");
    }
    // A high estimate and price can carry the line past the bar; the mark doesn't follow it.
    assert!(predict_final_rank_with(3.0, 21_000, 0.3, Some(200.0)) <= LOOKS_PLAYABLE_RANK);
    assert!(!new_card_looks_playable(3.0, 21_000, 4_000));
}

#[test]
fn new_cards_get_their_place_in_their_release() {
    let today = day("2026-12-06");
    let star_trek = |i: usize, rank: i64| Facts {
        oracle_id: format!("t{i}"),
        name: format!("Trek {i}"),
        type_line: "Sorcery".into(),
        identity: identity_bits("W"),
        commander: Some("legal".into()),
        layout: Some("normal".into()),
        rank: Some(rank),
        first: Some(day("2026-11-13")),
        first_set: Some("Star Trek".into()),
        usd: Some(1.75),
        usd_date: Some("2026-12-06".into()),
        ..Facts::default()
    };
    let mut cards = vec![star_trek(0, 15_961), star_trek(1, 10_099), star_trek(2, 30_000), star_trek(3, 8_000)];
    cards[3].first_set = Some("Star Trek Commander".into());
    let rows = compute(&cards, &ColorShares::fallback(), &HashMap::new(), today, "now");
    let r = rows.iter().find(|r| r.oracle_id == "t0").unwrap();
    assert_eq!(r.status, "new");
    assert_eq!((r.set_place, r.set_size), (Some(3), Some(4)));
    assert_eq!(r.set_name.as_deref(), Some("Star Trek"));
    assert!(r.why.starts_with("3 weeks out and 3rd of Star Trek's 4 by EDHREC rank; cards at its rank and age ended near #10,"), "{}", r.why);
    assert!(!r.looks_playable, "#10,700 isn't in the top 5,000");
    let ds9 = rows.iter().find(|r| r.oracle_id == "t1").unwrap();
    assert!(ds9.looks_playable, "read for its age it points to about #4,838");
    let mark: Mark = serde_json::from_str(&ds9.mark).unwrap();
    assert_eq!(mark.weeks_out, Some(3.3));
    assert!(mark.looks_playable);
    // Read at the rank it points to, with no age share: that reading stands in for both.
    assert_eq!(ds9.age_share, Some(1.0));
    let read = terms(ds9.read_rank.unwrap(), ds9.color_share.unwrap(), 1.0, Some(1.75), 0, 0, false).rating();
    assert_eq!(ds9.rating, Some((read * 10.0).round() / 10.0));
}

#[test]
fn a_card_not_out_yet_says_when() {
    let mut f = familiar(0);
    f.first = Some(day("2027-02-05"));
    f.rank = None;
    f.commander = Some("not_legal".into());
    let rows = compute(&[f], &ColorShares::fallback(), &HashMap::new(), day("2026-12-08"), "now");
    assert_eq!(rows[0].status, "prerelease");
    assert_eq!(rows[0].rating, None);
    assert_eq!(rows[0].why, "Not released yet (Feb 5, 2027).");
    let mark: Mark = serde_json::from_str(&rows[0].mark).unwrap();
    assert_eq!(mark.releases_on.as_deref(), Some("2027-02-05"));
}

#[test]
fn a_missing_price_stays_missing() {
    let mut f = familiar(9);
    f.usd = None;
    f.usd_date = None;
    let rows = compute(&[f, familiar(9)], &ColorShares::fallback(), &HashMap::new(), day("2026-11-23"), "now");
    assert_eq!(rows[0].price_usd, None);
    assert_eq!(rows[0].price_date, None);
    assert!(rows[0].why.contains("no price"), "{}", rows[0].why);
    // Read at the $0.50 floor, which Murder's $0.11 already sits under.
    assert!((rows[0].rating.unwrap() - rows[1].rating.unwrap()).abs() < 1e-9);
}

#[test]
fn the_reasons_read_as_people_say_them() {
    assert_eq!(share_words(0.26), "about a quarter");
    assert_eq!(share_words(0.34), "about a third");
    assert_eq!(share_words(0.09), "about 9%");
    assert_eq!(share_words(0.005), "under 1%");
    assert_eq!(share_words(0.97), "nearly all");
    assert_eq!(decks_words(identity_bits("U")), "blue decks");
    assert_eq!(decks_words(identity_bits("WG")), "green-white decks");
    assert_eq!(decks_words(identity_bits("")), "all decks");
    assert_eq!(decks_words(identity_bits("WUB")), "the decks that can run it");
    assert_eq!(ordinal(42), "42nd");
    assert_eq!(ordinal(11), "11th");
    assert_eq!(ordinal(463), "463rd");
    assert_eq!(thousands(15961), "15,961");
    assert_eq!(thousands(462), "462");
    let rows = compute(&[familiar(0), familiar(7), familiar(10)], &ColorShares::fallback(), &HashMap::new(), day("2026-11-23"), "now");
    assert_eq!(rows[0].why, "In about a quarter of blue decks.");
    assert_eq!(rows[1].why, "In about 22% of all decks; 33 precon printings count against it.");
    assert_eq!(rows[2].why, "In under 1% of all decks; its price counts as $60.");
    let combos = compute(&[Facts { combo_decks: vec![1_000; 5], ..familiar(0) }], &ColorShares::fallback(), &HashMap::new(), day("2026-11-23"), "now");
    assert_eq!(combos[0].why, "In about a quarter of blue decks; in 5 popular combos.");
}

#[tokio::test]
async fn rebuilds_the_table_and_lists_carry_the_mark() {
    let pool = crate::db::test_pool().await;
    for (id, name, rank, ci, legal) in [("rs", "Rhystic Study", Some(46), "U", "legal"), ("plains", "Plains", None, "", "legal"), ("fed", "Federation Resupply", Some(15_961), "W", "legal"), ("soon", "Coming Soon", None, "R", "not_legal")] {
        sqlx::query("INSERT INTO cards (oracle_id, name, type_line, color_identity, legalities, edhrec_rank, updated_at) VALUES (?, ?, ?, ?, ?, ?, 'now')")
            .bind(id)
            .bind(name)
            .bind(if id == "plains" { "Basic Land — Plains" } else { "Enchantment" })
            .bind(ci)
            .bind(format!("{{\"commander\":\"{legal}\"}}"))
            .bind(rank)
            .execute(&pool)
            .await
            .unwrap();
    }
    let today = chrono::Utc::now().date_naive();
    let ago = |weeks: i64| (today - chrono::Duration::weeks(weeks)).format("%Y-%m-%d").to_string();
    let later = (today + chrono::Duration::days(60)).format("%Y-%m-%d").to_string();
    for (sid, oid, set, set_type, released, usd, foil, digital) in [
        ("rs1", "rs", "Prophecy", "expansion", "2000-06-05".to_string(), Some(63.18), None, 0),
        ("rs2", "rs", "Mystery Booster", "masters", "2019-11-07".to_string(), Some(70.0), Some(62.0), 0),
        ("rs3", "rs", "Arena", "expansion", "2021-01-01".to_string(), Some(1.0), None, 1),
        ("fed1", "fed", "Star Trek", "expansion", ago(3), Some(1.75), None, 0),
        ("soon1", "soon", "Next Set", "expansion", later.clone(), None, None, 0),
    ] {
        sqlx::query(
            "INSERT INTO printings (scryfall_id, oracle_id, name, set_code, set_name, collector_number, lang, released_at, set_type, digital, updated_at)
             VALUES (?, ?, 'x', 'x', ?, '1', 'en', ?, ?, ?, 'now')",
        )
        .bind(sid)
        .bind(oid)
        .bind(set)
        .bind(&released)
        .bind(set_type)
        .bind(digital)
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query("INSERT INTO price_latest (scryfall_id, date, usd, usd_foil) VALUES (?, '2026-12-07', ?, ?)").bind(sid).bind(usd).bind(foil).execute(&pool).await.unwrap();
    }
    // Rhystic Study's combos: only those of two or three cards that 1,000 decks run count. The new
    // card in the third and the sixth, three weeks out, needs 250.
    sqlx::query("INSERT INTO spellbook_cards (n, oracle_id) VALUES (1, 'rs'), (2, 'fed')").execute(&pool).await.unwrap();
    sqlx::query(
        "INSERT INTO spellbook_combos (n, id, cards, popularity, run) VALUES
         (1, 'two', 2, 1000, 'r'), (2, 'three', 3, 5000, 'r'), (3, 'new', 2, 250, 'r'), (4, 'four', 4, 9000, 'r'), (5, 'uncounted', 2, NULL, 'r'), (6, 'under', 2, 249, 'r')",
    )
    .execute(&pool)
    .await
    .unwrap();
    sqlx::query("INSERT INTO spellbook_combo_cards (card, combo) VALUES (1, 1), (1, 2), (1, 3), (2, 3), (1, 4), (1, 5), (1, 6), (2, 6)").execute(&pool).await.unwrap();
    // Read by id, not in the order they came in, so equally close cards never swap places.
    assert_eq!(load_facts(&pool).await.unwrap().iter().map(|f| f.oracle_id.as_str()).collect::<Vec<_>>(), ["fed", "plains", "rs", "soon"]);
    let s = refresh(&pool).await.unwrap();
    assert_eq!(s.rows, 3, "Rhystic Study, Federation Resupply and the card not out yet; no basic");
    assert_eq!(s.prerelease, 1);
    assert_eq!(s.color_source, "commander records of 23 Nov 2026");
    let rs = row_for(&pool, "rs").await.unwrap().unwrap();
    // The cheapest paper printing in any finish: the masters foil, never the Arena one.
    assert_eq!(rs.price_usd, Some(62.0));
    assert_eq!(rs.tier.as_deref(), Some("top"));
    assert_eq!(rs.combos, 2);
    assert!((rs.combo_term.unwrap() - 0.3 * 3f64.log10()).abs() < 1e-9);
    let fed = row_for(&pool, "fed").await.unwrap().unwrap();
    assert_eq!(fed.status, "new");
    assert_eq!(fed.combos, 1);
    assert_eq!(fed.set_name.as_deref(), Some("Star Trek"));
    assert_eq!((fed.set_place, fed.set_size), (Some(1), Some(1)));

    // Every card list reads the mark beside the card.
    let card: crate::cards::Card = sqlx::query_as(sqlx::AssertSqlSafe(format!("SELECT {} FROM cards WHERE oracle_id = 'rs'", crate::cards::CARD_COLUMNS))).fetch_one(&pool).await.unwrap();
    let mark = card.rating.unwrap();
    assert_eq!(mark.tier.as_deref(), Some("top"));
    assert_eq!(mark.status, "rated");
    let soon: crate::cards::Card = sqlx::query_as(sqlx::AssertSqlSafe(format!("SELECT {} FROM cards WHERE oracle_id = 'soon'", crate::cards::CARD_COLUMNS))).fetch_one(&pool).await.unwrap();
    assert_eq!(soon.rating.unwrap().releases_on.as_deref(), Some(later.as_str()));
    let plains: crate::cards::Card = sqlx::query_as(sqlx::AssertSqlSafe(format!("SELECT {} FROM cards WHERE oracle_id = 'plains'", crate::cards::CARD_COLUMNS))).fetch_one(&pool).await.unwrap();
    assert!(plains.rating.is_none());

    // A second rebuild replaces the rows rather than adding to them.
    refresh(&pool).await.unwrap();
    let n: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM card_ratings").fetch_one(&pool).await.unwrap();
    assert_eq!(n, 3);
}

#[test]
fn a_card_not_out_yet_is_estimated_from_what_it_plays_like() {
    let today = day("2026-12-08");
    let sorcery = |id: &str, name: &str, rank: i64, text: &str, first: &str| Facts {
        oracle_id: id.into(),
        name: name.into(),
        type_line: "Sorcery".into(),
        identity: identity_bits("W"),
        commander: Some("legal".into()),
        layout: Some("normal".into()),
        rank: Some(rank),
        first: Some(day(first)),
        usd: Some(1.0),
        usd_date: Some("2026-12-07".into()),
        text: text.into(),
        cmc: 2.0,
        rarity: 2,
        ..Facts::default()
    };
    let mut cards = vec![
        sorcery("armory", "Open the Armory", 646, "Search your library for an Aura or Equipment card, reveal it, put it into your hand, then shuffle.", "2021-07-23"),
        sorcery("bolt", "Lightning Bolt", 9000, "Lightning Bolt deals 3 damage to any target.", "1993-08-05"),
        sorcery("shock", "Shock", 12000, "Shock deals 2 damage to any target.", "1997-10-14"),
        sorcery("growth", "Rampant Growth", 30, "Search your library for a basic land card, put it onto the battlefield tapped, then shuffle.", "2000-10-02"),
    ];
    let mut soon = sorcery("soon", "Federation Resupply", 1, "Search your library for an Aura, Equipment or Spacecraft card, reveal it, put it into your hand, then shuffle.", "2027-02-05");
    soon.rank = None;
    soon.commander = Some("not_legal".into());
    cards.push(soon);
    let mut tags = HashMap::new();
    for (id, t) in [("armory", ["tutor-equipment", "tutor-to-hand"]), ("soon", ["tutor-equipment", "tutor-to-hand"]), ("growth", ["ramp", "tutor-to-battlefield"]), ("bolt", ["burn", "removal"]), ("shock", ["burn", "removal"])] {
        tags.insert(id.to_string(), t.iter().map(|s| s.to_string()).collect::<Vec<_>>());
    }
    let rows = compute(&cards, &ColorShares::fallback(), &tags, today, "now");
    let r = rows.iter().find(|r| r.oracle_id == "soon").unwrap();
    assert_eq!((r.status.as_str(), r.rating), ("prerelease", None));
    let near = &r.looks_like.as_ref().unwrap()[0];
    assert_eq!(near.name, "Open the Armory");
    assert!(near.closeness > 0.5, "{near:?}");
    let armory = rows.iter().find(|r| r.oracle_id == "armory").unwrap();
    assert_eq!(near.rating, armory.rating.unwrap());
    // Half its near twin's rating, half its kind's (the four established two-mana rare sorceries).
    let est = r.estimate.unwrap();
    assert!(est > 40.0 && est < armory.rating.unwrap(), "{est}");
    assert!(r.why.starts_with("Not released yet (Feb 5, 2027); plays like Open the Armory ("), "{}", r.why);
    assert!(r.why.contains(", so an estimate of "), "{}", r.why);
    let mark: Mark = serde_json::from_str(&r.mark).unwrap();
    assert_eq!(mark.estimate, Some(est));
}

#[test]
fn a_new_cards_line_reads_its_estimate_and_price() {
    // Federation Resupply on 6 Dec 2026: #15,961 at 3.3 weeks, estimate 49 (index -2.25), $1.75:
    // the plan's two-to-four-week line with all three says #6,649.
    let read = predict_final_rank_with(3.3, 15_961, (49.0 - 94.0) / 20.0, Some(1.75));
    assert!((6_550..6_800).contains(&read), "{read}");
    // No price reads as the line's -1, a little lower than a real one.
    assert!(predict_final_rank_with(3.3, 15_961, -2.25, None) > read);
    // In the first fortnight price isn't in the line.
    assert_eq!(predict_final_rank_with(1.0, 15_961, -2.25, None), predict_final_rank_with(1.0, 15_961, -2.25, Some(50.0)));
    // Past the best early rank seen, the edge's factor holds, as without the estimate.
    let hyped = predict_final_rank_with(1.0, 1_000, -1.0, Some(5.0));
    assert!(hyped > 100, "{hyped}");
}

#[test]
fn a_rated_card_keeps_its_estimate_beside_its_rating_for_six_months() {
    // Kang the Conqueror, Baxter Building and Alicia Masters were about 5.4 months out on 8 Dec
    // 2026, past the 16 weeks their rank is read for their age, and had no estimate. The plan's
    // stage 1 and commander-decks' box rule read a new card's estimate for six months.
    let today = day("2026-12-08");
    let shares = ColorShares::fallback();
    let tutor = "Search your library for an Aura or Equipment card, reveal it, put it into your hand, then shuffle.";
    let card = |id: &str, name: &str, rank: i64, text: &str, first: NaiveDate| Facts {
        oracle_id: id.into(),
        name: name.into(),
        type_line: "Sorcery".into(),
        identity: identity_bits("W"),
        commander: Some("legal".into()),
        layout: Some("normal".into()),
        rank: Some(rank),
        first: Some(first),
        usd: Some(1.0),
        usd_date: Some("2026-12-07".into()),
        text: text.into(),
        cmc: 2.0,
        rarity: 2,
        ..Facts::default()
    };
    let ago = |days: i64| today - chrono::Duration::days(days);
    let cards = vec![
        card("armory", "Open the Armory", 646, tutor, day("2021-07-23")),
        card("bolt", "Lightning Bolt", 9000, "Lightning Bolt deals 3 damage to any target.", day("1993-08-05")),
        card("growth", "Rampant Growth", 30, "Search your library for a basic land card, put it onto the battlefield tapped, then shuffle.", day("2000-10-02")),
        card("fresh", "Fresh Tutor", 9000, tutor, ago(70)),
        card("kang", "Kang Tutor", 9000, tutor, ago(164)),
        // Six months is 182.6 days: one day either side of it.
        card("last", "Last Day Tutor", 9000, tutor, ago(182)),
        card("past", "Past Tutor", 9000, tutor, ago(183)),
    ];
    let rows = compute(&cards, &shares, &HashMap::new(), today, "now");
    let row = |id: &str| rows.iter().find(|r| r.oracle_id == id).unwrap();

    let kang = row("kang");
    assert_eq!((kang.status.as_str(), kang.provisional), ("rated", true));
    let est = kang.estimate.expect("an estimate under six months out");
    let near = &kang.looks_like.as_ref().unwrap()[0];
    assert_eq!(near.name, "Open the Armory");
    // The rating is its own rank's with the age share, as without the estimate.
    let f = cards.iter().find(|f| f.oracle_id == "kang").unwrap();
    let alone = terms(9000, shares.share(f.identity), age_share(164.0 / 365.25 * 12.0), f.usd, 0, f.precon_printings, false);
    assert_eq!(kang.rating, Some(round1(alone.rating())));
    assert_eq!(kang.read_rank, Some(9000));
    assert!(!kang.looks_playable);
    // Said as new cards say it, and carried in the mark the lists, the offline copy and the
    // MCP read.
    let said = format!(" decks; estimate {} from what it plays like, Open the Armory (", est.floor());
    assert!(kang.why.starts_with("In ") && kang.why.contains(&said) && kang.why.ends_with(")."), "{}", kang.why);
    let mark: Mark = serde_json::from_str(&kang.mark).unwrap();
    assert_eq!((mark.rating, mark.estimate), (kang.rating, Some(est)));

    // A new card's estimate is unchanged: read into its rating.
    let fresh = row("fresh");
    assert_eq!(fresh.status, "new");
    assert_eq!(fresh.estimate, Some(est));

    assert!(row("last").estimate.is_some());
    let past = row("past");
    assert_eq!((past.estimate.as_ref(), past.looks_like.as_ref(), past.provisional), (None, None, false));
    assert!(!past.why.contains("estimate"), "{}", past.why);
    assert_eq!(serde_json::from_str::<Mark>(&past.mark).unwrap().estimate, None);
    // Established cards never carry one.
    assert_eq!(row("armory").estimate, None);
}

/// Card Kingdom's buylist beside a new card's rating (27 Dec 2026): its best nonfoil offer, dated,
/// said in the reason of a card under six months out, and never in the number.
#[tokio::test]
async fn a_new_cards_reason_says_card_kingdom_is_buying_it() {
    let pool = crate::db::test_pool().await;
    let today = day("2026-12-27");
    // (printing, card, first printed, set type, EDHREC rank, cents offered: nonfoil, foil)
    let printings = [
        ("fed-trk", "fed", "2026-11-13", "expansion", Some(15_961), Some(200), Some(1650)),
        ("fed-alt", "fed", "2026-11-13", "expansion", Some(15_961), Some(230), None),
        // Not a copy for a deck.
        ("fed-gold", "fed", "2026-11-13", "memorabilia", Some(15_961), Some(9900), None),
        ("foil-only", "foil", "2026-11-13", "expansion", Some(20_000), None, Some(500)),
        ("not-buying", "none", "2026-11-13", "expansion", Some(20_001), None, None),
        ("settling", "settling", "2026-07-10", "expansion", Some(9_000), Some(125), None),
        ("old", "old", "2026-06-26", "expansion", Some(9_001), Some(300), None),
        ("soon", "soon", "2027-02-05", "expansion", None, Some(75), None),
    ];
    let feed = crate::prices::mtgjson::CARDKINGDOM;
    let read_on = crate::prices::day_of("2026-12-26").unwrap();
    for (sid, oid, first, set_type, rank, nonfoil, foil) in printings {
        sqlx::query("INSERT OR IGNORE INTO cards (oracle_id, name, type_line, color_identity, legalities, edhrec_rank, updated_at) VALUES (?1, ?1, 'Sorcery', 'W', ?2, ?3, 'now')")
            .bind(oid)
            .bind(if oid == "soon" { r#"{"commander":"not_legal"}"# } else { r#"{"commander":"legal"}"# })
            .bind(rank)
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query(
            "INSERT INTO printings (scryfall_id, oracle_id, name, set_code, set_name, collector_number, lang, released_at, set_type, digital, updated_at)
             VALUES (?, ?, 'x', 'x', 'Star Trek', '1', 'en', ?, ?, 0, 'now')",
        )
        .bind(sid)
        .bind(oid)
        .bind(first)
        .bind(set_type)
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query("INSERT INTO price_printing (scryfall_id) VALUES (?)").bind(sid).execute(&pool).await.unwrap();
        for (series, cents) in [(23, nonfoil), (24, foil)] {
            if let Some(cents) = cents {
                sqlx::query("INSERT INTO price_point (printing, series, day, cents) SELECT id, ?, ?, ? FROM price_printing WHERE scryfall_id = ?")
                    .bind(series)
                    .bind(read_on - 5)
                    .bind(cents)
                    .bind(sid)
                    .execute(&pool)
                    .await
                    .unwrap();
            }
        }
    }
    let observe = async |feed: &str, on: i64| {
        sqlx::query("INSERT INTO price_observation (feed, day, observed_at, printings) VALUES (?, ?, 'now', 1)").bind(feed).bind(on).execute(&pool).await.unwrap();
    };
    let row = async |oid: &str| row_for(&pool, oid).await.unwrap().unwrap();

    // Card Kingdom's list has never been read: nothing is said of it.
    rebuild(&pool, today).await.unwrap();
    let before = row("fed").await;
    assert_eq!((before.ck_offer_usd, before.ck_offer_date.as_deref()), (None, None));
    assert!(!before.why.contains("Card Kingdom"), "{}", before.why);

    // Its best nonfoil offer on any real printing, with the day the list was last read.
    observe(feed, read_on).await;
    rebuild(&pool, today).await.unwrap();
    let fed = row("fed").await;
    assert_eq!((fed.ck_offer_usd, fed.ck_offer_date.as_deref()), (Some(2.3), Some("2026-12-26")));
    assert_eq!(fed.why, format!("{} Card Kingdom is buying it, for up to $2.30 (Dec 26, 2026).", before.why));
    let mark: Mark = serde_json::from_str(&fed.mark).unwrap();
    assert_eq!(mark.why, fed.why, "every list's mark carries the reason");
    // Beside the rating, never in it.
    assert_eq!((fed.rating, &fed.tier, fed.looks_playable, fed.estimate, fed.index()), (before.rating, &before.tier, before.looks_playable, before.estimate, before.index()));

    // Only a foil offer, or none: silence, not "isn't buying it", and never $0.
    for oid in ["foil", "none"] {
        let r = row(oid).await;
        assert_eq!(r.ck_offer_usd, None, "{oid}");
        assert!(!r.why.contains("Card Kingdom"), "{}", r.why);
    }
    // Rated from its own rank but still under six months out; not out yet; and just past six months.
    let settling = row("settling").await;
    assert_eq!((settling.status.as_str(), settling.provisional), ("rated", true));
    assert!(settling.why.ends_with(" Card Kingdom is buying it, for up to $1.25 (Dec 26, 2026)."), "{}", settling.why);
    let soon = row("soon").await;
    assert!(soon.why.starts_with("Not released yet (Feb 5, 2027)") && soon.why.ends_with("for up to $0.75 (Dec 26, 2026)."), "{}", soon.why);
    assert_eq!((row("old").await.ck_offer_usd, row("old").await.provisional), (None, false));

    // The store stops buying the better printing, then the card altogether.
    let stop = async |sid: &str, on: i64| {
        sqlx::query("INSERT INTO price_point (printing, series, day, cents) SELECT id, 23, ?, NULL FROM price_printing WHERE scryfall_id = ?").bind(on).bind(sid).execute(&pool).await.unwrap();
    };
    stop("fed-alt", read_on + 1).await;
    observe(feed, read_on + 1).await;
    rebuild(&pool, today).await.unwrap();
    assert_eq!(row("fed").await.ck_offer_usd, Some(2.0));
    stop("fed-trk", read_on + 2).await;
    observe(feed, read_on + 2).await;
    rebuild(&pool, day("2026-12-28")).await.unwrap();
    assert_eq!(row("fed").await.ck_offer_usd, None);

    // A list last read over a week ago says nothing about today.
    assert!(row("settling").await.ck_offer_usd.is_some());
    rebuild(&pool, day("2027-01-04")).await.unwrap();
    assert!(row("settling").await.ck_offer_usd.is_some(), "seven days on");
    rebuild(&pool, day("2027-01-05")).await.unwrap();
    assert_eq!(row("settling").await.ck_offer_usd, None);
}

#[test]
fn a_tag_brings_the_broader_ones_above_it_and_a_cycle_goes_with_all_under_it() {
    let pairs = |of: &[(&str, &str)]| of.iter().map(|(a, b)| (a.to_string(), b.to_string())).collect::<Vec<_>>();
    let mut parents: HashMap<String, Vec<String>> = HashMap::new();
    for (slug, parent) in pairs(&[("tutor-equipment", "tutor-artifact"), ("tutor-artifact", "tutor"), ("spellbombs", "cycle"), ("spellbombs", "card-advantage"), ("loop-a", "loop-b"), ("loop-b", "loop-a")]) {
        parents.entry(slug).or_default().push(parent);
    }
    let tags = with_broader_tags(pairs(&[("armory", "tutor-equipment"), ("armory", "tutor"), ("bomb", "spellbombs"), ("odd", "loop-a"), ("named", "single-english-word-name")]), &parents);
    assert_eq!(tags["armory"], ["tutor", "tutor-artifact", "tutor-equipment"]);
    assert_eq!(tags["bomb"], ["card-advantage"], "the cycle goes, what it also is stays");
    assert_eq!(tags["odd"], ["loop-a", "loop-b"]);
    assert!(tags["named"].is_empty());
}

#[test]
fn a_card_for_one_kind_of_deck_is_also_rated_in_it() {
    let tags: HashMap<String, Vec<String>> = [("o3", vec!["typal-elf"]), ("o10", vec!["typal-elf"]), ("lord", vec!["typal-elf"]), ("other", vec![])].into_iter().map(|(id, t)| (id.to_string(), t.into_iter().map(str::to_string).collect())).collect();
    let mut shares = ColorShares::from_games([("BG", 50_000), ("WUBRG", 950_000)], "commander records");
    shares.commanders = vec![theme::commander("lord", "BG", 50_000), theme::commander("other", "WUBRG", 950_000)];
    let facts = vec![familiar(3), familiar(10), familiar(0)];
    let rows = compute(&facts, &shares, &tags, day("2026-11-23"), "now");
    // The rating itself is what it is without the theme.
    let plain = compute(&facts, &shares, &HashMap::new(), day("2026-11-23"), "now");
    for (r, p) in rows.iter().zip(&plain) {
        assert_eq!((r.rating, &r.tier, r.index()), (p.rating, &p.tier, p.index()));
        assert_eq!((p.theme.as_deref(), p.theme_rating), (None, None));
    }
    let trophy = &rows[0];
    assert_eq!(trophy.theme.as_deref(), Some("typal-elf"));
    // 0.3 × log10(1 ÷ (0.05 + 0.004)) on the index, or as far as every Elf deck running it.
    let lift = 0.3 * (1.0f64 / 0.054).log10().min(-trophy.play_term.unwrap());
    assert_eq!(trophy.theme_rating, Some(round1(rating_of(trophy.index().unwrap() + lift))));
    assert!(trophy.theme_rating > trophy.rating);
    let said = format!(" Rates {} in Elf decks.", trophy.theme_rating.unwrap().floor());
    assert!(trophy.why.ends_with(&said), "{}", trophy.why);
    let mark: Mark = serde_json::from_str(&trophy.mark).unwrap();
    assert_eq!(mark.why, trophy.why);
    // A card with no tags has no theme.
    assert_eq!((rows[2].theme.as_deref(), rows[2].theme_rating), (None, None));
    assert!(!rows[2].why.contains(" in Elf decks"));
}
