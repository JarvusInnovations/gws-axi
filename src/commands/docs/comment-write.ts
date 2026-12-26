import { AxiError } from "axi-sdk-js";
import type { docs_v1, drive_v3 } from "googleapis";
import { docsClient, driveClient, translateGoogleError } from "../../google/client.js";
import {
  type CommentFile,
  type FileLabels,
  createFileComment,
  createReply,
  fileNotFound,
  findFileLevelDuplicate,
  getCommentFile,
  getThread,
  listThreads,
  mayHaveWritten,
  newestReplyIsDuplicate,
  normalizeText,
  unconfirmed,
} from "../../google/drive-comments.js";
import { field, joinBlocks, renderHelp, renderList, renderObject } from "../../output/index.js";
import { type FlagSpec, type ParsedArgs, parseArgs } from "../../util/flags.js";
import { readSource } from "../../util/source.js";
import { renderThread, threadTruncated } from "./comments.js";
import { buildContext, collectMatches } from "./find.js";
import { flattenTabInfos } from "./tabs.js";
import { isStaleRevision } from "./write.js";

/**
 * `comment-add`, `comment-reply`, `comment-resolve` under `docs`, `sheets` and
 * `slides` (specs/commands/docs-comments-write.md). Reply and resolve go
 * through Drive for every file type; an add with `--quote` on a Doc goes
 * through the Docs API's `insertComment`, the only request that anchors a
 * comment to text the way the editor does. Every write is checked against the
 * thread first, because a repeated comment notifies people twice.
 */

export type CommentService = "docs" | "sheets" | "slides";

export interface CommentWriteOptions {
  service: CommentService;
  labels: FileLabels;
}

export const COMMENT_WRITE_LABELS: Record<CommentService, FileLabels> = {
  docs: { resource: "document", notFoundCode: "DOCUMENT_NOT_FOUND" },
  sheets: { resource: "spreadsheet", notFoundCode: "SPREADSHEET_NOT_FOUND" },
  slides: { resource: "presentation", notFoundCode: "PRESENTATION_NOT_FOUND" },
};

/** insertComment's limit (observed: a 400 past 2048 UTF-8 code units). */
const ANCHORED_MAX_BYTES = 2048;
const NEAR_MISS_LIMIT = 10;

const NOTIFY_NOTE = `Google notifies people as it does for a comment made in the editor: the
  file's owner and the thread's participants, by their settings. +name@domain
  or @name@domain in the text is a mention and notifies that person (a bare
  address is not). The text is sent literally; there is no Markdown.`;

const ID_ARG: Record<CommentService, string> = {
  docs: "<fileId>             The Doc (or spreadsheet / presentation) ID",
  sheets: "<spreadsheetId>      The spreadsheet ID (the portion of the URL after /d/)",
  slides: "<presentationId>     The presentation ID (the portion of the URL after /d/)",
};

const ID_NAME: Record<CommentService, string> = {
  docs: "<fileId>",
  sheets: "<spreadsheetId>",
  slides: "<presentationId>",
};

// ---------------------------------------------------------------------------
// Help + flags

export function commentAddHelp(service: CommentService): string {
  const id = ID_NAME[service];
  if (service === "docs") {
    return `usage: gws-axi docs comment-add ${id} (<text> | - | --content <text>) [--quote <text> [--occurrence <n>]] [--tab <id>] [flags]
args[2]:
  ${ID_ARG.docs}
  <text>               The comment; \`-\` reads it from stdin (or use --content)
flags[6]:
  --content <text>     The comment text, when it starts with -- or is awkward to quote
  --quote <text>       Anchor the comment to this exact text (case-sensitive, within
                       one paragraph) — Docs only. Must match once unless --occurrence
  --occurrence <n>     Which match of --quote, 1-based, in the order QUOTE_AMBIGUOUS lists
  --tab <id>           Search --quote in this tab only (default: every tab)
  --allow-duplicate    Post even if you already have an open comment with this text there
  --account <email>    REQUIRED when 2+ accounts are authenticated
examples:
  gws-axi docs comment-add 1BxAbc... "Is this still true?" --quote "launch in Q3" --account you@example.com
  gws-axi docs comment-add 1BxAbc... "Reviewed — looks good overall" --account you@example.com
  echo "Source?" | gws-axi docs comment-add 1BxAbc... - --quote "40% faster" --account you@example.com
output:
  action (created | unchanged), the file, the new thread's id, anchored (yes,
  with quote, tab and occurrence — or "no — file-level comment"), mentioned
  (when the text mentions anyone), and the thread read back in the shape
  \`docs comments\` prints.
notes:
  With --quote the comment is anchored to that text in the editor (Docs
  insertComment). Without it, or on a spreadsheet or presentation, it is a
  file-level comment attached to no text, cell or slide — the output says so.
  No match, or several without --occurrence, is an error that writes nothing
  and lists the candidates. An open comment of yours with the same text on the
  same text (or file-level) already there is \`unchanged\` — nothing is posted
  twice unless --allow-duplicate.
  ${NOTIFY_NOTE}
`;
  }
  const noun = service === "sheets" ? "spreadsheet" : "presentation";
  return `usage: gws-axi ${service} comment-add ${id} (<text> | - | --content <text>) [flags]
args[2]:
  ${ID_ARG[service]}
  <text>               The comment; \`-\` reads it from stdin (or use --content)
flags[3]:
  --content <text>     The comment text, when it starts with -- or is awkward to quote
  --allow-duplicate    Post even if you already have an open file-level comment with this text
  --account <email>    REQUIRED when 2+ accounts are authenticated
examples:
  gws-axi ${service} comment-add 1AbC... "Numbers updated for Q4" --account you@example.com
output:
  action (created | unchanged), the ${noun}, the new thread's id,
  anchored: no — file-level comment, and the thread read back in the shape
  \`${service} comments\` prints.
notes:
  A ${noun} comment written here is file-level: Google's APIs cannot anchor
  a comment to a ${service === "sheets" ? "cell or range" : "slide or shape"}, so there is no --quote. An open
  file-level comment of yours with the same text is \`unchanged\` unless
  --allow-duplicate.
  ${NOTIFY_NOTE}
`;
}

