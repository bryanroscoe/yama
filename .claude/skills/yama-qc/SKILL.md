---
name: yama-qc
description: Check how Yama's pages look and work, and keep each page's notes and the design current. Use when changing any page, component or stylesheet, when asked to QC, polish or review the look of a page or the whole site, or when adding a page, component, color or size.
---

# Check a page, and keep its notes

The method is in [docs/qc/README.md](../../../docs/qc/README.md). Read it once, then:

1. `npm run qc -- due --base origin/main` lists the pages your branch touches, with the commands to
   check them. For the whole site, `npm run qc -- due`.
2. Read each page's file in `docs/qc/pages/` and [docs/qc/mistakes.md](../../../docs/qc/mistakes.md)
   before you change it.
3. Build from `design/system/components.md` and **Admin, Design** (`/admin/design`). A new address,
   component, token or rule is written down in the same change; `npm test` names what's missing.
4. Look: `npm run polish` on those pages at laptop and phone (docs/polish.md), read every screenshot,
   then `npm run qc -- findings --run DIR`. Compare each page with two neighbours.
5. Work: do the page's Works list on the local copy (`npm run local`; the yama-local skill). Never
   write to production.
6. Fix the shared piece when the fault is on several pages. What you can't fix goes under Open; what
   is meant goes under Leave alone; what has happened before goes in mistakes.md with a check.
7. `npm run qc -- record PAGE --looked --worked --note "laptop, mobile"`, only for what you really did.
   Commit it with the change.

Screenshots of real accounts never go in the repository, a pull request or chat, and page files name
no one's decks, cards, prices or addresses.
