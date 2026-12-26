import { describe, expect, it } from "vitest";
import type { AxiError } from "axi-sdk-js";
import type { sheets_v4 } from "googleapis";
import {
  applyUpdate,
  buildSpec,
  checkNewSheetTitle,
  checkSizes,
  defaultAnchor,
  parseChartType,
  parseHeaders,
  parseLegend,
  parseSize,
  parseSpecText,
  pickGid,
  resolveAnchor,
  resolveSource,
  sameSpec,
  splitParts,
  type SourcePart,
} from "./chart-spec.js";
import { sheetState } from "./tabs.js";

/** Pure helpers behind the chart writes (specs/commands/sheets-charts-write.md). */

function thrown(fn: () => unknown): AxiError {
  try {
    fn();
  } catch (err) {
    return err as AxiError;
  }
  throw new Error("expected a throw");
}

const STATE = sheetState(
  {
    spreadsheetId: "1AbC",
    properties: { title: "Q4" },
    sheets: [
      {
        properties: { title: "Data", index: 0, gridProperties: { rowCount: 100, columnCount: 8 } },
      },
      {
        properties: {
          sheetId: 5,
          title: "Q4 plan",
          index: 1,
          gridProperties: { rowCount: 50, columnCount: 4 },
        },
      },
      { properties: { sheetId: 9, title: "Chart1", index: 2, sheetType: "OBJECT" } },
    ],
  },
  "1AbC",
);

const part = (raw: string): SourcePart[] => resolveSource("--series", raw, STATE);

describe("parseChartType", () => {
  it("takes every word the read side prints for a basic or pie chart", () => {
    const cases: Array<[string, string, string | undefined]> = [
      ["line", "LINE", undefined],
      ["column", "COLUMN", undefined],
      ["bar", "BAR", undefined],
      ["area", "AREA", undefined],
      ["scatter", "SCATTER", undefined],
      ["combo", "COMBO", undefined],
      ["stepped area", "STEPPED_AREA", undefined],
      ["stacked column", "COLUMN", "STACKED"],
      ["100% stacked area", "AREA", "PERCENT_STACKED"],
      ["Stacked   Bar", "BAR", "STACKED"],
    ];
    for (const [words, chartType, stacked] of cases) {
      const t = parseChartType(words);
      expect(t.family).toBe("basic");
      if (t.family === "basic") {
        expect(t.chartType).toBe(chartType);
        expect(t.stackedType).toBe(stacked);
      }
    }
    expect(parseChartType("pie")).toEqual({ family: "pie", donut: false, words: "pie" });
    expect(parseChartType("DONUT")).toEqual({ family: "pie", donut: true, words: "donut" });
  });

  it("refuses stacking line and scatter", () => {
    expect(thrown(() => parseChartType("stacked line")).code).toBe("VALIDATION_ERROR");
    expect(thrown(() => parseChartType("100% stacked scatter")).message).toContain(
      "cannot be stacked",
    );
  });

  it("sends the kinds only --spec writes to --spec", () => {
    for (const t of [
      "histogram",
      "treemap",
      "waterfall",
      "3D pie",
      "3d column",
      "org",
      "bubble",
      "candlestick",
      "scorecard",
    ]) {
      const err = thrown(() => parseChartType(t));
      expect(err.code).toBe("VALIDATION_ERROR");
      expect(err.message).toContain("--spec only");
    }
  });

  it("lists the valid types for an unknown one", () => {
    const err = thrown(() => parseChartType("radar"));
    expect(err.message).toContain("Unknown --type");
    expect(err.suggestions[0]).toContain("stepped area");
  });
});

