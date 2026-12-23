import { describe, expect, it } from "vitest";
import {
  chartDataItems,
  chartKind,
  chartTypeWords,
  gridRangeCells,
  headerRange,
  headerText,
  legendWords,
  rangeA1,
  readRange,
  sourceText,
} from "./charts.js";

const titles = new Map([
  [0, "Data"],
  [7, "Q4 Costs"],
]);

describe("gridRangeCells", () => {
  it("writes bounded, open-ended and whole-sheet ranges as Sheets does", () => {
    expect(
      gridRangeCells({ startRowIndex: 0, endRowIndex: 7, startColumnIndex: 0, endColumnIndex: 1 }),
    ).toBe("A1:A7");
    expect(
      gridRangeCells({ startRowIndex: 1, endRowIndex: 2, startColumnIndex: 2, endColumnIndex: 3 }),
    ).toBe("C2");
    expect(gridRangeCells({ startColumnIndex: 1, endColumnIndex: 3 })).toBe("B:C");
    expect(gridRangeCells({ startRowIndex: 1, endRowIndex: 2 })).toBe("2:2");
    expect(gridRangeCells({ startRowIndex: 1, startColumnIndex: 0, endColumnIndex: 1 })).toBe(
      "A2:A",
    );
    expect(gridRangeCells({})).toBe("");
  });
});

describe("rangeA1", () => {
  it("reads a missing sheetId as gid 0 and quotes titles only when needed", () => {
    expect(rangeA1({ startColumnIndex: 0, endColumnIndex: 1 }, titles)).toBe("Data!A:A");
    expect(
      rangeA1(
        { sheetId: 7, startRowIndex: 0, endRowIndex: 3, startColumnIndex: 1, endColumnIndex: 2 },
        titles,
      ),
    ).toBe("'Q4 Costs'!B1:B3");
    expect(rangeA1({ sheetId: 7 }, titles)).toBe("'Q4 Costs'");
  });

  it("names a gid that is no longer a sheet instead of dropping it", () => {
    expect(
      rangeA1(
        { sheetId: 42, startRowIndex: 0, endRowIndex: 3, startColumnIndex: 0, endColumnIndex: 1 },
        titles,
      ),
    ).toBe("[deleted sheet 42]!A1:A3");
  });
});

describe("chartTypeWords", () => {
  it("names basic charts with their stacking and 3D", () => {
    expect(chartTypeWords({ basicChart: { chartType: "LINE" } })).toBe("line");
    expect(chartTypeWords({ basicChart: { chartType: "COLUMN", stackedType: "STACKED" } })).toBe(
      "stacked column",
    );
    expect(
      chartTypeWords({ basicChart: { chartType: "BAR", stackedType: "PERCENT_STACKED" } }),
    ).toBe("100% stacked bar");
    expect(chartTypeWords({ basicChart: { chartType: "STEPPED_AREA" } })).toBe("stepped area");
    expect(
      chartTypeWords({
        basicChart: { chartType: "COLUMN", stackedType: "NOT_STACKED", threeDimensional: true },
      }),
    ).toBe("3D column");
  });

  it("names pie, donut and 3D pie", () => {
    expect(chartTypeWords({ pieChart: {} })).toBe("pie");
    expect(chartTypeWords({ pieChart: { pieHole: 0.4 } })).toBe("donut");
    expect(chartTypeWords({ pieChart: { threeDimensional: true } })).toBe("3D pie");
  });

  it("uses the kind name for kinds not broken out, and unknown when there is none", () => {
    expect(chartTypeWords({ treemapChart: {} })).toBe("treemap");
    expect(chartKind({ title: "x" })).toBe("unknown");
    expect(chartKind({ futureChart: {} } as never)).toBe("futureChart");
  });
});

describe("chartDataItems", () => {
  it("lists a basic chart's domain then series, with axis and combo-type roles", () => {
    const items = chartDataItems({
      basicChart: {
        chartType: "COMBO",
        domains: [{ domain: { sourceRange: { sources: [{ startColumnIndex: 0 }] } } }],
        series: [
          { series: { sourceRange: { sources: [{ startColumnIndex: 1 }] } }, type: "LINE" },
          {
            series: { sourceRange: { sources: [{ startColumnIndex: 2 }] } },
            type: "COLUMN",
            targetAxis: "RIGHT_AXIS",
          },
        ],
      },
    });
    expect(items.map((i) => i.role)).toEqual([
      "domain",
      "series 1 (line)",
      "series 2 (column) (right axis)",
    ]);
  });

  it("walks an undecoded kind's spec for every ChartData, by path", () => {
    const items = chartDataItems({
      treemapChart: {
        labels: { sourceRange: { sources: [{ startColumnIndex: 0, endColumnIndex: 1 }] } },
        parentLabels: { sourceRange: { sources: [{ startColumnIndex: 1, endColumnIndex: 2 }] } },
        sizeData: { sourceRange: { sources: [{ startColumnIndex: 2, endColumnIndex: 3 }] } },
        levels: 2,
      },
    });
    expect(items.map((i) => i.role)).toEqual(["labels", "parentLabels", "sizeData"]);
    expect(sourceText(items, titles)).toBe("Data!A:A, Data!B:B, Data!C:C");
  });

  it("shows a data-source column and says none when nothing is read", () => {
    const items = chartDataItems({
      basicChart: {
        domains: [{ domain: { columnReference: { name: "region" } } }],
        series: [],
      },
    });
    expect(sourceText(items, titles)).toBe("column region");
    expect(sourceText(chartDataItems({ pieChart: { domain: { sourceRange: {} } } }), titles)).toBe(
      "none",
    );
  });
});

describe("header cells", () => {
  it("reads the first rows of a column range and the first columns of a row range", () => {
    expect(
      headerRange(
        { startRowIndex: 0, endRowIndex: 7, startColumnIndex: 1, endColumnIndex: 2 },
        1,
        titles,
      ),
    ).toBe("'Data'!B1");
    expect(
      headerRange(
        { sheetId: 7, startRowIndex: 2, endRowIndex: 3, startColumnIndex: 0, endColumnIndex: 6 },
        2,
        titles,
      ),
    ).toBe("'Q4 Costs'!A3:B3");
    expect(headerRange({ sheetId: 42, startColumnIndex: 0 }, 1, titles)).toBeUndefined();
    expect(headerText([["Sales"], ["2026"]])).toBe("Sales / 2026");
    expect(headerText(undefined)).toBe("");
  });
});

describe("legendWords and readRange", () => {
  it("words the legend enum", () => {
    expect(legendWords("BOTTOM_LEGEND")).toBe("bottom");
    expect(legendWords("NO_LEGEND")).toBe("none");
    expect(legendWords("LEGEND_POSITION_UNSPECIFIED")).toBeUndefined();
  });

  it("bounds the ranges on the first range's tab", () => {
    const items = chartDataItems({
      basicChart: {
        domains: [
          {
            domain: {
              sourceRange: {
                sources: [
                  { startRowIndex: 0, endRowIndex: 7, startColumnIndex: 0, endColumnIndex: 1 },
                ],
              },
            },
          },
        ],
        series: [
          {
            series: {
              sourceRange: {
                sources: [
                  { startRowIndex: 0, endRowIndex: 7, startColumnIndex: 2, endColumnIndex: 3 },
                ],
              },
            },
          },
        ],
      },
    });
    expect(readRange(items, titles)).toEqual({ title: "Data", a1: "A1:C7" });
  });
});
