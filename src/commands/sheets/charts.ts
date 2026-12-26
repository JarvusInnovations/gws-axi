import { AxiError } from "axi-sdk-js";
import type { sheets_v4 } from "googleapis";
import { sheetsClient, translateGoogleError } from "../../google/client.js";
import { field, joinBlocks, renderHelp, renderList, renderObject } from "../../output/index.js";
import { extraArgumentError, type FlagSpec, parseArgs } from "../../util/flags.js";
import { type ExportOutcome, parseExportRequest, writeExport } from "../../util/export.js";
import { cellA1, columnLetter, displayTitle, quoteTitle, rectA1, shellArg } from "./shared.js";
import {
  type SheetRow,
  type SheetState,
  findSheet,
  getSpreadsheet,
  sheetNotFound,
  sheetState,
} from "./tabs.js";

// ---------------------------------------------------------------------------
// sheets charts (specs/commands/sheets-charts.md): what charts a spreadsheet
// has and the cells each one reads. A read; the write verbs are in
// chart-write.ts and confirm every write through this file's detail view.

export const CHARTS_HELP = `usage: gws-axi sheets charts <spreadsheetId> [<chart-id>] [--tab <tab>] [flags]
args[2]:
  <spreadsheetId>      The spreadsheet ID (the portion of the URL after /d/)
  <chart-id>           Optional: one chart's id (from the listing) for its detail
flags[3]:
  --tab <tab>          Only the charts sitting on this tab (title or gid; a chart
                       sheet's own title works too)
  --json-out[=<path>]  With <chart-id>: also write the chart as {chartId, position,
                       spec} to a file (bare = a private temp file). That file is
                       what chart-add/chart-update --spec take
  --account <email>    Account to read with (default: the default account)
examples:
  gws-axi sheets charts 1AbC...
  gws-axi sheets charts 1AbC... --tab Costs
  gws-axi sheets charts 1AbC... 327883329
  gws-axi sheets charts 1AbC... 327883329 --json-out=chart.json
output:
  charts[N]{id,title,type,tab,anchor,source} — every chart: its kind in plain
  words, the tab it sits on (a chart sheet is marked), the overlay's anchor cell,
  and the cells it reads, tab-qualified (domain first, then each series).
  With <chart-id>: chart{} (title, subtitle, kind, type, position, legend,
  stacked, header_rows), data[N]{role,range,header} and axes[N]{position,title}.
notes:
  One spreadsheets.get, no cell data. The detail view of a chart with header rows
  also reads those few header cells (one values.batchGet). Kinds other than basic
  and pie charts show their kind and source ranges only. A range on a deleted
  sheet shows as [deleted sheet <gid>]. To write charts: chart-add, chart-update,
  chart-move, chart-remove (each has --help).
`;

export const CHARTS_FLAGS: FlagSpec = {
  value: ["--tab"],
  boolean: [],
  optional: ["--json-out"],
  hints: { "--json": "Use --json-out[=<path>] with a chart id: stdout stays TOON" },
};

const USAGE =
  "gws-axi sheets charts <spreadsheetId> [<chart-id>] [--tab <tab>] [--json-out[=<path>]]";

/** Properties as `sheets tabs` reads them, plus every chart whole (spec is a few KB; no grid). */
export const CHARTS_FIELDS =
  "spreadsheetId,properties(title,locale),sheets(properties(sheetId,title,index,sheetType,hidden,gridProperties(rowCount,columnCount,frozenRowCount,frozenColumnCount)),charts(chartId,position,spec))";

/** The kinds a `ChartSpec` can hold, in the API reference's order. */
const KIND_KEYS = [
  "basicChart",
  "pieChart",
  "bubbleChart",
  "candlestickChart",
  "histogramChart",
  "orgChart",
  "scorecardChart",
  "treemapChart",
  "waterfallChart",
];

/** One domain or series: its role and the ranges (or data-source column) it reads. */
export interface ChartDataItem {
  role: string;
  sources: sheets_v4.Schema$GridRange[];
  /** A data-source chart reads a column, not a range. */
  column?: string;
}

