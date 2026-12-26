---
status: done
depends: []
specs:
  - specs/commands/docs-comments-write.md
issues: [159]
pr: 167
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

- [x] `bun run lint`, `format:check`, `typecheck`, `build`, `test` pass.
- [x] Unit (mocked clients): every branch in the spec — anchored add, file-level add on each
      type, `--quote` refused on Sheets/Slides, quote not found / ambiguous / `--occurrence`,
      duplicate add and reply → `unchanged`, `--allow-duplicate`, reply on resolved →
      `THREAD_RESOLVED`, `--reopen`, resolve/reopen idempotence, `--message`, comment not
      found, unsupported file type, unconfirmed write, read-back warning, text sources.
- [x] Live (throwaway files): an anchored add shows an anchor in `documents.get`; reply, resolve,
      reopen; each repeat is `unchanged`.

## Risks / unknowns

- Whether `insertComment` works for a BYO OAuth client at all — the spike answers it.
- Index arithmetic when a non-text element (chip, image) sits inside the quote — the reply's
  `plainTextQuote` is compared with the quote and a mismatch is a warning.

## Notes

- **Spike (2026-12-23):** `insertComment` works for this OAuth client and anchors (body,
  table cell, second tab). Drive `quotedFileContent` does not anchor, so the planned fallback
  to it was dropped. Every observation is in the spec's upstream table.
- **Deviations from the issue's design notes:** the duplicate override is
  `--allow-duplicate`, not `--force` (house rule: no generic `--force`; name the
  consequence). `comment-reply --reopen` was added because a reply reopens a resolved thread
  upstream. Omitting `--tab` searches every tab rather than returning `TAB_REQUIRED`.
- There was no standalone spec for the comments read side; its cross-references went into
  `docs-read.md`, `sheets-read.md` and `slides-read.md`.
- `docs comments` gained the `(resolved)` / `(reopened)` rendering of action replies, so the
  write output (which reuses its renderer) doesn't show empty bodies.
- Live validation ran on one throwaway Doc (two tabs), one Sheet and one Slides file in the
  dev account, each titled as safe to delete. They were left in place.

## Follow-ups

- Tracked as: `docs comments` could show `mentioned` and the anchor state (`anchored: no` for
  a Drive-quoted comment) now that the write side surfaces both; not asked for yet.
- Tracked as: assignment (`assigneeEmailAddress` on `insertComment`) and editing/deleting
  posts (`updateCommentPost`, `deleteComment`) are out of scope in the spec; each would be its
  own plan.
- Tracked as: how each comment renders in the editor was inferred from the API's anchors, not
  checked by eye; the PR's manual verification list covers it.
