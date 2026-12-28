# A rating for every card: how good it is, not how many decks list it

Status: stages 1 and 2 approved and built, 8 Dec 2026 (Bryan: "Every card that we scan or have
should have the EDHrex in there probably too. I think that those news rules you said are probably
pretty good. Can you go ahead?"). What was built, and how it measured on production's data, is in
[docs/card-rating.md](../card-rating.md); ARCHITECTURE.md, "A rating for every card (8 December
2026)", records the decision. The combo term changed on 23 Dec 2026 to combos decks really run
(card-rating.md, "Checked again"); the formula on this page is the 8 Dec one. This page stays as the research and the history. The look-alike
estimate ("The estimate") was built the same day in a second PR, for cards not out yet or not
ranked yet and inside the new-card lines; a third the same day kept it for every rated card under six
months old, as stage 1 below says, beside the rating once a card is past 16 weeks (the second PR
had stopped at 16 weeks; a card out 16 weeks or more without a rank still has no row). Card Kingdom's buylist as a reason was
built 27 Dec 2026 (card-rating.md, "Card Kingdom is buying it"). The formula was checked again and
left as it is on 28 Dec 2026, when a card also got a rating in its theme's decks and how alike two
cards are was redone (card-rating.md, "Checked again, 28 December 2026"). Still to build: stages 3 and 4. Earlier: proposed, 23 Nov 2026; new cards added
6 Dec 2026 ("New cards: rated by what they play like"), then backtested the same day on four years
of archived Scryfall files, which changed how a new card's rating is read ("Backtest"); TopDeck.gg's
cEDH data and Playgroup.gg's Card Atlas measured the same day ("Sources measured"); the EDHREC rank
history for new cards built 6 Dec 2026.

Asked for by Bryan, 23 Nov 2026: "We need to come up with a good way to rank cards because there
are a lot of cards that might be good but they're not in the cEDH meta. The meta is kind of hard
to understand and grok but there's definitely a somewhat formulaic way to know how good a card
is. I don't know if any sites do this or if we can do this but it'd be super handy for the
scanner for sure ... and this would be really helpful for the commander decks repo as well."

Bryan, 6 Dec 2026: "basically edhrec rank but also how close it is to other playable cards and
generally just checking to see if a card is good, there is a recent equipment and spaceship tutor
that came out in star trek that is the great example of a card that will soon be ranked well but
is likely not on any lists yet we need to find a way to find and rank these as playable imo".

The prototype's scripts, inputs and outputs are in a work directory outside the repository
(`~/Developer/.agent-tasks/yama-card-power-20261123/`: `work/rating.py` is the formula,
`work/final.py` prints every figure quoted here). Card data is Scryfall's bulk files of
23 Nov 2026, and every price on this page is Scryfall's market price (USD) of that day for the
card's cheapest paper printing in any finish: a dated market price, not a store quote.

## What Yama says about a card today

The scanner's strip and `commander-decks`' sorting bar (`scripts/collection/piles.py`) both read
Scryfall's `edhrec_rank`: Staple or Playables in the top 1,000, Played or Viable to 5,000 (until
`commander-decks`' one-box re-sort, "The bars"), and a Game Changer mark. The rank counts decklists, so it has three known faults:

- **It ignores who can play the card.** A colorless card can go in every deck and a two-color
  card in about a quarter of them, so Sol Ring and Command Tower lead and gold cards sink.
- **Precons inflate it.** Every logged precon lists its whole 99. Path of Ancestry is #15 and
  Commander's Sphere #57 (the reason the sorting bar moved on 16 Nov).