describe("small flag parsers", () => {
  it("--legend maps the words and refuses others", () => {
    expect(parseLegend("Bottom")).toBe("BOTTOM_LEGEND");
    expect(parseLegend("none")).toBe("NO_LEGEND");
    expect(parseLegend("labeled")).toBe("LABELED_LEGEND");
    expect(thrown(() => parseLegend("center")).code).toBe("VALIDATION_ERROR");
  });

  it("--size is <w>x<h> in positive pixels", () => {
    expect(parseSize("800x500")).toEqual({ width: 800, height: 500 });
    expect(parseSize(" 600 X 371 ")).toEqual({ width: 600, height: 371 });
    for (const bad of ["800", "0x300", "800x", "big", "-1x5"]) {
      expect(thrown(() => parseSize(bad)).code).toBe("VALIDATION_ERROR");
    }
  });

  it("--headers is a whole number", () => {
    expect(parseHeaders("0")).toBe(0);
    expect(parseHeaders("2")).toBe(2);
    expect(thrown(() => parseHeaders("-1")).code).toBe("VALIDATION_ERROR");
    expect(thrown(() => parseHeaders("one")).code).toBe("VALIDATION_ERROR");
  });
});

describe("ranges", () => {
  it("splits on + outside quoted titles", () => {
    expect(splitParts("Data!A1:A4+Data!A5:A7")).toEqual(["Data!A1:A4", "Data!A5:A7"]);
    expect(splitParts("'A+B'!A1:A3+'It''s'!B1:B3")).toEqual(["'A+B'!A1:A3", "'It''s'!B1:B3"]);
  });

  it("resolves a range with its sheetId sent explicitly, 0 included", () => {
    const [p] = part("Data!B1:B7");
    expect(p.range).toEqual({
      sheetId: 0,
      startRowIndex: 0,
      endRowIndex: 7,
      startColumnIndex: 1,
      endColumnIndex: 2,
    });
    const [q] = part("'Q4 plan'!A2:A");
    expect(q.range).toEqual({
      sheetId: 5,
      startRowIndex: 1,
      startColumnIndex: 0,
      endColumnIndex: 1,
    });
    expect(q.rect).toEqual({ r0: 1, r1: 50, c0: 0, c1: 1 });
  });

  it("refuses a range with no tab, on an unknown tab, on a chart sheet, or not A1", () => {
    expect(thrown(() => part("B1:B7")).message).toContain("needs its tab");
    expect(thrown(() => part("Nope!B1:B7")).code).toBe("TAB_NOT_FOUND");
    expect(thrown(() => part("Chart1!A1:A3")).message).toContain("chart sheet");
    expect(thrown(() => part("Data!B1:B7:C2")).message).toContain("not an A1 range");
  });

  it("checkSizes: one row or column wide, as long as the domain, part by part", () => {
    const domain = part("Data!A1:A7");
    expect(() => checkSizes(domain, [part("Data!B1:B7"), part("Data!C1:C7")])).not.toThrow();
    expect(() => checkSizes(part("Data!B1:H1"), [part("Data!B2:H2")])).not.toThrow();
    const wide = thrown(() => checkSizes(domain, [part("Data!B1:C7")]));
    expect(wide.message).toBe(
      "the series (Data!B1:C7) is 7 rows by 2 columns; a chart range must be one row or one column wide",
    );
    const short = thrown(() => checkSizes(domain, [part("Data!B1:B7"), part("Data!C1:C4")]));
    expect(short.message).toBe(
      "series 2 (Data!C1:C4) has 4 cell(s); the domain (Data!A1:A7) has 7",
    );
    const twoPart = resolveSource("--domain", "Data!A1:A4+Data!A5:A7", STATE);
    expect(() => checkSizes(twoPart, [part("Data!B1:B4+Data!B5:B7")])).not.toThrow();
    expect(thrown(() => checkSizes(twoPart, [part("Data!B1:B7")])).message).toContain(
      "joined with +",
    );
    expect(thrown(() => checkSizes(part("Data!A1:B7"), [part("Data!C1:C7")])).message).toContain(
      "the domain (Data!A1:B7)",
    );
  });
});

