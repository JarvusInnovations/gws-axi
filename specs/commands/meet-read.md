# Command group: meet reads (`records`, `transcript`, `search`, `participants`, `recordings`)

## Summary

Reads Google Meet through the Meet REST API (v2) under ordinary user OAuth: find a meeting's
conference records, read its transcript with speakers resolved, search a transcript, list who
attended and for how long, and point at its recordings. Every command is a read; the service
has no writes.

The point of the service is speed and fidelity on transcripts. The Docs transcript Meet saves
to the organizer's Drive can take a while to appear, and sometimes does not appear at all. The
structured transcript entries the API serves are the same speech, speaker-attributed and
timestamped, and are the source this service reads (why:
[0007](../decisions/0007-meet-transcripts-from-structured-entries.md)). A transcript is rendered for an agent to
read and quote: compact by default, with times and full-resolution timestamps on request, and
the whole of it in a file when it is too long for one turn (issue #158).

## Upstream behavior relied on

Each row is a fact about Google's side this spec depends on. "Documented" rows cite Google's
reference as read on 2026-12-25; "verify live" rows are load-bearing assumptions the
implementing plan's step-0 checks must confirm against real data. If one is false, this spec
is amended first.

| Fact | Status |
| --- | --- |
| `conferenceRecords.list` returns only conferences where the caller is the **meeting organizer**; `get` works for a space owner or participant | **Documented** (conferences guide). Verify live: what a participant who is not the organizer sees from `list` and from `get` by name |
| `conferenceRecords.list` filters on `space.meeting_code`, `space.name`, `start_time`, `end_time`, EBNF (`start_time>="…Z" AND start_time<="…Z"`, `end_time IS NULL`); default 25, max 100 per page; ordered by `startTime` descending | **Documented** |
| A conference record, its participants and its transcript entries are deleted 30 days after the conference ends; the record carries `expireTime` | **Documented** |
| `endTime` is unset while a conference is ongoing | **Documented** |
| A transcript has `state` `STARTED` (session active), `ENDED` (session over, Docs file not yet generated), or `FILE_GENERATED`; `docsDestination.document` is the Docs document id once generated | **Documented** |
| A record may hold several transcripts: each transcription session gets its own id | **Documented** |
| Transcript entries list in `startTime` ascending; default 10, max 100 per page; no filter | **Documented** |
| A transcript entry carries `name`, `participant` (`conferenceRecords/{r}/participants/{p}`), `text` (up to 10,000 words), `languageCode`, `startTime`, `endTime` | **Documented** |
| Entries are readable **while transcription is still running** (`STARTED`), and grow as the meeting goes on | **Not documented either way. Verify live.** Google's guides describe artifacts as saved after the conference ends and say a transcript ID is available "once the transcript data is generated" |
| Participants carry exactly one of `signedinUser{user,displayName}`, `anonymousUser{displayName}`, `phoneUser{displayName}`, plus `earliestStartTime` and `latestEndTime` (unset while present); default 100, max 250 per page | **Documented** |
| Participant sessions carry `startTime` and `endTime` (unset while connected) | **Documented** |
| `spaces.get` accepts `spaces/{meetingCode}` and returns `meetingCode`, under `meetings.space.readonly` | **Documented** |
| A recording carries `state` and `driveDestination{file,exportUri}` | **Documented** |
| Speaker attribution follows the participant: a person who is not signed in is attributed under the name they typed, and one who dialed in under a partially redacted phone number | **Documented** (participants guide) |
| A consumer (`@gmail.com`) account can read Meet records | **Unknown. Verify live.** Transcription itself is a feature of particular Workspace editions |

## Scope and API

- Scope: `https://www.googleapis.com/auth/meetings.space.readonly` — the `meet` service's
  representative scope. Google classifies it **sensitive** (not restricted). It reads metadata
  and artifacts of any meeting space the user has access to. Why this scope:
  [0006](../decisions/0006-meet-read-scope.md).
- API: `meet.googleapis.com`, a `REQUIRED_APIS` entry. Adding it makes a completed
  `apis_enabled` setup step stale ([architecture.md § Auth model](../architecture.md#auth-model)),
  so `gws-axi auth setup` enables it and nothing else, leaving every account signed in.
- An account that signed in before this service existed lacks the scope. Every `meet` command
  checks the stored grant **before any network call** and fails with `SCOPE_MISSING`, whose
  suggestions are, in order: `gws-axi auth setup` (owned installs only — it enables the Meet API
  if it is missing), then `gws-axi auth login --account <email> --no-wait` followed by
  `--wait` in a separate turn. A joined install is told to ask its distributor to enable the
  API instead of `auth setup`.
- `doctor` probes Meet with a live one-record list call per account.

## Addressing a meeting

`transcript`, `search`, `participants` and `recordings` take one `<meeting>`:

- A **conference record id** — `conferenceRecords/abc123` or the bare id. Names exactly one
  conference.
- A **meeting code** — three, four and three lowercase letters joined by dashes
  (`abc-mnop-xyz`), or a Meet URL containing one (`https://meet.google.com/abc-mnop-xyz`).
  Names a meeting space, which holds one conference record per time the meeting was held.
- `--event <id>` in place of the positional: a Calendar event (on `--calendar`, default
  `primary`) whose join link is resolved through the same chain as `calendar get`
  (`conferenceData` video entry point, then `hangoutLink`, then a scraped link). The link must
  be Google Meet; anything else is `NOT_A_MEET_EVENT`, naming the provider.
- Passing both a positional and `--event` is a `VALIDATION_ERROR`; `--calendar` without
  `--event` is too.

When a code or event names several conference records, one is chosen and the choice is said:

- An event that is a single occurrence (it has no `recurrence` of its own — a one-off event or
  one instance of a series) chooses the latest record that **started within an hour of the
  event's window** (`[start − 1h, end + 1h)`). If none did, the latest record overall, with a
  `note` saying no record matched the event's time.
- Otherwise (a code, or a series' master event) the **latest** record.
- When there was a choice, the header carries `chosen: <rule>` (`latest of N` ·
  `nearest the event`), and an `other_records[N]{id,start,duration}` block lists up to five
  others, newest first, with a `help[]` line to pass a record id to read a different one. A
  record named by id, or a code with one record, carries neither.

No visible record for a code or event is `RECORD_NOT_FOUND`, whose message states the organizer
rule and the 30-day retention (see [Visibility](#visibility)).

## Visibility

The single largest limit of this service, stated wherever it can explain an empty result:

- **Listing shows only meetings the account organized.** Someone else's meeting does not
  appear in `meet records`, and its code resolves to nothing, even when the account attended.
- **Records last 30 days** after the conference ends. Older meetings are gone from the API.
- **A transcript exists only if someone turned on transcription** in the meeting.
- **Speakers are only as good as sign-in.** Guests who are not signed in appear under the name
  they typed; phone participants as a redacted number.

Each empty or not-found result names, as next steps: another authenticated account that may be
the organizer (`--account <email>`, listing the other accounts the store holds), and the Docs
transcript, which the organizer's Drive receives and may share with attendees
(`gws-axi drive search Transcript`).

## `meet records`

`gws-axi meet records [--since <when>] [--until <when>] [--code <code|url>] [--event <id>] [--calendar <id>] [--live] [--limit <n>] [--fields <list>]`

Lists conference records the account can see, newest first.

```
account: alice@example.com
count: 3 (more exist)
range: 2026-12-01T00:00:00-05:00 → 2026-12-08T00:00:00-05:00
records[3]{id,code,start,duration,transcript}:
  r-7f3a,abc-mnop-xyz,2026-12-07T14:00:12-05:00,in progress,started
  r-6c21,abc-mnop-xyz,2026-12-04T14:01:40-05:00,52m,file_generated
  r-5b10,qrs-tuvw-xyz,2026-12-02T10:30:03-05:00,1h 04m,none
```

- **Five default columns.** `code` is the fifth: the Meet API holds no meeting title, so the
  code is the only thing that tells two rows' meetings apart and ties a record back to its
  Calendar event. Under `--code` or `--event` every row has the same code, so the column moves
  to the header (`code: abc-mnop-xyz`) and four remain.
- `duration` is `end − start` as `1h 04m` / `52m` / `<1m`; for a conference still running it
  is `in progress`.
- `transcript` is the latest transcript's state, lowercased (`started`, `ended`,
  `file_generated`), or `none`. When a record holds more than one transcript, the count follows:
  `ended (2)`. When any row is `started`, a help line explains the states: `started` means
  transcription is running and what exists is partial; `ended` means entries are final and the
  Docs file is not generated yet. The command's `--help` explains them always.
- `--fields` adds `end`, `recording` (state of the latest recording, or `none`), `participants`
  (count), and `space` (the space id). Each costs one more call per row, which is why none is
  a default.
- `--since` / `--until` are range flags on the record's **start**, under
  [conventions.md § Time ranges](../api/conventions.md#time-ranges). The upper edge is sent as
  `start_time<=` the millisecond before it, since `<=` is the documented operator.
- `--code` takes a code or a Meet URL. `--event` resolves an event to its code as in
  [Addressing](#addressing-a-meeting) and lists every record of that code (a recurring meeting
  has many); the header carries `event: <id>`. The two are exclusive.
- `--live` keeps only conferences still in progress (`end_time IS NULL`).
- `--limit` defaults to 10, maximum 100. The list call pages until the limit; when more exist
  the count says `(more exist)` and a help line suggests `--until <oldest start shown>` to page
  back.
- A column whose per-row lookup failed renders `unknown (<CODE>)`, never `none`: `none` is a
  statement about the meeting, and the tool has no basis for it.
- **The empty result** is `records: no conference records visible to <account>` plus the window
  or code, followed by a `note` with the [Visibility](#visibility) limits and the next steps
  listed there.

## `meet transcript`

`gws-axi meet transcript <meeting> | --event <id> [--calendar <id>] [--transcript <id>] [--since <when>] [--until <when>] [--after <entry>] [--times] [--raw] [--limit <n>] [--full] [--out <path>] [--json-out[=<path>]]`

Reads a conference's transcript entries and renders them with speakers named.

```
account: alice@example.com
record:
  id: r-6c21
  code: abc-mnop-xyz
  start: "2026-12-04T14:01:40-05:00"
  end: "2026-12-04T14:53:55-05:00"
  expires: "2027-01-03T14:53:55-05:00"
chosen: latest of 3
transcripts[1]{id,state,start,doc}:
  t-01,file_generated,2026-12-04T14:02:05-05:00,1AbCdEfGhIjK
count: 41 of 41 turns (117 entries)
last_entry: t-01/e-117
turns[41]{speaker,text}:
  Alex Rivera,"Okay, let's start with the feed outage."
  Sam Okafor,"It came back around noon. The parser choked on a new field."
speakers[2]{participant,name,kind,words}:
  p-1,Alex Rivera,signed_in,812
  p-2,Sam Okafor,signed_in,1033
help[…]
```

### Selection

- **All transcripts of the record, merged in time order.** Turning transcription off and on
  starts a new transcript; a reader asking for "the meeting's transcript" means all of it.
  `--transcript <id>` narrows to one. The `transcripts[N]` legend always lists every one.
- `--since` / `--until` keep entries whose start falls in the window. They are range flags with
  one addition: a bare clock time (`14:05`, `14:05:30`) resolves to that local time **on the
  day the conference started**. The window is echoed as `range:`.
- `--after <entry>` keeps only entries after that one in the merged order. It takes the
  `last_entry` value a previous call printed (`<transcript>/<entry>`), a full entry resource
  name, or a bare entry id. An entry not in the record is `ENTRY_NOT_FOUND`. This is the one
  mechanism both for paging a long transcript and for following a meeting in progress.

### Rendering

- **Default: turns, no times** (issue #158: token-efficient by default).
  `turns[N]{speaker,text}`. A turn is consecutive entries by the same participant, their text
  joined with a space.
- `--times` adds a `time` column first: the turn's start as local wall-clock `HH:MM:SS`, with
  the day and offset stated once in the summary (`times: local, 2026-12-04, UTC-05:00`). A turn
  on a later day than the conference start carries its date.
- `--raw` renders one row per entry, unmerged, at the highest resolution the API offers:
  `entries[N]{entry,start,end,speaker,text}`, start and end in local-offset ISO **with
  milliseconds**. The upstream timestamp strings are kept verbatim in `--json-out`.
- Entry text is never truncated: a transcript is read to be quoted. The cap is on rows.
- `--limit` defaults to 200 rows (turns, or entries under `--raw`). When rows were cut,
  `count` says `200 of 512 turns`, and `help[]` gives the `--after <last_entry>` command that
  continues, plus `--out` and `--full`. `--full` lifts the cap.
- `last_entry` is always printed when any entry was rendered: the last one shown.
- `speakers[N]{participant,name,kind,words}` is a legend of everyone in the rendered rows.
  `kind` is `signed_in`, `anonymous` or `phone`; `words` counts words in the rendered rows.
  Two participants with the same display name render as `Name (1)`, `Name (2)` in rows, in
  order of first join, and the legend tells them apart by id.
- A speaker the participants list cannot name renders as `participants/<id>`, never blank;
  the summary then carries `unresolved: <n>`.

### Partial and empty

- **A transcript still running is partial, and says so.** When the selected transcripts
  include one in state `STARTED`, or the conference has no end time, the summary carries
  `status: live — transcription is still running; this is what exists so far`, and `help[]`
  leads with the `--after <last_entry>` command that fetches what was said since.
- A running transcript with **no entries yet** is not "nothing was said": the response is
  `turns: no entries yet` with a `note` that the API may not serve entries until transcription
  ends (this is the open question in the upstream table), and the `--after`/re-run command.
- An ended transcript with no entries renders `turns: no transcript entries` and points at the
  Docs file when one exists.
- A record with **no transcript at all** renders `transcripts: none — transcription was not
  turned on for this conference` (exit 0: an observed absence), with `help[]` naming
  `meet recordings` and `meet participants` for the same record.
- `--after` with nothing newer renders `turns: no new entries after <entry>` with the same
  `--after` command to try again.

### Files

- `--out <path>` writes the whole selection (the `--limit` cap does not apply) as a Markdown
  transcript, as `docs read --out` writes a document: a header (code, record, start and end,
  transcripts with their Docs ids, speakers, and the live status when partial), then one
  paragraph per turn, `**Speaker** (HH:MM:SS)` and the text. Times are always included in the
  file. A path that is a directory gets `<code>-<record>.md` inside it. stdout then carries
  only the header blocks, the speakers legend and `saved: <path> (<turns> turns, <entries>
  entries, <span>)` — no rows, so a long transcript never lands in the caller's context.
- `--json-out[=<path>]` writes the whole selection as JSON under the
  [Export files](../api/conventions.md#export-files) contract — `columns` and one row per
  entry (`transcript`, `entry`, `start`, `end`, `participant`, `speaker`, `kind`,
  `language`, `text`), timestamps as upstream sent them — beside the normal preview.
- `--out` and `--json-out` together are a `VALIDATION_ERROR`; run the command once per file.

### help[]

The Docs transcript when generated (`gws-axi docs read <doc>`), the `--after` continuation,
`--times` when absent, `meet search <record> <text>`, and the other-records line.

## `meet search`

`gws-axi meet search <meeting> <text…> | --event <id> <text…> [--calendar <id>] [--speaker <name>] [--context <n>] [--since <when>] [--until <when>] [--limit <n>]`

Finds transcript entries containing every word of `<text>`, case-insensitively, and returns
each with surrounding entries.

```
account: alice@example.com
record:
  id: r-6c21
  code: abc-mnop-xyz
  start: "2026-12-04T14:01:40-05:00"
  end: "2026-12-04T14:53:55-05:00"
hits: 2 in 2 passages
lines[10]{time,speaker,text,hit}:
  14:18:02,Sam Okafor,The parser choked on a new field.,
  14:18:09,Alex Rivera,Which field?,✓
```

- Matching is per entry: every word must appear in one entry's text. `--speaker <name>` keeps
  hits whose speaker's display name contains the text.
- `--context <n>` entries before and after each hit (default 2, max 20). Overlapping passages
  merge. `hit` is `✓` on matching rows.
- `time` is local wall-clock as under `transcript --times`, with the day stated once.
- `--limit` caps hits (default 20, max 200); the count says when more matched.
- `help[]` gives, for the first hit, the `meet transcript <record> --since <t−2m> --until
  <t+3m> --times` command that reads more around it.
- No hit is `lines: no entries matched "<text>"` with the entry count searched; a live
  transcript carries the same partial `status` as `transcript`.

## `meet participants`

`gws-axi meet participants <meeting> | --event <id> [--calendar <id>] [--sessions]`

```
account: alice@example.com
record: …
count: 3 (signed_in 2, anonymous 1)
participants[3]{name,kind,joined,left}:
  Alex Rivera,signed_in,2026-12-04T14:01:40-05:00,2026-12-04T14:53:55-05:00
```

- Ordered by first join, earliest first. `left` is the last time they left, or `in meeting`.
- `--sessions` reads each participant's sessions (one call per participant, which is why it is
  opt-in), adds a `present` column — the sum of their sessions, with open sessions counted to
  now and marked `+` — and a `sessions[N]{name,joined,left,duration}` block.
- A `note` states the attribution limit: anonymous names are typed by the guest, phone
  participants are a redacted number.
- Empty is `participants: no participants recorded`.

## `meet recordings`

`gws-axi meet recordings <meeting> | --event <id> [--calendar <id>]`

```
recordings[1]{id,state,start,file}:
  rec-01,file_generated,2026-12-04T14:02:00-05:00,1ZyXwVuTsRqP
```

- `file` is the Drive file id (`driveDestination.file`) once generated; `help[]` names
  `gws-axi drive get <file>`. Empty is `recordings: none — the conference was not recorded`.

## Errors

| Code | When | Suggestions lead with |
| --- | --- | --- |
| `SCOPE_MISSING` | The stored grant lacks `meetings.space.readonly` (checked before any call), or Google says the scope is insufficient | `auth setup` (owned installs), then `auth login --account <email> --no-wait` |
| `API_NOT_ENABLED` | The Meet API is not enabled on the project | `auth setup` for an owned install; the distributor for a joined one |
| `RECORD_NOT_FOUND` | A record id is unknown or expired, or a code/event has no visible record | `meet records`, the organizer rule, the 30-day retention, other accounts |
| `NOT_A_MEET_EVENT` | `--event` resolves to no join link, or one that is not Google Meet | `calendar get <id>` to see its conferencing |
| `EVENT_NOT_FOUND` | `--event` names no event on `--calendar` | `calendar events`, `--calendar <id>` |
| `TRANSCRIPT_NOT_FOUND` | `--transcript` names a transcript not in the record | the record's transcript ids |
| `ENTRY_NOT_FOUND` | `--after` names an entry not in the selection | re-run without `--after` |

A 403 that is neither a scope nor an API problem, on a record the account named, is
`RECORD_NOT_FOUND` with the organizer rule in its message: a participant who did not organize
the meeting is the common cause.

## Principles

**Inherited:**

- [surface-completeness-limits](../principles.md#surface-completeness-limits) — the organizer
  rule, 30-day retention, transcription being opt-in, live transcripts as partial, and
  unresolved speakers are each stated in the output they affect.
- [minimal-default-schemas](../principles.md#minimal-default-schemas) — turns without times by
  default; times, raw entries, sessions and per-row extras are opt-in.
- [preview-to-stdout-full-data-to-a-file](../principles.md#preview-to-stdout-full-data-to-a-file) —
  `--json-out` carries every entry; `--out` keeps a long transcript out of the context window.
- [ids-are-first-class](../principles.md#ids-are-first-class) — record, transcript, entry,
  participant, Docs and Drive ids are never truncated and are echoed into `help[]`.
- [read-only-stays-read-only](../principles.md#read-only-stays-read-only) — nothing here
  writes; the scope cannot.
- [canonical-empty-list-shape](../principles.md#canonical-empty-list-shape).

**Local:**

- **A live transcript is a partial result, never a whole one.** Whatever the API serves before
  transcription ends is rendered, labelled partial, with the exact command that continues it.

  > **Why:** the reason to read the API instead of the Docs file is to have the transcript
  > sooner, possibly during the meeting. Whether entries are served before the transcript ends
  > is undocumented, so the command is built to be right either way: an empty live transcript
  > is "nothing yet", a partial one is labelled, and the cursor makes a second call cheap.
