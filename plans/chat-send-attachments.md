---
status: done
depends: [chat-write, chat-download]
specs:
  - specs/commands/chat-send.md
pr: 156
---

# Plan: Attach files to chat send

## Scope

`chat send` takes `--file <path>` (repeatable) and posts the message with the files attached,
in a thread when `--thread` is given, as the signed-in user. Text becomes optional when a file is
given.

**In scope:**

- Local checks before any network call: existence, not a directory, not empty, 200 MB per file,
  Chat's blocked extensions.
- Content type from the extension (the `drive upload` table).
- A stored-grant scope check that fails closed with the `auth login` command.
- `media.upload` per file, then one `messages.create` carrying every `attachmentDataRef`.
- `--request-id` retries: an existing message is returned before anything is uploaded.
- `attachments[N]{name,type,bytes}` in the response, from what Chat stored.

**Out of scope:**

- Attaching Drive files by reference (`driveDataRef` is output only in the API).
- A dry-run or preview: `chat send` has no draft step and this does not add one.
- A new scope: `chat.messages` already permits uploads.

## Implements

- `specs/commands/chat-send.md` — § Invocation, § Attachments, the new upstream rows, § Output
  and § Errors.

## Research (Google's documentation, read 2026-12-10)

- [media.upload](https://developers.google.com/workspace/chat/api/reference/rest/v1/media/upload):
  `POST https://chat.googleapis.com/upload/v1/{parent=spaces/*}/attachments:upload`, body
  `{filename}`, returns `{attachmentDataRef}`. "Requires user authentication" with
  `chat.messages.create`, `chat.messages`, or `chat.import` (import-mode spaces only). Up to 200 MB.
- [Upload media as a file attachment](https://developers.google.com/workspace/chat/upload-media-attachments):
  the upload response goes in the message's `attachment` list, which "accepts a list".
- [Authorization scopes](https://developers.google.com/workspace/chat/authenticate-authorize):
  upload is user-auth only; `attachments.get` is app-auth only (hence `chat download` reads the
  message, then `media.download`).
- [Attachment resource](https://developers.google.com/workspace/chat/api/reference/rest/v1/spaces.messages.attachments):
  `name`, `contentName`, `contentType`, `attachmentDataRef`, `driveDataRef` (output only),
  `source` (`UPLOADED_CONTENT` | `DRIVE_FILE`).
- [Create a message](https://developers.google.com/workspace/chat/create-messages): with user
  auth "you must include the text field" — so an attachment-only message is unverified; a
  refusal is a 4xx and posts nothing.
- [Blocked file types](https://support.google.com/chat/answer/7651457).

## Approach

1. Spec first (this plan's spec list).
2. `parseSendFlags`: `--file` repeatable; body optional when files are given.
3. `checkAttachments(paths)`: stat each file; refuse missing, directory, empty, too large,
   blocked extension — all before the client is built.
4. Scope check against the stored token.
5. With a caller's request id, `messages.get` on `client-<id>` first; found → `already_sent`.
6. Upload each file as a stream (`media.upload`, multipart), wrapped in `retryingChat` with a
   fresh stream per attempt; any failure → nothing posted.
7. `messages.create` with `attachment: [{attachmentDataRef}, …]`; the existing 409 replay and
   `SEND_UNCONFIRMED` paths are unchanged.
8. Help, `chat --help` example, README.

## Validation

- [x] Tests, against a real `googleapis` Chat client with the HTTP layer stubbed: multipart body
      shape (JSON part with `filename`, file part with its type and bytes) and upload URL;
      several files in order on one create; text-less send; too-large file refused with no
      request made; a `--request-id` retry of an existing message makes no upload and no create;
      a missing scope refuses before any request.
- [x] `bun run lint`, `format:check`, `typecheck`, `build`, `test` all pass.
- [x] Live upload: **deliberately not run** (it would post to a real conversation). Recorded as
      unverified in the spec's upstream table; the PR states the commands to try it once.
- [x] Local refusals checked against the built binary with a real signed-in account and no
      network call: `LOCAL_FILE_NOT_FOUND`, and `SCOPE_MISSING` for an account without
      `chat.messages`.

## Risks

- **Attachment-only messages under user auth** may be refused by Chat (see Research). If so the
  error is a 4xx with nothing posted; the spec row is updated when someone observes it.
- **Orphan uploads**: an upload followed by a failed create leaves an attachment no one sees.
  Harmless, and the price of retry safety.
