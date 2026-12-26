import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { AxiError } from "axi-sdk-js";
import type { sheets_v4 } from "googleapis";
import { sheetsClient, translateGoogleError } from "../../google/client.js";
import { joinBlocks, renderHelp, renderObject } from "../../output/index.js";
import { writeExport } from "../../util/export.js";
import { extraArgumentError, type FlagSpec, type ParsedArgs, parseArgs } from "../../util/flags.js";
import {
  CHARTS_FIELDS,
  type ChartView,
  type SheetTitles,
  chartDataItems,
  chartDetail,
  chartNotFound,
  chartRecord,
  chartTypeWords,
  collectCharts,
  itemText,
  legendWords,
  axisWords,
  positionText,
} from "./charts.js";
import {
  type Anchor,
  type ContentFlags,
  DEFAULT_SIZE,
  type SourcePart,
  type TypeChoice,
  anchorReadRange,
  anchorText,
  applyUpdate,
  buildSpec,
  checkFamilyFlags,
  checkNewSheetTitle,
  checkQualified,
  checkSizes,
  defaultAnchor,
  existingPart,
  overlayPosition,
  parseChartType,
  parseHeaders,
  parseLegend,
  parseSize,
  parseSpecText,
  pickGid,
  resolveAnchor,
  resolveSource,
  sameSpec,
} from "./chart-spec.js";
import { shellArg, spreadsheetNotFound } from "./shared.js";
import { type SheetState, getSpreadsheet, sheetRef, sheetState } from "./tabs.js";

// ---------------------------------------------------------------------------
// sheets chart-add, chart-update, chart-move, chart-remove
// (specs/commands/sheets-charts-write.md). Each: resolve with one
// spreadsheets.get → build → --dry-run stops → one batchUpdate → read the
// chart back with the read side's code.

const CONTENT_VALUE_FLAGS = [
  "--type",
  "--domain",
  "--series",
  "--title",
  "--subtitle",
  "--headers",
  "--legend",
  "--x-title",
  "--y-title",
  "--spec",
];

const NEW_SHEET = { "--new-sheet": "title" };

export const CHART_ADD_FLAGS: FlagSpec = {
  value: [...CONTENT_VALUE_FLAGS, "--at", "--size"],
  boolean: ["--dry-run"],
  optional: ["--new-sheet"],
  optionalValue: NEW_SHEET,
  hints: {
    "--range": "Name the cells with --domain <tab!range> and one --series <tab!range> per series",
    "--tab": "Ranges carry their tab: --domain 'Data!A1:A7'; place the chart with --at 'Data!F2'",
    "--json": "Pass a raw ChartSpec file with --spec <file.json>",
  },
};
export const CHART_UPDATE_FLAGS: FlagSpec = {
  value: CONTENT_VALUE_FLAGS,
  boolean: ["--dry-run"],
  hints: {
    "--at": "Moving a chart is `sheets chart-move <spreadsheetId> <chart-id> --at <tab!cell>`",
    "--size": "Resizing a chart is `sheets chart-move <spreadsheetId> <chart-id> --size <w>x<h>`",
    "--new-sheet": "Moving a chart is `sheets chart-move <spreadsheetId> <chart-id> --new-sheet`",
  },
};
export const CHART_MOVE_FLAGS: FlagSpec = {
  value: ["--at", "--size"],
  boolean: ["--dry-run"],
  optional: ["--new-sheet"],
  optionalValue: NEW_SHEET,
};
export const CHART_REMOVE_FLAGS: FlagSpec = { value: [], boolean: ["--dry-run"] };

const CONTENT_HELP = `  --type <type>        line, column, bar, area, scatter, combo, stepped area
                       (each may be prefixed "stacked" or "100% stacked", not
                       line or scatter), pie, donut — the words sheets charts prints
  --domain <range>     The labels / x axis, with its tab: 'Data!A1:A7'. Join
                       ranges with + for a multi-range domain
  --series <range>     One per series, repeatable, in drawing order; each one row
                       or column, as long as the domain. A pie takes one
  --title <text>       Chart title ("" clears it on update)
  --subtitle <text>    Subtitle
  --headers <n>        Leading header cells in each range (default 1; 0 = data
                       only). Basic charts only
  --legend <pos>       bottom, left, right (default), top, none; labeled for pie
  --x-title <text>     Title of the axis the domain is on (left for bar)
  --y-title <text>     Title of the value axis
  --spec <file.json>   A raw ChartSpec (or the file sheets charts --json-out
                       writes) instead of the flags above, for any chart kind`;

