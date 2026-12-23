import { describe, expect, it } from "vitest";
import { AxiError } from "axi-sdk-js";
import type { docs_v1 } from "googleapis";
import {
  CODE_BLOCK_SHADING,
  MONO_FONT,
  QUOTE_INDENT_PT,
  columnWidths,
  locateTables,
  parseMarkdown,
  phase1Requests,
  phase2Requests,
  type Placement,
} from "./md-to-doc.js";

const TAB = "t.x";
const top: Placement = { tabId: TAB, base: 1, emptyTab: true, atTop: true };

function run(markdown: string, placement: Placement = top) {
  const parsed = parseMarkdown(markdown);
  const phase1 = phase1Requests(parsed.blocks, placement);
  return { parsed, phase1, requests: phase1.requests };
}

/** The inserted body text. */
function inserted(requests: docs_v1.Schema$Request[]): string {
  return requests[0]?.insertText?.text ?? "";
}

function paragraphStyles(requests: docs_v1.Schema$Request[]) {
  return requests
    .filter((r) => r.updateParagraphStyle)
    .map((r) => r.updateParagraphStyle!)
    .slice(1); // skip the reset
}

function textStyles(requests: docs_v1.Schema$Request[]) {
  return requests
    .filter((r) => r.updateTextStyle)
    .map((r) => r.updateTextStyle!)
    .slice(1); // skip the reset
}

/** The text a range covers in the inserted body (body starts at `base`). */
function covered(
  requests: docs_v1.Schema$Request[],
  range: docs_v1.Schema$Range,
  base = 1,
): string {
  const body = inserted(requests).replace(/^\n/, "");
  return body.slice((range.startIndex ?? 0) - base, (range.endIndex ?? 0) - base);
}

describe("markdown-to-doc: text and paragraph styles", () => {
  it("inserts the whole body once and resets inherited styles first", () => {
    const { requests } = run("# Title\n\nHello **world**.");
    expect(inserted(requests)).toBe("Title\nHello world.");
    expect(requests[0].insertText?.location).toEqual({ index: 1, tabId: TAB });
    expect(requests[1].updateParagraphStyle?.paragraphStyle).toEqual({
      namedStyleType: "NORMAL_TEXT",
    });
    // Through the final newline, which the last paragraph owns.
    expect(requests[1].updateParagraphStyle?.range).toEqual({
      startIndex: 1,
      endIndex: 20,
      tabId: TAB,
    });
    expect(requests[2].updateTextStyle?.fields).toContain("link");
    expect(requests[3].deleteParagraphBullets?.range).toEqual({
      startIndex: 1,
      endIndex: 20,
      tabId: TAB,
    });
  });

  it("maps headings to named styles and removes the gap above the first one", () => {
    const { requests } = run("# One\n\n### Three\n\ntext");
    const styles = paragraphStyles(requests);
    expect(styles[0].paragraphStyle).toEqual({
      namedStyleType: "HEADING_1",
      spaceAbove: { magnitude: 0, unit: "PT" },
    });
    expect(styles[0].fields).toBe("namedStyleType,spaceAbove");
    expect(covered(requests, styles[0].range!)).toBe("One");
    // Directly under a heading: no stacked gap either.
    expect(styles[1].paragraphStyle).toEqual({
      namedStyleType: "HEADING_3",
      spaceAbove: { magnitude: 0, unit: "PT" },
    });
    expect(covered(requests, styles[1].range!)).toBe("Three");
  });

  it("keeps the gap when not writing at the top of a tab", () => {
    const { requests } = run("# One", { tabId: TAB, base: 40, emptyTab: false, atTop: false });
    expect(inserted(requests)).toBe("\nOne");
    expect(requests[0].insertText?.location?.index).toBe(39);
    expect(paragraphStyles(requests)[0].fields).toBe("namedStyleType");
    expect(covered(requests, paragraphStyles(requests)[0].range!, 40)).toBe("One");
  });

  it("styles inline runs over exactly their text", () => {
    const { requests } = run("a **b** *c* ~~d~~ `e` [f](https://x.y) <u>g</u> h");
    const styles = textStyles(requests);
    const got = styles.map((s) => [covered(requests, s.range!), s.textStyle, s.fields]);
    expect(got).toEqual([
      ["b", { bold: true }, "bold"],
      ["c", { italic: true }, "italic"],
      ["d", { strikethrough: true }, "strikethrough"],
      ["e", { weightedFontFamily: { fontFamily: MONO_FONT } }, "weightedFontFamily"],
      ["f", { link: { url: "https://x.y" } }, "link"],
      ["g", { underline: true }, "underline"],
    ]);
  });

  it("joins soft breaks with a space and encodes hard breaks as a vertical tab", () => {
    const { requests } = run("one\ntwo  \nthree\\\nfour");
    expect(inserted(requests)).toBe("one two\u000bthree\u000bfour");
  });

  it("indents a blockquote on three sides", () => {
    const { requests } = run("> quoted\n> text");
    const [q] = paragraphStyles(requests);
    expect(q.paragraphStyle?.indentStart).toEqual({ magnitude: QUOTE_INDENT_PT, unit: "PT" });
    expect(q.paragraphStyle?.indentEnd).toEqual({ magnitude: QUOTE_INDENT_PT, unit: "PT" });
    expect(q.fields).toContain("indentFirstLine");
    expect(covered(requests, q.range!)).toBe("quoted text");
  });

  it("writes a code block one line per paragraph, whole lines monospace, and drops the language", () => {
    const { requests, parsed } = run("```js\nconst x = 1;\n  y();\n```");
    expect(inserted(requests)).toBe("const x = 1;\n  y();");
    const mono = textStyles(requests).filter((s) => s.textStyle?.weightedFontFamily);
    expect(mono.map((s) => s.range)).toEqual([
      { startIndex: 1, endIndex: 14, tabId: TAB },
      { startIndex: 14, endIndex: 21, tabId: TAB },
    ]);
    expect(parsed.lossy).toEqual([{ construct: "code_language", count: 1, handling: "dropped" }]);
  });

  it("writes a rule as an empty paragraph with a bottom border", () => {
    const { requests } = run("above\n\n---\n\nbelow");
    expect(inserted(requests)).toBe("above\n\nbelow");
    const rule = paragraphStyles(requests).find((s) => s.fields === "borderBottom")!;
    expect(rule.paragraphStyle?.borderBottom?.width).toEqual({ magnitude: 1, unit: "PT" });
    expect(rule.range).toEqual({ startIndex: 7, endIndex: 8, tabId: TAB });
  });

  it("writes inline and block HTML as text and says so", () => {
    const { requests, parsed } = run("a <b>bold</b> c\n\n<div>block</div>");
    expect(inserted(requests)).toBe("a <b>bold</b> c\n<div>block</div>");
    expect(parsed.lossy.map((l) => l.construct).sort()).toEqual(["html_block", "inline_html"]);
  });
});

