# Deck analysis: power level and vectors

Bryan, 8 Nov 2026, after looking at ScryCheck (scrycheck.com): "Scrycheck's doing a lot of what
we want ... we can copy their methodology best we can." Yama's version lives in
`server/src/analysis/` and shows on the deck page, the shared deck page and the MCP
`deck_analysis` tool. It replaced the older bracket-band estimate (`power_level.rs`,
`packages/core/src/powerLevel.ts`).

## Where it comes from

ScryCheck isn't open source. Its terms reserve its scoring logic and forbid scraping,
reverse-engineering and automated bulk submissions without its written consent. So Yama doesn't
copy its code or its per-card points, and doesn't run decks through it. What Yama takes is the
shape of the method its public docs page describes (scrycheck.com/docs, read 2026-11-08 and
2026-11-30): cards earn points in categories, categories add up to five vectors (Speed,
Consistency, Interaction, Mana base, Threats), Commander Spellbook's combos add to Threats, and a
weak mana base or a strategy without compact wins caps the score. Every rule, point and
threshold is Yama's own. Since 2026-11-30 the 1-10 scale is set against the readings ScryCheck
publishes for the stock precons (its public precon directory, read once by hand), because Bryan
asked for Yama to track it ("Tracking ScryCheck" below). The deck page has "Check it on ScryCheck": it
copies the list and opens Scrycheck in a new tab to paste it into. Nothing goes to ScryCheck
until the person pastes it and presses Analyze there.

## How it works

