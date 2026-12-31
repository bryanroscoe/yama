# The card rating

Built 8 December 2026 from stages 1 and 2 of [the plan](plans/card-rating.md), which holds the
research, the backtest and the measurements behind every number here. Bryan, 8 Dec 2026: "Every
card that we scan or have should have the EDHrex in there probably too. I think that those news
rules you said are probably pretty good. Can you go ahead?", and "It'd be nice to be able to have
a little rank symbol or power symbol or something next to every card in Yama as we're not only
scanning them but looking at them so we kind of understand."

Every Commander card Yama knows gets a rating from 0 to 100: how much players want it in the decks
that can run it. It is demand, read from public data, not a test of strength, and it doesn't know
the deck in front of you.

## The formula

```
play share = decks(rank) / (7.8 million × color share × age share), held between 0.000001 and 1
index      = log10(play share)
           + 0.75 × log10(price + 0.25)        price held between $0.50 and $60
           + 0.3  × log10(1 + popular combos)
           − 0.2  × log10(1 + precon printings)
           − 0.25 for a land
rating     = 94 + 20 × index, held to 0–100
```

- **decks(rank)** is a curve through five deck counts read by hand from public EDHREC pages on
  23 Nov 2026, straight between them on log scales and guessed past rank 5,092
  (`rating::ANCHORS`). The rank is Scryfall's `edhrec_rank`. EDHREC's terms rule out reading its
  pages by script, so the anchors are read again by hand once or twice a year.
- **Color share** is the share of the public commander records' reported games (`/commanders`,
  from Playgroup.gg and Mythic Tools) played by commanders whose color identity holds the card's.
  While the server holds fewer than 100,000 games, the records of 23 Nov 2026 stand in
  (`rating::RECORDS_23_NOV`).
- **Age share** is months since the first paper printing over 18, between 25% and 100%.
- **Price** is the cheapest paper printing's market price in any finish (Scryfall's, from
  TCGplayer), leaving out gold-bordered, token and minigame printings. A missing price stays
  missing: the card is read at the $0.50 floor and its reason says "no price".
- **Popular combos** are Commander Spellbook's combos of two or three cards the card is part of
  that 1,000 or more decks run (Spellbook's own count), as Yama keeps them (OK, legal in Commander,
  named cards only, none needing a card as the commander). A card under 18 months old needs 1,000 ×
  its age share, so 250 at the least ("Checked again, 23 December 2026").
- **Precon printings** count printings in sets Scryfall types `commander`.

