import { AxiError } from "axi-sdk-js";
import type { sheets_v4 } from "googleapis";
import {
  type GridRect,
  cellA1,
  displayTitle,
  parseA1,
  shellArg,
  splitQualifiedRange,
  toRect,
} from "./shared.js";
import { type SheetRow, type SheetState, findSheet, sheetNotFound } from "./tabs.js";
import { type SheetTitles, chartKind, gridRangeCells, rangeA1, rangeGid } from "./charts.js";

// ---------------------------------------------------------------------------
// What the chart writes build (specs/commands/sheets-charts-write.md), kept out
// of the command handlers: --type words, ranges and the size check, a spec from
// flags, an update applied to a current spec, the --spec file, the default
// anchor, and the request bodies. Pure, apart from the random gid.

type Spec = sheets_v4.Schema$ChartSpec;
type GridRange = sheets_v4.Schema$GridRange;
type ChartData = sheets_v4.Schema$ChartData;

/** The editor's default chart size. */
export const DEFAULT_SIZE = { width: 600, height: 371 };
/** Sheets' default row height, for stacking a default anchor below another chart. */
const ROW_PX = 21;
/** The hole a donut gets (the editor's own default). */
export const DONUT_HOLE = 0.5;

// ---------------------------------------------------------------------------
// --type

export type TypeChoice =
  | {
      family: "basic";
      chartType: string;
      stackedType?: "STACKED" | "PERCENT_STACKED";
      words: string;
    }
  | { family: "pie"; donut: boolean; words: string };

const BASIC_TYPES: Record<string, string> = {
  line: "LINE",
  column: "COLUMN",
  bar: "BAR",
  area: "AREA",
  scatter: "SCATTER",
  combo: "COMBO",
  "stepped area": "STEPPED_AREA",
};
const UNSTACKABLE = new Set(["line", "scatter"]);
const SPEC_ONLY = [
  "histogram",
  "bubble",
  "candlestick",
  "org",
  "scorecard",
  "treemap",
  "waterfall",
];

export const TYPE_WORDS = [
  ...Object.keys(BASIC_TYPES),
  "stacked <column|bar|area|combo|stepped area>",
  "100% stacked <…>",
  "pie",
  "donut",
];

function specOnly(raw: string): AxiError {
  return new AxiError(
    `'${raw}' charts are written with --spec only; --type covers basic charts, pie and donut`,
    "VALIDATION_ERROR",
    [
      "Write the chart's ChartSpec (as the Sheets API defines it) to a JSON file and pass --spec <file>",
      "Run `gws-axi sheets charts <spreadsheetId> <chart-id> --json-out` on a chart like it to start from its spec",
    ],
  );
}

/** `--type` words → the kind to write. The words are the read side's `type` column. */
export function parseChartType(raw: string): TypeChoice {
  const text = raw.trim().toLowerCase().replace(/\s+/g, " ");
  if (text === "pie") return { family: "pie", donut: false, words: "pie" };
  if (text === "donut") return { family: "pie", donut: true, words: "donut" };
  let rest = text;
  let stackedType: "STACKED" | "PERCENT_STACKED" | undefined;
  if (rest.startsWith("100% stacked ")) {
    stackedType = "PERCENT_STACKED";
    rest = rest.slice("100% stacked ".length);
  } else if (rest.startsWith("stacked ")) {
    stackedType = "STACKED";
    rest = rest.slice("stacked ".length);
  }
  const base = BASIC_TYPES[rest];
  if (base) {
    if (stackedType && UNSTACKABLE.has(rest)) {
      throw new AxiError(`A ${rest} chart cannot be stacked`, "VALIDATION_ERROR", [
        `Stacking is for column, bar, area, combo and stepped area; use --type ${rest} alone`,
      ]);
    }
    return { family: "basic", chartType: base, stackedType, words: text };
  }
  if (/^3d\b/.test(text) || SPEC_ONLY.includes(rest) || SPEC_ONLY.includes(text)) {
    throw specOnly(raw);
  }
  throw new AxiError(`Unknown --type: ${raw}`, "VALIDATION_ERROR", [
    `Valid types: ${TYPE_WORDS.join(", ")}`,
    "Other kinds (histogram, treemap, waterfall, …) are written with --spec <file>",
  ]);
}