1. **Card points** (`classify.rs`). Each nonland card's Oracle text earns 0-10 points in
   categories, cheaper cards more:
   - Speed: fast mana, rocks, mana creatures, land ramp, Treasure, cost reducers, haste.
   - Consistency: tutors, draw engines, card draw, cantrips, wheels, selection, recursion.
   - Interaction: counterspells, spot removal, artifact and enchantment removal, wipes,
     graveyard hate, taxes and locks, protection.
   - Threats: finishers, engines and payoffs, big threats, Equipment and Auras, token makers,
     reanimation, group damage, and synergy with the commander (step 7).

   Text is read with the card's self-references as one token. Current Oracle text says "this
   artifact" rather than the name. Reminder text and ability words ("Landfall —") are dropped,
   and an Adventure's spell counts. A short curated list fixes cards whose text misreads their
   strength (Sol Ring, Rhystic Study, Thassa's Oracle...). The commander's points count half
   again, because it's always available.
2. **Vectors.** A card's best category in a vector counts in full, any others 30%. A vector
   adds its cards up, each next-best card at 0.965 of the one before. The total is then mapped
   piecewise onto 0-100, anchored on the reference lists: about 40 is a typical stock precon,
   75 a typical Bracket 4 build, 95 cEDH.
3. **Combos** come from the version's stored Commander Spellbook check, if any. Each line's
   weight is its size times its outcome:
   - size: definitely two-card 1, arguably two-card 0.8, three pieces 0.55, more 0.35;
   - outcome: ends the game 1, infinite resources 0.6, a lock 0.45, other loops 0.3.

   Lines that share a card form a family, scored as its best line plus a quarter of each
   other line, capped at 1.5 times the best. The best four families add up to the combo score,
   which adds 14 points per unit (up to 3) to Threats and 0.5 per unit (up to 2.5) to the power
   level.
4. **Mana base** (`lands.rs`). Each land gets a quality from 0 to 1 for the deck's color count:
   - original duals 1, shocks and battlebond lands 0.95, fetches 0.96;
   - check, fast and pain lands about 0.86-0.9;
   - a basic is 0.92 in one color, 0.72 in two, 0.62 in three or more;
   - an unconditional tapland is 0.2-0.5.

   The vector is the average quality scaled from 0.40 (0) to 0.82 (100). It's lowered when
   lands plus half the ramp come to under 36.
5. **Power level.** The weighted vector score is Speed 0.30, Consistency 0.27, Interaction
   0.23, Threats 0.20. It maps piecewise onto 1-10: 25 → 2.6, 39 → 4.2, 46 → 4.8, 56 → 5.9,
   64 → 6.6, 72 → 7.6, 86 → 9.0. Combos are added after that. A mana base under 60 takes up to
   0.6 off. Caps:
   - mana base under 25: 6.5; under 45: 8;
   - average nonland mana value over 4: 6;
   - 8.5 without a compact combo, three good tutors and three fast mana;
   - 9.4 without two compact families, five tutors, five fast mana and four counterspells.

   Before the caps, card quality moves it (since 2026-12-01, "Card quality and synergy
   pieces" below): how widely Commander decks play the main deck's nonland cards (the
   commander left out), read from Scryfall's
   EDHREC rank (each card 1 at rank 1 down to 0 at rank 20,000, on a log scale, averaged) with
   the commander's colors, maps to its own reading, 0.45 + 14.8 × average + 0.33 per color. The
   power level moves half the way toward it, at most a point either way. Between 7.0 and 8.5
   the level follows the straight line from where 7.0 would land to 8.5 unmoved, kept between
   the vectors' level and the full move, so a stronger deck never shows a lower level, the move
   never goes away from the reading or past it, and nothing above 8.5 moves. With fewer than half the nonland cards
   ranked it does nothing; cards missing from the card data, and pasted names that matched no
   card, count as unranked. `quality.moved` is the difference it makes to the level shown,
   after the caps.
6. **Margin and confidence.** The margin starts at ±0.7 (±0.3 before 2026-11-11). That
   figure is measured, not chosen: on the reference lists built for a named bracket, power
   ± 0.7 reaches that bracket for 91% and ± 0.5 for 76%, and lists built for the same bracket
   spread about 0.7 around their median ("Measuring the method"). It widens by 0.1 per card
   missing from the card data (up to 0.5), by 0.2 with no Spellbook check, and by the share of
   nonland cards that earned no points beyond 35%. Confidence says how complete those inputs
   were, not how right the score is: high only at the base ("every card read", with a combo
   check that knew them all), medium up to 1.0, low beyond.
7. **Themes** (`themes.rs`). A theme counts the cards whose text joins in: 15 or more is core,
   10 major, 6 minor. Themes include tokens, counters, graveyard, artifacts, enchantments,
   spells, lands, equipment, sacrifice, life gain, flicker, energy, draw, go-wide and, since
   2026-11-13, planeswalkers, legends matter, and goad and politics. The two biggest creature
   types are added when 10 or more cards share one (whole type words: a Battle — Siege is no
   Bat). Since 2026-12-01 a nonland card the text rules give nothing earns 2 Threats points as
   a synergy piece when it shares a theme of 10 or more copies with the commander (its creature
   types, its Equipment, its +1/+1 counters), whether or not that theme is among the five shown.
8. **Bracket reading.** The score sits in a bracket's usual range: Bracket 2 up to 5, Bracket 3
   up to 7, Bracket 4 above. That reading never says 1 or 5, which depend on intent and the cEDH
   metagame. The owner's declared bracket stays theirs, and Spellbook's starting suggestion
   stays beside it.

`GET /api/decks/{id}/analysis` returns three things:
- the current list's full analysis;
- a summary (power, margin, vectors) for each saved version, the newest 60;
- the same summary for each configuration's current list.

It's computed on request, with card scores cached across the lists in one request. The deck
page draws power over time and the configurations side by side from it. `analysis::METHOD`
names the rule set; bump it when a number changes.

## Calibration (2026-11-08)

Calibrated with a Python prototype on Scryfall's oracle bulk file. The lists came from
commander-decks:
- 174 stock precons (MTGJSON);
- Bryan's proposed Bracket 2, 3 and 4 builds (`decks/compare`);
- his stock, now and after-prints lists (`data/sim/decks/bryan`);
- two Kraum and Tymna cEDH lists.

Commander Spellbook checked each list once, 4.5 s apart. The prototype's numbers became the
Rust tests' fixture (`server/src/analysis/cases.json`: 490 cards and six decks), so a change to
a rule shows up as a changed expectation.

| Lists | n | Median | 10th-90th percentile | Speed | Consistency | Interaction | Threats | Mana base |
|---|---|---|---|---|---|---|---|---|
| Stock precons | 174 | 3.3 | 2.5-4.5 | 40 | 40 | 40 | 55 | 34 |
| Bracket 2 builds | 11 | 5.1 | 4.0-5.6 | 47 | 60 | 51 | 52 | 62 |
| Bracket 3 builds | 12 | 5.5 | 4.5-6.1 | 53 | 66 | 59 | 53 | 61 |
| Bracket 4 builds | 11 | 7.5 | 6.5-8.2 | 75 | 75 | 75 | 62 | 65 |
| cEDH | 2 | 9.4 | | 94 | 95 | 94 | 43 | 85 |

Bryan's Lorehold Spirit (Quintorius) scores 6.2 ±0.3 with these vectors: Speed 51,
Consistency 62, Interaction 74, Mana base 62, Threats 76. ScryCheck showed 5.4 ±0.4 for the
same list, and the older Yama estimate showed 6.1. ScryCheck's docs give two reasons it runs
lower:
- it reports a systematic −0.29 bias against independent judgment;
- it calls its engine "recalibrated to a more conservative baseline".

Its scale also puts 5 at "focused casual" and 7 at the Bracket 4 line, as this one does. Its
vectors for that deck are higher than Yama's (Consistency 88, Mana base 89, Threats 89),
because its 0-100 is a ceiling only optimized decks approach, not anchored on precons.

## Limits

- It reads card text. Synergy beyond the commander bonus and themes, play order, the pilot
  and the table aren't modeled.
- The text rules miss some cards. They're counted in `unscored`, which widens the margin.
- The reference builds are Bryan's own bracket labels.
- Scryfall's community function tags (`otag:ramp`, `otag:removal`...) could supply roles the
  rules miss. That's a possible next step, not done yet.
- Not yet built: a win-turn estimate (ScryCheck anchors it on Playgroup.gg), "popular in
  similar decks" suggestions, and an upgrade path tied to the weakest vector.

## Bracket reading (2026-11-11)

Bryan, 11 Nov 2026, on whether one Game Changer makes a precon Bracket 3: "I don't think game
changers are a perfect representation... I challenge you on that." The numbers agree with
him. The 8 stock precons that hold a Game Changer and have 40 or more recorded games won
21.6% of them; the 77 without won 20.8%. And his own builds for Brackets 2 and 3 are the same
deck give or take three Game Changers, half a point of power apart.

So a list gets two readings, kept apart, and neither overrides the other (`Reading`, the
analysis's `bracket` field):

- **Plays like.** The bracket whose usual power range holds the score (2 up to 5, 3 up to 7,
  4 above), read with the margin: "Bracket 2", or "Bracket 2 to 3" when power ± margin
  reaches the next band. This is the headline on the deck page, the shared deck page and
  `/precons`. Game Changers count here only as the strong cards they are, through their
  points. Never 1 or 5: those depend on intent and the cEDH metagame.
- **Card rules.** The least bracket Wizards' rules allow the list (updated for the December 14,
  2026 Commander Brackets update): none of the Game Changers in Bracket 2, up to three
  non-fast-mana Game Changers in Bracket 3, up to six Game Changers (up to three from Permanent
  Fast Mana) in Bracket 4, and 7+ Game Changers, 4+ Permanent Fast Mana Game Changers or mass
  land denial in Bracket 5 (Unlimited); with a Commander Spellbook check, any definitely
  two-card combo or more than one extra-turn card requires at least Bracket 4, and at least the
  bracket Spellbook's verdicts suggest. It comes with what it found, in words. `/precons` shows it only
  when it asks for more than the list plays like ("Bracket 3 by the card rules: 1 Game Changer:
  Narset, Parter of Veils"); the deck page's Bracket panel already lists the same things.

ScryCheck and ScrollVault both let a rule marker set a floor under the power reading. Yama
doesn't, on the evidence above; it shows the rule beside the reading. `power_bracket` stays in
the API as the band the score falls in.

Stock precon lists get their own Commander Spellbook check (`precon_checks`,
`deck_checks/precons.rs`): the deck-check worker asks about one stock list at a time when no
person's deck is due, through the same pacer, once each (Spellbook's terms of 30 Dec 2026 rule out
bulk runs of its tools). Their Game Changers follow Yama's own card data after that. A stock list is
public catalog data, so nothing of anyone's is sent. These answers are apart from people's deck
checks in both directions.

## Measuring the method (2026-11-11)

Bryan, 11 Nov 2026: "we should measure before changing the score. Ideally we could do this
programmatically." `yama-server power-eval [--lists DIR] [--json]` (`analysis/eval.rs`) does
that. It reads the card data and the public precon catalog in the database, and a folder of
text lists if one is given. It calls no outside service and no model, and changes no deck,
check or catalog data. Like every server command it first brings the database up to the
current schema, so run it on a copy of production's data (`deploy/pull-db.sh`), never on a
database an older server still uses. Run it before and after any change to a
rule, point, weight, curve, cap or margin, and put both outputs in the PR.

It prints:

- **Stock precons.** How many land in Brackets 2, 3, 4 and 5 under each way of reading a bracket:
  the power band, Wizards' Game Changer rule (none in Bracket 2, up to three non-fast-mana in
  Bracket 3, up to six with up to three Permanent Fast Mana in Bracket 4, else Bracket 5), the
  higher of the two and the lower.