export const CHART_ADD_HELP = `usage: gws-axi sheets chart-add <spreadsheetId> --type <type> --domain <range> --series <range>... [flags]
       gws-axi sheets chart-add <spreadsheetId> --spec <file.json> [--at <tab!cell> | --new-sheet[=<title>]]
args[1]:
  <spreadsheetId>      The spreadsheet ID (the portion of the URL after /d/)
flags[16]:
${CONTENT_HELP}
  --at <tab!cell>      Anchor the chart's top-left corner here: 'Data!F2'. Default:
                       the first empty column right of the data, at the domain's
                       first row (below any chart already there)
  --new-sheet[=<title>]  Put it on a chart sheet of its own (title with =)
  --size <w>x<h>       Pixels, default 600x371. Anchored charts only
  --dry-run            Print the request and stop; nothing is written
  --account <email>    REQUIRED when 2+ accounts are authenticated
examples:
  gws-axi sheets chart-add 1AbC... --type column --domain 'Data!A1:A7' --series 'Data!B1:B7' --series 'Data!C1:C7' --title "Sales vs costs" --account you@example.com
  gws-axi sheets chart-add 1AbC... --type donut --domain 'Data!A1:A7' --series 'Data!D1:D7' --new-sheet="Unit share" --account you@example.com
  gws-axi sheets chart-add 1AbC... --spec histogram.json --at 'Data!H2' --account you@example.com
output:
  action: added, added: chart <id> on <tab> at <cell> (or on chart sheet …),
  then the chart as sheets charts <id> <chart-id> shows it, read back.
notes:
  Ranges are checked first: one row or column wide, every series as long as the
  domain (Google accepts a mismatch silently). Kinds other than basic and pie
  (histogram, treemap, …) are written with --spec. NOT idempotent: running it
  again adds another chart.
`;

export const CHART_UPDATE_HELP = `usage: gws-axi sheets chart-update <spreadsheetId> <chart-id> [content flags] [flags]
       gws-axi sheets chart-update <spreadsheetId> <chart-id> --spec <file.json>
args[2]:
  <spreadsheetId>      The spreadsheet ID (the portion of the URL after /d/)
  <chart-id>           The chart's id (from sheets charts)
flags[13]:
${CONTENT_HELP}
  --dry-run            Print the request and stop; nothing is written
  --account <email>    REQUIRED when 2+ accounts are authenticated
examples:
  gws-axi sheets chart-update 1AbC... 327883329 --title "Q1 sales" --account you@example.com
  gws-axi sheets chart-update 1AbC... 327883329 --type "stacked column" --account you@example.com
  gws-axi sheets chart-update 1AbC... 327883329 --series 'Data!B1:B7' --series 'Data!D1:D7' --account you@example.com
output:
  action: updated, updated{part: old → new}, then the chart read back; or
  action: unchanged when nothing would change (nothing is sent).
notes:
  Changes only what is named; the rest of the spec, styling included, is kept.
  --series replaces the whole series list. --type stays within a family (basic
  to basic, pie to donut); column to pie means chart-remove then chart-add.
  A kind the flags do not decode takes --title/--subtitle or --spec only.
`;

export const CHART_MOVE_HELP = `usage: gws-axi sheets chart-move <spreadsheetId> <chart-id> (--at <tab!cell> | --new-sheet[=<title>]) [--size <w>x<h>] [flags]
       gws-axi sheets chart-move <spreadsheetId> <chart-id> --size <w>x<h>
args[2]:
  <spreadsheetId>      The spreadsheet ID (the portion of the URL after /d/)
  <chart-id>           The chart's id (from sheets charts)
flags[5]:
  --at <tab!cell>      Anchor it here, on any grid tab: 'Summary!B3'. Keeps its size
  --new-sheet[=<title>]  Move it to a chart sheet of its own (title with =)
  --size <w>x<h>       New size in pixels; alone, resizes it where it is
  --dry-run            Print the request and stop; nothing is written
  --account <email>    REQUIRED when 2+ accounts are authenticated
examples:
  gws-axi sheets chart-move 1AbC... 327883329 --at 'Summary!B3' --account you@example.com
  gws-axi sheets chart-move 1AbC... 327883329 --size 800x500 --account you@example.com
  gws-axi sheets chart-move 1AbC... 327883329 --new-sheet="Sales chart" --account you@example.com
output:
  action: moved, moved{from,to}, removed_sheet when it left a chart sheet, then
  the chart read back, and the command that moves it back.
notes:
  A chart moved off a chart sheet takes that sheet with it: Sheets would leave
  it behind, empty.
`;

export const CHART_REMOVE_HELP = `usage: gws-axi sheets chart-remove <spreadsheetId> <chart-id> [flags]
args[2]:
  <spreadsheetId>      The spreadsheet ID (the portion of the URL after /d/)
  <chart-id>           The chart's id (from sheets charts)
flags[2]:
  --dry-run            Print the request and stop; nothing is written
  --account <email>    REQUIRED when 2+ accounts are authenticated
examples:
  gws-axi sheets chart-remove 1AbC... 327883329 --account you@example.com
output:
  action: removed, removed{chart,title,sheet}, backup: <file>, and the chart-add
  command that puts it back.
notes:
  The chart is saved to a private temp file first. A chart on a chart sheet
  takes its sheet with it. The cells it read are never touched.
`;

// ---------------------------------------------------------------------------
// Parsing

function once(parsed: ParsedArgs, flags: string[], command: string): void {
  for (const flag of flags) {
    if (flag === "--series") continue;
    if ((parsed.lists[flag]?.length ?? 0) > 1) {
      throw new AxiError(
        `${flag} was given ${parsed.lists[flag].length} times; it takes one value`,
        "VALIDATION_ERROR",
        [
          `Pass ${flag} once (only --series repeats)`,
          `Run \`gws-axi sheets ${command} --help\` for usage`,
        ],
      );
    }
  }
}

