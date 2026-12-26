import { AxiError } from "axi-sdk-js";
import { measureText } from "./text-width.js";
import type { docs_v1 } from "googleapis";
import { Marked, marked, type Token, type Tokens } from "marked";
import { spanTableExtension, type SpanTableToken } from "./span-table.js";

/**
 * Markdown → Docs API requests, for one tab.
 *
 * The converter behind `docs create`, `docs write`, and `docs append`
 * (specs/behaviors/markdown-to-doc.md). It parses Markdown with `marked`,
 * flattens the result into paragraphs with per-run styles, and emits one
 * `insertText` of the whole body followed by style requests over index ranges
 * computed from that same text — so every rule here is testable without Docs.
 *
 * Two kinds of request move indices after they run: `createParagraphBullets`
 * removes the leading tabs that set nesting, and `insertInlineImage`,
 * `createFootnote`, and `insertTable` each add content. They are emitted last,
 * in descending index order, so each one only shifts text that no later
 * request addresses.
 *
 * Tables and footnotes need a second pass once Docs has assigned cell and
 * footnote ids; `phase2Requests` builds it from a re-read of the tab.
 */

type Request = docs_v1.Schema$Request;

export const MONO_FONT = "Roboto Mono";
/** The indents Google's own importer gives a blockquote — its exporter turns exactly these back into `>`. */
export const QUOTE_INDENT_PT = 30;
/**
 * A code block's paragraph shading: #F3F3F3, "light gray 3" in the Docs
 * editor's own picker (specs/behaviors/markdown-to-doc.md § Code blocks).
 */
export const CODE_BLOCK_SHADING = { red: 243 / 255, green: 243 / 255, blue: 243 / 255 };
/** Docs allows nesting levels 0–8. */
export const MAX_NESTING = 8;

export interface InlineStyle {
  bold?: boolean;
  italic?: boolean;
  strikethrough?: boolean;
  underline?: boolean;
  code?: boolean;
  link?: string;
}

export interface Run {
  text: string;
  style: InlineStyle;
}

/** Inline content: runs plus the zero-width things anchored at offsets into their joined text. */
export interface Inline {
  runs: Run[];
  images: Array<{ offset: number; uri: string }>;
  footnotes: Array<{ offset: number; content: Inline }>;
}

export type ListKind = "bullet" | "number" | "checkbox";

export interface ParagraphBlock {
  kind: "paragraph";
  inline: Inline;
  /** `HEADING_1`…`HEADING_6`; omitted for body text. */
  heading?: string;
  quote?: boolean;
  code?: boolean;
  /**
   * The code block this line belongs to (one per fence), when it is styled as
   * a block: shaded, no gap between lines. Unset inside a list item.
   */
  codeBlock?: number;
  /**
   * The empty paragraph between two adjacent code blocks: unshaded, 1pt, its
   * own space below the gap their shading would otherwise fill (§ Code blocks).
   */
  separator?: boolean;
  /** An empty paragraph with a bottom border, standing in for `---`. */
  rule?: boolean;
  /** Two or more rules in a row: an empty paragraph that becomes a page break (§ Page breaks). */
  pageBreak?: boolean;
  list?: { key: number; kind: ListKind; level: number };
}

/** One paragraph inside a table cell: a line, or a flat list item. */
export interface CellParagraph {
  inline: Inline;
  list?: ListKind;
}

/** A cell holds one or more paragraphs; plain lines separated by `<br>` share one. */
export interface TableCell {
  paragraphs: CellParagraph[];
  /** Rows and columns this cell spans when it heads a merge; 1 when omitted. */
  rowSpan?: number;
  colSpan?: number;
}

export interface TableBlock {
  kind: "table";
  /**
   * Grid-shaped: one entry per column in every row. A position covered by a
   * merged cell (specs/behaviors/markdown-to-doc.md § Merged cells) is `null`.
   */
  rows: Array<Array<TableCell | null>>;
  /** The first `headerRows` rows are the header: bold, and pinned. */
  headerRows: number;
  /**
   * Column widths from a `<!-- cols: … -->` hint: `"fit"` sizes a column to
   * its content; a number is that column's fraction of what the fits leave.
   */
  cols?: ColSpec[];
}

export type ColSpec = number | "fit";

/** `<!-- cols: 1 3 -->`, `<!-- cols: 25% 75% -->`, `<!-- cols: fit 1 -->` on the line before a table. */
const COLS_HINT = /^\s*<!--\s*cols:\s*([^>]*?)\s*-->\s*$/i;

/** Weights, percentages or `fit` → fractions of the non-fit share, and fits. Refuses anything else. */
export function parseColsHint(spec: string): ColSpec[] {
  const parts = spec.split(/[\s,]+/).filter(Boolean);
  const raw: ColSpec[] = parts.map((p) => (/^fit$/i.test(p) ? "fit" : Number(p.replace(/%$/, ""))));
  if (parts.length === 0 || raw.some((w) => w !== "fit" && (!Number.isFinite(w) || w <= 0))) {
    throw new AxiError(
      `Can't read the column widths in \`<!-- cols: ${spec} -->\``,
      "VALIDATION_ERROR",
      [
        "Give one entry per column: a weight (`1 3`), a percentage (`25% 75%`), or `fit` to size a column to its content",
        "Nothing was written",
      ],
    );
  }
  const sum = raw.reduce<number>((a, b) => (b === "fit" ? a : a + b), 0);
  return raw.map((w) => (w === "fit" ? "fit" : w / sum));
}

/** Docs' default page: 612pt wide with 72pt side margins. */
export const DEFAULT_CONTENT_WIDTH_PT = 468;

export type Block = ParagraphBlock | TableBlock;

export interface Lossy {
  construct: string;
  count: number;
  handling: string;
}

const BULLET_PRESET: Record<ListKind, string> = {
  bullet: "BULLET_DISC_CIRCLE_SQUARE",
  number: "NUMBERED_DECIMAL_NESTED",
  checkbox: "BULLET_CHECKBOX",
};

const HANDLING: Record<string, string> = {
  checked_task: "written unchecked",
  code_language: "dropped",
  image_alt: "dropped",
  inline_html: "written as text",
  html_block: "written as text",
  nested_list_kind: "uses the outer list's kind",
  list_depth: `flattened to level ${MAX_NESTING}`,
  table_cell_block: "written as text",
  table_cell_nested_list: "flattened to one level",
};