Tiers (Bryan's decision 2): **Top** 80 and up, **Strong** 68, **Playable** 55. Game Changer stays a
mark of its own. The rating is kept to one decimal and the tier read from that; the marks show
the whole number rounded down, so "80" always goes with Top. A rating under six months old is marked provisional. Basic lands, banned cards,
and cards out 16 weeks or more without a rank get no rating.

## New cards and cards not out yet

Bryan's decision 6, 8 Dec 2026, and "What about pre-release, by the way, too? Some of these cards
come out before release so that'd be useful to know too."

- **Read for its age.** For its first 16 weeks a card's EDHREC rank is low for every card of its
  age, so it isn't read against cards that have had years. The rating uses the final rank cards of
  its rank and weeks out reached in the backtest on four years of archived Scryfall files, in place
  of today's rank and the age share (`rating::predict_final_rank`, `NEW_CARD_LINES`):
  log10(final) = slope × log10(rank) − intercept, fitted by age band (up to 2, 4, 8 and 16 weeks)
  on 6,148 readings of 20 releases. Held out one archived file at a time, those lines put cards in
  their final order at 0.58, 0.67, 0.89 and 0.92; the first two bands rest on two releases each,
  so their level is the fragile part. Their slopes are over 1, so they aren't carried past the
  best early rank the backtest saw in each band (#6,859, #3,380, #1,476 and #1,007): a card ranked
  better than that improves by the same factor as the best of them did (a card at #1,000 in its
  first week reads as about #194, not #20). The lines read the card's look-alike estimate too
  (below), and from two weeks its price, as the plan recommends (`NEW_CARD_LINES_ESTIMATE`; held
  out, they lift the first fortnight from 0.58 to 0.60 and two to four weeks from 0.67 to 0.74);
  the rank-alone lines stand in only when no established card can be read. They are refit from
  `card_rank_history` as it grows.
- **At 16 weeks** a card goes from that reading to its own rank with the age share, as the plan
  has it. The age share's floor of 25% counts for more than the line took off, so a card at
  #5,000 gains about 5 points the day it turns 16 weeks old.
- **Its place in its own release.** A new card's place by EDHREC rank among the ranked cards first
  printed the same day, named for the set most of them came in: "3 weeks out and 41st of Star
  Trek's 462 by EDHREC rank; cards at its rank and age ended near #10,469."
- **Looks playable** marks a new card whose rank, read for its age, points into the top 5,000 while
  today's rank doesn't. Held out, about half such calls came true in the first four weeks and three
  in four from four weeks. Every such card is inside `commander-decks`' new-card bar (the top
  20,000 under 8 weeks, 15,000 at 8 to 16), which a test holds.
- **Not out yet, or not ranked yet.** A card whose every paper printing is dated after today is
  marked "Not released yet (Feb 5, 2027)", and one out under 16 weeks without a rank says so. It
  has no rating, even when EDHREC already ranks it from previews (all 17 such cards on 8 Dec 2026
  had a rank, shown beside the mark); it has the look-alike estimate instead, said as one:
  "Not released yet (Feb 5, 2027); plays like Open the Armory (Strong), so an estimate of 49." An
  estimate of 55 or more marks it Looks playable: in the plan's check, 82% of cards estimated that
  high became Playable.
- **To six months.** A rated card keeps its estimate until it is six months out (months of
  30.4375 days, `rating::ESTIMATE_MONTHS`, the same six months as the provisional mark), as the
  plan's stage 1 has it and as `commander-decks`' box rule reads a new card
  (`piles.NEW_CARD_MONTHS`). From 16 weeks to six months it stands beside the rating and doesn't
  change it: the rating is the card's own rank with the age share, and Looks playable stays a mark
  of the first 16 weeks. Its reason, under the rating on the card page (marked "Still settling:
  under six months out") and the scanned card's sheet, says it as an estimate: "In under 1% of
  white decks; estimate 49 from what it plays like, Open the Armory (Strong)." (or "from cards of
  its kind" when no look-alike is close enough to name). A card out 16 weeks or more with no
  EDHREC rank still gets no row, so no estimate either. Added 8 Dec 2026 (`card-rating-v3`), after
  a review found Kang the Conqueror, Baxter Building and Alicia Masters, Skilled Sculptor (5.4
  months out) without one: on production that day 862 rated cards were under six months out with
  no estimate.

### Card Kingdom is buying it

Bryan, 6 Dec 2026, on Federation Resupply: "it is in the list of cards that card kingdom is buying
btw so that might be a good signal". Since 27 Dec 2026 (`card-rating-v5`) the reason of a card under
six months out, or not out yet, ends with it: "6 weeks out and 29th of Star Trek's 462 by EDHREC
rank; cards at its rank and age ended near #6,725; plays like Open the Armory (Strong). Card Kingdom
is buying it, for up to $2.30 (Dec 27, 2026)."

- **A reason, not a number.** The rating, tier and Looks playable never read it. The plan measured
  it ("Card Kingdom's buylist"): it follows demand about as well as the market price, which is in
  the rating already, and whether it sees ahead of the EDHREC rank came out mixed.
- **The offer** is the store's best for a nonfoil copy of any of the card's paper printings (not
  gold-bordered or other memorabilia), from the buylist Yama reads daily through MTGJSON
  (`rating::load_offers`), with the day it was read. Nonfoil only, as the plan measured it: on 27 Dec
  2026 it was buying 362 of the 819 cards under 16 weeks out in nonfoil, and 51 more only in foil,
  mostly bulk. There is no bar on the amount: a store buying a card at all was most of the signal,
  and the price shows how much it means.
- **Saying nothing means Yama has no offer on file**, never "$0" and never "isn't buying it": the
  store may not have listed the set yet (it bought none of the 19 Oct 2026 set for three weeks). A
  list last read over a week ago is left out too.
- It is what the store was paying for near-mint copies that day, not a quote.

## In its theme's decks

Bryan, 28 Dec 2026: "I really want to expand the level of cards that we use and index too". A card
made for one kind of deck looks weak when it is read against every deck of its colors: Elvish
Archdruid goes in few green decks and in nearly every Elf deck. Since `card-rating-v6` a card can
also have a **theme rating**: the same rating, with its play share read partly against how often
its theme's decks are played (`server/src/rating/theme.rs`).

- **Themes come from the commanders.** Each of the public commander records' commanders lends its
  games to the role tags Scryfall gives it (a commander tagged `typal-elf` is an Elf deck), so a
  theme's share is the share of reported games, in the card's colors, whose commander carries the
  tag. 29 tags that describe a card and not a deck (draw, removal, a body with a keyword) are left
  out (`NOT_A_DECK`).
- **The lift** is 0.3 × log10(the card's color share / its theme's share), with 0.4% of games added
  to the theme so a rare one can't lift without limit, and never more than reading the card as
  played by all of them. A card with several themes is read in the broadest.
- **Beside the rating, never in it.** The rating, tier, mark and sort don't read it. The reason says
  it when it is 50 or more and at least 5 points over the card's own: "In about 1 in 20 green
  decks. Rates 62 in Elf decks."
- **Why beside:** it finds what Bryan's plans add better than the rating alone and does worse on
  cEDH and Game Changers, where a card has to be good in any deck ("Checked again, 28 December
  2026").

## How alike two cards are

`server/src/rating/alike.rs`, redone 28 Dec 2026. Closeness runs from 0 to 1 and is half role tags,
half Oracle text:

- **Role tags** are Scryfall's `oracle_tags` bulk file, read daily with the oracle file into
  `card_tags` (migration 0114). Since v6 each tag brings the broader tags above it
  (`card_tag_parents`, migration 0132), so a card tagged `tutor-equipment` also counts as a tutor.
  Tags that don't say what a card does (its cycle, its art or name, its errata: `FAMILIES_OUT`, 20
  families, 2,011 of 4,613 tags) are left out. A card without tags is compared by text alone.
- **Text** is runs of one to three words, after writing `~` for the card's own name, dropping
  reminder text and writing colored mana as `{c}`; the card types and a few subtypes (Equipment,
  Aura, Vehicle, Spacecraft, Saga) count three times over.
- Both halves weigh a feature by how rare it is (TF-IDF), a tag by the square root of that: a card's
  main job is often a common tag ("removal-creature"), which full weight would put behind a rare side
  one. They are cosines in which the other card's
  length counts by its square root only, so a card that does the same thing and something more isn't
  pushed far down for the something.
- Times e^(−0.2 × the difference in mana value), and times 0.7 for another card type (an instant and
  a sorcery count as one).

## The estimate

What the established cards that play most like a card rate, and cards of its kind
(`server/src/rating/estimate.rs`, a port of the plan's `near.py`; "New cards: rated by what they
play like"), for every card not out yet and every card with a row under six months out.
Established means first printed two years or more before today.

- **Closeness** is as above ("How alike two cards are").
- **Its kind's rating:** the average of established cards of the same main type, mana value (6
  and up together) and rarest printing, pulled toward the average of all of them as if each kind
  had five more cards at it.
- **Its look-alikes' rating:** the ten closest, each weighted by closeness to the fourth power,
  plus its kind at a weight of 0.02.
- **Estimate** = half its look-alikes' rating + half its kind's. Its closest three established
  cards are kept with it, and the closest is named when it is 0.3 or closer.

It can't see what the words don't say (costs inside the text, drawbacks, conditions such as
Federation or Borg), a new kind of card has no look-alikes and gets its kind's average, and
Scryfall's role tags arrive days after release, so text carries the closeness alone until then.

## Cards like this one

Bryan, 28 Dec 2026: "especially when a card is very similar or equivalent, especially for the deck".
`server/src/similar.rs` answers two questions from the same closeness ("How alike two cards are"),
each with the cards you have a free copy of first and the rest after them:

- **What does the same job as this card?** (`GET /api/cards/{id}/similar`.) Every Commander card
  0.25 close or more, ordered by closeness × (0.25 + rating / 100)^(2 × (1 − closeness)): closeness
  finds the cards that do the job, and the rating says which do it well, and says less the closer
  they are. A card with the same words, colors, cost, type and size under another name (Llanowar Elves and
  Elvish Mystic) comes first and is marked. With a deck of yours, only cards in its colors that it
  doesn't have.
- **What would fit this deck?** (`GET /api/decks/{id}/fits`.) A card's rating, plus 50 points for
  each tenfold more it has of what the deck is about ("What would fit this deck?", below). Only cards
  in the deck's colors that it doesn't have, and no lands: which lands a deck wants is a matter of
  its colors.

Both read the closeness a little differently from the estimate (`Alike::for_swaps`):

- **What a card does counts for more than how.** 46 of Scryfall's tags say how a card does its job
  and not what the job is: what it costs, what it gives away, how it's worded or scales (`HOW`,
  with every `scales-with-` and `donate-` tag). They count a quarter. Without that, Swords to
  Plowshares was closer to Nature's Claim, which also gains its target's controller life, than to
  Path to Exile.
- **A card's own job only.** A removal spell that hands over a land isn't ramp for whoever casts it.
- **For a card**, closeness is 70% tags and 30% text, and a mana value apart costs e^−0.15.

A **free** copy is a real one, not a proxy, that no deck holds: not in a deck's box, a box or binder
a deck is linked to, its swappable spares, or a section inside one of those. It shows on a card's page and sheet, on Edit the list until something is typed, and in
the MCP as `find_similar_cards` (a card, a deck or both).

**Measured** (28 Dec 2026). Two sets of pairs, each split into cards the settings were chosen on and
cards they weren't:

- **Swaps players would name**: 38 groups of cards Commander players treat as swaps for one another
  (cheap creature removal, land ramp, counterspells, free sacrifice outlets), written down from
  general knowledge. On the 19 groups set aside, 39% of a card's group is in its first six and 47%
  in its first twelve, against 31% and 38% with the order first tried (even halves, every tag in
  full, the rating's weight the same however close the cards).
- **StrictlyBetter's better-or-worse pairs** ("Checked again", below): 49% in the first ten, against
  50% with the order first tried and 39% by the closeness before v6. These pairs are near copies,
  often of cards nobody plays, so they say little about which swap is worth making.

**Kept in memory.** Both read one index of every Commander card's words and tags, built from the
card tables on first use and again after the ratings are rebuilt, while the old one still answers.
Card data only: decks and copies are read for each request, for their owner alone.

## What would fit this deck?

Bryan, 30 Dec 2026: "any features that would be nice to make our deck building and suggestions more
accurate". Until 31 Dec a card fitted by its closeness to the five cards of the deck it was most
like. Tested on what people really add to decks, that did no better than the rating alone, so it was
replaced.

**What a deck is about** (`server/src/similar/traits.rs`). A card's traits are its role tags (what it
does, not how), the words of its type line and its keywords. A trait stands out when more of the
deck has it than usual, where usual is the larger of its share of all nonland cards and its average
share of the stock precons. The second matters: against all cards alone, every deck looked built
around mana rocks, because every deck has some. With n nonland cards (a commander counts three
times), k of them with the trait, and u its usual share:

- lift = ln((k + 10u) / (n + 10) / u), never under 0, and 0 when k is under 2;
- weight = √k × lift²;
- a card's score = the weights of its traits, over the square root of how many it has (at least 3);
- points = rating + 50 × log10(score ÷ the score 1% of the deck's possible cards beat + 0.03).

**What is shown with it.**

- Why: the two traits it shares that stand out most and have words a player would use, with how many
  of the deck's cards have them. A tag without such words still counts, and isn't said.
- Yours: cards you have a free copy of, from the first 400 in the order.
- Strong in most decks: the best rated of the rest. The order above puts the deck first, so these no
  longer come up by themselves.
- No Game Changer that would take the deck past its bracket: the one you gave it, else the least its
  own Game Changers allow. A deck with none and no bracket is offered none.
- A price limit, if you choose one, on the cheapest paper printing's market price. A card with no
  price is left out then, because it can't be told. Your free copies always show.

**Measured** (31 Dec 2026, `yama-server deck-fits-eval --guides DIR --lists DIR`). The share of the
cards added to a deck that are among the first 10, 30 and 100 it would be offered, each deck counting
the same:

| Order | Guides: 10, 30, 100 | Bryan's plans: 10, 30, 100 |
|---|---|---|
| EDHREC rank | 3.6%, 6.0%, 13.7% | 6.2%, 25.7%, 45.9% |
| Rating | 2.5%, 5.3%, 14.5% | 17.6%, 28.2%, 43.4% |
| Closest five cards (before) | 1.4%, 5.2%, 18.7% | 11.5%, 24.8%, 49.0% |
| What fits (now) | 9.2%, 17.8%, 33.5% | 8.8%, 17.4%, 32.5% |
| Two that fit to one strong anywhere | 7.5%, 15.3%, 31.4% | 12.8%, 28.8%, 51.3% |
| What fits, as offered | 9.6%, 17.3%, 33.2% | 7.8%, 16.4%, 31.0% |
| Two to one, as offered | 7.4%, 14.9%, 32.4% | 11.5%, 24.8%, 47.9% |

**As offered** leaves out the Game Changers a deck's bracket has no room for, as the page does, and
still counts the ones that were added as missed: a guide's deck by its own Game Changers, a plan's as
Bracket 4 where that is what it was for. The other rows are of every card, so they compare alike. Two
to one is what a reader of both lists would see; the page shows them apart.

- **Guides** are what published upgrade guides add to 25 precons (792 cards), as collected in
  [dan-blanchard/mtg-skills](https://github.com/dan-blanchard/mtg-skills) (0BSD,
  `docs/plans/precon-audit`, at aa2e7ff). Only cards out by the day a guide was written count. The
  settings were compared on two halves of the 25, and the chosen ones did about as well on each
  (18.9% and 16.1% in the first 30, in the prototype).
- **Bryan's plans** (20 decks, 587 cards) were made with Yama's rating in hand, so they favor it and
  can't fairly judge a change away from it. That is why the staples are shown as well: the two lists
  together find about as much of the plans as the old order did, and three times as much of the guides.
- **Tried and dropped**: the rules text's words, closeness to the commander or to the five nearest
  cards on top, what similar precons play, and a heavier commander. None helped both halves.

It reads words, not games. It can't tell a card a deck lacks from one it has enough of, and guides
agree with each other only in part, so a card missing from them isn't wrong.

## What could come out?

`GET /api/decks/{id}/jobs` (`server/src/similar/cuts.rs`), for the owner's own deck. It answers two
things the list of adds can't: what the deck already has enough of, and which card makes the room.

**What the cards do.** Lands, by quantity, and nonland cards by Scryfall's role tags: `ramp` (or
"{T}: Add" on the front, which Scryfall leaves untagged on Arcane Signet), `draw`, `spot-removal`
that isn't also a `sweeper`, `sweeper`, and `protection`. One card can do two jobs. Beside each is the
range from the 25th to the 75th percentile of decks with the same color identity, from
[Playgroup.gg's deck template](https://playgroup.gg/commander/deck-template) (355,898 decks, read
30 Dec 2026, CC BY 4.0, credited where it shows). Playgroup.gg counts from the same tags, and stock
precons counted this way sit close to its middle numbers. A list under 95 cards isn't held to them.

**What could come out.** For each nonland card but the commander, the deck's traits are read again
without that card, and

- points = rating + 20 × log10(score ÷ the score a tenth of the deck's cards beat + 0.03),

lowest first, ten at most. A card of a combo the deck has stays: one in Yama's weekly copy of
Commander Spellbook's combos, which needs no check of the deck, or one its last check found. So does
a card with no rating to go by. Each says one reason: it shares little with the deck and does
none of those jobs, nor finds or counters anything; the deck has more of its job than usual; or how
many of the deck's other cards are rated higher.

**Measured** (31 Dec 2026, the same command and files as above): of the first ten offered, the share
people really cut, against what any ten would find. Pieces of combos a deck had are left out of both,
as they are on the page.

| Order | Guides (24 decks, 492 cuts) | Bryan's plans (20 decks, 565 cuts) |
|---|---|---|
| By chance | 34.1% | 47.2% |
| Lowest rating | 54.6% | 69.0% |
| What could come out | 60.8% | 76.5% |

- The weight of 20 was the best of 10, 20, 35 and 50 on these same decks, so expect a little less.
- **Tried and dropped**: a penalty for a job the deck has more of than usual, which neither helped nor
  hurt, so it is a reason and doesn't move a card; closeness to the deck's five nearest cards; mana
  value; a bonus for doing a basic job; and offering every card with little in common and no basic job,
  which past the first ten were cut no more often than chance.
- Pushing adds that fill a job the deck is short of found no more of the guides' cards. A shortage is
  shown for the player to weigh.

## Where it shows

- **Every card list**: a small mark beside the card, with three bars filled to its tier (Top three,
  Strong two, Playable one), its rating and its EDHREC rank (`web/src/components/RatingMark.tsx`).
  Card search results (which also sort by Rating), collection rows and pictures (and By rating),
  deck lists (the list view, and a Rating column in the table).
- **The card page and the scanned card's sheet** spell the tier out and say why in one sentence
  ("In about a quarter of blue decks."; a second when Card Kingdom is buying a card under six months
  out), with Scryfall, Commander Spellbook and the commander
  records credited and linked. The card page's "?" says how it's made and lists the card's own
  inputs. A rated card under six months out is marked "Still settling", and its reason gives its
  estimate as one.
- **The scanner**: the tray's tags (on the newest card) and the scan result read the offline card
  list, with no request per card: Top, Strong or Playable in place of Staple and Played, Looks
  playable, Not out yet, and GC.
- **MCP**: `search_cards` and `list_collection_cards` give `rating`, `tier`, `rating_status`,
  `rating_why`, the EDHREC rank and, for new cards, `looks_playable` and `weeks_out` (for a card
  not out yet, `releases_on`; for one not out yet or under six months out, `estimate`), and sort
  by `rating`. `get_cards` adds a rating line with the card's inputs, its estimate and its closest
  established cards.

## The table

`card_ratings` (migration 0113, `server/src/rating/`) is derived: rebuilt whole in one transaction
after each Scryfall card, price or role-tag import, after each Commander Spellbook import, and at
startup when it's over a day old or was written by another method (1.5 s for 32,600 rows on a
debug build without the estimate, 6.7 s with it; the estimate's text work runs off the server's
request threads). `yama-server card-ratings` rebuilds it by hand. Public card data only; no account
appears. One row per card it rates:

| Column | Meaning |
|---|---|
| `oracle_id` | The card. |
| `status` | `rated` (out 16 weeks or more), `new` (under 16 weeks, its rank read for its age), `unranked` (new, no rank yet), `prerelease` (not out yet). |
| `rating`, `tier` | 0–100 and `top`, `strong` or `playable` (NULL under 55); NULL rating while unranked or not out. |
| `edhrec_rank`, `read_rank` | Scryfall's rank, and the rank the play share was read from (the same, or a new card's predicted final rank). |
| `play_share`, `color_share`, `age_share` | The play share (0–1) and the two shares under it. |
| `price_usd`, `price_date` | The price read and its day; NULL is no price, never 0. |
| `combos`, `precon_printings`, `land` | The other inputs. `combos` counts popular combos since `card-rating-v4`, two-card combos before. |
| `play_term`, `price_term`, `combo_term`, `precon_term`, `land_term` | The index's terms; their sum is the index. |
| `first_printed`, `weeks_out` | First paper printing and weeks since, as of `computed_at`. |
| `set_name`, `set_place`, `set_size` | A new card's place in its release. |
| `looks_playable`, `provisional` | The two marks, 0 or 1. |
| `why` | The sentence saying why, and Card Kingdom's offer when there is one. |
| `mark` | What lists show, as JSON. |
| `estimate`, `looks_like` | For a card with a row under six months out, or not out yet: the look-alike estimate (0–100), and its three closest established cards as JSON (`oracle_id`, `name`, `closeness`, `rating`). Past 16 weeks it stands beside the rating and doesn't feed it. |
| `ck_offer_usd`, `ck_offer_date` | For a card under six months out, or not out yet: Card Kingdom's best buylist offer for a nonfoil copy and the day it was read (migration 0131). NULL is no offer on file, never 0. Said in `why`; feeds nothing. |
| `theme`, `theme_rating` | The theme it is read in, as Scryfall's role tag, and what it rates there (0–100, migration 0132); NULL when no theme raises it. Said in `why` when it is 50 or more and 5 over the rating; feeds nothing. |
| `method`, `computed_at` | The formula (`card-rating-v2` with the estimate; `card-rating-v3` since it covers six months; `card-rating-v4` since it counts popular combos; `card-rating-v5` since its reason has Card Kingdom's offer, ratings unchanged; `card-rating-v6` since closeness was redone and the theme rating came, which moves the estimate and, through it, new cards' ratings) and when the row was written. |

Bump `rating::METHOD` whenever a number changes, and run the checks before and after.

## Measured

`yama-server card-rating-eval [--lists DIR] [--cedh FILE] [--json]` rates every card in memory, as
the rebuild would today, and writes nothing. `--lists` takes `commander-decks/decks/compare`;
`--cedh` a JSON object of card name to cEDH play share (Yama stores none). On a copy of production
of 8 Dec 2026 (32,584 cards rated: Top 480, Strong 1,122, Playable 2,835; 821 new cards, 28 Looks
playable; 17 not out yet; color share from 5.1 million games of commander records):

| Card | EDHREC rank | Price | Rating | The plan (23 Nov) |
|---|---|---|---|---|
| Rhystic Study | 46 | $61.99 | 100.0 | 100 |
| Eladamri's Call | 789 | $11.16 | 89.0 | 89 |
| Sol Ring | 1 | $1.21 | 88.8 | 89 |
| Assassin's Trophy | 121 | $1.25 | 85.1 | 85 |
| Culling the Weak | 486 | $10.21 | 84.4 | 83 |
| Cultivate | 20 | $0.37 | 77.8 | 78 |
| Command Tower | 2 | $0.23 | 75.3 | 75 |
| Path of Ancestry | 15 | $0.22 | 67.8 | 67.8 |
| Commander's Sphere | 58 | $0.20 | 66.7 | 67 |
| Murder | 920 | $0.10 | 61.6 | 62 |
| The Tabernacle at Pendrell Vale | 8,771 | $3,619.50 | 58.0 | 58 |
| Batterskull | 5,116 | $3.30 | 53.3 | 54 |

Every card is within a point of the plan's figure but Culling the Weak (84.4 against 83), whose
cheapest price rose from $8.03 to $10.21. The two differences the plan expected don't touch these
cards: the color shares from the server's records (5.14 million games on 8 Dec) match the 23 Nov
figures to the third decimal, and their two-card combo counts are the prototype's (Yama's
Spellbook import keeps fewer combos overall, 3,955 two-card ones). What moved is their ranks and
prices since 23 Nov. On the prototype's own inputs the formula gives its ratings to within 0.01
(`rating/tests.rs`).

