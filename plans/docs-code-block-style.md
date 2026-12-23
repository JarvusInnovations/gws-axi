---
status: done
depends: [docs-markdown-write, docs-spacing-every-write]
specs:
  - specs/behaviors/markdown-to-doc.md
  - specs/commands/docs-read.md
  - specs/commands/docs-write.md
issues: [160, 83]
pr: 165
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
   block id; outside lists, each line gets `shading`, `lineSpacing: 100`, and 0pt above and
   below (a line under a table keeps the table gap above; a last line over a table keeps its
   style's space below). The paragraph after a block gets the tab's gap as `spaceAbove`
   (not a heading); two adjacent blocks get a 1pt unshaded separator whose inherited space
   below is the gap; an append below a shaded last paragraph (`TabTarget.endsShaded`,
   `Placement.belowShaded`) is spaced as below a block. Blank lines are written as empty shaded paragraphs. The indented block's trailing
   newline is dropped. `shading` and `lineSpacing` join the reset fields (body and cell
   fills), so nothing inherits a code line's style. When a table follows a code block, the
   merged newline is set back to monospace.
2. `markdown.ts`: classify code lines and blank code lines; group runs; trim unshaded blanks at
   the run's edges; split where a shaded line's space below is not an explicit 0; emit fences
   verbatim outside the blank-line collapse.
3. `write.ts`: the help line for `code_language`; the `markdown:` help mentions code blocks.
4. README: the code-block line and the #83 roadmap entry.

## Validation

- [x] `bun run lint`, `format:check`, `typecheck`, `build`, `test` pass.
- [x] Unit (writer): simple fence; fence with blank lines; fence at the top of a tab; fence at
      the end; two adjacent fences; fence followed by a list and by a table; fence inside a
      list item (unchanged behavior); indented block; append after content.
- [x] Unit (reader): new-style block with blank lines; old-style block with an interior blank
      line; two adjacent new-style blocks read back as two; a shaded proportional paragraph
      and a zero-spaced one are not code; writer → simulated Doc → reader round trip.
- [x] Discovery document re-checked for a code-block request (revision recorded in the spec).
- [x] Live (owner follow-up, 2026-12-23): bands end flush with their last line; an unshaded
      gap between two adjacent blocks; normal unshaded gaps before and after a block, at the
      top of a tab, before and after a table, before a list and a heading, and after
      `docs append` of a block and of a paragraph below a block; `docs read` round-trips
      every case exactly; `--paragraph-spacing 24` moves the inherited gaps (PDF exports of
      four throwaway Docs, recorded in the spec's observations table).

## Risks / unknowns

- **Shading contiguity** — observed live on 2026-12-23 (see Notes). No live test
  account is documented for this repo, so the PR carries a manual verification list.
- **How `documents.get` reports an explicit 0pt** — proto3 JSON omits a zero magnitude, so an
  explicit 0 arrives as `{ unit: "PT" }`. The reader treats a present dimension without a
  positive magnitude as explicit zero, and an absent one as inherited; both readings put the
  boundary at the writer's last line.

## Notes

- Discovery revision 20261217 (checked 2026-12-23): no code-block request or schema; the new
  comment requests act on comment threads only. #83 stays upstream-blocked.
- No live test account is documented for this repo, so no live writes were made; the PR body
  carries the manual verification list (band contiguity, explicit-0pt JSON shape, append after
  a block, an older Doc's read-back).
- The shade is #F3F3F3, Docs' picker "light gray 3": Google publishes no colour for its native
  block, and the API cannot read one back.
- Fixed on the way: a fence with a blank line used to read back as two fences, and an indented
  block was written with a trailing empty line.

- **Owner follow-up after a live check of the first version:** shading fills a paragraph's
  space below (and its space above when the line above is shaded), so the last line's
  inherited space below put the gap inside the band and two adjacent blocks merged into one
  band. Fixed by moving every gap onto an unshaded neighbour; between two blocks that needed
  the one separator paragraph the spacing rule now names as its exception (no other
  neighbour exists, and v2 of the probe showed a shaded line's own space above stays gray).
- The gap below a block is an explicit `spaceAbove`, like the gap under a table, so it keeps
  its written size when `--paragraph-spacing` later changes; the other gaps follow the style.
- Docs written by the first version still read back with adjacent blocks split (the
  old last-line rule is kept as a fallback).

## Follow-ups

- Fences inside list items are still written as monospace list items (spec § Code blocks);
  a block form there would need list continuation paragraphs, which the converter does not
  model yet.
- Adopt the native code block when the API gains it (#83).
