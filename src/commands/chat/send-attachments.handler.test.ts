import { mkdtempSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AxiError } from "axi-sdk-js";
import { google } from "googleapis";
import { OAuth2Client } from "google-auth-library";

/**
 * `chat send --file` against a real googleapis Chat client whose HTTP layer is
 * a stub: the requests it builds (upload URL, multipart body, the create body)
 * are the ones Google would receive. Nothing reaches the network.
 */

interface Recorded {
  method: string;
  url: URL;
  contentType: string;
  body: Buffer;
}

const ACCOUNT = "alice@example.com";
const SPACE = "AAAAxyz";
const SCOPE_OK = "openid https://www.googleapis.com/auth/chat.messages";

let requests: Recorded[];
let grantedScope: string;
/** Messages by client-assigned id, as Chat would hold them. */
let stored: Map<string, Record<string, unknown>>;
let uploadStatus: number;
let uploadSeq: number;

vi.mock("../../google/tokens.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../google/tokens.js")>()),
  readTokens: () => ({ scope: grantedScope }),
}));

async function bodyOf(body: unknown): Promise<Buffer> {
  if (body === undefined || body === null) return Buffer.alloc(0);
  if (typeof body === "string") return Buffer.from(body);
  if (body instanceof Readable) {
    const chunks: Buffer[] = [];
    for await (const chunk of body) chunks.push(Buffer.from(chunk));
    return Buffer.concat(chunks);
  }
  return Buffer.from(body as ArrayBuffer);
}

function json(status: number, data: unknown): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** A stand-in for chat.googleapis.com, routed by method and path. */
async function fakeChat(input: unknown, init: RequestInit = {}): Promise<Response> {
  const url = new URL(String(input instanceof Request ? input.url : input));
  const method = (init.method ?? "GET").toUpperCase();
  const headers = new Headers(init.headers);
  const body = await bodyOf(init.body);
  requests.push({ method, url, contentType: headers.get("content-type") ?? "", body });
  const path = decodeURIComponent(url.pathname);

  if (method === "GET" && path === `/v1/spaces/${SPACE}`) {
    return json(200, {
      name: `spaces/${SPACE}`,
      spaceType: "SPACE",
      displayName: "Example Team",
      spaceThreadingState: "THREADED_MESSAGES",
    });
  }
  if (method === "POST" && path === `/upload/v1/spaces/${SPACE}/attachments:upload`) {
    if (uploadStatus !== 200) {
      return json(uploadStatus, { error: { code: uploadStatus, message: "upload refused" } });
    }
    uploadSeq++;
    return json(200, {
      attachmentDataRef: {
        resourceName: `ref-${uploadSeq}`,
        attachmentUploadToken: `token-${uploadSeq}`,
      },
    });
  }
  const get = new RegExp(`^/v1/spaces/${SPACE}/messages/(client-[a-z0-9-]+)$`).exec(path);
  if (method === "GET" && get) {
    const found = stored.get(get[1]);
    return found
      ? json(200, found)
      : json(404, { error: { code: 404, message: "Message not found" } });
  }
  if (method === "POST" && path === `/v1/spaces/${SPACE}/messages`) {
    const id = url.searchParams.get("messageId") ?? "";
    if (stored.has(id)) {
      return json(409, { error: { code: 409, message: "Message already exists" } });
    }
    const req = JSON.parse(body.toString()) as {
      text?: string;
      attachment?: Array<{ attachmentDataRef: { resourceName: string } }>;
      thread?: { name: string };
    };
    const message = {
      name: `spaces/${SPACE}/messages/m-${stored.size + 1}`,
      clientAssignedMessageId: id,
      createTime: "2026-12-10T15:00:00Z",
      thread: { name: req.thread?.name ?? `spaces/${SPACE}/threads/t-${stored.size + 1}` },
      ...(req.text !== undefined ? { text: req.text } : {}),
      attachment: (req.attachment ?? []).map((a, i) => ({
        name: `spaces/${SPACE}/messages/m-${stored.size + 1}/attachments/a${i}`,
        contentName: fileNames[a.attachmentDataRef.resourceName] ?? "",
        contentType: fileTypes[a.attachmentDataRef.resourceName] ?? "",
        attachmentDataRef: { resourceName: a.attachmentDataRef.resourceName },
        source: "UPLOADED_CONTENT",
      })),
    };
    stored.set(id, message);
    return json(200, message);
  }
  return json(404, { error: { code: 404, message: `unrouted ${method} ${path}` } });
}

/** What the fake learned from each upload's metadata, keyed by its ref. */
const fileNames: Record<string, string> = {};
const fileTypes: Record<string, string> = {};

