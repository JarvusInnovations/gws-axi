import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AxiError } from "axi-sdk-js";

/**
 * The chart writes against a mocked Sheets client that behaves as the live API
 * was observed to (specs/commands/sheets-charts-write.md § Upstream behavior):
 * a gid-0 sheetId omitted on the way back, a chart sheet's chart under its own
 * OBJECT sheet, an emptied chart sheet left behind unless deleted.
 */

const get = vi.fn();
const batchUpdate = vi.fn();
const valuesGet = vi.fn();
const batchGet = vi.fn();

vi.mock("../../google/client.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../google/client.js")>()),
  sheetsClient: async () => ({
    spreadsheets: { get, batchUpdate, values: { get: valuesGet, batchGet } },
  }),
}));

const {
  sheetsChartAddCommand: add,
  sheetsChartUpdateCommand: update,
  sheetsChartMoveCommand: move,
  sheetsChartRemoveCommand: remove,
} = await import("./chart-write.js");
const { sheetsChartsCommand } = await import("./charts.js");

const ID = "1AbC";
const ACCOUNT = "alice@example.com";

type Json = Record<string, any>;
interface FakeSheet {
  properties: Json;
  charts: Json[];
}
let sheets: FakeSheet[];
let nextChartId: number;
let tmp: string;
let savedTmp: string | undefined;

const col = (c: number, r0 = 0, r1 = 7) => ({
  startRowIndex: r0,
  endRowIndex: r1,
  startColumnIndex: c,
  endColumnIndex: c + 1,
});
const src = (...s: object[]) => ({ sourceRange: { sources: s } });

const COLUMN = {
  chartId: 11,
  position: {
    overlayPosition: {
      anchorCell: { rowIndex: 1, columnIndex: 5 },
      widthPixels: 600,
      heightPixels: 371,
    },
  },
  spec: {
    title: "Sales vs costs",
    basicChart: {
      chartType: "COLUMN",
      legendPosition: "BOTTOM_LEGEND",
      headerCount: 1,
      axis: [{ position: "BOTTOM_AXIS", title: "Month" }],
      domains: [{ domain: src(col(0)) }],
      series: [{ series: src(col(1)), targetAxis: "LEFT_AXIS" }],
    },
  },
};
const PIE = {
  chartId: 22,
  position: { sheetId: 9 },
  spec: { title: "Share", pieChart: { domain: src(col(0)), series: src(col(3)) } },
};
const TREEMAP = {
  chartId: 44,
  position: {
    overlayPosition: {
      anchorCell: { sheetId: 5, rowIndex: 0, columnIndex: 0 },
      widthPixels: 400,
      heightPixels: 300,
    },
  },
  spec: { title: "Tree", treemapChart: { labels: src(col(0)), sizeData: src(col(1)) } },
};

/** Drop sheetId 0 the way the API does on the way back (observed). */
function omitGid0(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(omitGid0);
  if (v && typeof v === "object") {
    const out: Json = {};
    for (const [k, x] of Object.entries(v)) {
      if (k === "sheetId" && x === 0) continue;
      out[k] = omitGid0(x);
    }
    return out;
  }
  return v;
}

function reset(opts: { data?: Json[]; summary?: Json[]; chartSheet?: Json[] } = {}): void {
  sheets = [
    {
      properties: {
        sheetId: 0,
        title: "Data",
        index: 0,
        gridProperties: { rowCount: 100, columnCount: 26 },
      },
      charts: opts.data ?? [],
    },
    {
      properties: {
        sheetId: 5,
        title: "Summary",
        index: 1,
        gridProperties: { rowCount: 100, columnCount: 26 },
      },
      charts: opts.summary ?? [],
    },
  ];
  if (opts.chartSheet) {
    sheets.push({
      properties: { sheetId: 9, title: "Chart1", index: 2, sheetType: "OBJECT" },
      charts: opts.chartSheet,
    });
  }
  for (const s of sheets) s.charts = JSON.parse(JSON.stringify(s.charts));
}

function findChartIn(id: number): { sheet: FakeSheet; index: number } | undefined {
  for (const sheet of sheets) {
    const index = sheet.charts.findIndex((c) => c.chartId === id);
    if (index >= 0) return { sheet, index };
  }
  return undefined;
}

function newChartSheet(gid: number): FakeSheet {
  const sheet = {
    properties: {
      sheetId: gid,
      title: `Chart${sheets.length}`,
      index: sheets.length,
      sheetType: "OBJECT",
    },
    charts: [],
  };
  sheets.push(sheet);
  return sheet;
}

