/**
 * Reply drafts: the message answered, its reply headers, the default
 * recipients and subject, and the quoted original
 * (specs/commands/gmail-draft.md § Replies).
 *
 * The original is always read whole from the API — never through `gmail
 * read`'s capped view, which truncates past 30,000 characters (#153).
 */

import { AxiError } from "axi-sdk-js";
import type { gmail_v1 } from "googleapis";
import { translateGoogleError } from "../../google/client.js";
import { escapeHtml, parseAddressList, preserveSpacing, type Address } from "./compose.js";
import { parseCharset, partHeader } from "./mime.js";

export interface WholeMessage {
  id: string;
  threadId: string;
  labelIds: string[];
  internalDate: string;
  /** Header values keyed by lowercased name (the first of each). */
  headers: Map<string, string>;
  html?: string;
  plain?: string;
  /** Non-inline attachments: name and decoded size. */
  attachments: Array<{ name: string; size: number }>;
}

export const isDraft = (labelIds: readonly string[] | null | undefined): boolean =>
  (labelIds ?? []).includes("DRAFT");

/** Decode RFC 2047 encoded-words (`B` and `Q`); a value without any passes through. */
export function decodeWords(value: string): string {
  return value
    .replace(/(=\?[^?\s]+\?[BbQq]\?[^?\s]*\?=)\s+(?==\?[^?\s]+\?[BbQq]\?)/g, "$1")
    .replace(/=\?([^?\s]+)\?([BbQq])\?([^?\s]*)\?=/g, (_m, charset: string, enc: string, text) => {
      const bytes =
        enc.toUpperCase() === "B"
          ? Buffer.from(text, "base64")
          : Buffer.from(
              (text as string)
                .replace(/_/g, " ")
                .replace(/=([0-9A-Fa-f]{2})/g, (_x, h: string) =>
                  String.fromCharCode(parseInt(h, 16)),
                ),
              "latin1",
            );
      return bytes.toString(parseCharset(`charset=${charset}`));
    });
}

/** Mailboxes from a header value, encoded-words decoded. */
export function headerAddresses(value: string | undefined): Address[] {
  if (!value) return [];
  return parseAddressList(value).map((a) => ({ ...a, name: decodeWords(a.name) }));
}

/** Message ids (`<…>`) in a header value, in order. A bare id gains its brackets. */
export function messageIds(value: string | undefined): string[] {
  if (!value) return [];
  const found = value.match(/<[^<>\s]+>/g);
  if (found) return found;
  const bare = value.trim();
  return bare && !/\s/.test(bare) ? [`<${bare}>`] : [];
}

async function partText(
  api: gmail_v1.Gmail,
  account: string,
  messageId: string,
  part: gmail_v1.Schema$MessagePart,
): Promise<string> {
  let data = part.body?.data ?? undefined;
  if (!data && part.body?.attachmentId) {
    // Gmail hands a large text part over by reference, like an attachment.
    try {
      const res = await api.users.messages.attachments.get({
        userId: "me",
        messageId,
        id: part.body.attachmentId,
      });
      data = res.data.data ?? undefined;
    } catch (err) {
      throw translateGoogleError(err, { account, operation: "gmail.messages.attachments.get" });
    }
  }
  if (!data) return "";
  return Buffer.from(data, "base64url").toString(parseCharset(partHeader(part, "Content-Type")));
}

