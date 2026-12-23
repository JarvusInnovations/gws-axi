import { AxiError } from "axi-sdk-js";
import type { sheets_v4 } from "googleapis";
import { sheetsClient, translateGoogleError } from "../../google/client.js";
import {
  type ExportOutcome,
  type ExportRequest,
  parseExportRequest,
  writeExport,
} from "../../util/export.js";
import { type FlagSpec, extraArgumentError, parseArgs } from "../../util/flags.js";
import {
  field,
  joinBlocks,
  renderHelp,
  renderList,
  renderObject,
  type FieldDef,
} from "../../output/index.js";
import {
  type CellError,
  type LegendEntry,
  fetchRow1,
  renderTabs,
  type RangeOrigin,
  renderLegend,
  type TabInfo,
  columnLetter,
  errorCountLine,
  fixLines,
  parseRangeOrigin,
  quoteTitle,
  shellArg,
  spreadsheetNotFound,
  splitQualifiedRange,
  toTabInfo,
} from "./shared.js";
import { formatCsv } from "./values.js";

// The A1 helpers moved to shared.ts with the write surface; re-exported so
// existing importers keep working.
export { columnIndex, columnLetter, parseRangeOrigin, type RangeOrigin } from "./shared.js";

export const READ_HELP = `usage: gws-axi sheets read <spreadsheetId> [flags]
args[1]:
  <spreadsheetId>      The spreadsheet ID (the portion of the URL after /d/)
flags[10]:
  --tab <name|gid>     Tab to render (by title or numeric sheetId). Omit for a
                       single-tab file; required to pick one in a multi-tab file
  --range <A1>         Restrict to an A1 range within the tab (e.g. A1:D50). A
                       tab-qualified range (Costs!A1:D50) makes --tab optional
  --header-row         Force-promote the first fetched row to column names
                       (rows[N]{…}) instead of the A1 column-letter grid
  --raw                Force the A1 column-letter grid, overriding header
                       auto-detection
  --full               Don't cap rendered rows (default cap: 50)
  --max-rows <n>       Override the 50-row render cap (ignored with --full)
  --formulas           Show each formula cell's formula (=B2*C2) in the grid in
                       place of its displayed value
  --json-out[=<path>]  Also write the whole tab (or --range), uncapped, as JSON
                       {tab, origin, columns, rows} (default path: a 0600 file
                       in the OS temp dir). The preview stays capped
  --csv-out[=<path>]   Same as CSV, header row first when there is one
  --account <email>    Account override when 2+ are configured
examples:
  gws-axi sheets read 1AbC...
  gws-axi sheets read 1AbC... --tab Costs
  gws-axi sheets read 1AbC... --tab Costs --range A1:D50
  gws-axi sheets read 1AbC... --tab Costs --header-row
  gws-axi sheets read 1AbC... --tab Costs --csv-out=./costs.csv
output:
  A \`spreadsheet{id,title,tab?,tab_count?}\` header, a \`sheets[N]{gid,title,
  index,rows,cols}\` tabs listing (always shown), and — when a tab is selected —
  a \`cells[N]{row,A,B,…}\` grid (real sheet row numbers + A1 column letters).
  Embedded links are resolved inline as markdown \`[text](url)\` in the cells;
  cell notes come back in a \`notes[N]{cell,note}\` block, formulas in
  \`formulas[N]{cell,formula}\`, and formula errors in
  \`errors[N]{cell,error,message}\` with a fix line per error in help[].
  Multi-tab files without --tab return only the tabs listing so you can pick one.
notes:
  A single frozen top row is auto-promoted to column names (header_source:
  frozen-row in the output); pass --raw to override, or --header-row to force
  promotion when no row is frozen.
  Cell values are the displayed strings ($9,600, not 9600). Formula cells show
  their value; their formulas are listed in formulas[] (or shown with --formulas).
  For review comments use \`gws-axi sheets comments <id>\` (Drive comments).
  Operates on native Google Sheets only; uploaded .xlsx/.csv route to Drive.
`;

/** Default number of data rows rendered before truncation. */
const DEFAULT_MAX_ROWS = 50;
/** Per-cell character cap. */
const CELL_CAP = 200;

