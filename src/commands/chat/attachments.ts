import { createReadStream, statSync } from "node:fs";
import { basename, resolve } from "node:path";
import { AxiError } from "axi-sdk-js";
import type { chat_v1 } from "googleapis";
import { readTokens } from "../../google/tokens.js";
import { detectMimeType } from "../../util/mime-types.js";
import { chatError, retryingChat } from "./shared.js";

/**
 * Local files attached to `chat send` (specs/commands/chat-send.md § Attachments).
 * Everything that can refuse a file does so here, before any network call.
 */

/** Chat's per-attachment limit (media.upload: "up to 200 MB"). */
export const MAX_ATTACHMENT_BYTES = 200 * 1024 * 1024;

/**
 * Extensions Chat refuses, from https://support.google.com/chat/answer/7651457.
 * The same page says compressed forms of them are refused too.
 */
export const BLOCKED_EXTENSIONS = new Set([
  "ade",
  "adp",
  "apk",
  "bat",
  "cab",
  "chm",
  "cmd",
  "com",
  "cpl",
  "dll",
  "dmg",
  "exe",
  "hta",
  "ins",
  "isp",
  "jar",
  "js",
  "jse",
  "lib",
  "lnk",
  "mde",
  "msc",
  "msi",
  "msp",
  "mst",
  "nsh",
  "pif",
  "scr",
  "sct",
  "shb",
  "sys",
  "vb",
  "vbe",
  "vbs",
  "vxd",
  "wsc",
  "wsf",
  "wsh",
]);

const COMPRESSION_EXTENSIONS = new Set(["gz", "bz2", "xz", "z", "zst"]);

const BLOCKED_LIST_URL = "https://support.google.com/chat/answer/7651457";

/** Scopes that permit `media.upload` under user auth (chat.import is import-mode only). */
export const UPLOAD_SCOPES = [
  "https://www.googleapis.com/auth/chat.messages",
  "https://www.googleapis.com/auth/chat.messages.create",
];

export interface LocalAttachment {
  path: string;
  name: string;
  type: string;
  bytes: number;
}

const NOTHING_SENT = "Nothing was uploaded or posted";

