//! Lab games as they are played since 13 Nov 2026: with the engine's loop detection, and each
//! seat's AI told the combos known in its list. Cards come from tests/fixtures/loop-cards.json.

use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Mutex;

use yama_play::lab::{self, End, GameOptions, GameSpec, Live};
use yama_play::{ComboPlan, DeckLine, Difficulty, Engine, SeatCombo, SeatDeck};

fn engine() -> Engine {
    Engine::load(&Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/loop-cards.json")).unwrap()
}

fn deck(cards: &[(&str, usize)]) -> SeatDeck {
    let main: Vec<String> = cards.iter().flat_map(|(name, n)| vec![name.to_string(); *n]).collect();
    assert_eq!(main.len(), 99);
    SeatDeck { companion: vec![], commander: vec!["Combat Celebrant".into()], main }
}

fn spec() -> GameSpec {
    GameSpec { game: "lab-combos".into(), seed: 11, decks: vec!["drain".into(), "lands".into()], difficulty: "Easy".into(), max_turns: 200, max_actions: 50_000, max_seconds: 600, pilots: None }
}

/// A deck of the drain (Marauding Blight-Priest, Bloodthirsty Conqueror, Chaplain's Blessing)
/// against a deck of nothing but Plains.
fn decks() -> Vec<SeatDeck> {
    vec![
        deck(&[("Swamp", 26), ("Plains", 14), ("Marauding Blight-Priest", 20), ("Bloodthirsty Conqueror", 19), ("Chaplain's Blessing", 20)]),
        deck(&[("Plains", 99)]),
    ]
}

#[test]
fn a_lab_game_plays_with_loop_detection_and_seat_combos() {
    let e = engine();
    let drain = SeatCombo { id: "drain".into(), cards: vec!["Marauding Blight-Priest".into(), "Bloodthirsty Conqueror".into(), "Chaplain's Blessing".into()], plan: None };
    let opts = GameOptions { combos: vec![vec![drain], vec![]], ..GameOptions::default() };
    assert!(opts.loops, "the default");
    let live = Mutex::new(Live::new());
    let r = lab::play_game_isolated(&e, &spec(), Difficulty::Easy, decks(), "fixture", &opts, &live).result;
    assert_eq!((r.end, r.winner, r.error.as_deref()), (End::Win, Some(0), None), "{}", r.to_line());
    assert_eq!(r.engine, lab::ENGINE, "labelled as played with loop detection");
    assert!(r.engine.ends_with("+loops"));
}

#[test]
fn a_lab_game_without_loop_detection_keeps_the_earlier_label() {
    let e = engine();
    let opts = GameOptions { loops: false, ..GameOptions::default() };
    let live = Mutex::new(Live::new());
    let r = lab::play_game_isolated(&e, &spec(), Difficulty::Easy, decks(), "fixture", &opts, &live).result;
    assert!(!r.end.failed(), "{}", r.to_line());
    assert_eq!(r.engine, lab::ENGINE_WITHOUT_LOOPS);
    assert!(!r.engine.contains("+loops"));
}

// ---------------------------------------------------------------------------------------------
// The command-line runners: a list's frozen combos come from <deck id>.combos.json beside it.

const DRAIN_LIST: &str = "Commander\n1 Combat Celebrant\nDeck\n26 Swamp\n14 Plains\n20 Marauding Blight-Priest\n19 Bloodthirsty Conqueror\n20 Chaplain's Blessing\n";
const LANDS_LIST: &str = "Commander\n1 Combat Celebrant\nDeck\n99 Plains\n";

/// The combos the server froze with the drain list, as `LabList::combos` serializes them: the
/// drain with the plan rehearsing it showed, and one naming a card the list doesn't have.
fn frozen() -> Vec<lab::LabCombo> {
    let cards = |names: &[&str]| names.iter().map(|n| n.to_string()).collect::<Vec<_>>();
    vec![
        lab::LabCombo {
            id: "drain".into(),
            cards: cards(&["Marauding Blight-Priest", "Bloodthirsty Conqueror", "Chaplain's Blessing"]),
            plan: Some(ComboPlan::Wins { with: vec![], cast: cards(&["Chaplain's Blessing"]), setup: vec![], makes: vec![], finish: vec![] }),
        },
        lab::LabCombo { id: "elsewhere".into(), cards: cards(&["Lightning Bolt", "Swamp"]), plan: None },
    ]
}

/// The command-line tests' game: one where the drain's seat plays differently for being told it
/// (on seed 11, the other tests' seed, it plays the same either way).
fn cli_spec() -> GameSpec {
    GameSpec { game: "lab-combos-cli".into(), seed: 2, ..spec() }
}

/// A decks root for one test, removed when dropped.
struct Root(PathBuf);

impl Root {
    fn new(name: &str, combos: Option<&str>) -> Self {
        let dir = std::env::temp_dir().join(format!("lab-combos-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("drain.txt"), DRAIN_LIST).unwrap();
        std::fs::write(dir.join("lands.txt"), LANDS_LIST).unwrap();
        if let Some(json) = combos {
            std::fs::write(dir.join(format!("drain{}", lab::COMBOS_FILE)), json).unwrap();
        }
        Root(dir)
    }
}

impl Drop for Root {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// The game the server's lab plays for `cli_spec()` when the drain list was frozen with `frozen()`,
/// built as the worker builds it (`lab::seat_combos`, then `lab::play_game`), with the cards
/// named as the deck file names them. The worker's lines also carry oracle ids, which a deck file
/// can't; a card whose id and name lead to different faces is outside what this shows, for the
/// deck as for its combos.
fn server_game() -> lab::GameResult {
    let e = engine();
    let line = |name: &'static str, qty: u32, commander: bool| DeckLine { oracle_id: "", name, qty, commander };
    let drain = [
        line("Combat Celebrant", 1, true),
        line("Swamp", 26, false),
        line("Plains", 14, false),
        line("Marauding Blight-Priest", 20, false),
        line("Bloodthirsty Conqueror", 19, false),
        line("Chaplain's Blessing", 20, false),
    ];
    let opts = GameOptions { combos: vec![lab::seat_combos(&e, &drain, &frozen()), vec![]], ..GameOptions::default() };
    let live = Mutex::new(Live::new());
    lab::play_game_isolated(&e, &cli_spec(), Difficulty::Easy, decks(), "fixture", &opts, &live).result
}

#[test]
fn a_deck_file_brings_the_combos_frozen_with_its_list() {
    let e = engine();
    let root = Root::new("load", Some(&serde_json::to_string(&frozen()).unwrap()));
    let drain = lab::load_deck(&e, &root.0, "drain").unwrap();
    assert_eq!((drain.count, drain.frozen), (100, 2));
    let [told] = drain.combos.as_slice() else { panic!("{:?}", drain.combos) };
    assert_eq!(told.id, "drain");
    assert_eq!(told.plan, frozen()[0].plan, "with the plan rehearsed before the run");
    // A list with no combos file is told none.
    let lands = lab::load_deck(&e, &root.0, "lands").unwrap();
    assert_eq!((lands.frozen, lands.combos.len()), (0, 0));
    // A combos file that doesn't parse is a deck error, not a list played without its combos.
    std::fs::write(root.0.join("lands.combos.json"), "{not json").unwrap();
    let err = lab::load_deck(&e, &root.0, "lands").unwrap_err();
    assert!(err.starts_with("lands: bad combos file"), "{err}");
}

/// The game played for `cli_spec()` with no seat told any combos.
fn plain_game() -> lab::GameResult {
    let live = Mutex::new(Live::new());
    lab::play_game_isolated(&engine(), &cli_spec(), Difficulty::Easy, decks(), "fixture", &GameOptions::default(), &live).result
}

/// The result `lab` writes for `cli_spec()` from `root`, with what it said on stderr.
fn run_lab(root: &Root) -> (lab::GameResult, String) {
    let schedule = root.0.join("schedule.jsonl");
    std::fs::write(&schedule, format!("{}\n", serde_json::to_string(&cli_spec()).unwrap())).unwrap();
    let out = root.0.join("results.jsonl");
    let fixture = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/loop-cards.json");
    let run = Command::new(env!("CARGO_BIN_EXE_lab"))
        .arg("--card-data")
        .arg(&fixture)
        .arg("--decks-root")
        .arg(&root.0)
        .arg("--schedule")
        .arg(&schedule)
        .arg("--out")
        .arg(&out)
        .args(["--threads", "1"])
        .output()
        .unwrap();
    let stderr = String::from_utf8_lossy(&run.stderr).into_owned();
    assert!(run.status.success(), "lab failed: {stderr}");
    let text = std::fs::read_to_string(&out).unwrap();
    (serde_json::from_str(text.lines().next().unwrap()).unwrap(), stderr)
}

/// A server game whose seat was told its list's combos replays the same from the command line
/// once those combos are saved beside the list: same moves, same end, same engine label.
#[test]
fn the_lab_runner_tells_each_seat_its_lists_frozen_combos_as_the_server_does() {
    let root = Root::new("cli", Some(&serde_json::to_string(&frozen()).unwrap()));
    let (cli, stderr) = run_lab(&root);
    assert!(stderr.contains("drain: 1 combo from its combos file, 1 with a plan rehearsed before the run, 1 left out"), "{stderr}");
    assert!(stderr.contains("2 decks loaded, 0 with errors, 1 with combos"), "{stderr}");
    let server = server_game();
    assert_eq!((server.end, server.winner, server.error.as_deref()), (End::Win, Some(0), None), "{}", server.to_line());
    let game = |r: &lab::GameResult| (r.end, r.winner, r.turns, r.actions, r.placements.clone(), r.final_life.clone(), r.engine.clone());
    assert_eq!(game(&cli), game(&server), "\ncli:    {}\nserver: {}", cli.to_line(), server.to_line());
    assert_eq!(cli.engine, lab::ENGINE);
    // And the combos are what made it that game.
    let plain = plain_game();
    assert_ne!(game(&cli), game(&plain), "told the combos, the seat plays differently:\ncli:   {}\nplain: {}", cli.to_line(), plain.to_line());

    // labtrace replays it the same, telling the seat the same combos.
    let fixture = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/loop-cards.json");
    let trace = Command::new(env!("CARGO_BIN_EXE_labtrace"))
        .arg("--card-data")
        .arg(&fixture)
        .arg("--decks-root")
        .arg(&root.0)
        .arg("--schedule")
        .arg(root.0.join("schedule.jsonl"))
        .args(["--game", "lab-combos-cli"])
        .output()
        .unwrap();
    let stdout = String::from_utf8_lossy(&trace.stdout);
    assert!(trace.status.success(), "labtrace failed: {}", String::from_utf8_lossy(&trace.stderr));
    assert!(stdout.contains("seat 0 is told 1 combo from its combos file (1 with a plan, 1 left out)"), "{stdout}");
    let seats: serde_json::Value = serde_json::from_str(stdout.lines().find_map(|l| l.strip_prefix("SEATS ")).unwrap()).unwrap();
    assert_eq!((seats["turns"].as_u64(), seats["seats"][0]["won"].as_bool()), (Some(u64::from(cli.turns)), Some(true)), "{seats}");
}

/// Decks without combos files play as they always did: no seat is told any.
#[test]
fn the_lab_runner_plays_lists_without_combos_files_without_combos() {
    let root = Root::new("plain", None);
    let (cli, stderr) = run_lab(&root);
    assert!(stderr.contains("2 decks loaded, 0 with errors, 0 with combos"), "{stderr}");
    assert!(!cli.end.failed(), "{}", cli.to_line());
    let plain = plain_game();
    assert_eq!((cli.end, cli.winner, cli.turns, cli.actions, &cli.engine), (plain.end, plain.winner, plain.turns, plain.actions, &plain.engine));
}

