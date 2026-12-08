import { readFileSync, statSync } from "node:fs";
import { basename, resolve } from "node:path";
import { Readable } from "node:stream";
import { AxiError } from "axi-sdk-js";
import type { gmail_v1 } from "googleapis";
import { gmailClient, translateGoogleError } from "../../google/client.js";
import { field, joinBlocks, renderHelp, renderList, renderObject } from "../../output/index.js";
import { extraArgumentError, parseArgs, type FlagSpec } from "../../util/flags.js";
import { detectMimeType } from "../../util/mime-types.js";
import { shellArg } from "../../util/shell.js";
import {
  MAX_ATTACHMENT_BYTES,
  buildMessage,
  parseAddressList,
  renderHtmlBody,
  type Address,
  type Attachment,
  type ComposeFields,
} from "./compose.js";
import {
  decodeWords,
  fetchMessageWhole,
  fetchThread,
  findByMessageId,
  hasQuote,
  headerAddresses,
  latestNonDraft,
  messageIds,
  quoteBlock,
  replyHeaders,
  replyRecipients,
  replySubject,
  resolveReplyTarget,
  selfAddresses,
  type WholeMessage,
} from "./reply.js";
import {
  listThreadDrafts,
  loadDraftForReplace,
  matchDrafts,
  type ThreadDraft,
} from "./thread-drafts.js";

export const DRAFT_HELP = `usage: gws-axi gmail draft --to <emails> --subject <text> --body <markdown> [flags]
       gws-axi gmail draft --reply-to <message-id> --body <markdown> [flags]
flags[15]:
  --to <emails>        Comma-separated recipients. REQUIRED for a new message;
                       a reply defaults it (Reply-To, else From) and --to overrides
  --subject <text>     Subject line (a reply defaults to "Re: <original>")
  --body <text>        Body text. Pass via quoted string or shell heredoc
  --body-file <path>   Read the body from a file instead of --body (mutually
                       exclusive with --body; use for long/multi-line bodies)
  --cc <emails>        Comma-separated Cc addresses
  --bcc <emails>       Comma-separated Bcc addresses
  --reply-to <message-id>
                       A REAL reply to that message: In-Reply-To + References,
                       its thread, To/Subject defaults, and the original quoted
                       below your text (read whole — never from \`gmail read\`)
  --thread <thread-id> A real reply to the thread's LATEST NON-DRAFT message —
                       exactly --reply-to <that id>; the output names it
  --reply-all          Reply only: also address the original's To and Cc,
                       minus your own addresses
  --no-quote           Reply only: set the reply headers but leave the quoted
                       original out
  --replace <draft-id> Revise that draft IN PLACE instead of making a second
                       one. A reply draft is re-quoted from the message it
                       answers, so only the new body is needed
  --replace-existing   With --reply-to/--thread: replace your one unsent draft
                       replying to that message, or create one if there is none
  --plain              Treat the body as LITERAL text, not markdown. Use when
                       *, _, # or backticks must reach the reader as typed
  --attach <path>      Attach a local file. Repeatable. 25 MB total (Gmail's
                       limit); for anything larger, share a Drive link instead
  --account <email>    REQUIRED when 2+ accounts are authenticated (or set GWS_AXI_ACCOUNT)
examples:
  gws-axi gmail draft --to alice@example.com --subject "Budget" --body "Looks good — approving."
  gws-axi gmail draft --reply-to 18c2f0a1b2c3d4e5 --body-file ./reply.md        # reply to one message
  gws-axi gmail draft --thread 18c2f0a1b2c3d4e5 --body "Thanks!" --reply-all    # reply to the thread's latest
  gws-axi gmail draft --reply-to 18c2f0a1b2c3d4e5 --body "Ack." --no-quote      # reply headers, no quote
  gws-axi gmail draft --replace r-1234567890 --body-file ./reply-v2.md          # revise a draft in place
  gws-axi gmail draft --reply-to 18c2f0a1b2c3d4e5 --replace-existing --body-file ./reply.md
  gws-axi gmail draft --to rfp@example.com --subject "RFI response" --body-file ./cover.md --attach ./response.docx
notes:
  Creates a DRAFT only — gws-axi never sends mail. Review and send it from the
  Gmail UI. The body is markdown, rendered to a single text/html part so
  recipients get reflowable, formatted text (Gmail adds the plain-text
  alternative itself on send). A reply's quote rides in that same part.
  --thread CHANGED (2026-12): it used to file the draft on the thread with no
  quote and no reply headers. It now always builds a real reply; nothing
  attaches a draft to a thread without In-Reply-To/References any more.
  --reply-to takes a MESSAGE id. A thread id is also its FIRST message's id,
  so for "the latest message" use --thread.
  A second draft on a thread can be sent by mistake: revise with --replace
  <draft-id> (or --replace-existing). List a thread's drafts with
  \`gws-axi gmail drafts --thread <thread-id>\`.
  DO NOT hard-wrap the body. Write each paragraph as one long line — every
  newline you write becomes a line break in the sent message, so a body
  pre-wrapped at 72/80 columns arrives locked to that width on every screen.
  Blank line = new paragraph. GFM applies: **bold**, lists, tables, fenced
  code blocks (use those for text meant literally) — or pass --plain to turn
  markdown off entirely and keep indentation as typed.
output:
  \`action: created | replaced | unchanged\` (was \`drafted\` before 2026-12), the
  draft_id and message_id (a replaced draft keeps its draft_id; Gmail gives it
  a new message_id, shown beside previous_message_id), replied_to for a reply,
  thread_id, recipients and subject, and attachments[N]{name,size_bytes,mime_type}
  when files were attached. help[] carries the revise and check commands.
`;