function mb(n: number): string {
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

/** The extension Chat would judge the file by: `tool.exe.gz` → `exe`. */
export function blockedExtension(name: string): string | undefined {
  const parts = name.toLowerCase().split(".").slice(1);
  if (parts.length === 0) return undefined;
  const last = parts[parts.length - 1];
  if (BLOCKED_EXTENSIONS.has(last)) return last;
  if (COMPRESSION_EXTENSIONS.has(last) && parts.length >= 2) {
    const inner = parts[parts.length - 2];
    if (BLOCKED_EXTENSIONS.has(inner)) return inner;
  }
  return undefined;
}

/**
 * Stat every `--file`, refusing the whole send at the first one Chat would
 * not take. Reads no file contents — uploads stream them later.
 */
export function checkAttachments(paths: string[]): LocalAttachment[] {
  return paths.map((path) => {
    const abs = resolve(process.cwd(), path);
    let st;
    try {
      st = statSync(abs);
    } catch {
      throw new AxiError(`Attachment not found: ${path}`, "LOCAL_FILE_NOT_FOUND", [
        "Check the path; it must be a readable file on this machine",
        NOTHING_SENT,
      ]);
    }
    if (st.isDirectory()) {
      throw new AxiError(`Attachment is a directory, not a file: ${path}`, "LOCAL_PATH_NOT_FILE", [
        "Attach files one by one, or zip the folder first",
        NOTHING_SENT,
      ]);
    }
    if (st.size === 0) {
      throw new AxiError(`Attachment is empty (0 bytes): ${path}`, "VALIDATION_ERROR", [
        "Check you named the right file",
        NOTHING_SENT,
      ]);
    }
    if (st.size > MAX_ATTACHMENT_BYTES) {
      throw new AxiError(
        `Attachment ${path} is ${mb(st.size)}, over Chat's ${mb(MAX_ATTACHMENT_BYTES)} limit per file`,
        "ATTACHMENT_TOO_LARGE",
        [
          "Upload it to Drive and send a link instead: `gws-axi drive upload <path> --account <email>`, then put the file's link in --text",
          NOTHING_SENT,
        ],
      );
    }
    const name = basename(abs);
    const blocked = blockedExtension(name);
    if (blocked) {
      throw new AxiError(`Chat blocks .${blocked} files: ${path}`, "BLOCKED_FILE_TYPE", [
        `Google's list of blocked types: ${BLOCKED_LIST_URL}`,
        "Upload it to Drive and send a link instead: `gws-axi drive upload <path> --account <email>`",
        NOTHING_SENT,
      ]);
    }
    return { path: abs, name, type: detectMimeType(abs), bytes: st.size };
  });
}

/**
 * Fail closed when the stored grant can't upload, with the exact fix. Google
 * would refuse with a 403 anyway; this keeps that from happening mid-send.
 * No stored tokens at all is left to the client, whose error says to sign in.
 */
export function checkUploadScope(
  account: string,
  read: (email: string) => { scope?: string } | null = readTokens,
): void {
  const tokens = read(account);
  if (!tokens) return;
  const granted = (tokens.scope ?? "").split(" ").filter(Boolean);
  if (UPLOAD_SCOPES.some((s) => granted.includes(s))) return;
  throw new AxiError(
    `${account} has not granted a scope that permits Chat attachment uploads (chat.messages)`,
    "SCOPE_MISSING",
    [
      `Run \`gws-axi auth login --account ${account} --no-wait\` to re-consent, then \`gws-axi auth login --account ${account} --wait\` in a separate turn`,
      NOTHING_SENT,
    ],
  );
}

type AttachmentDataRef = chat_v1.Schema$AttachmentDataRef;

/**
 * Upload each file to the conversation and return the references, in order.
 * A failure here means nothing was posted: no message has been created yet.
 */
export async function uploadAttachments(
  api: chat_v1.Chat,
  context: { account: string; spaceName: string; spaceId: string },
  files: LocalAttachment[],
): Promise<AttachmentDataRef[]> {
  const refs: AttachmentDataRef[] = [];
  for (const file of files) {
    let ref: AttachmentDataRef | undefined;
    try {
      // A fresh stream per attempt: a retried upload can't reuse a consumed one.
      const res = await retryingChat(() =>
        api.media.upload({
          parent: context.spaceName,
          requestBody: { filename: file.name },
          media: { mimeType: file.type, body: createReadStream(file.path) },
        }),
      );
      ref = res.data.attachmentDataRef ?? undefined;
    } catch (err) {
      throw uploadError(err, context, file.name);
    }
    if (!ref?.attachmentUploadToken && !ref?.resourceName) {
      throw new AxiError(
        `Chat accepted ${file.name} but returned no attachment reference`,
        "UPLOAD_FAILED",
        ["Nothing was posted — run the same command again", "Run `gws-axi doctor` if it repeats"],
      );
    }
    refs.push(ref);
  }
  return refs;
}

function uploadError(
  err: unknown,
  context: { account: string; spaceId: string },
  name: string,
): AxiError {
  const shape = err as { code?: number | string; response?: { status?: number } };
  const status =
    shape.response?.status ?? (typeof shape.code === "number" ? shape.code : undefined);
  if (status === undefined || status >= 500) {
    const detail = status ? `HTTP ${status}` : (err as Error)?.message || "no response";
    return new AxiError(`Uploading ${name} did not complete (${detail})`, "UPLOAD_FAILED", [
      "Nothing was posted — an upload alone is never shown in the conversation. Run the same command again",
    ]);
  }
  const translated = chatError(err, {
    account: context.account,
    operation: "chat.media.upload",
    space: context.spaceId,
  });
  translated.suggestions.unshift(`Nothing was posted — Chat refused the upload of ${name}`);
  return translated;
}
