import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Readable } from "node:stream";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AxiError } from "axi-sdk-js";
import type { gmail_v1 } from "googleapis";

/**
 * `gmail draft` replies and revisions, `gmail drafts` and the `gmail read`
 * hints against an in-memory Gmail: no network, no mailbox. Drafts are stored
 * by parsing the MIME the command uploads, as Gmail would.
 */

interface StoredMessage {
  id: string;
  threadId: string;
  labelIds: string[];
  internalDate: string;
  headers: Array<[string, string]>;
  html?: string;
  plain?: string;
  /** Serve the HTML part by reference (attachmentId), as Gmail does for big parts. */
  htmlByRef?: boolean;
  attachments?: Array<{ name: string; size: number }>;
}

const ACCOUNT = "me@example.com";
const BODY_DIR = mkdtempSync(join(tmpdir(), "gws-reply-body-"));
const BODY_FILE = join(BODY_DIR, "reply.md");
writeFileSync(BODY_FILE, "from a file");
let messages: Map<string, StoredMessage>;
let drafts: Map<string, string>; // draft id → message id
let clock: number;
let seq: number;
let sendAs: string[] | "fail";
const calls = { create: 0, update: 0 };

function notFound(): Error {
  return Object.assign(new Error("Requested entity was not found."), { code: 404 });
}

function toApi(m: StoredMessage, format = "full"): gmail_v1.Schema$Message {
  const base = {
    id: m.id,
    threadId: m.threadId,
    labelIds: m.labelIds,
    internalDate: m.internalDate,
  };
  if (format === "minimal") return base;
  const headers = m.headers.map(([name, value]) => ({ name, value }));
  if (format === "metadata") return { ...base, payload: { headers } };
  const parts: gmail_v1.Schema$MessagePart[] = [];
  const text = (mimeType: string, content: string, byRef = false): gmail_v1.Schema$MessagePart => ({
    mimeType,
    filename: "",
    headers: [{ name: "Content-Type", value: `${mimeType}; charset="UTF-8"` }],
    body: byRef
      ? { attachmentId: `att-${m.id}`, size: Buffer.byteLength(content) }
      : {
          data: Buffer.from(content, "utf8").toString("base64url"),
          size: Buffer.byteLength(content),
        },
  });
  if (m.plain !== undefined) parts.push(text("text/plain", m.plain));
  if (m.html !== undefined) parts.push(text("text/html", m.html, m.htmlByRef));
  const body: gmail_v1.Schema$MessagePart =
    parts.length === 1 ? parts[0] : { mimeType: "multipart/alternative", parts };
  const files = (m.attachments ?? []).map((a, i) => ({
    mimeType: "application/octet-stream",
    filename: a.name,
    headers: [{ name: "Content-Disposition", value: `attachment; filename="${a.name}"` }],
    body: { attachmentId: `file-${i}`, size: a.size },
  }));
  const payload = files.length
    ? { mimeType: "multipart/mixed", headers, parts: [body, ...files] }
    : { ...body, headers: [...headers, ...(body.headers ?? [])] };
  return { ...base, payload };
}

/** Parse the MIME the command uploaded into a stored draft message. */
function storeUpload(mime: string, threadId: string | undefined): StoredMessage {
  const split = mime.indexOf("\r\n\r\n");
  const head = mime.slice(0, split).replace(/\r\n[ \t]/g, " ");
  const headers = head.split("\r\n").map((l): [string, string] => {
    const i = l.indexOf(":");
    return [l.slice(0, i), l.slice(i + 1).trim()];
  });
  const ct = headers.find(([n]) => n === "Content-Type")?.[1] ?? "";
  const decode = (b64: string) => Buffer.from(b64.replace(/\r\n/g, ""), "base64").toString("utf8");
  let html = "";
  const attachments: Array<{ name: string; size: number }> = [];
  if (ct.startsWith("multipart/mixed")) {
    const boundary = /boundary="([^"]+)"/.exec(ct)?.[1] ?? "";
    const parts = mime
      .slice(split + 4)
      .split(`--${boundary}`)
      .slice(1, -1);
    parts.forEach((p, i) => {
      const s = p.indexOf("\r\n\r\n");
      const data = p.slice(s + 4).trim();
      if (i === 0) html = decode(data);
      else {
        const name = /filename="([^"]+)"/.exec(p)?.[1] ?? "";
        attachments.push({ name, size: Buffer.from(data.replace(/\r\n/g, ""), "base64").length });
      }
    });
  } else {
    html = decode(mime.slice(split + 4));
  }
  const id = `d${++seq}`;
  return {
    id,
    threadId: threadId ?? id,
    labelIds: ["DRAFT"],
    internalDate: String(++clock),
    headers: headers.filter(([n]) => !/^(Content-|MIME-)/i.test(n)),
    html,
    attachments,
  };
}