function positionals(parsed: ParsedArgs, want: number, usage: string): string[] {
  const [spreadsheetId, ...rest] = parsed.positionals;
  if (!spreadsheetId) {
    throw new AxiError("Missing spreadsheetId argument", "VALIDATION_ERROR", [
      `Usage: ${usage}`,
      "The spreadsheetId is the portion of the URL after /d/",
    ]);
  }
  const ids = rest.slice(0, want - 1);
  const extra = rest.slice(want - 1);
  if (want > 1 && ids.length < want - 1) {
    throw new AxiError("Missing chart-id argument", "VALIDATION_ERROR", [
      `Usage: ${usage}`,
      `Run \`gws-axi sheets charts ${spreadsheetId}\` to list the charts and their ids`,
    ]);
  }
  if (extra.length) throw extraArgumentError(parsed, extra, `Usage: ${usage}`);
  return [spreadsheetId, ...ids];
}

function chartIdArg(raw: string, spreadsheetId: string): number {
  if (!/^\d+$/.test(raw)) {
    throw new AxiError(
      `Chart id must be a number (the id column of sheets charts), got '${raw}'`,
      "VALIDATION_ERROR",
      [`Run \`gws-axi sheets charts ${spreadsheetId}\` to list the charts and their ids`],
    );
  }
  return Number(raw);
}

/** The content flags as typed, before any range is resolved. */
interface RawContent {
  type?: TypeChoice;
  domain?: string;
  series?: string[];
  headers?: number;
  title?: string;
  subtitle?: string;
  legend?: string;
  xTitle?: string;
  yTitle?: string;
  specFile?: string;
}

function rawContent(parsed: ParsedArgs): RawContent {
  const v = parsed.values;
  const c: RawContent = {};
  if (v["--type"] !== undefined) c.type = parseChartType(v["--type"]);
  if (v["--domain"] !== undefined) {
    checkQualified("--domain", v["--domain"]);
    c.domain = v["--domain"];
  }
  if (parsed.lists["--series"]) {
    for (const s of parsed.lists["--series"]) checkQualified("--series", s);
    c.series = parsed.lists["--series"];
  }
  if (v["--headers"] !== undefined) c.headers = parseHeaders(v["--headers"]);
  if (v["--title"] !== undefined) c.title = v["--title"];
  if (v["--subtitle"] !== undefined) c.subtitle = v["--subtitle"];
  if (v["--legend"] !== undefined) c.legend = parseLegend(v["--legend"]);
  if (v["--x-title"] !== undefined) c.xTitle = v["--x-title"];
  if (v["--y-title"] !== undefined) c.yTitle = v["--y-title"];
  if (v["--spec"] !== undefined) c.specFile = v["--spec"];
  if (c.specFile !== undefined) {
    const others = CONTENT_VALUE_FLAGS.filter((f) => f !== "--spec" && parsed.lists[f]);
    if (others.length) {
      throw new AxiError(
        `--spec replaces the content flags; drop ${others.join(", ")} or the --spec file`,
        "VALIDATION_ERROR",
        ["Put those settings in the spec file, or use the flags without --spec"],
      );
    }
  }
  return c;
}

async function readSpecFile(file: string): Promise<sheets_v4.Schema$ChartSpec> {
  let text: string;
  try {
    text = await readFile(resolve(process.cwd(), file), "utf8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    throw new AxiError(
      `--spec ${file}: ${code === "ENOENT" ? "no such file" : code === "EISDIR" ? "is a directory" : (code ?? "unreadable")}`,
      "VALIDATION_ERROR",
      [
        "Pass a JSON file holding one ChartSpec, e.g. from `gws-axi sheets charts <id> <chart-id> --json-out`",
      ],
    );
  }
  return parseSpecText(text, file);
}

/** The `position` flags shared by add and move. */
interface PositionFlags {
  at?: string;
  newSheet: boolean;
  newSheetTitle?: string;
  size?: { width: number; height: number };
}

function positionFlags(parsed: ParsedArgs): PositionFlags {
  const p: PositionFlags = { newSheet: parsed.booleans.has("--new-sheet") };
  if (parsed.values["--new-sheet"] !== undefined) p.newSheetTitle = parsed.values["--new-sheet"];
  if (parsed.values["--at"] !== undefined) p.at = parsed.values["--at"];
  if (parsed.values["--size"] !== undefined) p.size = parseSize(parsed.values["--size"]);
  if (p.newSheet && p.at !== undefined) {
    throw new AxiError(
      "--at and --new-sheet are two different places; pass one",
      "VALIDATION_ERROR",
      ["--at <tab!cell> overlays the chart on a grid tab; --new-sheet gives it a sheet of its own"],
    );
  }
  if (p.newSheet && p.size) {
    throw new AxiError(
      "--size is for an anchored chart; a chart sheet's chart fills its sheet",
      "VALIDATION_ERROR",
      ["Drop --size, or use --at <tab!cell> --size <w>x<h>"],
    );
  }
  return p;
}

// ---------------------------------------------------------------------------
// Shared steps

interface Loaded {
  api: sheets_v4.Sheets;
  data: sheets_v4.Schema$Spreadsheet;
  state: SheetState;
  id: string;
  titles: SheetTitles;
  charts: ChartView[];
}

async function load(account: string, spreadsheetId: string): Promise<Loaded> {
  const api = await sheetsClient(account);
  const data = await getSpreadsheet(api, account, spreadsheetId, CHARTS_FIELDS);
  const state = sheetState(data, spreadsheetId);
  const titles: SheetTitles = new Map(state.sheets.map((s) => [s.gid, s.title]));
  return { api, data, state, id: state.meta.id, titles, charts: collectCharts(data, state) };
}

