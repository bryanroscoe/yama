//! Engine support for deck cards, on an eight-card slice of phase's card data
//! (tests/fixtures/support-cards.json, taken from card-data-6a00b5b62e6c206e.json with the
//! printing lists, legalities and metadata removed; parse warnings kept).

use std::path::Path;
use yama_play::{CardSupport, DeckLine, DeckSupport, Engine};

fn engine() -> Engine {
    Engine::load(&Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/support-cards.json")).unwrap()
}

const SOL_RING: &str = "6ad8011d-3471-4369-9d68-b264cc027487";
const PORTAL: &str = "8430ae03-2d4c-4031-aa29-4d53815ded78";
const BALLISTA: &str = "b6811c31-fcd3-4d00-89d5-cf974575a87c";
const FOREST: &str = "b34bb2dc-c1af-4d77-b0b3-a0fb342a5fc6";
const CELEBRANT: &str = "5e15ff93-99a0-4000-918e-4bd2c257188d";
const DEIFICATION: &str = "8c8f93d7-d89a-401b-8764-76be71ad16e3";
const MANA_REFLECTION: &str = "a3a8a044-283d-443e-bc40-c2f826d70c22";

#[test]
fn card_support_finds_unimplemented_parts_on_either_face() {
    let e = engine();
    assert_eq!(e.card_support(SOL_RING, "Sol Ring"), CardSupport::Full);
    assert_eq!(e.card_support(FOREST, "Forest"), CardSupport::Full);
    // Deification has an Unimplemented node in this parse. (Negative Zone Portal had one up to
    // phase v0.122; v0.141 parses all of it.)
    assert_eq!(e.card_support(DEIFICATION, "Deification"), CardSupport::Partial);
    assert_eq!(e.card_support(PORTAL, "Negative Zone Portal"), CardSupport::Full);
    // Ballista Watcher's front face is fine; its back face (Ballista Wielder) isn't.
    assert_eq!(e.card_support(BALLISTA, "Ballista Watcher // Ballista Wielder"), CardSupport::Partial);
    // Unknown oracle ID: falls back to the name.
    assert_eq!(e.card_support("no-such-id", "Sol Ring"), CardSupport::Full);
    assert_eq!(e.card_support("no-such-id", "Not a Card"), CardSupport::Missing);
    // Mana Reflection has no unimplemented node, but the parser swallowed its "twice as much"
    // (a SwallowedClause parse warning), so it may not work fully. (Combat Celebrant's exert
    // clause was swallowed up to v0.122; v0.141 parses it.)
    assert_eq!(e.card_support(MANA_REFLECTION, "Mana Reflection"), CardSupport::Uncertain);
    assert_eq!(e.card_support(CELEBRANT, "Combat Celebrant"), CardSupport::Full);
}

#[test]
fn deck_support_counts_copies_and_lists_names_once() {
    let e = engine();
    let line = |oracle_id, name, qty, commander| DeckLine { oracle_id, name, qty, commander };
    let lines = [
        line(BALLISTA, "Ballista Watcher // Ballista Wielder", 1, true),
        line(SOL_RING, "Sol Ring", 1, false),
        line(PORTAL, "Negative Zone Portal", 1, false),
        line("x", "Not a Card", 1, false),
        line(FOREST, "Forest", 30, false),
        line(CELEBRANT, "Combat Celebrant", 1, false),
        line(DEIFICATION, "Deification", 1, false),
        line(MANA_REFLECTION, "Mana Reflection", 1, false),
    ];
    assert_eq!(
        e.deck_support(&lines),
        DeckSupport {
            total: 37,
            supported: 33,
            missing: vec!["Not a Card".into()],
            partial: vec!["Ballista Watcher // Ballista Wielder".into(), "Deification".into()],
            uncertain: vec!["Mana Reflection".into()],
        }
    );
}