vi.mock("../../google/client.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../google/client.js")>();
  return {
    ...actual,
    chatClient: async () => {
      const auth = new OAuth2Client();
      auth.setCredentials({ access_token: "test-token", expiry_date: Date.now() + 3_600_000 });
      return google.chat({
        version: "v1",
        auth,
        fetchImplementation: async (input: unknown, init?: RequestInit) => {
          const res = await fakeChat(input, init);
          // Remember the name and type each upload declared, as Chat would.
          const last = requests[requests.length - 1];
          if (last.url.pathname.includes("attachments:upload") && res.ok) {
            const parts = parseMultipart(last);
            const meta = JSON.parse(parts[0].body.toString()) as { filename: string };
            fileNames[`ref-${uploadSeq}`] = meta.filename;
            fileTypes[`ref-${uploadSeq}`] = parts[1].type;
          }
          return res;
        },
      } as Parameters<typeof google.chat>[0]);
    },
  };
});

const { chatSendCommand } = await import("./send.js");

/** Split a multipart/related body into its parts. */
function parseMultipart(req: Recorded): Array<{ type: string; body: Buffer }> {
  const boundary = /boundary=([^;]+)/.exec(req.contentType)?.[1];
  if (!boundary) throw new Error(`not multipart: ${req.contentType}`);
  const raw = req.body.toString("latin1");
  return raw
    .split(`--${boundary}`)
    .slice(1, -1)
    .map((chunk) => {
      const sep = chunk.indexOf("\r\n\r\n");
      const head = chunk.slice(0, sep);
      const content = chunk.slice(sep + 4).replace(/\r\n$/, "");
      return {
        type: /content-type:\s*([^\r\n]+)/i.exec(head)?.[1].trim() ?? "",
        body: Buffer.from(content, "latin1"),
      };
    });
}

const uploads = () => requests.filter((r) => r.url.pathname.includes("attachments:upload"));
const creates = () =>
  requests.filter((r) => r.method === "POST" && r.url.pathname.endsWith("/messages"));

async function errorOf(fn: () => Promise<unknown>): Promise<AxiError> {
  try {
    await fn();
  } catch (err) {
    expect(err).toBeInstanceOf(AxiError);
    return err as AxiError;
  }
  throw new Error("expected a throw");
}

const dir = mkdtempSync(join(tmpdir(), "gws-chat-attach-"));
const PNG = join(dir, "chart.png");
const LOG = join(dir, "run.log");
const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 1, 2, 3]);
writeFileSync(PNG, PNG_BYTES);
writeFileSync(LOG, "line one\nline two\n");

beforeEach(() => {
  requests = [];
  grantedScope = SCOPE_OK;
  stored = new Map();
  uploadStatus = 200;
  uploadSeq = 0;
  process.env.XDG_CONFIG_HOME = dir;
});

