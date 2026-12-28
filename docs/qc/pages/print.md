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
  - web/src/print/print.css
looked: never
worked: never
---

The projects, what was printed and how it came out, and a project someone shared.

## Works

- Make a project from a pasted list and from a deck.
- Rename one, mark it done and delete it.
- A shared link opens signed out, read only.

## Open

- Project names are cut at about fifteen letters, so projects that start alike can't be told apart (phone, 27 Dec 2026).

## Leave alone

- `middle-dot` `pp-row-text`: project and profile names people and assistants typed.
