/**
 * RFC 5322 message builder for draft creation.
 *
 * Drafts go out as a single `text/html` part carrying the rendered `--body`
 * markdown. Gmail's composer adopts exactly one part of a draft as its editing
 * surface and discards the rest, so a message offering only HTML leaves it no
 * choice — the composer opens in rich text, our markup survives the human's
 * edits, and Gmail generates the `text/plain` alternative itself on send.
 *
 * Both alternatives were tried and rejected against live sends:
 *
 * - Single-part `text/plain` (the original bug) drops the composer into
 *   plain-text mode. On send Gmail hard-wraps at ~70 columns with real CRLFs
 *   and ships no HTML alternative, so recipients get ragged columns nothing
 *   can reflow — while the compose window still shows the original unwrapped
 *   paragraphs, hiding the damage until the message is gone.
 * - `multipart/alternative` (plain + HTML) fixes the wrapping but is a coin
 *   flip: two identically-built drafts behaved differently, one keeping our
 *   rendered markup and one adopting the plain part and delivering the raw
 *   markdown source to the reader — `**bold**` and `[text](url)` and all.
 *
 * See specs/commands/gmail-draft.md ("Message structure", "Body rendering").
 */

import addressparser from "addressparser";
import { marked } from "marked";

/** One mailbox: a display name (may be empty) and an address. */
export interface Address {
  name: string;
  address: string;
}

export interface ComposeFields {
  /** Sender — the authenticated account's address. */
  from: string;
  /** Raw flag values (`a@example.com`, `"Doe, J" <j@example.com>`) or parsed mailboxes. */
  to: Array<string | Address>;
  cc?: Array<string | Address>;
  bcc?: Array<string | Address>;
  subject: string;
  /** A reply's `In-Reply-To`: the original's `Message-ID`, brackets included. */
  inReplyTo?: string;
  /** A reply's `References`: message ids, oldest first, brackets included. */
  references?: string[];
  /**
   * HTML appended after the rendered body inside the same `<body>` — a reply's
   * `gmail_quote` block. Still one `text/html` part (spec § Replies).
   */
  appendHtml?: string;
  /** Markdown source, rendered to the HTML body — unless `plain` is set. */
  body: string;
  /**
   * Treat `body` as literal text rather than markdown. Still sends a single
   * `text/html` part (reverting to `text/plain` is the original defect); the
   * HTML is built structurally instead of through the markdown renderer.
   */
  plain?: boolean;
  /** Files to attach, already read. */
  attachments?: Attachment[];
}

export interface Attachment {
  /** The name the recipient sees. */
  name: string;
  mimeType: string;
  content: Buffer;
}

/** Gmail's limit on a message's attachments, before transfer encoding. */
export const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;

