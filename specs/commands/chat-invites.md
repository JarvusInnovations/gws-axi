# Command group: chat invitations (`invites`, `join`)

## Summary

An account that someone invites to a Google Chat space gets a pending membership it cannot see
from `chat spaces`, and until now could only accept in a browser. `chat invites` lists the
invitations the account has been sent; `chat join` joins a space, which accepts a pending
invitation.

`invites` is a **read**. `join` is a **write**: the space's members see the account arrive.

## Upstream behavior relied on

Google's Chat API reference (discovery revision 20261217, read 2026-12-30):
[`spaces.members`](https://developers.google.com/workspace/chat/api/reference/rest/v1/spaces.members),
[`spaces.members.list`](https://developers.google.com/workspace/chat/api/reference/rest/v1/spaces.members/list),
[`spaces.members.get`](https://developers.google.com/workspace/chat/api/reference/rest/v1/spaces.members/get),
[`spaces.members.create`](https://developers.google.com/workspace/chat/api/reference/rest/v1/spaces.members/create),
[`spaces.list`](https://developers.google.com/workspace/chat/api/reference/rest/v1/spaces/list),
[`spaces.search`](https://developers.google.com/workspace/chat/api/reference/rest/v1/spaces/search),
[Invite or add a user to a space](https://developers.google.com/workspace/chat/create-members).

| Fact | Status |
| --- | --- |
| A membership's `state` is `JOINED`, `INVITED` ("invited to join the space, but hasn't joined it") or `NOT_A_MEMBER` ("doesn't belong to the space and doesn't have a pending invitation") | Documented (`spaces.members`) |
| **No call lists the spaces the caller is invited to.** `spaces.list` "lists spaces the caller is a member of"; `spaces.search` without admin access is "limited to spaces where the calling user is a joined member"; `members.list` takes one space at a time (its `showInvited` lists *other* people's pending invitations in a space the caller can already read) | Documented |
| A space the account was invited to and has not joined is absent from `spaces.list`, and `spaces.get`, `members.get` and `members.list` on it answer `403 PERMISSION_DENIED` | **Observed 2026-12-30** for invitations whose notification mail is years old; whether a *fresh* pending invitation answers the same way, or `members.get` returns `state: INVITED`, is **unverified** |
| `members.get` takes the account's email in place of the member id (`spaces/{space}/members/{email}`); `members/me` is refused (`400`) | Documented (email alias); **observed** (`me`) |
| Google mails each invitee from `chat-noreply@google.com`. Current form: subject "*Name* invited you to join a space on Google Chat"; the plain text part reads "*Name* (*email*) invited you to join the following space on Google Chat:", then a one-letter avatar line, then the space name; the HTML part links `https://chat.google.com/preview/room/{space}` | **Observed 2026-12-30** |
| An older form (2021): subject `Conversation with "<space>" - Invitation to join`, text "*Name* <*email*> has invited you to join the following Google Chat room:" then the space name | **Observed** |
| The mail goes only to people whose Chat email notifications are on, and stays in the mailbox until someone deletes it | Inferred from the mail's own footer ("Unsubscribe from these emails by changing your email reminder preferences") |
| `members.create` under user auth needs `chat.memberships` (or `chat.memberships.app`, for the calling app; `chat.import`) — `chat.memberships.readonly` does not cover it | Documented |
| `members.create` "creates a membership for the calling Chat app, a user, or a Google Group"; a member whose auto-accept is off is invited and "must accept the space invitation before joining" | Documented |
| **No documented call accepts or declines an invitation.** The reference says an invitee must accept and never says how through the API | Documented by omission |
| `members.create` with `member.name` = the account's own `users/{id}` turns the account's pending invitation into `JOINED` | **Unverified — the basis of `chat join`.** Third-party Chat clients use the same self-membership request to join ([one bridge's notes](https://github.com/Deniel9204/mautrix-googlechat/issues/36)); not tried against a live invitation |
| Direct-message and group-chat message requests | Not exposed: `spaces.list` omits group chats and DMs "until the first message is sent", and there is no request listing. Google's "sent you a message on Google Chat" mail is an unread-message reminder, not an invitation |

## `chat invites`

```
gws-axi chat invites [--since <when>] [--limit <n>] [--account <email>]
```

- **Source.** Chat has no listing of the caller's invitations, so the list is built from the
  invitation mail in the account's own Gmail: messages from `chat-noreply@google.com`
  containing "invited you to join", newest first, every page in the window. Not a call to
  `spaces.list` per space, because an invited space is absent from it; not admin
  `spaces.search`, because it needs a Workspace administrator and a `chat.admin.*` scope.
- **Window.** `--since` takes what `chat messages --since` takes; the default is `-30d`, and the
  resolved start is echoed as `window:`. Older invitations are not dropped silently: the
  response says the window and how to widen it.
- **One row per space.** Several mails for one space keep the newest, which names who invited
  and when.
- **Each space is checked against Chat** with `members.get` on the account's own membership:
  - `JOINED` — not pending; left out of the list and counted as `already_joined: N`.
  - `NOT_A_MEMBER` — the invitation was withdrawn; left out, counted as `withdrawn: N`.
  - `INVITED` — listed, `state: invited`.
  - `403` / `404` — listed, `state: unconfirmed`: Chat hides a space from an account that is
    not in it, so a pending invitation and a withdrawn or expired one look the same from here.
  - Anything else — listed, `state: unknown (<CODE>)`. Never rendered as pending or as gone.
- **Name.** The space's own name when `spaces.get` serves it, else the name from the mail.
  `invited_by` is the inviter as the mail names them, `Name <email>`.
- `--limit` (default 20, max 100) caps the rows shown, after the check.
- A mail that names no space id is counted as `unreadable: N` with a note, never dropped
  silently.

```
account: bot@example.com
window: since 2026-11-30T00:00:00-05:00 (invitation mail in Gmail)
count: 2 of 2
invites[2]{space,name,invited_by,invited,state}:
  AAAAxyz,Project Team,Alex Doe <alex@example.com>,2026-12-29T09:07:21-05:00,unconfirmed
  AAAAabc,Release Notes,Sam Roe <sam@example.com>,2026-12-20T16:40:02-05:00,invited
already_joined: 1
note: Built from invitation mail, since Chat lists no invitations. An invitation whose mail was deleted, or sent with Chat email notifications off, is missing. unconfirmed = Chat will not show this account the space: the invitation is pending, or was withdrawn.
help[2]:
  Run `gws-axi chat join AAAAxyz --account bot@example.com` to accept the invitation to Project Team
  Run `gws-axi chat join AAAAabc --account bot@example.com` to accept the invitation to Release Notes
```

Empty: `invites: no chat invitation mail since <date>`, with help to widen `--since` (when the
window is under a year) and to run
`chat join <space>` when the id is known from elsewhere (a Chat link). With only joined or
withdrawn ones: `invites: none pending (N already joined)`.

Scopes: Gmail's `gmail.modify` (read) and `chat.memberships.readonly` for the check; neither is
new.

## `chat join`

```
gws-axi chat join <space> [--account <email>]
```

- `<space>` — an id, `spaces/{id}`, or a Chat URL, including the invitation mail's
  `chat.google.com/preview/room/{id}` link ([chat-read.md § Addressing a
  conversation](chat-read.md#addressing-a-conversation)). No `--with`: a direct message is not
  joined.
- **The stored grant is checked for `chat.memberships` before any call.** Without it:
  `SCOPE_MISSING`, the re-consent commands, and "nothing was changed".
- **Before.** `members.get` on the account's own membership. `JOINED` → `action:
  already_joined`, exit 0, no write. `INVITED`, `NOT_A_MEMBER`, `403` or `404` go on to the
  write: a space Chat hides may still hold the account's invitation.
- **The write** is `members.create` on the space with `member: {name: users/<id>, type: HUMAN}`,
  the id from the account's stored profile (`users/<email>` when the profile has none).
  - `409 ALREADY_EXISTS` is read back like a success.
  - `403` / `404` → `NOT_INVITED`: the account has no invitation it can accept and the space is
    not open to it, or the space does not exist. Nothing changed. Help: `chat invites`, and ask a
    space manager to invite the account again.
  - No answer or a `5xx` → `JOIN_UNCONFIRMED` (the request may have landed), whose help is the
    read that settles it and the same command to retry, which is safe because `join` is
    idempotent.
- **After.** `members.get` again. `JOINED` → `action: joined` (or `already_joined` after a
  `409`). `INVITED` → `JOIN_INCOMPLETE`, exit 1: Chat took the request and the membership is
  still pending — the case the unverified row above would produce if self-membership does not
  accept. A read-back that fails → `JOIN_UNCONFIRMED`.
- **No gate beyond the account rule.** Joining a space the account was invited to is what the
  command is for, and it can be undone in Chat by leaving. `mutation: true`, so it needs
  `--account` with 2+ accounts. No `--dry-run`: no chat write has one, and the before-read
  already shows the state.
- **No `decline`.** Google documents no call that declines an invitation; declining is done in
  Chat. No `leave` either — deleting the account's own membership is a separate change.

```
account: bot@example.com
action: joined
space{id,type,name}: AAAAxyz,space,Project Team
membership{state,role}: joined,member
was: invited
help[2]:
  Run `gws-axi chat messages AAAAxyz` to read it
  gws-axi has no leave command: leave the space in Chat to undo this
```

`was` is the state before (`invited`, `not_a_member`, or `not visible` for a `403`/`404`).

Why `join` and not `invites accept`: Chat's verb, and the command's real reach. The same request
joins a space the account was never invited to but may join (a space open to its organization),
so naming it for invitations would describe only half of what it does. Every other chat write is
a bare verb (`send`, `react`, `mark-read`).

## Errors

| Code | When | Suggestions lead with |
| --- | --- | --- |
| `SCOPE_MISSING` | `join` without `chat.memberships` in the stored grant; `invites` without Gmail or `chat.memberships.readonly` | `auth login --account <email> --no-wait` |
| `NOT_INVITED` | `join`: Chat refused the membership (`403`/`404`) | `chat invites` |
| `JOIN_INCOMPLETE` | `join`: the membership is still `INVITED` after the write | Accept in Chat; report it |
| `JOIN_UNCONFIRMED` | `join`: no answer, a `5xx`, or the read-back failed | `chat members <space>` to check, then the same command |
| `ACCOUNT_REQUIRED` | `join` with 2+ accounts and no `--account` | The command with `--account` |
| `VALIDATION_ERROR` | Bad `<space>`, `--since`, `--limit`, or an unknown flag | Usage |

## Doctor

`chat.memberships` is an `ADDITIONAL_SCOPES` entry (service `chat`, capability "join chat
spaces"), so `doctor` reports an account without it as failing with the re-auth command. It
sits beside `chat.memberships.readonly` rather than replacing it: an account signed in before
this release keeps listing members, and doctor's failing line names the one capability it lacks.

## Principles

**Inherited:**

- [write-protection-requires-explicit-account](../principles.md#write-protection-requires-explicit-account)
  — `join` is `mutation: true`.
- Reads fail closed — a state Chat would not give is `unknown (<CODE>)` or `unconfirmed`, never
  pending or joined.
- Mutations prove what happened — `join` reports the state it read back, not the request.
- Idempotent mutations (AXI §6) — joining a joined space is a reported no-op.