- **Stock precons against real games.** The rank correlation, with a 95% interval, between the
  stock list's real win rate and power, each vector, the Game Changer count and the
  commander's record over every list. A scoring change should raise power's figure, or at
  least not lower it. The win rates are noisy (about half of the spread between precons is
  sampling), so no score can reach 1.
- **Reference lists** (`--lists`). Files are named `<deck>-<step>-<kind>.txt`, as in
  commander-decks' `decks/compare`; a kind ending `bracket-N` is a list built for Bracket N.
  Reported: power by label, each rule against the labels, how often power ± margin reaches
  the label, and whether the same deck built for a higher bracket scores higher. Bryan's
  builds are labelled by Game Changer count, so the Game Changer rule's agreement with them
  is circular; lists whose author stated a bracket for other reasons are the ones that test it.

`--json` gives every scored list with its inputs, for a closer look (set `RUST_LOG=off`, or
the server's log lines share the output). A reference list that is also saved as a deck reads
that deck's stored Commander Spellbook answer, matched by its cards; nothing is asked of
Spellbook.

```sh
deploy/pull-db.sh    # a copy of production's data: real people's data, delete it afterwards
DATABASE_URL=sqlite://data/yama.db YAMA_OFFLINE=1 target/debug/yama-server power-eval \
  --lists ../commander-decks/decks/compare
```

First run, 11 Nov 2026, method 2026-11-08, 178 stock precons and Bryan's 78 lists (34 built for
a named bracket):

