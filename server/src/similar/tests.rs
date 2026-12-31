use super::*;
use crate::testutil::{app, send, state, user};
use axum::http::{Method, StatusCode};
use serde_json::Value;

/// (id, name, mana cost, mana value, colors, type line, text, size, rating)
type Seed = (&'static str, &'static str, &'static str, f64, &'static str, &'static str, &'static str, Option<(&'static str, &'static str)>, Option<f64>);

const CARDS: [Seed; 14] = [
    ("lead", "Test Commander", "{G}{W}", 2.0, "GW", "Legendary Creature — Elf", "Whenever you cast a spell, you gain 1 life.", Some(("2", "2")), Some(50.0)),
    ("beast", "Beast Within", "{2}{G}", 3.0, "G", "Instant", "Destroy target permanent. Its controller creates a 3/3 green Beast creature token.", None, Some(85.0)),
    ("gift", "Generous Gift", "{2}{W}", 3.0, "W", "Instant", "Destroy target permanent. Its controller creates a 3/3 green Elephant creature token.", None, Some(78.0)),
    ("pest", "Pest Problem", "{2}{W}", 3.0, "W", "Sorcery", "Destroy target permanent. Its controller creates a 1/1 black Pest creature token.", None, Some(20.0)),
    ("hydra", "Blue Within", "{2}{U}", 3.0, "U", "Instant", "Destroy target permanent. Its controller creates a 3/3 blue Hydra creature token.", None, Some(99.0)),
    ("out", "Banned Within", "{2}{G}", 3.0, "G", "Instant", "Destroy target permanent. Its controller creates a 3/3 green Beast creature token.", None, None),
    ("llanowar", "Llanowar Elves", "{G}", 1.0, "G", "Creature — Elf Druid", "{T}: Add {G}.", Some(("1", "1")), Some(80.0)),
    ("mystic", "Elvish Mystic", "{G}", 1.0, "G", "Creature — Elf Druid", "{T}: Add {G}.", Some(("1", "1")), Some(73.0)),
    ("hierarch", "Big Mystic", "{G}", 1.0, "G", "Creature — Elf Druid", "{T}: Add {G}.", Some(("1", "3")), Some(99.0)),
    ("draw", "Plain Draw", "{1}{G}", 2.0, "G", "Sorcery", "Draw two cards.", None, Some(60.0)),
    ("azorius", "Azorius Signet", "{2}", 2.0, "WU", "Artifact", "{1}, {T}: Add {W}{U}.", None, Some(70.0)),
    ("boros", "Boros Signet", "{2}", 2.0, "WR", "Artifact", "{1}, {T}: Add {R}{W}.", None, Some(68.0)),
    ("land", "Mana Grove", "", 0.0, "G", "Land", "{T}: Add {G}.", None, Some(60.0)),
    ("forest", "Forest", "", 0.0, "G", "Basic Land — Forest", "({T}: Add {G}.)", None, None),
];

async fn seed(pool: &SqlitePool) {
    for (id, name, cost, mv, colors, type_line, text, size, rating) in CARDS {
        let legal = if id == "out" { "banned" } else { "legal" };
        sqlx::query(
            "INSERT INTO cards (oracle_id, name, mana_cost, cmc, type_line, oracle_text, colors, color_identity, power, toughness, legalities, default_printing, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, json_object('commander', ?), ?, 'now')",
        )
        .bind(id)
        .bind(name)
        .bind(cost)
        .bind(mv)
        .bind(type_line)
        .bind(text)
        .bind(colors)
        .bind(colors)
        .bind(size.map(|s| s.0))
        .bind(size.map(|s| s.1))
        .bind(legal)
        .bind(format!("p-{id}"))
        .execute(pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO printings (scryfall_id, oracle_id, name, set_code, set_name, collector_number, lang, finishes, updated_at) VALUES (?, ?, ?, 'tst', 'Test', '1', 'en', '[\"nonfoil\"]', 'now')",
        )
        .bind(format!("p-{id}"))
        .bind(id)
        .bind(name)
        .execute(pool)
        .await
        .unwrap();
        if let Some(r) = rating {
            sqlx::query("INSERT INTO card_ratings (oracle_id, status, rating, why, mark, method, computed_at) VALUES (?, 'rated', ?, '', json_object('status', 'rated', 'rating', ?, 'why', ''), 'm', '2026-12-28T00:00:00Z')")
                .bind(id)
                .bind(r)
                .bind(r)
                .execute(pool)
                .await
                .unwrap();
        }
    }
}