/** The message's first text/plain and text/html parts, whole, plus its attachments. */
export async function readMessageParts(
  api: gmail_v1.Gmail,
  account: string,
  msg: gmail_v1.Schema$Message,
): Promise<Pick<WholeMessage, "html" | "plain" | "attachments">> {
  const out: Pick<WholeMessage, "html" | "plain" | "attachments"> = { attachments: [] };
  const walk = async (part: gmail_v1.Schema$MessagePart | undefined): Promise<void> => {
    if (!part) return;
    const mime = (part.mimeType ?? "").toLowerCase();
    if (part.filename) {
      const disp = partHeader(part, "Content-Disposition")?.toLowerCase().trim() ?? "";
      const inline = disp ? disp.startsWith("inline") : Boolean(partHeader(part, "Content-ID"));
      if (!inline) out.attachments.push({ name: part.filename, size: part.body?.size ?? 0 });
      return;
    }
    if (mime.startsWith("multipart/")) {
      for (const child of part.parts ?? []) await walk(child);
      return;
    }
    if (mime === "text/html" && out.html === undefined) {
      out.html = await partText(api, account, msg.id ?? "", part);
    } else if (mime === "text/plain" && out.plain === undefined) {
      out.plain = await partText(api, account, msg.id ?? "", part);
    }
  };
  await walk(msg.payload);
  return out;
}

export function headerMap(msg: gmail_v1.Schema$Message): Map<string, string> {
  const headers = new Map<string, string>();
  for (const h of msg.payload?.headers ?? []) {
    const key = h.name?.toLowerCase();
    if (key && !headers.has(key)) headers.set(key, h.value ?? "");
  }
  return headers;
}

export async function wholeFromMessage(
  api: gmail_v1.Gmail,
  account: string,
  msg: gmail_v1.Schema$Message,
): Promise<WholeMessage> {
  return {
    id: msg.id ?? "",
    threadId: msg.threadId ?? "",
    labelIds: msg.labelIds ?? [],
    internalDate: msg.internalDate ?? "",
    headers: headerMap(msg),
    ...(await readMessageParts(api, account, msg)),
  };
}

/** One message, whole. 404 → `MESSAGE_NOT_FOUND`. */
export async function fetchMessageWhole(
  api: gmail_v1.Gmail,
  account: string,
  id: string,
): Promise<WholeMessage> {
  let msg: gmail_v1.Schema$Message;
  try {
    msg = (await api.users.messages.get({ userId: "me", id, format: "full" })).data;
  } catch (err) {
    const translated = translateGoogleError(err, { account, operation: "gmail.messages.get" });
    if (translated.code === "NOT_FOUND") {
      throw new AxiError(`No message with ID '${id}' in ${account}`, "MESSAGE_NOT_FOUND", [
        "Run `gws-axi gmail search --query <terms>` to find the message, then `gws-axi gmail read <thread-id>` for its message ids",
      ]);
    }
    throw translated;
  }
  return wholeFromMessage(api, account, msg);
}

export interface ThreadMessages {
  threadId: string;
  /** Oldest first. */
  messages: gmail_v1.Schema$Message[];
}

/**
 * A thread's messages, oldest first. An id that is not a thread id but a
 * message id resolves to that message's thread, as `gmail read` does.
 */
export async function fetchThread(
  api: gmail_v1.Gmail,
  account: string,
  id: string,
  format: "minimal" | "metadata" = "minimal",
): Promise<ThreadMessages> {
  const get = async (threadId: string) =>
    (
      await api.users.threads.get({
        userId: "me",
        id: threadId,
        format,
        ...(format === "metadata" ? { metadataHeaders: ["Message-ID", "Date", "From"] } : {}),
      })
    ).data;
  let thread: gmail_v1.Schema$Thread | undefined;
  try {
    thread = await get(id);
  } catch (err) {
    const translated = translateGoogleError(err, { account, operation: "gmail.threads.get" });
    if (translated.code !== "NOT_FOUND") throw translated;
  }
  if (!thread) {
    let threadId = "";
    try {
      const msg = (await api.users.messages.get({ userId: "me", id, format: "minimal" })).data;
      threadId = msg.threadId ?? "";
    } catch (err) {
      const translated = translateGoogleError(err, { account, operation: "gmail.messages.get" });
      if (translated.code !== "NOT_FOUND") throw translated;
    }
    if (!threadId) {
      throw new AxiError(`No thread or message with ID '${id}' in ${account}`, "THREAD_NOT_FOUND", [
        "Run `gws-axi gmail search --query <terms>` to find the thread id",
      ]);
    }
    try {
      thread = await get(threadId);
    } catch (err) {
      throw translateGoogleError(err, { account, operation: "gmail.threads.get" });
    }
  }
  const messages = [...(thread.messages ?? [])].sort(
    (a, b) => Number(a.internalDate ?? 0) - Number(b.internalDate ?? 0),
  );
  return { threadId: thread.id ?? id, messages };
}

