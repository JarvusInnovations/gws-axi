---
status: in-progress
depends: [sheets-tabs]
specs:
  - specs/commands/sheets-charts.md
  - specs/commands/sheets-tabs.md
  - specs/commands/sheets-read.md
issues: [138]
---

# Plan: Sheets charts, the read side (`sheets charts`)

## Scope

The read half of issue 138: `sheets charts <id> [--tab <tab>]` lists every chart (kind,
host tab, anchor, tab-qualified source ranges) and `sheets charts <id> <chart-id>` details one
(series with header text, axes, legend, stacking, position). Discovery from the existing
reads: a `charts` count column on `sheets tabs` when any grid tab has a chart, and one
`sheets read` help line when the tab read has charts.

**Out of scope:** any chart write (`addChart`, `updateChartSpec`, moving, deleting). Issue 138
stays open for it. Chart styling and the non-basic kinds' settings.

## Implements

- `specs/commands/sheets-charts.md` — the whole command.
- `specs/commands/sheets-tabs.md` — the conditional `charts` column and help line.
- `specs/commands/sheets-read.md` — `charts(chartId)` in the metadata mask and the help line.

## Approach

1. Probe on a throwaway spreadsheet: an embedded stacked column chart with a header row and
   axis titles, a donut overlaid on one tab reading another, and a chart sheet whose line
   chart has a two-range domain and series. Record what `spreadsheets.get` returns.
2. `src/commands/sheets/charts.ts`: one masked `spreadsheets.get`
   (`charts(chartId,position,spec)`), pure helpers for kind/type words, `GridRange` → A1, the
   domain/series list (a generic walk for `ChartData` in undecoded kinds), header ranges;
   the detail view's one `values.batchGet` for header cells, best-effort.
3. `tabs.ts`: factor `fetchSheets` into `getSpreadsheet` + `sheetState` (reused by charts),
   add `charts(chartId)` to its mask and the optional column to `renderSheetList`.
4. `read.ts`: `charts(chartId)` in the metadata mask; `tabChartsLine`.
5. Dispatcher entry placed away from the concurrent comment-writes edits; README; CLAUDE.md.
6. Delete the source tab of the donut on the probe file and read it again.

## Validation

- [ ] `bun run lint`, `format:check`, `typecheck`, `build`, `test` pass (as `ci.yml` runs them).
- [ ] Mocked-client tests: no charts, embedded basic chart with header row, pie chart, chart
      sheet, an undecoded kind, multi-range series, `--tab` filter, unknown chart id, a deleted
      source sheet (both shapes), header read failure, `sheets tabs` column on/off,
      `sheets read` help line on/off.
- [ ] Live: listing and all three details against the probe file match the charts created.
- [ ] Live: `sheets tabs` shows the `charts` column; `sheets read --tab Data` shows the line.
- [ ] Live: after deleting the donut's source tab the chart is listed with `source: none`.
- [ ] No new scope (`src/auth/scopes.ts` unchanged; `spreadsheets` covers both calls).

## Risks / unknowns

- The other chart kinds were not created live; their ranges are found by walking the spec,
  which is documented but unobserved.

## Notes

## Follow-ups