export function commentReplyHelp(service: CommentService): string {
  const id = ID_NAME[service];
  return `usage: gws-axi ${service} comment-reply ${id} <commentId> (<text> | - | --content <text>) [flags]
args[3]:
  ${ID_ARG[service]}
  <commentId>          The thread's id, as \`gws-axi ${service} comments\` lists it
  <text>               The reply; \`-\` reads it from stdin (or use --content)
flags[4]:
  --content <text>     The reply text, when it starts with -- or is awkward to quote
  --reopen             Allow replying to a resolved thread — the reply reopens it
  --allow-duplicate    Post even if the thread's newest reply is already yours with this text
  --account <email>    REQUIRED when 2+ accounts are authenticated
examples:
  gws-axi ${service} comment-reply 1BxAbc... AAAB... "Fixed in the latest draft" --account you@example.com
output:
  action (replied | unchanged), the file, the thread id, mentioned (when the
  reply mentions anyone), and the thread read back. reopened: true when the
  reply reopened a resolved thread.
notes:
  A reply to a resolved thread reopens it for everyone on it (Google does
  this), so it is refused as THREAD_RESOLVED unless --reopen. If the thread's
  newest reply is already yours with the same text, nothing is posted
  (\`unchanged\`) unless --allow-duplicate — a retry never posts twice.
  ${NOTIFY_NOTE}
`;
}

export function commentResolveHelp(service: CommentService): string {
  const id = ID_NAME[service];
  return `usage: gws-axi ${service} comment-resolve ${id} <commentId> [--reopen] [--message <text>] [flags]
args[2]:
  ${ID_ARG[service]}
  <commentId>          The thread's id, as \`gws-axi ${service} comments\` lists it
flags[3]:
  --reopen             Reopen a resolved thread instead of resolving it
  --message <text>     A closing (or reopening) note posted with the action
  --account <email>    REQUIRED when 2+ accounts are authenticated
examples:
  gws-axi ${service} comment-resolve 1BxAbc... AAAB... --account you@example.com
  gws-axi ${service} comment-resolve 1BxAbc... AAAB... --message "Done in v3" --account you@example.com
  gws-axi ${service} comment-resolve 1BxAbc... AAAB... --reopen --account you@example.com
output:
  action (resolved | reopened | unchanged), the file, the thread id, and the
  thread read back; the undo line is the opposite command.
notes:
  Idempotent: resolving a resolved thread (or reopening an open one) is
  \`unchanged\` and sends nothing — a --message is then not posted either.
  Google notifies the thread's participants of a resolve or reopen.
`;
}

const quoteHint = (service: CommentService): string =>
  `${service} comment-add has no --quote: Google's APIs cannot anchor a comment to a ${service === "sheets" ? "cell or range" : "slide or shape"} — drop it for a file-level comment`;

export function commentAddFlags(service: CommentService): FlagSpec {
  if (service === "docs") {
    return {
      value: ["--content", "--quote", "--occurrence", "--tab"],
      boolean: ["--allow-duplicate"],
    };
  }
  const hint = quoteHint(service);
  return {
    value: ["--content"],
    boolean: ["--allow-duplicate"],
    hints: { "--quote": hint, "--occurrence": hint, "--tab": hint },
  };
}

