---
status: done
depends: [chat-read, chat-write]
specs:
  - specs/commands/chat-invites.md
  - specs/commands/chat-read.md
  - specs/architecture.md
  - specs/api/conventions.md
pr: 174
---

# Plan: Chat invitations — `chat invites`

## Scope

Let an account see the Chat spaces it has been invited to, and how to accept each. The
motivating case is a bot signed in as its own Google account: people invite it to spaces, and
it could not see them.

**In scope:**

- `chat invites` — pending invitations, built from invitation mail in the account's Gmail,
  checked against Chat's membership state, each with the link that opens it for acceptance.
- Pointers to it where an invited space would otherwise be a dead end: `chat spaces` list and
  empty views, and the `SPACE_NOT_FOUND` error.
- Help text, README, design doc, `.claude/CLAUDE.md` status.

**Out of scope:**

- Accepting or declining through the API: Google offers no call for either (see Notes).
- Direct-message and group-chat message requests: the API does not expose them.

## Implements

- `specs/commands/chat-invites.md` — all of it.
- `specs/commands/chat-read.md` — the `chat spaces` pointer and the `SPACE_NOT_FOUND` suggestion.
- `specs/architecture.md` — the line on why memberships stay read-only.
- `specs/api/conventions.md` — `chat invites --since` as a range flag.

## Approach

1. `src/commands/chat/invites.ts`: Gmail search (`from:chat-noreply@google.com "invited you to
   join"`, `after:` the window), every page; parse each message's text part (inviter, space
   name) and HTML part (space id from the `/room/` link) with pure functions; keep the earliest
   mail per space not sent by the account itself; `members.get` per space through a small pool;
   `spaces.get` for the name where served; a `link` column.
2. Register it in `src/commands/chat.ts` as a read.
3. `invitesHint` in `shared.ts`, used by `chatError`'s `SPACE_NOT_FOUND` and by `chat spaces`'
   empty view; a list-view help line in `spaces.ts`.
4. Tests: parser units; handler tests against a real googleapis client with a stubbed
   `fetchImplementation` for list with results, self-sent mail ignored, empty, none pending,
   Gmail pagination, `--limit`, an unreadable mail, a missing scope; the `chat spaces` and
   `SPACE_NOT_FOUND` pointers.

## Validation

- [x] `bun run typecheck`, `bun run lint`, `bun run format:check`, `bun run test`, `bun run build`
      pass.
- [x] `flag-declarations.test.ts` passes with the new help text.
- [x] Read-only live runs of `chat invites` against signed-in accounts (results, already
      joined, empty, and a fresh pending invitation listed as `unconfirmed` with the inviter
      named correctly after a self-issued duplicate mail).
- [x] Owner's live check of accepting through the API (see Notes).

## Risks / unknowns

- The invitation mail's wording is Google's and can change; a changed mail shows up as
  `unreadable: N`, not as an empty list.

## Notes

- The first version of this branch also shipped `chat join` (a self-membership
  `members.create`) and requested `chat.memberships` for it, on the unverified premise that the
  request accepts a pending invitation. The owner's live check on 2026-12-30, against a fresh
  invitation from a re-consented account, disproved it: the create answered `200` with
  `state: INVITED`, re-issuing the invitation (Google mailed the invitee a second invitation
  naming the invitee as inviter), and the space stayed `403`. `join` and the scope were removed
  before merge, so no account is asked to re-consent. The same check showed a fresh pending
  invitation is a `403` to its invitee, never `state: INVITED`.
- The duplicate mail exposed a bug: `invites` named the invitee as its own inviter with the later
  time. It now keeps the earliest mail per space not sent by the account itself.
- The home view lists no chat commands, so it carries no pointer to `invites`.
- The `chat spaces` pointer always names `--account`: the handler receives only the resolved
  account, and the line runs as printed either way.

## Follow-ups

None.