async fn copy(pool: &SqlitePool, owner: &str, card: &str, proxy: bool, container: Option<&str>) {
    sqlx::query(
        "INSERT INTO collection_items (id, owner_id, scryfall_id, qty, condition, finish, lang, altered, signed, misprint, proxy, container_id, created_at, updated_at)
         VALUES (?, ?, ?, 1, 'NM', 'nonfoil', 'en', 0, 0, 0, ?, ?, 'now', 'now')",
    )
    .bind(crate::util::new_id())
    .bind(owner)
    .bind(format!("p-{card}"))
    .bind(proxy)
    .bind(container)
    .execute(pool)
    .await
    .unwrap();
}

async fn container(pool: &SqlitePool, owner: &str, id: &str, kind: &str) {
    sqlx::query("INSERT INTO containers (id, owner_id, kind, name, created_at) VALUES (?, ?, ?, ?, 'now')").bind(id).bind(owner).bind(kind).bind(id).execute(pool).await.unwrap();
}

/// A deck of these cards, under the seeded commander.
async fn deck_of(pool: &SqlitePool, owner: &str, main: &[&str]) -> String {
    deck_led_by(pool, owner, &["lead"], main).await
}

async fn deck_led_by(pool: &SqlitePool, owner: &str, lead: &[&str], main: &[&str]) -> String {
    let card = |id: &str, board| DeckCard { oracle_id: id.into(), name: CARDS.iter().find(|c| c.0 == id).unwrap().1.into(), qty: 1, board };
    let cards = lead.iter().map(|id| card(id, Board::Commander)).chain(main.iter().map(|id| card(id, Board::Main))).collect();
    crate::decks::create_deck_with_cards(pool, owner, "Test deck", None, cards).await.unwrap()
}

fn ids(half: &Value) -> Vec<&str> {
    half.as_array().unwrap().iter().map(|c| c["oracle_id"].as_str().unwrap()).collect()
}