export const DRAFT_FLAGS: FlagSpec = {
  value: [
    "--to",
    "--cc",
    "--bcc",
    "--subject",
    "--body",
    "--body-file",
    "--reply-to",
    "--thread",
    "--replace",
    "--attach",
  ],
  boolean: ["--reply-all", "--no-quote", "--replace-existing", "--plain"],
  hints: {
    "--in-reply-to":
      "Use --reply-to <message-id>: it sets In-Reply-To and References from that message",
    "--references":
      "Use --reply-to <message-id>: it sets In-Reply-To and References from that message",
    "--reply":
      "Use --reply-to <message-id>, or --thread <thread-id> for the thread's latest message",
    "--quote": "Replies quote the original by default; --no-quote leaves it out",
    "--update": "Use --replace <draft-id> to revise a draft in place",
    "--draft": "Use --replace <draft-id> to revise a draft in place",
    "--draft-id": "Use --replace <draft-id> to revise a draft in place",
    "--send": "gws-axi never sends mail — it drafts; send the draft from the Gmail UI",
  },
};

export const SEND_HELP = `usage: gws-axi gmail send — INTENTIONALLY OUT OF SCOPE
status: not supported by design
notes:
  gws-axi deliberately does not send mail. It can draft messages for you, but
  sending is left to a human in the Gmail UI so an automated agent can't email
  people on your behalf. Use \`gws-axi gmail draft\` to compose, then review and
  send the draft yourself in Gmail.
`;

function resolveBody(body: string | undefined, bodyFile: string | undefined): string | undefined {
  if (body !== undefined && bodyFile !== undefined) {
    throw new AxiError("--body and --body-file are mutually exclusive", "VALIDATION_ERROR", [
      "Pass the body inline with --body OR from a file with --body-file, not both",
    ]);
  }
  if (bodyFile !== undefined) {
    try {
      return readFileSync(bodyFile, "utf8");
    } catch {
      throw new AxiError(`Cannot read --body-file: ${bodyFile}`, "VALIDATION_ERROR", [
        "Check the path exists and is readable",
      ]);
    }
  }
  return body;
}

/**
 * Read every `--attach` file, refusing before anything is drafted when a path
 * is missing or the total passes Gmail's limit.
 */