function apply(req: Json): Json {
  if (req.addChart) {
    const chart = { ...req.addChart.chart, chartId: nextChartId++ };
    const p = chart.position;
    if (p.newSheet || p.sheetId !== undefined) {
      const gid = p.sheetId ?? 4242;
      if (sheets.some((s) => s.properties.sheetId === gid))
        throw Object.assign(new Error("exists"), { code: 400 });
      newChartSheet(gid).charts.push({ ...chart, position: { sheetId: gid } });
      return { addChart: { chart: { ...chart, position: { sheetId: gid } } } };
    }
    const gid = p.overlayPosition.anchorCell.sheetId ?? 0;
    sheets.find((s) => s.properties.sheetId === gid)!.charts.push(chart);
    return { addChart: { chart } };
  }
  if (req.updateSheetProperties) {
    const { sheetId, title } = req.updateSheetProperties.properties;
    sheets.find((s) => s.properties.sheetId === sheetId)!.properties.title = title;
    return {};
  }
  if (req.updateChartSpec) {
    const at = findChartIn(req.updateChartSpec.chartId)!;
    at.sheet.charts[at.index].spec = req.updateChartSpec.spec;
    return {};
  }
  if (req.updateEmbeddedObjectPosition) {
    const u = req.updateEmbeddedObjectPosition;
    const at = findChartIn(u.objectId)!;
    const chart = at.sheet.charts[at.index];
    const np = u.newPosition;
    if (np.newSheet || np.sheetId !== undefined) {
      at.sheet.charts.splice(at.index, 1);
      const gid = np.sheetId ?? 4343;
      newChartSheet(gid).charts.push({ ...chart, position: { sheetId: gid } });
      return {};
    }
    const o = {
      ...(chart.position.overlayPosition ?? { widthPixels: 600, heightPixels: 371 }),
      ...np.overlayPosition,
    };
    chart.position = { overlayPosition: o };
    const gid = o.anchorCell?.sheetId ?? 0;
    if (gid !== (at.sheet.properties.sheetId ?? 0)) {
      at.sheet.charts.splice(at.index, 1);
      sheets.find((s) => s.properties.sheetId === gid)!.charts.push(chart);
    }
    return {};
  }
  if (req.deleteEmbeddedObject) {
    const at = findChartIn(req.deleteEmbeddedObject.objectId)!;
    at.sheet.charts.splice(at.index, 1);
    return {};
  }
  if (req.deleteSheet) {
    sheets = sheets.filter((s) => s.properties.sheetId !== req.deleteSheet.sheetId);
    return {};
  }
  throw new Error(`unhandled request ${Object.keys(req)}`);
}

beforeAll(() => {
  tmp = mkdtempSync(join(tmpdir(), "gws-chart-write-"));
  savedTmp = process.env.TMPDIR;
  process.env.TMPDIR = tmp;
});
afterAll(() => {
  if (savedTmp === undefined) delete process.env.TMPDIR;
  else process.env.TMPDIR = savedTmp;
  rmSync(tmp, { recursive: true, force: true });
});

beforeEach(() => {
  process.exitCode = undefined;
  nextChartId = 900;
  reset();
  get.mockReset();
  batchUpdate.mockReset();
  valuesGet.mockReset();
  batchGet.mockReset();
  get.mockImplementation(async () => ({
    data: omitGid0({
      spreadsheetId: ID,
      properties: { title: "Q4 Tracker" },
      sheets: sheets.map((s) => ({ properties: s.properties, charts: s.charts })),
    }),
  }));
  batchUpdate.mockImplementation(async (req: { requestBody: { requests: Json[] } }) => {
    const replies = req.requestBody.requests.map(apply);
    return { data: { replies } };
  });
  valuesGet.mockResolvedValue({
    data: {
      values: [
        ["Month", "Sales", "Costs", "Units"],
        ["Jan", 1, 2, 3],
      ],
    },
  });
  batchGet.mockResolvedValue({ data: { valueRanges: [] } });
});

async function failure(p: Promise<unknown>): Promise<AxiError> {
  try {
    await p;
  } catch (err) {
    return err as AxiError;
  }
  throw new Error("expected a failure");
}

const requests = (call = 0): Json[] => batchUpdate.mock.calls[call][0].requestBody.requests;
const COLUMN_ARGS = ["--type", "column", "--domain", "Data!A1:A7", "--series", "Data!B1:B7"];

