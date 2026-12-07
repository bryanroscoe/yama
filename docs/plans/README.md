# Future plans

Bryan, 11 Nov 2026: "Maybe we should have some sort of plans folder, a future plans folder,
something somewhere."

This folder holds plans for work that hasn't been built yet: what it would look like, how
we'd build it, what it costs and what still needs Bryan's decision. It's where an idea goes
once it's worth writing down properly but before anyone starts on it.

- **ARCHITECTURE.md is still the plan of record.** It records what has been decided and
  built. A plan here is a proposal until Bryan approves it; when he does, record the decision
  in ARCHITECTURE.md (dated, with his words) and link the plan from there.
- **One file per plan.** Start it with a status line: Proposed, Approved, In progress or
  Done, with the date and who asked for it. Name its open decisions in their own section,
  so Bryan can answer them without reading the whole thing.
- **Contracts stay where they are.** Some features already have a detailed contract in
  `docs/` (for example [game engines and saved points](../game-engines-and-checkpoints.md)).
  A plan here says how to build it and in what order; it links the contract rather than
  repeating it.
- **When it ships,** move what's still true into ARCHITECTURE.md and the relevant `docs/`
  page, mark the plan Done and leave it as history, or delete it if nothing in it is still
  useful.

## Plans

| Plan | Status | Asked for |
|---|---|---|
| [Forge in multiplayer, and switching engines](forge-in-multiplayer.md) | Proposed, 11 Nov 2026 | Bryan, 30 Oct and 11 Nov 2026 |
| [Scanner design pass: what just happened first, options out of the way](scanner-design-pass.md) | Built 16 Nov 2026; three decisions wait on Bryan | Bryan, 16 Nov 2026 |
| [Replaying earlier boards in online play](play-replay.md) | Proposed, 17 Nov 2026; the timeline part is built | Bryan, 17 Nov 2026 |
| [Scanner models of our own, sleeves, and a fallback on the server](scanner-models.md) | In progress, 21 Nov 2026: the faster models, opt-in printing settlement, speed test and server-prepared printing vectors shipped. Pixel model benchmark recorded. Next, live scan comparison | Bryan, 18 and 20 Nov 2026 |
| [Matching CardVision's scanner, and a native camera for the Android app](scanner-match-cardvision.md) | In progress, 22 Nov 2026: stages 1 to 5 built (the native camera; the card finder, outline and art read in native code, on by default on 64-bit APKs; card first and tie by price as options, border colour, feedback by price); next, Bryan's phone checks | Bryan, 21 and 22 Nov 2026 |
| [Scanning proxies: the art decides, and a photo when nothing matches](proxy-scanning.md) | In progress, 28 Nov 2026: stage 1 built (Proxy finish settles by art); a photo for unmatched proxies and hints in mixed piles wait on four decisions | Bryan, 28 Nov 2026 |
| [Scanning old cards: no collector number, and printings that look alike](old-card-scanning.md) | In progress, 28 Nov 2026: step 1 built (no line read for pre-1998 printings); border, twins and artwork ids next | Bryan, 28 Nov 2026 |
| [A rating for every card](card-rating.md) | Proposed, 23 Nov 2026; new cards added and backtested on four years of archived Scryfall files 6 Dec 2026 (a new card's rank, read for its age, leads); TopDeck.gg cEDH data and Playgroup.gg's Card Atlas measured the same day; new cards' EDHREC rank history kept from that day; `commander-decks`' one Playables box chose its bar from it the same day; five decisions wait on Bryan | Bryan, 23 Nov and 6 Dec 2026 |