export const COMMENT_REPLY_FLAGS: FlagSpec = {
  value: ["--content"],
  boolean: ["--reopen", "--allow-duplicate"],
};

export const COMMENT_RESOLVE_FLAGS: FlagSpec = {
  value: ["--message"],
  boolean: ["--reopen"],
};

// ---------------------------------------------------------------------------
// Parsing

interface TextSource {
  positional?: string;
  stdin: boolean;
  content?: string;
}

/** Exactly one of a positional, `-` or --content; checked before any call. */
function pickTextSource(parsed: ParsedArgs, rest: string[], usage: string): TextSource {
  const stdin = rest.includes("-");
  const others = rest.filter((a) => a !== "-");
  if (others.length > 1 || (stdin && rest.filter((a) => a === "-").length > 1)) {
    throw new AxiError(`Unexpected argument: ${others[1] ?? "-"}`, "VALIDATION_ERROR", [
      `Usage: ${usage}`,
      "Quote text that contains spaces: 'two words'",
    ]);
  }
  const content = parsed.values["--content"];
  const source: TextSource = { positional: others[0], stdin, content };
  const count =
    (source.positional !== undefined ? 1 : 0) + (stdin ? 1 : 0) + (content !== undefined ? 1 : 0);
  if (count > 1) {
    throw new AxiError("Provide the text exactly one way", "VALIDATION_ERROR", [
      "A positional text, `-` (stdin) and --content are mutually exclusive",
    ]);
  }
  if (count === 0) {
    throw new AxiError("Missing the comment text", "VALIDATION_ERROR", [
      "Pass it as an argument, `-` to read stdin, or --content <text>",
      `Usage: ${usage}`,
    ]);
  }
  return source;
}

async function readText(source: TextSource): Promise<string> {
  let text: string;
  if (source.content !== undefined) text = source.content;
  else if (source.positional !== undefined) text = source.positional;
  else text = ((await readSource({ stdin: true })) ?? "").replace(/(\r?\n)+$/, "");
  if (text.trim() === "") {
    throw new AxiError("The comment text is empty", "VALIDATION_ERROR", [
      "Pass the text to post; Google refuses an empty comment or reply",
    ]);
  }
  return text;
}

export interface AddFlags {
  fileId: string;
  source: TextSource;
  quote?: string;
  occurrence?: number;
  tab?: string;
  allowDuplicate: boolean;
}

export function parseAddFlags(args: string[], service: CommentService): AddFlags {
  const usage = `gws-axi ${service} comment-add ${ID_NAME[service]} (<text> | - | --content <text>)`;
  const parsed = parseArgs(args, commentAddFlags(service), `${service} comment-add`);
  const [fileId, ...rest] = parsed.positionals;
  if (!fileId || fileId === "-") {
    throw new AxiError(`Missing ${ID_NAME[service]} argument`, "VALIDATION_ERROR", [
      `Usage: ${usage}`,
    ]);
  }
  const source = pickTextSource(parsed, rest, usage);
  const quote = parsed.values["--quote"];
  const rawOccurrence = parsed.values["--occurrence"];
  const tab = parsed.values["--tab"];
  if (quote === undefined && (rawOccurrence !== undefined || tab !== undefined)) {
    throw new AxiError(
      `${rawOccurrence !== undefined ? "--occurrence" : "--tab"} only applies with --quote`,
      "VALIDATION_ERROR",
      [
        "A comment without --quote is file-level: it belongs to the whole file, not a tab or a match",
      ],
    );
  }
  if (quote !== undefined) {
    if (quote === "") {
      throw new AxiError("--quote can't be empty", "VALIDATION_ERROR", [
        "Pass the exact text to anchor to, or drop --quote for a file-level comment",
      ]);
    }
    if (/[\r\n]/.test(quote)) {
      throw new AxiError(
        "--quote can't span paragraphs (it contains a newline)",
        "VALIDATION_ERROR",
        ["Quote text from within one paragraph"],
      );
    }
  }
  let occurrence: number | undefined;
  if (rawOccurrence !== undefined) {
    occurrence = Number(rawOccurrence);
    if (!Number.isInteger(occurrence) || occurrence < 1) {
      throw new AxiError(
        `--occurrence expects a positive whole number, got: ${rawOccurrence}`,
        "VALIDATION_ERROR",
        [`Run \`gws-axi ${service} comment-add --help\` for usage`],
      );
    }
  }
  return {
    fileId,
    source,
    quote,
    occurrence,
    tab,
    allowDuplicate: parsed.booleans.has("--allow-duplicate"),
  };
}