describe("buildSpec", () => {
  const domain = part("Data!A1:A7");
  it("writes a basic chart with headers, legend, axis titles and series value axes", () => {
    const spec = buildSpec({
      type: parseChartType("stacked column"),
      domain,
      series: [part("Data!B1:B7")],
      title: "Sales",
      subtitle: "H1",
      xTitle: "Month",
      yTitle: "USD",
      legend: "BOTTOM_LEGEND",
    });
    expect(spec.title).toBe("Sales");
    expect(spec.subtitle).toBe("H1");
    expect(spec.basicChart).toMatchObject({
      chartType: "COLUMN",
      stackedType: "STACKED",
      legendPosition: "BOTTOM_LEGEND",
      headerCount: 1,
      axis: [
        { position: "BOTTOM_AXIS", title: "Month" },
        { position: "LEFT_AXIS", title: "USD" },
      ],
      series: [{ targetAxis: "LEFT_AXIS" }],
    });
  });

  it("puts a bar chart's domain title on the left axis and its series on the bottom", () => {
    const spec = buildSpec({
      type: parseChartType("bar"),
      domain,
      series: [part("Data!B1:B7")],
      xTitle: "Month",
      headers: 0,
    });
    expect(spec.basicChart?.axis).toEqual([{ position: "LEFT_AXIS", title: "Month" }]);
    expect(spec.basicChart?.series?.[0].targetAxis).toBe("BOTTOM_AXIS");
    expect(spec.basicChart?.headerCount).toBe(0);
    expect(spec.basicChart?.legendPosition).toBe("RIGHT_LEGEND");
  });

  it("types a combo's series: first columns, then lines", () => {
    const spec = buildSpec({
      type: parseChartType("combo"),
      domain,
      series: [part("Data!B1:B7"), part("Data!C1:C7")],
    });
    expect(spec.basicChart?.series?.map((s) => s.type)).toEqual(["COLUMN", "LINE"]);
  });

  it("writes pie and donut with no header count", () => {
    const pie = buildSpec({ type: parseChartType("pie"), domain, series: [part("Data!B1:B7")] });
    expect(pie.pieChart?.pieHole).toBeUndefined();
    expect(pie.pieChart?.legendPosition).toBe("RIGHT_LEGEND");
    expect(JSON.stringify(pie)).not.toContain("headerCount");
    const donut = buildSpec({
      type: parseChartType("donut"),
      domain,
      series: [part("Data!B1:B7")],
      legend: "LABELED_LEGEND",
    });
    expect(donut.pieChart?.pieHole).toBe(0.5);
    expect(donut.pieChart?.legendPosition).toBe("LABELED_LEGEND");
  });
});