- Power against the stock list's real win rate: +0.06 (−0.18 to +0.29) over the 85 precons
  with 40 or more games, +0.30 (−0.01 to +0.55) over the 47 with 200 or more. The commander's
  record over every list gets +0.44 and +0.59 on the same decks. Of the vectors, Threats
  (+0.28) and Speed (+0.19) lean the right way; Consistency (−0.11) and Mana base (−0.18) lean
  the wrong way.
- A Game Changer in a stock precon does not show in its results: the 8 such precons with 40 or
  more games won 21.6% of 2,248 games, the 77 without won 20.8% of 23,550, and the count's rank
  correlation with win rate is +0.02.
- Bryan's builds (32 of the 78 lists read a stored combo check): the same deck built for the
  next bracket up always scores higher (2 to 3 by 0.5, 3 to 4 by 1.8), but decks differ more
  than brackets do (Bracket 3 builds run from 4.4 to 6.3), so the band alone names the bracket
  a list was built for 56% of the time.
- Power ± margin reaches that bracket for 71% of them at today's margins, 91% at ±0.7 and 94%
  at ±1.0.

After the bracket reading and the ±0.7 margin (method 2026-11-11), same data: every power
score and correlation is unchanged, the lists' own margins reach the bracket they were built
for 91% of the time, and the 178 precons read as 133 that play like Bracket 2 with nothing the
card rules object to, 27 that play like Bracket 2 to 3, and 18 that play like Bracket 2 but are
Bracket 3 by the card rules (a Game Changer). No stock list had a stored combo check yet.

## Commander's record (2026-11-13)

Beside the power level, a deck shows how its commander has done over every list recorded under
it: "41.4% of 12,480 recorded games won, any list", its place by win rate among the commanders
with 100 or more games, and the middle placed commander's rate. It is the same figure and rank
`/commanders` shows by default (`public_commanders::Record`, `record_for`), read from the
enabled public sources; partners are read as the pair. A deck with no commander, or a commander
nobody has recorded games under, shows nothing.

It is a separate reading and never part of the 1 to 10. It describes the commander across
everyone's lists, stock and tuned, in pods of any size, so 25% isn't the even share and it
can't tell this list from another under the same commander. It is there because it is the
best single signal Yama has measured: on 12 Nov 2026 Mythic Tools' figure for each precon's
commander tracked Playgroup.gg's stock-list win rates at +0.44 (85 precons with 40 or more
games; +0.41 with each precon left out of the fit), where the power number managed +0.07 and
the best any signal could score was about 0.66, the win rates being noisy themselves. Those
are two services' records, so the stock games weren't counted on both sides. The figure a
deck shows combines every enabled source, Playgroup.gg's commander games among them, and
that combined figure hasn't been measured the same way.

Shown on the deck's Stats tab (`GET /api/decks/{id}/analysis`, `commander`), the shared deck
page, a stock precon's page, and the MCP `get_deck_analysis` answer (`commander_record`).

## Precon comparison (2026-11-09)

The public `/precons` table and stock detail pages show computed power (1–10), its
margin and what the list plays like, from the same Rust analysis, and the card rules'
reading when it asks for a higher bracket ("Bracket reading" above). The public API's
`power` object includes the method date, level, margin, `bracket` (the band the score
falls in), `plays_like`, `rules`, `flags`, whether a combo check was read, and the
unknown-card count. This is card-text scoring, not game simulation or an official bracket
assignment. Each stock list reads its own stored Spellbook check once the worker has asked
(since 2026-11-11); until then the estimate uses no combo bonus and widens its margin. No
person's checks or saved versions are read. Completely missing card data stays unassessed.

