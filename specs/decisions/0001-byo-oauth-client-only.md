---
status: accepted
date: 2026-04-19
supersedes: []
superseded_by:
governs:
  - specs/principles.md#byo-oauth-single-user
---

# 0001: Each user brings their own OAuth client; no shared client is embedded

Written after the fact, on 2026-12-25, from `docs/shared-client-future.md` and the
`byo-oauth-single-user` principle. Decided by the project owner. The deferral note was
committed directly on 2026-04-19, before the repo used pull requests, so that is the date
given.

## Question

Should gws-axi ship a shared Google OAuth client, so a user can install it and sign in without
creating a Google Cloud project, or should every user bring their own client?

## Constraints

- A shared client that asks for any Gmail scope needs Google's annual CASA security
  assessment, paid every year; missing it suspends the client. `gmail.metadata` is restricted
  too, so there is no light Gmail scope that avoids it.
- Google can suspend a shared client for one user's abuse, and suspension cuts off every user's
  refresh tokens at once.
- A shared client without Gmail still needs an owned domain, a privacy policy, a brand video
  and an OAuth verification review of weeks to months, repeated on each scope change.
- The first goal was to replace existing MCP servers and settle the command surface.

## Options

### A: Bring your own client only

- **Buys:** No audit fees and no verification work. A suspension reaches one user only. Ships
  now.
- **Costs:** Every user creates a Cloud project and an OAuth client, which is real setup
  friction.

### B: One shared client with every scope, Gmail included

- **Buys:** The easiest install: `npm install -g` and sign in.
- **Costs:** A perpetual annual CASA assessment, ongoing compliance work, and a single
  suspension point for every user.

### C: Hybrid: a shared client for Calendar, Docs, Slides and narrow Drive; bring your own for Gmail

- **Buys:** A fast start for users who do not need Gmail, with no audit fees.
- **Costs:** The verification work above, still repeated on changes, plus two setup modes to
  build and explain.

## Choice

A. Shipping a good CLI comes first, and it is the only thing that could justify the
verification investment later. Bring-your-own keeps compliance cost at zero and the blast
radius of a suspension at one user. A shared mode can be added later without breaking
existing users. The cost we accept is setup friction, which the setup page and `auth setup`
steps exist to reduce.

- B lost on the permanent CASA cost and the shared suspension risk.
- C lost for now: the verification effort is not yet justified. It is the shape to build if
  the question reopens.

## Revisit if

- Setup friction is shown to be the top user complaint.
- A commercial or enterprise use justifies the one-time verification effort.
- A suitable public domain exists for the homepage and privacy policy, and someone has the
  months the verification takes.
- For Gmail in a shared client: only with an ongoing revenue or strategic reason to pay CASA
  every year.
