---
title: The frame around every page
routes: []
files:
  - web/src/App.tsx
  - web/src/nav.tsx
  - web/src/rail.ts
  - web/src/lazyPages.tsx
  - web/src/pageTitle.ts
  - web/src/styles.css
  - web/src/controls.css
  - web/src/art-framing.css
  - web/src/session.ts
  - web/src/unsaved.tsx
  - web/src/bugs/
  - web/src/components/RailMe.tsx
  - web/src/components/RailTip.tsx
  - web/src/components/TabSections.tsx
  - web/src/components/DeckTabs.tsx
  - web/src/components/deck-area.css
  - web/src/components/StandIn.tsx
  - web/src/components/standin.css
  - web/src/components/SiteNotice.tsx
  - web/src/components/siteFrame.ts
  - web/src/components/ViewBanner.tsx
  - web/src/components/AppUpdate.tsx
  - web/src/components/InstallBanner.tsx
  - web/src/components/RequireAccount.tsx
  - web/src/components/QueryError.tsx
looked: never
worked: never
---

The laptop's rail, the phone's top bar and bottom tabs, a tab's list of pages, the footer, and what sits over any page: banners, the bug report, the sign-in prompt, the offline line. A fault here is on every page.

## Works

- Each tab opens its page and is marked current there and on every page under it.
- On a laptop, Collapse sidebar folds the rail to icons with a tooltip each; the choice survives a reload.
- A page opened by a link starts at its top; Back returns to where you were.
- Every page names the browser tab.
- With the connection cut after loading, the page stays and the frame says Offline once.
- The bug button opens the report form over a page and over a dialog; Point at it hides the form, and Escape brings it back.
- An address that isn't a page, and a deck or game that isn't there, say so with a way home.

## Look for

- Shoot it with `--states all`: the install offer, the installed app, offline and unsynced games each change the frame.
- The phone's bottom tabs never cover the last thing on a page.
- The public pages the server draws carry the same tabs, in the same order (`public-pages`).

## Open

- The way back looks different from page to page: a pill (Print log, Checklists), plain text (Watch, Admin), an underlined link (Game history), a breadcrumb (Plans, Edit list), or none (Store trip, Swap sheet). One look, from `BackLink` (27 Dec 2026).
- Views of one page are switched three ways: a white pill in a track, a grey outlined button (Lab, Playgroup) and an underlined tab. Pick by `SectionTabs` and `Segmented`'s rules in components.md (27 Dec 2026).
- The space under a page's title differs: Tabletop and Play online sit tight against it, Plans and Lab don't. Many pages write their own `<h1>` row instead of `PageHeader` (27 Dec 2026).
- Pages have two widths on a wide laptop, so the title and tabs move sideways between Print proxies' Custom cards and its neighbours (27 Dec 2026).
