---
status: done
depends: [chat-read, calendar-meet, api-enablement-drift]
specs:
  - specs/commands/meet-read.md
  - specs/architecture.md
  - specs/api/conventions.md
issues: [158]
pr: 169
---

# Plan: Meet service — reads

## Scope

Stand up a read-only `meet` service over the Meet REST API v2 and ship `records`,
`transcript`, `search`, `participants` and `recordings`, so an agent can find a meeting, read
its transcript with speakers and times as soon as the API serves it, search it, and see who
attended.

**In scope:**

- Service scaffold: the `meetings.space.readonly` scope, `meet.googleapis.com`, `meetClient`,
  a live doctor probe, the dispatcher, `cli.ts` registration, a pre-call scope check with the
  exact re-consent commands.
- The five read commands, the shared meeting-address parser (record id, meeting code, Meet
  URL, `--event`), the record-choice rule, and turn rendering.
- `--out` (Markdown transcript file) and `--json-out` (every entry) on `transcript`.

**Out of scope:**

- Anything that writes: creating spaces, ending conferences, changing space settings.
- Smart notes (`conferenceRecords.smartNotes`) — a separate Gemini artifact; no plan yet.
- Downloading the Docs transcript or a recording's bytes: `docs read` and `drive get` /
  `docs download` already do that, and the commands point at them.
- Naming signed-in speakers through the People API when Meet's own `displayName` is missing.
  Meet documents a display name for every participant kind, so the shared resolver is not
  wired in; revisit if live data shows blanks.

## Implements

- `specs/commands/meet-read.md` — all of it.
- `specs/architecture.md` — `meet` top-level command, `meetClient`, the scope and API.
- `specs/api/conventions.md` — the three `meet` range-flag commands and the clock-time form.

## Approach

Decisions: [0006 Meet read scope](../specs/decisions/0006-meet-read-scope.md),
[0007 transcripts from structured entries](../specs/decisions/0007-meet-transcripts-from-structured-entries.md).

### 0. Live checks — for the owner, before the PR leaves draft

The builder cannot sign in, so the code is built against Google's documented shapes (read
2026-12-25) and recorded-shape fixtures. These checks confirm the "verify live" rows in
`specs/commands/meet-read.md` and must be run by the account owner. If any answer differs from
the spec, amend the spec first, then the code.

1. Build and point at the branch: `bun install && bun run build`, then use
   `node dist/bin/gws-axi.js` (or `bun bin/gws-axi.ts`) in place of `gws-axi` below.
2. `gws-axi auth setup` — expect it to report the API step stale and enable only
   `meet.googleapis.com`, leaving accounts signed in.
3. `gws-axi meet records` before re-consenting — expect `SCOPE_MISSING` naming the two commands
   below, and no network call.
4. `gws-axi auth login --account <workspace-email> --no-wait`, then
   `gws-axi auth login --account <workspace-email> --wait`; approve the new Meet line on the
   consent screen. Then `gws-axi doctor --check runtime.meet` — expect a passing `meet` row.
5. `gws-axi meet records --since -30d` — records you organized, newest first. Record whether
   every row's `code` resolved and whether `transcript` states look right.
6. **Filter operators.** `gws-axi meet records --since 2026-12-01 --until 2026-12-01` — expect
   that day's records only (exercises `start_time>=` and `start_time<=`), and
   `gws-axi meet records --code <a-code-you-organized>`.
7. **Transcript shapes.** For an ended meeting with transcription:
   `gws-axi meet transcript <code> --raw --json-out=./meet-check.json`, then
   `jq '.rows[0]' ./meet-check.json` — confirm entry fields, the participant names resolve, and
   `doc` matches the Docs transcript. Delete the file afterwards; it holds meeting speech.