function findChart(l: Loaded, chartId: number): ChartView {
  const chart = l.charts.find((c) => c.id === chartId);
  if (!chart) throw chartNotFound(l.id, chartId, l.charts, undefined);
  return chart;
}

function acct(account: string): string {
  return ` --account ${account}`;
}

/** Resolve --domain/--series against the tabs. */
function resolveContent(raw: RawContent, state: SheetState): ContentFlags {
  const f: ContentFlags = {
    type: raw.type,
    headers: raw.headers,
    title: raw.title,
    subtitle: raw.subtitle,
    legend: raw.legend,
    xTitle: raw.xTitle,
    yTitle: raw.yTitle,
  };
  if (raw.domain !== undefined) f.domain = resolveSource("--domain", raw.domain, state);
  if (raw.series) f.series = raw.series.map((s) => resolveSource("--series", s, state));
  return f;
}

async function send(
  l: Loaded,
  account: string,
  requests: sheets_v4.Schema$Request[],
  opts: { unconfirmed?: string } = {},
): Promise<sheets_v4.Schema$Response[]> {
  try {
    const res = await l.api.spreadsheets.batchUpdate({
      spreadsheetId: l.id,
      requestBody: { requests },
    });
    return res.data.replies ?? [];
  } catch (err) {
    const status = (err as { code?: unknown; response?: unknown }).code;
    const noAnswer =
      !(err as { response?: unknown }).response && (typeof status !== "number" || status === 0);
    if (opts.unconfirmed && (noAnswer || (typeof status === "number" && status >= 500))) {
      throw new AxiError(
        `The chart request was sent but its outcome is unknown (${noAnswer ? "no answer" : `server error ${status}`}): the chart may exist`,
        "WRITE_UNCONFIRMED",
        [
          `Run \`gws-axi sheets charts ${l.id}\` to see whether it was added before running again`,
          opts.unconfirmed,
        ],
      );
    }
    const translated = translateGoogleError(err, {
      account,
      operation: "sheets.spreadsheets.batchUpdate",
    });
    if (translated.code === "NOT_FOUND") throw spreadsheetNotFound(l.id, account);
    throw translated;
  }
}

function header(account: string, l: Loaded): string[] {
  return [
    renderObject({ account }),
    renderObject({ spreadsheet: { id: l.id, title: l.state.meta.title } }),
  ];
}

function dryRun(
  account: string,
  l: Loaded,
  would: string,
  extra: Record<string, unknown>,
  requests: sheets_v4.Schema$Request[],
  help: string[],
): string {
  return joinBlocks(
    ...header(account, l),
    renderObject({ dry_run: true, would, ...extra }),
    renderObject({ request: { requests } }),
    renderHelp(["Nothing was written; run again without --dry-run to send this request", ...help]),
  );
}

function whereText(c: ChartView): string {
  return c.chartSheet
    ? `on chart sheet ${c.host.title} (gid ${c.host.gid})`
    : `on ${c.host.title} at ${c.anchor}`;
}

function nextHelp(id: string, chartId: number, account: string): string[] {
  return [
    `Run \`gws-axi sheets chart-update ${id} ${chartId} --title "…"${acct(account)}\` to change it`,
    `Run \`gws-axi sheets chart-move ${id} ${chartId} --at <tab!cell>${acct(account)}\` to move it`,
    `Run \`gws-axi sheets chart-remove ${id} ${chartId}${acct(account)}\` to delete it`,
  ];
}

/** The chart after the write, or undefined when it cannot be found. */
async function readBack(
  l: Loaded,
  account: string,
  chartId: number,
): Promise<{ after: Loaded; chart?: ChartView }> {
  const after = await load(account, l.id);
  return { after, chart: after.charts.find((c) => c.id === chartId) };
}

function unconfirmed(
  account: string,
  l: Loaded,
  what: string,
  chartId: number | undefined,
): string {
  process.exitCode = 1;
  return joinBlocks(
    ...header(account, l),
    renderObject({ action: what, confirmed: false }),
    renderHelp([
      `The request was accepted, but chart ${chartId ?? "(no id returned)"} is not in the spreadsheet on reading it back`,
      `Run \`gws-axi sheets charts ${l.id}\` to see what the spreadsheet holds before trying again`,
    ]),
  );
}

/** Where a chart is, as a command that puts a chart back there. */
function placeFlags(c: ChartView): string {
  if (c.chartSheet) return `--new-sheet=${shellArg(c.host.title)}`;
  const o = c.position.overlayPosition;
  const row = o?.anchorCell?.rowIndex ?? 0;
  const col = o?.anchorCell?.columnIndex ?? 0;
  const size =
    o?.widthPixels && o?.heightPixels ? ` --size ${o.widthPixels}x${o.heightPixels}` : "";
  return `--at ${shellArg(anchorText(c.host, row, col))}${size}`;
}

// ---------------------------------------------------------------------------
// chart-add

const ADD_USAGE =
  "gws-axi sheets chart-add <spreadsheetId> (--type <type> --domain <range> --series <range>... | --spec <file.json>) [--at <tab!cell> | --new-sheet[=<title>]] [--size <w>x<h>]";