// ---------------------------------------------------------------------------
// Parsing: Markdown → blocks

class LossyLedger {
  private counts = new Map<string, number>();
  add(construct: string, n = 1): void {
    if (n <= 0) return;
    this.counts.set(construct, (this.counts.get(construct) ?? 0) + n);
  }
  list(): Lossy[] {
    return [...this.counts].map(([construct, count]) => ({
      construct,
      count,
      handling: HANDLING[construct] ?? "written as text",
    }));
  }
}

// Footnotes are not in marked's core grammar. Definitions are lifted out of
// the source and each `[^label]` reference becomes a private-use character,
// which survives lexing inside ordinary text and is turned back into a
// footnote anchor when runs are built.
const FOOTNOTE_BASE = 0xe000;
const FOOTNOTE_CHAR = /[-]/;

function liftFootnotes(markdown: string): { source: string; definitions: string[] } {
  const definitions: string[] = [];
  const labels = new Map<string, number>();
  const lines = markdown.split("\n");
  const kept: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const m = /^\[\^([^\]]+)\]:\s?(.*)$/.exec(lines[i]);
    if (!m) {
      kept.push(lines[i]);
      continue;
    }
    let body = m[2];
    // Indented continuation lines belong to the definition.
    while (i + 1 < lines.length && /^ {2,}\S/.test(lines[i + 1])) {
      body += ` ${lines[++i].trim()}`;
    }
    labels.set(m[1], definitions.length);
    definitions.push(body.trim());
  }
  const source = kept
    .join("\n")
    .replace(/\[\^([^\]]+)\]/g, (whole, label: string) =>
      labels.has(label) ? String.fromCharCode(FOOTNOTE_BASE + labels.get(label)!) : whole,
    );
  return { source, definitions };
}

function unescapeHtml(text: string): string {
  return text
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&");
}

function checkImageUri(uri: string): void {
  if (!/^https?:\/\//i.test(uri)) {
    throw new AxiError(
      `Image source is not an http(s) URL: ${uri.length > 60 ? `${uri.slice(0, 60)}…` : uri}`,
      "IMAGE_NOT_FETCHABLE",
      [
        "Docs fetches images itself, so each one needs a public http(s) URL",
        "Upload local images to Drive or a web host first, then reference the URL",
      ],
    );
  }
}

interface ParseCtx {
  lossy: LossyLedger;
  definitions: string[];
  /** The next code block's id. */
  codeBlocks?: number;
}

function inlineLength(inline: Inline): number {
  return inline.runs.reduce((n, r) => n + r.text.length, 0);
}

function pushText(inline: Inline, text: string, style: InlineStyle, ctx: ParseCtx): void {
  // A soft line break inside a paragraph is a space; hard breaks arrive as `br` tokens.
  // Then split out footnote anchors (private-use characters) so they never land in the text.
  let rest = text.replace(/\n/g, " ");
  for (;;) {
    const m = FOOTNOTE_CHAR.exec(rest);
    if (!m) break;
    if (m.index > 0) inline.runs.push({ text: rest.slice(0, m.index), style });
    const index = m[0].charCodeAt(0) - FOOTNOTE_BASE;
    const definition = ctx.definitions[index];
    if (definition !== undefined) {
      const content = parseInline(marked.Lexer.lexInline(definition, { gfm: true }), ctx);
      const last = content.runs[content.runs.length - 1];
      if (last) last.text = last.text.replace(/\s+$/, "");
      inline.footnotes.push({ offset: inlineLength(inline), content });
    }
    rest = rest.slice(m.index + 1);
  }
  if (rest) inline.runs.push({ text: rest, style });
}

function parseInline(
  tokens: Token[],
  ctx: ParseCtx,
  style: InlineStyle = {},
  out?: Inline,
): Inline {
  const inline: Inline = out ?? { runs: [], images: [], footnotes: [] };
  for (const token of tokens) {
    switch (token.type) {
      case "text": {
        const t = token as Tokens.Text;
        if (t.tokens?.length) parseInline(t.tokens, ctx, style, inline);
        else pushText(inline, t.escaped ? unescapeHtml(t.text) : t.text, style, ctx);
        break;
      }
      case "escape":
        pushText(inline, (token as Tokens.Escape).text, style, ctx);
        break;
      case "strong":
        parseInline((token as Tokens.Strong).tokens, ctx, { ...style, bold: true }, inline);
        break;
      case "em":
        parseInline((token as Tokens.Em).tokens, ctx, { ...style, italic: true }, inline);
        break;
      case "del":
        parseInline((token as Tokens.Del).tokens, ctx, { ...style, strikethrough: true }, inline);
        break;
      case "codespan":
        pushText(
          inline,
          unescapeHtml((token as Tokens.Codespan).text),
          { ...style, code: true },
          ctx,
        );
        break;
      case "link": {
        const l = token as Tokens.Link;
        parseInline(l.tokens, ctx, { ...style, link: l.href }, inline);
        break;
      }
      case "image": {
        const img = token as Tokens.Image;
        checkImageUri(img.href);
        inline.images.push({ offset: inlineLength(inline), uri: img.href });
        if (img.text) ctx.lossy.add("image_alt");
        break;
      }
      case "br":
        pushText(inline, "\u000b", style, ctx);
        break;
      case "checkbox":
        // The task marker; the list item carries `task`/`checked`.
        break;
      case "html": {
        const raw = (token as Tokens.Tag).text;
        // The one tag with a Doc equivalent — `docs read` emits it for underline.
        if (/^<u>$/i.test(raw)) style = { ...style, underline: true };
        else if (/^<\/u>$/i.test(raw)) style = { ...style, underline: false };
        else {
          ctx.lossy.add("inline_html");
          pushText(inline, raw, style, ctx);
        }
        break;
      }
      default:
        pushText(inline, (token as Tokens.Generic).raw ?? "", style, ctx);
    }
  }
  return inline;
}

/** `<br>`, `<br/>`, `<br />` — GFM's de facto line break inside a cell. */
const CELL_BREAK = /<br\s*\/?>/i;
/** A list marker opening a cell line: `- `, `* `, `1. `, `1) `, with an optional task box. */
const CELL_ITEM = /^(\s*)(?:([-*])|(\d+)[.)])\s+(?:\[([ xX])\]\s+)?(.*)$/;