let lastMime = "";
async function readBody(stream: Readable): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of stream) chunks.push(Buffer.from(c as Buffer));
  lastMime = Buffer.concat(chunks).toString("utf8");
  return lastMime;
}

const api = {
  users: {
    messages: {
      get: vi.fn(async ({ id, format }: { id: string; format?: string }) => {
        const m = messages.get(id);
        if (!m) throw notFound();
        return { data: toApi(m, format) };
      }),
      attachments: {
        get: vi.fn(async ({ messageId }: { messageId: string }) => ({
          data: { data: Buffer.from(messages.get(messageId)?.html ?? "").toString("base64url") },
        })),
      },
    },
    threads: {
      get: vi.fn(async ({ id, format }: { id: string; format?: string }) => {
        const list = [...messages.values()].filter((m) => m.threadId === id);
        if (!list.length) throw notFound();
        return { data: { id, messages: list.map((m) => toApi(m, format)) } };
      }),
    },
    drafts: {
      list: vi.fn(async () => ({
        data: {
          drafts: [...drafts].map(([id, mid]) => ({
            id,
            message: { id: mid, threadId: messages.get(mid)?.threadId },
          })),
        },
      })),
      get: vi.fn(async ({ id }: { id: string }) => {
        const mid = drafts.get(id);
        if (!mid) throw notFound();
        return { data: { id, message: toApi(messages.get(mid) as StoredMessage) } };
      }),
      create: vi.fn(
        async (req: {
          requestBody: { message: gmail_v1.Schema$Message };
          media: { body: Readable };
        }) => {
          calls.create++;
          const m = storeUpload(
            await readBody(req.media.body),
            req.requestBody.message.threadId ?? undefined,
          );
          messages.set(m.id, m);
          const id = `r-${seq}`;
          drafts.set(id, m.id);
          return { data: { id, message: { id: m.id, threadId: m.threadId } } };
        },
      ),
      update: vi.fn(
        async (req: {
          id: string;
          requestBody: { message: gmail_v1.Schema$Message };
          media: { body: Readable };
        }) => {
          calls.update++;
          const old = drafts.get(req.id);
          if (!old) throw notFound();
          const m = storeUpload(
            await readBody(req.media.body),
            req.requestBody.message.threadId ?? undefined,
          );
          messages.delete(old);
          messages.set(m.id, m);
          drafts.set(req.id, m.id);
          return { data: { id: req.id, message: { id: m.id, threadId: m.threadId } } };
        },
      ),
    },
    settings: {
      sendAs: {
        list: vi.fn(async () => {
          if (sendAs === "fail") throw Object.assign(new Error("boom"), { code: 500 });
          return { data: { sendAs: sendAs.map((sendAsEmail) => ({ sendAsEmail })) } };
        }),
      },
    },
  },
};

vi.mock("../../google/client.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../google/client.js")>()),
  gmailClient: async () => api,
}));

const { gmailDraftCommand } = await import("./draft.js");
const { gmailDraftsCommand } = await import("./drafts.js");
const { gmailReadCommand } = await import("./read.js");
const { gmailCommand } = await import("../gmail.js");

function received(
  id: string,
  threadId: string,
  at: number,
  extra: Partial<StoredMessage> = {},
  headers: Record<string, string> = {},
): StoredMessage {
  const m: StoredMessage = {
    id,
    threadId,
    labelIds: ["INBOX"],
    internalDate: String(at),
    headers: Object.entries({
      From: "Alice Example <alice@example.com>",
      To: "me@example.com",
      Subject: "Hello",
      Date: "Mon, 07 Dec 2026 15:04:00 +0000",
      "Message-ID": `<${id}@mail.example.com>`,
      ...headers,
    }),
    plain: `original text of ${id}`,
    html: `<div dir="ltr">original text of ${id}</div>`,
    ...extra,
  };
  messages.set(id, m);
  return m;
}

