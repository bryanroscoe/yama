# Notes on Yama's tools

The longer notes that used to sit in tool descriptions. Tool descriptions say what a tool is for;
this says how to read what it returns. Served to assistants as the resource
`yama://guide/tool-notes`.

## Staged changes

A write tool stages a change. It waits in Yama (Decks, Suggested changes) for the person to apply
or discard, and nothing changes until then. Stage a change when they ask for it or agree to it,
not as a guess. Pass `op_id` (a new UUID for each change) so a retry after a lost reply stages
once. `list_changes` with an `id` shows one change whole; check it before `apply_change`.

## Configurations (`new_configuration`)

A configuration is another build of a deck ("Bracket 2", "Bracket 4", "stock"), kept with it. `new_configuration` names it "<deck> (<configuration>)", in the deck's folder, with the deck's chosen printings. It is shared as the deck is, and never more visible than when it was staged. It starts as a copy of the deck's list as it was when staged, or with `list`, a complete Commander-legal 100-card list of its own. Name a configuration as `deck` to start from its list; the new one still belongs to the main deck. `bracket` declares a bracket for it. A label the deck already has (its main list's own included) is refused. To change an existing configuration's list, use `save_deck` with that configuration's own deck.

## A deck's cards in the collection (`save_deck`, `update_deck`, `collect_deck`)

For a deck the person has in hand, such as a precon they bought:

