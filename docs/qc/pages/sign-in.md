---
title: Sign in, and connecting an assistant
routes:
  - /signin
  - /oauth/authorize
files:
  - web/src/auth.tsx
  - web/src/auth.css
  - web/src/pages/Landing.tsx
  - web/src/pages/landing.css
  - web/src/oauth/
looked: 2026-12-30 948ee57fb280 the consent page only, laptop and phone, local; the full list's wording on phone with made-up answers
worked: never
---

Google sign-in, with what an account adds, and the consent page an assistant sends people to. Shoot it signed out.

## Works

- Signing in returns to the page that asked for it.
- A sign-in that ends mid-edit prompts over the page, and the same account carries on with its typing kept.
- The consent page names the assistant and what it may do. Refusing goes back without connecting.

## Look for

- On a phone the form comes first.