/** A chart as the listing and the detail see it. */
export interface ChartView {
  id: number;
  title: string;
  subtitle?: string;
  /** The `ChartSpec` key: `basicChart`, `pieChart`, … (`unknown` when none). */
  kind: string;
  type: string;
  /** The sheet the chart sits on. */
  host: SheetRow;
  chartSheet: boolean;
  /** A1 anchor on the host; empty for a chart sheet. */
  anchor: string;
  data: ChartDataItem[];
  decoded: boolean;
  spec: sheets_v4.Schema$ChartSpec;
  position: sheets_v4.Schema$EmbeddedObjectPosition;
}

// ---------------------------------------------------------------------------
// Pure helpers

/** The spec's kind key: the first `*Chart` object it carries. */
export function chartKind(spec: sheets_v4.Schema$ChartSpec): string {
  const s = spec as Record<string, unknown>;
  const known = KIND_KEYS.find((k) => s[k] && typeof s[k] === "object");
  if (known) return known;
  return (
    Object.keys(s).find((k) => k.endsWith("Chart") && s[k] !== null && typeof s[k] === "object") ??
    "unknown"
  );
}

function words(enumValue: string): string {
  return enumValue.toLowerCase().replace(/_/g, " ");
}

/** The chart in plain words: `stacked column`, `donut`, `treemap`. */
export function chartTypeWords(spec: sheets_v4.Schema$ChartSpec): string {
  const kind = chartKind(spec);
  if (kind === "basicChart") {
    const b = spec.basicChart ?? {};
    const base = b.chartType ? words(b.chartType) : "basic";
    const parts: string[] = [];
    if (b.stackedType === "STACKED") parts.push("stacked");
    if (b.stackedType === "PERCENT_STACKED") parts.push("100% stacked");
    if (b.threeDimensional) parts.push("3D");
    parts.push(base);
    return parts.join(" ");
  }
  if (kind === "pieChart") {
    const p = spec.pieChart ?? {};
    if (p.threeDimensional) return "3D pie";
    return (p.pieHole ?? 0) > 0 ? "donut" : "pie";
  }
  return kind.replace(/Chart$/, "");
}

/** A `ChartData`-shaped object: it carries `sourceRange` or `columnReference`. */
function isChartData(v: unknown): v is sheets_v4.Schema$ChartData {
  return (
    !!v &&
    typeof v === "object" &&
    !Array.isArray(v) &&
    ("sourceRange" in (v as object) || "columnReference" in (v as object))
  );
}

function dataItem(role: string, cd: sheets_v4.Schema$ChartData | undefined): ChartDataItem {
  const item: ChartDataItem = { role, sources: cd?.sourceRange?.sources ?? [] };
  const column = cd?.columnReference?.name;
  if (column) item.column = column;
  return item;
}

/** Every `ChartData` under `node`, by its path, in the API's order. */
function walkChartData(node: unknown, path: string, out: ChartDataItem[]): void {
  if (isChartData(node)) {
    out.push(dataItem(path, node));
    return;
  }
  if (Array.isArray(node)) {
    node.forEach((v, i) => walkChartData(v, `${path}[${i}]`, out));
    return;
  }
  if (node && typeof node === "object") {
    for (const [k, v] of Object.entries(node)) walkChartData(v, path ? `${path}.${k}` : k, out);
  }
}

/** Domain first, then each series; any kind's ranges, found by walking its spec. */
export function chartDataItems(spec: sheets_v4.Schema$ChartSpec): ChartDataItem[] {
  const kind = chartKind(spec);
  if (kind === "basicChart") {
    const b = spec.basicChart ?? {};
    const domains = b.domains ?? [];
    const items = domains.map((d, i) =>
      dataItem(domains.length > 1 ? `domain ${i + 1}` : "domain", d.domain),
    );
    (b.series ?? []).forEach((s, i) => {
      let role = `series ${i + 1}`;
      if (b.chartType === "COMBO" && s.type) role += ` (${words(s.type)})`;
      if (s.targetAxis === "RIGHT_AXIS") role += " (right axis)";
      items.push(dataItem(role, s.series));
    });
    return items;
  }
  if (kind === "pieChart") {
    const p = spec.pieChart ?? {};
    return [dataItem("domain", p.domain), dataItem("series", p.series)];
  }
  if (kind === "unknown") return [];
  const out: ChartDataItem[] = [];
  walkChartData((spec as Record<string, unknown>)[kind], "", out);
  return out;
}