export async function sheetsChartAddCommand(account: string, args: string[]): Promise<string> {
  const parsed = parseArgs(args, CHART_ADD_FLAGS, "sheets chart-add");
  once(parsed, [...CONTENT_VALUE_FLAGS, "--at", "--size"], "chart-add");
  const [spreadsheetId] = positionals(parsed, 1, ADD_USAGE);
  const raw = rawContent(parsed);
  const pos = positionFlags(parsed);
  let fileSpec: sheets_v4.Schema$ChartSpec | undefined;
  if (raw.specFile !== undefined) {
    fileSpec = await readSpecFile(raw.specFile);
  } else {
    if (!raw.type) {
      throw new AxiError("chart-add needs --type (or --spec <file.json>)", "VALIDATION_ERROR", [
        `Usage: ${ADD_USAGE}`,
        "Types: line, column, bar, area, scatter, combo, stepped area, pie, donut",
      ]);
    }
    if (raw.domain === undefined || !raw.series?.length) {
      throw new AxiError(`chart-add needs --domain and at least one --series`, "VALIDATION_ERROR", [
        `For example --domain 'Data!A1:A7' --series 'Data!B1:B7'`,
        `Usage: ${ADD_USAGE}`,
      ]);
    }
    checkFamilyFlags(
      raw.type.family,
      { ...raw, domain: undefined, series: raw.series.map(() => []) },
      raw.type.words,
    );
  }

  const l = await load(account, spreadsheetId);
  let spec: sheets_v4.Schema$ChartSpec;
  let parts: SourcePart[] = [];
  const ranges: Record<string, string> = {};
  if (fileSpec) {
    spec = fileSpec;
    for (const r of chartDataItems(spec).flatMap((i) => i.sources)) {
      const p = existingPart(r, l.state, l.titles);
      if (p) parts.push(p);
    }
  } else {
    const f = resolveContent(raw, l.state);
    const domain = f.domain as SourcePart[];
    const series = f.series as SourcePart[][];
    checkSizes(domain, series);
    spec = buildSpec(f);
    parts = [...domain, ...series.flat()];
    ranges.domain = domain.map((p) => p.text).join("+");
    series.forEach((s, i) => {
      ranges[series.length > 1 ? `series_${i + 1}` : "series"] = s.map((p) => p.text).join("+");
    });
  }

  // Position.
  const requests: sheets_v4.Schema$Request[] = [];
  let anchor: Anchor | undefined;
  let placed: string;
  const size = pos.size ?? DEFAULT_SIZE;
  if (pos.newSheet) {
    if (pos.newSheetTitle !== undefined) {
      checkNewSheetTitle(pos.newSheetTitle, l.state);
      const gid = pickGid(l.state.sheets);
      requests.push({ addChart: { chart: { spec, position: { sheetId: gid } } } });
      requests.push({
        updateSheetProperties: {
          properties: { sheetId: gid, title: pos.newSheetTitle },
          fields: "title",
        },
      });
      placed = `a new chart sheet titled ${pos.newSheetTitle}`;
    } else {
      requests.push({ addChart: { chart: { spec, position: { newSheet: true } } } });
      placed = "a new chart sheet";
    }
  } else {
    if (pos.at !== undefined) {
      anchor = resolveAnchor(pos.at, l.state);
    } else {
      const domainGid = parts[0]?.range.sheetId ?? undefined;
      const sheet = l.state.sheets.find((s) => s.gid === (domainGid ?? -1));
      if (!sheet) {
        throw new AxiError(
          "The spec reads no cells on a grid tab, so there is no data to place the chart beside",
          "VALIDATION_ERROR",
          ["Pass --at <tab!cell> or --new-sheet", "Nothing was written"],
        );
      }
      const rects = parts.filter((p) => (p.range.sheetId ?? 0) === sheet.gid).map((p) => p.rect);
      let values: unknown[][] = [];
      try {
        const res = await l.api.spreadsheets.values.get({
          spreadsheetId: l.id,
          range: anchorReadRange(sheet, rects),
        });
        values = (res.data.values as unknown[][] | undefined) ?? [];
      } catch (err) {
        throw translateGoogleError(err, { account, operation: "sheets.spreadsheets.values.get" });
      }
      const occupants = l.charts
        .filter((c) => !c.chartSheet && c.host.gid === sheet.gid)
        .map((c) => ({
          row: c.position.overlayPosition?.anchorCell?.rowIndex ?? 0,
          col: c.position.overlayPosition?.anchorCell?.columnIndex ?? 0,
          height: c.position.overlayPosition?.heightPixels ?? DEFAULT_SIZE.height,
        }));
      anchor = defaultAnchor({
        sheet,
        rects,
        values,
        firstRow: parts[0].rect.r0,
        occupants,
        height: size.height,
      });
    }
    requests.push({ addChart: { chart: { spec, position: overlayPosition(anchor, size) } } });
    placed = `${anchor.sheet.title} at ${anchorText(anchor.sheet, anchor.row, anchor.col).split("!").pop()}`;
  }

  if (parsed.booleans.has("--dry-run")) {
    const extra: Record<string, unknown> = {};
    if (Object.keys(ranges).length) extra.ranges = ranges;
    if (anchor) {
      extra.anchor = `${anchorText(anchor.sheet, anchor.row, anchor.col)}${pos.at === undefined ? " (chosen: right of the data)" : ""}`;
      extra.size = `${size.width}x${size.height}`;
    }
    return dryRun(
      account,
      l,
      `add a ${raw.type?.words ?? chartTypeWords(spec)} chart on ${placed}`,
      extra,
      requests,
      [],
    );
  }

  const replies = await send(l, account, requests, {
    unconfirmed: "Adding again without checking may leave two copies of the chart",
  });
  const chartId = replies[0]?.addChart?.chart?.chartId ?? undefined;
  if (chartId == null) return unconfirmed(account, l, "added", undefined);
  const { after, chart } = await readBack(l, account, chartId);
  if (!chart) return unconfirmed(account, after, "added", chartId);

  const head: Record<string, unknown> = {
    action: "added",
    added: `chart ${chart.id} ${whereText(chart)}`,
  };
  if (anchor && pos.at === undefined)
    head.anchor = "chosen: the first empty column right of the data";
  const warnings: string[] = [];
  if (raw.type && chart.type !== raw.type.words)
    warnings.push(`type is ${chart.type}, not ${raw.type.words} as requested`);
  if (raw.title && chart.title !== raw.title)
    warnings.push(`title is ${JSON.stringify(chart.title)}, not ${JSON.stringify(raw.title)}`);
  if (warnings.length) {
    head.warning = warnings.join("; ");
    process.exitCode = 1;
  }
  const detail = await chartDetail(after.api, account, after.id, chart, after.titles);
  return joinBlocks(
    ...header(account, after),
    renderObject(head),
    ...detail.blocks,
    renderHelp([...nextHelp(after.id, chart.id, account), ...detail.help]),
  );
}

