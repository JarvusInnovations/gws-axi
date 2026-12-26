import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AxiError } from "axi-sdk-js";

/**
 * `sheets charts` (and the discovery lines in `sheets tabs` / `sheets read`)
 * against a mocked Sheets client, shaped like what spreadsheets.get returned
 * live: a gid-0 sheetId omitted, a chart sheet's chart under its own sheet.
 */

const get = vi.fn();
const batchGet = vi.fn();

vi.mock("../../google/client.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../google/client.js")>()),
  sheetsClient: async () => ({ spreadsheets: { get, values: { batchGet } } }),
}));

const { sheetsChartsCommand } = await import("./charts.js");
const { sheetsTabsCommand } = await import("./tabs.js");
const { sheetsReadCommand } = await import("./read.js");

const ID = "1AbC";
const ACCOUNT = "alice@example.com";
const GRID = { rowCount: 100, columnCount: 6 };

const col = (c: number, r0 = 0, r1 = 7, sheetId?: number) => ({
  ...(sheetId === undefined ? {} : { sheetId }),
  startRowIndex: r0,
  endRowIndex: r1,
  startColumnIndex: c,
  endColumnIndex: c + 1,
});
const src = (...sources: object[]) => ({ sourceRange: { sources } });

const COLUMN_CHART = {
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
    subtitle: "H1",
    basicChart: {
      chartType: "COLUMN",
      stackedType: "STACKED",
      legendPosition: "BOTTOM_LEGEND",
      headerCount: 1,
      axis: [
        { position: "BOTTOM_AXIS", title: "Month" },
        { position: "LEFT_AXIS", title: "USD" },
      ],
      domains: [{ domain: src(col(0)) }],
      series: [{ series: src(col(1)) }, { series: src(col(2)), targetAxis: "RIGHT_AXIS" }],
    },
  },
};

const PIE_CHART = {
  chartId: 22,
  position: { overlayPosition: { anchorCell: { sheetId: 5, rowIndex: 2, columnIndex: 1 } } },
  spec: {
    title: "Share",
    pieChart: {
      legendPosition: "RIGHT_LEGEND",
      pieHole: 0.5,
      domain: src(col(0, 1, 4, 5)),
      series: src(col(1, 1, 4, 5)),
    },
  },
};

const SHEET_CHART = {
  chartId: 33,
  position: { sheetId: 9 },
  spec: {
    title: "Trend",
    basicChart: {
      chartType: "LINE",
      domains: [{ domain: src(col(0, 0, 4), col(0, 4, 7)) }],
      series: [{ series: src(col(1, 0, 4), col(1, 4, 7)) }],
    },
  },
};

const TREEMAP_CHART = {
  chartId: 44,
  position: { overlayPosition: { anchorCell: { sheetId: 5, rowIndex: 20, columnIndex: 0 } } },
  spec: {
    title: "Tree",
    treemapChart: {
      labels: src(col(0, 1, 4, 5)),
      parentLabels: src(col(1, 1, 4, 5)),
      sizeData: src(col(2, 1, 4, 5)),
    },
  },
};

/** Data (gid 0, omitted), Summary (gid 5), Chart1 (gid 9, chart sheet). */
function spreadsheet(charts: { data?: object[]; summary?: object[]; sheet?: object[] } = {}) {
  get.mockImplementation(async (req: { includeGridData?: boolean }) => {
    if (req.includeGridData) {
      return {
        data: {
          sheets: [
            {
              data: [
                {
                  rowData: [{ values: [{ formattedValue: "Month" }, { formattedValue: "Sales" }] }],
                },
              ],
            },
          ],
        },
      };
    }
    const sheets: object[] = [
      { properties: { title: "Data", index: 0, gridProperties: GRID }, charts: charts.data ?? [] },
      {
        properties: { sheetId: 5, title: "Summary", index: 1, gridProperties: GRID },
        charts: charts.summary ?? [],
      },
    ];
    if (charts.sheet) {
      sheets.push({
        properties: { sheetId: 9, title: "Chart1", index: 2, sheetType: "OBJECT" },
        charts: charts.sheet,
      });
    }
    return { data: { spreadsheetId: ID, properties: { title: "Q4 Tracker" }, sheets } };
  });
}

