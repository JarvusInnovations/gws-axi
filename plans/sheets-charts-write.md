---
status: in-progress
depends: [sheets-charts-read]
specs:
  - specs/commands/sheets-charts-write.md
  - specs/commands/sheets-charts.md
issues: [138]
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

- [ ] `bun run lint`, `format:check`, `typecheck`, `build`, `test` pass (as `ci.yml` runs them).
- [ ] Mocked-client tests for every flag, every `VALIDATION_ERROR` case in the spec's table,
      `TAB_NOT_FOUND`, `CHART_NOT_FOUND`, `WRITE_UNCONFIRMED`, `confirmed: false`, the dry run
      of each verb, `unchanged` on update and move, the chart-sheet deletes on move and
      remove, the backup file, and `--json-out` on the read side.
- [ ] Live: every row of the upstream table observed and its status updated in the spec.
- [ ] Live: each flag-writable type added, a donut, a `--spec` chart of a kind the flags cannot
      write, `--new-sheet` with and without a title, each confirmed with `sheets charts`.
- [ ] Live: update (title, series, type within a family) and the cross-family refusal.
- [ ] Live: move (anchor, size, to a new sheet and back), remove (an overlaid chart and a
      chart-sheet chart), a dry run, and the size-mismatch check.
- [ ] No new scope (`src/auth/scopes.ts` unchanged).

## Risks / unknowns

- Kinds other than basic and pie are written only through `--spec`; their validation is
  Google's.

## Notes

## Follow-ups