#[tokio::test]
async fn cards_that_do_the_same_job_come_best_first_and_yours_apart() {
    let (app, pool) = app().await;
    seed(&pool).await;
    let (me, token) = user(&pool, "me@example.com").await;
    let (status, all) = send(&app, Method::GET, "/api/cards/beast/similar", Some(&token), None).await;
    assert_eq!(status, StatusCode::OK, "{all}");
    // Closeness first and the rating with it: the sorcery nobody plays comes last, and nothing banned.
    let others = ids(&all["others"]);
    assert_eq!((others.len(), others[2]), (3, "pest"), "{all}");
    assert!(others.contains(&"gift") && others.contains(&"hydra") && ids(&all["yours"]).is_empty(), "{all}");
    assert!(all["others"][0]["closeness"].as_f64().unwrap() > 0.25 && all["others"][0]["owned"] == 0, "{all}");

    // A proxy isn't free, nor is a copy a deck holds: in its box, a box it is linked to, its
    // spares, or a section inside one of them, however deep. One in a binder's section is.
    let deck = deck_of(&pool, &me, &["beast"]).await;
    for (id, kind, inside) in [
        ("deckbox", "deck", None),
        ("linked", "box", None),
        ("divider", "box", Some("linked")),
        ("behind it", "box", Some("divider")),
        ("spares", "box", None),
        ("binder", "binder", None),
        ("page", "binder", Some("binder")),
    ] {
        container(&pool, &me, id, kind).await;
        sqlx::query("UPDATE containers SET parent_id = ? WHERE id = ?").bind(inside).bind(id).execute(&pool).await.unwrap();
    }
    sqlx::query("UPDATE decks SET container_id = 'linked', spares_container_id = 'spares' WHERE id = ?").bind(&deck).execute(&pool).await.unwrap();
    copy(&pool, &me, "gift", true, None).await;
    copy(&pool, &me, "gift", false, Some("deckbox")).await;
    for held in ["linked", "divider", "behind it", "spares"] {
        copy(&pool, &me, "hydra", false, Some(held)).await;
    }
    copy(&pool, &me, "pest", false, Some("page")).await;
    let (_, mine) = send(&app, Method::GET, "/api/cards/beast/similar", Some(&token), None).await;
    assert_eq!(ids(&mine["yours"]), ["pest"], "{mine}");
    assert_eq!((mine["yours"][0]["free"].as_i64(), mine["yours"][0]["owned_in"].as_str()), (Some(1), Some("page")), "{mine}");
    let gift = mine["others"].as_array().unwrap().iter().find(|c| c["oracle_id"] == "gift").unwrap();
    assert_eq!((gift["free"].as_i64(), gift["owned"].as_i64()), (Some(0), Some(2)), "{gift}");

    // For a deck: its commander's colors, and nothing it already has.
    let (_, fit) = send(&app, Method::GET, &format!("/api/cards/pest/similar?deck={deck}"), Some(&token), None).await;
    assert_eq!((ids(&fit["yours"]).len(), ids(&fit["others"])[0]), (0, "gift"), "{fit}");
    assert!(!ids(&fit["others"]).iter().any(|c| ["beast", "hydra"].contains(c)), "one it has and one in blue: {fit}");

    // Another account has none of this, and can't read the deck.
    let (them, other) = user(&pool, "other@example.com").await;
    let (_, theirs) = send(&app, Method::GET, "/api/cards/beast/similar", Some(&other), None).await;
    assert!(ids(&theirs["yours"]).is_empty() && theirs["others"].as_array().unwrap().iter().all(|c| c["owned"] == 0), "{theirs}");
    for path in [format!("/api/cards/pest/similar?deck={deck}"), format!("/api/decks/{deck}/fits"), "/api/cards/nothing/similar".into()] {
        assert_eq!(send(&app, Method::GET, &path, Some(&other), None).await.0, StatusCode::NOT_FOUND, "{path}");
    }
    assert_eq!(send(&app, Method::GET, "/api/cards/beast/similar", None, None).await.0, StatusCode::UNAUTHORIZED);
    // Nor is a box of theirs ever named, should a copy of mine point at one.
    container(&pool, &them, "theirs", "binder").await;
    copy(&pool, &me, "mystic", false, Some("theirs")).await;
    let (_, mine) = send(&app, Method::GET, "/api/cards/llanowar/similar", Some(&token), None).await;
    assert_eq!((ids(&mine["yours"]), mine["yours"][0]["owned_in"].as_str()), (vec!["mystic"], None), "{mine}");
    // A basic land and a banned card have nothing to compare, which isn't an error.
    for id in ["forest", "out"] {
        let (status, none) = send(&app, Method::GET, &format!("/api/cards/{id}/similar"), Some(&token), None).await;
        assert_eq!((status, ids(&none["others"]).len()), (StatusCode::OK, 0), "{id}");
    }
}

#[tokio::test]
async fn the_same_card_under_another_name_is_first_and_marked() {
    let (app, pool) = app().await;
    seed(&pool).await;
    let (_, token) = user(&pool, "me@example.com").await;
    let (_, r) = send(&app, Method::GET, "/api/cards/llanowar/similar?limit=2", Some(&token), None).await;
    // The better played 1/3 is close, but it isn't the same card.
    assert_eq!(ids(&r["others"]), ["mystic", "hierarch"], "{r}");
    assert_eq!((r["others"][0]["same"].as_bool(), r["others"][1].get("same")), (Some(true), None), "{r}");
    // Two signets differ only in the colors of their mana: close, and not the same card.
    let (_, r) = send(&app, Method::GET, "/api/cards/azorius/similar?limit=1", Some(&token), None).await;
    assert_eq!((ids(&r["others"]), r["others"][0].get("same")), (vec!["boros"], None), "{r}");
}

