# Embedding phase-rs in Yama

The original research spike below describes phase **v0.113.0** (tag commit `0571ee32f08c`, released 2026-10-18). Its file references are into that tag of <https://github.com/phase-rs/phase>. Current source composition is recorded first; dated evidence below remains historical.

## Engine v0.143.0 sync, and an AI that plays from its own view, 28 December 2026

`deploy/phase-rev` moves to `43aa8948cfaf97ebb4af763d9f8be233094898e2`: the fork's main rebased
onto upstream phase-rs `79f0411376` (13 commits after v0.143.0) on 14 December
(bryanroscoe/yama-phase#34), with the pull requests merged there since. The 10 December pin (`a23b78eb`) stays releasable under the tag
`archive/pre-sync-20261214`, which also holds the 6 to 9 December pins.

- **Hidden information (bryanroscoe/yama-phase#49).** Until now the computer opponents decided on
  the real game: search, rollouts, combat and the combo search read other players' hands, every
  library's order, face-down cards and the next random result. Each decision now starts from the
  game as that seat may see it. Cards it can't see are blank there, and its own library is filled
  from its deck list in an order of its own. A card it was shown stays known until it could have
  moved: one revealed, looked at, or put back by an effect. This was measured on 32 matchups with
  the same decks and seeds, one seat seeing everything and the other only its own view. The seat
  that saw everything scored 0.502 (95% 0.490 to 0.514, 640 pairs of games at Medium) and 0.512
  (0.487 to 0.536, 192 pairs at VeryHard), where 0.5 means seeing is worth nothing: no measurable
  loss. Those decks hold no rehearsed combos, so combo play was not measured. A seat still reads its
  opponents' registered deck lists for how likely an answer is, as upstream does.
  Making the seat's view adds about half a millisecond to each decision: in four-player `playbench`
  games on an idle Ryzen 9950X the typical Easy decision went from 0.37 to 0.86 ms. The same work
  made a person's view of the game quicker to build: 1.3 to 0.6 ms early in a game, 0.9 to 0.6 later.
- **Rules fixes (#50):** attackers tap before the mana for an attack tax is made (CR 508.1f and
  508.1i), and one that stops being a creature on the way doesn't attack; a Two-Headed Giant team
  makes one combined block; auto-pay covers what a Signet's own cost took; Myth Unbound, Opal Palace
  and Study Hall count the casts of the commander being cast, not its partner's; a player leaving at
  a combat prompt leaves the others their combat.
- **AI play (#52):** blocks count double strike, infect, toxic and commander damage; -X/-X on a
  combo creature is a threat to protect it from; a loop that recasts a creature tries payoffs such
  as Impact Tremors; no Dark Ritual for a spell with nothing to target; an attacker's own mana is
  not counted for its attack tax.
- **Fork work since 10 December, first in Yama with this pin:** casts that can do nothing are
  refused (#31); opening hands are kept for the combos the seat rehearsed, and combos are rehearsed
  before the first turn (#32, #40); lines through Tainted Pact, and through Underworld Breach with
  Brain Freeze, are searched (#36, #38, #44); combo pieces are kept from pitch and sacrifice costs,
  and tutors from a surveil (#43, #48); rituals need something to spend their mana on (#42); auto-pay
  avoids Ancient Tomb when painless lands pay, and leaves mana for a Signet (#39, #47); a paid
  blocking tax can't void the block (#37); exile costs offer their exact number (#35); the check
  that a cast can be paid no longer runs out of work on ordinary boards (#45).
- **Yama's code:** a winning plan also names its `finish`, the cards a line that mills its own
  library casts at the end (`ComboPlan::Wins`, optional, so a plan kept earlier reads as before),
  and the deck analysis lists it. The engine now says when a rehearsal ran out of work before it had
  an answer, where it used to call that no win. Yama keeps that as `NoWin` with `undecided` set (an
  older engine reads a plain `no_win`), and the combos after a list's first 40, which are never
  rehearsed, the same way: once a list has its plans, no game of it rehearses. A lab run or a saved
  game from before this has plans for only some of its combos; the seat counts the others as finding
  no win too. Left without a plan, a combo was tried at every game's keep decision and again on the
  seat's turns. That cost 1.7 to 2 seconds each time for Terror of the Peaks with Rite of
  Replication on an idle Ryzen 9950X, and 44 and 130 seconds at the keep decision of two games of a
  made-up deck of 54 known combos, while the machine was busy with builds. The analysis lists these
  combos as `undecided`. When two permissions allow the same cast (Conspicuous Snoop beside Future
  Sight), each button names its own ("With Future Sight"). Otherwise only new fields of the engine's
  types are filled in or passed over: no prompt, action or event was added or removed.
- **Rehearsals before the first turn.** Until a list's plans are in (its first games on this engine),
  a computer's seat now rehearses up to four combos as it decides whether to keep its hand, instead
  of one a turn. Yama runs the AI off the clock, so that decision takes as long as those rehearsals do
  together: 1.7 seconds for `prismari-artistry-3` on the idle machine, 0.2 for the made-up deck. Of
  that deck's first 40, 25 were rehearsed in under a tenth of a second each, and the slowest five
  (loops with Basalt Monolith, Ashnod's Altar or Mystic Forge) took 9 to 24, so the first game of a
  list that leads with those starts slowly.
- **Card data:** a new export, `card-data-7d6f7bdc1ae02a2c.json` (103,287,856 bytes, SHA-256
  `7d6f7bdc1ae02a2cf982fdfc205800f25bc09b84bf934e09d06e0feb756c3668`), generated by the pinned parser from
  fresh MTGJSON 5.3.0+20261228 inputs (466 set files) with the recipe in "Yama's own build" below; a
  second run gave the same bytes. Inputs, hashes and the archive bundle are in
  [export provenance](engine-data-2026-12-28.json); the `.json.zst` and the inputs bundle are kept
  on saget in `data/engine/`. 35,609 cards, 32,492 fully implemented (91.2%; the 6 December
  export had 35,606 and 32,485). `deploy/engine-data.json`, `CARD_DATA_SHA256` and the default paths
  name it, and the play crate's card fixtures are re-cut from it, same cards and same fields.
- **Card tests:** 16 tests kept as known engine bugs pass now and run with the others, 19 are still
  ignored; [card-coverage.md](card-coverage.md) names the cards.
- **Runtime identity** becomes `phase-v0.143.0+43aa8948…-yama/cards-7d6f7bdc`, and the lab's label
  `phase-rs v0.143.0+yama-43aa8948…`, so lab results are not pooled across the pins. Results before
  this pin come from computer players that could see hidden cards: don't compare them with later
  ones.
- **Plans kept under older engines.** Yama's store (`combo_plans`) is keyed by list hash and
  `ENGINE_VERSION`, which carries the pin, so every list is rehearsed again on this engine in the
  background.
- **Saved games:** a live game saved at the `a23b78eb` identity is replayed on this engine at
  startup and moves over if its actions and log check out; one that doesn't is closed without a
  winner, its original record kept. Rules code changed here, so that can happen. The final board of a
  game finished at an older identity can no longer be rebuilt, as with every re-pin.
- The fork's CI passed on #49, #50, #51 and #52. As since 13 November, Yama's `candidate_v0122_*`
  seeded scenarios were not rerun; `candidate-v0122.json` still names `273ad56c`, so they refuse to
  run at this pin.

## Re-pin for combo protection and when to go off, 10 December 2026

`deploy/phase-rev` moves to `a23b78eb8b49c72cb862577ac0cbce6763b71875`: the second 9 December
pin (`84040acd`) plus one fork pull request, still on upstream v0.141.0. `84040acd` is an
ancestor of the new pin, so the fork's main was not rebased.

- **bryanroscoe/yama-phase#30** (`a23b78eb`): two AI changes for a seat with a combo it rehearsed
  and won with.
  - **Keeping protection** (`policies/combo_protection.rs`, `ComboProtectionReservePolicy`, a
    rejection, never a score): while the seat holds every card of such a combo and the ones still
    to cast cost at most one mana more than its mana sources make, it doesn't cast its protection
    (a counterspell that can counter a noncreature spell; a spell giving hexproof, shroud,
    indestructible, protection, phasing or damage prevention) on anything else. It does cast it
    when an opponent's spell or ability would remove, sweep, edict or steal a combo card, when the
    seat would lose without it (damage or life loss on the stack reaching its life, an unknown X
    taken as lethal, an instruction that makes it lose or an opponent win, or a lethal attack), and
    Fog-style combat prevention is never kept. It reads only the deciding seat's own pursuit and
    the stack.
  - **When to go off** (`combo/timing.rs`, from `certify::next_line_action`, for a newly found line
    only; a line being played is never held back): the line is replayed on a copy to see which of
    its spells can be countered and which of the seat's permanents it uses. From what the seat may
    know (each opponent's hand size and untapped mana, and the cards it can see now; never a hidden
    card, an opponent's deck list or the library order), it estimates how likely an answer is,
    with a deck-agnostic prior split among the opponents still in the game (a pod of four is not
    taken to hold three times the answers). The line is held back for that turn only when the estimated
    chance is at least 0.25 (early in a game the prior alone can reach that with no answer seen),
    the seat has no payable cover matched to the threat, the opponents' creatures together have
    less power than its life (tapped and summoning-sick ones included), and the seat hasn't already
    held back once this game. A held line is searched again in the same phase (still at most three
    searches a turn), so an opponent tapping out lets it go.
  - **Fork bench:** 800 paired whole games against `84040acd`, 2 turned into wins and none into
    losses (sign test p = 0.5, not significant); the threshold was chosen on 320 of them, and on the
    480 held out it gained and lost none. The combo rows matched main row for row. The bench is
    two-player only, and its combo deck holds no protection: keeping protection and cover never
    came up in its games, and in a pod of four the split prior and the pressure check rest on the
    fork's unit tests alone. A seat with no
    combo catalog never reaches either piece (the policy is neutral without a complete combo and
    the gate runs only on a line the combo search found); the fork's paired-seed AI gate and
    decision-cost gate passed. The gate replays the line once (twice when the risk is high) each
    time a search finds a new line: about 0.7 s median per gate in a loaded debug build, about
    0.2 s a game. A held line isn't remembered as searched, so for the rest of that phase the seat
    decides on the game itself and may search and check it up to twice more that turn.
  - Outside `crates/phase-ai` and `docs/`, the only change is `resolve_player_for_context_ref` in
    the engine's `game/effects/mod.rs`, made `pub` (from `pub(crate)`) with a doc comment and no
    other change, so the AI reads who a "loses the game" / "wins the game" names as the resolver
    does.
- **Yama's code** is unchanged. Every new phase-ai item is crate-private (`ComboProtectionReservePolicy`
  is `pub` inside a `pub(crate)` module) except one new `PolicyId::ComboProtectionReserve` variant,
  which Yama doesn't name. The items Yama imports
  (`phase_ai::combo::{rehearse, Rehearsal, CatalogCombo, combo_work_due}`, `session::AiSession`,
  `search::*`, `config::*`, `auto_play`, `contest`) are untouched, so `yama_play::ComboPlan` still
  mirrors `Rehearsal` one to one, and `cargo +stable check -p yama-play --tests` passes against
  the new pin.
- **Plans kept under older engines.** As on the last re-pins: Yama's store (`combo_plans`) is
  keyed by list hash and `ENGINE_VERSION`, which carries the pin, so every list is rehearsed again
  on this engine in the background and the `84040acd` rows are deleted when it is. The rehearsal
  doesn't go through the new gate (it searches with `certify`'s line search, not
  `next_line_action`; `rehearse` in `combo/plan.rs`, `line.rs` and `payoff.rs` are unchanged, and
  `certify.rs` gains only the hold flag and `LineStep::action`), so the new answers should match
  the old ones. A game's record and a lab run's lists keep what their seats were told; the
  `ComboPlan` shape is the same, so they read as before, and a rollback to `84040acd` reads
  anything written under this pin.
- **Card data is unchanged, checked from the diff** (no regeneration). `git diff --stat
  84040acd69 a23b78eb8b` touches 14 files: 12 in `crates/phase-ai/` (`combo/certify.rs`,
  `combo/mod.rs`, `combo/plan.rs`, `combo/timing.rs` (new), `policies/chalice_avoidance.rs`,
  `policies/combo_protection.rs` (new), `policies/mod.rs`, `policies/registry.rs`,
  `reach/mod.rs`, `reach/sources.rs`, `zone_eval.rs`, `tests/combo_execution.rs`),
  `docs/AI-COMBOS.md`, and `crates/engine/src/game/effects/mod.rs`. `git diff --name-only
  84040acd69 a23b78eb8b -- . ':!crates/phase-ai' ':!docs'` lists only that engine file, whose
  diff is 4 doc-comment lines and `pub(crate) fn` → `pub fn` on `resolve_player_for_context_ref`:
  no code the card export (`oracle_gen`) runs changes. The same diff over `Cargo.toml Cargo.lock
  '**/Cargo.toml' data/ crates/phase-parser crates/phase-ast scripts/` is empty. So
  `card-data-6a00b5b62e6c206e.json` stays, with `deploy/engine-data.json` and the play crate's
  card fixtures.
- **Runtime identity** becomes `phase-v0.141.0+a23b78eb…-yama/cards-6a00b5b6`, and the lab's
  label `phase-rs v0.141.0+yama-a23b78eb…`, so lab results are not pooled across the pins.
- **Saved games:** a live game saved at the `84040acd` identity is replayed on this engine at
  startup and moves over if its actions and log check out. No rules code changed and replays
  re-apply recorded actions, so the AI's new choices cannot make a replay diverge; only the
  game's remaining AI decisions change. A seat's held-back turn, like its line and search memory,
  isn't saved, so after a restart or a rewind it may hold a line back once more.
- The fork's CI passed on `a23b78eb` (run 48489258754, attempt 2). As since 13 November, Yama's
  `candidate_v0122_*` seeded scenarios were not rerun; `candidate-v0122.json` still names
  `273ad56c`, so they refuse to run at this pin.

## Re-pin for combo progress in the search, 9 December 2026 (later)

`deploy/phase-rev` moves to `84040acd691ec19536f285b9cd50fed6d4675c5d`: the earlier 9 December
pin (`546c1e9e`) plus one fork pull request, still on upstream v0.141.0. `546c1e9e` is an ancestor
of the new pin, so the fork's main was not rebased.

- **bryanroscoe/yama-phase#29** (`84040acd`): the AI's position score counts progress toward a
  rehearsed winning combo (`combo/progress.rs`, new). A seat pursuing a combo it rehearsed and won
  with adds `16 × 2^-steps` for its nearest combo, where a step is a card not in reach (hand,
  command zone, its battlefield), half a step when a tutor in hand can find it, and none when a
  tutor cast in the line found it. A combo with a piece that can no longer be in the library is
  worth nothing, so losing a sole copy costs the whole share and the seat keeps it through a
  discard it chooses. The term reads only what the seat saw where it began deciding (CR 401.2):
  a card it couldn't see scores by where it is, never by what it is. Quiescence answers the seat's
  own prompts with its pursuit, so a simulated tutor takes the missing piece, and a leaf where the
  seat's own library search is still resolving is resolved before it is scored. On the fork's
  whole-game bench (800 paired games against `546c1e9e`) 86 games turned into wins and 51 into
  losses (sign test p = 0.004); the weight was chosen on 320 of those games, and the 480 held out
  gained 50 and lost 33 (p = 0.078). A seat with no combo catalog, or whose rehearsal found no
  win, scores exactly as before. On a 30-seed timing run of the round-1 code, game time per turn
  rose about 8% because the pursuing seat played more combos, time per game fell (games ended
  sooner), and where neither side assembled a combo time per turn was flat. phase-ai only: no engine,
  protocol or public type change (every new item is `pub(crate)` or `pub(super)`;
  `phase_ai::combo::Rehearsal` is untouched).
- **Yama's code** is unchanged. `yama_play::ComboPlan` still mirrors `Rehearsal` one to one, and
  `cargo +stable check -p yama-play --tests` passes against the new pin.
- **Plans kept under older engines.** As on the last re-pin: Yama's store (`combo_plans`) is keyed
  by list hash and `ENGINE_VERSION`, which carries the pin, so every list is rehearsed again on
  this engine in the background and the `546c1e9e` rows are deleted when it is. #29 leaves the
  rehearsal alone (`rehearse` in `combo/plan.rs` and the line search in `certify.rs`, `line.rs`
  and `payoff.rs` are unchanged), so the new answers should match the old ones. A game's record and
  a lab run's lists keep what their seats were told; the `ComboPlan` shape is the same, so they
  read as before.
- **Card data is unchanged, checked from the diff** (no regeneration). `git diff --stat
  546c1e9e35 84040acd69` touches 7 files, all in `crates/phase-ai/` (`combo/mod.rs`,
  `combo/plan.rs`, `combo/progress.rs`, `planner/mod.rs`, `search.rs`,
  `tests/combo_execution.rs`) and `docs/AI-COMBOS.md`. `git diff --name-only 546c1e9e35 84040acd69
  -- . ':!crates/phase-ai' ':!docs'` is empty, and so is the same diff over `Cargo.toml
  Cargo.lock '**/Cargo.toml' data/ crates/phase-parser crates/phase-ast crates/engine scripts/`.
  The export (`oracle_gen`) lives in the engine crate, which does not depend on phase-ai. So
  `card-data-6a00b5b62e6c206e.json` stays, with `deploy/engine-data.json` and the play crate's
  card fixtures.
- **Runtime identity** becomes `phase-v0.141.0+84040acd…-yama/cards-6a00b5b6`, and the lab's
  label `phase-rs v0.141.0+yama-84040acd…`, so lab results are not pooled across the pins.
- **Saved games:** a live game saved at the `546c1e9e` identity is replayed on this engine at
  startup and moves over if its actions and log check out. No rules code changed and replays
  re-apply recorded actions, so the AI's new choices cannot make a replay diverge; only the
  game's remaining AI decisions change.
- The fork's CI passed on `84040acd` (run 48371406069). As since 13 November, Yama's
  `candidate_v0122_*` seeded scenarios were not rerun; `candidate-v0122.json` still names
  `273ad56c`, so they refuse to run at this pin.

## Re-pin for combo payoffs on the battlefield, 9 December 2026

`deploy/phase-rev` moves to `546c1e9e35c61adc9f9b32374cf8a9ee38439a52`: the 8 December pin
(`0ec5c3c1`) plus two fork pull requests, still on upstream v0.141.0. `0ec5c3c1` is an ancestor
of the new pin, so the fork's main was not rebased.

- **bryanroscoe/yama-phase#27** (`841f3be2`): the combo rehearsal reads only what the seat knows.
  It starts from `engine::ai_support::known_position` (the seat's hidden view: its library, other
  hands, face-down exile and face-down permanents another player controls are blank, CR 401.2 +
  CR 400.2 + CR 406.3 + CR 708.5), fills the blank library cards with printed cards of the seat's
  registered deck list (CR 401.1, keeping the library's size), uses a fixed-seed generator instead
  of the live game's, and clears commander marks on blanked cards. A line whose win rests on an
  uncertain random outcome (a coin, a die, a random discard among two or more) is no longer
  certified. Tutor delivery is stricter: a searched card counts as delivered only when the spell
  moves or casts that card, and a split destination counts (Final Parting and Cultivate are tutors
  now). **Engine additions:** `GameRng::draw_among` and an `uncertain_outcome_draws` counter; every
  collection-driven random site declares its choices. The generator advances exactly as before, so
  the random stream and `outcome_draws` are unchanged. `boosters::possible_packs` and
  `ai_support::this_way_cause` are new. **Behaviour change:** a seat without a registered deck list
  gets no rehearsal at all (no plan, so it pursues nothing). Yama's games and the practice game of `learn_combos` load decks through the
  engine's deck loading, which registers each seat's list, so Yama's seats keep rehearsing.
- **bryanroscoe/yama-phase#28** (`546c1e9e`): the rehearsal tries payoffs that aren't X spells.
  When a combo's loop runs and no search wins, X spells included, the rehearsal sets the deck's
  permanents that could spend what it made out on the battlefield ahead of the loop, one at a time
  (a drain on deaths, damage as a creature enters, a repeatable mana sink), up to six in a host's
  rehearsal and two in a game's own. The candidates come from the engine's ability graph and from
  what the seat knows. A loop the engine offers only as a plain repeat, naming nothing unbounded
  because nothing in play listens yet (Phyrexian Altar + Gravecrawler), gets the pass too, with the
  events its own cards make (a sacrifice makes a death). `phase_ai::combo::Rehearsal::Wins` gains `setup` (the permanent that had to
  be out first: the seat tutors for it and plays it, never holds it) and `makes` (the axes the line
  made without bound, `AxisKey`), and a new `Rehearsal::Makes { makes }` replaces `NoWin` when the
  loop made something without bound but no payoff it tried won (a plain repeat that finds no payoff
  stays `NoWin`). On the fork's gates Phyrexian Altar + Gravecrawler + Walking
  Corpse goes from no win to a win with Zulaport Cutthroat set out, and Kiki-Jiki + Felidar Guardian
  in a four-seat game to a win with Impact Tremors. **Engine additions (analysis API, no rules
  change):** `AxisKey` derives serde, `ability_nodes`, `axis_matches`,
  `AbilityNode::presses_an_opponent` and `damage_reach`.
- **Yama's code.** `yama_play::ComboPlan` mirrors the new `Rehearsal`: `Wins` carries `setup` and
  `makes`, and `ComboPlan::Makes { makes }` is new, both ways through the `From` impls. The deck
  analysis (MCP `get_deck_analysis`, `computer_plan`) now lists each winning combo's `setup` and
  `makes`, and a `makes` list of combos whose loop ran but found no payoff (for example tokens
  without bound and nothing in the list to spend them).
- **Plans kept under older engines.** A plan is stored in three places; each is decided here.
  - *Yama's store* (`combo_plans`, `server/src/combo_plans.rs`) is keyed by list hash **and**
    `ENGINE_VERSION`, which carries the phase pin. Under this engine no older row is read, the
    list is rehearsed again in the background, and the older rows are deleted when it is. An old
    `NoWin` therefore can't outlive its engine here; no change was needed.
  - *A game's record* (`yama_combos`) keeps what its seats were told when it started, so a game
    resumed on this engine plays on with the older plans. That is one game's remainder, and
    replays re-apply recorded actions, so the AI's plans never change a replay. Kept as is.
  - *A lab run's lists* (`LabCombo::plan`) freeze the plans with the run so every game of it is
    told the same. A run that spans the deploy plays its remaining games on the new build with the
    plans it froze; results are labelled per build and a pod is never split across builds. A rerun
    attaches the plans known under the running engine afresh. Kept as is.

  Old values in the last two still read: every new field is optional, and `makes` reading drops an
  axis the engine no longer names instead of failing the whole record (`known_axes`; `makes` is
  only reported, the AI plays from `with`, `cast` and `setup`). A rollback to an engine before this
  one could not read anything that holds a `ComboPlan::Makes`: a game record (its replay metadata
  fails to parse, `yama_combos_version` stays 1), a lab run made under this pin (its spec fails to
  parse, so its detail, rerun and add-games fail) and a `<deck>.combos.json` exported for the
  command-line runners. The extra `setup` and `makes` fields on `Wins` alone are ignored by older
  code.
- **Card data is unchanged, checked from the diff** (no regeneration). `git diff --stat
  0ec5c3c1b0 546c1e9e35` touches 29 files. `git diff --name-only 0ec5c3c1b0 546c1e9e35 --
  Cargo.toml Cargo.lock '**/Cargo.toml' data/ crates/phase-parser crates/phase-ast
  crates/engine/src/database crates/engine/src/bin crates/engine/src/game/coverage.rs scripts/` is
  empty. Unlike the last re-pin, engine code outside `ai_support/` changed: 16 files under
  `crates/engine/src/game/` (only the `draw_among` choice counts at random sites, and
  `boosters::possible_packs`), `types/game_state.rs` (the `GameRng` counter, not serialized) and
  `analysis/ability_graph.rs`. The export (`oracle_gen`) reads the parser, `database` and
  `game/coverage.rs`; of the changed files it reaches `ability_graph.rs`, through
  `collect_effects` (old lines 1494–1678), and `ability_utils.rs`, through
  `build_resolved_from_def`. No hunk falls in `collect_effects` or its helper (the hunks start at
  old lines 37, 85, 203–331, 685, 812–823 and 1692 on), and the `ability_utils.rs` hunks are only
  in `random_select_targets_for_ability` and `random_select_modal_indices`, which the export never
  runs. So
  `card-data-6a00b5b62e6c206e.json` stays, with `deploy/engine-data.json` and the play crate's
  card fixtures.
- **Runtime identity** becomes `phase-v0.141.0+546c1e9e…-yama/cards-6a00b5b6`, and the lab's
  label `phase-rs v0.141.0+yama-546c1e9e…`, so lab results are not pooled across the pins.
- **Saved games:** a live game saved at the `0ec5c3c1` identity is replayed on this engine at
  startup and moves over if its actions and log check out. #27 changed which draws are counted as
  uncertain but not the generator, and #28 changed no rules code, so a replay should not diverge.
- The fork's CI passed on `546c1e9e` (run 48237812602). As since 13 November, Yama's
  `candidate_v0122_*` seeded scenarios were not rerun; `candidate-v0122.json` still names
  `273ad56c`, so they refuse to run at this pin.

## Re-pin for token loops and keeping combo pieces, 8 December 2026

`deploy/phase-rev` moves to `0ec5c3c1b0cb964990c6a7655a5325a160c04796`: the 7 December pin
(`0fad31bf`) plus two fork pull requests, still on upstream v0.141.0. `0fad31bf` is an ancestor
of the new pin, so the fork's main was not rebased.

- **bryanroscoe/yama-phase#25** (`e430b97e`): combo token loops win by attacking. When the AI's
  line search finds no line in its own passes, it tries an attack from the unbounded offers it
  took in its precombat main phase of a two-seat game (`combo/certify.rs`,
  `Search::attack_trials_after`), on a quarter of the search's work and only in the time left.
  The take must leave a closed window: from it to the declaration of attackers players only pass
  priority on an empty stack (CR 117.4), no prompt comes up and nothing hidden changes. The
  engine's combat witness then replays the attack through every legal block (CR 508.1 + CR 509.1
  + CR 510.1), and only a guaranteed win (CR 104.2a) is played. Like every certified line, it
  assumes the opponent passes priority. On the fork's catalogued bench Kiki-Jiki with Felidar
  Guardian, Zealous Conscripts or Deceiver Exarch, and Splinter Twin on Pestermite, went from
  0 of 4 to 4 of 4 each (44 of 56 overall). Kiki-Jiki with Restoration Angel stays 0 of 4: its
  loop is offered with the last Angel trigger on the stack, so the window declines it. Still
  missing: more than one untapped blocker against a wide attack (two are past the trial's work
  allowance, three or more past the witness's 4,096-declaration cap), more than two seats, and
  tokens without haste.
  **Engine additions in `ai_support`** (AI support only, no game rule changes):
  `adversarial_swarm_witness_within` with a `SwarmWitnessBudget` (reducer applies and a
  deadline), a typed verdict on `SwarmWitnessResult` (`GuaranteedAttackerWin`,
  `Counterexample { witness, block }`, `Indeterminate`, with a new `Budget` reason), and
  `hidden_information_footprint` (CR 400.2 + CR 401.2 + CR 402.3: libraries in order, hands,
  private looks, reveals and the random stream). The old variant `SwarmWitnessResult::Certified`
  is renamed `GuaranteedAttackerWin`; Yama doesn't use the witness. **Ordinary play:** phase-ai's
  `is_lethal_attack_available` now sums attack power in `i64`, fixing an overflow with very large
  token armies.
- **bryanroscoe/yama-phase#26** (`0ec5c3c1`): a seat with a live rehearsed winning combo keeps
  that combo's pieces, payoff and tutors at the points where it has to give cards up: the
  cleanup discard (CR 514.1), dig, surveil (CR 701.25a), forced sacrifice (CR 701.21a), cost
  give-ups (CR 118.1, ward) and the London mulligan's bottom. Before, the card scalar ranked them
  lowest (Power Artifact or Demonic Tutor in hand below a 2/2). Liveness and tutors are read from
  the seat's registered deck list and what it can see, never a hidden card's identity. A seat
  without a rehearsed win orders exactly as before. phase-ai only.
- **Card data is unchanged, checked from the diff** (no regeneration this time).
  `git diff --stat 0fad31bfc4 0ec5c3c1b0` touches 16 files: `crates/engine/src/ai_support/`
  (`mod.rs`, `swarm.rs`), engine integration tests (`hidden_information_footprint.rs`,
  `shard_3.rs`, `swarm_combat_witness.rs`), `crates/phase-ai/` and `docs/AI-COMBOS.md`.
  `git diff --name-only 0fad31bfc4 0ec5c3c1b0 -- Cargo.toml Cargo.lock '**/Cargo.toml' data/
  crates/phase-parser crates/phase-ast crates/engine/src/database crates/engine/src/bin
  crates/engine/src/game/coverage.rs scripts/` is empty, and nothing under `crates/engine/src`
  outside `ai_support/` changed. Neither the generator (`oracle_gen`, `card_data_validate`),
  coverage nor the database synthesis imports `ai_support`. So `card-data-6a00b5b62e6c206e.json`
  stays, with `deploy/engine-data.json` and the play crate's card fixtures.
- **Runtime identity** becomes `phase-v0.141.0+0ec5c3c1…-yama/cards-6a00b5b6`, and the lab's
  label `phase-rs v0.141.0+yama-0ec5c3c1…`, so lab results are not pooled across the pins.
  Learned combo plans are kept per engine version, so each list is rehearsed again on this one.
- **Saved games:** a live game saved at the `0fad31bf` identity is replayed on this engine at
  startup and moves over if its actions and log check out. The engine's rules code did not
  change between the pins (only `ai_support` and phase-ai), so a replay should not diverge.
- The fork's CI passed on `0ec5c3c1` (run 48037207786, on a rerun of the known
  `mandatory_loop_draws` timeout). As since 13 November, Yama's `candidate_v0122_*` seeded
  scenarios were not rerun; `candidate-v0122.json` still names `273ad56c`, so they refuse to run
  at this pin.

## Re-pin for long combo laps, 7 December 2026 (later)

`deploy/phase-rev` moves to `0fad31bfc483b0f47ee14f933eb734260d672afb`: the earlier 7 December pin
(`4d181cb3`) plus two fork pull requests, still on upstream v0.141.0. `4d181cb3` is an ancestor
of the new pin, so the fork's main was not rebased.

- **bryanroscoe/yama-phase#23** (`87cc6acb`): the AI's combo line search tries a long lap's
  answers in the order that closes it (`combo/certify.rs`, move order only: a sacrifice the lap
  can undo, putting back what the stage began with, the color the pieces cost, replaying the
  last lap's answers, each only breaking ties within the first ranking's rank). On the fork's
  catalogued bench Phyrexian Altar with Gravecrawler and Blood Artist went from 0 of 4 to 4 of 4
  (24 of 40 to 28 of 40 overall). Tainted Pact lines are no longer certified at all
  (`ai_support::repeat_walks_own_library`): they rest on the library's hidden order (CR 401.2).
  Mikaeus with Triskelion stays 0 of 4, an engine gap (the lap is never offered as a loop).
  **Rules changes in the engine:** one reading of an object's names, `filter::object_names`. A
  split card has both halves' names outside the stack (CR 709.4a) and a fused split spell on it
  (CR 709.4d); a Room on the battlefield has only its unlocked doors' names (CR 709.5c); a
  double-faced card only its front face's outside the battlefield and stack (CR 712.8a). Tainted
  Pact's same-name stop and its "unless it has the same name" rider compare every name
  (`some_two_share_a_name`, `objects_share_a_name`). Every object filter for "the chosen name"
  (`TargetFilter::HasChosenName`: a reveal or search until the name, a discard of cards with
  it, a Pithing Needle-style prohibition, a damage source, a static's filter) reads it too, so
  Demonic Consultation or Unmoored Ego naming Trouble finds Toil // Trouble. The AI's
  `revealed_library_may_hold` reads it as well, so a double-faced card's back face is no longer
  a name the library may hold. Protection (Runed Halo), a source's last-known name and a spell
  being cast keep their own readings.
- **bryanroscoe/yama-phase#24** (`0fad31bf`): the AI's pursuit view. A seat's rehearsed combos
  (what it tutors for and holds back) steer only that seat's own decisions: an opponent's node
  in its search and a turn another player controls (CR 723.5) see none. Before, an opponent's
  private rehearsal could reach a seat's search. A small engine addition,
  `AiDecisionContract::authorized_actor_for`; the whole-game bench changes are test-only.
- **Card data is unchanged, checked from the diff** (no regeneration this time).
  `git diff --stat 4d181cb3f8 0fad31bfc4` touches 21 files: `crates/engine/src/ai_support/`
  (`candidates.rs`, `context.rs`, `mod.rs`), `crates/engine/src/game/filter.rs`,
  `crates/engine/src/game/exile_links.rs`, a doc comment in `crates/engine/src/types/game_state.rs`,
  engine integration tests, `crates/phase-ai/` and `docs/AI-COMBOS.md`. Nothing under
  `crates/phase-parser/` (the parser; the engine re-exports it), `crates/phase-ast/`,
  `crates/engine/src/database/`, `crates/engine/src/bin/`
  (`oracle_gen`, `card_data_validate`), `crates/engine/src/game/coverage.rs`, `data/`,
  `scripts/` or any Cargo manifest or lock file changed. The `filter.rs` change adds the name
  functions and switches one runtime arm (`TargetFilter::HasChosenName` against a game object)
  to them; `exile_links.rs` switches Tainted Pact's two stop checks. Neither the generator nor
  coverage nor the database synthesis calls any changed function (coverage reads only
  `filter_reads_pt`, `entry_projection_proven_for` and `target_filter_characteristic_reads`,
  all unchanged). So `card-data-6a00b5b62e6c206e.json` stays, with `deploy/engine-data.json`
  and the play crate's card fixtures. No `pub` item was removed or changed (additions only).
- **Runtime identity** becomes `phase-v0.141.0+0fad31bf…-yama/cards-6a00b5b6`, and the lab's
  label `phase-rs v0.141.0+yama-0fad31bf…`, so lab results are not pooled across the pins.
  Learned combo plans are kept per engine version, so each list is rehearsed again on this one.
- **Saved games:** a live game saved at the earlier 7 December identity (`4d181cb3`) is
  replayed on this engine at startup and moves over if its actions and log check out. The name
  changes can make a replay differ only where a split card, a Room or a double-faced card meets
  a chosen-name filter or Tainted Pact's same-name check; such a game is closed without a
  winner, its original record kept.
- The fork's CI passed on `0fad31bf` (run 47934955467). As since 13 November, Yama's
  `candidate_v0122_*` seeded scenarios were not rerun; `candidate-v0122.json` still names
  `273ad56c`, so they refuse to run at this pin.

## Re-pin for card-name prompts, 7 December 2026

`deploy/phase-rev` moves to `4d181cb3f8d75ccad007be8d6580e8bbbec95945`: the 6 December pin
(`23500ca2`) plus two fork pull requests, still on upstream v0.141.0.

- **bryanroscoe/yama-phase#20** (`577f1b2f`): review follow-ups to the sync. A combo line's
  search hands the declaration it accepted straight to the next step, and in a multiplayer game
  probes once per search pass whether a take eliminates a player. Also engine fixes to what a
  cast may offer: a creature tapped for harmonize, a card exiled for delve and a required life
  or sacrifice cost are each reserved for one cost of the cast (CR 601.2h, CR 118.3), and a
  target discount is priced with the cost it is paired with. A man-land's animation is predicted
  to last as the resolver registers it (`effects::animate::registered_duration`).
- **bryanroscoe/yama-phase#21** (`4d181cb3`): the AI answers a "choose a card name" prompt
  (CR 201.4) by what the name is for, reading only what the chooser can see. The engine's name
  sample now gives other players' permanents and the chooser's library their own shares and,
  where the name feeds a reveal of the chooser's own library, adds a name the chooser owns no
  card of; the AI's decision contract admits any name the resolution
  seam accepts (`filter::is_oracle_card_name`, now also the secret-agenda check). On the fork's
  bench Thassa's Oracle with Demonic Consultation went from 0 of 4 to 4 of 4; Tainted Pact is
  still 0 of 4. New `ai_support` helpers (`name_reveals_own_library`,
  `revealed_library_may_hold`, `absent_card_name`) and `AiSession::certified_steps_issued`.
  Yama already seeds `all_card_names` from its card database, so its seats get the names.
- **Card data is unchanged.** No parser, database, generator or `data/` file changed between the
  pins, and no public item Yama calls was removed or changed. Checked by running the
  generator built at `4d181cb3` (`--profile tool`, the recipe in "Yama's own build") on the 6
  December inputs archive (`card-data-6a00b5b62e6c206e-inputs.tar.zst`, SHA-256 `aa508d70…`, from
  saget): it wrote the same 103,263,154 bytes, SHA-256 `6a00b5b62e6c206e…`, and the validator
  passed (36,406 faces; 32,485 of 35,606 cards fully implemented). `deploy/engine-data.json`
  and the play crate's card fixtures stay as they are.
- **Runtime identity** becomes `phase-v0.141.0+4d181cb3…-yama/cards-6a00b5b6`, and the lab's
  label `phase-rs v0.141.0+yama-4d181cb3…`, so lab results are not pooled across the pins. A live
  game saved at the 6 December identity is replayed on this engine at startup and moves over if
  its actions and log check out; one that doesn't (for example a cast the new reservation rules
  no longer offer) is closed without a winner, its original record kept.
- The fork's CI passed on `4d181cb3` (Rust shards, Clippy and the parser gate, card-data
  generation, WASM and browser tests). As since 13 November, Yama's `candidate_v0122_*` seeded
  scenarios were not rerun; `candidate-v0122.json` still names `273ad56c`, so they refuse to run
  at this pin.

## Engine v0.141.0 sync, 6 December 2026

`deploy/phase-rev` moves to `23500ca24ce7a0967f10eacc50e8fa1b14f82b44`: the fork's main rebased
onto upstream phase-rs `064a520817` ("release: v0.141.0") with Yama's commits on top
(bryanroscoe/yama-phase#18). The 16 November pin (`8e319097`) stays releasable under the tag
`archive/pre-sync-20261205`. Upstream additions on the way include `engine::database::ComboTable`
(the bracket estimator's combo table) and counted loop-shortcut offers.

- **Card data:** a new export, `card-data-6a00b5b62e6c206e.json` (103,263,154 bytes, SHA-256
  `6a00b5b62e6c206e753f678c003124688923c57eba24a5f1ebe102248861ef16`), generated by the pinned
  parser from fresh MTGJSON 5.3.0+20261205 inputs (466 set files) with the recipe in "Yama's own
  build" below; a second run gave the same bytes. Inputs, hashes and the archive bundle are in
  [export provenance](engine-data-2026-12-06.json); the `.json.zst` and the inputs bundle
  (`card-data-6a00b5b62e6c206e-inputs.tar.zst`) are kept on saget in `data/engine/`. 35,606 cards, 32,485 fully implemented
  (91.2%; the 11 November export had 35,481 and 32,291). It is staged on saget beside the old
  files; `deploy/engine-data.json`, `CARD_DATA_SHA256` and the default paths name it.
- **Runtime identity** becomes `phase-v0.141.0+23500ca2…-yama/cards-6a00b5b6`, and the lab's
  label `phase-rs v0.141.0+yama-23500ca2…`, so lab results are not pooled across the pins.
- **Saved games:** a live game saved at the 16 November identity is replayed on this engine at
  startup and moves over if its actions and log check out; one that doesn't is closed without a
  winner, its original record kept. The final board of a game finished at the old identity can
  no longer be rebuilt, as with every retired identity (accepted for re-pins since 12 November).
  Results, logs and stats are unaffected. The v0.113 and v0.119 frozen runtimes are unchanged.
- **Yama's side of the API changes:** an optional additional cost is answered by the engine's
  option index (`DecideOptionalCost { index }`), and "pay one of these costs" now lists every
  alternative, not two; the options keep the ids `pay` and `skip` for 0 and 1, and a page loaded
  earlier still sends the `pay` flag, which reads as 0 or 1. A loop shortcut is offered as a
  number of times or without end; "until a player loses" is gone from the engine. Game setup and
  replay pass the engine an empty combo table (`yama_play::bracket_combos`). The engine now
  estimates each deck's bracket as a game starts and the AI plays to that tier unless the deck
  declares one; without a table, two-card combos don't raise the estimate, as in phase's own
  server without its optional `combo-table.json`. Supplying the Commander Spellbook table is
  left for later. A saved replay's optional-cost answer (`pay`) is read as the same option
  index before replaying; a live game whose replay holds an "until a player loses" shortcut
  can't be replayed and is closed. phase's descriptions of an option now read the seat's own view.
  The play and server crates raise `recursion_limit` to 512, as phase's crates do.
- **Who goes first:** with no host choice the engine now holds the CR 103.1 roll and asks its
  winner who takes the first turn (`WaitingFor::ChooseStartingPlayer`); before, the winner simply
  went first. Yama asks with its seat picker (purpose `starting_player`, defaulting to the winner),
  and `games.first_seat` stays empty until the choice is made (`Match::starting_seat` is `None`).
- **Remembered answers:** the engine reports a stack entry's outcome (`StackResolved`) when its
  resolution is over, which for a remembered "yes" to a search comes after the card is chosen;
  Yama keeps watching an entry that has left the stack until then, and logs the answer only for
  one that resolved.
- **Test fixtures:** the play crate's card slices are re-cut from the new export (Negative Zone
  Portal and Combat Celebrant now parse fully, so the support test uses Deification and Mana
  Reflection for its partial and uncertain cards); Bolt Bend's "change the target" no longer
  offers the current target (CR 115.7a).
- **Release build:** the engine now compiles in the fork's `data/bracket_lists.json`, so the
  first deploy of this pin failed at the image build (production kept the previous release).
  The host's engine export (`host.PHASE_EXPORT`) and both Dockerfiles now include `data/`; the
  reviewed `host.py` was installed on saget before that change merged.
- As on 13–16 November, Yama's `candidate_v0122_*` seeded scenarios were not rerun;
  `candidate-v0122.json` still names `273ad56c`, so they refuse to run at this pin.

## Re-pin for holding the payoff, 16 November 2026

`deploy/phase-rev` moves to `8e319097a3460c76252e68b83b648e21e672359d` (fork PR 17): a seat putting a rehearsed combo together,
or holding all of it, doesn't cast the cards its winning line casts (`Rehearsal::Wins::cast`)
nor the payoff (`with`); a rehearsal starts from a clean hand; a card in the graveyard or exile
no longer counts as held. Measured on the fork in whole games (40 seeds per arm, one test list
against a creature deck): wins 1 / 2 / 11 for no catalog / catalog not pursued / rehearsed,
nine games turned into wins and none the other way (`docs/AI-COMBOS.md` on the fork).

- Checked on the fork: the combo gates (eleven tests), the tutor unit tests, the paired-seed
  AI gate and the decision-cost performance gate. A seat with no combos plays as before.
- The `candidate_v0122_*` seeded scenarios were not rerun, as on 13 and 15 November.
- Runtime identity and lab label change with the pin, as before.

## Re-pin for the deck plan, 15 November 2026

`deploy/phase-rev` moves to `6277c3925ac42c43ff385653d4c35364f6cffba4` (fork PR 16): a seat rehearses its combos on a copy of
the game and its tutors fetch the cards of the ones it can win with. One engine addition,
`ai_support::practice_position`, builds that copy; it never touches the game it is given.

- Checked on the fork: the combo gates (`combo_execution.rs`, ten tests), the paired-seed AI
  gate and the decision-cost performance gate. A seat with no combos has no plan, so it plays
  as before.
- As with the 13 November pin, Yama's `candidate_v0122_*` seeded scenarios were not rerun.
- The runtime identity and the lab's label change with the pin, as they did on 13 November:
  live games are replay-checked and moved over, and lab results are not pooled across pins.

## Re-pin for the AI's combos, 13 November 2026

`deploy/phase-rev` pins the fork's main `558135aa325bd97bd216433ca5e757a52771a176`: the
11 November pin (`273ad56c`) plus three fork pull requests (bryanroscoe/yama-phase#13, #14, #15).
They add to phase-ai a combo catalog a host supplies and a search for a line that wins with a
catalogued combo, and to the engine's `ai_support/context.rs` two more actions the AI's decision
contract admits (a permanent's mana ability at priority, and a count within a loop shortcut's
deliverable range). No reducer, parser or generator source changed, so the card data is the same
export (`card-data-19b30ee31fc29d11.json`) and `deploy/engine-data.json` is unchanged.

What was checked, and what was not:

- The fork's hosted checks passed: on that commit, all five Rust test shards, Clippy and the
  parser gate, card-data generation and the WASM build; and on the last pull request's head
  (`d5f4f986`, the same tree), the paired-seed AI gate with its baselines unchanged (an AI
  given no catalog plays as it did) and the decision-cost performance gate.
- Yama's `candidate_v0122_*` seeded scenarios were **not** run at this pin: this Mac has neither
  the current card data nor room for the build. `candidate-v0122.json` still names `273ad56c`,
  so those tests refuse to run until someone runs them at the new pin and records the result.
  They are expected to play as before, since a seat with no combos never enters the new code.
- Runtime identity is `phase-v0.122.0+558135aa…-yama/cards-19b30ee3`. A live game saved at
  `273ad56c` is replayed on this engine at startup and moves over if its actions and log check
  out (Bryan, 12 Nov 2026); the final board of a game finished at `273ad56c` can no longer be
  rebuilt, as with every retired identity. Results, logs and stats are unaffected.
- The lab's label becomes `phase-rs v0.122.0+yama-558135aa…`, so its results are not pooled
  with the earlier pin's. Lab games do not use combos yet.

How Yama uses it is in [ARCHITECTURE.md](../ARCHITECTURE.md#how-online-play-ended-up-working)
("The computer knows its deck's combos").

## Engine v0.122.0 upgrade, 11 November 2026

`deploy/phase-rev` pins the rebased Yama stack on upstream
`c53dd8a81af2354a14e811a806670c21585a7c06`. The new data is
`card-data-19b30ee31fc29d11.json`; its full hash, fresh November 11 inputs and
actual generator revision are recorded in [export provenance](engine-data-2026-11-11.json).
The generator ran at c7; the final runtime compatibility commit changes no
generator, parser or engine production source.

Native Phase suites passed. Yama's separately versioned `lab_regressions_v0122`
acceptance and server integration remain pending; see the exact
[acceptance record](engine-upgrade-acceptance-2026-11-11.md). The original scenario
inputs and v0.119/v0.113 identities remain unchanged. Frozen workers retain both
old runtimes and their matching data. Source validation, source publication,
deployment and live verification are distinct gates.

## Current release composition (1 November 2026)

The public fork's accepted engine merge is `1847875ae46e7f896cd9656dc0524a0177c70938`.
The board release adds a separately reviewed client attribution/display delta and pins its
published merge in `deploy/phase-rev`. Native runtime and browser bundle use that same full
pin, and saved-game identities include it. The production Dockerfile builds the actual
board/WASM bundle; `deploy/host.py` validates its exact marker before activation.
See [the current architecture decision](../ARCHITECTURE.md#phase-board-release-integration-1-november-2026).
Earlier dated pin and local validation records below are retained as historical evidence.
The old private fork PR numbers belong to the private archive; new work uses the public fork.

## Saved-game preservation and upgrade acceptance

The PR #29 follow-up guards saved identities before replay parsing and verifies actual data
bytes, then routes the known v0.113 identity to its frozen Yama adapter and Phase executable.
Live games continue on that runtime and completed boards rebuild there; keeping old JSON or
rejecting all old games is not a compatibility solution. See [runtime packaging and checks](../runtime/README.md).
The original record is archived before continuation, and archives follow online-record deletion
when an account is removed. Unknown identities remain explicitly unavailable without mutation.

The original `lab_regressions` suite and its winner 3 / turn 54 / 2,072-action control remain
historical evidence. `lab_regressions_candidate` records the v0.119 candidate on verified
`cbd552b4` data; `lab_regressions_v0122` uses the identical seeded inputs with the new runtime
and verified current data. Their separate provenance/expectations are documented in
[gameplay validation](gameplay-validation.md). Do not run the old Morph schema on new Phase or
replace the historical control. Candidate success remains separate from historical-runtime compatibility and actual image/host
acceptance. The dated seed-10 failure and its subsequent fixes are preserved in the acceptance records.

## Re-pin, 30 October 2026

`deploy/phase-rev` now pins the fork's main `dd276b0f626c868f43804d0d0cd300d8e7369fbf`:
upstream phase-rs main `df87a7c` plus Yama's 54 commits. The 29 October pin (`ebb64e3`) is under the
tag `archive/pre-sync-20261030`, and the stack between them (`b7520eb`) under
`archive/pre-sync-20261030-2`. The fork's game-over commit is now the reviewed upstream-PR version
(bryanroscoe/yama-phase#12). Runtime/replay identity is `phase-v0.119.0+dd276b0f-yama/cards-cbd552b4`;
the lab's engine label is `phase-rs v0.119.0+yama-dd276b0f`.

No Yama code changed for the engine API [ran `cargo check`]. The fork fixes the three engine
bugs the 29 October checks found: Creative Technique's "NotOwed cannot discharge an installed
final-part debt" assert, the painland cancel that tapped an untapped Mountain again, and the
game-over leftovers behind the debug "top frame OptionalEffect does not match waiting prompt
GameOver" check.

**Card data [ran]:** the generator recipe below, at `dd276b0`, on the same archived inputs
(`card-data-2905717cc9fe0f53-inputs.tar.zst`, SHA-256 `7a798b5b…97df`, matched), the fork's
`data/bracket_lists.json` (identical to the bundle's copy) and `GATED_SETS_AS_OF=2026-10-25`.

- Output: `card-data-cbd552b41f962f5b.json`, 101,518,046 bytes, SHA-256
  `cbd552b41f962f5b80839d35196cfc9621df2406ef3886ca23db8e2f743be505`. `card-data-validate` reads
  all 36,051 faces. A second run gave the same bytes (and the same `card-names.json`).
- The compressed copy (`zstd -19`) is 7,641,262 bytes, SHA-256 `c09156ab…aedd8`. Both are in
  `data/engine/` on the Mac (gitignored). Neither is on saget yet.
- **Against `84ea6540` (the 29 October file):** 35,969 entries unchanged, 82 changed, none added or
  removed, all parser changes. 20 entries gain an unimplemented part or warning and 8 lose one.
- **Against `1e5608e6` (the pin on main):** 34,816 unchanged, 1,235 changed, none added or removed.
  105 entries gain an unimplemented part or warning and 99 lose one.
- Yama's coverage (`play/src/bin/coverage.rs`) against the 29 October report, on the cards in both:
  Bryan's 1,212 cards are unchanged (1,150 full, 17 uncertain, 45 partial). The precon catalog
  (6,429 cards) goes from 5,900 full to 5,897: Harsh Mercy, Shadow Kin and Stitcher Geralf go from
  full to partial, Revivify from uncertain to partial, and none got better. These are upstream's
  deliberate refusals: #9920 (`fac93d0`) refuses a "this way" anaphor it can't bind, and pins
  Stitcher Geralf and Harsh Mercy as refusals.
- Against `docs/card-coverage.json` (`1e5608e6`): Bryan's 778 cards in both go from 740 full to
  738 (partial 25 to 27). Kefka, Dancing Mad, Mog, Moogle Warrior and Negative Zone Portal got
  worse; Summon: Esper Valigarmanda got better. The catalog goes from 5,910 full to 5,897.
- The deck card fixture takes the one changed entry among its faces (Cosmic Crucible) from the
  new export; the other fixtures' entries are unchanged.

**Checks [ran 30 Oct, Mac, one build job]:**

- `cargo test`: 1,632 passed, 0 failed, 46 ignored. `card_tests::smoke::creative_technique` and
  `pay_tests::a_painland_hurts_and_cancelling_gives_back_only_what_it_can` now pass.
- Release `soak` (Bryan's decks, 80 turns, seeds 1-20): 20 wins, replays and snapshots match.
  Release `determinism` (`--ignored`): both pass.
- Debug `determinism` (`--ignored`): both pass, so the game-over check no longer fires.
- Debug `soak` (80 turns, seeds 1-20): 19 wins; seed 10 still stops on the engine's debug-only
  "a spell trigger carrier outlived its action" (upstream issue #10359, not fixed in the fork).
  Release builds skip that check.
- `lab_regressions` was not run: its fixtures are frozen on `1e5608e6`.

**Switching on saget** (Bryan's deploy step, not done): as below for 29 October, with
`card-data-cbd552b41f962f5b.json` in place of `card-data-84ea6540f9b03310.json`. The `84ea6540`
file was never deployed and is not needed there.

## Engine v0.119.0, 29 October 2026

The fork was rebuilt as upstream phase-rs main `57ef03d` (v0.119.0 and later) plus Yama's
53 commits. `deploy/phase-rev` pins its main, `ebb64e315a046f75bddd4fc22e05900682d78a65`.
The earlier v0.113.0-based fork (`8aff83e`) is kept under the tag `archive/pre-sync-20261028`.
Runtime/replay identity is `phase-v0.119.0+ebb64e31-yama/cards-84ea6540`; the lab's engine
label is `phase-rs v0.119.0+yama-ebb64e31`, so its results are not pooled with earlier ones.

Yama's code changes for the upstream API [ran `cargo check`]:

- The AI's `PreparedAiDecision` (a fork commit) is gone. Upstream's equivalent is
  `AiDecisionContract::issue` plus `choose_action_with_issued_contract`, which enumerates the
  candidates once per decision.
- `GameAction::ActivateAbility` carries a `payment_mode`. Yama passes the engine's own
  candidate through, so activations keep the automatic payment they had.
- Morph costs may be non-mana (`MorphCost::NonMana`), and a cost can resume turning a
  face-down permanent face up (`CostResume::TurnFaceUp`).

**Card data [ran]:** the generator recipe below, at `ebb64e3`, on the same archived MTGJSON
inputs (`card-data-2905717cc9fe0f53-inputs.tar.zst`, SHA-256 `7a798b5b…97df`, matched), the
fork's unchanged `data/bracket_lists.json` and `GATED_SETS_AS_OF=2026-10-25`.

- Output: `card-data-84ea6540f9b03310.json`, 101,510,738 bytes, SHA-256
  `84ea6540f9b03310299b763dcfdc4686285893d6e3efa2ff650456592e523e13`. `card-data-validate`
  reads all 36,051 faces. A second run gave the same bytes (and the same `card-names.json`).
- The compressed copy (`zstd -19`) is 7,640,037 bytes, SHA-256 `c070ce9d…7d87`. Both are in
  `data/engine/` on the Mac (gitignored). Neither is on saget yet.
- **Against `1e5608e6` (the previous pin):** 34,896 entries unchanged, 1,155 changed, none
  added or removed. The inputs are identical, so every change is the parser. 85 entries gain
  an unimplemented part or a warning and 91 lose one.
- **Against `2905717c`:** 34,832 unchanged, 1,219 changed, none added or removed.
- A control run of upstream `57ef03d`'s generator on the same inputs splits the changes.
  The fork's export differs from upstream's in 118 entries: 64 have fewer gaps than upstream
  (Yama's parser fixes) and 15 have more. Those 15 are exactly as they were in `1e5608e6`:
  readings the recovery work made fail conservatively (Blaster Hulk, Lumbering Megasloth, Seal
  of the Guildpact and others).
- Yama's coverage (`play/src/bin/coverage.rs`, Yama's verdict) on the cards in both runs:
  26 cards got worse and 14 better. Bryan's 779 cards from the last report go from 741 full to
  739 (partial 25 to 27). The precon catalog (6,429 cards) goes from 5,910 full to 5,900.
- Every card that got worse has the same entry in upstream's export, so the parser change is
  upstream's, not a lost fork fix. Most are deliberate fail-closed readings, where upstream
  now marks a clause unimplemented instead of lowering it wrongly:
  - Bryan's cards: Aether Refinery, Pia Nalaar, Rampaging Aetherhood and Territorial Aetherkite
    ("pay one or more {E}"); Kefka, Dancing Mad and Mog, Moogle Warrior (a player named by
    "who ..."); Papalymo Totolymo ("each opponent who lost life this turn"); Negative Zone
    Portal (the exiled-count condition).
  - Catalog only: Colfenor's Urn, Concord with the Kami, Crooked Scales, Curie, Gatewatch
    Beacon, Gyome, Hadana's Climb, Hateful Eidolon, Ian the Reckless, Infernal Offering,
    Kynaios and Tiro, Localized Destruction, Sigil Captain, Titan Hunter, Wakka, Winged Hive
    Tyrant and Zenith Flare. Bill Potts goes from full to uncertain.
  - Upstream also leaves the werewolves' "if a player cast two or more spells last turn"
    unparsed (33 faces) on purpose: a table-wide count would be wrong.
- Better for Bryan: Aberrant Return, Summon: Esper Valigarmanda and Tataru Taru.
- The per-card test fixture (`play/tests/fixtures/deck-cards.json`) and
  `docs/card-coverage.md` are still the `1e5608e6` slice and report. Regenerating them with
  the coverage tool also picks up the cards added to `commander-decks` since, so it's left to
  its own change.

**Checks [ran 29 Oct, Mac, one build job]:**

- `cargo test`: 1,585 passed, 2 failed, 46 ignored. The test card fixtures
  (`play/tests/fixtures/*-cards.json`) were refreshed from `84ea6540` with the same faces,
  since the v0.119.0 reader rejects the old ability shapes. Both failures are engine
  regressions against the old pin:
  - `card_tests::smoke::creative_technique`: the engine's own `assert!` fires,
    "NotOwed cannot discharge an installed final-part debt" (`game/engine.rs`), in release
    builds too.
  - `pay_tests::a_painland_hurts_and_cancelling_gives_back_only_what_it_can`: after a
    Battlefield Forge (with its damage) and a Mountain are tapped by hand, Yama untaps the
    Mountain and cancels; the cancel's cast reversal taps the Mountain again.
- Release `soak` (Bryan's two decks, 80 turns, seeds 1-20): 20 wins, replays and snapshots
  match. Release `determinism` (`--ignored`): both tests pass.
- In debug builds the engine's debug-only invariants stop some games: soak seed 10 ("a spell
  trigger carrier outlived its action") and the determinism twin games ("top frame
  OptionalEffect does not match waiting prompt GameOver"). Release builds skip these checks.
- `lab_regressions` was not run: its fixtures are frozen on `1e5608e6`, which the new engine
  can't read.

**Switching on saget** (Bryan's deploy step, not done):

1. Copy `card-data-84ea6540f9b03310.json` to `/mnt/user/appdata/yama/data/engine/` (99:100)
   and check its SHA-256. Leave `1e5608e6` and older files in place for earlier games' replays.
2. If saget's `yama.env` sets `YAMA_ENGINE_CARD_DATA`, point it at the new file; otherwise
   the new default in `server/src/config.rs` applies.
3. Deploy from main per `deploy/RELEASING.md`. Rebuild the lab image (`deploy/lab.sh build`)
   before new lab runs.

## Recovery baseline, 25 October 2026

The accepted recovery baseline was Phase `9b2073b0986fe580d495fce2fa58b5762e24e3eb`.
Bryan approved a test-only assertion correction and fresh Codex final review in
lieu of the rate-limited Opus review. The six regressions and full Phase library
suite pass (24,452 passed, zero failed, eight ignored). The exact-head review
reports zero findings, Completion PASS and Maintainer-Simulation PASS. Local
validation is complete.
The final checkpoint changes only test assertions, so runtime/replay identity
remains `phase-v0.113.0+a3bc47c9-yama/cards-1e5608e6`. That baseline's production source was byte-identical to the measured `a3bc47c` candidate.
Current releases use the separate full commit pin described below.
The engine now lives in the private [Yama Phase repository](https://github.com/bryanroscoe/yama-phase).
Clone that repository beside Yama as `../yama-phase`, then check out the full SHA in
`deploy/phase-rev`. `deploy/phase-repo` records the source; release checks fetch it and require
the pin to be published on its `main` or on a published `archive/*` tag (where a rebase of
main keeps the previous line) before exporting the engine. `YAMA_PHASE_DIR` can select
another checkout for release exports. The old patch files are retired; the initial fork preserves
their complete source and upstream history. The [recovery report](engine-recovery-2026-10-25.md)
remains historical validation evidence, not a claim that every current game succeeds.

The new local export is `card-data-1e5608e61683de41.json` (101,470,976 bytes),
SHA-256 `1e5608e61683de41c84f08f70115bef38db13df85bc5e01fd0eb249cf023244d`.
It passes the pinned engine's schema and export-integrity checks. Two generations
produce identical card exports and name lists.

The archived MTGJSON inputs are unchanged from the historical export below.
Extract `data/engine/card-data-2905717cc9fe0f53-inputs.tar.zst` into a temporary
directory and use its `data` directory as `INPUT_DATA`. From the pinned Phase
checkout, build the tools and generate without rewriting tracked token/subtype
sources:

```sh
CARGO_BUILD_JOBS=4 CARGO_INCREMENTAL=0 cargo +stable build -p phase-engine \
  --features cli --bin oracle-gen --bin card-data-validate
RUST_MIN_STACK=33554432 GATED_SETS_AS_OF=2026-10-25 \
  ./target/debug/oracle-gen "$INPUT_DATA" --stats \
  --names-out card-names.json --output card-data.json
./target/debug/card-data-validate card-data.json
shasum -a 256 card-data.json
```

Name the output with the first 16 hexadecimal characters of that hash. Preserve
the earlier export for older games; a matching engine and card-data pair is
required for replay. A future deployment must copy and verify the new export and
update any explicit `YAMA_ENGINE_CARD_DATA` override as well as the checked-in
default. Release authorization and fresh-main checks still apply.

The remaining sections preserve the original research and earlier export's
provenance; their historical test and deployment observations are not claims
about the current recovery candidate.

Labels used below:

- **[ran]**: verified by running something on this machine.
- **[read]**: read in the source, not executed.
- **[inferred]**: my conclusion from reading, not checked.

## Summary

- The engine API is a pure reducer with exactly the hooks Yama needs: new state from a seed, `apply(state, actor, action)`, legal actions per viewer, a per-viewer filtered state, an AI chooser, and a replay log with a player for it. Commander (command zone, tax, 21 commander damage, color identity, 2 to 6 players) is implemented and tested.
- **Blocker for a plain git dependency on stable Rust [ran]:** the phase workspace `Cargo.toml` begins with `cargo-features = ["codegen-backend"]`, and stable cargo 1.98.1 refuses to parse it. That applies to a path or git dependency too, because the crates inherit `version`/`license` from the workspace root. Deleting three lines fixes it (`cargo metadata` then resolves). This is the "Yama fork" commit. The code itself uses no `#![feature]`.
- **Card data:** the engine needs a `card-data.json` that matches the engine version. Phase hosts signed, content-addressed copies. The v0.113.0 file is 101 MB; I downloaded it and checked its SHA-256 **[ran]**.
- **The end-to-end demo did not finish.** The demo crate is written (`/tmp/phase-spike-demo/src/main.rs`). The build was stopped after about 28 minutes, still compiling the `engine` crate, because free disk fell below the 5 GB floor. The target dir was 3.4 GB at that point, 2.7 GB of it incremental cache. The game loop, replay round trip and per-seat views are therefore **unverified at runtime**. Section 5 gives the exact retry recipe.
- **Bryan's decks:** every card name in both 100-card lists is in phase's coverage data. Only Negative Zone Portal and Combat Celebrant are marked unsupported **[ran, against the 2026-10-17 coverage file]**.

## 1. Engine API surface

### Creating a game [read]

```rust
let db: Arc<CardDatabase> = Arc::new(CardDatabase::from_export(path)?);      // database/card_db.rs:117
let mut state = GameState::new(FormatConfig::commander(), 4, seed);          // seed: u64
let payload = resolve_deck_list(&db, &deck_list);                            // game/deck_loading.rs:290 (names -> faces)
load_and_hydrate_decks(&mut state, &payload, Some(&db));                     // deck_loading.rs:1314
state.all_card_names = db.card_names().into();                               // #[serde(skip)]; "name a card" choices stall without it
engine::game::install_card_db(&mut state, Arc::clone(&db));                  // game/printed_cards.rs:1611
engine::game::engine::start_game(&mut state);                                // game/engine.rs:19006, d20 contest from the seeded RNG
```

- `engine::game::replay::reconstruct_initial_state(&ReplayHeader, Some(&db))` (game/replay.rs:73) does exactly this sequence from a replay header. Yama should build live games through the same code so replays can't drift.
  - Catch: it also sets `state.debug_mode = true`. Server games must reject `GameAction::Debug(_)` at the transport. server-core forces `debug_mode = false` for multiplayer (server-core/src/session.rs:1087).
- `FormatConfig::commander()` (types/format.rs:2983): 40 life, 2 to 6 players, exactly 100 cards, singleton, command zone, 21 commander damage, `allow_debug_actions: false`.
- `DeckList` (deck_loading.rs:155) is name-based and positional:
  - `player` is seat 0, `opponent` is seat 1, `ai_decks[..]` are seats 2 and up.
  - Each `PlayerDeckList` has `main_deck: Vec<String>` (one entry per copy) and `commander: Vec<String>`.
  - Unknown names are **silently dropped** (deck_loading.rs:242), so Yama must compare resolved counts with the list.
- Deck legality is **not** checked by `GameState::new`. The game-creation gate is `deck_validation::validate_name_deck_for_format_full` (deck_validation.rs:549), which phase-server and engine-wasm call. Yama must call it too.

### Actions and validation [read]

- `apply(state, actor, action) -> Result<ActionResult, EngineError>` (game/engine.rs:923). The engine rejects any `actor` that isn't the authorized submitter. `actor` must come from the authenticated socket, never from the payload.
  - `ActionResult` carries `events` and `log_entries`.
- `apply_with_rejection` (:934) returns a client-safe `ActionRejection`, already filtered for the viewer. Use this for human submissions.
- `apply_interaction(state, actor, semantic_owner, action)` (:1057) is the turn-control-aware form (Mindslaver and similar), used by the AI driver.
- Legal actions:
  - `ai_support::legal_actions(state)` (ai_support/mod.rs:2250) returns a flat list without mana abilities.
  - `legal_actions_full` (:2406) and `legal_actions_for_viewer(state, seat)` (:2608) return `(actions, spell_costs, actions_by_object)`. The per-object map includes mana abilities for the board UI.
- `state.waiting_for` (`WaitingFor` enum) says who must act and what kind of decision it is. `GameOver { winner }` is terminal. Mulligans are simultaneous decisions: `acting_players()` can return several seats.

### Per-player view (hidden information) [read]

- `engine::game::filter_state_for_viewer(&state, seat)` (game/visibility.rs:1302) returns a redacted `GameState`.
- `filter_state_for_unseated_viewer` (:1309) is for spectators.
- `filter_events_for_viewer` handles events.
- phase-server's per-seat payload is the model to copy: `build_state_update_message` (crates/phase-server/src/main.rs:698). It sends:
  - the filtered state
  - filtered events
  - legal actions for that seat
  - `spell_costs` and `legal_actions_by_object`, only to the acting seat
  - `derive_transport_views` (`derived_views::derive_views`, derived_views.rs:1487)
  - `interaction::derive_viewer_interaction`
- Note: that function forwards `log_entries` unfiltered. Entries carry `LogVisibility::HiddenInformation` (types/log.rs). Check whether phase filters these elsewhere before trusting the log on the wire **[inferred risk]**.

### AI [read]

- One decision: `phase_ai::search::choose_action_with_session(&state, seat, &AiConfig, &mut rng, &Arc<AiSession>) -> Option<GameAction>` (phase-ai/src/search.rs:263).
- Choose and apply one action through the correct seam: `phase_ai::auto_play::run_ai_action(...)` (auto_play.rs:250).
  - It routes stack-continuation passes through `apply_verified_ai_priority_pass`, which replays must record as a distinct kind (section 3).
- Batch until a human must act: `run_ai_actions` (:190). Headless all-AI: `run_driver_loop` (:559).
- Config: `phase_ai::config::create_config_for_players(AiDifficulty::{VeryEasy..VeryHard, CEDH}, Platform::Native, 4)`.
  - By default search is cut off by a wall-clock deadline (about 1.5 s), so choices aren't reproducible. That doesn't matter for replays, which record actions.
  - `.into_measurement(seed)` removes the deadline for reproducible soak tests (crates/phase-ai/src/bin/ai_commander.rs:1146).
- Per-game cache: `AiSession::arc_from_game(&state)`.
- **Stack size:** deep search overflows the default thread stack. Phase runs games on a thread with a 32 MiB stack (ai_commander.rs `GAME_THREAD_STACK_SIZE`). Tokio's blocking pool defaults to 2 MiB, so AI calls need a dedicated large-stack thread or `Builder::thread_stack_size(32 << 20)`.
- Hidden information: `choose_action` receives the full state but resamples opponents' hidden zones when `determinization_samples > 0` (phase-ai/src/determinize.rs). Whether the easier tiers peek through heuristics was not audited **[inferred: probably not, but unverified]**.
- `crates/phase-ai/src/bin/ai-commander` is phase's own all-AI 4-player Commander runner. It's the template for Yama's soak tests.

### Send/Sync [inferred]

The demo has compile-time asserts that `GameState`, `CardDatabase` and `AiSession` are `Send + Sync`, but it never finished compiling.

What the code shows:

- `GameState` is built from `im` persistent collections, plain data and an `Arc<CardDatabase>` handle.
- The RNG is ChaCha stored in the state.
- phase-server keeps sessions in a tokio app (`phase-server/src/game_executor.rs`).
- `GameState::clone()` is O(log n) (structural sharing), which makes snapshots and AI simulation cheap.

So one game per tokio task should be fine, with the CPU-heavy calls (`apply`, AI) run off the async threads.

## 2. Card data

- **Format [read]:** `card-data.json` is phase's own export: parsed ability AST per face, keyed by lowercase name. It's loaded with `CardDatabase::from_export` / `from_export_reader`.
  - It's produced by the `oracle-gen` bin (`--features cli`) from MTGJSON `AtomicCards.json` (about 50 MB gzipped), MTGJSON token set files and `AllDeckFiles`.
  - The driver script is `scripts/gen-card-data.sh`. It needs bash, curl, jq and cargo, plus an optional Forge cardsfolder. It also rewrites tracked engine data (`crates/engine/data/known-tokens.toml`), so don't run it in a pinned fork.
- **Prebuilt download [ran]:** each phase release publishes a manifest, signed with minisign and checked in `phase-server/src/data_bootstrap.rs`:
  - The manifest lives at `https://data.phase-rs.dev/desktop/release-server-v<version>.json`.
  - v0.113.0 points to `https://data.phase-rs.dev/card-data-eb309108eb0df708.json`: 101,118,731 bytes, SHA-256 `eb309108eb0df708b6cb5b3c75858149a9fd2864ee0f4ef81195cc75af058b85` (matched).
  - Preview builds have per-fingerprint entries in `desktop/preview-server.json`.
  - The unversioned `https://data.phase-rs.dev/card-data.json` is stale (last modified 2026-04-20). Don't use it.
- **Version lock [read]:** card data is the parser's output, so it must match the engine commit.
  - Phase's compatibility key (`scripts/engine-fingerprint.sh`) hashes `crates/`, `Cargo.lock`, `rust-toolchain.toml`, the card-data SHA and the draft-pools SHA.
  - Yama should store the card-data SHA alongside the engine commit and fetch by hash at deploy time, not at build time.
  - Nothing is needed at compile time except files already in the repo (`crates/engine/data/*`, 6.1 MB, embedded through `build.rs`).
- **Yama's own build [ran 2026-10-25]:** the downloaded file comes from upstream's parser, so Yama's parser fixes (patches 0016-0030) reach games only through a file built at the pinned commit.
  - Generator, at `deploy/phase-rev` (3bbfea6): `cargo build --profile tool -p phase-engine --features cli --bin oracle-gen --bin card-data-validate`. Then `GATED_SETS_AS_OF=2026-10-25 oracle-gen <data> --stats --names-out card-names.json > card-data.json`, `card-data-validate card-data.json`, and name it `card-data-<first 16 hex of its SHA-256>.json`.
  - That is `scripts/gen-card-data.sh` without the steps that rewrite tracked files (`--write-subtypes`, the token catalog), so the generator is the engine Yama compiles.
  - Inputs: MTGJSON only, no Scryfall. Build 5.3.0+20261024: `AtomicCards.json`, `SetList.json`, `CardTypes.json` and `Meta.json`, plus 460 set files in `mtgjson/sets/`, and the fork's `data/bracket_lists.json`.
  - The 460 set files are the 341 token sets `fetch-token-sets.sh` takes and 119 more draft sets (`fetch-draft-sets.sh`). Upstream's deploy has the draft sets in its cache; without them, 7,225 cards lose rarities.
  - Output: `card-data-2905717cc9fe0f53.json`, 101,462,596 bytes, SHA-256 `2905717cc9fe0f53549f113f0991e998ccd969c56357f07deba5efcd0f1fc76a`. A second run gave the same bytes.
  - Kept on saget next to the old file, and on the Mac in `data/engine/` (gitignored): the file, `.json.zst` (7.6 MB, SHA-256 `e2a3c279…e031`), and the inputs as `card-data-2905717cc9fe0f53-inputs.tar.zst` (129 MB, SHA-256 `7a798b5b…97df`; MTGJSON keeps no old builds).
  - **Against `eb309108` (v0.113.0's file):** 35,844 entries unchanged, 80 changed, 127 added (new cards) and 1 removed (an Un-card).
  - A control run of v0.113.0's generator on the same inputs splits the 80. Parser: 28. MTGJSON drift: 52 (12 Oracle errata, none in Bryan's decks; Arena format legalities; printings metadata). None changed both ways.
  - The 28 parser changes are the cardfix cards plus 17 the same patterns reach (per-opponent attacking tokens, "on each opponent's turn", "exile all the cards from your hand/library", the triggering player paying). No card gained an unimplemented part or a warning.
  - Yama's coverage: Bryan's cards fully supported go from 731 to 738 (partial from 34 to 28); the precon catalog goes from 5,864 to 5,871; none got worse.
- **Switching to it:** the steps are in order.
  1. The file is already at `/mnt/user/appdata/yama/data/engine/` on saget (99:100).
  2. Point the server at it. Either set `YAMA_ENGINE_CARD_DATA=/data/engine/card-data-2905717cc9fe0f53.json` in saget's `yama.env`, or change the default in `server/src/config.rs`.
  3. Set `ENGINE_VERSION` in `play/src/lib.rs` to end in `/cards-2905717c`. Every game stores it, and a replay only reproduces under the same engine and card data.
  4. Change `CARD_FILE` in `deploy/lab.sh`, and the `eb309108` defaults in `soak.rs`, `determinism.rs` and `docs/development.md`.
  5. Deploy. Leave the old file in place for replays of earlier games.
  - **Fresh installs:** `data.phase-rs.dev` doesn't have this file. Proposal: a release asset on `bryanroscoe/yama` (tag `carddata-2905717c`, the `.json.zst` and the inputs bundle).
  - `first-time.sh` would set `CARD_DATA`/`SHA` to the values above. When the server copy fails the check, it would download, decompress, check and copy the file, with `gh release download carddata-2905717c -R bryanroscoe/yama -p "$CARD_DATA.zst"`, then `zstd -d`, `shasum -a 256 -c` and `scp`.
  - Fallback: rebuild from the inputs bundle with the generator above. The output is deterministic.
- **Mapping Yama decks [read]:**
  - `CardDatabase::get_face_by_oracle_id(&str)` (card_db.rs:264) uses `CardFace::scryfall_oracle_id` (MTGJSON's `identifiers.scryfallOracleId`, the same value as Scryfall's `oracle_id`).
  - Map each Yama `{oracle_id, name, qty, board}` entry by oracle_id first, falling back to `get_face_by_name`, then push `face.name` `qty` times into `PlayerDeckList`.
  - `board: commander` goes to `commander`, `main` goes to `main_deck`, and `side` is ignored for Commander.
  - `export_subset_json(&names)` (card_db.rs:221) can write a small card DB for tests.
- **Memory [inferred]:** the full DB is 101 MB of JSON. Expect several hundred MB resident once parsed, shared by all games through one `Arc`. Not measured.

## 3. Replays

`crates/engine/src/types/replay.rs` [read]:

- `REPLAY_FORMAT_VERSION = 3`. This is the schema version, not the engine version.
- `ReplayHeader`:
  - `format_config`
  - `match_config`
  - `player_count: u8`
  - `first_player: Option<u8>`. Only `Some(0)` and `Some(1)` are honored; anything else runs the seeded d20 contest.
  - `seed: u64`
  - `deck_data: Option<DeckList>`. This is **names**, so replays also depend on the card-data version.
- `RecordedAction`: `{seq: u32, actor: PlayerId, action: GameAction, kind}`. `kind` is `Submitted` (default) or `VerifiedAiPriorityPass { semantic_owner }`.
- `ReplayLog`: `{format_version, header, actions, resolve_all_boundaries}`. Push with `push_action`, `push_verified_ai_priority_pass` and `push_resolve_all_boundary`.
  - Record only after `apply` returned `Ok`.
  - engine-wasm's recorder (`crates/engine-wasm/src/lib.rs:2357-2371`) is the reference.
  - Debug actions invalidate a recording.

Playback (`crates/engine/src/game/replay.rs`) [read]:

- `ReplayPlayer::load(log, Some(&db))` rebuilds the initial state from the header.
- `seek(n)` re-applies actions from the nearest cached checkpoint (one every 20 actions).
  - It uses `apply` for `Submitted` and `apply_verified_ai_priority_pass` for the AI marker.
- A failed re-apply returns `ReplayError::Desync { index }`. That is the signal for engine drift.

**Engine-version caveat:** the log carries no engine or card-data identity, and phase's client replay export adds none either. Yama must store its own, e.g. `games.engine_version = "phase-v0.113.0+0571ee32/cards-eb309108"`.

- A replay from another engine version may desync or silently diverge.
- To view old replays, either keep the old server binary and card data, or store snapshots (below) so a viewer can show states without re-simulating.
- `games.seed` is SQLite `INTEGER` (i64). Store the u64 seed bit-cast to i64, or as TEXT.

**Snapshots [read]:**

- `PersistedGameState::capture(state)` is serde-serializable (types/game_state.rs:14423).
- Restore goes through `prepare_for_restore(DeferUntilRehydrated)` then `finalize_after_rehydration(|s| { … })`. Several `#[serde(skip)]` runtime fields must be reinstalled inside that closure: `all_card_names`, card-DB rehydration, `install_card_db`, and `deck_pools`. See server-core `GameSession::from_persisted` (session.rs:1478).
- **server-core re-seeds the RNG on restore** (session.rs:1513-1519), so a restored server game can no longer be reproduced from seed plus log.
- Yama should either skip the reseed (the decode path already restores the RNG word position: `rehydrate_rng`) or, simpler, restore live games by replaying the log, using snapshots only as a cache.

## 4. Build feasibility

| Item | Finding |
|---|---|
| Toolchain pin | `rust-toolchain.toml`: `nightly-2026-04-19` with `rustc-codegen-cranelift-preview` and wasm32. Only the workspace manifest needs nightly. `grep '#!\[feature'` over `crates/` finds nothing **[ran]**. |
| Stable blocker | `Cargo.toml:1` `cargo-features = ["codegen-backend"]`, plus `codegen-backend = "llvm"` at lines 80 and 106 (profiles `wasm-dev` and `tool`). Stable cargo errors with "the cargo feature `codegen-backend` requires a nightly version of Cargo" for a dependent crate **[ran]**. After deleting those 3 lines, `cargo metadata` for a crate depending on `phase-engine` + `phase-ai` succeeds **[ran]**. Compiling to completion on stable was **not** confirmed. |
| Dependency path | Git dependency on a Yama fork at a pinned rev: `engine = { git = "…/phase-fork", rev = "…", package = "phase-engine" }` and `phase-ai = { git = …, rev = … }`. Use phase's `Cargo.lock` versions for the shared dependencies (I copied it into the demo). |
| Heavy dependencies | engine: serde, nom 8, im, petgraph, rand/rand_chacha 0.9, smallvec, strum, toml, sha2. phase-ai adds mimalloc (a C build, native only) and tracing-subscriber. No OpenSSL, no protobuf. One `build.rs` (engine: TOML to JSON for an embedded 5.9 MB token catalog). |
| Crate size | `crates/engine` alone is huge: `game/engine.rs` is 27k lines, `types/game_state.rs` 48k, and the crate has about 3,000 files. It compiles as essentially one rustc job, so `CARGO_BUILD_JOBS` barely helps. rustc RSS was about 1.8 GB **[ran]**. |
| Build size and time | Clean `cargo build` of the demo (dev, `debug = 0`, deps at `opt-level = 2`, 4 jobs): **stopped at about 28 min, target 3.4 GB, engine still compiling** **[ran]**. Breakdown: `incremental/` 2.7 GB, `deps/` 653 MB, `build/` 23 MB. |
| Expected as a git dependency | Cargo does not do incremental builds for git (non-local) dependencies, so most of that 2.7 GB disappears. My estimate is about 1 to 1.5 GB of extra target for Yama **[inferred]**. Also set `CARGO_INCREMENTAL=0` or `[profile.dev] incremental = false` while disk is tight. |
| Runtime profile | The engine and AI need optimization to be usable. Yama's root `[profile.dev.package."*"] opt-level = 1` already covers git dependencies. Release builds need `panic = "unwind"` so a panicking game doesn't kill the server. Phase uses `server-release` for this: thin LTO, `opt-level = 2`. |

## 5. Demo status

`/tmp/phase-spike-demo` (kept; source only, about 15 KB) depends on `crates/engine` and `crates/phase-ai` by path. Its `src/main.rs`:

1. Statically asserts Send/Sync.
2. Loads the v0.113.0 card DB.
3. Maps both of Bryan's decks name → face → oracle_id → face and reports misses.
4. Builds a 4-seat Commander game (FF, Rohan, FF, Rohan) through `reconstruct_initial_state`.
5. Drives every seat with `choose_action_with_session` plus the correct `apply_interaction` / `apply_verified_ai_priority_pass` seam, recording a `ReplayLog`, for N turns.
6. Prints the essential log lines, life totals and commander damage.
7. For each seat, checks `filter_state_for_viewer` (opponents' hand names visible?) and `legal_actions_for_viewer`.
8. Serializes the replay log and a `PersistedGameState` snapshot, restores the snapshot, and replays the log with `ReplayPlayer`, comparing life totals and zone counts.

**What happened:**

- Dependency resolution worked after the manifest patch.
- phase-ai and the demo crate had started compiling (pipelined).
- The `engine` crate was still in codegen when I stopped the build at about 28 min, because free disk hit about 4 GB.
- No compile errors were seen, but the output was buffered, so the demo's type-correctness is **unknown**.

**To retry** (needs about 4 GB free). The clone and card data were deleted, so first: shallow-clone tag v0.113.0 to `/tmp/phase-spike`, delete the 3 `cargo-features`/`codegen-backend` lines from its root `Cargo.toml`, copy its `Cargo.lock` into the demo, and download the card data from section 2. Then:

```
CARGO_TARGET_DIR=/tmp/phase-spike-target CARGO_BUILD_JOBS=4 CARGO_INCREMENTAL=0 \
  cargo build --manifest-path /tmp/phase-spike-demo/Cargo.toml
/tmp/phase-spike-target/debug/phase-spike-demo /path/card-data.json 8 7 Easy
```

Run it on a thread with a large stack if it overflows: wrap `main`'s body in `std::thread::Builder::new().stack_size(32 << 20)`. Phase's own equivalent check is `cargo run --profile server-release -p phase-ai --bin ai-commander -- <dir with card-data.json + feeds/>`.

## 6. Commander specifics [read]

| Rule | Where |
|---|---|
| Command zone, casting from it, zone return | `GameState.command_zone`. `game/commander.rs:132` (CR 903.9a, return from graveyard or exile as an SBA choice). Tests: `integration_commander_sba_offers_zone_choice_on_death`, `..._accept_moves_to_command` (commander.rs:1463-1547). Integration test `issue_2377_mdfc_commander_zone_revert.rs`. |
| Commander tax | `commander_tax` (commander.rs:11), `record_commander_cast` (:21), per commander for partners. Tests `commander_tax_increments_correctly`, `integration_commander_cast_from_command_zone_with_tax` (:429, :1092). Shown in `legal_actions_with_costs` spell costs. |
| Commander damage | `GameState.commander_damage: Vec<{player, commander, damage}>`. SBA in `game/sba.rs:821`, threshold from `FormatConfig` (21). Tests `sba_commander_damage_21_eliminates_player`, `..._20_does_not_eliminate` (sba.rs:4878, :4901). |
| Color identity | `commander_color_identity` (commander.rs:175), `validate_commander_deck` (:305), `deck_validation::card_color_identity` (:3434). Tests `validate_commander_deck_wrong_colors` and others (commander.rs:983-1071). |
| 4-player priority | APNAP pass order `game/priority.rs:373`. Multiplayer elimination in `game/elimination.rs`. Many `*_4p.json.gz` fixtures in `crates/engine/tests/fixtures`. The all-AI runner `ai-commander` plays 4-player Commander end to end and is phase's soak harness (pod-lab). |

## 7. Licensing

- **[read]** Workspace `license = "MIT OR Apache-2.0"`. Covered crates: `engine`, `phase-ai`, `server-core`, `seat-reducer`, `phase-llm` and the rest (`license.workspace = true`). Repo files: `LICENSE-MIT`, `LICENSE-APACHE`, `NOTICE`.
- **Exception:** `crates/manabrew-compat` is **AGPL-3.0-or-later**. Don't depend on it. Neither engine nor phase-ai does.
- **Card data:** derived from MTGJSON (MIT, credited in `NOTICE`). The card text itself is Wizards IP, used under the Fan Content Policy (`DMCA.md`). No card images are bundled; they come from Scryfall at runtime, which matches ARCHITECTURE section 11.
- **Client assets** in `client/public/audio` (for example `Hitman.mp3`, `Failing Defense.mp3`, plus Suno-generated tracks per `scripts/suno-generate`) have no license file. Don't copy them into Yama without checking where they came from.
- `client/package.json` is `"private": true` with no license field. I assume the repo-level dual license covers it **[inferred]**.

## 8. Recommended design for Yama

### Fork and pin

- `yama-phase` fork at tag v0.113.0, with one commit: drop `cargo-features` and the two `codegen-backend` lines.
- Depend on it by git rev from `server/Cargo.toml` (a `server/src/play/` module, or a new `play` crate in the workspace later).
- Pin the card data by SHA in a config file. A `jobs` step downloads it, checks the hash, and stores it outside the repo.

### Trait

```rust
pub struct Seat(pub u8);
pub struct EngineVersion { pub engine: String, pub card_data_sha256: String }

pub struct NewGame {
    pub seed: u64,
    pub seats: Vec<SeatDeck>,          // index = seat; SeatDeck { commander: Vec<String>, main: Vec<String> } (engine names)
}

pub trait RulesEngine: Send + Sync + 'static {
    type State: Clone + Send;
    type Action: Serialize + DeserializeOwned + Clone + Send;
    type View: Serialize + Send;       // per-seat payload: filtered state + legal actions + costs + interaction
    type Event: Serialize + Send;

    fn version(&self) -> EngineVersion;
    fn resolve_deck(&self, cards: &[DeckCard]) -> Result<SeatDeck, DeckProblems>;   // oracle_id -> engine name, unsupported list
    fn validate_decks(&self, game: &NewGame) -> Result<(), Vec<String>>;            // validate_name_deck_for_format_full
    fn new_game(&self, game: &NewGame) -> Self::State;                               // = reconstruct_initial_state(header)
    fn acting_seats(&self, s: &Self::State) -> Vec<Seat>;
    fn is_over(&self, s: &Self::State) -> Option<GameResult>;
    fn apply(&self, s: &mut Self::State, seat: Seat, a: Self::Action)
        -> Result<Applied<Self::Event>, Rejection>;                                  // apply_with_rejection; returns events + log + RecordKind
    fn view(&self, s: &Self::State, viewer: Option<Seat>, last: &Applied<Self::Event>) -> Self::View;
    fn ai_step(&self, s: &mut Self::State, ai: &AiSeats) -> Option<(Seat, Self::Action, RecordKind, Applied<Self::Event>)>; // run_ai_action
    fn replay(&self, header: &ReplayHeader, log: &[Recorded<Self::Action>], upto: u32) -> Result<Self::State, Desync>;
    fn snapshot(&self, s: &Self::State) -> Vec<u8>;                                  // optional cache
    fn restore(&self, bytes: &[u8]) -> Result<Self::State, String>;
}
```

`RecordKind` mirrors phase's `Submitted` / `VerifiedAiPriorityPass { semantic_owner }` plus the Resolve All boundary, so playback stays exact. The `PhaseEngine` impl holds one `Arc<CardDatabase>`.

### Runtime

- One `GameActor` tokio task per live game, owning the `State`, an `mpsc::Receiver<GameCmd>` (Submit, Connect, Disconnect, Concede) and a revision counter.
- Engine and AI calls run on a dedicated rayon or std thread pool with 32 MiB stacks, awaited through a oneshot. They're CPU-bound and recursive.
- Clients send `{expected_revision, action}`. A stale revision is rejected.
- After each accepted action the actor:
  1. Appends to `game_events`, in one transaction.
  2. Bumps the revision.
  3. Sends `view(state, seat)` to each connected seat's socket, and `view(state, None)` to spectators.
- AI seats: after every accepted action, loop `ai_step` while an AI seat must act.
  - Persist and broadcast each step, with a small delay for animation.
  - Cap steps per batch. Treat `ChooseActionNone` or `ApplyFailed` as a "driver fault" that pauses the game; server-core has `AiDriverFault` for the same thing.
- Timeouts and auto-pass: phase exposes `auto_pass_recommended`. A turn timer lives in the actor, not the engine.

### Persistence (existing tables)

- `games.engine_version` stores the version string from section 3. `games.seed` stores the u64 bit-cast to i64.
- `game_events` row 0 is `kind = 'engine_header'` with the `ReplayHeader` JSON (deck names already resolved).
  - Each later row has `seq`, `actor_seat`, `kind = 'engine_action'` and payload `{action, record_kind}`.
  - Resolve All boundaries get `kind = 'engine_resolve_all'`.
- Restart recovery: replay the log (`ReplayPlayer`-style). Optionally add `game_snapshots(game_id, seq, state)` every N actions or each turn, holding `PersistedGameState` JSON (zstd), to speed up recovery and old-version viewing. Never reseed on restore.
- A `ReplayLog` is just this data reassembled, so Yama can export phase-compatible replay files.

### Per-seat views over WebSocket

Copy the field set of phase's `ServerMessage::StateUpdate` (server-core/src/protocol.rs:804), built as in `phase-server/src/main.rs:698`. That keeps phase's client usable (next section). Keep `GameAction` JSON exactly as phase serializes it.

### Browser board

- Phase's client (`client/src`, about 1,400 TS files, React 19, Tailwind 4, framer-motion, zustand 5) talks to engines through the `EngineAdapter` interface (`client/src/adapter/types.ts:5234`).
  - Its `ws-adapter.ts` speaks the phase-server protocol.
  - Board components read from the zustand `useGameStore` (`stores/gameStore.ts`).
- **Hard dependency:** card rendering (`CardImage`, `CardPreview`, `CommanderCardZone`, `CommandDock`) uses `hooks/useEngineCardData.ts`, which calls the **WASM** adapter for card faces. That means the 101 MB card data plus the engine WASM in the browser, built with nightly and wasm-bindgen (`scripts/build-wasm.sh`; not installed here).
- Recommendation: fork into `packages/board` and add a `YamaAdapter implements EngineAdapter` over Yama's socket, sending phase-shaped `StateUpdate` payloads.
  - Replace `useEngineCardData` with a lookup against Yama's own cards API (Scryfall oracle data), so phones never download the WASM or the card data.
  - Keep the WASM only for an optional offline or solo mode later.
  - The client uses pnpm (not installed). npm may work against `package.json` but is untested.

### Phase's board, as built (2026-10-29)

The board is phase's client almost unchanged, over its own `ws-adapter.ts` (not a `YamaAdapter`): Yama's server answers phase's protocol (`play/src/board.rs`, `server/src/play/board.rs`; ARCHITECTURE.md, "phase's own board"). The client keeps its WASM card data path, so a board downloads the engine WASM and the engine's card data (served from `/api/play/board-data/card-data.json`, the file the server loads) once, and caches them; the card-image map comes from Yama's own cards table (`/api/play/board-data/scryfall-data.json`).

To run it locally:

1. Build the board from the commit in `deploy/phase-rev`: `deploy/build-board.sh ../yama-phase board-dist`. The supplied checkout must contain that commit; it may have advanced or contain local edits. Packaging creates a disposable clone at the exact pin and builds its bindings, dependencies and staged media there. It needs Python 3, the `wasm32-unknown-unknown` target and `wasm-bindgen-cli` at the pinned `Cargo.lock` version. The default compiler output is disposable; an explicit `CARGO_TARGET_DIR` can retain a cache outside the supplied checkout. The build includes the audio and battlefield backgrounds Bryan approved on 30 October, excludes card-art preview videos and the bundled icon font, and leaves tracked, untracked and ignored source files alone.
2. Start the server with `YAMA_BOARD_DIST=$PWD/board-dist`. `/api/play/status` then says `board: true`, and a live game's board shows "Phase board".
3. `npm run dev` proxies `/board` to the server like `/api`, so the board shares the signed-in origin with its socket.

The output must be outside the Phase checkout and must not contain either source
checkout. Within Yama, only the generated `board-dist` and `web/board-dist`
destinations are allowed. Vite builds into fresh staging space; it never empties
the requested destination. A nonempty destination must have an unchanged
`.yama-board-files.json` inventory from this publisher. Unrecognized files, edits,
directories or symlinks stop publication and are preserved, including changes
made during the build. For an older bundle without that inventory, choose a new
empty destination and update `YAMA_BOARD_DIST`; the script does not adopt or
delete the older files. A failed build preserves the previous published bundle.

### Implementation order

| # | Step | Effort |
|---|---|---|
| 1 | Fork phase, apply the manifest patch, pin the rev. Card-data download job with SHA check. Rerun this demo with `CARGO_INCREMENTAL=0` once there's about 4 GB free. | 0.5 day plus about 30 min first build |
| 2 | `RulesEngine` trait plus `PhaseEngine` impl. Deck mapping from oracle_id with an unsupported-card report on the deck page (coverage file or engine parse warnings). | 1 to 2 days |
| 3 | Headless all-AI soak test in `server/` (Bryan's decks, many seeds), checking replay equality at the end of each game. Catches stack overflows, AI stalls and desyncs early. | 1 day |
| 4 | `GameActor` task, persistence to `game_events`, restart recovery by replay. | 2 to 3 days |
| 5 | WebSocket protocol (phase `StateUpdate` shape), per-seat filtering, spectators, reconnect, revisions. | 2 to 3 days |
| 6 | Lobby and seats (humans and AI seats with difficulty), deck validation gate. | 1 to 2 days |
| 7 | Board: fork the phase client into `packages/board`, `YamaAdapter`, card data from the Yama API instead of WASM. | 4 to 7 days (largest unknown) |
| 8 | Replay viewer (server-side `seek`, streaming views), snapshots for old engine versions. | 2 days |
| 9 | Upgrade procedure: bump the fork, new card-data SHA, soak test, tag `engine_version`. | ongoing |

## Bryan's decks

- **[ran]** The 2026-10-17 `coverage-data.json` (35,923 cards; Commander 30,494 of 32,950, 92.5%) contains every name in `Fantastic_Four_Upgraded_100.txt` and `Riders_of_Rohan_Upgraded_100.txt` (100 cards each; the first line is the commander).
- Unsupported:
  - **Negative Zone Portal** (gap `Effect:unparsed_condition`)
  - **Combat Celebrant** (gap `Swallow:Duration_ThisTurn`)
- That coverage file came from phase's preview channel a day before v0.113.0. Resolving these names against the v0.113.0 `card-data.json` was part of the demo and is not verified.
- Accented names such as "Éowyn, Shieldmaiden" resolve through `CardDatabase::lookup_key` **[read]**; not run.
