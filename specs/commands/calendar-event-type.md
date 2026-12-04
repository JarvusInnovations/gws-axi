# Behavior: calendar event type

## Summary

`calendar events --fields eventType` adds an `eventType` column to the event list: Google
Calendar's own type for each event (`default`, `outOfOffice`, `focusTime`, `workingLocation`,
...), so a caller can tell native out-of-office or focus-time blocks from an ordinary event with
the same title. The column is opt-in; listings that don't request it are unchanged.

## Command contract

- The public interface is the existing `calendar events` command and its `--fields` option. The accepted field name and TOON column name are both `eventType`.
- The column shows Google Calendar’s `events.list` value as returned. It does not infer type from the title, `availability`, or `status`, or restrict the values to a local list.
- An omitted or null value renders as a blank cell, just like other absent extra fields. An explicit `default` remains `default`.
- `eventType` follows the existing field selection, ordering, and validation rules. It does not change which rows are returned, the default columns, or the meaning of other columns.
- The list request, time window, recurrence expansion, result limits, and account selection stay unchanged. Requesting `eventType` adds no API call or OAuth scope.
- Command help lists the field. The README shows how to request it alongside `status`.

## Upstream behavior relied on

| Fact | Status |
| --- | --- |
| `events.list` returns `eventType` on each item ([Event resource](https://developers.google.com/workspace/calendar/api/v3/reference/events#resource-representations)) | Documented |
| `events.list` with no `eventTypes` parameter returns `workingLocation`, `birthday` and `fromGmail` events | Documented; **not observed** |

## Principles

- [Minimal default schemas](../principles.md#minimal-default-schemas) — `eventType` is opt-in, so existing listings keep their default columns.
- [Fail loud on unknown flags](../principles.md#fail-loud-on-unknown-flags) — a misspelled `--fields` value returns the existing validation error rather than being ignored.

## Out of scope

- Changes to `calendar get`, calendar write commands, or default list output.
- Server-side filtering by type or changes to pagination and time-range semantics.
- Computing out-of-office coverage or changing downstream workflows.