8. **In-progress transcript — the open question.** In a meeting you organize, turn on
   transcription and talk for a minute or two. While it is still running:
   - `gws-axi meet records --live` — record the `transcript` column (`started` expected).
   - `gws-axi meet transcript <code> --times` — record whether entries come back at all, and
     the `status:` line. Note the `last_entry` value.
   - Talk some more, then `gws-axi meet transcript <code> --after <last_entry> --times` —
     record whether new entries appear incrementally, and roughly how far behind live speech
     they lag.
   - End the meeting. Re-run `gws-axi meet transcript <code>` once right away and once after
     the Docs file appears — record the `transcripts` state at each point and whether the
     entry count changed between `started`, `ended` and `file_generated`.
9. **Visibility.** With an account that attended but did not organize a meeting:
   `gws-axi meet records --code <that-code> --account <attendee-email>` (expect the empty
   result with the organizer note) and `gws-axi meet transcript <record-id-from-organizer>
   --account <attendee-email>` (record whether `get` by name works for a participant, as the
   conferences guide says, and whether the transcript entries list does).
10. **Consumer account.** Re-consent one `@gmail.com` account (step 4) and run
    `gws-axi meet records`; record whether consent completes with the new scope, what the call
    returns, and that Gmail/Calendar/Drive still probe healthy in `gws-axi doctor`.
11. `gws-axi meet participants <code> --sessions` and `gws-axi meet recordings <code>` on a
    recorded meeting — confirm kinds, session times, and the Drive file id.

### 1. Scopes, API, client, probe

`SERVICE_SCOPES.meet`, `meet` in `SERVICES`, `REQUIRED_APIS.meet`, `meetClient`, `probeMeet`
(one-record list). `googleapis` 182 already carries `meet_v2` — no dependency change.

### 2. Shared helpers (`src/commands/meet/shared.ts`)

Address parsing; the scope pre-check; a Meet error classifier ahead of `translateGoogleError`;
retry on 429 that rethrows raw errors (as `retryingChat`); paging helpers; record resolution
from record / code / event with the choice rule; participant naming with same-name
disambiguation; durations; local wall-clock times; and clock-time range resolution.

### 3. Handlers

`records`, `transcript`, `search`, `participants`, `recordings`, each with `<SUB>_HELP`.
Pure rendering (turn merging, `--after`, windowing, Markdown file, search passages) is
separate from fetching so it is testable without a client.

### 4. Dispatcher, registration, docs

Copy the chat dispatcher shape. Register in `cli.ts` (not in `COMMAND_HELP`); update
`DESCRIPTION`, `TOP_HELP` and its count, the flag-declarations test, README (status table,
contents, a Meet section), and `docs/shared-client-onboarding.md` (a new API and a sensitive
scope).

### 5. Tests

Address parsing; filter construction; record choice; turn merging; `--after` and windows;
clock-time resolution; speaker naming and disambiguation; partial/empty states; Markdown file
shape; search passages; participants ordering and presence; the scope pre-check; error
classification; and each handler end-to-end against recorded-shape fixtures with a stubbed
client.

## Validation

**Build:**

- [x] `bun run lint`, `bun run format:check`, `bun run typecheck`, `bun run build`,
      `bun run test` all pass.

**Owner live checks (step 0):**

- [ ] `auth setup` enables only the Meet API and leaves accounts signed in.
- [ ] A pre-existing account gets `SCOPE_MISSING` with the setup and re-consent commands.
- [ ] After re-consent, `doctor` shows a passing `meet` row.
- [ ] `meet records` lists organized meetings newest first with codes and transcript states;
      `--since D --until D` returns only day D; `--code` and `--event` narrow correctly.
- [ ] `meet transcript` names speakers, merges turns, and its `doc` matches the Docs file;
      `--raw` and `--json-out` show the documented entry fields.
- [ ] The in-progress answer is recorded in `specs/commands/meet-read.md`'s upstream table:
      whether entries are readable while `STARTED`, whether they list incrementally, and how
      the state moves after the meeting ends.
