---
status: accepted
date: 2026-12-25
supersedes: []
superseded_by:
governs:
  - specs/commands/meet-read.md
---

# 0007: Meet transcripts are read from the API's structured entries, not the Docs file

Written after the fact, on 2026-12-25, from `specs/commands/meet-read.md` (§ Summary and
§ Principles), `plans/meet-read.md` and the body of PR 169, which merged on 2026-12-25.
Decided by the project owner.

## Question

Where should `meet transcript` get the words: from the Meet API's transcript entries, or from
the transcript document Meet saves to the organizer's Drive?

## Constraints

- The point of the service is speed and fidelity on transcripts (issue 158).
- The Docs transcript can take a while to appear and sometimes does not appear at all.
- The API's entries are the same speech, each attributed to a participant and timestamped.
- Whether entries are served while transcription is still running is not documented.

## Options

### A: The Meet API's structured transcript entries

- **Buys:** The transcript sooner, even when the Doc never appears; speakers and times as data,
  so turns, time windows, search and a resume cursor need no parsing.
- **Costs:** A new scope and API ([0006](0006-meet-read-scope.md)); the entries list has no
  filter, so each call re-reads every entry; records and entries are deleted 30 days after the
  conference.

### B: Read the Docs transcript from Drive

- **Buys:** No new scope; `docs read` already does it; the file lasts as long as the organizer
  keeps it.
- **Costs:** Slower, sometimes missing, and speakers and times are text to parse rather than
  fields.

## Choice

A. Speed and fidelity are the reason for the service, and only the entries give both. The costs
we accept are the new scope, a full re-read on each call, and the 30-day window; the Docs file
stays one command away, named in `help[]`, for anything older.

- B lost because it is the slow, sometimes-absent source the service exists to beat.

## Revisit if

- Google stops serving transcript entries, or starts deleting them before the Docs file
  appears.
- A use needs transcripts older than the 30-day retention as a matter of course.