describe("markdown-to-doc: lists", () => {
  it("prefixes nesting with tabs and bullets the whole list last", () => {
    const { requests } = run("- a\n  - b\n    - c\n- d\n\npara");
    expect(inserted(requests)).toBe("a\n\tb\n\t\tc\nd\npara");
    const bullets = requests
      .filter((r) => r.createParagraphBullets)
      .map((r) => r.createParagraphBullets!);
    expect(bullets).toEqual([
      {
        range: { startIndex: 1, endIndex: 12, tabId: TAB },
        bulletPreset: "BULLET_DISC_CIRCLE_SQUARE",
      },
    ]);
    expect(requests.at(-1)?.createParagraphBullets).toBeDefined();
  });

  it("picks the preset from the list kind and reports checked tasks", () => {
    const { requests, parsed } = run("1. one\n2. two\n\n- [ ] open\n- [x] done\n- [x] also");
    const presets = requests
      .filter((r) => r.createParagraphBullets)
      .map((r) => r.createParagraphBullets!.bulletPreset);
    // Emitted in descending index order: the checkbox list comes first.
    expect(presets).toEqual(["BULLET_CHECKBOX", "NUMBERED_DECIMAL_NESTED"]);
    expect(inserted(requests)).toBe("one\ntwo\nopen\ndone\nalso");
    expect(parsed.lossy).toEqual([
      { construct: "checked_task", count: 2, handling: "written unchecked" },
    ]);
  });

  it("styles runs inside a nested item after the tab prefix", () => {
    const { requests } = run("- a\n  - **b**");
    const [bold] = textStyles(requests);
    expect(covered(requests, bold.range!)).toBe("b");
  });

  it("uses the outer kind for a nested list of another kind and discloses it", () => {
    const { requests, parsed } = run("1. one\n   - inner\n2. two");
    const presets = requests
      .filter((r) => r.createParagraphBullets)
      .map((r) => r.createParagraphBullets!.bulletPreset);
    expect(presets).toEqual(["NUMBERED_DECIMAL_NESTED"]);
    expect(parsed.lossy[0].construct).toBe("nested_list_kind");
  });
});

describe("markdown-to-doc: index-shifting requests", () => {
  it("emits images, footnotes, tables, and bullets after styles, in descending index order", () => {
    const md =
      "- item ![alt](https://h/i.png)\n\npara[^1] text\n\n| h |\n| - |\n| c |\n\nend\n\n[^1]: note";
    const { requests, phase1, parsed } = run(md);
    expect(inserted(requests)).toBe("item \npara text\nend");
    const shifting = requests.filter(
      (r) => r.insertInlineImage || r.createFootnote || r.insertTable || r.createParagraphBullets,
    );
    const positions = shifting.map(
      (r) =>
        r.insertInlineImage?.location?.index ??
        r.createFootnote?.location?.index ??
        r.insertTable?.location?.index ??
        r.createParagraphBullets?.range?.startIndex,
    );
    // table before "end" (17), footnote after "para" (11), image after "item " (6), bullets at 1
    expect(positions).toEqual([17, 11, 6, 1]);
    expect(requests.indexOf(shifting[0])).toBeGreaterThan(
      requests.findIndex((r) => r.updateTextStyle),
    );
    expect(phase1.footnoteRequestIndices).toEqual([requests.findIndex((r) => r.createFootnote)]);
    expect(phase1.tables).toHaveLength(1);
    expect(parsed.lossy).toEqual([{ construct: "image_alt", count: 1, handling: "dropped" }]);
  });

  it("gives a trailing table an empty paragraph to precede and resets the paragraph the insert creates", () => {
    const { requests } = run("intro\n\n| a | b |\n| - | - |\n| 1 | 2 |");
    expect(inserted(requests)).toBe("intro\n");
    const i = requests.findIndex((r) => r.insertTable);
    expect(requests[i].insertTable).toEqual({
      rows: 2,
      columns: 2,
      location: { index: 7, tabId: TAB },
    });
    expect(requests[i + 1].updateParagraphStyle?.range).toEqual({
      startIndex: 7,
      endIndex: 8,
      tabId: TAB,
    });
    expect(requests[i + 2].deleteParagraphBullets?.range).toEqual({
      startIndex: 7,
      endIndex: 8,
      tabId: TAB,
    });
  });

  it("refuses a non-http image before producing anything", () => {
    expect(() => parseMarkdown("![x](./local.png)")).toThrowError(AxiError);
    try {
      parseMarkdown("![x](data:image/png;base64,AAAA)");
    } catch (err) {
      expect((err as AxiError).code).toBe("IMAGE_NOT_FETCHABLE");
    }
  });
});

