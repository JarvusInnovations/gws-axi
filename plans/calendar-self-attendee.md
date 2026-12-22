---
status: done
depends: [calendar-availability]
specs:
  - specs/commands/calendar-attendees.md
pr: 162
---

# Plan: the organizer on the guest list, and optional guests

## Scope

`calendar create --attendees` adds the signed-in account as an accepted guest unless it is
already listed or `--no-self` is passed, and reports `self_attendee`. `calendar update` warns
when `--replace-attendees` / `--remove-attendees` takes the organizer off a list that still has
guests.

Optional guests: `create --optional-attendees`, `update --add-optional-attendees` (switches a
required guest to optional and reports `made_optional`), `optional_attendees` in both outputs,
and the `get` attendees table's `optional` column checked by a test.

**Out of scope:**

- Changing `--add-attendees` (it never removes anyone).
- Blocking an update that drops the organizer.
- Adding self on `update` automatically.
- `--replace-optional-attendees`: `--replace-attendees` + `--add-optional-attendees` covers it.
- Rejecting `--replace-attendees` combined with `--add-attendees` / `--remove-attendees` (it
  ignores them today; unchanged here).

## Implements

- `specs/commands/calendar-attendees.md`

## Approach

1. Spec first.
2. `src/commands/calendar/self-attendee.ts`: case-insensitive compare, `withSelf` for create,
   `organizerDroppedWarning` for update.
3. `create`: `--no-self` flag, self added in `buildEventBody`, `self_attendee` in the output.
4. `update`: warning in the action block, computed from the event Google returns.
5. Optional guests: `--optional-attendees` on create, `--add-optional-attendees` on update
   merged after the required-list step, overlap checks before any request.
6. Help text, README, agent notes.

## Validation

- [x] Unit, with `calendarClient` mocked: self added by default; not duplicated when listed in
      another case; `--no-self` omits; no attendees sends no list and reports `n/a`; the update
      warning fires when the organizer is dropped (remove and replace) and not otherwise.
- [x] Unit, optional guests: create writes `optional: true` with and without `--attendees`,
      self stays required, both-lists and self-optional refusals make no request; update adds,
      switches required to optional (`made_optional`), leaves optional alone, merges onto
      `--replace-attendees`, refuses overlaps before reading; `get` marks the optional column.
- [x] `bun run lint`, `format:check`, `typecheck`, `build`, `test` all pass.
- [x] Live: **deliberately not run** (it would create a real event with guests). Unverified
      live: that Google echoes `optional: true` and the accepted self row on insert/patch.

## Risks

- A caller that relied on the organizer being left off now gets them added; `--no-self` is the
  opt-out and the output shows which happened.

## Notes

- The update warning on `--remove-attendees` requires the organizer to have been listed before,
  so events made through the API before this change don't warn on unrelated removals.
- Self in `create --optional-attendees` is refused; on `update`, `--add-optional-attendees`
  may name self (it may be someone else's event).

## Follow-ups

- Tracked as: refuse `--replace-attendees` combined with `--add-attendees` /
  `--remove-attendees`, which it ignores today.