/**
 * A cell's Markdown: lines split on `<br>`; a line that opens with a list
 * marker is its own paragraph with a bullet, consecutive plain lines share
 * one paragraph joined by hard breaks. Nesting can't be written inside a
 * cell (specs/behaviors/markdown-to-doc.md § Upstream), so an indented
 * marker is flattened and disclosed.
 */
function parseCell(raw: string, ctx: ParseCtx): TableCell {
  const lexLine = (text: string): Inline => {
    const inline = parseInline(marked.Lexer.lexInline(text.trim(), { gfm: true }), ctx);
    if (inline.images.length || inline.footnotes.length) ctx.lossy.add("table_cell_block");
    return { runs: inline.runs, images: [], footnotes: [] };
  };
  const paragraphs: CellParagraph[] = [];
  let pending: Inline | undefined;
  for (const line of raw.split(CELL_BREAK)) {
    const m = CELL_ITEM.exec(line);
    if (m) {
      if (pending) paragraphs.push({ inline: pending });
      pending = undefined;
      if (m[1].length >= 2) ctx.lossy.add("table_cell_nested_list");
      const box = m[4];
      const list: ListKind =
        box !== undefined ? "checkbox" : m[3] !== undefined ? "number" : "bullet";
      if (box !== undefined && box.toLowerCase() === "x") ctx.lossy.add("checked_task");
      paragraphs.push({ inline: lexLine(m[5]), list });
      continue;
    }
    const inline = lexLine(line);
    if (pending) {
      pending.runs.push({ text: "\u000b", style: {} }, ...inline.runs);
    } else {
      pending = inline;
    }
  }
  if (pending) paragraphs.push({ inline: pending });
  if (paragraphs.length === 0) paragraphs.push({ inline: textInline("") });
  return { paragraphs };
}

function plainParagraph(inline: Inline, extra: Partial<ParagraphBlock> = {}): ParagraphBlock {
  return { kind: "paragraph", inline, ...extra };
}

function textInline(text: string): Inline {
  return { runs: text ? [{ text, style: {} }] : [], images: [], footnotes: [] };
}

interface BlockCtx {
  quote: boolean;
  list?: { key: number; kind: ListKind; level: number };
}

function parseBlocks(
  tokens: Token[],
  ctx: ParseCtx,
  bctx: BlockCtx,
  out: Block[],
  listKey: { next: number },
): void {
  /** A `<!-- cols: … -->` waiting for its table; anything else in between is refused. */
  let pendingCols: { cols: ColSpec[]; raw: string } | undefined;
  /** The rule just written, while only blank lines follow it: a second rule makes it a page break. */
  let lastRule: ParagraphBlock | undefined;
  for (const token of tokens) {
    if (token.type !== "space" && token.type !== "hr") lastRule = undefined;
    if (
      pendingCols &&
      token.type !== "space" &&
      token.type !== "table" &&
      token.type !== "spanTable"
    ) {
      throw new AxiError(
        `\`${pendingCols.raw}\` must be followed by a table, not ${token.type === "paragraph" ? "a paragraph" : `a ${token.type}`}`,
        "VALIDATION_ERROR",
        ["Put the hint on the line directly above the table it sizes", "Nothing was written"],
      );
    }
    switch (token.type) {
      case "space":
      case "def":
      case "checkbox": // the task marker; the list item carries `task`/`checked`
        break;
      case "heading": {
        const h = token as Tokens.Heading;
        out.push(
          plainParagraph(parseInline(h.tokens, ctx), {
            heading: `HEADING_${Math.min(h.depth, 6)}`,
            quote: bctx.quote || undefined,
            list: bctx.list,
          }),
        );
        break;
      }
      case "paragraph":
      case "text": {
        const p = token as Tokens.Paragraph | Tokens.Text;
        const inline = p.tokens?.length
          ? parseInline(p.tokens, ctx)
          : textInline((p as Tokens.Text).escaped ? unescapeHtml(p.text) : p.text);
        out.push(plainParagraph(inline, { quote: bctx.quote || undefined, list: bctx.list }));
        break;
      }
      case "code": {
        const c = token as Tokens.Code;
        if (c.lang) ctx.lossy.add("code_language");
        let text = c.escaped ? unescapeHtml(c.text) : c.text;
        // An indented block keeps the newline that ends it; a fence's text doesn't.
        if (c.codeBlockStyle === "indented") text = text.replace(/\n+$/, "");
        // Inside a list item the lines stay list items, unstyled as a block (§ Code blocks).
        const codeBlock = bctx.list ? undefined : (ctx.codeBlocks = (ctx.codeBlocks ?? 0) + 1);
        for (const line of text.split("\n")) {
          out.push(
            plainParagraph(textInline(line), {
              code: true,
              codeBlock,
              quote: bctx.quote || undefined,
              list: bctx.list,
            }),
          );
        }
        break;
      }
      case "blockquote":
        parseBlocks(
          (token as Tokens.Blockquote).tokens,
          ctx,
          { ...bctx, quote: true },
          out,
          listKey,
        );
        break;
      case "list": {
        const list = token as Tokens.List;
        const ownKind: ListKind = list.items.some((i) => i.task)
          ? "checkbox"
          : list.ordered
            ? "number"
            : "bullet";
        let kind = ownKind;
        let key: number;
        let level: number;
        if (bctx.list) {
          key = bctx.list.key;
          kind = bctx.list.kind;
          if (ownKind !== kind) ctx.lossy.add("nested_list_kind");
          level = bctx.list.level + 1;
          if (level > MAX_NESTING) {
            ctx.lossy.add("list_depth");
            level = MAX_NESTING;
          }
        } else {
          key = listKey.next++;
          level = 0;
        }
        for (const item of list.items) {
          if (item.task && item.checked) ctx.lossy.add("checked_task");
          parseBlocks(item.tokens, ctx, { ...bctx, list: { key, kind, level } }, out, listKey);
        }
        break;
      }
      case "hr": {
        if (lastRule) {
          // Two (or more) rules with only blank lines between: one page break.
          if (bctx.list || bctx.quote) {
            throw new AxiError(
              `A page break (two rules in a row) can't go inside ${bctx.list ? "a list item" : "a quote"}`,
              "VALIDATION_ERROR",
              [
                "Put the two rules between blocks, outside the list or quote",
                "Nothing was written",
              ],
            );
          }
          lastRule.rule = undefined;
          lastRule.pageBreak = true;
          break;
        }
        lastRule = plainParagraph(textInline(""), { rule: true, list: bctx.list });
        out.push(lastRule);
        break;
      }
      case "spanTable":
      case "table": {
        const t =
          token.type === "spanTable" ? (token as unknown as SpanTableToken) : gfmGrid(token);
        if (t.problems.length) {
          throw new AxiError(`This table can't be written: ${t.problems[0]}`, "VALIDATION_ERROR", [
            ...t.problems.slice(1),
            "`| wide |||` spans columns; `| ^|` continues the cell above (same column, same width)",
            "Nothing was written",
          ]);
        }
        const rows = t.rows.map((r) =>
          r.map((c) => {
            if (!c) return null;
            const cell = parseCell(c.text, ctx);
            if (c.rowSpan > 1) cell.rowSpan = c.rowSpan;
            if (c.colSpan > 1) cell.colSpan = c.colSpan;
            return cell;
          }),
        );
        const block: TableBlock = { kind: "table", rows, headerRows: t.headerRows };
        if (pendingCols) {
          const columns = t.columns;
          if (pendingCols.cols.length !== columns) {
            throw new AxiError(
              `\`${pendingCols.raw}\` names ${pendingCols.cols.length} widths for a ${columns}-column table`,
              "VALIDATION_ERROR",
              ["Give exactly one width per column", "Nothing was written"],
            );
          }
          block.cols = pendingCols.cols;
          pendingCols = undefined;
        }
        out.push(block);
        break;
      }
      case "html": {
        const hint = COLS_HINT.exec((token as Tokens.HTML).text);
        if (hint) {
          // A width hint for the table that follows (specs/behaviors/markdown-to-doc.md).
          pendingCols = { cols: parseColsHint(hint[1]), raw: (token as Tokens.HTML).text.trim() };
          break;
        }
        ctx.lossy.add("html_block");
        for (const line of (token as Tokens.HTML).text.replace(/\n$/, "").split("\n")) {
          out.push(
            plainParagraph(textInline(line), { quote: bctx.quote || undefined, list: bctx.list }),
          );
        }
        break;
      }
      default: {
        const g = token as Tokens.Generic;
        if (g.tokens?.length) parseBlocks(g.tokens, ctx, bctx, out, listKey);
        else if (g.raw)
          out.push(plainParagraph(textInline(g.raw.replace(/\n$/, "")), { list: bctx.list }));
      }
    }
  }
  if (pendingCols) {
    throw new AxiError(`\`${pendingCols.raw}\` has no table after it`, "VALIDATION_ERROR", [
      "Put the hint on the line directly above the table it sizes",
      "Nothing was written",
    ]);
  }
}

