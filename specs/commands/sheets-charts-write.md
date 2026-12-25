# Command: sheets chart-add, chart-update, chart-move, chart-remove

## Summary

Create, change, move and delete charts in a spreadsheet. `sheets charts` ([sheets-charts.md](sheets-charts.md))
already shows what charts exist and the cells each one reads; these four verbs are the write
half, and the read side is how every write is confirmed.

An agent that has just written a table of values can chart it in one command, from the same
words the read side prints: a type, a range for the labels, a range per series, a title.
Anything the flags do not cover goes through a raw chart spec file.

No new scope: `spreadsheets.batchUpdate` and `spreadsheets.get` under the `spreadsheets` grant.

## Invocation

```
gws-axi sheets chart-add <spreadsheetId> --type <type> --domain <range> --series <range> [--series <range>…]
        [--title <text>] [--subtitle <text>] [--headers <n>] [--legend <position>]
        [--x-title <text>] [--y-title <text>]
        [--at <tab!cell> | --new-sheet [<title>]] [--size <width>x<height>]
gws-axi sheets chart-add <spreadsheetId> --spec <file.json> [--at <tab!cell> | --new-sheet [<title>]]

gws-axi sheets chart-update <spreadsheetId> <chart-id> [any of the chart-add content flags]
gws-axi sheets chart-update <spreadsheetId> <chart-id> --spec <file.json>

gws-axi sheets chart-move <spreadsheetId> <chart-id> (--at <tab!cell> | --new-sheet [<title>]) [--size <width>x<height>]

gws-axi sheets chart-remove <spreadsheetId> <chart-id>
```

Every verb takes `--account <email>` and `--dry-run`, as every `sheets` write does
([sheets-write.md](sheets-write.md)).

### Flags

- `--type` — the same words `sheets charts` prints in its `type` column, so a listing can be
  copied into a command: `line`, `column`, `bar`, `area`, `scatter`, `combo`, `stepped area`,
  each optionally prefixed `stacked` or `100% stacked` (not for `scatter` or `line`), and
  `pie`, `donut`. Quoted when it has a space. Any other kind (`histogram`, `bubble`,
  `candlestick`, `org`, `scorecard`, `treemap`, `waterfall`, 3D variants) is written with
  `--spec` only; naming one in `--type` is a `VALIDATION_ERROR` that says so.
- `--domain <range>` — the cells for the category or x axis, in A1 notation with a tab
  (`Data!A1:A7`). The tab is resolved like every `sheets` command: title first, then gid.
  A range with no tab is a `VALIDATION_ERROR`: a chart's source is never guessed from "the
  first tab".
- `--series <range>` — one per series, repeatable, in the order they are drawn. A pie or donut
  takes exactly one. Each range must be one row or one column wide and the same length as the
  domain, checked before any request (`VALIDATION_ERROR` naming the two sizes).
- `--headers <n>` — how many leading cells of each range are header text, not data. Default
  `1`. `0` when the ranges are data only. Not sent for pie and donut, which have no such field.
- `--title`, `--subtitle`, `--x-title`, `--y-title` — plain text. `--x-title` and `--y-title`
  name the bottom and left axes of a basic chart (the left and bottom for `bar`, where the
  category axis is vertical: `--x-title` always names the axis the domain is on). Not accepted
  for pie and donut.
- `--legend <position>` — `bottom`, `left`, `right`, `top`, `none`. Default `right` for a
  basic chart and `right` for a pie, as the Sheets editor does. `labeled` is accepted for pie
  and donut only.
- `--at <tab!cell>` — the cell the chart's top-left corner is anchored to, on a grid tab.
  Default on `chart-add`: the first row of the first empty column to the right of the data on
  the domain's own tab, so the chart never covers the cells it reads. The chosen anchor is
  echoed.
- `--new-sheet [<title>]` — put the chart on a chart sheet of its own. Mutually exclusive with
  `--at` and `--size`.