#[tokio::test]
async fn a_deck_is_offered_cards_like_its_own_in_its_colors() {
    let (app, pool) = app().await;
    seed(&pool).await;
    let (me, token) = user(&pool, "me@example.com").await;
    let deck = deck_of(&pool, &me, &["beast", "llanowar", "land"]).await;
    copy(&pool, &me, "gift", false, None).await;
    let (status, r) = send(&app, Method::GET, &format!("/api/decks/{deck}/fits"), Some(&token), None).await;
    assert_eq!(status, StatusCode::OK, "{r}");
    assert_eq!(ids(&r["yours"]), ["gift"], "{r}");
    assert_eq!(r["yours"][0]["like"], serde_json::json!(["Beast Within"]), "{r}");
    let others = ids(&r["others"]);
    assert!(others.contains(&"mystic") && others.contains(&"pest"), "{r}");
    // Not a blue or banned card, a land, or one the deck has.
    assert!(["hydra", "out", "forest", "land", "beast", "llanowar", "lead"].iter().all(|id| !others.contains(id)), "{r}");

    // With no commander yet its colors are its cards', basic lands among them; and a commander that
    // is banned still gives the deck its colors.
    for (lead, main) in [(&[][..], &["gift", "forest"][..]), (&["out"][..], &["gift"][..])] {
        let deck = deck_led_by(&pool, &me, lead, main).await;
        let (_, r) = send(&app, Method::GET, &format!("/api/decks/{deck}/fits"), Some(&token), None).await;
        let others = ids(&r["others"]);
        assert!(others.contains(&"beast") && !others.contains(&"hydra") && ids(&r["yours"]).is_empty(), "{lead:?} {main:?}: {r}");
    }
}

/// Give a card a market price in its one printing, and maybe the Game Changer flag.
async fn set(pool: &SqlitePool, card: &str, usd: Option<f64>, game_changer: bool) {
    sqlx::query("UPDATE cards SET game_changer = ? WHERE oracle_id = ?").bind(game_changer).bind(card).execute(pool).await.unwrap();
    if let Some(usd) = usd {
        sqlx::query("INSERT INTO price_latest (scryfall_id, date, usd) VALUES (?, '2026-12-30', ?)").bind(format!("p-{card}")).bind(usd).execute(pool).await.unwrap();
    }
}

#[tokio::test]
async fn a_deck_is_told_why_a_card_fits_and_what_is_strong_anywhere() {
    let (app, pool) = app().await;
    seed(&pool).await;
    let (me, token) = user(&pool, "me@example.com").await;
    let deck = deck_of(&pool, &me, &["llanowar", "land"]).await;
    let (_, r) = send(&app, Method::GET, &format!("/api/decks/{deck}/fits?limit=2"), Some(&token), None).await;
    // The deck is Elves: they come first, and the best rated of the rest stands apart.
    let mut first = ids(&r["others"]);
    first.sort_unstable();
    assert_eq!(first, ["hierarch", "mystic"], "{r}");
    assert_eq!(r["others"][0]["shares"][0], serde_json::json!({"what": "Elf", "cards": 2}), "{r}");
    assert_eq!(ids(&r["staples"]), ["beast", "gift"], "{r}");
    assert!(r["staples"][0].get("shares").is_none() && r["staples"][0].get("like").is_none(), "{r}");
}