/**
 * marked's own GFM table token in the span tokenizer's shape. The span
 * tokenizer reads every table marked would, so this is a fallback only.
 */
function gfmGrid(token: Token): SpanTableToken {
  const t = token as Tokens.Table;
  const cell = (c: Tokens.TableCell) => ({ text: c.text, rowSpan: 1, colSpan: 1 });
  return {
    type: "spanTable",
    raw: t.raw,
    headerRows: 1,
    columns: t.header.length,
    rows: [t.header.map(cell), ...t.rows.map((r) => r.map(cell))],
    problems: [],
  };
}

/** marked with the merged-cell table tokenizer — private, so `gmail draft`'s `marked` is unchanged. */
const lexer = new Marked({ gfm: true });
lexer.use({ extensions: [spanTableExtension()] });

export interface Parsed {
  blocks: Block[];
  lossy: Lossy[];
}

/** Markdown → blocks. Throws `IMAGE_NOT_FETCHABLE` before anything is written. */
export function parseMarkdown(markdown: string): Parsed {
  const { source, definitions } = liftFootnotes(markdown.replace(/\r\n?/g, "\n"));
  const ctx: ParseCtx = { lossy: new LossyLedger(), definitions };
  const tokens = lexer.lexer(source);
  const blocks: Block[] = [];
  parseBlocks(tokens, ctx, { quote: false }, blocks, { next: 0 });
  return { blocks, lossy: ctx.lossy.list() };
}

// ---------------------------------------------------------------------------
// Emission: blocks → requests

export interface Placement {
  tabId: string;
  /**
   * Index the first inserted character lands on. For an empty tab this is 1;
   * for an append it is the body's end index, because the text is inserted
   * before the final newline with its own leading newline.
   */
  base: number;
  /** True when the body is empty and the text is inserted at index 1. */
  emptyTab: boolean;
  /** Remove the space above the first paragraph (it opens the tab). */
  atTop: boolean;
  /**
   * Space, in points, to put above the paragraph that follows a table — the
   * tab's NORMAL_TEXT space-below, so the gap matches the rest of the body.
   * A Docs table has no bottom margin of its own.
   */
  tableGapPt?: number;
  /**
   * The content above the insertion point ends in a shaded paragraph (an
   * append below a code block): the first paragraph written is spaced as one
   * below a block.
   */
  belowShaded?: boolean;
}

/** Docs' default NORMAL_TEXT space-below, used when the tab's named style isn't known. */
export const DEFAULT_TABLE_GAP_PT = 10;

export interface Phase1 {
  requests: Request[];
  /** Characters inserted (the body text, not counting the leading newline of an append). */
  chars: number;
  blocks: number;
  /** Request indices of each `createFootnote`, in document order, for mapping replies. */
  footnoteRequestIndices: number[];
  /** Tables in document order, for phase 2. */
  tables: TableBlock[];
  footnotes: Inline[];
}

interface PlacedParagraph {
  block: ParagraphBlock;
  start: number;
  /** Text length excluding the newline (tabs for nesting included). */
  length: number;
  prefix: number;
  /** A table is inserted directly above this paragraph. */
  followsTable: boolean;
}

function textStyleRequest(range: docs_v1.Schema$Range, style: InlineStyle): Request | undefined {
  const textStyle: docs_v1.Schema$TextStyle = {};
  const fields: string[] = [];
  if (style.bold) {
    textStyle.bold = true;
    fields.push("bold");
  }
  if (style.italic) {
    textStyle.italic = true;
    fields.push("italic");
  }
  if (style.strikethrough) {
    textStyle.strikethrough = true;
    fields.push("strikethrough");
  }
  if (style.underline) {
    textStyle.underline = true;
    fields.push("underline");
  }
  if (style.code) {
    textStyle.weightedFontFamily = { fontFamily: MONO_FONT };
    fields.push("weightedFontFamily");
  }
  if (style.link) {
    textStyle.link = { url: style.link };
    fields.push("link");
  }
  if (fields.length === 0) return undefined;
  return { updateTextStyle: { range, textStyle, fields: fields.join(",") } };
}