/** gid → title for every sheet in the spreadsheet. */
export type SheetTitles = Map<number, string>;

/** A `GridRange`'s cells in A1 form, without the tab (empty for a whole sheet). */
export function gridRangeCells(r: sheets_v4.Schema$GridRange): string {
  const r0 = r.startRowIndex ?? undefined;
  const r1 = r.endRowIndex ?? undefined;
  const c0 = r.startColumnIndex ?? undefined;
  const c1 = r.endColumnIndex ?? undefined;
  const rowsOpen = r0 === undefined && r1 === undefined;
  const colsOpen = c0 === undefined && c1 === undefined;
  if (rowsOpen && colsOpen) return "";
  if (rowsOpen) return `${columnLetter(c0 ?? 0)}:${columnLetter((c1 ?? (c0 ?? 0) + 1) - 1)}`;
  if (colsOpen) return `${(r0 ?? 0) + 1}:${r1 ?? (r0 ?? 0) + 1}`;
  if (r1 === undefined || c1 === undefined) {
    // Open at the far end: `A2:A` (to the end of the column), as Sheets writes it.
    const start = cellA1(r0 ?? 0, c0 ?? 0);
    const end = `${columnLetter((c1 ?? (c0 ?? 0) + 1) - 1)}${r1 ?? ""}`;
    return `${start}:${end}`;
  }
  return rectA1({ r0: r0 ?? 0, c0: c0 ?? 0, r1, c1 });
}

/** A `sheetId` the API leaves out is gid 0 (proto3 default — observed). */
export function rangeGid(r: sheets_v4.Schema$GridRange): number {
  return r.sheetId ?? 0;
}

/** `Data!A1:A7`; `[deleted sheet 42]!A1:A7` when the gid names no sheet. */
export function rangeA1(r: sheets_v4.Schema$GridRange, titles: SheetTitles): string {
  const gid = rangeGid(r);
  const title = titles.get(gid);
  const cells = gridRangeCells(r);
  const tab = title === undefined ? `[deleted sheet ${gid}]` : displayTitle(title);
  return cells ? `${tab}!${cells}` : tab;
}

export function itemText(item: ChartDataItem, titles: SheetTitles): string {
  if (item.sources.length > 0) return item.sources.map((r) => rangeA1(r, titles)).join("+");
  if (item.column) return `column ${item.column}`;
  return "none";
}

/** The listing's `source`: domain first, then series; `none` when the chart reads nothing. */
export function sourceText(items: ChartDataItem[], titles: SheetTitles): string {
  const texts = items.map((i) => itemText(i, titles)).filter((t) => t !== "none");
  return texts.length ? texts.join(", ") : "none";
}

export function readsDeletedSheet(items: ChartDataItem[], titles: SheetTitles): boolean {
  return items.some((i) => i.sources.some((r) => !titles.has(rangeGid(r))));
}

export function hasNoSource(items: ChartDataItem[]): boolean {
  return items.every((i) => i.sources.length === 0 && !i.column);
}

/** Every chart, in sheet order then the API's order on each sheet. */
export function collectCharts(data: sheets_v4.Schema$Spreadsheet, state: SheetState): ChartView[] {
  const byGid = new Map(state.sheets.map((s) => [s.gid, s]));
  const hosts = (data.sheets ?? [])
    .map((s) => ({ row: byGid.get(s.properties?.sheetId ?? 0), charts: s.charts ?? [] }))
    .filter((h): h is { row: SheetRow; charts: sheets_v4.Schema$EmbeddedChart[] } => !!h.row)
    .sort((a, b) => a.row.index - b.row.index);
  const out: ChartView[] = [];
  for (const { row, charts } of hosts) {
    for (const c of charts) {
      const spec = c.spec ?? {};
      const position = c.position ?? {};
      const kind = chartKind(spec);
      const anchorCell = position.overlayPosition?.anchorCell;
      const chartSheet = row.kind !== "grid" || position.sheetId != null;
      const view: ChartView = {
        id: c.chartId ?? 0,
        title: spec.title ?? "",
        kind,
        type: chartTypeWords(spec),
        host: row,
        chartSheet,
        anchor:
          !chartSheet && anchorCell
            ? cellA1(anchorCell.rowIndex ?? 0, anchorCell.columnIndex ?? 0)
            : "",
        data: chartDataItems(spec),
        decoded: kind === "basicChart" || kind === "pieChart",
        spec,
        position,
      };
      if (spec.subtitle) view.subtitle = spec.subtitle;
      out.push(view);
    }
  }
  return out;
}

