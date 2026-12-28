//! A deck and the cards it is made of (27 Dec 2026): the printings `save_deck` keeps, the box
//! `update_deck` links, the copies `collect_deck` puts in it, and which copies `edit_copies`
//! changes. Each is staged first, checked again when applied, applied once, and finds nothing of
//! another account's.

use super::tests::{call, change_id, key, seed_cards};
use crate::testutil::{app, user};
use axum::Router;
use serde_json::{Value, json};
use sqlx::SqlitePool;

/// Two art versions of Forest and a foil commander, beside `seed_cards`' printings ("TST" #1).
async fn seed_printings(pool: &SqlitePool) {
    seed_cards(pool).await;
    for (id, oracle, set, number, finishes) in [
        ("p-forest-278", "o-forest", "fdn", "278", r#"["nonfoil","foil"]"#),
        ("p-forest-279", "o-forest", "fdn", "279", r#"["nonfoil"]"#),
        ("p-cmd-7", "o-cmd", "fdc", "7", r#"["nonfoil","foil"]"#),
        ("p-sol-410", "o-sol", "cmm", "410", r#"["nonfoil","foil"]"#),
    ] {
        sqlx::query(
            "INSERT INTO printings (scryfall_id, oracle_id, name, set_code, set_name, collector_number, lang, finishes, updated_at)
             VALUES (?1, ?2, (SELECT name FROM cards WHERE oracle_id = ?2), ?3, upper(?3), ?4, 'en', ?5, 'now')",
        )
        .bind(id)
        .bind(oracle)
        .bind(set)
        .bind(number)
        .bind(finishes)
        .execute(pool)
        .await
        .unwrap();
    }
}

struct World {
    app: Router,
    pool: SqlitePool,
    /// The account under test and its key, and someone else's.
    me: String,
    mcp: String,
    them: String,
    other: String,
}

impl World {
    async fn new() -> World {
        let (app, pool) = app().await;
        seed_printings(&pool).await;
        let (me, session) = user(&pool, "bryan@example.com").await;
        let (them, their_session) = user(&pool, "someone@example.com").await;
        let mcp = key(&app, &session, Some("mcp")).await;
        let other = key(&app, &their_session, Some("mcp")).await;
        World { app, pool, me, mcp, them, other }
    }

    /// Stages, and returns what it said.
    async fn stage(&self, tool: &str, args: Value) -> String {
        let (err, text) = call(&self.app, &self.mcp, tool, args).await;
        assert!(!err && text.starts_with("Staged for their review"), "{text}");
        text
    }

    /// A call that is refused, staging nothing.
    async fn refused(&self, tool: &str, args: Value) -> String {
        let before = self.staged().await;
        let (err, text) = call(&self.app, &self.mcp, tool, args).await;
        assert!(err, "{text}");
        assert_eq!(self.staged().await, before, "{text}");
        text
    }

    async fn staged(&self) -> i64 {
        sqlx::query_scalar("SELECT COUNT(*) FROM assistant_changes").fetch_one(&self.pool).await.unwrap()
    }

    /// Applies what `text` staged: (refused, what it said).
    async fn apply(&self, text: &str) -> (bool, String) {
        call(&self.app, &self.mcp, "apply_change", json!({"id": change_id(text)})).await
    }

    async fn applied(&self, text: &str) -> String {
        let (err, said) = self.apply(text).await;
        assert!(!err, "{said}");
        said
    }

    /// The server stopped after the change's own commit and before it was marked applied: it is
    /// pending again, and is applied again.
    async fn applied_again(&self, text: &str) -> String {
        sqlx::query("UPDATE assistant_changes SET status = 'pending', result = NULL WHERE id = ?").bind(change_id(text)).execute(&self.pool).await.unwrap();
        self.applied(text).await
    }

    async fn deck(&self, owner: &str, name: &str, forests: i64) -> String {
        use crate::decks::{Board, DeckCard};
        let card = |id: &str, name: &str, qty, board| DeckCard { oracle_id: id.into(), name: name.into(), qty, board };
        let cards = vec![card("o-cmd", "Test Commander", 1, Board::Commander), card("o-sol", "Sol Ring", 1, Board::Main), card("o-forest", "Forest", forests, Board::Main)];
        crate::decks::create_deck_with_cards(&self.pool, owner, name, None, cards).await.unwrap()
    }

    async fn container(&self, owner: &str, id: &str, kind: &str, name: &str) {
        sqlx::query("INSERT INTO containers (id, owner_id, kind, name, created_at) VALUES (?, ?, ?, ?, 'now')").bind(id).bind(owner).bind(kind).bind(name).execute(&self.pool).await.unwrap();
    }

    async fn copies(&self, id: &str, printing: &str, qty: i64, finish: &str, container: Option<&str>) {
        sqlx::query("INSERT INTO collection_items (id, owner_id, scryfall_id, qty, finish, container_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 'now', 'now')")
            .bind(id)
            .bind(&self.me)
            .bind(printing)
            .bind(qty)
            .bind(finish)
            .bind(container)
            .execute(&self.pool)
            .await
            .unwrap();
    }

    /// The account's copies: (container's name, printing, finish, copies).
    async fn held(&self) -> Vec<(String, String, String, i64)> {
        sqlx::query_as(
            "SELECT COALESCE(c.name, 'Loose'), i.scryfall_id, i.finish, SUM(i.qty) FROM collection_items i LEFT JOIN containers c ON c.id = i.container_id
             WHERE i.owner_id = ? AND i.qty > 0 GROUP BY 1, 2, 3 ORDER BY 1, 2, 3",
        )
        .bind(&self.me)
        .fetch_all(&self.pool)
        .await
        .unwrap()
    }

    async fn box_of(&self, deck: &str) -> Option<String> {
        sqlx::query_scalar("SELECT container_id FROM decks WHERE id = ?").bind(deck).fetch_one(&self.pool).await.unwrap()
    }

    /// (card, set, number, finish) of the printings kept with a deck.
    async fn prints(&self, deck: &str) -> Vec<(String, String, Option<String>, String)> {
        sqlx::query_as("SELECT oracle_id, set_code, collector_number, finish FROM deck_prints WHERE deck_id = ? ORDER BY oracle_id").bind(deck).fetch_all(&self.pool).await.unwrap()
    }

    async fn deck_named(&self, name: &str) -> Option<String> {
        sqlx::query_scalar("SELECT id FROM decks WHERE owner_id = ? AND name = ? AND archived = 0").bind(&self.me).bind(name).fetch_optional(&self.pool).await.unwrap()
    }

    /// The deck's current version and how many it has: neither changes when only boxes do.
    async fn list_of(&self, deck: &str) -> (String, i64) {
        sqlx::query_as("SELECT current_version_id, (SELECT COUNT(*) FROM deck_versions WHERE deck_id = ?1) FROM decks WHERE id = ?1").bind(deck).fetch_one(&self.pool).await.unwrap()
    }
}

fn held(rows: &[(&str, &str, &str, i64)]) -> Vec<(String, String, String, i64)> {
    rows.iter().map(|(place, printing, finish, qty)| (place.to_string(), printing.to_string(), finish.to_string(), *qty)).collect()
}

fn print(card: &str, set: &str, number: &str, finish: &str) -> (String, String, Option<String>, String) {
    (card.into(), set.into(), Some(number.into()), finish.into())
}

const REIGN: &str = "Commander\n1 Test Commander (FDC) 7 *F*\nDeck\n1 Sol Ring (CMM) 9999\n49 Forest (FDN) 278\n49 Forest (FDN) 279";

#[tokio::test]
async fn save_deck_keeps_the_printings_the_list_names_as_the_web_import_does() {
    let w = World::new().await;
    let text = w.stage("save_deck", json!({"name": "Reign", "list": REIGN})).await;
    // What is staged names each printing, and says which can't be kept.
    assert!(text.contains("1 Test Commander (FDC) 7 *F*") && text.contains("98 Forest (FDN) 278\n") && text.contains("1 Sol Ring\n"), "{text}");
    assert!(text.contains("one printing per card") && text.contains("Forest (FDN #278, not FDN #279)"), "{text}");
    assert!(text.contains("Yama has no such printing") && text.contains("Sol Ring (CMM #9999)"), "{text}");
    w.applied(&text).await;
    let deck = w.deck_named("Reign").await.unwrap();
    let kept = [print("o-cmd", "fdc", "7", "foil"), print("o-forest", "fdn", "278", "nonfoil")];
    assert_eq!(w.prints(&deck).await, kept);
    // The same list through the import's reader keeps the same printings.
    let web = crate::deck_import::read_list(&w.pool, REIGN, None).await.unwrap().remove(0);
    let mut web: Vec<_> = web.prints.into_iter().map(|p| (p.oracle_id, p.set_code, p.collector_number, p.finish)).collect();
    web.sort();
    assert_eq!(web, kept);

    // A full replacement: the printings it names, and the deck's own for the cards it names none for.
    let replacement = json!({"deck": "Reign", "list": "Commander\n1 Test Commander\nDeck\n1 Sol Ring (CMM) 410 *F*\n98 Forest (FDN) 279"});
    let text = w.stage("save_deck", replacement.clone()).await;
    assert!(text.contains("a card it names none for keeps the deck's"), "{text}");
    let missing = w.stage("save_deck", json!({"deck": "Reign", "list": REIGN})).await;
    assert!(missing.contains("no such printing, so it isn't kept: Sol Ring (CMM #9999)"), "{missing}");
    let stale = w.stage("save_deck", replacement).await;
    assert_eq!(w.prints(&deck).await, kept, "staged, not applied");
    w.applied(&text).await;
    let now = [print("o-cmd", "fdc", "7", "foil"), print("o-forest", "fdn", "279", "nonfoil"), print("o-sol", "cmm", "410", "foil")];
    assert_eq!(w.prints(&deck).await, now);
    // The deck moved on: neither the list nor its printings are saved.
    sqlx::query("DELETE FROM deck_prints WHERE deck_id = ?").bind(&deck).execute(&w.pool).await.unwrap();
    let (err, said) = w.apply(&stale).await;
    assert!(err && said.contains("changed after this list was staged"), "{said}");
    assert!(w.prints(&deck).await.is_empty());

    // A maybeboard's printing isn't the one the deck plays, wherever the line is.
    for (name, list) in [
        ("Maybe after", "Commander\n1 Test Commander\nDeck\n1 Sol Ring\n98 Forest\nMaybeboard\n1 Forest (FDN) 279"),
        ("Maybe first", "Maybeboard\n1 Forest (FDN) 279\n1 Forest (FDN) 280\nCommander\n1 Test Commander\nDeck\n1 Sol Ring\n98 Forest (FDN) 278"),
    ] {
        let text = w.stage("save_deck", json!({"name": name, "list": list})).await;
        assert!(!text.contains("one printing per card") && !text.contains("no such printing"), "{text}");
        w.applied(&text).await;
        let kept: Vec<_> = w.prints(&w.deck_named(name).await.unwrap()).await;
        assert_eq!(kept, if name == "Maybe first" { vec![print("o-forest", "fdn", "278", "nonfoil")] } else { vec![] });
    }

    // A list that names no printing says nothing of them, and one staged before they were kept
    // still applies.
    let text = w.stage("save_deck", json!({"name": "Plain", "list": "Commander\n1 Test Commander\nDeck\n1 Sol Ring\n98 Forest"})).await;
    assert!(!text.contains("printing"), "{text}");
    sqlx::query("UPDATE assistant_changes SET payload = json_remove(payload, '$.prints') WHERE id = ?").bind(change_id(&text)).execute(&w.pool).await.unwrap();
    w.applied(&text).await;
    assert!(w.prints(&w.deck_named("Plain").await.unwrap()).await.is_empty());
}

#[tokio::test]
async fn a_deck_is_linked_to_its_box_and_only_the_link_changes() {
    let w = World::new().await;
    let deck = w.deck(&w.me, "Berserk", 2).await;
    let list = w.list_of(&deck).await;
    w.container(&w.me, "box-b", "deck", "Berserk (custom, first build)").await;
    w.container(&w.me, "box-c", "box", "Bulk").await;
    w.copies("i-1", "p-o-sol", 3, "nonfoil", Some("box-b")).await;
    let cards = w.held().await;

    let text = w.stage("update_deck", json!({"deck": "Berserk", "box": "Berserk (custom, first build)"})).await;
    assert!(text.contains("Link Berserk to its box, Berserk (custom, first build)") && text.contains("is a deck box with 3 copies") && text.contains("linked to no box now"), "{text}");
    assert_eq!(w.box_of(&deck).await, None, "staged, not applied");
    w.applied(&text).await;
    assert_eq!(w.box_of(&deck).await.as_deref(), Some("box-b"));
    w.applied_again(&text).await;
    assert_eq!((w.box_of(&deck).await.as_deref(), w.held().await, w.list_of(&deck).await), (Some("box-b"), cards.clone(), list.clone()));

    // Already so: nothing to stage. A new name or bracket leaves the box alone.
    assert!(w.refused("update_deck", json!({"deck": "Berserk", "box": "box-b"})).await.contains("already has what was sent"));
    let text = w.stage("update_deck", json!({"deck": "Berserk", "name": "Berserk: Band of the Hawk", "bracket": 3})).await;
    w.applied(&text).await;
    assert_eq!(w.box_of(&deck).await.as_deref(), Some("box-b"));

    // By id, together with a name; then unlinked.
    let text = w.stage("update_deck", json!({"deck": deck, "name": "Berserk", "box": "box-c"})).await;
    assert!(text.contains("Rename Berserk: Band of the Hawk to Berserk and link it to its box, Bulk") && text.contains("linked to Berserk (custom, first build) now"), "{text}");
    w.applied(&text).await;
    assert_eq!(w.box_of(&deck).await.as_deref(), Some("box-c"));
    let text = w.stage("update_deck", json!({"deck": "Berserk", "box": null})).await;
    assert!(text.contains("Unlink Berserk from its box, Bulk"), "{text}");
    w.applied(&text).await;
    assert_eq!((w.box_of(&deck).await, w.held().await, w.list_of(&deck).await), (None, cards, list));
    let boxes: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM containers WHERE owner_id = ?").bind(&w.me).fetch_one(&w.pool).await.unwrap();
    assert_eq!(boxes, 2, "both boxes stay");
}

#[tokio::test]
async fn a_box_that_is_someone_elses_or_another_decks_is_refused_and_checked_again_when_applied() {
    let w = World::new().await;
    let deck = w.deck(&w.me, "Berserk", 2).await;
    let elves = w.deck(&w.me, "Elf Ball", 2).await;
    for (id, name) in [("box-e", "Elf box"), ("box-s", "Elf spares"), ("box-f", "Free box")] {
        w.container(&w.me, id, "box", name).await;
    }
    w.container(&w.them, "box-t", "deck", "Their box").await;
    sqlx::query("UPDATE decks SET container_id = 'box-e', spares_container_id = 'box-s' WHERE id = ?").bind(&elves).execute(&w.pool).await.unwrap();

    for (wanted, why) in [
        ("Elf box", "it is Elf Ball's box"),
        ("Elf spares", "it holds Elf Ball's swappable spares"),
        ("Their box", "no binder, deck box or list called"),
        ("box-t", "no binder, deck box or list called"),
        ("Loose", "aren't in a box"),
    ] {
        let text = w.refused("update_deck", json!({"deck": "Berserk", "box": wanted})).await;
        assert!(text.contains(why), "{wanted}: {text}");
    }
    // Not their own deck's spares either, and nothing for an account that has neither.
    let text = w.refused("update_deck", json!({"deck": "Elf Ball", "box": "Elf spares"})).await;
    assert!(text.contains("swappable spares"), "{text}");
    let (err, text) = call(&w.app, &w.other, "update_deck", json!({"deck": deck, "box": "Their box"})).await;
    assert!(err && text.contains("not found"), "{text}");
    // A deleted deck keeps no box.
    let old = w.deck(&w.me, "Old", 2).await;
    sqlx::query("UPDATE decks SET container_id = 'box-f', archived = 1 WHERE id = ?").bind(&old).execute(&w.pool).await.unwrap();

    // Since it was staged: the box became another deck's, or its spares; the deck got another
    // box; the box is gone. Each is refused, stays pending and changes nothing.
    let stale = |sql: &'static str, undo: &'static str, why: &'static str| {
        let (w, deck) = (&w, &deck);
        async move {
            let text = w.stage("update_deck", json!({"deck": "Berserk", "box": "Free box"})).await;
            sqlx::query(sql).execute(&w.pool).await.unwrap();
            let before = w.box_of(deck).await;
            let (err, said) = w.apply(&text).await;
            assert!(err && said.contains(why) && said.contains("wasn't applied"), "{said}");
            assert_eq!(w.box_of(deck).await, before);
            sqlx::query(undo).execute(&w.pool).await.unwrap();
        }
    };
    stale("UPDATE decks SET container_id = 'box-f' WHERE name = 'Elf Ball'", "UPDATE decks SET container_id = 'box-e' WHERE name = 'Elf Ball'", "it is Elf Ball's box").await;
    stale("UPDATE decks SET spares_container_id = 'box-f' WHERE name = 'Elf Ball'", "UPDATE decks SET spares_container_id = 'box-s' WHERE name = 'Elf Ball'", "Elf Ball's swappable spares").await;
    w.container(&w.me, "box-n", "box", "New box").await;
    stale("UPDATE decks SET container_id = 'box-n' WHERE name = 'Berserk'", "UPDATE decks SET container_id = NULL WHERE name = 'Berserk'", "Berserk's box changed").await;
    let text = w.stage("update_deck", json!({"deck": "Berserk", "box": "Free box"})).await;
    sqlx::query("UPDATE decks SET container_id = NULL WHERE container_id = 'box-f'").execute(&w.pool).await.unwrap();
    sqlx::query("DELETE FROM containers WHERE id = 'box-f'").execute(&w.pool).await.unwrap();
    let (err, said) = w.apply(&text).await;
    assert!(err && said.contains("isn't there any more"), "{said}");
    assert_eq!(w.box_of(&deck).await, None);
}

#[tokio::test]
async fn collect_deck_stages_the_box_and_every_copy_then_applies_once() {
    let w = World::new().await;
    let deck = w.deck(&w.me, "Elf Ball", 3).await;
    let list = w.list_of(&deck).await;
    crate::deck_import::save_prints(&w.pool, &deck, &[crate::deck_import::DeckPrint { oracle_id: "o-cmd".into(), set_code: "fdc".into(), collector_number: Some("7".into()), finish: "foil".into(), proxy: false }]).await.unwrap();
    // The deck's foil commander is in the bulk box; another deck's box has one too, and it stays.
    w.container(&w.me, "bulk", "box", "Bulk").await;
    w.container(&w.me, "old", "deck", "Old deck").await;
    w.copies("i-1", "p-cmd-7", 2, "foil", Some("bulk")).await;
    w.copies("i-2", "p-cmd-7", 1, "foil", Some("old")).await;
    // It has another name on it, and a frame to look for.
    sqlx::query("UPDATE printings SET printed_name = 'Intendant Test', border_color = 'borderless' WHERE scryfall_id = 'p-cmd-7'").execute(&w.pool).await.unwrap();
    let before = w.held().await;

    let text = w.stage("collect_deck", json!({"deck": "Elf Ball", "op_id": "collect-elf-ball"})).await;
    assert!(text.contains("Add Elf Ball to the collection in a new deck box, Elf Ball: 4 new copies, 1 moved from elsewhere (1 in box: Bulk)"), "{text}");
    assert!(text.contains("5 cards, 0 in the box already") && text.contains("1 in box: Bulk") && text.contains("> 1 Test Commander, printed as Intendant Test (FDC 7 foil, Borderless, the deck's printing) from box: Bulk"), "{text}");
    assert!(!text.contains("Old deck"), "{text}");
    assert_eq!((w.held().await, w.box_of(&deck).await), (before, None), "staged, not applied");
    // Sent again with its op id, it is the same change.
    let (err, again) = call(&w.app, &w.mcp, "collect_deck", json!({"deck": "Elf Ball", "op_id": "collect-elf-ball"})).await;
    assert!(!err && again.starts_with("Already staged") && change_id(&again) == change_id(&text), "{again}");
    // Someone else can neither stage it nor apply it.
    for wanted in ["Elf Ball", deck.as_str()] {
        let (err, said) = call(&w.app, &w.other, "collect_deck", json!({"deck": wanted})).await;
        assert!(err && said.contains("not found"), "{said}");
    }
    let (err, said) = call(&w.app, &w.other, "apply_change", json!({"id": change_id(&text)})).await;
    assert!(err, "{said}");

    w.applied(&text).await;
    let forest: String = sqlx::query_scalar("SELECT i.scryfall_id FROM collection_items i JOIN printings p USING (scryfall_id) WHERE p.oracle_id = 'o-forest'").fetch_one(&w.pool).await.unwrap();
    let sol: String = sqlx::query_scalar("SELECT i.scryfall_id FROM collection_items i JOIN printings p USING (scryfall_id) WHERE p.oracle_id = 'o-sol'").fetch_one(&w.pool).await.unwrap();
    let mut done = held(&[("Bulk", "p-cmd-7", "foil", 1), ("Elf Ball", "p-cmd-7", "foil", 1), ("Elf Ball", &forest, "nonfoil", 3), ("Elf Ball", &sol, "nonfoil", 1), ("Old deck", "p-cmd-7", "foil", 1)]);
    done.sort();
    assert_eq!(w.held().await, done);
    let made = w.box_of(&deck).await;
    assert!(made.is_some());
    // Applied again after a lost answer: nothing twice.
    w.applied_again(&text).await;
    assert_eq!((w.held().await, w.box_of(&deck).await, w.list_of(&deck).await), (done, made, list));
    let text = w.refused("collect_deck", json!({"deck": "Elf Ball"})).await;
    assert!(text.contains("nothing to add or move") && text.contains("5 cards, 5 in the box already"), "{text}");
}

#[tokio::test]
async fn collect_deck_moves_leaves_or_skips_copies_held_elsewhere() {
    let w = World::new().await;
    w.deck(&w.me, "Elf Ball", 1).await;
    w.container(&w.me, "trade", "binder", "Trade").await;
    w.container(&w.me, "elf", "deck", "Elf Ball").await;
    let sol: String = {
        let id = w.deck_named("Elf Ball").await.unwrap();
        let p = crate::collection::deck_box::add_deck(&w.pool, &w.me, &id, Default::default(), true).await.unwrap();
        p.lines.iter().find(|l| l.name == "Sol Ring").unwrap().printing.as_ref().unwrap().scryfall_id.clone()
    };
    w.copies("i-1", &sol, 1, "nonfoil", Some("trade")).await;
    let text = w.stage("collect_deck", json!({"deck": "Elf Ball", "same_printing": "add"})).await;
    // The free deck box by the deck's name is used, and linked.
    assert!(text.contains("in its box, Elf Ball: 3 new copies\n") && text.contains("the deck box they have by that name; the deck is linked to it"), "{text}");
    assert!(text.contains("stay where they are (1 in binder: Trade)"), "{text}");
    let text = w.stage("collect_deck", json!({"deck": "Elf Ball", "same_printing": "skip"})).await;
    assert!(text.contains("2 new copies, 1 left out") && text.contains("doesn't add 1 copy they have elsewhere in the same printing (1 in binder: Trade)"), "{text}");
    w.applied(&text).await;
    assert_eq!(w.held().await.iter().filter(|h| h.1 == sol).cloned().collect::<Vec<_>>(), held(&[("Trade", &sol, "nonfoil", 1)]));
    let text = w.refused("collect_deck", json!({"deck": "Elf Ball", "same_printing": "later"})).await;
    assert!(text.contains("move, add or skip"), "{text}");
    // A card Yama has no printing of is named, and left out.
    sqlx::query("DELETE FROM collection_items").execute(&w.pool).await.unwrap();
    sqlx::query("DELETE FROM printings WHERE oracle_id = 'o-sol'").execute(&w.pool).await.unwrap();
    let text = w.stage("collect_deck", json!({"deck": "Elf Ball"})).await;
    assert!(text.contains("2 new copies, 1 left out; Yama has no printing of Sol Ring") && text.contains("No printing in Yama's card data (left out): Sol Ring"), "{text}");
}

#[tokio::test]
async fn collect_deck_names_sections_by_their_path_and_moves_only_the_copies_reviewed() {
    let w = World::new().await;
    let deck = w.deck(&w.me, "Elf Ball", 2).await;
    crate::deck_import::save_prints(&w.pool, &deck, &[crate::deck_import::DeckPrint { oracle_id: "o-forest".into(), set_code: "fdn".into(), collector_number: Some("278".into()), finish: "nonfoil".into(), proxy: false }]).await.unwrap();
    for (id, name) in [("a", "Binder A"), ("b", "Binder B")] {
        w.container(&w.me, id, "binder", name).await;
        w.container(&w.me, &format!("{id}-green"), "binder", "Green").await;
        sqlx::query("UPDATE containers SET parent_id = ?1 WHERE id = ?1 || '-green'").bind(id).execute(&w.pool).await.unwrap();
        w.copies(&format!("i-{id}"), "p-forest-278", 1, "nonfoil", Some(&format!("{id}-green"))).await;
    }
    let text = w.stage("collect_deck", json!({"deck": "Elf Ball"})).await;
    assert!(text.contains("2 moved from elsewhere (1 in binder: Binder A › Green, 1 in binder: Binder B › Green)"), "{text}");
    // A copy was sold and another put in its place: not the one that was reviewed.
    sqlx::query("DELETE FROM collection_items WHERE id = 'i-a'").execute(&w.pool).await.unwrap();
    w.copies("i-signed", "p-forest-278", 1, "nonfoil", Some("a-green")).await;
    let before = w.held().await;
    let (err, said) = w.apply(&text).await;
    assert!(err && said.contains("would add or move other copies now"), "{said}");
    assert_eq!(w.held().await, before);
}

#[tokio::test]
async fn collect_deck_records_one_land_in_two_arts() {
    let w = World::new().await;
    let deck = w.deck(&w.me, "Reign", 32).await;
    // Groups set apart by blank lines are still all the deck.
    let copies = "1 Test Commander (FDC) 7 *F*\n1 Sol Ring (CMM) 410\n\n16 Forest (FDN) 278\n16 Forest (FDN) 279";
    let text = w.stage("collect_deck", json!({"deck": "Reign", "copies": copies})).await;
    assert!(text.contains("34 new copies") && text.contains("+ 16 Forest (FDN 278, as listed)") && text.contains("+ 16 Forest (FDN 279, as listed)"), "{text}");
    let late = w.stage("collect_deck", json!({"deck": "Reign", "copies": copies})).await;
    w.applied(&text).await;
    let full = held(&[("Reign", "p-cmd-7", "foil", 1), ("Reign", "p-forest-278", "nonfoil", 16), ("Reign", "p-forest-279", "nonfoil", 16), ("Reign", "p-sol-410", "nonfoil", 1)]);
    assert_eq!(w.held().await, full);
    w.applied_again(&text).await;
    assert_eq!(w.held().await, full);
    // The same thing staged twice: the box is full by the time the second is applied.
    let (err, said) = w.apply(&late).await;
    assert!(err && said.contains("the collection changed after this was suggested"), "{said}");
    assert_eq!(w.held().await, full);

    // The box is short of one art only: that one is added, never more than the list has.
    sqlx::query("UPDATE collection_items SET qty = 10 WHERE scryfall_id = 'p-forest-279'").execute(&w.pool).await.unwrap();
    let text = w.stage("collect_deck", json!({"deck": "Reign", "copies": copies})).await;
    assert!(text.contains("6 new copies") && text.contains("+ 6 Forest (FDN 279,") && !text.contains("FDN 278,"), "{text}");
    // Copies in a third art count toward the card, and are named instead of piling more on.
    w.copies("i-1", "p-o-forest", 4, "nonfoil", w.box_of(&deck).await.as_deref()).await;
    let text = w.stage("collect_deck", json!({"deck": "Reign", "copies": copies})).await;
    assert!(text.contains("2 new copies") && text.contains("another printing than copies names, and left as they are: 4 Forest"), "{text}");

    // A finish without a printing: the default printing in that finish, when it comes in it.
    sqlx::query("DELETE FROM collection_items").execute(&w.pool).await.unwrap();
    sqlx::query("DELETE FROM printings WHERE oracle_id = 'o-sol' AND scryfall_id != 'p-sol-410'").execute(&w.pool).await.unwrap();
    let foil = copies.replace("Sol Ring (CMM) 410", "Sol Ring *F*");
    let text = w.stage("collect_deck", json!({"deck": "Reign", "copies": foil})).await;
    assert!(text.contains("+ 1 Sol Ring (CMM 410 foil, default printing)"), "{text}");

    // The copies must be the deck's, card for card, in printings and finishes that exist.
    let list = |forests: &str| format!("1 Test Commander (FDC) 7 *F*\n1 Sol Ring\n{forests}");
    for (copies, why) in [
        (list("16 Forest (FDN) 278\n15 Forest (FDN) 279"), "Forest (the deck has 32, copies 31)"),
        (list("32 Forest (FDN) 278\n1 Arcane Signet"), "Arcane Signet (not in the deck)"),
        (list("32 Forest (FDN) 280"), "no such printing: Forest (FDN #280)"),
        (list("32 Forest (FDN) 279 *F*"), "Forest FDN #279 doesn't come in foil"),
        (list("16 Forest (FDN)\n16 Forest (FDN) 279"), "FDN has 2 printings of Forest: copies must give the collector number"),
        (list("32 Forrestal (FDN) 279"), "copies names cards Yama doesn't know"),
    ] {
        let text = w.refused("collect_deck", json!({"deck": "Reign", "copies": copies})).await;
        assert!(text.contains(why) && text.contains("Nothing was staged"), "{why}: {text}");
    }
    // A sideboard isn't collected, so a name Yama doesn't know there is no matter.
    sqlx::query("DELETE FROM collection_items").execute(&w.pool).await.unwrap();
    let text = w.stage("collect_deck", json!({"deck": "Reign", "copies": format!("{}\nSideboard\n1 Forrestal", list("16 Forest (FDN) #278\n16 Forest (FDN) #279"))})).await;
    assert!(text.contains("+ 16 Forest (FDN 278,") && text.contains("+ 16 Forest (FDN 279,"), "{text}");
}

#[tokio::test]
async fn collect_deck_keeps_real_copies_and_proxies_of_one_card_apart() {
    let w = World::new().await;
    let list = "Commander\n1 Test Commander (FDC) 7\nDeck\n1 Sol Ring (CMM) 410 [Proxy]\n49 Forest (FDN) 278 [Proxy]\n49 Forest (FDN) 279";
    let text = w.stage("save_deck", json!({"name": "Reign", "list": list})).await;
    w.applied(&text).await;
    // The deck marks Sol Ring and Forest as proxies, a mark per card. The copies say which are.
    let copies = list.replace("410 [Proxy]", "410");
    let text = w.stage("collect_deck", json!({"deck": "Reign", "copies": copies})).await;
    assert!(text.contains("Adds 100 copies (50 of them proxies)"), "{text}");
    w.applied(&text).await;
    let proxies: Vec<(String, i64, bool)> = sqlx::query_as("SELECT scryfall_id, qty, proxy FROM collection_items WHERE owner_id = ? ORDER BY scryfall_id").bind(&w.me).fetch_all(&w.pool).await.unwrap();
    // None of Sol Ring's copies is said to be one, so the deck's mark counts.
    let row = |id: &str, qty, proxy| (id.to_string(), qty, proxy);
    assert_eq!(proxies, [row("p-cmd-7", 1, false), row("p-forest-278", 49, true), row("p-forest-279", 49, false), row("p-sol-410", 1, true)]);
}

#[tokio::test]
async fn collect_deck_refuses_when_the_deck_or_collection_moved_on() {
    let w = World::new().await;
    let deck = w.deck(&w.me, "Elf Ball", 2).await;
    w.container(&w.me, "bulk", "box", "Bulk").await;
    w.container(&w.me, "trade", "binder", "Trade").await;
    crate::deck_import::save_prints(&w.pool, &deck, &[crate::deck_import::DeckPrint { oracle_id: "o-cmd".into(), set_code: "fdc".into(), collector_number: Some("7".into()), finish: "foil".into(), proxy: false }]).await.unwrap();
    w.copies("i-1", "p-cmd-7", 1, "foil", Some("bulk")).await;
    let refused = |text: String, why: &'static str| {
        let w = &w;
        async move {
            let before = w.held().await;
            let (err, said) = w.apply(&text).await;
            assert!(err && said.contains(why), "{said}");
            assert_eq!(w.held().await, before);
            let marks: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM applied_ops WHERE kind = 'collect_deck'").fetch_one(&w.pool).await.unwrap();
            assert_eq!(marks, 0, "a refused change isn't marked as done");
        }
    };
    // The copy it would move went elsewhere.
    let text = w.stage("collect_deck", json!({"deck": "Elf Ball"})).await;
    sqlx::query("UPDATE collection_items SET container_id = 'trade' WHERE id = 'i-1'").execute(&w.pool).await.unwrap();
    refused(text, "would add or move other copies now").await;
    // What it doesn't touch may change: a card in another place, and the deck's note or bracket.
    let text = w.stage("collect_deck", json!({"deck": "Elf Ball"})).await;
    w.copies("i-2", "p-sol-410", 1, "foil", Some("bulk")).await;
    sqlx::query("UPDATE decks SET bracket = 2 WHERE id = ?").bind(&deck).execute(&w.pool).await.unwrap();
    w.applied(&text).await;
    sqlx::query("DELETE FROM applied_ops WHERE kind = 'collect_deck'").execute(&w.pool).await.unwrap();
    sqlx::query("DELETE FROM collection_items WHERE container_id NOT IN ('bulk', 'trade')").execute(&w.pool).await.unwrap();
    // The deck has a new version, with and without exact copies.
    let text = w.stage("collect_deck", json!({"deck": "Elf Ball"})).await;
    let exact = w.stage("collect_deck", json!({"deck": "Elf Ball", "copies": "1 Test Commander\n1 Sol Ring\n2 Forest"})).await;
    use crate::decks::{Board, DeckCard};
    let cards = vec![DeckCard { oracle_id: "o-cmd".into(), name: "Test Commander".into(), qty: 1, board: Board::Commander }, DeckCard { oracle_id: "o-forest".into(), name: "Forest".into(), qty: 3, board: Board::Main }];
    crate::decks::insert_version(&w.pool, &deck, &cards, None).await.unwrap();
    refused(text, "changed after this was suggested").await;
    refused(exact, "Forest (the deck has 3, copies 2)").await;
    // Its box became another deck's too, or was from the start.
    let text = w.stage("collect_deck", json!({"deck": "Elf Ball"})).await;
    let other = w.deck(&w.me, "Goblins", 2).await;
    sqlx::query("UPDATE decks SET container_id = (SELECT container_id FROM decks WHERE id = ?) WHERE id = ?").bind(&deck).bind(&other).execute(&w.pool).await.unwrap();
    refused(text, "can't go in Elf Ball now (it is Goblins's box)").await;
    let text = w.refused("collect_deck", json!({"deck": "Elf Ball"})).await;
    assert!(text.contains("can't go in Elf Ball: it is Goblins's box"), "{text}");
    sqlx::query("UPDATE decks SET container_id = NULL WHERE id = ?").bind(&other).execute(&w.pool).await.unwrap();
    // The deck is gone.
    let text = w.stage("collect_deck", json!({"deck": "Elf Ball"})).await;
    sqlx::query("UPDATE decks SET archived = 1 WHERE id = ?").bind(&deck).execute(&w.pool).await.unwrap();
    refused(text, "isn't in your decks any more").await;
}

#[tokio::test]
async fn edit_copies_says_and_changes_the_printing_it_means() {
    let w = World::new().await;
    w.container(&w.me, "bulk", "box", "Bulk White").await;
    // One each of two printings, both filed nonfoil: only #278 is really foil. By row order the
    // other comes first.
    w.copies("i-1", "p-forest-279", 1, "nonfoil", Some("bulk")).await;
    w.copies("i-2", "p-forest-278", 1, "nonfoil", Some("bulk")).await;
    let edit = |more: Value| {
        let mut args = json!({"card": "Forest", "container": "Bulk White", "finish": "foil"});
        args.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
        args
    };

    let text = w.stage("edit_copies", edit(json!({"set": "fdn", "number": "278", "current_finish": "nonfoil"}))).await;
    assert!(text.contains("Mark 1 Forest (FDN #278, nonfoil) in Bulk White: foil") && text.contains("the other one stays as it is"), "{text}");
    // Without a printing, the change says which copy it takes and what else it could.
    let unsaid = w.stage("edit_copies", edit(json!({"qty": 1}))).await;
    assert!(unsaid.contains("Mark 1 Forest (FDN #279) in Bulk White: foil") && unsaid.contains("It takes 1 × FDN #279, nonfoil, NM, of the 2 it could: 1 × FDN #279, nonfoil, NM; 1 × FDN #278, nonfoil, NM"), "{unsaid}");
    let both = w.stage("edit_copies", edit(json!({}))).await;
    assert!(both.contains("Mark 2 Forest in Bulk White: foil") && both.contains("It takes 1 × FDN #279, nonfoil, NM; 1 × FDN #278, nonfoil, NM."), "{both}");
    w.applied(&text).await;
    let one = held(&[("Bulk White", "p-forest-278", "foil", 1), ("Bulk White", "p-forest-279", "nonfoil", 1)]);
    assert_eq!(w.held().await, one);
    w.applied_again(&text).await;
    assert_eq!(w.held().await, one);
    // Both can't be changed now.
    let (err, said) = w.apply(&both).await;
    assert!(err && said.contains("changed after this was suggested"), "{said}");

    // A note or a price goes on every copy of the printing it names.
    let text = w.stage("edit_copies", json!({"card": "Forest", "container": "Bulk White", "set": "FDN", "number": "278", "note": "from a pack"})).await;
    assert!(text.contains("Mark 1 Forest (FDN #278) in Bulk White: note"), "{text}");
    w.applied(&text).await;
    let noted: Vec<String> = sqlx::query_scalar("SELECT id FROM collection_items WHERE note = 'from a pack'").fetch_all(&w.pool).await.unwrap();
    assert_eq!(noted, ["i-2"]);

    for (more, why) in [
        (json!({"number": "278"}), "number needs its set"),
        (json!({"set": "fdn", "number": "280"}), "holds no Forest (FDN #280). It holds: 1 × FDN #279, nonfoil, NM; 1 × FDN #278, foil, NM"),
        (json!({"set": "fdn", "number": "278"}), "Every Forest (FDN #278) in Bulk White is already foil"),
        (json!({"current_finish": "shiny"}), "current_finish must be nonfoil, foil or etched"),
    ] {
        let text = w.refused("edit_copies", edit(more)).await;
        assert!(text.contains(why), "{text}");
    }

    // It named #279; by the time it is applied, that copy is gone and another could take its place.
    w.copies("i-3", "p-o-forest", 1, "nonfoil", Some("bulk")).await;
    sqlx::query("DELETE FROM collection_items WHERE id = 'i-1'").execute(&w.pool).await.unwrap();
    let (err, said) = w.apply(&unsaid).await;
    assert!(err && said.contains("would change others than it named"), "{said}");
    // A change staged before it could name one applies as it did then.
    sqlx::query("UPDATE assistant_changes SET payload = json_remove(payload, '$.only', '$.takes') WHERE id = ?").bind(change_id(&unsaid)).execute(&w.pool).await.unwrap();
    w.applied(&unsaid).await;
    assert_eq!(w.held().await, held(&[("Bulk White", "p-forest-278", "foil", 1), ("Bulk White", "p-o-forest", "foil", 1)]));
}

#[tokio::test]
async fn edit_copies_changes_only_the_copies_it_was_staged_for() {
    let w = World::new().await;
    w.container(&w.me, "bulk", "box", "Bulk").await;
    // Copies of one printing: the change takes a nonfoil one, and never the foil one instead.
    w.copies("i-1", "p-forest-278", 2, "nonfoil", Some("bulk")).await;
    w.copies("i-2", "p-forest-278", 1, "foil", Some("bulk")).await;
    let text = w.stage("edit_copies", json!({"card": "Forest", "container": "Bulk", "qty": 1, "proxy": true})).await;
    assert!(text.contains("It takes 1 × FDN #278, nonfoil, NM, of the 3 it could"), "{text}");
    sqlx::query("UPDATE collection_items SET container_id = NULL WHERE id = 'i-1'").execute(&w.pool).await.unwrap();
    let (err, said) = w.apply(&text).await;
    assert!(err && said.contains("would change others than it named"), "{said}");
    let proxies: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM collection_items WHERE proxy = 1").fetch_one(&w.pool).await.unwrap();
    assert_eq!(proxies, 0);
    // Taking all of them, it still says that they aren't alike. Two printings can share a set and
    // number (another language's): one isn't taken for the other.
    sqlx::query("UPDATE collection_items SET container_id = 'bulk' WHERE id = 'i-1'").execute(&w.pool).await.unwrap();
    let text = w.stage("edit_copies", json!({"card": "Forest", "container": "Bulk", "proxy": true})).await;
    assert!(text.contains("It takes 2 × FDN #278, nonfoil, NM; 1 × FDN #278, foil, NM."), "{text}");
    sqlx::query("INSERT INTO printings (scryfall_id, oracle_id, name, set_code, set_name, collector_number, lang, finishes, updated_at) VALUES ('p-forest-ja', 'o-forest', 'Forest', 'fdn', 'FDN', '278', 'ja', '[\"foil\"]', 'now')").execute(&w.pool).await.unwrap();
    sqlx::query("UPDATE collection_items SET scryfall_id = 'p-forest-ja' WHERE id = 'i-2'").execute(&w.pool).await.unwrap();
    let (err, said) = w.apply(&text).await;
    assert!(err && said.contains("would change others than it named"), "{said}");
    sqlx::query("UPDATE collection_items SET scryfall_id = 'p-forest-278' WHERE id = 'i-2'").execute(&w.pool).await.unwrap();
    sqlx::query("UPDATE collection_items SET container_id = NULL WHERE id = 'i-1'").execute(&w.pool).await.unwrap();

    // A note or price with a finish that makes the copies the same as ones left out would be put
    // on those too: refused, and refused when such copies turn up later.
    let edit = json!({"card": "Forest", "container": "Bulk", "current_finish": "nonfoil", "finish": "foil", "note": "gift", "price_paid": 5});
    sqlx::query("UPDATE collection_items SET container_id = 'bulk' WHERE id = 'i-1'").execute(&w.pool).await.unwrap();
    let text = w.refused("edit_copies", edit.clone()).await;
    assert!(text.contains("the same as other Forest in Bulk"), "{text}");
    sqlx::query("UPDATE collection_items SET container_id = NULL WHERE id = 'i-2'").execute(&w.pool).await.unwrap();
    let text = w.stage("edit_copies", edit).await;
    sqlx::query("UPDATE collection_items SET container_id = 'bulk' WHERE id = 'i-2'").execute(&w.pool).await.unwrap();
    let (err, said) = w.apply(&text).await;
    assert!(err && said.contains("would change others than it named"), "{said}");
    let noted: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM collection_items WHERE note IS NOT NULL OR purchase_price IS NOT NULL").fetch_one(&w.pool).await.unwrap();
    assert_eq!(noted, 0);
    sqlx::query("UPDATE collection_items SET container_id = NULL WHERE id = 'i-2'").execute(&w.pool).await.unwrap();
    w.applied(&text).await;
    let row: (String, i64, Option<String>) = sqlx::query_as("SELECT finish, qty, note FROM collection_items WHERE id = 'i-1'").fetch_one(&w.pool).await.unwrap();
    assert_eq!(row, ("foil".into(), 2, Some("gift".into())));
}