/** Style requests for runs laid out from `start`, in the segment `segment` (undefined = body). */
function runStyleRequests(
  inline: Inline,
  start: number,
  tabId: string,
  segmentId: string | undefined,
  force: InlineStyle = {},
): Request[] {
  const out: Request[] = [];
  let at = start;
  for (const run of inline.runs) {
    const req = textStyleRequest(
      { startIndex: at, endIndex: at + run.text.length, tabId, segmentId },
      { ...run.style, ...force },
    );
    if (req && run.text.length > 0) out.push(req);
    at += run.text.length;
  }
  return out;
}

const RESET_TEXT_FIELDS =
  "bold,italic,strikethrough,underline,link,weightedFontFamily,foregroundColor,backgroundColor,fontSize,baselineOffset,smallCaps";
const RESET_PARAGRAPH_FIELDS =
  "namedStyleType,indentStart,indentFirstLine,indentEnd,borderBottom,borderTop,borderLeft,borderRight,spaceAbove,spaceBelow,alignment,shading,lineSpacing";

/**
 * Phase 1: the body text and every style that can be addressed from the text
 * alone. Pure — the result is a function of the blocks and the placement.
 */
export function phase1Requests(input: Block[], placement: Placement): Phase1 {
  let blocks = input;
  const { tabId, base } = placement;
  const paragraphs: PlacedParagraph[] = [];
  const tables: Array<{ block: TableBlock; at: number | "end" }> = [];
  const pieces: string[] = [];
  let cursor = base;

  // A table is inserted before the paragraph that follows it; give a final one a paragraph to precede.
  if (blocks.length && blocks[blocks.length - 1].kind === "table") {
    blocks = [...blocks, { kind: "paragraph", inline: { runs: [], images: [], footnotes: [] } }];
  }
  // Two code blocks in a row get a separator: shading fills a shaded line's
  // space above when the line above is shaded too (observed), so the gap
  // between them has to belong to an unshaded paragraph (§ Code blocks).
  const BELOW = -1; // the code block above an append
  let above: number | undefined = placement.belowShaded ? BELOW : undefined;
  blocks = blocks.flatMap((b) => {
    const id = b.kind === "paragraph" ? b.codeBlock : undefined;
    const out: Block[] = [];
    if (id !== undefined && above !== undefined && above !== id) {
      out.push({ kind: "paragraph", inline: textInline(""), separator: true });
    }
    above = id;
    return [...out, b];
  });
  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i];
    if (block.kind === "table") {
      const next = blocks.slice(i + 1).find((b) => b.kind === "paragraph");
      tables.push({ block, at: next ? -1 : "end" }); // -1: resolved once the next paragraph is placed
      continue;
    }
    const prefix = block.list ? block.list.level : 0;
    const text = "\t".repeat(prefix) + block.inline.runs.map((r) => r.text).join("");
    const followsTable = tables.some((t) => t.at === -1);
    for (const t of tables) if (t.at === -1) t.at = cursor;
    paragraphs.push({ block, start: cursor, length: text.length, prefix, followsTable });
    pieces.push(text);
    cursor += text.length + 1;
  }
  for (const t of tables) if (t.at === -1) t.at = "end";

  const body = pieces.join("\n");
  const requests: Request[] = [];
  if (paragraphs.length === 0 && tables.length === 0) {
    return { requests, chars: 0, blocks: 0, footnoteRequestIndices: [], tables: [], footnotes: [] };
  }

  // 1. The text, in one piece. An empty body on an empty tab (a table-only
  // write) inserts nothing — the API refuses empty text, and the tab's own
  // empty paragraph is the one the table splits.
  if (paragraphs.length > 0) {
    if (body.length > 0 || !placement.emptyTab) {
      requests.push({
        insertText: {
          location: { index: placement.emptyTab ? base : base - 1, tabId },
          text: placement.emptyTab ? body : `\n${body}`,
        },
      });
    }
    // 2. Inserted text inherits the style of what it was inserted next to; start clean.
    const whole = { startIndex: base, endIndex: cursor, tabId };
    requests.push({
      updateParagraphStyle: {
        range: whole,
        paragraphStyle: { namedStyleType: "NORMAL_TEXT" },
        fields: RESET_PARAGRAPH_FIELDS,
      },
    });
    requests.push({ updateTextStyle: { range: whole, textStyle: {}, fields: RESET_TEXT_FIELDS } });
    requests.push({ deleteParagraphBullets: { range: whole } });
  }

  // 3. Paragraph styles.
  for (const [i, p] of paragraphs.entries()) {
    const range = { startIndex: p.start, endIndex: p.start + Math.max(p.length, 1), tabId };
    const style: docs_v1.Schema$ParagraphStyle = {};
    const fields: string[] = [];
    if (p.block.heading) {
      style.namedStyleType = p.block.heading;
      fields.push("namedStyleType");
    }
    if (p.block.quote) {
      const pt = { magnitude: QUOTE_INDENT_PT, unit: "PT" };
      style.indentStart = pt;
      style.indentFirstLine = pt;
      style.indentEnd = pt;
      fields.push("indentStart", "indentFirstLine", "indentEnd");
    }
    if (p.block.rule) {
      style.borderBottom = {
        width: { magnitude: 1, unit: "PT" },
        dashStyle: "SOLID",
        padding: { magnitude: 0, unit: "PT" },
        color: { color: { rgbColor: { red: 0.6, green: 0.6, blue: 0.6 } } },
      };
      fields.push("borderBottom");
    }
    // The paragraph under a table gets the body's normal gap (a table has no
    // bottom margin); a heading already carries its own. The top-of-tab rule
    // doesn't apply to it — the table opens the tab, not this paragraph.
    const gap = { magnitude: placement.tableGapPt ?? DEFAULT_TABLE_GAP_PT, unit: "PT" };
    const block = p.block.codeBlock;
    const prevBlock =
      i === 0 ? (placement.belowShaded ? BELOW : undefined) : paragraphs[i - 1].block.codeBlock;
    if (p.followsTable) {
      if (!p.block.heading) {
        style.spaceAbove = gap;
        fields.push("spaceAbove");
      }
    } else if (
      // Below a code block, the gap is this paragraph's space above, which the
      // block's shading doesn't fill; a heading's own space above already is one.
      // A second block directly under a first opens with the gap the same way.
      prevBlock !== undefined &&
      prevBlock !== block &&
      !p.block.heading &&
      !p.block.separator
    ) {
      style.spaceAbove = gap;
      fields.push("spaceAbove");
    } else if (
      // A code line never carries space above inside its band; the gap above a
      // block is the paragraph above's own space below — a separator's too.
      block !== undefined ||
      p.block.separator ||
      (i === 0 && placement.atTop) ||
      // The first paragraph of a page, and a heading directly under a heading,
      // start flush: the editor shows space-above at a page's top, and a
      // second heading's own space-above splits two lines that belong together.
      paragraphs[i - 1]?.block.pageBreak ||
      (p.block.heading && paragraphs[i - 1]?.block.heading)
    ) {
      style.spaceAbove = { magnitude: 0, unit: "PT" };
      fields.push("spaceAbove");
    }
    // A code block: shaded, single-spaced, and no space below any line, so the
    // band ends flush with its last line (specs/behaviors/markdown-to-doc.md
    // § Code blocks). Above a table the last line keeps its named style's
    // space below: a table has no top margin, and that space renders unshaded.
    // A separator takes almost no room of its own: a 1pt line, and its named
    // style's space below — the gap, unshaded, and following the tab's style.
    if (p.block.separator) {
      style.lineSpacing = 100;
      fields.push("lineSpacing");
      requests.push({
        updateTextStyle: {
          range: { startIndex: p.start, endIndex: p.start + 1, tabId },
          textStyle: { fontSize: { magnitude: 1, unit: "PT" } },
          fields: "fontSize",
        },
      });
    }
    if (block !== undefined) {
      style.shading = { backgroundColor: { color: { rgbColor: CODE_BLOCK_SHADING } } };
      style.lineSpacing = 100;
      fields.push("shading", "lineSpacing");
      if (!paragraphs[i + 1]?.followsTable) {
        style.spaceBelow = { magnitude: 0, unit: "PT" };
        fields.push("spaceBelow");
      }
    }
    if (fields.length) {
      requests.push({
        updateParagraphStyle: { range, paragraphStyle: style, fields: fields.join(",") },
      });
    }
    // 4. Code lines: the whole paragraph, newline included, in the monospace font.
    if (p.block.code) {
      requests.push({
        updateTextStyle: {
          range: { startIndex: p.start, endIndex: p.start + p.length + 1, tabId },
          textStyle: { weightedFontFamily: { fontFamily: MONO_FONT } },
          fields: "weightedFontFamily",
        },
      });
    }
    // 5. Inline styles.
    requests.push(...runStyleRequests(p.block.inline, p.start + p.prefix, tabId, undefined));
  }

  // 6. Everything that shifts indices, in descending order.
  interface Shift {
    at: number;
    order: number;
    request: Request;
    /** Requests to run right after `request`, addressing only indices it just created. */
    after?: Request[];
    footnote?: Inline;
  }
  const shifts: Shift[] = [];
  let order = 0;
  const footnotes: Inline[] = [];
  for (const p of paragraphs) {
    for (const img of p.block.inline.images) {
      shifts.push({
        at: p.start + p.prefix + img.offset,
        order: order++,
        request: {
          insertInlineImage: {
            location: { index: p.start + p.prefix + img.offset, tabId },
            uri: img.uri,
          },
        },
      });
    }
    for (const fn of p.block.inline.footnotes) {
      shifts.push({
        at: p.start + p.prefix + fn.offset,
        order: order++,
        request: { createFootnote: { location: { index: p.start + p.prefix + fn.offset, tabId } } },
        footnote: fn.content,
      });
      footnotes.push(fn.content);
    }
  }
  const tableAt = tables.map((t) => (t.at === "end" ? cursor - 1 : t.at));
  tables.forEach((t, i) => {
    const rows = t.block.rows.length;
    const columns = Math.max(1, ...t.block.rows.map((r) => r.length));
    const at = tableAt[i];
    // Adjacent tables share an insertion index. The first in document order
    // is inserted last and may merge its stray into the paragraph above; the
    // others sit between tables, where the stray can only be shrunk — and a
    // merge there would put the next insert on a table's own start index.
    const firstOfGroup = !tableAt.some((other, j) => j < i && other === at);
    const merges = at > 1 && firstOfGroup;
    // The merge leaves the paragraph above ending in the stray's newline, in
    // the following paragraph's font; a code line's newline goes back to mono.
    const above = paragraphs.find((p) => p.start + p.length + 1 === at);
    shifts.push({
      at,
      order: order++,
      request: { insertTable: { rows, columns, location: { index: at, tabId } } },
      // The insert makes a new empty paragraph at `at` that inherits the style
      // (and any bullet) of the paragraph it split off. Reset it, then remove
      // it by deleting the newline that ends the paragraph before it — the
      // stray's own range can't be deleted, but the merge can, and the merged
      // paragraph keeps the preceding one's style. At the very top of a body
      // there is nothing before it to merge into, so it is shrunk instead.
      after: [
        {
          updateParagraphStyle: {
            range: { startIndex: at, endIndex: at + 1, tabId },
            paragraphStyle: { namedStyleType: "NORMAL_TEXT" },
            fields: RESET_PARAGRAPH_FIELDS,
          },
        },
        { deleteParagraphBullets: { range: { startIndex: at, endIndex: at + 1, tabId } } },
        ...(merges ? [strayDelete(at, tabId)] : strayShrink(at, tabId)),
        ...(merges && above?.block.code
          ? [
              {
                updateTextStyle: {
                  range: { startIndex: at - 1, endIndex: at, tabId },
                  textStyle: { weightedFontFamily: { fontFamily: MONO_FONT } },
                  fields: "weightedFontFamily",
                },
              },
            ]
          : []),
      ],
    });
  });
  // Bullets: one request per run of consecutive paragraphs sharing a list.
  let run: { key: number; kind: ListKind; start: number; end: number } | undefined;
  const flush = () => {
    if (!run) return;
    shifts.push({
      at: run.start,
      order: order++,
      request: {
        createParagraphBullets: {
          range: { startIndex: run.start, endIndex: run.end, tabId },
          bulletPreset: BULLET_PRESET[run.kind],
        },
      },
    });
    run = undefined;
  };
  for (const p of paragraphs) {
    if (p.block.list && run && run.key === p.block.list.key) {
      run.end = p.start + p.length + 1;
    } else {
      flush();
      if (p.block.list) {
        run = {
          key: p.block.list.key,
          kind: p.block.list.kind,
          start: p.start,
          end: p.start + p.length + 1,
        };
      }
    }
  }
  flush();
  // A page break: inserted at the start of its own empty paragraph, then the
  // newline the insert adds is deleted, leaving one [pageBreak, "\n"]
  // paragraph and no empty one (observed). Pushed after the tables so that,
  // at the index a table before it shares, the break (later in the document)
  // runs first.
  for (const p of paragraphs) {
    if (!p.block.pageBreak) continue;
    shifts.push({
      at: p.start,
      order: order++,
      request: { insertPageBreak: { location: { index: p.start, tabId } } },
      after: [
        {
          deleteContentRange: { range: { startIndex: p.start + 1, endIndex: p.start + 2, tabId } },
        },
      ],
    });
  }
  // Descending by position; among equal positions, later in the document first,
  // so two tables aimed at the same spot keep their order.
  shifts.sort((a, b) => b.at - a.at || b.order - a.order);

  const footnoteRequestIndices: number[] = [];
  const footnoteOrder = new Map<Inline, number>();
  footnotes.forEach((f, i) => footnoteOrder.set(f, i));
  const indexed: Array<{ i: number; fn: Inline }> = [];
  for (const s of shifts) {
    if (s.footnote) indexed.push({ i: requests.length, fn: s.footnote });
    requests.push(s.request, ...(s.after ?? []));
  }
  indexed.sort((a, b) => footnoteOrder.get(a.fn)! - footnoteOrder.get(b.fn)!);
  for (const x of indexed) footnoteRequestIndices.push(x.i);

  return {
    requests,
    chars: body.length,
    blocks: paragraphs.filter((p) => !p.block.separator).length + tables.length,
    footnoteRequestIndices,
    tables: tables.map((t) => t.block),
    footnotes,
  };
}