export interface ReplyFlags {
  fileId: string;
  commentId: string;
  source: TextSource;
  reopen: boolean;
  allowDuplicate: boolean;
}

export function parseReplyFlags(args: string[], service: CommentService): ReplyFlags {
  const usage = `gws-axi ${service} comment-reply ${ID_NAME[service]} <commentId> (<text> | - | --content <text>)`;
  const parsed = parseArgs(args, COMMENT_REPLY_FLAGS, `${service} comment-reply`);
  const [fileId, commentId, ...rest] = parsed.positionals;
  if (!fileId || !commentId || fileId === "-" || commentId === "-") {
    throw new AxiError(`Missing ${ID_NAME[service]} or <commentId> argument`, "VALIDATION_ERROR", [
      `Usage: ${usage}`,
    ]);
  }
  return {
    fileId,
    commentId,
    source: pickTextSource(parsed, rest, usage),
    reopen: parsed.booleans.has("--reopen"),
    allowDuplicate: parsed.booleans.has("--allow-duplicate"),
  };
}

export interface ResolveFlags {
  fileId: string;
  commentId: string;
  reopen: boolean;
  message?: string;
}

export function parseResolveFlags(args: string[], service: CommentService): ResolveFlags {
  const usage = `gws-axi ${service} comment-resolve ${ID_NAME[service]} <commentId> [--reopen] [--message <text>]`;
  const parsed = parseArgs(args, COMMENT_RESOLVE_FLAGS, `${service} comment-resolve`);
  const [fileId, commentId, extra] = parsed.positionals;
  if (!fileId || !commentId) {
    throw new AxiError(`Missing ${ID_NAME[service]} or <commentId> argument`, "VALIDATION_ERROR", [
      `Usage: ${usage}`,
    ]);
  }
  if (extra !== undefined) {
    throw new AxiError(`Unexpected argument: ${extra}`, "VALIDATION_ERROR", [
      `Usage: ${usage}`,
      "A closing note goes in --message <text>",
    ]);
  }
  const message = parsed.values["--message"];
  if (message !== undefined && message.trim() === "") {
    throw new AxiError("--message can't be empty", "VALIDATION_ERROR", [
      "Drop --message to resolve without a note",
    ]);
  }
  return { fileId, commentId, reopen: parsed.booleans.has("--reopen"), message };
}

// ---------------------------------------------------------------------------
// Rendering

interface Result {
  account: string;
  action: string;
  reason?: string;
  file: CommentFile;
  commentId: string;
  fields?: Record<string, unknown>;
  thread?: drive_v3.Schema$Comment;
  warning?: string;
  help: string[];
}

function render(r: Result, service: CommentService): string {
  const blocks = [
    renderObject({
      account: r.account,
      action: r.action,
      ...(r.reason ? { reason: r.reason } : {}),
    }),
    renderObject({
      [r.file.kind]: { id: r.file.id, title: r.file.title },
      comment: r.commentId,
      ...r.fields,
    }),
  ];
  if (r.warning) blocks.push(renderObject({ warning: r.warning }));
  if (r.thread) blocks.push(renderThread(r.thread));
  const help = [...r.help];
  if (r.thread && threadTruncated(r.thread)) {
    help.push(
      `Run \`gws-axi ${service} comments ${r.file.id} --include-resolved --full\` for the bodies in full`,
    );
  }
  blocks.push(renderHelp(help));
  return joinBlocks(...blocks);
}

function threadHelp(
  service: CommentService,
  file: CommentFile,
  commentId: string,
  account: string,
  resolved: boolean,
): string[] {
  const base = `gws-axi ${service}`;
  const lines = resolved
    ? [
        `Run \`${base} comment-resolve ${file.id} ${commentId} --reopen --account ${account}\` to reopen it`,
      ]
    : [
        `Run \`${base} comment-reply ${file.id} ${commentId} <text> --account ${account}\` to add to the thread`,
        `Run \`${base} comment-resolve ${file.id} ${commentId} --account ${account}\` to resolve it`,
      ];
  lines.push(`Run \`${base} comments ${file.id}\` to see every open thread`);
  return lines;
}

function mentionsOf(post: { mentionedEmailAddresses?: string[] | null } | undefined) {
  const list = post?.mentionedEmailAddresses ?? [];
  return list.length > 0 ? { mentioned: list.join(", ") } : {};
}