/** Observed: deleting a chart's source sheet keeps the chart and empties its ranges. */
export function noSourceLine(n: number): string {
  return `${n} chart(s) have no source ranges (Sheets empties them when the source sheet is deleted)`;
}

export function hostText(c: ChartView): string {
  return c.chartSheet ? `${c.host.title} (chart sheet)` : c.host.title;
}

/** `BOTTOM_LEGEND` → `bottom`; unset → undefined. */
export function legendWords(position: string | null | undefined): string | undefined {
  if (!position || /UNSPECIFIED/.test(position)) return undefined;
  if (position === "NO_LEGEND") return "none";
  return words(position.replace(/_LEGEND$/, ""));
}

export function axisWords(position: string | null | undefined): string {
  if (!position || /UNSPECIFIED/.test(position)) return "";
  return words(position.replace(/_AXIS$/, ""));
}

export function stackedWords(stackedType: string | null | undefined): string {
  if (stackedType === "STACKED") return "stacked";
  if (stackedType === "PERCENT_STACKED") return "100% stacked";
  return "no";
}

export function positionText(c: ChartView): string {
  if (c.chartSheet) return `chart sheet ${c.host.title} (gid ${c.host.gid})`;
  const o = c.position.overlayPosition;
  if (!o) return "unknown";
  const parts = [`overlay on ${c.host.title} at ${c.anchor}`];
  const dx = o.offsetXPixels ?? 0;
  const dy = o.offsetYPixels ?? 0;
  if (dx || dy) parts.push(`offset ${dx},${dy} px`);
  if (o.widthPixels && o.heightPixels) parts.push(`${o.widthPixels}x${o.heightPixels} px`);
  return parts.join(", ");
}

/**
 * The header cells of one range: the first `count` rows of a column range, or
 * the first `count` columns of a row range. Undefined for a deleted sheet.
 */
export function headerRange(
  r: sheets_v4.Schema$GridRange,
  count: number,
  titles: SheetTitles,
): string | undefined {
  const title = titles.get(rangeGid(r));
  if (title === undefined) return undefined;
  const r0 = r.startRowIndex ?? 0;
  const c0 = r.startColumnIndex ?? 0;
  const c1 = r.endColumnIndex ?? c0 + 1;
  const height =
    r.endRowIndex != null && r.startRowIndex != null ? r.endRowIndex - r.startRowIndex : Infinity;
  const width = c1 - c0;
  const byRow = height === 1 && width > 1;
  const rect = byRow
    ? { r0, r1: r0 + 1, c0, c1: c0 + count }
    : { r0, r1: r0 + count, c0, c1: Math.max(c1, c0 + 1) };
  return `${quoteTitle(title)}!${rectA1(rect)}`;
}

/** Header text from a values read: non-empty cells joined with ` / `. */
export function headerText(values: unknown[][] | null | undefined): string {
  return (values ?? [])
    .flat()
    .map((v) => (v == null ? "" : String(v).trim()))
    .filter((v) => v !== "")
    .join(" / ");
}