// ---------------------------------------------------------------------------
// chart-update

const UPDATE_USAGE =
  "gws-axi sheets chart-update <spreadsheetId> <chart-id> [content flags | --spec <file.json>]";

/** The parts `updated:` compares, in the read side's words. */
function describe(spec: sheets_v4.Schema$ChartSpec, titles: SheetTitles): Record<string, string> {
  const items = chartDataItems(spec);
  const out: Record<string, string> = {
    title: spec.title ?? "",
    subtitle: spec.subtitle ?? "",
    type: chartTypeWords(spec),
    domain: items
      .filter((i) => i.role.startsWith("domain"))
      .map((i) => itemText(i, titles))
      .join(", "),
    series: items
      .filter((i) => !i.role.startsWith("domain"))
      // The role's suffix ("(right axis)", "(line)") is part of what changed.
      .map((i) => `${itemText(i, titles)}${i.role.replace(/^series( \d+)?/, "")}`)
      .join(", "),
  };
  if (spec.basicChart) {
    const b = spec.basicChart;
    out.headers = b.headerCount == null ? "" : String(b.headerCount);
    out.legend = legendWords(b.legendPosition) ?? "";
    for (const a of b.axis ?? []) out[`${axisWords(a.position)} axis title`] = a.title ?? "";
  } else if (spec.pieChart) {
    out.legend = legendWords(spec.pieChart.legendPosition) ?? "";
  }
  return out;
}

function changes(
  before: Record<string, string>,
  after: Record<string, string>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
    const a = before[key] ?? "";
    const b = after[key] ?? "";
    if (a !== b) out[key] = `${a === "" ? "(none)" : a} → ${b === "" ? "(none)" : b}`;
  }
  return out;
}

export async function sheetsChartUpdateCommand(account: string, args: string[]): Promise<string> {
  const parsed = parseArgs(args, CHART_UPDATE_FLAGS, "sheets chart-update");
  once(parsed, CONTENT_VALUE_FLAGS, "chart-update");
  const [spreadsheetId, chartArg] = positionals(parsed, 2, UPDATE_USAGE);
  const chartId = chartIdArg(chartArg, spreadsheetId);
  const raw = rawContent(parsed);
  if (!CONTENT_VALUE_FLAGS.some((f) => parsed.lists[f])) {
    throw new AxiError(
      "Nothing to change: name at least one content flag, or --spec",
      "VALIDATION_ERROR",
      [`Usage: ${UPDATE_USAGE}`, `Run \`gws-axi sheets chart-update --help\` for the flags`],
    );
  }
  const fileSpec = raw.specFile !== undefined ? await readSpecFile(raw.specFile) : undefined;

  const l = await load(account, spreadsheetId);
  const before = findChart(l, chartId);
  let spec: sheets_v4.Schema$ChartSpec;
  if (fileSpec) {
    spec = fileSpec;
  } else {
    const f = resolveContent(raw, l.state);
    spec = applyUpdate(before.spec, f);
    if (f.domain || f.series) {
      // The size check, against whichever of domain and series is kept.
      const items = chartDataItems(spec);
      const toParts = (sources: sheets_v4.Schema$GridRange[]) =>
        sources.map((r) => existingPart(r, l.state, l.titles));
      const domainItem = items.find((i) => i.role.startsWith("domain"));
      const domain = toParts(domainItem?.sources ?? []);
      const series = items
        .filter((i) => !i.role.startsWith("domain"))
        .map((i) => toParts(i.sources));
      if (domain.every(Boolean) && series.every((s) => s.every(Boolean))) {
        checkSizes(domain as SourcePart[], series as SourcePart[][]);
      }
    }
  }

  if (sameSpec(spec, before.spec)) {
    return joinBlocks(
      ...header(account, l),
      renderObject({
        action: "unchanged",
        chart: { id: before.id, title: before.title, type: before.type },
      }),
      renderHelp([
        "Already as requested; nothing was written",
        `Run \`gws-axi sheets charts ${l.id} ${before.id}\` for its detail`,
      ]),
    );
  }
  const requests: sheets_v4.Schema$Request[] = [{ updateChartSpec: { chartId, spec } }];
  const planned = changes(describe(before.spec, l.titles), describe(spec, l.titles));
  if (parsed.booleans.has("--dry-run")) {
    return dryRun(
      account,
      l,
      `update chart ${chartId}`,
      Object.keys(planned).length
        ? { updated: planned }
        : { updated: "styling only (from --spec)" },
      requests,
      [],
    );
  }
  await send(l, account, requests);
  const { after, chart } = await readBack(l, account, chartId);
  if (!chart) return unconfirmed(account, after, "updated", chartId);
  const done = changes(describe(before.spec, l.titles), describe(chart.spec, after.titles));
  const head: Record<string, unknown> = { action: "updated" };
  head.updated = Object.keys(done).length
    ? done
    : "spec replaced; no part sheets charts shows changed";
  if (raw.type && chart.type !== raw.type.words) {
    head.warning = `type is ${chart.type}, not ${raw.type.words} as requested`;
    process.exitCode = 1;
  }
  const detail = await chartDetail(after.api, account, after.id, chart, after.titles);
  return joinBlocks(
    ...header(account, after),
    renderObject(head),
    ...detail.blocks,
    renderHelp([...nextHelp(after.id, chart.id, account), ...detail.help]),
  );
}

