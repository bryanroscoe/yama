# Replacing Game Changers

Use this when a deck has to drop Game Changers to reach a bracket: none at Bracket 2, at most three at Bracket 3 (none of them Permanent Fast Mana), and at most six at Bracket 4 (at most three Permanent Fast Mana). The candidates come from Draftsim's [Alternatives to All 59 Commander Game Changers in MTG](https://draftsim.com/mtg-game-changer-alternatives/) (A.L. Walser), written for Wizards' December 14, 2026 list. Yama checked them on 2026-12-25. Treat them as a list to start from. They aren't a verdict.

## Before you suggest one

- **Check it with `get_cards`.** The Game Changer list changes: December 14 added ten cards and removed four, including Consecrated Sphinx. On 2026-12-25 none of these candidates was a Game Changer, and all were Commander-legal except The Darkhold, which is released on 2027-04-09.
- **Two-card combos still count.** Brackets 2 and 3 allow no two-card combo, Game Changer or not. Some candidates have real two-card combos: Sanctum Weaver (with Freed from the Real or Pemmin's Aura), Circle of Dreams Druid (with Staff of Domination or Umbral Mantle), Laboratory Maniac and Sheoldred, the Apocalypse. Others, like Mystic Forge and Faerie Mastermind, are in popular combos that take three or more cards. A card's rating says when it's in popular combos of any size. Check the finished list with `search_combos` (with the person's consent to share it) before you call it Bracket 2 or 3.
- **Keep the deck's structure, not its tutors.** A Game Changer that holds up the deck (a sweeper, a counterspell, protection, ramp or card draw) should usually be replaced by a weaker card of the same role. A slot freed by a tutor, fast mana or a combo piece is open: fill it with the best card for the deck's plan, which is often not another tutor. Ask what the person prefers if you don't know.
- **Say the side effects.** Everybody Lives! protects every player and stops anyone winning that turn. An Offer You Can't Refuse gives the countered spell's controller two Treasures, and Swan Song and Strix Serenade give that player a 2/2. Winds of Abandon gives opponents basic lands. Mana Sculpt makes mana only if you control a Wizard. Drumbellower untaps creatures, not lands. Smokestack eats lands too. Academy Rector, City of Traitors and Pendrell Mists are on the Reserve List, so they stay expensive (a tournament-legal City of Traitors was $556.89 on 2026-12-25).
- **Price and own first.** Use `search_cards` with `-is:gamechanger` to see more options and which ones they already own, for example `id<=ub t:instant o:counter -is:gamechanger f:commander`.

## Candidates by Game Changer