- [ ] Participant (non-organizer) visibility recorded for `list` and for `get` by name.
- [ ] Consumer-account behavior recorded.
- [ ] `meet participants --sessions` and `meet recordings` match the meeting.

## Risks / unknowns

- **Live transcripts may not be served.** If entries appear only after `ENDED`, the service
  still beats the Docs file to the transcript, but not during the meeting. The code handles
  both: an empty `STARTED` transcript reads "no entries yet", not "nothing was said".
- **The organizer-only list** is the biggest product limit. An attendee cannot find someone
  else's meeting by code. Every empty result says so; nothing works around it.
- **A new scope** means every existing account re-consents once before any `meet` command
  works, and `doctor` reports `meet` failing until it does — the same cost Chat imposed.
- **Record ids versus codes.** Codes are recognized by their three-four-three letter shape; a
  record id that happened to have that shape would be read as a code. Record ids observed in
  Google's docs do not; confirm in step 7.
- **Every `transcript` call re-reads all entries** (no filter on the entries list, 100 per
  page). Following a long live meeting costs one page per 100 entries per call.
- **`records` costs one transcripts call per row**, and `--fields` adds one per row per field;
  the default limit is 10 for that reason.

## Notes

- Built without a live account. Every response shape comes from Google's REST reference and
  guides, read 2026-12-25, and from `googleapis` 182's `meet_v2` types, which agree.
- **The organizer rule is narrower than "organizer or host".** Google's conferences guide says
  `list` returns only conferences where the caller is the meeting organizer, while `get` (by
  record name) works for a space owner or participant. Hosts are not mentioned.
- **Nothing in Google's docs promises entries during the meeting.** The artifacts guide says
  Meet saves artifacts "after a conference ends" and that a transcript id exists "once the
  transcript data is generated". The transcript resource's `STARTED` state ("an active
  transcript session has begun") is the only hint that a transcript is visible mid-meeting.
- **Deviations from the issue-thread design**, each for a repo convention: default output has
  no times (issue #158 asks for that); `--format markdown|jsonl` became `--out` (Markdown, as
  `docs read --out`) plus `--json-out` (the export contract forbids `--format`); `--since` with
  an entry id became `--after <entry>` (a range flag takes times only; `chat wait` uses
  `--after` for its cursor); recordings and participant counts on `records` moved behind
  `--fields` (one call per row each, and the four-column default); `--transcript <n>` takes a
  transcript id, and by default all transcripts of a record are merged.

- **Closeout.** PR 169 merged with this plan `in-progress`, held until the live checks ran.
  They ran on 2026-12-25 against a real account, and the feature shipped in v0.42.0. The
  closeout landed afterwards, with the specops v2.1.0 update.
- **Live validation, 2026-12-25 (real account).** Confirmed: conference records listed;
  lookup by meeting code; a 344-turn transcript with speakers named and times; participants;
  recordings. The live boxes above stay unchecked where the run covered only part of a box
  or none of it: `auth setup` and the pre-consent `SCOPE_MISSING`, the `doctor` row, the
  `--since/--until` day filter and `--event`, `doc` against the Docs file, `--raw` and
  `--json-out`, `--sessions`, non-organizer visibility and a consumer account were not
  reported.
- **Still untested: reading a transcript while the meeting is in progress.** The spec's upstream
  row for entries during `STARTED` stays "Not documented either way. Verify live."; the
  command is built to be right either way (an empty live transcript reads "no entries yet").

## Follow-ups

- Tracked as: the in-progress transcript check (step 8), to be run in a meeting the account
  organizes; its answer goes into `specs/commands/meet-read.md`'s upstream table.

- Tracked as: smart notes (`conferenceRecords.smartNotes`) as a `meet notes` read, if wanted.
- Tracked as: a `meet watch` that streams new entries of a live transcript, if step 8 shows
  entries arrive incrementally. `transcript --after` covers polling until then.