// ---------------------------------------------------------------------------
// chart-move

const MOVE_USAGE =
  "gws-axi sheets chart-move <spreadsheetId> <chart-id> (--at <tab!cell> | --new-sheet[=<title>] | --size <w>x<h>)";

export async function sheetsChartMoveCommand(account: string, args: string[]): Promise<string> {
  const parsed = parseArgs(args, CHART_MOVE_FLAGS, "sheets chart-move");
  once(parsed, ["--at", "--size"], "chart-move");
  const [spreadsheetId, chartArg] = positionals(parsed, 2, MOVE_USAGE);
  const chartId = chartIdArg(chartArg, spreadsheetId);
  const pos = positionFlags(parsed);
  if (!pos.newSheet && pos.at === undefined && !pos.size) {
    throw new AxiError(
      "Nothing to move: pass --at <tab!cell>, --new-sheet or --size",
      "VALIDATION_ERROR",
      [`Usage: ${MOVE_USAGE}`],
    );
  }
  const l = await load(account, spreadsheetId);
  const chart = findChart(l, chartId);
  const o = chart.position.overlayPosition;
  const currentSize =
    o?.widthPixels && o?.heightPixels
      ? { width: o.widthPixels, height: o.heightPixels }
      : undefined;
  const unchanged = (why: string, help: string[] = []) =>
    joinBlocks(
      ...header(account, l),
      renderObject({
        action: "unchanged",
        chart: { id: chart.id, title: chart.title, position: positionText(chart) },
      }),
      renderHelp([why, ...help]),
    );

  const requests: sheets_v4.Schema$Request[] = [];
  let to: string;
  let removedSheet: string | undefined;
  if (pos.newSheet) {
    if (chart.chartSheet) {
      return unchanged("Already on a chart sheet of its own; nothing was written", [
        `Run \`gws-axi sheets tabs update ${l.id} ${sheetRef(l.state.sheets, chart.host)} --title <title>${acct(account)}\` to rename that sheet`,
      ]);
    }
    if (pos.newSheetTitle !== undefined) {
      checkNewSheetTitle(pos.newSheetTitle, l.state);
      const gid = pickGid(l.state.sheets);
      requests.push({
        updateEmbeddedObjectPosition: {
          objectId: chartId,
          newPosition: { sheetId: gid },
          fields: "sheetId",
        },
      });
      requests.push({
        updateSheetProperties: {
          properties: { sheetId: gid, title: pos.newSheetTitle },
          fields: "title",
        },
      });
      to = `a new chart sheet titled ${pos.newSheetTitle}`;
    } else {
      requests.push({
        updateEmbeddedObjectPosition: {
          objectId: chartId,
          newPosition: { newSheet: true },
          fields: "newSheet",
        },
      });
      to = "a new chart sheet";
    }
  } else if (pos.at !== undefined) {
    const anchor = resolveAnchor(pos.at, l.state);
    const size = pos.size ?? currentSize ?? DEFAULT_SIZE;
    const same =
      !chart.chartSheet &&
      chart.host.gid === anchor.sheet.gid &&
      (o?.anchorCell?.rowIndex ?? 0) === anchor.row &&
      (o?.anchorCell?.columnIndex ?? 0) === anchor.col &&
      !(o?.offsetXPixels ?? 0) &&
      !(o?.offsetYPixels ?? 0) &&
      currentSize?.width === size.width &&
      currentSize?.height === size.height;
    if (same) return unchanged("Already there at that size; nothing was written");
    const position = overlayPosition(anchor, size);
    position.overlayPosition = { ...position.overlayPosition, offsetXPixels: 0, offsetYPixels: 0 };
    requests.push({
      updateEmbeddedObjectPosition: {
        objectId: chartId,
        newPosition: position,
        fields: "anchorCell,offsetXPixels,offsetYPixels,widthPixels,heightPixels",
      },
    });
    to = `${anchorText(anchor.sheet, anchor.row, anchor.col)}, ${size.width}x${size.height} px`;
    if (chart.chartSheet) {
      // Observed: the vacated chart sheet stays behind, empty.
      requests.push({ deleteSheet: { sheetId: chart.host.gid } });
      removedSheet = `${chart.host.title} (gid ${chart.host.gid}, the chart sheet it left)`;
    }
  } else {
    const size = pos.size as { width: number; height: number };
    if (chart.chartSheet) {
      throw new AxiError(
        "This chart fills a chart sheet of its own, so it has no size to change",
        "VALIDATION_ERROR",
        [
          `Run \`gws-axi sheets chart-move ${l.id} ${chartId} --at <tab!cell> --size ${size.width}x${size.height}${acct(account)}\` to put it on a grid tab at that size`,
        ],
      );
    }
    if (currentSize?.width === size.width && currentSize?.height === size.height) {
      return unchanged("Already that size; nothing was written");
    }
    requests.push({
      updateEmbeddedObjectPosition: {
        objectId: chartId,
        newPosition: { overlayPosition: { widthPixels: size.width, heightPixels: size.height } },
        fields: "widthPixels,heightPixels",
      },
    });
    to = `${size.width}x${size.height} px where it is`;
  }

  const back = `Run \`gws-axi sheets chart-move ${l.id} ${chartId} ${placeFlags(chart)}${acct(account)}\` to move it back`;
  if (parsed.booleans.has("--dry-run")) {
    const extra: Record<string, unknown> = { from: positionText(chart), to };
    if (removedSheet) extra.removes_sheet = removedSheet;
    return dryRun(account, l, `move chart ${chartId}`, extra, requests, []);
  }
  await send(l, account, requests);
  const { after, chart: moved } = await readBack(l, account, chartId);
  if (!moved) return unconfirmed(account, after, "moved", chartId);
  const head: Record<string, unknown> = {
    action: "moved",
    moved: { from: positionText(chart), to: positionText(moved) },
  };
  if (removedSheet) head.removed_sheet = removedSheet;
  const detail = await chartDetail(after.api, account, after.id, moved, after.titles);
  return joinBlocks(
    ...header(account, after),
    renderObject(head),
    ...detail.blocks,
    renderHelp([back, ...nextHelp(after.id, moved.id, account).slice(0, 1), ...detail.help]),
  );
}

