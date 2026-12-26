# Command: gmail draft

## Summary

Composes a Gmail **draft** — the only outbound-mail verb gws-axi has. Sending is
withheld by design ([principles.md#gmail-send-out-of-scope-by-design](../principles.md#gmail-send-out-of-scope-by-design));
a human reviews the draft in the Gmail UI and presses send. Why: [0003](../decisions/0003-no-gmail-send.md).

That division of labor is what makes the message's **on-the-wire form** load-bearing.
gws-axi authors the message; the human who sends it does not re-author it. So the draft
is built as a **single `text/html` part** carrying the `--body` markdown rendered to
HTML, and Gmail generates the `text/plain` alternative itself on send.

## Invocation

```
gws-axi gmail draft --to <emails> --subject <text> --body <markdown> [flags]   # a new message
gws-axi gmail draft --reply-to <message-id> --body <markdown> [flags]         # a reply
gws-axi gmail draft --thread <thread-id> --body <markdown> [flags]            # a reply to the thread's latest message
gws-axi gmail draft --replace <draft-id> --body <markdown> [flags]            # revise a draft in place
gws-axi gmail draft --reply-to <message-id> --replace-existing --body …       # revise "my reply to that message"
```

## Flags

- `--to <emails>` — comma-separated recipient addresses. REQUIRED for a new message; a
  reply or a replacement defaults it (see [Replies](#replies), [Revising a draft](#revising-a-draft)),
  and `--to` overrides the default. Empty → `VALIDATION_ERROR`.
- `--subject <text>` — subject line. Default: empty for a new message (rendered as
  `(no subject)` in the response); a reply defaults it; `--subject` is taken verbatim.
- `--body <markdown>` — the message body, as markdown unless `--plain` is passed (see
  [Body rendering](#body-rendering)).
- `--body-file <path>` — read the body from a file instead. Mutually exclusive with `--body`.
- `--cc <emails>` / `--bcc <emails>` — comma-separated. Override a reply's defaults.
- `--plain` — treat the body as **literal text** rather than markdown (see
  [Literal-text mode](#literal-text-mode)). Boolean; takes no value.
- `--reply-to <message-id>` — make the draft a real reply to that message (see [Replies](#replies)).
- `--thread <thread-id>` — a real reply to the thread's **latest message that is not a
  draft**: exactly `--reply-to <that message id>`. The response names the message answered.
- `--reply-all` — add the original's To and Cc to the defaults, minus the account's own
  addresses. Reply only.
- `--no-quote` — set the reply headers but do not append the quoted original. Reply only.
- `--replace <draft-id>` — update that draft in place instead of creating another (see
  [Revising a draft](#revising-a-draft)).
- `--replace-existing` — with `--reply-to`/`--thread`: replace the account's own unsent
  draft that replies to the same message, or create one when there is none.
- `--attach <path>` — attach a local file. Repeatable. See [Attachments](#attachments).
- `--account <email>` — REQUIRED when 2+ accounts are authenticated (this is a write —
  [principles.md#write-protection-requires-explicit-account](../principles.md#write-protection-requires-explicit-account)).

**No flag or combination attaches a new message to an existing thread without
`In-Reply-To`/`References`.** Until 2026-12 `--thread` only set the API's `threadId`: the
draft sat on the thread with no quote and no reply headers, so another client could split the
sent reply off the conversation (#153). There was no case where that was wanted, so `--thread`
now builds a real reply. This was a breaking change.

## Message structure

The `raw` field handed to `users.drafts.create` is a base64url-encoded RFC 5322 message
with this structure:

```
From: <account>
To: <joined recipients>
[Cc: …]  [Bcc: …]
Subject: <RFC 2047 encoded-word when non-ASCII, else verbatim>
[In-Reply-To: <id>]  [References: <ids>]   (a reply — see Replies)
MIME-Version: 1.0
Content-Type: text/html; charset="UTF-8"
Content-Transfer-Encoding: base64

<the rendered HTML, base64, wrapped at 76 columns>
```

Rules:

- **The body is a single `text/html` part.** No `text/plain` alternative is sent; Gmail
  generates one on send (see below).
- **Base64** with CRLF line endings, wrapped at 76 columns (RFC 2045), so arbitrary UTF-8
  survives. The wrapping is transport-only and never appears in the decoded content.

### How Gmail's composer treats a draft

Gmail does **not** forward a stored draft byte-for-byte. Its composer adopts exactly *one*
part as its editing surface, discards the rest, and regenerates the delivered message from
the adopted part under its own boundary. Everything below is verified against live sends.

| Draft structure | Composer shows | Delivered result |
| --- | --- | --- |
| single `text/plain` | plain-text mode | **Broken.** Body hard-wrapped at ~70 columns with real CRLFs, no HTML alternative — ragged columns nothing can reflow |
| `multipart/alternative` (plain + HTML) | **either** — not predictable | **Coin flip.** Two identically-built drafts diverged: one kept the rendered markup, the other adopted the plain part and delivered the markdown source raw (`**bold**`, `[text](url)`) to the reader |
| single `text/html` | rich text | **Correct.** Markup preserved, and Gmail derives a proper `text/plain` alternative itself |

Two things follow, and an implementer must not get either wrong:

1. **Offer exactly one part, and make it the HTML.** The composer's choice is not under this
   command's control, so the only reliable way to control the outcome is to leave it nothing
   to choose between. Adding a `text/plain` alternative — even a well-formed one — reopens
   the coin flip for no gain, since Gmail synthesizes a better one than we can anyway.
2. **What fixes the wrapping is the presence of an HTML part, not its content.** Gmail's
   ~70–75 column hard wrap is applied to whichever part it *generates*; it only reaches the
   reader when a plain part is the only thing in the message. This is why the original defect
   was invisible in the compose window: the wrap happened at send, downstream of anything the
   author could see.

On send Gmail also normalizes the adopted HTML — wrapping the fragment in `<div dir="ltr">`,
adding `target="_blank"` to links, and sometimes tagging an edited paragraph with
`<span style="background-color:transparent">`. These are cosmetic and expected.

### Survives human editing

The structure holds through the composer, which is the whole point — a draft nobody edits is
the easy case. Verified: after a human typed into the middle of a paragraph, added a list
item, and appended new paragraphs, the delivered HTML still carried our `<p>`, `<strong>`,
`<a>`, `<br>`, and `<ul>`/`<li>`, with the human's additions merged into that structure (a
typed list item became an `<li>` inside our existing `<ul>`).

## Attachments

With `--attach`, the message is `multipart/mixed`: its **first part is the same single
`text/html` part** described above, followed by one part per file. The body still offers the
composer exactly one text part to adopt, so nothing in [How Gmail's composer treats a
draft](#how-gmails-composer-treats-a-draft) changes.

- Each file part carries `Content-Type` from the file's extension (with a `name` parameter),
  `Content-Disposition: attachment` with a `filename`, and base64 content.
- **A non-ASCII filename is an RFC 2047 encoded-word inside the quotes.** RFC 2231's
  `filename*` is ignored by Gmail, which stores a mangled ASCII fallback instead (observed:
  `Résumé — draft.md` became `R_sum_ _ draft.md`); the encoded-word form is what Gmail itself
  writes, and it is kept intact (observed).
- **25 MB total**, Gmail's attachment limit, checked from the files' sizes before anything is
  read or drafted (`ATTACHMENT_TOO_LARGE`, suggesting a Drive link instead).
- The draft is created by **upload** (`message/rfc822` media), not a base64url `raw` field,
  so a full 25 MB fits the API's request limit (observed: a 20 MB attachment drafted).
- Every path is checked before the draft is created; a bad one drafts nothing.

Verified: three files (text, a non-ASCII-named Markdown file, 300 KB of random bytes) round-
tripped through `gmail read` with their names and sizes, and the binary came back byte-
identical through `gmail download`. **Not verified:** a human sending the draft from the Gmail
UI — the composer is expected to keep attachments as it does for its own, but no send was made.

## Replies

`--reply-to <message-id>` or `--thread <thread-id>` makes the draft a reply as Gmail's Reply
button makes one.

### The message answered

- `--reply-to` names it. `--thread` resolves to the thread's latest message without the
  `DRAFT` label (a message id that is not the thread's own id resolves to its thread first,
  as `gmail read` does).
- **A draft is never a reply target.** `--reply-to <a draft's message id>` is
  `REPLY_TARGET_IS_DRAFT`, naming the thread's latest non-draft message and the exact command
  with it. A thread with no non-draft message is `NO_REPLY_TARGET`.
- Passing both: the message must be on that thread, else `VALIDATION_ERROR`.
- **The original is read whole from the API** (`messages.get`, `format=full`, and
  `messages.attachments.get` for a text part Gmail returns by reference) — never through
  `gmail read`'s capped view. A message without a `Message-ID` header is `MESSAGE_ID_MISSING`.
- A thread id is also the id of the thread's first message, so `--reply-to <thread-id>`
  answers the *first* message. `--help` says to use `--thread` for "the latest".

### Headers

- `In-Reply-To` = the original's `Message-ID`.
- `References` = the original's `References` (or, when it has none, its `In-Reply-To` if
  that is a single id), followed by its `Message-ID` — the RFC 5322 §3.6.4 rule.
- The API's `threadId` = the original's thread.
- Long headers are folded (RFC 5322, at whitespace, lines kept under 78 characters where a
  token allows). A non-ASCII subject or display name is RFC 2047 `B` encoded-words of at most
  75 characters each, split on character boundaries. Line endings are CRLF.

### Recipients and subject

| | Default |
| --- | --- |
| To | the original's `Reply-To`, else its `From`. When the original was sent by this account (its `From` is the account or one of its send-as aliases) and has no `Reply-To`, its `To` — as Gmail does |
| `--reply-all` | To also gets the original's To; Cc gets the original's Cc. The account's own addresses (the account plus its send-as aliases from `settings.sendAs.list`) and duplicates are removed |
| Subject | the original's, with `Re: ` added unless it already starts with `Re:` (any case, `Re[2]:` too) — never doubled |

`--to`, `--cc`, `--bcc` and `--subject` replace the defaults. If the alias lookup fails, only
the account's own address is removed and the response says so (`self_addresses:`), since an
alias may then still be in the list. An empty default To (an original addressed only to
oneself) is `VALIDATION_ERROR` asking for `--to`.

### The quote

Appended after the new text the way Gmail's composer writes it, inside the same single
`text/html` part:

```html
<br><div class="gmail_quote"><div dir="ltr" class="gmail_attr">On Mon, Dec 7, 2026 at 3:04 PM
Alice Example &lt;<a href="mailto:alice@example.com">alice@example.com</a>&gt; wrote:<br></div>
<blockquote class="gmail_quote" style="margin:0px 0px 0px 0.8ex;border-left:1px solid
rgb(204,204,204);padding-left:1ex">…the original…</blockquote></div>
```

- The attribution's date is the original's `Date` in this machine's zone (12-hour clock, as
  Gmail writes it); without a parseable date the line is `<name> <addr> wrote:`.
- **The original's HTML part** is quoted when it has one: the `<body>` content, with
  `<script>`/`<style>` blocks and comments removed. Its own blockquotes stay as they are, so
  **earlier quote levels nest, not flatten**.
- **A plain-text-only original** is escaped, its lines joined with `<br>`, indentation kept
  as in `--plain`, and its `>`-prefixed lines turned into nested `gmail_quote` blockquotes, one
  level per `>`.
- **Inline `cid:` images** in the quoted HTML are replaced by their `alt` text (nothing when
  there is none). Nothing from the original is re-attached.
- `--no-quote` sets every header above and appends nothing.

**Why still one `text/html` part, when Gmail's own replies are `multipart/alternative`:**
[How Gmail's composer treats a draft](#how-gmails-composer-treats-a-draft) — a draft that
offers a `text/plain` alternative lets the composer adopt the wrong part. A reply is the same
draft with a longer body, so it keeps the single part; Gmail writes the plain alternative
(with its own `> ` quoting) when the human sends. #153 asked for a `> `-prefixed plain part
too; it is not built, for this reason. **Not verified live**: how the composer displays the
quote of a draft created this way, and the plain alternative Gmail generates from it on send.

## Revising a draft

A revision used to be a second draft, which leaves a thread with two unsent drafts and the
wrong one can be sent. `--replace` and `--replace-existing` revise in place
(`users.drafts.update`).

### `--replace <draft-id>`

- The draft is read first (`drafts.get`). Not found → `DRAFT_NOT_FOUND`: the id is not a draft
  of this account (another account's draft is invisible to this one, so the error names
  `--account`). A **message id of a draft** is recognized and the error gives the draft id.
- A body is required (`--body` or `--body-file`): a replacement with no body would empty the
  draft.
- What it becomes:

  | Situation | Result |
  | --- | --- |
  | `--reply-to`/`--thread` given | a new reply to that message, built as above (defaults from the original); the message must be on the draft's thread |
  | the draft has `In-Reply-To` | a reply to the same message, re-read whole from the thread and re-quoted — the caller supplies only the new body. The quote follows the draft: one that had no `gmail_quote` stays unquoted |
  | no `In-Reply-To`, on a thread with a non-draft message (a draft made before this change) | **upgraded to a real reply** to the thread's latest non-draft message |
  | no `In-Reply-To`, alone on its thread | a plain replacement |
  | `In-Reply-To` names a message no longer on the thread | `ORIGINAL_NOT_FOUND`, with the `--reply-to` command for the latest message |

- To, Cc, Bcc and Subject default from **the draft being replaced** (the caller's last
  decision), except with `--reply-to`/`--thread`, which default them from the original.
  Flags override either way.
- Attachments are not carried over; the response lists any the old draft had that the new one
  does not (`dropped_attachments`).
- The draft keeps its id and its thread. **Gmail gives the updated draft a new message id**
  (the API replaces the draft's message); the response carries both `message_id` and
  `previous_message_id`. Not verified live.
- **Identical content is a no-op**: when the stored draft already has the same To, Cc, Bcc,
  Subject, `In-Reply-To`, `References`, HTML and attachment names and sizes, nothing is sent and
  the response is `action: unchanged`.

### `--replace-existing`

With `--reply-to` or `--thread` only. The account's drafts on the thread are read
(`drafts.list` paged and filtered by thread, then `drafts.get` for each):

| Drafts on the thread | Result |
| --- | --- |
| exactly one whose `In-Reply-To` is the target's `Message-ID` | replaced, as `--replace` with that id |
| none replying to it, none without `In-Reply-To` | a new draft; the response says no draft was found |
| several replying to it | `DRAFT_AMBIGUOUS` — nothing written; each listed (draft id, date, first words of its new text, never the quote) with the ready `--replace <draft-id>` command |
| none replying to it, but some with no `In-Reply-To` (made before this change) | `DRAFT_CANDIDATES` — nothing written; each listed with the `--replace` command, which upgrades it to a real reply, and the command without `--replace-existing` for a separate draft |

A draft that replies to a *different* message is never touched or listed. A draft the tool
cannot show is a reply to the same message is never replaced silently.

## Body rendering

The `--body` / `--body-file` value is **markdown**, rendered to the `text/html` part with
GitHub-flavored markdown semantics and these settings:

- **GFM on** — tables, fenced code blocks, strikethrough, autolinked URLs.
- **`breaks: true`** — a single newline inside a paragraph becomes `<br>`, not a space.
  Email bodies carry meaningful single-line breaks (signature blocks, addresses, lists of
  values); collapsing them would silently reflow content the author laid out.
- **Blank-line-separated blocks become `<p>` paragraphs**, which is what lets a client
  reflow prose to the reader's window width.
- **Raw HTML in the body passes through.** The body's author is the sender, not an untrusted
  party, so no sanitization step is imposed.
- The rendered fragment is wrapped in a minimal `<html><body>…</body></html>` document.

Because `breaks: true` honors every newline, **the body must not be hard-wrapped**: write
each paragraph as one long line and let the recipient's client wrap it. `--help` states this
explicitly, since a pre-wrapped body reproduces exactly the ragged-column defect this
structure exists to prevent.

### Literal-text mode

`--plain` turns markdown interpretation off. It is for bodies where `*`, `_`, `#`, or
backticks must reach the reader as typed — pasted configuration, legal text, identifiers,
anything the author did not intend as markup.

It changes **how the body is interpreted, never the message structure**: the draft is still a
single `text/html` part. Sending `text/plain` — the obvious-looking implementation of a
"plain" flag — is the original defect this command's structure exists to avoid, and adding a
`text/plain` alternative alongside the HTML reopens the composer coin flip. Neither is
permitted.

The HTML is built structurally rather than through the markdown renderer:

- `&`, `<`, `>` are escaped, so markup in the body is displayed rather than rendered.
- **Block semantics match the markdown path** — a blank line starts a `<p>`, a single newline
  is a `<br>`. `--plain` should change what the characters *mean*, not where the text sits.
- **Indentation and column alignment are preserved.** HTML collapses runs of whitespace, which
  would destroy exactly the aligned text this mode exists to carry. Leading spaces become
  `&nbsp;`; an internal run keeps one real space — a wrap point, so the line still reflows —
  and pads the remainder. Tabs expand to four spaces first. This mirrors what Gmail itself does
  converting plain text to HTML, and is **verified end to end**: through a real send the
  entities arrive as literal U+00A0, and Gmail's own generated `text/plain` alternative turns
  them back into ordinary spaces with the alignment intact.
- Blocks that are entirely whitespace are dropped; an empty body yields an empty document.

## Display Rules

A single flat object, in order: `action`, `account`, `draft_id`, `message_id`, then
`previous_message_id` (replaced), `replied_to` (a reply: the message id answered),
`thread_id` (when on a thread), `to`, `subject`, `cc`, and `existing` (with
`--replace-existing`: `none found` when it created one).

- `action` is `created`, `replaced` or `unchanged` (until 2026-12 it was `drafted`; renamed to
  the house vocabulary with the rest of this change).
- `draft_id` and `message_id` are first-class and never truncated
  ([principles.md#ids-are-first-class](../principles.md#ids-are-first-class)) — `draft_id` is
  the handle for `--replace`.
- `cc` present only when there is one; `subject` falls back to `(no subject)` when empty.
- `self_addresses: account only (…)` when the alias lookup failed in a reply.
- With `--attach`, an `attachments[N]{name,size_bytes,mime_type}` list follows the object;
  after a replacement that lost attachments, `dropped_attachments[N]{name}`.

The MIME structure is an implementation detail of the message, not of the response.

### help[] suggestions

Every write hint carries `--account <the account>` (writes need it when 2+ accounts exist).

- Always: the draft is saved and **NOT sent** — review and send it from the Gmail UI.
- `created`: ``Run `gws-axi gmail draft --replace <id> --body-file <path> --account <a>` to revise
  it in place`` (the real draft id); after a reply also ``Run `gws-axi gmail read <message-id>
  --message-only` …`` to check what was staged and ``Run `gws-axi gmail drafts --thread <thread>` …``
  to list the thread's drafts. With `--replace-existing` and nothing found, the revise line says
  no earlier draft was found.
- `replaced` / `unchanged`: the read hint only.
- `DRAFT_AMBIGUOUS` / `DRAFT_CANDIDATES`: one ready command per candidate — the caller's own
  arguments with `--replace-existing` swapped for `--replace <draft-id>` (an inline `--body`
  longer than 80 characters is shown as `--body-file <path>`).
- `REPLY_TARGET_IS_DRAFT`: the same command with the latest non-draft message's id.
  `NO_REPLY_TARGET`: `gmail read <thread>` and the non-reply form.

## Errors

- `--to` empty or absent on a new message → `VALIDATION_ERROR` with a usage suggestion.
- `--body` and `--body-file` together → `VALIDATION_ERROR`.
- `--body-file` unreadable → `VALIDATION_ERROR` naming the path.
- `--reply-all`/`--no-quote` without a reply, `--replace-existing` without `--reply-to`/`--thread`
  or with `--replace`, `--replace` without a body, a reply target on another thread →
  `VALIDATION_ERROR`.
- `REPLY_TARGET_IS_DRAFT`, `NO_REPLY_TARGET`, `MESSAGE_NOT_FOUND`, `MESSAGE_ID_MISSING`,
  `DRAFT_NOT_FOUND`, `ORIGINAL_NOT_FOUND`, `DRAFT_AMBIGUOUS`, `DRAFT_CANDIDATES` — above.
- An `--attach` path missing → `LOCAL_FILE_NOT_FOUND`; a directory → `LOCAL_PATH_NOT_FILE`;
  attachments over 25 MB in total → `ATTACHMENT_TOO_LARGE`. Nothing is drafted in any case.
- Google failures via `translateGoogleError`
  ([principles.md#structured-errors-to-stdout](../principles.md#structured-errors-to-stdout)).
- `ACCOUNT_REQUIRED` (2+ accounts, no `--account`): the first suggestion is the caller's whole
  command with `--account <default>` added, then `gws-axi auth accounts` to list them.

## Out of scope

- **Sending** — permanently, by design. See
  [principles.md#gmail-send-out-of-scope-by-design](../principles.md#gmail-send-out-of-scope-by-design).
- **Inline images / `cid:` references** — attachments are files only; images embedded in the
  body are deferred. A quoted original's `cid:` images become their alt text.
- **Forwarding** — a forward with the original attached or inlined is not built.
- **Attachments over 25 MB** — Gmail's own limit; share a Drive link instead.

## Principles

**Inherited:**

- [gmail-send-out-of-scope-by-design](../principles.md#gmail-send-out-of-scope-by-design) — this
  command exists because sending doesn't; the human-in-the-loop send is what makes the draft's
  wire form final.
- [write-protection-requires-explicit-account](../principles.md#write-protection-requires-explicit-account)
  — `mutation: true`; explicit `--account` required with 2+ accounts.
- [ids-are-first-class](../principles.md#ids-are-first-class) — `draft_id` is the handle for the
  follow-up edit/delete.
- [minimal-default-schemas](../principles.md#minimal-default-schemas) — the response carries only
  what's needed to find and act on the new draft.
- [composed-output-is-wire-final](../principles.md#composed-output-is-wire-final) — originated
  here and promoted once `chat send` needed the same rule. For a draft, the intermediate step is
  the compose window: the human's review reads as a safety check, which makes it tempting to
  treat anything the composer displays correctly as correct. The recipient sees whatever the send
  path produced from the draft, so the draft's wire form is what this command answers for.