/** The bounding A1 of the ranges on the first range's tab, for a `sheets read` line. */
export function readRange(
  items: ChartDataItem[],
  titles: SheetTitles,
): { title: string; a1: string } | undefined {
  const all = items.flatMap((i) => i.sources);
  const first = all.find((r) => titles.has(rangeGid(r)));
  if (!first) return undefined;
  const gid = rangeGid(first);
  const same = all.filter((r) => rangeGid(r) === gid);
  const bounded = same.every(
    (r) =>
      r.startRowIndex != null &&
      r.endRowIndex != null &&
      r.startColumnIndex != null &&
      r.endColumnIndex != null,
  );
  const title = titles.get(gid) as string;
  if (!bounded) return { title, a1: gridRangeCells(first) };
  const rect = {
    r0: Math.min(...same.map((r) => r.startRowIndex as number)),
    r1: Math.max(...same.map((r) => r.endRowIndex as number)),
    c0: Math.min(...same.map((r) => r.startColumnIndex as number)),
    c1: Math.max(...same.map((r) => r.endColumnIndex as number)),
  };
  return { title, a1: rectA1(rect) };
}

// ---------------------------------------------------------------------------
// Command

function parse(args: string[]) {
  const parsed = parseArgs(args, CHARTS_FLAGS, "sheets charts");
  const [spreadsheetId, chartArg, ...extra] = parsed.positionals;
  if (!spreadsheetId) {
    throw new AxiError("Missing spreadsheetId argument", "VALIDATION_ERROR", [
      `Usage: ${USAGE}`,
      "The spreadsheetId is the portion of the URL after /d/",
    ]);
  }
  if (extra.length > 0) throw extraArgumentError(parsed, extra, `Usage: ${USAGE}`);
  const exportReq = parseExportRequest(parsed);
  if (exportReq && chartArg === undefined) {
    throw new AxiError(
      "--json-out writes one chart: pass its id (the listing stays on stdout)",
      "VALIDATION_ERROR",
      [
        `Run \`gws-axi sheets charts ${spreadsheetId}\` to list the charts and their ids`,
        `Then \`gws-axi sheets charts ${spreadsheetId} <chart-id> ${exportReq.flag}${exportReq.path ? `=${shellArg(exportReq.path)}` : ""}\``,
      ],
    );
  }
  let chartId: number | undefined;
  if (chartArg !== undefined) {
    if (!/^\d+$/.test(chartArg)) {
      throw new AxiError(
        `Chart id must be a number (the id column of the listing), got '${chartArg}'`,
        "VALIDATION_ERROR",
        [
          `Run \`gws-axi sheets charts ${spreadsheetId}\` to list the charts and their ids`,
          `To narrow by tab, pass \`--tab ${shellArg(chartArg)}\``,
        ],
      );
    }
    chartId = Number(chartArg);
  }
  return { spreadsheetId, chartId, tab: parsed.values["--tab"], exportReq };
}

export async function sheetsChartsCommand(account: string, args: string[]): Promise<string> {
  const flags = parse(args);
  const api = await sheetsClient(account);
  const data = await getSpreadsheet(api, account, flags.spreadsheetId, CHARTS_FIELDS);
  const state = sheetState(data, flags.spreadsheetId);
  const id = state.meta.id;
  const titles: SheetTitles = new Map(state.sheets.map((s) => [s.gid, s.title]));

  let charts = collectCharts(data, state);
  let tab: SheetRow | undefined;
  if (flags.tab !== undefined) {
    tab = findSheet(state.sheets, flags.tab);
    if (!tab) {
      // The tabs group's error, minus its write-side "Nothing was written".
      const err = sheetNotFound(state, flags.tab);
      throw new AxiError(err.message, err.code, err.suggestions.slice(0, -1));
    }
    const gid = tab.gid;
    charts = charts.filter((c) => c.host.gid === gid);
  }

  const spreadsheet: Record<string, unknown> = { id, title: state.meta.title };
  if (tab) spreadsheet.tab = tab.title;

  if (flags.chartId !== undefined) {
    const chart = charts.find((c) => c.id === flags.chartId);
    if (!chart) throw chartNotFound(id, flags.chartId, collectCharts(data, state), tab);
    let outcome: ExportOutcome | undefined;
    if (flags.exportReq) {
      outcome = writeExport(flags.exportReq, "chart", `${JSON.stringify(chartRecord(chart))}\n`, {
        label: `chart ${chart.id}`,
      });
      if (!outcome.ok) process.exitCode = 1;
    }
    const detail = await chartDetail(api, account, id, chart, titles);
    const head: Record<string, unknown> = {};
    if (outcome?.ok) head.wrote = outcome.wrote;
    const help = [...detail.help];
    help.push(
      `Run \`gws-axi sheets chart-update ${id} ${chart.id} --title "…"\` to change it (chart-move to move it, chart-remove to delete it)`,
    );
    if (outcome) {
      help.push(
        outcome.ok
          ? `Run \`gws-axi sheets chart-update ${id} ${chart.id} --spec ${shellArg(outcome.path)}\` after editing its spec`
          : outcome.helpLine,
      );
    } else {
      help.push(
        `Run \`gws-axi sheets charts ${id} ${chart.id} --json-out\` to save its raw spec for chart-update --spec`,
      );
    }
    return joinBlocks(
      renderObject({ account }),
      renderObject({ spreadsheet }),
      Object.keys(head).length ? renderObject(head) : "",
      outcome && !outcome.ok ? renderObject({ export_error: outcome.error }) : "",
      ...detail.blocks,
      renderHelp(help),
    );
  }
  return renderListing(account, id, spreadsheet, charts, titles, tab);
}

