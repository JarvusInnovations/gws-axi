---
status: accepted
date: 2026-06-10
supersedes: []
superseded_by:
governs:
  - specs/principles.md#gmail-send-out-of-scope-by-design
  - specs/commands/gmail-draft.md
---

# 0003: Do not build `gmail send`; agents draft and a person sends

Written after the fact, on 2026-12-25, from the `gmail-send-out-of-scope-by-design` principle
and the body of PR 14, which merged on 2026-06-10. Decided by the project owner.

## Question

Should the Gmail write surface include sending mail, or stop at drafts?

## Constraints

- No Gmail OAuth scope grants drafting and label edits while withholding send: `gmail.compose`
  and `gmail.modify` both allow sending. A scope cannot draw the line.
- The intended safety boundary is "the agent composes, a person sends". Gmail has a draft for
  that person to review and release.

## Options

### A: Implement `send`

- **Buys:** An agent can finish an email task end to end.
- **Costs:** An agent can send mail unsupervised, and nothing between the agent and the
  recipient catches a mistake.

### B: Leave `send` out, enforced in code, and point the caller at `draft`

- **Buys:** Every message an agent writes passes a person before it leaves. The refusal names
  the working alternative.
- **Costs:** The boundary is a code decision, not a security control: the stored token can
  still send, so it guards against accidental sends, not a determined one.

## Choice

B. The boundary that matters is a person reviewing before mail goes out, and since no scope
can hold it, the code holds it. The cost we accept is that the token stays send-capable, so
this protects against accidents, not against an agent that goes around the CLI.

- A lost because it removes the review step that the boundary exists for.

This is a rule about Gmail, where a draft exists to stop at. Chat sends because it has no
draft; that is reasoned in `specs/commands/chat-send.md` and is not a reason to align the two.

## Revisit if

- Google offers a scope that allows drafting without sending (then the boundary can move into
  the scope, but `send` still stays out).
- The project owner decides an unsupervised send path is wanted, with its own safeguards.