describe("sheets chart-add", () => {
  it("adds right of the data at the domain's first row, and reads the chart back", async () => {
    const out = await add(ACCOUNT, [
      ID,
      ...COLUMN_ARGS,
      "--series",
      "Data!C1:C7",
      "--title",
      "Sales",
      "--x-title",
      "Month",
      "--y-title",
      "USD",
      "--legend",
      "bottom",
    ]);
    expect(valuesGet).toHaveBeenCalledWith({ spreadsheetId: ID, range: "'Data'!1:7" });
    const [req] = requests();
    expect(req.addChart.chart.position.overlayPosition).toEqual({
      anchorCell: { sheetId: 0, rowIndex: 0, columnIndex: 4 },
      widthPixels: 600,
      heightPixels: 371,
    });
    expect(
      req.addChart.chart.spec.basicChart.domains[0].domain.sourceRange.sources[0].sheetId,
    ).toBe(0);
    expect(out).toContain("action: added");
    expect(out).toContain("added: chart 900 on Data at E1");
    expect(out).toContain('anchor: "chosen: the first empty column right of the data"');
    expect(out).toContain("type: column");
    expect(out).toContain("legend: bottom");
    expect(out).toContain("bottom,Month");
    expect(out).toContain(
      `Run \`gws-axi sheets chart-update ${ID} 900 --title "…" --account ${ACCOUNT}\``,
    );
    expect(out).toContain(`Run \`gws-axi sheets chart-remove ${ID} 900 --account ${ACCOUNT}\``);
    expect(get).toHaveBeenCalledTimes(2);
    expect(process.exitCode).toBeUndefined();
  });

  it("places a default anchor below a chart already in that column", async () => {
    reset({
      data: [
        {
          ...COLUMN,
          position: {
            overlayPosition: {
              anchorCell: { rowIndex: 0, columnIndex: 4 },
              widthPixels: 600,
              heightPixels: 371,
            },
          },
        },
      ],
    });
    await add(ACCOUNT, [ID, ...COLUMN_ARGS]);
    expect(requests()[0].addChart.chart.position.overlayPosition.anchorCell).toEqual({
      sheetId: 0,
      rowIndex: 19,
      columnIndex: 4,
    });
  });

  it("--at and --size place it exactly, with no values read", async () => {
    const out = await add(ACCOUNT, [ID, ...COLUMN_ARGS, "--at", "Summary!B3", "--size", "800x500"]);
    expect(valuesGet).not.toHaveBeenCalled();
    expect(requests()[0].addChart.chart.position.overlayPosition).toEqual({
      anchorCell: { sheetId: 5, rowIndex: 2, columnIndex: 1 },
      widthPixels: 800,
      heightPixels: 500,
    });
    expect(out).toContain("added: chart 900 on Summary at B3");
    expect(out).not.toContain('anchor: "chosen');
  });

  it("writes every flag-writable type, a combo's series typed", async () => {
    for (const t of [
      "line",
      "bar",
      "area",
      "scatter",
      "combo",
      "stepped area",
      "stacked column",
      "100% stacked area",
    ]) {
      batchUpdate.mockClear();
      const out = await add(ACCOUNT, [
        ID,
        "--type",
        t,
        "--domain",
        "Data!A1:A7",
        "--series",
        "Data!B1:B7",
        "--series",
        "Data!C1:C7",
        "--at",
        "Data!H1",
      ]);
      expect(out).toContain(`type: ${t}`);
    }
    const combo = batchUpdate.mock.calls.length;
    expect(combo).toBe(1);
  });

  it("writes a donut with a labeled legend, and refuses basic-only flags and extra series on a pie", async () => {
    const out = await add(ACCOUNT, [
      ID,
      "--type",
      "donut",
      "--domain",
      "Data!A1:A7",
      "--series",
      "Data!D1:D7",
      "--legend",
      "labeled",
      "--at",
      "Data!H1",
    ]);
    expect(requests()[0].addChart.chart.spec.pieChart).toMatchObject({
      pieHole: 0.5,
      legendPosition: "LABELED_LEGEND",
    });
    expect(out).toContain("type: donut");
    for (const extra of [
      ["--headers", "1"],
      ["--x-title", "M"],
      ["--y-title", "V"],
      ["--series", "Data!C1:C7"],
    ]) {
      const err = await failure(
        add(ACCOUNT, [
          ID,
          "--type",
          "pie",
          "--domain",
          "Data!A1:A7",
          "--series",
          "Data!D1:D7",
          ...extra,
        ]),
      );
      expect(err.code).toBe("VALIDATION_ERROR");
    }
    const labeled = await failure(add(ACCOUNT, [ID, ...COLUMN_ARGS, "--legend", "labeled"]));
    expect(labeled.message).toContain("pie and donut");
  });

  it("--new-sheet=<title> is one batch: an unused gid, then its title", async () => {
    const out = await add(ACCOUNT, [ID, ...COLUMN_ARGS, "--new-sheet=Sales chart"]);
    const [addReq, titleReq] = requests();
    const gid = addReq.addChart.chart.position.sheetId;
    expect(typeof gid).toBe("number");
    expect(addReq.addChart.chart.position.newSheet).toBeUndefined();
    expect(titleReq).toEqual({
      updateSheetProperties: {
        properties: { sheetId: gid, title: "Sales chart" },
        fields: "title",
      },
    });
    expect(out).toContain(`added: chart 900 on chart sheet Sales chart (gid ${gid})`);
    expect(valuesGet).not.toHaveBeenCalled();
  });

  it("bare --new-sheet sends newSheet: true and Sheets names the sheet", async () => {
    const out = await add(ACCOUNT, [ID, ...COLUMN_ARGS, "--new-sheet"]);
    expect(requests()).toHaveLength(1);
    expect(requests()[0].addChart.chart.position).toEqual({ newSheet: true });
    expect(out).toMatch(/on chart sheet Chart2 \(gid 4242\)/);
  });

  it("refuses --new-sheet with a title in use, a bare title, --at or --size", async () => {
    expect(
      (await failure(add(ACCOUNT, [ID, ...COLUMN_ARGS, "--new-sheet=summary"]))).message,
    ).toContain("'Summary' already exists");
    const bare = await failure(add(ACCOUNT, [ID, ...COLUMN_ARGS, "--new-sheet", "Sales chart"]));
    expect(bare.message).toBe("--new-sheet takes its title with =: --new-sheet='Sales chart'");
    expect(
      (await failure(add(ACCOUNT, [ID, ...COLUMN_ARGS, "--new-sheet", "--at", "Data!H1"]))).code,
    ).toBe("VALIDATION_ERROR");
    expect(
      (await failure(add(ACCOUNT, [ID, ...COLUMN_ARGS, "--new-sheet", "--size", "800x500"]))).code,
    ).toBe("VALIDATION_ERROR");
    expect(batchUpdate).not.toHaveBeenCalled();
  });

  it("--spec writes any kind, anchored from its first range by default", async () => {
    const file = join(tmp, "hist.json");
    writeFileSync(
      file,
      JSON.stringify({
        title: "Hist",
        histogramChart: { series: [{ data: src({ sheetId: 5, ...col(1, 1, 7) }) }] },
      }),
    );
    const out = await add(ACCOUNT, [ID, "--spec", file]);
    expect(valuesGet).toHaveBeenCalledWith({ spreadsheetId: ID, range: "'Summary'!2:7" });
    expect(requests()[0].addChart.chart.spec.histogramChart).toBeDefined();
    expect(out).toContain("type: histogram");
    expect(out).toContain("histogramChart is not decoded");
  });

  it("--spec takes the read side's --json-out record", async () => {
    const file = join(tmp, "record.json");
    writeFileSync(file, JSON.stringify({ chartId: 1, position: {}, spec: COLUMN.spec }));
    await add(ACCOUNT, [ID, "--spec", file, "--at", "Data!H1"]);
    expect(requests()[0].addChart.chart.spec).toEqual(COLUMN.spec);
  });

  it("refuses a bad --spec file, or --spec with content flags, before any call", async () => {
    expect(
      (await failure(add(ACCOUNT, [ID, "--spec", join(tmp, "missing.json")]))).message,
    ).toContain("no such file");
    const bad = join(tmp, "bad.json");
    writeFileSync(bad, '{"title":"x"}');
    expect((await failure(add(ACCOUNT, [ID, "--spec", bad]))).message).toContain(
      "names no chart kind",
    );
    expect((await failure(add(ACCOUNT, [ID, "--spec", bad, "--title", "x"]))).message).toContain(
      "drop --title",
    );
    expect(get).not.toHaveBeenCalled();
  });

  it("refuses a missing type, domain or series, a flag twice, and an unknown or spec-only type", async () => {
    expect((await failure(add(ACCOUNT, [ID, "--domain", "Data!A1:A7"]))).message).toContain(
      "needs --type",
    );
    expect(
      (await failure(add(ACCOUNT, [ID, "--type", "line", "--domain", "Data!A1:A7"]))).message,
    ).toContain("at least one --series");
    expect(
      (await failure(add(ACCOUNT, [ID, ...COLUMN_ARGS, "--title", "a", "--title", "b"]))).message,
    ).toContain("--title was given 2 times");
    expect(
      (
        await failure(
          add(ACCOUNT, [
            ID,
            "--type",
            "treemap",
            "--domain",
            "Data!A1:A7",
            "--series",
            "Data!B1:B7",
          ]),
        )
      ).message,
    ).toContain("--spec only");
    expect((await failure(add(ACCOUNT, []))).message).toContain("Missing spreadsheetId");
    expect(get).not.toHaveBeenCalled();
  });

  it("checks range sizes and tabs before writing", async () => {
    const short = await failure(
      add(ACCOUNT, [ID, "--type", "column", "--domain", "Data!A1:A7", "--series", "Data!B1:B4"]),
    );
    expect(short.message).toBe(
      "the series (Data!B1:B4) has 4 cell(s); the domain (Data!A1:A7) has 7",
    );
    const wide = await failure(
      add(ACCOUNT, [ID, "--type", "column", "--domain", "Data!A1:A7", "--series", "Data!B1:C7"]),
    );
    expect(wide.message).toContain("one row or one column wide");
    expect(
      (
        await failure(
          add(ACCOUNT, [ID, "--type", "column", "--domain", "A1:A7", "--series", "Data!B1:B7"]),
        )
      ).message,
    ).toContain("needs its tab");
    expect(
      (
        await failure(
          add(ACCOUNT, [
            ID,
            "--type",
            "column",
            "--domain",
            "Nope!A1:A7",
            "--series",
            "Data!B1:B7",
          ]),
        )
      ).code,
    ).toBe("TAB_NOT_FOUND");
    reset({ chartSheet: [PIE] });
    expect(
      (
        await failure(
          add(ACCOUNT, [
            ID,
            "--type",
            "column",
            "--domain",
            "Chart1!A1:A7",
            "--series",
            "Data!B1:B7",
          ]),
        )
      ).message,
    ).toContain("chart sheet");
    expect(batchUpdate).not.toHaveBeenCalled();
  });

  it("--dry-run prints the resolved ranges, anchor and request, and sends nothing", async () => {
    const out = await add(ACCOUNT, [ID, ...COLUMN_ARGS, "--dry-run"]);
    expect(batchUpdate).not.toHaveBeenCalled();
    expect(out).toContain("dry_run: true");
    expect(out).toContain("would: add a column chart on Data at E1");
    expect(out).toContain('domain: "Data!A1:A7"');
    expect(out).toContain('anchor: "Data!E1 (chosen: right of the data)"');
    expect(out).toContain("addChart:");
    expect(out).toContain("Nothing was written");
  });

  it("a server error or no answer after sending is WRITE_UNCONFIRMED", async () => {
    batchUpdate.mockRejectedValueOnce(
      Object.assign(new Error("backend"), { code: 503, response: { status: 503 } }),
    );
    const err = await failure(add(ACCOUNT, [ID, ...COLUMN_ARGS, "--at", "Data!H1"]));
    expect(err.code).toBe("WRITE_UNCONFIRMED");
    expect(err.suggestions[0]).toContain(`sheets charts ${ID}`);
    batchUpdate.mockRejectedValueOnce(
      Object.assign(new Error("socket hang up"), { code: "ECONNRESET" }),
    );
    expect((await failure(add(ACCOUNT, [ID, ...COLUMN_ARGS, "--at", "Data!H1"]))).code).toBe(
      "WRITE_UNCONFIRMED",
    );
  });

  it("passes Google's 400 and the shared 403 through", async () => {
    batchUpdate.mockRejectedValueOnce(
      Object.assign(new Error("Invalid requests[0].addChart: bad"), {
        code: 400,
        response: { status: 400 },
      }),
    );
    const bad = await failure(add(ACCOUNT, [ID, ...COLUMN_ARGS, "--at", "Data!H1"]));
    expect(bad.code).toBe("GOOGLE_API_ERROR_400");
    expect(bad.message).toContain("Invalid requests[0].addChart");
    batchUpdate.mockRejectedValueOnce(
      Object.assign(new Error("The caller does not have permission"), {
        code: 403,
        response: { status: 403 },
      }),
    );
    expect((await failure(add(ACCOUNT, [ID, ...COLUMN_ARGS, "--at", "Data!H1"]))).code).toBe(
      "FORBIDDEN",
    );
  });

  it("a chart that is not there on reading back is confirmed: false, exit 1", async () => {
    batchUpdate.mockResolvedValueOnce({
      data: { replies: [{ addChart: { chart: { chartId: 777 } } }] },
    });
    const out = await add(ACCOUNT, [ID, ...COLUMN_ARGS, "--at", "Data!H1"]);
    expect(out).toContain("confirmed: false");
    expect(process.exitCode).toBe(1);
  });

  it("a type stored differently from the request is a warning, exit 1", async () => {
    batchUpdate.mockImplementationOnce(async (req: { requestBody: { requests: Json[] } }) => {
      const r = req.requestBody.requests[0];
      r.addChart.chart.spec.basicChart.chartType = "LINE";
      return { data: { replies: [apply(r)] } };
    });
    const out = await add(ACCOUNT, [ID, ...COLUMN_ARGS, "--at", "Data!H1"]);
    expect(out).toContain('warning: "type is line, not column as requested"');
    expect(process.exitCode).toBe(1);
  });
});