/** Split a comma-separated recipient flag into trimmed, non-empty addresses. */
export function parseRecipients(value: string): string[] {
  return value
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

const isAscii = (value: string): boolean =>
  [...value].every((ch) => (ch.codePointAt(0) ?? 0) <= 0x7f);

/**
 * RFC 2047 "encoded-word" wrap a header value when it carries non-ASCII.
 * Pure-ASCII values pass through untouched so common subjects stay readable
 * on the wire.
 */
function encodeHeaderValue(value: string): string {
  if (isAscii(value)) return value;
  return `=?UTF-8?B?${Buffer.from(value, "utf8").toString("base64")}?=`;
}

/**
 * Render the body markdown to an HTML document.
 *
 * `breaks: true` is deliberate: email bodies carry meaningful single-line
 * breaks (signature blocks, addresses, value lists), and markdown's default of
 * collapsing them into spaces would silently reflow content the author laid
 * out. The flip side — a pre-wrapped body keeps its wrapping — is why
 * DRAFT_HELP tells callers not to hard-wrap.
 */
export function renderMarkdown(body: string): string {
  return `<html><body>${renderMarkdownFragment(body)}</body></html>`;
}

/** The markdown body as an HTML fragment, without the document wrapper. */
export function renderMarkdownFragment(body: string): string {
  return marked.parse(body, { gfm: true, breaks: true, async: false });
}

export function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/**
 * Keep indentation and column alignment that HTML would otherwise collapse.
 *
 * Leading spaces become `&nbsp;` outright; an internal run keeps one real
 * space — a wrap point, so the line still reflows — and pads the rest. This is
 * what Gmail itself does when it converts plain text to HTML, so it is known to
 * survive the composer.
 */
export function preserveSpacing(line: string): string {
  return line
    .replace(/\t/g, "    ")
    .replace(/^ +/, (run) => "&nbsp;".repeat(run.length))
    .replace(/ {2,}/g, (run) => ` ${"&nbsp;".repeat(run.length - 1)}`);
}

/**
 * Render the body as literal text: no markdown, so `*`, `_`, `#` and friends
 * reach the reader exactly as written. Blank line starts a paragraph, a single
 * newline is a line break — the same block semantics as the markdown path, so
 * `--plain` changes how the body is interpreted, not how it is laid out.
 */
export function renderPlainText(body: string): string {
  return `<html><body>${renderPlainFragment(body)}</body></html>`;
}

/** The literal-text body as an HTML fragment, without the document wrapper. */
export function renderPlainFragment(body: string): string {
  const blocks = body
    .replace(/\r\n/g, "\n")
    .split(/\n{2,}/)
    .filter((block) => block.trim() !== "")
    .map((block) => {
      const lines = escapeHtml(block).split("\n").map(preserveSpacing);
      return `<p>${lines.join("<br>")}</p>`;
    });
  return blocks.join("\n");
}

/**
 * RFC 2047 `B` encoded-words for a non-ASCII header value, each 64
 * characters at most (RFC 2047's limit is 75) and split on character boundaries (never inside a UTF-8
 * sequence), separated by a space so the header folds between them. The
 * space between adjacent encoded-words is dropped on decoding (RFC 2047 § 6.2).
 */
export function encodeWords(value: string): string {
  if (isAscii(value)) return value;
  const words: string[] = [];
  let chunk = "";
  for (const ch of value) {
    // 39 bytes → 52 base64 characters + the 12 of `=?UTF-8?B?…?=` = 64, so
    // even the first word fits a line after `Subject: `.
    if (Buffer.byteLength(chunk + ch, "utf8") > 39) {
      words.push(chunk);
      chunk = "";
    }
    chunk += ch;
  }
  if (chunk) words.push(chunk);
  return words.map((w) => `=?UTF-8?B?${Buffer.from(w, "utf8").toString("base64")}?=`).join(" ");
}

/** Split an address flag into mailboxes, keeping a comma inside a quoted name. */
export function parseAddressList(value: string): Address[] {
  const out: Address[] = [];
  const walk = (list: addressparser.EmailAddress[]) => {
    for (const a of list) {
      if (a.group) walk(a.group);
      else if (a.address || a.name) out.push({ name: a.name ?? "", address: a.address ?? "" });
    }
  };
  walk(addressparser(value));
  return out;
}

/**
 * One mailbox for a header: a bare address, a plain or quoted ASCII name, or
 * encoded-words for a non-ASCII name (an encoded-word may not sit in quotes).
 */
export function formatAddress(a: Address): string {
  const name = a.name.trim();
  if (!name || name === a.address) return a.address;
  if (!isAscii(name)) return `${encodeWords(name)} <${a.address}>`;
  const phrase = /^[A-Za-z0-9!#$%&'*+\-/=?^_`{|}~ ]+$/.test(name)
    ? name
    : `"${name.replace(/[\\"]/g, "\\$&")}"`;
  return `${phrase} <${a.address}>`;
}

function formatAddresses(list: Array<string | Address>): string {
  return list
    .flatMap((entry) => (typeof entry === "string" ? parseAddressList(entry) : [entry]))
    .map(formatAddress)
    .join(", ");
}

/**
 * `Name: value` folded per RFC 5322 § 2.2.3: lines kept to 78 characters by
 * breaking at whitespace (CRLF + the space), where a token allows. A single
 * token longer than the line is left whole — never split mid-token.
 */
export function foldHeader(name: string, value: string): string {
  const tokens = value.split(" ");
  const lines: string[] = [];
  let line = `${name}:`;
  for (const token of tokens) {
    if (line.length + 1 + token.length > 78 && line.trim() !== `${name}:`) {
      lines.push(line);
      line = "";
    }
    line += ` ${token}`;
  }
  lines.push(line);
  return lines.join("\r\n");
}

/** Base64 with CRLF line endings wrapped at 76 columns (RFC 2045). */
function encodeBody(content: string | Buffer): string {
  return (typeof content === "string" ? Buffer.from(content, "utf8") : content)
    .toString("base64")
    .replace(/(.{76})/g, "$1\r\n");
}

/**
 * A `filename` parameter that survives any name. ASCII names are quoted as-is.
 * Anything else is an RFC 2047 encoded-word inside the quotes — not RFC 2231's
 * `filename*`, which Gmail ignores in favour of a mangled ASCII fallback
 * (observed: `Résumé — draft.md` stored as `R_sum_ _ draft.md`). The encoded-word
 * form is what Gmail itself writes.
 */
export function filenameParams(name: string): string {
  const value = encodeHeaderValue(name);
  return `filename="${value === name ? name.replace(/[\\"]/g, "\\$&") : value}"`;
}

/**
 * Build the RFC 5322 message for `users.drafts.create`.
 *
 * Without attachments: the single `text/html` part, as specified. With them:
 * `multipart/mixed` whose first part is that same single `text/html` part and
 * whose remaining parts are the files — the body still offers the composer
 * exactly one text part to adopt (specs/commands/gmail-draft.md § Attachments).
 */
export function buildMessage(fields: ComposeFields, boundary?: string): string {
  const headers: string[] = [`From: ${fields.from}`, foldHeader("To", formatAddresses(fields.to))];
  if (fields.cc?.length) headers.push(foldHeader("Cc", formatAddresses(fields.cc)));
  if (fields.bcc?.length) headers.push(foldHeader("Bcc", formatAddresses(fields.bcc)));
  headers.push(foldHeader("Subject", encodeWords(fields.subject)));
  if (fields.inReplyTo) headers.push(foldHeader("In-Reply-To", fields.inReplyTo));
  if (fields.references?.length)
    headers.push(foldHeader("References", fields.references.join(" ")));
  headers.push("MIME-Version: 1.0");

  const html = renderHtmlBody(fields);
  const htmlHeaders = [
    'Content-Type: text/html; charset="UTF-8"',
    "Content-Transfer-Encoding: base64",
  ];
  if (!fields.attachments?.length) {
    return `${[...headers, ...htmlHeaders].join("\r\n")}\r\n\r\n${encodeBody(html)}`;
  }

  const b = boundary ?? `gws-axi-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  headers.push(`Content-Type: multipart/mixed; boundary="${b}"`);
  const parts = [`${htmlHeaders.join("\r\n")}\r\n\r\n${encodeBody(html)}`];
  for (const a of fields.attachments) {
    parts.push(
      [
        `Content-Type: ${a.mimeType}; ${filenameParams(a.name).replace(/^filename/, "name")}`,
        `Content-Disposition: attachment; ${filenameParams(a.name)}`,
        "Content-Transfer-Encoding: base64",
      ].join("\r\n") + `\r\n\r\n${encodeBody(a.content)}`,
    );
  }
  const body = parts.map((p) => `--${b}\r\n${p}`).join("\r\n") + `\r\n--${b}--`;
  return `${headers.join("\r\n")}\r\n\r\n${body}`;
}

/** The complete `text/html` document the draft carries: body, then any appended quote. */
export function renderHtmlBody(
  fields: Pick<ComposeFields, "body" | "plain" | "appendHtml">,
): string {
  const fragment = fields.plain
    ? renderPlainFragment(fields.body)
    : renderMarkdownFragment(fields.body);
  return `<html><body>${fragment}${fields.appendHtml ?? ""}</body></html>`;
}

/** The message base64url-encoded, for a `raw` field. */
export function buildRawMessage(fields: ComposeFields): string {
  return Buffer.from(buildMessage(fields), "utf8").toString("base64url");
}