describe("markdown-to-doc: phase 2", () => {
  it("fills cells last-first with a bold header and pins the header row", () => {
    const { phase1 } = run("| h1 | h2 |\n| - | - |\n| **a** | b |");
    const content: docs_v1.Schema$StructuralElement[] = [
      { startIndex: 1, endIndex: 2, paragraph: {} },
      {
        startIndex: 2,
        endIndex: 20,
        table: {
          tableRows: [
            { tableCells: [{ content: [{ startIndex: 5 }] }, { content: [{ startIndex: 7 }] }] },
            { tableCells: [{ content: [{ startIndex: 10 }] }, { content: [{ startIndex: 12 }] }] },
          ],
        },
      },
    ];
    const located = locateTables(content, 1);
    expect(located.tableStarts).toEqual([2]);
    const requests = phase2Requests(phase1, { tabId: TAB, ...located, footnoteIds: [] });
    const inserts = requests
      .filter((r) => r.insertText)
      .map((r) => [r.insertText!.location!.index, r.insertText!.text]);
    expect(inserts).toEqual([
      [12, "b"],
      [10, "a"],
      [7, "h2"],
      [5, "h1"],
    ]);
    const bold = requests
      .filter((r) => r.updateTextStyle?.fields === "bold")
      .map((r) => r.updateTextStyle!.range!.startIndex);
    expect(bold).toEqual([10, 7, 5]);
    expect(requests.at(-1)?.pinTableHeaderRows).toEqual({
      tableStartLocation: { index: 2, tabId: TAB },
      pinnedHeaderRowsCount: 1,
    });
  });

  it("writes footnote text into its segment", () => {
    const { phase1 } = run("see[^a]\n\n[^a]: the *note*");
    const requests = phase2Requests(phase1, {
      tabId: TAB,
      tableCells: [],
      tableStarts: [],
      footnoteIds: ["kix.fn"],
    });
    expect(requests[0].insertText).toEqual({
      location: { index: 0, segmentId: "kix.fn", tabId: TAB },
      text: "the note",
    });
    expect(requests[1].updateTextStyle?.range).toEqual({
      startIndex: 4,
      endIndex: 8,
      tabId: TAB,
      segmentId: "kix.fn",
    });
  });

  it("ignores tables that were already in the tab", () => {
    const located = locateTables(
      [
        { startIndex: 3, table: {} },
        { startIndex: 50, table: { tableRows: [] } },
      ],
      40,
    );
    expect(located.tableStarts).toEqual([50]);
  });
});

describe("markdown-to-doc: empty input", () => {
  it("produces no requests for an empty body", () => {
    const { requests, phase1 } = run("");
    expect(requests).toEqual([]);
    expect(phase1.blocks).toBe(0);
  });
});

describe("markdown-to-doc: tables leave no stray paragraphs (#104, #105, #109)", () => {
  it("a table-only body inserts no text; the tab's own paragraph is the one the table splits", () => {
    const { requests, phase1 } = run("| a | b |\n| - | - |\n| 1 | 2 |");
    expect(requests.some((r) => r.insertText)).toBe(false);
    expect(phase1.tables).toHaveLength(1);
    expect(requests.find((r) => r.insertTable)?.insertTable?.location?.index).toBe(1);
  });

  it("removes the paragraph above a table by deleting the preceding newline", () => {
    const { requests } = run("# Title\n\n| a |\n| - |\n| 1 |\n\nafter");
    // "Title\n" = [1,7); "after" starts at 7, the table goes before it.
    const i = requests.findIndex((r) => r.insertTable);
    expect(requests[i].insertTable?.location?.index).toBe(7);
    const del = requests.slice(i + 1, i + 4).find((r) => r.deleteContentRange);
    expect(del?.deleteContentRange?.range).toEqual({ startIndex: 6, endIndex: 7, tabId: TAB });
  });

  it("shrinks, rather than deletes, the paragraph above a table that opens the tab", () => {
    const { requests } = run("| a |\n| - |\n| 1 |\n\nafter");
    const i = requests.findIndex((r) => r.insertTable);
    expect(requests[i].insertTable?.location?.index).toBe(1);
    const after = requests.slice(i + 1);
    expect(after.some((r) => r.deleteContentRange)).toBe(false);
    expect(after.some((r) => r.updateTextStyle?.textStyle?.fontSize?.magnitude === 1)).toBe(true);
  });

  it("gives the paragraph under a table the tab's gap, not the top-of-tab zero; a heading keeps its own", () => {
    const { requests } = run("| a |\n| - |\n| 1 |\n\nafter", { ...top, tableGapPt: 8 });
    // Paragraph styles come before the index-shifting inserts; the stray's
    // own shrink (also 0pt at index 1) comes after the table insert.
    const beforeShifts = requests.slice(
      0,
      requests.findIndex((r) => r.insertTable),
    );
    const styles = beforeShifts
      .filter((r) => r.updateParagraphStyle?.paragraphStyle?.spaceAbove)
      .map((r) => [
        r.updateParagraphStyle!.range!.startIndex,
        r.updateParagraphStyle!.paragraphStyle!.spaceAbove!.magnitude,
      ]);
    // "after" is at 1 (the table shifts it later); it gets 8pt, never the 0pt top rule.
    expect(styles).toEqual([[1, 8]]);

    const heading = run("intro\n\n| a |\n| - |\n| 1 |\n\n## After");
    const h = heading.requests
      .slice(
        0,
        heading.requests.findIndex((r) => r.insertTable),
      )
      .filter((r) => r.updateParagraphStyle?.range?.startIndex === 7);
    expect(h.some((r) => r.updateParagraphStyle!.fields!.includes("spaceAbove"))).toBe(false);
  });

  it("phase 2 resets every cell before styling it, header bold included", () => {
    const { phase1 } = run("| h |\n| - |\n| **a** |\n| |");
    const content: docs_v1.Schema$StructuralElement[] = [
      { startIndex: 1, endIndex: 2, paragraph: {} },
      {
        startIndex: 2,
        endIndex: 20,
        table: {
          tableRows: [
            { tableCells: [{ content: [{ startIndex: 5 }] }] },
            { tableCells: [{ content: [{ startIndex: 8 }] }] },
            { tableCells: [{ content: [{ startIndex: 11 }] }] },
          ],
        },
      },
    ];
    const requests = phase2Requests(phase1, {
      tabId: TAB,
      ...locateTables(content, 1),
      footnoteIds: [],
    });
    const kinds = requests.map((r) =>
      r.insertText
        ? `insert@${r.insertText.location!.index}`
        : r.updateParagraphStyle
          ? `para@${r.updateParagraphStyle.range!.startIndex}`
          : r.updateTextStyle
            ? `${r.updateTextStyle.fields === "bold" ? "bold" : "reset"}@${r.updateTextStyle.range!.startIndex}`
            : "pin",
    );
    expect(kinds).toEqual([
      "para@11", // the empty cell: paragraph reset only
      "insert@8",
      "para@8",
      "reset@8",
      "bold@8",
      "insert@5",
      "para@5",
      "reset@5",
      "bold@5",
      "pin",
    ]);
  });
});

