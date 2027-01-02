# What Yama does today

The detail behind the short list in the [README](../README.md): every area of the app and what
works in it now. [ARCHITECTURE.md](../ARCHITECTURE.md) explains how it is built and why. When a
feature ships or changes, update its entry here.

Online play is in alpha: expect bugs and slow turns.

- [Navigation](#navigation)
- [Accounts, sign-in and sharing](#accounts-sign-in-and-sharing)
- [Cards and prices](#cards-and-prices)
- [Collection](#collection)
- [Decks and plans](#decks-and-plans)
- [Game night](#game-night)
- [Online play](#online-play)
- [Lab and evidence](#lab-and-evidence)
- [Assistants (MCP)](#assistants-mcp)

## Navigation

Home (`/`, where the wordmark goes) is where Yama opens. Signed out it says what Yama is and
lists what works without an account: checking a deck, the life counter, a game against the
computer, precons, commanders and card search. Signed in it puts a life counter game in progress on top, then
starting a game, your four most recently changed decks and the latest three games you played
in. A table you follow from another device and your playgroup's shared tables show there too.
Until they are done, a Start here list sits on top: add a deck, bring your collection, start or
join a playgroup, play a game. Each is ticked from the account's own data; "Hide this list" is
remembered on the device.
Opening Yama with a life counter game touched in the last 12 hours goes straight to that game.
The life counter's setup is at `/play/table` (it was `/`; `/table` redirects there).

Since 21 Nov 2026: a page opened by a link starts at its top (Back still returns to where you were, and a deck's tabs or a search's filters don't jump); each page names the browser tab ("Decks | Yama", a deck's, card's or precon's own name); the app's footer carries About, Help, Privacy and Terms; a link to a deck, game, precon or profile that isn't there says "Not here" with a way home instead of an error and a retry; every page head has the bug-report button; and when the server doesn't answer the page says so once, with Try again.

Five tabs: Play (the life counter, online play, watching, game history), Decks (your decks,
precons, commanders), Cards, Collection (your cards, your wish list, trading with a friend) and Playgroup. A
laptop has them in a left rail under the wordmark, which goes home, with you at the foot; a phone
has a top bar (wordmark, search, you) and five tabs along the bottom, with Scan in Cards' place
(since 22 Nov 2026: `/scan` opens the collection's scanner at once; card search is the top bar's
magnifier). A tab with more than
one page lists them under it in the laptop's rail while you are in that tab (since 27 Dec 2026; a
deck's page keeps them too), and in a strip above the page on a phone or beside the slim rail. You (your avatar) opens your public profile,
Sharing settings, Settings, connecting an assistant, What's new, help and the admin area.
Workshop is a heading in the laptop's rail with three tabs of its own (since 27 Dec 2026): Plans
(all plans, Get the cards, Swap cards, Checklists), Print (projects, custom cards, the print log)
and Simulations (Lab runs, Try a change, Compare decks, datasets); Mythic Tools is under Playgroup
there. On a phone Workshop is a row on the You page, with all of those pages in one strip. It shows with Advanced on (You,
Settings): on by itself for admins, power users and an account that already has a plan, a lab
run, a Mythic link or a wish, off for everyone else until they turn it on. It hides navigation
only; the pages still open by link. Every older address still opens its page
(`web/src/nav.tsx`). The public pages (precons, commanders, shared decks and profiles, About,
Privacy, Terms, the assistant guide and the sign-in page) carry the same frame: the five tabs
as a row of words on a laptop and along the bottom on a phone, with You where the app has your
avatar, and the Decks pages listed under the header of the precon and commander reference.

Since 7 Dec 2026 (Bryan: "we don't always need the nav for the app shown in full glory ... It's
meant to be more full-page") the laptop rail folds to a slim column of icons: the button beside
the wordmark (Collapse sidebar, then Expand sidebar under the mark) switches it. Slim, each tab,
the bug and your avatar are named in a tooltip beside the rail, your avatar shows your initials
with a dot for the sync status, and the page takes the room. The device remembers the choice. A
workspace page, one that wants the whole window (for now a print project's builder), opens with
the rail slim until you choose, and has no column cap. A phone keeps its bottom tab bar either way.

## Accounts, sign-in and sharing

### Sign-in

Google ID tokens with an invite list, or open to any verified Google account with `YAMA_OPEN_SIGNUP=1` (an account gets the standard allowance, and an invite gives the larger one; see [deploy/README.md](../deploy/README.md#open-sign-up-anyone-with-a-google-account)). Password accounts only from the command line. Sign-in, searches, join codes, imports and new games are rate-limited; admins can disable or delete an account in the admin area (`/admin`), or disable one with `user disable`. Email-only dev login for local use.

### Signed out

Yama opens on Home with its full navigation: the life counter and card search work without an
account, and pages that keep someone's own data (decks, collection, playgroup, the Lab) ask them
to sign in where the page would be. Check a deck (`/check`) takes a pasted list or a text file
from anyone and shows what the deck page shows about a list: Commander legality, what bracket it
plays like and the least the card rules allow, Game Changers, the power level, stats, sample
hands and dated market value. The list is kept in the browser only and is still there on the
next visit; the server keeps neither the list nor the result and sends it to no other service, so combos (Commander
Spellbook) come once it is saved. Saving makes it an ordinary deck: signed in, the page asks who can see it and saves when Save is pressed; signing in saves nothing by itself. The sign-in page (`/signin`) highlights the public precon
reference and MCP guide, explains what an account adds, and keeps Google sign-in directly
accessible. OAuth and private links use a focused sign-in view.

Since 21 Nov 2026: on a phone the sign-in page leads with its form; the install offer shows on Home only, as a secondary button; a guest's life counter setup carries one quiet line about signing in instead of a banner, and lists the games saved on the device; deleting an account lands on Home with a line saying it was deleted; and the header of the server-drawn public pages ends with Open Yama (it said You, which a stranger read as theirs).

### Profile and sharing

You (your avatar) opens your public profile, Sharing settings and account settings.

Since 21 Nov 2026: Sharing settings checks a handle as it is typed and shows a refused one beside the field; the wish list has one name everywhere, its page says what friends see when sharing is on (the list plus the cards your decks and plans still need) with a link to the public page, and Trade with a friend shows your handle, the three steps both people take, and a plain line for a handle nobody has.

Sharing settings (under You) brings together your public profile, shared decks and alternate
configurations, shared plans (groups of builds), copyable links and the account-wide switches;
each deck and plan has its own Share control. Trading with a friend is under Collection. A shared deck or collection never shows account details, prices paid,
notes, containers, proxies, planner plans or games.

Decks are public by default: an account starts its new decks
Public (on the profile once it has a handle; a public deck can be listed in Browse and found by
search engines). Adding a deck asks who can
see it (Public, Link only or Private) on the save step. The choice starts as the account's
setting and is remembered for the next deck; each deck's Share button says who can see it and
changes it afterwards. Since 29 Dec 2026 an admin can also change it from the server's command line, for
one deck or all of an account's (`yama-server deck share`), and set the account's handle and name
(`yama-server user profile`; [development.md](development.md#server-commands)). Check a deck's save has the same choice. A deck made without that step (copied from a precon, a Mythic Tools deck
import, an assistant's staged deck) says what it starts as first; one Yama makes from a collection
box or a plan's list always starts Private. A first public deck asks for a handle (on the save step and
in the deck's Share sheet). Without one the deck is public by link; it joins the profile once a
handle is chosen.

Since 30 Dec 2026 that includes accounts from before November 12, 2026, unless the account had
answered the question below or chosen Link only. One that already had public decks, or chose Link
only, is asked once, on its Decks page: "Yama decks are now
public by default. Make yours public?" It chooses what new decks start as (Public, Link only or
Private) and whether its existing decks change; none changes unless it says so, and until it
answers its public decks stay on its profile only.

A shared deck (`/d/<token>`) and a profile (`/u/<handle>`) are drawn by the app since 30 Dec 2026,
with the deck page's own hero, card views and Stats tab, so they look like your own decks. A shared
deck has Save a copy, Copy link, its other lists in a picker, a sample hand, Export and Report; its
owner gets Open your deck. A profile has search, colors, bracket and sort once it holds eight decks.
Neither needs an account. With JavaScript off, and for search engines, the server's own page is in
the document. The pages the server still draws (precons, commanders, shared notes, collections, the
text pages) have the app's left rail on a laptop.

Every shared deck and profile page has a Report link: anyone can tell Yama's moderator what is
wrong with it, without an account, and nothing about the sender is kept. In Admin, Moderation, an
admin dismisses a report or takes the deck down with a reason; a deck taken down is private, with
its configurations, and cannot be shared again until an admin restores it. Its owner is told why
when they try to share it. Public pages mask a
short list of slurs in deck names and descriptions, refuse them in handles, and show links in a
public deck's name and description as "[link removed]".

A deck that is listed publicly (public, with a handle, on an account that has taken on
public-by-default) may be indexed by search engines: its page drops `noindex`, names its own
address as canonical, and is in `/sitemap.xml`. Decks shared by link, public decks of accounts
that have not answered the question, profiles, collections, want lists, shared plans and every
download still ask not to be indexed. `/robots.txt` points crawlers at the sitemap and disallows
nothing, so a crawler can read each page's own `noindex`.

Yama moved to [yama.ing](https://yama.ing) on 28 October 2026. Anyone still on the old address
should sync pending changes there before signing in at the new one; installed apps and MCP
connectors need the new URL.

### Install

Installable web app (home screen, offline shell). An Android app, installed from GitHub
(`yama.apk` on the `android-app` release), that updates itself after every production deploy and
reads the scanner's text with ML Kit on the phone ([mobile.md](mobile.md)).

Where to get it (since 21 Nov 2026, Bryan: link the APK so people can install either way): on an
Android phone's browser the install card offers both, Install (the home-screen web app, where the
browser has a prompt) and Get the Android app (the APK download), and shows the app link even in
browsers with no prompt, such as Firefox (pointing to the browser's menu for the web app). Settings has an "Install Yama" row in every browser with
the same choices (on a computer, Copy app link and Download for a phone), and the You page links to it as "Get
the app"; it stays after the card is dismissed.

Which build is running (since 15 Nov 2026, `web/src/version.tsx`): one line at the foot of
Settings on the profile page and in Scan settings, such as "Yama app 0.2.100 (100), web 6389543,
built Nov 15, 2026". The app part is the installed APK's version; the web part is the commit the
web build was made from (`VITE_APP_BUILD` for the app, `YAMA_GIT_SHA` from the deploy for the
site, Git for a local build) and the build date.

Updating the Android app from inside it (15 Nov 2026, Bryan: there's no Play Store release soon,
so know about a new APK while the app is open and install it there; nothing checks while Yama is
closed, and there are no system notifications). A new APK brings the banner "A new version of the
Yama app is ready: 0.2.N." with a one-line what's new and Update. In the Android app, Settings has
a "Yama app" row in place of the foot line: the installed app and web build, "Up to date" (with
when it checked), "Update available: 0.2.N" and its what's new, and Update app or Check for
updates. Both share one check and one install (`web/src/appUpdate.ts`). The first update sends the
person to Android's "Install unknown apps" for Yama; coming back with it allowed carries the
install on without another tap.

### Which build each device runs

The app sends its build on API requests (`X-Yama-Client`, 15 Nov 2026): the Android app its
version name and code, the web build's commit and its native code hash; a browser its web build.
For a signed-in request the server keeps the last build per account and sign-in, with a device
name from the browser ("Pixel 10 Pro (Android 16)", "Chrome on Mac"), when that device first
reported that build and when it was last seen, and logs a line when a device reports a new build.
The account's assistant reads its own devices with the MCP tool `list_devices`; Admin, People
shows each account's most recently seen device and build. At most 20 are kept per account, and
they go with it ([ARCHITECTURE.md](../ARCHITECTURE.md#which-build-each-device-runs-15-november-2026)).

### Bug reports

Anyone signed in can report a bug from the little bug on every page head and dialog head (and
Report a bug at the foot of the laptop rail). The form asks what went wrong; Point at it hides
the form so they can drag a box round the problem, or tap it, and the report keeps the box with
the words, controls and card names inside it, the page's address, the dialog it came from, the
window size, the build and the browser. No screenshot is taken. Admins read, resolve and delete
reports in Admin, Bug reports. Reports are limited to 20 per account a day and go with the
account when it is deleted.

### The design page

Admin, Design (`/admin/design`) draws the colors, type, spacing, corners and every general component with
the app's own code. A new component is added there with the feature that needs it, and it is where a
change to a shared one is checked ([qc/README.md](qc/README.md)).

### What's new

A page listing what has shipped, in plain sentences, with a notice on each device about what shipped since its first visit, until the page is opened (Account settings links to it too).

Since 21 Nov 2026 the page opens with the newest ten entries (or all that are new to the device) and Show older brings twenty more.

## Cards and prices

### Card data

Scryfall bulk import: ~36.5k cards, ~116k printings, daily prices kept by date, rulings, the Game Changer flag. Cards, Commander legality and Game Changer flags refresh daily, so a new set is legal in Yama the day Scryfall marks it; rulings weekly. Images are Scryfall's WebP sizes (JPEG fallback for older files). Mana costs and symbols in rules text ({T}, {2}{G/U}, {W/P}) show as the symbols everywhere a card's cost or text appears, loaded from Scryfall at runtime and kept for offline use once seen; a symbol that can't load shows as its text.

### Card search

Subset of Scryfall syntax (`t:` `o:` `c:` `id<=` `mv` `pow` `f:` `kw:` `is:commander` `is:gamechanger`, `-`, `or`, parentheses; `set:` `a:` `year` `usd<` `is:reserved` and more `is:` values such as `is:partner` and `is:mdfc`; a card with no price never matches a price comparison). The search box suggests card names as you type, and picking one opens the card. Sorts by name, popularity, rating, mana value, color, price or first release. Works offline from a 5 MB card bundle kept on the device, which has no printings or prices: there, searches by set, artist, year and price say they need a connection. A card's price is its default printing's market price; when that printing has none (a set not out yet, or one only on Magic Online), it's the lowest among the card's other real printings, never a gold-bordered or other memorabilia copy no format allows (since 27 Dec 2026; City of Traitors had shown $51.93 for a World Championship copy instead of $556.89). The bundle carries the Reserve List since 8 Dec 2026, so `is:reserved` works offline too once a device has the new copy (one saved before is checked again at once).

Since 21 Nov 2026: no results offers "Did you mean" names and the search syntax; a query the server can't read is explained in a sentence; signed-out typing suggests names (from the public search, after three letters); the sort stays on screen on a phone; and Next opens the new page at its top.

### Card sheet

Oracle text, Commander legality, Game Changer tag, the card's rating with why (since 8 Dec 2026), rulings with dates and sources, printings with market prices and price history. Each printing shows its own picture, which opens full size (as does the card at the top), and adds a copy of that printing in any finish it comes in, the button naming a special foil ("Surge foil"), or a proxy with its art (since 16 Nov 2026; before, +1 and +F buttons with no picture). Which of your decks run the card, and the combos it is part of in them (from each deck's kept Commander Spellbook check; nothing new is sent).

Since 21 Nov 2026: the add buttons read "+ Regular", "+ Foil", "+ Proxy", each add can be undone from its status line, and the main button names the printing it adds; that printing is never one that isn't out yet or has no price when another has. "You own" counts real copies and names proxies apart; In your decks groups a deck's lists on one line and shows five decks until asked for all; a printing's price history opens under its row; and Add to wish list sits beside Add a proxy.

Since 28 Dec 2026: **Cards like this one**, under In your decks: up to 12 cards you have a real copy of that no deck holds, and 12 others, that do the same job by Scryfall's role tags and the rules text, closest and best rated first ([card-rating.md](card-rating.md), "Cards like this one"). A card with the same words, colors, cost, type and size under another name says so. Tapping one opens it in the page's place, and Back returns. Opened from a deck of yours, it lists only cards in the deck's colors that it doesn't have. Signed in and online only.

### Reserve List and printing history

Since 8 Dec 2026 (Bryan: "make sure it's really clear when cards are not going to be printed anymore ... make it really easy to find that sort of information about cards as we're doing it"). A card on Wizards' Reserve List (Scryfall's `reserved` flag; Wizards has promised never to reprint these cards) carries a white mark, the one accent, apart from the amber Game Changer tag: "Reserve List: won't be reprinted" beside the card sheet's Commander legality, and a compact "Reserve List" on card search results, collection rows and pictures, a deck's Pictures, List and Table views (its Stacks say it in each card's label), the scanner's tiles (every tile, under the price; the strip's head names it for the card just added) and the scanned card's sheet. The scanner reads the flag from the card list it keeps on the device, with no request per card.

The card sheet and the scanned card's sheet also show the printing history (`server/src/cards/history.rs`): how many paper printings it has had and in how many sets, the first and the last printed (month and set), and a printing already announced for a later date, with its day. It counts paper printings made for play: not Arena or MTGO, tokens, or Scryfall's memorabilia sets (gold-bordered World Championship decks, Collectors' Edition, 30th Anniversary Edition, art series); an undated printing counts as out. It says what was printed, never "in print" or "out of print", which Scryfall doesn't publish.

The Collection's filters offer Reserve List only, or Not on the Reserve List, once a card in view is on it (a card whose flag isn't loaded passes neither). Card search has a Reserve List example chip (`is:reserved`). The assistants' `search_cards`, `get_cards` and `list_collection_cards` answer with the flag and the history, and `list_collection_cards` filters by `reserved`.
### Card rating

Since 8 Dec 2026 ([card-rating.md](card-rating.md)): every Commander card has a rating from 0 to
100, how much players want it in the decks that can run it, from Scryfall's EDHREC rank and market
prices, the combos decks really run (Commander Spellbook) and the commander records' games by color; Top is
80 and up, Strong 68 and Playable 55, with Game Changer still its own mark. A small mark beside
each card in search results, collection rows and pictures, and deck lists shows three bars filled
to its tier, its rating and its EDHREC rank. The card page and the scanned card's sheet spell the
tier out and say why in a sentence ("In about a quarter of blue decks."), crediting Scryfall,
Commander Spellbook and the commander records; the card page's "?" lists the card's own inputs.
For its first 16 weeks a card's rank is read for its age (where cards of its rank and weeks out
ended in a four-year backtest), with its place in its own release ("41st of Star Trek's 462") and
Looks playable when that reading points into the top 5,000; a card from a set still to come says
"Not released yet" with its date. A card with no rank yet (not out, or just out) gets an estimate
from the established cards it plays most like, by Scryfall's role tags and its rules text, and from
cards of its kind: "Not released yet (Feb 5, 2027); plays like Lion's Eye Diamond (Top), so an
estimate of 64" (since 8 Dec 2026; the role tags are read daily). A rated card keeps that estimate
until it is six months out: past 16 weeks it stands beside the rating without changing it, and its
reason says it as one ("In under 1% of white decks; estimate 49 from what it plays like, Open the
Armory (Strong)."). Since 27 Dec 2026 the reason of a card under six months out also says when Card
Kingdom is buying it, with its best nonfoil offer and the day ("Card Kingdom is buying it, for up to
$2.30 (Dec 27, 2026)."): a store's bet on demand, beside the rating and never in it. Since 28 Dec
2026 a card made for one kind of deck also says what it rates in those decks when that is clearly
more ("Rates 62 in Elf decks."), beside its rating and not in it. Search
and the collection sort by rating, and the MCP card and collection tools return it and sort by it.

### Release calendar

Upcoming sets on the Cards page (Scryfall's `/sets`: release date, type, cards Scryfall has so far). Watch a set; once MTGJSON publishes a watched set's Commander precon lists, the Cards page names each deck and its commander (Collector's Editions under their deck) and starts a Yama deck from the stock list; four weeks after release the list folds away below the calendar. Refreshed daily with `YAMA_AUTO_IMPORT=1`, or `yama-server import-calendar`.

### Prices

Card Kingdom retail and buylist plus Mana Pool listing history via MTGJSON (90-day initial backfill), with individual dated buylist references for matching real copies, without an unverified resale total. Deck singles replacement estimates (with missing-copy counts and date ranges); precon sealed-deck market references via MTGJSON product IDs and TCGCSV, refreshed daily or with `import-deck-prices`. Daily Scryfall snapshots kept by date (`YAMA_AUTO_IMPORT=1`, which also refreshes the release calendar).

Since 8 Dec 2026 a deck's singles have two totals wherever Yama prices a deck, each labelled, dated and with its unpriced copies counted (Bryan: "we say a deck costs $2,000 but it might only cost like $100 if it was cheaper printings"):

| Where | At its printings | At the cheapest printings |
|---|---|---|
| Your deck's page (Value tile, Stats tab, the Cards tab's Table view per card), the Decks list tiles, MCP `get_deck`, `get_deck_analysis` and `compare_decks` for a saved deck | Your real copies one by one, each at its own printing and finish (the deck's box first; a copy counts once in the deck), then the printing the imported list named for the rest | Each card's cheapest eligible nonfoil paper printing (no gold-bordered or other memorabilia copy) |
| A shared deck's page (`/d/...`) | The printing the list names, else the owner's real copies when their collection is shared (as the page shows them) | The same |
| Precons: the Lab's Precons table and page, the public `/precons` page, MCP `get_precon`, the shopping list's sealed products | The box's printings: each card's English printing in the precon's own set with the lowest collector number, in its usual finish (a foil-only face commander as foil) | The same, beside the sealed deck's market price |
| Check a deck (`/check`) and a pasted list in the MCP tools | None: a pasted list is read by name, so it has no printings of its own, and says so | The same |

Copies with no printing of their own (proxies, cards the list names none for, a precon card its set doesn't print) count at their cheapest printing within "at its printings", and the total says how many. Both are TCGplayer market prices via Scryfall (`deck_prices.rs`). A printing's price is its English printing's in the copy's finish (another language's when the English one has none); another finish's price never stands in, condition and language aren't priced, and neither total is a store quote or a buylist offer. The owner's split (real cards you own, proxies, still to get) stays at the cheapest printings.

### Scanner

Camera scanning in Collection: the card is found by its art, and its printing and title are read in the browser with PaddleOCR's PP-OCRv5 models (Tesseract as the fallback; since 13 Nov 2026). When several printings share the art, the set code and number are read from the whole card while it's held, frame after frame, before any close-up is asked for (since 15 Nov 2026). Tapping a printing in the list files it, with Undo on the camera, and the top of the list shows the card's own corner with its set code and number, cut from the camera (since 15 Nov 2026). "Scan anyway" adds another copy of the card just added while it's still in view, for real duplicates, and the less used ways in (a photo, reading the name or the collector number up close) are under More (since 15 Nov 2026). Reading the printing from a held card weighs every frame's reads together (a set code from one frame and a number from another add up; a stray frame no longer resets it), skips blurred frames, goes on for seconds rather than a few frames, and says what it has read so far; Keep reading starts a full new try; a card whose art isn't sure has its title read too, and a clear title decides; art that leads every other card by 0.10 (at 0.65 or more) settles the card without waiting on its title, on two frames in a row, in the collection, deck and box scanners alike (since 18 Nov 2026); Wrong printing corrects a printing the scanner read wrong, before or after the card was added (changing the copy filed); and a typed name or a card read as text gets its printing read from the camera too (since 15 Nov 2026). The scanner chimes when a card is added, brighter when it is worth $2 or more (an amount you can set; $5 until 16 Nov 2026), and sounds a low tone when it needs a tap (since 15 Nov 2026). The cards added sit in a strip between the camera and the sheet, newest first and largest, each with its picture, its price in the finish added, Foil and copies marks, a white ring when it's worth the sound's amount, and a tag when it sees play in Commander (since 8 Dec 2026 its rating's tier, Top, Strong or Playable, Looks playable for a new card, Not out yet for one still to come, and GC on the Game Changer list, read from the offline card list; before, Staple in EDHREC's top 1,000 and Played in the top 5,000); the strip's head gives the session's dated total and Review all. Tapping a card opens it large, with its prices by finish, its rating and EDHREC rank and why, and its fixes (finish, copies, Wrong printing, Remove). Scan settings open from a gear on the camera, and the sheet shows what cards are filed as, which opens them too; the sheet's lesser choices are buttons rather than underlined words (since 16 Nov 2026). What just happened is said beside the card in the strip, not over the camera: the card just added is named with Undo beside it (and Wrong printing when the scanner read the printing itself), and what Undo did is said there too; the camera says "Added" with the card's name (since 22 Nov 2026) and price for a moment after each add, then that the card is still in view (or how many of it in a row) with +1 copy (Scan anyway) for another, and then, quietly, "Ready for the next card" (since 22 Nov 2026; nothing before). Each printing to pick shows its own price and what's special about it (Showcase, a language). With art recognition there's no frame to line up with, only four faint corners; zoom is one small button showing the level, opening + and −. The sheet asks only for what it needs: printings to pick from are one row of small cards to swipe along (Copies stays beside them, and the tap files that many), the strip steps aside while a card waits on you, how a card was found is behind a "?", and Wrong card, Wrong printing and the close-up are under More beside Skip. Only the newest card in the strip shows its Commander tag (each card's sheet says why). Scan only some sets is under More until it's on. On a laptop or a tablet on its side the camera stands on the left and the strip and sheet in a column on the right (since 16 Nov 2026). Scan settings chooses the camera where a phone lists more than one (the main lens by default) and says which is in use; the scanner zooms the camera in until the card fills the view, asks you to move closer when the set code and number are too small to read, and tries a still photo when reads stall (since 15 Nov 2026). The Finish choice offers the finishes the found printing comes in (Etched included, plus Proxy), taking its only one when it has one and otherwise the finish chosen last if it comes that way, else regular; the price shown is that finish's own (since 15 Nov 2026). "Scanner diagnostics" in Scan settings (off by default, owner-only) keeps what the scanner saw for each card it struggled with, the card's full-resolution bottom edge and every read, for checking and replaying; readable through the owner's own routes and MCP tools (since 15 Nov 2026). It also keeps the set symbol's area at full resolution, and for every card the scanner settles, struggled with or not, a small timing record with no pictures: how long the card took to name and by which rule, then how its printing was settled and how long that took, with the camera and art model; `get_scan_timings` gives the medians and the share settled by each rule (since 20 Nov 2026). The collector line of the view a card is named in is read as soon as it's named, while its printings load, and a card named by its title has that view read too; timing records say how long that first read waited and each crop took, and a printing the scanner settled 3 s or more after naming keeps a struggle record (since 22 Nov 2026; [scanner.md](scanner.md), "The first read starts when the card is named"). Each kept scan photo also keeps two full-resolution crops of the card, its set symbol's area and its collector strip, shared and deleted with the photo, for training a printing model (since 20 Nov 2026). Save scan photos keeps a photo of every card the scanner names, not only the cards added, in the collection, deck and box scanners alike: a card skipped or let go is kept as unconfirmed, with what the scanner guessed, its scores and the rule that named it; one photo per card, which a later answer relabels (Wrong card, then the right card read and added, is one corrected photo); each also keeps the whole card at full resolution (up to 1,100 px tall); the cutting runs off the page in a worker; Scan settings says how many are kept and of what kind, `get_scan_photos` gives the counts by kind, camera and crop, and an invited account keeps its newest 20,000 (since 22 Nov 2026; [scanner.md](scanner.md), "Scan photos of every card named"). Scan settings names the text reader in use. Cards newer than the art recognizer's bundle are recognised by their art about a day after they reach Scryfall: the server embeds their art itself after each card import, with the bundle's own model, and the scanner searches those next to the bundle's (since 15 Nov 2026; `YAMA_SCAN_SUPPLEMENT=0` turns it off). Phones match the art with Yama's own model, fine-tuned for sleeved cards, glare and deck boxes, in place of the bundle's: on one saved photo per card of Bryan's real sleeved photos, the art scores qualify for the lead rule on 94% of cards instead of 85%, none wrong; live, a card settles on a lead after leading on two frames in a row, not yet timed on a phone (since 18 Nov 2026; `YAMA_SCAN_QUERY_MODEL=0` turns it off). Two faster models can be chosen under Scan settings, Models: Yama's card finder (one look at each window instead of four, and it places a corner a finger covers) and Yama's art model with two cuts first (the rarer frame styles only when needed); together they take a frame from about 125 ms to 39 ms on one processor thread of a laptop; the cascade gives the same answers on the test photos, and the card finder is better on simulated captures and as good on the real photos (since 20 Nov 2026; [scanner.md](scanner.md), "Speed"). They are the defaults since 22 Nov 2026 (the bundle's card finder and the whole art model stay options): on a Pixel the app's card finder takes 14 to 15 ms a frame instead of 41 to 42 and the art read 26 to 30 instead of 47 to 55, within a photo of the old pair on one tester's real photos and better on simulated captures (no more wrong locks on known cards; a few more on cards the gallery doesn't know, within noise), with the two-cut stage now asking for 0.70 before it answers alone ([scanner.md](scanner.md), "The faster models as the defaults"). "Test scanner speed" in Scan settings times the scanner on the device itself, without the camera, with a few cards' pictures from Scryfall: a frame's time with the device's models, the defaults and the faster ones ("A frame takes 142 ms with your models, 48 ms with the faster ones"; since 22 Nov 2026 the faster ones are the defaults, so it times the models before beside them: "A frame takes 48 ms with your models (the faster ones), 142 ms with the models before"), each part's median and 90th percentile, the printing look, the warm-up, and whether the browser offers WebGPU; it runs only when pressed, and the result is kept on the account (the newest 50, owner-only) for `get_scan_speed_tests` (since 21 Nov 2026; [scanner.md](scanner.md), "Speed test"). Scan settings has a Models part: the card finder, the art model, the text reader and the rule that settles a card by its art can each be switched on a device, back to the default or to a named option, and the change takes effect at once without reloading the scanner; the server can withdraw a broken option (`YAMA_SCAN_WITHDRAW`), which puts everyone who chose it back on the default, and kept scan photos and diagnostics name each part's choice (since 20 Nov 2026). When several printings share a card's art, the printing list puts the one that looks closest first, after any the collector line read, by comparing the card with each printing's own picture, and marks it "Looks closest"; on real sleeved photos the right printing comes first 87% of the time instead of 41% (the look model v1, the default; v0, 57%, is an option in Scan settings), and by default it never files a printing by itself (since 20 Nov 2026; `YAMA_SCAN_WITHDRAW=look-v0,look-v1,look-v1-sure` turns it off). Yama's server embeds each printing's picture with the look model ahead of time, decoding it as the phone's browser does so the numbers are the same, and the phone asks it first, so it no longer fetches and embeds every printing's picture itself; offline or when the server is slow it does as before (since 21 Nov 2026; [scanner.md](scanner.md), "Vectors from the server"; `YAMA_SCAN_LOOKS=0` stops the server making them). An opt-in option in Scan settings, Models, "Yama's look model v1, settles when sure", settles the printing by itself once the look has compared every printing with that art and the closest is 0.10 ahead of the next, unless the collector line read something pointing to another printing; it's shown and filed like a printing read from the collector line, with Wrong printing to change it, and Scanner diagnostics' timing records count its settles and corrections apart, so it can be compared with the default. On one tester's 98 sleeved photos it settled 45 alone with none wrong, which still allows about one in 15 wrong, so it isn't the default (since 20 Nov 2026; [scanner.md](scanner.md), "Settling by look"; `YAMA_SCAN_WITHDRAW=look-v1-sure` withdraws it). The collector line settles a printing on its number alone when no other printing sharing the art has a number that reads like it (read exactly on two frames), reads through stray spaces and a set code lost to the bullet or the artist's brush mark, and waits 6 s for the card to come back in view (12 s before the close-up); the printings to pick lead with their number and year, and the close-up says what it read rather than the raw text (since 21 Nov 2026; [scanner.md](scanner.md), "The number that matters"). Every card the camera sees is outlined at once, before it's named, with four corner marks that follow it smoothly and fade in and out; where the browser can pin the lens (Chrome on Android) the camera has a focus button, off for autofocus or a slider that holds the lens where you put it, remembered on the device; the camera is asked for 60 frames a second where it keeps its resolution (a switch in Scan settings), and Scanner diagnostics keep the rate it really delivers; and a card lying face down gets "Card back, turn the card over" (since 21 Nov 2026; [scanner.md](scanner.md), "Outline, focus, frame rate and card backs"). Inside the Android app, "Use the app's own camera" is on by default on APKs with the camera plugin and can be turned off per device in Scan settings: the app opens the camera itself instead of through its web view, so you can choose the lens (Main by default since 22 Nov 2026, Automatic, Ultra-wide, Telephoto, where the phone has them), ask for 30 or 60 frames a second, and set the flashlight's strength where the phone allows (the focus control on the camera view works with it too); it says which lens and what rate the phone really gives, and Scanner diagnostics' records name the camera so the two can be compared. A failed native camera open falls back to the WebView camera for that visit (since 21 Nov 2026; [scanner.md](scanner.md), "The camera source, and the app's own camera"). In the Android app with its own camera, on 64-bit phones, the card finder runs in the app's own code on every frame the camera takes and draws the card's outline there, so the outline keeps up with the card and the web view only matches the art at the corners it's handed, reading the card upside down only when the read upright is doubtful; it's on by default, can be turned off per device under Scan settings, Models, Card finder, gives the finding back to the web view by itself if it fails, and Scanner diagnostics' timing records and the speed test name it (`…-native`, "card finder in the app") so it can be compared (since 22 Nov 2026; [scanner.md](scanner.md), "The card finder in the app"). With the card finder there, the card's art is read in the app's own code too, with the same model on the same pixels as the web view (whose answers it matches), which still searches and decides what the card is; on by default, a switch under Scan settings, Models, Art match, and back to the web view by itself if it fails (since 22 Nov 2026; [scanner.md](scanner.md), "The art read in the app"). While scanning, the app's card finder's thread is no longer turned down below the others (on one tester's Pixel it had run three to five times slower scanning than in the speed test), and each camera frame is scaled for it in an order a phone's memory keeps up with, to the same pixels; timing records say how a frame's time divides between scaling, waiting for the camera and finding (since 22 Nov 2026; [scanner.md](scanner.md), "The finder's speed on the live camera"). An option to try in Scan settings, Models, "Art that leads, read when the card is still", reads a card once it has come to rest, from the sharpest frame, rather than on every frame: it says "Hold the card still" while the card moves, tries at most five times and then says "No match, move the card", and doesn't read a card again while it lies there; what settles a card and its printing is unchanged, and Scanner diagnostics' timing records name the option so it can be compared with the default (since 21 Nov 2026; [scanner.md](scanner.md), "The placement gate"; `YAMA_SCAN_WITHDRAW=lead-gate` withdraws it). Since 22 Nov 2026, every scanner (collection, Scan this deck, Check this deck, Scan this box, swap checks and a card's rescan) has Test scan in Scan settings: the scanner goes on from card to card by itself, each card it finds is shown and counted on the screen, and nothing is saved, added, counted or checked off, nor kept as a scan photo (Scanner diagnostics' timing records mark them `test_scan`); switching it starts the camera afresh, so a card found in one mode is never filed in the other; it is off again each time the scanner opens, and the sheet says it is on, with Stop testing. Scan settings also has Clear the list once something is scanned, and the collection scanner's strip has Clear beside Review all: the collection's list starts again and its cards stay in the collection (any still saving stay listed); the deck scan, deck check and box scan ask first and start over. The collection scanner moves the cards added this session to another box: choosing another box under Put in offers "Move the N cards scanned so far into" it, and Review all has Move all to a box; only the copies this session added move (`boxFix` in `web/src/scanner/session.ts`). Stage 5 of the CardVision plan (since 22 Nov 2026; [scanner.md](scanner.md), "Card first, printing after, border, tie and feedback by price"): "Card first, printing after" in Scan settings (off by default) puts a card in the strip as soon as it's named and goes on to the next card while it works out the printing from what it saw (the collector line of the frame it was named in and of the frames while it still lies there, the printing look, its border, the set lock); the card is saved to the collection only once its printing is settled, shows "Finding…" and then "Pick printing" if it can't tell, and a tap on its tile picks it; Undo takes it back out before anything is saved, and timing records say when each card's row appeared so the option can be weighed against the default. The card's border colour, read from its edge, rules out printings of the other colour (black against white) when the border plainly differs from the table around it, and files the one left. "Tie by price" (off by default) files the dearest of printings the scanner can't tell apart when every one has a market price within 15% of the others, marked "by price", with Wrong printing to change it. "Feedback by price" (on by default): a short buzz per card, a double one for a card worth the sound's amount, and the chime pitched by the card's market price; a card with no price gets an even two-note chime, never the low one. Since 22 Nov 2026 ([scanner.md](scanner.md), "What the scanner says, the whole card, the screen and the lens"): the camera's chip names the card it's working on ("Arcane Signet: hold still for the printing", "Arcane Signet: tap its printing"); another card plainly in view while a card's printing is read ends that read at once, and the chip says the scanner is still on the card before ("Still on Arcane Signet: tap its printing") until it's tapped, added or skipped; the camera's picture never loses more than 15% of its height, so a raised sheet no longer hides the card (it shows smaller, with dark bars at the sides); the screen stays on while the scanner's camera runs (in the app with an APK from 22 Nov 2026 on, in browsers with the Screen Wake Lock API); Scanner diagnostics and the speed test say in plain words what they keep and who sees them; and the app's camera uses the main lens by default instead of Automatic, which switched a Pixel to its ultra-wide lens for a card held close, softer and bent at the edges, with "Hold the phone a little further away" when the card is nearer than the lens focuses or too big to show whole. Swap checks from Plans, Prints, Swap sheet or a plan deck: scan either card for its replacement, reasons and destination, or check a photo or typed name. Uses card identity across printings and either face; scans change nothing. How recognition works, and what is left, is in [scanner.md](scanner.md). A card the scanner struggles with can be sent to your own Scanner diagnostics from its More with "Send this scan" and an optional note, switch on or off; a collector line that only names a printing and its twin (a promo that prints the same set code and number) goes to the list after four frames rather than reading on, and a padded number's leading zero read as O counts as the zero (since 23 Nov 2026; docs/scanner.md). The card outline is drawn only for a card that holds still between passes, so it no longer jumps about an empty table; a whole-card text read that surely names one of the art's matches names the card in the collection too; a card that holds still unnamed for 3 s, or overfills the view, steps the camera out to its 0.5x lens until the view clears; and Test scan has Read the text on every card, which tallies what the text reader got right; a card whose art isn't sure gets a second of quick looks between each round of text reads instead of one look every few seconds, and one the scanner can't name offers Send this scan on the camera (since 23 Nov 2026). A card just added isn't scanned again while it lies there, even when glare hides it for a moment; Scan next card, beside +1 copy, says the card in view is a different one and reads it; the 0.5x step comes back to 1x as soon as the card is named or after 6 s; each card has one outline; and the app's camera starts on Automatic, the lens that can reach 0.5x. A card cut upside down has its title read from the other end. The camera's chip leads back out of a close-up, and Scan settings' Put in can make a new box to scan into (since 23 Nov 2026, evening). A card the scanner can't name with glare on its art says to tilt it; a card it struggles with gets the flashlight turned on once a session (the person's own on or off stands); and the 0.5x step comes after 1.5 s of glare, works for a card laid where the last one was added, and no longer starts its 3 s again for a frame or two without the card (since 23 Nov 2026, night; [scanner.md](scanner.md), "Glare and foils, and going wide again"). With the finish at Regular, a card whose text box shows a foil's rainbow is added as Foil (Scan settings, "Foil by its shine", on by default; not for full-art or borderless printings); since 3 Dec 2026 a rainbow over two hues counts too, said as "foil?" ([scanner.md](scanner.md), "Foils the sheen missed"), and Foil or Not foil beside Undo switches the copy just added; the name and printing close-ups zoom in themselves, so the box is pointed at the line rather than the phone brought close; and a card the scanner can't name takes turns between 1x and 0.5x, and glare staying on its art turns the camera's exposure down a stop until it's named (since 23 Nov 2026, late; [scanner.md](scanner.md), "Foil by its sheen, close-ups that zoom, and taking turns"). Only a card-shaped outline names a card by its art, so a column of overlapping cards or a sliver of one isn't named as some other card, and a card tilted to look square is asked to be held flatter (since 24 Nov 2026; [scanner.md](scanner.md), "Hard cards from public photos"). A card tossed onto a pile is outlined and named by itself, not with the cards under it, and its outline hugs its edges, Sagas and split cards included: the default card finder is trained on piles too (Yama's card finder, 24 Nov; the 20 Nov one stays an option in Scan settings, Models; since 24 Nov 2026; [scanner.md](scanner.md), "Cards on a pile, and their borders"). The collector line is read sooner and from sharper frames: the scanner leaves focus to the camera's own autofocus instead of holding the lens on the card's corner, skips a camera's strip too blurred to read (the first read included; a photo is always read), reads the crop that holds the number most often first and stops a frame's crops once they settle the printing on its number and set code, and cuts only the card's bottom part at full resolution (since 25 Nov 2026; [scanner.md](scanner.md), "The number, sharp and sooner"). In the Android app, the camera's autofocus follows the card's set code and number rather than its art, focusing continuously with nothing locked, and each read keeps the camera's focus state and exposure in Scanner diagnostics ("Focus on the set code and number" in Scan settings, on by default; since 27 Nov 2026, the APK from that day; [scanner.md](scanner.md), "Focus on the collector line"). Glare is found where it used to be missed (a foil's glare that clips one colour, a sleeve's milky haze over dark art); a card that leads on two of the latest three frames is named, so one glary frame between no longer starts the wait again; glare that stays turns the exposure down a second stop; several glary views of a card that each fail are read together, under the same rule as one view; and while the scanner says to tilt the card, its outline marks the corner nearest the glare (the app's own outline too); and in the Android app the card finder keeps to about 20 finds a second, doesn't find again on a still view, and slows down as the phone heats (since 9 Dec 2026, the APK from that day for the finder; [scanner.md](scanner.md), "Glare quick wins"). The scanner tries the card finder, the art model and the printing look on the GPU where the browser has a real WebGPU adapter; "CPU only" in Scan settings, Models turns that off on a device. Each is checked against the CPU first, and the CPU takes over if it fails. Scan settings, the speed test and the timing records say where each model runs and why it doesn't run elsewhere. The Android app can run `.tflite` models on the phone's NPU or GPU the same way; today's models are `.onnx` and stay on its CPU (since 10 Dec 2026; [scanner.md](scanner.md), "Where the models run"). Scanner v2 adds three art models that read the whole card in one look (v2 fast, balanced and accurate, searching their own int8 gallery, fast and balanced asking accurate when unsure) and a fine-tuned card finder, each with a `.tflite` file for the app's GPU and NPU tiers. They are options in Scan settings, not defaults: they reject other games' cards far better but don't yet name more of Bryan's real photos than the 2 Dec model (since 10 Dec 2026; [scanner.md](scanner.md), "Scanner v2").

Gallery entries that repeatedly matched the wrong card, including the blank-art Whiteout, get a title check in camera and photo scans even when the art scores highly. A readable title or independent card text can still identify the card ([scanner.md](scanner.md), “Title checks for repeated false matches”).

Proxies (since 28 Nov 2026): with the finish at Proxy (in Scan settings or one tap under **More → Scan proxies**), the collector line isn't read and the border doesn't rule printings out, since a proxy's may be blank, wrong or say "Not for sale"; a **Proxies** pill stays visible at the top of the camera while Proxy finish is on. The card is named by its art as always, and among the printings sharing that art the one it looks most like is filed, with no picker ([scanner.md](scanner.md), "Proxies: the art decides"; the rest of the plan, a photo for proxies no printing looks like, is [plans/proxy-scanning.md](plans/proxy-scanning.md)). Since 28 Nov 2026 (later) that printing is the plainest of those that look about as close (a set's own card before its promo, The List, memorabilia or a digital reprint), of the border colour the card shows, and an old proxy is named when its art and its title read agree ([scanner.md](scanner.md), "Proxies: what the card shows").

MPC proxies (since 10 Dec 2026; updated 14 and 16 Dec 2026): the scanner knows the MPC Autofill images in your own print projects (JPEG, PNG and WebP, including extended-art frames embedded during cascade stage 1), your browser-synced Custom cards vectors (computed offline via `embed.onnx` with zero uploaded images), and—when Proxy finish is active—a global deduplicated fallback vector index built from public MPC Fill metadata for catalog staples (`scanner-lab/mpc_gallery.py`, lazily loaded only in Proxy finish and consulted on fallback when primary Scryfall + personal recognition does not settle). With the finish at Proxy (including the persisted **Proxies** toggle in Check this deck and Scan this deck), or when its art is unlike any real printing's, a matching proxy settles onto an ordinary black-bordered printing of its card ahead of memorabilia and promo printings without reading its collector line, title-named and global-MPC proxies auto-settle onto `inferredPrinting: true` stand-ins (excluded from box printing reconciliation) without stalling on the printing picker, and title OCR checks Godzilla/UB nickname bars, 180°-rotated backs lacking Wizards copyright lines, and English flavor/custom reskin aliases (`/api/scan/aliases`, cached owner-scoped). Nobody else's projects count. MPC Autofill's card backs are known too: one face down says "MPC proxy card back — turn over to scan" and offers a **Scan proxies** / **File as proxies** button on the camera chip as well as the panel. And scanning real cards, a collector line reading "NOT FOR SALE", "NOT FOR RESALE", "PROXY", "PROXIES", "PLAYTEST", "MPCFILL"/"MAKEPLAYINGCARDS", or naming clearly another card's or another artwork's printing (ignoring copyright years and legal text, and without overriding an own-printing read on the same frame), asks "This might be a proxy" with "File as a proxy"; such a line never settles the printing ([plans/proxy-scanning.md](plans/proxy-scanning.md), "MPC proxies" and stage 3; `YAMA_SCAN_MPC=0` stops the server embedding MPC images).

Fast printing (since 29 Nov 2026, Scan settings; the first collection scan asks): real cards are settled the way proxies are. The collector line isn't read; each card goes in, in the finish chosen, as the plainest printing that looks about as close as the closest, of the border colour the card plainly shows, and the card is named as carefully as ever. Quicker, close on the frame, not always the exact printing; Wrong printing changes it. The first collection scan on a device asks which it should be. Since 29 Nov (later), that pick keeps to the frame the look sees: an extended-art, etched or full-art copy isn't traded for its regular twin ([scanner.md](scanner.md), "Special frames"). In an exact scan the printing marked "Looks closest", when the scanner can't settle it, is now picked the same way ([scanner.md](scanner.md), "Fast printing").

The set symbol (since 28 Nov 2026): when the printing look, which reads mostly the set symbol, is well ahead of the next printing, it settles the printing by itself (Wrong printing changes it); otherwise the list scrolls to the one marked "Looks closest". With the finish at Proxy the art may be a little off and still name the card.

Old cards (since 28 Nov 2026): when every printing to choose from is from before collector numbers (Exodus, 1998), the scanner doesn't read the line or ask for a close-up; it lists them closest look first for a tap ([plans/old-card-scanning.md](plans/old-card-scanning.md)).

The finish read off the collector line (since 5 Dec 2026): a star between set code and language (a foil) or a dot (a regular card), wherever the scanner reads the line, decides the finish over the sheen, full-art and borderless printings included; a card settled without reading its line has it read once for that mark, Keep adding waiting up to 1.5 s; and a number read glued to its rarity letter ("40391") counts as the number, so a surge foil is told from its regular twin sooner ([scanner.md](scanner.md), "The star on the collector line").

The finish mark read by its shape (since 17 Dec 2026): the star or dot is found by its shape between the set code and the language on every collector strip, before and beside the text read, so the mark decides far more often (on saved strips, 774 of 1,023 modern printings read against 658 by text); a card filed by it says so on the camera ("foil by its star", "regular, no star" where the shine had said foil), and timing records keep what decided the finish (`finish_by`: mark, sheen, person or setting) and how the mark was read (`mark_by`: shape, text or both) ([scanner.md](scanner.md), "The mark by its shape").

Surge foils (since 2 Dec 2026): the default art model (`yama-art-20261202-cascade`; 18 Nov stays an option in Scan settings, Models) is trained on synthetic surge foils and heavy foil glare too, upright cards are no longer flipped 180° on two noisy low-score art reads, and text-box surge foil streaks are detected internally so the added chip shows ", surge foil" when the printing supports it ([scanner.md](scanner.md#surge-foils-2026-12-02)).

In the Android app's own camera, Scan settings has an Exposure slider, from the camera's darkest to its brightest in its own steps: kept on the device and set each time the camera opens, and lower keeps a foil's art from blowing out under its sheen (since 23 Nov 2026, night, app 0.2.108; [scanner.md](scanner.md), "The camera source, and the app's own camera").

## Collection

- Mothership cash/credit offer checks with private dated history from the Sell list
- **Remembered scan folder and Recent scans (since 14 Dec 2026):** The collection scanner remembers the box or folder chosen under `Put in` per account on that device across scanner closes and restarts (opening the scanner inside an open box still files into that box). Past scans remain accessible even after accidentally closing the scanner via **Recent scans** (on the `/scan` page, under **More → Recent scans** in the scanner, and **Earlier scans** in **Review all**): `GET /api/collection/recent` groups recent adds into 15-minute sessions showing where each card currently lives, lets you select individual cards or a whole session, move them at once into any folder or a brand-new box created inline, and optionally switch future scans to that folder too. **Review all → Move all** can also create a new folder inline.
- Binders, boxes, decks and lists, as small art tiles; one opens on its own (in the address, so Back closes it and it can be linked) with its cards under it. The page head is one line of value (its details behind ?) and the actions, with the search straight under it, above the boxes; past six places the tiles fold into an "Open one of" dropdown, with Show tiles to bring them back (remembered on the device; 16 Nov 2026). The Cards tab has Scan my cards, which opens the collection's scanner (`/collection?scan=1`)
- Sections (since 16 Nov 2026): a box, binder or list can hold sections, and a section sub-sections (up to eight levels), for one big box with dividers. The tiles are the top-level containers with their totals, sections included; an open one shows its path (each step a link), its sections as a tree with each one's own copies and value and those of everything under it, and New section, Rename, Move (to another container or the top level; never into itself or one of its own sections) and Delete (refused while it still has sections; a deleted section's cards go into the box it was in). Its card list can include its sections' cards. Every place you pick a container shows its path ("Big box › Bulk Basic › Plains"). Names are unique among siblings, so two boxes can each have a "Plains" (a section of a deck box is a box, so its cards don't count as in the deck); an import naming a container finds it wherever it was moved, the top-level one first
- Scan a box (since 16 Nov 2026, `/collection/check/:id`, "Scan this box" on an open container): scan the cards physically in a box or section, with or without its sections, and Yama sorts each card by name into here (filed there), filed elsewhere (Move here, one card or all, taking a real copy before a proxy, loose copies first and deck boxes last), not in the collection (Add here, after you pick the printing and finish, since the scan doesn't settle one) and filed here but not scanned (Mark missing, one or all, moves them to a top-level "Missing" box, or leave them). Like Check this deck, the check in progress stays on the device and only the changes you tap are saved, as ordinary collection ops. Printings checked while scanning (since 5 Dec 2026; Bryan: "It's inevitable that the wrong printing is going to get put in the wrong box"): with Read printings on (per device, on by default, also in Scan settings) the box scan reads each card's set and number as the collection scanner does, always exactly (Fast printing doesn't apply), and matches each card to a copy filed in that printing first. A copy filed here as another printing is listed under "Wrong printing in Yama" and the camera says so: when Yama has the scanned printing filed elsewhere, Swap moves each copy to where the other was filed (keeping its price paid, condition and note), else the copy here is filed as the printing scanned (keeping its finish where the new printing has it); Fix all does every one. A card brought from elsewhere in another printing is filed as the printing read when it moves; Add here lists the printing read first. A card whose printing wasn't read (typed, or Tie by price) counts by name and never claims one; Change in the scanned list picks its printing by hand. Over the camera, a card to put right (filed elsewhere, a wrong printing, not in the collection) keeps its message until the next card's answer takes its place, so with Keep going on there's time to read where it goes; "Here" clears after a moment (since 27 Dec 2026; Bryan: "it moves [from] telling you where that [card] should be to scan the next card far too fast"). A filed copy whose card carries another name is listed by the name printed on it (since 22 Dec 2026: "Intendant Kira Nerys" for that Drivnod). Check this deck and Scan this deck do the same against the deck's box in the collection (`boxCheck.ts`, `PrintingFixes.tsx`)
- Add from card search (a real copy or a proxy)
- Move, condition, proxy
- A copy's language and whether it is signed or altered, for the whole row or one copy split off, shown as tags on the copy
- Proxies kept out of market value, and a Real / Proxies filter
- Each card's rating mark beside it, and a By rating order (since 8 Dec 2026)
- Filters by set, color, type, rarity and finish, with the market value of what they leave; a list or a grid of card pictures
- Idempotent offline ops
- Import from a pasted list or a file exported by ManaBox, Moxfield, Archidekt, Deckbox, Dragon Shield or TCGplayer: set, number, finish, condition and language where the file has them; a preview of what matches, with lines that match nothing kept listed; into a box you choose; the same list twice adds nothing, and a newer export can add only the copies you don't have yet
- Mythic Tools CSV import (with a preview; a newer export adds only what's new, and cards it no longer lists are removed only if you ask) and export
- Special printings named in plain words wherever a printing is chosen or shown (the scanner, a card's printings, collection rows, the Added list, a deck's "Add to my collection" and the CSV export's "Special Printing" column): "Surge foil, MSC 40", Galaxy foil, Textured foil, Double rainbow, Serialized, Showcase, Extended art, Borderless, Full art, from Scryfall's promo types, frame effects, border and full art (`treatmentLabel` in packages/core; since 15 Nov 2026). A special foil is its own printing, so imports find it by set and number, and a finish column or marker that says "Surge Foil" or "Etched" is kept as foil or etched
- "Add to my collection" on a deck puts its cards in its deck box, in the printings the list names
- A deck's swappable spares (2026-11-15): cards kept in its deck box on top of its 100, such as the bracket bag's cards and ready swaps. They live in a box of their own linked to the deck, shown as "<deck>'s box (swappable)", and count toward nothing in the deck (size, legality, stats, prices, exports). The deck page lists them with what each comes in for (the plan's bracket bags, or your own note), and sets up, changes or stops the box; copies go in and out with Move. The old "<deck> swap bag" boxes became those decks' spares

Since 21 Nov 2026: proxies sort after priced real cards in Most valuable and show "real copy $X" rather than a price of their own; a search hides the places and heads the results with their count, and on a phone the filters fold behind one button; the card sheet stays open after each change with a line saying what happened, changes all copies or just one (kept in, condition, finish, proxy, printing), and shows the count and dated market price; an open box is its own page with one Scan button and the rest under More; an empty collection is one sentence and three ways to start; a box with sections says so before Delete; import suggestions are buttons that fix the line; and a card added by name is never filed under a printing that isn't out yet. The Sell list's store check shows only to accounts that have that store.

## Decks and plans

### Decks

- Browse (`/decks/browse`, no account needed): decks people have made public, the most recently saved list first or sorted by name or bracket, with a search by deck name, commander or @handle and filters for commander, colors, declared bracket and "started from a precon" (worked out from the list: it still holds at least half of a precon's own cards). Open one for its full page, or save a copy to your own decks. People (`/decks/browse/people`, since 30 Dec 2026) lists everyone with a public deck, by number of decks or name, with a search by handle and each person's newest decks. Home shows the newest public decks with a way into both
- A deck's cards show each one's rating mark in the list view and a Rating column in the table (since 8 Dec 2026)
- The Decks list has folders (set in a deck's settings; imports set one too), a search by name or commander, filters by folder, color and declared bracket, and a sort by name, most recently changed or record (the Mythic Tools folder stays with the decks that import keeps up to date)
- Since 7 Dec 2026 the Decks list also sorts by "Precon win rate": the model win rate, from the Precons table, of the stock precon each deck was started from (at least half that precon's own cards, basic lands aside, still in the list: the rule Browse uses for "started from a precon"), shown on each tile while sorted that way; decks not started from a rated precon go last. It rates the stock list, not yours. The option shows once a deck reads as started from a precon; `/api/decks` gives each deck's `precon_id`
- Since 7 Dec 2026 the Precons table filters by set (each set with how many precons it has, newest first) and, signed in, to "Only precons you own": the precons your decks were started from, by the same rule, leaving out decks marked as planned
- Paste any common list format
- Edit as text with versions, with a card search on the edit page that adds or removes a card in one press and says whether it fits the commander's colors and whether you own it
- A deck can wait with a slot open: since 31 Dec 2026 an assistant can save a list short of 100 when you've taken a card out and haven't picked what goes in (`edit_deck` with `open_slots`)
- Version history with a diff between any two versions
- A deck's configurations: other complete lists kept with it. The deck page and an assistant add one; since 29 Dec 2026 so does the server's command line, from a list file (`yama-server deck configure`, [development.md](development.md#server-commands))
- Commander validation
- Check cards: compare physical cards with the saved list without changes, scan a new version, or find cards missing from your collection; each menu action has its description on a separate line
- Deck checks, deck scans, box scans and swap checks (since 17 Nov 2026): with Keep going on, a card counts by itself when its art and name agree, even if its art looks like other cards, and a name read short of clear counts when it names one of the art's guesses; a half-legible name no longer leaves the scanner on "Hold still". These scans use a 1080p camera and a smaller cut of the card, since only the name is read (box scans, deck checks and deck scans with Read printings on, since 5 Dec 2026, read the printing too, like the collection scanner; see "Scan a box"). Over the camera, the last card's verdict shows for a moment after it's counted and goes as soon as the scanner reads another card (in a box scan, one to put right stays: see "Scan a box"). Scanner diagnostics also keep cards that took over 3 s to find, or were never found, with what each frame read ([scanner.md](scanner.md))
- Owned/needed with cheapest market price
- The Cards tab shows the list as pictures, stacks (each group a column of overlapping cards with their name bars showing; pointing at or focusing one shows it whole), a list or a table, grouped by type or mana value
- Sample hands with mulligans
- Game Changers count
- How many cards online play supports
- Real-game results per version ("This version: 3-2, 5 games")

Since 21 Nov 2026: deck tiles grow to fit, clamp long names, name the commander on a phone and show the price alone (its source and date once under the grid); an account that owns no cards sees a neutral "Commander-legal, 100 cards" deck with one line offering to add them, not "Need 100"; an unfinished list's tile reads "4 of 100 cards"; the bracket filter matches the declared bracket or else the suggested one; on a phone the list's filters and a deck's layout, group and sort each fold behind one button; a deck's alternates are "lists" and its history "versions" throughout; Back after deleting a deck stays on Decks; and Export leads with Copy and Download. Adding a deck: once a list is read the box shrinks and the groups fold on a phone, the save bar stays in reach and names who can see the deck, fixes to unmatched lines survive more typing, a blank line ends a Commander section that has no Deck heading after it, a count may follow the name ("Forest x12"), and two partners on the first two lines both lead. The collection sheet answers first (Add, Not now) with proxies behind a fold, and an edit offers only the new cards, once.

Since 31 Dec 2026, **Cards that fit this deck** (Edit, before anything is typed) goes by what the deck is about: the role tags, card types and keywords it has more of than stock precons do, weighed with the card rating. Each card says what it shares with the deck and its cheapest printing's market price and day. Cards you have a free copy of come first; Show all adds the rest and a separate list, Strong in most decks. A price limit is kept on the device, and a Game Changer that would take the deck past its bracket is left out. How it's scored and tested is in [card-rating.md](card-rating.md), "What would fit this deck?".

The same day, **To take out** beside it lists up to ten of the deck's own cards that could come out, likeliest first, each with its reason and rating: it shares little with the deck, the deck has more of its job than usual, or most of the deck is rated higher. Never the commander, a land or a card of a combo the deck has, and only for a list of 95 cards or more. **What the cards do**, on the Stats tab, counts lands, ramp, card draw, removal, board wipes and protection beside the usual range for decks of the same colors (Playgroup.gg, CC BY 4.0); a job opens its cards, and See what could come out opens the list above. `find_similar_cards` with a deck gives an assistant both. How it's worked out and tested: [card-rating.md](card-rating.md), "What could come out?".

### Brackets

A declared bracket per deck (1 Exhibition, 2 Battlecruiser, 3 Clash, 4 High-Power, 5 Unlimited; chips on the deck list, table setup and online lobby), shown beside a starting suggestion from Commander Spellbook's card-list signals and Wizards' December 14, 2026 rules: Game Changers (grouped into Disruption, Tutors, Resource Advantage, Permanent Fast Mana and Combo Pieces), mass land denial, intentional extra turns and two-card combos. Unflagged lists start provisionally at Battlecruiser (2); Exhibition (1) is always chosen by the owner, and Unlimited (5) is suggested when card-list limits past Bracket 4 are exceeded (more than six Game Changers, more than three Permanent Fast Mana Game Changers or mass land denial) or chosen by the owner for cEDH and other no-holds-barred builds. The deck page explains why beside the cards: the 1 to 10 power level (its dial is on the Stats tab), the Game Changers (marking Permanent Fast Mana and showing each card's category) and the cards in each two-card combo with what the combo does (roll over a chip to see the card). On the Stats tab, the five scores compare with the deck's own stock list, any earlier version or another of your decks, showing how far power moved, as well as with a typical precon, Bracket 4 or cEDH. Checked in the background after a save; turn off with `YAMA_DECK_CHECKS=0`. The power level's text rules read what a card does for the whole team (lords, anthems, and keywords, mana or protection given to every creature of a kind), proliferate and planeswalker support, and the themes it names include planeswalkers, legends matter, and goad and politics. Since 30 Nov 2026 Equipment and Auras count as threats, and the 1 to 10 scale follows the readings ScryCheck publishes for the stock precons, so a stock precon reads about 4.8 rather than 3.4 ([method and measurements](deck-analysis.md)). Since 1 Dec 2026 card quality (how widely Commander decks play the cards, from Scryfall's EDHREC rank) moves the level up to a point, and cards that join the commander's own theme score as synergy pieces under Threats; the stock precons now land within half a point of ScryCheck's readings 72% of the time, from 58%.

### Deck stats and export

The Stats tab also shows the commander's record: the share of recorded games won under that commander on the public sources (every list, stock or tuned), its place among commanders with 100 or more games and the middle commander's rate, with a link to `/commanders`. It describes the commander, not the list, and is not part of the power level. The shared deck page, precon pages and the MCP deck analysis carry the same figure.

Mana curve (creatures and other spells), average mana value with and without lands, land count, colored pips and potential land access per color, without unsupported shortage verdicts ([method and research](deck-stats.md)). Export as names only (EDHbots), Moxfield (set and number of your copy) or MTG Arena; copy or download.

**Archidekt link** (deck page, More): makes the deck on your own Archidekt account, unlisted, and shows its `archidekt.com/decks/…` link with Copy link ready (Enter or one tap copies it) to paste into sites that take one (Convoke, Playgroup). Sign in to Archidekt once in the dialog; Yama keeps Archidekt's sign-in token, encrypted, never the password, and Disconnect removes it; signing in to the same Archidekt account again keeps your links. Pressing it again updates the same Archidekt deck, so the link stays the same; an unchanged deck gives the link at once. Cards Archidekt doesn't have are named and left out ([ARCHITECTURE.md](../ARCHITECTURE.md#archidekt-links-11-december-2026)).

### Suggested changes

Review suggestions from Yama’s assistant and external MCP apps before applying them. Deck proposals show separate cards in/out with quantities, card previews, readable reasons and deck checks; existing proposals use the same view.

Since 21 Nov 2026 the page asks for the waiting changes by themselves, so they can't be pushed out of reach by a hundred newer decided ones (the server lists waiting ones first too).

### Plans

Every plan in one place (Decks, Plans): notes agents save, copies of plans others shared, and imported planner plans. A plan's page is the page its shared link (`/r/<token>`) shows, from the same server computations: each deck's builds, how to pilot it, changes with reasons, a shopping list at market prices (buy up to $2, print the rest; buy all; print all) and the lists to copy. Only the owner sees sharing, their answers for the agent (preferred builds, per-swap answers and notes, kept across refreshes and never applying deck changes) and the agent's evidence: allocations, dated local buys, store checks, combos and print lists. A plan can be shared by link (`/r/<token>`) or on your profile, never showing your answers, ownership or shopping evidence ([format](research-format.md)).

Local sourcing shows all filtered cards and allocates recorded quantities across acceptable printings. A listing without a count supplies one copy (in stock means at least one); more need an explicit request and remain unconfirmed. A selected product variant's stock count is separate from a search badge that combines conditions or finishes. For Shopify stores Yama reads card by card, the page shows live stock: each wanted card is reread in the background about every 8 hours (cards in the carts first), the store's newer answer replaces the report's quotes for that store, and a selected listing that sold out leaves the carts with a notice. The sourcing page shows dated public Shopify catalog caches and can refresh them (some stores refuse full-catalog reads; a check then searches each card instead); assistants can request the same refresh with `check_stores(refresh_catalog: true)`. Complete catalogs persist across restarts; failed crawls preserve the last complete cache. A catalog refresh does not rewrite a private saved source report or alter a retailer cart. See the [local shopping workflow](local-shopping-workflow.md).

Nobody approves a plan (since 20 Nov 2026). What an assistant tracks or saves, or a plan file brings, goes straight into the deck's plan and its shopping list; nothing is bought until you mark it. A change whose cut clashes (no card named to cut, a cut the plan already makes, or two changes cutting the same card) is left out, and the plan's page lists it under Left out with the reason. To change a plan, ask your assistant; Archive and Bring it back are on the plan's page.

A plan has a history (since 21 Nov 2026; ARCHITECTURE.md, "Where a plan came from"). Assistants record where a plan or a group of its changes came from: your request in your own words, the day, and the conversation and work behind it (`record_plan_history`, or `track_build` with what you asked). `get_plan_history` reads it back with Yama's own record, the plan file or note each version came from (with its commit), what each version took in or left out, the answers as they arrived, archiving and the deck's other plans, and with a card, that one change's whole story. MCP only for now: the plan page doesn't show it yet.

Local sourcing leaves out copies already ordered: a saved report is a snapshot, so a copy in a real order placed since it was made (or marked bought since) comes off the cards, totals, carts and store rereads, and the page names the order that covers it.

### Deck planner

The planner is in progress ([design](planner-design.md), [plan file format](plan-format.md)).

- Importing a plan file works, from the browser (Decks, then Plans, then "Import a plan file") or with `yama-server import-plan`.
- The pages are built: an overview and a page per plan deck with its changes, stock, now and after-prints lists, bracket builds, copy buttons, "Make this a Yama deck" and a link to your Yama deck
- Answers beside each proposed swap on its deck's page (offline too) and a Review page listing the decks with answers waiting and "Suggest a change"
- Settings with script keys for commander-decks' `publish.py` and `pull.py`
- A Buy page (cards by store with cart links, dated prices and rule flags, "Mark bought", each order A to Z for sorting a delivery), Prints (each print order and the next one, with tiers and double-faced backs; Print with MakePlayingCards picks print-ready images from MPC Autofill and the Yama print helper for Chrome, `extension/mpc`, fills them into an MPC project, or writes MPC Autofill's order.xml; and a printable swap sheet: sort the prints into decks, then each deck's card in, card out and where the cut card goes) and Spares
- "I've put this in the deck" ticks
- "Swap in the prints" per deck, which gives the linked Yama deck its after-prints list, puts the prints in its box as proxies, moves cut cards to the deck that takes them next, the deck's swap bag box, the deck's own spares box ("<deck> spares" under the deck's current or plan name, any case, when there is one; 2026-11-15) or Spares, and ticks the swaps installed

### Swap cards and deck-box inserts

Decks, Swap cards (`/decks/builds`) brings the deck as it is, its saved lists, tracked plans and
plan builds together under plain names ("Bracket 3: Upgraded"). Pick two complete lists to see
each change with its plan's reason, and print them as 2.5 × 3.5 inch duplex cards for the deck
box. Older now/after-prints snapshots stay under Older snapshots.

### Checklists

Since 4 Dec 2026 (Bryan: "a way of handling the swaps of cards natively in Yama so I can have my
laptop out and be doing it"), Workshop, Checklists (`/decks/checklists`) holds swap and sort sheets
to work through card by card, instead of printing them. Each step is one card moving from one place
to another, or a swap: the card coming out of a deck and where it goes, the card going in and where
it is now, with the printing (set, number, finish, proxy or real), the name as printed when it
differs, and why. Sort the steps as written (deck by deck), by where each card goes (the piles to
set out) or by where each comes from (the boxes to pull from); show what's left to do, everything,
or only the done, skipped or missing steps; search by card, deck, box or pile. Tick a step done,
Skip one you won't do, mark one Missing when the card can't be found, and add a note. On a laptop
the keys do it too (j and k move, x done, s skip, m missing, n note, u undo), and every tick can be
undone. Ticks work offline: they wait on the device and go to Yama when it can be reached (from
any page, and from any of the browser's tabs), the newest tick for a step wins across devices, and
a checklist opened before opens again with no connection. When an assistant rewrites a checklist,
a step that now moves different cards or goes somewhere else starts again, and a tick made on it
before is refused rather than counted. Since 5 Dec 2026 an assistant can mark steps for you when you
tell it the work is done (`mark_checklist`, one step, several, or every one still open); those steps
say "Marked by an assistant", and you can change any of them.

Print (Bryan: "the ability to print like the styles that the other one was using") gives a paper
sheet laid out like commander-decks' printed sheets, of the steps the page shows (so To do prints
what's left): white and letter size whatever the screen's mode; a Piles to set out count; each
deck's swaps as 1. Take out, A–Z then 2. Put in, A–Z, each row naming the card it swaps with; the
other cards as one A–Z table per box they come from, with where each goes; each card as printed
with its printing, frame and color (the pile it sorts to); the reason and your note on each row;
the marks so far in the tick boxes; and on every page's foot the checklist's name, version and
date, and "Page X of Y". Pictures follow the page's Pictures switch.

An assistant makes a checklist with `make_checklist` (commander-decks' pull and swap sheets) and
reads the ticks back with `get_checklist`; on the swap sheet, Make a checklist turns the chosen
decks' swaps into one. Ticks never move a card in Yama by themselves: when a deck or pile is done,
the assistant stages the moves (`move_cards`, or Swap in the prints) for you to apply.

### Print proxies

Since 6 Dec 2026 (Bryan: "a tool that's like Proxxied but uses the high-quality cards from MPC
... The data will be attached to your user account but it can be publicly available too"),
Workshop, Print proxies (`/print`, and Print proxies in every deck's More menu) makes proxy sheets
to print on a home printer and cut out, the way Proxxied does, with MPC Autofill's community-made images
first. A project is saved to the account and changes save a moment after each edit, with Undo and
Redo (Ctrl or Cmd Z). Since 1 Jan 2027 the list sorts by last changed, last printed, newest, name,
most cards or most to reprint, and the device remembers which.

Since 7 Dec 2026 the builder uses the whole window, laid out like a design tool: the cards and the
card back on the left, the sheet in the middle and the layout on the right. Since 10 Dec 2026 the
desktop builder is a viewport-locked workbench with no outer page scroll: each pane scrolls cleanly
under its fixed heading, the sheet scales to its exact stage box, narrower laptops switch one side
pane between Cards and Layout instead of stacking Layout under the cards, and phones keep ordinary
document scroll with the sheet on top. Layout's settings are grouped into five tabs (Sheet, Backs,
Cutter, Quality, Profiles) with one "?" help button per tab instead of long accordions, and the
sheet preview renders the exact PDF page orientation, sheet labels, registration marks and turn-over
feed directions from the same code that writes the PDF.

Since 27 Dec 2026 the Profiles tab shows the same four facts for every profile (Printer, Paper, Page,
Backs; "Not set" when one is missing), with its notes folded and one row of actions: Use (or "In
use") and a More menu with Edit, Update from this project, Make default and Delete; Update and Delete ask first.
Editing opens in the profile's own place in the list, and a new profile starts with the
printer of the profile the project follows, else the default's.

Since 8 Dec 2026, from Bryan's feedback on picking cards: every picture has a magnifier (in the
picker, on each card line, on the card back) that opens a close look with + and −, the sharper copy
from 2× (MPC Autofill's image at 600 dpi, Scryfall's PNG); the sheet zooms to 1.5×, 2× or 3× and
scrolls. The Cards and Layout panels each have Close sections and Hide (the sheet takes the room,
kept on the device), an open section's heading stays in view, and long choices sit in even cells.
The card back picker lists every MPC Autofill back (487 that day; only the first 40 before, which
left out Proxy the Gathering) with a filter, and Magic's own back from Scryfall first (about
300 dpi, upscaled when printed: MPC Autofill indexes none); "New projects start with the back I
pick" keeps it in the default print profile (`cardBack`), for the page and the MCP's
make_print_project alike. Since 10 Dec 2026 the picker also offers Yama's own scan of the Magic
card back, made from Bryan's 2400 dpi scan of a real back, at 1200 dpi (descreened and color-graded
to match Scryfall's real-card palette with a pure black outer border), after Scryfall's ("Official
Magic card back, scanned"), and since 16 Dec 2026 Yama's own 1200 dpi "Proxy: The Gathering" /
"PROXYMASTER" back derived from that scan (`proxy-back`), matching the real card's colors, border,
pips and "The Gathering" with fractured `PROXY` lettering in place of `MAGIC` and
punctuation-tolerant search (so typing `Proxy: The Gathering` finds it and MPC
Autofill's variants). Also since 16 Dec 2026, Yama ships six 1200 dpi **bleed-tolerant** card backs
designed to handle ±2–3 mm duplex shifts cleanly by dropping the outer rectangular border: three
centered borderless designs carrying 6 mm of real edge-matched bleed (`proxy-back-bleed`,
`magic-back-bleed`, and `mana-compass-bleed`) and three mathematically seamless repeating patterns
(`arcane-filigree-tile`, `celestial-weave-tile`, and `dark-leather-tile`) tiled continuously in
sheet coordinates across touching same-back slots inside each card's printed area (pair with
**Sheet → Outer back bleed**, up to 5 mm, for outer-edge coverage; seamless patterns intentionally
vary in phase by sheet position after cutting). The picker marks them `Bleed-tolerant` (and
`Seamless`) and offers a **Bleed-tolerant only** filter. A card's MPC Autofill images can be narrowed by file name, maker or tag,
which finds a printing when its maker named the file with a set code, artist or frame, and "Search
all of its images" asks for every one MPC Autofill has (up to 400, not the usual first 40). The top of the layout says which print profile the settings follow, or
what they were changed from, with Save into it and Back to it; the header has Save now. The four
upscalers are described side by side, with what this project's pictures get. The sheet draws the
cut line with the corners the cutter cuts; with Silhouette Card Maker its template's corners are
said instead of a switch that changed nothing.

Since 27 Dec 2026 the layout says what to pick (Bryan: "On all these things I have a bunch of
options. We should probably have 'recommended' somewhere, right?"): "Recommended" sits on the choice
that suits nearly everyone (same end first by hand, double-faced cards two-sided for deck and deck box, 3 corners, 1200 dpi,
AI upscaling, best quality, MPC Autofill first, stretched edges), and the "?" of the Sheet, Backs,
Cutter and Quality tabs opens with the recommended way, the settings that depend on how you cut
included. Marking changes no setting.

- **Cards in.** Paste a list (Moxfield, Archidekt and Arena lines, `Sol Ring x2`, a bare name,
  headings and comments skipped, Maybeboard and Considering left out), add one of your decks
  (its commanders and main deck), import an MPC Autofill `order.xml`, or upload your own pictures.
  Yama looks each name up: a double-faced card gets its back face, a token is searched as a token.
  A line with `[mpc:<id>]` keeps that image, so a list copied out comes back the same.
- **Pictures.** Each face gets MPC Autofill's sharpest English image of the card as printed (since
  7 Dec 2026: other art, AI art, alternate names and textless versions after the rest, dpi up to
  1200, an upscaled scan counted as 600, then the larger file), or Scryfall's printing when MPC
  Autofill has none; a project can prefer Scryfall, or rank MPC Autofill's images by how many Yama
  accounts picked each or in MPC Autofill's own order. Every picture shows its resolution (1200
  dpi best, 800 great, 600 good, below that low), on its line, in the picker and summed up over
  the cards. Holo stamps: each picture is looked at in the browser, and by default one with a stamp
  gives way to the best without (as sharp, or a step down); the picker filters to "No holo stamp"
  or "1200 dpi only" and marks other art. Change any face from MPC Autofill (search another name),
  any English Scryfall printing (frame and treatment named), or your own upload, on one line or
  every line of that card; a picture chosen by hand stays. A card back comes from MPC Autofill's
  backs or an upload; a card can have its own back. Uploads stay in the browser (IndexedDB, keyed
  by their SHA-256), are never shared, and show as missing anywhere else.
- **Layout.** Letter, Legal, Tabloid, Super B, A4, A3 or any size, portrait or landscape; Magic
  (63 × 88 mm), poker (2.5 × 3.5 in), Japanese or any card size; columns and rows (as many as fit,
  or set), space between cards, moving the grid, slots left empty; bleed around each card (0 to
  5 mm, each card can have none) taken from the image's own (MPC Autofill's are about 3 mm) or made
  by stretching or mirroring the edge or black; cut guides at the corners or as lines across the
  page, ticks in the margin, solid or dashed, any colour and width, on the backs too if asked;
  Silhouette registration marks (type 1, at least 10 mm in) with a warning when a card covers one;
  duplex on the long or short edge, or turned over by hand, other end first (8 Dec 2026) or same
  end first (22 Dec 2026: both sides measured from one paper edge),
  with the backs' own offset and turn (backs printed upside down on the sheet where the turn
  mirrors rows, so they read upright on the cut card); a
  double-faced card printing **Two-sided for deck and deck box (2 cards)** by default
  (`dfcBacks: "pair"`, default since 31 Dec 2026: the same two-sided card twice, one for the deck and
  one for the deck box), with **Two-sided only (1 card)** (`"behind"`), **Front in deck + two-sided
  (2 cards)** (`"both"`, the default from 18 to 31 Dec 2026: a regular-backed front copy for the sleeved
  deck plus a two-sided one for a clear sleeve) and **Separate faces (2 cards)** (`"beside"`, with a split-faces banner and one-click
  switch in the builder) still selectable; **Put double-faced cards on their own sheets**
  (`dfcOwnSheet`, default on since 18 Dec 2026 — keeps regular-backed cards on the regular deck
  sheets and starts two-sided cards on fresh final sheet(s) with sheet-level badges,
  one-click jump/move controls, printed `(two-sided)` sheet labels, and quick regular/two-sided sheet
  range picks in the print dialog; Plan → MakePlayingCards offers the same default, two-sided
  only, and front in deck + two-sided);
  resolution 300,
  600, 800 or 1200 dpi (1200 by default); pictures below it upscaled with AI (Real-ESRGAN, for those
  under 600 dpi), Lanczos, bicubic or not at all; a holo stamp still on a picture is printed, painted out, or
  (since 27 Dec 2026) emptied with its notch and the break in the frame kept, a spot for a real holo
  sticker; a stray light line at a picture's edge (some Scryfall scans have one) no longer
  stretches into the bleed; brightness,
  contrast, saturation and gamma for a printer that prints dark, with a `Colour test sheet` for foil
  and other paper (since 27 Dec 2026: one card at eight labelled settings, A with no change, up to
  600 dpi; the one picked by eye goes on the project or in that paper's print profile, and nothing
  is brightened because a card is foil); the order on the sheets (as added,
  name, type, colour, mana value); a small label on each sheet (project, sheet, side) in the bottom
  or left margin. The sheets show as they'll print, page by page, fronts or backs; tap a card to
  change its picture.
- **Cutting marks** under **Fronts and backs** lets you choose Front (default), Back or Both
  sides for A4 landscape, same end first by hand, Electrostatic Mat and Studio-compatible three
  marks. For separate print runs, print Fronts, then choose **Add cutting marks to the backs**
  under **Backs only**. Back cutting is experimental. These choices apply to one export.
  With both sides marked, choose **Fronts up** or **Backs up** under **Cut file for** to download
  the matching Studio file, cut test or template. This leaves the PDF unchanged. Cut each sheet
  once, from the chosen side. To compare edges, use two sheets. The builder previews front cuts.
  Calibrate duplex alignment with the usual front-cut pair first. Back marks move and turn
  with the artwork. Cut files reflect occupied rows and grid placement,
  keeping the mat's cutter correction in machine coordinates. The standalone cut test uses that
  back view. Read the remaining error facing the marks. The combined calibration reader assumes
  front cuts and cannot read a back cut.
  On the ET-8550 use actual size, manual feed and the same end first. Try plain paper, then one
  fully dry sheet of Crowned 313 gsm. For a back cut, load backs up, long edge first, square upper left on the
  powered Electrostatic Mat. Choose CAMEO 5 in Studio on the Alpha for the three-mark file.
  Cancel on a failed scan. Check alignment and both edges before a batch. Physical registration
  and any improvement in fraying are unverified.

- **Cutting machines.** Silhouette Card Maker (since 7 Dec 2026): pick it under Cutting machine and
  the sheet takes Silhouette Card Maker's layout for its paper and card (Letter, Legal, Tabloid, A4,
  A3, Arch B; Magic, poker, Japanese; normal or borderless; 3- or 4-corner marks), with a link to
  the Silhouette Studio template that cuts it (free edition too). Or Silhouette type 1 marks on a
  layout of your own, cut with Yama's SVG template. Since 7 Dec 2026, from the first test cut on a
  Cameo 5 Alpha: a 4-mark sheet whose cards print in the bands the Alpha scans (Studio hatches the
  sheet's top and bottom down to the marks' ends) is stopped, with "Use 3 marks" (Studio set to
  CAMEO 5) as the way out; the layout panel and the print dialog walk through the whole cut (which
  machine to choose in Studio for the marks, the plain paper size at 100%, the sizes to measure
  before cutting, fronts up on the mat, Test Cut on a scrap, cancelling a failed scan); and the cut
  settings for a paper (material, blade, force, speed, passes) can be noted and kept in its print
  profile. Since 8 Dec 2026, from printing and cutting at home: the fronts are left white near the
  marks past half a millimetre outside each card's rounded cut, so the machine can't take a black
  border for a mark (the nearest card went from about 1 mm to 2.6 mm on Letter); the sheet is
  turned over by hand for the backs by default, its pages portrait as the paper goes in, with a
  note and arrows on the fronts' end that goes in first for the backs; and the steps add opening
  only the template in Studio, the printer's settings, banding and its alignment, drying
  overnight, and what to change, in order, when a cut doesn't go through; each SCM front's
  label (project, date, sheet, template) runs between the marks. Since 15 Dec 2026 (aligned with
  Card Maker and verified on Cameo 5 + Electrostatic Mat): Yama exports ready-to-open `.studio3`
  cut files directly for US Letter and, since 29 Dec 2026, A4 (portrait or landscape, CAMEO 5, 3
  marks at 10 mm inset) with a
  **Cutting mat** switch for **Standard 12 × 12 in** (`12x12`, `TG1`) or **Electrostatic 12 × 12 in**
  (`electrostatic_12x12`, `TG12`, patching all three Studio PageSetup copies and the 3.9 mm height
  offset; for landscape sheets, where Studio 5 forces `width <= height` on the Electrostatic Mat, Yama
  writes a square Custom page (`11 × 11 in` for Letter, `297 × 297 mm` for A4) with a `73.5 mm` or
  `97 mm` bottom registration-mark inset so all three marks and cut paths match a landscape sheet
  aligned to the top-left of the virtual page; no A4 file had been cut when they were added, so the
  pages say to make the first A4 sheet plain paper), plus R12 `.dxf` export (opens in Silhouette Studio Free Edition on any paper size) and
  cleaned `.svg` cut templates (cut outlines only, no registration marks). A plain-paper **Cut test
  sheet (PDF)** with staggered ±2.5 mm edge scales dials in **Cut offset** (`Landed right` /
  `Landed down`, ±3 mm) and flags any card or shifted cut crossing Studio's 10 mm cut border (on a
  borderless Card Maker sheet, its 3.5 mm border). Since 27 Dec 2026 the sheet numbers its cards and
  prints lettered gauges at the paper's edges, and **Read the cut test sheet** (Layout, Cutter) reads
  it twice: the gauges before cutting (where the printer put the page, and a warning when it didn't
  print at 100%), then every card's scales after cutting. It fits the readings to one shift, which
  Cut offset cancels, plus a turn and a stretch, which no offset can, and says which to look at (a
  crooked sheet on the mat or a misread mark, or a scaled print or the cutter's distance setting).
  Each sheet goes in the print profile's **cut log**, kept by mat, with **Use the average**; fix a
  shift there or in Studio's own Print & Cut calibration, never both. The calibration sheet carries
  the same marks and scales on its front, and scales across the backs' edges, so with backs one
  sheet checks both. Both draw each card's corners as they're cut, in red, with curves 0.5 mm apart
  round them, to see a corner cut wrong (the blade's doing, which no offset fixes).
  Custom Silhouette layouts also gain configurable mark arm length (5–20 mm), adaptive corner
  clearing, and the full step-by-step guide; Cameo 5 cut force goes up to 50 across Layout, the
  print log and MCP. Cutting steps cover Electrostatic Mat bed power/protective sheet setup,
  checking a corner before unloading the mat, outside-edge mark dimensions, macOS ICC preset
  Scale-to-Fit traps, Epson's single-sheet Rear Paper Feed Slot 20 mm margin trap, and leaving
  colour sliders at 0 with an ICC ColorSync profile. Print proxies, Calibration sheets and Cut test
  sheets also include an **Open PDF** button (opens the PDF directly in a new tab on `yama.ing`, or
  launches macOS **Preview** directly under local `npm run local` dev on macOS).
- **Backs.** The outer cards' backs reach 2 mm further past the sheet's outside edges (Layout,
  Sheet), so a back that shifts on the second pass through the printer shows no white there. Turned
  over by hand (either end first), a landscape sheet prints turned to portrait so backs land behind
  their fronts upright. Both fronts and backs (Fronts and backs, Backs only, and both pages of the
  calibration sheet, since 15 Dec 2026) print turn-over directions and hand-flip arrows in the
  margin (falling back to the left or top margin on tight duplex sheets or Cameo 5 Alpha 4-mark
  sheets) so either side can print first, with a switch in Layout → Backs (`Print turn-over
  directions on both sides`), labels kept clear of bordered printers' 3.5 mm edge, regular back
  labels leading with active back alignment settings when non-zero, a warning when a tight margin
  or 4-mark scan band leaves no room, and a visual rear-feed flip diagram showing
  whether the corner square (■) end goes in first or last (also shown in the print dialog and as a
  one-line cue when previewing Backs). The Silhouette cutting steps in Cutter (folded behind one
  disclosure) also cover blade depth 5–6 for thick card stock, peeling a sticky mat face-down away
  from cards so they stay flat, and Cameo 5 Alpha's Electrostatic Mat.
- **Back skew gauges** (added 13 Dec 2026, removed 16 Dec 2026): the per-sheet `Print skew gauges
  on the backs` (`backGauges`) rulers started at 0 mm inside the outer back bleed on white patches
  and could show through onto cut cards whenever backs shifted. Removed from real proxy sheets (and
  stripped automatically from existing saved projects) in favour of the low-ink **Calibration
  sheet** for baseline back alignment and the flatbed **One-time back adjustment (crooked front)**
  scan for one-off crooked sheets.
- **Calibration sheet** (since 13 Dec 2026, in place of the duplex alignment test, after the same
  sheet in Bryan's Card Maker app). Layout → Backs, `Calibration sheet (PDF)` (also under the
  print dialog's More files): two plain-paper pages fed exactly as a sheet of cards is, almost all
  thin black line. Every card slot gets four see-through scales about 10 mm in from the middle of
  each edge: the back prints the scale (0.5 mm rungs, longer each mm, ±4 mm, a blue 0, numbered
  every 2 mm, L/R on tops and bottoms, U/D on sides) drawn with the current Turn the backs, Backs
  right and Backs down, exactly where that slot's back prints; the front prints one 0.3 mm pointer
  line where a perfect back's 0 would be, through the sheet as the backs are mirrored. Held to a
  light from the back, where each pointer crosses its scale is the correction there. Both sides
  carry paper-edge gauges (lettered on the back, numbered on the front, the blue line 4 mm in,
  drawn square to the paper on a turned back) clear of the label and feed note; the front's words,
  with a 50 mm ruler, are on one card and the back's on another, so they don't show through each
  other; the back's label names the settings it was printed with and each back card its number.
  Below the button, `Type the calibration readings` takes each card's four readings (R0.5, L0.3,
  D0.2, U0.1 or a signed number; any box may be empty) and fits one rigid move of the whole back
  page by least squares (a shift and a small turn about the page's middle), shows how far the
  readings miss it and warns past 0.35 mm, and offers new Turn the backs, Backs right and Backs
  down (to 0.05° and 0.1 mm), changed only on "Use these numbers". Nothing moves one card alone.
  `Print the calibration sheet with these corrections` (since 13 Dec 2026, on by default, kept
  with the project, `calibrationCorrected`): on, the backs print with the current corrections, so a
  working fix reads 0 on every scale and the reader says so (misfit ≤ 0.35 mm, turn under 0.05°,
  shift under 0.15 mm); off, they print raw, as if every correction were 0, and the readings are
  the whole fix, from 0. The sheet's labels say which it was and the back settings used (the turn
  to 0.01°).
  Since 27 Dec 2026 it is the cutter's test too: the front has the project's Silhouette marks and
  the Cut test sheet's scale across every card edge (each front numbered), and the back a red-0
  scale across every back's edges. After reading it against the light, cut it with `Its cut file`
  beside the PDF (every card's place; the project's own cuts only the places its cards fill) and type where the cut crossed them in Layout → Cutter, `Read the cut test sheet`, with
  `Sheet you printed` on Calibration sheet and `Printed and cut with` matching the sheet's label and cut file name; its
  `Backs of a cut calibration sheet` takes off the cut's own error and sets the back alignment too,
  for card stock light won't show through.
- **Calibration log** (14 Dec 2026, after Card Maker's). Every sheet read goes in the calibration
  log of the print profile the project uses (the one it last applied, else the default): "Use these
  numbers" adds it, and "Only add this sheet to the log" adds it without changing the settings. The
  log shows each sheet's date, what it was printed with, what it says the settings should be and
  its fit; a sheet can be left out of the average or removed. Under it, the average (to 0.05° and
  0.1 mm), how far the sheets differ, whether they agree (within 0.1° and 0.3 mm) and "Use the
  average". Hand feeding lands each sheet a little differently (about ±0.5 mm a sheet on the
  ET-8550's rear slot), so the average of several sheets beats the last, unless they are more than
  1.5 mm apart (2 Jan 2027): then the paper sat in different places in the feeder, the reader says
  not to use the average, and it can't be pressed until the odd sheets are unticked
  ([how to measure and set it](print-alignment.md)). Since 15 Dec 2026, each
  logged calibration sheet can record the paper/card stock used (API, MCP and `CalibrationReader`,
  with a `Mixed paper` warning when used sheets mix stocks, because plain paper and heavy card
  stock feed in opposite vertical directions on rear-fed printers). Since 22 Dec 2026 each sheet
  also records how it was fed (which turn, portrait or landscape), and the average uses only the
  sheets fed as the current settings feed; older sheets show `Not recorded` and count for every
  turn but same end first. When every logged sheet was fed another way, the reader warns and offers
  to set the corrections to 0. The log is the profile's
  own: saving settings into the profile keeps it, and no project or shared project holds a copy.
- **Calibrate** (28 Dec 2026, `/print/calibrate`, under Print beside Projects). The calibration sheet
  without a project: choose a print profile, make its sheet and cut file with the feeding steps, read
  the backs against a light and then the cut, and see both logs. The steps here and in a
  project's Print name the paper size to choose, since a saved Mac preset can leave it on another. Use these numbers saves the backs,
  Cut offset or both straight to the profile, and they can be typed in by hand there too, with the
  cutting mat. The same readers stay in a project's Layout. Each paper has its own: `Add a paper`
  makes a profile for one of your papers that has none with this printer, or a new one with its size
  (the open profile's to start), with the cutter's offset and backs that say "Not calibrated for this
  paper yet". Since 30 Dec 2026 the form can copy the back alignment of another paper on that printer,
  turned the same way, and the profile's notes say where it came from; a paper with its own already
  keeps it, and the form shows it. Since 29 Dec 2026 it is laid out for the paper's own size (`paperSize.ts`): the form
  says the layout before you add it. The same size keeps the open profile's layout. On another, a
  Silhouette Card Maker layout becomes its standard one for that paper (A4: 8 Magic cards, 4 × 2
  landscape), keeping the card, mat, turn, bleed and quality, with borderless off, and 3 marks where
  4 don't fit; any other layout keeps its grid, as changing the Page in Layout does. A size with no
  layout says why and isn't saved. A paper with no size saved gets the open profile's layout, and the
  form asks for its size. The list names each profile's printer and paper, and says
  when one isn't set; `Edit details` changes them, and the page says when no sheet has been logged on that paper. Another mat shows that mat's own
  offset. A sheet read on another of your papers sets that paper's numbers, and says so.
  What's typed for one paper stays with it while another is shown, and a cut is read from the last
  sheet made for that paper's profile, never another's.
- **Print profiles.** Save the settings as a named profile with the printer, paper and the
  printer's own settings in your words; use one on a project, update it, or make it the default
  new projects start with.
- **Printers, papers and cutters** (28 Dec 2026). A profile names a printer, a paper and a cutter, and
  the measured numbers are theirs: Cut offset is the cutter's, for each mat; back alignment and colour
  are the printer and paper's, the alignment for each way of turning the sheet; the cutting machine's
  settings are the paper and cutter's. Correct one and every profile with it has it. A new paper
  starts with the cutter's offset and no back alignment: another paper's only if you choose to copy it. Where profiles made
  before this had different numbers for one cutter or paper, each keeps its own until you say which
  is right. A sheet logged on two profiles counts once, one printed from the wrong paper's profile
  counts for its own paper, and cut tests from before you calibrated the cutter in Silhouette Studio
  leave the average once you note the day.
  **Equipment** (`/print/gear`) lists them with their notes, what was measured and which profiles use
  them, and merges two that are one. For a printer with a paper it keeps what to choose in your
  computer's print dialog: the preset and which computer it's on, media type, ICC profile, quality,
  feed, thick paper, drying time, colour management, scale and notes, with alternatives and one to
  use. The one to use shows on Calibrate and in the Print dialog. Yama changes nothing on the computer.
  When a profile or project is laid out for another size than its paper is saved as, Calibrate and
  Layout say so before a sheet is made (29 Dec 2026), and change neither. Sizes within 1 mm are the
  same, either way up, and a paper with no size says nothing.
- **Projects follow the profile** (28 Dec 2026). A new project uses its profile's numbers as they
  are, so measuring again corrects its next PDF and cut file. A project made before keeps its own
  copy until you press "Use the profile's" in its Layout; a number typed there is that project's own,
  with "Save these to the profile" beside it. A cut file already downloaded can't change: the print
  log lists the ones made with an offset that's out of date.
- **Print.** The PDF is made in the browser: fronts only, each sheet's fronts then its mirrored
  backs (duplex), or the backs alone, all sheets or a range. Under `Backs only` (since 16 Dec 2026),
  **One-time back adjustment (crooked front)** lets you drop a flatbed scan (PNG or JPEG, 200 dpi
  recommended) of a front sheet that fed crooked — Yama reads the file's DPI, locks onto the
  Silhouette registration marks in any orientation, shows an upright crosshair preview, optionally
  subtracts a saved straight-front baseline to cancel scanner glass margin and normal front drift
  (a scan 0.3 to 3 mm off the paper's size isn't applied until you choose the corner the sheet was
  pushed into, since 22 Dec 2026),
  and fills temporary Turn / Right / Down values for that print alone (or you can type one-off
  values by hand) without changing the project's saved settings, profile or calibration log. Since
  17 Dec 2026, active grid offsets (`offsetX`, `offsetY`), cut offsets (`cutShiftX`, `cutShiftY`),
  and back alignment (`Turn`, `Backs right`, `Backs down`) print at the front of the sheet's margin
  label on fronts, backs, calibration, and cut-test sheets (picking wider margins or compacting
  before truncating any offset), **Layout → Backs** includes an independent **Print cut guides
  outside the black border on backs** toggle (`backMarginGuides`: cut-line ticks in the white margin
  outside the black outer bleed, clipped clear of the feed note and offset label without touching
  front guides), and **Layout → Sheet** shows full-grid front and back margins plus live
  trailing-edge clearance (`mm` and `in` relative to the final `1.5 in` / `38.1 mm` inkjet
  pinch-roller handoff zone), offering a validated **Keep layout (custom Silhouette)** switch when
  `Move right` / `Move down` or grid counts diverge from a static Silhouette Card Maker template,
  anchoring hand-flipped landscape front margin labels toward the leading end with the trailing 1.5
  inches reserved out of the label span, and offering one-click **Shift away from trailing & down**
  (exact `0.1 mm` 2D shift away from the trailing edge and down below the top registration marks
  toward the mark-free bottom-right corner), **Landscape 3 × 2 clear of trailing 1.5 in** (~77 mm /
  3.0 in clear trailing margin on US Letter while keeping landscape orientation and hand-flip
  settings intact, or explicit left/right clearance presets on auto-duplex landscape sheets), **Move
  to top edge**, **Center**, and portrait leading-edge presets (Portrait 3 × 2 on US Letter,
  Portrait 2 × 2 on A4). When
  a project with split double-faced cards (`Beside front`) already had fronts printed, `Backs only`
  also offers **Print opposite face behind split double-faced cards (this print only)** (with
  per-slot checkboxes and a live single-sheet back preview) to print each split slot's opposite
  face on its back without shifting slots or mutating the saved project (composing with one-time
  front-scan alignment). Projects with two-sided cards also show a sheet breakdown (with one-click
  `All`, `Regular backs`, and `Two-sided` sheet range buttons when separated) and an inline **How
  to print double-faced cards** guide. MPC Autofill's images go in as they
  are when nothing needs doing, clipped to the bleed; other pictures are redrawn: upscaled, colour
  changed, stamp painted out or emptied, bleed made. The dialog says beforehand how many pictures will be
  upscaled and how, and the PDF's rough size, and stops a print that would put a registration mark
  on a card or needs an upload this browser doesn't have; the PDF asks the print dialog for actual
  size. A redrawn picture is saved as JPEG at 100 (since 7 Dec 2026), or at 92 for a smaller file
  (Layout, Quality). A card printed many times is stored once. Each PDF goes in the print log (`/print/log`)
  with what it printed and the profile it used, and afterwards a note and "came out well" or
  "needs a reprint", and each cut tried on it with the machine's settings and whether it went
  through (since 8 Dec 2026). More files: every card's picture (and its back) with its bleed as a ZIP, a
  cutting template (SVG, the first sheet's cuts with rounded corners and the registration marks),
  the two-page calibration sheet with a 50 mm ruler, printing tips, and the list (with each
  scan's id and each printing).
- **Every setting on the sheet** (since 19 Dec 2026; Bryan: "make sure we're printing all the
  details and stuff that we can about settings onto the sheet"). Besides its label, each side of a
  sheet and the calibration sheet's front print a second line in another margin (the numbers alone
  when the words don't fit; left off only when the label and feed note take every margin), and the
  Cut Test Sheet prints it inside its second card, clear of the scales, listing every setting that
  decides where the ink and the cut go, zeros included: the saved profile
  the settings are (or "changed (not saved)" and the one they came from, or "No saved profile"),
  paper, layout and marks, bleed, dpi, grid shift, the cut mat and cut offset, on backs their turn,
  right and down, outer bleed and how the sheet is turned, then the time and Yama's build. The cut
  offset prints as the reading it is ("Cut landed right 0.00 mm, down -0.60 mm": the cut file
  moves the cut the other way), the Cut offset fields step by 0.05 mm and say which way the files
  move the cut, and cut files' names carry the offset baked into them. Silhouette Card Maker's own
  template is offered only when it cuts the sheet as Yama's file would: every slot, no cut offset
  and the standard mat it is set for (it was offered "Lined up" with the Electrostatic mat and an
  offset saved, and would have cut without the offset). The calibration sheet's date is the
  browser's day, as every other sheet's. A review of the print and cut geometry by Codex, Gemini
  and Claude (19 Dec 2026) found the PDF and every cut file agree to within 0.035 mm, and the cut
  offset's sign right in each format.
- **Status.** A project is in progress or done: on its page, the list (filtered by it) and the
  More menu of the deck it was made from.
  The same cards can be ordered from MakePlayingCards instead (the Yama print helper or
  `order.xml`, as Print with MakePlayingCards does) when every face is an MPC Autofill image.
- **Selective reprints.** Since 17 Dec 2026 (Bryan: "some cards are going to fail or break while
  we're printing them … We need a way to just print, check, and print some of them easily. For
  example I have about 8 to 10 cards I need to reprint due to issues with cutting, etc."), any card
  line in a project can be checked for reprint right in the Cards panel (with per-card reprint copy
  counts for multi-copy lines and `Both` / `Deck` / `Deck box`, `Both` / `Deck front` / `Two-sided` or `Both` / `Front` / `Back` part
  choices for double-faced cards), directly on the sheet preview via **Pick to reprint** (including
  **Mark whole sheet**), or inline inside the **Print** dialog under **Selected cards**. Reprint
  marks save privately on the project (persisting across Fronts → Backs passes and devices, never
  altering full-project sheet positions, total copy counts, collection batches, or shared links),
  show a `to reprint` badge on `/print` and in MCP `get_print_projects`, pack the checked cards onto
  fresh `(reprint)` sheets with matching PDFs, `.studio3` / `.dxf` / `.svg` cut files covering only
  the occupied reprint slots, live **Reprints** sheet previews, and `reprint` entries in the print
  log. Reprints share sheets: since 22 Dec 2026 double-faced cards print beside the others here,
  even when the project keeps them on their own sheets. Marks stay checked until you uncheck cards
  as you inspect them or press **Clear** / **Clear reprint marks** (undoable).
- **Reprint projects.** Since 1 Jan 2027 (Bryan: "make it easy to add the reprinting cards to a new
  reprint project or something like that so I can combine them up to 8 cards"), **Add to a reprint
  project** beside a project's marked cards puts them in another project, and **Combine reprints** on
  `/print` does it for every project in progress with marks at once (a Done one's are usually left
  over; its own page still offers them). Yama offers the newest reprint project that
  isn't printed and has room, else a new one ("Reprint 03" after "Reprint 02"), laid out like the
  project the cards came from; any other project not printed yet can be chosen instead. It picks the
  cards that fill one sheet, and the rest stay marked for the next. Each card keeps its picture and
  its back, prints once per mark (a double-faced card too), and says which project it is **From**.
  Its marks come off where they were, in the same save, and Undo doesn't bring them back. A reprint project says how many spots its sheet has free, and
  doesn't offer **Add to collection**: its cards replace ones already counted.
- **Different pictures on one card's copies.** Since 1 Jan 2027 (Bryan: "We need the ability to have
  multiple different arts for a card in a print. They don't all need to have the same art"), the
  picture picker has **One picture** and **Different pictures**, and a line with more than one copy
  has a **Different pictures** button. Press each picture you want: the copies are shared out evenly
  (12 Forests go 6 and 6, then 4, 4 and 4), − and + move one between pictures, and **Copies in all**
  changes the total. Pressing a picture again takes it out and the others get its copies. A card with
  one copy gets one more for each extra picture. **Use these pictures** puts them in as one undo step,
  each picture a line of its own beside the others. An assistant does it with `copies` on a
  `set_print_project_art` pick.
- **Custom cards.** Since 14 Dec 2026, **Custom cards** (`/print/custom`, from Print proxies' header,
  or right inside a print project's Add cards panel, each card line's More menu, and the picture
  picker's Custom card tab) lets you reskin real Magic cards or create new custom cards and tokens
  for printing. Start from any Magic card in Yama's catalog to prefill its mana cost, type line,
  rules text and stats (an adventure, split or flip card brings all its parts' rules); renaming it
  fills the Godzilla-style official-name nickname bar beneath the title automatically. Drop in custom artwork (or use Scryfall's art crop), drag on the live preview
  to frame and zoom, choose from five frames (Borderless full-art, Dark showcase, Classic modern,
  Extended art, Full-art land), adjust color scheme, legendary crown, rarity gem, text box opacity,
  font style, and set/collector footer, preview the 3 mm bleed cut line, or download standalone
  1200 dpi PNGs with or without bleed. Recipes save privately to your account while custom artwork
  stays in your browser; **Import pack** and **Export pack** bundle recipes and artwork into a
  single `.yama.zip` file to move whole themed decks between devices. Print projects reference
  custom cards directly and render them natively at the sheet's exact DPI (up to 1200 dpi) and
  bleed; shared projects hide custom faces just like local uploads. Assistants can list and draft
  private recipes with `list_custom_cards` and `save_custom_card`.
- **Sharing.** Private, Link only (anyone with `/print/s/<token>` sees the sheets and can make the
  PDF or, signed in, save a copy) or Public (that, and listed on the profile under Proxy sheets).
  Shared names and pictures' words go through the public text filter, an upload's file name isn't
  shown, every shared project has a Report link (`/print/s/<token>/report`), and a new link ends
  the old one.

The scanner learns a project's MPC Autofill images when it's saved (since 10 Dec 2026): their art
is embedded on the server and kept as numbers only, for that account's scanner alone, so the
printed proxies scan as proxies of their cards. Since 16 Dec 2026, Custom cards in your library
also compute 128-d vectors locally in the browser (using the scanner's `embed.onnx`) on save,
duplicate, `.yama.zip` pack import, or **Sync to scanner**, keeping uploaded artwork private on
your device (see Scanner).

Where MPC Autofill's images come from: it makes none. It indexes about 280 community Google Drive
folders (6 Dec 2026), most of them cards rebuilt from clean frames, text and art (Proxyshop,
Photoshop templates) at 800 to 1200 dpi with 3 mm of bleed, some alters and some upscaled art;
each image names its source, and quality follows its maker.

AI upscaling (7 Dec 2026, Bryan: "I don't know why there's no AI upscaling"): Real-ESRGAN runs in
the browser, on the GPU where it can; its model and GPU runtime download once on first use
(about 11 MB, pinned and checked). An assistant can read print projects, make one from a deck or a
list, mark one in progress or done, and note a cut tried on a print or how it came out
(`get_print_projects`, `make_print_project`, `update_print_project`). It can also read print
profiles with their back alignment and calibration log, create/clone, update or delete a print
profile (including per-paper back alignment and cutter mat), and add a sheet to a profile's log, setting
the back alignment to the log's average when asked (`get_print_profiles`, `save_print_profile`,
`record_print_calibration`). A new profile for a paper with a saved size is laid out for that size
(30 Dec 2026), or refused with the reason when its layout doesn't carry over. `update_print_project` can switch a
project to another profile (`profile`), as Use does in its Layout, and `save_print_profile` can leave a logged
sheet out of its average, count it again or remove it (`sheet`). Since 27 Dec 2026 it reads a profile's cut log too, and adds a cut
test sheet to it, setting Cut offset to the average of the sheets cut on the profile's mat when
asked (`record_cut_check`). Since 28 Dec 2026 it reads and keeps printers, papers and cutters with
their numbers, notes and print dialog settings, says which number is right where profiles differ,
merges two that are one, and notes a calibration done in Silhouette Studio (`get_print_gear`,
`save_print_gear`, `save_print_numbers`, `save_printer_preset`, `record_studio_calibration`), has a
project use its profile's numbers as they are (`update_print_project`'s `use_current_numbers`) and says when its cut file is out of date. A profile's colour (brightness, contrast, saturation, gamma) shows in
both print reads when it isn't "no change", and `save_print_profile` sets it (`colour`).
Since 2 Jan 2027 `get_print_profiles` with `guide` true (and the resource
`yama://guide/print-alignment`) returns [print-alignment.md](print-alignment.md): how to read a sheet
from photos, which way each number goes, and when not to average. `record_print_calibration` works a
cut sheet out from where each card's cut sits on its back (`cut_backs`, less the cutter's own miss,
`cut_fronts`), and refuses the average of sheets more than 1.5 mm apart.

Since 16 Dec 2026 a project marked done offers **Add to collection**: whole sets of its cards as
proxies, unfiled or in a box, each under the printing it pictures or Yama's reference printing,
with a preview first and a tick before a second batch. Nothing is added by marking done or
printing. An assistant stages the same with `record_print_batch` (crediting copies already entered
by hand), adds cards to the end of a project in progress with `add_to_print_project`, picks or replaces card artwork by MPC Autofill id or Scryfall set and collector number, or the card back, with `set_print_project_art`, takes lines out or changes their copies with `remove_from_print_project` (30 Dec 2026; a printed project only after its printed sheets, so no printed card moves), and reads a
project's version, sheet slots and recorded batches. Not yet: printing without an account, Cricut layouts, deck links and CSV
import, a deck's tokens added for it.

## Game night

Since 27 Nov 2026, MCP can preview and stage one explicitly exported missing Mythic Tools game with `import_mythic_game`. It reuses the bridge’s member mappings, validation and duplicate candidates. Applying rechecks the frozen preview; credentials never reach Yama, and account linking remains outside this tool. Updates and links use the bridge page.


### Life counter

1–6 players, rotated panels with the commander's art behind each life total (artist and copyright credited on each panel; switch to mana colors per device), commander damage and tax, poison and counters, monarch, initiative, day/night, undo, works offline and syncs later. Roll for first or pick who goes first (passing the turn never guesses it); knocking someone out asks who did it; the finish sheet asks how the game was won and how fun it was, and takes a note (all optional). An optional clock (per device, off by default) shows how long the turn and the game have run; it reads the times the game already records, so it works offline and a finished game's page says how long it ran. If people sat down somewhere other than setup put them, unlock the table with Seats in the top bar, long-press any player's name chip to pick them up and drag them onto another seat in one gesture, or use Swap places in the table menu (which also opens drag-to-swap on the table); turns then go around in the new order, and each player keeps their totals and history.

Since 21 Nov 2026: Undo reaches changes already saved to Yama by recording their opposite as a new event (life, poison, commander damage, counters, casts, monarch, initiative, day and night, swapped places, a knockout), and says why where it can't (a passed turn, who goes first, a changed player or commander); Redo is off with nothing to redo. Day or night shows on the hub and in the strip under the bar. Names sit on a row of their own clear of the commander-damage buttons and the hub at every player count; on the smallest panels those two buttons give way to the name, which opens the sheet that has both. Drawers open above the top bar on a laptop or tablet. Saving a game lands on setup with "Saved: X won" and the game already in Recent games. With a playgroup chosen the Devices choice stays, the game is shared with its members without the QR code opening, and the seat sheet has Next to move through the seats. A finished game's page says who was knocked out and by whom, and a logged game shows its day without an invented time.

Since 14 Dec 2026: each panel's commander damage defend and attack buttons use larger tap targets (54–64 px on normal panels, 48 px on narrow panels), and per-player dialogs (the player sheet, "Out of the game?", and "Knock out") turn to match the orientation of that player's card on screen.

Game types are Commander, Constructed, Limited and Other (since 17 Nov 2026 Limited: draft and sealed, 20 life, two players). Outside Commander there's no commander to pick: a seat may tap its deck's colors instead, which fill its panel and name it (Azorius), and commander damage, tax and the commander-damage win don't show. Two players can play a best-of-three or best-of-five match (Limited starts on best of three): each panel shows its games won as rings, the table menu says where the match stands, finishing a game offers "Save and start game 2" (or Save and stop the match), and the player who lost picks who plays first in the next game. Each game is saved and counted as its own game; its page lists the match's other games and the score, and Recent games says "Limited, game 2 of 3".

Since 14 Dec 2026: In Commander games, each seat backed by a known list (one of your saved decks or configurations, a friend's public deck, or a stock precon) shows Yama's computed 1–10 power level for that exact current list — alongside the bracket chips during setup and seat editing (updating immediately when switching "Which list"), as a compact `Power X.X` badge on each player's score-screen panel and "My seat" opponent tiles, and with the full ±margin and plays-like bracket in the player sheet. Seats with only a commander name, a typed deck name or a past-played entry without a list show nothing, and an upgraded saved deck always uses its own list's power rather than a stock precon's. The reading rides in the game setup and mid-game `"seat"` events, so it works offline, survives rematches and resumed games, and syncs to shared-table followers without extra API calls.

Since 31 Dec 2026, **Pick decks** (beside Players and decks, for a Commander game with two or more players) picks from your own decks for your seat and any seat you lend one to. It keeps them within 0.4 of each other in Yama's power level where it can and 0.7 otherwise, says how far apart they are, leans to decks that haven't been played for a while, and says when those two last met and who won. A friend's own deck stays and sets the level. Keep holds a deck while Another match draws the rest again. It leaves out configurations, planned decks and lists under 95 cards.

### Shared table

Every phone joins the game by QR code; the host phone stays in charge and works offline.

Since 27 Nov 2026 the host phone can hand the game to another: a signed-in phone following it taps "Keep the game on this device" in the table menu, the host phone asks its holder "Hand the game to Sam's device?" (Yama names the account that asked), and on yes it uploads every tap, Yama records that the other account keeps the game, and every phone following moves to the new device's room without scanning again, the old host too, in its own seat. The game stays its creator's: their history, their playgroup, theirs to delete. Its page in Game history says whose device keeps it, and the creator can take it back there if that device died or left. Handing over needs both phones signed in and the host phone able to reach Yama. A rematch started on the new device is that device's game (without the playgroup if its account isn't in it), so the games of a match played across a hand-over don't group together on the game's page.

### Tabletop

Play webcam, phone-camera, or digital Commander and Constructed games together at `/play/tabletop`:

- **Instant link and QR invites.** Open a table for 1–6 players and share the room link or QR code; guests can join, take a seat, roll dice, track life, poison, and commander tax without a Yama account. The room shows how many people are watching without a seat. People in a room connect to each other directly, so they can see each other's IP address.
- **Rooms are temporary.** A room lives in the server's memory: it ends when the server restarts, after 10 minutes with nobody in it, after 3 hours with no activity, or after 24 hours. A dropped connection keeps retrying for about two minutes with the camera and microphone still on, and a signed-in player who reopens the invite gets their own seat back.
- **Phone rear-camera pairing.** Each seat generates a dedicated phone-camera QR code (`/play/tabletop/:id/cam#seat=...&cam=...`) so your phone streams your overhead playmat straight to that seat over peer-to-peer WebRTC (with 180° flip and token regeneration).
- **Click-to-identify on video.** Click any card in any player's video feed to identify it locally with Yama's art recognizer, read its Oracle text and official rulings, highlight it on the mat, and spotlight it for the pod.
- **Hybrid Yama decks.** Signed-in players can load any of their Yama decks, stock precons, or pasted decklists directly from Tabletop setup or a deck's page — either as a hidden decklist that helps pick the right card when you click your own video mat (it ranks different cards; it doesn't tell printings of one card apart), or as an interactive digital battlefield, command zone, library, graveyard, exile, and private hand dock.

### Playgroups

Playgroup stats can be filtered by players per game. Each table size shows its finished-game count; player and commander records, rivalries, turns, duration and the deeper stats all use the selected size. Table size includes computer seats, while games with fewer than two people remain excluded.

Join codes (the owner can make a new one, and removing an account changes it), guests without accounts, a members list where anyone can leave and the owner renames the group, removes people, hands it on or deletes it, game history, logging games played without Yama, offline too (with game type, starting life, first player, knockouts, win condition, fun and a note), win rates by player and commander beside the share they'd win by chance, win rate by turn order (with playgroup.gg's 4-player figures until the group has 20 games), how games were won, head to head, archnemesis, first out and last out, streaks, fun. Every rate shows its count, under 5 games it's marked provisional, and the page says when it was computed. The computer's seats and games against only the computer stay out of players' records, table rounds and online player turns are averaged apart, and the commander table reads Commander games only.

Since 21 Nov 2026: head-to-head and archnemesis show whenever knockouts were recorded, with or without counted turns; the game length at the top is the typical one (the median of timed games); commanders with too few games fold behind Show more; a guest can't take a name someone in the group already has, guest or member; and the empty page says what a playgroup is, labels its two fields and explains a wrong code.

The MCP `split_playgroup` stages a subset of an owned playgroup and explicit finished in-person games recorded by its owner, including ungrouped games. Applying creates the new group and remaps its seats atomically without changing results or events. The audited move fences older offline writes and disables app history editing for those games.

### Game export

Every finished game you played or recorded, or a whole playgroup's, as JSON (shaped for commander-decks' `data/games.json`) or CSV (one row per seat), with each game's format and starting life and whether the computer played a seat. Dates are the local day in your time zone; other people's deck names and notes stay private.

## Online play

Commander on the [Phase](https://github.com/bryanroscoe/yama-phase) rules engine (`play/`), in alpha. It needs the engine card data ([engine integration](engine-integration.md)).

Since 21 Nov 2026: seats start on different decks, most recently changed first, and the page remembers the table you last started; a join link works for an account with no decks (it says a deck is needed and offers two ways to get one) and is named when signed out; a computer is "Valgavoth, easy computer"; your creatures keep their size while you're attacked on a phone; counters read as words; a watched game can be stopped on a phone; a rematch against only computers starts at once; and a wrong join code is explained under the field.

- An account can have 3 games open at a time (10 with an invite, 1 for a guest); the refusal at the limit says so and how to free a place.
- A computer's seat decides from what that seat can see (since 28 Dec 2026; before, it read every hand and library). Hidden cards are blank to it and its own library is in a made-up order; a card it was shown, or put back itself, stays known until it could have moved. It still knows which cards its opponents' decks hold ([how](engine-integration.md#engine-v01430-sync-and-an-ai-that-plays-from-its-own-view-28-december-2026)).
- A computer's seat knows the combos Commander Spellbook lists that are made only of cards on the list it plays, from Yama's weekly copy of Spellbook's combos (any list: a saved deck, a precon, a guest's; combos that also need something other than named cards are left out). Once it has every card of one, in its own main phase, it looks for a line that wins with them, on copies of the game, and plays it only if the engine carried it through to a won game; otherwise it plays as before. It also learns the deck before it plays: each list's combos (up to 40) are rehearsed once in a practice game of the list, and the answer is kept (one it gave up on, or past the 40th, counts as a combo it can't win with), so once that is done its tutors fetch the missing cards of the combos it can win with and it holds back the cards that finish them. The deck analysis (MCP `get_deck_analysis`) lists that plan, naming the ones it has no answer for. In online games, watched games and the lab's runs (each list is frozen with its combos when a run is made). `YAMA_AI_COMBOS=0` turns it off for new online and watched games ([how](../ARCHITECTURE.md#how-online-play-ended-up-working)).
- Lobby, friends join by code (the host can close a table that hasn't started, and delete a game that's over), choose who goes first or roll for it (since 6 Dec 2026 the roll's winner then chooses who takes the first turn, CR 103.1, starting on themselves), AI seats (Easy/Medium/Hard) on your decks or stock precons, legal options only, auto-pass, per-seat hidden information, replay log saved after every move, games resume after a restart, final boards rebuilt from replays.
- Games carry over engine upgrades: a game left on an older engine version is replayed on the new one at startup and picks up where it was if everything checks out (the same actions and the same log), with a line in its log saying so. If it doesn't, it is closed without a winner and stays in history. Until a new engine has started, such a game takes no place among the games you may have open, and its host may delete it.
- Readable board on the Night table design: opponents across the top on their commander art, hover a card for a full-size preview (desktop), right-click, long-press or tap for the card with its rules text and your options for it.
- One big button says what it will do ("To combat", "Attack (2)", "Resolve")
- Attack and block by clicking creatures, with any legal declaration (not only the engine's sample)
- Choosing whom each creature attacks: click or tap one of your creatures and a dotted line follows the pointer from it; the players, planeswalkers and battles it may attack get an amber ring, and a click on one (or anywhere on that opponent's side) sends it there. Click more creatures first to send them together. Each attacker keeps a dotted line to whom it attacks until the attack is declared, when the lines turn solid. Click an attacker again to pick it up and send it somewhere else, or click it once more to take it out; Esc or a click on empty table puts it back, and the Attack button waits until every creature picked up has somewhere to go. A creature with only one place to attack (a two-player game with no planeswalker or battle) goes straight there on one click. Dragging still works. A creature that must attack stays in with a warning, and one that must attack a certain player won't go elsewhere. On a phone, tap the creature, then the opponent's tab or their planeswalker or battle (`web/src/play/attackAim.ts`)
- Pick a target on the board
- Pay mana automatically or by hand ("Tap mana for me", saved with your account), with Treasures, painlands, Phyrexian mana, convoke, delve, kicker and ward asked on the board
- Set your own stops on the phase ladder (saved with your account)
- Pass until something happens, pass the rest of the turn or pass to your turn (Enter, Shift+Enter, P), full control (F), hold priority and Resolve all
- Game settings for trigger yields, remembered answers (turned off there or from the log), hand order and conceding
- Read any card with its Oracle text, its state on the battlefield and its rulings, flipping two-faced cards
- Every player's graveyard, exile and command zone, each card saying how it got there
- A "may" question shows the whole card asking, who cast it at what and what it did so far ("Kraum cast Chain of Vapor targeting your Swiftfoot Boots", "Swiftfoot Boots returned to your hand"), then asks only the part that is optional ("Sacrifice a land of your choice?") with what a yes leads to; the card's full text is folded underneath and never repeated as the question
- Reveals shown to the players allowed to see them
- A game log of what happened, as each seat may know it, with filters (since your last turn, about you, spells, combat). A card that leaves the battlefield says what did it and whose it was ("Worf's Vindicate destroyed your Kinsbaile Cavalier", "Your Squire died from damage dealt by Sam's Ragavan"), with both cards' art, each opening the card reader
- Turns are numbered as the table counts them, each player's own turn count ("Worf, turn 4"), in the log, the turn banner, captions, knockouts and the end of the game; the engine's own count of every player's turn (turn 14 in a four-player game) stays in saved game records
- Play speed (Slow, Normal, Fast, Instant, saved on the device) paces the computer: its moves go out one visible step at a time, resting on each (an attack longest, longer still at you, then the blocks, then the damage; anything done to your cards about as long), twice as long on Slow as on Normal, not at all on Instant or while the tab is hidden. Your own choices are never held up, and Rewind or End game still answer at once
- When another player's spell, ability or creature does something to you or your cards (destroys, exiles, returns, steals or sacrifices one of yours, damages you or a creature of yours outside combat, drains you), a callout says who did it and how, with the cards, stays up longer on Slow (9 seconds; at least 2.5 on any speed), waits while you point at it, and can be dismissed. It never blocks the game
- What just happened: a timeline of everything since your last turn, opened from the toolbar, the game log, the recent events or a callout, stepped through with Earlier and Later (or the arrow keys), with the cards involved and an attack's, a block's or damage's arrows drawn again on the board; Rewind or Go back is a button away where the game allows it. Replaying earlier boards themselves is [a plan](plans/play-replay.md)
- Blocks are never skipped for you: the engine declares no blockers for you only when you have no creature that can block
- Knockouts with their cause (saved with the game, with who did it and how the game was won where the engine says, for playgroup stats), keep watching after you're out, and a game-over screen with standings, the game's numbers, the finish sheet's questions (how it was won, how fun it was) and Rematch
- Ways to cast asked as their own choices (what cascade and discover went through and found, an adventure's two halves, madness and miracle, a modal card's two faces, alternative costs, mutate over or under), with cards you can cast from exile or a graveyard beside your hand
- The legend rule, clones, the Ring-bearer, equip and empower Jace picked on the board
- Proliferate, and moving or removing counters with steppers
- Putting things in order (your triggers, cards going to the top or bottom of a library, your hand order) by dragging or with the arrows. With a mouse or trackpad you can drag the whole entry; with a finger, drag the six-dot grip or a card straight away, or hold an entry still for a moment and then drag it (a quick swipe still scrolls). While you drag, the entry follows the pointer, the others slide aside, a dashed slot shows where it will land, and the order changes once, when you let go (`web/src/play/reorder.ts`). Escape puts it back. The arrows stay the keyboard way to reorder, and keep focus as the entry moves
- Decisions everyone takes part in, with each seat seeing the public part (votes cast in turn order with a tally, Fact or Fiction's piles split by one player and chosen by another, a villainous choice, coins and dice kept or ignored, a clash's revealed cards)
- Choosing a player on their commander's art (a gift, an opponent who chooses or separates, who a permanent enters under)
- The library's top or bottom, the Cultivate split, Telling Time's top and bottom, manifest dread, learn, and "Done looking" after your own reveal
- The rarer cards and rules (a morph cast face down, shown as a 2/2 with no name that only its controller can read, and turned face up for its cost; ninjutsu picked from your unblocked attackers; foretell; a companion revealed before the game and put into your hand for {3}; meld, cipher, Serum Powder at the mulligan, a dungeon chosen and its next room picked on the dungeon's map, time travel with remove one, leave or add one for each card, and loop shortcuts proposed and accepted or shortened)
- Answers Yama remembers for you for the rest of a game ("Always pay" for Rhystic Study and other unless-costs in mana, your commander to the command zone), each logged with Turn off
- An art credit under every battlefield
- Phones get opponent tabs, a hand drawer and a docked button
- Watch the computer play (`/play/watch`, `server/src/watch.rs`): 2 to 4 seats on your decks or stock precons, each with its own level, at 1x, 2x, 4x or straight to the end, with pause, single steps and hands face up. Open to every signed-in account: 10 new games a day, one at a time (power users have no daily count and, with an invite, 3 at a time). The page says the limit and what is left of it.

## Lab and evidence

### Simulation lab

Since 13 Nov 2026 lab games play with the engine's loop detection, and each list in a run is frozen with the combos known in it, so the computer seats can play them ([how](../ARCHITECTURE.md#how-online-play-ended-up-working)). Results carry an engine label ending in "+loops": a finished run with earlier games is run again, not added to, and the operator's chosen simulation pools only one kind. A run that was still playing across the change holds both kinds.

One shared-field tournament with 4–256 distinct deck lists, randomized four-player pods, games-per-deck targets, optional precon benchmarks and per-engine rankings/matchups. Batch runner for all-AI games (`play/src/bin/lab.rs`, core in `play/src/lab.rs`); the Commander precon catalog and analysed rating runs imported from commander-decks, with read APIs; "Try a change" experiments played by the server (`/api/lab/experiments`, YAMA_LAB_THREADS isolated game processes, default 1). Pages under Decks, Lab: the precon table and pages (with links to EDHREC's corresponding precon guide and related articles), "Try a change", and your runs, including your imported batch runs. Needs the engine card data ([engine integration](engine-integration.md)).

Every signed-in account can start a simulation: one short run a day (20 games on Phase, one at a time; `YAMA_LAB_SHORT_DAILY_GAMES`). Power users run 100 games (100, 200 or 400 with an invite) and may choose Forge. The Try a change and Compare decks pages say the account's limit and what is left of it, a refusal says the limit, and the daily count is checked in the transaction that stores the run, so requests arriving together can't both pass. The assistant's lab tools are listed for every account.

Phase retry-tail progress shows the experiment's pending/retry counts and hides the normal-pace
ETA when only slow retries remain. A completed Phase half is labeled while Forge continues. This
is reporting, not a fix for engine stalls or changed timeout budgets.

An admin's Phase runs play on their own machine's [lab worker](lab-workers.md) whenever it is
online (since 9 Dec 2026; `runner` on the run request and on MCP `start_lab_run`: auto, saget or
workers), many games at once, and come back to saget if the worker goes quiet for ten minutes.
Worker keys are made on the worker machine and registered on the server by their hash
(`yama-server user worker-key`). The earlier pilot's explicit routes, GitHub-hosted Actions
workers and comparisons of matching samples still work.

### Historical datasets

Lab, Datasets browses private imported commander/precon evidence, with name/type search, entity history, adjustable monthly recency summaries, source provenance and original downloads. Admins can upload prepared JSON/gzip datasets ([format](datasets.md)) and switch a source on for the precon pages, which then show each precon's dated real-game history, recent rate and trend, updated by every new upload.

Historical evidence can be imported as private, immutable [datasets](datasets.md) from JSON or
gzip, read through authenticated APIs and the `datasets`/`dataset` MCP tools, and inspected with
180-day-default descriptive monthly weighting. Overlapping snapshots, activity counts and undated
ELO sequences keep their own meanings; imports do not publish rankings or change decks and games.

### Public commander ranking

`/commanders` ranks commanders by real games alone, without sign-in: no simulations and no precon
lists. It combines the dataset sources an admin enables (Playgroup.gg and Mythic Tools), leads
with observed win rates and their game counts, and keeps each source's own rate, sample size and
attribution one click away. Reported games can overlap across services, so nothing claims a
count of unique games.

A commander that leads public decks on Yama says how many under its name, linked to them in
Browse.

### Public precon reference

The public precon reference (`/precons`) serves stock lists, experimental meta rankings,
explicitly published Phase/Forge simulation evidence, attributed real-game results and dated
market references without sign-in. The personal Lab still requires sign-in. Results are published
with `publish-precons MANIFEST`; imports never publish automatically. See
[public precons and publication](public-precons.md).

A precon's page shows what a shared deck's page shows, read from the stock list: the power level with its five scores, themes and every card's points, the commander's record, the bracket panel (Commander Spellbook's suggestion, Game Changers, mass land denial, extra turns and combos), deck stats with the mana curve and colors, and the Reserve List line.

Each precon with enough stock games also has a standing beside its rank: ahead of the pack, in the pack, behind it, or too few games to place. Precons' real win rates sit only a few points apart, so the standing reads a precon's whole record of stock games, pulls its rate toward the average by how few games that is, and names it ahead or behind only when the games show it. The rank beside it reads the same record, pulled toward the simulation by how few games there are. Since 29 Dec 2026 a precon needs 40 recorded stock games to be ranked. The rest follow with an estimated win rate and no rank, or sit among the ranked ones when you tick "Mix estimated decks into the ranking".

A precon's page lists the public decks that started from it (the newest six, with a link to the
rest in Browse): decks whose list still holds at least half of the precon's own cards.

Precon comparisons and detail pages show [source-backed upgradeability](precon-upgradeability.md)
for the whole package: all 619 stock-compatible in-box commander configurations across 174
precons are inventoried. Eighteen configurations have supported 1–5 assessments. The table names
the highest supported in-box grade and shows how many options remain ungraded. Fantastic Four
covers all four featured commanders plus Crystal and Power Pack. Legal comparison lists, source
dates, whole-box reviews and raw commander observations remain distinct from measured list
results. Public pages, Lab, APIs and MCP share the data.

## Assistants (MCP)

Yama exposes its own MCP server at `/mcp` for Ask Claude and outside clients: private deck,
collection and planner tools; staged edits; full online card search, community recommendations,
combos, public deck imports and current rules; deck/budget analysis and bounded mana checks. No
other Magic MCP installation is needed for those workflows. Write tools stage a change that waits
in Yama for its owner to apply or discard. `move_cards` takes `proxy` to move only proxies or
only real copies (real copies go first otherwise), and collection tools treat every card with one
exact name as that card, so a token named like others (Soldier, tmsh 3) is found by set and
number (2026-11-15). `move_cards` with `to_deck_spares` puts copies in a deck's swappable spares (with `swaps_for` and `bracket` for what they come in for), `get_deck` lists them and `list_collection_cards` marks them `spares_of_deck` (2026-11-15). `change_printing` files copies under another printing of the same card in place (by set code and collector number), keeping their finish, condition, proxy mark, note, price and box, one card or up to 500 corrections as one all-or-nothing change (2026-11-28); it changes only the copies its summary names (a copy added there meanwhile is never changed instead), a real copy goes only to a printing that comes in its finish (a proxy to any), a real copy's language follows a printing that comes only in a language other than English (into it and back out), and every field of one correction goes inside each correction (2026-11-29). `edit_copies` takes `set`, `number` and `current_finish` for which copies, and names the printing it changes (2026-12-27). A deck in hand goes into the collection with `collect_deck`, the deck page's Add to my collection: the staged change shows the box, the copies it adds and the ones it moves and from where, and takes a pasted list of exact copies for a deck that holds one land in two arts; `update_deck` links a deck to the box it is in, and `save_deck` keeps the printings its list names (2026-12-27). See the public
`search_cards` and `list_collection_cards` give each card's EDHREC rank and rating (`rating`, `tier`, `rating_status`, `rating_why`, and for new cards `looks_playable`, for one not out yet `releases_on`) and sort by rating; `get_cards` adds the card's rating with its inputs (2026-12-08). `find_similar_cards` lists cards that do a card's job, or that fit a deck, with the ones they have free first (2026-12-28).
[MCP feature and setup guide](https://yama.ing/docs/mcp/), [capabilities and use](mcp-parity.md)
and [connection design](mcp-design.md). The private [Codex and ChatGPT plugin](codex-plugin.md)
packages this connection with deck-building, collection-planning and research skills; it is not a
public listing. ChatGPT, Claude and Gemini on the web connect to `/mcp/chat`, the same server with
the 22 tools people use most in a chat, and Gemini can sign in (30 Dec 2026);
[assistant-listings.md](assistant-listings.md) has each app's directory and what is left to list Yama there. Since 0.1.8 (25 Dec 2026) the deck-building skill carries a reference for replacing Game
Changers to reach a bracket: candidates for each of the 59 from Draftsim's list, checked against
the card data, with the checks a replacement still needs (two-card combos, side effects, the
current flag).

### Correcting past games and playgroup assignment

Game history can show one playgroup's complete paginated history, including games recorded by other members. The playgroup page links to that history and to unassigned games. Search and oldest/newest ordering work within the selected group.

Recorders can select up to 50 finished table games on a history page and assign them to a playgroup they belong to, move them to another group, or remove the group. An individual game has **Edit playgroup and players**, including games imported or corrected previously. Choose an existing group member to connect a guest seat to their account, or enter a guest name. Group membership remains managed on the playgroup page. Other members may view the history; editing remains with the recorder.

These online corrections preserve results, seat positions and gameplay events. They check the reviewed snapshot, save a whole batch atomically, and retry without duplicating the correction. Old offline game snapshots cannot overwrite corrected records. Refresh the editor explicitly after a conflicting change.

MCP can stage assignment of up to 50 explicit finished table games recorded by the caller to
an existing playgroup, optionally correcting seats to exact, unambiguous member names from
that group. Stored players stay by default. Approval uses the online history editor's atomic
snapshot checks, audit and offline-write fencing; results and events stay unchanged.

Playgroups open on a Games view with commander pictures and links to every saved game, paginated beyond the first 50. Stats is a separate view; turn-order details, search/bulk management and group settings expand on demand. Group history links retain the selected playgroup when opening and returning from a game.
