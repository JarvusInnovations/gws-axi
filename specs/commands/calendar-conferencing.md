# Command: calendar (conferencing: join URLs and Google Meet)

## Summary

This spec covers **one cross-command concern**: conferencing on calendar events. It has two parts:

- **Reads**: how `calendar events` and `calendar get` surface a meeting's **join URL** and conferencing metadata.
- **Writes**: how `calendar create` and `calendar update` attach or remove a **Google Meet** (`--meet` / `--no-meet`, and by default the account's own Calendar auto-add setting). See [Writes](#writes-google-meet-on-create-and-update).

It is scoped to the conferencing surface of those commands, not a full backfill of every calendar command's behavior.

The core problem it solves: a consumer (e.g. a meeting-alert pipeline) wants a single tappable join link for *any* meeting, regardless of provider (Google Meet, Zoom, Microsoft Teams, Webex). Google's structured `conferenceData` object is the right source **when it exists**, but it is not universally populated — so a genuinely provider-uniform join URL requires a resolution *chain*, and honesty about which link in the chain won.

## Why `conferenceData` alone is insufficient

Google populates `conferenceData` **only when the conference was created through a Google-Calendar-integrated path**:

- Native **Google Meet**, or
- A third-party conferencing **add-on installed in Google Calendar** (e.g. the Zoom-for-GSuite add-on), which writes `conferenceData` at creation time.

A Teams/Zoom/Webex meeting that is **organized externally** (in Outlook/Teams/Zoom) and merely **synced onto the Google calendar via invite** arrives as a plain event:

- `location` carries a human label (`"Microsoft Teams Meeting"`), not a URL.
- The join URL lives in the **`description`** body (provider boilerplate).
- `conferenceData` is **null** and `hangoutLink` is absent.

| Meeting origin | Where the join URL lives |
| --- | --- |
| Native Google Meet | `conferenceData` (video entryPoint) + `hangoutLink` |
| Zoom/Teams/Webex via a Google-Calendar add-on | `conferenceData` (video entryPoint) |
| Teams/Zoom/Webex organized externally, synced in | **`description`** only (`conferenceData` null) |

The third row is common for partner meetings. Surfacing `conferenceData` alone would leave exactly those meetings with a blank join URL.

## Data Requirements

- Calendar `events.list` / `events.get` — `conferenceData`, `hangoutLink`, `location`, and `description` are all in the **default** response; no `fields` mask is set, so nothing extra is requested and **no new OAuth scope** is required. This is a pure output/extraction addition over data already fetched.

## Resolution contract (`src/commands/calendar/conference.ts`)

`extractConference(event)` → `ConferenceInfo{provider,joinUrl,source,entryPoints[],fromScrape}` or `null`. It walks the chain in strict priority order and returns the first hit:

1. **`conferenceData` video entry point** — `conferenceData.entryPoints[]` where `entryPointType === "video"` with a non-empty `uri`. `source: "conferenceData"`. Provider from `conferenceData.conferenceSolution.name`, falling back to host detection. This is the correct source and always wins when present.
2. **`hangoutLink`** — legacy Meet events predating `conferenceData`. `source: "hangoutLink"`, provider `"Google Meet"`.
3. **Scrape `description`, then `location`** — a **provider-anchored** URL match (known conferencing hosts + join paths only, never "any URL"). `source: "description"` or `"location"`, `fromScrape: true`. Provider inferred from the matched host.

- Recognized providers + host anchors: Google Meet (`meet.google.com/<code>`), Zoom (`*.zoom.us/(j|w|my)/…`), Microsoft Teams (`teams.microsoft.com` / `teams.live.com` `/meet/…` or `/l/meetup-join/…`), Webex (`*.webex.com/meet/…` or `*.webex.com/<org>/j.php?…`).
- When several provider URLs appear in the scraped text, the **leftmost** match wins (the top-of-boilerplate `Join: <url>` line beats a deeper `System reference<…>` link).
- Scraped URLs terminate at whitespace/`<`/`>`/`"` so Google's angle-bracket link wrapping does not corrupt the match.
- `entryPoints[]` (video/phone/sip/more from `conferenceData`) always ride along when `conferenceData` is present, even if the video URL was ultimately taken from a different chain step.
- Returns `null` only when the event carries **no** conferencing signal (no `conferenceData`, no `hangoutLink`, no scrapable URL). An event with `conferenceData` but no usable video URL and no scrape hit returns a record with `provider` set and `joinUrl: ""`.

`resolveJoinUrl(event)` is the thin `extractConference(event)?.joinUrl ?? ""` convenience.

## Display Rules

### `calendar events --fields …`

Three opt-in columns (per [minimal-default-schemas](../principles.md#minimal-default-schemas) — conferencing is not shown by default because most events have none):

- **`join_url`** — the resolved best join link, or blank. This is the tappable link a consumer wants; it resolves for Meet, add-on Zoom/Teams/Webex, **and** externally-organized Teams/Zoom/Webex (via scrape).
- **`conference`** — the provider label (`Google Meet` / `Zoom` / `Microsoft Teams` / `Webex`), or blank.
- **`conference_source`** — `conferenceData` | `hangoutLink` | `description` | `location`, or blank. Discloses which chain step won so a `conferenceData`/`hangoutLink` hit can be trusted and a `description`/`location` scrape treated as best-effort.

When **any** returned row's `join_url` came from a scrape (`source` is `description`/`location`) **and** at least one conference field was requested, a `help[]` line discloses the count: `N join_url(s) scraped from event description/location text (no structured conferenceData) — verify before use` ([surface-completeness-limits](../principles.md#surface-completeness-limits)).

### `calendar get`

When the event has conferencing, a **`conference{}` block** renders after the main event block:

- `provider`, `join_url`, `source` (each omitted when empty).
- A **`conference_entry_points[]{type,uri,label}`** list when `conferenceData` supplies structured entry points (video/phone/sip/more) — the full dial-in detail.
- A `help[]` line: `Join <provider>: <url>`, suffixed `(scraped from <source> — verify before use)` when `source` is `description`/`location`.

`hangout_link` stays in the main event block for back-compat; the `conference{}` block is the richer canonical surface and does not remove it.

## Writes: Google Meet on create and update

### Why

The Calendar API attaches a conference only when the request asks for one. The Calendar web UI attaches a Google Meet on its own when an event gets guests and the user's "Automatically add Google Meet video conferences to events I create" setting is on. So an event made through gws-axi with guests had no Meet, while the same event made in the UI had one, and nothing in the output said so (issue #161).

`calendar create` and `calendar update` now mirror the UI by default, and two flags override it.

### Flags

| Flag | On `create` | On `update` |
| --- | --- | --- |
| *(neither)* | Follow the account's auto-add setting (below) | Follow the setting when the update gives a guest-less event its first guest (below) |
| `--meet` | Attach a Meet, whatever the setting or guests | Attach a Meet unless the event already has a conference |
| `--no-meet` | Never attach | Remove an existing Google Meet; refuse to remove a third-party one |

`--meet` and `--no-meet` together are a `VALIDATION_ERROR` before any request. On `update`, either flag alone is a change, so `update <id> --meet` is a valid call with nothing else.

### "Guests"

A **guest** is an attendee whose address is not the account's (case-insensitive, as in [calendar-attendees](calendar-attendees.md#self)). The organizer added by the self default does not count: `create --attendees` with only self listed, or no attendees at all, has no guests.

### The default: mirror the auto-add setting

The setting is the user setting `autoAddHangouts`, read with `settings.get`. Google documents it as read-only and says the server ignores it when `conferenceDataVersion` is above 0, leaving the logic to the client. gws-axi applies it the way the web UI does, to events with guests.

- **create:** when the new event has at least one guest and the setting is `true`, attach a Meet.
- **update:** when the event had no guests before, the update leaves it with at least one, the event has no conference yet, and the setting is `true`, attach a Meet. Any other update leaves conferencing untouched and reads nothing extra.
- **The setting cannot be read** (an API error, or a value that is not `"true"`/`"false"`): attach nothing, and say so in a `help[]` line. The write itself never fails because of this read.

### Attaching

- The request carries `conferenceData.createRequest` with a fresh `requestId` (a random UUID) and `conferenceSolutionKey.type: "hangoutsMeet"`, and the call passes `conferenceDataVersion=1`. On `update` this rides the same `events.patch` as the other changes.
- **Allowed types.** Before attaching, read the target calendar (`calendars.get` on `--calendar`, default `primary`) and check `conferenceProperties.allowedConferenceSolutionTypes`:
  - it includes `hangoutsMeet`: attach;
  - it does not, under `--meet`: `MEET_NOT_ALLOWED` naming the allowed types (or `none`), before any write;
  - it does not, by default: attach nothing and disclose it in `help[]`;
  - the calendar cannot be read, under `--meet`: the translated Google error, before any write; by default: attach nothing and disclose it.
- **Idempotent.** `update --meet` on an event that already has a conference (a structured one: `conferenceData` or `hangoutLink`, any provider, per `extractConference`) changes nothing about conferencing and reports the existing one. It never attaches a second conference. A join link found only by scraping the description or location is text, not an attached conference, so it does not count.
- **Creation is asynchronous.** When the response's `conferenceData.createRequest.status.statusCode` is `pending`, re-read the event with `events.get` up to 3 times, 1 second apart. If it is still pending, report `status: pending` with a `help[]` line giving the exact `gws-axi calendar get <id> --calendar <cal>` command to read the link later. Pending is not a failure: the event exists and Google is finishing the conference.
- **`failure`** status (documented, not part of the design brief): the event is written without a conference. The output says `meet: failed (<why>)` and a `warning:`; under `--meet` the command exits 1, since what was asked for did not happen. By default it exits 0: the write the caller asked for succeeded.

### Removing (`update --no-meet`)

- The event's structured conference is **Google's own** when its `conferenceData.conferenceSolution.key.type` is `hangoutsMeet` (or the legacy `eventHangout` / `eventNamedHangout`), or when it has only a `hangoutLink`. Then the patch carries `conferenceData: null` with `conferenceDataVersion=1`.
- A conference of any other type (`addOn`, a third-party provider installed in Calendar) is refused with `CONFERENCE_NOT_MEET`, naming the provider, before the patch. Removing it belongs to that provider's add-on. The whole update is refused, so no other change in the same call is applied.
- No structured conference: nothing to remove, a no-op. When a join link is in the description or location, a `help[]` line says it is text and stays.

### Reads, only when needed

| Case | Extra reads |
| --- | --- |
| `create --no-meet` | none |
| `create` default, no guests | none |
| `create` default, guests | setting; calendar when the setting is `true` |
| `create --meet` | calendar (never the setting) |
| `update` default, no first-guest transition | none (the event read `update` already does) |
| `update` default, first guest added, no conference | setting; calendar when the setting is `true` |
| `update --meet`, event already has a conference | none |
| `update --meet`, no conference | calendar |
| `update --no-meet` | none |

A pending create adds up to 3 `events.get` re-reads.

### Output

`create` and `update` add `meet:` to the `event{}` block, saying what happened to conferencing and why:

| Value | When |
| --- | --- |
| `added (calendar auto-add setting)` | the default attached one |
| `added (--meet)` | `--meet` attached one |
| `kept (already had <provider>)` | `update --meet`, or the default's first-guest case, on an event that already has a conference |
| `removed (--no-meet)` | `update --no-meet` removed a Google Meet |
| `none (--no-meet)` | `create --no-meet`, or `update --no-meet` with nothing to remove |
| `none (auto-add off)` | the default, setting `false` |
| `none (no guests)` | `create` default without guests |
| `none (setting unreadable)` | the default could not read the setting |
| `none (Meet not allowed on this calendar)` | the default, calendar does not allow `hangoutsMeet` |
| `none (calendar unreadable)` | the default could not read the calendar |
| `failed (--meet)` / `failed (calendar auto-add setting)` | Google returned `failure` |

On `update`, `meet:` is shown when `--meet` or `--no-meet` was given, or when the default's first-guest case applied; an update that does not touch conferencing has no `meet:` line.

When the written event has a conference, a `conference{}` block follows the event block, the same `provider` / `join_url` / `source` block `calendar get` prints (shared renderer), plus `status: pending` or `status: failure` when the create request is not `success`. The `help[]` line `Join <provider>: <url>` follows, as on `get`. The entry-point list stays on `get`.

`action:` stays `created` / `updated`. An `update` whose only change was `--meet` or `--no-meet` and that turned out to need no write (a conference already there; nothing to remove) sends no patch and reports `action: unchanged`.

There is no `--dry-run` on `create` or `update` and no mutation gate beyond the explicit `--account` rule; these flags add none. Removing a Meet is gated by the flag named for it: `--no-meet` must be typed to remove anything, and the default never removes.

### Scope

No new OAuth scope. `settings.get` accepts `auth/calendar` (also `calendar.readonly` and the settings scopes), `calendars.get` is covered by `auth/calendar`, and `events.insert`/`events.patch` with `conferenceDataVersion=1` accept `auth/calendar`. gws-axi already requests `https://www.googleapis.com/auth/calendar` (`src/auth/scopes.ts`).

### Write errors

| Code | When |
| --- | --- |
| `VALIDATION_ERROR` | `--meet` with `--no-meet` |
| `MEET_NOT_ALLOWED` | `--meet` on a calendar whose allowed types lack `hangoutsMeet`; no write made |
| `CONFERENCE_NOT_MEET` | `update --no-meet` on an event with a third-party conference; no write made |

### Upstream behavior relied on

| Fact | Status |
| --- | --- |
| `conferenceDataVersion=1` is needed to create or change conference data; version 0 ignores `conferenceData` in the body | Documented (events.insert / events.patch) |
| `createRequest.requestId` is client-generated and must be fresh per request | Documented (Events resource) |
| `createRequest.status.statusCode` is `pending`, `success` or `failure` | Documented (Events resource) |
| `autoAddHangouts` is read-only and ignored by the server when `conferenceDataVersion` > 0 | Documented (Settings resource) |
| `autoAddHangouts` describes "all events"; the web UI adds a Meet when an event gets guests | Docs say all events; the UI behavior is observed. gws-axi follows the UI |
| `allowedConferenceSolutionTypes` lists `eventHangout`, `eventNamedHangout`, `hangoutsMeet` | Documented (Calendars resource) |
| `conferenceData: null` with `conferenceDataVersion=1` removes a Meet | Not documented step by step (the guide says `conferenceData` can "clear" conference details). Unverified live |
| An event created through the API without a create request gets no Meet, whatever the setting | Observed (issue #161) |

## Errors

Reads add no error cases. Extraction is best-effort over an already-fetched event; a failure to resolve a link yields a blank `join_url`, never an error. The write errors are in [Writes](#writes-google-meet-on-create-and-update).

## Principles

**Inherited:**

- [surface-completeness-limits](../principles.md#surface-completeness-limits) — the `source`/`conference_source` field and the scrape-disclosure `help[]` line make the structured-vs-scraped distinction explicit rather than presenting a best-effort scrape as authoritative.
- [minimal-default-schemas](../principles.md#minimal-default-schemas) — `events` conferencing columns are opt-in behind `--fields`; most events have no conferencing, so a mostly-blank default column would waste tokens.
- [ids-are-first-class](../principles.md#ids-are-first-class) — the join URL is the actionable handoff (a consumer attaches a join button); it is surfaced in full, never truncated, and echoed into `help[]`.
- [contextual-help-suggestions](../principles.md#contextual-help-suggestions) — `get` emits a ready-to-use `Join <provider>: <url>` line with the real URL.
- [read-only-stays-read-only](../principles.md#read-only-stays-read-only) — extraction reads `events.list`/`events.get` output only; no new fetch, no new scope, no mutation. The writes live on `create`/`update` only.
- [single-source-of-truth-helpers](../principles.md#single-source-of-truth-helpers) — `events` and `get` route through the one `conference.ts` resolver, and `create`/`update` route the Meet decision, attach, remove and the `conference{}` rendering through the same module.
- [write-protection-requires-explicit-account](../principles.md#write-protection-requires-explicit-account) — the Meet flags ride the existing write rules of `create`/`update`.
- [fail-loud-on-unknown-flags](../principles.md#fail-loud-on-unknown-flags) — `--meet` with `--no-meet` is refused, not resolved by order.

**Local:**

- **Structured beats scraped, and say which you gave.** When both a structured source (`conferenceData`/`hangoutLink`) and a description scrape could supply a link, the structured one always wins, and the surface always discloses which was used. A scraped link is genuinely useful (often the *only* source for externally-organized meetings) but is text-extraction, not an API contract — so it is offered, never silently promoted to look authoritative. This is the concrete application of [surface-completeness-limits](../principles.md#surface-completeness-limits) to conferencing; promote it if a second command needs the same structured-vs-scraped disclosure.
- **Mirror the UI, say why.** A write that the Calendar UI would decorate (a Meet for an event with guests) is decorated the same way by default, driven by the user's own setting, and every write says what it did to conferencing and which rule decided it (`meet: added (calendar auto-add setting)`). An agent can then trust that a CLI-made event matches what a person would have made, and override either way with a flag.
- **Never two conferences, never someone else's.** `--meet` on an event with any structured conference is a no-op that reports the existing one; `--no-meet` removes only Google's own conference and refuses an add-on's.