async function failure(p: Promise<unknown>): Promise<AxiError> {
  try {
    await p;
  } catch (err) {
    return err as AxiError;
  }
  throw new Error("expected a failure");
}

beforeEach(() => {
  get.mockReset();
  batchGet.mockReset();
  batchGet.mockResolvedValue({
    data: {
      valueRanges: [{ values: [["Month"]] }, { values: [["Sales"]] }, { values: [["Costs"]] }],
    },
  });
});

describe("sheets charts listing", () => {
  it("is count 0 and the canonical empty shape when there are no charts", async () => {
    spreadsheet();
    const out = await sheetsChartsCommand(ACCOUNT, [ID]);
    expect(out).toContain("count: 0");
    expect(out).toContain("charts: no charts in this spreadsheet");
    expect(get).toHaveBeenCalledTimes(1);
    expect(get.mock.calls[0][0].fields).toContain("charts(chartId,position,spec)");
    expect(get.mock.calls[0][0].includeGridData).toBeUndefined();
  });

  it("lists embedded, pie and chart-sheet charts with their kinds, anchors and sources", async () => {
    spreadsheet({ data: [COLUMN_CHART], summary: [PIE_CHART], sheet: [SHEET_CHART] });
    const out = await sheetsChartsCommand(ACCOUNT, [ID]);
    expect(out).toContain("count: 3");
    expect(out).toContain("charts[3]{id,title,type,tab,anchor,source}:");
    expect(out).toContain(
      '11,Sales vs costs,stacked column,Data,F2,"Data!A1:A7, Data!B1:B7, Data!C1:C7"',
    );
    expect(out).toContain('22,Share,donut,Summary,B3,"Summary!A2:A4, Summary!B2:B4"');
    expect(out).toContain(
      '33,Trend,line,Chart1 (chart sheet),"","Data!A1:A4+Data!A5:A7, Data!B1:B4+Data!B5:B7"',
    );
    expect(out).toContain(`sheets chart-add ${ID} --type column`);
    expect(out).not.toContain("read-only");
    expect(batchGet).not.toHaveBeenCalled();
  });

  it("--tab keeps the charts sitting on that tab, a chart sheet included", async () => {
    spreadsheet({ data: [COLUMN_CHART], summary: [PIE_CHART], sheet: [SHEET_CHART] });
    const summary = await sheetsChartsCommand(ACCOUNT, [ID, "--tab", "Summary"]);
    expect(summary).toContain("tab: Summary");
    expect(summary).toContain("count: 1");
    expect(summary).not.toContain("Sales vs costs");
    const bySheetGid = await sheetsChartsCommand(ACCOUNT, [ID, "--tab", "9"]);
    expect(bySheetGid).toContain("33,Trend");
    expect(bySheetGid).not.toContain("22,Share");
    const none = await sheetsChartsCommand(ACCOUNT, [ID, "--tab", "Data"]);
    expect(none).toContain("count: 1");
  });

  it("--tab naming no sheet is TAB_NOT_FOUND listing every sheet", async () => {
    spreadsheet({ sheet: [SHEET_CHART] });
    const err = await failure(sheetsChartsCommand(ACCOUNT, [ID, "--tab", "Nope"]));
    expect(err.code).toBe("TAB_NOT_FOUND");
    expect(err.suggestions[0]).toContain("Chart1 (gid 9, chart)");
    expect(err.suggestions.join(" ")).not.toContain("Nothing was written");
  });

  it("shows an undecoded kind by its kind name and every range in its spec", async () => {
    spreadsheet({ summary: [TREEMAP_CHART] });
    const out = await sheetsChartsCommand(ACCOUNT, [ID]);
    expect(out).toContain(
      '44,Tree,treemap,Summary,A21,"Summary!A2:A4, Summary!B2:B4, Summary!C2:C4"',
    );
    expect(out).toContain("1 chart(s) of a kind not decoded");
  });

  it("keeps a chart whose source sheet is gone: emptied ranges (observed) or a dangling gid", async () => {
    const emptied = {
      chartId: 55,
      position: PIE_CHART.position,
      spec: {
        title: "Orphan",
        pieChart: { domain: { sourceRange: {} }, series: { sourceRange: {} } },
      },
    };
    const dangling = {
      chartId: 66,
      position: PIE_CHART.position,
      spec: {
        title: "Dangling",
        basicChart: {
          chartType: "BAR",
          domains: [{ domain: src(col(0, 0, 3, 77)) }],
          series: [{ series: src(col(1, 0, 3, 77)) }],
        },
      },
    };
    spreadsheet({ summary: [emptied, dangling] });
    const out = await sheetsChartsCommand(ACCOUNT, [ID]);
    expect(out).toContain("55,Orphan,pie,Summary,B3,none");
    expect(out).toContain(
      '66,Dangling,bar,Summary,B3,"[deleted sheet 77]!A1:A3, [deleted sheet 77]!B1:B3"',
    );
    expect(out).toContain("1 chart(s) have no source ranges");
    expect(out).toContain("1 chart(s) read from a deleted sheet");
  });
});