A stock detail page also carries the panels a shared deck's page has, built from the stock
list alone: the power breakdown (five scores, themes, every card's points), the bracket panel
(the Spellbook suggestion, Game Changers, mass land denial, extra turns and combos, with no
"declared" cell because nobody declares a stock list's bracket), deck stats (lands, average
mana value, curve, pips and land access) and the Reserve List line (since 2026-11-13).

The page compares power with each published engine's model win rate and with stock-list
real games separately. Charts use the full catalog before filtering/pagination,
exclude incomplete card data, and require at least 20 appearances/games per source.
Each point opens its precon. Spearman rank correlation averages ties and is unavailable
with fewer than four pairs or no variation. Commander-only aggregates are excluded.
This is descriptive evidence: the stock cohort already helped set the power scale,
engine results have model limitations, and real games involve different opponents and
pilots. Neither chart nor score changes meta rankings. Changing vector weights needs
held-out validation; more simulation games alone do not establish real-world accuracy.

## Lords, team boosts and three more themes (2026-11-13)

Bryan, 12 Nov 2026: "I think we should have the themes." Three things were tried against the
measurements above, and one was kept.

**Kept: the text rules now read what a card does for the whole team.** A lord or anthem
("Sliver creatures you control get +2/+0", "Other Zombies you control get +1/+1", "Creatures
you control of the chosen type get +1/+1") and a keyword handed to the team ("Sliver creatures
you control have flying", "Slivers can't be blocked except by Slivers") earn Engines and
payoffs points by the size of the bonus (`classify::team_boost`). A team that taps for mana
is a mana creature, a kind of creature given haste is haste ("Goblins you control have
haste"), a team given hexproof, shroud, ward or indestructible is protection,
proliferate is a small engine, and cards that work planeswalkers' loyalty abilities harder
or put planeswalkers onto the battlefield are payoffs. One-turn pumps stay with the finisher
rules; one creature's bonus (an Aura, an Equipment) and things that aren't creatures (lands,
Treasures, Foods) aren't a team. A creature type whose plural has no "s" counts when the text
says "other", "all" or "you control" with it ("Other Merfolk get +1/+1"). A card that shuts
loyalty abilities off earns nothing for mentioning them, and proliferate alone doesn't make
a planeswalker theme. Before this, 38 of Sliver Swarm's 64 nonland cards earned
nothing and it scored the lowest of the 178 precons. Across the card data 1,005 of 36,877
cards changed, all by gaining these points. Themes gained planeswalkers, legends matter, and
goad and politics: Planeswalker Party, Legends' Legacy and Blame Game, three of the precons
with the best real records, are built on them and Yama named none of the three.

Before and after, on the 178 stock precons and the 78 reference lists. The lists were scored
without their combo checks here, so their coverage figures sit under the ones `power-eval`
printed with the checks (76% and 91% at ±0.5 and ±0.7, in step 6 of "How it works"):

| | Before | After |
|---|---|---|
| Power against stock win rate, 40+ games (85 precons) | +0.07 | +0.06 |
| The same with each precon held out | −0.03 | −0.03 |
| Power against stock win rate, 200+ games (47 precons) | +0.33 | +0.36 |
| The same with each precon held out | +0.26 | +0.30 |
| Power ± 0.5 reaches the bracket a list was built for | 74% | 82% |
| Power ± 0.7 reaches it | 85% | 88% |
| Same deck built one bracket up scores higher | 33 of 33 | 33 of 33 |
| Sliver Swarm | 1.8, lowest of 178 | 2.6, 18th lowest |
| Precon median, lowest, highest | 3.3, 1.8, 5.8 | 3.4, 1.9, 5.8 |

No deck scores lower; 27 of the 256 move by 0.2 or more, Sliver Swarm the most (+0.8). The change does not make power track
real precon results any better, and wasn't expected to: it is about cards that plainly do
something earning nothing.

The two ideas below were tried on the rules as they stood before this change, with the card
points the analysis shows (rounded to one decimal), which is why their starting figures are
+0.07 and +0.34 and 85%.

**Not kept: a credit for every card in the deck's theme.** Giving 1 to 3 Threats points to
each card of a core or major theme that earns nothing left the correlations where they were
or a little lower (+0.07 to +0.03 at 40+ games) and moved Sliver Swarm by 0.4 at most. How
many cards share a theme has no relation to how a precon does (rank correlation +0.01).

**Not kept: new weights.** Moving weight from Consistency and Interaction to Threats (0.12 to
0.20 or 0.30) raised the correlation with precon results a little (+0.07 to +0.12 or +0.17 at
40+ games, +0.34 to +0.41 or +0.42 at 200+), all inside the noise of 85 decks, and cost
bracket separation: the gap between the same deck built for Bracket 3 and Bracket 4 fell from
1.4 to 1.3 or 1.0 and ±0.7 coverage from 85% to 82% or 79%. What wins among precons isn't what
moves a deck up a bracket. Among the 47 precons with 200 or more games, land ramp (+0.41), a
higher average mana value (+0.38), finishers (+0.28) and big threats (+0.27) go with winning,
while the scale rewards cheap, efficient cards because that is what separates Bracket 4 from
Bracket 2. One number can't order both,
and this one's job is the bracket. How strong a precon is among precons is read from its real
games, its standing and its commander's record.

How this was measured without the engine: `server/src/analysis` needs only three small types
from the rest of the server, so its files compile on their own in seconds beside a stub of
those types. The before and after ran that way over an export of the public catalog tables
(cards, precons, precon checks). `power-eval` remains the command of record; run it on the
server after a scoring change deploys.

## Tracking ScryCheck (2026-11-30, method 2026-11-30)

Bryan, 30 Nov 2026, after ScryCheck read his Berserk list (Syr Gwyn, Mardu Knights and
Equipment) as 6.5 and Yama read the same list as 5.1: "I do think that Yama isn't properly
accounting for a lot of stuff like ScryCheck is." The gap wasn't one deck's. ScryCheck's public
precon directory (scrycheck.com/precons, 180 stock lists, read by hand on 2026-11-30; no list was
sent to it) puts the stock precons at a median of 4.8, and Yama put the 178 it shares at 3.4:
1.5 lower on average, with only 13% within half a point.

What changed:

- **Equipment and Auras are threats** (`classify::voltron`, a new category under Threats). An
  Equipment, or an Aura for one of your own creatures, earns points for its power bonus (up to
  +4 counted, "for each" counting as 3.5), the keywords it hands out (double strike and infect
  3, unblockable 2, flying 1.5, trample, menace and first strike 1, and less for the rest) and
  a combat trigger, against its mana value plus 0.6 of its equip cost; living weapon and
  attach-on-enter skip the equip cost. A keyword in quotes, after "loses" or in "creatures
  with flying" isn't given. Auras count 0.85 for going with their creature. Up to
  7 (Kaldra Compleat); Embercleave 5.5, Colossus Hammer 4.4, Bonesplitter 2.5. Haste and
  protection alone (Lightning Greaves, Darksteel Plate) stay Protection, and cards meant for an
  opponent's creature (goad, Pacifism, Bloodthirsty Blade) earn nothing here. Cards that make Equipment and Auras
  better (cheaper, attached for free, counted: Balan, Danitha Capashen, Puresteel Paladin) are
  payoffs. Before this, the Berserk list's Embercleave, Kaldra Compleat, Colossus Hammer and
  Blackblade Reforged earned nothing, and its Threats read 39.
- **More cards that plainly do something earn points:** rituals (Seething Song; their own
  Speed category, so a burst of mana is no land source and no fast mana for the caps), a creature
  type's cost reducer (Herald's Horn) and "Aura and Equipment spells", removal with several
  targets (Hex, Curse of the Swine), edicts that cost you a creature too (Fleshbag Marauder),
  team pumps worded "gain trample and get +X/+X" or "base power and toughness X/X", death
  triggers that drain a target player (Blood Artist), creatures that grow every turn (Managorger
  Hydra), Clues (Tireless Tracker, at 0.65 for the two it costs to crack), draws every player
  shares (Stormfist Crusader, at half), basics fetched to the hand (card selection, not ramp) and
  token counts past five ("thirteen"). A discount every player gets ("Spells cost {1} less")
  counts half (Helm of Awakening, and Urza's Incubator's chosen type). The median precon's
  unscored share fell from 21% to 17%. Over the 32,643 Commander-legal cards about 2,000 changed,
  and 67 lost points. A drain on every creature that dies is now the payoff only, no longer
  group damage as well (Impact Tremors, Corpse Knight); a repeated investigate is a draw engine
  rather than selection; and an exile given back at the next end step or at once (Flickerwisp,
  Turn to Mist, Eldrazi Displacer) counts at 0.3 of removal, as a tempo play. An Oblivion Ring
  that gives the card back only when it leaves is still removal.
- **Mana base:** an untapped basic is 0.72 in a two-color deck and 0.62 in three or more (was
  0.6 and 0.45), and the vector runs from 0.40 to 0.82 average quality (was 0.38 to 0.9). The
  Berserk list (Command Tower, three original duals, three shocks, three fast lands, three
  check lands, painlands and slow lands, 14 basics) read 58; it reads 82, ScryCheck 92.
  Instants and sorceries no longer count as mana sources beside the lands (Dark Ritual is one
  burst of mana), so a ritual can't tip a deck over the "too many sources" line.
- **Weights:** Threats 0.12 to 0.20, Consistency 0.30 to 0.27, Interaction 0.28 to 0.23. Tried
  against ScryCheck's precon readings and Bryan's ladders: more on Threats and Speed tracks
  ScryCheck better and separates brackets a little less, as the 13 Nov trial found. This is the
  middle step: the weighted score's rank correlation with ScryCheck on the precons goes from 0.37
  to 0.41, and the Bracket 3 to 4 gap from 1.71 to 1.60 times the spread within a bracket.
- **Curve:** the precons' weighted score quantiles (10th, median, 90th) map onto ScryCheck's
  (4.2, 4.8, 5.8), and the top stays where it was (Bracket 4 builds about 7, cEDH 9.4 under
  its strategy cap).

Measured with the analysis files compiled on their own beside Scryfall's oracle file (as on 13
Nov), with no combo checks read; production reads each stock list's stored check, which adds a
little on top:

| | Method 2026-11-13 | Method 2026-11-30 |
|---|---|---|
| 178 precons against ScryCheck: mean difference | −1.50 | −0.12 |
| mean absolute difference | 1.50 | 0.54 |
| within ±0.5 / ±1.0 | 13% / 29% | 58% / 86% |
| rank correlation with ScryCheck | +0.37 | +0.40 |
| precon median (ScryCheck 4.8) | 3.4 | 4.8 |
| precons whose power reads Bracket 2 / 3 (ScryCheck 102 / 76) | 173 / 5 | 120 / 58 |
| power against stock win rate, 40+ / 200+ games | +0.05 / +0.28 | +0.04 / +0.24 |
| Bryan's lists built for Bracket 2 / 3 / 4, median | 5.0 / 5.6 / 6.6 | 5.8 / 6.0 / 7.0 |
| power ± 0.7 reaches the bracket a list was built for | 82% | 77% |
| same deck built one bracket up scores higher | 39 of 39 | 38 of 39 |
| Berserk Bracket 2 list (ScryCheck 6.5) | 5.1 | 6.6 |
| Lorehold Spirit build of 8 Nov (ScryCheck 5.4) | 6.3 | 6.8 |
| cEDH (the `cases.json` list; card quality fades out above 8.5) | 9.4 | 9.4 |

No precon scores lower than before; they rise 0.3 to 2.5, by 1.4 at the median. Of Bryan's 83
lists one scores lower, by 0.1: a Bracket 4 build whose Threats read 36 loses a little to the
new weights. The median
vectors of the precons move from Mana base 34 to 52 and Threats 58 to 63; Speed, Consistency
and Interaction stay about where they were.

What it costs, and what is still off:

- Strong Bracket 2 builds now play like Bracket 3 by power, as ScryCheck reads them: Bryan's
  Bracket 2 lists sit at 5.8, and the power band names the bracket a list was built for less
  often (77% at ±0.7, from 82%). His Bracket 2 lists are his Bracket 3 lists without what
  Bracket 2 forbids, so they are close in power by design; the card rules' reading is unchanged
  and still says Bracket 2 for them.
- Power tracks precons' real results no better than before (+0.04 against ScryCheck's own +0.17
  over 82 precons with 40 or more games). Both are card-text readings.
