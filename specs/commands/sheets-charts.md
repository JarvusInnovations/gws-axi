# Command: sheets charts

## Summary

Show what charts a spreadsheet has and what each one plots. `sheets charts <id>` lists every
chart (embedded on a grid tab or on a chart sheet of its own) with its kind, where it sits and
the cells it reads; `sheets charts <id> <chart-id>` shows one chart in detail: its series with
their header text, axis titles, legend, stacking and position.

Before this an agent could see that a chart sheet existed (`sheets tabs`, `kind: chart`) but
not what any chart showed, and charts embedded on a grid tab were invisible. An agent editing
a tab's values needs to know when a chart reads those cells.

A read. No new scope: `spreadsheets.get` (and, for header text in the detail view, one
`values.batchGet`) under the `spreadsheets` grant. Charts are written by `chart-add`,
`chart-update`, `chart-move` and `chart-remove` ([sheets-charts-write.md](sheets-charts-write.md)),
which confirm every write through this command's code.

## Invocation

```
gws-axi sheets charts <spreadsheetId> [--tab <name|gid>]
gws-axi sheets charts <spreadsheetId> <chart-id> [--json-out[=<path>]]
```

- `--tab` — only the charts that sit on this tab: charts overlaid on a grid tab, or the one
  chart a chart sheet holds (a chart sheet's title or gid is accepted). Resolved like every
  `sheets` command: title first, then gid. A name that matches no sheet is `TAB_NOT_FOUND`
  listing every sheet. It filters by where the chart sits, not by the cells it reads.
- `<chart-id>` — the numeric `chartId` from the listing. With `--tab` the chart must sit on that
  tab (else `CHART_NOT_FOUND`).
- `--json-out[=<path>]` — detail only: also write the chart as `{chartId, position, spec}`,
  with the raw `spec` exactly as the API returned it, to a file (the export-file contract,
  [api/conventions.md § Export files](../api/conventions.md#export-files), with one record
  instead of rows: `wrote: <path> (chart <id>)`). That file is what `chart-add --spec` and
  `chart-update --spec` take, so a chart is read, edited and written back. On the listing it
  is a `VALIDATION_ERROR` naming the detail form.

## Upstream behavior relied on

| Fact | Status |
| --- | --- |
| `spreadsheets.get` returns each sheet's charts in `sheets[].charts[]` (`EmbeddedChart`: `chartId`, `spec`, `position`) without grid data | **Observed 2026-12-23** with the mask in § Data requirements |
| An embedded chart is listed under the sheet it is overlaid on, with `position.overlayPosition.anchorCell` (row and column index, 0-based) | **Observed 2026-12-23** |
| A chart sheet (`sheetType: OBJECT`) holds its one chart in its own `charts[]`, with `position.sheetId` equal to the sheet's gid and no `overlayPosition` | **Observed 2026-12-23** |
| A `sheetId` of 0 is **omitted** from a `GridRange` and from an `anchorCell` (proto3 default) | **Observed 2026-12-23**: ranges and anchors on the gid-0 tab came back with no `sheetId`. A missing `sheetId` is read as 0, never as "unknown sheet" |
| `basicChart` carries `chartType`, `stackedType`, `headerCount`, `legendPosition`, `axis[]` (`position`, `title`), `domains[].domain` and `series[].series` (`ChartData.sourceRange.sources[]`, a list of `GridRange`), `series[].targetAxis` | **Observed 2026-12-23** for a stacked column chart and a line chart; `headerCount` came back as set |
| A domain or series can hold several source ranges; the domain and each series have the same number of them | Documented (`ChartSourceRange`); **observed 2026-12-23**: a two-range domain and series came back as two `sources` each |
| `pieChart` carries `domain`, `series` (one series), `legendPosition`, `pieHole`, `threeDimensional`, and no `headerCount` | **Observed 2026-12-23** |
| The other kinds (`bubbleChart`, `candlestickChart`, `histogramChart`, `orgChart`, `scorecardChart`, `treemapChart`, `waterfallChart`) keep their ranges in `ChartData` objects at kind-specific paths | Documented in the API reference; not observed (no such chart on the test file) |
| Deleting a chart's source sheet keeps the chart and **empties** its ranges (`sourceRange: {}`); it does not leave a dangling `sheetId` | **Observed 2026-12-23**: a pie chart on one tab sourced from another tab came back with `domain.sourceRange` and `series.sourceRange` both `{}` after that tab was deleted. A range whose `sheetId` names no sheet is still handled (`[deleted sheet <gid>]`) in case another path leaves one |

## Behavior

### Listing — `sheets charts <id> [--tab <tab>]`

One `spreadsheets.get` with a `fields` mask, no grid data (§ Data requirements). Every chart in
sheet order, then in the order the API lists them on each sheet.

### Detail — `sheets charts <id> <chart-id>`

The same `spreadsheets.get`, then, **only for a basic chart whose `headerCount` is above 0**,
one `values.batchGet` for the header cells of each domain and series (the first `headerCount`
cells of the first source range, along its long side: rows for a column range, columns for a
row range). That read is small (a few cells per series) and is the only cell read the command
makes. It is best-effort: a failed read leaves `header` as `unknown (<CODE>)` on every row and
adds a `help[]` line; the rest of the detail still renders. A range on a deleted sheet is not
read.

### What each value means

- **`type`** — the chart in plain words: for a basic chart its `chartType` lowercased (`line`,
  `column`, `bar`, `area`, `scatter`, `combo`, `stepped area`), prefixed `stacked` or
  `100% stacked` from `stackedType` and `3D` when three-dimensional; for a pie chart `pie`,
  `donut` when `pieHole` > 0, `3D pie`. Every other kind is its API kind name without `Chart`
  (`bubble`, `candlestick`, `histogram`, `org`, `scorecard`, `treemap`, `waterfall`); a kind
  the spec does not name is the key as the API sent it.
- **`tab`** — the title of the sheet the chart sits on. For a chart sheet it is the sheet's
  title followed by `(chart sheet)`.
- **`anchor`** — the overlay's anchor cell in A1 form (`F2`), on the chart's own tab. Empty for
  a chart sheet.
- **`source`** — every source range in A1 notation, each qualified with its tab title
  (quoted only when needed, as `sheets` writes ranges elsewhere): the domain first, then each
  series in order, joined with `,`; the ranges of one multi-range domain or series are joined
  with `+` (`Data!A1:A4+Data!A5:A7`). Open-ended ranges print as Sheets writes them (`A:A`,
  `2:2`, or the bare tab for a whole sheet). A range whose `sheetId` names no sheet in the
  spreadsheet prints as `[deleted sheet <gid>]!A1:A7`, and a chart with no source ranges at
  all prints `none`. Neither is dropped. For a kind not broken out the ranges are every
  `ChartData` range found anywhere in its spec, in the API's order. A data-source chart's
  columns print as `column <name>`.

### Not decoded

Kinds other than `basicChart` and `pieChart` are shown by kind name and source ranges only.
The detail view says so in `help[]`: `<kind> is not decoded beyond its kind and source
ranges`. Chart styling (colors, fonts, data labels, point styles, view windows, trendlines) is
not shown for any kind.

## Output

### Listing

```
account: alice@example.com
spreadsheet:
  id: 1AbC…
  title: Q4 Tracker
count: 3
charts[3]{id,title,type,tab,anchor,source}:
  327883329,Sales vs costs,stacked column,Data,F2,"Data!A1:A7, Data!B1:B7, Data!C1:C7"
  1339164249,Qty share,donut,Summary,B3,"Items!A2:A4, Items!B2:B4"
  1292388310,Sales trend,line,Chart1 (chart sheet),"","Data!A1:A4+Data!A5:A7, Data!B1:B4+Data!B5:B7"
help[2]:
  Run `gws-axi sheets charts 1AbC… <chart-id>` for one chart's series, header text, axes, legend and position
  Run `gws-axi sheets chart-add 1AbC… --type column --domain <tab!range> --series <tab!range>` to add a chart
```

With `--tab`, `spreadsheet{}` also carries `tab`. No charts: `count: 0` and the canonical
empty shape, `charts: no charts in this spreadsheet` (or `no charts on tab <t>`), exit 0.

`help[]` adds, when they apply:

- `N chart(s) read from a deleted sheet ([deleted sheet <gid>] in source); the chart shows no data from it`
- `N chart(s) have no source ranges (Sheets empties them when the source sheet is deleted)`
- `N chart(s) of a kind not decoded beyond its kind and source ranges (basic and pie charts are)`

### Detail

```
account: alice@example.com
spreadsheet:
  id: 1AbC…
  title: Q4 Tracker
chart:
  id: 327883329
  title: Sales vs costs
  subtitle: H1
  kind: basicChart
  type: stacked column
  tab: Data
  anchor: F2
  position: "overlay on Data at F2, 600x371 px"
  legend: bottom
  stacked: stacked
  header_rows: 1
data[3]{role,range,header}:
  domain,"Data!A1:A7",Month
  series 1,"Data!B1:B7",Sales
  series 2,"Data!C1:C7",Costs
axes[2]{position,title}:
  bottom,Month
  left,USD
help[4]:
  Header text is read from the first 1 row(s) of each range (one values.batchGet)
  Run `gws-axi sheets read 1AbC… --tab Data --range A1:C7` to read the cells it plots
  Run `gws-axi sheets chart-update 1AbC… 327883329 --title "…"` to change it (chart-move to move it, chart-remove to delete it)
  Run `gws-axi sheets charts 1AbC… 327883329 --json-out` to save its raw spec for chart-update --spec
```

- `subtitle` only when set; `legend` from `legendPosition` in words (`bottom`, `right`,
  `none`, …; omitted when unset); `stacked` for a basic chart (`no`, `stacked`,
  `100% stacked`); `header_rows` for a basic chart, `not set (Sheets guesses)` when the API
  omits it.
- `position` — `overlay on <tab> at <A1>` with the offset when non-zero and the size in pixels,
  or `chart sheet <title> (gid <n>)`.
- `data[]` — one row per domain and series. `role` is `domain`, `series <n>`, with
  `(right axis)` for a series on the right axis and `(<type>)` for a combo chart's series
  type; for a kind not broken out it is the path of the `ChartData` in the spec
  (`labels`, `sizeData`, `series[0].data`). `header` is the header text (cells joined with
  ` / ` when `header_rows` > 1), empty when there is none to read.
- `axes[]` — a basic chart's axes with their titles (empty when the title is inferred from the
  headers). Omitted for other kinds.
- `help[]` — the header-read line when a read was made; a `sheets read` line for the first
  range's cells when its tab exists (the bounding range of every source on that tab); the
  not-decoded line for other kinds; the deleted-sheet and no-source lines when they apply; the
  `chart-update` line and, without `--json-out`, the `--json-out` line (with it, a
  `chart-update --spec <path>` line). A chart with no ranges renders `data[]` rows with range `none`.

## Errors

| Code | When |
| --- | --- |
| `VALIDATION_ERROR` | Missing spreadsheet id; a chart id that is not a non-negative integer; an extra argument; `--json-out` without a chart id |
| `SPREADSHEET_NOT_FOUND` | As `sheets read` |
| `TAB_NOT_FOUND` | `--tab` names no sheet; lists every sheet (grid and chart) |
| `CHART_NOT_FOUND` | No chart has that id (or none on the `--tab`); suggests the listing command, and names the ids on the spreadsheet (up to 20) |

All Google failures pass through `translateGoogleError`.

## Data requirements

- `spreadsheets.get` with
  `fields=spreadsheetId,properties(title,locale),sheets(properties(sheetId,title,index,sheetType,hidden,gridProperties(rowCount,columnCount,frozenRowCount,frozenColumnCount)),charts(chartId,position,spec))`.
  `spec` is fetched whole so a kind this command does not decode still yields its ranges; it is
  a few kilobytes per chart and there is no grid data.
- Detail only, basic charts with `headerCount` > 0: `values.batchGet` with one small range per
  domain and series.

## Discovery from the other reads

- `sheets tabs` adds a `charts` column (the count of charts overlaid on each grid tab, empty
  for a chart sheet) only when at least one grid tab has a chart
  ([sheets-tabs.md](sheets-tabs.md)).
- `sheets read` adds one `help[]` line when the tab being read has charts, naming this command
  ([sheets-read.md](sheets-read.md)). It never renders chart data.

## Out of scope

- **Writing charts** — creating, editing, moving or deleting a chart is the write verbs'
  job ([sheets-charts-write.md](sheets-charts-write.md)); this command never writes.
- **Rendering** a chart (an image or the plotted values): the cells are what `sheets read`
  shows.
- Chart styling, and the non-basic kinds' settings (see § Not decoded).

## Principles

**Inherited:**

- [read-only-stays-read-only](../principles.md#read-only-stays-read-only) — one
  `spreadsheets.get` and at most one `values.batchGet`; it never writes.
- [minimal-default-schemas](../principles.md#minimal-default-schemas) — the listing is six
  short columns; series, axes and legend are in the detail view, and `sheets read` carries one
  help line rather than chart data.
- [ids-are-first-class](../principles.md#ids-are-first-class) — `chartId` is in every row and
  is the handle the detail view (and a later write) takes.
- [surface-completeness-limits](../principles.md#surface-completeness-limits) — undecoded kinds,
  deleted source sheets and charts with no ranges are shown and said, not dropped.
- [canonical-empty-list-shape](../principles.md#canonical-empty-list-shape) — no charts is
  `count: 0` and a scalar under `charts`.
- [contextual-help-suggestions](../principles.md#contextual-help-suggestions) — the detail
  view points at the `sheets read` range that holds the plotted cells.

**Local:**

- **A chart is described by the cells it reads.** The source ranges, tab-qualified, are what an
  agent changing values needs to know; titles and kinds identify the chart, styling does not
  matter to it.