// ---------------------------------------------------------------------------
// --legend

const LEGENDS: Record<string, string> = {
  bottom: "BOTTOM_LEGEND",
  left: "LEFT_LEGEND",
  right: "RIGHT_LEGEND",
  top: "TOP_LEGEND",
  none: "NO_LEGEND",
  labeled: "LABELED_LEGEND",
};

export function parseLegend(raw: string): string {
  const value = LEGENDS[raw.trim().toLowerCase()];
  if (!value) {
    throw new AxiError(`Unknown --legend: ${raw}`, "VALIDATION_ERROR", [
      `Valid positions: ${Object.keys(LEGENDS).join(", ")} (labeled is for pie and donut only)`,
    ]);
  }
  return value;
}

// ---------------------------------------------------------------------------
// --size, --headers

export function parseSize(raw: string): { width: number; height: number } {
  const m = /^\s*(\d+)\s*[x×]\s*(\d+)\s*$/i.exec(raw);
  const width = m ? Number(m[1]) : 0;
  const height = m ? Number(m[2]) : 0;
  if (!m || width < 1 || height < 1) {
    throw new AxiError(
      `--size expects <width>x<height> in pixels, got: ${raw}`,
      "VALIDATION_ERROR",
      [`For example --size ${DEFAULT_SIZE.width}x${DEFAULT_SIZE.height} (the editor's default)`],
    );
  }
  return { width, height };
}

export function parseHeaders(raw: string): number {
  if (!/^\d+$/.test(raw.trim())) {
    throw new AxiError(
      `--headers expects a whole number (0 or more), got: ${raw}`,
      "VALIDATION_ERROR",
      [
        "--headers 1 (the default) when each range starts with a header cell, 0 when it is data only",
      ],
    );
  }
  return Number(raw.trim());
}

// ---------------------------------------------------------------------------
// Ranges

/** One source range, resolved: what was typed, where it is, and its cells closed against the grid. */
export interface SourcePart {
  text: string;
  range: GridRange;
  rect: GridRect;
}

/** Split `A!A1:A4+'B+C'!A1:A3` on the `+` outside quotes. */
export function splitParts(raw: string): string[] {
  const parts: string[] = [];
  let cur = "";
  let quoted = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === "'") {
      // `''` inside a quoted title is an escaped quote.
      if (quoted && raw[i + 1] === "'") {
        cur += "''";
        i++;
        continue;
      }
      quoted = !quoted;
    }
    if (ch === "+" && !quoted) {
      parts.push(cur.trim());
      cur = "";
      continue;
    }
    cur += ch;
  }
  parts.push(cur.trim());
  return parts;
}

/** The tab-presence check, before any network call. */
export function checkQualified(flag: string, raw: string): void {
  for (const part of splitParts(raw)) {
    if (!part || splitQualifiedRange(part).tabTitle === undefined) {
      throw new AxiError(
        `${flag} ${raw}: every range needs its tab (Data!A1:A7); a chart's source is never guessed`,
        "VALIDATION_ERROR",
        [
          `For example ${flag} 'Data!A1:A7'`,
          "Run `gws-axi sheets tabs <spreadsheetId>` to list the tabs",
        ],
      );
    }
  }
}

/** A grid sheet by title (then gid), for a range or an anchor. */
function gridSheet(state: SheetState, title: string, flag: string, raw: string): SheetRow {
  const sheet = findSheet(state.sheets, title);
  if (!sheet) throw sheetNotFound(state, title);
  if (sheet.kind !== "grid") {
    throw new AxiError(
      `${flag} ${raw}: '${sheet.title}' is a chart sheet, which has no cells`,
      "VALIDATION_ERROR",
      [`Run \`gws-axi sheets tabs ${state.meta.id}\` to list the grid tabs`, "Nothing was written"],
    );
  }
  return sheet;
}

function grid(sheet: SheetRow): { rows: number; cols: number } {
  return { rows: sheet.rows ?? 0, cols: sheet.cols ?? 0 };
}

