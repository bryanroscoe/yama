# Mistakes that came back, and the rule each one left

Read this before building or changing a page. Add a row when the same kind of mistake turns up a
second time, or when Bryan points one out, and give it a check: a test, a polish finding, or a line in
the list under "What to look at" in [README.md](README.md).

| Seen | What went wrong | The rule | What catches it |
|---|---|---|---|
| 8 Nov 2026 | Large pill buttons in rows; "once you get a few of them, they start being terrible" | One primary, up to three secondaries, the rest in More. 36 px controls on a laptop. | Raw `<button>`: `conventions.test.ts`. How many: look |
| 8 Nov 2026 | Things with no space between them | Lay out with `gap`, never margins that can collapse. Rows of actions 16 px clear, sections 32 px. | polish `touching`; `qc drift` |
| 8 Nov 2026 | Content folded away in disclosures, some inside others | A fold is only for a method or a long list. Sections are tabs. | Look |
| 8 Nov 2026 | Hint lines and explanations everywhere | Labels do the work; one "?" a section for the rest. | Look: could half the words go? |
| 9 Nov 2026 | The install card sat against Start game, and no run had ever drawn it | UI that depends on the browser or device needs a polish state. | `polish --states all` |
| 9 Nov 2026 | A run shot blank screens and reported nothing wrong | A page that drew nothing is a finding. | polish, "Pages that didn't draw" |
| 11 Nov 2026 | Two features used one class name, and one hid the other's lists | A class belongs to one stylesheet. | `cssClasses.test.ts` |
| 11 Nov 2026 | The help popover ran past a phone's edge | Place every floating thing with the shared code. | polish `off-viewport` |
| 21 Nov 2026 | The "You" link on public pages read as the profile being shown | On someone else's page, say whose. | Look, signed out |
| 18 Dec 2026 | Rows in a scrolling grid squashed instead of scrolling | A scrolling grid says how tall its rows are. | `conventions.test.ts` |
| 27 Dec 2026 | Print options with nothing to say which one most people want | Mark the recommended choice, and lead its help with it. | Look |
| 27 Dec 2026 | 36 of 57 shared components were written down nowhere, so pages rebuilt them | A component has a row in the inventory, and a general one is on the design page. | `qc.test.mjs` |
| 27 Dec 2026 | Ways back, view switches and title rows differ from page to page, though each page looks fine alone | Look at a page beside its neighbours. | Look, on the contact sheets; `conventions.test.ts` for what it can see |