- The precons ScryCheck reads highest are commander synergy decks (Goblin Storm under Zada 6.9,
  Yama 4.7; Everyone's Invited! under Morophon 6.6, Yama 4.4). ScryCheck says it keeps
  hand-made synergy profiles for over 100 commanders and tags cards with a language model; Yama
  reads each card's text on its own and counts the commander half again.
- Lorehold moved away from ScryCheck (6.3 to 6.8 against 5.4) while Berserk moved onto it.
  Yama reads the two lists alike (Speed 51 and 53, Interaction 74 and 71, Threats 82 each).
  ScryCheck put Lorehold 1.1 lower with Consistency higher (88 against 78) and Mana base and
  Threats a little lower (89 against 92); the reading of Lorehold that was kept doesn't show
  its Speed or Interaction, so what separated them there isn't known. One list each, and
  ScryCheck's engine may have changed since 8 Nov.
- ScryCheck's 0-100 vectors aren't on Yama's scale: Yama's stay anchored on the reference lists
  (about 40 a stock precon, 75 a Bracket 4 build), ScryCheck's approach 100 only for optimized
  decks. Compare the power level, not the bars.

The test `stock_precons_track_scrycheck` (`server/src/analysis/calibration.json`) holds twelve of
the precons, picked evenly across ScryCheck's range rather than by fit, with their lists, card
text and ScryCheck's reading of 30 Nov; it fails if the mean difference passes ±0.4, the mean
absolute difference passes 0.8, fewer than eight land within 0.75, any is off by more than
2.5, or the twelve stop spreading out and rising with ScryCheck's (a spread under 0.4, a
correlation under 0.3; today 0.56 and 0.41), so a flat scale can't pass. Method 2026-11-13 reads the same twelve 1.66 low on average. `cases.json` was refreshed from
the new rules, so a later change still shows up as a changed expectation. Run `power-eval` on
the server after this deploys, as for any scoring change.