#[tokio::test]
async fn a_price_and_a_bracket_rule_cards_out() {
    let (app, pool) = app().await;
    seed(&pool).await;
    let (me, token) = user(&pool, "me@example.com").await;
    for (card, usd, changer) in [("mystic", Some(0.5), false), ("hierarch", Some(30.0), false), ("beast", Some(2.0), true), ("gift", Some(40.0), false), ("draw", None, false)] {
        set(&pool, card, usd, changer).await;
    }
    let deck = deck_of(&pool, &me, &["llanowar", "land"]).await;
    copy(&pool, &me, "gift", false, None).await;
    let ask = async |more: &str| send(&app, Method::GET, &format!("/api/decks/{deck}/fits?limit=40{more}"), Some(&token), None).await;
    let every = |r: &Value| -> Vec<String> { ["yours", "others", "staples"].iter().flat_map(|l| ids(&r[*l]).into_iter().map(str::to_string)).collect() };
    let has = |r: &Value, id: &str| every(r).iter().any(|c| c == id);

    // With no Game Changer in it and no bracket given, it is Bracket 2 and is offered none.
    let (_, r) = ask("").await;
    assert_eq!((r["bracket"].as_i64(), r["no_game_changers"].as_bool()), (Some(2), Some(true)), "{r}");
    assert!(!has(&r, "beast") && has(&r, "hierarch") && has(&r, "draw"), "{r}");
    let hierarch = r["others"].as_array().unwrap().iter().find(|c| c["oracle_id"] == "hierarch").unwrap();
    assert_eq!((hierarch["cheapest_usd"].as_f64(), hierarch["cheapest_date"].as_str()), (Some(30.0), Some("2026-12-30")), "{hierarch}");
    sqlx::query("UPDATE decks SET bracket = 3 WHERE id = ?").bind(&deck).execute(&pool).await.unwrap();
    let (_, r) = ask("").await;
    assert_eq!((r["bracket"].as_i64(), r["no_game_changers"].as_bool(), has(&r, "beast")), (Some(3), Some(false), true), "{r}");

    // At most $5: not the dear one, nor one with no price to tell by, but still a free copy of theirs.
    let (_, r) = ask("&max_usd=5").await;
    assert!(has(&r, "mystic") && has(&r, "beast") && !has(&r, "hierarch") && !has(&r, "draw"), "{r}");
    assert_eq!(ids(&r["yours"]), ["gift"], "{r}");
    for bad in ["&max_usd=0", "&max_usd=-1", "&max_usd=NaN"] {
        assert_eq!(ask(bad).await.0, StatusCode::BAD_REQUEST, "{bad}");
    }
}

#[test]
fn a_deck_takes_the_game_changers_its_bracket_has_room_for() {
    let has = |names: &[&str]| names.iter().map(|n| n.to_string()).collect::<Vec<_>>();
    assert!(!Room::new(None, vec![]).takes("Rhystic Study"));
    assert!(!Room::new(Some(1), vec![]).takes("Rhystic Study"));
    assert!(Room::new(Some(3), vec![]).takes("Rhystic Study"));
    // Bracket 3 has room for three, and for no fast mana.
    assert!(!Room::new(Some(3), vec![]).takes("Ancient Tomb"));
    assert!(!Room::new(None, has(&["Rhystic Study", "Demonic Tutor", "Mana Drain"])).takes("Vampiric Tutor"));
    assert!(Room::new(None, has(&["Rhystic Study", "Demonic Tutor"])).takes("Mana Drain"));
    // A deck already past what it was given gets no more; Bracket 5 takes any.
    assert!(!Room::new(Some(2), has(&["Rhystic Study"])).takes("Mana Drain"));
    assert!(Room::new(Some(5), has(&["Ancient Tomb"; 6])).takes("Mox Opal"));
}