/** Read the thread back; a failure after an accepted write is a warning, not an error. */
async function readBack(
  api: drive_v3.Drive,
  account: string,
  fileId: string,
  commentId: string,
  service: CommentService,
): Promise<{ thread?: drive_v3.Schema$Comment; warning?: string }> {
  try {
    return { thread: await getThread(api, account, fileId, commentId, service) };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      warning: `the write was accepted but reading the thread back failed (${message}); run \`gws-axi ${service} comments ${fileId} --include-resolved\` to check`,
    };
  }
}

// ---------------------------------------------------------------------------
// comment-add

interface Candidate {
  tab: string;
  start: number;
  end: number;
  context: string;
}

interface QuotePlan {
  candidates: Candidate[];
  nearMisses: Candidate[];
  tabsSearched: string[];
}

type AnchoredDocument = docs_v1.Schema$Document & {
  comments?: Array<{
    commentId?: string;
    anchorId?: string;
    status?: string;
    headPost?: { content?: string; author?: { me?: boolean } };
  }>;
};

type AnchorMap = Map<
  string,
  { tab: string; ranges: Array<{ startIndex?: number; endIndex?: number }> }
>;

function walkTabs(tabs: docs_v1.Schema$Tab[] | undefined, out: docs_v1.Schema$Tab[] = []) {
  for (const t of tabs ?? []) {
    out.push(t);
    walkTabs(t.childTabs ?? undefined, out);
  }
  return out;
}

export function planQuote(
  doc: docs_v1.Schema$Document,
  quote: string,
  tab: string | undefined,
): QuotePlan {
  const tabs = walkTabs(doc.tabs ?? undefined);
  const chosen = tab ? tabs.filter((t) => t.tabProperties?.tabId === tab) : tabs;
  const candidates: Candidate[] = [];
  const nearMisses: Candidate[] = [];
  for (const t of chosen) {
    const id = t.tabProperties?.tabId ?? "";
    const content = t.documentTab?.body?.content ?? undefined;
    for (const m of collectMatches(content, quote, { matchCase: true })) {
      candidates.push({
        tab: id,
        start: m.start,
        end: m.end,
        context: buildContext(m.paragraphText, m.offsetInParagraph, quote.length),
      });
    }
    for (const m of collectMatches(content, quote, { matchCase: false })) {
      if (m.paragraphText.slice(m.offsetInParagraph, m.offsetInParagraph + quote.length) === quote)
        continue;
      if (nearMisses.length >= NEAR_MISS_LIMIT) break;
      nearMisses.push({
        tab: id,
        start: m.start,
        end: m.end,
        context: buildContext(m.paragraphText, m.offsetInParagraph, quote.length),
      });
    }
  }
  return { candidates, nearMisses, tabsSearched: chosen.map((t) => t.tabProperties?.tabId ?? "") };
}

function anchorsOf(doc: docs_v1.Schema$Document): AnchorMap {
  const map: AnchorMap = new Map();
  for (const t of walkTabs(doc.tabs ?? undefined)) {
    const anchors = (
      t.documentTab as
        | {
            commentAnchors?: Record<
              string,
              { ranges?: Array<{ startIndex?: number; endIndex?: number }> }
            >;
          }
        | undefined
    )?.commentAnchors;
    for (const [anchorId, a] of Object.entries(anchors ?? {})) {
      map.set(anchorId, { tab: t.tabProperties?.tabId ?? "", ranges: a.ranges ?? [] });
    }
  }
  return map;
}

/** An open thread of the caller's with this text, anchored exactly at the candidate. */
export function findAnchoredDuplicate(
  doc: AnchoredDocument,
  target: Candidate,
  text: string,
): string | undefined {
  const anchors = anchorsOf(doc);
  const want = normalizeText(text);
  for (const c of doc.comments ?? []) {
    if (c.status !== "OPEN" || c.headPost?.author?.me !== true) continue;
    if (normalizeText(c.headPost?.content) !== want || !c.anchorId) continue;
    const anchor = anchors.get(c.anchorId);
    if (!anchor || anchor.tab !== target.tab) continue;
    if (anchor.ranges.some((r) => r.startIndex === target.start && r.endIndex === target.end)) {
      return c.commentId;
    }
  }
  return undefined;
}

const CANDIDATE_SCHEMA = [field("occurrence"), field("tab"), field("context")];

function candidateList(list: Candidate[]): string {
  return renderList(
    "candidates",
    list.map((c, i) => ({ occurrence: i + 1, tab: c.tab, context: c.context })),
    CANDIDATE_SCHEMA,
  );
}

