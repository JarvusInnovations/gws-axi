# Command: docs comment-add · comment-reply · comment-resolve

## Summary

Write review comments: start a thread, reply to one, resolve or reopen one. The read side is
`docs comments` (and its aliases `sheets comments` / `slides comments`); these three verbs are
its write side, under the same three services with the same aliases. From issue #159: an agent
that reads a reviewer's comments can now answer them in place, raise a question against the
exact text it is about, and close the thread when the point is handled.

No new scope. Reply and resolve go through the Drive comments API (`drive` grant); an anchored
comment on a Doc goes through the Docs API's `insertComment` request (`documents` grant).

## Invocation

```
gws-axi docs comment-add <fileId> (<text> | - | --content <text>) [--quote <text> [--occurrence <n>]] [--tab <id>] [--allow-duplicate] [--account <email>]
gws-axi docs comment-reply <fileId> <commentId> (<text> | - | --content <text>) [--reopen] [--allow-duplicate] [--account <email>]
gws-axi docs comment-resolve <fileId> <commentId> [--reopen] [--message <text>] [--account <email>]
```

`sheets` and `slides` carry the same three verbs. On those, `comment-add` takes no `--quote`,
`--occurrence` or `--tab`: passing one is a `VALIDATION_ERROR` whose hint says why (see
*Which API*).

- `<fileId>` — the Doc, spreadsheet or presentation. The file's real type decides the
  behavior, not the service the command was run under; the resource is labelled by type.
- `<commentId>` — a thread id as `docs comments` lists it (`id` column).
- The text — exactly one of: a positional argument, `-` (read from stdin; trailing newlines
  are dropped), or `--content <text>`. A text that starts with `--` must use `--content` or
  stdin. Empty or whitespace-only text is a `VALIDATION_ERROR`. The text is sent literally:
  there is no Markdown, no mention helper and no assignment.
- `--quote <text>` (Docs only) — anchor the new comment to this exact text, case-sensitive,
  within one paragraph (a quote with a newline is refused). Searched in the body, table cells
  included, of `--tab`'s tab, or of every tab when `--tab` is omitted.
- `--occurrence <n>` — pick the n-th match (1-based, in the order the candidates list shows:
  tab order, then position) when the quote occurs more than once. Needs `--quote`.
- `--tab <id>` — limits the quote search to one tab. Needs `--quote`: a file-level comment
  belongs to the whole file.
- `--reopen` — on `comment-resolve`, reopen instead of resolve. On `comment-reply`, permits a
  reply to a resolved thread, which reopens it (see *Gates*).
- `--message <text>` — on `comment-resolve`, a closing (or reopening) note posted with the
  action, as the editor's "resolve with a reply" does.
- `--allow-duplicate` — skip the duplicate check of `comment-add` / `comment-reply`.

## Which API

| Verb | File | Request | Anchored in the editor |
| --- | --- | --- | --- |
| `comment-add --quote` | Doc | Docs `batchUpdate` → `insertComment` with the quote's `range` (and `tabId`) | Yes |
| `comment-add` | Doc | Drive `comments.create`, content only | No — a file-level comment |
| `comment-add` | Sheet, Slides | Drive `comments.create`, content only | No — a file-level comment |
| `comment-reply` | all three | Drive `replies.create` `{content}` | — |
| `comment-resolve` | all three | Drive `replies.create` `{action: resolve \| reopen, content?}` | — |

