# Component inventory

Every file in `web/src/components`, so a page is built from what exists. How to use the main ones is
in [shared-code.md](shared-code.md); how they look is **Admin, Design** in the app (`/admin/design`),
drawn by the components themselves. "Has" names what else a file exports.

Adding a component means adding its row here in the same change (`npm test` fails without it):

- **General pieces** belong to no feature, and are also drawn on the design page.
- **Pieces for one job** are shared by a few pages and know about decks, games or cards.

## General pieces

| Component | File | Use it for |
|---|---|---|
| `Button`, `ButtonLink` | `Button.tsx` | Every button, and every link that looks like one. |
| `ActionBar` | `ActionBar.tsx` | A row of buttons. |
| `MoreMenu`, `MenuSeparator` | `MoreMenu.tsx` | Actions past the first three, up to about seven. |
| `PageHeader` | `PageHeader.tsx` | A page's title row. |
| `BackLink` | `BackLink.tsx` | The way back from a page another one leads to. |
| `SectionTabs` | `SectionTabs.tsx` | Three to five sections of one long page; `PageTabs` in the same file when each has its own address. |
| `SubNav` | `DeckTabs.tsx` | An area's own pages, where the frame doesn't list them. `AreaHead` in the same file heads a page in Decks, Workshop and You. |
| `Segmented` | `ui.tsx` | Two to five views or values of the same thing. |
| `SearchPicker` | `SearchPicker.tsx` | Six or more choices, or any that are searched. |
| `Field`, `CheckRow` | `Field.tsx` | A labelled input; a check box or radio with its words. |
| `Pager`, `ShowMore` | `Pager.tsx` | Previous and Next; the rest of a long list. |
| `Dialog` | `Dialog.tsx` | The one modal. `DialogHead` and `useModalLayer` are in the same file. Has `DialogRotation`. |
| `ask`, `tell` | `confirm.tsx` | "Are you sure?", and something that has to be seen. Has `ConfirmHost`, `ConfirmDialog`. |
| `HelpPopover` | `HelpPopover.tsx` | A section's one "?". |
| `Details` | `ui.tsx` | A method or a long list nobody needs by default. |
| `HowTo` | `HowTo.tsx` | How a page works, open while the page is empty. Has `ConnectButton`. |
| `Loading`, `ErrorText`, `EmptyState` | `ui.tsx` | Waiting, failing, nothing here yet. |
| `StatusPill`, `Tag` | `StatusPill.tsx` | A state with its word; a kind. |
| `AlphaTag` | `AlphaTag.tsx` | Wherever online play is reached. |
| `CopyButton` | `CopyButton.tsx` | Copying text. |
| `ArtPanel` | `ArtPanel.tsx` | Words over commander art, with its wash and credit. Has `ArtCredits`. |
| `Crop` | `Crop.tsx` | An art tile. `WinBar` in the same file is a win rate with its interval. |
| `CardThumb` | `CardThumb.tsx` | A small card picture beside a name. |
| `CardImage`, `ZoomableCard`, `Pips` | `ui.tsx` | A whole card; one that opens full size; color identity dots. `ScanOverlay` in the same file marks a scanned card. |
| `ManaCost` | `ManaSymbols.tsx` | Mana costs and symbols in rules text. Has `ManaSymbol`, `SymbolText`, `OracleText`. |
| `RatingMark` | `RatingMark.tsx` | A card's rating, beside it. Has `RatingBars`, `RatingCredit`. |
| `ReserveMark` | `ReserveList.tsx` | A Reserve List card. |
| `BracketChips` | `Bracket.tsx` | A deck's declared and suggested bracket. Has `BracketPanel`, `BracketGuide`. |

## Pieces for one job

| Component | File | Where |
|---|---|---|
| Release banner for an open tab | `AppUpdate.tsx` | the frame. Has `AppUpdateSetting`. |
| Install offer, and its row in Settings | `InstallBanner.tsx`, `InstallSetting.tsx` | Home, You |
| You, in the rail and the top bar | `RailMe.tsx` | the frame. Has `TopBarMe`. |
| The slim rail's names on hover | `RailTip.tsx` | the frame |
| A tab's list of pages | `TabSections.tsx` | the frame: `RailPages` under the open tab in the laptop's full rail, the strip on a phone and beside the slim rail |
| The site notice in the footer | `SiteNotice.tsx` | the frame, sign in |
| "Viewing as" banner | `ViewBanner.tsx` | the frame |
| The logo | `Wordmark.tsx` | the frame, sign in. Has `YamaMark`. |
| Line icons | `icons.tsx` | the frame, and buttons with only an icon |
| A page's stand-in while its code loads | `StandIn.tsx` | every page loaded on opening |
| Sign in where the page would be | `RequireAccount.tsx` | pages that keep someone's own data |
| A page or a refresh that failed | `QueryError.tsx` | pages that load one thing. Has `NotHere`, `LoadFailed`, `RefreshFailed`. |
| Who to ask for a larger allowance | `PowerOnly.tsx` | the Lab, You |
| A card's name that shows its picture | `CardRef.tsx` | anywhere a card is named in text. Has `CardHover`, `CardText`. |
| Several art crops in one tile | `ArtMosaic.tsx` | games with no single winner to show |
| Choosing a deck, or anything typed for | `DeckPicker.tsx`, `GamePicker.tsx` | table setup, online play. Has `DeckChoice`, `SavedDeckPicker`, `PreconPicker`. Has `Combobox`, `PickerField`, `PickerSheet`. |
| Declaring a bracket | `DeclareBracket.tsx` | a deck |
| A deck's list as text to take away | `DeckExport.tsx` | a deck |
| A deck's Archidekt link | `ArchidektLink.tsx` | a deck |
| A deck's versions | `DeckHistory.tsx` | a deck. Has `HistoryTabNote`, `DeckHistoryBody`. |
| A deck's games and record | `DeckGames.tsx`, `DeckResults.tsx` | a deck |
| A deck's curve and colors | `DeckStats.tsx` | a deck. Has `DeckStatsPanel`. |
| A deck's two prices | `DeckPrices.tsx` | wherever a deck is priced. Has `SinglesPrice`, `SinglesAmount`, `BothTotals`, `OwnershipValue`, `BuylistReferences`. |
| Which cards online play supports | `OnlineSupport.tsx` | a deck, online play. Has `NameList`. |
| How a game was won, and who went first | `GameCapture.tsx` | finishing or logging a game. Has `WinConditionPicker`, `FirstPlayerPicker`, `FunPicker`, `KnockoutPicker`, `NotePicker`. |
| A playgroup's deeper numbers | `GroupStats.tsx` | Playgroup |
| A printing's prices over time | `PriceHistory.tsx` | a card |
| A card's rulings | `Rulings.tsx` | a card; the online board has its own. Has `CardRulings`. |
| The release calendar | `Upcoming.tsx` | Cards. Has `ReleaseCalendar`. |
