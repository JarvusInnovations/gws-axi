---
status: done
depends: [sheets-charts-read]
specs:
  - specs/commands/sheets-charts-write.md
  - specs/commands/sheets-charts.md
issues: [138]
pr: 170
---

# Plan: Sheets charts, the write side (`chart-add`, `chart-update`, `chart-move`, `chart-remove`)

## Scope

The write half of issue 138: four `sheets` verbs that create, change, move and delete charts,
each confirmed by reading the chart back with the read side's code. Flags write the basic and
pie kinds in the words `sheets charts` prints; `--spec` writes any kind from a raw `ChartSpec`
file. Read-side changes: the read-only help lines go, and the detail view gains
`--json-out[=<path>]` writing `{chartId, position, spec}` for the `--spec` round trip.

**Out of scope:** styling by flag, charts in Docs and Slides, rendering a chart to an image.

## Implements

- `specs/commands/sheets-charts-write.md` — the four verbs.
- `specs/commands/sheets-charts.md` — § Changes to the read side: help lines and `--json-out`.

## Approach

1. Probe every row of the spec's upstream table on a scratch spreadsheet and correct the spec
   where the API differs, before building.
2. `src/commands/sheets/chart-spec.ts`: pure helpers — `--type` words to a kind, range parsing
   and the size check over `GridRange`s, building a spec from flags, applying an update to a
   current spec (bar axis swap, combo series types), `--spec` file validation, the default
   anchor, and the request bodies.
3. `src/commands/sheets/chart-write.ts`: the four handlers and their help, sharing one
   resolve → build → dry run → `batchUpdate` → read back path. The detail rendering in
   `charts.ts` is factored so the writes print the read side's chart block.
4. `charts.ts`: `--json-out` on the detail (`writeExport` with a record label), help lines
   naming the write verbs.
5. Dispatcher entries, `sheets --help`, README, `.claude/CLAUDE.md` status.
6. Live checks on one test spreadsheet left in place for the owner.

## Validation

- [x] `bun run lint`, `format:check`, `typecheck`, `build`, `test` pass (as `ci.yml` runs them).
- [x] Mocked-client tests for every flag, every `VALIDATION_ERROR` case in the spec's table,
      `TAB_NOT_FOUND`, `CHART_NOT_FOUND`, `WRITE_UNCONFIRMED`, `confirmed: false`, the dry run
      of each verb, `unchanged` on update and move, the chart-sheet deletes on move and
      remove, the backup file, and `--json-out` on the read side.
- [x] Live: every row of the upstream table observed and its status updated in the spec.
- [x] Live: each flag-writable type added, a donut, a `--spec` chart of a kind the flags cannot
      write, `--new-sheet` with and without a title, each confirmed with `sheets charts`.
- [x] Live: update (title, series, type within a family) and the cross-family refusal.
- [x] Live: move (anchor, size, to a new sheet and back), remove (an overlaid chart and a
      chart-sheet chart), a dry run, and the size-mismatch check.
- [x] No new scope (`src/auth/scopes.ts` unchanged).

## Risks / unknowns

- Kinds other than basic and pie are written only through `--spec`; their validation is
  Google's.

## Notes

- **Probes (2026-12-25)** on a scratch spreadsheet, before building. Two upstream rows were
  wrong and changed the spec: deleting a chart sheet's chart (or moving it off) leaves the
  empty chart sheet behind, so `chart-remove` and `chart-move` send `deleteSheet` in the same
  batch; and a series of the wrong length is accepted silently (only too-wide is a 400), so the
  local size check is the only guard. A titled new chart sheet is one batch: an unused gid in
  `position.sheetId` (a oneof with `newSheet`) plus `updateSheetProperties`; a title collision
  fails the whole batch atomically.
- **Also observed**: combo series need a `type` (400 otherwise); a bar's series axis is
  `BOTTOM_AXIS`; an overlay with no size gets 600x371; `updateChartSpec` clears omitted fields
  and refuses a spec with no kind.
- **Spec clarifications made while building**: `--new-sheet[=<title>]` takes its title with
  `=` (the parser's optional-value grammar, now with `optionalValue` naming the value); the
  round-trip file is the read side's `--json-out`, not `--json` on stdout; a 403 is the shared
  `FORBIDDEN`; `chart-move --size` alone resizes; `--headers` on a pie is refused;
  `chart-remove` writes a backup and prints the undo; `chart-add` gets `WRITE_UNCONFIRMED`;
  these are the first `sheets` writes with `--dry-run`.
- **Live run**: every flag-writable type, a donut, a `--spec` histogram, `--new-sheet` with and
  without a title, update (title, series, column ↔ stacked column ↔ bar with axis titles
  following, pie → donut, `--spec` from `--json-out`), the cross-family refusal, move (anchor,
  size, unchanged, to a titled chart sheet and back with the sheet deleted), remove (overlay
  and chart-sheet chart, then a restore from the backup), dry runs and both size checks. The
  scratch spreadsheet was left with representative charts for review.
- **Not verified live**: the 403 path (no read-only spreadsheet was available without touching
  other files); covered by a mocked test.
- **Docs audit** (owner's request for the release): README, `docs/design.md`,
  `.claude/CLAUDE.md`, top-level help and the npm description were brought up to date with
  everything merged since v0.41.0.

## Follow-ups

None.
