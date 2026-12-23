---
status: in-progress
depends: [docs-markdown-write, docs-spacing-every-write]
specs:
  - specs/behaviors/markdown-to-doc.md
  - specs/commands/docs-read.md
  - specs/commands/docs-write.md
issues: [160, 83]
---

# Plan: Code blocks that look like code blocks

## Scope

A fenced or indented code block written by `docs create` / `write` / `append` (and
`--new-tab`) came out as one `NORMAL_TEXT` paragraph per line in `Roboto Mono`. Each of those
paragraphs carried the tab's full paragraph spacing (10pt below, line spacing 115 on a fresh
Doc), so the block read as double-spaced plain text. This plan makes the block tight inside,
shaded light gray, and still one fence on `docs read`, blank lines included.

**Out of scope:** Docs' native code block and its language (the API cannot create one; #83,
upstream-blocked); syntax highlighting; fences inside list items (written as before, stated
in the spec); code in table cells (GFM cannot hold one).

## Implements

- `specs/behaviors/markdown-to-doc.md` § Code blocks, the construct row, the normalization
  exception, the Spacing bullet and the upstream rows.
- `specs/commands/docs-read.md` — blank lines and block boundaries on read.
- `specs/commands/docs-write.md` — the `drive upload --convert` pointer line.

## Approach

1. `md-to-doc.ts`: `CODE_BLOCK_SHADING` constant. Code paragraphs from one token carry a
   block id; outside lists, each line gets `shading`, `lineSpacing: 100`, `spaceAbove: 0`
   (except the first, which keeps the existing edge rules) and `spaceBelow: 0` (except the
   last). Blank lines are written as empty shaded paragraphs. The indented block's trailing
   newline is dropped. `shading` and `lineSpacing` join the reset fields (body and cell
   fills), so nothing inherits a code line's style. When a table follows a code block, the
   merged newline is set back to monospace.
2. `markdown.ts`: classify code lines and blank code lines; group runs; trim unshaded blanks at
   the run's edges; split where a shaded line's space below is not an explicit 0; emit fences
   verbatim outside the blank-line collapse.
3. `write.ts`: the help line for `code_language`; the `markdown:` help mentions code blocks.
4. README: the code-block line and the #83 roadmap entry.

## Validation

- [ ] `bun run lint`, `format:check`, `typecheck`, `build`, `test` pass.
- [ ] Unit (writer): simple fence; fence with blank lines; fence at the top of a tab; fence at
      the end; two adjacent fences; fence followed by a list and by a table; fence inside a
      list item (unchanged behavior); indented block; append after content.
- [ ] Unit (reader): new-style block with blank lines; old-style block with an interior blank
      line; two adjacent new-style blocks read back as two; a shaded proportional paragraph
      and a zero-spaced one are not code; writer → simulated Doc → reader round trip.
- [ ] Discovery document re-checked for a code-block request (revision recorded in the spec).

## Risks / unknowns

- **Shading contiguity** — that adjacent shaded paragraphs with no gap render as one band is
  documented behavior of the editor, not observed through this converter. No live test
  account is documented for this repo, so the PR carries a manual verification list.
- **How `documents.get` reports an explicit 0pt** — proto3 JSON omits a zero magnitude, so an
  explicit 0 arrives as `{ unit: "PT" }`. The reader treats a present dimension without a
  positive magnitude as explicit zero, and an absent one as inherited; both readings put the
  boundary at the writer's last line.
