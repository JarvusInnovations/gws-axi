---
status: accepted
date: 2026-12-25
supersedes: []
superseded_by:
governs:
  - specs/commands/meet-read.md#scope-and-api
  - specs/architecture.md
---

# 0006: Meet reads use the read-only `meetings.space.readonly` scope

Written after the fact, on 2026-12-25, from `specs/commands/meet-read.md`,
`specs/architecture.md` (§ Scope model), `plans/meet-read.md` and the body of PR 169, which
merged on 2026-12-25. Decided by the project owner.

## Question

What grant should the new `meet` service ask for, given that every account has to re-consent
once to gain it?

## Constraints

- The service only reads: records, transcripts, participants, recordings. No write is planned.
- Every new scope is one more consent-screen line and a re-consent for every existing account,
  the same cost Chat imposed.
- Google classes scopes as sensitive or restricted; restricted means a heavier verification
  posture for anyone distributing a shared client.
- The Docs transcript and recording files are already reachable through the existing `drive`
  grant.

## Options

### A: Add `meetings.space.readonly`

- **Buys:** The Meet API's structured records and transcript entries. Read-only, and classed
  sensitive, not restricted: a lighter tier than Gmail, Drive or Chat.
- **Costs:** One new consent line and one re-consent per account before any `meet` command
  works.

### B: Add no scope; read only what Drive already reaches

- **Buys:** No re-consent at all.
- **Costs:** No conference records, participants or structured transcript entries, only the
  Docs file, which is slower and sometimes missing (see
  [0007](0007-meet-transcripts-from-structured-entries.md)).

### C: A broader Meet grant that also allows writes, as Chat took one broad scope

- **Buys:** Future Meet writes would need no second re-consent.
- **Costs:** A token that can change meetings for a service that never does, against the rule
  that reads stay read-only.

## Choice

A. It is the smallest grant that serves the whole read surface, and its sensitive class keeps
it off the restricted tier. The cost we accept is the one-time re-consent for every account,
with `SCOPE_MISSING` naming the commands until then.

- B lost because the Docs file alone defeats the reason for the service.
- C lost because Chat's broad grant was chosen for writes it planned; Meet plans none, so a
  write-capable token buys nothing and widens what a leaked token can do.

## Revisit if

- A Meet write command is proposed.
- Google reclassifies `meetings.space.readonly` as restricted.