describe("markdown-to-doc: multi-line table cells (#106)", () => {
  const cellOf = (md: string, row = 1, col = 1) => {
    const { parsed } = run(md);
    const table = parsed.blocks.find((b) => b.kind === "table");
    if (!table || table.kind !== "table") throw new Error("no table");
    return { cell: table.rows[row][col]!, lossy: parsed.lossy };
  };
  const texts = (cell: { paragraphs: Array<{ inline: { runs: Array<{ text: string }> } }> }) =>
    cell.paragraphs.map((p) => p.inline.runs.map((r) => r.text).join(""));

  it("joins plain lines with a hard break in one paragraph, for every <br> spelling", () => {
    const { cell } = cellOf("| k | v |\n| - | - |\n| a | one<br>two<br/>three<br />four |");
    expect(texts(cell)).toEqual(["one\u000btwo\u000bthree\u000bfour"]);
    expect(cell.paragraphs[0].list).toBeUndefined();
  });

  it("makes a bulleted paragraph per item line and keeps inline styles", () => {
    const { cell, lossy } = cellOf(
      "| k | v |\n| - | - |\n| a | - [Brief](https://h/b)<br>- **Transcript**<br>- NEW: x |",
    );
    expect(texts(cell)).toEqual(["Brief", "Transcript", "NEW: x"]);
    expect(cell.paragraphs.map((p) => p.list)).toEqual(["bullet", "bullet", "bullet"]);
    expect(cell.paragraphs[0].inline.runs[0].style.link).toBe("https://h/b");
    expect(cell.paragraphs[1].inline.runs[0].style.bold).toBe(true);
    expect(lossy).toEqual([]);
  });

  it("mixes plain lines and items, and tells the three list kinds apart", () => {
    const { cell } = cellOf(
      "| k | v |\n| - | - |\n| a | intro<br>1. one<br>2) two<br>- [ ] task<br>outro |",
    );
    expect(texts(cell)).toEqual(["intro", "one", "two", "task", "outro"]);
    expect(cell.paragraphs.map((p) => p.list)).toEqual([
      undefined,
      "number",
      "number",
      "checkbox",
      undefined,
    ]);
  });

  it("flattens an indented item and discloses it; a checked task is disclosed too", () => {
    const { cell, lossy } = cellOf(
      "| k | v |\n| - | - |\n| a | - top<br>  - nested<br>- [x] done |",
    );
    expect(cell.paragraphs.map((p) => p.list)).toEqual(["bullet", "bullet", "checkbox"]);
    expect(lossy.map((l) => l.construct).sort()).toEqual([
      "checked_task",
      "table_cell_nested_list",
    ]);
  });

  it("phase 2 inserts the lines as one text and bullets each run of items", () => {
    const { phase1 } = run("| k | v |\n| - | - |\n| a | intro<br>- one<br>- two |");
    const content: docs_v1.Schema$StructuralElement[] = [
      { startIndex: 1, endIndex: 2, paragraph: {} },
      {
        startIndex: 2,
        endIndex: 40,
        table: {
          tableRows: [
            { tableCells: [{ content: [{ startIndex: 5 }] }, { content: [{ startIndex: 7 }] }] },
            { tableCells: [{ content: [{ startIndex: 10 }] }, { content: [{ startIndex: 12 }] }] },
          ],
        },
      },
    ];
    const requests = phase2Requests(phase1, {
      tabId: TAB,
      ...locateTables(content, 1),
      footnoteIds: [],
    });
    const first = requests[0].insertText!;
    expect(first).toEqual({ location: { index: 12, tabId: TAB }, text: "intro\none\ntwo" });
    const bullets = requests
      .filter((r) => r.createParagraphBullets)
      .map((r) => r.createParagraphBullets!);
    // "intro\n" is 6 chars: items span [18, 26) — "one\n" + "two" + the cell's own newline.
    expect(bullets).toEqual([
      {
        range: { startIndex: 18, endIndex: 26, tabId: TAB },
        bulletPreset: "BULLET_DISC_CIRCLE_SQUARE",
      },
    ]);
    // The bullets request comes after that cell's styles and before the next cell's insert.
    const bulletAt = requests.findIndex((r) => r.createParagraphBullets);
    const nextInsert = requests.findIndex((r, i) => i > 0 && r.insertText);
    expect(bulletAt).toBeLessThan(nextInsert);
  });
});