## Card quality and synergy pieces (2026-12-01, method 2026-12-01)

Bryan, 1 Dec 2026, after ScryCheck read his Berserk list's Threats as 89 against Yama's 37 and
showed why (a screenshot of its Threats panel: "Combat Damage Synergy +25", "Commander Synergy
+11", 20 "synergy pieces" each worth a few points): "they are more complex than us", then "I want
you to go through and get us as close to Scry check as possible". The 30 Nov change had already
counted Equipment as threats. What was left was measured on the 178 stock precons against
ScryCheck's public precon readings (`scripts` and data in
`~/Developer/.agent-tasks/power-commander-synergy/`, with the 30 Nov task's lists and readings).

What explains where the two disagree, as correlations with ScryCheck's reading:

| | ScryCheck's reading | ScryCheck minus Yama |
|---|---|---|
| Yama's power (method 2026-11-30) | +0.41 | |
| average card quality (EDHREC rank, log scale) | +0.60 | |
| share of nonland cards among the 3,000 most played | +0.51 | |
| the precon's release year | +0.52 | |
| share of nonland cards Yama scores nothing | | +0.39 |
| Yama's Interaction score | | −0.35 |
| a commander-text synergy share (cards matching what the commander's text names) | +0.06 | +0.10 |

Card quality and the deck's color count (+0.21 a color) alone track ScryCheck's precon readings
better than Yama's whole method did, and once they are known Yama's power adds little on the
precons. ScryCheck lists card quality as one of the inputs to its power level, and keeps
commander synergy profiles by hand; a share of cards matching words in the commander's text
told nothing (every precon reads 75 to 95% "synergistic").

What changed:

- **Card quality** (`Quality` in the analysis, a "Card quality" note on the Stats tab when it
  moves the level a tenth or more). Its reading is fit on the precons against ScryCheck's,
  widened to ScryCheck's spread (a least-squares fit squeezes the scale: the precons' spread fell
  from 0.60 to 0.46 against ScryCheck's 0.66, and the test's flat-scale guard failed) and
  centred on its median. The level moves half the way: popularity isn't proof a card is strong
  (a staple is played in many decks because it fits many decks), and the vectors are what
  separate a deck's brackets. On real lists it moved at most 0.87; it's held to a point either
  way, and fades out from 7.0 to 8.5 so it never moves cEDH. EDHREC ranks come with Scryfall's
  card data and change as play changes, so a list's reading can drift a little between card
  imports without the list changing.
- **Synergy pieces** (a "Synergy with the commander" group under Threats): an unscored nonland
  card that shares a theme of 10 or more copies with the commander (any of its creature types,
  or a text theme its own text joins) earns 2 points. This is ScryCheck's
  idea in Yama's own form; it moves the precons little (mean absolute difference 0.42 to 0.41),
  but it gives the cards that do a deck's own work something on the page.
- What it costs: the bracket ladders keep their order (38 of 39 builds one bracket up still
  score higher), but the gaps narrow, and Bryan's Bracket 2 builds rise to a median 6.1, level
  with his Bracket 3 builds: they hold the same widely played staples, and card quality can't
  see what Bracket 2 forbids. The card rules' reading, which can, is unchanged.
- Tried and not adopted: moving weight from Interaction to Speed (rank agreement +0.03 at best,
  and the Bracket 3 to 4 separation falls from 1.60 to 1.38 times the spread within a bracket).

Measured with the analysis files compiled on their own beside Scryfall's oracle file of
2026-11-30 (its EDHREC ranks), no combo checks read:

| | Method 2026-11-30 | Method 2026-12-01 |
|---|---|---|
| 178 precons against ScryCheck: mean difference | −0.12 | −0.07 |
| mean absolute difference | 0.54 | 0.41 |
| within ±0.5 / ±1.0 | 58% / 86% | 72% / 94% |
| rank correlation with ScryCheck | +0.40 | +0.63 |
| spread of the precons (ScryCheck 0.66) | 0.60 | 0.57 |
| Bryan's lists built for Bracket 2 / 3 / 4, median | 5.8 / 6.0 / 6.9 | 6.1 / 6.1 / 6.9 |
| power ± 0.7 / ± 1.0 reaches the bracket a list was built for | 77% / 82% | 74% / 82% |
| same deck built one bracket up scores higher | 38 of 39 | 38 of 39 |
| median gap, Bracket 2 to 3 / 3 to 4 | +0.30 / +1.00 | +0.30 / +0.80 |
| Berserk Bracket 2 list (ScryCheck 6.5) | 6.6 | 6.5 |
| Lorehold Spirit as it stands (ScryCheck read the 8 Nov build 5.4) | 6.1 | 5.5 |
| cEDH (Kraum and Tymna) | 9.4 | 9.4 |

The decks ScryCheck still reads well above Yama are the commander synergy precons (Goblin Storm
under Zada 6.9, Yama 4.8; Everyone's Invited! under Morophon 6.6, Yama 5.2; Counter Blitz 6.5,
Yama 5.3), where ScryCheck's hand-made profile for the commander does the work. Yama would need
its own per-commander knowledge to follow it there.

`stock_precons_track_scrycheck` now reads each card's EDHREC rank from `calibration.json`
(Scryfall's, from the same oracle file); on the twelve its correlation goes from 0.41 to 0.67.
`cases.json` cards carry no rank, so card quality leaves those decks alone; their expected power
and vectors were refreshed for the synergy pieces (Ahoy Mateys 5.3 to 5.5).