#[tokio::test]
async fn a_rebuild_of_the_ratings_is_read_without_making_anyone_wait() {
    let st = state().await;
    seed(&st.pool).await;
    let first = st.similar.get(&st.pool).await.unwrap();
    assert!(Arc::ptr_eq(&first, &st.similar.get(&st.pool).await.unwrap()), "kept while the ratings are the same");
    sqlx::query("UPDATE card_ratings SET computed_at = '2026-12-29T00:00:00Z'").execute(&st.pool).await.unwrap();
    // The old one answers this time, and the new one takes its place.
    assert!(Arc::ptr_eq(&first, &st.similar.get(&st.pool).await.unwrap()));
    for _ in 0..200 {
        if !Arc::ptr_eq(&first, &st.similar.get(&st.pool).await.unwrap()) {
            return;
        }
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
    panic!("the new ratings were never read");
}

/// What a deck has of each job, and what could come out of it (`GET /api/decks/{id}/jobs`).
#[tokio::test]
async fn a_deck_reads_its_jobs_and_what_could_come_out() {
    let (app, pool) = app().await;
    seed(&pool).await;
    for (card, slug) in [("beast", "spot-removal"), ("gift", "spot-removal"), ("pest", "spot-removal"), ("draw", "draw")] {
        sqlx::query("INSERT INTO card_tags (oracle_id, slug) VALUES (?, ?)").bind(card).bind(slug).execute(&pool).await.unwrap();
    }
    let (me, token) = user(&pool, "me@example.com").await;
    let (_, other) = user(&pool, "you@example.com").await;
    let deck = deck_of(&pool, &me, &["llanowar", "mystic", "hierarch", "beast", "gift", "pest", "draw", "land"]).await;
    let ask = async |id: &str| send(&app, Method::GET, &format!("/api/decks/{id}/jobs"), Some(&token), None).await.1;

    // Too few cards to hold to what whole decks run: the counts are said and nothing comes out.
    let r = ask(&deck).await;
    let count = |r: &Value, job: &str| r["jobs"].as_array().unwrap().iter().find(|j| j["job"] == job).unwrap()["count"].as_i64().unwrap();
    assert_eq!((r["cards"].as_i64(), r["whole"].as_bool(), r["cuts"].as_array().unwrap().len()), (Some(9), Some(false), 0), "{r}");
    // Mana creatures are ramp by their text, though nothing tags them so. A land isn't.
    assert_eq!((count(&r, "lands"), count(&r, "ramp"), count(&r, "removal"), count(&r, "draw"), count(&r, "wipes")), (1, 3, 3, 1, 0), "{r}");
    assert_eq!(r["jobs"][1]["cards"], serde_json::json!(["Big Mystic", "Elvish Mystic", "Llanowar Elves"]), "{r}");
    // Green and white: Playgroup.gg's ramp for those colors.
    assert_eq!((r["jobs"][1]["low"].as_i64(), r["jobs"][1]["typical"].as_i64(), r["jobs"][1]["high"].as_i64()), (Some(11), Some(14), Some(17)), "{r}");

    // The same cards with their Forests are a whole deck.
    let forests = serde_json::json!({"oracle_id": "forest", "name": "Forest", "qty": 91, "board": "main"});
    sqlx::query("UPDATE deck_versions SET cards = json_insert(cards, '$[#]', json(?)) WHERE deck_id = ?").bind(forests.to_string()).bind(&deck).execute(&pool).await.unwrap();
    let r = ask(&deck).await;
    assert_eq!((r["cards"].as_i64(), r["whole"].as_bool(), count(&r, "lands")), (Some(100), Some(true), 92), "{r}");
    // Every copy of a card counts, and it is named once.
    let copies = |qty: i64| sqlx::query("UPDATE deck_versions SET cards = (SELECT json_group_array(CASE WHEN json_extract(value, '$.oracle_id') = 'draw' THEN json_set(value, '$.qty', ?) ELSE json(value) END) FROM json_each(cards)) WHERE deck_id = ?").bind(qty).bind(deck.clone()).execute(&pool);
    copies(4).await.unwrap();
    let four = ask(&deck).await;
    assert_eq!((count(&four, "draw"), four["jobs"][2]["cards"].as_array().unwrap().len()), (4, 1), "{four}");
    copies(1).await.unwrap();
    // The worst rated of its cards first, and never the commander or a land.
    let cuts = ids(&r["cuts"]);
    assert_eq!((cuts[0], cuts.len()), ("pest", 7), "{r}");
    assert!(!cuts.contains(&"lead") && !cuts.contains(&"land"), "{r}");
    assert_eq!((r["cuts"][0]["why"]["kind"].as_str(), r["cuts"][0]["rated_above"].as_i64(), r["cuts"][0]["of"].as_i64()), (Some("weaker"), Some(6), Some(6)), "{r}");

    // A card of a combo the deck has stays.
    let version: String = sqlx::query_scalar("SELECT current_version_id FROM decks WHERE id = ?").bind(&deck).fetch_one(&pool).await.unwrap();
    let combos = serde_json::json!([{"id": "1-2", "cards": ["Pest Problem", "Beast Within"], "results": ["Infinite pests"]}]);
    sqlx::query(
        "INSERT INTO deck_version_checks (version_id, source, requested_at, checked_at, bracket_tag, combos) VALUES (?1, 'commander_spellbook', 'now', 'now', 'E', ?2)
         ON CONFLICT DO UPDATE SET checked_at = 'now', bracket_tag = 'E', combos = ?2",
    )
    .bind(&version)
    .bind(combos.to_string())
    .execute(&pool)
    .await
    .unwrap();
    let r = ask(&deck).await;
    assert_eq!((ids(&r["cuts"]).contains(&"pest"), ids(&r["cuts"]).len(), r["in_combos"].as_i64()), (false, 5, Some(2)), "{r}");

    // With no check yet, Yama's copy of Spellbook's combos keeps them, and says it could look.
    sqlx::query("DELETE FROM deck_version_checks").execute(&pool).await.unwrap();
    let r = ask(&deck).await;
    assert_eq!((r["in_combos"].as_i64(), r["combos_known"].as_bool()), (Some(0), Some(false)), "{r}");
    for sql in [
        "INSERT INTO spellbook_cards (n, oracle_id) VALUES (1, 'pest'), (2, 'draw'), (3, 'hydra')",
        "INSERT INTO spellbook_combos (n, id, cards, popularity, run) VALUES (1, '1-2', 2, 5, 'r'), (2, '2-3', 2, 9, 'r')",
        "INSERT INTO spellbook_combo_cards (card, combo) VALUES (1, 1), (2, 1), (2, 2), (3, 2)",
        "INSERT INTO import_runs (id, kind, started_at, finished_at) VALUES ('r', 'spellbook_variants', 'now', 'now')",
    ] {
        sqlx::query(sql).execute(&pool).await.unwrap();
    }
    let r = ask(&deck).await;
    assert_eq!((r["in_combos"].as_i64(), r["combos_known"].as_bool()), (Some(2), Some(true)), "{r}");
    assert!(!ids(&r["cuts"]).contains(&"pest") && !ids(&r["cuts"]).contains(&"draw"), "{r}");

    // Two cards that show the same rating: neither is said to be rated higher.
    sqlx::query("UPDATE card_ratings SET rating = 80.2 WHERE oracle_id IN ('beast', 'gift')").execute(&pool).await.unwrap();
    sqlx::query("UPDATE card_ratings SET rating = 80.4, computed_at = '2026-12-29T00:00:00Z' WHERE oracle_id IN ('llanowar', 'mystic', 'hierarch')").execute(&pool).await.unwrap();
    let st = crate::testutil::state().await;
    let index = Index::load(&pool, String::new()).await.unwrap();
    *st.similar.kept.write().unwrap() = Some(Arc::new(index));
    let kept = AppState { pool: pool.clone(), ..st };
    let r = cuts::read(&kept, &me, &deck).await.unwrap();
    assert!(r.cuts.iter().all(|c| c.rated_above == 0), "{:?}", r.cuts.iter().map(|c| c.rated_above).collect::<Vec<_>>());

    // Nobody else's deck.
    let (status, _) = send(&app, Method::GET, &format!("/api/decks/{deck}/jobs"), Some(&other), None).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}