export function chartNotFound(
  id: string,
  chartId: number,
  all: ChartView[],
  tab: SheetRow | undefined,
): AxiError {
  const where = tab ? ` on tab '${tab.title}'` : "";
  const known = all
    .slice(0, 20)
    .map((c) => `${c.id} (${c.title || "untitled"}, ${hostText(c)})`)
    .join(", ");
  return new AxiError(
    `No chart with id ${chartId}${where} in spreadsheet '${id}'`,
    "CHART_NOT_FOUND",
    [
      all.length
        ? `Charts on this spreadsheet: ${known}${all.length > 20 ? `, … (${all.length} in all)` : ""}`
        : "This spreadsheet has no charts",
      `Run \`gws-axi sheets charts ${id}\` to list them`,
    ],
  );
}

const LIST_SCHEMA = [
  field("id"),
  field("title"),
  field("type"),
  field("tab"),
  field("anchor"),
  field("source"),
];

function renderListing(
  account: string,
  id: string,
  spreadsheet: Record<string, unknown>,
  charts: ChartView[],
  titles: SheetTitles,
  tab: SheetRow | undefined,
): string {
  const blocks = [
    renderObject({ account }),
    renderObject({ spreadsheet }),
    renderObject({ count: charts.length }),
  ];
  if (charts.length === 0) {
    blocks.push(
      renderObject({
        charts: tab ? `no charts on tab ${tab.title}` : "no charts in this spreadsheet",
      }),
    );
    return joinBlocks(
      ...blocks,
      renderHelp([
        `Run \`gws-axi sheets tabs ${id}\` to list every sheet`,
        `Run \`gws-axi sheets chart-add ${id} --type column --domain <tab!range> --series <tab!range>\` to add a chart`,
      ]),
    );
  }
  const rows = charts.map((c) => ({
    id: c.id,
    title: c.title,
    type: c.type,
    tab: hostText(c),
    anchor: c.anchor,
    source: sourceText(c.data, titles),
  }));
  blocks.push(renderList("charts", rows, LIST_SCHEMA));
  const help = [
    `Run \`gws-axi sheets charts ${id} <chart-id>\` for one chart's series, header text, axes, legend and position`,
  ];
  const deleted = charts.filter((c) => readsDeletedSheet(c.data, titles)).length;
  if (deleted > 0) {
    help.push(
      `${deleted} chart(s) read from a deleted sheet ([deleted sheet <gid>] in source); the chart shows no data from it`,
    );
  }
  const empty = charts.filter((c) => hasNoSource(c.data)).length;
  if (empty > 0) help.push(noSourceLine(empty));
  const undecoded = charts.filter((c) => !c.decoded).length;
  if (undecoded > 0) {
    help.push(
      `${undecoded} chart(s) of a kind not decoded beyond its kind and source ranges (basic and pie charts are)`,
    );
  }
  help.push(
    `Run \`gws-axi sheets chart-add ${id} --type column --domain <tab!range> --series <tab!range>\` to add a chart`,
  );
  blocks.push(renderHelp(help));
  return joinBlocks(...blocks);
}