describe("applyUpdate", () => {
  const current: sheets_v4.Schema$ChartSpec = {
    title: "Sales",
    fontName: "Roboto",
    basicChart: {
      chartType: "COLUMN",
      stackedType: "STACKED",
      legendPosition: "BOTTOM_LEGEND",
      headerCount: 1,
      axis: [
        { position: "BOTTOM_AXIS", title: "Month", format: { fontFamily: "Roboto" } },
        { position: "LEFT_AXIS", title: "USD" },
      ],
      domains: [
        {
          domain: { sourceRange: { sources: [{ startColumnIndex: 0, endColumnIndex: 1 }] } },
          reversed: true,
        },
      ],
      series: [
        { series: { sourceRange: { sources: [] } }, targetAxis: "LEFT_AXIS", color: { red: 1 } },
        { series: { sourceRange: { sources: [] } }, targetAxis: "RIGHT_AXIS" },
      ],
    },
  };

  it("changes only what is named and keeps the rest, styling included", () => {
    const next = applyUpdate(current, { title: "", subtitle: "H1" });
    expect(next.title).toBeUndefined();
    expect(next.subtitle).toBe("H1");
    expect(next.fontName).toBe("Roboto");
    expect(next.basicChart).toEqual(current.basicChart);
    expect(current.title).toBe("Sales"); // not mutated
  });

  it("changes the type within the family: stacking, the bar swap, combo types", () => {
    const plain = applyUpdate(current, { type: parseChartType("column") });
    expect(plain.basicChart?.stackedType).toBeUndefined();
    const bar = applyUpdate(current, { type: parseChartType("bar") });
    expect(bar.basicChart?.axis?.map((a) => [a.position, a.title])).toEqual([
      ["LEFT_AXIS", "Month"],
      ["BOTTOM_AXIS", "USD"],
    ]);
    expect(bar.basicChart?.series?.map((s) => s.targetAxis)).toEqual(["BOTTOM_AXIS", "TOP_AXIS"]);
    const combo = applyUpdate(current, { type: parseChartType("combo") });
    expect(combo.basicChart?.series?.map((s) => s.type)).toEqual(["COLUMN", "LINE"]);
    const back = applyUpdate(combo, { type: parseChartType("line") });
    expect(back.basicChart?.series?.some((s) => s.type)).toBe(false);
    expect(back.basicChart?.series?.[0].color).toEqual({ red: 1 });
  });

  it("replaces domain and series, keeping the domain's own settings", () => {
    const next = applyUpdate(current, {
      domain: part("Data!A1:A7"),
      series: [part("Data!D1:D7")],
      headers: 0,
      legend: "NO_LEGEND",
      xTitle: "",
      yTitle: "Units",
    });
    const b = next.basicChart!;
    expect(b.domains).toHaveLength(1);
    expect(b.domains?.[0].reversed).toBe(true);
    expect(b.domains?.[0].domain?.sourceRange?.sources?.[0].sheetId).toBe(0);
    expect(b.series).toHaveLength(1);
    expect(b.series?.[0].targetAxis).toBe("LEFT_AXIS");
    expect(b.headerCount).toBe(0);
    expect(b.legendPosition).toBe("NO_LEGEND");
    expect(b.axis?.[0].title).toBeUndefined();
    expect(b.axis?.[0].format).toEqual({ fontFamily: "Roboto" });
    expect(b.axis?.[1].title).toBe("Units");
  });

  it("adds an axis entry for a title the chart had no axis for", () => {
    const next = applyUpdate({ basicChart: { chartType: "LINE" } }, { xTitle: "Month" });
    expect(next.basicChart?.axis).toEqual([{ position: "BOTTOM_AXIS", title: "Month" }]);
  });

  it("refuses a cross-family type, with remove-and-add as the way", () => {
    const err = thrown(() => applyUpdate(current, { type: parseChartType("pie") }));
    expect(err.code).toBe("VALIDATION_ERROR");
    expect(err.suggestions[0]).toContain("chart-remove, then chart-add --type pie");
    const pie: sheets_v4.Schema$ChartSpec = { pieChart: { pieHole: 0.5, threeDimensional: true } };
    expect(thrown(() => applyUpdate(pie, { type: parseChartType("line") })).code).toBe(
      "VALIDATION_ERROR",
    );
  });

  it("turns pie into donut and back, and refuses basic-only flags on a pie", () => {
    const pie: sheets_v4.Schema$ChartSpec = { pieChart: { threeDimensional: true } };
    const donut = applyUpdate(pie, { type: parseChartType("donut") });
    expect(donut.pieChart).toEqual({ pieHole: 0.5 });
    expect(applyUpdate(donut, { type: parseChartType("pie") }).pieChart).toEqual({});
    expect(applyUpdate(pie, { legend: "LABELED_LEGEND" }).pieChart?.legendPosition).toBe(
      "LABELED_LEGEND",
    );
    expect(thrown(() => applyUpdate(pie, { headers: 1 })).message).toContain("--headers");
    expect(thrown(() => applyUpdate(pie, { yTitle: "x" })).message).toContain("--y-title");
    expect(
      thrown(() => applyUpdate(pie, { series: [part("Data!B1:B7"), part("Data!C1:C7")] })).message,
    ).toContain("exactly one --series");
    expect(thrown(() => applyUpdate(current, { legend: "LABELED_LEGEND" })).message).toContain(
      "pie and donut",
    );
  });

  it("an undecoded kind takes titles by flag, nothing else", () => {
    const hist: sheets_v4.Schema$ChartSpec = { title: "H", histogramChart: { bucketSize: 5 } };
    expect(applyUpdate(hist, { title: "H2" })).toEqual({
      title: "H2",
      histogramChart: { bucketSize: 5 },
    });
    const err = thrown(() => applyUpdate(hist, { legend: "NO_LEGEND" }));
    expect(err.message).toContain("histogramChart");
    expect(err.message).toContain("--legend needs --spec");
  });

  it("sameSpec ignores key order and undefined", () => {
    expect(sameSpec({ a: 1, b: { c: [1, 2] } }, { b: { c: [1, 2] }, a: 1, d: undefined })).toBe(
      true,
    );
    expect(sameSpec({ a: 1 }, { a: 2 })).toBe(false);
  });
});