export function readAttachments(paths: string[]): Attachment[] {
  const files: Array<{ path: string; size: number }> = [];
  for (const path of paths) {
    const abs = resolve(process.cwd(), path);
    let st;
    try {
      st = statSync(abs);
    } catch {
      throw new AxiError(`Attachment not found: ${path}`, "LOCAL_FILE_NOT_FOUND", [
        "Check the path; it must be a readable file on this machine",
        "Nothing was drafted",
      ]);
    }
    if (st.isDirectory()) {
      throw new AxiError(`Attachment is a directory, not a file: ${path}`, "LOCAL_PATH_NOT_FILE", [
        "Attach files one by one, or zip the folder first",
      ]);
    }
    files.push({ path: abs, size: st.size });
  }
  const total = files.reduce((n, f) => n + f.size, 0);
  if (total > MAX_ATTACHMENT_BYTES) {
    const mb = (n: number) => `${(n / 1024 / 1024).toFixed(1)} MB`;
    throw new AxiError(
      `Attachments total ${mb(total)}, over Gmail's ${mb(MAX_ATTACHMENT_BYTES)} limit`,
      "ATTACHMENT_TOO_LARGE",
      [
        "Upload the file to Drive and share a link instead: `gws-axi drive upload <path> --account <email>`, then `gws-axi drive share <id> --with <recipient> --account <email>`",
        "Nothing was drafted",
      ],
    );
  }
  return files.map((f) => ({
    name: basename(f.path),
    mimeType: detectMimeType(f.path),
    content: readFileSync(f.path),
  }));
}

const BODY_HINT_MAX = 80;

/**
 * The caller's own `gmail draft` command, edited: `drop` removes flags (with
 * their values), `add` appends tokens as-is (ids and `<placeholders>`), and
 * `--account` is always carried — a write needs it once 2+ accounts exist.
 * An inline `--body` too long to repeat becomes `--body-file <path>`.
 */
export function draftCommand(
  args: string[],
  account: string,
  edit: { drop?: string[]; add?: string[] } = {},
): string {
  const values = new Set(DRAFT_FLAGS.value);
  const drop = new Set(edit.drop ?? []);
  const out = ["gws-axi gmail draft"];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (values.has(arg)) {
      const value = args[i + 1] ?? "";
      i++;
      if (drop.has(arg)) continue;
      if (arg === "--body" && value.length > BODY_HINT_MAX) out.push("--body-file <path>");
      else out.push(arg, shellArg(value));
    } else if (!drop.has(arg)) {
      out.push(arg.startsWith("--") ? arg : shellArg(arg));
    }
  }
  out.push(...(edit.add ?? []), "--account", account);
  return out.join(" ");
}

const addressKey = (list: Address[]): string =>
  list
    .map((a) => {
      const address = a.address.toLowerCase();
      const name = a.name.trim();
      return `${name === a.address ? "" : name}|${address}`;
    })
    .join(",");

const asAddresses = (list: Array<string | Address> | undefined): Address[] =>
  (list ?? []).flatMap((e) => (typeof e === "string" ? parseAddressList(e) : [e]));

/**
 * Would writing `fields` change the stored draft? Compares what the reader and
 * the composer see: recipients, subject, reply headers, the HTML, attachments.
 */
export function sameDraftContent(existing: WholeMessage, fields: ComposeFields): boolean {
  const h = (name: string) => existing.headers.get(name);
  return (
    addressKey(headerAddresses(h("to"))) === addressKey(asAddresses(fields.to)) &&
    addressKey(headerAddresses(h("cc"))) === addressKey(asAddresses(fields.cc)) &&
    addressKey(headerAddresses(h("bcc"))) === addressKey(asAddresses(fields.bcc)) &&
    decodeWords(h("subject") ?? "") === fields.subject &&
    (messageIds(h("in-reply-to"))[0] ?? "") === (fields.inReplyTo ?? "") &&
    messageIds(h("references")).join(" ") === (fields.references ?? []).join(" ") &&
    (existing.html ?? "") === renderHtmlBody(fields) &&
    existing.attachments.map((a) => `${a.name}|${a.size}`).join(",") ===
      (fields.attachments ?? []).map((a) => `${a.name}|${a.content.length}`).join(",")
  );
}

function candidateLine(d: ThreadDraft): string {
  return `draft ${d.draftId} (${d.date || "no date"}${d.firstWords ? `, "${d.firstWords}"` : ""})`;
}