/** The thread's latest message that is not a draft, or undefined. */
export function latestNonDraft(thread: ThreadMessages): gmail_v1.Schema$Message | undefined {
  return [...thread.messages].reverse().find((m) => !isDraft(m.labelIds));
}

export interface TargetRequest {
  replyTo?: string;
  thread?: string;
  /** The caller's command with `--reply-to <id>` in place of the target flags. */
  commandWith: (messageId: string) => string;
}

/**
 * The message a reply answers: `--reply-to` names it, `--thread` resolves to
 * the thread's latest non-draft message. A draft is never a target.
 */
export async function resolveReplyTarget(
  api: gmail_v1.Gmail,
  account: string,
  req: TargetRequest,
): Promise<WholeMessage> {
  if (req.thread !== undefined && req.replyTo === undefined) {
    const thread = await fetchThread(api, account, req.thread);
    const latest = latestNonDraft(thread);
    if (!latest?.id) {
      throw new AxiError(
        `Thread ${thread.threadId} has no message to reply to — only drafts`,
        "NO_REPLY_TARGET",
        [
          `Run \`gws-axi gmail drafts --thread ${thread.threadId}\` to see its drafts`,
          `Run \`gws-axi gmail draft --replace <draft-id> --body-file <path> --account ${account}\` to revise one of them`,
          "Nothing was drafted",
        ],
      );
    }
    return fetchMessageWhole(api, account, latest.id);
  }

  const original = await fetchMessageWhole(api, account, req.replyTo ?? "");
  if (req.thread !== undefined && original.threadId !== req.thread) {
    // `--thread` may name a message on the thread; compare by thread.
    const named = await fetchThread(api, account, req.thread);
    if (named.threadId !== original.threadId) {
      throw new AxiError(
        `Message ${original.id} is on thread ${original.threadId}, not ${req.thread}`,
        "VALIDATION_ERROR",
        [
          `Run \`${req.commandWith(original.id)}\` to reply to it on its own thread`,
          "Nothing was drafted",
        ],
      );
    }
  }
  if (isDraft(original.labelIds)) {
    const thread = await fetchThread(api, account, original.threadId);
    const latest = latestNonDraft(thread);
    throw new AxiError(
      `Message ${original.id} is a draft — a reply answers a message that was sent or received`,
      "REPLY_TARGET_IS_DRAFT",
      latest?.id
        ? [
            `The thread's latest non-draft message is ${latest.id}`,
            `Run \`${req.commandWith(latest.id)}\` to reply to it`,
            `Run \`gws-axi gmail drafts --thread ${original.threadId}\` to revise the draft instead`,
            "Nothing was drafted",
          ]
        : [
            `Thread ${original.threadId} has no non-draft message`,
            `Run \`gws-axi gmail read ${original.threadId}\` to see its messages`,
            "Nothing was drafted",
          ],
    );
  }
  return original;
}

/** Find the message on a thread whose `Message-ID` is `messageId`. */
export async function findByMessageId(
  api: gmail_v1.Gmail,
  account: string,
  threadId: string,
  messageId: string,
): Promise<gmail_v1.Schema$Message | undefined> {
  const thread = await fetchThread(api, account, threadId, "metadata");
  return thread.messages.find(
    (m) => !isDraft(m.labelIds) && messageIds(headerMap(m).get("message-id"))[0] === messageId,
  );
}

// ---------------------------------------------------------------------------
// Headers, recipients, subject

export interface ReplyHeaders {
  inReplyTo: string;
  references: string[];
}