/** The chart as `--json-out` and chart-remove's backup write it; `--spec` reads it back. */
export function chartRecord(chart: ChartView): Record<string, unknown> {
  return { chartId: chart.id, position: chart.position, spec: chart.spec };
}

/**
 * The detail view's blocks (chart{}, data[], axes[]) and its read-side help
 * lines, shared by `sheets charts <id> <chart-id>` and every chart write's
 * read-back (specs/commands/sheets-charts-write.md § Output).
 */
export async function chartDetail(
  api: sheets_v4.Sheets,
  account: string,
  id: string,
  chart: ChartView,
  titles: SheetTitles,
): Promise<{ blocks: string[]; help: string[] }> {
  const spec = chart.spec;
  const view: Record<string, unknown> = { id: chart.id, title: chart.title };
  if (chart.subtitle) view.subtitle = chart.subtitle;
  view.kind = chart.kind;
  view.type = chart.type;
  view.tab = hostText(chart);
  view.anchor = chart.anchor;
  view.position = positionText(chart);
  const legend =
    chart.kind === "basicChart"
      ? legendWords(spec.basicChart?.legendPosition)
      : chart.kind === "pieChart"
        ? legendWords(spec.pieChart?.legendPosition)
        : undefined;
  if (legend) view.legend = legend;

  const help: string[] = [];
  const headers = new Map<number, string>();
  if (chart.kind === "basicChart") {
    view.stacked = stackedWords(spec.basicChart?.stackedType);
    const count = spec.basicChart?.headerCount ?? undefined;
    view.header_rows = count === undefined ? "not set (Sheets guesses)" : count;
    if (count !== undefined && count > 0) {
      const wanted: Array<{ index: number; range: string }> = [];
      chart.data.forEach((item, index) => {
        const first = item.sources[0];
        const range = first ? headerRange(first, count, titles) : undefined;
        if (range) wanted.push({ index, range });
      });
      if (wanted.length > 0) {
        try {
          const res = await api.spreadsheets.values.batchGet({
            spreadsheetId: id,
            ranges: wanted.map((w) => w.range),
          });
          const got = res.data.valueRanges ?? [];
          wanted.forEach((w, i) => headers.set(w.index, headerText(got[i]?.values)));
          help.push(
            `Header text is read from the first ${count} row(s) of each range (one values.batchGet)`,
          );
        } catch (err) {
          const code = translateGoogleError(err, {
            account,
            operation: "sheets.spreadsheets.values.batchGet",
          }).code;
          for (const w of wanted) headers.set(w.index, `unknown (${code})`);
          help.push(`Header text unavailable (${code}); the ranges above are complete`);
        }
      }
    }
  }

  const blocks = [renderObject({ chart: view })];
  const dataRows = chart.data.map((item, index) => ({
    role: item.role,
    range: itemText(item, titles),
    header: headers.get(index) ?? "",
  }));
  blocks.push(
    dataRows.length
      ? renderList("data", dataRows, [field("role"), field("range"), field("header")])
      : renderObject({ data: "no source ranges" }),
  );
  if (chart.kind === "basicChart") {
    const axes = (spec.basicChart?.axis ?? []).map((a) => ({
      position: axisWords(a.position),
      title: a.title ?? "",
    }));
    if (axes.length) blocks.push(renderList("axes", axes, [field("position"), field("title")]));
  }

  if (!chart.decoded) {
    help.push(
      `${chart.kind} is not decoded beyond its kind and source ranges; its other settings are not shown`,
    );
  }
  if (readsDeletedSheet(chart.data, titles)) {
    help.push(
      "A range reads from a deleted sheet ([deleted sheet <gid>]); the chart shows no data from it",
    );
  }
  if (hasNoSource(chart.data)) help.push(noSourceLine(1));
  const read = readRange(chart.data, titles);
  if (read) {
    help.push(
      `Run \`gws-axi sheets read ${id} --tab ${shellArg(read.title)}${read.a1 ? ` --range ${read.a1}` : ""}\` to read the cells it plots`,
    );
  }
  return { blocks, help };
}
