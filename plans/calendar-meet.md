---
status: done
depends: [calendar-conferencing, calendar-self-attendee]
specs:
  - specs/commands/calendar-conferencing.md
  - specs/commands/calendar-attendees.md
issues: [161]
pr: 164
---

# Plan: Google Meet on calendar create and update

## Scope

`calendar create` and `calendar update` attach a Google Meet the way the Calendar web UI does:
by default when the account's `autoAddHangouts` setting is on and the event gets its first
guest, and on demand with `--meet`. `--no-meet` suppresses it on create and removes a Google
Meet on update. Output reports `meet:` and the same `conference{}` block `get` prints.

**Out of scope:**

- `--conference <type>` for add-on providers (issue's "maybe later").
- Removing a third-party add-on conference (refused, by design).
- Caching the setting on disk (it is read live, only when the decision needs it).

## Implements

- `specs/commands/calendar-conferencing.md` § Writes
- `specs/commands/calendar-attendees.md` § Guests and Google Meet

## Approach

1. Spec first: the Writes part of the conferencing spec, a cross-reference in the attendees spec.
2. `src/commands/calendar/conference.ts`: flag parsing (mutual exclusion), guest counting,
   the create and update decisions, the setting and calendar reads, the create request, the
   removal check, pending re-reads, and the `conference{}` renderer shared with `get`.
3. `create.ts` / `update.ts`: call the shared helpers, pass `conferenceDataVersion=1` only when
   attaching or removing, report `meet:` and the conference block; `update` skips the patch
   when the Meet flag needed no write.
4. Help text, README, agent notes.

## Validation

- [x] Unit (mocked `calendarClient`): default create with setting on/off/unreadable, guests and
      no guests (self alone is no guest); `--meet` (no setting read), `--no-meet` (no reads);
      disallowed type under `--meet` (no write) and by default (disclosed); unreadable calendar;
      pending then resolved; pending timeout with the `calendar get` help line; failure;
      both flags.
- [x] Unit, update: first guest added with setting on; guests already present; existing
      conference kept; `--meet` attach and idempotent no-op (no patch); `--no-meet` removes Meet,
      refuses an add-on conference (no patch), no-op without one; scraped link left in place.
- [x] `bun install --frozen-lockfile`, `bun run lint`, `format:check`, `typecheck`, `build`, `test`
      (80 files, 1429 tests) pass.
- [x] Live: **deliberately not run** (it would create real events); the manual list is in the PR.

## Notes

- The Settings reference says `autoAddHangouts` applies to "all events" and that the server
  ignores it once `conferenceDataVersion` > 0. gws-axi follows the web UI (events with guests),
  as the issue asked; the spec's upstream table records the difference.
- `createRequest.status` can be `failure`, which the brief didn't name: the event is written
  without a conference, `meet: failed (…)` plus a `warning`, exit 1 under `--meet` only.
- Removal by `conferenceData: null` is the closest documented form (the guide says
  conferenceData can "clear" a conference) and is unverified live.
- `update --meet` / `--no-meet` that needs no write sends no patch and reports
  `action: unchanged`.
- No new scope: `auth/calendar` covers `settings.get`, `calendars.get`, and conference writes.

## Follow-ups

- `--conference <type>` for add-on providers, if asked for.
- Live check of the removal and of `pending` resolution (manual list in PR #164).