/** A draft already in the mailbox (made by an earlier run, or by a human). */
function existingDraft(
  draftId: string,
  messageId: string,
  threadId: string,
  at: number,
  headers: Record<string, string>,
  html: string,
): void {
  messages.set(messageId, {
    id: messageId,
    threadId,
    labelIds: ["DRAFT"],
    internalDate: String(at),
    headers: Object.entries({ From: ACCOUNT, Date: "Tue, 08 Dec 2026 09:00:00 +0000", ...headers }),
    html,
  });
  drafts.set(draftId, messageId);
}

async function run(args: string[]): Promise<string> {
  return gmailDraftCommand(ACCOUNT, args);
}

async function failure(fn: () => Promise<unknown>): Promise<AxiError> {
  try {
    await fn();
  } catch (err) {
    if (err instanceof AxiError) return err;
    throw err;
  }
  throw new Error("expected the command to fail");
}

function stored(output: string): StoredMessage {
  const id = /^message_id: (\S+)$/m.exec(output)?.[1] ?? "";
  return messages.get(id) as StoredMessage;
}
const h = (m: StoredMessage, name: string) =>
  m.headers.find(([n]) => n.toLowerCase() === name.toLowerCase())?.[1];

beforeEach(() => {
  messages = new Map();
  drafts = new Map();
  clock = 2_000_000_000_000;
  seq = 0;
  sendAs = [ACCOUNT, "alias@example.com"];
  calls.create = 0;
  calls.update = 0;
  lastMime = "";
  vi.clearAllMocks();
  received("m1", "t1", 1_000, {}, { References: "<m0@mail.example.com>" });
  received(
    "m2",
    "t1",
    2_000,
    {},
    {
      "Message-ID": "<m2@mail.example.com>",
      References: "<m0@mail.example.com> <m1@mail.example.com>",
      "In-Reply-To": "<m1@mail.example.com>",
      Cc: "carol@example.com, alias@example.com",
    },
  );
});