interface ParsedFlags {
  spreadsheetId: string;
  tab: string | undefined;
  range: string | undefined;
  headerRow: boolean;
  raw: boolean;
  full: boolean;
  maxRows: number;
  formulas: boolean;
  exportReq: ExportRequest | undefined;
}

export const READ_FLAGS: FlagSpec = {
  value: ["--tab", "--range", "--max-rows"],
  boolean: ["--header-row", "--raw", "--full", "--formulas"],
  optional: ["--json-out", "--csv-out"],
};

function parseFlags(args: string[]): ParsedFlags {
  const parsed = parseArgs(args, READ_FLAGS, "sheets read");
  const [spreadsheetId, ...extra] = parsed.positionals;
  if (!spreadsheetId) {
    throw new AxiError("Missing spreadsheetId argument", "VALIDATION_ERROR", [
      "Usage: gws-axi sheets read <spreadsheetId> [--tab <name|gid>] [--range <A1>]",
    ]);
  }
  if (extra.length) {
    throw extraArgumentError(
      parsed,
      extra,
      "Usage: gws-axi sheets read <spreadsheetId> [--tab <name|gid>] [--range <A1>]",
    );
  }
  let maxRows = DEFAULT_MAX_ROWS;
  const rawMax = parsed.values["--max-rows"];
  if (rawMax !== undefined) {
    const n = Number(rawMax);
    if (!Number.isInteger(n) || n <= 0) {
      throw new AxiError(
        `--max-rows must be a positive integer (got '${rawMax}')`,
        "VALIDATION_ERROR",
        ["Usage: gws-axi sheets read <spreadsheetId> --max-rows <n>"],
      );
    }
    maxRows = n;
  }
  const headerRow = parsed.booleans.has("--header-row");
  const raw = parsed.booleans.has("--raw");
  if (headerRow && raw) {
    throw new AxiError("--header-row and --raw are mutually exclusive", "VALIDATION_ERROR", [
      "Use --header-row to force header promotion, or --raw to force the column-letter grid",
    ]);
  }
  return {
    spreadsheetId,
    tab: parsed.values["--tab"],
    range: parsed.values["--range"],
    headerRow,
    raw,
    full: parsed.booleans.has("--full"),
    maxRows,
    formulas: parsed.booleans.has("--formulas"),
    exportReq: parseExportRequest(parsed),
  };
}

/**
 * Decide whether to promote the first fetched row to column names. Explicit
 * flags win; otherwise a single frozen top row (a user-declared header) inside
 * the fetched window auto-promotes. Multi-row frozen headers are left as-is —
 * promoting only the first of several would misrepresent the data.
 */
export function resolveHeaderMode(opts: {
  explicitHeader: boolean;
  explicitRaw: boolean;
  frozenRows: number;
  originRow1: number;
}): { headerRow: boolean; auto: boolean } {
  if (opts.explicitHeader) return { headerRow: true, auto: false };
  if (opts.explicitRaw) return { headerRow: false, auto: false };
  const auto = opts.frozenRows === 1 && opts.originRow1 === 1;
  return { headerRow: auto, auto };
}

// ---------------------------------------------------------------------------
// Pure helpers (unit-tested directly, no Google client)
// ---------------------------------------------------------------------------