describe("markdown-to-doc: column-width hints (#107)", () => {
  const TABLE = "| a | b |\n| - | - |\n| 1 | 2 |";
  const colsOf = (md: string) => {
    const { parsed } = run(md);
    const t = parsed.blocks.find((b) => b.kind === "table");
    return t && t.kind === "table" ? t.cols : undefined;
  };
  const code = (fn: () => unknown) => {
    try {
      fn();
    } catch (err) {
      return (err as AxiError).code;
    }
    return "none";
  };

  it("takes weights or percentages, with or without a blank line before the table", () => {
    expect(colsOf(`<!-- cols: 1 3 -->\n${TABLE}`)).toEqual([0.25, 0.75]);
    expect(colsOf(`<!-- cols: 25% 75% -->\n\n${TABLE}`)).toEqual([0.25, 0.75]);
    expect(colsOf(`intro\n\n<!--cols: 2, 1-->\n${TABLE}`)).toEqual([2 / 3, 1 / 3]);
    expect(colsOf(TABLE)).toBeUndefined();
  });

  it("refuses a bad count, a hint without a table, and unreadable widths — before any request", () => {
    expect(code(() => run(`<!-- cols: 1 2 3 -->\n${TABLE}`))).toBe("VALIDATION_ERROR");
    expect(code(() => run(`<!-- cols: 1 3 -->\n\nparagraph\n\n${TABLE}`))).toBe("VALIDATION_ERROR");
    expect(code(() => run(`${TABLE}\n\n<!-- cols: 1 3 -->`))).toBe("VALIDATION_ERROR");
    expect(code(() => run(`<!-- cols: 1 x -->\n${TABLE}`))).toBe("VALIDATION_ERROR");
    expect(code(() => run(`<!-- cols: 0 3 -->\n${TABLE}`))).toBe("VALIDATION_ERROR");
  });

  it("leaves other HTML comments alone", () => {
    const { parsed } = run(`<!-- note -->\n${TABLE}`);
    expect(parsed.lossy.map((l) => l.construct)).toEqual(["html_block"]);
  });

  it("phase 2 sets fixed widths per column from the tab's content width", () => {
    const { phase1 } = run(`<!-- cols: 1 3 -->\n${TABLE}`);
    const content: docs_v1.Schema$StructuralElement[] = [
      { startIndex: 1, endIndex: 2, paragraph: {} },
      {
        startIndex: 2,
        endIndex: 20,
        table: {
          tableRows: [
            { tableCells: [{ content: [{ startIndex: 5 }] }, { content: [{ startIndex: 7 }] }] },
            { tableCells: [{ content: [{ startIndex: 10 }] }, { content: [{ startIndex: 12 }] }] },
          ],
        },
      },
    ];
    const requests = phase2Requests(phase1, {
      tabId: TAB,
      ...locateTables(content, 1),
      footnoteIds: [],
      contentWidthPt: 468,
    });
    const widths = requests
      .filter((r) => r.updateTableColumnProperties)
      .map((r) => r.updateTableColumnProperties!)
      .map((u) => [
        u.columnIndices![0],
        u.tableColumnProperties!.width!.magnitude,
        u.tableStartLocation!.index,
      ]);
    expect(widths).toEqual([
      [0, 117, 2],
      [1, 351, 2],
    ]);
    // Defaults to Docs' page when the width isn't known.
    const d = phase2Requests(phase1, { tabId: TAB, ...locateTables(content, 1), footnoteIds: [] })
      .filter((r) => r.updateTableColumnProperties)
      .map((r) => r.updateTableColumnProperties!.tableColumnProperties!.width!.magnitude);
    expect(d).toEqual([117, 351]);
  });
});

describe("markdown-to-doc: adjacent tables mid-document", () => {
  it("merges only the first table's stray upward; the one between the tables is shrunk", () => {
    const { requests } = run("intro\n\n| a |\n| - |\n| 1 |\n\n| b |\n| - |\n| 2 |\n\nafter");
    const inserts = requests
      .map((r, i) => ({ r, i }))
      .filter(({ r }) => r.insertTable)
      .map(({ i }) => i);
    expect(inserts).toHaveLength(2);
    // Descending order: the second table (document order) is inserted first…
    const afterSecond = requests.slice(inserts[0] + 1, inserts[1]);
    expect(afterSecond.some((r) => r.deleteContentRange)).toBe(false);
    expect(afterSecond.some((r) => r.updateTextStyle?.textStyle?.fontSize?.magnitude === 1)).toBe(
      true,
    );
    // …and the first table, inserted last, merges into "intro".
    const afterFirst = requests.slice(inserts[1] + 1, inserts[1] + 5);
    expect(afterFirst.some((r) => r.deleteContentRange?.range?.startIndex === 6)).toBe(true);
  });
});