- **It is blind to cost.** Rampant Growth (#28) outranks Demonic Tutor (#66), Mana Drain (#120)
  and Gaea's Cradle (#442), because most decks can't afford them or their bracket rules them out.

## Does any site do this

No site publishes one sortable power rating for every Commander card (checked 23 Nov 2026).

| Source | What it has | Why it isn't the answer |
|---|---|---|
| EDHREC | Deck count, inclusion among "potential decks", lift, salt | Popularity; no export, and its terms forbid automated queries |
| Scryfall `edhrec_rank` | The rank above, in bulk data | The three faults above |
| ScryCheck card index | An Overall score for its top 10,000 cards | Method unpublished; reuse prohibited |
| Playgroup.gg staples | Win-rate lift with and without a card, same commander, 244,155 casual games, CC BY 4.0 with a link back | Only 175 cards shown; no file |
| EDHTop16 staples | cEDH play rate for about 1,300 cards | cEDH only, the meta Bryan wants to see past; page only, no licence stated |
| Cube Cobra | A draft-pick Elo for 39,000 cards, public file | Cube drafting, two players; no data licence |
| Arena Brawl weights | Datamined matchmaking weights | Two players, frozen at May 2024 |
| Draftsim, ScrollVault, edhpowerlevel | Deck scores | No card table, or EDHREC-rank tiers |

Research on scoring cards from their text alone (the SPELLS thesis, 2025; DraftFM, 2026) trains on
subjective labels or draft picks. Yama's own text rules (`server/src/analysis/classify.rs`) were
tried as an input here and added nothing ("What was tried and left out").

## The rating

The idea is the one EDHREC itself shows on a card's page and doesn't publish in bulk, plus what
people pay: **how much do players want this card in the decks that can run it?**

```
play share = decks(rank) / (7.8 million × color share × age share), held between 0.000001 and 1
index      = log10(play share)
           + 0.75 × log10(price + 0.25)        price held between $0.50 and $60
           + 0.2  × log10(1 + two-card combos)
           − 0.2  × log10(1 + precon printings)
           − 0.25 for a land
rating     = 94 + 20 × index, held to 0–100
```

1. **Play share is a modeled estimate, not EDHREC's figure.**
   - `decks(rank)` is a curve, straight between points on log scales, through five figures read
     by hand from public EDHREC pages on 23 Nov 2026 (Sol Ring, Swords to Plowshares, Assassin's
     Trophy, Narset, Parter of Veils and Batterskull, the last two from older snapshots) and
     guessed past rank 5,000. The 7.8 million is Sol Ring's page: 6.54 million decks, 83.8%.
   - Color share is the share of reported games played by commanders whose color identity holds
     the card's, from Yama's public commander records (4,082 commanders, 5.1 million reported
     games on `/commanders`): about half for one color, a quarter for a pair, an eighth for
     three. It is weighted by games, not by decks.
   - Age share is months since the first printing over 18, between 25% and 100%: a newer card
     has had fewer decks to be in.
   - Whether the rank counts a card's own command-zone decks isn't documented. The prototype
     first took off the decks a commander leads; the rank doesn't look as if it holds them (for
     many popular commanders the decks they lead outnumber the rank's whole count), so the
     subtraction is out. A legendary creature's rating is for its place in the 99.
2. **Price.** At the same play share, the card people pay more for is the one they want more.
   Below $0.50 a price says nothing; above $60 it is mostly scarcity (Reserved List, old print
   runs). A missing price stays missing: the card is rated as if at the $0.50 floor (about three
   points under a $1 card) and marked "no price". Eleven rated cards have none.
3. **Two small corrections.** Up for each two-card combo the card is half of (Commander
   Spellbook's export: variants marked OK and legal in Commander, made of named cards only).
   Down for each printing in a set Scryfall types as `commander`.

Top is 80 and up (479 cards), Strong 68 (1,141), Playable 55 (2,873), of 32,575 rated. A card
under six months old is marked provisional (1,674 cards). Banned cards, basic lands and cards
without a rank get no rating.

The inputs are in Yama's database already (`cards.edhrec_rank`, color identity, prices,
`printings.set_type`, `spellbook_combos`, the commander evidence), with two differences from the
prototype to settle and remeasure when it is built: Yama's Spellbook import leaves out combos
that need a card as the commander, that repeat a card or that want more than one copy, which
the prototype counted; and the commander evidence comes
from datasets with their own attribution (Playgroup.gg, Mythic Tools), which a page showing a
figure derived from them has to carry.

What it does to familiar cards:

| Card | EDHREC rank | Price | Rating | New tag | Why |
|---|---|---|---|---|---|
| Rhystic Study | 46 | $63.18 | 100 | Top | In about a quarter of blue decks |
| Eladamri's Call | 788 | $10.45 | 89 | Top | About 9% of green-white decks: gold cards get their due |
| Sol Ring | 1 | $1.16 | 89 | Top | No longer first, because it is cheap |
| Assassin's Trophy | 121 | $1.17 | 85 | Top | A third of black-green decks |
| Culling the Weak | 489 | $8.03 | 83 | Top | 6% of black decks, and a cEDH staple |
| Cultivate | 20 | $0.32 | 78 | Strong | Cheap and everywhere |
| Command Tower | 2 | $0.20 | 75 | Strong | |
| Path of Ancestry | 15 | $0.22 | 67.8 | Playable | 33 precon printings |
| Commander's Sphere | 57 | $0.15 | 67 | Playable | 36 precon printings |
| Murder | 906 | $0.11 | 62 | Playable | |
| The Tabernacle at Pendrell Vale | 8,784 | $3,619.50 | 58 | Playable | The price counts as $60 |
| Batterskull | 5,092 | $3.42 | 54 | None | Just under Playable |

## Measured

Each check takes two groups of cards where one should be better, and asks how often the score
puts a card from the better group above one from the other (0.5 is a coin flip). The groups
stand in for real strength; none of them is a measurement of it.

| Check | Cards | EDHREC rank | Rating |
|---|---|---|---|
| Cards Bryan's plans add against the cards they cut (`commander-decks/decks/compare`, 20 decks) | 386 / 609 | 0.76 | 0.88 |
| Added only for Bracket 4 against added only for Bracket 2, none from the stock list | 104 / 84 | 0.69 | 0.87 |
| Stock precon cards the plans keep against stock cards they cut, nonland | 336 / 267 | 0.59 | 0.63 |
| Game Changers against the rest of EDHREC's top 5,000 | 53 / 4,941 | 0.76 | 0.89 |
| Cards EDHTop16 shows in 10% or more of cEDH decks, against nonland cards in EDHREC's top 8,000 it shows under 1% or not at all | 230 / 6,218 | 0.91 | 0.93 |
| The same at 3% or more | 512 / 6,218 | 0.81 | 0.83 |

Read them with their weaknesses:

- **The same six checks guided the choice of weights.** The weights are round numbers set by
  hand, not fitted, but this is agreement with the checks, not a held-out test.
- The first two sets come from lists agents built for Bryan, and cut cards are precon cards,
  which are cheap because they were just reprinted. Price alone scores 0.92 and 0.90 on them,
  and 0.92 on Game Changers, so those three flatter anything with price in it.
- The cEDH sets are where price can't cheat, because tournaments allow proxies. There price
  alone scores 0.81 and 0.73, the rating without its price term 0.93 and 0.82, and the whole
  rating 0.93 and 0.83. So price is what lifts the first, second and fourth checks (without it:
  0.80, 0.74 and 0.76) and it costs nothing where it shouldn't help. That is why it is one term
  at weight 0.75 and not the whole rating.
- The third set is decided mostly by the deck, so every score is weak on it. It is the one check
  the color share plainly helps (0.60 without it).
- Taking out the combo term, the precon term, the age share or the land offset moves each check
  by 0.02 or less.

Sorting the 13 Nov 2026 collection export (1,233 distinct rated card names, proxies left out)
into the boxes, with the existing rule that a land with two or more colors in its color identity
is a playable on both sides: of 328 cards in Playables, 86 leave (75 to Viable, 11 to bulk, ten
of those 11 lands), and 27 come in. Of 290 Viable cards, 140 drop to bulk; 32 bulk cards rise to
Viable.

## What it can't see

- **A cheap card few people play.** Both main terms are demand, so an underrated card scores low.
  Only game results can find those ("Later inputs").
- **The deck.** Sliver Legion rates 91 because Sliver players pay for it; the rating doesn't know
  the commander in front of you. Deck analysis and the plans do that.
- **New cards** on demand alone: launch prices and a deck count still filling in. What they play
  like fills the gap ("New cards: rated by what they play like").
- **The rank itself.** The deck-count curve is rebuilt from five public figures of mixed dates
  and guessed past rank 5,000, so play share is "about". The anchors would be read again by
  hand once or twice a year; EDHREC's terms rule out fetching them by script.
- **Commanders as commanders.** The rating is for the 99; `/commanders` ranks commanders.
- **Price as cause.** A card can be dear for its art or its scarcity under the $60 cap, and a
  reprint moves a rating without the card changing.

## What was tried and left out

- **Yama's text points** (role and efficiency from Oracle text): 0.53 to 0.68 alone, no gain when
  added. They stay useful for naming a card's role.
- **Cube Cobra Elo:** 0.51 to 0.77 alone, no gain when added, and no data licence.
- **Mana value:** helps the cEDH sets, hurts the others.
- **Taking off the decks a commander leads:** left out because it isn't known that the rank holds
  those decks ("The rating"); its effect on the checks was mixed and under 0.01 either way.
- **Fitting a model:** no trustworthy labels to fit to; a hand-set formula can be explained on a
  card's page.

## New cards: rated by what they play like

The card Bryan means is Federation Resupply (Star Trek, first printed 13 Nov 2026): {1}{W}
sorcery, search for an Aura, Equipment or Spacecraft card, with Beam me up (cast it again from the
graveyard for {3}{W} by returning a creature you control to hand). It does everything Open the
Armory (EDHREC #646, rated 74, Strong) does for the same mana. On 23 Nov its rank was 19,201 and
its rating 37; on 6 Dec its rank was 15,961. The rank counts decks, and three weeks isn't long
enough to collect them, so against older cards a new card reads as bulk. The same lag misfiled a
card in `commander-decks`: its 23 Nov sorting sheet first marked Deep Space 9 not viable from its
unsettled rank, though it is the most played Star Trek card (`notes/decisions.md`, 2026-11-23).
Read against cards of its own age, the early rank turns out to say a lot ("Backtest").

The prototype is in `~/Developer/.agent-tasks/yama-emerging-cards-20261206/work/` (`near.py` is
the estimate; `check.py`, `alone.py`, `tune*.py`, `look.py` and `emerging.py` print the figures
below). It reads the 23 Nov prototype's card data and ratings, Scryfall's role tags of 23 Nov, and
the EDHREC ranks in Scryfall's oracle file of 6 Dec. Prices are Yama's price history (TCGplayer
market via Scryfall, nonfoil, the card's main printing), read 6 Dec.

### The estimate

For a new card, find the established cards (first printed two years or more before) that play
most like it, and see what they rate.

- **Closeness** is half how many of Scryfall's role tags the two cards share (the `oracle_tags`
  bulk file: `tutor-artifact-equipment`, `tutor-to-hand` and so on) and half how much Oracle text
  they share, multiplied by e^(−¼ × the difference in mana value). Both halves are cosines with
  rarer features counting for more. The text is runs of one to three words, after putting `~` for
  the card's own name, dropping reminder text and writing every mana symbol, colorless included,
  as the same `{c}`; the card types and a few subtypes (Equipment, Aura, Vehicle, Spacecraft,
  Saga) count as words three times over. A tag on more than 4,000 cards or a run in more than
  1,500 is left out of the match.
- **Its kind's rating:** the average rating of established cards of the same main type, mana
  value (6 and up together) and rarity (a card's rarest printing), pulled toward the average of
  all established cards as if each kind had five more cards at that average. Wizards prints the
  strong cards at higher rarities, and this alone carries a lot (below).
- **Its look-alikes' rating:** the ten closest, each weighted by closeness to the fourth power,
  so one near twin outweighs several loose matches, plus its kind's rating at a weight of 0.02,
  which matters only when the look-alikes are loose (a median 17% of the weight in the check
  below).
- **Estimate** = half its look-alikes' rating + half its kind's rating.

Federation Resupply's ten closest include Open the Armory (closeness 0.53, rated 74), Heliod's
Pilgrim (0.34, 52), Relic Seeker (0.32, 36), Kellan, the Fae-Blooded (0.29, 71), Trapmaker's Snare
(0.29, 0), Steelshaper's Gift (0.29, 79) and Stoneforge Mystic (0.27, 86); with the pull to its
kind they come to 61. Rare two-mana sorceries come to 38, and its estimate is 49. Scryfall had
given it the same three role tags as Open the Armory by 23 Nov, ten days after release.

### Measured

Two checks, with the 23 Nov ratings as the answer. Each cell gives the rank correlation with the
card's rating, then how often a card rated Playable (55) scores above one that isn't.

| Check | Cards | Its kind alone | Look-alikes alone | Look-alikes' rating (with the 0.02 pull) | Estimate |
|---|---|---|---|---|---|
| A. Every fourth card first printed by 23 Nov 2024, rated from the other established cards | 7,031 (903 Playable) | 0.58, 0.84 | 0.70, 0.85 | 0.73, 0.87 | 0.75, 0.90 |
| B. Cards first printed 23 May 2025 to 23 May 2026, rated only from cards printed before 23 Nov 2024, as on their release day | 2,197 (388 Playable) | 0.60, 0.80 | 0.58, 0.78 | 0.64, 0.82 | 0.70, 0.85 |

Rarity alone scores 0.55 and 0.80 on B. B is the test that matters: almost nothing a card did
after its release goes into its estimate (its role tags are today's, and its rarity counts later
printings, which changes 31 of the 2,197; text closeness alone scores 0.69 and 0.85).

On new cards, neither half beats the other alone: the look-alikes score a little under the card's
kind. Together they are clearly better (0.70 against 0.60), because they are wrong about
different cards: the kind knows rarity and cost, the look-alikes know what the card does.

The estimate is cautious: it leans toward the average, so few cards reach 55. As a mark on B:

| Estimate | Cards | Playable now | Rated 45 or more now |
|---|---|---|---|
| 45 or more | 282 | 60% | 85% |
| 50 or more | 144 | 72% | 90% |
| 55 or more | 57 | 82% | 96% |
| Every card in B | 2,197 | 18% | |

At 45 it finds 170 of the 388 cards that became Playable (44%), and 60% of what it marks became
Playable, against 18% of all new cards.

Does it know anything the card's own rank doesn't? Between 23 Nov and 6 Dec 2026, among cards
first printed since 23 May 2026, the estimate predicts which climbed EDHREC faster, beyond their
23 Nov rank, only for the youngest:

| First printed | Cards | Correlation with the climb, given the 23 Nov rank |
|---|---|---|
| November 2026 (all from 13 Nov: ten days old on 23 Nov) | 462 | 0.37 |
| October 2026 (five to seven weeks old) | 347 | −0.06 |
| August 2026 | 206 | 0.08 |
| June 2026 | 653 | −0.06 |

So the rank catches up within five to seven weeks, and from then on the card's own rating says
what the estimate would. Thirteen days is a short window; the backtest below tests it over four
years, and finds the early rank ahead of the estimate from the first week.

Read them with their weaknesses:

- **The weights are round numbers from the middle of a flat plateau.** Tags against text anywhere
  from 30/70 to 70/30 and ten or twenty look-alikes are all within 0.02 on B; closeness squared or
  to the sixth power, or three look-alikes, did worse. Leaning on the look-alikes more when the
  nearest is very close, or less on its kind, did slightly worse. B guided those choices, so it
  isn't a clean held-out test of them.
- **The answer is the 23 Nov rating,** with its price term. Against play share alone (no price)
  the correlations on B move by 0.01 or less (on A, by up to 0.02).

Left out: **"covers"**. A card whose role tags include all of an established card's, whose text
uses every word of it and which costs no more (Federation Resupply covers Open the Armory) was
tried as a floor at that card's rating. In B, 138 cards cover a close look-alike and 94 of them
rate at or above it, but the floor lowered the check (0.851 to 0.847): a set of words misses a
drawback (Wolf Cove Villager covers Diregraf Ghoul), and a card that does more still splits demand
with the staple it copies (Restoration Magic rates 71 against Heroic Intervention's 93). Only 8
covered a Playable card, too few to weigh. It stays as a reason shown beside the rating ("does
everything Open the Armory does, for the same mana"), not a number.

### Backtest on four years of archived Scryfall files

Bryan, 6 Dec 2026: "can we back test any of this data on newish cards, what about just reading the
card to tell if it is good?"

The Wayback Machine holds whole copies of Scryfall's oracle file from about 20 days since October
2022, and each copy holds that day's EDHREC rank and price for every card. Thirteen were fetched,
twelve read (October 2022 to October 2026; one was damaged), and ten caught a release old enough
to have settled (first printed by 1 Mar 2026). A set released up to 16 weeks before a copy was
caught at that age: 20 releases of 30 cards or more from September 2022 to August 2025, 6,148
readings of 5,105 cards. For each
reading: the card's EDHREC rank that day, the price of the one printing Scryfall's file lists for
it that day (its foil price when it had no nonfoil price), and its estimate, built only from cards
first printed two years or more before it. Those cards' ratings are today's, which flatters the
estimate: scored by its look-alikes' ranks on the reading's day instead, it predicts less well
(0.36 against 0.47 in the first fortnight, about even from two weeks), so read the estimate's
columns as an upper bound. The answer is the card's EDHREC rank on 6 Dec 2026, 15 months to four
years later (`fetch_snapshots.py`, `backtest.py` and `predict.py` in the prototype folder).
A card not yet ranked counts as below every ranked card; that was 1% of the first-fortnight
readings.

| Weeks out | Readings | Early rank | Early price | Estimate | Estimate, early rank held fixed | Price, early rank held fixed | Best weight on the estimate | Rank and estimate together | Picks the Playable cards: rank | Rank and estimate |
|---|---|---|---|---|---|---|---|---|---|---|
| 0 to 2 | 699 | 0.82 | 0.50 | 0.56 | 0.21 | −0.17 | 0.1 | 0.83 | 0.87 | 0.87 |
| 2 to 4 | 605 | 0.85 | 0.75 | 0.65 | 0.43 | 0.49 | 0.3 | 0.88 | 0.91 | 0.94 |
| 4 to 8 | 1,398 | 0.91 | 0.67 | 0.67 | 0.20 | 0.19 | 0.1 | 0.91 | 0.94 | 0.94 |
| 8 to 16 | 3,446 | 0.93 | 0.71 | 0.62 | 0.15 | 0.13 | 0.1 | 0.93 | 0.94 | 0.94 |

Rank correlations with the final rank; the last two columns ask how often a card rated Playable
on 23 Nov 2026 scores above one that isn't. The pooled columns also compare releases with each
other; within one release the early rank does better still: 0.88 in the first fortnight (both
releases, at 0.9 and 1.6 weeks), 0.92 and 0.93 at two to four weeks, a median of 0.96 at four to
eight, where the estimate's is 0.44 to 0.68 in the first four weeks and a median of 0.71 at four
to eight.

- **The early rank is the best early sign, from the first week.** A new card's rank is low, but
  low for every card of its age; among them it already puts the cards in nearly their final order.
  What misfiled Deep Space 9 and makes Federation Resupply look like bulk is reading that level
  against cards that have had years.
- **The estimate adds a little on top,** only in the first four weeks (held out, below, it lifts
  0.58 to 0.60 and 0.67 to 0.72 there, and nothing after), and the best blend gives it a tenth to
  three tenths of the weight, not the whole of it in a card's first weeks as the hand-over above
  assumed. On its own it is for the days before a card has a rank.
- **Price adds a little** within a release at every age (mostly 0.1 to 0.2 with the rank held
  fixed). The pooled −0.17 in the first fortnight and 0.49 at two to four weeks each compare two
  releases, and say more about those releases' levels than about launch hype.

To read a new card's level, a line per age band was fitted to the readings (the final rank against
the early rank, the estimate and the price) and checked by leaving out one archived file at a time,
so every card is predicted from other releases:

| Weeks out | Early rank alone | Rank, estimate and price | Its typical miss | Its calls on the top 5,000: share of those cards found, and share of its calls right |
|---|---|---|---|---|
| 0 to 2 | 0.58 | 0.55 | 1.8 times either way | 31%, 46% |
| 2 to 4 | 0.67 | 0.74 | 1.6 times | 64%, 56% |
| 4 to 8 | 0.89 | 0.90 | 1.25 times | 76%, 78% |
| 8 to 16 | 0.92 | 0.92 | 1.2 times | 82%, 79% |

The first four weeks have only two releases each to learn from (October 2022 at 1.6 weeks and
June 2025 at 0.9 in the first fortnight; February 2023 at 3.4 and April 2024 at 2.4 at two to
four), and their levels differ, so those numbers are fragile; the rank's order within a release
holds up far better than its level there. Held out means leaving out one archived file, so a card
is predicted from other releases, except the November 2022 release, which two files caught at 8
to 16 weeks (leaving out whole releases moves no figure by more than 0.01). From four weeks half
the cards land within about a quarter of their predicted rank. The rank history (below) adds every
day from now, so the bands can be refit week by week instead of on the days the archive happens to
hold.

Star Trek on 6 Dec 2026, 3.3 weeks out, with the two-to-four-week line, fitted on the two
releases caught at that age:

| Card | Rank on 6 Dec | Predicted final rank | Rank alone would say |
|---|---|---|---|
| Deep Space 9 | 10,099 | 2,304 | 4,838 |
| Mr. Spock, Science Officer | 14,112 | 4,299 | 8,643 |
| The Unicomplex | 12,810 | 4,576 | 7,307 |
| Emergency Regeneration | 13,486 | 4,920 | 7,989 |
| Federation Resupply | 15,961 | 6,649 | 10,700 |

The line puts eight Star Trek cards in the top 5,000 and none in the top 1,000, but the two
releases it learns from sit at different levels: fitted on February 2023 alone (3.4 weeks, Star
Trek's age) it puts one card there and Federation Resupply at #10,400; fitted on April 2024
alone, six cards and #7,500. Federation Resupply is 42nd of the set's 462 by its rank on 6 Dec
(52nd on 23 Nov) and 29th by the line. Its middle guess is #6,600, and half of cards at this age
miss by more than 1.6 times (#4,100 to #10,800): a good card for Aura, Equipment and Spacecraft
decks, well under Open the Armory's #646. Its place in its set is the sturdier fact.

### Reading the card

The question was whether just reading a card says how good it is. Claude Opus 5.5, whose training
data ends in June 2026, read the 492 cards of the 14 Aug and 2 Oct 2026 releases blind: the
printed cost, type, rarity and rules text with the card's name taken out, scored 0 to 100 for how
widely it would be played in Commander, in two halves of 246 with the same instructions and scale.
Against the EDHREC rank on 6 Dec 2026 (`read-input-*.txt`, `read-scores.json` and
`read_eval.py` in the prototype folder):

| Releases | Cards | The read | The estimate | Rarity alone | The read, estimate held fixed | Read and estimate together (equal weight) |
|---|---|---|---|---|---|---|
| 14 Aug and 2 Oct 2026 | 492 | 0.52 | 0.67 | 0.56 | 0.24 | 0.67 |

The read alone is about as good as rarity (0.52 against 0.56; better on the August release, worse
on October) and below the estimate. Beside the estimate it adds a little (0.67 to 0.69 at its best
weight). Beside each release's early rank (the archived files of 28 Aug and 11 Oct 2026, at 2.0
and 1.3 weeks) it adds more than the estimate does: 0.28 and 0.47 with the rank held fixed,
against 0.27 and 0.13, though against a rank only 9 to 16 weeks old. What it misses is what the
rules text doesn't say: Smaug the Magnificent (read 40, now #2,783), The Queen of Dale (30,
#2,362) and Bilbo's Gambit (25, #3,668) are played for their tribe and their story. It also
over-read cards nobody took up (Celebrate the Mountain-king, 55, #12,854; Prophesied End, 50,
#18,564). One model, one pass, no worked examples, two releases: worth a second pass against a
settled rank before it is ruled in or out. Yama's own text rules added nothing ("What was tried
and left out").

### Card Kingdom's buylist

Bryan, 6 Dec 2026, looking at his sell list: "federation resupply btw, it is in the list of cards
that card kingdom is buying btw so that might be a good signal". A store's buylist is its own bet
on demand, made from its sales, and it moves within days of release. Yama already reads Card
Kingdom's daily through MTGJSON (ARCHITECTURE.md, "Price history": since 3 Nov 2026, with the 90
days before). Checked with MTGJSON's `AllPrices` of 6 Dec 2026 (its last 90 days), reading each
card's best offer for a nonfoil copy of any printing ten days after release (`reduce_mtgjson.py`,
`buylist.py` and `eval_buylist.py` in the prototype folder). A card in a set Card Kingdom lists
but isn't buying ranks below every offer: it is not on the buylist, never a $0 price. The 19 Oct
2026 set is left out: ten days in, Card Kingdom neither bought nor sold any of its 60 cards (it
began buying them on 11 Nov), so there was no offer to read, not a low one. Correlations here
take out what's held fixed on ranks, so the estimate's 0.22 on Star Trek is the forward check's
0.37 computed that way (on the 436 cards with a market price).

| Signal ten days after release | 2 Oct 2026 set (286 cards): rank on 6 Dec, nine weeks after release | The same, estimate held fixed | 2 Oct set: climb from 23 Nov to 6 Dec, 23 Nov rank held fixed | Star Trek (436 cards): climb from 23 Nov to 6 Dec, 23 Nov rank held fixed |
|---|---|---|---|---|
| Card Kingdom buys it at all | 0.72 | 0.55 | 0.13 | 0.01 |
| Card Kingdom's nonfoil offer | 0.78 | 0.61 | 0.18 | −0.07 |
| TCGplayer market price | 0.77 | 0.57 | 0.11 | 0.03 |
| The estimate | 0.71 | | 0.08 | 0.22 |

- **It reads demand about as well as the market price, not better.** Ten days after release,
  Card Kingdom's offer ranks the 2 Oct cards much as EDHREC did nine weeks after release, and so
  does the TCGplayer price; most of the offer's strength is whether Card Kingdom buys the card at
  all. Among the 151 cards it was buying, the offer does a little better (0.63 against the market
  price's 0.58 and the estimate's 0.43).
- **Whether it sees ahead of the rank is mixed.** Against the 2 Oct cards' 23 Nov rank (seven
  weeks in), the day-ten offer still leaned toward the cards that went on climbing (0.18; the
  market price 0.11, the estimate 0.08). On Star Trek, with the offer and the rank read the same
  day ten days in, it didn't (−0.07), and the estimate did (0.22). Whether the offer knows sooner
  than the rank needs early ranks, which is what the rank history is for.
- **It can't stand in for the market price.** Offers sit on a different scale from market prices,
  and the scale changes by set: the median offer was 0.67 of the market price for the 2 Oct set
  and 1.70 for Star Trek. An offer where Card Kingdom buys and the market price elsewhere scored
  0.47 on the 2 Oct cards, against the market price's 0.77.

Federation Resupply on 23 Nov: Card Kingdom offered $1.00 for a nonfoil copy (more than for 72% of
Star Trek's cards) and $6.50 for its best foil (91%), and its climb to 6 Dec was larger than 98%
of the set's. By 6 Dec its two nonfoil offers were $1.25 and $1.40, from $0.15 and $0.35 before
release; the TRK #18 foil on Bryan's sell list was $0.70 to $0.88 in late November, $0.90 from
30 Nov and $1.05 from 3 Dec.

For established cards, Card Kingdom's nonfoil offer of 6 Dec follows play share more closely than
the market price does (rank correlation 0.64 against 0.55 over 28,122 cards first printed by
23 Nov 2024; with the other held fixed, 0.45 against 0.11). That sets the best offer for any
printing against the cheapest printing's price, and reprints push the two apart; with the number
of printings also held fixed it is 0.19 against 0.21. In the six checks above, putting the offer
in the rating's price term, wholly or half and half (where Card Kingdom buys a nonfoil copy,
19,520 of 32,575 rated cards; the rest keep the market price; the offer held between $0.25 and
$30), changes the cEDH and kept-against-cut checks by under 0.01 and lowers the three that price
flatters by up to 0.03. The price term stays as it is.

So Card Kingdom's buylist is shown beside a new card's rating as a reason, not a number ("Card
Kingdom is buying it: $1.00, 23 Nov 2026"), and it is measured again once the rank history has
early ranks.

### How it would show

- **Its rank, read for its age.** For its first 16 weeks a card's rating uses the final rank the
  backtest's line predicts for its weeks out (its early rank and its estimate, and from two weeks
  its price), in place of both today's rank and the age share. After 16 weeks the rating, with its
  age share, sorts the card as it does every card, never the raw rank: at 12 to 16 weeks, 69% of
  the cards that end in the top 5,000 still rank outside it. Before a card has a rank at all, its
  estimate alone. The lines are refit from the rank history as it grows. Card Kingdom's offer shows
  beside it as a reason ("Card Kingdom's buylist").
- **Looks playable,** while a card is under 16 weeks old, when its predicted final rank is in the
  top 5,000 and its rank today isn't. It names its closest look-alike: "Looks playable: plays like
  Open the Armory (Strong)". Held out, about half of such calls came true in the first four weeks
  (46% in the first fortnight, 53% at two to four weeks) and three in four from four weeks (73 to
  76%); about a quarter of all new cards end in the top 5,000.
- **commander-decks.** A card marked Looks playable sorts into Playables as a marked guess, never
  bulk or the sell pile, until it is 16 weeks old. For a box that only decides what to keep,
  holding a card that stays middling for a few weeks costs less than selling or bulking one that
  becomes a staple, and after 16 weeks the rating sorts it. Until Yama has the mark,
  `commander-decks` uses the rank alone at its wider bar ("The bars").

Federation Resupply on 6 Dec: 3.3 weeks out, middle guess #6,600, so not marked Looks playable
(the top 5,000 is inside its range but not its likeliest place). Under `commander-decks`' wider
bar it goes into Playables as a new-card guess (EDHREC #15,961 at 3.3 weeks, inside the top 20,000);
at 16 weeks its own rank decides.

Star Trek on 23 Nov: of 462 cards first printed 13 Nov, 63 have an estimate of 45 or more and 37
of 50 or more. Some of them, with what the estimate gets right and wrong:

| Card | Estimate | Own rating, 23 Nov | Rank, 23 Nov → 6 Dec | Closest established cards |
|---|---|---|---|---|
| Starfleet Academy | 72 | 21 | 21,790 → 19,862 | Nykthos, Shrine to Nyx 91; Three Tree City 86 |
| Quark's Bar | 64 | 31 | 17,658 → 14,900 | Deathcap Glade 80; Deserted Beach 75 |
| Emergency Regeneration | 60 | 43 | 15,823 → 13,486 | Heroic Intervention 93 |
| Infinite Diversity | 57 | 11 | 28,152 → 26,109 | Mnemonic Deluge 68 |
| Deep Space 9 | 57 | 64 | 12,637 → 10,099 | none close (Primal Surge, 0.20) |
| Federation Resupply | 49 | 37 | 19,201 → 15,961 | Open the Armory 74 |

Emergency Regeneration (Heroic Intervention for artifacts) is the kind of card it's for. Starfleet
Academy's {5} activation reads like Nykthos's {2}, and Quark's Bar, a red land, looks like the
two-color slow lands: costs inside the text aren't compared, and two-color demand isn't one
color's. Deep Space 9 has nothing like it and falls back on its kind; its own rating already had it.

### What it can't see

- **A new kind of card** has no look-alikes and gets its kind's average.
- **What the words don't say:** costs inside the text, drawbacks, and conditions such as
  Federation or Borg. A set's own mechanic reads as a few rare words.
- **The first days.** Scryfall's role tags arrive days after release (ten days for Federation
  Resupply); until then text carries the closeness alone.
- **It isn't a forecast.** It says what cards like this one became; 40% of the cards it marks
  didn't.

### Rank history (built 6 Dec 2026)

Scryfall's oracle file only ever holds today's EDHREC rank. From 6 Dec 2026 Yama keeps the rank of
every card first printed on paper in the last 18 months, a row each time it changes, after each
daily oracle import (`card_rank_history`, migration 0110; ARCHITECTURE.md, "New cards' EDHREC rank
history"). Nothing reads it yet. With about two months of it:

- Refit the backtest's lines week by week, on every release from 6 Dec 2026 instead of the days
  the archive happens to hold.
- Measure a **Rising** mark: a rank climbing faster than its set's.
- Measure **Card Kingdom's offer against the early rank:** whether the offer reads a new card's
  demand sooner than its rank does, and whether a rising offer (Federation Resupply's went from
  $0.15 to $1.25 in a month) marks a card that keeps climbing.
- Measure **price against its set:** from Star Trek's release day (13 Nov) to 6 Dec, Federation
  Resupply's price rose from $0.73 to $1.75, while Emergency Regeneration's fell from $2.97 to
  $1.64, Infinite Diversity's from $0.84 to $0.38, and Starfleet Academy's held ($1.18 to $1.17).
  Prices before release say little: Federation Resupply's own presale price fell from $2.17
  (2 Nov) to $0.69 (6 Nov). Yama's price history starts in mid-October 2026, so the first sets it
  can test are this autumn's.

## Building it

1. **Server.** A derived `card_ratings` table (oracle id, rating, play share, the terms, method,
   computed-at), recomputed after each card import and price update, with `rating::METHOD`
   bumped whenever a number changes. `yama-server card-rating-eval --lists DIR` prints the table
   above, as `power-eval` does for deck scoring; a change to the formula ships with its before
   and after. New cards: Scryfall's whole `oracle_tags` file (6 MB, read daily with the oracle
   file, since the established cards' tags and how common each tag is count too), the estimate
   for every card under six months old with its three closest established cards, and the
   new-card checks in the same command.
2. **Everywhere a card shows.** The offline card list carries the rating, so the scanner's tag
   needs no request. The card page and the scanned card's sheet say why in one sentence ("In
   about a third of the decks that can run it"), beside the price with its date and source as
   everywhere else. `get_cards`, `search_cards` and `list_collection_cards` return it and sort
   by it. Pages that show it credit Scryfall and Commander Spellbook with a link, as the combo
   pages do.
3. **Roles.** Scryfall now publishes its community role tags in bulk (`oracle_tags`, read
   23 Nov 2026: ramp, removal, sweeper, draw, tutor, counterspell, protection, recursion; stage 1
   already imports them). With them, "the best removal I own and am not using" is one query,
   which is what `commander-decks` needs for spares ("Use the spares and leftovers").
4. **commander-decks.** `piles.py` reads the rating from Yama in place of its saved copy, a card
   marked Looks playable sorts into Playables, and candidate lists for a slot sort by the rating
   within the role.

## Sources measured, 6 Dec 2026

Bryan, 6 Dec 2026, after making a TopDeck.gg key: "What's the best: the cEDH data you're talking
about or EDHREC rank? ... What's the best cutoff for our playable section then? I just really want
to consider more cards that are out there for some of these decks, especially when I'm focused on
keeping the same theme", and, of Playgroup.gg's Card Atlas: "use the Card Atlas right now for data
to see if it's worth using". Scripts and outputs: `fetch_topdeck.py`, `cedh.py`, `cutoff.py`,
`fetch_atlas.py` and `atlas_eval.py` in the prototype folder; nothing they read is stored in Yama.
A first pass mishandled apostrophes in both sources (TopDeck's lists write `\'`, and the Atlas
writes an apostrophe as a dash in its addresses); an independent review caught it and every
figure here is from the corrected run.

**Which measure.** How often each puts a card from the better group above one from the other, on
the checks of "Measured" (0.5 is a coin flip):

| Measure | Plans' adds against cuts | Bracket 4 adds against Bracket 2 adds | Kept against cut stock | Game Changers |
|---|---|---|---|---|
| EDHREC rank | 0.76 | 0.69 | 0.59 | 0.76 |
| cEDH share (TopDeck.gg) | 0.74 | 0.82 | 0.60 | 0.87 |
| The rating | 0.88 | 0.87 | 0.63 | 0.89 |

The rating is best overall. cEDH play beats EDHREC rank on Bracket 4 picks and Game Changers,
ties it on kept stock and trails it on plans' adds against cuts; it knows nothing of theme or
casual cards.

**TopDeck.gg (cEDH).** Bryan made a key on 6 Dec 2026, which settles decision 3. Its EDH
tournaments of 9 Jun to 6 Dec 2026, kept to events of 16 players or more: 42,047 decklists from
1,950 tournaments. A card's cEDH share is the share of those decks whose commanders' colors allow
it that run it in the 99, for cards 50 or more of the decks could run (Sol Ring 98%, Vampiric
Tutor 91%). It agrees with the EDHTop16 figures the prototype borrowed (rank correlation 0.93 over
1,338 cards) and, unlike them, comes with a licence (a visible credit with a link; no selling).
Added to the rating it changes the four checks above by 0.006 or less, so it stays a mark of its
own ("cEDH staple: in 40% of decks that can run it"), not a term in the number. It picks up some
new cards fast: Gleaming Splendor (first printed 14 Aug 2026) was in 40.1% of the cEDH decks that
can run it while its EDHREC rank was #1,552 (23 Nov); Federation Resupply was in 0.27% (55 decks).

**Playgroup.gg's Card Atlas: not worth using as it stands.** 2,053 card pages read (a sample:
part of the check sets, a random 1,200 ranked Commander cards, and the 14 Aug, 2 Oct, 19 Oct and
13 Nov 2026 releases), about a page a second, with a generic user agent.

- Its deck counts repeat EDHREC: rank correlation 0.88 over the 539 cards of the random 1,200
  that it has, 0.97 and 0.94 within the August and October releases. In that sample it has every
  card in EDHREC's top 1,000 but one in 1,001 to 5,000, 84% of 5,001 to 15,000 and 6% beyond.
- Its play-behavior figures say nothing about strength: drawn-to-played and cast turn correlate
  0.01 and −0.07 with the rating, on-curve 0.19.
- The win-rate figure shows from about 26,000 opening hands. Of the 503 most played cards in the
  sample, read again for it, 22 have one, and the page calls every one too close to zero (Path to
  Exile's −2.2, whose range of −3.6 to −0.7 misses zero, included). The sample left out the most
  played cards of all; Sol Ring's page, read on its own, shows +3.9 points (+3.1 to +4.7), and
  Arcane Signet's no measurable change.
- On brand-new cards it sees less than EDHREC: at three weeks, 197 of Star Trek's 462 cards have
  counts, agreeing with EDHREC at 0.38.

What Playgroup.gg could add is what it doesn't publish: its commander-matched win-rate lift from
the whole record (the Commander Staples page shows it for 175 cards) and card inclusion by
commander.

**The bars.** Share of the cards Bryan's plans added (386) and cut (608) that each bar keeps, and
how many of the 1,231 distinct real cards in the 13 Nov 2026 collection export (basics and proxies
left out) pass it, before the two-color land rule:

| Bar | Adds kept | Cuts kept | His cards |
|---|---|---|---|
| EDHREC top 1,000 (Playables today) | 61% | 22% | 276 |
| EDHREC top 5,000 (Viable today) | 88% | 57% | 597 |
| EDHREC top 10,000 | 97% | 78% | 801 |
| Rating 68 or more | 68% | 9% | 187 |
| Rating 55 or more | 88% | 36% | 477 |
| Rating 45 or more | 95% | 64% | 735 |

**Theme cards.** 45 of the 386 adds sit outside EDHREC's top 5,000 (Roil Cartographer; Hex Magic;
Thopter Assembly; Hellrider; Training Compound; Magnus the Red; Avengers Tower; Tatyova, Steward
of Tides; The Scarlet Witch). 17 of them were first printed in the past year, so some are new
rather than niche. The wide bars keep most of the rest only by keeping most cuts too: EDHREC's
top 10,000 keeps 33 of the 45 and 78% of cuts; a rating of 45, 27 and 64%. A card's share among
decks with the same commander or theme would find them without the cuts. EDHREC's commander and
theme pages show that share, and its terms rule out reading them by script; Playgroup.gg holds it
per commander. Both are asks, not downloads.

**Chosen for the boxes, 6 Dec 2026.** Bryan: "No we're getting one Playables box. We're getting
rid of Viable. We're putting into all one super box." Then: "I want to know all cards that I might
want to put into a deck. I'm afraid that only allowing for what you're saying is just going to
reward Meta too much." A box to build decks from should be judged on the cards his plans add, not
on keeping cuts out. And the rating counts cEDH and cube play, so a rating bar on its own leans
toward the meta. At 55 it leaves out 35 of his 386 adds that EDHREC's top 10,000 keeps: theme
cards casual decks play and tournament lists don't (Squirrel Nest, Thalia's Lieutenant, Lord of the
Unreal; Tatyova, Steward of Tides). So `commander-decks`' bar is either route: rating 45 or more,
or EDHREC's top 10,000, with the two-color land rule as before. The last column counts a dry run
of its re-sort against his collection in Yama on 6 Dec (Playables and its Dual Lands subsection
afterwards), so it differs from the 13 Nov export's counts in the table above:

| Bar | Adds kept | Cuts kept | Cards in Playables |
|---|---|---|---|
| Rating 55 | 88% | 39% | 262 |
| Rating 55 or EDHREC top 5,000 | 91% | 59% | 336 |
| Rating 45 or EDHREC top 10,000 (chosen) | 98% | 79% | 489 |
| Rating 45 or EDHREC top 15,000 | 99% | 88% | 598 |

New cards also go in as marked guesses while their rank climbs. A new card's rank improves as decks
catch up: in the backtest, its final rank was a median of 0.54 times its rank at under two weeks,
and 0.82 times at 8 to 16 weeks. Of the new cards that ended in the top 10,000, a rank in the top
20,000 at under 8 weeks caught 98 to 100% (56 to 74% of what it let in came true). The top 15,000
at 8 to 16 weeks caught all of them (72% true). With that, the dry run puts 516 cards in
Playables, 33 of them by a climbing rank. Federation Resupply is one of those. The two adds still
left out are Star Trek cards three weeks old, at #22,761 and #23,659 in Yama on 6 Dec (Worf,
Intelligence Contractor; L'Rell, Fierce Visionary). Both sit in Klingon Fury's spares box in Yama.

## Later inputs

Each needs its terms read and its credit shown before any of its data is stored or displayed.

- **cEDH play rate**, as a mark of its own (measured above). TopDeck.gg's API is free with a key;
  its developer terms ask for a visible credit with a link and forbid selling the data (read
  6 Dec 2026: 5 to 100 requests a minute per key by endpoint, 1,000,000 documents a day per
  account, more by asking them by email).
- **Win rates from real games.** Playgroup.gg's Card Atlas (read 6 Dec 2026) publishes per-card
  figures for 13,937 cards from 118,057 tracked plays on Playgroup Live under CC BY 4.0, asking for
  a link back to each card's page: games and decks that brought it, cast turn, on-curve rate, and
  for the most played cards a win-rate shift, shown when it is known to within 2 points (counts
  from 100 games, charts from 25). It is one web page per card, no file. Their `llms.txt` says the
  card figures come only from Playgroup Live's digital seats, not their whole 620,000-game corpus.
  Federation Resupply had been brought to 332 games by 101 decks there on 6 Dec (Open the Armory:
  4,173 games, 1,670 decks). Their public API (commanders, decks, games; a key from playgroup.gg's
  account settings) has no per-card figures; its notes say scraping and bulk access are fine as
  long as callers say who they are and credit Playgroup.gg, and the Card Atlas pages say nothing
  either way. As measured above, the Atlas repeats EDHREC; the input that can find a good card
  nobody plays is their commander-matched win-rate lift, which needs their say.
- **Theme fit.** A card's share among decks with the same commander or theme (above, "Theme
  cards"), from EDHREC or Playgroup.gg if either agrees to share it.
- **Yama's own lab.** The Forge runs log every game; a win rate for games where a card was drawn
  is possible for precon cards, as far as the computer's play can be trusted.

## Decisions for Bryan

Bryan answered on 8 Dec 2026: "Every card that we scan or have should have the EDHrex in there
probably too. I think that those news rules you said are probably pretty good. Can you go ahead?";
"It'd be nice to be able to have a little rank symbol or power symbol or something next to every
card in Yama as we're not only scanning them but looking at them so we kind of understand."; and
"What about pre-release, by the way, too? Some of these cards come out before release so that'd be
useful to know too." That is his go on 5 and his yes to the recommendations on 1, 2 and 6.

1. **Does price belong in the rating?** Answered 8 Dec 2026: yes, at this weight, as recommended.
   Without it Demonic Tutor rates 81 and Rampant Growth 79; with it, 100 and 77.
2. **The words and the bars.** Answered 8 Dec 2026: Top (80), Strong (68) and Playable (55) in
   place of Staple and Played, with Game Changer still a separate mark, as recommended. The boxes
   were answered 6 Dec 2026: one Playables box, no Viable, at rating 45 or EDHREC's top 10,000
   ("The bars").
3. **cEDH data.** Answered 6 Dec 2026: Bryan made a TopDeck.gg key. cEDH play is not a term in
   the rating ("Sources measured"); a cEDH mark of its own is left for later.
4. **Playgroup.gg.** Open. The Card Atlas isn't worth reading as it stands ("Sources measured").
   Recommended: ask them for their commander-matched win-rate lift for every card they measure,
   and card inclusion by commander; and ask EDHREC the same for its commander and theme pages.
5. **Go.** Answered 8 Dec 2026: build stages 1 and 2. Built the same day
   ([docs/card-rating.md](../card-rating.md)); stages 3 and 4 next.
6. **New cards.** Answered 8 Dec 2026, as recommended: read a new card's rank for its age with the
   backtest's lines for its first 16 weeks, show its place in its own set, a Looks playable mark for
   a predicted top 5,000, and "Not released yet" for a card still to come. Built that day, with the
   estimate inside the lines (and alone before a card has a rank) and price from two weeks; Card
   Kingdom's buylist as a reason followed on 27 Dec 2026.