async function fetchAnchoredDocument(
  docs: docs_v1.Docs,
  account: string,
  fileId: string,
  labels: FileLabels,
): Promise<AnchoredDocument> {
  try {
    const res = await docs.documents.get({
      documentId: fileId,
      includeTabsContent: true,
      // Both are required together (observed); they return the open threads
      // and each tab's comment anchors in the same read as the text.
      commentsViewMode: "COMMENTS_VIEW_MODE_INCLUDED",
      suggestionsViewMode: "SUGGESTIONS_INLINE",
    } as docs_v1.Params$Resource$Documents$Get);
    return res.data as AnchoredDocument;
  } catch (err) {
    const translated = translateGoogleError(err, { account, operation: "docs.documents.get" });
    if (translated.code === "NOT_FOUND") throw fileNotFound(fileId, account, labels);
    throw translated;
  }
}

async function insertComment(
  docs: docs_v1.Docs,
  account: string,
  fileId: string,
  target: Candidate,
  text: string,
  revisionId: string | undefined,
  service: CommentService,
): Promise<{ commentId: string; plainTextQuote?: string }> {
  const request = {
    insertComment: {
      range: { startIndex: target.start, endIndex: target.end, tabId: target.tab },
      content: text,
    },
  } as docs_v1.Schema$Request;
  let reply: docs_v1.Schema$BatchUpdateDocumentResponse;
  try {
    const res = await docs.documents.batchUpdate({
      documentId: fileId,
      requestBody: {
        requests: [request],
        writeControl: revisionId ? { requiredRevisionId: revisionId } : undefined,
      },
    });
    reply = res.data;
  } catch (err) {
    if (isStaleRevision(err)) {
      throw new AxiError(
        `Document '${fileId}' changed since it was read — nothing was written`,
        "DOCUMENT_CHANGED",
        ["Re-run the command; it finds the quote in the current version"],
      );
    }
    if (mayHaveWritten(err)) {
      throw unconfirmed(
        err,
        "comment",
        `gws-axi ${service} comments ${fileId}`,
        "A retry with the same text and --quote is safe: it finds the comment and reports unchanged",
      );
    }
    throw translateGoogleError(err, { account, operation: "docs.documents.batchUpdate" });
  }
  const thread = (
    reply.replies?.[0] as
      | { insertComment?: { commentThread?: { commentId?: string; plainTextQuote?: string } } }
      | undefined
  )?.insertComment?.commentThread;
  if (!thread?.commentId) {
    throw new AxiError(
      "The Docs API accepted the comment but returned no thread id",
      "COMMENT_UNCONFIRMED",
      [`Check first: \`gws-axi ${service} comments ${fileId}\``],
    );
  }
  return { commentId: thread.commentId, plainTextQuote: thread.plainTextQuote };
}

export function commentAddCommand(opts: CommentWriteOptions) {
  const { service, labels } = opts;
  return async (account: string, args: string[]): Promise<string> => {
    const flags = parseAddFlags(args, service);
    const text = await readText(flags.source);
    // --quote can only take the anchored path, whose limit is checked before any call.
    if (flags.quote !== undefined && Buffer.byteLength(text, "utf8") > ANCHORED_MAX_BYTES) {
      throw tooLong(text);
    }
    const drive = await driveClient(account);
    const file = await getCommentFile(drive, account, flags.fileId, labels);

    if (flags.quote !== undefined) {
      if (file.kind !== "document") {
        throw new AxiError(
          `A ${file.kind} comment can't be anchored to text: Google's APIs have no anchor for a ${file.kind === "spreadsheet" ? "cell or range" : "slide or shape"} — nothing was written`,
          "VALIDATION_ERROR",
          [`Drop --quote (and --occurrence/--tab) for a file-level comment`],
        );
      }
      return addAnchored(opts, account, flags, flags.quote, text, file, drive);
    }

    if (!flags.allowDuplicate) {
      const existing = findFileLevelDuplicate(await listThreads(drive, account, file.id), text);
      if (existing?.id) {
        const back = await readBack(drive, account, file.id, existing.id, service);
        return render(
          {
            account,
            action: "unchanged",
            reason: "you already have an open file-level comment with this text",
            file,
            commentId: existing.id,
            fields: { anchored: FILE_LEVEL },
            ...back,
            help: [
              "Run the same command with --allow-duplicate to post it again",
              ...threadHelp(service, file, existing.id, account, false),
            ],
          },
          service,
        );
      }
    }
    const commentId = await createFileComment(drive, account, file.id, text, {
      command: `gws-axi ${service} comments ${file.id}`,
    });
    const back = await readBack(drive, account, file.id, commentId, service);
    return render(
      {
        account,
        action: "created",
        file,
        commentId,
        fields: { anchored: FILE_LEVEL, ...mentionsOf(back.thread) },
        ...back,
        help: threadHelp(service, file, commentId, account, false),
      },
      service,
    );
  };
}

