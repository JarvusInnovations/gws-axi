---
status: accepted
date: 2026-04-19
supersedes: []
superseded_by:
governs:
  - specs/principles.md#write-protection-requires-explicit-account
  - specs/api/conventions.md
---

# 0002: With two or more accounts, writes need an explicit account; reads use the default

Written after the fact, on 2026-12-25, from the `write-protection-requires-explicit-account`
principle and `docs/design.md`. Decided by the project owner. The rule was first written down
in the project instructions committed on 2026-04-19, before the repo used pull requests, so
that is the date given.

## Question

When several Google accounts are signed in, which account does a command act as if the caller
does not name one?

## Constraints

- Parallel agent sessions share one config file, so one session can change the default
  account while another is running.
- A write that lands on the wrong account is hard to notice and can be hard to undo. A read on
  the wrong account changes nothing.

## Options

### A: Every command falls back to the default account

- **Buys:** No friction anywhere.
- **Costs:** A session that changes the default silently redirects another session's writes to
  the wrong account.

### B: Every command needs an explicit account once two or more are signed in

- **Buys:** No command ever acts on an account by accident.
- **Costs:** Friction on reads too, which are the most common calls and are harmless when
  aimed at the wrong account.

### C: Writes need an explicit account; reads fall back to the default

- **Buys:** No silent wrong-account writes, while reads keep the convenience.
- **Costs:** A little friction on every write, and one rule that every write path has to route
  through.

## Choice

C. A little friction on writes buys zero silent wrong-account mutations, and reads are
reversible, so they keep the default. The cost we accept is that every write command must name
its account when more than one is signed in, and that the rule has to live in one shared
helper so no write path skips it.

- A lost because a default another session can change is exactly what puts a write on the
  wrong account.
- B lost because it charges the safe, common case for a risk only writes carry.

## Revisit if

- The config stops being shared between sessions, so the default can no longer change under a
  running session.
- Reads gain a side effect that makes the wrong account costly for them too.
