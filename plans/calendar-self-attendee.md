---
status: in-progress
depends: [calendar-availability]
specs:
  - specs/commands/calendar-attendees.md
---

# Plan: the organizer on the guest list

## Scope

`calendar create --attendees` adds the signed-in account as an accepted guest unless it is
already listed or `--no-self` is passed, and reports `self_attendee`. `calendar update` warns
when `--replace-attendees` / `--remove-attendees` takes the organizer off a list that still has
guests.

**Out of scope:**

- Changing `--add-attendees` (it never removes anyone).
- Blocking an update that drops the organizer.
- Adding self on `update` automatically.

## Implements

- `specs/commands/calendar-attendees.md`

## Approach

1. Spec first.
2. `src/commands/calendar/self-attendee.ts`: case-insensitive compare, `withSelf` for create,
   `organizerDroppedWarning` for update.
3. `create`: `--no-self` flag, self added in `buildEventBody`, `self_attendee` in the output.
4. `update`: warning in the action block, computed from the event Google returns.
5. Help text, README, agent notes.

## Validation

- [ ] Unit, with `calendarClient` mocked: self added by default; not duplicated when listed in
      another case; `--no-self` omits; no attendees sends no list and reports `n/a`; the update
      warning fires when the organizer is dropped (remove and replace) and not otherwise.
- [ ] `bun run lint`, `format:check`, `typecheck`, `build`, `test` all pass.
- [ ] Live: not run from this change (it would create a real event with guests).

## Risks

- A caller that relied on the organizer being left off now gets them added; `--no-self` is the
  opt-out and the output shows which happened.
