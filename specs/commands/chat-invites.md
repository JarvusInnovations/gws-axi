# Command: `chat invites`

## Summary

An account that someone invites to a Google Chat space gets a pending invitation it cannot see
from `chat spaces`. `chat invites` lists the invitations the account has been sent, each with
the link that opens it in Google Chat for acceptance. It is a **read**.

Google's Chat API can neither list an account's invitations nor accept one, so gws-axi has no
accept command. Accepting is done in a browser, signed in as the account.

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
| A space the account is invited to and has not joined is absent from `spaces.list`, and `spaces.get`, `members.get` (by email or by id) and `members.list` on it answer `403 PERMISSION_DENIED` — never `state: INVITED` | **Observed 2026-12-30** against a fresh invitation, and against years-old ones |
| `members.get` takes the account's email in place of the member id (`spaces/{space}/members/{email}`); `members/me` is refused (`400`) | Documented (email alias); **observed** (`me`) |
| **No call accepts or declines an invitation.** The reference says a member with auto-accept off "must accept the space invitation before joining" and offers no way to do it | Documented by omission |
| `members.create` by the invitee with `member.name` = its own `users/{id}` answers `200` with `state: INVITED`: it re-issues the invitation, and Google mails the invitee a second invitation that names the invitee as the inviter. The space stays hidden (`403`) afterwards | **Observed 2026-12-30** against a fresh invitation |
| Google mails each invitee from `chat-noreply@google.com`. Current form: subject "*Name* invited you to join a space on Google Chat"; the plain text part reads "*Name* (*email*) invited you to join the following space on Google Chat:", then a one-letter avatar line, then the space name; the HTML part links `https://chat.google.com/preview/room/{space}` | **Observed 2026-12-30** |
| An older form (2021): text "*Name* <*email*> has invited you to join the following Google Chat room:", or "*Name* has invited you…" with no address, then the space name | **Observed** |
| The mail goes only to people whose Chat email notifications are on, and stays until someone deletes it | Inferred from the mail's footer ("Unsubscribe from these emails by changing your email reminder preferences") |
| Direct-message and group-chat message requests | Not exposed: `spaces.list` omits group chats and DMs "until the first message is sent", and there is no request listing. Google's "sent you a message on Google Chat" mail is an unread-message reminder, not an invitation |

## Invocation

```
gws-axi chat invites [--since <when>] [--limit <n>] [--account <email>]
```

## Behavior

- **Source.** The invitation mail in the account's own Gmail: messages from
  `chat-noreply@google.com` containing "invited you to join", every page in the window, up to
  500 mails (past that the response says so). Not a check of `spaces.list`, because an invited
  space is absent from it; not admin `spaces.search`, because it needs a Workspace administrator
  and a `chat.admin.*` scope.
- **Window.** `--since` takes what `chat messages --since` takes; the default is `-30d`, and the
  resolved start is echoed as `window:`.
- **One row per space: the earliest mail not sent by the account itself.** It names who first
  invited the account and when. Mail naming the account as its own inviter is ignored: it is
  what a self-membership request produces (above), not an invitation from anyone.
- **Each space is checked against Chat** with `members.get` on the account's own membership:
  - `JOINED` — not pending; left out and counted as `already_joined: N`.
  - `NOT_A_MEMBER` — the invitation was withdrawn; left out, counted as `withdrawn: N`.
  - `403` / `404` — listed, `state: unconfirmed`. This is how a pending invitation looks to its
    invitee; a withdrawn or expired one looks the same.
  - `INVITED` — listed, `state: invited`. Not observed; kept in case Chat starts showing it.
  - A scope, API or token failure fails the whole read. Anything else — listed,
    `state: unknown (<CODE>)`. Never rendered as pending or as gone.
- **Name.** The space's own name when `spaces.get` serves it, else the name from the mail.
  `invited_by` is the inviter as the mail names them: `Name <email>`, or the name alone.
- **Link.** `https://chat.google.com/preview/room/{space}` — the mail's link without its
  tracking parameters. Opened signed in as the account, it shows the space with a Join button.
- `--limit` (default 20, max 100) caps the rows shown, after the check.
- A mail that names no space id is counted as `unreadable: N` with a note, never dropped
  silently.

## Output

```
account: bot@example.com
window: since 2026-11-30T00:00:00-05:00 (invitation mail in Gmail)
count: 1 of 1
invites[1]{space,name,invited_by,invited,state,link}:
  AAAAxyz,Project Team,Alex Doe <alex@example.com>,2026-12-29T09:07:21-05:00,unconfirmed,https://chat.google.com/preview/room/AAAAxyz
already_joined: 1
note: Built from invitation mail, since Chat lists no invitations. … unconfirmed = Chat will not show this account the space, which is how a pending invitation looks to its invitee (it may also have been withdrawn).
help[1]:
  Open a row's link signed in as bot@example.com and press Join to accept — Google's Chat API has no accept call; an agent with a signed-in browser session for bot@example.com can do it there
```

Empty: `invites: no chat invitation mail since <date>`; with only joined or withdrawn ones,
`invites: none pending (N already joined)`. Help offers a wider `--since` when the window is
under a year.

Scopes: Gmail's `gmail.modify` (read) and `chat.memberships.readonly`; neither is new.

## Discoverability

An invited space is invisible everywhere else, so the places an agent would look point here:
every `chat spaces` list view and its empty view ([chat-read.md § `chat spaces`](chat-read.md#chat-spaces)),
and the `SPACE_NOT_FOUND` error that `chat messages`, `chat members` and `chat send` give for a
space the account cannot see. The no-argument home view lists no chat commands, so it does not
mention this one.

## No accept, decline or join command

Not `chat join` (self-membership `members.create`), because Chat answers it by re-issuing the
invitation, not accepting it (observed above), and mails the invitee a duplicate. Not a decline,
because no call is documented. If Google adds an accept call, that is a new spec change.

## Errors

| Code | When | Suggestions lead with |
| --- | --- | --- |
| `SCOPE_MISSING` | Gmail or `chat.memberships.readonly` not granted | `auth login --account <email>` |
| `VALIDATION_ERROR` | A positional, a bad `--since` or `--limit`, or an unknown flag | `chat invites --help` |

## Principles

**Inherited:**

- Reads fail closed — a state Chat would not give is `unconfirmed` or `unknown (<CODE>)`,
  never pending or joined.
- [canonical-empty-list-shape](../principles.md#canonical-empty-list-shape).