describe("chat send --file", () => {
  it("uploads as multipart to the conversation, then creates the message with the reference", async () => {
    const out = await chatSendCommand(ACCOUNT, [
      SPACE,
      "--text",
      "Today's chart",
      "--file",
      PNG,
      "--request-id",
      "chart-1210",
    ]);

    const [upload] = uploads();
    expect(upload.method).toBe("POST");
    expect(upload.url.origin).toBe("https://chat.googleapis.com");
    expect(decodeURIComponent(upload.url.pathname)).toBe(
      `/upload/v1/spaces/${SPACE}/attachments:upload`,
    );
    expect(upload.url.searchParams.get("uploadType")).toBe("multipart");
    expect(upload.contentType).toMatch(/^multipart\/related; boundary=/);
    const parts = parseMultipart(upload);
    expect(parts).toHaveLength(2);
    expect(parts[0].type).toBe("application/json");
    expect(JSON.parse(parts[0].body.toString())).toEqual({ filename: "chart.png" });
    expect(parts[1].type).toBe("image/png");
    expect(parts[1].body.equals(PNG_BYTES)).toBe(true);

    const [create] = creates();
    expect(create.url.searchParams.get("messageId")).toBe("client-chart-1210");
    expect(JSON.parse(create.body.toString())).toEqual({
      text: "Today's chart",
      attachment: [
        { attachmentDataRef: { resourceName: "ref-1", attachmentUploadToken: "token-1" } },
      ],
      markupSyntax: "MARKUP_SYNTAX_MARKDOWN",
    });

    expect(out).toContain("action: sent");
    expect(out).toContain("attachments[1]{name,type,bytes}:");
    expect(out).toContain(`chart.png,image/png,${PNG_BYTES.length}`);
    expect(out).toContain("request_id: chart-1210");
  });

  it("attaches several files, in order, to one message — in a thread when asked", async () => {
    const out = await chatSendCommand(ACCOUNT, [
      SPACE,
      "--file",
      PNG,
      "--file",
      LOG,
      "--thread",
      "t8Q",
      "--text",
      "before and after",
    ]);
    expect(uploads().map((u) => JSON.parse(parseMultipart(u)[0].body.toString()).filename)).toEqual(
      ["chart.png", "run.log"],
    );
    expect(parseMultipart(uploads()[1])[1].type).toBe("application/octet-stream");
    expect(creates()).toHaveLength(1);
    const create = creates()[0];
    expect(create.url.searchParams.get("messageReplyOption")).toBe("REPLY_MESSAGE_OR_FAIL");
    const sent = JSON.parse(create.body.toString());
    expect(sent.thread).toEqual({ name: `spaces/${SPACE}/threads/t8Q` });
    expect(
      sent.attachment.map(
        (a: { attachmentDataRef: { resourceName: string } }) => a.attachmentDataRef.resourceName,
      ),
    ).toEqual(["ref-1", "ref-2"]);
    expect(out).toContain("attachments[2]{name,type,bytes}:");
    expect(out).toContain("run.log,application/octet-stream,18");
  });

  it("sends attachments with no text", async () => {
    const out = await chatSendCommand(ACCOUNT, [SPACE, "--file", PNG]);
    const sent = JSON.parse(creates()[0].body.toString());
    expect(sent).not.toHaveProperty("text");
    expect(sent.attachment).toHaveLength(1);
    expect(out).not.toMatch(/^text:/m);
    expect(out).toContain("action: sent");
  });

  it("refuses a file over 200 MB before any request", async () => {
    const big = join(dir, "huge.bin");
    writeFileSync(big, "");
    truncateSync(big, 200 * 1024 * 1024 + 1);
    const err = await errorOf(() =>
      chatSendCommand(ACCOUNT, [SPACE, "--file", PNG, "--file", big]),
    );
    expect(err.code).toBe("ATTACHMENT_TOO_LARGE");
    expect(err.message).toContain("200.0 MB");
    expect(requests).toHaveLength(0);
  });

  it("refuses a missing file, an empty one and a blocked type before any request", async () => {
    const empty = join(dir, "empty.txt");
    writeFileSync(empty, "");
    const exe = join(dir, "tool.exe.gz");
    writeFileSync(exe, "x");
    expect(
      (await errorOf(() => chatSendCommand(ACCOUNT, [SPACE, "--file", join(dir, "nope.png")])))
        .code,
    ).toBe("LOCAL_FILE_NOT_FOUND");
    expect((await errorOf(() => chatSendCommand(ACCOUNT, [SPACE, "--file", empty]))).code).toBe(
      "VALIDATION_ERROR",
    );
    expect((await errorOf(() => chatSendCommand(ACCOUNT, [SPACE, "--file", exe]))).code).toBe(
      "BLOCKED_FILE_TYPE",
    );
    expect((await errorOf(() => chatSendCommand(ACCOUNT, [SPACE, "--file", dir]))).code).toBe(
      "LOCAL_PATH_NOT_FILE",
    );
    expect(requests).toHaveLength(0);
  });

  it("retried with the same request id, uploads nothing and posts nothing", async () => {
    const args = [SPACE, "--text", "chart", "--file", PNG, "--request-id", "chart-1210"];
    await chatSendCommand(ACCOUNT, args);
    expect(uploads()).toHaveLength(1);
    expect(creates()).toHaveLength(1);

    requests = [];
    const out = await chatSendCommand(ACCOUNT, args);
    expect(uploads()).toHaveLength(0);
    expect(creates()).toHaveLength(0);
    expect(stored.size).toBe(1);
    expect(out).toContain("action: already_sent");
    expect(out).toContain("attachments[1]{name,type,bytes}:");
  });

  it("a create that collides with an existing id after uploading still posts once", async () => {
    // Without a caller's id there is no pre-check; the generated id is new, so
    // seed the collision directly to exercise Chat's own refusal.
    stored.set("client-chart-1210", {
      name: `spaces/${SPACE}/messages/m-1`,
      createTime: "2026-12-10T15:00:00Z",
      thread: { name: `spaces/${SPACE}/threads/t-1` },
      text: "chart",
    });
    const getSpy = vi.fn();
    // Make the pre-check miss (as if the first send were still landing).
    const original = stored.get.bind(stored);
    stored.get = (key: string) => {
      getSpy(key);
      return getSpy.mock.calls.length === 1 ? undefined : original(key);
    };
    const out = await chatSendCommand(ACCOUNT, [
      SPACE,
      "--file",
      PNG,
      "--request-id",
      "chart-1210",
    ]);
    expect(creates()).toHaveLength(1);
    expect(stored.size).toBe(1);
    expect(out).toContain("action: already_sent");
  });

  it("a failed upload posts nothing and says so", async () => {
    uploadStatus = 503;
    const err = await errorOf(() =>
      chatSendCommand(ACCOUNT, [SPACE, "--text", "x", "--file", PNG]),
    );
    expect(err.code).toBe("UPLOAD_FAILED");
    expect(err.suggestions[0]).toContain("Nothing was posted");
    expect(creates()).toHaveLength(0);
  });

  it("fails closed when the stored grant can't upload, before any request", async () => {
    grantedScope = "openid https://www.googleapis.com/auth/chat.messages.readonly";
    const err = await errorOf(() => chatSendCommand(ACCOUNT, [SPACE, "--file", PNG]));
    expect(err.code).toBe("SCOPE_MISSING");
    expect(err.suggestions[0]).toContain(`gws-axi auth login --account ${ACCOUNT} --no-wait`);
    expect(requests).toHaveLength(0);
  });
});