describe("sheets chart-update", () => {
  beforeEach(() => reset({ data: [COLUMN], summary: [TREEMAP], chartSheet: [PIE] }));

  it("changes only the named parts and says old → new", async () => {
    const out = await update(ACCOUNT, [ID, "11", "--title", "Sales H1", "--y-title", "USD"]);
    const spec = requests()[0].updateChartSpec.spec;
    expect(requests()[0].updateChartSpec.chartId).toBe(11);
    expect(spec.title).toBe("Sales H1");
    expect(spec.basicChart.legendPosition).toBe("BOTTOM_LEGEND");
    expect(out).toContain("action: updated");
    expect(out).toContain("title: Sales vs costs → Sales H1");
    expect(out).toContain('"left axis title": (none) → USD');
  });

  it("replaces the series, checking them against the kept domain", async () => {
    const out = await update(ACCOUNT, [
      ID,
      "11",
      "--series",
      "Data!B1:B7",
      "--series",
      "Data!C1:C7",
    ]);
    expect(out).toContain('series: "Data!B1:B7 → Data!B1:B7, Data!C1:C7"');
    const err = await failure(update(ACCOUNT, [ID, "11", "--series", "Data!B1:B5"]));
    expect(err.message).toContain("the domain (Data!A1:A7) has 7");
    const dom = await failure(update(ACCOUNT, [ID, "11", "--domain", "Data!A1:A3"]));
    expect(dom.message).toContain("the domain (Data!A1:A3) has 3");
  });

  it("changes type within the family and refuses crossing it", async () => {
    const out = await update(ACCOUNT, [ID, "11", "--type", "stacked bar"]);
    expect(out).toContain("type: column → stacked bar");
    expect(out).toContain('"left axis title": (none) → Month');
    const err = await failure(update(ACCOUNT, [ID, "11", "--type", "pie"]));
    expect(err.message).toContain("Cannot change a basic chart into pie");
    const donut = await update(ACCOUNT, [ID, "22", "--type", "donut"]);
    expect(donut).toContain("type: pie → donut");
  });

  it("an undecoded kind takes titles only", async () => {
    expect(await update(ACCOUNT, [ID, "44", "--subtitle", "by size"])).toContain(
      "subtitle: (none) → by size",
    );
    expect((await failure(update(ACCOUNT, [ID, "44", "--legend", "none"]))).message).toContain(
      "treemapChart",
    );
  });

  it("a spec that would not change sends nothing", async () => {
    const out = await update(ACCOUNT, [ID, "11", "--title", "Sales vs costs"]);
    expect(out).toContain("action: unchanged");
    expect(batchUpdate).not.toHaveBeenCalled();
  });

  it("--spec replaces the spec whole", async () => {
    const file = join(tmp, "upd.json");
    writeFileSync(
      file,
      JSON.stringify({
        ...COLUMN.spec,
        basicChart: {
          ...COLUMN.spec.basicChart,
          series: [{ series: src(col(1)), targetAxis: "RIGHT_AXIS" }],
        },
      }),
    );
    const out = await update(ACCOUNT, [ID, "11", "--spec", file]);
    expect(out).toContain('series: "Data!B1:B7 → Data!B1:B7 (right axis)"');
  });

  it("--dry-run shows the planned changes and the request", async () => {
    const out = await update(ACCOUNT, [ID, "11", "--legend", "none", "--dry-run"]);
    expect(batchUpdate).not.toHaveBeenCalled();
    expect(out).toContain("would: update chart 11");
    expect(out).toContain("legend: bottom → none");
    expect(out).toContain("updateChartSpec:");
  });

  it("refuses no change named, a bad chart id, an unknown chart and a position flag", async () => {
    expect((await failure(update(ACCOUNT, [ID, "11"]))).message).toContain("Nothing to change");
    expect((await failure(update(ACCOUNT, [ID, "abc", "--title", "x"]))).message).toContain(
      "must be a number",
    );
    expect((await failure(update(ACCOUNT, [ID]))).message).toContain("Missing chart-id");
    const nf = await failure(update(ACCOUNT, [ID, "999", "--title", "x"]));
    expect(nf.code).toBe("CHART_NOT_FOUND");
    expect(nf.suggestions[0]).toContain("11 (Sales vs costs, Data)");
    const at = await failure(update(ACCOUNT, [ID, "11", "--at", "Data!A1"]));
    expect(at.suggestions[0]).toContain("chart-move");
  });
});

