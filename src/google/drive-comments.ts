import { AxiError } from "axi-sdk-js";
import type { drive_v3 } from "googleapis";
import { translateGoogleError } from "./client.js";

/**
 * The Drive comments calls behind `comment-add`, `comment-reply` and
 * `comment-resolve` (specs/commands/docs-comments-write.md), shared by the
 * `docs`, `sheets` and `slides` aliases. Drive comments are file-type-agnostic,
 * so one module serves all three; only the Doc's anchored add goes through the
 * Docs API (in the command).
 */

export const DOC_MIME = "application/vnd.google-apps.document";
export const SHEET_MIME = "application/vnd.google-apps.spreadsheet";
export const SLIDES_MIME = "application/vnd.google-apps.presentation";

export type FileKind = "document" | "spreadsheet" | "presentation";

const KIND_BY_MIME: Record<string, FileKind> = {
  [DOC_MIME]: "document",
  [SHEET_MIME]: "spreadsheet",
  [SLIDES_MIME]: "presentation",
};

export interface CommentFile {
  id: string;
  title: string;
  kind: FileKind;
}

const POST_FIELDS = "id,content,action,author(displayName,emailAddress,me),createdTime,deleted";

/** Every field the thread renderer and the duplicate checks read. */
export const THREAD_FIELDS = `id,content,quotedFileContent,anchor,author(displayName,emailAddress,me),createdTime,modifiedTime,resolved,deleted,mentionedEmailAddresses,replies(${POST_FIELDS},mentionedEmailAddresses)`;

/** How a not-found file is worded, per service (`docs` → DOCUMENT_NOT_FOUND). */
export interface FileLabels {
  resource: string;
  notFoundCode: string;
}

export function fileNotFound(fileId: string, account: string, labels: FileLabels): AxiError {
  const Resource = labels.resource.charAt(0).toUpperCase() + labels.resource.slice(1);
  return new AxiError(
    `${Resource} '${fileId}' not found (or ${account} doesn't have access)`,
    labels.notFoundCode,
    [
      `Verify the ${labels.resource} ID is correct (the portion of the URL after /d/)`,
      `Confirm ${account} can comment on the ${labels.resource}`,
    ],
  );
}

/** The file's id, title and kind; anything but a native Doc/Sheet/Slides is refused. */
export async function getCommentFile(
  api: drive_v3.Drive,
  account: string,
  fileId: string,
  labels: FileLabels,
): Promise<CommentFile> {
  let data: drive_v3.Schema$File;
  try {
    const res = await api.files.get({
      fileId,
      fields: "id,name,mimeType",
      supportsAllDrives: true,
    });
    data = res.data;
  } catch (err) {
    const translated = translateGoogleError(err, { account, operation: "drive.files.get" });
    if (translated.code === "NOT_FOUND") throw fileNotFound(fileId, account, labels);
    throw translated;
  }
  const kind = KIND_BY_MIME[data.mimeType ?? ""];
  if (!kind) {
    throw new AxiError(
      `'${data.name ?? fileId}' is ${data.mimeType ?? "an unknown type"} — comment writes take a native Google Doc, spreadsheet or presentation`,
      "FILE_TYPE_UNSUPPORTED",
      [
        "Comment on it in Drive's preview, or convert it (File → Save as Google Docs/Sheets/Slides) and comment on the native file",
      ],
    );
  }
  return { id: data.id ?? fileId, title: data.name ?? "", kind };
}

/** One thread with its replies; a missing or deleted one is COMMENT_NOT_FOUND. */
export async function getThread(
  api: drive_v3.Drive,
  account: string,
  fileId: string,
  commentId: string,
  service: string,
): Promise<drive_v3.Schema$Comment> {
  let data: drive_v3.Schema$Comment;
  try {
    const res = await api.comments.get({ fileId, commentId, fields: THREAD_FIELDS });
    data = res.data;
  } catch (err) {
    const translated = translateGoogleError(err, { account, operation: "drive.comments.get" });
    if (translated.code === "NOT_FOUND") throw commentNotFound(fileId, commentId, service);
    throw translated;
  }
  if (data.deleted) throw commentNotFound(fileId, commentId, service, true);
  return data;
}

function commentNotFound(
  fileId: string,
  commentId: string,
  service: string,
  deleted = false,
): AxiError {
  return new AxiError(
    deleted
      ? `Comment '${commentId}' was deleted from '${fileId}' — nothing was written`
      : `No comment '${commentId}' on '${fileId}' — nothing was written`,
    "COMMENT_NOT_FOUND",
    [`Run \`gws-axi ${service} comments ${fileId} --include-resolved\` to list the thread ids`],
  );
}

