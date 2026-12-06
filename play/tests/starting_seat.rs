//! The seat that takes the first turn, which Yama stores as `games.first_seat` for online games.

use std::path::Path;
use yama_play::{Act, Engine, SeatDeck};

fn deck() -> SeatDeck {
    SeatDeck { companion: vec![], commander: vec!["Combat Celebrant".into()], main: vec!["Forest".into(); 99] }
}

#[test]
fn starting_seat_is_whoever_has_turn_one() {
    let e = Engine::load(&Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/support-cards.json")).unwrap();
    let mut winners = std::collections::HashSet::new();
    for seed in 1..=12u64 {
        let mut m = e.new_match(seed, vec![deck(), deck(), deck()], &[]).unwrap();
        // CR 103.1: the winner of the opening roll chooses who takes the first turn; until then
        // nobody has.
        assert_eq!(m.starting_seat(), None, "seed {seed}");
        let winner = (0..3u8).find(|s| m.decision(*s).and_then(|d| d.pending).is_some_and(|p| p.purpose == "starting_player")).expect("the roll's winner chooses");
        winners.insert(winner);
        let choice = (winner + 1) % 3;
        let d = m.decision(winner).unwrap();
        m.act(winner, d.revision, &Act::ChoosePlayer { seat: choice }).unwrap();
        assert_eq!(m.starting_seat(), Some(choice), "seed {seed}");
        assert_eq!(m.turn(), 1);
        assert_eq!(m.view(None).active, choice, "seed {seed}");
    }
    // The roll's winner comes from the seed, not always seat 0.
    assert!(winners.len() > 1, "{winners:?}");
}
