---
status: accepted
date: 2026-09-29
supersedes: []
superseded_by:
governs:
  - specs/architecture.md
  - specs/commands/chat-read.md
---

# 0004: Chat messages use the one broad `chat.messages` scope

Written after the fact, on 2026-12-25, from `specs/architecture.md` (§ Scope model),
`plans/chat-read.md` and the body of PR 72, which merged on 2026-09-29. Decided by the project
owner.

## Question

Which scope should Chat message access use: the single broad `chat.messages`, or a narrow
read-only scope paired with a narrow create scope?

## Constraints

- `chat.messages` is restricted, and so is its read-only variant, so the narrow path does not
  avoid the restricted tier.
- Message sends were planned for the same service, so a read-only grant would need a second
  re-consent when they arrived.
- `gmail.modify` already sets the precedent: a send-capable token whose boundary is held in
  code.

## Options

### A: One broad `chat.messages` grant

- **Buys:** One consent line, and later message writes need no second re-consent. The same
  pattern as every other service.
- **Costs:** The token can also edit and delete the account's messages, which no command does;
  that boundary is held in code, not by the scope.

### B: `chat.messages.readonly` plus `chat.messages.create`

- **Buys:** The token can only read and create, so edit and delete are ruled out by the grant.
- **Costs:** Two consent lines, still restricted, and a narrower grant to widen again when a
  new message write arrives.

## Choice

A. The narrow scope buys no lighter verification tier, and one grant now avoids a second
re-consent for every account later. The cost we accept is a grant wider than the command
surface, so edit and delete stay out by code, as `gmail send` does, and anything added to Chat
later inherits that capability without a consent prompt to mark the moment. Spaces and
memberships stay read-only scopes because no command creates a conversation or changes its
members.

- B lost because it costs an extra consent line and a future re-consent while staying
  restricted.

## Revisit if

- Google classifies a narrow message scope below restricted.
- A command that edits or deletes messages is proposed, so the code boundary would need a
  deliberate decision.