| Check | Cards | EDHREC rank | Rating | The plan |
|---|---|---|---|---|
| Cards the plans add against the cards they cut | 386 / 608 | 0.76 | 0.88 | 0.76, 0.88 |
| Added only for Bracket 4 against only for Bracket 2 | 104 / 84 | 0.69 | 0.87 | 0.69, 0.87 |
| Stock cards kept against stock cards cut, nonland | 336 / 267 | 0.59 | 0.64 | 0.59, 0.63 |
| Game Changers against the rest of the top 5,000 | 53 / 4,941 | 0.76 | 0.90 | 0.76, 0.89 |
| cEDH 10% or more against under 1% (the prototype's EDHTop16 figures) | 230 / 6,215 | 0.90 | 0.93 | 0.91, 0.93 |
| cEDH 3% or more against under 1% | 512 / 6,215 | 0.80 | 0.83 | 0.81, 0.83 |

The look-alike estimate, with Scryfall's role tags of 8 Dec 2026 (36,575 tagged cards): rank
correlation with each card's own rating, then how often a Playable card scores above one that
isn't, against the plan's.

| Check | Cards (Playable) | Its kind | Look-alikes | Estimate | The plan's estimate |
|---|---|---|---|---|---|
| A. Every fourth established card, rated from the others | 7,031 (916) | 0.56, 0.84 | 0.73, 0.87 | 0.75, 0.90 | 0.75, 0.90 |
| B. First printed 6 to 18 months ago, rated only from cards two years older | 2,197 (410) | 0.62, 0.82 | 0.65, 0.83 | 0.71, 0.86 | 0.70, 0.85 |

In A each card's kind's average leaves the card out, as its look-alikes do (the prototype let it
count in its own kind, which flattered its kind column by 0.02 and moved the estimate under 0.01).

With the estimate in the new-card lines, Federation Resupply (3.6 weeks out, #15,762, estimate 49)
reads as about #6,400 (the plan had #6,649 on 6 Dec at #15,961) and is 41st of Star Trek's 462;
Deep Space 9 reads as about #2,300 and Looks playable; 36 new cards Look playable. Of the 17 cards
not out yet, Abyssal Lotus is estimated 64 from Lion's Eye Diamond.

### Checked again, 23 December 2026

Bryan: "Let's double check all of our card power rankings and ensure the power system is legit. It
did do a good job of identifying cards like squirrel girl, being part of a combo is also probably
good sognal". Read from production's card tables that day; the figures above this heading are the
8 December ones.

- **The arithmetic is right.** All 32,586 ratings, worked out again from the raw cards, printings,
  prices and combos outside Yama's code, came within 0.05 (the rounding).
- **Combos are a signal, but the count was the wrong one.** Until `card-rating-v4` the term was 0.2 ×
  log10(1 + every two-card combo on file). Its biggest winner was Mirror-Mad Phantasm: 87 two-card
  combos, none in 1,000 decks, worth 7.8 points. Ashnod's Altar got 2.8 for its four, and nothing
  for the 184 popular combos of three cards it is in. Fitted beside a count of combos 1,000 decks
  run, the old count's weight was zero or less on every check. Any bar from 300 to 3,000 decks does
  about as well, and so does a weight of 0.4.

| Check | Cards | EDHREC rank | v3 | v4 |
|---|---|---|---|---|
| Cards the plans add against the cards they cut | 386 / 608 | 0.761 | 0.876 | 0.881 |
| Added in the Bracket 4 list and not the Bracket 2, against the reverse | 104 / 84 | 0.694 | 0.872 | 0.889 |
| Stock cards kept against stock cards cut, nonland | 336 / 267 | 0.587 | 0.641 | 0.647 |
| Game Changers against the rest of the top 5,000 | 59 / 4,934 | 0.796 | 0.904 | 0.903 |
| cEDH 10% or more against under 1% or not listed (EDHTop16's staples page, read 23 Dec, not stored) | 230 / 6,210 | 0.897 | 0.923 | 0.924 |
| cEDH 3% or more against under 1% or not listed | 512 / 6,210 | 0.806 | 0.834 | 0.837 |

  These compare the score before it is rounded and capped at 100. The gains are small, and the same
  checks chose the bar and the weight. A weak outside hint: in all 11 archived Scryfall files from
  October 2022 to January 2026, established cards in more combos of two or three cards went on to
  climb a little more than others of their rank, price and age (partial rank correlation 0.02 to
  0.05). That count took combos of any popularity whose cards were all out by the file's date. It
  isn't the count v4 uses: how many decks run a combo is only known as of today, so a card that rose
  would have earned its popular combos by rising. It is still today's list of combos, and people
  write up combos for cards that caught on, so it doesn't prove combos predict a climb. The popular
  count also overlaps with play share, since both come from EDHREC decks.

| Card | v3 | v4 | Popular combos |
|---|---|---|---|
| Ashnod's Altar | 90.4 | 100.0 | 184 |
| Viscera Seer | 68.9 | 79.3 | 54 |
| Gravecrawler | 66.4 | 75.6 | 54 |
| The Unbeatable Squirrel Girl | 69.3 | 75.8 | 35 |
| Thassa's Oracle | 93.2 | 95.0 | 11 |
| Mirror-Mad Phantasm | 38.4 | 30.6 | 0 |

- **The age share holds.** On those files, cards in the top 10,000 went on to gain about what it
  allows, against older cards of their rank: 9 to 10 points against its 12 at 4 to 5½ months, 7
  against 8 at 5½ to 8, 4 to 5 against 5 at 8 to 12. It runs two to three points high until about
  5½ months. Left as it is.
- **Left alone.** A heavier precon term (0.4) lifts the plans' checks by up to 0.014, but the cards
  they cut are precon cards, so that is circular; on cEDH it adds 0.002. A lighter price term helps
  cEDH and hurts Game Changers.
- **Still demand, not strength.** Playgroup.gg's staples and role pages give a win-rate lift for
  350 cards, but they list cards because their lift is high, so they can't check a rating.
  An unbiased win rate per card is still the missing test.

### Checked again, 28 December 2026

Bryan: "Let's take another pass at the card power thing ... do some deeper research this time on how
to rank the cards. Make sure we're doing it correctly", and "I really want to expand the level of
cards that we use and index too, especially when a card is very similar or equivalent, especially for
the deck." Measured on production's card tables of 28 Dec 2026, archived Scryfall and TCGplayer
files, and Bryan's own plans. What came of it:

**The rating's formula stands.** Nothing tried ranks cards better on every check.

- **Win rates can't do it yet.** The largest public set found (Playgroup.gg's Game Changers page,
  167,426 games with lists) can't tell 32 of those 58 cards from no effect at 95%, and those are the
  strongest cards in the format with the most games. No open set of casual Commander lists with
  results was found.
- **Price belongs in it.** In ten archived files a card's price foretold where its EDHREC rank went
  next, with the rank of the day held fixed (partial rank correlation 0.05 to 0.30).
- **Established cards don't climb much.** Of cards out two years or more at 35 to 40, about 2% were at
  45 or more by the next file, and at 40 to 45 about 5%. Of new cards read under 35 at 3 to 16 weeks,
  about 1% are at 45 now, against 6% from 35 to 40, 25% from 40 to 45, 53% from 45 to 50 and 88% from
  50 to 60 (5,115 readings).

**A card in its theme's decks.** On the plans' lists, how often a card they add scores above one they
cut:

| Check | Cards | Rating | The better of its rating and its theme's |
|---|---|---|---|
| Cards the plans add against the cards they cut | 386 / 608 | 0.881 | 0.903 |
| Added in the Bracket 4 list and not the Bracket 2, against the reverse | 104 / 84 | 0.890 | 0.903 |
| Stock cards kept against stock cards cut, nonland | 336 / 267 | 0.649 | 0.668 |
| Game Changers against the rest of the top 5,000 | 59 / 4,934 | 0.905 | 0.892 |

Drawing decks again at random, nonland cards only, the gain on the first check was 0.013 (95%
interval 0.008 to 0.019). It costs Game Changers, so it stands beside the rating. 2,944 cards say one.

**How alike two cards are** was checked against pairs people made: StrictlyBetter's better-or-worse
pairs voted on by players, and Draftsim's lists of alternatives. Share of a card's pairs found in its
ten closest, and the mean of 1 / the first one's place:

| Check | v5's closeness | v6's |
|---|---|---|
| StrictlyBetter, 500 cards the settings weren't chosen on | 39%, 0.28 | 49%, 0.34 |
| The same, ordered by closeness × (0.25 + rating / 100)^0.6 | | 51%, 0.38 |

A small text-embedding model (bge-small-en) read alone was worse than either. For the estimate the new
closeness makes little difference: over 2,449 cards 6 to 18 months out its rank correlation went from
0.685 to 0.693, how often a Playable card scores above another from 0.863 to 0.857, and its mean error
from 12.1 points to 11.4.

StrictlyBetter (strictlybetter.eu) and Draftsim were read to measure with; Yama stores nothing from
either.
