// What's new in Yama, newest first. Add an entry when something people will notice ships; the
// app shows a notice about entries newer than a device's first visit until the person opens the
// page (remembered per device).

export interface NewsEntry {
  /** Stable id; the notice compares it with the newest one this device has seen. */
  id: string;
  /** YYYY-MM-DD */
  date: string;
  title: string;
  items: string[];
  /** Where to try it. */
  link?: { to: string; label: string };
}

export const NEWS: NewsEntry[] = [
  {
    id: "2027-01-01-different-pictures",
    date: "2027-01-01",
    title: "Print a card's copies with different art",
    items: [
      "Press a card's picture in a print project, choose Different pictures, and pick as many as you like. Yama shares the copies out evenly, and you can move them between pictures.",
      "A card with more than one copy has a Different pictures button on its line too.",
    ],
    link: { to: "/print", label: "Print proxies" },
  },
  {
    id: "2027-01-01-combine-reprints",
    date: "2027-01-01",
    title: "Put reprints from several projects on one sheet",
    items: [
      "Mark the cards that came out wrong, then press Add to a reprint project. Yama picks what fills a sheet and leaves the rest marked for the next one.",
      "Print proxies has a Combine reprints button when cards are marked in any project. Each card keeps its picture and its back, and says which project it came from.",
      "Your print projects can be sorted by last changed, last printed, newest, name, most cards or most to reprint.",
    ],
    link: { to: "/print", label: "Print proxies" },
  },
  {
    id: "2026-12-31-two-sided-pairs",
    date: "2026-12-31",
    title: "Double-faced proxies print twice, both two-sided",
    items: [
      "A new print project makes two of each double-faced card, each with its real back face: one for the deck and one for the deck box.",
      "Projects and print profiles you already have stay as they are, and a new project still starts from your default profile. To change one, open Layout, Backs and pick Two-sided for deck and deck box, then Update profile if new projects should do the same.",
      "Print with MakePlayingCards does the same. The other ways to print them are still there.",
    ],
    link: { to: "/print", label: "Print proxies" },
  },
  {
    id: "2026-12-31-pick-decks",
    date: "2026-12-31",
    title: "Let Yama pick the decks",
    items: [
      "Setting up a Commander game has a Pick decks button. It picks decks of yours that are close in power, for you and for anyone you lend one to, and leans to the ones that haven't been out for a while.",
      "Keep the one you like and ask for Another match. A friend's own deck stays, and yours is picked to match it.",
    ],
    link: { to: "/play/table", label: "New game" },
  },
  {
    id: "2026-12-31-what-could-come-out",
    date: "2026-12-31",
    title: "See what your deck has, and what could come out",
    items: [
      "A deck's Stats tab counts its lands, ramp, card draw, removal, board wipes and protection beside what decks of its colors usually run. Press one to see its cards.",
      "When you edit a list, To take out shows up to ten cards that could come out, each with a reason. Cards in the deck's combos are left alone.",
      "We checked it against published upgrade guides: about 6 of the first 10 were cards the guide cut. Picking any 10 would find 3 or 4.",
    ],
    link: { to: "/decks", label: "Your decks" },
  },
  {
    id: "2026-12-31-cards-that-fit",
    date: "2026-12-31",
    title: "Better card suggestions for your deck",
    items: [
      "When you edit a deck's list, Cards that fit this deck now goes by what the deck is about: its creature types, keywords and what its cards do. Each card says what it shares with the deck and what it costs.",
      "We tested it on the cards published guides add to 25 precons. The first 30 suggestions now find about 17% of them, up from about 5%.",
      "Pick a price limit, and see cards that are strong in most decks as their own list. Game Changers that would push the deck past its bracket are left out.",
    ],
    link: { to: "/decks", label: "Your decks" },
  },
  {
    id: "2026-12-30-public-decks",
    date: "2026-12-30",
    title: "Public decks look like your own",
    items: [
      "A shared deck now opens as a full deck page: the art, every way to view the cards, a sample hand and the Stats tab. Profiles look like your Decks list. Neither needs an account.",
      "Browse has a People tab with everyone who shares decks. Search decks by name, commander or @handle, and sort them by newest, name or bracket. Home shows the newest ones.",
      "New decks now start public on older accounts too, unless you had already chosen what they start as. Decks you already have stay as they are. Sharing settings says which yours is, and changes it.",
    ],
    link: { to: "/decks/browse", label: "Browse decks" },
  },
  {
    id: "2026-12-30-copy-backs",
    date: "2026-12-30",
    title: "Copy another paper's back alignment",
    items: [
      "On Calibrate, Add a paper can start with another paper's back alignment. Pick one that's similar, then print a calibration sheet to check it.",
      "If the paper already has its own, the form says what it is.",
      "The print steps name the paper size to choose. A saved Mac preset can leave it on another one, and then the cutting marks print in the wrong place.",
    ],
    link: { to: "/print/calibrate", label: "Open Calibrate" },
  },
  {
    id: "2026-12-30-chat-apps",
    date: "2026-12-30",
    title: "Use Yama from Gemini, and a shorter list for chat apps",
    items: [
      "Gemini on the web can now connect to Yama and use your decks and collection.",
      "Gemini, Claude and ChatGPT have their own address, https://yama.ing/mcp/chat, with the 22 tools people use most. Apps you connected before keep every tool; nothing to change.",
      "Yama isn't in ChatGPT's directory yet, so for now you can add it there only on a Business, Enterprise or Edu plan.",
    ],
    link: { to: "/docs/mcp/#connect", label: "How to connect" },
  },
  {
    id: "2026-12-29-precon-ranks",
    date: "2026-12-29",
    title: "Precon ranks now need real games",
    items: [
      "A precon is ranked only once people have recorded at least 40 games with its stock list. The rest are listed after the ranked ones with an estimated win rate and no rank. Tick Mix estimated decks into the ranking to see where they'd fall.",
      "A deck's own record counts for much more, and all of it counts, not only recent games. Checked against games played later, the new ranks were closer every time.",
    ],
    link: { to: "/precons", label: "See the ranking" },
  },
  {
    id: "2026-12-29-paper-size-layout",
    date: "2026-12-29",
    title: "A new paper is laid out for its own size",
    items: [
      "On Calibrate, Add a paper lists the papers you already have and lays the new profile out for the paper's size, not the last one's. It says the layout before you add it.",
      "Calibrate and a project's Layout now say when a profile's page isn't the size its paper is saved as.",
    ],
    link: { to: "/print/calibrate", label: "Open Calibrate" },
  },
  {
    id: "2026-12-29-a4-studio-files",
    date: "2026-12-29",
    title: "Silhouette Studio cut files for A4",
    items: [
      "Print proxies on A4 and download a Studio file with the page, mat, marks and your cut offset already set, as Letter sheets have: 8 Magic cards to a sheet, on the standard or the Electrostatic mat. The calibration and cut test sheets have theirs too.",
      "None has been cut yet, so make your first A4 sheet plain paper. Other paper sizes still use the DXF.",
    ],
    link: { to: "/print/calibrate", label: "Open Calibrate" },
  },
  {
    id: "2026-12-28-print-equipment",
    date: "2026-12-28",
    title: "Measure a printer, paper or cutter once",
    items: [
      "A print profile is now a printer, a paper and a cutter. Correct the cutter's offset and every paper has it; a paper's back alignment stays its own, and a new paper says it isn't calibrated yet.",
      "New projects use the profile's numbers as they are. One you already made keeps its own until you press Use the profile's in its Layout.",
      "Equipment, under Print, keeps notes on each one and what to choose in your computer's print dialog, and shows it when you print.",
      "Changed the cutter's calibration in Silhouette Studio? Note the day, and older cut tests stop counting. The print log says when a cut file you downloaded has an old offset.",
    ],
    link: { to: "/print/gear", label: "Open Equipment" },
  },
  {
    id: "2026-12-28-computer-fair-view",
    date: "2026-12-28",
    title: "The computer no longer sees your hand",
    items: [
      "A computer seat used to decide with the whole game in view, your hand and the order of every library included. Now it knows what a player in that seat would: cards it was shown or put back itself, but not the rest of a hand or a library. It does still know which cards each deck was built with.",
      "It won about as often either way in 832 pairs of test games. Simulations finished before today were played the old way, so run one again to compare.",
      "It also counts double strike, infect and toxic when it blocks, protects a combo creature from -X/-X, and doesn't cast Dark Ritual for a spell with nothing to target.",
      "Attackers tap before you make mana for an attack tax, as the rules say, and auto-pay can use a Signet together with the lands that pay for it.",
    ],
    link: { to: "/play", label: "Open Play online" },
  },
  {
    id: "2026-12-28-calibrate-page",
    date: "2026-12-28",
    title: "Calibrate your printer without opening a project",
    items: [
      "Print now has a Calibrate page. Pick a print profile, print its sheet, then type what you read against a light and after cutting.",
      "The numbers are saved in the profile.",
    ],
    link: { to: "/print/calibrate", label: "Calibrate" },
  },
  {
    id: "2026-12-28-similar-cards",
    date: "2026-12-28",
    title: "Find the cards you own that do the same job",
    items: [
      "A card's page now lists cards like it, starting with the ones you have a copy of outside your decks. Open a card from a deck and the list keeps to cards that could go in that deck.",
      "Editing a deck's list, Add cards offers cards that fit the deck before you type anything, yours first.",
      "Claude can look these up too, for a card or for a whole deck.",
    ],
    link: { to: "/cards", label: "Search cards" },
  },
  {
    id: "2026-12-28-theme-ratings",
    date: "2026-12-28",
    title: "Cards made for one kind of deck get their due",
    items: [
      "A card built for Elves, equipment or another theme now also says what it rates in those decks, when that is clearly more than its rating in every deck of its colors.",
      "Cards out four months or more keep the rating they had. A newer card's may move a little: its estimate now comes from closer look-alikes.",
    ],
    link: { to: "/cards", label: "Search cards" },
  },
  {
    id: "2026-12-27-scan-box-pace",
    date: "2026-12-27",
    title: "Scanning a box tells you where a card goes, and waits",
    items: [
      "With Keep going on, a card that belongs somewhere else keeps its message over the camera until the next card's answer. Here still clears by itself.",
      "The scanner now finds the card again in the picture it reads the set and number from, instead of looking where the card was a moment earlier.",
    ],
    link: { to: "/collection", label: "Open your collection" },
  },
  {
    id: "2026-12-27-card-kingdom-buying",
    date: "2026-12-27",
    title: "See when Card Kingdom is buying a new card",
    items: [
      "A card under six months out now says when Card Kingdom is buying it, and for how much, beside its rating on the card page and the scanner's card sheet. It's a sign of demand and doesn't change the rating.",
    ],
    link: { to: "/cards", label: "Search cards" },
  },
  {
    id: "2026-12-27-real-printing-prices",
    date: "2026-12-27",
    title: "Prices skip copies you can't play",
    items: [
      "About 60 old cards showed the price of a gold-bordered or Collectors' Edition copy. City of Traitors said $51.93; it now shows its cheapest playable printing, about $557.",
      "On those cards' pages, Add to collection picks a playable printing too. You can still add any other from the list of printings.",
    ],
    link: { to: "/cards", label: "Search cards" },
  },
  {
    id: "2026-12-27-colour-test-sheet",
    date: "2026-12-27",
    title: "A colour test sheet for foil and other paper",
    items: [
      "Cards print darker and greyer on foil. The colour test sheet (Layout, Quality) prints one card at eight labeled brightness and saturation settings, so you can pick the best one by eye on your own paper.",
      "Keep the pick in that paper's print profile. It's used when you choose the profile, never just because a card is foil.",
    ],
    link: { to: "/print", label: "Open Print proxies" },
  },
  {
    id: "2026-12-27-holo-sticker-spot",
    date: "2026-12-27",
    title: "Leave a spot for a holo sticker",
    items: [
      "Holo stamps still on a picture (Layout, Quality) can now be emptied: the printed oval goes and the frame keeps its notch, so a real holo sticker fits there.",
      "Some Scryfall pictures printed with a grey band in the bleed along the top or right. That's fixed: make the PDF again to print them clean.",
    ],
    link: { to: "/print", label: "Open Print proxies" },
  },
  {
    id: "2026-12-27-sidebar-pages",
    date: "2026-12-27",
    title: "More of Yama in the sidebar",
    items: [
      "On a laptop, the sidebar lists the pages of the part of Yama you're in, instead of a row above the page. They stay there while you look at a deck.",
      "Plans, Print and Simulations each have their own place in the sidebar, under Workshop (shown with Advanced on). Custom cards and the print log are under Print, and Mythic Tools is under Playgroup.",
    ],
  },
  {
    id: "2026-12-27-one-calibration-sheet",
    date: "2026-12-27",
    title: "One calibration sheet for the backs and the cutter",
    items: [
      "The calibration sheet (Layout, Backs) now has your Silhouette marks and a ruler across every card's edges, front and back. Read it against a light, then cut it and read where the cut landed.",
      "Read the cut test sheet (Layout, Cutter) takes the backs' edges too and sets the back alignment, handy for card stock too thick or shiny to see through.",
      "The cards' corners are curved as they're cut, with lines round each curve, so you can see if the cutter rounds a corner wrong. Download the sheet again to get them.",
    ],
    link: { to: "/print", label: "Open Print proxies" },
  },
  {
    id: "2026-12-27-print-profiles-list",
    date: "2026-12-27",
    title: "Print profiles are easier to compare",
    items: [
      "Every profile now lists its printer, paper, page and how the backs turn, in the same order, with its notes folded away.",
      "Use is one press. Edit, Update from this project, Make default and Delete are under More, and Delete asks first.",
    ],
    link: { to: "/print", label: "Open Print proxies" },
  },
  {
    id: "2026-12-27-cut-test-reader",
    date: "2026-12-27",
    title: "Read the cut test sheet for your Cut offset",
    items: [
      "The cut test sheet numbers its cards and has lettered gauges at the paper's edges. Read the gauges before cutting to check the printer, then each card's scales after cutting: Read the cut test sheet (Layout, Cutter) works out the Cut offset and says if the cut is also turned or stretched, which no offset fixes.",
      "Each sheet goes in your print profile's cut log, kept by mat, so you can use the average of several sheets.",
    ],
    link: { to: "/print", label: "Open Print proxies" },
  },
  {
    id: "2026-12-27-print-recommended",
    date: "2026-12-27",
    title: "Recommended print settings are marked",
    items: [
      "Print proxies marks the recommended choice for turning the sheet, double-faced cards, corner marks and picture quality.",
      "The ? in the Sheet, Backs, Cutter and Quality tabs now starts with the recommended way to do it, then covers the other cases.",
    ],
    link: { to: "/print", label: "Open Print proxies" },
  },
  {
    id: "2026-12-23-popular-combos",
    date: "2026-12-23",
    title: "Card ratings count combos decks really run",
    items: ["A card's rating now counts its combos of two or three cards that many decks run, so Viscera Seer and Gravecrawler move up. Combos few decks run no longer count."],
  },
  {
    id: "2026-12-22-same-end-first",
    date: "2026-12-22",
    title: "Turn proxy sheets over with the same end first",
    items: [
      "By hand, same end first (Layout, Backs) prints both sides from one paper edge, so sheets that feed a little long or short still line up. It works on portrait and landscape sheets.",
      "The calibration log records how each sheet was fed and averages only the ones fed the way you print now.",
    ],
    link: { to: "/print", label: "Open Print proxies" },
  },
  {
    id: "2026-12-16-tabletop",
    date: "2026-12-16",
    title: "Tabletop rooms with webcam click-to-read and phone cameras",
    items: [
      "Open a shared Tabletop room from Play or any deck page and invite friends by link or QR code, with no account needed.",
      "Stream a webcam or scan a seat QR code with your phone rear camera over your physical playmat, or load a Yama deck or precon onto a digital board in the same room.",
      "Click any card on a video mat to identify it locally with Yama's art recognizer and show its card text and rulings to everyone at the table.",
    ],
    link: { to: "/play/tabletop", label: "Open Tabletop" },
  },
  {
    id: "2026-12-14-calibration-log",
    date: "2026-12-14",
    title: "A calibration log for each print profile",
    items: [
      "Every calibration sheet you read goes in the log of the print profile you use, with what it was printed with and what it says the back settings should be.",
      "The log shows whether the sheets agree and offers their average: a printer fed by hand lands each sheet a little differently, so the average beats the last sheet.",
    ],
    link: { to: "/print", label: "Open Print proxies" },
  },
  {
    id: "2026-12-14-commander-brackets-update",
    date: "2026-12-14",
    title: "Updated Commander brackets and Game Changer categories",
    items: [
      "Brackets now use Wizards' December 14, 2026 names: 1 Exhibition, 2 Battlecruiser, 3 Clash, 4 High-Power and 5 Unlimited (which includes cEDH, without being limited to it).",
      "Game Changers show their official category (Disruption, Tutors, Resource Advantage, Permanent Fast Mana or Combo Pieces) on card pages, deck bracket panels and MCP tools.",
      "Deck suggestions and card-rule checks now apply the December 14 rule limits (no Permanent Fast Mana Game Changers or two-card combos in Bracket 3, up to six Game Changers with up to three Permanent Fast Mana and no mass land denial in Bracket 4, and 0 to 1 intentional extra turns in Brackets 1 to 3). Card additions, removals and unbans follow automatically as Scryfall updates its card data; press Check again on a deck once Commander Spellbook updates to refresh older checks.",
    ],
    link: { to: "/decks", label: "Open Decks" },
  },
  {
    id: "2026-12-11-archidekt-link",
    date: "2026-12-11",
    title: "An Archidekt link for any deck",
    items: [
      "On a deck, More, Archidekt link makes the deck on your own Archidekt account and gives you its link with Copy link ready, to paste into sites that take an Archidekt deck.",
      "Sign in to Archidekt once in that dialog. Yama keeps Archidekt's sign-in token, encrypted, never your password, and Disconnect removes it.",
      "Press it again after changing the deck and the same Archidekt deck is updated, so the link stays the same. The deck is unlisted there: anyone with the link can see it.",
    ],
    link: { to: "/decks", label: "Open Decks" },
  },
  {
    id: "2026-12-08-card-rating",
    date: "2026-12-08",
    title: "A rating for every card",
    items: [
      "Every Commander card now has a rating from 0 to 100: how much players want it in the decks that can run it, from its EDHREC rank, its price and its combos. Top is 80 and up, Strong 68, Playable 55.",
      "A small mark beside each card in search, your collection and your decks shows its tier as three bars, its rating and its EDHREC rank. The card page and the scanner's card sheet say why in one sentence.",
      "The scanner tags cards Top, Strong or Playable in place of Staple and Played, with no connection needed.",
      "New cards are read for their age for their first 16 weeks, with their place in their set (\"41st of Star Trek's 462\") and Looks playable when they're headed for the top 5,000.",
      "Cards from a set still to come say when they're out, with an estimate from the cards they play most like (\"plays like Lion's Eye Diamond\"). A rated card keeps that estimate beside its rating until it's six months out.",
      "Search and your collection sort by rating.",
    ],
    link: { to: "/cards", label: "Open Cards" },
  },
  {
    id: "2026-12-08-deck-price-two-ways",
    date: "2026-12-08",
    title: "A deck's price at its printings and at the cheapest printings",
    items: [
      "Wherever Yama prices a deck it now gives two totals: the deck at its own printings and the deck at the cheapest printings. A deck can cost $2,000 at its printings and $100 at the cheapest.",
      "At its printings, each of your real copies counts at its own printing and finish (the deck's box first), then the printings the list you imported named. Proxies and cards with no printing of their own count at the cheapest printing, and the deck page says how many. The Table view on a deck's Cards tab prices each card both ways.",
      "Precons are priced at the box's printings (each card's printing in the precon's own set) beside the cheapest printings and the sealed deck. A shared deck's page prices the printings its list names (and its owner's copies when their collection is shared). A list you paste into Check a deck has no printings of its own, so it gets the cheapest printings alone.",
      "Both are TCGplayer market prices via Scryfall, dated: a card with no price is counted, never $0. Neither is a store quote or a buylist offer.",
    ],
    link: { to: "/decks", label: "Open Decks" },
  },
  {
    id: "2026-12-08-reserve-list",
    date: "2026-12-08",
    title: "See which cards won't be reprinted, and when each was printed",
    items: [
      "A card on the Reserve List, which Wizards has promised never to reprint, is marked wherever it shows: on its card page, in search results, your collection's list and pictures, a deck's list, and the scanner's strip and card sheet.",
      "A card's page and the scanner's card sheet show its printing history: how many printings, the first and the last (\"Last printed Mar 2018, Masters 25\") and one already announced, with its date.",
      "The Collection's filters have Reserve List only, and card search has a Reserve List chip. is:reserved works offline too.",
    ],
    link: { to: "/cards?q=is%3Areserved", label: "Search the Reserve List" },
  },
  {
    id: "2026-12-07-precon-filters",
    date: "2026-12-07",
    title: "Precons by set and the ones you own, decks by their precon's win rate",
    items: [
      "The Precons table filters by set, and to the precons you own: the ones your decks were started from.",
      "Decks sort by Precon win rate: the simulated win rate of the stock precon each deck was started from.",
    ],
    link: { to: "/lab", label: "Open Precons" },
  },
  {
    id: "2026-12-07-print-proxies-quality",
    date: "2026-12-07",
    title: "Print proxies: sharper pictures, profiles and a print log",
    items: [
      "Every proxy picture shows its resolution (1200 dpi is best), and each card now gets MPC Autofill's sharpest image of the card as printed, not its first. The picker can sort by quality, by what other Yama players picked, or MPC Autofill's order, and filter to 1200 dpi or no holo stamp.",
      "Holo stamps: Yama finds the shiny stamp at the bottom of a card and picks a picture without one when there's one as good, and can paint out any left when it prints.",
      "Pictures below the print's resolution are upscaled when the PDF is made: with AI (Real-ESRGAN, in your browser) for small ones such as Scryfall's, or Lanczos or bicubic. Brightness, contrast, saturation and gamma fix a printer that prints dark.",
      "Save your printer's settings as print profiles, mark each project in progress or done (a deck's More menu shows its proxies), and keep a print log with notes on how each print came out.",
      "Double-faced cards print their back face beside the front unless you choose behind it, duplex backs come out the right way up on landscape sheets, and the PDF asks your printer for actual size.",
      "Cutting with a Silhouette? Choose Silhouette Card Maker under Cutting machine: the sheet takes its layout and marks, and Yama links the Silhouette Studio template that cuts it.",
    ],
    link: { to: "/print", label: "Open Print proxies" },
  },
  {
    id: "2026-12-06-print-proxies",
    date: "2026-12-06",
    title: "Print proxies at home",
    items: [
      "Workshop, Print proxies (and Print proxies in any deck's More menu): proxy sheets to print on your own printer and cut out. Paste a list, add one of your decks or import an MPC Autofill order.xml, and each card gets MPC Autofill's sharpest community-made image, or Scryfall's picture when there's none. Change any card's picture, from MPC Autofill, any Scryfall printing or your own upload.",
      "Lay the sheets out your way: Letter, A4 or any size, Magic, poker or your own card size, the grid, spacing and offsets, bleed (MPC's own, or made by stretching or mirroring the edge), cut guides at the corners, across the page or in the margin, and Silhouette registration marks with a cutting template.",
      "Print fronts, or fronts and backs for a duplex printer with a card back and double-faced cards' own backs, at up to 1200 dpi. Yama makes the PDF in your browser; an alignment test helps line the backs up.",
      "Projects are saved to your account, with undo; share one by link or on your profile, and anyone can make the PDF from it or save a copy. The same cards can go to MakePlayingCards instead.",
    ],
    link: { to: "/print", label: "Open Print proxies" },
  },
  {
    id: "2026-12-05-printings-while-scanning",
    date: "2026-12-05",
    title: "Fix printings while you scan a box or deck",
    items: [
      "Scan this box, Check this deck and Scan this deck now read each card's set and number (Read printings, on unless you turn it off). A copy Yama has filed as another printing is listed under Wrong printing in Yama, and the camera says so as you scan.",
      "Each one has its fix. When Yama has the printing you scanned filed in another box, Swap puts each copy where the other was filed, keeping its price paid and condition; otherwise the copy here changes to the printing you scanned. Fix all does every one.",
      "A card the scanner couldn't read the printing of still counts by name; Change on it in the list picks its printing by hand. Adding a card Yama hasn't got lists the printing you scanned first.",
      "Decks check against their deck box in your collection.",
    ],
  },
  {
    id: "2026-12-04-checklists",
    date: "2026-12-04",
    title: "Checklists for swaps and sorts",
    items: [
      "Workshop, Checklists: work through a swap or sort sheet card by card on a laptop or phone. Tick a step done, skip one you won't do, mark a card missing, add a note.",
      "See the steps as written, by where each card goes, or by where each comes from, and search by card, deck or box. On a laptop, j and k move and x, s and m tick.",
      "Ticks work without a connection and reach Yama when it can be reached. Ask your assistant for a checklist, or choose Make a checklist on the swap sheet.",
      "Print gives a sheet like the printed swap and pull sheets: piles to set out, take out and put in A to Z, one list per box, colors, reasons and page numbers.",
    ],
    link: { to: "/decks/checklists", label: "Open Checklists" },
  },
  {
    id: "2026-11-29-scanner-fast-printing",
    date: "2026-11-29",
    title: "Fast printing",
    items: [
      "A new choice in Scan settings, Fast printing: the scanner skips reading the set code and number and adds the plainest printing that looks about as close as the closest. Quicker and close, not always the exact printing, though an extended-art, showcase or borderless copy usually stays one; Wrong printing changes it. The first time you scan, it asks which you'd like.",
      "When the scanner can't settle a printing, the one marked \"Looks closest\" is now the set's own card before a promo, The List or a surge-foil twin that looks almost the same.",
      "Proxies pick their printing the same, better way.",
    ],
    link: { to: "/collection", label: "Scan cards" },
  },
  {
    id: "2026-11-28-scanner-old-cards",
    date: "2026-11-28",
    title: "Faster printings: old cards and set symbols",
    items: [
      "Cards from before 1998 have no collector number, so the scanner no longer spends seconds reading for one or asks for a close-up: it lists the printings closest look first for you to tap.",
      "When the set symbol makes one printing clearly closest, the scanner picks it by itself (Wrong printing changes it), and the list of printings scrolls to the one that looks closest.",
      "With the finish at Proxy, art that's a little off still names the card.",
      "Cards from 2003 to 2014 settle from their number more often: the scanner reads further along the bottom line and copes with a lost slash (\"172224\" for 172/224).",
    ],
    link: { to: "/collection", label: "Scan cards" },
  },
  {
    id: "2026-11-28-scanner-proxies",
    date: "2026-11-28",
    title: "Scanning proxies",
    items: [
      "With the finish at Proxy, the scanner no longer reads the collector number, which on a proxy may be missing, wrong or say \"Not for sale\". It goes by the art, and files the printing with that art the card looks most like.",
    ],
    link: { to: "/collection", label: "Scan cards" },
  },
  {
    id: "2026-11-23-scanner-exposure",
    date: "2026-11-23",
    title: "Exposure in the scanner",
    items: [
      "In the Android app, Scan settings has an Exposure slider for the camera, kept on this device.",
      "When glare hides a card's art, the scanner turns the exposure down a stop until the card is named, then puts yours back.",
    ],
    link: { to: "/collection", label: "Scan cards" },
  },
  {
    id: "2026-11-23-scanner-foil-sheen",
    date: "2026-11-23",
    title: "The scanner tells foils by their shine",
    items: [
      "With the finish at Regular, a card whose text box shows a foil's rainbow is added as Foil. Not foil, beside Undo, changes it, and Foil does the opposite. Turn it off in Scan settings, Foil by its shine.",
      "Asked for a card's name or set code up close, the camera zooms in itself: point the box at it instead of bringing the phone close.",
      "A card the scanner can't name takes turns between the main lens and 0.5x, each seeing the card from its own spot, until it's named.",
    ],
    link: { to: "/collection", label: "Scan cards" },
  },
  {
    id: "2026-11-23-scanner-glare",
    date: "2026-11-23",
    title: "The scanner works around glare on foils",
    items: [
      "When glare on a card's art keeps the scanner from naming it, the camera says so: tilt the card a little, and it reads the new view.",
      "For a card it can't name, the scanner turns the flashlight on once, which helps with foils. Turn it off and it stays off.",
      "The step out to the 0.5x lens for a card it can't name works again for a card laid down where the last one was added, and it comes sooner when glare is the trouble.",
    ],
    link: { to: "/collection", label: "Scan cards" },
  },
  {
    id: "2026-11-23-scanner-scan-next-card",
    date: "2026-11-23",
    title: "The scanner won't add a card twice, and Scan next card",
    items: [
      "A card you just added isn't scanned again while it's still in view, even when glare hides it for a moment. Got another copy? +1 copy adds it.",
      "Scan next card, beside +1 copy, tells the scanner the card in view is a different one, such as a Forest laid on a Forest, and it reads that card.",
      "The app's camera starts on Automatic, the setting that lets the scanner step out to 0.5x for a hard card such as a foil. It now comes back to 1x as soon as the card is named. Each card has one outline around it, not two.",
      "Stuck reading a card's name up close? Back to scanning is now on the camera itself. A card held upside down has its name read from the other end.",
      "Scan settings' Put in can make a new box, and the cards you scan next go into it. Moving the cards scanned so far says how far it has got, and a long session no longer reloads your whole collection after every card.",
    ],
    link: { to: "/collection", label: "Scan cards" },
  },
  {
    id: "2026-11-22-scanner-card-first-by-price",
    date: "2026-11-22",
    title: "The scanner's chime follows the price, and a card can come before its printing",
    items: [
      "When a card is added, the chime is higher the more it's worth, and a card worth your amount gets a double buzz. A card with no price gets its own even chime, never the low one. Feedback by price in Scan settings turns this off.",
      "New in Scan settings, off unless you turn them on: Card first, printing after puts a card in the strip as soon as it's named and goes on to the next one while it works out the printing (nothing is saved until it has one, and a tap picks it if the scanner can't). Tie by price takes the dearest of printings that look alike and cost within 15% of each other, marked \"by price\".",
      "The scanner also reads a card's border: a black border rules out white-bordered printings of the same art, and a white one black-bordered ones, when the border plainly stands out from the table.",
    ],
    link: { to: "/collection", label: "Scan cards" },
  },
  {
    id: "2026-11-22-scan-photos-every-card",
    date: "2026-11-22",
    title: "Scan photos now keep every card the scanner names",
    items: [
      "With Save scan photos on, the scanner now keeps a small photo of every card it names, whether you add it, correct it or skip it, not only the cards you add. Each keeps what the scanner thought it was and how sure it was, what you said, and close-ups of the card from the camera, now including the whole card. They're shared with Yama's developer to train and improve the scanner, and shown to no one else.",
      "One photo per card: if you say a card is wrong and then add the right one, that's one photo, corrected. Scan settings says how many are kept and of what kind. Turning the switch off stops it, Delete them removes the ones kept, and if you had turned it off before, it stays off.",
    ],
    link: { to: "/collection", label: "Scan cards" },
  },
  {
    id: "2026-11-21-bug-bash",
    date: "2026-11-21",
    title: "About a hundred small fixes",
    items: [
      "Life counter: Undo still works after a change has been saved to Yama, Redo greys out when there's nothing to redo, day and night show on the table, names keep clear of the commander-damage buttons at five and six players, and a saved game says so (\"Saved: Matt S won\") and shows in Recent games at once. Choosing a playgroup no longer opens the QR code at every start.",
      "A game's page says who was knocked out and by whom, Log a game fits a phone, and the playgroup page shows head-to-head and archnemesis without counted turns, a typical game length that a game left open overnight doesn't skew, and only the commanders with enough games until you ask for the rest.",
      "Adding a deck on a phone: the list folds to its headings once it's read, the save bar stays in reach and says who can see the deck, and a fix to a misspelt line is kept when you type more. A list with a Commander heading and no Deck heading reads correctly, and \"Rampant Growth x1\" is understood.",
      "Decks: tiles no longer cut off their last line and name the commander on a phone; a new account's first deck isn't a wall of \"Need\"; suggested changes that were waiting behind a hundred newer ones can be reached again; the bracket filter matches what the tiles show.",
      "Collection: proxies no longer lead Most valuable with the real card's price, a search shows its results and their count right under the box, the card sheet stays open while you change a card and can change just one copy, and an open box is its own page.",
      "Cards: a misspelt name gets \"Did you mean\", Next goes to the top of the new page, price history opens under the printing you tapped, and adding a card never files it under a set that isn't out yet.",
      "Around the app: pages open at the top, browser tabs are named for their page, the sign-in form comes first on a phone, a link to something that isn't yours says so plainly, and in the Android app Back closes an open sheet.",
    ],
  },
  {
    id: "2026-11-21-scanner-number",
    date: "2026-11-21",
    title: "Scanner: the number is enough",
    items: [
      "When a card's collector number is enough to tell its printing from the others with that art, the scanner settles on it without waiting for a clean read of the set code.",
      "Stray spaces, the dot and the artist's brush mark in the bottom-left line no longer throw it off, and it keeps reading longer while you bring the card close.",
      "The printings to pick show their number first, with the set code and year under it.",
    ],
    link: { to: "/collection?scan=1", label: "Scan your cards" },
  },
  {
    id: "2026-11-20-plans-no-approval",
    date: "2026-11-20",
    title: "Plans: no more approving",
    items: [
      "A plan your assistant makes, or a plan file brings, goes straight into the deck's plan and its shopping list. Nothing waits for your OK, and nothing is bought until you mark it.",
      "The plans that were waiting went in. A change whose cut clashes with another is left out, and the plan's page lists it under Left out with the reason.",
      "To change a plan, ask your assistant. Archive and Bring it back are still on the plan's page.",
    ],
    link: { to: "/decks/plans", label: "Open your plans" },
  },
  {
    id: "2026-11-17-limited-matches",
    date: "2026-11-17",
    title: "Life counter: Limited, and best-of-three matches",
    items: [
      "Limited is a game type of its own: 20 life, two players, and a best-of-three match to start with.",
      "Any two players can play a best of three or five. Each panel shows the games won, finishing a game offers Save and start game 2, and whoever lost picks who plays first next.",
      "Outside Commander, tap a deck's colors on a seat and its panel takes them, named for the colors (Azorius). Commander damage and tax stay out of the way.",
      "Each game is still saved as a game; its page shows the match and its other games.",
    ],
    link: { to: "/play/table", label: "Start a match" },
  },
  {
    id: "2026-11-16-collection-search-up",
    date: "2026-11-16",
    title: "Collection: search at the top",
    items: [
      "The collection's search sits right under the total, above your binders and boxes, so you can start typing as soon as the page opens.",
      "With more than six binders, boxes and decks, they fold into one dropdown; Show tiles brings the art tiles back, and the page remembers which you chose.",
      "The total takes one line now; what it counts and what you paid are behind the ?.",
      "Scan my cards on the Cards tab opens the collection's scanner.",
    ],
    link: { to: "/collection", label: "Open your collection" },
  },
  {
    id: "2026-11-16-scanner-strip",
    date: "2026-11-16",
    title: "The scanner shows each card you add, with its price",
    items: [
      "The cards you add sit in a strip above the scanner's panel, newest first: each one's picture, its price in the finish you added, and a white ring when it's worth $2 or more (the amount the brighter sound uses, in Scan settings).",
      "Cards that see play in Commander are tagged: Staple for EDHREC's top 1,000, Played for the top 5,000, GC for the Game Changer list.",
      "Tap a card in the strip to see it large and check the printing, then change its finish, copies or printing, or remove it.",
      "Scan settings open from the gear on the camera, so the panel keeps to the card in hand.",
    ],
    link: { to: "/collection", label: "Scan cards" },
  },
  {
    id: "2026-11-16-box-sections",
    date: "2026-11-16",
    title: "Sections inside boxes, and scanning a box",
    items: [
      "A box can hold sections, and a section can hold its own: open a box in Collection and tap New section for each divider. Move puts a box or section inside another, Rename renames it, and each one shows its own cards and, with its sections, the total.",
      "Everywhere you pick a place, a section is named by its path, such as \"Big box › Bulk Basic › Plains\".",
      "Scan this box (or section) checks the cards physically in it against Yama: the ones filed there, the ones Yama has somewhere else (move them here in one tap, or all at once), the ones it hasn't got (add them, picking the printing) and the ones that weren't scanned (mark them missing, or leave them). Include its sections counts the sections inside as part of it.",
    ],
    link: { to: "/collection", label: "Open your collection" },
  },
  {
    id: "2026-11-15-scanner-diagnostics",
    date: "2026-11-15",
    title: "Scanner diagnostics, for when it reads a card wrong",
    items: [
      "To turn it on: open the scanner, open Scan settings and tick \"Scanner diagnostics\". It's off unless you turn it on, and it's set per device.",
      "While it's on, each card the scanner struggles with (you pick the printing, say it's the wrong card or printing, or it gives up) keeps what the scanner saw: the bottom edge of the card at the camera's full resolution, a small photo, and everything it read. They stay in your account, shown to no one else; \"Delete them\" in Scan settings removes them.",
    ],
    link: { to: "/collection", label: "Scan cards" },
  },
  {
    id: "2026-11-15-scan-new-art",
    date: "2026-11-15",
    title: "New cards are recognised by their art within a day",
    items: [
      "The scanner's art recognizer used to know only cards from before its last update, so a brand-new set was read by name until the next one. Yama now adds the art of new cards itself, from the card data it loads every day, so a new set is recognised by its art about a day after it appears on Scryfall.",
      "It's a small extra download for the scanner (a few hundred KB), fetched once with the rest.",
    ],
    link: { to: "/collection", label: "Scan cards" },
  },
  {
    id: "2026-11-15-special-printings",
    date: "2026-11-15",
    title: "Etched, surge foils and other special printings",
    items: [
      "The scanner's Finish now offers the finishes the card's printing actually comes in, Etched included, and picks the only one when there's just one. Its price is that finish's own.",
      "Special printings are named wherever you choose or see one: \"Surge foil, MSC 40\", Galaxy foil, Showcase, Extended art, Borderless and more, in the scanner, a card's printings, your collection and its CSV export.",
      "Imports keep etched and special foils: a file that says \"Surge Foil\" files a foil copy of that printing, never a regular one.",
    ],
    link: { to: "/collection", label: "Scan cards" },
  },
  {
    id: "2026-11-15-scan-camera",
    date: "2026-11-15",
    title: "Choose the scanner's camera, and it zooms in for you",
    items: [
      "If your phone lists more than one camera, Scan settings lets you pick one (it starts on the main lens) and remembers it. It also says which camera is in use and what it delivers.",
      "The scanner gently zooms the camera in until the card fills the view. Pinch or use + and − and it leaves the zoom to you. While it reads the set code and number, it asks you to move closer if they're too small.",
    ],
    link: { to: "/collection", label: "Scan cards" },
  },
  {
    id: "2026-11-15-scan-sounds-prices",
    date: "2026-11-15",
    title: "The scanner chimes, and shows what each card is worth",
    items: [
      "A short chime when a card is added, a brighter one when it's worth $5 or more (change the amount in Scan settings), and a low tone when the scanner needs you to tap something. Turn Sounds off in Scan settings; your phone's silent mode doesn't silence them in the app.",
      "At the bottom of the scanner, the last card you added shows its set, number, finish and market price, with the ones before it underneath and the total so far. A card with no price says \"price unknown\" and isn't counted in the total.",
    ],
    link: { to: "/collection", label: "Scan cards" },
  },
  {
    id: "2026-11-15-scan-wrong-printing",
    date: "2026-11-15",
    title: "The scanner tries harder for the printing, and Wrong printing fixes it",
    items: [
      "Holding a card, the scanner now adds up what it reads across frames (the set code from one, the number from another), skips blurry frames, keeps going for several seconds (much longer with Close-ups off) and says what it has read so far. If it gives up, \"Keep reading\" starts a whole new try.",
      "If it read the wrong printing, tap \"Wrong printing?\". The list opens with the misread marked and it reads again. Already added? \"Wrong printing\" on the camera changes that copy rather than adding another.",
      "After you type a card's name, or when a card is read from its text, the printing is read from the camera too, without the close-up box.",
    ],
    link: { to: "/collection", label: "Scan cards" },
  },
  {
    id: "2026-11-15-scan-photos-on",
    date: "2026-11-15",
    title: "Scan photos are saved unless you turn them off",
    items: [
      "Save scan photos is now on by default. Each card you add or correct keeps a small photo of the card, with what it was, and that photo is shared with Yama's developer to see where the scanner misreads and make it better.",
      "Only the card is kept, not the rest of the camera's view, and it's shown to no one else. Turning the switch off in the scanner's Scan settings stops it, and Delete them removes the ones kept. If you had turned it off before, it stays off. Photos saved before today stay private to your account.",
    ],
    link: { to: "/collection", label: "Scan cards" },
  },
  {
    id: "2026-11-15-update-the-app",
    date: "2026-11-15",
    title: "Update the Android app from Settings",
    items: [
      "In the Android app, Settings now has a Yama app row: which version you have, whether it's up to date, and Check for updates. When a new version is out it says so with a line on what changed, and Update app installs it right there.",
      "The banner for a new version names it and says what changed too. The first time, Android asks you to let Yama install apps; once you allow it and come back, the update carries on by itself.",
    ],
    link: { to: "/profile", label: "Open Settings" },
  },
  {
    id: "2026-11-15-scan-title-first",
    date: "2026-11-15",
    title: "Cards the scanner isn't sure of are read by name",
    items: [
      "When the art doesn't clearly match one card (a foil, glare, or a set newer than the recognizer), the scanner now reads the card's name first instead of guessing from a lookalike or waiting on \"Hold still\". In a test on Star Trek cards it went from 52% right to 97%, with no wrong cards.",
    ],
    link: { to: "/collection", label: "Scan cards" },
  },
  {
    id: "2026-11-15-scan-star-trek",
    date: "2026-11-15",
    title: "The scanner knows Star Trek cards by their art",
    items: [
      "The scanner's card recognizer has been updated to include sets up to early November, among them Star Trek and the Star Trek Commander decks. Those cards are now recognised from their art, like older ones, instead of by reading their name.",
      "The first time you open the scanner after this, it downloads the updated recognizer again (about 35 MB), so you may want to be on Wi-Fi.",
    ],
    link: { to: "/collection", label: "Scan cards" },
  },
  {
    id: "2026-11-15-scan-anyway",
    date: "2026-11-15",
    title: "Scan a second copy, and a tidier scanner",
    items: [
      "Got two of the same card? After one is added the scanner waits for a different card, so it never adds the same one twice by itself. Now, while it's waiting, \"Scan anyway\" adds one more copy of it, with Undo as usual.",
      "Using a photo, and reading the name or the collector number up close, are now under More, so the scanner shows only what you use on every card.",
    ],
    link: { to: "/collection", label: "Scan cards" },
  },
  {
    id: "2026-11-15-scan-tap-to-file",
    date: "2026-11-15",
    title: "Tap a printing and it's added",
    items: [
      "When the scanner asks which printing you have, tapping it now adds the card straight away and moves on to the next one. No more \"Add\" and \"Add anyway\" after it. If you tapped the wrong one, Undo is on the camera for a few seconds, and the Added list fixes anything later.",
      "The top of the printing list shows the bottom-left corner of your own card, as the camera sees it, so you can read its set code and number while you choose even when the panel covers the picture.",
    ],
    link: { to: "/collection", label: "Scan cards" },
  },
  {
    id: "2026-11-15-which-version",
    date: "2026-11-15",
    title: "See which version you're running",
    items: [
      "The bottom of Settings and of Scan settings now names the build you're running: in the Android app, the app's version, then the web build and the day it was built. Handy when checking whether an update has reached your phone.",
    ],
    link: { to: "/profile", label: "Open Settings" },
  },
  {
    id: "2026-11-15-scan-hold-and-read",
    date: "2026-11-15",
    title: "Hold the card and the scanner reads its printing",
    items: [
      "When several printings share a card's art, the scanner now keeps reading the set code and number from the whole card while you hold it. You no longer have to bring the phone close to the corner first.",
      "With Close-ups on, the close-up box only appears if a few tries don't work. With it off, you're never asked. Either way, \"Read the collector number up close\" is still there when you want it.",
      "Scan settings shows which text reader your device uses: Google ML Kit in the Android app, PaddleOCR in a browser.",
    ],
    link: { to: "/collection", label: "Scan cards" },
  },
  {
    id: "2026-11-13-computer-plays-combos",
    date: "2026-11-13",
    title: "The computer knows its deck's combos",
    items: [
      "A computer seat is told the combos in the list it plays, from Commander Spellbook. Once it has every card of one, it looks for a way to win with them and plays it only if it works; otherwise it plays as before. Until now it never started a loop on purpose.",
      "This covers any list: your decks, stock precons and a guest's list. Combos that also need something other than named cards (a creature that taps for mana, say) aren't included yet, and some long or unusual combos are still missed.",
      "Simulations play with loop detection now, and their computer seats know their combos too. New results aren't mixed with earlier ones, so run a finished simulation again to compare.",
    ],
    link: { to: "/play/watch", label: "Watch the computer play" },
  },
  {
    id: "2026-11-13-commander-record-standing",
    date: "2026-11-13",
    title: "Your commander's record, and where each precon stands",
    items: [
      "A deck's Stats tab shows its commander's record: the share of recorded games won under that commander across every list, and its place among commanders. It tells you about the commander, not your list, so it sits beside the power level and isn't part of it.",
      "Each precon with enough games has a standing: ahead of the pack, in the pack or behind it. Precons win within a few points of each other, so only a handful stand apart, and a precon with too few games isn't placed.",
      "A precon's page shows what a deck's page shows: the bracket panel with its combos, the mana curve and colors, and the Reserve List.",
      "The power level counts lords and anthems, and keywords, mana or protection given to a whole team. A tribal deck's lords used to earn nothing. Themes can now name planeswalkers, legends matter, and goad and politics.",
    ],
    link: { to: "/precons", label: "Compare precons" },
  },
  {
    id: "2026-11-12-public-by-default",
    date: "2026-11-12",
    title: "Yama opens up: Home, Browse, and checking a deck without an account",
    items: [
      "Yama has five tabs now: Play, Decks, Cards, Collection and Playgroup, with You behind your picture. Home is the first page, with a Start here list until you have a deck, a collection, a playgroup and a game.",
      "Check a deck without an account: paste a list and see whether it's legal, its bracket and why, its stats, sample hands and what it's worth. Sign in to save it.",
      "Browse the Commander decks players have made public: search by deck or commander, filter by colors, bracket or the precon a deck started from, and save a copy. Every shared deck and profile has a Report link.",
      "Decks are public by default: a new account's decks start Public, adding a deck asks who can see it (Public, Link only or Private) and remembers your choice. If you already had an account, Yama asks once before anything of yours changes.",
      "Every account can watch the computer play its decks (10 games a day), test a change to a deck with one short simulation a day, and keep three online games open at once.",
      "Plans, buying cards, simulations and Mythic Tools are in Workshop, which shows when Advanced is on in You, Settings. It's already on if you use them, and your wish list is under Collection.",
    ],
    link: { to: "/decks/browse", label: "Browse decks" },
  },
  {
    id: "2026-11-12-bug-reports",
    date: "2026-11-12",
    title: "Report a bug from anywhere",
    items: [
      "Press the little bug at the top of a page or a dialog to tell us what went wrong.",
      "Point at it lets you drag a box round the problem, or tap it, so we can see where. No screenshot is taken.",
    ],
  },
  {
    id: "2026-11-11-considering",
    date: "2026-11-11",
    title: "Keep cards you're considering with a deck",
    items: [
      "A deck has a Considering list (a maybeboard): in Edit the list, write cards under a Considering heading, or press Consider on a search result.",
      "They show under the deck's cards and stay out of its legality, stats, prices and exports. A list imported with a maybeboard keeps it.",
    ],
    link: { to: "/decks", label: "Open Decks" },
  },
  {
    id: "2026-11-11-deck-description",
    date: "2026-11-11",
    title: "Say what a deck is about",
    items: [
      "A deck can have a description (More, Add a description): what it does, how it wins, what to watch for.",
      "It shows on the deck's page and, if you share the deck, to anyone who can see it. Version notes stay private.",
    ],
    link: { to: "/decks", label: "Open Decks" },
  },
  {
    id: "2026-11-11-more-export-formats",
    date: "2026-11-11",
    title: "Export a deck for Archidekt, Cockatrice, Magic Online or a spreadsheet",
    items: [
      "Copy or export on a deck (More) now also writes Archidekt's text, a Cockatrice .cod file, a Magic Online .dek file and a CSV.",
      "The .dek file names cards without Magic Online's catalog numbers, so Magic Online itself may not match every card.",
    ],
    link: { to: "/decks", label: "Open Decks" },
  },
  {
    id: "2026-11-11-buy-this-deck",
    date: "2026-11-11",
    title: "Buy the cards a deck still needs",
    items: [
      "A deck's Stats tab has Buy this deck: open the cards you still need, or the whole list, in TCGplayer Mass Entry or Card Kingdom's deck builder, or copy the list.",
      "The market total beside the links is dated and is not the store's price. Yama earns nothing from the links.",
    ],
    link: { to: "/decks", label: "Open Decks" },
  },
  {
    id: "2026-11-11-copy-language-signed-altered",
    date: "2026-11-11",
    title: "Mark a copy as signed, altered or in another language",
    items: ["A card's sheet in Collection now sets its language and whether it is signed or altered, for every copy in the row or just one."],
    link: { to: "/collection", label: "Open Collection" },
  },
  {
    id: "2026-11-11-collection-filters",
    date: "2026-11-11",
    title: "Filter your collection, and see it as pictures",
    items: [
      "Collection filters by set, color, type, rarity and finish, and says what the cards left are worth.",
      "Switch between the list and a grid of card pictures; your choice is remembered on this device.",
    ],
    link: { to: "/collection", label: "Open Collection" },
  },
  {
    id: "2026-11-11-collection-import",
    date: "2026-11-11",
    title: "Bring your collection from any app",
    items: [
      "Collection takes a pasted list or a file exported from ManaBox, Moxfield, Archidekt, Deckbox, Dragon Shield or TCGplayer, with each card's set, finish, condition and language where the file has them.",
      "You see what matches before anything is added, choose the box it goes into, and lines that match no card stay listed to fix by hand.",
      "Importing the same list twice adds nothing, and a newer export can add only the copies you don't have yet.",
    ],
    link: { to: "/collection", label: "Open Collection" },
  },
  {
    id: "2026-11-11-card-in-your-decks",
    date: "2026-11-11",
    title: "A card's page shows your decks that run it",
    items: ["Open a card to see which of your decks run it, and the combos it is part of in them, as Commander Spellbook found them when each deck was last checked."],
    link: { to: "/cards", label: "Open Cards" },
  },
  {
    id: "2026-11-11-card-name-suggestions",
    date: "2026-11-11",
    title: "Card names as you type",
    items: ["The Cards search box suggests card names while you type. Pick one to open the card."],
    link: { to: "/cards", label: "Open Cards" },
  },
  {
    id: "2026-11-11-search-operators",
    date: "2026-11-11",
    title: "Search cards by set, artist, year and price",
    items: [
      "Card search reads set:cmm, a:\"rebecca guay\", year>=2020 and usd<5. A card with no price never matches a price.",
      "More is: searches: is:reserved, is:partner, is:companion, is:mdfc, is:transform, is:hybrid, is:historic and others.",
      "Sort results by price or by when a card first came out.",
    ],
    link: { to: "/cards", label: "Open Cards" },
  },
  {
    id: "2026-11-11-table-clock",
    date: "2026-11-11",
    title: "A clock on the life counter",
    items: [
      "Turn on Clock in the table menu to see how long the game has run and, if you count turns, how long this turn has taken. It is off unless you turn it on, on each phone.",
      "It works without a connection, and a finished game's page says how long it ran.",
    ],
    link: { to: "/", label: "Open Table" },
  },
  {
    id: "2026-11-11-guest-play",
    date: "2026-11-11",
    title: "Play the computer without an account",
    items: [
      "Play online is open to everyone: play the computer as a guest, on precons, after a quick check that you're a person. Guest games are kept for a week.",
      "Your own seat can play a precon too, and an account with no decks yet plays precons instead of stopping at Add a deck.",
    ],
    link: { to: "/play", label: "Open Play online" },
  },
  {
    id: "2026-11-11-plays-like",
    date: "2026-11-11",
    title: "Power level says what a deck plays like",
    items: [
      "A deck's power level now reads \"Plays like Bracket 2\", or \"Bracket 2 to 3\" when the margin reaches the next bracket. What Wizards' card rules allow (Game Changers, mass land denial, early combos) stays a separate line: one Game Changer doesn't make a precon play like Bracket 3.",
      "The margin is wider and honest: ±0.7 at best, which is how far the score was measured to be off. The old ±0.3 was a guess.",
      "The precon pages check each stock list for combos with Commander Spellbook, and say when the card rules put a precon above what it plays like.",
    ],
    link: { to: "/decks", label: "Open your decks" },
  },
  {
    id: "2026-11-11-deck-list-folders",
    date: "2026-11-11",
    title: "Folders, search and sorting for your decks",
    items: [
      "Put a deck in a folder from its settings (More, Deck settings). Only you see your folders.",
      "The Decks list can search by name or commander, show one folder, one declared bracket or the decks that include a color, and sort by name, most recently changed or record.",
    ],
    link: { to: "/decks", label: "Open Decks" },
  },
  {
    id: "2026-11-11-add-cards-search",
    date: "2026-11-11",
    title: "Search for cards while you edit a deck",
    items: [
      "Edit the list has a card search: type a name or a search like t:instant o:counter, then Add or Remove with one press.",
      "Each result says whether it's legal in the deck's colors and whether you own it. The list is still text you can type in or paste over.",
    ],
    link: { to: "/decks", label: "Open Decks" },
  },
  {
    id: "2026-11-11-log-a-game-more",
    date: "2026-11-11",
    title: "Log a game with knockouts, a note and its format",
    items: [
      "Log a game now asks the game type and starting life, and who was knocked out: the turn and who did it are each optional.",
      "Every game can carry a note: write one on the table's finish sheet, in Log a game, or (as the host) on the online game-over screen.",
      "Log a game works without a connection: the game is kept on the device and uploads on its own once Yama can be reached.",
    ],
    link: { to: "/", label: "Open Table" },
  },
  {
    id: "2026-11-11-online-setup",
    date: "2026-11-11",
    title: "Choose who goes first online, and play against precons",
    items: [
      "A new online game can say who goes first, or roll for it as a table would.",
      "The computer can play a stock precon in its seat instead of one of your decks.",
    ],
    link: { to: "/play", label: "Open Play online" },
  },
  {
    id: "2026-11-11-online-finish-questions",
    date: "2026-11-11",
    title: "Say how an online game went",
    items: [
      "The online game-over screen asks what the table's finish sheet asks: how the game was won, and how fun it was for you. Both are optional.",
      "How it was won is filled in already where the rules engine could tell, and you can change it.",
    ],
    link: { to: "/play", label: "Open Play online" },
  },
  {
    id: "2026-11-11-cancel-and-delete-online",
    date: "2026-11-11",
    title: "Close a table, delete an online game",
    items: [
      "The host can close an online table that hasn't started, from its page. A table nobody joined no longer shows as a game in progress or holds a place among your open games.",
      "The host can delete an online game once it's over, from the game-over screen.",
      "A finished table game keeps its result: a second device with an old copy can no longer change who won. Deleting a game now says so when nothing was deleted.",
    ],
    link: { to: "/play", label: "Open Play online" },
  },
  {
    id: "2026-11-11-honest-game-stats",
    date: "2026-11-11",
    title: "Stats that keep unlike games apart",
    items: [
      "The computer is no longer listed as a playgroup player, and games against only the computer stay out of players' records.",
      "A deck's page shows its games against the computer on their own line, apart from its record against people.",
      "Table games count rounds and online games count every player's turn, so the Playgroup page averages them separately. Commander stats now come from Commander games only.",
      "Game exports say each game's format and starting life, and whether the computer played a seat.",
    ],
    link: { to: "/group", label: "Open Playgroup" },
  },
  {
    id: "2026-11-11-online-results",
    date: "2026-11-11",
    title: "Online games count fully in playgroup stats",
    items: [
      "An online game now saves who went out when, who knocked them out and how the game was won, wherever the rules engine says. How games were won, first and last out and knockouts read them like games at the table.",
      "Your rivalries on the Playgroup page count online games too.",
    ],
    link: { to: "/group", label: "Open Playgroup" },
  },
  {
    id: "2026-11-11-change-your-name",
    date: "2026-11-11",
    title: "Change the name you go by",
    items: ["Your profile, Account settings, Change name: pick the name your playgroup and the people you play with see. It no longer has to be the one from your Google account."],
    link: { to: "/profile", label: "Your profile" },
  },
  {
    id: "2026-11-11-playgroup-members",
    date: "2026-11-11",
    title: "Manage who is in your playgroup",
    items: [
      "The Members list on the Playgroup page shows everyone in it. Anyone can leave; the owner can remove people, rename the playgroup, hand it on to another member or delete it.",
      "Removing someone with an account changes the join code, so the old code no longer lets anyone in. The owner can also make a new code at any time.",
    ],
    link: { to: "/group", label: "Open Group" },
  },
  {
    id: "2026-11-09-your-profile",
    date: "2026-11-09",
    title: "Your profile, easier to find",
    items: [
      "Click your name or Your profile to find your collection, wish list, decks, plans and account settings.",
      "Open your public profile or copy its link from the same page, with links to your collection and wish list when you share them.",
    ],
    link: { to: "/profile", label: "Your profile" },
    },
    {
    id: "2026-11-09-want-list-needs",
    date: "2026-11-09",
    title: "A fuller want list for friends",
    items: [
      "Your want list includes missing real cards for saved decks and approved upgrades, including upgrades you plan to print.",
      "Search the list and see your own copies, including those in deck boxes. You can also choose to show friends cards from pending upgrades without approving the plans.",
    ],
    link: { to: "/sharing", label: "Open Sharing" },
  },
  {
    id: "2026-11-09-assistant-games-collection",
    date: "2026-11-09",
    title: "Your assistant can read your games and playgroups",
    items: [
      "A connected assistant can now search your game history as the Game history page does, read one game, list your playgroups and read a group's stats.",
      "It can also read your collection's totals and each binder, deck box and list with its dated market value, as the Collection page shows them.",
    ],
    link: { to: "/docs/mcp/", label: "See every tool" },
  },
  {
    id: "2026-11-08-deck-power-level",
    date: "2026-11-08",
    title: "A deck's power level, vector by vector",
    items: [
      "Every deck's page has a new Power level panel. It shows an unofficial 1 to 10 score with its margin, and five scores out of 100: Speed, Consistency, Interaction, Mana base and Threats. A typical stock precon is about 40 on each and a typical Bracket 4 build about 75.",
      "How it adds up lists every card's points. It also names the deck's themes, and shows how the score moved across your saved versions and between a deck's configurations.",
      "The score now counts your lands by what they do, and it no longer needs a Commander Spellbook check to appear (combos count once there is one).",
      "Check it on ScryCheck copies the list and opens ScryCheck, so you can paste it there and compare.",
    ],
    link: { to: "/decks", label: "Open your decks" },
  },
  {
    id: "2026-11-08-shared-power-estimate",
    date: "2026-11-08",
    title: "Power estimate on shared decks",
    items: [
      "A shared deck's page now shows the power-level estimate beside its brackets, with how it adds up: each factor's points, its rule and the cards behind it, as on your own deck page.",
      "Your assistant's deck analysis includes the same estimate.",
    ],
  },
  {
    id: "2026-11-08-delete-decks",
    date: "2026-11-08",
    title: "Delete a deck or a configuration",
    items: [
      "On a deck's page, More now ends with Delete deck, or Delete configuration when you're on one. Deleting a deck with configurations asks whether to keep them as decks of their own or delete them too.",
      "Your assistant can delete one for you as well; it waits in Suggested changes with a Delete button until you press it.",
    ],
    link: { to: "/decks", label: "Open your decks" },
  },
  {
    id: "2026-11-05-plans-by-deck",
    date: "2026-11-05",
    title: "Plans, deck by deck",
    items: [
      "Plans shows one tile per deck, however many plans cover it. Each deck's page switches between its plans.",
      "Answer proposed changes right beside them on a deck's page, tracked decks included. Review now lists the decks with answers waiting.",
      "Each change on a plan's page shows its cards' pictures, as shared plans do. A note for your assistant says where it's saved.",
      "Checkboxes are back to a normal size on every page.",
    ],
    link: { to: "/decks/plans", label: "Open Plans" },
  },
  {
    id: "2026-11-05-track-this-build",
    date: "2026-11-05",
    title: "Track a plan's build",
    items: [
      "On a plan's deck page, Track this build makes it your plan for that deck: its cards to buy go on your buy list and store trip, its prints on Prints, and each change shows whether its card is in the deck, bought or still to get. Switch builds or stop at any time.",
      "A plan's shopping list now starts at your own shopping rule's buy limit when you've set one.",
      "Your assistant can track a build for you too; it waits in Suggested changes, tagged Plan, until you apply it.",
    ],
    link: { to: "/decks/plans", label: "Open Plans" },
  },
  {
    id: "2026-11-04-steadier-navigation",
    date: "2026-11-04",
    title: "Steadier navigation",
    items: [
      "Sharing keeps the Decks sections at the top, like the rest of Decks. Suggested changes and Add a deck keep Decks chosen there, and the tab bar stays lit on every page inside a tab.",
      "Datasets moved to the Lab, beside the precons their evidence feeds. Old links still work.",
    ],
  },
  {
    id: "2026-11-04-one-plan-page",
    date: "2026-11-04",
    title: "Plans look the same everywhere",
    items: [
      "A plan your agent saved, or a copy of one someone shared, now opens on the same page as its shared link: commander art for each deck, its builds, how to pilot it, the changes with their reasons, a shopping list priced at market and the full lists to copy.",
      "Your own extras stay on your page only: sharing, your answers for the agent and the agent's store checks.",
      "Agent notes are now under Plans, beside the decks you're tracking. Dates now show on your own calendar.",
      "Builds is now Swap cards: builds are named plainly (Bracket 3: Upgraded), and the changes between two lists show with each plan's reason before you print them for the deck box.",
      "Every Plans page, Swap cards and Suggested changes now says what it's for, where its contents come from and what to do there. What only an AI assistant connected to Yama can make (plans, swap proposals, suggested changes) says so, with a button to connect one.",
    ],
    link: { to: "/decks/plans", label: "Open Plans" },
  },
  {
    id: "2026-11-03-buylist-references",
    date: "2026-11-03",
    title: "Buylist prices by printing",
    items: [
      "A deck's page now lists dated Card Kingdom buylist prices for your near-mint real copies, each by its own printing and finish, via MTGJSON.",
      "Missing prices stay unknown; proxies and condition mismatches are excluded. Premium basics and small offers stay visible by printing for individual review. Public references are never added into an unverified resale total, and the market estimate stays separate.",
      "Yama now also keeps Card Kingdom's retail prices and Mana Pool's lowest listings each day, each as its own series.",
    ],
  },
  {
    id: "2026-11-02-local-sell-offers",
    date: "2026-11-02",
    title: "Mothership buylist offers",
    items: [
      "Open Collection, Sell list, Local buylist offers to check Mothership's cash and credit offers for your selected printings.",
      "Checks stay in your private history. Exact matches and shared quantity limits determine the total; unknown printings stay out. A check never submits a sale.",
    ],
    link: { to: "/collection", label: "Open your collection" },
  },
  {
    id: "2026-11-02-sell-list",
    date: "2026-11-02",
    title: "Sell lists for store buylists",
    items: [
      "Collection has a Sell list: the cards you're looking at, as a file or list a store's buylist takes. Pick SortSwift (upload the CSV), Storepass (paste into Bulk Submission) or Card Kingdom.",
      "Narrow it to cards worth at least an amount, untick any card or sell only some copies. Cards in deck boxes and proxies stay out.",
      "To pick cards by hand, put them in a list and open that list first. The store's page shows its offer before you send anything.",
    ],
    link: { to: "/collection", label: "Open your collection" },
  },
  {
    id: "2026-11-02-play-alpha",
    date: "2026-11-02",
    title: "Online play is marked alpha",
    items: [
      "Play now carries an Alpha tag. Online games work, but expect bugs and slow turns while the rules engine and its board are finished. The life counter isn't affected.",
      "Play's pages ask Yama for news less often, and not at all while they're hidden.",
    ],
    link: { to: "/play", label: "Open Play online" },
  },
  {
    id: "2026-11-02-faster",
    date: "2026-11-02",
    title: "Yama opens faster",
    items: [
      "Each part of Yama now loads the first time you open it, so the first screen waits for a fifth of the code it used to. Until a page arrives you see its outline.",
      "Yama opens as the account you last used here, without waiting for the server to say who you are.",
      "Once you've opened Yama online, every page is saved on your device, so pages you haven't visited yet open offline too.",
      "The card list saved on your phone is read only when an offline search or scan needs it, not every time Yama opens.",
      "Collection shows 200 more cards at a time instead of every card at once, and the name filter waits for you to stop typing.",
    ],
  },
  {
    id: "2026-11-02-sharing-navigation",
    date: "2026-11-02",
    title: "Find your shared decks and builds again",
    items: [
      "Open Sharing at the top of the main app pages to find your public profile, shared decks, alternate configurations and shared build notes. Open what your friends see, copy a link or return to edit it.",
      "Sharing settings live there too. Precons, Commanders and the MCP guide are always reachable from the same row.",
    ],
    link: { to: "/sharing", label: "Open Sharing" },
  },
  {
    id: "2026-11-01-delete-account",
    date: "2026-11-01",
    title: "Delete your account yourself",
    items: [
      "Your profile has Delete account under Account settings. It deletes your account and everything in it once you type your email to confirm. Games you played with other people stay in their history without your name.",
    ],
    link: { to: "/profile#delete-account", label: "Open account settings" },
  },
  {
    id: "2026-11-01-table-first-spin",
    date: "2026-11-01",
    title: "Picking who goes first, with a spin",
    items: [
      "Pick at random now runs a light round the players and slows onto the one it picked, then shows their art. The pick is made the moment you tap; the spin only shows it.",
      "Who goes first, the dice, and the out-of-the-game and knock-out questions open in the middle of the screen, where everyone round the phone can see them.",
    ],
  },
  {
    id: "2026-11-01-table-danger",
    date: "2026-11-01",
    title: "The life counter warns when someone is close to out",
    items: [
      "A player's panel glows red around the edge when they're close to losing: a quarter of their starting life left (10 in Commander), 7 poison, or 16 damage from one commander. It beats faster once they're one hit from out, and a badge says why.",
    ],
  },
  {
    id: "2026-11-01-table-awake",
    date: "2026-11-01",
    title: "The life counter keeps your screen on",
    items: [
      "Your phone no longer goes to sleep during a game. Yama asks again to keep the screen on each time you come back from another app or unlock the phone, and phones following a shared table stay awake too.",
    ],
  },
  {
    id: "2026-11-01-shopping-settings",
    date: "2026-11-01",
    title: "Your buy rule, your favorite store, and lists to paste",
    items: [
      "Plan settings has your buy rule: the most a card may cost, the price that's always fine, how far over market you'll go, and the most for a sealed precon. A change applies from today, so older checks keep the rules of their day, and a plan import won't replace it.",
      "On the Trip page, mark a favorite store you want to support: it's on every trip it has a card for, and you can let it charge a little more. Put your stores in order of how easy they are to get to, and untick the ones you're not going to this time.",
      "Each store has its list to copy and its cart link where the store has one. Stores on TCGplayer Pro get a search link for each card, and what's left has a TCGplayer Mass Entry link to compare online.",
    ],
    link: { to: "/decks/plans/get/trip", label: "Store trip" },
  },
  {
    id: "2026-11-01-store-trip",
    date: "2026-11-01",
    title: "Plan a trip to your stores",
    items: [
      "Plans has a Trip page: the fewest of your stores that have the cards you're buying under your shopping rule, with each store's cards, total and cart, and what to print instead.",
      "Mark each store as your usual one, fine, maybe or one you won't go to. The trip never sends you to a store you won't go to.",
      "Proposals you haven't decided on and your real-card wishlist come along from stores you're visiting anyway. Listings are the dated checks in your plan, not a promise the card is still there.",
    ],
    link: { to: "/decks/plans/get/trip", label: "Store trip" },
  },
  {
    id: "2026-11-01-lab-tables",
    date: "2026-11-01",
    title: "See what happened at every table of a lab run",
    items: [
      "In a head-to-head or tournament run, every deck's name opens its own page: how it placed, who it sat with and how it did against each, and every table it played at with the commanders' art.",
      "Open a table to see its four games one by one: who went first, the finishing order, the turn each deck was knocked out, and the life left when a game hit the cap.",
      "Head to head now says it in words, such as \"Lorehold Spirit finished higher than Fantastic Four in 3 of 4\", and marks pairs with too few games to tell.",
      "New tournaments keep versions of the same deck (yours, the stock list, a variant) at separate tables while every deck still plays as often as the others. In a big field they never meet; in a very small field with several versions they sometimes have to.",
    ],
    link: { to: "/lab/runs", label: "Open my runs" },
  },
  {
    id: "2026-11-01-no-account-counter",
    date: "2026-11-01",
    title: "Count life without an account",
    items: [
      "Anyone can use the life counter without an account: Yama opens on it, with the usual nav, and the sign-in page links to it. Games counted that way stay on that phone.",
      "If they sign in later, the Table page asks whether to save those games to their account. Sharing a table with everyone's phones still needs an account; joining one by its code doesn't.",
    ],
  },
  {
    id: "2026-11-01-whos-playing",
    date: "2026-11-01",
    title: "New game: tap who's playing",
    items: [
      "Pick Friends or one of your playgroups, then tap the people at the table. Each one takes the next seat; tap again to take them off. Playgroup members' games count for them, and friends from past games sit as guests.",
    ],
    link: { to: "/", label: "Start a game" },
  },
  {
    id: "2026-11-01-table-pass",
    date: "2026-11-01",
    title: "Life counter: finish, edit players, take commander damage",
    items: [
      "Finish the game leads the table menu: tap the winner's picture (or It was a draw), and a player's sheet has \"Sam won\" too. Leave the table keeps the game going; Discard game throws it away.",
      "Tap a player's name to change who's sitting there or what they're playing, mid-game: rename them, pick them from your playgroup so the game counts for them, or switch decks.",
      "Commander damage the Lifetap way: tap the shield on the panel taking damage, then + on whoever's commander hit them. The swords still deal it from the attacker.",
      "Turn counting is off unless you turn it on (Count turns, in the menu). Each game still opens by asking who goes first, or picks someone at random.",
      "Picking one of your decks asks which list next (main, stock, after prints), and a deck that lists several commanders asks which one is playing. Poison reads as 3 / 10, and the other counters stay open.",
      "Install Yama from the Table page to get it full screen, or use Full screen in the menu.",
    ],
    link: { to: "/", label: "Start a game" },
  },
  {
    id: "2026-11-01-fix-a-printing",
    date: "2026-11-01",
    title: "Fix a card's printing in your collection",
    items: [
      "Tap a card on the Collection page and choose Change printing to pick the right one from every printing of that card, with its picture, year and price.",
      "Or choose Rescan this card and hold it up to the camera: the printing you confirm replaces the old one. A different card is refused, so nothing changes by mistake.",
      "With several copies in one row, change all of them or just one. Copies stay where they live, in the same condition.",
      "Delete from collection removes the whole row, after you confirm.",
    ],
    link: { to: "/collection", label: "Open your collection" },
  },
  {
    id: "2026-11-01-table-relay",
    date: "2026-11-01",
    title: "Everyone's phones: no account needed, and it keeps going if Yama's server is down",
    items: [
      "Friends who scan the join code no longer sign in to Yama: the code is all they need.",
      "Shared tables now meet on Cloudflare instead of Yama's own server, so a game everyone follows keeps going even when Yama's server or its internet connection is down. The host's phone still keeps the game and uploads it when it can.",
    ],
    link: { to: "/", label: "Start a game" },
  },
  {
    id: "2026-11-01-check-a-deck",
    date: "2026-11-01",
    title: "Check a deck box card by card",
    items: [
      "On a deck, Check this deck (under More actions on a phone) flips through the physical deck with the camera. Each card shows at once, in green or red with a sound, whether it belongs or has to come out, and warns about a second copy.",
      "Pick what the box should match: the deck's current list, another configuration or saved version, your plan's after-prints list or bracket builds, or a research build.",
      "For a card to take out it says what goes in instead and where that card is, when Yama knows. A running count shows what's left to take out and what's still missing.",
      "Nothing is saved. Mute it from the page; the setting stays on this device. Save as a deck scan turns the check into a normal scan if you want the list saved.",
    ],
    link: { to: "/decks", label: "Open your decks" },
  },
  {
    id: "2026-10-31-table-layouts-join",
    date: "2026-10-31",
    title: "Life counter: panel layouts, join from the start, dice",
    items: [
      "New game asks how the panels sit (two a side, one each side, everyone facing the screen, and more for each player count) and whether everyone keeps their own phone. With everyone's phones on, the join code fills the screen as the game opens; a green dot on the middle button shows the table is shared.",
      "Save and play again starts a rematch with the same seats, and phones that joined follow it without scanning again.",
      "Delete a game you recorded from the bottom of its page, for a test game or one entered by mistake. Discarding a game in progress now removes it from Yama too, instead of leaving it in Recent games as still going.",
      "Turns are only counted if you start passing the turn from the menu, so a game nobody counted doesn't go in the stats as one turn long.",
      "Dice (d4 to d20 or any size, up to three at once), a coin, a random player, and Shuffle the seats at setup. Storm, treasure and the city's blessing join the counters; tap a player's total on their sheet to type a new one. Partner commanders share their panel's art, and a landscape screen turns the whole layout to fit.",
    ],
    link: { to: "/", label: "Start a game" },
  },
  {
    id: "2026-10-31-power-users",
    date: "2026-10-31",
    title: "Simulations and Ask Claude for power users",
    items: [
      "Starting simulations, watching AI games and Ask Claude are open to admins and power users for now, because they take a lot of the server. Ask the host if you'd like to be a power user.",
      "Simulation results stay open to everyone: the Lab's precon rankings and your own earlier runs are where they were.",
    ],
    link: { to: "/lab", label: "Precon rankings" },
  },
  {
    id: "2026-10-31-power-estimate",
    date: "2026-10-31",
    title: "An estimate on the older 1 to 10 power scale",
    items: [
      "A deck's Bracket panel now translates the list into the older power-level scale, for playgroups that still talk in it: the suggested bracket sets the range and cheap mana, draw, interaction, tutors, the curve, Game Changers and combos move it within it.",
      "It's an unofficial Yama estimate from the card list, not how the deck plays. Open How the power estimate adds up to see every factor and the cards behind it.",
    ],
  },
  {
    id: "2026-10-31-scan-closeups-switch",
    date: "2026-10-31",
    title: "Scan with a camera that stays put",
    items: [
      "The scanner's close-up step is now a switch under the camera. Leave Close-ups on to hold the phone near the set code and number when several printings share the art. Turn it off for a stand or card feeder: the scanner reads the whole card and asks you to tap the printing when that isn't enough.",
    ],
    link: { to: "/collection", label: "Scan cards" },
  },
  {
    id: "2026-10-31-seat-search",
    date: "2026-10-31",
    title: "Find players and decks when you seat a game",
    items: [
      "New game and Log a game find anyone on Yama by their @handle, as well as your playgroups and past games. Someone found by handle plays as a guest unless they're in the playgroup you chose.",
      "Each seat's Deck field searches the player's public decks, your own decks (lent, on someone else's seat) and the precons. Picking one fills in its commanders, or just pick a commander as before.",
      "Log a game can remove a player, and Who went first? has a Don't remember answer, here and at the end of a table game.",
      "Games you logged can be edited: open one and choose Edit this game.",
      "Logging a night of games? Save and log another keeps the same players and decks for the next one, and any game's page has Log another like this.",
    ],
    link: { to: "/", label: "Log a game" },
  },
  {
    id: "2026-10-29-precon-real-history",
    date: "2026-10-29",
    title: "Precon pages show real games over time",
    items: [
      "A precon's page now shows its playgroup.gg results over time: the all-time win rate, the rate in the games played since the earliest snapshot, and whether it's rising or falling.",
      "Precons playgroup.gg doesn't rate show their commander's own figure instead, labeled as every list under that commander.",
      "An experimental rating v2 combines real games with the simulation, but only gives the simulation weight if it has proved it predicts later real games. Tournaments in the Lab also show each deck's fitted strength, which accounts for who it sat with.",
    ],
    link: { to: "/lab", label: "Open the precons" },
  },
  {
    id: "2026-10-29-swap-cards",
    date: "2026-10-29",
    title: "Bracket swap cards for your deck boxes",
    items: [
      "Print a card-sized note for each deck box: the bracket it's kept at, what comes out and goes in for each step down, with Game Changers marked. Going up, do the swaps in reverse.",
      "Print all swap cards is under Your plans, nine to a page with cut lines. A deck's own card is on its Brackets tab and in its Bracket bags panel. Print at actual size from a computer; on a phone the cards are easy to read.",
    ],
    link: { to: "/decks/plans/get/swap-cards", label: "See your swap cards" },
  },
  {
    id: "2026-10-29-scan-a-deck",
    date: "2026-10-29",
    title: "Scan a deck into Yama",
    items: [
      "On a deck, Scan this deck (under More actions on a phone) scans the physical deck card after card with the camera. A typed name or a photo works too. It counts toward 100, shows whether the commander is in, and lets you fix a misread card or remove one scanned twice.",
      "Before saving you see the cards going in and out, what stays, and the Commander checks: 100 cards, singleton, colors and legality.",
      "The scan is saved as a new version. Choose whether it becomes the deck's list (which your plan reads installs from); the old list stays in History to switch back to.",
    ],
    link: { to: "/decks", label: "Open your decks" },
  },
  {
    id: "2026-10-29-table-pass",
    date: "2026-10-29",
    title: "A better table: search, partners, a knock-out check and two phone views",
    items: [
      "New game searches for players (you, your playgroups and people from your recent games) and for commanders, with their art in the list. Partners and Backgrounds get their own field, and a deck with two commanders brings both.",
      "Pick the game first: Commander at 40, a 20-life game, or something else. Start says what it starts.",
      "When someone reaches 0 life, 10 poison or 21 damage from one commander, the table asks whether they're out and who did it. A card that keeps them in? Say not out.",
      "Tap the swords on a panel to deal that commander's damage: every other panel turns into its counter. Life comes off too.",
      "A seat can change commanders mid-game from its player sheet. Energy, experience and rad sit under Other counters, with what uses each.",
      "Following on your phone: switch between My seat and Whole table, and tap anyone to see or change their totals.",
      "Recent games open to their details and a turn-by-turn history. A game still going can be followed live or carried on from your laptop. On a laptop the panels face the screen; the table menu switches it.",
    ],
    link: { to: "/", label: "Start a game" },
  },
  {
    id: "2026-10-28-review-installs-lab",
    date: "2026-10-28",
    title: "A clearer Review, installs read from your decks, and a Lab tab",
    items: [
      "Review is one to-do list: proposals still waiting for your answer come first. Answered proposals and swaps already in the plan sit underneath, closed, so nothing looks done when it isn't.",
      "A plan's installed swaps now come from the deck itself: a swap is in when its card is in the deck's current list and the card it replaces is gone. The deck page says which list is in the deck and puts a configuration's list (stock, after prints) in with one tap; History restores any earlier list.",
      "The Lab has its own tab. Old links under Decks still open it.",
      "Research is now called Agent notes: what Claude and other agents save for each other. Nothing there needs you; anything you should decide shows up in Review.",
    ],
    link: { to: "/decks/plans", label: "Open Plans" },
  },
  {
    id: "2026-10-28-shared-deck-pages",
    date: "2026-10-28",
    title: "Shared decks show what your deck page shows",
    items: [
      "A shared deck now has the deck page's legality check, your declared bracket beside Yama's suggestion and why, the Game Changers and combos behind it, deck stats, market value, and stacks of card images.",
      "Under Sharing you can also show simulated win rates: a shared deck then shows its own lab win rate and those of its public configurations.",
      "Configurations sit in a row under each deck, and switching between them keeps the page on screen instead of going blank.",
      "Your deck page splits its value: the real cards you own, what the proxies would cost as real cards, and what's left to get.",
    ],
    link: { to: "/decks", label: "Open your decks" },
  },
  {
    id: "2026-10-28-historical-datasets", date: "2026-10-28",
    title: "Explore historical commander and precon evidence",
    items: ["Datasets in the Lab lets you search imported performance observations, commander catalogs, weekly activity and source documents. Explore an entity's history and adjust the 180-day recency half-life for compatible complete-month summaries.", "Each observation keeps its source period and provenance. Original datasets remain downloadable; admins can upload prepared JSON or gzip datasets into their own accounts."],
    link: { to: "/lab/datasets", label: "Browse datasets" },
  },
  {
    id: "2026-10-28-site-polish",
    date: "2026-10-28",
    title: "More room, less clutter",
    items: [
      "Dropdowns and expandable sections have more space around their arrows. Optional explanations now sit under named details on precons, deck stats, the Lab and planner pages.",
    ],
    link: { to: "/precons", label: "Browse precons" },
  },
  {
    id: "2026-10-28-scanner-art",
    date: "2026-10-28",
    title: "A faster scanner that gets the printing right",
    items: [
      "The scanner now recognizes cards by their art. Hold a card anywhere in view, at any angle; no lining up. The first scan downloads the card recognizer once (about 40 MB).",
      "Keep adding (a switch under the camera) adds each card as soon as the scanner is sure of its printing and goes straight on to the next. Tap Added, review to see this session's cards and fix the copies, finish or printing, or take one back out; copies you owned before aren't touched.",
      "It never guesses the printing. When several printings share the art, it reads the collector number, and if that's unclear you pick from pictures of each printing; adding a printing it didn't read asks you to check the card's corner first. Choose how many copies before adding, or type a name instead.",
    ],
    link: { to: "/collection", label: "Scan cards" },
  },
  {
    id: "2026-10-28-sharing-and-configurations",
    date: "2026-10-28",
    title: "Share your decks, and keep a deck's builds together",
    items: [
      "Share a deck from its page: send a link, or list it on your profile. Friends can open it without an account, download it for Moxfield, MTG Arena or as names only, or save a copy in their own Yama.",
      "Pick a handle under Your profile, Account settings for your profile at /u/handle. New decks can start shared, one button shares them all, and you can show your collection too. Everything stays private until you share it.",
      "Configurations: other builds of one deck (stock, after prints, high power) now sit under its main deck, with a switcher on the deck page and New configuration to start another.",
    ],
    link: { to: "/sharing", label: "Set up sharing" },
  },
  {
    id: "2026-10-28-complete-precon-commanders", date: "2026-10-28",
    title: "Assess every commander in the box",
    items: ["Precons now inventory all stock-compatible in-box commanders and checked pairs. Package summaries name the highest supported upgrade grade and show the remaining assessment gaps.", "Fantastic Four includes all four featured commanders, plus Crystal and Power Pack. Prepared legal lists can enter one shared tournament through MCP without creating saved decks."],
    link: { to: "/precons/the-fantastic-four", label: "See the complete package" },
  },
  {
    id: "2026-10-28-printed-wishlist",
    date: "2026-10-28",
    title: "Keep printed cards on a real-card wishlist",
    items: [
      "Research can keep a permanent wishlist of genuine cards even when their printed copies are already here. It stays separate from local purchase quotes, quantities to buy and order totals.",
      "Card names on the wishlist have the same hover and tap previews as the deck guides.",
    ],
    link: { to: "/decks/research", label: "Open agent notes" },
  },
  {
    id: "2026-10-27-commander-options",
    date: "2026-10-27",
    title: "Compare precon commander options separately",
    items: [
      "Upgradeability now has separate commander configurations. Eleven comparison options retain the precon’s theme, with checked 100-card lists, named commanders and no borrowed simulation results.",
      "Kilo and Mister Fantastic have their own supported assessments. Other options stay ungraded where evidence is missing. On-theme swaps can use an outside commander; a replacement strategy belongs to a separate build.",
    ],
    link: {
      to: "/precons/counter-intelligence",
      label: "See separate commander assessments",
    },
  },
  {
    id: "2026-10-27-card-previews-and-build-profiles",
    date: "2026-10-27",
    title: "Inspect cards and complete bracket builds",
    items: [
      "Hover or focus card names to inspect the card. Tap names to pin a preview, including in research, decks, collection, plans, suggested changes and public stock lists.",
      "Research separates the complete 100-card deck, exact swaps and acquisition requirements. Gameplay profiles explain setup, finishers, interaction, recovery and weaknesses; Game Changer choices have reasons. Planned sealed purchases stay separate from owned cards, singles and prints.",
    ],
    link: { to: "/decks/research", label: "Open agent notes" },
  },
  {
    id: "2026-10-27-precon-evidence-audit",
    date: "2026-10-27",
    title: "Precon grades now show their evidence",
    items: [
      "The old upgradeability estimates have been withdrawn. Thirteen assessments now include named guides, checked card examples, commander restrictions and an explanation of every level from 1 to 5. Other lists are ungraded until their evidence supports an assessment.",
      "Deck pages also show dated commander wins and game counts from Playgroup, separately from stock-precon results. Reviews retain their authors’ original grades. The comparison and methodology text has been rewritten in plain language.",
    ],
    link: { to: "/precons/methodology#upgradeability", label: "Read the rubric and sources" },
  },
  {
    id: "2026-10-27-landing-discovery",
    date: "2026-10-27",
    title: "See what you can explore before signing in",
    items: [
      "The signed-out home page puts the public precon reference, ranking methodology and MCP setup guide in view, with a short overview of the private tools available after Google sign-in.",
      "Phone layouts show the public browsing options before the sign-in form. OAuth connections and private links keep a focused sign-in page.",
    ],
  },
  {
    id: "2026-10-27-deck-research",
    date: "2026-10-27",
    title: "Review whole deck builds in Yama",
    items: [
      "Decks, Research keeps current lists, bracket alternatives, rough power explanations, combos, local buying evidence and print requirements together.",
      "Choose a preferred build, answer individual swaps and save notes. Your answers survive research updates; changed evidence is flagged. These preferences do not install cards or approve orders.",
    ],
    link: { to: "/decks/research", label: "Open agent notes" },
  },
  {
    id: "2026-10-27-mcp-guide",
    date: "2026-10-27",
    title: "A public guide to Yama's MCP",
    items: [
      "Read the complete feature catalog, setup instructions for Claude and Codex, and example requests for building and upgrading Commander decks. The guide is public and linked from About, the site footer and connection settings.",
      "The guide explains research sources, ownership and budget checks, simulation tools, and how to review proposed changes before applying them.",
    ],
    link: { to: "/docs/mcp/", label: "Read the MCP guide" },
  },
  {
    id: "2026-10-27-precon-upgradeability",
    date: "2026-10-27",
    title: "Compare precon upgrade potential",
    items: [
      "The first upgradeability estimates have been superseded by the source-backed assessment audit above. Sort supported grades in the public reference or your Lab.",
      "Current assessments name the commander and retained theme, including separately assessed commander swaps. They are editorial judgments, separate from win rates and price; unmatched changed lists need reassessment. Commander rankings are still future work.",
    ],
    link: { to: "/precons?s=upgradeability", label: "Compare upgradeability" },
  },
  {
    id: "2026-10-27-proposal-review",
    date: "2026-10-27",
    title: "Read suggested deck changes before applying them",
    items: [
      "Deck proposals show the cards to add and remove separately, with quantities, card pictures you can enlarge, and numbered explanations. Deck checks sit below the proposal. Existing suggestions use the same view.",
      "The page is now called Suggested changes. Source labels distinguish Yama’s assistant from external MCP apps without assuming which assistant made the suggestion. Nothing changes until you press Apply.",
    ],
    link: { to: "/decks/changes", label: "Review suggested changes" },
  },
  {
    id: "2026-10-27-public-precons",
    date: "2026-10-27",
    title: "A public precon reference",
    items: [
      "Anyone can browse stock Commander precon lists, dated market references and separately sourced real-game results without signing in. Reviewed simulation rankings appear when a stock benchmark is published, with game counts, uncertainty and engine limitations.",
      "Personal decks, collections, plans and simulation runs stay private. Saving a deck or trying a change still needs sign-in. Yama reserves rights in its original software, written analysis and presentation, with third-party material credited separately.",
    ],
    link: { to: "/precons", label: "Browse public precons" },
  },
  {
    id: "2026-10-27-deck-prices",
    date: "2026-10-27",
    title: "Deck market values",
    items: [
      "Your decks and the precon catalog show the estimated value of their singles, including commanders, quantities and basics. Missing prices are counted separately, with the dates and source beside the estimate.",
      "Precons also show a separate sealed deck market price when the stock product can be identified. Each stock card has a singles price. Values are market references, not store quotes or what you would receive selling a deck.",
    ],
    link: { to: "/lab", label: "Compare precons" },
  },
  {
    id: "2026-10-26-tournaments",
    date: "2026-10-26",
    title: "Compare your whole collection in one tournament",
    items: [
      "Lab, Compare decks has a Tournament option. Choose your current and after-prints deck versions, add stock precon benchmarks, and run one shared experiment.",
      "Choose games per deck. Four-player pods balance appearances, vary opponents and rotate seats. Identical lists count once, and every participant contributes to the results.",
      "Results rank the field with win-share intervals and show shared-game matchups, separately for each engine. These are AI simulations, not predictions for your table.",
    ],
    link: { to: "/lab/compare?mode=tournament", label: "Set up a tournament" },
  },
  {
    id: "2026-10-26-deck-stats-brackets",
    date: "2026-10-26",
    title: "Clearer deck stats and bracket suggestions",
    items: [
      "Deck stats have larger summary numbers, a mana curve and a color-access comparison that fits phones and laptops.",
      "Mana counts no longer label a color short using total pips. The page explains what potential land access includes and what an on-time casting estimate would need. Fetch lands count only colors available from matching targets in the deck.",
      "An unflagged list now starts provisionally at Core (2), including old saved estimates that showed 1. The bracket panel explains the suggestion; your declared bracket stays yours to choose.",
    ],
    link: { to: "/decks", label: "Your decks" },
  },
  {
    id: "2026-10-25-swap-checks",
    date: "2026-10-25",
    title: "Find the cards to swap",
    items: [
      "The swap sheet has alphabetical takeout lists for each deck and across all decks. Pick a deck and print the view you need; every row says what replaces the card and where the removed copy goes.",
      "Choose which sections to print: instructions, sorting checklist, deck swap tables, pictures and add/cut reasons. The page previews your selection.",
      "Printing waits for every card picture to load, including cards farther down the sheet. If a picture can't load, the page names it so you can retry.",
      "Scan either the card coming in or the card coming out to see the swap and its recorded reasons. A photo or typed name works too. It recognizes either face and works across printings, including the stand-in actually in the deck.",
      "Each plan deck links to its takeout sheet and scanner. Scanning leaves your decks, collection and installed ticks as they are.",
    ],
    link: { to: "/decks/plans/get/swap-sheet", label: "Open the swap sheet" },
  },
  {
    id: "2026-10-23-collect-deck",
    date: "2026-10-23",
    title: "Add a deck's cards to your collection",
    items: [
      "Each deck has an Add to my collection button, and adding a deck offers it at the end. Its cards go in a deck box named after the deck, in the printing the list names (or a regular one), so the deck shows them as owned.",
      "You see what happens first: how many are in the box already, how many are added, and which you already own in the same printing in another box or binder. Move those in, leave them and add new copies, or leave them out. Nothing is ever taken from another deck's box.",
      "Adding twice adds nothing, and the deck's list never changes.",
      "Importing a newer Mythic Tools export adds only what's new instead of doubling your collection, and shows the changes before saving. Cards you've moved in Yama stay where you put them; cards the file no longer lists are only removed if you tick the box.",
    ],
    link: { to: "/decks", label: "Your decks" },
  },
  {
    id: "2026-10-23-claude-changes",
    date: "2026-10-23",
    title: "Connected assistants can suggest changes for you to approve",
    items: [
      "Ask Claude or an external MCP app can offer to change things: a deck's list, an idea or answer in a plan, a bought or installed mark, a lab run, or cards in your collection.",
      "Nothing changes until you say so. Each change appears with Apply and Discard, under the assistant’s answer and on Decks, Suggested changes.",
      "A deck edit that would break the deck (a second copy of a card, or a 100-card deck left short) isn't offered, and one made against an older version of the deck won't apply.",
    ],
    link: { to: "/decks/changes", label: "Suggested changes" },
  },
  {
    id: "2026-10-22-connect-claude",
    date: "2026-10-22",
    title: "Connect your own Claude",
    items: [
      "Claude Code and Claude's apps can read your decks, plans, Review, collection and lab runs with Yama's tools. Connect by signing in to Yama and pressing Allow; there's no key to copy.",
      "In Claude Code, add Yama with the command in Decks, Plans, Settings, then type /mcp. In Claude on the web, add a custom connector with the address shown there.",
      "Connections can now read and research cards and stage changes for review. Ask Claude leaves Apply to you; external clients can apply after you approve an exact change. Settings lists each connected app, with Disconnect.",
    ],
    link: { to: "/decks/plans/settings", label: "Connect Claude" },
  },
  {
    id: "2026-10-22-lab-compare",
    date: "2026-10-22",
    title: "Swap cards, and compare decks without changing them",
    items: [
      "Try a change: every card in the list has a Swap button that opens a card search right there, with your plan's ideas and spare cards first. The Changes panel shows each card going out and what replaces it.",
      "With no swaps, Run plays the list as it is against the opponents you chose and gives its win rate.",
      "Compare decks: two decks against the same opponents, or two to four of your decks head to head at one table, each taking every seat in turn.",
      "Against a pick of one or two of your decks, they now sit in every pod and precons of similar power fill the other seats. Finished runs can be run again with more games.",
    ],
    link: { to: "/lab/compare", label: "Compare decks" },
  },
  {
    id: "2026-10-22-deck-import",
    date: "2026-10-22",
    title: "Bring your decks in",
    items: [
      "Add a deck has step-by-step help for Moxfield, Archidekt, MTG Arena, MTGO, ManaBox, Mythic Tools, TappedOut, Deckstats, EDHREC and MTGGoldfish.",
      "Paste a list, choose a file (.txt, .dek, .csv), or on Android share a list straight to Yama. Yama shows the deck before saving: the count, the commander, cards outside its colors, and names it couldn't match, with a likely card to tap.",
      "Set codes and foils from the export are kept, so exports name the printings you chose.",
      "Update from a list (on a deck's page) saves a new version and shows what goes in and out first.",
    ],
    link: { to: "/decks/import", label: "Add a deck" },
  },
  {
    id: "2026-10-22-watch-ais",
    date: "2026-10-22",
    title: "Watch the AIs play",
    items: [
      "Play online has a new Watch AIs play page. Seat 2 to 4 decks, yours or any precon in the lab, give each an easy, medium or hard computer player, choose who goes first, and watch.",
      "Pause, play one move at a time, or speed up to 2x, 4x or straight to the end. You can watch from any seat and turn every hand face up.",
      "Only you can see your watched games, and they don't count in anyone's stats. A game nobody is watching pauses, then stops after ten minutes.",
    ],
    link: { to: "/play/watch", label: "Watch AIs play" },
  },
  {
    id: "2026-10-20-open-signup",
    date: "2026-10-20",
    title: "Signing in, and room for new people",
    items: [
      "The host can open Yama to anyone with a Google account. Until then it stays invite-only, as before.",
      "There is still no sign-up with a username and password. Google checks who you are.",
      "With sign-up open, accounts that join without an invite get a smaller share of the server: 100-game lab runs, one at a time, a few a day, and two online games at once. An invite lifts it.",
      "Nobody can see anyone else's decks, collection, prices paid, plans, games or lab runs. A playgroup still needs its join code.",
      "Too many sign-in attempts, searches or join codes in a row now get a short wait, to stop guessing and floods.",
      "Admins can see every account under Your profile, Account settings, and disable one: it's signed out at once and can't sign in until it's enabled.",
    ],
    link: { to: "/group", label: "Open Group" },
  },
  {
    id: "2026-10-20-sim-confidence",
    date: "2026-10-20",
    title: "The lab says which decks it can't judge",
    items: [
      "Precons the simulator is known to misjudge carry a sim unreliable mark, and lesser cases a sim doubtful mark. Tap one for why.",
      "Sorted by simulated rank, the decks it can't judge go last under their own heading. A switch can hide them.",
      "A precon's page, your batch runs and a plan's three versions say plainly when the numbers say little about real games.",
      "Try a change warns before you run a deck like Tricky Terrain, and again beside the verdict.",
    ],
    link: { to: "/lab", label: "Open the lab" },
  },
  {
    id: "2026-10-19-online-board",
    date: "2026-10-19",
    title: "A new online board",
    items: [
      "Opponents sit across the top on their commander's art, in turn order, with life, cards in hand and commander damage to you.",
      "One big button says what it will do: To combat, Attack (2), Resolve or End turn. Space presses it on a laptop.",
      "Attack with any of your creatures, at whichever opponents you choose, and make any blocks: click the creatures, then the player or attacker.",
      "Pick targets on the board. Legal targets get an amber ring.",
      "Click the dots on the phase ladder to choose where the game stops for you.",
      "Graveyards and exile open from each player. Double-click a card to play it, or right-click to read it.",
      "Tapped cards turn their art, so their names stay readable.",
      "Play online and the lobby show every seat's commander art, and your games say who won.",
    ],
    link: { to: "/play", label: "Open Play" },
  },
  {
    id: "2026-10-19-calendar",
    date: "2026-10-19",
    title: "Release calendar",
    items: [
      "The Cards page lists upcoming sets, with release dates and how many cards Scryfall has so far.",
      "Tap Watch on a set to follow its Commander precons. Star Trek Commander is on the list.",
      "When a watched set's precon lists are published, the Cards page names each deck and its commander.",
      "Start a deck from any of them. Yama fills in the stock list for you to check and save.",
      "Yama checks Scryfall and MTGJSON for new sets and lists once a day.",
    ],
    link: { to: "/cards", label: "Open Cards" },
  },
  {
    id: "2026-10-19-table-stats",
    date: "2026-10-19",
    title: "Game night and group stats",
    items: [
      "Each player's commander art sits behind their life total. The table menu switches back to mana colors.",
      "Roll for first or pick who goes first. Yama remembers it and counts rounds from that player.",
      "Knocking someone out asks who did it.",
      "The finish sheet asks how the game was won and how fun it was. Both are optional.",
      "The Group page shows rivalries: head to head, archnemesis, first and last out, and streaks.",
      "Win rate by turn order sits beside playgroup.gg's figures until your group has 20 four-player games.",
      "Every rate shows its count, and anything under 5 games is marked provisional.",
      "Deck pages show results for each version, like “This version: 2-4, 6 games”.",
      "Export your games as JSON or CSV from the Group page.",
    ],
    link: { to: "/group", label: "Open Group" },
  },
  {
    id: "2026-10-19-fixes",
    date: "2026-10-19",
    title: "Fixes",
    items: [
      "Guest players' names show in stats and recent games again, instead of Unknown.",
      "Log a game no longer records the wrong winner when a seat is left blank.",
      "Pressing Save twice no longer logs the same game twice.",
      "A game you only watched isn't put on your record.",
    ],
  },
  {
    id: "2026-10-19-decks",
    date: "2026-10-19",
    title: "Deck brackets, stats and exports",
    items: [
      "Declare a bracket from 1 to 5 in Edit deck. It shows on the deck list, at the table and in the online lobby.",
      "Commander Spellbook estimates each saved version's bracket and lists its Game Changers, mass land denial, extra turns and combos.",
      "Deck pages show the mana curve, average mana value, land count, and colored pips against land sources.",
      "Export a deck for EDHbots, Moxfield or MTG Arena.",
      "History lists every saved version and shows what changed between any two.",
    ],
    link: { to: "/decks", label: "Open your decks" },
  },
  {
    id: "2026-10-19-cards",
    date: "2026-10-19",
    title: "Card details",
    items: [
      "The card sheet shows rulings, with their dates and sources.",
      "Game Changers are tagged on the card sheet and counted on deck pages. Search for them with is:gamechanger.",
      "Deck pages say how many cards online play supports, and name the ones it doesn't.",
      "In an online game on a computer, Read card opens the selected card with its rulings.",
      "Card images use Scryfall's new WebP files.",
    ],
    link: { to: "/cards", label: "Open Cards" },
  },
];

export const SEEN_KEY = "yama.whatsNew.seen";

/** Entries newer than the one this device last saw: all of them if it saw none, or saw one
 *  that's no longer listed. */
export function unseen(entries: NewsEntry[], seenId: string | null): NewsEntry[] {
  if (!seenId) return entries;
  const i = entries.findIndex((e) => e.id === seenId);
  return i < 0 ? entries : entries.slice(0, i);
}

/** The notice's line, or null when there's nothing to say. A device that has never looked (a new
 *  account, a new phone) has nothing "new" to be told about: the changelog isn't a greeting. The
 *  app takes today's list as that device's starting point (pages/WhatsNew.tsx), so the notice
 *  waits for something newer. The page stays linked from Account settings. */
export function noticeLine(entries: NewsEntry[], seenId: string | null): string | null {
  if (!seenId) return null;
  const fresh = unseen(entries, seenId);
  if (!fresh.length) return null;
  return fresh.length === 1 ? `New in Yama: ${fresh[0]!.title}.` : `Yama has ${fresh.length} updates since you last looked.`;
}