/** `--domain` / `--series`: each `+` part resolved to a GridRange with its sheetId sent explicitly. */
export function resolveSource(flag: string, raw: string, state: SheetState): SourcePart[] {
  return splitParts(raw).map((text) => {
    const { tabTitle, a1 } = splitQualifiedRange(text);
    if (tabTitle === undefined) {
      checkQualified(flag, raw);
    }
    const sheet = gridSheet(state, tabTitle as string, flag, raw);
    const ref = parseA1(a1);
    if (!ref) {
      throw new AxiError(`${flag} ${text}: '${a1}' is not an A1 range`, "VALIDATION_ERROR", [
        "Use a range within the tab: Data!A1:A7, Data!B2:B, Data!A:A",
      ]);
    }
    // sheetId 0 is sent explicitly (observed accepted; read back omitted).
    const range: GridRange = { sheetId: sheet.gid };
    if (ref.r0 !== undefined) range.startRowIndex = ref.r0;
    if (ref.r1 !== undefined) range.endRowIndex = ref.r1;
    if (ref.c0 !== undefined) range.startColumnIndex = ref.c0;
    if (ref.c1 !== undefined) range.endColumnIndex = ref.c1;
    return { text, range, rect: toRect(ref, grid(sheet)) };
  });
}

/** An existing chart's range as a part, closed against its sheet's grid; undefined on a deleted sheet. */
export function existingPart(
  range: GridRange,
  state: SheetState,
  titles: SheetTitles,
): SourcePart | undefined {
  const sheet = state.sheets.find((s) => s.gid === rangeGid(range));
  if (!sheet || sheet.kind !== "grid") return undefined;
  const g = grid(sheet);
  const rect: GridRect = {
    r0: range.startRowIndex ?? 0,
    r1: range.endRowIndex ?? Math.max(g.rows, (range.startRowIndex ?? 0) + 1),
    c0: range.startColumnIndex ?? 0,
    c1: range.endColumnIndex ?? Math.max(g.cols, (range.startColumnIndex ?? 0) + 1),
  };
  return { text: rangeA1(range, titles), range, rect };
}

function dims(rect: GridRect): { rows: number; cols: number } {
  return { rows: rect.r1 - rect.r0, cols: rect.c1 - rect.c0 };
}

function lengthOf(rect: GridRect): number {
  const d = dims(rect);
  return d.rows === 1 ? d.cols : d.rows;
}

function sizeText(rect: GridRect): string {
  const d = dims(rect);
  return `${d.rows} row${d.rows === 1 ? "" : "s"} by ${d.cols} column${d.cols === 1 ? "" : "s"}`;
}

const SIZE_HELP = "Each range is one row or one column, and every series is as long as the domain";

/**
 * The size check, before any request: every range one row or one column wide
 * (Google refuses that without naming the range), and every series as long as
 * the domain, part by part (Google accepts a mismatch silently — observed).
 */
export function checkSizes(domain: SourcePart[], series: SourcePart[][]): void {
  const named = (role: string, part: SourcePart) => `${role} (${part.text})`;
  const all: Array<[string, SourcePart[]]> = [
    ["the domain", domain],
    ...series.map((s, i): [string, SourcePart[]] => [
      series.length > 1 ? `series ${i + 1}` : "the series",
      s,
    ]),
  ];
  for (const [role, parts] of all) {
    for (const part of parts) {
      const d = dims(part.rect);
      if (d.rows !== 1 && d.cols !== 1) {
        throw new AxiError(
          `${named(role, part)} is ${sizeText(part.rect)}; a chart range must be one row or one column wide`,
          "VALIDATION_ERROR",
          [SIZE_HELP, "Split a block into one --series per column", "Nothing was written"],
        );
      }
    }
  }
  series.forEach((parts, i) => {
    const role = series.length > 1 ? `series ${i + 1}` : "the series";
    if (parts.length !== domain.length) {
      throw new AxiError(
        `${role} has ${parts.length} range(s) joined with +; the domain has ${domain.length}`,
        "VALIDATION_ERROR",
        [SIZE_HELP, "Nothing was written"],
      );
    }
    parts.forEach((part, j) => {
      const want = lengthOf(domain[j].rect);
      const got = lengthOf(part.rect);
      if (got !== want) {
        throw new AxiError(
          `${named(role, part)} has ${got} cell(s); the domain (${domain[j].text}) has ${want}`,
          "VALIDATION_ERROR",
          [SIZE_HELP, "Nothing was written"],
        );
      }
    });
  });
}