describe("markdown-to-doc: merged cells (specs/behaviors/markdown-to-doc.md § Merged cells)", () => {
  /** A located table: cell paragraph starts 10, 20, 30… in row-major order, starting at index 2. */
  const located = (rows: number, columns: number) => ({
    tableStarts: [2],
    tableCells: [
      Array.from({ length: rows }, (_, r) =>
        Array.from({ length: columns }, (_, c) => 10 * (r * columns + c + 1)),
      ),
    ],
  });
  const tableOf = (md: string) => {
    const t = run(md).parsed.blocks.find((b) => b.kind === "table");
    if (!t || t.kind !== "table") throw new Error("no table");
    return t;
  };

  it("inserts the full grid, merges before filling, fills only head cells, and pins every header row", () => {
    const md = "| Group || c |\n| a | b | ^|\n|---|---|---|\n| wide |||\n| x | y | z |";
    const { phase1 } = run(md);
    const insert = phase1.requests.find((r) => r.insertTable)?.insertTable;
    expect([insert?.rows, insert?.columns]).toEqual([4, 3]);

    const requests = phase2Requests(phase1, { tabId: TAB, ...located(4, 3), footnoteIds: [] });
    const merges = requests
      .map((r, i) => ({ m: r.mergeTableCells?.tableRange, i }))
      .filter(({ m }) => m)
      .map(({ m, i }) => ({
        at: [m!.tableCellLocation!.rowIndex, m!.tableCellLocation!.columnIndex],
        span: [m!.rowSpan, m!.columnSpan],
        i,
      }));
    expect(merges.map(({ at, span }) => ({ at, span }))).toEqual([
      { at: [0, 0], span: [1, 2] },
      { at: [0, 2], span: [2, 1] },
      { at: [2, 0], span: [1, 3] },
    ]);
    const firstInsert = requests.findIndex((r) => r.insertText);
    expect(Math.max(...merges.map((m) => m.i))).toBeLessThan(firstInsert);

    const inserts = requests.filter((r) => r.insertText).map((r) => r.insertText!.text);
    expect(inserts).toEqual(["z", "y", "x", "wide", "b", "a", "c", "Group"]);
    // Both header rows are bold: Group (10), c (30), a (40), b (50).
    const bold = requests
      .filter((r) => r.updateTextStyle?.fields === "bold")
      .map((r) => r.updateTextStyle!.range!.startIndex)
      .sort((a, b) => a! - b!);
    expect(bold).toEqual([10, 30, 40, 50]);
    expect(requests.find((r) => r.pinTableHeaderRows)?.pinTableHeaderRows).toEqual({
      tableStartLocation: { index: 2, tabId: TAB },
      pinnedHeaderRowsCount: 2,
    });
  });

  it("writes a row span's continued text into the head cell", () => {
    const t = tableOf("| a | b |\n|---|---|\n| tall | 1 |\n| more ^| 2 |");
    expect(t.rows[1][0]?.rowSpan).toBe(2);
    expect(t.rows[1][0]?.paragraphs[0].inline.runs.map((r) => r.text).join("")).toBe("tall more");
    expect(t.rows[2][0]).toBeNull();
  });

  it("refuses a table the spans can't describe, before any request", () => {
    const code = (md: string) => {
      try {
        run(md);
      } catch (err) {
        return [(err as AxiError).code, (err as AxiError).message];
      }
      return ["none"];
    };
    expect(code("| a | b |\n|---|---|\n| ^| y |")).toEqual([
      "VALIDATION_ERROR",
      expect.stringMatching(/^This table can't be written: row 2, column 1: `\^` has nothing/),
    ]);
    expect(code("| a | b |\n|---|---|\n| x | y | z |")[0]).toBe("VALIDATION_ERROR");
    expect(code("| a | b |\n|--25%--|--75%--|\n| x | y |")[0]).toBe("VALIDATION_ERROR");
  });

  it("counts grid columns for a cols hint, and leaves spanning cells out of a fit", () => {
    const md =
      "<!-- cols: fit 1 1 -->\n| k | v | w |\n|---|---|---|\n| a much longer caption than any key |||\n| key | x | y |";
    const t = tableOf(md);
    expect(t.cols).toHaveLength(3);
    const narrow = tableOf("<!-- cols: fit 1 1 -->\n| k | v | w |\n|---|---|---|\n| key | x | y |");
    expect(columnWidths(t, 468, 11)[0]).toBe(columnWidths(narrow, 468, 11)[0]);
  });
});

describe("markdown-to-doc: page breaks (specs/behaviors/markdown-to-doc.md § Page breaks)", () => {
  const kinds = (md: string) =>
    run(md).parsed.blocks.map((b) =>
      b.kind === "table" ? "table" : b.pageBreak ? "break" : b.rule ? "rule" : "text",
    );
  const code = (md: string) => {
    try {
      run(md);
    } catch (err) {
      return (err as AxiError).code;
    }
    return "none";
  };

  it("makes two or more rules with only blank lines between them one page break", () => {
    expect(kinds("a\n\n---\n\n---\n\nb")).toEqual(["text", "break", "text"]);
    expect(kinds("a\n\n***\n\n___\n\n---\n\nb")).toEqual(["text", "break", "text"]);
    expect(kinds("a\n\n---\n\nb")).toEqual(["text", "rule", "text"]);
    expect(kinds("---\n\na\n\n---")).toEqual(["rule", "text", "rule"]);
  });

  it("refuses a page break inside a list item or a quote", () => {
    expect(code("- item\n\n  ---\n\n  ---\n\n  more")).toBe("VALIDATION_ERROR");
    expect(code("> a\n>\n> ---\n>\n> ---\n>\n> b")).toBe("VALIDATION_ERROR");
  });

  it("writes an empty paragraph, inserts the break at its start and deletes the extra newline", () => {
    const { requests } = run("a\n\n---\n\n---\n\nb");
    expect(inserted(requests)).toBe("a\n\nb");
    const i = requests.findIndex((r) => r.insertPageBreak);
    expect(requests[i].insertPageBreak!.location).toEqual({ index: 3, tabId: TAB });
    expect(requests[i + 1].deleteContentRange!.range).toEqual({
      startIndex: 4,
      endIndex: 5,
      tabId: TAB,
    });
    // No border: it is a page break, not a rule.
    expect(requests.some((r) => r.updateParagraphStyle?.paragraphStyle?.borderBottom)).toBe(false);
  });

  it("puts the break first when a table before it shares its index, so the table stays above", () => {
    const { requests } = run("| a |\n| - |\n| 1 |\n\n---\n\n---\n\n# Title");
    const shiftOrder = requests
      .map((r) => (r.insertPageBreak ? "break" : r.insertTable ? "table" : undefined))
      .filter(Boolean);
    expect(shiftOrder).toEqual(["break", "table"]);
    const at = (r: (typeof requests)[number] | undefined) =>
      r?.insertPageBreak?.location?.index ?? r?.insertTable?.location?.index;
    expect(at(requests.find((r) => r.insertPageBreak))).toBe(
      at(requests.find((r) => r.insertTable)),
    );
  });
});

describe("markdown-to-doc: no gap above a page's first paragraph or a heading under a heading", () => {
  /** spaceAbove set on the paragraph whose text starts with `text`, or undefined. */
  const above = (md: string, text: string) => {
    const { requests } = run(md);
    const body = inserted(requests);
    const start = 1 + body.indexOf(text);
    const hit = requests.find(
      (r) =>
        r.updateParagraphStyle?.range?.startIndex === start &&
        r.updateParagraphStyle.fields?.includes("spaceAbove"),
    );
    return hit?.updateParagraphStyle?.paragraphStyle?.spaceAbove?.magnitude;
  };

  it("gives a heading directly under a heading no space above", () => {
    expect(above("intro\n\n# A\n\n## B\n\ntext", "B")).toBe(0);
    expect(above("intro\n\n# A\n\npara\n\n## B", "B")).toBeUndefined();
  });

  it("gives the first paragraph after a page break no space above", () => {
    expect(above("intro\n\n---\n\n---\n\n# Title\n\n## Section", "Title")).toBe(0);
    expect(above("intro\n\n---\n\n---\n\nplain", "plain")).toBe(0);
  });

  it("leaves the under-a-table rule in charge", () => {
    // A heading under a table keeps its own space-above, even after a heading.
    expect(above("intro\n\n# A\n\n| x |\n| - |\n| 1 |\n\n## B", "B")).toBeUndefined();
    // A page break under a table: the break paragraph takes the table gap, the title is flush.
    expect(above("| x |\n| - |\n| 1 |\n\n---\n\n---\n\n# Title", "Title")).toBe(0);
  });
});

describe("markdown-to-doc: code blocks (specs/behaviors/markdown-to-doc.md § Code blocks)", () => {
  const shading = { backgroundColor: { color: { rgbColor: CODE_BLOCK_SHADING } } };
  /** Each shaded paragraph: the text it covers, its space above/below (undefined = inherited). */
  const lines = (requests: docs_v1.Schema$Request[]) =>
    paragraphStyles(requests)
      // Resets name the field too; a code line sets it.
      .filter((s) => s.fields?.includes("shading") && s.paragraphStyle?.shading)
      .map((s) => {
        expect(s.paragraphStyle?.shading).toEqual(shading);
        expect(s.paragraphStyle?.lineSpacing).toBe(100);
        return {
          text: covered(requests, s.range!),
          above: s.paragraphStyle?.spaceAbove?.magnitude,
          below: s.paragraphStyle?.spaceBelow?.magnitude,
        };
      });
  /** The space above set on the paragraph whose text is `text`, or undefined. */
  const aboveOf = (requests: docs_v1.Schema$Request[], text: string) =>
    paragraphStyles(requests).find(
      (s) => covered(requests, s.range!) === text && s.fields?.includes("spaceAbove"),
    )?.paragraphStyle?.spaceAbove?.magnitude;
  const mono = (requests: docs_v1.Schema$Request[]) =>
    requests
      .filter((r) => r.updateTextStyle?.textStyle?.weightedFontFamily?.fontFamily === MONO_FONT)
      .map((r) => r.updateTextStyle!.range);
  const flush = { above: 0, below: 0 };
  const withGap: Placement = { ...top, tableGapPt: 12 };

  it("shades every line, no space above or below any, and the gap after is the next paragraph's", () => {
    const { requests, parsed } = run("intro\n\n```js\na\nbb\nc\n```\n\nafter", withGap);
    expect(inserted(requests)).toBe("intro\na\nbb\nc\nafter");
    expect(lines(requests)).toEqual([
      { text: "a", ...flush },
      { text: "bb", ...flush },
      { text: "c", ...flush },
    ]);
    // The band ends flush; the paragraph below opens with the tab's gap, unshaded.
    expect(aboveOf(requests, "after")).toBe(12);
    // The gap above the block is "intro"'s own space below: it is left alone.
    expect(aboveOf(requests, "intro")).toBe(0);
    expect(parsed.lossy).toEqual([{ construct: "code_language", count: 1, handling: "dropped" }]);
  });

  it("keeps blank lines as empty shaded monospace paragraphs, the newline included", () => {
    const { requests } = run("```\na\n\n\nb\n```");
    expect(inserted(requests)).toBe("a\n\n\nb");
    expect(lines(requests).map((l) => l.text)).toEqual(["a", "\n", "\n", "b"]); // an empty paragraph's range is its newline
    expect(mono(requests)).toEqual([
      { startIndex: 1, endIndex: 3, tabId: TAB },
      { startIndex: 3, endIndex: 4, tabId: TAB },
      { startIndex: 4, endIndex: 5, tabId: TAB },
      { startIndex: 5, endIndex: 7, tabId: TAB },
    ]);
  });

  it("starts a block that opens the tab flush", () => {
    const { requests } = run("```\na\nb\n```\n\ntext");
    expect(lines(requests)).toEqual([
      { text: "a", ...flush },
      { text: "b", ...flush },
    ]);
  });

  it("ends a tab with a block flush, adding nothing after it", () => {
    const { requests } = run("text\n\n```\nx\ny\n```");
    expect(inserted(requests)).toBe("text\nx\ny");
    expect(lines(requests).at(-1)).toEqual({ text: "y", ...flush });
  });

  it("puts an unshaded 1pt separator between two adjacent fences; its own space below is the gap", () => {
    const { requests, phase1 } = run("```\na\nb\n```\n\n```\nc\nd\n```");
    expect(inserted(requests)).toBe("a\nb\n\nc\nd");
    expect(lines(requests).map((l) => l.text)).toEqual(["a", "b", "c", "d"]);
    expect(lines(requests).every((l) => l.above === 0 && l.below === 0)).toBe(true);
    const sep = paragraphStyles(requests).find((s) => s.range?.startIndex === 5)!;
    expect(sep.paragraphStyle).toEqual({
      spaceAbove: { magnitude: 0, unit: "PT" },
      lineSpacing: 100,
    });
    expect(sep.fields).toBe("spaceAbove,lineSpacing"); // space below: the named style's
    expect(requests.find((r) => r.updateTextStyle?.textStyle?.fontSize)?.updateTextStyle).toEqual({
      range: { startIndex: 5, endIndex: 6, tabId: TAB },
      textStyle: { fontSize: { magnitude: 1, unit: "PT" } },
      fields: "fontSize",
    });
    expect(phase1.blocks).toBe(4); // the separator isn't content
  });

  it("gives a list below a block the gap, and a heading its own space above", () => {
    const list = run("```\na\n```\n\n- item", withGap).requests;
    expect(aboveOf(list, "item")).toBe(12);
    expect(list.some((r) => r.createParagraphBullets)).toBe(true);
    const heading = run("intro\n\n```\na\n```\n\n## Next", withGap).requests;
    expect(aboveOf(heading, "Next")).toBeUndefined();
  });

  it("keeps the last line's space below above a table, and its newline monospace after the merge", () => {
    const { requests } = run("```\na\n\n```\n\n| h |\n| - |\n| v |");
    // "a\n" + "" (the blank last line), then the paragraph the table precedes.
    expect(inserted(requests)).toBe("a\n\n");
    expect(lines(requests).map((l) => [l.text, l.below])).toEqual([
      ["a", 0],
      ["\n", undefined], // a table has no top margin; this space renders unshaded (observed)
    ]);
    const i = requests.findIndex((r) => r.insertTable);
    expect(requests[i].insertTable?.location?.index).toBe(4);
    expect(requests[i + 3]).toEqual({
      deleteContentRange: { range: { startIndex: 3, endIndex: 4, tabId: TAB } },
    });
    expect(requests[i + 4]).toEqual({
      updateTextStyle: {
        range: { startIndex: 3, endIndex: 4, tabId: TAB },
        textStyle: { weightedFontFamily: { fontFamily: MONO_FONT } },
        fields: "weightedFontFamily",
      },
    });
  });

  it("gives the first line under a table the table gap, which renders unshaded (observed)", () => {
    const { requests } = run("| h |\n| - |\n| v |\n\n```\na\nb\n```", withGap);
    expect(lines(requests)).toEqual([
      { text: "a", above: 12, below: 0 },
      { text: "b", ...flush },
    ]);
  });

  it("clears shading and line spacing inherited by inserted text and by table cells", () => {
    const { requests } = run("text");
    expect(requests[1].updateParagraphStyle?.fields).toContain("shading");
    expect(requests[1].updateParagraphStyle?.fields).toContain("lineSpacing");
    const fill = phase2Requests(run("| a |\n| - |\n| 1 |").phase1, {
      tabId: TAB,
      tableCells: [[[5], [8]]],
      tableStarts: [2],
      footnoteIds: [],
    });
    const reset = fill.find((r) => r.updateParagraphStyle)?.updateParagraphStyle?.fields;
    expect(reset).toContain("shading");
    expect(reset).toContain("lineSpacing");
  });

  it("writes a fence inside a list item as monospace list items, not a shaded block", () => {
    const { requests } = run("- step\n\n  ```\n  npm i\n  ```");
    expect(lines(requests)).toEqual([]);
    expect(mono(requests).length).toBe(1);
    expect(requests.find((r) => r.createParagraphBullets)?.createParagraphBullets?.range).toEqual({
      startIndex: 1,
      endIndex: 12,
      tabId: TAB,
    });
  });

  it("drops only the newline that ends an indented block, not its blank lines", () => {
    const { requests, parsed } = run("    a\n\n    b\n");
    expect(inserted(requests)).toBe("a\n\nb");
    expect(lines(requests).map((l) => l.text)).toEqual(["a", "\n", "b"]);
    expect(parsed.lossy).toEqual([]);
  });

  it("appends a block below existing content with the same styling, base-relative", () => {
    const { requests } = run("```\na\nb\n```", {
      tabId: TAB,
      base: 10,
      emptyTab: false,
      atTop: false,
    });
    expect(requests[0].insertText).toEqual({ location: { index: 9, tabId: TAB }, text: "\na\nb" });
    // (`lines` reads text from index 1; here only the spacing and the ranges matter.)
    expect(lines(requests).map(({ above, below }) => ({ above, below }))).toEqual([flush, flush]);
    expect(paragraphStyles(requests).map((s) => s.range?.startIndex)).toEqual([10, 12]);
  });

  it("appended below a block: a paragraph opens with the gap, a block behind a separator", () => {
    const below: Placement = {
      tabId: TAB,
      base: 10,
      emptyTab: false,
      atTop: false,
      tableGapPt: 12,
      belowShaded: true,
    };
    const at = (requests: docs_v1.Schema$Request[], index: number) =>
      paragraphStyles(requests).find((s) => s.range?.startIndex === index)?.paragraphStyle;
    const para = run("next", below).requests;
    expect(at(para, 10)?.spaceAbove).toEqual({ magnitude: 12, unit: "PT" });
    const code = run("```\nx\n```", below).requests;
    expect(code[0].insertText?.text).toBe("\n\nx"); // the separator, then the line
    expect(at(code, 10)).toEqual({ spaceAbove: { magnitude: 0, unit: "PT" }, lineSpacing: 100 });
    expect(at(code, 11)?.shading).toEqual(shading);
  });

  it("shades a block inside a quote on top of the quote's indents", () => {
    const { requests } = run("> ```\n> a\n> ```");
    const [line] = paragraphStyles(requests);
    expect(line.paragraphStyle?.indentStart).toEqual({ magnitude: QUOTE_INDENT_PT, unit: "PT" });
    expect(line.paragraphStyle?.shading).toEqual(shading);
  });
});
