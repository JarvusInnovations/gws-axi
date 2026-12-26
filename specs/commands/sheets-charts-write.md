# Command: sheets chart-add, chart-update, chart-move, chart-remove

## Summary

Create, change, move and delete charts in a spreadsheet. `sheets charts` ([sheets-charts.md](sheets-charts.md))
already shows what charts exist and the cells each one reads; these four verbs are the write
half, and the read side is how every write is confirmed.

An agent that has just written a table of values can chart it in one command, from the same
words the read side prints: a type, a range for the labels, a range per series, a title.
Anything the flags do not cover goes through a raw chart spec file. Why flags for the common
types and a spec file for the rest: [0008](../decisions/0008-chart-write-surface.md).

No new scope: `spreadsheets.batchUpdate` and `spreadsheets.get` under the `spreadsheets` grant
(plus one `values.get` when `chart-add` chooses the anchor itself).

## Invocation

```
gws-axi sheets chart-add <spreadsheetId> --type <type> --domain <range> --series <range> [--series <range>…]
        [--title <text>] [--subtitle <text>] [--headers <n>] [--legend <position>]
        [--x-title <text>] [--y-title <text>]
        [--at <tab!cell> | --new-sheet[=<title>]] [--size <width>x<height>]
gws-axi sheets chart-add <spreadsheetId> --spec <file.json> [--at <tab!cell> | --new-sheet[=<title>]] [--size <width>x<height>]

gws-axi sheets chart-update <spreadsheetId> <chart-id> [any of the chart-add content flags]
gws-axi sheets chart-update <spreadsheetId> <chart-id> --spec <file.json>

gws-axi sheets chart-move <spreadsheetId> <chart-id> (--at <tab!cell> | --new-sheet[=<title>]) [--size <width>x<height>]
gws-axi sheets chart-move <spreadsheetId> <chart-id> --size <width>x<height>

gws-axi sheets chart-remove <spreadsheetId> <chart-id>
```

Every verb takes `--account <email>` and `--dry-run`. These are the first `sheets` writes with a
dry run: a chart request is a nested spec an agent cannot check by eye, so it can see the body
before sending it. The other `sheets` writes have none.

A flag that takes one value may be given once; a second `--title` is a `VALIDATION_ERROR`
rather than a silent last-one-wins. `--series` is the only repeatable flag.

### Flags

- `--type` — the same words `sheets charts` prints in its `type` column, so a listing can be
  copied into a command: `line`, `column`, `bar`, `area`, `scatter`, `combo`, `stepped area`,
  each optionally prefixed `stacked` or `100% stacked` (not for `scatter` or `line`), and
  `pie`, `donut`. Quoted when it has a space; case and extra spaces are ignored. Any other kind
  (`histogram`, `bubble`, `candlestick`, `org`, `scorecard`, `treemap`, `waterfall`, 3D
  variants) is written with `--spec` only; naming one in `--type` is a `VALIDATION_ERROR` that
  says so. A `combo` chart draws its first series as columns and the rest as lines (Google
  refuses a combo series with no type); other mixes go through `--spec`.
- `--domain <range>` — the cells for the category or x axis, in A1 notation with a tab
  (`Data!A1:A7`). The tab is resolved like every `sheets` command: title first, then gid.
  A range with no tab is a `VALIDATION_ERROR`: a chart's source is never guessed from "the
  first tab". A chart sheet is not a source (`VALIDATION_ERROR`). Open-ended ranges are taken
  as the read side prints them (`Data!B2:B`, `Data!A:A`) and measured against the tab's grid.
  Several ranges joined with `+` (`Data!A1:A4+Data!A5:A7`, as the read side prints a
  multi-range domain) are one domain read from several places.
- `--series <range>` — one per series, repeatable, in the order they are drawn. A pie or donut
  takes exactly one. Each range must be one row or one column wide and the same length as the
  domain, checked before any request (`VALIDATION_ERROR` naming the two sizes). A `+`-joined
  series must have as many parts as the domain, each the length of its domain part.
- `--headers <n>` — how many leading cells of each range are header text, not data. Default
  `1`. `0` when the ranges are data only. Not sent for pie and donut, which have no such field;
  passing it for one is a `VALIDATION_ERROR`, since it would change nothing.
- `--title`, `--subtitle`, `--x-title`, `--y-title` — plain text. `--x-title` and `--y-title`
  name the bottom and left axes of a basic chart (the left and bottom for `bar`, where the
  category axis is vertical: `--x-title` always names the axis the domain is on). Not accepted
  for pie and donut.