describe("sheets charts <chart-id>", () => {
  it("details a basic chart: header text from one batchGet, axes, legend, stacking", async () => {
    spreadsheet({ data: [COLUMN_CHART] });
    const out = await sheetsChartsCommand(ACCOUNT, [ID, "11"]);
    expect(batchGet).toHaveBeenCalledTimes(1);
    expect(batchGet.mock.calls[0][0].ranges).toEqual(["'Data'!A1", "'Data'!B1", "'Data'!C1"]);
    expect(out).toContain("subtitle: H1");
    expect(out).toContain("kind: basicChart");
    expect(out).toContain("type: stacked column");
    expect(out).toContain('position: "overlay on Data at F2, 600x371 px"');
    expect(out).toContain("legend: bottom");
    expect(out).toContain("stacked: stacked");
    expect(out).toContain("header_rows: 1");
    expect(out).toContain('domain,"Data!A1:A7",Month');
    expect(out).toContain('series 1,"Data!B1:B7",Sales');
    expect(out).toContain('series 2 (right axis),"Data!C1:C7",Costs');
    expect(out).toContain("axes[2]{position,title}:");
    expect(out).toContain("bottom,Month");
    expect(out).toContain(`sheets read ${ID} --tab Data --range A1:C7`);
  });

  it("keeps the detail when the header read fails, saying so", async () => {
    spreadsheet({ data: [COLUMN_CHART] });
    batchGet.mockRejectedValue(Object.assign(new Error("boom"), { code: 500 }));
    const out = await sheetsChartsCommand(ACCOUNT, [ID, "11"]);
    expect(out).toMatch(/domain,"Data!A1:A7",unknown \(/);
    expect(out).toContain("Header text unavailable");
  });

  it("details a pie chart without a header read", async () => {
    spreadsheet({ summary: [PIE_CHART] });
    const out = await sheetsChartsCommand(ACCOUNT, [ID, "22"]);
    expect(batchGet).not.toHaveBeenCalled();
    expect(out).toContain("type: donut");
    expect(out).toContain("legend: right");
    expect(out).toContain('domain,"Summary!A2:A4",""');
    expect(out).toContain('series,"Summary!B2:B4",""');
    expect(out).not.toContain("stacked:");
    expect(out).not.toContain("axes[");
  });

  it("details a chart sheet's chart with its multi-range series", async () => {
    spreadsheet({ sheet: [SHEET_CHART] });
    const out = await sheetsChartsCommand(ACCOUNT, [ID, "33"]);
    expect(out).toContain("tab: Chart1 (chart sheet)");
    expect(out).toContain('anchor: ""');
    expect(out).toContain("position: chart sheet Chart1 (gid 9)");
    expect(out).toContain("header_rows: not set (Sheets guesses)");
    expect(out).toContain('series 1,"Data!B1:B4+Data!B5:B7",""');
  });

  it("says an undecoded kind is not decoded", async () => {
    spreadsheet({ summary: [TREEMAP_CHART] });
    const out = await sheetsChartsCommand(ACCOUNT, [ID, "44"]);
    expect(out).toContain("type: treemap");
    expect(out).toContain('sizeData,"Summary!C2:C4",""');
    expect(out).toContain("treemapChart is not decoded beyond its kind and source ranges");
  });

  it("an unknown id is CHART_NOT_FOUND naming the ids there are", async () => {
    spreadsheet({ data: [COLUMN_CHART], summary: [PIE_CHART] });
    const err = await failure(sheetsChartsCommand(ACCOUNT, [ID, "999"]));
    expect(err.code).toBe("CHART_NOT_FOUND");
    expect(err.suggestions[0]).toContain("11 (Sales vs costs, Data)");
    const onTab = await failure(sheetsChartsCommand(ACCOUNT, [ID, "11", "--tab", "Summary"]));
    expect(onTab.code).toBe("CHART_NOT_FOUND");
    expect(onTab.message).toContain("on tab 'Summary'");
  });

  it("refuses a chart id that is not a number, and an extra argument", async () => {
    spreadsheet();
    const err = await failure(sheetsChartsCommand(ACCOUNT, [ID, "Summary"]));
    expect(err.code).toBe("VALIDATION_ERROR");
    expect(err.suggestions.join(" ")).toContain("--tab Summary");
    const extra = await failure(sheetsChartsCommand(ACCOUNT, [ID, "11", "12"]));
    expect(extra.code).toBe("VALIDATION_ERROR");
    expect(get).not.toHaveBeenCalled();
  });
});

describe("discovery from the other reads", () => {
  it("sheets tabs adds a charts column only when a grid tab has a chart", async () => {
    spreadsheet({ sheet: [SHEET_CHART] });
    const plain = await sheetsTabsCommand(ACCOUNT, [ID]);
    expect(plain).toContain("tabs[3]{gid,title,index,kind,hidden,frozen_rows,frozen_cols}:");
    expect(plain).not.toContain("sheets charts");

    spreadsheet({
      data: [COLUMN_CHART],
      summary: [PIE_CHART, TREEMAP_CHART],
      sheet: [SHEET_CHART],
    });
    const out = await sheetsTabsCommand(ACCOUNT, [ID]);
    expect(out).toContain("tabs[3]{gid,title,index,kind,hidden,frozen_rows,frozen_cols,charts}:");
    expect(out).toContain("0,Data,0,grid,no,0,0,1");
    expect(out).toContain("5,Summary,1,grid,no,0,0,2");
    expect(out).toContain('9,Chart1,2,chart,no,"","",""');
    expect(out).toContain(`Run \`gws-axi sheets charts ${ID}\``);
  });

  it("sheets read names sheets charts only when the tab read has charts", async () => {
    spreadsheet({ summary: [PIE_CHART] });
    const data = await sheetsReadCommand(ACCOUNT, [ID, "--tab", "Data"]);
    expect(data).not.toContain("sheets charts");
    const summary = await sheetsReadCommand(ACCOUNT, [ID, "--tab", "Summary"]);
    expect(summary).toContain(
      `1 chart(s) on this tab; run \`gws-axi sheets charts ${ID} --tab Summary\` to see what they plot`,
    );
    expect(summary).not.toContain("Share");
  });
});
