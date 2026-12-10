# Command: chat send

## Summary

Posts a message to one Google Chat conversation as the authenticated account. This is a real
send: the message is delivered and visible to the conversation's members the moment the command
returns.

That makes it the one place gws-axi sends on a person's behalf, and the reason is structural, not
a relaxation — see [Why Chat sends when Gmail does not](#why-chat-sends-when-gmail-does-not).

## Invocation

`gws-axi chat send <space> (--text <string> | --body-file <path> | -) [--file <path> …] [--thread <id>] [--request-id <key>] [--account <email>]`
`gws-axi chat send <space> --file <path> [--file <path> …] [--thread <id>] [--request-id <key>] [--account <email>]`

- `<space>` or `--with <email>` — the destination, per
  [chat-read.md § Addressing a conversation](chat-read.md#addressing-a-conversation).
- At most one body source: `--text`, `--body-file <path>`, or `-` (stdin). Several is a
  `VALIDATION_ERROR`. None is a `VALIDATION_ERROR` unless `--file` is given — see
  [Attachments](#attachments).
- `--file <path>` — attach a local file. Repeatable; the files are attached in the order given.
- `--thread <id>` — reply inside an existing thread.
- `--request-id <key>` — caller-chosen idempotency key (see [Retries](#retries)).
- `--account <email>` — required when 2+ accounts are authenticated, unless `GWS_AXI_ACCOUNT`
  pins the session.

## Upstream behavior relied on

| Fact | Status |
| --- | --- |
| Creating a message under user auth requires a Chat app configured on the Cloud project | Documented (Chat API configuration guide). Every send here ran on a project that had one |
| The response when no Chat app is configured | **Cannot be observed here** — the project already had a Chat app when this was built. Classified from a third-party report of a 404 "Google Chat app not found"; unverified |
| The message is attributed to the user | **Observed 2026-09-29**: read back with the account as `sender`, type `HUMAN` |
| The Chat app's name is displayed beside the message | **Observed by the owner in the Chat UI, 2026-09-29**: each test message showed both the account's name and the Chat app's name. This is Chat's own disclosure that an app posted on the user's behalf; the API offers no way to suppress it |
| `markupSyntax: MARKUP_SYNTAX_MARKDOWN` on create renders standard Markdown | **Observed**: a Markdown body was stored as Chat's own formatting — bold, italic, strike, code, a list, a quote, and a link with its own text |
| A message may carry a client-assigned id (`client-…`), unique within its conversation, under user auth | **Observed**: accepted, returned as `clientAssignedMessageId`, and usable in place of the system id to fetch the message |
| Creating a message whose client-assigned id already exists is refused, and creates nothing | **Observed**: refused with a conflict, for the same body and for a different one; the conversation still held one message |
| A mention tag, by `data-email` or by `data-user`, becomes a real mention | **Observed 2026-09-29**: both stored a `USER_MENTION` annotation and rendered `@Name` |
| A mention of an address that is not a Chat user is refused | **Contradicted by observation**: the message posted, with the mention replaced by the literal text `<chat-user>` and no annotation |
| Message size limit is 32,000 bytes | Documented. Enforced before the call, so not exercised against Chat |
| A reply to a thread that does not exist fails | **Observed**: refused, and nothing was posted |
| Thread replies via `messageReplyOption` are supported only in named spaces | Documented. `--thread` in a direct message was **not tested** — it would mean posting in a real conversation with someone |
| Uploading an attachment (`media.upload`, `POST https://chat.googleapis.com/upload/v1/{parent=spaces/*}/attachments:upload`) works under **user** authentication only, with `chat.messages.create`, `chat.messages`, or `chat.import` | Documented ([media.upload](https://developers.google.com/workspace/chat/api/reference/rest/v1/media/upload), [scope table](https://developers.google.com/workspace/chat/authenticate-authorize)). gws-axi already requests `chat.messages`, so no new scope. **Not exercised live** |
| An upload returns an `attachmentDataRef` that is placed, as `{attachmentDataRef}`, in the message's `attachment[]` list on `messages.create`; the list may hold several | Documented ([upload guide](https://developers.google.com/workspace/chat/upload-media-attachments)). No count limit is documented. **Not exercised live** |
| Each attachment may be up to 200 MB | Documented ([media.upload](https://developers.google.com/workspace/chat/api/reference/rest/v1/media/upload)). Enforced before any call |
| Some file types are refused by Chat | Documented ([blocked file types](https://support.google.com/chat/answer/7651457)), including compressed forms of them. Checked by extension before any call |
| A message created under user auth may carry attachments and no text | **Unverified.** `Message.text` is optional, but the [create-messages guide](https://developers.google.com/workspace/chat/create-messages) says a user-auth message must include `text`. A refusal is a 4xx, so nothing is posted either way |
| An uploaded attachment reads back through `messages.get`/`list` with `source: UPLOADED_CONTENT` and an `attachmentDataRef.resourceName` that `chat download` fetches | Documented ([Attachment](https://developers.google.com/workspace/chat/api/reference/rest/v1/spaces.messages.attachments)); the read side is observed in [chat-download.md](chat-download.md) |
| A Drive-file attachment (`driveDataRef`) can be created through the API | **Not documented**: `driveDataRef` is output only. Not offered — share a Drive link in the text instead |

## Body

- The body is **standard Markdown** and is sent with the Markdown markup syntax, so `**bold**`,
  `*italic*`, `~~strike~~`, inline code, fenced code, lists, block quotes, and `[text](url)` render
  as formatting. Chat's legacy markup (`*bold*`, `<url|text>`) is not the input format.
- **Mentions: `@` followed by an email address.** `@bob@example.com` becomes a real mention of
  that person — Chat notifies them and renders it `@Bob Tran`. Chat's own tag,
  `<chat-user data-email="…"></chat-user>` or `data-user="users/{id}"`, is also accepted as
  written.
  - The shorthand applies only where an address follows `@` directly, at the start of the text
    or after a space or punctuation. A bare `bob@example.com` stays plain text, as does anything
    inside inline code or a fenced code block, and `\@bob@example.com` is a literal.
  - There is no `@name` form: a name is not an address
    ([chat-read.md § Principles](chat-read.md#principles)).
- **Every mention must name a member of the conversation**, checked against its member list
  **before** sending. A mention of anyone else — a typo, someone outside the conversation — is
  refused with `MENTION_NOT_MEMBER`, naming each address, and nothing is posted. This holds for
  the tag form as well as the shorthand.

  > **Why:** Chat does not refuse a mention it cannot resolve. It posts the message with the
  > mention replaced by the literal text `<chat-user>` — observed with an address that is not a
  > Chat user — so a typo reaches everyone as junk, and the intended person is never notified.
  > What mentioning a real person outside the conversation does (invite, notify, or the same
  > junk) was not tested, and a send is the wrong place to find out.
- `@all` is not a mention form here; the text is sent as written.
- The body is validated against the 32,000-byte limit **before** any API call
  (`MESSAGE_TOO_LARGE`, stating the actual size).
- There is no literal-text mode in this version: characters that are Markdown syntax are
  interpreted as Markdown. `--help` says so and names the characters.

## Attachments

- `--file <path>` attaches a local file and may be repeated. A message may then omit the body:
  `--file` alone sends attachments with no text.
- **Every file is checked before any network call**, and the first failure refuses the whole
  send with nothing uploaded or posted:
  - missing or unreadable → `LOCAL_FILE_NOT_FOUND`; a directory → `LOCAL_PATH_NOT_FILE`;
  - empty (0 bytes) → `VALIDATION_ERROR`;
  - over 200 MB → `ATTACHMENT_TOO_LARGE`, stating the file's size and pointing at
    `drive upload` + a link in the text;
  - a type Chat blocks, by extension, including inside a compression extension
    (`tool.exe`, `tool.exe.gz`) → `BLOCKED_FILE_TYPE`.
- The content type is detected from the extension (the table `drive upload` uses); unknown
  extensions go as `application/octet-stream`.
- The account's stored grant must include a scope that permits uploads (`chat.messages` or
  `chat.messages.create`). If it doesn't, the send fails closed with `SCOPE_MISSING` and the exact
  `gws-axi auth login --account <email> --no-wait` to re-consent — checked before any upload.
- Each file is uploaded to the destination conversation (`media.upload`, multipart: a JSON part
  `{filename}` and the file's bytes), and the returned references go on the one
  `messages.create` call. **An upload is not a post**: an upload that fails leaves nothing in the
  conversation, and the error says so. Uploaded attachments not followed by a message are never
  shown to anyone.
- **Retries:** with a caller's `--request-id`, the command first looks for that message and, if
  it exists, returns it as `already_sent` **without uploading anything**. Otherwise the request
  id rides on `messages.create` as for text, so a retry after an unconfirmed send cannot post
  twice — at worst it uploads again, and the unused uploads are never shown.
- There is no preview or dry-run, as for text: the command sends.
- Drive files are not attached by reference — the API documents no way to create one. Upload
  with `drive upload`, share it, and put the link in the text.

## Destination

Before sending, the command resolves the destination conversation and **echoes it in the
response**. A caller must be able to see where a message went without trusting its own id.

- `--thread <id>` replies in that thread and **fails if the thread does not exist**
  (`THREAD_NOT_FOUND`). It never falls back to starting a new thread: a reply that lands as a new
  top-level message has gone to the wrong place, in front of the wrong audience.
- `--thread` against a conversation that does not thread its messages is a `VALIDATION_ERROR`
  raised before sending.
- **One conversation per invocation.** There is no multi-destination form and no flag that fans a
  message out.

## Retries

A timed-out or failed send is the one case where an agent cannot tell whether its mutation
happened, and a blind retry posts a duplicate that gws-axi cannot delete.

- Every send carries a request id: the caller's `--request-id`, or one gws-axi generates. A
  caller's id is lowercase letters, digits, and hyphens, at most 56 characters.
- **The request id becomes the message's client-assigned id.** Chat refuses a second message
  with the same id in the same conversation, so a replay is recognized by Chat's own answer
  rather than inferred from timing.
- The response always echoes `request_id`.
- **A replay is a no-op**: exit 0, the existing message returned, `action: already_sent`.
  Nothing is posted.
- **When a send fails after the request may have reached Google** (timeout, network error, 5xx),
  the error's first suggestion is the complete command to retry, carrying the same request id. A
  retry with that id cannot duplicate the message.
- A failure Chat answered with a refusal (4xx) did not post anything, and says so.
- Re-running the command **without** a request id sends a second message. `--help` and the
  success response's `help[]` both say so.
- A request id is scoped to its conversation: the same id in a different conversation is a
  different message.
- **A replay returns the original even if the new body differs.** The id names the message, not
  its content. The response shows the stored text and says nothing was posted, so a caller that
  meant to send something new can see that it has not.

## Output

```
account: alice@example.com
action: sent
space{id,type,name}: AAAAxyz,space,Transit Data
message{id,thread,time,request_id}: Hk2…,t8Q…,2026-09-28T10:14:07-04:00,5f1c…
text: "Feed is back up — see [the run](https://…)"
attachments[2]{name,type,bytes}:
  chart.png,image/png,48213
  run.log,text/plain,9120
note: Delivered. Members see this as sent by alice@example.com, with the Chat app's name shown beside it.
help[2]:
  Run `gws-axi chat messages AAAAxyz --thread t8Q…` to read the thread
  Re-running this command without --request-id 5f1c… sends the message again
```

`text` is the message **as Chat stored it**, read from the response rather than echoed from the
input, so the caller sees what the markup became. A message with no text omits the line.

`attachments[N]{name,type,bytes}` lists the attachments **as Chat stored them** (name and type
from the response; `bytes` is the local file's size, which Chat does not return). It appears only
when the message has attachments. If Chat stored fewer attachments than were uploaded, the
response says so in `note` instead of reporting success for all of them. On `already_sent`,
`bytes` is empty: the stored message is not the one the caller just tried to send.

## Errors

| Code | When | Suggestions lead with |
| --- | --- | --- |
| `CHAT_APP_NOT_CONFIGURED` | The Cloud project has no Chat app configured | Owned install: the Console configuration page and the three required fields. Joined install: ask the distributor — never a Console link |
| `SPACE_NOT_FOUND` | Destination missing or not a member | `chat spaces --name <text>` |
| `DM_NOT_FOUND` | `--with <email>` has no existing conversation | Statement that no gws-axi command starts one |
| `THREAD_NOT_FOUND` | `--thread` does not exist | `chat messages <space>` |
| `MESSAGE_TOO_LARGE` | Body exceeds 32,000 bytes | The actual size |
| `LOCAL_FILE_NOT_FOUND`, `LOCAL_PATH_NOT_FILE` | A `--file` is missing or is a directory | The path; nothing was uploaded |
| `ATTACHMENT_TOO_LARGE` | A `--file` is over 200 MB | The size, and `drive upload` + a link |
| `BLOCKED_FILE_TYPE` | A `--file` has an extension Chat blocks | The extension and Google's list |
| `SCOPE_MISSING` | The stored grant has no scope that permits uploads | `gws-axi auth login --account <email> --no-wait` |
| `UPLOAD_FAILED` | An attachment upload was refused or got no answer | Nothing was posted; retry the same command |
| `MENTION_NOT_MEMBER` | A mention names someone who isn't a member of the conversation | The addresses refused, and `chat members <space>` |
| `SEND_UNCONFIRMED` | The send got no answer, or a server error — it may or may not have posted | The complete retry command, carrying the same request id |
| `ACCOUNT_REQUIRED` | 2+ accounts and no explicit account | One runnable line per account |

## Chat app configuration

Sending is the only gws-axi capability that needs a Chat app configured on the Cloud project.
Reads do not.

- It is **not a numbered setup step.** Setup stays seven steps, and an install that never sends
  is complete without it.
- gws-axi cannot detect the configuration without attempting a send, and never sends to find
  out. The first `chat send` on an unconfigured project fails with `CHAT_APP_NOT_CONFIGURED`.
- `setup.html` carries the Console link under an optional "Enable Chat sending" section for an
  owned install. A joined install shows no link and names the distributor instead
  ([auth-join.md](auth-join.md)).
- The configured app name is visible to every recipient of every message sent. `--help` and the
  configuration guidance both say so, because it is chosen once and seen by everyone.

## Why Chat sends when Gmail does not

[gmail-send-out-of-scope-by-design](../principles.md#gmail-send-out-of-scope-by-design) withholds
`gmail send` so that an agent composes and a human sends. That boundary is drawn around a
**draft** — a saved, reviewable intermediate the human opens in Gmail and sends themselves.

Google Chat has no drafts. There is no intermediate object the API can create for a human to
review and release: a message either exists in the conversation or it does not. Withholding send
here would not move the send to a human — it would remove the capability entirely, and the
agent's next move would be to leave the tool and call the API with the raw token
([no-dead-end-surfaces](../principles.md#no-dead-end-surfaces)).

So the two surfaces apply one rule and reach different answers: **where a reviewable intermediate
exists, gws-axi stops there; where none exists, gws-axi sends, and spends its caution on the send
being deliberate, singular, and visible.** Do not "align" either command with the other.

## Principles

**Inherited:**

- [write-protection-requires-explicit-account](../principles.md#write-protection-requires-explicit-account)
  — `mutation: true`. With 2+ accounts, a message is never sent as an implicit default.
- [composed-output-is-wire-final](../principles.md#composed-output-is-wire-final) — the body's
  format is one gws-axi controls end to end, and the response reports what was stored, not what
  was typed.
- [ids-are-first-class](../principles.md#ids-are-first-class) — message id, thread id, and request
  id are all returned and echoed into `help[]`.
- [contextual-help-suggestions](../principles.md#contextual-help-suggestions) — a failed send's
  first suggestion is the safe retry, fully formed.

**Local:**

- **A send is deliberate, singular, and visible.** With no draft to review, the safeguards are
  that the account was chosen explicitly, the destination is one conversation that the response
  names back, and a reply fails rather than landing somewhere else. Anything that makes a send
  broader or less certain of its destination — multiple destinations, thread fallback, addressing
  by name — is out.

  > **Why:** A sent chat message cannot be reviewed first and gws-axi cannot take it back. The
  > cost of a wrong send is social and immediate, paid by the account's owner in front of their
  > colleagues. Each safeguard here closes one way a message reaches an audience nobody chose.
