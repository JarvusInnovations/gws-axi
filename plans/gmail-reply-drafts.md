---
status: in-progress
depends: [gmail-draft-html-only, gmail-attach-and-delivery-fields]
specs:
  - specs/commands/gmail-draft.md
  - specs/commands/gmail-drafts.md
  - specs/commands/gmail-read.md
issues: [153]
---

# Plan: real reply drafts, revise-in-place, thread drafts listing

## Scope

**In:**

- `gmail draft --reply-to <message-id>`: `In-Reply-To`/`References`, thread, To/Subject
  defaults, `--reply-all` minus own addresses, the quoted original Gmail-style (read whole
  from the API), `--no-quote`.
- **Breaking:** `gmail draft --thread <id>` becomes a real reply to the thread's latest
  non-draft message. Nothing can file a message on a thread without reply headers any more.
- `--replace <draft-id>` (`drafts.update`) and `--replace-existing`; `action:` becomes
  `created` / `replaced` / `unchanged` (was `drafted`).
- `gmail drafts --thread <id>`.
- Hints: every output of the touched commands (draft, drafts, read; ACCOUNT_REQUIRED from the
  gmail dispatcher carries the caller's whole command).

**Out:** a `text/plain` alternative (the composer coin flip — spec § Replies), forwarding,
sending, `drafts delete`.

## Implements

- `specs/commands/gmail-draft.md` — Flags, Replies, Revising a draft, Display Rules, Errors.
- `specs/commands/gmail-drafts.md` — new.
- `specs/commands/gmail-read.md` — help[] suggestions.

## Approach

- `src/commands/gmail/reply.ts` holds the logic (target resolution, whole read, headers,
  recipients, quote); `src/commands/gmail/thread-drafts.ts` the draft lookup and matching;
  `draft.ts` parses, calls and renders.
- `compose.ts` gains header folding, chunked RFC 2047 words, address formatting, and the
  `In-Reply-To`/`References` headers; the body stays one `text/html` part.
- Idempotence compares the stored draft's headers, HTML and attachments with what would be
  written.

## Validation

- [ ] Reply headers with and without `References`; `Re:` once; non-ASCII subject and names
      encoded and folded.
- [ ] Recipients: From, Reply-To, own-message, `--reply-all` minus self and aliases, overrides.
- [ ] Quote: HTML, plain-only, HTML-only, nested quotes kept, a 100,000-character original
      quoted to its end, `cid:` images → alt text, `--no-quote`.
- [ ] A draft target refused naming the latest non-draft message; `--thread` replies to the
      latest non-draft message; a thread of drafts only refused.
- [ ] `--replace`: reply re-quoted from `In-Reply-To`, legacy draft upgraded, standalone draft
      replaced, unchanged content is a no-op, wrong id refused, message id of a draft
      recognized.
- [ ] `--replace-existing`: one → replaced, none → created, several → refused with commands,
      legacy → candidates.
- [ ] `gmail drafts --thread`: rows, empty, hints.
- [ ] Hints pinned by tests: created, replaced, several, refused target, truncated read,
      ACCOUNT_REQUIRED.
- [ ] `bun run lint`, `format:check`, `typecheck`, `build`, `test` pass.
- [ ] **Live**: a reply draft opens in Gmail's composer with the quote collapsed as for its own
      replies, and the sent message threads in another client.

## Risks / unknowns

- How Gmail's composer shows and sends a quote we wrote (it normally builds its own). Not
  verifiable without a real mailbox.
- `drafts.update` assigns a new message id — documented API behavior, not observed here.