Drive's `comments.create` with `quotedFileContent` is not used anywhere: it stores the quote
but no anchor, so the editor shows the comment attached to nothing while the API reports a
quote (observed, below). Reporting that comment as "on" the text would be the clean-looking lie
[surface-completeness-limits](../principles.md#surface-completeness-limits) forbids. Sheets and
Slides have no API that anchors a comment to a cell, range, slide or shape, so `--quote` there
is refused rather than degraded.

Reply and resolve use Drive for every file type: one code path, and the Docs API's
`addCommentReply` refuses a reply on a thread Drive created (observed). The Docs request ids and
Drive comment ids are the same string (observed), so a thread `insertComment` creates is read
back, replied to and resolved through Drive.

## Upstream behavior relied on

| Fact | Status |
| --- | --- |
| `insertComment` with a body `range` creates an open thread anchored to the text: `documents.get` with `commentsViewMode=COMMENTS_VIEW_MODE_INCLUDED` lists the thread with an `anchorId`, and the tab's `commentAnchors[anchorId].ranges` is the range sent | **Observed 2026-12-23** (this project's OAuth client): reply `insertComment.commentThread{commentId, anchorId, status: OPEN, plainTextQuote}` |
| The same comment through Drive: `anchor` is the Docs `anchorId` (`kix.…`), `quotedFileContent.value` is the quoted text, and the Drive comment `id` equals the Docs `commentId` | **Observed 2026-12-23** |
| `insertComment` anchors inside a table cell, and on a second tab with `range.tabId` (the anchor's range then carries that `tabId`); an unknown `tabId` is a 400 "Cannot apply request to an invalid tab ID" | **Observed 2026-12-23** |
| `insertComment` content over 2048 UTF-8 bytes is a 400 "content must not exceed 2048 UTF-8 code units" — checked locally first | **Observed 2026-12-23** |
| Drive `comments.create` with `quotedFileContent` and no `anchor` stores the quote but no anchor: Docs lists the thread with `plainTextQuote` and **no `anchorId`**, and no tab has an anchor for it — not anchored in the editor | **Observed 2026-12-23** |
| Drive `comments.create` with content only makes a file-level thread on a Doc, a spreadsheet and a presentation; on a Doc it is listed by Docs with no quote and no anchor | **Observed 2026-12-23** |
| Docs `addCommentReply` works on a thread `insertComment` made and is a 400 "An error occurred while saving comments." on a thread Drive made | **Observed 2026-12-23** — why reply goes through Drive |
| `replies.create {action: resolve}` resolves (content optional; with content the reply shows the text); `{action: reopen}` reopens | **Observed 2026-12-23** on all three file types |
| Resolving a resolved thread, or reopening an open one, is accepted and adds another empty action reply (noise in the thread, and a notification) | **Observed 2026-12-23** — why both are computed `unchanged` locally and nothing is sent |
| A plain reply on a resolved thread **reopens it**: the stored reply carries `action: reopen` and the thread reads `resolved: false` | **Observed 2026-12-23** — why `comment-reply` refuses a resolved thread without `--reopen` |
| `+name@domain` and `@name@domain` in comment or reply text become **mentions** (`mentionedEmailAddresses` lists the address; Google notifies them as the editor does); a bare address does not | **Observed 2026-12-23** with the calling account's own address |
| Drive's own reply/comment text limit: a 3,011-character reply was stored whole | **Observed 2026-12-23** — no local cap on the Drive path |
| `replies.create` with an invalid `fields` selection (`mentionedEmailAddresses` there) returned 400 **after creating the reply** | **Observed 2026-12-23** — a 400 on that call is not proof nothing was written; the command requests only `id` from it and reads the thread back with `comments.get` |
| A missing comment id is a 404 "Comment not found" on `comments.get` and `replies.create` | **Observed 2026-12-23** |
| `commentsViewMode=COMMENTS_VIEW_MODE_INCLUDED` without `suggestionsViewMode=SUGGESTIONS_INLINE` is a 400 "Comments may only be explicitly included if inline suggestions are also explicitly requested." | **Observed 2026-12-23** — both are sent |
| How each comment looks in the editor | Inferred from the API (anchor present or absent), not checked by eye |

## Behavior

### comment-add

1. **File**: Drive `files.get` (`id,name,mimeType`). Not a native Doc, spreadsheet or
   presentation → `FILE_TYPE_UNSUPPORTED`. `--quote` on a spreadsheet or presentation →
   `VALIDATION_ERROR`.
2. **With `--quote`** (Doc): one `documents.get` with `includeTabsContent`,
   `commentsViewMode=COMMENTS_VIEW_MODE_INCLUDED` and `suggestionsViewMode=SUGGESTIONS_INLINE`
   — the text, the open threads and every tab's comment anchors in one read.
   - Count the quote's exact matches (the matcher `docs find` / `replace-text` use). 0 →
     `QUOTE_NOT_FOUND`, listing case-insensitive near misses and the tabs searched. 2+ without
     `--occurrence` → `QUOTE_AMBIGUOUS`, listing every candidate as
     `{occurrence,tab,context}`. `--occurrence` past the count → `QUOTE_NOT_FOUND` with the
     list. Nothing is written in any of these.
   - **Duplicate check**: an OPEN thread whose head post is the calling account's (`me`), whose
     text equals the new text, and whose anchor covers exactly the chosen range → `unchanged`.
   - **Write**: `batchUpdate` with one `insertComment{range{startIndex,endIndex,tabId},content}`
     under `writeControl.requiredRevisionId` from the read → `DOCUMENT_CHANGED` if the Doc moved.
   - The reply's `plainTextQuote` is compared with `--quote`; a difference is a `warning:` and
     exit 1 (the comment exists and is shown, so it can be fixed by hand).
3. **Without `--quote`** (any of the three): Drive `comments.list` (every page) for the
   duplicate check — an unresolved thread of the calling account's with equal text and no quote
   and no anchor → `unchanged`. Otherwise `comments.create {content}`.
4. **Read back** the new thread with Drive `comments.get` and render it.

### comment-reply

1. `files.get` as above; `comments.get` of the thread. A 404 or a deleted thread →
   `COMMENT_NOT_FOUND`.
2. A resolved thread without `--reopen` → `THREAD_RESOLVED`, nothing written.
3. **Duplicate check**: the thread's newest non-deleted reply is the calling account's with
   equal text → `unchanged`.
4. **Write**: `replies.create {content}` — with `action: reopen` when the thread was resolved
   (so the reopen is explicit, not a side effect).
5. **Read back** the thread; the new reply must be in it.

### comment-resolve

1. `files.get`; `comments.get` (`COMMENT_NOT_FOUND` as above).
2. Already in the asked-for state (resolved for a resolve, open for `--reopen`) → `unchanged`,
   nothing sent — and a `--message` is not posted (the response says so).
3. **Write**: `replies.create {action, content?}`.
4. **Read back**: the thread's `resolved` must be the asked-for state.

### Text comparison

The duplicate checks compare text after normalizing line endings (`\r\n` → `\n`) and trimming
surrounding whitespace; everything else must match exactly.

## Output

```
account: alice@example.com
action: created
document:
  id: 1BxAbc…
  title: Roadmap
comment: AAAB…
anchored: yes
quote: quick brown fox
tab: t.0
occurrence: 1 of 1
comments[1]{id,author,created,resolved,quoted_content,body,reply_count}:
  AAAB…,Alice Example,2026-12-23T18:36:23.102Z,false,quick brown fox,Is this still true?,0
help[3]:
  Run `gws-axi docs comment-reply 1BxAbc… AAAB… <text> --account alice@example.com` to add to the thread
  Run `gws-axi docs comment-resolve 1BxAbc… AAAB… --account alice@example.com` to resolve it
  Run `gws-axi docs comments 1BxAbc…` to see every open thread
```

- `action` — `created` (add), `replied` (reply), `resolved` / `reopened` (resolve), or
  `unchanged` with a `reason:` naming what already held. A reply that reopened a thread is
  `replied` with `reopened: true`.
- The resource header (`document:` / `spreadsheet:` / `presentation:`) — `id`, `title`.
- `comment` — the thread id, always ([ids-are-first-class](../principles.md#ids-are-first-class)).
- `anchored` (add only) — `yes`, with `quote`, `tab` and `occurrence` (`n of N`), or
  `no — file-level comment, attached to no text, cell or slide`.
- `mentioned` — the addresses Google recorded as mentions in the post just written, when any:
  those people are notified (and see *Notifications*).
- `comments[1]{…}` / `replies[N]{…}` — the thread after the write, read back from Drive, in
  `docs comments`' shape (bodies capped at 500 characters). A reply that only resolved or
  reopened shows `(resolved)` / `(reopened)` as its body, and one with text is prefixed so;
  `docs comments` shows action replies the same way.
- `warning` — the read-back differs from the request (quote anchored elsewhere, reply missing,
  state not changed); exit 1.

## Gates

| Action | Gate | Why |
| --- | --- | --- |
| Add, reply, resolve, reopen | None beyond the explicit account | Commenting is what these verbs are for, and each is undone in the editor or by the opposite verb |
| A second identical comment or reply | `--allow-duplicate` | A retried call would notify everyone twice; nothing marks an API comment as a retry, so the read-before-write check is the idempotence |
| Reply to a resolved thread | `--reopen` | The reply reopens the thread for everyone on it — a consequence the caller must name |
| Any write with 2+ accounts | `--account` | [write-protection-requires-explicit-account](../principles.md#write-protection-requires-explicit-account) |

There is no `--force`: each override is named for what it does.

## Notifications

Google sends the notifications, as for a comment made in the editor: the file's owner and the
thread's participants, by their own settings, and anyone mentioned with `+address` or
`@address` (a bare address is not a mention). The commands add none of their own and cannot
suppress Google's. `--help` says this.

## Errors

| Code | When |
| --- | --- |
| `VALIDATION_ERROR` | Missing file id, comment id or text; more than one text source; empty text; `--occurrence` / `--tab` without `--quote`; `--quote` on a spreadsheet or presentation; a quote with a newline; anchored text over 2048 UTF-8 bytes; unknown flag |
| `DOCUMENT_NOT_FOUND`, `SPREADSHEET_NOT_FOUND`, `PRESENTATION_NOT_FOUND` | The file id is unknown to the account (by service) |
| `FILE_TYPE_UNSUPPORTED` | The file is not a native Doc, spreadsheet or presentation |
| `COMMENT_NOT_FOUND` | No such thread on the file, or it was deleted |
| `THREAD_RESOLVED` | `comment-reply` on a resolved thread without `--reopen`; nothing written |
| `QUOTE_NOT_FOUND` | No exact match (near misses listed), or `--occurrence` past the count |
| `QUOTE_AMBIGUOUS` | 2+ matches without `--occurrence`; candidates listed |
| `TAB_NOT_FOUND` | `--tab` names no tab |
| `DOCUMENT_CHANGED` | The Doc changed between the read and `insertComment`; nothing written |
| `COMMENT_UNCONFIRMED` | The write was sent and no answer (or a 5xx) came back; first suggestion is how to check. A retry is safe: the duplicate check turns it into `unchanged` |

All Google failures otherwise pass through `translateGoogleError`.

## Out of scope

- Assigning (`assigneeEmailAddress`), mention helpers, rich text.
- Editing or deleting a comment or reply (`updateCommentPost`, `deleteComment`,
  `deleteCommentReply`, Drive `update`/`delete`). Nothing here destroys a post.
- Anchoring in headers, footers or footnotes; a quote spanning paragraphs.
- Suggestion threads.

## Principles

**Inherited:**

- [write-protection-requires-explicit-account](../principles.md#write-protection-requires-explicit-account)
- [surface-completeness-limits](../principles.md#surface-completeness-limits) — `anchored: no`
  is said, never implied; `--quote` is refused where no anchor is possible.
- [ids-are-first-class](../principles.md#ids-are-first-class) — the thread id in the output
  and every help line.
- [contextual-help-suggestions](../principles.md#contextual-help-suggestions) — reply, resolve,
  reopen and read lines with the real ids.
- [single-source-of-truth-helpers](../principles.md#single-source-of-truth-helpers) — one
  Drive comments module for all three services; one thread renderer shared with `docs comments`.
- [fail-loud-on-unknown-flags](../principles.md#fail-loud-on-unknown-flags)

**Local:**

- **A comment that notifies people is written once.** Before writing, the command reads the
  thread or the file's threads and reports `unchanged` when the same post by the same account is
  already there; only `--allow-duplicate` posts it again.

  > **Why:** neither API takes an idempotency key, and a comment is not a silent write: each one
  > emails the people on the thread. An agent that retries after a timeout must not make a
  > reviewer read the same reply twice.

- **A comment is anchored or says it is not.** The anchored path is the one the editor itself
  anchors (`insertComment`); every other new comment is reported as file-level.

  > **Why:** a comment "about" text that the editor shows attached to nothing reads, to the human
  > reviewer, as a comment about nothing. The agent must know which one it made.