function chartData(parts: SourcePart[] | GridRange[]): ChartData {
  const sources = parts.map((p) => ("range" in p ? p.range : p) as GridRange);
  return { sourceRange: { sources } };
}

// ---------------------------------------------------------------------------
// Specs

export interface ContentFlags {
  type?: TypeChoice;
  domain?: SourcePart[];
  series?: SourcePart[][];
  headers?: number;
  title?: string;
  subtitle?: string;
  legend?: string;
  xTitle?: string;
  yTitle?: string;
}

/** The axis the domain is on: left for a bar chart (its category axis is vertical), else bottom. */
export function domainAxis(chartType: string | null | undefined): string {
  return chartType === "BAR" ? "LEFT_AXIS" : "BOTTOM_AXIS";
}

/** The value axis a series is drawn against. */
export function valueAxis(chartType: string | null | undefined): string {
  return chartType === "BAR" ? "BOTTOM_AXIS" : "LEFT_AXIS";
}

function seriesEntry(
  parts: SourcePart[],
  index: number,
  chartType: string,
): sheets_v4.Schema$BasicChartSeries {
  const entry: sheets_v4.Schema$BasicChartSeries = {
    series: chartData(parts),
    targetAxis: valueAxis(chartType),
  };
  // Google refuses an untyped combo series (observed): first columns, then lines.
  if (chartType === "COMBO") entry.type = index === 0 ? "COLUMN" : "LINE";
  return entry;
}

/** A new chart's spec from the flags (chart-add). `type`, `domain` and `series` are required. */
export function buildSpec(f: ContentFlags): Spec {
  const type = f.type as TypeChoice;
  const spec: Spec = {};
  if (f.title) spec.title = f.title;
  if (f.subtitle) spec.subtitle = f.subtitle;
  const domain = f.domain as SourcePart[];
  const series = f.series as SourcePart[][];
  if (type.family === "pie") {
    const pie: sheets_v4.Schema$PieChartSpec = {
      legendPosition: f.legend ?? "RIGHT_LEGEND",
      domain: chartData(domain),
      series: chartData(series[0]),
    };
    if (type.donut) pie.pieHole = DONUT_HOLE;
    spec.pieChart = pie;
    return spec;
  }
  const basic: sheets_v4.Schema$BasicChartSpec = { chartType: type.chartType };
  if (type.stackedType) basic.stackedType = type.stackedType;
  basic.legendPosition = f.legend ?? "RIGHT_LEGEND";
  basic.headerCount = f.headers ?? 1;
  const axis: sheets_v4.Schema$BasicChartAxis[] = [];
  if (f.xTitle) axis.push({ position: domainAxis(type.chartType), title: f.xTitle });
  if (f.yTitle) axis.push({ position: valueAxis(type.chartType), title: f.yTitle });
  if (axis.length) basic.axis = axis;
  basic.domains = [{ domain: chartData(domain) }];
  basic.series = series.map((parts, i) => seriesEntry(parts, i, type.chartType));
  spec.basicChart = basic;
  return spec;
}

/** Which flags only a basic chart takes, by name, for the pie refusal. */
export function basicOnlyFlags(f: ContentFlags): string[] {
  const out: string[] = [];
  if (f.xTitle !== undefined) out.push("--x-title");
  if (f.yTitle !== undefined) out.push("--y-title");
  if (f.headers !== undefined) out.push("--headers");
  return out;
}

/** The pie/donut rules: one series, no axis titles or header count; `labeled` only here. */
export function checkFamilyFlags(family: "basic" | "pie", f: ContentFlags, words: string): void {
  if (family === "pie") {
    const bad = basicOnlyFlags(f);
    if (bad.length) {
      throw new AxiError(
        `A ${words} chart has no axes or header count: ${bad.join(", ")} would change nothing`,
        "VALIDATION_ERROR",
        [`Drop ${bad.join(" and ")}`, "Nothing was written"],
      );
    }
    if (f.series && f.series.length !== 1) {
      throw new AxiError(
        `A ${words} chart takes exactly one --series, got ${f.series.length}`,
        "VALIDATION_ERROR",
        ["Pass one --series, or use --type column for several", "Nothing was written"],
      );
    }
  } else if (f.legend === "LABELED_LEGEND") {
    throw new AxiError("--legend labeled is for pie and donut charts only", "VALIDATION_ERROR", [
      "Use bottom, left, right, top or none",
    ]);
  }
}