describe("sheets chart-move", () => {
  beforeEach(() => reset({ data: [COLUMN], chartSheet: [PIE] }));

  it("--at moves it to any grid tab, keeping its size and resetting offsets", async () => {
    const out = await move(ACCOUNT, [ID, "11", "--at", "Summary!C4"]);
    expect(requests()[0].updateEmbeddedObjectPosition).toEqual({
      objectId: 11,
      newPosition: {
        overlayPosition: {
          anchorCell: { sheetId: 5, rowIndex: 3, columnIndex: 2 },
          widthPixels: 600,
          heightPixels: 371,
          offsetXPixels: 0,
          offsetYPixels: 0,
        },
      },
      fields: "anchorCell,offsetXPixels,offsetYPixels,widthPixels,heightPixels",
    });
    expect(out).toContain('from: "overlay on Data at F2, 600x371 px"');
    expect(out).toContain('to: "overlay on Summary at C4, 600x371 px"');
    expect(out).toContain(
      `chart-move ${ID} 11 --at 'Data!F2' --size 600x371 --account ${ACCOUNT}\` to move it back`,
    );
  });

  it("--size alone resizes in place; the same size is unchanged", async () => {
    await move(ACCOUNT, [ID, "11", "--size", "800x500"]);
    expect(requests()[0].updateEmbeddedObjectPosition.fields).toBe("widthPixels,heightPixels");
    batchUpdate.mockClear();
    const same = await move(ACCOUNT, [ID, "11", "--size", "800x500"]);
    expect(same).toContain("action: unchanged");
    const there = await move(ACCOUNT, [ID, "11", "--at", "Data!F2"]);
    expect(there).toContain("action: unchanged");
    expect(batchUpdate).not.toHaveBeenCalled();
  });

  it("--new-sheet=<title> picks a gid and titles it in the same batch", async () => {
    const out = await move(ACCOUNT, [ID, "11", "--new-sheet=Sales chart"]);
    const [pos, title] = requests();
    expect(pos.updateEmbeddedObjectPosition.fields).toBe("sheetId");
    expect(title.updateSheetProperties.properties.title).toBe("Sales chart");
    expect(out).toMatch(/to: chart sheet Sales chart \(gid \d+\)/);
  });

  it("off a chart sheet deletes the emptied sheet in the same batch", async () => {
    const out = await move(ACCOUNT, [ID, "22", "--at", "Data!H1"]);
    const reqs = requests();
    expect(reqs[0].updateEmbeddedObjectPosition.newPosition.overlayPosition).toMatchObject({
      widthPixels: 600,
      heightPixels: 371,
    });
    expect(reqs[1]).toEqual({ deleteSheet: { sheetId: 9 } });
    expect(out).toContain('removed_sheet: "Chart1 (gid 9, the chart sheet it left)"');
    expect(out).toContain("--new-sheet=Chart1");
    expect(sheets.some((s) => s.properties.sheetId === 9)).toBe(false);
  });

  it("--new-sheet on a chart sheet's chart is unchanged, --size on one is refused", async () => {
    const out = await move(ACCOUNT, [ID, "22", "--new-sheet"]);
    expect(out).toContain("action: unchanged");
    expect(out).toContain(`sheets tabs update ${ID} 9 --title <title>`);
    const err = await failure(move(ACCOUNT, [ID, "22", "--size", "800x500"]));
    expect(err.message).toContain("fills a chart sheet");
    expect(batchUpdate).not.toHaveBeenCalled();
  });

  it("--dry-run shows from, to and the sheet it would delete", async () => {
    const out = await move(ACCOUNT, [ID, "22", "--at", "Data!H1", "--dry-run"]);
    expect(batchUpdate).not.toHaveBeenCalled();
    expect(out).toContain("from: chart sheet Chart1 (gid 9)");
    expect(out).toContain("removes_sheet:");
    expect(out).toContain("deleteSheet:");
  });

  it("refuses nothing to move, --at with --new-sheet, and a bad --at", async () => {
    expect((await failure(move(ACCOUNT, [ID, "11"]))).message).toContain("Nothing to move");
    expect((await failure(move(ACCOUNT, [ID, "11", "--at", "Data!A1", "--new-sheet"]))).code).toBe(
      "VALIDATION_ERROR",
    );
    expect((await failure(move(ACCOUNT, [ID, "11", "--at", "A1"]))).message).toContain(
      "name the tab",
    );
    expect((await failure(move(ACCOUNT, [ID, "11", "--at", "Chart1!A1"]))).message).toContain(
      "chart sheet",
    );
    expect((await failure(move(ACCOUNT, [ID, "11", "--size", "huge"]))).message).toContain(
      "--size expects",
    );
  });
});