function strayDelete(at: number, tabId: string): Request {
  return { deleteContentRange: { range: { startIndex: at - 1, endIndex: at, tabId } } };
}

/** Zero spacing and a 1pt newline: the unavoidable paragraph above a tab-opening table takes no room. */
function strayShrink(at: number, tabId: string): Request[] {
  const range = { startIndex: at, endIndex: at + 1, tabId };
  return [
    {
      updateParagraphStyle: {
        range,
        paragraphStyle: {
          spaceAbove: { magnitude: 0, unit: "PT" },
          spaceBelow: { magnitude: 0, unit: "PT" },
          lineSpacing: 100,
        },
        fields: "spaceAbove,spaceBelow,lineSpacing",
      },
    },
    {
      updateTextStyle: {
        range,
        textStyle: { fontSize: { magnitude: 1, unit: "PT" } },
        fields: "fontSize",
      },
    },
  ];
}

/** Phase 2 input: where Docs put the tables (cell paragraph starts, row-major) and the footnote ids. */
export interface Phase2Input {
  tabId: string;
  /** For each table in document order: for each row, the start index of each cell's first paragraph. */
  tableCells: number[][][];
  /** Table start indices, matching `tableCells`. */
  tableStarts: number[];
  footnoteIds: string[];
  /** The tab's page width minus its side margins — what a `cols` hint divides. */
  contentWidthPt?: number;
  /** The tab's NORMAL_TEXT font size — what a `fit` column is measured at. */
  bodyFontPt?: number;
}