async function addAnchored(
  opts: CommentWriteOptions,
  acct: string,
  f: AddFlags,
  quote: string,
  body: string,
  target: CommentFile,
  api: drive_v3.Drive,
): Promise<string> {
  const { service, labels } = opts;
  const docs = await docsClient(acct);
  const doc = await fetchAnchoredDocument(docs, acct, target.id, labels);
  if (f.tab && !walkTabs(doc.tabs ?? undefined).some((t) => t.tabProperties?.tabId === f.tab)) {
    const ids = flattenTabInfos(doc.tabs ?? undefined).map((t) => t.id);
    throw new AxiError(`Tab '${f.tab}' not found in document '${target.id}'`, "TAB_NOT_FOUND", [
      `Available tabs: ${ids.join(", ") || "(none)"}`,
      `Run \`gws-axi docs tabs ${target.id}\` to see the tabs list`,
    ]);
  }
  const plan = planQuote(doc, quote, f.tab);
  const where = f.tab ? `tab ${f.tab}` : `${plan.tabsSearched.length} tab(s)`;
  const n = plan.candidates.length;
  if (n === 0) {
    throw new AxiError(
      `${JSON.stringify(quote)} is not in ${where} (exact, case-sensitive match) — nothing was written`,
      "QUOTE_NOT_FOUND",
      [
        ...(plan.nearMisses.length
          ? [`Near misses (case differs) — quote one exactly:`, candidateList(plan.nearMisses)]
          : []),
        `Run \`gws-axi docs find ${target.id} --query ${JSON.stringify(quote)}\` to search case-insensitively`,
        "A quote must sit within one paragraph of the body (table cells count; headers, footers and footnotes don't)",
      ],
    );
  }
  if (f.occurrence !== undefined && f.occurrence > n) {
    throw new AxiError(
      `--occurrence ${f.occurrence}, but ${JSON.stringify(quote)} occurs ${n} time(s) in ${where} — nothing was written`,
      "QUOTE_NOT_FOUND",
      [candidateList(plan.candidates), `Pass --occurrence 1 to ${n}`],
    );
  }
  if (n > 1 && f.occurrence === undefined) {
    throw new AxiError(
      `${JSON.stringify(quote)} occurs ${n} times in ${where} — nothing was written`,
      "QUOTE_AMBIGUOUS",
      [
        candidateList(plan.candidates),
        "Run the same command with --occurrence <n> to pick one of the above",
        "Or lengthen --quote with the words around the one you mean so it matches once",
      ],
    );
  }
  const index = (f.occurrence ?? 1) - 1;
  const chosen = plan.candidates[index];
  const anchored = {
    anchored: "yes",
    quote,
    tab: chosen.tab,
    occurrence: `${index + 1} of ${n}`,
  };

  if (!f.allowDuplicate) {
    const existing = findAnchoredDuplicate(doc, chosen, body);
    if (existing) {
      const back = await readBack(api, acct, target.id, existing, service);
      return render(
        {
          account: acct,
          action: "unchanged",
          reason: "you already have an open comment with this text on this quote",
          file: target,
          commentId: existing,
          fields: anchored,
          ...back,
          help: [
            "Run the same command with --allow-duplicate to post it again",
            ...threadHelp(service, target, existing, acct, false),
          ],
        },
        service,
      );
    }
  }

  const made = await insertComment(
    docs,
    acct,
    target.id,
    chosen,
    body,
    doc.revisionId ?? undefined,
    service,
  );
  const back = await readBack(api, acct, target.id, made.commentId, service);
  const stored = made.plainTextQuote ?? back.thread?.quotedFileContent?.value ?? undefined;
  let warning = back.warning;
  if (stored !== undefined && stored !== quote) {
    warning = `the comment is anchored to ${JSON.stringify(stored)}, not ${JSON.stringify(quote)} — re-anchor it in the editor`;
    process.exitCode = 1;
  }
  return render(
    {
      account: acct,
      action: "created",
      file: target,
      commentId: made.commentId,
      fields: { ...anchored, ...mentionsOf(back.thread) },
      thread: back.thread,
      warning,
      help: threadHelp(service, target, made.commentId, acct, false),
    },
    service,
  );
}

const FILE_LEVEL = "no — file-level comment, attached to no text, cell or slide";

function tooLong(text: string): AxiError {
  return new AxiError(
    `An anchored comment is limited to ${ANCHORED_MAX_BYTES} UTF-8 bytes; this one is ${Buffer.byteLength(text, "utf8")} — nothing was written`,
    "VALIDATION_ERROR",
    [
      "Shorten the comment, or post the rest as a reply with comment-reply (replies have no such limit)",
    ],
  );
}

