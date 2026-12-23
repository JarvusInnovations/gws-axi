---
status: in-progress
depends: []
specs:
  - specs/commands/docs-comments-write.md
issues: [159]
---

# Plan: comment writes — add, reply, resolve

## Scope

Issue #159: `comment-add`, `comment-reply` and `comment-resolve` under `docs`, `sheets` and
`slides`, replacing the three `docs` stubs. Anchored comments on Docs through `insertComment`;
file-level comments, replies and resolve/reopen through Drive for every file type.

**Out of scope:** assignment, mention helpers, editing or deleting posts, suggestion threads,
anchoring in headers/footers/footnotes.

## Implements

- `specs/commands/docs-comments-write.md` — the whole surface.
- `specs/commands/docs-read.md`, `sheets-read.md`, `slides-read.md` — cross-references to the
  write side.

## Approach

1. **Spike** (before the design is final): on throwaway files in the dev account, whether
   `insertComment` works for this OAuth client and anchors; how Drive `quotedFileContent`
   comments render; reply/resolve/reopen semantics; mention behavior. Results in the spec's
   upstream table.
2. **`src/google/drive-comments.ts`** — the Drive calls (file kind, thread get, open-thread
   listing, comment and reply create), their error translation (`COMMENT_NOT_FOUND`,
   `COMMENT_UNCONFIRMED`), the text normalizer and the duplicate predicates.
3. **`src/commands/docs/comments.ts`** — export the thread rows/renderer so the writes print the
   read side's shape; action replies render as `(resolved)` / `(reopened)`.
4. **`src/commands/docs/comment-write.ts`** — the three handlers, flag specs and help, the Docs
   quote matcher (reusing `collectMatches`), parameterized by service like `docsCommentsCommand`.
5. Dispatcher entries in `docs.ts`, `sheets.ts`, `slides.ts`; stubs removed.
6. README, CLAUDE.md.

## Validation

- [ ] `bun run lint`, `format:check`, `typecheck`, `build`, `test` pass.
- [ ] Unit (mocked clients): every branch in the spec — anchored add, file-level add on each
      type, `--quote` refused on Sheets/Slides, quote not found / ambiguous / `--occurrence`,
      duplicate add and reply → `unchanged`, `--allow-duplicate`, reply on resolved →
      `THREAD_RESOLVED`, `--reopen`, resolve/reopen idempotence, `--message`, comment not
      found, unsupported file type, unconfirmed write, read-back warning, text sources.
- [ ] Live (throwaway files): an anchored add shows an anchor in `documents.get`; reply, resolve,
      reopen; each repeat is `unchanged`.

## Risks / unknowns

- Whether `insertComment` works for a BYO OAuth client at all — the spike answers it.
- Index arithmetic when a non-text element (chip, image) sits inside the quote — the reply's
  `plainTextQuote` is compared with the quote and a mismatch is a warning.