function swapAxis(position: string | null | undefined): string | null | undefined {
  const map: Record<string, string> = {
    BOTTOM_AXIS: "LEFT_AXIS",
    LEFT_AXIS: "BOTTOM_AXIS",
    TOP_AXIS: "RIGHT_AXIS",
    RIGHT_AXIS: "TOP_AXIS",
  };
  return position ? (map[position] ?? position) : position;
}

function setAxisTitle(
  basic: sheets_v4.Schema$BasicChartSpec,
  position: string,
  title: string,
): void {
  const axes = basic.axis ?? [];
  const axis = axes.find((a) => a.position === position);
  if (axis) {
    if (title) axis.title = title;
    else delete axis.title;
  } else if (title) {
    axes.push({ position, title });
  }
  basic.axis = axes;
}

const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

/** A content flag only `--spec` can apply to this kind, by name. */
function nonTitleFlags(f: ContentFlags): string[] {
  const out: string[] = [];
  if (f.type) out.push("--type");
  if (f.domain) out.push("--domain");
  if (f.series) out.push("--series");
  if (f.headers !== undefined) out.push("--headers");
  if (f.legend !== undefined) out.push("--legend");
  if (f.xTitle !== undefined) out.push("--x-title");
  if (f.yTitle !== undefined) out.push("--y-title");
  return out;
}

/**
 * chart-update: the current spec with the named parts replaced. Nothing not
 * named changes, because `updateChartSpec` clears whatever is left out.
 */
export function applyUpdate(current: Spec, f: ContentFlags): Spec {
  const spec = clone(current);
  const kind = chartKind(spec);
  if (f.title !== undefined) {
    if (f.title) spec.title = f.title;
    else delete spec.title;
  }
  if (f.subtitle !== undefined) {
    if (f.subtitle) spec.subtitle = f.subtitle;
    else delete spec.subtitle;
  }
  if (kind !== "basicChart" && kind !== "pieChart") {
    const bad = nonTitleFlags(f);
    if (bad.length) {
      throw new AxiError(
        `This chart is a ${kind}, which the flags do not decode: only --title and --subtitle apply (${bad.join(", ")} ${bad.length > 1 ? "need" : "needs"} --spec)`,
        "VALIDATION_ERROR",
        [
          "Run `gws-axi sheets charts <spreadsheetId> <chart-id> --json-out=chart.json`, edit its spec, then chart-update --spec chart.json",
          "Nothing was written",
        ],
      );
    }
    return spec;
  }
  const family = kind === "basicChart" ? "basic" : "pie";
  if (f.type && f.type.family !== family) {
    throw new AxiError(
      `Cannot change a ${family === "basic" ? "basic" : "pie"} chart into ${f.type.words}: the two specs share almost nothing`,
      "VALIDATION_ERROR",
      [
        "Remove it and add a new one: chart-remove, then chart-add --type " +
          shellArg(f.type.words),
        "Nothing was written",
      ],
    );
  }
  checkFamilyFlags(family, f, f.type?.words ?? (family === "pie" ? "pie" : "basic"));

  if (family === "pie") {
    const pie = (spec.pieChart ??= {});
    if (f.type?.family === "pie") {
      if (f.type.donut) pie.pieHole = DONUT_HOLE;
      else delete pie.pieHole;
      delete pie.threeDimensional;
    }
    if (f.domain) pie.domain = chartData(f.domain);
    if (f.series) pie.series = chartData(f.series[0]);
    if (f.legend !== undefined) pie.legendPosition = f.legend;
    return spec;
  }

  const basic = (spec.basicChart ??= {});
  const oldType = basic.chartType ?? "";
  if (f.type?.family === "basic") {
    const newType = f.type.chartType;
    if ((oldType === "BAR") !== (newType === "BAR")) {
      for (const a of basic.axis ?? []) a.position = swapAxis(a.position);
      for (const s of basic.series ?? []) s.targetAxis = swapAxis(s.targetAxis);
    }
    if (newType === "COMBO" && oldType !== "COMBO") {
      (basic.series ?? []).forEach((s, i) => {
        s.type ??= i === 0 ? "COLUMN" : "LINE";
      });
    }
    if (oldType === "COMBO" && newType !== "COMBO") {
      for (const s of basic.series ?? []) delete s.type;
    }
    basic.chartType = newType;
    if (f.type.stackedType) basic.stackedType = f.type.stackedType;
    else if (basic.stackedType && basic.stackedType !== "NOT_STACKED") delete basic.stackedType;
  }
  const chartType = basic.chartType ?? "";
  if (f.domain) {
    const first = basic.domains?.[0] ?? {};
    basic.domains = [{ ...first, domain: chartData(f.domain) }];
  }
  if (f.series) basic.series = f.series.map((parts, i) => seriesEntry(parts, i, chartType));
  if (f.headers !== undefined) basic.headerCount = f.headers;
  if (f.legend !== undefined) basic.legendPosition = f.legend;
  if (f.xTitle !== undefined) setAxisTitle(basic, domainAxis(chartType), f.xTitle);
  if (f.yTitle !== undefined) setAxisTitle(basic, valueAxis(chartType), f.yTitle);
  return spec;
}

