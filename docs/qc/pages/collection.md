---
title: Collection
routes:
  - /collection
files:
  - web/src/pages/Collection.tsx
  - web/src/pages/CollectionGrid.tsx
  - web/src/pages/CollectionItemSheet.tsx
  - web/src/pages/ContainerSections.tsx
  - web/src/pages/ImportCollectionSheet.tsx
  - web/src/pages/PrintingFixes.tsx
  - web/src/pages/printingFixes.css
  - web/src/pages/SellOffers.tsx
  - web/src/pages/SellSheet.tsx
  - web/src/pages/collection.css
  - web/src/pages/sellList.ts
  - web/src/pages/buylistOffers.ts
  - web/src/pages/collectionEdit.ts
  - web/src/pages/collectionFilters.ts
  - web/src/pages/collectionImport.ts
  - web/src/pages/containerTree.ts
  - web/src/decks/CollectSheet.tsx
  - web/src/decks/collect.css
looked: 2026-12-27 33758ba96b4f laptop and phone, first screens, production
worked: never
---

What you own and which box it's in: search, filter, open a box, change a copy, bring a list in.

## Works

- Open a box, a section and a section of it: the path, the totals and Back are right.
- Change one copy of three (finish, condition, box): the other two stay.
- Move cards while offline; they arrive when the connection returns.
- Import the same file twice: the second adds nothing.
- Filters change the value shown with them, and proxies are never in it.

## Look for

- An empty collection, an empty box, and one of thousands.
- A search hides the boxes and heads the results with their count.

## Open

- The value sits against the title's baseline, and the controls take four rows before the first card on a laptop (27 Dec 2026).