- `--legend <position>` — `bottom`, `left`, `right`, `top`, `none`. Default `right` for a
  basic chart and `right` for a pie, as the Sheets editor does. `labeled` is accepted for pie
  and donut only.
- `--at <tab!cell>` — the cell the chart's top-left corner is anchored to, on a grid tab
  (tab required, as for ranges). Default on `chart-add`: the first empty column to the right of
  the data in the rows the chart's ranges span on the domain's own tab, at the domain's first
  row, so the chart never covers the cells it reads. "The data" is every non-empty cell in
  those rows (one `values.get`), and the column is never left of the chart's own ranges. If a
  chart is already anchored in that column over those rows, the new one goes below it
  (21-pixel rows assumed), so two adds in a row do not stack on top of each other. The chosen
  anchor is echoed.
- `--new-sheet[=<title>]` — put the chart on a chart sheet of its own; with `=<title>`, name
  that sheet (`--new-sheet="Sales chart"`). The title takes `=`, as every optional-value flag
  does; `--new-sheet Sales` is refused with the `=` form. A title another sheet holds
  (ignoring case) is a `VALIDATION_ERROR`. Mutually exclusive with `--at` and `--size`.
  Without a title Sheets names the sheet (`Chart1`, `Chart2`, …).
- `--size <width>x<height>` — pixels, default `600x371` (the editor's default). Only with an
  anchored chart.
- `--spec <file.json>` — a raw `ChartSpec` object exactly as the Sheets API defines it, for
  anything the flags do not express. Mutually exclusive with every content flag. `sheets charts
  <id> <chart-id> --json-out=<file>` writes a chart as `{chartId, position, spec}`; that file
  is accepted as it is (its `spec` is used), so the round trip is read, edit, write. The file
  is validated only as far as: it parses, it is an object, and it holds exactly one chart kind
  key. Google validates the rest and its message is passed through. On `chart-add` with
  neither `--at` nor `--new-sheet`, the default anchor is taken from the spec's first range.

### chart-update

Changes only what is named. The current spec is read first, the named parts are replaced, and
the whole spec is written back (`updateChartSpec` replaces a spec whole; there is no field mask
on it). So:

- `--title ""` clears a title. A flag not given leaves that part alone.
- `--series` given at all replaces the whole series list; `--domain` replaces the domain. The
  size check runs against whichever of the two is kept.
- `--type` changes the kind only within a family: any basic type to any basic type, `pie` to
  `donut` and back. Crossing families (`column` to `pie`) is a `VALIDATION_ERROR` that says to
  remove and add, because the two specs share almost nothing and a silent rebuild would drop
  styling. Changing to or from `bar` moves the axis titles with the axes (the domain's title
  stays on the domain's axis) and turns each series' value axis to match. Changing to `combo`
  types the series as above; leaving it drops the per-series types.
- A chart of a kind the flags do not decode can be updated with `--spec` only, or have its
  title and subtitle changed by flag (those live on the spec, not the kind).
- A spec that comes out identical to the current one sends nothing (`action: unchanged`).

### chart-move

Moves or resizes a chart. `--at` anchors it at a cell on any grid tab, keeping its size unless
`--size` is given. `--size` alone resizes it where it is. `--new-sheet` puts it on a new chart
sheet. A chart that already sits where it is asked to go sends nothing (`action: unchanged`),
and so does `--new-sheet` for a chart that is already on a chart sheet (renaming that sheet is
`sheets tabs update`, which the output names).

Moving a chart off a chart sheet would leave that sheet behind, empty (observed). The move
deletes the emptied chart sheet in the same `batchUpdate`, and the output says so
(`removed_sheet:`). A chart sheet's chart moved onto a grid tab gets `--size`, or `600x371`.

### chart-remove

Deletes the chart. A chart on a chart sheet takes its sheet with it: the API leaves the empty
chart sheet behind (observed), so the command deletes it in the same `batchUpdate`, and the
output says so. The cells the chart read are never touched.

Before deleting, the chart (`{chartId, position, spec}`) is written to a private file in the
temp directory, as `--json-out` writes one, and the output prints `backup:` and the
`chart-add … --spec <file>` command that puts it back (a new chart id). A failed backup does
not stop the removal; it is reported as `backup: unavailable (<reason>)`.

There is no gate beyond the explicit-account rule, as for `sheets tabs delete`: removing a
chart is what the verb is for, the backup is the undo, and the cells it read are untouched.

## Upstream behavior relied on

Each row was checked against the live API on a scratch spreadsheet on 2026-12-25.

| Fact | Status |
| --- | --- |
| `addChart` takes an `EmbeddedChart` (`spec`, `position`) and the reply carries the created chart with its `chartId` | **Observed 2026-12-25**: `replies[0].addChart.chart` carried `chartId`, `position` and the spec as stored, with defaults Sheets adds (`fontName`, axis `format`, `hiddenDimensionStrategy`). The command reads the chart back instead of trusting the reply |
| `position.overlayPosition` takes `anchorCell` (`sheetId`, `rowIndex`, `columnIndex`), `widthPixels`, `heightPixels`; `position.newSheet: true` creates a chart sheet and the reply names its `sheetId` | **Observed 2026-12-25**: both, the reply as `position.sheetId`, the new sheet titled `Chart<N>`. An overlay sent with no size came back `600x371` |
| A new chart sheet's title can be set in the same `batchUpdate` with `updateSheetProperties` once its `sheetId` is known, or needs a second call | **Observed 2026-12-25: one request.** `position.sheetId` set to an unused gid (instead of `newSheet`; the two are a oneof, so both at once is a 400) creates the chart sheet with that gid, and an `updateSheetProperties` naming that gid in the same batch titles it. A gid already in use is a 400 ("a sheet with that ID already exists"); a title already in use fails the whole batch and nothing is created. So `--new-sheet=<title>` picks an unused gid and sends both; bare `--new-sheet` sends `newSheet: true` |
| `updateChartSpec` replaces the whole spec for a `chartId`; an omitted field is cleared, not kept | **Observed 2026-12-25**: a spec sent without the legend, axis titles and `headerCount` came back without them. A spec with no kind key is a 400 ("A concrete chart spec must be set") |
| `updateEmbeddedObjectPosition` moves and resizes with a `fields` mask, and can move an overlaid chart to a new sheet with `newSheet: true` | **Observed 2026-12-25**: `anchorCell,widthPixels,heightPixels` moves and resizes; `anchorCell` alone keeps the size; an `anchorCell` on another grid tab moves the chart to that tab; `newSheet` (mask `newSheet`) makes a chart sheet, and `sheetId` with an unused gid (mask `sheetId`) does too, titled in the same batch. A chart sheet's chart **does** move back onto a grid tab (600x371 when no size is sent), but **its chart sheet stays behind, empty**, so the move deletes it in the same batch (`deleteSheet` after the move, observed to work) |
| `deleteEmbeddedObject` on a chart sheet's chart deletes the sheet as well | **Observed 2026-12-25: it does not.** The chart goes and the chart sheet stays, empty. `chart-remove` therefore sends `deleteEmbeddedObject` and `deleteSheet` in one batch |
| A series range that is not one row or column wide, or differs in length from the domain, is rejected by Google with a message that names neither range | **Observed 2026-12-25, half true.** Too wide is a 400, "ChartSourceRange ranges require all rows or all columns to have length of 1", naming no range (pie and basic alike). A length that differs from the domain is **accepted silently** and the chart is created. Both are checked here before any request, the second because nothing else catches it |
| A `sourceRange` on the gid-0 tab is sent with `sheetId: 0` explicitly and is accepted | **Observed 2026-12-25**: accepted; read back with `sheetId` omitted, as the read side expects |
| A `combo` basic chart needs a `type` on each series | **Observed 2026-12-25**: a combo with untyped series is a 400, "No basic chart type specified" |
| A `bar` chart's series value axis is the bottom axis | **Observed 2026-12-25**: a bar series sent without `targetAxis` came back `BOTTOM_AXIS`; the axis titled with the domain's name is `LEFT_AXIS` |

## Behavior

1. Resolve the spreadsheet and every tab named in a range or in `--at` with one
   `spreadsheets.get` (the read side's mask). An unknown tab is `TAB_NOT_FOUND` listing every
   sheet. `chart-update`, `chart-move` and `chart-remove` find the chart in the same reply;
   an unknown id is `CHART_NOT_FOUND` as on the read side. `chart-add` with no `--at` or
   `--new-sheet` makes one `values.get` of the rows its ranges span, for the default anchor.
2. Build the request. With `--dry-run`, print it and stop: the resolved ranges, the anchor, and
   the `batchUpdate` body that would be sent, with `dry_run: true`. Nothing is written.
3. Send one `spreadsheets.batchUpdate`.
4. Read the chart back with the read side's code and print its detail view, so what the command
   reports is what the spreadsheet now holds, not what was asked for. A chart that cannot be
   found afterwards prints `confirmed: false` and exits 1; a type or title that differs from
   the request prints a `warning:` naming both and exits 1.

A write to a spreadsheet the account cannot edit is the shared 403 translation (`FORBIDDEN`).

## Output

`chart-add` and `chart-update` print the read side's detail block for the chart, preceded by
what was done:

```
account: alice@example.com
spreadsheet:
  id: 1AbC…
  title: Q4 Tracker
action: added
added: chart 327883329 on Data at F2
chart:
  id: 327883329
  title: Sales vs costs
  …
help[2]:
  Run `gws-axi sheets chart-update 1AbC… 327883329 --title "…"` to change it
  Run `gws-axi sheets chart-remove 1AbC… 327883329` to delete it
```

`action:` is one of `added`, `updated`, `moved`, `removed`, `unchanged`. `updated:` lists the
parts that changed as `old → new`, as other update verbs do; an update that changes nothing
sends no request and says `unchanged`. `moved:` gives the old and new position, and
`removed_sheet:` the chart sheet a move off it deleted. `removed:` names the chart by id and
title and, for a chart sheet, the sheet that went with it; `backup:` is where its copy is.

`--dry-run` prints `dry_run: true`, what would be done (`would:`), the resolved `ranges` and
anchor, and `request:`, the `batchUpdate` body.

## Errors

| Code | When |
| --- | --- |
| `VALIDATION_ERROR` | A missing id; no `--type` or `--spec` on add; both content flags and `--spec`; a range with no tab, or on a chart sheet; a series that is not one row or column wide or differs in length from the domain; more than one series for a pie; an axis title or `--headers` on a pie; a `--type` only `--spec` can write; a cross-family `--type` on update; a content flag other than a title on a kind the flags do not decode; `--at` with `--new-sheet`; `--size` with `--new-sheet`, or alone on a chart sheet's chart; a malformed `--size`; a `--new-sheet` title already in use; a flag given twice; a `--spec` file that is missing, not JSON, or has zero or several kind keys; nothing to change on update or move |
| `SPREADSHEET_NOT_FOUND`, `TAB_NOT_FOUND`, `CHART_NOT_FOUND` | As on the read side |
| `FORBIDDEN` | The account can read but not edit the spreadsheet (the shared 403 translation) |
| `WRITE_UNCONFIRMED` | `chart-add` sent its request and got no answer or a server error, so the chart may exist; the help says to list the charts before adding again |

All Google failures pass through `translateGoogleError`; a rejected spec carries Google's own
message.

## Changes to the read side

- `sheets charts` drops its help line "Charts are read-only in gws-axi" and points at
  `chart-add` and `chart-update` instead.
- `sheets charts <id> <chart-id> --json-out[=<path>]` writes the chart as
  `{chartId, position, spec}` with the raw `spec`, so it can be saved, edited and passed to
  `--spec`. stdout is unchanged apart from the `wrote:` line and a help line for the round
  trip. (The house convention has no `--json` on stdout; this is the export-file flag
  ([api/conventions.md § Export files](../api/conventions.md#export-files)) with one record
  instead of rows, so `wrote:` reads `<path> (chart <id>)`.)

## Out of scope

- Styling by flag: colors, fonts, gridlines, trendlines, data labels, per-series axis targets.
  All of it is reachable through `--spec`.
- Charts in Docs and Slides.
- Rendering a chart to an image.

## Principles

**Inherited:**

- [ids-are-first-class](../principles.md#ids-are-first-class) — every write returns the
  `chartId`, and every later verb takes it.
- [contextual-help-suggestions](../principles.md#contextual-help-suggestions) — each write
  names the next verbs with the real ids filled in.
- [surface-completeness-limits](../principles.md#surface-completeness-limits) — what the flags
  cannot write is said in the error, with `--spec` named as the way.
- [fail-loud-on-unknown-flags](../principles.md#fail-loud-on-unknown-flags) — a flag that
  would change nothing (`--headers` on a pie) or is given twice is refused, not dropped.

**Local:**

- **Write in the words the read prints.** `--type`, ranges and positions take exactly what
  `sheets charts` shows, so a listing is a template for a command.
- **Every write is read back.** The command reports the chart as the spreadsheet holds it
  after the write.
- **A chart never lands on its own data** unless the caller puts it there with `--at`.
- **No empty chart sheets.** A chart sheet exists to hold one chart; a verb that takes the
  chart off it takes the sheet too.