/** Docs' default body size, and its cell padding and bulleted-paragraph indent inside a cell (observed). */
export const DEFAULT_BODY_FONT_PT = 11;
const CELL_PADDING_PT = 5;
const CELL_LIST_INDENT_PT = 36;
const MIN_COLUMN_PT = 24;

/**
 * The width `fit` gives one column of a table (specs/behaviors/markdown-to-doc.md
 * § Fitted columns), before any scaling: its widest line, measured, plus the
 * margin and padding. Shared by the writer and by `docs read`, which uses it to
 * recognise a column that is still fitted.
 */
export function fitWidth(block: TableBlock, column: number, bodyFontPt: number): number {
  let widest = 0;
  block.rows.forEach((row, r) => {
    const cell = row[column];
    // A cell spanning several columns wraps within them and widens none.
    if (!cell || (cell.colSpan ?? 1) > 1) return;
    for (const p of cell.paragraphs) {
      // One measured line per hard-break segment of the paragraph.
      const segments: Array<Array<{ text: string; bold: boolean }>> = [[]];
      for (const run of p.inline.runs) {
        const pieces = run.text.split("\u000b");
        pieces.forEach((piece, i) => {
          if (i > 0) segments.push([]);
          segments[segments.length - 1].push({
            text: piece,
            bold: r < block.headerRows || !!run.style.bold,
          });
        });
      }
      for (const seg of segments) {
        const line =
          seg.reduce((n, s) => n + measureText(s.text, { bold: s.bold, sizePt: bodyFontPt }), 0) +
          (p.list ? CELL_LIST_INDENT_PT : 0);
        widest = Math.max(widest, line);
      }
    }
  });
  return Math.max(MIN_COLUMN_PT, Math.ceil(widest * 1.06 + 2 + 2 * CELL_PADDING_PT));
}

/**
 * Column widths in points for a hinted table (specs/behaviors/markdown-to-doc.md
 * § Fitted columns). Pure: the fits are measured from the cells' text, the
 * rest is shared by proportion.
 */
export function columnWidths(
  block: TableBlock,
  contentWidthPt: number,
  bodyFontPt: number,
): number[] {
  const cols = block.cols ?? [];
  const widths = cols.map((spec, c) => (spec === "fit" ? fitWidth(block, c, bodyFontPt) : 0));
  const flexCount = cols.filter((s) => s !== "fit").length;
  let fitTotal = widths.reduce((a, b) => a + b, 0);
  // Fits must leave every proportional column at least the minimum.
  const room = contentWidthPt - flexCount * MIN_COLUMN_PT;
  if (flexCount && fitTotal > room) {
    const scale = room / fitTotal;
    cols.forEach((spec, c) => {
      if (spec === "fit") widths[c] = Math.floor(widths[c] * scale);
    });
    fitTotal = widths.reduce((a, b) => a + b, 0);
  }
  const remaining = Math.max(0, contentWidthPt - fitTotal);
  cols.forEach((spec, c) => {
    if (spec !== "fit") widths[c] = Math.round(remaining * spec);
  });
  return widths;
}