export async function gmailDraftCommand(account: string, args: string[]): Promise<string> {
  const parsed = parseArgs(args, DRAFT_FLAGS, "gmail draft");
  if (parsed.positionals.length) {
    throw extraArgumentError(
      parsed,
      parsed.positionals,
      "Run `gws-axi gmail draft --help` for usage",
    );
  }
  const v = parsed.values;
  const on = (flag: string) => parsed.booleans.has(flag);
  const replyTo = v["--reply-to"];
  const thread = v["--thread"];
  const replaceId = v["--replace"];
  const replyAll = on("--reply-all");
  const noQuote = on("--no-quote");
  const replaceExisting = on("--replace-existing");
  const replying = replyTo !== undefined || thread !== undefined;
  const cmd = (edit: { drop?: string[]; add?: string[] }) => draftCommand(args, account, edit);

  const addressFlag = (flag: string): Address[] | undefined => {
    if (v[flag] === undefined) return undefined;
    const list = parseAddressList(v[flag]);
    if (flag === "--to" && list.length === 0) {
      throw new AxiError("--to is empty", "VALIDATION_ERROR", [
        "Pass one or more comma-separated addresses, or leave --to out on a reply to use its default",
      ]);
    }
    return list;
  };
  const toFlag = addressFlag("--to");
  const ccFlag = addressFlag("--cc");
  const bccFlag = addressFlag("--bcc");

  if (replaceExisting && replaceId !== undefined) {
    throw new AxiError("--replace-existing and --replace cannot be combined", "VALIDATION_ERROR", [
      "Pass --replace <draft-id> to name the draft, or --replace-existing to find it",
    ]);
  }
  if (replaceExisting && !replying) {
    throw new AxiError("--replace-existing needs --reply-to or --thread", "VALIDATION_ERROR", [
      "It finds your draft replying to that message: add --reply-to <message-id> or --thread <thread-id>",
    ]);
  }
  if ((replyAll || noQuote) && !replying && replaceId === undefined) {
    throw new AxiError(
      `${replyAll ? "--reply-all" : "--no-quote"} applies to a reply`,
      "VALIDATION_ERROR",
      [
        "Add --reply-to <message-id>, or --thread <thread-id> to reply to the thread's latest message",
      ],
    );
  }
  if (!replying && replaceId === undefined && toFlag === undefined) {
    throw new AxiError("--to is required for a new message", "VALIDATION_ERROR", [
      "Usage: gws-axi gmail draft --to <emails> --subject <text> --body <text>",
      "To reply instead: gws-axi gmail draft --reply-to <message-id> --body <text> (or --thread <thread-id>)",
    ]);
  }
  const body = resolveBody(v["--body"], v["--body-file"]);
  if (replaceId !== undefined && body === undefined) {
    throw new AxiError("--replace needs the new body", "VALIDATION_ERROR", [
      `Run \`${cmd({ add: ["--body-file", "<path>"] })}\``,
      "A replacement without a body would empty the draft",
    ]);
  }
  const attachments = readAttachments(parsed.lists["--attach"] ?? []);

  const api = await gmailClient(account);

  let existing: ThreadDraft | undefined;
  if (replaceId !== undefined) {
    existing = await loadDraftForReplace(api, account, replaceId, (id) =>
      cmd({ drop: ["--replace"], add: ["--replace", id] }),
    );
  }

  let original: WholeMessage | undefined;
  let quote = !noQuote;
  let upgraded = false;
  if (replying) {
    original = await resolveReplyTarget(api, account, {
      replyTo,
      thread,
      commandWith: (id) => cmd({ drop: ["--reply-to", "--thread"], add: ["--reply-to", id] }),
    });
  } else if (existing) {
    const draftThread = existing.message.threadId;
    if (existing.inReplyTo) {
      const found = await findByMessageId(api, account, draftThread, existing.inReplyTo);
      if (!found?.id) {
        const latest = latestNonDraft(await fetchThread(api, account, draftThread));
        throw new AxiError(
          `Draft ${existing.draftId} replies to ${existing.inReplyTo}, which is no longer on thread ${draftThread}`,
          "ORIGINAL_NOT_FOUND",
          latest?.id
            ? [
                `Run \`${cmd({ add: ["--reply-to", latest.id] })}\` to make it a reply to the thread's latest message`,
                "Nothing was drafted",
              ]
            : [
                `Run \`gws-axi gmail read ${draftThread}\` to see the thread`,
                "Nothing was drafted",
              ],
        );
      }
      original = await fetchMessageWhole(api, account, found.id);
      if (!hasQuote(existing.message.html)) quote = false;
      if (noQuote) quote = false;
    } else {
      const latest = latestNonDraft(await fetchThread(api, account, draftThread));
      if (latest?.id) {
        original = await fetchMessageWhole(api, account, latest.id);
        upgraded = true;
      }
    }
  }
  if ((replyAll || noQuote) && !original) {
    throw new AxiError(
      `Draft ${existing?.draftId ?? ""} is not a reply, so ${replyAll ? "--reply-all" : "--no-quote"} does not apply`,
      "VALIDATION_ERROR",
      ["Add --reply-to <message-id> to make it a reply, or drop the flag"],
    );
  }
  if (existing && original && original.threadId !== existing.message.threadId) {
    throw new AxiError(
      `Draft ${existing.draftId} is on thread ${existing.message.threadId}; message ${original.id} is on ${original.threadId}`,
      "VALIDATION_ERROR",
      [
        `Run \`${cmd({ drop: ["--replace"] })}\` to draft that reply separately`,
        "Nothing was drafted",
      ],
    );
  }

  let existingNote: string | undefined;
  if (replaceExisting && original) {
    const target = messageIds(original.headers.get("message-id"))[0] ?? "";
    const { matches, legacy } = matchDrafts(
      await listThreadDrafts(api, account, original.threadId),
      target,
    );
    const replaceCmd = (id: string) =>
      cmd({ drop: ["--replace-existing"], add: ["--replace", id] });
    if (matches.length > 1) {
      throw new AxiError(
        `${matches.length} of your drafts reply to message ${original.id} — choose one with --replace`,
        "DRAFT_AMBIGUOUS",
        [
          ...matches.map((d) => `${candidateLine(d)}: Run \`${replaceCmd(d.draftId)}\``),
          ...legacy.map(
            (d) =>
              `${candidateLine(d)} has no reply headers: Run \`${replaceCmd(d.draftId)}\` to replace it (upgrades it to a real reply)`,
          ),
          "Nothing was drafted",
        ],
      );
    }
    if (matches.length === 1) {
      existing = matches[0];
    } else if (legacy.length) {
      throw new AxiError(
        `No draft replies to message ${original.id}, but ${legacy.length} draft${legacy.length === 1 ? "" : "s"} on its thread ${legacy.length === 1 ? "has" : "have"} no reply headers and may be the one`,
        "DRAFT_CANDIDATES",
        [
          ...legacy.map(
            (d) =>
              `${candidateLine(d)}: Run \`${replaceCmd(d.draftId)}\` to replace it — this upgrades it to a real reply`,
          ),
          `Run \`${cmd({ drop: ["--replace-existing"] })}\` to create a separate draft instead`,
          "Nothing was drafted",
        ],
      );
    } else {
      existingNote = "none found — created a new draft";
    }
  }

  const fromExisting = existing !== undefined && !replying;
  const exHeader = (name: string) => existing?.message.headers.get(name);
  let reply: { inReplyTo: string; references: string[] } | undefined;
  let recipients: { to: Address[]; cc: Address[] } | undefined;
  let selfFailed: string | undefined;
  if (original) {
    reply = replyHeaders(
      original,
      `gws-axi gmail draft --to <emails> --subject <text> --body-file <path> --account ${account}`,
    );
    const self = await selfAddresses(api, account);
    selfFailed = self.failed;
    recipients = replyRecipients(original, self.addresses, replyAll);
  }
  const to: Address[] =
    toFlag ?? (fromExisting ? headerAddresses(exHeader("to")) : (recipients?.to ?? []));
  const cc: Address[] =
    ccFlag ??
    (fromExisting && !replyAll ? headerAddresses(exHeader("cc")) : (recipients?.cc ?? []));
  const bcc: Address[] = bccFlag ?? (fromExisting ? headerAddresses(exHeader("bcc")) : []);
  const subject =
    v["--subject"] ??
    (fromExisting
      ? decodeWords(exHeader("subject") ?? "")
      : original
        ? replySubject(original.headers.get("subject") ?? "")
        : "");
  if (to.length === 0) {
    throw new AxiError(
      "The reply has no default recipient (the original was addressed only to you)",
      "VALIDATION_ERROR",
      [`Run \`${cmd({ add: ["--to", "<emails>"] })}\``],
    );
  }

  const fields: ComposeFields = {
    from: account,
    to,
    cc: cc.length ? cc : undefined,
    bcc: bcc.length ? bcc : undefined,
    subject,
    body: body ?? "",
    plain: on("--plain"),
    attachments,
    inReplyTo: reply?.inReplyTo,
    references: reply?.references,
    appendHtml: original && quote ? quoteBlock(original) : undefined,
  };
  const threadId = original?.threadId ?? existing?.message.threadId;

  let action: "created" | "replaced" | "unchanged";
  let draft: gmail_v1.Schema$Draft;
  if (existing && sameDraftContent(existing.message, fields)) {
    action = "unchanged";
    draft = { id: existing.draftId, message: { id: existing.message.id } };
  } else {
    // Sent as an upload (message/rfc822) rather than a base64url `raw` field,
    // which keeps a full 25 MB of attachments inside the API's request limit.
    const mime = buildMessage(fields);
    const message: gmail_v1.Schema$Message = threadId ? { threadId } : {};
    const media = {
      mimeType: "message/rfc822",
      body: Readable.from([Buffer.from(mime, "utf8")]),
    };
    try {
      if (existing) {
        const res = await api.users.drafts.update({
          userId: "me",
          id: existing.draftId,
          requestBody: { id: existing.draftId, message },
          media,
        });
        draft = res.data;
        action = "replaced";
      } else {
        const res = await api.users.drafts.create({
          userId: "me",
          requestBody: { message },
          media,
        });
        draft = res.data;
        action = "created";
      }
    } catch (err) {
      throw translateGoogleError(err, {
        account,
        operation: existing ? "gmail.drafts.update" : "gmail.drafts.create",
      });
    }
  }

  const draftId = draft.id ?? "";
  const messageId = draft.message?.id ?? "";
  const result: Record<string, unknown> = {
    action,
    account,
    draft_id: draftId,
    message_id: messageId,
  };
  if (action === "replaced" && existing?.message.id && existing.message.id !== messageId) {
    result.previous_message_id = existing.message.id;
  }
  if (original) result.replied_to = original.id;
  if (threadId) result.thread_id = threadId;
  result.to = to.map((a) => a.address).join(", ");
  result.subject = subject || "(no subject)";
  if (cc.length) result.cc = cc.map((a) => a.address).join(", ");
  if (existingNote) result.existing = existingNote;
  if (selfFailed) result.self_addresses = `account only (send-as aliases unread: ${selfFailed})`;

  const newNames = new Set(attachments.map((a) => a.name));
  const dropped =
    action === "replaced"
      ? (existing?.message.attachments ?? []).filter((a) => !newNames.has(a.name))
      : [];

  const help: string[] = [];
  if (action === "unchanged") {
    help.push(`Draft ${draftId} already holds this content — nothing was written (no-op)`);
  } else {
    help.push("Draft saved — NOT sent. Review and send it from the Gmail UI (Drafts folder)");
  }
  if (upgraded && original) {
    help.push(
      `Draft ${draftId} had no reply headers — it is now a real reply to ${original.id} (the thread's latest message)`,
    );
  }
  if (action === "created") {
    help.push(
      `${existingNote ? "No earlier draft replied to it, so this one is new. " : ""}Run \`gws-axi gmail draft --replace ${draftId} --body-file <path> --account ${account}\` to revise it in place — a second draft on the thread could be sent by mistake`,
    );
  }
  help.push(`Run \`gws-axi gmail read ${messageId} --message-only\` to check what was staged`);
  if (action === "created" && original && threadId) {
    help.push(
      `Run \`gws-axi gmail drafts --thread ${threadId}\` to list the drafts on this thread`,
    );
  }
  if (dropped.length) {
    help.push(
      `The old draft's attachment${dropped.length === 1 ? "" : "s"} ${dropped.map((a) => a.name).join(", ")} ${dropped.length === 1 ? "was" : "were"} not carried over — re-run with --attach to keep ${dropped.length === 1 ? "it" : "them"}`,
    );
  }
  if (selfFailed) {
    help.push(
      `Your send-as aliases could not be read, so only ${account} was left out of the recipients — check To and Cc`,
    );
  }

  return joinBlocks(
    renderObject(result),
    attachments.length
      ? renderList(
          "attachments",
          attachments.map((a) => ({
            name: a.name,
            size_bytes: a.content.length,
            mime_type: a.mimeType,
          })),
          [field("name"), field("size_bytes"), field("mime_type")],
        )
      : "",
    dropped.length
      ? renderList(
          "dropped_attachments",
          dropped.map((a) => ({ name: a.name })),
          [field("name")],
        )
      : "",
    renderHelp(help),
  );
}
