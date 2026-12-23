---
status: done
depends: [sheets-tabs]
specs:
  - specs/commands/sheets-charts.md
  - specs/commands/sheets-tabs.md
  - specs/commands/sheets-read.md
issues: [138]
pr: 168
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

- [x] `bun run lint`, `format:check`, `typecheck`, `build`, `test` pass (as `ci.yml` runs them).
- [x] Mocked-client tests: no charts, embedded basic chart with header row, pie chart, chart
      sheet, an undecoded kind, multi-range series, `--tab` filter, unknown chart id, a deleted
      source sheet (both shapes), header read failure, `sheets tabs` column on/off,
      `sheets read` help line on/off.
- [x] Live: listing and all three details against the probe file match the charts created.
- [x] Live: `sheets tabs` shows the `charts` column; `sheets read --tab Data` shows the line.
- [x] Live: after deleting the donut's source tab the chart is listed with `source: none`.
- [x] No new scope (`src/auth/scopes.ts` unchanged; `spreadsheets` covers both calls).

## Risks / unknowns

- The other chart kinds were not created live; their ranges are found by walking the spec,
  which is documented but unobserved.

## Notes

- **Probes (2026-12-23)** on a throwaway spreadsheet. Three facts went into the spec's upstream
  table. A `sheetId` of 0 is omitted from `GridRange`s and anchor cells, so a missing id is
  read as gid 0. A chart sheet's chart sits in the `OBJECT` sheet's own `charts[]` with
  `position.sheetId`. Deleting a source sheet keeps the chart and empties its `sourceRange`
  (`{}`) instead of leaving a dangling gid, so such a chart is listed as `source: none` with a
  help line. The `[deleted sheet <gid>]` rendering stays for a dangling gid, which no observed
  path produces.
- **Live results**: the listing and the three detail views matched the charts as created:
  header text `Month` / `Sales` / `Costs` from one `values.batchGet`, the axis titles,
  `legend: bottom`, `stacked: stacked`, the donut's legend with no header read, and the chart
  sheet's two-range domain and series. `sheets tabs` showed `charts` 1 / 1 / 0 / blank, and
  `sheets read --tab` showed the help line.
- **`spec` is fetched whole** (`charts(chartId,position,spec)`) rather than masked per kind, so
  a kind the code does not decode, or a new one, still yields its ranges by walking the spec
  for `ChartData`. It is a few KB per chart, with no grid data.
- **Deviation from the design**: the listing has six columns, as the design asked, against
  jarvus-axi's four-column guideline. The repo's other sheets listings already exceed four
  (`tabs[N]` has seven), and every column here is short.
- **`--tab` on a chart sheet** filters to that sheet's own chart. `TAB_NOT_FOUND` reuses the
  tabs group's error without its "Nothing was written" line, since this is a read.
- **Not verified live**: the undecoded kinds (treemap, histogram and the rest), data-source
  charts (`column <name>`), combo series types and right-axis series. All are covered by
  mocked tests only.

## Follow-ups

- The write side of issue 138 (`addChart` and friends) — still open there.
