# Checking how every page looks and works

Bryan, 27 Dec 2026: "Design a way and project memory for how to QC the look and working of every
page, lots of small mistakes over time compound. Also we probably need a consistent design over time
that will get updated as features are added."

Three things are kept in the repository so nobody has to remember them:

| What | Where | Kept true by |
|---|---|---|
| Each page: what it's for, how to tell it works, what is wrong with it, when it was last checked | [pages/](pages/), one file a page | `npm test` fails when an address or a component belongs to no page file |
| Mistakes made more than once, and the rule each one left | [mistakes.md](mistakes.md) | the test or polish check named beside each |
| The design: tokens, components, and when to use which | [design/tokens.md](../../design/tokens.md), [design/system/components.md](../../design/system/components.md), and **Admin, Design** in the app | `npm test` fails when a component has no row, a general one isn't drawn on the design page, tokens differ from the stylesheet, or more values drift off the scales |

## The commands

```sh
npm run qc -- due                          # pages never checked, changed since, or over 90 days old
npm run qc -- due --base origin/main       # only the pages this branch touches
npm run qc -- findings --run DIR           # a polish run's findings, new ones only, by page
npm run qc -- record decks --looked --note "laptop, mobile"
npm run qc -- record decks --worked
npm run qc -- drift                        # odd spacing, corners and written-out colors, by stylesheet
npm run qc -- list                         # every page file and its addresses
```

A check is stored as a date and a fingerprint of the page's own files and the stylesheets its
components load. Change any of them and the page is due again, whoever changed it and however the
branch was merged. Shared pieces have page files of their own (`frame` for the rail, tabs and footer;
`design` for the components and `styles.css`), so a change to a shared button makes those two due, not
all forty pages. Code no page names, such as `web/src/api.ts`, the formatting in `packages/core` and
most of the server, makes nothing due: if you change what a page shows from there, check that page.

## When you change a page

1. **Read its file in [pages/](pages/) first**, and `mistakes.md` once. Fix what is listed under Open
   if you're in that code anyway.
2. **Build from the design.** Look at components.md and the design page before writing markup or CSS.
   If nothing fits, see "When a feature needs something new" below.
3. **Look at it**, with the list below: `npm run polish -- shoot --base URL --as EMAIL /page`
   ([polish.md](../polish.md); without a sign-in it shoots the sign-in screen), or the app itself.
   Read the screenshots; the findings are only leads. `findings` lists first any page that didn't
   draw, where nothing else was checked.
4. **Work it**: do the page's Works list on the local copy (`npm run local`), never on production.
5. **Record it last**, after review fixes, with `npm run qc -- record`, in the same change: any edit
   after it makes the page due again. Record only what you did: `--looked`
   when you looked at laptop and phone, `--worked` when you did every step under Works. The note says
   which sizes and states, or what you couldn't reach.

`due` doesn't fail CI. Two branches that touch one page would each record a different fingerprint and
turn main red, which stops releases. The list keeps what is owed until someone does it.

### What to look at

The polish run finds text cut off, things touching, small targets and stray copy. A person or an agent
has to look for the rest:

- **At a glance:** what is this page for, and what is the one thing to press? One primary button.
- **Against its neighbours:** open two sibling pages beside it. The same job (title row, way back,
  filters, rows, empty state) looks and sits the same on all three.
- **Sizes:** laptop and phone always; tablet when the layout changes between them.
- **States:** nothing yet, one, many; waiting; failed; offline; signed out. Every one is a real page.
- **Long and odd content:** a two-line deck name, a missing price, no art, a partner pair, a deck of
  five colors, a list of 500.
- **Words:** could half of them go? No internal names, no error text meant for a developer.
- **Prices and simulations:** the source and date are there, and a missing price stays missing.

### What to work

- Every step under the page's Works list, with the result it says.
- Reload, then Back: you're where you were, with what you saved.
- The keyboard alone reaches every control, Escape closes what opened, and focus goes back.
- Press the main button twice quickly: one thing happens.
- Cut the connection: the page says so and keeps what you typed.

## Fixing what you find

1. **Fix the shared piece, not the page.** `findings` lists a fault on three or more pages once, as
   shared, for that reason.
2. **Can't fix it now?** Write one line under Open in the page's file (`frame.md` when it's on every
   page), with the date. A bigger job gets an issue, and the line links it.
3. **Meant to be that way?** One line under Leave alone, with why. `findings` stops reporting it.
4. **Seen it before?** Add it to [mistakes.md](mistakes.md) with a check that would have caught it. A
   rule nobody checks is how the same mistake comes back.

## When a feature needs something new

The design is updated in the same change as the feature, never afterwards:

- **A new address**: add it to the page file it belongs to, or write a new one. `npm test` names a
  `<Route>` that is missing; a page the server draws goes in `SERVER_ROUTES`
  (`web/scripts/polish/routes.mjs`) by hand first.
- **A new shared component:** its name in components.md; a general piece is also drawn on the design
  page in its main looks.
- **A new color, size or corner:** a token in `web/src/styles.css`, with its use in tokens.md and
  `design/system/tokens.json`. `npm test` names one that tokens.md doesn't have. Not a number in one
  stylesheet.
- **A second page needs what one page built:** move it to `web/src/components` then, not at the third.
- **A new rule, or a changed one:** design/tokens.md, dated, with Bryan's words when it's his. If code
  can check it, add the check to `web/src/conventions.test.ts` with today's exceptions listed.
- **You took some odd values out:** `npm run qc -- drift --lower` brings the allowed counts down, so
  they can't come back.

## A sweep of everything

After a large change to the frame or a shared piece, before showing Yama to new people, and otherwise
about every three months:

```sh
npm run polish -- shoot --base https://yama.ing --as EMAIL --viewports laptop,mobile --max-pages 110 --jpeg --out DIR
npm run qc -- findings --run DIR
```

It is read-only, takes two to three hours on production, and its pictures hold real people's data: keep
them out of the repository, pull requests and chat, and delete them when you're done. Go through the
contact sheets page beside page, then write up what you saw as above.

## A page file

One file in [pages/](pages/), named for the page:

```md
---
title: Decks: your list
routes:
  - /decks
files:
  - web/src/decks/DeckList.tsx
  - web/src/decks/decks.css
looked: 2026-12-27 3fa9c1b2e4d5 laptop, mobile
worked: never
---

One or two sentences: what someone comes here to do.

## Works

- A step, and what should happen.

## Look for

- What has gone wrong here before, or is easy to get wrong.

## Open

- A known fault, not fixed yet (27 Dec 2026).

## Leave alone

- `small-target` `a.deck-tile`: why it's meant to be this way.
```

- `routes` are written as in `web/src/App.tsx`; each belongs to one file.
- `files` are the page's own code. A folder ends in `/` and leaves out files another page names.
- `looked` and `worked` start as `never`, and only `npm run qc -- record` writes them.
- Leave alone starts with the finding's kind, then part of its selector or message.
- No names, deck names, addresses or numbers from anyone's account: this repository is public.