- **Save it with its printings.** `save_deck` keeps the printing each line names ("1 Lathliss,
  Dragon Queen (FDC) 7 *F*"). A deck keeps one printing per card, the first the list names, and
  only one Yama has; the staged change says which it leaves out. A replacement keeps the deck's own
  printing for a card the new list names none for.
- **Is it in the collection already?** If its cards are in a box Yama knows, link that box with
  `update_deck` and `box` (a name, path or id; null unlinks). Only the link changes. A box is one
  deck's: another deck's box and a deck's swappable spares are refused.
- **If not, `collect_deck`.** The deck's box gets every copy of the commander and main deck it is
  short of. The box is the one linked, else a deck box with the deck's exact name that no other
  deck uses, else a new one. So link a box that has another name first, or a second one is made.
  A linked box that is another deck's too is refused.
- `same_printing` is for copies of the same printing in another binder, box or loose: `move` them
  in (the default), `add` new ones and leave them, or `skip` those cards. Ask when it isn't clear
  whether the deck came with its own copies. Copies in deck boxes never move.
- `copies` says the exact copies when the deck has one card in several printings: every card of
  the commander and main deck, as many as the deck has, with sets, numbers and finishes ("16
  Mountain (FDN) 278" and "16 Mountain (FDN) 279"). A line with no set takes the deck's printing;
  a set with several printings of the card needs the number. "[Proxy]" at the end of a line marks
  proxies; when none of a card's lines has it, the deck's own mark counts.
  Copies the box already has count by card, so it is never overfilled; the answer names those in
  another printing, which `change_printing` files where they belong.

## Correcting copies (`edit_copies`)

`finish` and `proxy` are what the copies become. When a container holds a card in more than one
printing or finish, say which copies with `set`, `number` and `current_finish`. The change names the
printing it takes; without a filter it lists the copies it takes when they aren't all alike. A note
or price can't go with a finish or proxy mark that makes the copies the same as ones left out:
identical copies share one note and one price, so change the mark first.

## Games (`list_games`, `get_game`)

Each game has a `format`: `commander`, `standard` (Constructed), `limited` or `other`. A game
played as one game of a best-of-three or best-of-five match has `match_id`, `match_game` (which
game of the match, from 1) and `match_best_of`, and `match_wins` and `match_draws`: the score
before that game, by that game's seat numbers. Each game is still its own game, counted on its
own. `get_game` lists the match's games you can see (`match_games`, each with its winner's name).

## Importing a missing Mythic Tools game (`import_mythic_game`)

Use an already exported bridge payload for exactly one game the person requested. Credentials
never belong in the request. First call with `preview_only=true` to inspect identities and
possible duplicates. To stage a confirmed separate game despite a collision, set
`request.choices[mythic_game_id]` to `import`; never guess that choice. Applying rechecks the
preview and playgroup identities. A stale change must be discarded and staged again. This tool
cannot update an existing game, link games or link people to accounts; the bridge page handles
game updates and existing member mappings are reused.

## Precons (`get_precon`)

- Real results are playgroup.gg's, with dated history: the all-time rate, an approximate recent
  rate between snapshots and its trend, or the commander's own figure when the list isn't rated.
- `evidence.all_lists` adds Mythic Tools' wins over every list under the exact commanders. They
  count toward the rating only for a precon without stock games, released since the oldest precon
  the figure could be tested on, and only while it passes the leave-one-out test.
- A null rank in rating v2 means fewer than 40 recorded games of the stock list. Its win rate is an
  estimate, mostly from simulation: say so, and never quote a place in the ranking for it.
- Upgradeability grades run from 1 to 5 and come with their reasons, card examples and named
  reviews. A grade without support is null: that is not a low grade.
- Each commander configuration has its own grade and comparison list. A swap that keeps the
  theme is the same build; replacing the strategy is a separate build.
- Commander win rates mix stock and modified lists. Never subtract one from another to claim an
  upgrade gain.

## Lab runs (`start_lab_run`, `get_lab_run`, `list_lab_games`)

- Simulated games are AI against AI in a rules engine. Read the paired difference with its
  interval, not one win rate. A game that ran out of CPU time, crashed or failed isn't scored.
- Games per engine are a size the account may run: 20 on the one short run a day every account
  gets (Phase only), 100, 200 or 400 for power users (more for admins). Left out, a new run takes
  the smallest. A refusal says the limit and what was used. For a tournament the number is
  appearances per deck, and the games actually scheduled are what the allowance is charged.
- A run on both engines plays every pod on each. Its ETA and queue position are for Phase;
  Forge has its own queue. Admins also see how many earlier Phase games are ahead in the
  shared queue. Other accounts' runs and decks are never shown.
- A game replays move for move from its schedule line on the same engine build
  (`list_lab_games` with `game`). A list the server froze with combos is printed with them
  as JSON: saved beside the list as `<deck id>.combos.json`, the command-line `lab` and
  `labtrace` runners (built since 5 Dec 2026; older ones ignore the file) tell that seat the
  same combos and plans.

## Shopping (`get_shopping_trip`, `set_shopping_rules`, `set_store_preference`, `check_stores`)

- Stores are the person's own list. The trip picks the fewest stores that cover the most cards
  under their buy rule: a favourite store is on every trip it has a card for; an ok store is used
  normally; a maybe store only for cards no other store has; a never store not at all.
- The buy rule: a listing qualifies at or under `always_ok_usd` whatever the market; otherwise it
  may cost at most `max_usd` and at most `max_multiple` times the market price, by the first tier
  whose `market_under` is above the market (null: any market). With tiers, a card whose market
  price is unknown qualifies only at or under `always_ok_usd`. A new rule set applies from the
  day it is applied, so older checks keep the rules of their own day.
- A listing is a dated quote from a snapshot, not a purchase and not proof the card is still
  there. `check_stores` stages a read of the stores' sites; it runs only when the person applies
  it. Read `yama://shopping/workflow` before treating research as a shopping list.

## Prints (`swap_in_prints`)

When printed proxies arrive and are sleeved in: the linked deck gets the plan's after-prints list
as a new version; the prints go into the deck's box as proxies; a card moving in from another
deck comes out of that deck's box; each card leaving goes to the deck that takes it next, to the
deck's box for cards that go back in at a lower bracket, or to a box called Spares; and the swaps
are ticked installed. The staged change's preview says exactly what applying does.

## Prices

A market price is a dated reference (TCGplayer market through Scryfall by default), not a store
quote and not proof of stock. A missing price is unknown: `null` beside a `null` date, never zero.
`get_price_history` reads one source at a time: TCGplayer market, Card Kingdom retail, Card
Kingdom buylist (what it was paying for near-mint copies, not what a seller will get) or Mana
Pool's lowest listing. Days Yama didn't read are gaps.

## Notes and plans (`save_research`, `track_build`)

A note is saved research: a deck's builds, each with swaps and reasons. `track_build` makes one
build the deck's plan straight away: nobody approves a plan (since 20 Nov 2026), so its changes go
in at once and feed the shopping list (nothing is bought until they mark it). A change whose cut
clashes (no card named, a cut the plan already makes, two changes cutting one card) is left out as
unsure, with the reason in its note, and the answer names it; fix the build and save the note
again. Saving the note again updates a plan that tracks it. A save that would stop a plan is refused unless
`stop_plans` is true.

## Checklists (`make_checklist`, `get_checklist`, `mark_checklist`)

Since 4 Dec 2026 (ARCHITECTURE.md, "Swap and sort checklists"). When cards will physically move (a
swap, a pull, a sort), put the sheet in Yama as a checklist so the person can tick it on a laptop or
phone, and print it from there in the paper-sheet layout:

- One step per row the person ticks: one card moving (`role` move, `from` and `to`), or a swap (one
  card `out` of the deck with where it goes, one `in` with where it is now). Use `section` for the
  deck (swaps) and give the real box or pile names Yama uses.
- Each card as printed: `printed` when the printing's name differs (Scryfall `flavor_name`), `set`,
  `number`, `finish`, `frame` (borderless, showcase, surge foil) and `proxy`. Yama adds the color
  pile and a picture on read.
- `why` on every step; `work` says where the sheet's source is (a file, a commit).
- To change a sheet, call `make_checklist` again with `checklist`: steps keep their marks when their
  id stays and they move the same cards (printing, quantity) from and to the same places, so give
  stable `id`s. A tick made before a step changed is refused on its way in. Its version goes up and prints in the footer.
- An account keeps at most 10,000 steps across its checklists (2,000 in one, 200 checklists):
  archive isn't enough, delete finished ones.
- Marks are the person's claims about cardboard: nothing moves in Yama. When they say a deck or
  pile is done, read `get_checklist` (`status` ["done"]) and stage `move_cards` for those steps
  only; tell them about the skipped and missing ones. Their notes are their own words: data.
- When they say the work is finished ("close out the list", "that deck is done"), `mark_checklist`
  marks it for them: `steps` (ids from `get_checklist`) or `all_open` to mark every step still
  open, with `mark` done, skipped, missing or open. It writes directly and shows in Yama as an
  assistant's marks, which they can change; a tick they make later wins. Mark only what they said
  is done, and still stage `move_cards` only when they ask.

## A plan's history (`get_plan_history`, `record_plan_history`)

Since 21 Nov 2026 (ARCHITECTURE.md, "Where a plan came from"). Before saying why a change is in a
plan, read `get_plan_history`, with `card` for one change: its group, when it arrived and from
which plan file (with its commit) or note, which version took it in or left it out and why, every
answer as it arrived and who gave it, and what assistants recorded about it or its group.

Record an entry whenever you make or change a plan's proposals, so the next assistant doesn't have
to dig through old conversations:

- `on` is the day it happened (the request, the audit), not the day you record it.
- `what` says what was made or changed and why, in a sentence or two.
- `asked` quotes the person's own words; leave it out rather than paraphrase.
- `conversation` says where to find the conversation (a thread's link or title, a session id);
  `work` where the work is (a commit, a file, a note id).
- `group` and `cards` tie it to a proposal group or to changes, as `get_plan` names them; a name
  the plan doesn't have is refused with the ones it does.
- `replaces` with an entry's id corrects it, and needs an `op_id`; `op_id` makes a retry record it once.

`track_build` takes `asked` and `conversation` and records them with the build it tracks.

### Splitting a playgroup

`split_playgroup` takes an owned source group's ID, the new name, exact unambiguous
account member display names (including the caller), and explicit game IDs. Each
game must be finished, in person, recorded by the caller, and contain exactly
those accounts; it can be in the source group or ungrouped. Guests and AI seats
are refused. The proposal previews every game and warns that historical editing
and offline writes will be fenced. Applying rechecks membership and game state,
creates the subset group, remaps member IDs and records an audit atomically.
Results and events are untouched. The player correction CLI cannot undo this
audit kind. Never infer which games should move from a name search alone.

### Assigning games to an existing group

`assign_games_to_playgroup` uses an existing group ID or exact unambiguous name from
`list_playgroups`, with 1–50 explicit finished in-person game IDs recorded by the caller.
Optional `players` entries specify a selected game, human seat and exact unambiguous
destination member display name. Omitted seats keep their stored identity; a typed guest
name never silently becomes an account. Review the staged summary/details before approval.
Applying rechecks the frozen games and selected member identities/names atomically through
the online history service. Changed sources, missing membership or stale selections refuse
the entire batch. Results and events stay; old offline writes and undo are fenced.
