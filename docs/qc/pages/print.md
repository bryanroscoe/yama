---
title: Print proxies: projects and the log
routes:
  - /print
  - /print/new
  - /print/log
  - /print/s/:token
files:
  - web/src/print/PrintProjects.tsx
  - web/src/print/PrintLog.tsx
  - web/src/print/SharedPrint.tsx
  - web/src/print/ShareDialog.tsx
  - web/src/print/BatchDialog.tsx
  - web/src/print/ReprintDialog.tsx
  - web/src/print/print.css
looked: 2027-01-01 3228b85873ae Real server, made-up data, 1440 and 390 px. The list, Combine reprints and its answers, refusals included; its Works step for it done, the others not.
worked: never
---

The projects, what was printed and how it came out, and a project someone shared.

## Works

- Make a project from a pasted list and from a deck.
- Rename one, mark it done and delete it.
- With cards marked in two projects, Combine reprints: it picks up to a full sheet, makes the reprint project and clears those marks. Do it again with that one not full: it's the one offered. Once it's printed, a new one is.
- A shared link opens signed out, read only.
- Download a cut file, then change the cutter's offset: the log says to make the file again, and Dismiss takes that away.

## Open

- Project names are cut at about fifteen letters, so projects that start alike can't be told apart (phone, 27 Dec 2026).

## Leave alone

- `middle-dot` `pp-row-text`: project and profile names people and assistants typed.
