# Lining up backs and cuts

How to measure a printed or cut sheet from photos, and what to change. Served to assistants as the
resource `yama://guide/print-alignment`, and by `get_print_profiles` with `guide` true. What it says
was learned on one rear-fed inkjet and one Silhouette cutter between 28 December 2026 and 1 January
2027; the sizes of things will differ on other machines, the directions won't.

## Three different faults

| What they see | Whose it is | Fix |
|---|---|---|
| The fronts are cut off centre, the same way on every card and every paper | The cutter and its mat | Cut offset, or the cutter's own Print & Cut calibration in Silhouette Studio (`record_studio_calibration`). One of them, never both |
| The fronts are right and the backs are off | The printer and that paper | Back alignment: Turn the backs, Backs right, Backs down |
| Lines, bands or blur in the picture | The print head | The printer's own head alignment. Nothing here |

Cut offset belongs to the cutter and mat, so changing it changes every paper. Back alignment belongs
to one printer, one paper and one way of turning the sheet, so changing it changes only that.

## Before you read anything

1. Find out what the sheet was **printed with** and **cut with**. Read it off the small print in the
   sheet's own margin, or the PDF it came from. The settings saved now may be newer, and reading
   against them counts a correction twice.
2. Read the profile's log and notes (`get_print_profiles` with the profile's name). They say how
   earlier sheets landed and why some were left out.
3. Ask for the photos that answer the question, and no more:
   - the cut cards **face up**, in place on the mat, with the leftover frame flat in the picture;
   - the same cards **turned over**, in the same order, with the writing upright;
   - from straight above, all cards in the frame, no glare.

**Go by the cut.** A photo against a light reads the backs too, but through thick card stock, at an
angle, it came out about 0.25 mm from what the cut cards showed. The cut card is what they will hold.
When the two disagree, use the cut.

## Reading a cut card

Match each card's photo to the PDF first (the printed picture or scales, never the card's outline),
then read where the cut edge falls against the print. Judge the edge by eye on an enlarged strip:
automatic edge finders were wrong by up to 0.8 mm on a pale mat and on shiny cards. Read all four
edges and average opposite ones, which cancels a card that is slightly stretched in the photo.

Each card then gives two numbers, where the **cut** sits from the **print**:

- **right**: plus when the cut is to the right of where it should be;
- **down**: plus when the cut is below where it should be, so the picture is *high* on the card.

Good to about 0.1 mm from a phone photo.

## Which way to move the backs

A back's reading goes straight onto the setting: a cut 0.8 mm below the print needs Backs down 0.8
higher. Give `record_print_calibration` the cards as `cut_backs`, with the fronts' average as
`cut_fronts`, and it works out the turn, the move and the spread. (It takes off the cutter's average
miss, not a turned cut: if the fronts' readings climb steadily across the sheet, fix the cut first.)

**The trap: upside-down backs.** A sheet of cards often prints its card backs upside down on the back
page, so that each card comes out the right way up. The calibration sheet's backs are never upside
down. Look at the PDF's back page:

- **Backs upright on the page:** a back that sits low on the card needs Backs down *lowered*.
- **Backs upside down on the page:** the card's top is the page's bottom, so a back that sits low on
  the card needs Backs down *raised*. Pass `upside_down` true. Left and right swap too. A card's own
  tilt reads the same both ways.

**Number the cards as the back page does:** across, then down, from that page's own top left, whichever
way up they are held. With the pictures upright and the page upside down, the last number is at the top
left. Numbered from the wrong corner, the turn comes out backwards and nothing looks wrong.

If you turned the photo to read as the page does, whichever way up the pictures are, there is no trap:
leave `upside_down` out.

Check the sign against a sheet already in the log before saving.

Cards already out of order still give the move, and the turn if you can tell which were neighbours:
cards beside each other on the sheet step steadily up or down when the page is turned.

## When sheets disagree

Sheets within about 0.3 mm agree. Within about 1 mm, average them: the feeder wanders a little every
time. **Further apart than 1.5 mm, don't average.** The paper sat in two different places, and the
average fits neither. Yama refuses `use_average` there.

The likeliest cause is the **side guides**, when the sheet goes in same end first. Paper that starts
0.5 mm to one side prints 0.5 mm off on the front and, turned over, 0.5 mm the other way on the back:
1 mm between them. So same end first, a *sideways* difference doubles and a difference in how far the
sheet *feeds* cancels. Other end first, it is the other way round. On a landscape layout fed short
edge first, sideways on the paper is up and down on the cards.

The **paper gauges** prove it. They are the small numbered scales at the paper's edge, left on the
frame after cutting. Each reads from the paper's edge to its blue line, 4 mm when the print is
centred. Take half the difference between opposite edges: that is how far the front print sat off the
middle of the paper. If two sheets' fronts differ by *d* there, expect their backs to differ by about
2 × *d* in the direction that doubles.

So when a paper that was right is suddenly off by 1 mm or more:

1. Check the gauges and the guides before changing a number.
2. Have the guides pushed snug against the paper, the same for fronts and backs and from day to day.
   A bit of tape marks the place.
3. Leave the sheets from the other position out of the log's average (`save_print_profile`, `sheet`,
   `leave_out`), with the reason in the profile's notes. Don't delete them.

Use the middle of the sheets that feed the way it feeds now, and say how far off a single sheet may
still be. No setting removes the feeder's own wander.

## Changing it

- **A new paper** starts from the closest paper they have, then one calibration sheet. Say that the
  numbers were copied and not measured.
- **One calibration sheet** is enough to fix a paper that is clearly off. A second shows whether the
  printer repeats itself.
- Load the calibration sheet **as the cards are loaded**: same tray, same end first, same number of
  sheets in the stack.
- Save with `record_print_calibration` (`set_back`, or `use_average`) or `save_print_numbers`, and put
  the reason, the date and the sheets it rests on in the profile's notes.
- **Anything already downloaded keeps the old numbers.** Say so: they need the PDF again, and the cut
  file too if Cut offset changed. A project that keeps its own copy needs `update_print_project` with
  `use_current_numbers`.
- A saved Mac preset doesn't set the paper size. Have them choose it in the print dialog, at 100%.
- Some rear slots can't print the last 20 mm of the sheet, which loses Silhouette marks. Use the
  feeder that prints the whole page.