describe("parseSpecText", () => {
  it("takes a ChartSpec or the --json-out record", () => {
    expect(parseSpecText('{"title":"x","pieChart":{}}', "f.json")).toEqual({
      title: "x",
      pieChart: {},
    });
    expect(
      parseSpecText('{"chartId":1,"position":{},"spec":{"histogramChart":{}}}', "f.json"),
    ).toEqual({
      histogramChart: {},
    });
  });

  it("refuses non-JSON, a non-object, no kind and several kinds", () => {
    expect(thrown(() => parseSpecText("{", "f.json")).message).toContain("is not JSON");
    expect(thrown(() => parseSpecText("[1]", "f.json")).message).toContain("JSON object");
    expect(thrown(() => parseSpecText('{"title":"x"}', "f.json")).message).toContain(
      "names no chart kind",
    );
    expect(
      thrown(() => parseSpecText('{"pieChart":{},"basicChart":{}}', "f.json")).message,
    ).toContain("names 2 chart kinds");
  });
});

describe("positions", () => {
  it("resolveAnchor needs a tab and one cell on a grid tab", () => {
    expect(resolveAnchor("'Q4 plan'!B3", STATE)).toMatchObject({
      row: 2,
      col: 1,
      sheet: { gid: 5 },
    });
    expect(thrown(() => resolveAnchor("B3", STATE)).message).toContain("name the tab");
    expect(thrown(() => resolveAnchor("Data!B3:C4", STATE)).message).toContain("not one cell");
    expect(thrown(() => resolveAnchor("Chart1!A1", STATE)).message).toContain("chart sheet");
    expect(thrown(() => resolveAnchor("Gone!A1", STATE)).code).toBe("TAB_NOT_FOUND");
  });

  it("defaultAnchor: right of the data and of the ranges, below a chart already there", () => {
    const sheet = STATE.sheets[0];
    const rects = [
      { r0: 0, r1: 7, c0: 0, c1: 1 },
      { r0: 0, r1: 7, c0: 1, c1: 2 },
    ];
    const base = { sheet, rects, firstRow: 0, occupants: [], height: 371 };
    expect(
      defaultAnchor({
        ...base,
        values: [
          ["a", "b", "c", "d"],
          ["x", ""],
        ],
      }),
    ).toMatchObject({ row: 0, col: 4 });
    expect(defaultAnchor({ ...base, values: [["a"]] })).toMatchObject({ col: 2 });
    const stacked = defaultAnchor({
      ...base,
      values: [["a", "b", "c", "d"]],
      occupants: [
        { row: 0, col: 4, height: 371 },
        { row: 19, col: 4, height: 371 },
        { row: 0, col: 9, height: 371 },
      ],
    });
    expect(stacked).toMatchObject({ row: 38, col: 4 });
  });

  it("pickGid avoids every gid in use", () => {
    const seq = [0, 0, 0.5];
    const gid = pickGid([{ gid: 1 } as never], () => seq.shift() ?? 0.7);
    expect(gid).toBe(1_000_000_001);
  });

  it("a --new-sheet title in use, ignoring case, is refused", () => {
    expect(thrown(() => checkNewSheetTitle("chart1", STATE)).message).toContain(
      "'Chart1' already exists",
    );
    expect(() => checkNewSheetTitle("Sales chart", STATE)).not.toThrow();
  });
});