/** RFC 5322 § 3.6.4: the parent's References (or single In-Reply-To), then its Message-ID. */
export function replyHeaders(original: WholeMessage, retry: string): ReplyHeaders {
  const own = messageIds(original.headers.get("message-id"))[0];
  if (!own) {
    throw new AxiError(
      `Message ${original.id} has no Message-ID header, so a reply cannot reference it`,
      "MESSAGE_ID_MISSING",
      [
        `Run \`gws-axi gmail read ${original.id} --headers\` to inspect its headers`,
        `Draft a new message instead: \`${retry}\``,
        "Nothing was drafted",
      ],
    );
  }
  let parents = messageIds(original.headers.get("references"));
  if (!parents.length) {
    const irt = messageIds(original.headers.get("in-reply-to"));
    if (irt.length === 1) parents = irt;
  }
  return { inReplyTo: own, references: [...parents.filter((id) => id !== own), own] };
}

/** `Re: ` added once; an existing `Re:`/`RE:`/`Re[2]:` is kept as-is. */
export function replySubject(subject: string): string {
  const s = decodeWords(subject).trim();
  return /^re\s*(\[\d+\])?\s*:/i.test(s) ? s : `Re: ${s}`;
}

export interface ReplyRecipients {
  to: Address[];
  cc: Address[];
}

/**
 * Gmail's defaults: Reply-To, else From; the original's To when this account
 * sent it. Reply-all adds the original's To and Cc, minus own addresses.
 */
export function replyRecipients(
  original: WholeMessage,
  self: ReadonlySet<string>,
  replyAll: boolean,
): ReplyRecipients {
  const h = (name: string) => headerAddresses(original.headers.get(name));
  const from = h("from");
  const replyTo = h("reply-to");
  const origTo = h("to");
  const origCc = h("cc");
  const isSelf = (a: Address) => self.has(a.address.toLowerCase());
  const sentBySelf = from.some(isSelf) && replyTo.length === 0;

  const seen = new Set<string>();
  const take = (list: Address[], dropSelf: boolean): Address[] =>
    list.filter((a) => {
      const key = a.address.toLowerCase();
      if (!key || seen.has(key) || (dropSelf && isSelf(a))) return false;
      seen.add(key);
      return true;
    });

  const to = sentBySelf ? take(origTo, false) : take(replyTo.length ? replyTo : from, false);
  if (!replyAll) return { to, cc: [] };
  const moreTo = take(origTo, true);
  return { to: [...to, ...moreTo], cc: take(origCc, true) };
}

/** The account's own addresses: itself plus its send-as aliases. */
export async function selfAddresses(
  api: gmail_v1.Gmail,
  account: string,
): Promise<{ addresses: Set<string>; failed?: string }> {
  const addresses = new Set([account.toLowerCase()]);
  try {
    const res = await api.users.settings.sendAs.list({ userId: "me" });
    for (const s of res.data.sendAs ?? []) {
      if (s.sendAsEmail) addresses.add(s.sendAsEmail.toLowerCase());
    }
    return { addresses };
  } catch (err) {
    const translated = translateGoogleError(err, {
      account,
      operation: "gmail.settings.sendAs.list",
    });
    return { addresses, failed: `${translated.code}: ${translated.message}` };
  }
}

// ---------------------------------------------------------------------------
// The quote

const QUOTE_STYLE =
  "margin:0px 0px 0px 0.8ex;border-left:1px solid rgb(204,204,204);padding-left:1ex";
const BLOCKQUOTE_OPEN = `<blockquote class="gmail_quote" style="${QUOTE_STYLE}">`;

/** Gmail's attribution date: `Mon, Dec 7, 2026 at 3:04 PM`, in this machine's zone. */
export function attributionDate(date: Date, timeZone?: string): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    weekday: "short",
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
  }).formatToParts(date);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  return `${get("weekday")}, ${get("month")} ${get("day")}, ${get("year")} at ${get("hour")}:${get("minute")} ${get("dayPeriod")}`;
}

