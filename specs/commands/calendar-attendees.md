# Behavior: calendar guest lists (the organizer, optional guests)

## Summary

The Calendar API puts exactly the addresses passed in `attendees` on an event's guest list. It
does not add the organizer. The Calendar web UI does: whoever creates an event with guests is a
guest too, with an RSVP row, and every other guest sees them on the list.

An agent created an event with `calendar create --attendees …` and the organizer was missing
from the guest list. The organizer owned the event and saw it on their calendar, but had no RSVP
row, and the guests saw a list without them. Nothing in the output said so.

`calendar create` now matches the UI by default, and `calendar update` says when an attendee
change takes the organizer off the list. Both commands can also invite **optional** guests (the
API's `optional: true`, the UI's "Mark optional").

## "Self"

Self is the account the command runs as: the resolved `--account`, `GWS_AXI_ACCOUNT`, or the
default account. Addresses compare case-insensitively.

On a non-primary `--calendar` Google records the calendar itself as the organizer, but the
person who made the event and will attend it is still the signed-in account, so self stays the
account's own address, never the calendar id. `create --help` says so.

## calendar create

- `--optional-attendees <emails>` (comma-separated, parsed like `--attendees`) invites those
  guests with `optional: true`, with or without `--attendees`. An address in both lists is a
  `VALIDATION_ERROR`, and so is self in `--optional-attendees`: self is never optional. Both
  refusals happen before any request.
- When `--attendees` or `--optional-attendees` is non-empty, self is added to the list as a
  required guest, `{ email: <self>, responseStatus: "accepted" }`, unless an address in the list
  already matches self.
- `--no-self` leaves self off: the account organizes the event without being a guest.
- With neither list (or both empty) no `attendees` field is sent, exactly as before.
  `--no-self` there changes nothing.
- The `event{}` block carries `self_attendee` next to `attendee_count`:

  | Value | When |
  | --- | --- |
  | `added` | self was added to the list |
  | `already listed` | `--attendees` already named self |
  | `omitted (--no-self)` | `--no-self` with guests |
  | `n/a (no guests)` | no attendee list was sent |

- `attendee_count` is read from the created event, so it counts self when self was added.
- `optional_attendees[N]: <emails>` follows, read from the created event, when it has any
  optional guests; absent otherwise.

> **Why:** an agent reads the guest list it asked for and assumes it is the list the guests
> see. Matching the UI removes the surprise; `--no-self` keeps the API's behavior one flag away
> for the cases that want it (booking on someone else's behalf, a room-only event).

## calendar update

`--add-attendees` needs no change: it merges and never removes anyone. A guest already on the
list keeps its required/optional setting.

### Optional guests

- `--add-optional-attendees <emails>` merges like `--add-attendees`, with `optional: true` for
  new guests. A guest already on the list as required is switched to optional (its response is
  kept) and the action block lists it under `made_optional[N]`. An already-optional guest is
  left as it is.
- `--remove-attendees` removes required and optional guests alike.
- `--replace-attendees` stays required-only. To set a whole list with optional guests in one
  call, pass `--replace-attendees <required>` with `--add-optional-attendees <optional>`: the
  optional guests are merged onto the replacement list. There is no
  `--replace-optional-attendees`; that combination covers it.
- An address in both `--add-attendees` (or `--replace-attendees`) and `--add-optional-attendees`
  is a `VALIDATION_ERROR`, raised before the event is read.
- The `event{}` block carries `optional_attendees[N]` from the event Google returns, when it has
  any.

### The organizer dropped

After a `--replace-attendees` or `--remove-attendees` update, the action block carries a
`warning` when all of these hold on the event Google returns:

- the event still has guests;
- self is not one of them;
- self is the organizer (`organizer.email` matches self);
- self was on the list before the update, or the list was given in full with
  `--replace-attendees`.

The warning names the command that puts self back:

```
warning: "<self> organizes this event but is no longer on its guest list. Run `gws-axi calendar update <id> --add-attendees <self> --account <self>` to add them back"
```

(`--calendar <id>` is included when the event is not on `primary`.) The update is not blocked:
dropping the organizer can be intended.

The last condition keeps the warning off events that never listed the organizer (made through
the API before this change) when an unrelated guest is removed. A full `--replace-attendees`
list is a statement of the whole guest list, so it warns whatever the list held before.

## Guests and Google Meet

Whether an event has guests other than self also decides whether `create` (and an `update`
that gives an event its first guest) attaches a Google Meet by default, following the
account's Calendar auto-add setting. The self row added above never counts as a guest for
that. See [calendar-conferencing](calendar-conferencing.md#writes-google-meet-on-create-and-update).

## calendar get

The `attendees` table's `optional` column carries a ✓ for every guest Google returns with
`optional: true`.

## Upstream behavior relied on

| Fact | Status |
| --- | --- |
| `events.insert` with `attendees` lists only the addresses given; the organizer is not added | Observed (the report above) |
| An attendee may carry `responseStatus` on insert, and the organizer listed as an attendee reads back with `organizer: true`, `self: true` | Documented ([Events resource](https://developers.google.com/workspace/calendar/api/v3/reference/events)) |
| On a secondary calendar the organizer is the calendar, not the account | Documented (`organizer` field) |
| An attendee's `optional: true` marks an optional guest; `events.get` returns it only when true | Documented (Events resource) |

## Principles

- [surface-completeness-limits](../principles.md#surface-completeness-limits) — the output says
  whether the organizer is on the list instead of leaving the agent to assume.
- [write-protection-requires-explicit-account](../principles.md#write-protection-requires-explicit-account).