/** Every thread on the file (all pages), for the duplicate check of a file-level add. */
export async function listThreads(
  api: drive_v3.Drive,
  account: string,
  fileId: string,
): Promise<drive_v3.Schema$Comment[]> {
  const out: drive_v3.Schema$Comment[] = [];
  let pageToken: string | undefined;
  do {
    let data: drive_v3.Schema$CommentList;
    try {
      const res = await api.comments.list({
        fileId,
        includeDeleted: false,
        pageSize: 100,
        pageToken,
        fields: "nextPageToken,comments(id,content,quotedFileContent,anchor,author(me),resolved)",
      });
      data = res.data;
    } catch (err) {
      throw translateGoogleError(err, { account, operation: "drive.comments.list" });
    }
    out.push(...(data.comments ?? []));
    pageToken = data.nextPageToken ?? undefined;
  } while (pageToken);
  return out;
}

/** Line endings normalized and the ends trimmed — the comparison the duplicate checks use. */
export function normalizeText(text: string | null | undefined): string {
  return (text ?? "").replace(/\r\n?/g, "\n").trim();
}

/** An unresolved file-level thread of the caller's with this text. */
export function findFileLevelDuplicate(
  threads: drive_v3.Schema$Comment[],
  text: string,
): drive_v3.Schema$Comment | undefined {
  const want = normalizeText(text);
  return threads.find(
    (c) =>
      c.author?.me === true &&
      !c.resolved &&
      !c.anchor &&
      !c.quotedFileContent?.value &&
      normalizeText(c.content) === want,
  );
}

/** The thread's newest live reply, when it is the caller's with this text. */
export function newestReplyIsDuplicate(thread: drive_v3.Schema$Comment, text: string): boolean {
  const live = (thread.replies ?? []).filter((r) => !r.deleted);
  const newest = live[live.length - 1];
  return (
    newest !== undefined &&
    newest.author?.me === true &&
    normalizeText(newest.content) === normalizeText(text)
  );
}

/**
 * Whether a failed write may nonetheless have been stored. A refusal (4xx)
 * normally means it wasn't; no answer at all, or a server error, means nobody
 * knows — the case a blind retry turns into a second notification.
 */
export function mayHaveWritten(err: unknown): boolean {
  const e = err as { response?: { status?: number }; code?: number | string };
  const status =
    e.response?.status ?? (typeof e.code === "number" ? e.code : Number(e.code) || undefined);
  return status === undefined || status >= 500;
}

export function unconfirmed(
  err: unknown,
  what: string,
  checkCommand: string,
  retryNote: string,
): AxiError {
  const e = err as { response?: { status?: number }; message?: string };
  const detail = e.response?.status ? `HTTP ${e.response.status}` : e.message || "no response";
  return new AxiError(
    `The ${what} did not complete (${detail}) — it may or may not have been stored`,
    "COMMENT_UNCONFIRMED",
    [`Check first: \`${checkCommand}\``, retryNote],
  );
}

/** `comments.create`, content only: a file-level thread. */
export async function createFileComment(
  api: drive_v3.Drive,
  account: string,
  fileId: string,
  content: string,
  check: { command: string },
): Promise<string> {
  try {
    const res = await api.comments.create({ fileId, fields: "id", requestBody: { content } });
    const id = res.data.id;
    if (!id) throw new Error("Drive returned no comment id");
    return id;
  } catch (err) {
    if (mayHaveWritten(err)) {
      throw unconfirmed(
        err,
        "comment",
        check.command,
        "A retry with the same text is safe: it finds the comment and reports unchanged",
      );
    }
    throw translateGoogleError(err, { account, operation: "drive.comments.create" });
  }
}

/** `replies.create`: a reply, a resolve/reopen, or both. Only `id` is requested back. */
export async function createReply(
  api: drive_v3.Drive,
  account: string,
  fileId: string,
  commentId: string,
  body: { content?: string; action?: "resolve" | "reopen" },
  check: { command: string; retryNote: string },
): Promise<string> {
  try {
    const res = await api.replies.create({ fileId, commentId, fields: "id", requestBody: body });
    const id = res.data.id;
    if (!id) throw new Error("Drive returned no reply id");
    return id;
  } catch (err) {
    if (mayHaveWritten(err)) {
      throw unconfirmed(err, body.content ? "reply" : body.action!, check.command, check.retryNote);
    }
    throw translateGoogleError(err, { account, operation: "drive.replies.create" });
  }
}