/** `On <date> Alice Example &lt;<a href="mailto:…">…</a>&gt; wrote:` as Gmail writes it. */
export function attributionHtml(original: WholeMessage, timeZone?: string): string {
  const from = headerAddresses(original.headers.get("from"))[0];
  const who = from
    ? `${from.name ? `${escapeHtml(from.name)} ` : ""}&lt;<a href="mailto:${escapeHtml(from.address)}">${escapeHtml(from.address)}</a>&gt;`
    : "Unknown sender";
  const ms = Date.parse(original.headers.get("date") ?? "");
  const fallback = Number(original.internalDate);
  const when = !Number.isNaN(ms)
    ? new Date(ms)
    : original.internalDate && Number.isFinite(fallback)
      ? new Date(fallback)
      : undefined;
  return `${when ? `On ${attributionDate(when, timeZone)} ` : ""}${who} wrote:`;
}

/**
 * The original's HTML ready to sit inside a blockquote: the body content only,
 * without scripts, styles and comments, and with `cid:` images replaced by
 * their alt text (the inline parts are not re-attached). Its own blockquotes
 * are left alone, so earlier quote levels stay nested.
 */
export function quotableHtml(html: string): string {
  let s = html.replace(/<!--[\s\S]*?-->/g, "");
  const body = /<body\b[^>]*>([\s\S]*?)<\/body\s*>/i.exec(s);
  if (body) {
    s = body[1];
  } else {
    s = s
      .replace(/<!doctype[^>]*>/gi, "")
      .replace(/<head\b[\s\S]*?<\/head\s*>/gi, "")
      .replace(/<\/?html\b[^>]*>/gi, "")
      .replace(/<\/?body\b[^>]*>/gi, "");
  }
  s = s.replace(/<(script|style)\b[\s\S]*?<\/\1\s*>/gi, "");
  s = s.replace(/<img\b[^>]*>/gi, (tag) => {
    if (!/\bsrc\s*=\s*["']?\s*cid:/i.test(tag)) return tag;
    const alt = /\balt\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(tag);
    const text = alt ? (alt[1] ?? alt[2] ?? alt[3] ?? "") : "";
    return text.replace(/</g, "&lt;").replace(/>/g, "&gt;");
  });
  return s.trim();
}

/**
 * A plain-text original as HTML: escaped, lines joined with `<br>`,
 * indentation kept, and `>`-prefixed lines nested one blockquote per level.
 */
export function plainToQuotedHtml(text: string): string {
  const lines = text.replace(/\r\n?/g, "\n").replace(/\n+$/, "").split("\n");
  let depth = 0;
  let out = "";
  let first = true;
  for (const raw of lines) {
    const m = /^((?:>[ \t]?)*)(.*)$/.exec(raw) as RegExpExecArray;
    const level = (m[1].match(/>/g) ?? []).length;
    while (depth < level) {
      out += BLOCKQUOTE_OPEN;
      depth++;
      first = true;
    }
    while (depth > level) {
      out += "</blockquote>";
      depth--;
      first = true;
    }
    out += `${first ? "" : "<br>"}${preserveSpacing(escapeHtml(m[2]))}`;
    first = false;
  }
  while (depth-- > 0) out += "</blockquote>";
  return `<div dir="ltr">${out}</div>`;
}

/** The whole `gmail_quote` block appended after the new text. */
export function quoteBlock(original: WholeMessage, timeZone?: string): string {
  const inner =
    original.html !== undefined && original.html.trim() !== ""
      ? quotableHtml(original.html)
      : plainToQuotedHtml(original.plain ?? "");
  return (
    `<br><div class="gmail_quote"><div dir="ltr" class="gmail_attr">${attributionHtml(original, timeZone)}<br></div>` +
    `${BLOCKQUOTE_OPEN}${inner}</blockquote></div>`
  );
}

/** Does this HTML carry a Gmail quote block? */
export const hasQuote = (html: string | undefined): boolean =>
  Boolean(html && /class\s*=\s*["']?gmail_quote/i.test(html));