function truncateCell(value: unknown): string {
  const s = value == null ? "" : String(value);
  if (s.length <= CELL_CAP) return s;
  // Never truncate a cell that carries a markdown link — cutting a URL
  // mid-string yields a broken link, and the resolved link is exactly the
  // high-value content this render exists to surface.
  if (/\]\(https?:\/\//.test(s)) return s;
  return `${s.slice(0, CELL_CAP - 1)}…`;
}

export interface GridRender {
  /** Row objects ready for renderList. */
  rows: Array<Record<string, unknown>>;
  /** Column schema for renderList. */
  schema: FieldDef[];
  /** Field name for the rendered list (`cells` or `rows`). */
  listName: string;
  /** Total data rows available (before the render cap). */
  totalRows: number;
  /** Whether the render was capped below totalRows. */
  truncated: boolean;
  /** Letter → header for a promoted header row (§ Header legend); absent for the letter grid. */
  legend?: LegendEntry[];
}

/**
 * Turn a `values.get` 2D array into row objects + a matching TOON schema.
 *
 * Default: `cells[N]{row,A,B,…}` — real sheet row numbers, A1 column letters
 * from `origin`, ragged rows padded to the widest row.
 * With `headerRow`: the first fetched row becomes the column names (`rows[N]{…}`),
 * the `row` column is dropped, and duplicate/empty headers fall back to letters.
 */
export function buildGrid(
  values: unknown[][],
  origin: RangeOrigin,
  opts: { headerRow: boolean; maxRows: number; full: boolean },
): GridRender {
  const width = values.reduce((w, r) => Math.max(w, r.length), 0);
  const letters = Array.from({ length: width }, (_, j) => columnLetter(origin.col0 + j));

  if (opts.headerRow) {
    const [headerCells = [], ...dataRows] = values;
    const used = new Set<string>();
    const legend: LegendEntry[] = [];
    const names = letters.map((letter, j) => {
      const raw = truncateCell(headerCells[j]).trim();
      let name = raw || letter;
      if (used.has(name)) name = `${name} (${letter})`;
      used.add(name);
      if (raw) legend.push({ letter, header: name });
      return name;
    });
    const totalRows = dataRows.length;
    const capped = opts.full ? dataRows : dataRows.slice(0, opts.maxRows);
    const rows = capped.map((r) =>
      Object.fromEntries(names.map((name, j) => [name, truncateCell(r[j])])),
    );
    return {
      rows,
      schema: names.map((n) => field(n)),
      listName: "rows",
      totalRows,
      truncated: !opts.full && totalRows > opts.maxRows,
      legend,
    };
  }

  const totalRows = values.length;
  const capped = opts.full ? values : values.slice(0, opts.maxRows);
  const rows = capped.map((r, i) => {
    const obj: Record<string, unknown> = { row: origin.row1 + i };
    letters.forEach((letter, j) => {
      obj[letter] = truncateCell(r[j]);
    });
    return obj;
  });
  return {
    rows,
    schema: [field("row"), ...letters.map((l) => field(l))],
    listName: "cells",
    totalRows,
    truncated: !opts.full && totalRows > opts.maxRows,
  };
}

// ---------------------------------------------------------------------------
// Rich grid extraction (includeGridData): values with markdown-inlined links,
// plus cell notes. Pure + unit-tested; input shape mirrors the googleapis
// CellData/RowData fields we request.
// ---------------------------------------------------------------------------

export interface GridCellLike {
  formattedValue?: string | null;
  userEnteredValue?: { formulaValue?: string | null } | null;
  effectiveValue?: {
    errorValue?: { type?: string | null; message?: string | null } | null;
  } | null;
  hyperlink?: string | null;
  note?: string | null;
  textFormatRuns?: Array<{
    startIndex?: number | null;
    format?: { link?: { uri?: string | null } | null } | null;
  }> | null;
}
export interface GridRowLike {
  values?: GridCellLike[] | null;
}
export interface NoteEntry {
  cell: string;
  note: string;
  // Assignable to renderList's Record<string, unknown> row type.
  [key: string]: unknown;
}
export interface FormulaEntry {
  cell: string;
  formula: string;
  [key: string]: unknown;
}
export interface ErrorEntry extends CellError {
  [key: string]: unknown;
}
export interface ExtractedGrid {
  /** Cell values with links rendered inline as markdown `[text](url)`. */
  values: string[][];
  /** Cell notes (distinct from Drive comments), keyed by A1 cell. */
  notes: NoteEntry[];
  /** Formula cells, by A1, with the formula as entered. */
  formulas: FormulaEntry[];
  /** Cells whose effective value is an error, with Sheets' type and message. */
  errors: ErrorEntry[];
  /** Total number of resolved links inlined into the grid. */
  linkCount: number;
}

/**
 * Render one cell's display value, inlining any embedded links as markdown.
 * - A whole-cell `hyperlink` wraps the entire value: `[value](url)`.
 * - Rich-text links (`textFormatRuns` with a `format.link.uri`) wrap only the
 *   linked span, reconstructed from the run boundaries, so a cell with several
 *   links (`…here and here`) becomes `…[here](u1) and [here](u2)`.
 * Returns `{ text, links }` where `links` counts resolved links in the cell.
 */
export function cellToMarkdown(cell: GridCellLike): { text: string; links: number } {
  const raw = cell.formattedValue ?? "";
  const runs = (cell.textFormatRuns ?? []).filter(Boolean);
  const linkRuns = runs.filter((r) => r?.format?.link?.uri);

  if (linkRuns.length > 0) {
    // Walk the string by run boundaries. Each run applies from its startIndex
    // (default 0) until the next run's startIndex (or end of string).
    const starts = runs.map((r) => r?.startIndex ?? 0);
    let out = "";
    let links = 0;
    // Leading text before the first run (if any).
    if (starts.length && starts[0] > 0) out += raw.slice(0, starts[0]);
    for (let i = 0; i < runs.length; i++) {
      const start = starts[i];
      const end = i + 1 < runs.length ? starts[i + 1] : raw.length;
      const span = raw.slice(start, end);
      const uri = runs[i]?.format?.link?.uri;
      if (uri) {
        out += `[${span}](${uri})`;
        links++;
      } else {
        out += span;
      }
    }
    return { text: out, links };
  }

  if (cell.hyperlink) {
    // Empty-text link: fall back to showing the URL as its own label.
    return raw
      ? { text: `[${raw}](${cell.hyperlink})`, links: 1 }
      : { text: cell.hyperlink, links: 1 };
  }

  return { text: raw, links: 0 };
}

/**
 * Extract a values grid (with markdown-inlined links) + notes from
 * includeGridData rowData. `origin` supplies the A1 coordinate of the top-left
 * cell so notes are addressed correctly. Trailing fully-empty rows are trimmed
 * to mirror the used-range behavior of a plain values fetch.
 */
export function extractGrid(
  rows: GridRowLike[],
  origin: RangeOrigin,
  opts: { formulas?: boolean } = {},
): ExtractedGrid {
  const values: string[][] = [];
  const notes: NoteEntry[] = [];
  const formulas: FormulaEntry[] = [];
  const errors: ErrorEntry[] = [];
  let linkCount = 0;

  rows.forEach((row, ri) => {
    const cells = row.values ?? [];
    const line: string[] = cells.map((cell, ci) => {
      const a1 = `${columnLetter(origin.col0 + ci)}${origin.row1 + ri}`;
      if (cell.note) notes.push({ cell: a1, note: cell.note });
      const formula = cell.userEnteredValue?.formulaValue;
      if (formula) formulas.push({ cell: a1, formula });
      const err = cell.effectiveValue?.errorValue;
      if (err) errors.push({ cell: a1, error: err.type ?? "ERROR", message: err.message ?? "" });
      if (opts.formulas && formula) return formula;
      const { text, links } = cellToMarkdown(cell);
      linkCount += links;
      return text;
    });
    values.push(line);
  });

  // Trim trailing fully-empty rows (includeGridData pads a bounded window).
  while (values.length > 0 && values[values.length - 1].every((c) => c === "")) {
    values.pop();
  }

  return { values, notes, formulas, errors, linkCount };
}

// ---------------------------------------------------------------------------

/**
 * The fetched window as plain display strings — no markdown links, the formula
 * in place of the value under --formulas — for an export file. Trailing
 * fully-empty rows are trimmed as `extractGrid` trims them.
 */
export function plainGrid(rows: GridRowLike[], opts: { formulas?: boolean } = {}): string[][] {
  const values = rows.map((row) =>
    (row.values ?? []).map(
      (c) =>
        (opts.formulas ? c.userEnteredValue?.formulaValue : undefined) ?? c.formattedValue ?? "",
    ),
  );
  while (values.length > 0 && values[values.length - 1].every((c) => c === "")) values.pop();
  return values;
}

export interface ReadExport {
  /** Header names when the header was promoted, else the column letters. */
  columns: string[];
  /** Data rows (the header row excluded when promoted), padded to `columns`. */
  rows: string[][];
  /** Every fetched row, header first when there is one — the CSV. */
  csvRows: string[][];
  /** The A1 cell of `rows[0][0]`. */
  origin: string;
}

/** What `--json-out` / `--csv-out` write for a read (specs/commands/sheets-read.md § Flags). */
export function readExport(
  values: string[][],
  origin: RangeOrigin,
  headerRow: boolean,
): ReadExport {
  const width = values.reduce((w, r) => Math.max(w, r.length), 0);
  const padded = values.map((r) => [...r, ...Array<string>(width - r.length).fill("")]);
  const letters = Array.from({ length: width }, (_, j) => columnLetter(origin.col0 + j));
  if (!headerRow) {
    return {
      columns: letters,
      rows: padded,
      csvRows: padded,
      origin: `${letters[0] ?? columnLetter(origin.col0)}${origin.row1}`,
    };
  }
  const used = new Set<string>();
  const columns = letters.map((letter, j) => {
    let name = (padded[0]?.[j] ?? "").trim() || letter;
    if (used.has(name)) name = `${name} (${letter})`;
    while (used.has(name)) name = `${name}'`;
    used.add(name);
    return name;
  });
  return {
    columns,
    rows: padded.slice(1),
    csvRows: padded,
    origin: `${letters[0] ?? columnLetter(origin.col0)}${origin.row1 + 1}`,
  };
}

function writeReadExport(
  req: ExportRequest,
  tab: string,
  payload: ReadExport,
): { outcome: ExportOutcome; columns: string } {
  const data =
    req.format === "csv"
      ? formatCsv(payload.csvRows)
      : `${JSON.stringify({ tab, origin: payload.origin, columns: payload.columns, rows: payload.rows })}\n`;
  return {
    outcome: writeExport(req, "read", data, {
      rows: payload.rows.length,
      cols: payload.columns.length,
    }),
    columns: payload.columns.map((c) => `${c}:string`).join(", "),
  };
}

/** The `wrote:`/`columns:` block, or `export_error` (and exit 1) when the write failed. */
function exportBlock(result: { outcome: ExportOutcome; columns: string }): string {
  if (!result.outcome.ok) {
    process.exitCode = 1;
    return renderObject({ export_error: result.outcome.error });
  }
  return renderObject({ wrote: result.outcome.wrote, columns: result.columns });
}

/** Rows of the formulas[] block before `formulas_total` and the --formulas hint. */
const FORMULAS_CAP = 20;
/** Rows of the errors[] block before `errors_total`. */
const ERRORS_CAP = 50;

/**
 * The help line for sheets `sheets read` leaves out of its listing. Chart
 * sheets are upstream's `OBJECT` type; anything else non-grid (a data-source
 * sheet) is not called a chart.
 */
export function nonGridLine(
  charts: number,
  others: number,
  spreadsheetId: string,
): string | undefined {
  const parts: string[] = [];
  if (charts > 0) parts.push(`${charts} chart sheet(s)`);
  if (others > 0) parts.push(`${others} other non-grid sheet(s)`);
  if (parts.length === 0) return undefined;
  return `${parts.join(" and ")} not listed here; run \`gws-axi sheets tabs ${spreadsheetId}\` for every sheet`;
}

/** The help line naming `sheets charts` when the tab being read has charts. */
export function tabChartsLine(
  charts: number,
  spreadsheetId: string,
  tabTitle: string,
): string | undefined {
  if (charts <= 0) return undefined;
  return `${charts} chart(s) on this tab; run \`gws-axi sheets charts ${spreadsheetId} --tab ${shellArg(tabTitle)}\` to see what they plot`;
}

export async function sheetsReadCommand(account: string, args: string[]): Promise<string> {
  const flags = parseFlags(args);
  const api = await sheetsClient(account);

  let meta: sheets_v4.Schema$Spreadsheet;
  try {
    const res = await api.spreadsheets.get({
      spreadsheetId: flags.spreadsheetId,
      fields:
        "spreadsheetId,properties.title,sheets(properties(sheetId,title,index,sheetType,gridProperties(rowCount,columnCount,frozenRowCount)),charts(chartId))",
    });
    meta = res.data;
  } catch (err) {
    const translated = translateGoogleError(err, {
      account,
      operation: "sheets.spreadsheets.get",
    });
    if (translated.code === "NOT_FOUND") throw spreadsheetNotFound(flags.spreadsheetId, account);
    throw translated;
  }

  const gridSheets = (meta.sheets ?? [])
    .map((s) => s.properties)
    .filter((p): p is sheets_v4.Schema$SheetProperties => !!p && (p.sheetType ?? "GRID") === "GRID")
    .map(toTabInfo);

  // Chart sheets have no cells, so the listings here leave them out — say so.
  const nonGrid = (meta.sheets ?? [])
    .map((s) => s.properties?.sheetType ?? "GRID")
    .filter((t) => t !== "GRID");
  const chartLine = nonGridLine(
    nonGrid.filter((t) => t === "OBJECT").length,
    nonGrid.filter((t) => t !== "OBJECT").length,
    flags.spreadsheetId,
  );

  // Resolve which tab (if any) to render.
  //  - tab-qualified --range → that tab
  //  - --tab → by title, else by gid
  //  - single grid tab → it
  //  - multiple + no selector → disambiguation (listing only)
  let rangeA1: string | undefined = flags.range;
  let selector: string | undefined = flags.tab;
  if (flags.range) {
    const { tabTitle, a1 } = splitQualifiedRange(flags.range);
    if (tabTitle) selector = tabTitle;
    rangeA1 = a1;
  }

  let target: TabInfo | undefined;
  if (selector !== undefined) {
    target =
      gridSheets.find((t) => t.title === selector) ??
      gridSheets.find((t) => String(t.gid) === selector);
    if (!target) {
      throw new AxiError(
        `Tab '${selector}' not found in spreadsheet '${flags.spreadsheetId}'`,
        "TAB_NOT_FOUND",
        [
          `Available tabs: ${gridSheets.map((t) => `${t.title} (gid ${t.gid})`).join(", ") || "none"}`,
          `Run \`gws-axi sheets read ${flags.spreadsheetId}\` to list tabs`,
          ...(chartLine ? [chartLine] : []),
        ],
      );
    }
  } else if (gridSheets.length === 1) {
    target = gridSheets[0];
  }

  const chartsLine = target
    ? tabChartsLine(
        (meta.sheets ?? []).find((s) => (s.properties?.sheetId ?? 0) === target.gid)?.charts
          ?.length ?? 0,
        flags.spreadsheetId,
        target.title,
      )
    : undefined;

  // --- assemble output ---
  const blocks: string[] = [];
  blocks.push(renderObject({ account }));

  const header: Record<string, unknown> = {
    id: meta.spreadsheetId ?? flags.spreadsheetId,
    title: meta.properties?.title ?? "",
  };
  if (target) header.tab = target.title;
  else header.tab_count = gridSheets.length;

  const tabsSchema: FieldDef[] = [
    field("gid"),
    field("title"),
    field("index"),
    field("rows"),
    field("cols"),
  ];

  // When no tab is rendered we still want the header first, then the listing.
  const suggestions: string[] = [];

  if (!target) {
    // The agent is choosing a tab: show what each holds (row1, one call for all tabs).
    const got = await fetchRow1(api, flags.spreadsheetId, gridSheets);
    if ("unavailable" in got) header.row1 = `unavailable (${got.unavailable})`;
    blocks.push(renderObject({ spreadsheet: header }));
    blocks.push(renderTabs(gridSheets, "row1" in got ? got.row1 : undefined));
    for (const t of gridSheets.slice(0, 4)) {
      suggestions.push(
        `Run \`gws-axi sheets read ${flags.spreadsheetId} --tab ${shellArg(t.title)}\` to read the '${t.title}' tab`,
      );
    }
    if (chartLine) suggestions.push(chartLine);
    if (suggestions.length) blocks.push(renderHelp(suggestions));
    return joinBlocks(...blocks);
  }

  // Fetch the selected tab's grid via includeGridData — one call yields cell
  // values AND embedded links (whole-cell + rich-text) AND cell notes. To keep
  // reads context-sized and fast, the default (no --range/--full) window is
  // bounded to the render cap rather than pulling the whole sheet only to cap
  // it. `+2` gives headroom so --header-row still detects rows beyond the cap.
  // An explicit --range is honored verbatim; --full pulls the whole tab.
  // An export takes the whole tab (or the whole --range) whatever the cap.
  const boundedDefault = !flags.full && !rangeA1 && !flags.exportReq;
  const lastCol = target.cols > 0 ? columnLetter(target.cols - 1) : undefined;
  let windowRange: string;
  if (rangeA1) {
    windowRange = `${quoteTitle(target.title)}!${rangeA1}`;
  } else if (boundedDefault && lastCol) {
    windowRange = `${quoteTitle(target.title)}!A1:${lastCol}${flags.maxRows + 2}`;
  } else {
    windowRange = quoteTitle(target.title);
  }

  let rowData: GridRowLike[];
  try {
    const res = await api.spreadsheets.get({
      spreadsheetId: flags.spreadsheetId,
      ranges: [windowRange],
      includeGridData: true,
      fields:
        "sheets(data(rowData(values(formattedValue,userEnteredValue,effectiveValue,hyperlink,note,textFormatRuns(startIndex,format(link(uri)))))))",
    });
    rowData = (res.data.sheets?.[0]?.data?.[0]?.rowData ?? []) as GridRowLike[];
  } catch (err) {
    throw translateGoogleError(err, { account, operation: "sheets.spreadsheets.get(gridData)" });
  }

  // Origin: the top-left of the fetched window. Bounded/full start at A1; an
  // explicit --range starts wherever it says.
  const origin = rangeA1 ? parseRangeOrigin(rangeA1) : { col0: 0, row1: 1 };
  const extracted = extractGrid(rowData, origin, { formulas: flags.formulas });
  const values = extracted.values;

  if (values.length === 0) {
    blocks.push(renderObject({ spreadsheet: header }));
    blocks.push(renderList("sheets", gridSheets, tabsSchema));
    if (flags.exportReq) {
      const written = writeReadExport(flags.exportReq, target.title, readExport([], origin, false));
      blocks.push(exportBlock(written));
      suggestions.push(written.outcome.helpLine);
    }
    blocks.push(renderObject({ cells: `no data in ${rangeA1 ?? target.title}` }));
    suggestions.push(
      `Run \`gws-axi drive revisions ${flags.spreadsheetId}\` to see this spreadsheet's version history`,
    );
    if (chartsLine) suggestions.push(chartsLine);
    if (chartLine) suggestions.push(chartLine);
    blocks.push(renderHelp(suggestions));
    return joinBlocks(...blocks);
  }

  const headerMode = resolveHeaderMode({
    explicitHeader: flags.headerRow,
    explicitRaw: flags.raw,
    frozenRows: target.frozenRows,
    originRow1: origin.row1,
  });
  if (headerMode.auto) header.header_source = "frozen-row";

  const grid = buildGrid(values, origin, {
    headerRow: headerMode.headerRow,
    maxRows: flags.maxRows,
    full: flags.full,
  });

  if (grid.truncated) {
    header.cells_truncated = true;
    header.cells_rendered = grid.rows.length;
    if (boundedDefault) {
      // We fetched only a bounded window, so the exact total is unknown — state
      // that more rows exist rather than reporting a misleading count.
      header.cells_note = `rendered first ${grid.rows.length} rows; more exist beyond the cap`;
    } else {
      header.cells_total_rows = grid.totalRows;
    }
  }
  if (extracted.linkCount > 0) header.links_resolved = extracted.linkCount;
  if (extracted.notes.length > 0) header.notes = extracted.notes.length;
  if (extracted.formulas.length > 0) {
    header.formulas = extracted.formulas.length;
    if (!flags.formulas && extracted.formulas.length > FORMULAS_CAP) {
      header.formulas_total = extracted.formulas.length;
    }
  }
  if (extracted.errors.length > 0) {
    header.errors = extracted.errors.length;
    if (extracted.errors.length > ERRORS_CAP) header.errors_total = extracted.errors.length;
  }

  const written = flags.exportReq
    ? writeReadExport(
        flags.exportReq,
        target.title,
        readExport(plainGrid(rowData, { formulas: flags.formulas }), origin, headerMode.headerRow),
      )
    : undefined;

  blocks.push(renderObject({ spreadsheet: header }));
  blocks.push(renderList("sheets", gridSheets, tabsSchema));
  if (written) blocks.push(exportBlock(written));
  blocks.push(renderList(grid.listName, grid.rows, grid.schema));
  if (grid.legend?.length) blocks.push(renderLegend(grid.legend));
  if (extracted.notes.length > 0) {
    blocks.push(renderList("notes", extracted.notes, [field("cell"), field("note")]));
  }
  if (extracted.formulas.length > 0 && !flags.formulas) {
    blocks.push(
      renderList("formulas", extracted.formulas.slice(0, FORMULAS_CAP), [
        field("cell"),
        field("formula"),
      ]),
    );
  }
  if (extracted.errors.length > 0) {
    blocks.push(
      renderList("errors", extracted.errors.slice(0, ERRORS_CAP), [
        field("cell"),
        field("error"),
        field("message"),
      ]),
    );
  }

  // help[]
  const tabArg = shellArg(target.title);
  if (extracted.errors.length > 0) {
    suggestions.push(errorCountLine(extracted.errors.length, "read"));
    suggestions.push(
      ...fixLines(extracted.errors, new Map(extracted.formulas.map((f) => [f.cell, f.formula])), {
        spreadsheetId: flags.spreadsheetId,
        tabTitle: target.title,
        account,
      }),
    );
  }
  if (!flags.formulas && extracted.formulas.length > FORMULAS_CAP) {
    suggestions.push(
      `Run \`gws-axi sheets read ${flags.spreadsheetId} --tab ${tabArg} --formulas\` to see every formula in the grid (formulas[] shows the first ${FORMULAS_CAP} of ${extracted.formulas.length})`,
    );
  }
  if (written) {
    suggestions.push(written.outcome.helpLine);
  } else if (grid.truncated) {
    suggestions.push(
      `Run \`gws-axi sheets read ${flags.spreadsheetId} --tab ${shellArg(target.title)} --full\` to render all ${grid.totalRows} rows, or add \`--range <A1>\` to scope`,
    );
    suggestions.push("Save the whole tab: --csv-out or --json-out");
  }
  if (grid.listName === "rows") {
    suggestions.push(
      headerMode.auto
        ? `First row auto-promoted to headers (a single frozen row); run with \`--raw\` for the A1 column-letter grid instead`
        : `Run with \`--raw\` for the A1 column-letter grid (row numbers + column letters) instead`,
    );
  } else {
    suggestions.push(
      `Run with \`--header-row\` to promote the first row to column names (drops A1 addressing)`,
    );
  }
  if (extracted.linkCount > 0) {
    suggestions.push(
      `${extracted.linkCount} embedded link(s) resolved inline as markdown \`[text](url)\` in the cells above`,
    );
  }
  suggestions.push(
    flags.formulas
      ? `Formula cells show their formula (--formulas); every other cell shows its displayed string, not the raw number; links are inlined as markdown and notes are in notes[]`
      : `Cell values are the displayed strings, not raw numbers ($9,600 is text here); formulas are listed in formulas[], links are inlined as markdown and notes are in notes[]`,
  );
  if (boundedDefault && grid.truncated) {
    // A capped default read fetched a window, so formulas/errors cover only it.
    suggestions.push(
      `formulas and errors count the fetched window only; run with --full to scan the whole tab`,
    );
  }
  if (chartsLine) suggestions.push(chartsLine);
  if (chartLine) suggestions.push(chartLine);
  suggestions.push(
    `Run \`gws-axi sheets comments ${flags.spreadsheetId}\` for review comments, or \`gws-axi drive revisions ${flags.spreadsheetId}\` / \`gws-axi drive activity ${flags.spreadsheetId}\` for version history`,
  );
  blocks.push(renderHelp(suggestions));

  return joinBlocks(...blocks);
}