/** Structural equality of two specs, ignoring key order. */
export function sameSpec(a: unknown, b: unknown): boolean {
  return canonical(a) === canonical(b);
}

function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (v && typeof v === "object") {
    const entries = Object.entries(v as Record<string, unknown>)
      .filter(([, x]) => x !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, x]) => `${JSON.stringify(k)}:${canonical(x)}`).join(",")}}`;
  }
  return JSON.stringify(v);
}

// ---------------------------------------------------------------------------
// --spec file

function kindKeys(o: Record<string, unknown>): string[] {
  return Object.keys(o).filter(
    (k) => k.endsWith("Chart") && o[k] !== null && typeof o[k] === "object" && !Array.isArray(o[k]),
  );
}

/**
 * A `--spec` file: a ChartSpec, or the `{chartId, position, spec}` record that
 * `sheets charts --json-out` writes. Checked only so far: JSON, an object,
 * exactly one kind key. Google validates the rest.
 */
export function parseSpecText(text: string, file: string): Spec {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new AxiError(
      `--spec ${file} is not JSON: ${(err as Error).message}`,
      "VALIDATION_ERROR",
      ["The file holds one ChartSpec object, as the Sheets API defines it"],
    );
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new AxiError(`--spec ${file} must hold a JSON object (a ChartSpec)`, "VALIDATION_ERROR", [
      "Run `gws-axi sheets charts <spreadsheetId> <chart-id> --json-out` to see one",
    ]);
  }
  let obj = parsed as Record<string, unknown>;
  if (
    kindKeys(obj).length === 0 &&
    obj.spec &&
    typeof obj.spec === "object" &&
    !Array.isArray(obj.spec)
  ) {
    obj = obj.spec as Record<string, unknown>;
  }
  const kinds = kindKeys(obj);
  if (kinds.length !== 1) {
    throw new AxiError(
      kinds.length === 0
        ? `--spec ${file} names no chart kind (basicChart, pieChart, histogramChart, …)`
        : `--spec ${file} names ${kinds.length} chart kinds (${kinds.join(", ")}); a chart is one kind`,
      "VALIDATION_ERROR",
      ["A ChartSpec holds exactly one *Chart key next to title, subtitle and styling"],
    );
  }
  return obj as Spec;
}

// ---------------------------------------------------------------------------
// Positions

export interface Anchor {
  sheet: SheetRow;
  row: number;
  col: number;
}

/** `--at Data!F2` → a grid tab and a cell. */
export function resolveAnchor(raw: string, state: SheetState): Anchor {
  const { tabTitle, a1 } = splitQualifiedRange(raw.trim());
  if (tabTitle === undefined) {
    throw new AxiError(`--at ${raw}: name the tab with the cell (Data!F2)`, "VALIDATION_ERROR", [
      "For example --at 'Data!F2'",
      "Nothing was written",
    ]);
  }
  const sheet = gridSheet(state, tabTitle, "--at", raw);
  const ref = parseA1(a1);
  if (!ref || ref.kind !== "cell") {
    throw new AxiError(`--at ${raw}: '${a1}' is not one cell`, "VALIDATION_ERROR", [
      "The chart's top-left corner is anchored to one cell: --at 'Data!F2'",
      "Nothing was written",
    ]);
  }
  return { sheet, row: ref.r0 as number, col: ref.c0 as number };
}

/** The tab-qualified cell a help line can pass back to --at. */
export function anchorText(sheet: { title: string }, row: number, col: number): string {
  return `${displayTitle(sheet.title)}!${cellA1(row, col)}`;
}

/** An overlaid chart on a tab, as the default anchor sees it: its anchor and height. */
export interface Occupant {
  row: number;
  col: number;
  height: number;
}

/**
 * The default anchor (chart-add with no --at / --new-sheet): the first empty
 * column right of the data in the rows the ranges span on the domain's tab,
 * never left of the ranges themselves, at the domain's first row; moved below
 * any chart already anchored in that column over those rows.
 */
export function defaultAnchor(opts: {
  sheet: SheetRow;
  /** The ranges on that tab, closed. */
  rects: GridRect[];
  /** The values read of rows [rowsFrom, …), each row trimmed of trailing empties as values.get returns them. */
  values: unknown[][];
  /** The domain's first row. */
  firstRow: number;
  occupants: Occupant[];
  height: number;
}): Anchor {
  const dataEnd = Math.max(
    0,
    ...opts.values.map((row) => {
      let n = row.length;
      while (n > 0 && (row[n - 1] === "" || row[n - 1] == null)) n--;
      return n;
    }),
  );
  const rangeEnd = Math.max(0, ...opts.rects.map((r) => r.c1));
  const col = Math.max(dataEnd, rangeEnd);
  const rows = (px: number) => Math.ceil(px / ROW_PX);
  let row = opts.firstRow;
  for (let guard = 0; guard < 100; guard++) {
    const mine = rows(opts.height);
    const hit = opts.occupants.find(
      (o) => o.col === col && o.row < row + mine && o.row + rows(o.height) > row,
    );
    if (!hit) break;
    row = hit.row + rows(hit.height) + 1;
  }
  return { sheet: opts.sheet, row, col };
}

/** The rows a values read covers for the default anchor: the span of the ranges on the tab. */
export function anchorReadRange(sheet: SheetRow, rects: GridRect[]): string {
  const r0 = Math.min(...rects.map((r) => r.r0));
  const r1 = Math.max(...rects.map((r) => r.r1));
  return `'${sheet.title.replace(/'/g, "''")}'!${r0 + 1}:${r1}`;
}