// ---------------------------------------------------------------------------
// comment-reply

export function commentReplyCommand(opts: CommentWriteOptions) {
  const { service, labels } = opts;
  return async (account: string, args: string[]): Promise<string> => {
    const flags = parseReplyFlags(args, service);
    const text = await readText(flags.source);
    const drive = await driveClient(account);
    const file = await getCommentFile(drive, account, flags.fileId, labels);
    const thread = await getThread(drive, account, file.id, flags.commentId, service);
    const commentId = thread.id ?? flags.commentId;
    const wasResolved = thread.resolved === true;

    if (wasResolved && !flags.reopen) {
      throw new AxiError(
        `Thread '${commentId}' is resolved, and a reply would reopen it for everyone on it — nothing was written`,
        "THREAD_RESOLVED",
        [
          "Run the same command with --reopen to reply and reopen it",
          `Or leave it resolved; \`gws-axi ${service} comments ${file.id} --include-resolved\` shows it`,
        ],
      );
    }
    if (!flags.allowDuplicate && newestReplyIsDuplicate(thread, text)) {
      return render(
        {
          account,
          action: "unchanged",
          reason: "the thread's newest reply is already yours with this text",
          file,
          commentId,
          thread,
          help: [
            "Run the same command with --allow-duplicate to post it again",
            ...threadHelp(service, file, commentId, account, wasResolved),
          ],
        },
        service,
      );
    }

    const replyId = await createReply(
      drive,
      account,
      file.id,
      commentId,
      wasResolved ? { content: text, action: "reopen" } : { content: text },
      {
        command: `gws-axi ${service} comments ${file.id} --include-resolved`,
        retryNote: "A retry with the same text is safe: it finds your reply and reports unchanged",
      },
    );
    const back = await readBack(drive, account, file.id, commentId, service);
    const posted = back.thread?.replies?.find((r) => r.id === replyId);
    let warning = back.warning;
    if (back.thread && !posted) {
      warning = `reply ${replyId} was accepted but is not in the thread read back`;
      process.exitCode = 1;
    }
    return render(
      {
        account,
        action: "replied",
        file,
        commentId,
        fields: { ...(wasResolved ? { reopened: true } : {}), ...mentionsOf(posted) },
        thread: back.thread,
        warning,
        help: threadHelp(service, file, commentId, account, back.thread?.resolved === true),
      },
      service,
    );
  };
}

// ---------------------------------------------------------------------------
// comment-resolve

export function commentResolveCommand(opts: CommentWriteOptions) {
  const { service, labels } = opts;
  return async (account: string, args: string[]): Promise<string> => {
    const flags = parseResolveFlags(args, service);
    const drive = await driveClient(account);
    const file = await getCommentFile(drive, account, flags.fileId, labels);
    const thread = await getThread(drive, account, file.id, flags.commentId, service);
    const commentId = thread.id ?? flags.commentId;
    const want = !flags.reopen;
    const is = thread.resolved === true;
    const verb = want ? "resolved" : "reopened";

    if (is === want) {
      return render(
        {
          account,
          action: "unchanged",
          reason: `the thread is already ${want ? "resolved" : "open"}${flags.message !== undefined ? "; --message was not posted" : ""}`,
          file,
          commentId,
          thread,
          help: threadHelp(service, file, commentId, account, is),
        },
        service,
      );
    }

    await createReply(
      drive,
      account,
      file.id,
      commentId,
      {
        action: want ? "resolve" : "reopen",
        ...(flags.message !== undefined ? { content: flags.message } : {}),
      },
      {
        command: `gws-axi ${service} comments ${file.id} --include-resolved`,
        retryNote: `A retry is safe: a thread already ${want ? "resolved" : "open"} is reported unchanged`,
      },
    );
    const back = await readBack(drive, account, file.id, commentId, service);
    let warning = back.warning;
    if (back.thread && (back.thread.resolved === true) !== want) {
      warning = `the ${want ? "resolve" : "reopen"} was accepted but the thread reads ${back.thread.resolved ? "resolved" : "open"}`;
      process.exitCode = 1;
    }
    const undo = want
      ? `Undo: \`gws-axi ${service} comment-resolve ${file.id} ${commentId} --reopen --account ${account}\``
      : `Undo: \`gws-axi ${service} comment-resolve ${file.id} ${commentId} --account ${account}\``;
    return render(
      {
        account,
        action: verb,
        file,
        commentId,
        thread: back.thread,
        warning,
        help: [
          undo,
          `Run \`gws-axi ${service} comments ${file.id}${want ? " --include-resolved" : ""}\` to see the thread`,
        ],
      },
      service,
    );
  };
}
