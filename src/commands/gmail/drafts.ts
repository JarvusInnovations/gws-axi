import { AxiError } from "axi-sdk-js";
import { gmailClient } from "../../google/client.js";
import { field, renderListResponse } from "../../output/index.js";
import { extraArgumentError, parseArgs, type FlagSpec } from "../../util/flags.js";
import { fetchThread, headerMap, messageIds } from "./reply.js";
import { listThreadDrafts } from "./thread-drafts.js";

export const DRAFTS_HELP = `usage: gws-axi gmail drafts --thread <thread-id>
flags[2]:
  --thread <thread-id> REQUIRED — the thread whose unsent drafts to list (a
                       message id resolves to its thread)
  --account <email>    Account override when 2+ are configured
examples:
  gws-axi gmail drafts --thread 18c2f0a1b2c3d4e5
output:
  drafts[N]{draft_id,message_id,date,reply_to,first_words}, oldest first.
  reply_to is the message id the draft answers (none = a draft with no reply
  headers, made before gmail draft built real replies). first_words is the
  start of the draft's NEW text, never the quote.
notes:
  Check this before drafting a reply: a second draft on a thread can be sent
  by mistake. Revise one in place with \`gws-axi gmail draft --replace <draft-id>\`.
  For every draft of the account: \`gws-axi gmail search --in DRAFT\`.
`;

export const DRAFTS_FLAGS: FlagSpec = { value: ["--thread"], boolean: [] };

export async function gmailDraftsCommand(account: string, args: string[]): Promise<string> {
  const parsed = parseArgs(args, DRAFTS_FLAGS, "gmail drafts");
  if (parsed.positionals.length) {
    throw extraArgumentError(
      parsed,
      parsed.positionals,
      "Usage: gws-axi gmail drafts --thread <thread-id>",
    );
  }
  const threadArg = parsed.values["--thread"];
  if (!threadArg) {
    throw new AxiError("--thread is required", "VALIDATION_ERROR", [
      "Usage: gws-axi gmail drafts --thread <thread-id>",
      "Run `gws-axi gmail search --in DRAFT` to list every draft of the account",
    ]);
  }

  const api = await gmailClient(account);
  const thread = await fetchThread(api, account, threadArg, "metadata");
  const byMessageId = new Map<string, string>();
  for (const m of thread.messages) {
    const id = messageIds(headerMap(m).get("message-id"))[0];
    if (id && m.id && !(m.labelIds ?? []).includes("DRAFT")) byMessageId.set(id, m.id);
  }
  const drafts = await listThreadDrafts(api, account, thread.threadId);
  const rows = drafts.map((d) => ({
    draft_id: d.draftId,
    message_id: d.message.id,
    date: d.date,
    reply_to: d.inReplyTo ? (byMessageId.get(d.inReplyTo) ?? d.inReplyTo) : "none",
    first_words: d.firstWords,
  }));

  const suggestions: string[] = [];
  if (rows.length === 0) {
    suggestions.push(
      `Run \`gws-axi gmail draft --thread ${thread.threadId} --body-file <path> --account ${account}\` to draft a reply to its latest message`,
    );
  } else {
    const one = rows.length === 1 ? rows[0] : undefined;
    suggestions.push(
      `Run \`gws-axi gmail read ${one?.message_id ?? "<message_id>"} --message-only\` to view ${one ? "it" : "one"}`,
    );
    suggestions.push(
      `Run \`gws-axi gmail draft --replace ${one?.draft_id ?? "<draft_id>"} --body-file <path> --account ${account}\` to replace ${one ? "it" : "one"} in place`,
    );
    if (rows.some((r) => r.reply_to === "none")) {
      suggestions.push(
        "A draft with reply_to: none has no reply headers; replacing it upgrades it to a real reply to the thread's latest message",
      );
    }
  }

  return renderListResponse({
    header: { account, thread: thread.threadId },
    summary: { count: rows.length },
    name: "drafts",
    items: rows,
    schema: [
      field("draft_id"),
      field("message_id"),
      field("date"),
      field("reply_to"),
      field("first_words"),
    ],
    suggestions,
    emptyMessage: `none — no unsent drafts on thread ${thread.threadId}`,
  });
}