describe("sheets chart-remove", () => {
  beforeEach(() => reset({ data: [COLUMN], chartSheet: [PIE] }));

  it("removes an overlaid chart after writing a backup, and names the undo", async () => {
    const out = await remove(ACCOUNT, [ID, "11"]);
    expect(requests()).toEqual([{ deleteEmbeddedObject: { objectId: 11 } }]);
    expect(out).toContain("action: removed");
    expect(out).toContain("was: on Data at F2");
    const path = /backup: (\S+)/.exec(out)?.[1] as string;
    expect(path.startsWith(tmp)).toBe(true);
    const saved = JSON.parse(readFileSync(path, "utf8"));
    expect(saved.chartId).toBe(11);
    expect(saved.spec.title).toBe("Sales vs costs");
    expect(out).toContain(`chart-add ${ID} --spec ${path} --at 'Data!F2' --size 600x371`);
  });

  it("a chart sheet's chart takes its sheet with it", async () => {
    const out = await remove(ACCOUNT, [ID, "22"]);
    expect(requests()).toEqual([
      { deleteEmbeddedObject: { objectId: 22 } },
      { deleteSheet: { sheetId: 9 } },
    ]);
    expect(out).toContain('sheet: "Chart1 (gid 9, chart sheet; deleted with it)"');
    expect(out).toContain("--new-sheet=Chart1");
  });

  it("--dry-run sends nothing and writes no backup", async () => {
    const before = existsSync(join(tmp, `gws-axi-${process.getuid?.() ?? ""}`));
    const out = await remove(ACCOUNT, [ID, "22", "--dry-run"]);
    expect(batchUpdate).not.toHaveBeenCalled();
    expect(out).toContain("would: remove chart 22");
    expect(out).toContain("deleteSheet:");
    expect(out).not.toContain("backup:");
    expect(existsSync(join(tmp, `gws-axi-${process.getuid?.() ?? ""}`))).toBe(before);
  });

  it("a chart still there on reading back is confirmed: false, exit 1", async () => {
    batchUpdate.mockResolvedValueOnce({ data: { replies: [{}] } });
    const out = await remove(ACCOUNT, [ID, "11"]);
    expect(out).toContain("confirmed: false");
    expect(process.exitCode).toBe(1);
  });

  it("an unknown chart is CHART_NOT_FOUND and an extra argument is refused", async () => {
    expect((await failure(remove(ACCOUNT, [ID, "5"]))).code).toBe("CHART_NOT_FOUND");
    expect((await failure(remove(ACCOUNT, [ID, "11", "12"]))).message).toContain(
      "Unexpected argument",
    );
  });
});

