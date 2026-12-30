---
status: in-progress
depends: [chat-read, chat-write]
specs:
  - specs/commands/chat-invites.md
  - specs/architecture.md
  - specs/api/conventions.md
---

# Plan: Chat invitations — `chat invites` and `chat join`

## Scope

Let an account see the Chat spaces it has been invited to and accept an invitation without a
browser. The motivating case is a bot signed in as its own Google account: people invite it to
spaces, and today it can neither see nor join them.

**In scope:**

- `chat invites` — pending invitations, built from invitation mail in the account's Gmail and
  checked against Chat's membership state.
- `chat join <space>` — self-membership `members.create`, before-read, read-back, idempotent.
- The `chat.memberships` scope as an `ADDITIONAL_SCOPES` entry, a pre-call grant check on
  `join`, doctor's per-scope line.
- Help text, README, design doc, `.claude/CLAUDE.md` status.

**Out of scope:**

- Declining: Google documents no call for it.
- Leaving a space, adding or removing other people.
- Direct-message and group-chat message requests: the API does not expose them.

## Implements

- `specs/commands/chat-invites.md` — all of it.
- `specs/architecture.md` — the `chat.memberships` scope line.
- `specs/api/conventions.md` — `chat invites --since` as a range flag.

## Approach

1. Scope: add `chat.memberships` to `ADDITIONAL_SCOPE_INFO` (service `chat`, capability "join
   chat spaces"), keeping `chat.memberships.readonly`.
2. `src/commands/chat/invites.ts`: Gmail search (`from:chat-noreply@google.com "invited you to
   join"`, `after:` the window), every page; parse each message's text part (inviter, space
   name) and HTML part (space id from the `/room/` link) with pure functions; dedupe by space;
   `members.get` per space through a small pool; `spaces.get` for the name where served.
3. `src/commands/chat/join.ts`: grant check, before-read, `members.create`, read-back, the
   error codes in the spec.
4. Register both in `src/commands/chat.ts` (`invites` read, `join` mutation) and the help index.
5. Tests: parser units; handler tests against a real googleapis client with a stubbed
   `fetchImplementation` (as `send-attachments.handler.test.ts` does) for list with results,
   empty, Gmail pagination, missing scope, join success, already joined, not invited, still
   invited after the write; dispatcher test for `ACCOUNT_REQUIRED` with two accounts.

### Live checks — for the owner, before merge

The builder could read live state only. Never accept, join or decline while building. These
need a real, fresh invitation and are the owner's to run:

1. Invite a signed-in test account (auto-accept off, or from outside its organization) to a
   space. Run `gws-axi chat invites --account <it>` — expect the space listed. Note whether its
   state is `invited` (Chat shows a pending membership) or `unconfirmed` (Chat hides the space);
   record the answer in the spec's upstream table.
2. `gws-axi auth login --account <it>` to grant `chat.memberships`, then
   `gws-axi chat join <space> --account <it>`. Expect `action: joined`. If it returns
   `JOIN_INCOMPLETE` or `NOT_INVITED`, self-membership does not accept an invitation: amend the
   spec's unverified row and take `join` out before merge.
3. Run the same `join` again — expect `action: already_joined`.

## Validation

- [x] `bun run typecheck`, `bun run lint`, `bun run format:check`, `bun run test` pass.
- [x] `flag-declarations.test.ts` passes with the new help text.
- [x] Read-only live run of `chat invites` against a signed-in account with invitation mail.
- [ ] Owner's live checks 1–3 above.

## Risks / unknowns

- Self-membership `members.create` accepting an invitation is undocumented. The read-back makes
  a wrong guess visible (`JOIN_INCOMPLETE`) instead of reporting success.
- The invitation mail's wording is Google's and can change; a changed mail shows up as
  `unreadable: N`, not as an empty list.

## Notes

## Follow-ups
