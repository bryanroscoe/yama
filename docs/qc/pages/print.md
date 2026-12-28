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
- Duplicate, rename and delete one.
- A shared link opens signed out, read only.

## Leave alone

- `middle-dot` `pp-row-text`: project and profile names people and assistants typed.
