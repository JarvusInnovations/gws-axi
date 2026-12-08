/**
 * The account's drafts on a thread: lookup, summary and matching to the
 * message they reply to (specs/commands/gmail-draft.md § Revising a draft,
 * specs/commands/gmail-drafts.md).
 */

import { AxiError } from "axi-sdk-js";
import type { gmail_v1 } from "googleapis";
import { translateGoogleError } from "../../google/client.js";
import { sentTime } from "./read.js";
import { headerMap, messageIds, wholeFromMessage, type WholeMessage } from "./reply.js";

export interface ThreadDraft {
  draftId: string;
  message: WholeMessage;
  /** Local-offset ISO of the draft's Date header (or internal date). */
  date: string;
  /** The `In-Reply-To` message id, or "" when the draft has none. */
  inReplyTo: string;
  firstWords: string;
}

const ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
};

/**
 * The first 60 characters of a draft's NEW text — never the quote: the HTML
 * up to the `gmail_quote` block (tags stripped), else the plain part up to an
 * `On … wrote:` line or the first `>` line.
 */
export function firstWords(html: string | undefined, plain: string | undefined): string {
  let text: string;
  if (html !== undefined && html.trim() !== "") {
    const cut = html.search(/<div[^>]*class\s*=\s*["']?gmail_quote|<blockquote/i);
    text = (cut === -1 ? html : html.slice(0, cut))
      .replace(/<(script|style|head)\b[\s\S]*?<\/\1\s*>/gi, " ")
      .replace(/<br\s*\/?>|<\/p>|<\/div>|<\/li>/gi, " ")
      .replace(/<[^>]+>/g, "")
      .replace(/&(#\d+|#x[0-9a-f]+|[a-z]+);/gi, (m, e: string) => {
        if (e[0] === "#") {
          const code = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : Number(e.slice(1));
          return Number.isFinite(code) ? String.fromCodePoint(code) : m;
        }
        return ENTITIES[e.toLowerCase()] ?? m;
      });
  } else {
    const lines: string[] = [];
    for (const line of (plain ?? "").split(/\r?\n/)) {
      if (/^\s*>/.test(line) || /^On .+wrote:\s*$/.test(line)) break;
      lines.push(line);
    }
    text = lines.join(" ");
  }
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > 60 ? `${flat.slice(0, 59).trimEnd()}…` : flat;
}

export async function summarizeDraft(
  api: gmail_v1.Gmail,
  account: string,
  draft: gmail_v1.Schema$Draft,
): Promise<ThreadDraft> {
  const message = await wholeFromMessage(api, account, draft.message ?? {});
  return {
    draftId: draft.id ?? "",
    message,
    date: sentTime(message.headers.get("date") ?? "", message.internalDate),
    inReplyTo: messageIds(message.headers.get("in-reply-to"))[0] ?? "",
    firstWords: firstWords(message.html, message.plain),
  };
}

async function getDraft(
  api: gmail_v1.Gmail,
  account: string,
  id: string,
): Promise<gmail_v1.Schema$Draft> {
  try {
    return (await api.users.drafts.get({ userId: "me", id, format: "full" })).data;
  } catch (err) {
    throw translateGoogleError(err, { account, operation: "gmail.drafts.get" });
  }
}

/** Every draft of the account whose message is on `threadId`, oldest first. */
export async function listThreadDrafts(
  api: gmail_v1.Gmail,
  account: string,
  threadId: string,
): Promise<ThreadDraft[]> {
  const ids: string[] = [];
  let pageToken: string | undefined;
  do {
    let res: gmail_v1.Schema$ListDraftsResponse;
    try {
      res = (await api.users.drafts.list({ userId: "me", maxResults: 500, pageToken })).data;
    } catch (err) {
      throw translateGoogleError(err, { account, operation: "gmail.drafts.list" });
    }
    for (const d of res.drafts ?? []) {
      if (d.id && d.message?.threadId === threadId) ids.push(d.id);
    }
    pageToken = res.nextPageToken ?? undefined;
  } while (pageToken);
  const drafts: ThreadDraft[] = [];
  for (const id of ids)
    drafts.push(await summarizeDraft(api, account, await getDraft(api, account, id)));
  return drafts.sort((a, b) => Number(a.message.internalDate) - Number(b.message.internalDate));
}

/**
 * The draft `--replace` names. A message id of a draft is recognized and the
 * error gives its draft id; anything else is not a draft of this account.
 */
export async function loadDraftForReplace(
  api: gmail_v1.Gmail,
  account: string,
  id: string,
  commandWith: (draftId: string) => string,
): Promise<ThreadDraft> {
  try {
    const draft = (await api.users.drafts.get({ userId: "me", id, format: "full" })).data;
    return await summarizeDraft(api, account, draft);
  } catch (err) {
    if (err instanceof AxiError) throw err;
    const translated = translateGoogleError(err, { account, operation: "gmail.drafts.get" });
    if (translated.code !== "NOT_FOUND" && translated.code !== "VALIDATION_ERROR") throw translated;
  }
  // Not a draft id. Is it the message id of one of this account's drafts?
  let msg: gmail_v1.Schema$Message | undefined;
  try {
    msg = (await api.users.messages.get({ userId: "me", id, format: "minimal" })).data;
  } catch {
    msg = undefined;
  }
  if (msg?.labelIds?.includes("DRAFT") && msg.threadId) {
    const onThread = await listThreadDrafts(api, account, msg.threadId);
    const owner = onThread.find((d) => d.message.id === id);
    if (owner) {
      throw new AxiError(
        `${id} is the message id of draft ${owner.draftId}, not a draft id`,
        "DRAFT_NOT_FOUND",
        [`Run \`${commandWith(owner.draftId)}\` to replace it`, "Nothing was drafted"],
      );
    }
  }
  throw new AxiError(
    msg
      ? `${id} is a message, not a draft of ${account}`
      : `No draft with ID '${id}' in ${account}`,
    "DRAFT_NOT_FOUND",
    [
      "A draft made under another account is invisible to this one — pass that account with --account",
      msg?.threadId
        ? `Run \`gws-axi gmail drafts --thread ${msg.threadId}\` to list the drafts on its thread`
        : "Run `gws-axi gmail search --in DRAFT` to list this account's drafts",
      "Nothing was drafted",
    ],
  );
}

/** Does this message id appear as the `Message-ID` of a message (headers already read)? */
export function messageIdOf(msg: gmail_v1.Schema$Message): string {
  return messageIds(headerMap(msg).get("message-id"))[0] ?? "";
}

export interface DraftMatch {
  /** Drafts whose In-Reply-To is the target's Message-ID. */
  matches: ThreadDraft[];
  /** Drafts with no In-Reply-To at all (made before real replies). */
  legacy: ThreadDraft[];
}

export function matchDrafts(drafts: ThreadDraft[], targetMessageId: string): DraftMatch {
  return {
    matches: drafts.filter((d) => d.inReplyTo === targetMessageId),
    legacy: drafts.filter((d) => d.inReplyTo === ""),
  };
}
