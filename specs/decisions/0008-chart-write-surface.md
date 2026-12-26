---
status: accepted
date: 2026-12-25
supersedes: []
superseded_by:
governs:
  - specs/commands/sheets-charts-write.md
---

# 0008: Chart writes take flags for the common types and a raw spec file for the rest

Written after the fact, on 2026-12-25, from `specs/commands/sheets-charts-write.md`,
`plans/sheets-charts-write.md` and the body of PR 170, which merged on 2026-12-25. Decided by
the project owner.

## Question

How much of the Sheets chart API should the chart write verbs expose as flags, and how does a
caller reach the rest?

## Constraints

- An agent that has just written a table should chart it in one command.
- The read side (`sheets charts`) already prints charts in plain words: a type, a domain range,
  series ranges, titles.
- A `ChartSpec` is a large nested object with many chart kinds and styling options; a chart
  request is something an agent cannot check by eye.
- Google accepts some bad requests silently (a series of the wrong length), and `updateChartSpec`
  clears whatever it is not sent.

## Options

### A: Flags for the whole chart API, every kind and styling option

- **Buys:** Everything reachable without writing JSON.
- **Costs:** A very large flag surface to build, document and keep in step with Google, most of
  it rarely used, and flags that no longer match what the read side prints.

### B: Flags for the common types in the read side's own words, and `--spec <file.json>` for everything else

- **Buys:** The common case is one command copied from a listing. Every other kind and all
  styling stays reachable, and `sheets charts --json-out` writes the file `--spec` takes, so the
  round trip is read, edit, write.
- **Costs:** Uncommon kinds and styling need a JSON file, which Google validates rather than
  the CLI.

### C: A raw spec file only

- **Buys:** The smallest surface; nothing to keep in step.
- **Costs:** Even a simple column chart needs a hand-built nested object.

## Choice

B, with two safeguards on every verb: each write is read back with the read side's code, so the
command reports what the spreadsheet holds rather than what was asked for; and `--dry-run`
prints the request body first, because a nested chart request cannot be checked by eye. These
are the first `sheets` writes with a dry run. The costs we accept are that the flag set covers
basic and pie charts only, that `--spec` files get only light local checks, and that every
write costs a read-back call.

- A lost because it buys rare cases at the price of a surface too large to keep correct, and
  `--spec` already reaches them.
- C lost because it makes the common case as hard as the rare one.

Rendering a chart to an image, so an agent can see what it drew, was left out of these verbs
and is tracked in issue 171; no record is written for it, because the routes are untested and
nothing has been decided.

## Revisit if

- Callers use `--spec` for the same kind or styling option often enough that it should be a
  flag.
- The read side starts decoding another chart kind in plain words, so the write side can take
  the same words.
