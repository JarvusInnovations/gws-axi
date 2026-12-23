# Behavior: Markdown to Doc

## Rule

Every `docs` command that takes Markdown — `docs create`, `docs write`, `docs append` — turns it
into a Google Doc through **one converter**, owned by gws-axi, that issues Docs API editing
requests against a single tab. The same Markdown produces the same Doc content from each of
them.

Google's own Markdown importer is reached only by name, through `drive upload --convert`, and
that output is not expected to match. The verb names the converter.

## Applies to

- [docs create](../commands/docs-write.md#docs-create), [docs write](../commands/docs-write.md),
  [docs append](../commands/docs-write.md#docs-append) — the writers.
- [docs read](../commands/docs-read.md) — the reader, which is the converter's inverse. Its
  content rules are the ones below, read backwards.
- [drive upload --convert](../commands/drive-upload.md) — explicitly *not* governed; it carries a
  pointer here.

## Why gws-axi owns the converter

Drive's importer can only replace a whole file. A tab, an appended section, or a new Doc with
tabs cannot be written through it, so a converter that emits Docs API requests is required
anyway. Once it exists, making it the single path keeps every `docs` writer consistent with
every other and with the reader, and leaves its fidelity under gws-axi's control instead of
Google's.

## Fidelity target: round-trip through `docs read`

The converter is correct when Markdown written through it and read back with `docs read` is
the same Markdown, after normalization:

- Heading text loses any emphasis wrappers (Google's own exporter adds `**` around headings
  from the theme's heading style; the content is the heading text).
- List markers are `-` for bullets and `1.` for every ordered item; numbering is not preserved.
- A table's alignment row is `| --- |` per column; the header row carries no emphasis markers.
- Inside a table cell, lines are joined with `<br>` (a `<br/>` or `<br />` in the source reads
  back as `<br>`); list items in a cell read back as `-`, `1.` or `- [ ]` lines.
- A merged cell reads back in one canonical form (§ Merged cells): a row-spanned cell's whole
  content in its first row and a bare `^` in each row below it. Inside a cell, a literal `|`
  reads back as `\|` and a literal `^` at the end of a cell as `\^`.
- A column-width hint reads back as whole percentages (`<!-- cols: 25% 75% -->`), whatever
  form it was written in, except that a column still exactly as wide as `fit` makes it for its
  current content reads back as `fit` (§ Fitted columns). A table with evenly distributed
  columns reads back with no hint.
- A page break reads back as two rules with a blank line between them. Two rules in a row
  written for any other reason are therefore a page break after a round trip.
- Every list item is on its own line, indented two spaces per level.
- Trailing whitespace on a line and runs of more than one blank line are collapsed, except
  inside a code block, whose lines read back exactly (§ Code blocks).

Google's exporter (`docs download --as text/markdown`) is a secondary check, not the target: it
round-trips most of the same constructs but drops a few (noted below), and it exports every tab
at once.

## Construct mapping

| Markdown | In the Doc | Round-trips through `docs read` | Note |
| --- | --- | --- | --- |
| `#`…`######` | Paragraph with named style `HEADING_1`…`HEADING_6` | ✅ | Google's exporter wraps the text in `**`/`*` per the theme; normalized away |
| Paragraph | `NORMAL_TEXT` paragraph | ✅ | Soft line breaks inside a paragraph are joined with a space |
| Hard line break (`⏎` or `\⏎`) | Vertical tab (`\u000b`) inside the paragraph | ✅ | The same encoding Google's importer uses |
| `**bold**`, `*italic*`, `~~struck~~` | Text style `bold` / `italic` / `strikethrough` | ✅ | |
| `` `code` `` | Text style font `Roboto Mono` | ✅ | Matches Google's importer; any monospace family reads back as code |
| `[text](url)`, `<url>`, bare URLs | Text style `link.url` | ✅ | Reference-style links are resolved before conversion |
| `- item`, `* item` | List item with preset `BULLET_DISC_CIRCLE_SQUARE` | ✅ | |
| `1. item` | List item with preset `NUMBERED_DECIMAL_NESTED` | ✅ as `1.` | Start numbers are not preserved |
| Nested list (indented items) | Nesting level 1…8 of the same list | ✅ | Nesting deeper than the API allows is flattened to the deepest level and disclosed |
| `- [ ] task`, `- [x] task` | List item with preset `BULLET_CHECKBOX` | ✅ as `- [ ]` | **The checked state cannot be set through the API**; every task is written unchecked and the count of checked tasks is disclosed |
| `> quote` | `NORMAL_TEXT` paragraph indented 30pt start, first line, and end | ✅ | The exact indents Google's importer uses, which is what its exporter turns back into `>` |
| Fenced or indented code block | One `NORMAL_TEXT` paragraph per line, every run in `Roboto Mono`, shaded light gray, with no space between the lines (§ Code blocks) | ✅ (fence, no language; blank lines kept) | **Not** a native Docs code block. Docs has one (with a language selector), and Google's importer creates it (`drive upload --convert`), but the Docs API can neither create one nor read one back (#83), so the language is disclosed as dropped. No syntax highlighting |
| `\| table \|` | Table, first row bold and pinned as the header row; cells carry only the style their own Markdown asks for | ✅ | `docs read` does not re-emit the header row's bold, since a GFM header is bold by construction. A table may be the only block, the first, or the last |
| `<br>` inside a cell | A hard line break (`\u000b`) in the cell's paragraph — the same encoding as a hard break outside a table | ✅ as `<br>` | GFM's de facto multi-line cell. A line break, not a paragraph: no paragraph spacing opens up between the lines |
| `\| wide \|\|\|` — extra pipes closing a cell | The cell merged across that many columns (`mergeTableCells`) | ✅ | Column span, in MultiMarkdown's notation (§ Merged cells). The cells it covers are not written in the Markdown |
| `\| ^\|` — a cell ending in a caret | The cell merged into the one above it, which then spans one more row | ✅ as a bare `^` | Row span (§ Merged cells). Text before the caret is appended to the cell above, after a space |
| Two or more rows above the delimiter row | That many header rows: bold, and pinned as the table's header rows | ✅ | A header row may carry column and row spans like any other |
| `<!-- cols: 1 3 -->` or `<!-- cols: 25% 75% -->` on the line(s) before a table | Fixed column widths: the tab's content width (page width minus the side margins) split in those proportions | ✅ as percentages | Markdown has no width syntax, so this is a gws-axi extension in the one form every other renderer ignores. The hint must name exactly one width per column and must be followed by a table — anything else is refused before the write (`VALIDATION_ERROR`), never written as text. Without a hint, columns are evenly distributed (Docs' default) |
| `fit` in a `cols` hint (`<!-- cols: fit 1 -->`) | That column sized to its widest line (§ Fitted columns); the other columns share what is left in their proportions | ✅ while the column is still the width `fit` gives its content; otherwise as a percentage | The fit is computed at write time from measured text, not by Docs; a column a human later lengthens does not grow until the table is written again. All-`fit` makes a table narrower than the page |
| `- item<br>- item` (or `1.`, `- [ ]`) inside a cell | One bulleted paragraph per item in the cell, with the list preset of the marker; a non-item line before or after the items is its own paragraph | ✅ | Flat lists only: the API's nesting-by-leading-tab does not take inside a cell, so an indented item is written at level 0 and disclosed. Images and footnotes in a cell are still written as text |
| `---` | An empty paragraph with a bottom border | ✅ | Google's exporter drops it. There is no API request that inserts Docs' own horizontal rule |
| Two or more rules (`---`, `***`, `___`) with only blank lines between them | A page break (`insertPageBreak`), in a paragraph of its own (§ Page breaks) | ✅ as `---`, a blank line, `---` | Markdown has no page break; two rules render everywhere else as a hard division, never as stray text. A single rule stays a rule |
| `![alt](https://…)` | Inline image fetched by Google from the URL | ✅ as `[image]` (alt can't be written; an image that has alt reads back as `[image: alt]`) | Only `http(s)` URLs; a local path or `data:` URL is refused (`IMAGE_NOT_FETCHABLE`). A URL Google cannot fetch fails the write with the same code. The API's insert takes no alt text; a non-empty `alt` is disclosed as dropped |
| `[^1]` and its definition | A Docs footnote | ✅ | `docs read` renders the definitions at the end, numbered in citation order |
| Inline HTML | Written as literal text | ✅ as text | Disclosed |
| `<u>text</u>` | Text style `underline` | ✅ | The one HTML tag with a Doc equivalent, because `docs read` emits it |
| YAML frontmatter (a leading `---` … `---` block) | Nothing, by default; or a key/value table (§ Frontmatter) | — | Metadata for tooling, not content. `docs read` never emits frontmatter |

Anything not in the table is written as its plain text, never dropped, and counted in the
disclosure.

### Fitted columns

A `fit` column is as wide as its widest line needs, measured by gws-axi — the Docs API has no
auto-fit. The measurement:

- **Metrics:** Helvetica and Helvetica-Bold advance widths (Adobe's Core 14 AFM tables; Arial,
  Docs' default body font, is metric-compatible with Helvetica). ASCII is exact; an accented
  Latin letter measures as its base letter (`é` as `e`); anything outside Latin (CJK, emoji)
  measures as one em. Bold runs — and every cell of the header row — use the bold table.
- **Size** is the tab's `NORMAL_TEXT` font size (11pt by default).
- **A line** is a cell paragraph, or one segment of it between hard breaks; a list item adds
  the 36pt a bulleted cell paragraph is indented.
- **Width** = widest line × 1.06 + 2pt + Docs' cell padding (5pt a side), floored at 24pt and
  rounded up; the 6% + 2pt is the margin for any proportional font a tab may use instead of
  Arial — they sit in the same range, and a too-narrow column wraps while a slightly wide one
  costs nothing. When the tab's body font is neither Arial nor Helvetica the response says
  the fit was measured as Arial, so a wrapped column is explained and the hint can be widened.
- The non-`fit` columns share the remaining content width in their proportions; if the fits
  alone would leave them under 24pt each, the fits are scaled down to leave that.
- A `fit` column is measured only from the cells that occupy that column alone. A cell that
  spans several columns (§ Merged cells) wraps within their combined width and does not
  widen any of them.

**Reading `fit` back.** The Doc keeps only the width, not the intent. So `docs read` measures
each fixed-width column again, the same way, from its current content at the tab's
`NORMAL_TEXT` size. A column whose width is within 1pt of that measurement reads back as
`fit`. The other columns read back relative to each other: `1` each when they are equal, or
otherwise whole percentages of the width the fits leave (`<!-- cols: fit 30% 70% -->`). A
column someone has resized by hand, or whose content has changed since the write, no longer
matches and reads back as a percentage of the table, as before.

This matters because agents edit a tab by reading it, changing it and writing it back. If
`fit` read back as a percentage, the first such edit would freeze the column at its old width,
and a later, longer label (or a second table copying the hint) would wrap. A false match costs
nothing: the column re-fits to the width it already has.

This is a gws-axi-side estimate of Docs' layout, and it is not a house style: no font other
than the platform default is assumed, by design.

### Merged cells

The span syntax is the one the `marked-extended-tables` extension reads: MultiMarkdown's
column spans, plus a caret for row spans. A table written for it renders the same way there.

- **Column span.** A cell closed by *n* pipes spans *n* columns, so `| Notes |||` spans
  three. The cells it covers are absent from the Markdown row.
- **Row span.** A cell whose content ends in an unescaped `^` merges into the cell above it
  (`marked-extended-tables` also wants the caret against the pipe; here `\^` is the literal,
  so a space between them changes nothing). The cell above is the one starting in the same column and spanning the same
  number of columns, so `| ^||` continues a cell two columns wide. Text before the caret is
  appended to the merged cell's content after a space. Line breaks inside a merged cell are
  written with `<br>`, as in any cell.
- **Header rows.** Every row above the delimiter row is a header row. The column count comes
  from the first header row, counting its spans.
- **Escapes.** `\|` is a literal pipe in a cell. `\^` at the end of a cell is a literal
  caret.
- **Every source row is a Doc row**, including a row made only of carets.
- **Refused before any write** (`VALIDATION_ERROR`, naming the row and column):
  - a row whose spans add up to more columns than the header's;
  - a `^` with nothing to continue: in the first header row, in the first row under the
    delimiter (a body cell cannot continue a header cell), or under a cell that starts in a
    different column or spans a different number of columns;
  - widths in the delimiter row (`|--50%--|`, which the extension also reads). The refusal
    points at the `cols` hint, because there is one width syntax.

  A short row is padded with empty cells, as in any GFM table.

**In the Doc.** The table is inserted at its full grid size. In the fill pass, one
`mergeTableCells` per merged cell runs before any cell is filled. Only a cell that heads a
merge, or stands alone, gets content. Header rows are bold and pinned
(`pinTableHeaderRows` with the header row count).

**Read back.** A merged cell is known only from its head cell's `rowSpan`/`columnSpan`; the
cells it covers stay in the table as empty cells. `docs read` emits:

- the head's content, followed by one pipe per column it spans;
- a `^` in each row the head covers, closed by the same number of pipes;
- nothing else for a covered cell.

The header is the run of rows from the top that Docs marks as table header (at least one,
as GFM requires), extended down to the bottom of any row span that starts in it.

**Widths.** Columns are counted on the grid, and a spanning cell still occupies its
columns, so a `cols` hint names one width per grid column.

### Page breaks

Markdown has no page-break construct, and the attribute-list syntaxes (`--- {.pagebreak}`)
come through most renderers as literal text. So **two or more consecutive thematic breaks,
separated only by blank lines, are one page break.** Elsewhere they render as two rules, a
hard division, which is what was meant.

- **One rule is a rule.** Three or more consecutive rules are still one page break.
- **In the Doc** the page break is a paragraph of its own, holding only the break, in
  `NORMAL_TEXT` with no bullet. The converter writes an empty paragraph there, inserts the
  break at its start, and deletes the newline the insert adds, so no empty paragraph is left
  over (§ Spacing is a paragraph property). The paragraph that opens the next page gets no
  space above it (§ Spacing, *no gap at the top*).
- **Not inside a list item or a quote.** The two rules would have to be indented under the
  item, and the break would split the list or quote. `VALIDATION_ERROR` before any write,
  naming where it is. A table cell cannot hold a rule.
- **Read back.** A paragraph that holds a page break is rendered as its text, if any,
  followed by `---`, a blank line and `---`.

### Code blocks

Docs' native code block, with its language selector, cannot be written through the API
(§ Upstream gaps, #83). So the converter builds the closest thing the API allows: a block
that reads as one unit on the page, keeps its lines tight, and reads back as one fence.

- **One paragraph per line.** Each line of the block, blank lines included, is its own
  `NORMAL_TEXT` paragraph whose text and newline are in `Roboto Mono`. A blank line is an empty
  paragraph, never dropped, so the block stays contiguous. An indented code block loses only
  the newline Markdown ends it with, not a blank line of its own.
- **Shaded.** Every line's paragraph gets paragraph shading in `CODE_BLOCK_SHADING`, `#F3F3F3`.
  That is "light gray 3" in the Docs editor's own colour picker, so a person can match or
  extend it by hand. Google documents no colour for its native block, and the API cannot read
  one back, so the shade is a neutral light gray of this converter's choosing, not a copy of
  Google's.
- **Tight inside, flush at the edges.** Every line has line spacing 100 (single), 0pt space
  above and 0pt space below. The shading fills a paragraph's space below, and its space above
  too when the line above it is shaded as well (both observed), so any space a code line
  carried would show as gray inside the band. Instead the band ends exactly at its first and
  last lines, and the gaps around a block belong to its unshaded neighbours (§ Spacing,
  *Gaps around a code block*). There are two exceptions, both observed to render unshaded:
  - a first line directly under a table keeps the table gap as its space above (§ Spacing);
  - a last line directly above a table keeps its named style's space below, because a table
    has no top margin to hold the gap.
- **Inside a quote** the lines also carry the quote's indents, and the shading follows them.
- **Inside a list item** a fence is not supported as a block. Each of its lines is written as a
  monospace list item at the item's level, without the shading or the tight spacing, as it was
  before this rule. `docs read` reads those back as list items of inline code. A table cell
  cannot hold a fence: GFM ends a cell at the line break, so backticks in a cell are inline
  code.
- **The language is dropped and disclosed** (`lossy[]: code_language,N,dropped`), as before.
  Nothing in the API can hold it, and putting it into the Doc as visible text would make it
  part of the code. No syntax highlighting is attempted. When a language was dropped, the
  response points to `drive upload --convert`: Google's importer makes a native code block
  with the language, at the cost of a whole new Doc built by Google's converter
  ([drive-upload](../commands/drive-upload.md)).

**Read back.** `docs read` renders a run of code lines as one fence:

- A **code line** is a body paragraph, not a list item or heading, whose every run with visible
  text is monospace (unchanged; this also reads Google's importer's blocks and blocks written
  before this rule).
- A **blank code line** is an empty or whitespace-only paragraph, not a list item or heading,
  whose runs (its newline included) are monospace. It belongs to the block when it sits
  between two code lines, or when it is shaded. So a blank line written by an older version
  (unshaded) reads back inside its fence, and so does a blank first or last line written by
  this one.
- **Two blocks meet** at the separator the writer puts between them (§ Spacing): an empty
  paragraph in a proportional font is neither a code line nor a blank one, so the fence
  closes there, and the separator, an empty paragraph, renders as nothing. A Doc written
  by the first version of this rule has no separator. Its blocks end in a shaded line whose
  space below is not an explicit 0pt (`documents.get` omits a zero magnitude, so an explicit
  0pt arrives as `{ "unit": "PT" }`, observed), and the fence also closes after such a line.
  Unshaded lines (older writes, Google's importer) never split, as before.
- Shading alone, or zero spacing alone, never makes a paragraph code: a shaded or tightly
  spaced paragraph in a proportional font reads back as an ordinary paragraph.
- The lines inside a fence are emitted exactly, blank lines included: the read's collapse of
  repeated blank lines applies outside fences only.

### Frontmatter

A Markdown file may open with YAML frontmatter: metadata it carries for tooling (type, title,
version, provenance), not content anyone reading the Doc wants.

- **Recognized** only at the very start of the source, after an optional byte-order mark. It
  is a line that is exactly `---`, then YAML, then a line that is exactly `---` or `...`. The
  YAML must parse to a mapping with at least one key, which is the convention GitHub, Jekyll
  and Hugo follow. A block that parses to anything else (a sentence, a list, only comments,
  nothing) is not frontmatter, and is converted as Markdown, as before. A block that does not
  parse at all is refused (`VALIDATION_ERROR` with the YAML error), suggesting
  `--frontmatter keep`. Writing broken metadata into a Doc as text is the failure this rule
  exists to prevent.
- **Stripped by default.** The block is removed before conversion, and the response says so:
  `frontmatter: stripped (N keys)`, where N counts top-level keys. `--frontmatter keep`
  converts it as ordinary Markdown text instead.
- **As a table.** `--frontmatter table` writes the keys as a two-column table at the start of
  what is written:
  - the label is bold in the first column, sized `fit`, and the value is in the second;
  - the table has no header row;
  - a nested mapping gives dotted labels (`from.version`);
  - a list of scalars is one value, its items joined with `<br>`;
  - a list of mappings is one value with one `key: value, key: value` line per item;
  - null is empty, and booleans, numbers and dates are written as the YAML spells them;
  - values are Markdown (a URL becomes a link) with a literal `|` escaped.

  `--frontmatter-keys <k1,k2,…>` chooses the rows and their order. A key names a leaf
  (`from.version`) or a mapping (`from`, meaning every leaf under it). An unknown key is a
  `VALIDATION_ERROR` that lists the keys there are, and so is `--frontmatter-keys` without
  `table`. The response reads `frontmatter: table (N rows)`.
- **Google's importer too.** When `drive upload` turns Markdown into a Doc (`--convert`, or
  `--update` of a native Doc), the same block is stripped unless `--frontmatter keep`. There
  is no `table` there: that path hands Drive the Markdown and converts nothing itself.

### Spacing is a paragraph property

The converter never writes an empty paragraph to make vertical space, and never leaves behind
one that the API created, with one exception: the 1pt separator between two adjacent code
blocks (*Gaps around a code block* below), where Docs gives no other paragraph that could
carry the gap unshaded. Space between blocks comes from the tab's named styles (Docs' own
default is `NORMAL_TEXT` with 10pt below), and from an explicit `spaceAbove`/`spaceBelow` on
the one paragraph where a structure interrupts that rhythm:

- **No gap at the top.** The first paragraph written at the start of a tab, and the first
  after a page break, has no space above it, whatever its style. Docs' heading styles carry
  space-above, so a Doc or page that opens with a heading (as most written from Markdown do)
  otherwise starts with a blank gap that has to be removed by hand every time. The editor
  shows that gap at the top of a page, even though a PDF export drops it. Google's importer
  leaves the gap; this converter does not. A paragraph appended below existing content keeps
  its style's normal spacing.
- **No stacked gap between headings.** A heading directly after another heading (a title
  then its first section) has no space above it. The space between them is the first
  heading's own space below. Otherwise the second heading's space-above (24pt in common
  templates) opens a gap between two lines that belong together.
- **Nothing before a table.** `insertTable` splits off an empty paragraph above the table; the
  converter removes it by deleting the newline that ends the preceding paragraph, which keeps
  that paragraph's style. Where it cannot — a table that opens a tab, where the paragraph
  above it is the tab's first, or the second of two adjacent tables, whose stray sits between
  the tables — the paragraph is kept at zero spacing and a 1pt font so it takes no visible
  room; `docs read` never renders it as a blank line.
- **Space after a table.** A Docs table has no bottom margin, so the paragraph that follows one
  gets `spaceAbove` equal to the tab's `NORMAL_TEXT` space-below — unless it is a heading,
  whose own style already carries space above.
- **Nothing between the lines of a code block.** A code block's lines are paragraphs, so each
  would otherwise carry the full paragraph gap and the block would read as double-spaced
  text. Every line has 0pt above and below and single line spacing (§ Code blocks).
- **Gaps around a code block.** A block's shading fills any space its own lines carry, so
  the gap between a block and its neighbours is always carried by a neighbour that is not
  shaded:
  - *Above a block*: the paragraph above keeps its own space below, which renders unshaded.
    This covers a paragraph, heading, list item, or a table, whose gap the first line carries
    (§ Space after a table). The top of a tab or page needs no gap.
  - *Below a block*: the paragraph that follows gets `spaceAbove` equal to the tab's
    `NORMAL_TEXT` space-below, as under a table. That applies to a paragraph, list item or
    page break. A heading keeps its own space above, and a table is covered by the last
    line's own space below (§ Code blocks). At the end of a tab nothing follows and nothing
    is added. A `docs append` into a tab whose last paragraph is shaded treats that
    paragraph as a block above what it writes.
  - *Between two blocks*: the second block's space above would be shaded, because the line
    above it is shaded too. So the converter writes a **separator**, the one paragraph it
    adds for space. It is an empty `NORMAL_TEXT` paragraph, unshaded, with 0pt above, line
    spacing 100, and a 1pt newline. Its named style's space below is the gap, so it renders
    as the gap and about a point more. This follows the stray-paragraph precedent above
    (*Nothing before a table*): the only paragraph without content is one the layout leaves
    no other way to carry, it takes no visible room of its own, and `docs read` renders it as
    nothing. No request gives a paragraph a margin outside its shading, and every other
    neighbour that could carry the gap is shaded.

  **`--paragraph-spacing`** still sets the size of every gap. The gaps carried by a style's
  own space below follow a later `docs tabs update --paragraph-spacing` (above a block,
  between two blocks, before a table: observed). The gap below a block is an explicit
  `spaceAbove`, like the gap under a table, so it keeps the value the tab had when it was
  written until the content is written again.
- **Paragraph spacing is guaranteed on every tab gws-axi writes.** An account's Doc template
  may give `NORMAL_TEXT` no space above or below at all. A Doc written into such a tab has no
  paragraph spacing anywhere: paragraphs, and the paragraph after a list, run together. So
  whenever `docs create`, `docs write` (with `--tab` or `--new-tab`) or `docs append` writes
  into a tab whose `NORMAL_TEXT` has 0pt above **and** 0pt below, it first sets `spaceBelow`
  to 10pt on that tab's named style (`updateNamedStyle`). 10pt is Docs' own default for a
  fresh Doc, not a house value. It goes in the same batch as the content, so a failed write
  leaves the style as it was. The response says so and gives the undo
  (`docs tabs update <id> <tab> --paragraph-spacing 0`). A tab with any paragraph spacing of
  its own is left as it is: only a tab with none at all is ever restyled.

  > **Why every write, not only new tabs:** a tab a person added in the Docs editor gets the
  > same empty template, and an agent writing into it with `--tab` was told how to fix it
  > and didn't (seen 2026-10-11). Zero above and zero below is never a choice anyone makes
  > for a written document. It is the template's absence of one, so fixing it is safe, and
  > leaving it to a hint was not.

A `docs read` of a Doc written this way has no blank-line artifacts to round-trip.

## Upstream gaps

Four constructs exist in Docs, and Google's importer creates them, but the Docs API cannot write
them. Each is tracked with the `upstream-blocked` label so the converter can adopt it when the
API does: native code blocks with a language (#83), checked tasks (#84), image alt text (#85),
and a native horizontal rule (#86). Each issue names the discovery revision last checked;
for #83 that is revision 20261217, checked 2026-12-23. What the converter writes for a code
block in the meantime is in § Code blocks.

## Disclosure

A write reports what did not survive conversion as `lossy[N]{construct,count,handling}` — for
example `checked_task,3,written unchecked` or `code_language,1,dropped`. When nothing was lost
the list collapses to `lossy: none`. This is
[surface-completeness-limits](../principles.md#surface-completeness-limits) applied to a write:
the Doc is still produced, and the caller is told exactly what to look at.

## Atomicity

A write is applied as a single `batchUpdate` wherever the API allows, so a failure leaves the
tab untouched. Tables and footnotes need a second request after the Doc has assigned their
cells and ids; a failure between the two is reported as `WRITE_INCOMPLETE`, naming the
revision to compare with `docs diff`. It is never silent.

Every write names the document revision it read before converting, so a document edited by
someone else in the meantime is refused (`DOCUMENT_CHANGED`) rather than overwritten; the
suggestion is to re-read and re-run.

A `--new-tab` write converts before it adds the tab, so anything the converter refuses fails
with no tab added. If the content write fails after the tab exists, the tab is deleted again
and the error says so; a failed deletion is named in the same error, with the tab id, so
nothing is left behind unmentioned.

## Upstream behavior relied on

| Fact | Status |
| --- | --- |
| `addDocumentTab`, `updateDocumentTabProperties`, `deleteTab` exist and work under user OAuth; the add reply carries the new `tabId` | **Observed 2026-10-02** |
| `updateTableColumnProperties` with `columnIndices` and `widthType: FIXED_WIDTH` + `width` (PT) sets one column's width and reads back as `tableStyle.tableColumnProperties[i]`; `EVENLY_DISTRIBUTED` restores the default; a tab's `documentStyle` carries `pageSize.width` and `marginLeft`/`marginRight` (612 − 72 − 72 = 468pt on a default page) | **Observed 2026-10-08** |
| `insertText` into a table cell with `\n` in the text makes one cell paragraph per line; `\u000b` is a hard break there as in the body; `createParagraphBullets` over cell paragraphs bullets them at level 0; the leading-tab nesting trick does **not** nest inside a cell (the tab is kept as text, the level stays 0) | **Observed 2026-10-08** |
| `insertText`, `updateParagraphStyle`, `updateTextStyle`, `createParagraphBullets`, `insertTable`, `createFootnote`, `insertInlineImage`, `deleteContentRange` all accept `tabId` and act on that tab only | Observed |
| `deleteContentRange` from index 1 to the body's end − 1 empties a tab, leaving one empty paragraph; list definitions left behind are harmless | Observed |
| A leading tab character per level in inserted text, followed by `createParagraphBullets` over the range, sets the item's nesting level | Observed: levels 0, 1, 2 |
| `BULLET_CHECKBOX` creates a checkbox list; the Docs API exposes no checked state on a list item | Observed (preset); the checked state of an imported `- [x]` is invisible in `documents.get` |
| Google's importer encodes a blockquote as 30pt start/first-line/end indents, a hard break as `\u000b`, inline code and code blocks as `Roboto Mono` runs, and bolds a table's first row with `tableHeader` set | Observed in a `drive upload --convert` of a probe file |
| Google's exporter turns a 30/30/30pt-indented paragraph back into `>` but a 36/36pt one into plain indented text | Observed |
| Docs stores native code blocks with a language, and tasks with a checked state. Google's importer creates both from Markdown and its exporter renders both back (` ```js `, `- [x]`). The Docs API exposes neither: `documents.get` returns the importer's code block as plain `Roboto Mono` paragraphs and its tasks as `BULLET_CHECKBOX` items with no state, and no `batchUpdate` request sets either | **Observed 2026-10-02**, against the live discovery document (revision 20260928): no code-block or checked-state field in any schema or request |
| A heading at the top of a Doc shows its named style's space-above as a visible gap; `paragraphStyle.spaceAbove: 0pt` on that paragraph removes it without changing the style | **Observed 2026-10-02**: the paragraph reads back with `spaceAbove` 0 and the style intact |
| Google's exporter drops a continuous section break, and drops a bottom-bordered empty paragraph too | Observed: neither comes back as `---` |
| Because of the row above, Google's exporter fences only native code blocks: monospace paragraphs written through the API come back as inline code per line, whatever their spacing or newline styling | Observed: three encodings tried, none fenced |
| Discovery revision 20261217 has no request or schema for a code block or a language: the `Request` union, `ParagraphStyle`, `TextStyle`, `StructuralElement` and `ParagraphElement` carry nothing of the kind, and the new comment requests (`insertComment`, `addCommentReply`, `updateCommentPost`, `deleteComment`, `deleteCommentReply`) act on comment threads only | **Checked 2026-12-23** against the live discovery document |
| `ParagraphStyle.shading.backgroundColor` sets a paragraph's background, through `updateParagraphStyle` with the `shading` field. Adjacent shaded paragraphs with 0pt between them render as one unbroken band | **Observed 2026-12-23** (PDF export of throwaway Docs, 10pt Normal text) |
| A shaded paragraph's **space below** is shaded when the next paragraph is a plain paragraph with the same indents, or a shaded one: the band runs down to the next paragraph's text, and two adjacent blocks become one band. It renders **unshaded** when a table, a list item or the end of the tab follows | **Observed 2026-12-23** |
| A shaded paragraph's **space above** is shaded when the paragraph above is shaded too (a 10pt gap between two blocks rendered gray), and unshaded when a table is above it | **Observed 2026-12-23** |
| An unshaded paragraph's own space above or below renders unshaded next to a shaded paragraph: a paragraph under a block with `spaceAbove`, the paragraph above a block, and an empty 1pt separator between two blocks all left a white gap with the bands ending flush | **Observed 2026-12-23** |
| `docs tabs update --paragraph-spacing 24` on such a Doc moves the gaps carried by inherited space below (above a block, the separator between blocks, before a table) and leaves an explicit `spaceAbove` (under a block, under a table) at its written 10pt | **Observed 2026-12-23** |
| `documents.get` reports an explicit 0pt space as a dimension with no magnitude, and an inherited one not at all, so the two can be told apart | **Observed 2026-12-23**: the reader's split of an earlier-style Doc into two fences depends on it, and did split |
| A code block as one paragraph with `\u000b` breaks was weighed against one paragraph per line and not chosen. Google's exporter fences neither (the exporter row above), so the export is no better either way. Per-line paragraphs are what Google's importer and every earlier write produce, so `docs read` keeps one reading of a code block, not two; a person pressing Enter in the block makes a new paragraph, which then stays part of it; and a hard break already reads back as a Markdown hard break, which code would have to special-case. Copy and paste out of the editor give the same lines either way | Design choice, 2026-12-23 |
| Inserting a table after a code block merges the table's stray paragraph into the block's last line, which then ends with the stray's newline in the following paragraph's font. The converter sets that newline back to `Roboto Mono`, so a blank last line is still a blank code line | Follows from the `insertTable` rows above; a block before a table read back intact (**Observed 2026-12-23**) |
| `insertTable` at a paragraph's start inserts a newline before the table; the new empty paragraph inherits the style and bullet of the paragraph it split off, and **the new cells' paragraphs inherit its text style too** (bold text after the table makes every cell bold) | Observed: a rule paragraph doubled until the new one was reset; **Observed 2026-10-08**: cells read back `bold: true` with no text of their own |
| The empty paragraph before an inserted table cannot be deleted by its own range (400 `Cannot delete the requested range`), but deleting the newline that ends the *preceding* paragraph merges the two, and the merged paragraph keeps the preceding one's style — a `HEADING_1` stays a heading with the table directly below it | **Observed 2026-10-08** |
| `insertText` with empty `text` is a 400 (`Insert text requests must specify text to insert`) | **Observed 2026-10-08** |
| A fresh Doc's `NORMAL_TEXT` named style is 0pt above / 10pt below / line spacing 115; named styles are per tab, and `updateNamedStyle` with `tabId` changes one tab's (the mask must include `namedStyleType`) | **Observed 2026-10-08** |
| Another account's Doc template gave `NORMAL_TEXT` 0pt above / 0pt below (Arial 11, `COLLAPSE_LISTS`): a Doc `docs create` wrote into it had no paragraph spacing anywhere, including after a list | **Observed 2026-10-09** (an owner's report) |
| `mergeTableCells` over filled cells concatenates them into the head cell, one paragraph per merged cell. The covered cells stay in `tableRows`, each an empty one-paragraph cell whose `tableCellStyle` reads `rowSpan: 1, columnSpan: 1`; only the head carries the spans | **Observed 2026-10-11** |
| `mergeTableCells` over empty cells leaves the head with one empty paragraph and moves no index; text inserted into the head afterwards lands in the merged cell | **Observed 2026-10-11**, in separate batches and then in the one fill batch the converter sends |
| `pinTableHeaderRows` marks each pinned row `tableRowStyle.tableHeader: true`; `tableStyle` carries no pinned count | **Observed 2026-10-11** |
| `insertPageBreak` at a paragraph's start inserts a new paragraph `[pageBreak, "\n"]` that inherits the split paragraph's named style and bullet. Inserted at the start of an empty paragraph and followed by deleting the newline after the break, it leaves one `[pageBreak, "\n"]` paragraph with that paragraph's style. Inserted before a paragraph's own newline, it leaves an extra empty paragraph behind | **Observed 2026-10-11** |
| In a PDF export, a `HEADING_1` that opens a page after a page break sits at the same height as the first line of page 1: space above is dropped at the top of a page. **The editor does show it**: a title after a page break opened page 2 with its 24pt gap | **Observed 2026-10-11** (PDF; the editor from the owner's screenshot) |
| `batchUpdate` is atomic: all requests apply or none | Documented |
| `writeControl.requiredRevisionId` refuses a request against a stale revision with a 400 whose message says the id "does not match the latest" | **Observed 2026-10-02** |
| A vertical tab in `insertText` is accepted and stored as a hard line break; Google's exporter renders it as two trailing spaces and a newline | Observed |
| `createParagraphBullets` removes the nesting tabs it consumed, shifting every later index | Observed; the converter emits it last, in descending order |

## Principles

**Inherited:**

- [surface-completeness-limits](../principles.md#surface-completeness-limits) — every construct
  that cannot be represented is written as text and named in `lossy[]`.
- [single-source-of-truth-helpers](../principles.md#single-source-of-truth-helpers) — one
  converter module feeds all three writers; the reader's rules are the same table reversed.

**Local:**

- **The verb names the converter.** Markdown becomes a Doc through gws-axi's converter under
  `docs`, and through Google's importer only under `drive upload --convert`. No command switches
  engines on the source's extension.

  > **Why:** Two engines that can be reached from one verb give an agent no way to know which
  > formatting it will get, and no way to report which it got. Keeping each behind its own verb
  > makes the output predictable and lets `drive upload` stay what it is: bytes handed to Drive.

- **Round-trip beats parity.** The converter is measured against `docs read`, not against what
  Google's importer would have produced. Matching Google's output is a treadmill with no owner;
  a round-trip is a test gws-axi can run.

- **Borrow a published dialect before inventing one.** When Markdown needs an extension, use
  the syntax an existing renderer already reads, even where a new one would be tidier. Invent
  only when none survives the tools Markdown passes through: the `cols` hint exists because
  the published width syntaxes live in the delimiter row, which formatters normalize away.

  > **Why:** a borrowed dialect renders sensibly outside gws-axi and is already known to some
  > agents and people. A private one teaches nothing and reads as noise everywhere else.

- **Space is a paragraph property, never an empty paragraph.** The converter makes vertical
  space with `spaceAbove`/`spaceBelow` — the tab's named styles, or an explicit value where a
  structure interrupts them — and removes the empty paragraphs the API creates on the way.
  The one paragraph it adds for space is the separator between two adjacent code blocks,
  because Docs leaves nothing else to carry that gap outside the shading (§ Spacing).

  > **Why:** blank paragraphs are the formatting the owner removes by hand from every Doc that
  > arrives with them. They are invisible structure that `docs read` has to guess about, they
  > break when a style changes, and a Doc written through gws-axi is meant to carry the owner's
  > style preferences, not Google's importer's.