describe("gmail draft --reply-to", () => {
  it("creates a real reply: headers, thread, defaults, quote, one text/html part", async () => {
    received("p1", "tp", 500, {}, { References: "" });
    const out = await run(["--reply-to", "p1", "--body", "new text"]);
    const m = stored(out);
    expect(h(m, "In-Reply-To")).toBe("<p1@mail.example.com>");
    expect(h(m, "References")).toBe("<p1@mail.example.com>");
    expect(h(m, "To")).toBe("Alice Example <alice@example.com>");
    expect(h(m, "Subject")).toBe("Re: Hello");
    expect(m.threadId).toBe("tp");
    expect(m.html).toContain("<p>new text</p>");
    expect(m.html).toContain('class="gmail_quote"');
    expect(m.html).toContain("original text of p1</div></blockquote>");
    expect(lastMime).toContain('Content-Type: text/html; charset="UTF-8"');
    expect(lastMime).not.toContain("multipart");
    expect(out).toMatch(/^action: created$/m);
    expect(out).toMatch(/^replied_to: p1$/m);
    expect(out).toMatch(/^thread_id: tp$/m);
  });

  it("carries the original's References forward", async () => {
    const m = stored(await run(["--reply-to", "m2", "--body", "x"]));
    expect(h(m, "References")).toBe(
      "<m0@mail.example.com> <m1@mail.example.com> <m2@mail.example.com>",
    );
  });

  it("pins the hints after a created reply", async () => {
    const out = await run(["--reply-to", "m2", "--body", "x"]);
    const draftId = /^draft_id: (\S+)$/m.exec(out)?.[1];
    const messageId = /^message_id: (\S+)$/m.exec(out)?.[1];
    expect(out).toContain(
      `Run \`gws-axi gmail draft --replace ${draftId} --body-file <path> --account me@example.com\` to revise it in place`,
    );
    expect(out).toContain(
      `Run \`gws-axi gmail read ${messageId} --message-only\` to check what was staged`,
    );
    expect(out).toContain(
      "Run `gws-axi gmail drafts --thread t1` to list the drafts on this thread",
    );
  });

  it("quotes a long original to its end, read whole even when served by reference", async () => {
    const long = `${"lorem ipsum ".repeat(9_000)}THE END`;
    received("big", "tb", 1, { html: `<div>${long}</div>`, plain: long, htmlByRef: true });
    const m = stored(await run(["--reply-to", "big", "--body", "x"]));
    expect(long.length).toBeGreaterThan(100_000);
    expect(m.html).toContain(`${long}</div></blockquote>`);
    expect(api.users.messages.attachments.get).toHaveBeenCalled();
  });

  it("quotes a plain-only original, escaped, with its quote levels nested", async () => {
    received("pl", "tq", 1, { html: undefined, plain: "mine <b>\n> theirs\n>> older" });
    const m = stored(await run(["--reply-to", "pl", "--body", "x"]));
    expect(m.html).toContain("mine &lt;b&gt;<blockquote");
    expect(m.html).toContain("theirs<blockquote");
    expect(m.html).toContain("older</blockquote></blockquote>");
  });

  it("replaces cid: images in the quote with their alt text and attaches nothing", async () => {
    received("img", "ti", 1, { html: '<p>see <img src="cid:logo" alt="Example logo"></p>' });
    const m = stored(await run(["--reply-to", "img", "--body", "x"]));
    expect(m.html).toContain("<p>see Example logo</p>");
    expect(m.html).not.toContain("cid:");
    expect(m.attachments).toEqual([]);
  });

  it("--no-quote sets the headers and leaves the quote out", async () => {
    const m = stored(await run(["--reply-to", "m2", "--body", "x", "--no-quote"]));
    expect(h(m, "In-Reply-To")).toBe("<m2@mail.example.com>");
    expect(m.html).not.toContain("gmail_quote");
  });

  it("--reply-all adds To and Cc minus the account and its aliases; flags override", async () => {
    const m = stored(await run(["--reply-to", "m2", "--body", "x", "--reply-all"]));
    expect(h(m, "To")).toBe("Alice Example <alice@example.com>");
    expect(h(m, "Cc")).toBe("carol@example.com");
    const o = stored(
      await run([
        "--reply-to",
        "m2",
        "--body",
        "x",
        "--to",
        "dan@example.com",
        "--subject",
        "Other",
      ]),
    );
    expect(h(o, "To")).toBe("dan@example.com");
    expect(h(o, "Subject")).toBe("Other");
  });

  it("says so when the aliases could not be read", async () => {
    sendAs = "fail";
    const out = await run(["--reply-to", "m2", "--body", "x", "--reply-all"]);
    expect(out).toMatch(/^self_addresses: "?account only/m);
    expect(stored(out).headers.find(([n]) => n === "Cc")?.[1]).toBe(
      "carol@example.com, alias@example.com",
    );
  });

  it("refuses a draft as the target, naming the latest non-draft message", async () => {
    existingDraft(
      "r-old",
      "dm",
      "t1",
      3_000,
      { "In-Reply-To": "<m2@mail.example.com>" },
      "<p>x</p>",
    );
    const err = await failure(() => run(["--reply-to", "dm", "--body-file", BODY_FILE]));
    expect(err.code).toBe("REPLY_TARGET_IS_DRAFT");
    expect(err.suggestions).toContain(
      `Run \`gws-axi gmail draft --body-file ${BODY_FILE} --reply-to m2 --account me@example.com\` to reply to it`,
    );
    expect(calls.create).toBe(0);
  });
});

describe("gmail draft --thread (breaking: now a real reply)", () => {
  it("replies to the thread's latest non-draft message and names it", async () => {
    existingDraft("r-old", "dm", "t1", 3_000, {}, "<p>older draft</p>");
    const out = await run(["--thread", "t1", "--body", "x"]);
    const m = stored(out);
    expect(out).toMatch(/^replied_to: m2$/m);
    expect(h(m, "In-Reply-To")).toBe("<m2@mail.example.com>");
    expect(m.html).toContain("gmail_quote");
    expect(m.threadId).toBe("t1");
  });

  it("never files a draft on a thread without reply headers", async () => {
    const m = stored(
      await run(["--thread", "t1", "--to", "x@example.com", "--subject", "S", "--body", "b"]),
    );
    expect(h(m, "In-Reply-To")).toBe("<m2@mail.example.com>");
    expect(h(m, "References")).toContain("<m2@mail.example.com>");
  });

  it("refuses a thread that holds only drafts", async () => {
    existingDraft("r-only", "do", "tdraft", 1, {}, "<p>x</p>");
    const err = await failure(() => run(["--thread", "tdraft", "--body", "x"]));
    expect(err.code).toBe("NO_REPLY_TARGET");
    expect(err.suggestions[0]).toBe("Run `gws-axi gmail drafts --thread tdraft` to see its drafts");
  });

  it("leaves a new message without --thread/--reply-to unthreaded and header-free", async () => {
    const out = await run(["--to", "a@example.com", "--subject", "Hi", "--body", "b"]);
    const m = stored(out);
    expect(h(m, "In-Reply-To")).toBeUndefined();
    expect(h(m, "References")).toBeUndefined();
    expect(api.users.drafts.create.mock.calls[0][0].requestBody.message.threadId).toBeUndefined();
    expect(out).toMatch(/^action: created$/m);
    expect(out).not.toContain("drafts --thread");
  });
});

describe("gmail draft --replace", () => {
  it("re-quotes a reply draft from its In-Reply-To and keeps the draft id", async () => {
    const first = await run(["--reply-to", "m2", "--body", "v1"]);
    const draftId = /^draft_id: (\S+)$/m.exec(first)?.[1] as string;
    const oldMessage = /^message_id: (\S+)$/m.exec(first)?.[1];
    const out = await run(["--replace", draftId, "--body", "v2"]);
    const m = stored(out);
    expect(out).toMatch(/^action: replaced$/m);
    expect(out).toMatch(new RegExp(`^draft_id: ${draftId}$`, "m"));
    expect(out).toMatch(new RegExp(`^previous_message_id: ${oldMessage}$`, "m"));
    expect(h(m, "In-Reply-To")).toBe("<m2@mail.example.com>");
    expect(m.html).toContain("<p>v2</p>");
    expect(m.html).toContain("original text of m2");
    expect(drafts.size).toBe(1);
    expect(calls.update).toBe(1);
    // Replaced: the read hint, no revise line.
    expect(out).toContain(
      `Run \`gws-axi gmail read ${m.id} --message-only\` to check what was staged`,
    );
    expect(out).not.toContain("to revise it in place");
  });

  it("is a no-op for identical content", async () => {
    const first = await run(["--reply-to", "m2", "--body", "same"]);
    const draftId = /^draft_id: (\S+)$/m.exec(first)?.[1] as string;
    const out = await run(["--replace", draftId, "--body", "same"]);
    expect(out).toMatch(/^action: unchanged$/m);
    expect(out).toContain("nothing was written (no-op)");
    expect(calls.update).toBe(0);
  });

  it("upgrades a legacy draft (no In-Reply-To) on a thread to a real reply", async () => {
    existingDraft(
      "r-legacy",
      "dl",
      "t1",
      3_000,
      { To: "alice@example.com", Subject: "Re: Hello" },
      "<p>old</p>",
    );
    const out = await run(["--replace", "r-legacy", "--body", "new"]);
    const m = stored(out);
    expect(h(m, "In-Reply-To")).toBe("<m2@mail.example.com>");
    expect(h(m, "To")).toBe("alice@example.com");
    expect(out).toContain("had no reply headers — it is now a real reply to m2");
  });

  it("replaces a standalone draft as a plain message", async () => {
    existingDraft("r-solo", "ds", "ds", 1, { To: "b@example.com", Subject: "Plan" }, "<p>old</p>");
    const m = stored(await run(["--replace", "r-solo", "--body", "new"]));
    expect(h(m, "In-Reply-To")).toBeUndefined();
    expect(h(m, "Subject")).toBe("Plan");
    expect(m.html).not.toContain("gmail_quote");
  });

  it("keeps a reply draft unquoted when it had no quote", async () => {
    const first = await run(["--reply-to", "m2", "--body", "v1", "--no-quote"]);
    const draftId = /^draft_id: (\S+)$/m.exec(first)?.[1] as string;
    const m = stored(await run(["--replace", draftId, "--body", "v2"]));
    expect(m.html).not.toContain("gmail_quote");
    expect(h(m, "In-Reply-To")).toBe("<m2@mail.example.com>");
  });

  it("recognizes a draft's message id and refuses an unknown id", async () => {
    existingDraft("r-x", "dx", "t1", 3_000, { "In-Reply-To": "<m2@mail.example.com>" }, "<p>x</p>");
    const err = await failure(() => run(["--replace", "dx", "--body", "b"]));
    expect(err.code).toBe("DRAFT_NOT_FOUND");
    expect(err.suggestions[0]).toBe(
      "Run `gws-axi gmail draft --body b --replace r-x --account me@example.com` to replace it",
    );
    const unknown = await failure(() => run(["--replace", "nope", "--body", "b"]));
    expect(unknown.code).toBe("DRAFT_NOT_FOUND");
    expect(unknown.suggestions[0]).toContain("--account");
  });

  it("needs a body", async () => {
    expect((await failure(() => run(["--replace", "r-x"]))).code).toBe("VALIDATION_ERROR");
  });
});

describe("gmail draft --replace-existing", () => {
  it("replaces the one draft replying to the same message", async () => {
    existingDraft(
      "r-a",
      "da",
      "t1",
      3_000,
      { "In-Reply-To": "<m2@mail.example.com>", To: "alice@example.com" },
      "<p>a</p>",
    );
    existingDraft(
      "r-other",
      "do",
      "t1",
      3_001,
      { "In-Reply-To": "<m1@mail.example.com>" },
      "<p>o</p>",
    );
    const out = await run(["--reply-to", "m2", "--replace-existing", "--body", "new"]);
    expect(out).toMatch(/^action: replaced$/m);
    expect(out).toMatch(/^draft_id: r-a$/m);
    expect(drafts.get("r-other")).toBe("do"); // a reply to another message is untouched
  });

  it("creates one and says so when none exists", async () => {
    const out = await run(["--reply-to", "m2", "--replace-existing", "--body", "new"]);
    expect(out).toMatch(/^action: created$/m);
    expect(out).toMatch(/^existing: none found — created a new draft$/m);
    expect(out).toContain(
      "No earlier draft replied to it, so this one is new. Run `gws-axi gmail draft --replace ",
    );
  });

  it("refuses several, listing each with its ready --replace command", async () => {
    existingDraft(
      "r-a",
      "da",
      "t1",
      3_000,
      { "In-Reply-To": "<m2@mail.example.com>" },
      '<p>first version</p><div class="gmail_quote">quoted</div>',
    );
    existingDraft(
      "r-b",
      "db",
      "t1",
      3_001,
      { "In-Reply-To": "<m2@mail.example.com>" },
      "<p>second version</p>",
    );
    const err = await failure(() =>
      run(["--reply-to", "m2", "--replace-existing", "--body-file", BODY_FILE]),
    );
    expect(err.code).toBe("DRAFT_AMBIGUOUS");
    expect(err.suggestions[0]).toMatch(
      /^draft r-a \(.+, "first version"\): Run `gws-axi gmail draft --reply-to m2 --body-file /,
    );
    expect(err.suggestions[0]).toContain(
      `--body-file ${BODY_FILE} --replace r-a --account me@example.com\``,
    );
    expect(err.suggestions[1]).toContain("--replace r-b --account me@example.com`");
    expect(err.suggestions.join("\n")).not.toContain("quoted");
    expect(calls.create + calls.update).toBe(0);
  });

  it("reports a legacy draft as a candidate instead of replacing it", async () => {
    existingDraft("r-legacy", "dl", "t1", 3_000, {}, "<p>old words</p>");
    const err = await failure(() => run(["--thread", "t1", "--replace-existing", "--body", "new"]));
    expect(err.code).toBe("DRAFT_CANDIDATES");
    expect(err.suggestions[0]).toMatch(
      /^draft r-legacy \(.+, "old words"\): Run `gws-axi gmail draft --thread t1 --body new --replace r-legacy --account me@example\.com` to replace it — this upgrades it to a real reply$/,
    );
    expect(err.suggestions[1]).toBe(
      "Run `gws-axi gmail draft --thread t1 --body new --account me@example.com` to create a separate draft instead",
    );
    expect(calls.create + calls.update).toBe(0);
  });

  it("needs a reply target", async () => {
    expect(
      (await failure(() => run(["--replace-existing", "--to", "a@example.com", "--body", "b"])))
        .code,
    ).toBe("VALIDATION_ERROR");
  });
});

describe("gmail drafts --thread", () => {
  it("lists the thread's drafts with their reply target and first words", async () => {
    existingDraft(
      "r-a",
      "da",
      "t1",
      3_000,
      { "In-Reply-To": "<m2@mail.example.com>" },
      '<p>hello there</p><div class="gmail_quote">old</div>',
    );
    existingDraft("r-l", "dl", "t1", 3_001, {}, "<p>legacy</p>");
    existingDraft("r-z", "dz", "elsewhere", 3_002, {}, "<p>other thread</p>");
    const out = await gmailDraftsCommand(ACCOUNT, ["--thread", "t1"]);
    expect(out).toContain("drafts[2]{draft_id,message_id,date,reply_to,first_words}");
    expect(out).toMatch(/r-a,da,[^,]+,m2,hello there/);
    expect(out).toMatch(/r-l,dl,[^,]+,none,legacy/);
    expect(out).not.toContain("r-z");
    expect(out).toContain("Run `gws-axi gmail read <message_id> --message-only` to view one");
    expect(out).toContain(
      "Run `gws-axi gmail draft --replace <draft_id> --body-file <path> --account me@example.com` to replace one in place",
    );
    expect(out).toContain("upgrades it to a real reply");
  });

  it("says definitively when there are none, and how to reply", async () => {
    const out = await gmailDraftsCommand(ACCOUNT, ["--thread", "t1"]);
    expect(out).toContain("drafts: none — no unsent drafts on thread t1");
    expect(out).toContain(
      "Run `gws-axi gmail draft --thread t1 --body-file <path> --account me@example.com` to draft a reply to its latest message",
    );
  });
});

describe("gmail read hints", () => {
  it("gives the exact full-text commands and the reply hint on a truncated thread", async () => {
    received("m3", "t1", 3_000, { plain: "y".repeat(40_000), html: undefined });
    const out = await gmailReadCommand(ACCOUNT, ["t1"]);
    expect(out).toContain("body_truncated: true");
    expect(out).toContain("run `gws-axi gmail read t1 --full` for every message in full");
    expect(out).toContain(
      "Run `gws-axi gmail draft --reply-to m3 --body-file <path> --account me@example.com` to draft a reply — it quotes the original whole; never build a quote from this truncated view",
    );
  });

  it("suggests a reply to the latest non-draft message, not a draft", async () => {
    existingDraft("r-a", "da", "t1", 3_000, {}, "<p>x</p>");
    const out = await gmailReadCommand(ACCOUNT, ["t1"]);
    expect(out).toContain(
      "Run `gws-axi gmail draft --reply-to m2 --body-file <path> --account me@example.com` to draft a reply",
    );
  });

  it("gives the --message-only full-text command on a truncated message", async () => {
    received("m4", "t4", 1, { plain: "z".repeat(31_000), html: undefined });
    const out = await gmailReadCommand(ACCOUNT, ["m4", "--message-only"]);
    expect(out).toContain("run `gws-axi gmail read m4 --message-only --full` for all of it inline");
  });
});

describe("flags and the account gate", () => {
  it("points a guessed flag at the real one", async () => {
    const err = await failure(() =>
      gmailCommand(["draft", "--in-reply-to", "m2", "--account", ACCOUNT]),
    );
    expect(err.suggestions[0]).toContain("Use --reply-to <message-id>");
  });

  it("refuses a reply draft without --account when 2+ accounts exist, with the whole command", async () => {
    const home = join(mkdtempSync(join(tmpdir(), "gws-reply-")), "config");
    for (const email of [ACCOUNT, "other@example.com"]) {
      const dir = join(home, "gws-axi", "accounts", email);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "tokens.json"), JSON.stringify({ refresh_token: "x" }));
    }
    const prev = process.env.XDG_CONFIG_HOME;
    const prevLock = process.env.GWS_AXI_ACCOUNT;
    process.env.XDG_CONFIG_HOME = home;
    delete process.env.GWS_AXI_ACCOUNT;
    try {
      const err = await failure(() =>
        gmailCommand(["draft", "--reply-to", "m2", "--body", "hi there"]),
      );
      expect(err.code).toBe("ACCOUNT_REQUIRED");
      expect(err.suggestions[0]).toBe(
        "Run `gws-axi gmail draft --reply-to m2 --body 'hi there' --account me@example.com` to act as me@example.com",
      );
      expect(err.suggestions[1]).toContain("run `gws-axi auth accounts` to list them");
      expect(calls.create).toBe(0);
    } finally {
      if (prev === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = prev;
      if (prevLock !== undefined) process.env.GWS_AXI_ACCOUNT = prevLock;
    }
  });
});
