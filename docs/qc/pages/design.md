---
title: Design page and the shared components
routes:
  - /admin/design
files:
  - web/src/admin/DesignPage.tsx
  - web/src/components/
  - web/src/styles.css
  - web/src/controls.css
  - web/src/components/Bracket.tsx
  - web/src/components/DeckTabs.tsx
  - web/src/components/SearchPicker.tsx
looked: 2026-12-30 cca5ca400e5e local copy, laptop and phone, first screens
worked: 2026-12-27 f2d093ab2fc3 laptop
---

The colors, type, spacing, corners and every general component, drawn by the app's own code (Admin, Design). It's where a change to a shared piece is checked, and what a new page is built from. [design/system/components.md](../../../design/system/components.md) says when to use each.

## Works

- Every general component in design/system/components.md is drawn here, in its main looks.
- More, Help, Dialog and Ask open, take Escape, and give focus back to what opened them.
- Tab reaches every control in reading order, with a ring you can see.

## Look for

- Laptop controls are 36 px and the primary 40 px; on a phone they're at least 44 px.
- Colors, type and corners match design/tokens.md.

## Open

- A small `ButtonLink` has bigger words than a small `Button` beside it (15 px against 13): `.small`'s size wins on a `button` and loses on a link (Equipment's Calibrate and Edit, 28 Dec 2026). Site-wide, so not fixed with one page.