- **Force of Will, Fierce Guardianship:** Swan Song, An Offer You Can't Refuse, Strix Serenade, Misdirection, Commandeer, Foil. Not in the article but worth weighing: Pact of Negation, Flusterstorm, Counterspell.
- **Mana Drain:** Mana Sculpt (best with a Wizard), Plasm Capture, Scattering Stroke, Spell Swindle. Not in the article: plain Counterspell.
- **Cyclonic Rift:** one-sided sweepers: Winds of Abandon (closest), Ruinous Ultimatum, Perplexing Test, Wave Goodbye, Ugin's Binding (one bounce, a sweep only after a big colorless spell), Damning Verdict, Kindred Dominance, Kindred Judgment, Hour of Reckoning, The Battle of Bywater, Winds of Rath.
- **Farewell:** Austere Command, Hour of Revelation, Planar Cleansing, Sunfall, Beyond the Quiet, Final Act, Exterminatus, Overwrite the Multiverse, Ultimate Nullification. Each covers only half of what Farewell does.
- **Teferi's Protection:** Everybody Lives! (closest, but it protects everyone), Clever Concealment, Galadriel's Dismissal, Eerie Interlude, Ghostway, Ripples of Potential, Waterbender's Restoration.
- **Humility:** Curious Colossus, Overwhelming Splendor. Both are far more expensive.
- **Rhystic Study:** Mystic Remora, Esper Sentinel, Trouble in Pairs (closest three), Consecrated Sphinx, Faerie Mastermind, Archivist of Oghma, Black Widow, Agile Avenger, Wan Shi Tong, Librarian, Pollywog Prodigy, Mangara, the Diplomat, Kraum, Ludevic's Opus, Ghostly Pilferer, Aurelia, the Law Above. Remora and Sentinel are "do you pay?" tax cards that some tables dislike.
- **Smothering Tithe:** Monologue Tax, Tataru Taru, Lotho, Corrupt Shirriff, Gleaming Splendor, Evin, Waterdeep Opportunist.
- **The One Ring:** Insight Engine (the legal like-for-like, without the protection), The Magic Mirror, The Darkhold (from 2027-04-09).
- **Bolas's Citadel:** Gwenom, Remorseless (closest), Mystic Forge, Glarb, Calamity's Augur, Elsha of the Infinite, Future Sight, Case of the Locked Hothouse, Elven Chorus, Assemble the Players.
- **Necropotence:** Necrodominance.
- **Seedborn Muse:** Drumbellower, Murkfiend Liege (with many creatures that tap for mana), Wilderness Reclamation, Awakening, Bear Umbra, Reset, Sword of Feast and Famine.
- **Sylvan Primordial:** Druid of Purification, Enigma Thief, Riptide Gearhulk.
- **Displacer Kitten:** Flickering Hound (creature spells only), Kykar, Zephyr Awakener, Wiccan, Rising Magician.
- **Braids, Cabal Minion:** Smokestack, Doom Foretold (closest), Archfiend of Depravity, Braids, Arisen Nightmare, Sheoldred, Whispering One, Anowon, the Ruin Sage.
- **Narset, Notion Thief, Orcish Bowmasters:** nothing does the same job. Draw punishers come closest: Razorkin Needlehead, Scrawling Crawler, Sheoldred, the Apocalypse. Spirit of the Labyrinth limits draws instead.
- **Opposition Agent:** Aven Mindcensor (closest), Ashiok, Dream Render, Leonin Arbiter, Shadow of Doubt.
- **The Tabernacle at Pendrell Vale:** Pendrell Mists.
- **Thassa's Oracle:** Laboratory Maniac, Jace, Wielder of Mysteries, Doctor Doom, Unrivaled, Fblthp, Impossibly Lost. Each needs one more step to win.
- **Demonic Consultation, Tainted Pact** (as library-emptiers): Hermit Druid, which empties the library only in a deck with no basic lands. The article also names Old Stickfingers, but it puts the cards it skips back on the bottom, so it doesn't empty a library.
- **Permanent Fast Mana** (Mana Vault, Ancient Tomb, Chrome Mox, the Moxen, Grim Monolith): the article offers only rituals (Dark Ritual, Cabal Ritual, Culling the Weak, Rite of Flame, Desperate Ritual, Seething Song, Sacrifice) and City of Traitors. Outside one-big-turn decks, an ordinary mana rock or land usually serves better.
- **Gaea's Cradle:** Growing Rites of Itlimoc, Three Tree City, Nykthos, Shrine to Nyx, Circle of Dreams Druid, Evendo, Waking Haven, Brigid, Clachan's Heart.
- **Serra's Sanctum:** Sanctum Weaver.
- **Tutors.** These cost more mana or find less. Prefer an open slot unless the deck truly needs one piece.
  - **Demonic, Vampiric, Imperial Seal, Gamble:** Grim Tutor, Beseech the Mirror, Beseech the Queen, Dark Petition, Demonic Counsel, Infernal Tutor, Lim-Dûl's Vault, and the transmute cards (Dizzy Spell, Drift of Phantasms, Muddle the Mixture, Shred Memory).
  - **Mystical:** Personal Tutor, Merchant Scroll, Solve the Equation, Spellseeker, Waterlogged Teachings.
  - **Enlightened:** Idyllic Tutor, Fabricate, Whir of Invention, Tezzeret the Seeker, Moon-Blessed Cleric, Academy Rector, Sterling Grove, Pia, Aether Ascetic, Trinket Mage, Transit Mage, Brightglass Gearhulk, Reckless Handling, Urza's Saga, Enigmatic Incarnation.
  - **Worldly:** Eladamri's Call (closest), Chord of Calling, Finale of Devastation, Green Sun's Zenith, Imperial Recruiter, Recruiter of the Guard, Ranger-Captain of Eos, Formidable Speaker, Eldritch Evolution, Neoform, Archdruid's Charm, Fierce Empath, Defense of the Heart.
  - **Natural Order:** Defense of the Heart, Magus of the Order, Eldritch Evolution, Chord of Calling, Green Sun's Zenith, Neoform, Fiend Artisan, The Hunger Tide Rises.
  - **Survival of the Fittest:** Fauna Shaman, Evolutionary Leap.
  - **Crop Rotation:** Expedition Map, Sylvan Scrying, Elvish Reclaimer, Knight of the Reliquary, Sowing Mycospawn, Nylea's Intervention, Tolaria West, Urza's Cave, Wight of the Reliquary.
  - **Entomb, Gifts Ungiven:** Buried Alive, Lively Dirge, Dina's Guidance, Unmarked Grave, Vile Entomber, Gravebreaker Lamia, Jarad's Orders, Cynical Loner, Carnivorous Cultivator.
- **No real alternative, per the article:** Ad Nauseam, Aura Shards, Drannith Magistrate, Field of the Dead, Gemstone Caverns, Grand Arbiter Augustin IV, Griselbrand, Glacial Chasm, Intuition, Jeska's Will, Lion's Eye Diamond, Mishra's Workshop, Tergrid, God of Fright, Underworld Breach.
