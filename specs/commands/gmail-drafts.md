# Command: gmail drafts

## Summary

Lists the account's unsent drafts on one thread, so an agent can see whether a reply is
already staged before writing another, and pick the one to revise with
`gmail draft --replace` ([gmail-draft.md § Revising a draft](gmail-draft.md#revising-a-draft)).

## Invocation

`gws-axi gmail drafts --thread <thread-id>`

- `--thread <thread-id>` — REQUIRED. A message id that is not a thread id resolves to its
  thread, as in `gmail read`. Every draft of the account, not on a thread, is
  `gmail search --in DRAFT`.
- `--account <email>` — account override when 2+ are configured. Read-only.

## Data Requirements

`users.drafts.list` (paged, 500 at a time) filtered locally by `message.threadId`, then
`users.drafts.get` (`format=full`) for each match, and one `threads.get` (`format=metadata`)
to turn an `In-Reply-To` into the message id it names. `gmail.modify` covers all of it.

## Display Rules

`account`, `thread: <id>`, `count: N`, then `drafts[N]{draft_id,message_id,date,reply_to,first_words}`,
oldest first.

- **Five columns**, over the house cap of four, because both ids are handles for the two next
  steps: `draft_id` for `--replace`, `message_id` for `gmail read`.
- `date` is the draft's `Date` in local-offset ISO.
- `reply_to` is the message id of the message the draft answers; its `Message-ID` when that
  message is not on the thread; `none` when the draft has no `In-Reply-To` (made before
  `gmail draft` built real replies).
- `first_words` — the first 60 characters of the draft's **new text**: the HTML part up to the
  `gmail_quote` block, tags stripped (the plain part up to an `On … wrote:` line or the first
  `>` line when there is no HTML). Never the quote.
- Empty: `drafts: none — no unsent drafts on thread <id>`.

### help[] suggestions

- Populated: ``Run `gws-axi gmail read <message_id> --message-only` to view one`` and
  ``Run `gws-axi gmail draft --replace <draft_id> --body-file <path> --account <a>` to replace one``
  (the real ids when there is one row). A row with `reply_to: none` adds that replacing it
  upgrades it to a real reply.
- Empty: ``Run `gws-axi gmail draft --thread <id> --body-file <path> --account <a>` to draft a reply``.

## Errors

- No `--thread` → `VALIDATION_ERROR`. Unknown id → `THREAD_NOT_FOUND`.
- Google errors via `translateGoogleError`. A failed `drafts.get` fails the command — a
  partial list would read as complete.

## Principles

- [read-only-stays-read-only](../principles.md#read-only-stays-read-only)
- [ids-are-first-class](../principles.md#ids-are-first-class)
- [contextual-help-suggestions](../principles.md#contextual-help-suggestions)