/** An unused gid for a titled new chart sheet (`position.sheetId`, observed to create one). */
export function pickGid(sheets: SheetRow[], random: () => number = Math.random): number {
  const used = new Set(sheets.map((s) => s.gid));
  for (;;) {
    const gid = 1 + Math.floor(random() * 2_000_000_000);
    if (!used.has(gid)) return gid;
  }
}

/** A `--new-sheet` title another sheet holds, ignoring case (titles are unique that way). */
export function checkNewSheetTitle(title: string, state: SheetState): void {
  const taken = state.sheets.find((s) => s.title.toLowerCase() === title.toLowerCase());
  if (taken) {
    throw new AxiError(
      `A sheet titled '${taken.title}' already exists (titles are unique, ignoring case)`,
      "VALIDATION_ERROR",
      [`Pick another title: --new-sheet=${shellArg(`${title} chart`)}`, "Nothing was written"],
    );
  }
}

export function overlayPosition(
  anchor: Anchor,
  size: { width: number; height: number },
): sheets_v4.Schema$EmbeddedObjectPosition {
  return {
    overlayPosition: {
      anchorCell: { sheetId: anchor.sheet.gid, rowIndex: anchor.row, columnIndex: anchor.col },
      widthPixels: size.width,
      heightPixels: size.height,
    },
  };
}

/** Every ChartData range in a spec (any kind), for a --spec chart's default anchor. */
export function firstRanges(items: Array<{ sources: GridRange[] }>): GridRange[] {
  return items.flatMap((i) => i.sources);
}

export { gridRangeCells };