// ---------------------------------------------------------------------------
// chart-remove

const REMOVE_USAGE = "gws-axi sheets chart-remove <spreadsheetId> <chart-id>";

export async function sheetsChartRemoveCommand(account: string, args: string[]): Promise<string> {
  const parsed = parseArgs(args, CHART_REMOVE_FLAGS, "sheets chart-remove");
  const [spreadsheetId, chartArg] = positionals(parsed, 2, REMOVE_USAGE);
  const chartId = chartIdArg(chartArg, spreadsheetId);
  const l = await load(account, spreadsheetId);
  const chart = findChart(l, chartId);
  const requests: sheets_v4.Schema$Request[] = [{ deleteEmbeddedObject: { objectId: chartId } }];
  // Observed: deleting a chart sheet's chart leaves the sheet behind, empty.
  if (chart.chartSheet) requests.push({ deleteSheet: { sheetId: chart.host.gid } });
  const removed: Record<string, unknown> = {
    chart: chart.id,
    title: chart.title,
    type: chart.type,
  };
  if (chart.chartSheet)
    removed.sheet = `${chart.host.title} (gid ${chart.host.gid}, chart sheet; deleted with it)`;
  else removed.was = `on ${chart.host.title} at ${chart.anchor}`;

  if (parsed.booleans.has("--dry-run")) {
    return dryRun(account, l, `remove chart ${chartId}`, { removes: removed }, requests, [
      "A real run saves the chart to a private temp file first, for chart-add --spec",
    ]);
  }

  const backup = writeExport(
    { format: "json", flag: "backup" },
    "chart-backup",
    `${JSON.stringify(chartRecord(chart))}\n`,
    {
      label: `chart ${chart.id}`,
    },
  );
  await send(l, account, requests);
  const after = await load(account, l.id);
  const still = after.charts.find((c) => c.id === chartId);
  const head: Record<string, unknown> = { action: "removed", removed };
  head.backup = backup.ok ? backup.path : `unavailable (${backup.error.message})`;
  const help: string[] = [];
  if (still) {
    head.confirmed = false;
    process.exitCode = 1;
    help.push(
      `Chart ${chartId} is still there on reading back; run \`gws-axi sheets charts ${l.id}\` to check`,
    );
  }
  if (backup.ok) {
    help.push(
      `Run \`gws-axi sheets chart-add ${l.id} --spec ${shellArg(backup.path)} ${placeFlags(chart)}${acct(account)}\` to put it back (as a new chart id)`,
    );
  }
  help.push(`Run \`gws-axi sheets charts ${l.id}\` to list the charts left`);
  return joinBlocks(...header(account, after), renderObject(head), renderHelp(help));
}