/**
 * Fill one empty cell paragraph at `at` with a cell's content: the lines as one
 * insert, a style reset (a new cell inherits the split paragraph's heading or
 * bold), the Markdown's own styles per paragraph, then one bullets request per
 * run of same-kind items (level 0 only, so nothing shifts). `docs edit-cell`
 * uses the same fill after clearing a cell.
 */
export function cellFillRequests(
  cell: TableCell,
  at: number,
  tabId: string,
  force: InlineStyle = {},
): Request[] {
  const requests: Request[] = [];
  const { paragraphs } = cell;
  const texts = paragraphs.map((p) => p.inline.runs.map((x) => x.text).join(""));
  // Cell paragraphs are lines of one insert; the cell's own newline ends the last.
  const text = texts.join("\n");
  const range = { startIndex: at, endIndex: at + Math.max(text.length, 1), tabId };
  if (text) requests.push({ insertText: { location: { index: at, tabId }, text } });
  requests.push({
    updateParagraphStyle: {
      range,
      paragraphStyle: { namedStyleType: "NORMAL_TEXT" },
      fields:
        "namedStyleType,indentStart,indentFirstLine,indentEnd,borderBottom,shading,lineSpacing",
    },
  });
  if (!text) return requests;
  requests.push({ updateTextStyle: { range, textStyle: {}, fields: RESET_TEXT_FIELDS } });
  const lists: Array<{ kind: ListKind; start: number; end: number }> = [];
  let offset = at;
  for (const [i, p] of paragraphs.entries()) {
    requests.push(...runStyleRequests(p.inline, offset, tabId, undefined, force));
    const end = offset + texts[i].length + 1;
    const last = lists[lists.length - 1];
    if (p.list && last && last.kind === p.list && last.end === offset) last.end = end;
    else if (p.list) lists.push({ kind: p.list, start: offset, end });
    offset = end;
  }
  for (const l of lists) {
    requests.push({
      createParagraphBullets: {
        range: { startIndex: l.start, endIndex: l.end, tabId },
        bulletPreset: BULLET_PRESET[l.kind],
      },
    });
  }
  return requests;
}

/** One cell's Markdown (styles, links, `<br>` lines, items) on its own — for `docs edit-cell`. */
export function parseCellMarkdown(markdown: string): { cell: TableCell; lossy: Lossy[] } {
  const ctx: ParseCtx = { lossy: new LossyLedger(), definitions: [] };
  const cell = parseCell(markdown.replace(/\r\n?/g, "\n").replace(/\n/g, "<br>"), ctx);
  return { cell, lossy: ctx.lossy.list() };
}

/** Phase 2: fill tables and footnotes. Descending index order inside each segment. */
export function phase2Requests(phase1: Phase1, input: Phase2Input): Request[] {
  const { tabId } = input;
  const requests: Request[] = [];
  // Tables, last first; cells, last first — so earlier cells keep their indices.
  for (let t = phase1.tables.length - 1; t >= 0; t--) {
    const block = phase1.tables[t];
    const cells = input.tableCells[t];
    if (!cells) continue;
    const start = input.tableStarts[t];
    // Merges first: merging empty cells moves no index (observed), so the
    // fills below still land where the re-read put them.
    if (start !== undefined) {
      block.rows.forEach((row, r) =>
        row.forEach((cell, c) => {
          if (!cell || ((cell.rowSpan ?? 1) === 1 && (cell.colSpan ?? 1) === 1)) return;
          requests.push({
            mergeTableCells: {
              tableRange: {
                tableCellLocation: {
                  tableStartLocation: { index: start, tabId },
                  rowIndex: r,
                  columnIndex: c,
                },
                rowSpan: cell.rowSpan ?? 1,
                columnSpan: cell.colSpan ?? 1,
              },
            },
          });
        }),
      );
    }
    for (let r = block.rows.length - 1; r >= 0; r--) {
      for (let c = block.rows[r].length - 1; c >= 0; c--) {
        const cell = block.rows[r][c];
        const at = cells[r]?.[c];
        // A covered position is filled by its head, not on its own.
        if (!cell || at === undefined) continue;
        requests.push(
          ...cellFillRequests(cell, at, tabId, r < block.headerRows ? { bold: true } : {}),
        );
      }
    }
    if (block.headerRows > 0 && block.rows.length > block.headerRows && start !== undefined) {
      requests.push({
        pinTableHeaderRows: {
          tableStartLocation: { index: start, tabId },
          pinnedHeaderRowsCount: block.headerRows,
        },
      });
    }
    // Column widths: fixed points per column from the hint. Index-free.
    if (block.cols && start !== undefined) {
      const widths = columnWidths(
        block,
        input.contentWidthPt ?? DEFAULT_CONTENT_WIDTH_PT,
        input.bodyFontPt ?? DEFAULT_BODY_FONT_PT,
      );
      widths.forEach((magnitude, i) => {
        requests.push({
          updateTableColumnProperties: {
            tableStartLocation: { index: start, tabId },
            columnIndices: [i],
            tableColumnProperties: {
              widthType: "FIXED_WIDTH",
              width: { magnitude, unit: "PT" },
            },
            fields: "widthType,width",
          },
        });
      });
    }
  }
  for (const [i, content] of phase1.footnotes.entries()) {
    const segmentId = input.footnoteIds[i];
    if (!segmentId) continue;
    const text = content.runs.map((x) => x.text).join("");
    if (!text) continue;
    requests.push({ insertText: { location: { index: 0, segmentId, tabId }, text } });
    requests.push(...runStyleRequests(content, 0, tabId, segmentId));
  }
  return requests;
}

/** Cell paragraph starts and table starts for every table in `content` that begins at or after `from`. */
export function locateTables(
  content: docs_v1.Schema$StructuralElement[],
  from: number,
): { tableCells: number[][][]; tableStarts: number[] } {
  const tableCells: number[][][] = [];
  const tableStarts: number[] = [];
  for (const el of content) {
    if (!el.table || (el.startIndex ?? 0) < from) continue;
    tableStarts.push(el.startIndex ?? 0);
    tableCells.push(
      (el.table.tableRows ?? []).map((row) =>
        (row.tableCells ?? []).map((cell) => cell.content?.[0]?.startIndex ?? 0),
      ),
    );
  }
  return { tableCells, tableStarts };
}