- `--size <width>x<height>` — pixels, default `600x371` (the editor's default). Only with an
  anchored chart.
- `--spec <file.json>` — a raw `ChartSpec` object exactly as the Sheets API defines it, for
  anything the flags do not express. Mutually exclusive with every content flag. `sheets charts
  <id> <chart-id> --json` already prints a chart's spec, so the round trip is read, edit, write.
  The file is validated only as far as: it parses, it is an object, and it holds exactly one
  chart kind key. Google validates the rest and its message is passed through.

### chart-update

Changes only what is named. The current spec is read first, the named parts are replaced, and
the whole spec is written back (`updateChartSpec` replaces a spec whole; there is no field mask
on it). So:

- `--title ""` clears a title. A flag not given leaves that part alone.
- `--series` given at all replaces the whole series list; `--domain` replaces the domain.
- `--type` changes the kind only within a family: any basic type to any basic type, `pie` to
  `donut` and back. Crossing families (`column` to `pie`) is a `VALIDATION_ERROR` that says to
  remove and add, because the two specs share almost nothing and a silent rebuild would drop
  styling.
- A chart of a kind the flags do not decode can be updated with `--spec` only, or have its
  title and subtitle changed by flag (those live on the spec, not the kind).

### chart-remove

Deletes the chart. A chart on a chart sheet takes its sheet with it (that is what the API
does); the output says so. The cells the chart read are never touched.

## Upstream behavior relied on

Each row is confirmed against the live API while this is built, and its status updated here
before the pull request is ready. A fact that turns out different changes the spec, not just
the code.

| Fact | Status |
| --- | --- |
| `addChart` takes an `EmbeddedChart` (`spec`, `position`) and the reply carries the created chart with its `chartId` | Documented; to observe |
| `position.overlayPosition` takes `anchorCell` (`sheetId`, `rowIndex`, `columnIndex`), `widthPixels`, `heightPixels`; `position.newSheet: true` creates a chart sheet and the reply names its `sheetId` | Documented; to observe |
| A new chart sheet's title can be set in the same `batchUpdate` with `updateSheetProperties` once its `sheetId` is known, or needs a second call | To observe; decides whether `--new-sheet <title>` is one request or two |
| `updateChartSpec` replaces the whole spec for a `chartId`; an omitted field is cleared, not kept | Documented; to observe |
| `updateEmbeddedObjectPosition` moves and resizes with a `fields` mask, and can move an overlaid chart to a new sheet with `newSheet: true` | Documented; to observe, including whether a chart sheet's chart can move back onto a grid tab |
| `deleteEmbeddedObject` on a chart sheet's chart deletes the sheet as well | To observe |
| A series range that is not one row or column wide, or differs in length from the domain, is rejected by Google with a message that names neither range | To observe; the reason the size check is done here first |
| A `sourceRange` on the gid-0 tab is sent with `sheetId: 0` explicitly and is accepted | To observe (the read side sees it omitted) |

## Behavior

1. Resolve the spreadsheet and every tab named in a range or in `--at` with one
   `spreadsheets.get` (the read side's mask). An unknown tab is `TAB_NOT_FOUND` listing every
   sheet. `chart-update`, `chart-move` and `chart-remove` find the chart in the same reply;
   an unknown id is `CHART_NOT_FOUND` as on the read side.
2. Build the request. With `--dry-run`, print it and stop: the resolved ranges, the anchor, and
   the `batchUpdate` body that would be sent, with `dry_run: true`. Nothing is written.
3. Send one `spreadsheets.batchUpdate`.
4. Read the chart back with the read side's code and print its detail view, so what the command
   reports is what the spreadsheet now holds, not what was asked for.

A write to a spreadsheet the account cannot edit is the existing `PERMISSION_DENIED`
translation.

## Output

`chart-add` and `chart-update` print the read side's detail block for the chart, preceded by
what was done:

```
account: alice@example.com
spreadsheet:
  id: 1AbC…
  title: Q4 Tracker
added: chart 327883329 on Data at F2
chart:
  id: 327883329
  title: Sales vs costs
  …
help[2]:
  Run `gws-axi sheets chart-update 1AbC… 327883329 --title "…"` to change it
  Run `gws-axi sheets chart-remove 1AbC… 327883329` to delete it
```

`updated:` lists the parts that changed as `old → new`, as other update verbs do; an update
that changes nothing sends no request and says `unchanged`. `moved:` gives the old and new
position. `removed:` names the chart by id and title and, for a chart sheet, the sheet that
went with it.

## Errors

| Code | When |
| --- | --- |
| `VALIDATION_ERROR` | A missing id; no `--type` or `--spec` on add; both content flags and `--spec`; a range with no tab; a series that is not one row or column wide or differs in length from the domain; more than one series for a pie; an axis title on a pie; a `--type` only `--spec` can write; a cross-family `--type` on update; `--at` with `--new-sheet`; a malformed `--size`; a `--spec` file that is missing, not JSON, or has zero or several kind keys |
| `SPREADSHEET_NOT_FOUND`, `TAB_NOT_FOUND`, `CHART_NOT_FOUND` | As on the read side |
| `PERMISSION_DENIED` | The account can read but not edit the spreadsheet |

All Google failures pass through `translateGoogleError`; a rejected spec carries Google's own
message.

## Changes to the read side

- `sheets charts` drops its help line "Charts are read-only in gws-axi" and points at
  `chart-add` and `chart-update` instead.
- `sheets charts <id> <chart-id> --json` includes the raw `spec`, if it does not already, so it
  can be saved, edited and passed to `--spec`.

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

**Local:**

- **Write in the words the read prints.** `--type`, ranges and positions take exactly what
  `sheets charts` shows, so a listing is a template for a command.
- **Every write is read back.** The command reports the chart as the spreadsheet holds it
  after the write.
- **A chart never lands on its own data** unless the caller puts it there with `--at`.