describe("sheets charts --json-out (the round-trip file)", () => {
  beforeEach(() => reset({ data: [COLUMN] }));

  it("writes {chartId, position, spec} and names chart-update --spec", async () => {
    const file = join(tmp, "out.json");
    const out = await sheetsChartsCommand(ACCOUNT, [ID, "11", `--json-out=${file}`]);
    expect(out).toContain(`wrote: ${file} (chart 11)`);
    expect(out).toContain(`chart-update ${ID} 11 --spec ${file}`);
    const saved = JSON.parse(readFileSync(file, "utf8"));
    expect(Object.keys(saved)).toEqual(["chartId", "position", "spec"]);
    expect(saved.spec.basicChart.chartType).toBe("COLUMN");
  });

  it("a failed write keeps the detail, says so and exits 1", async () => {
    const out = await sheetsChartsCommand(ACCOUNT, [
      ID,
      "11",
      `--json-out=${join(tmp, "nope", "x.json")}`,
    ]);
    expect(out).toContain("export_error:");
    expect(out).toContain("type: column");
    expect(process.exitCode).toBe(1);
  });

  it("is refused on the listing, and the plain detail suggests it", async () => {
    expect((await failure(sheetsChartsCommand(ACCOUNT, [ID, "--json-out"]))).message).toContain(
      "pass its id",
    );
    const plain = await sheetsChartsCommand(ACCOUNT, [ID, "11"]);
    expect(plain).toContain(`sheets charts ${ID} 11 --json-out`);
    expect(plain).not.toContain("read-only");
  });
});
