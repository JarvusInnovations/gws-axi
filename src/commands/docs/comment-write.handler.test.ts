import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AxiError } from "axi-sdk-js";

/**
 * The comment writes against mocked Drive and Docs clients
 * (specs/commands/docs-comments-write.md): which API each path uses, the
 * duplicate checks that keep a retry from notifying people twice, the quote
 * matcher's refusals, and the read-back.
 */

const filesGet = vi.fn();
const commentsGet = vi.fn();
const commentsList = vi.fn();
const commentsCreate = vi.fn();
const repliesCreate = vi.fn();
const documentsGet = vi.fn();
const batchUpdate = vi.fn();
const stdinText = vi.fn();

vi.mock("../../google/client.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../google/client.js")>()),
  driveClient: async () => ({
    files: { get: filesGet },
    comments: { get: commentsGet, list: commentsList, create: commentsCreate },
    replies: { create: repliesCreate },
  }),
  docsClient: async () => ({ documents: { get: documentsGet, batchUpdate } }),
}));

vi.mock("../../util/source.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../util/source.js")>()),
  readSource: async () => stdinText(),
}));

const { COMMENT_WRITE_LABELS, commentAddCommand, commentReplyCommand, commentResolveCommand } =
  await import("./comment-write.js");
const { replyBody } = await import("./comments.js");

const ACCOUNT = "alice@example.com";
const FILE = "1BxAbc";

const add = (service: "docs" | "sheets" | "slides" = "docs") =>
  commentAddCommand({ service, labels: COMMENT_WRITE_LABELS[service] });
const reply = (service: "docs" | "sheets" | "slides" = "docs") =>
  commentReplyCommand({ service, labels: COMMENT_WRITE_LABELS[service] });
const resolve = (service: "docs" | "sheets" | "slides" = "docs") =>
  commentResolveCommand({ service, labels: COMMENT_WRITE_LABELS[service] });

const MIME = {
  document: "application/vnd.google-apps.document",
  spreadsheet: "application/vnd.google-apps.spreadsheet",
  presentation: "application/vnd.google-apps.presentation",
  pdf: "application/pdf",
};

function fileIs(kind: keyof typeof MIME) {
  filesGet.mockResolvedValue({ data: { id: FILE, name: "Roadmap", mimeType: MIME[kind] } });
}

/** A paragraph element list whose one run starts at `start`. */
function para(text: string, start: number) {
  return { paragraph: { elements: [{ startIndex: start, textRun: { content: text } }] } };
}

interface DocShape {
  tabs?: Array<{
    id: string;
    paragraphs: Array<[string, number]>;
    anchors?: Record<string, unknown>;
  }>;
  comments?: unknown[];
}

function docIs(shape: DocShape) {
  documentsGet.mockResolvedValue({
    data: {
      documentId: FILE,
      revisionId: "rev-1",
      tabs: (shape.tabs ?? []).map((t) => ({
        tabProperties: { tabId: t.id, title: t.id },
        documentTab: {
          body: { content: t.paragraphs.map(([text, start]) => para(text, start)) },
          commentAnchors: t.anchors ?? {},
        },
      })),
      comments: shape.comments ?? [],
    },
  });
}

const ONE_TAB: DocShape = {
  tabs: [{ id: "t.0", paragraphs: [["The quick brown fox jumps.\n", 1]] }],
};
const TWO_FOXES: DocShape = {
  tabs: [
    { id: "t.0", paragraphs: [["The quick brown fox jumps.\n", 1]] },
    { id: "t.1", paragraphs: [["Another fox here.\n", 1]] },
  ],
};

interface ThreadOpts {
  id?: string;
  resolved?: boolean;
  content?: string;
  quote?: string;
  replies?: Array<{
    id: string;
    content?: string;
    me?: boolean;
    action?: string;
    mentions?: string[];
  }>;
  mentions?: string[];
}

function thread(o: ThreadOpts = {}) {
  return {
    id: o.id ?? "c1",
    content: o.content ?? "Is this right?",
    author: { displayName: "Alice Example", me: true },
    createdTime: "2026-12-23T10:00:00Z",
    resolved: o.resolved ?? false,
    ...(o.quote ? { quotedFileContent: { value: o.quote } } : {}),
    ...(o.mentions ? { mentionedEmailAddresses: o.mentions } : {}),
    replies: (o.replies ?? []).map((r) => ({
      id: r.id,
      content: r.content ?? "",
      ...(r.action ? { action: r.action } : {}),
      author: { displayName: r.me === false ? "Bob" : "Alice Example", me: r.me !== false },
      createdTime: "2026-12-23T11:00:00Z",
      ...(r.mentions ? { mentionedEmailAddresses: r.mentions } : {}),
    })),
  };
}

async function errorOf(fn: () => Promise<unknown>): Promise<AxiError> {
  try {
    await fn();
  } catch (err) {
    return err as AxiError;
  }
  throw new Error("expected an error");
}

function nothingWritten() {
  expect(batchUpdate).not.toHaveBeenCalled();
  expect(commentsCreate).not.toHaveBeenCalled();
  expect(repliesCreate).not.toHaveBeenCalled();
}

beforeEach(() => {
  for (const m of [
    filesGet,
    commentsGet,
    commentsList,
    commentsCreate,
    repliesCreate,
    documentsGet,
    batchUpdate,
    stdinText,
  ]) {
    m.mockReset();
  }
  commentsList.mockResolvedValue({ data: { comments: [] } });
  process.exitCode = undefined;
});

afterEach(() => {
  process.exitCode = undefined;
});

// ---------------------------------------------------------------------------

describe("comment-add --quote (Docs insertComment)", () => {
  beforeEach(() => {
    fileIs("document");
    batchUpdate.mockResolvedValue({
      data: {
        replies: [
          { insertComment: { commentThread: { commentId: "c9", plainTextQuote: "brown fox" } } },
        ],
      },
    });
    commentsGet.mockResolvedValue({ data: thread({ id: "c9", quote: "brown fox" }) });
  });

  it("anchors the comment to the quote's range in its tab, under the revision read", async () => {
    docIs(ONE_TAB);
    const out = await add()(ACCOUNT, [FILE, "Is this right?", "--quote", "brown fox"]);
    const get = documentsGet.mock.calls[0][0];
    expect(get).toMatchObject({
      includeTabsContent: true,
      commentsViewMode: "COMMENTS_VIEW_MODE_INCLUDED",
      suggestionsViewMode: "SUGGESTIONS_INLINE",
    });
    expect(batchUpdate.mock.calls[0][0].requestBody).toEqual({
      requests: [
        {
          insertComment: {
            range: { startIndex: 11, endIndex: 20, tabId: "t.0" },
            content: "Is this right?",
          },
        },
      ],
      writeControl: { requiredRevisionId: "rev-1" },
    });
    expect(commentsCreate).not.toHaveBeenCalled();
    expect(out).toContain("action: created");
    expect(out).toContain("anchored: yes");
    expect(out).toContain("quote: brown fox");
    expect(out).toContain("occurrence: 1 of 1");
    expect(out).toContain("comment: c9");
    expect(out).toContain(
      "comments[1]{id,author,created,resolved,quoted_content,body,reply_count}",
    );
    expect(out).toContain("comment-resolve 1BxAbc c9 --account alice@example.com");
  });

  it("is unchanged when the caller's open comment with this text sits on this range", async () => {
    docIs({
      tabs: [
        {
          id: "t.0",
          paragraphs: [["The quick brown fox jumps.\n", 1]],
          anchors: { "kix.a": { ranges: [{ startIndex: 11, endIndex: 20 }] } },
        },
      ],
      comments: [
        {
          commentId: "c5",
          anchorId: "kix.a",
          status: "OPEN",
          headPost: { content: "Is this right?\n", author: { me: true } },
        },
      ],
    });
    commentsGet.mockResolvedValue({ data: thread({ id: "c5", quote: "brown fox" }) });
    const out = await add()(ACCOUNT, [FILE, "Is this right?", "--quote", "brown fox"]);
    expect(out).toContain("action: unchanged");
    expect(out).toContain("comment: c5");
    expect(out).toContain("--allow-duplicate");
    nothingWritten();
  });

  it("does not count a resolved thread, someone else's, or one on another occurrence", async () => {
    const anchors = {
      "kix.a": { ranges: [{ startIndex: 11, endIndex: 20 }] },
      "kix.b": { ranges: [{ startIndex: 99, endIndex: 108 }] },
    };
    docIs({
      tabs: [{ id: "t.0", paragraphs: [["The quick brown fox jumps.\n", 1]], anchors }],
      comments: [
        {
          commentId: "r",
          anchorId: "kix.a",
          status: "RESOLVED",
          headPost: { content: "Is this right?", author: { me: true } },
        },
        {
          commentId: "o",
          anchorId: "kix.a",
          status: "OPEN",
          headPost: { content: "Is this right?", author: { me: false } },
        },
        {
          commentId: "e",
          anchorId: "kix.b",
          status: "OPEN",
          headPost: { content: "Is this right?", author: { me: true } },
        },
      ],
    });
    const out = await add()(ACCOUNT, [FILE, "Is this right?", "--quote", "brown fox"]);
    expect(out).toContain("action: created");
    expect(batchUpdate).toHaveBeenCalledTimes(1);
  });

  it("--allow-duplicate posts even when the same comment is there", async () => {
    docIs({
      tabs: [
        {
          id: "t.0",
          paragraphs: [["The quick brown fox jumps.\n", 1]],
          anchors: { "kix.a": { ranges: [{ startIndex: 11, endIndex: 20 }] } },
        },
      ],
      comments: [
        {
          commentId: "c5",
          anchorId: "kix.a",
          status: "OPEN",
          headPost: { content: "Is this right?", author: { me: true } },
        },
      ],
    });
    const out = await add()(ACCOUNT, [
      FILE,
      "Is this right?",
      "--quote",
      "brown fox",
      "--allow-duplicate",
    ]);
    expect(out).toContain("action: created");
    expect(batchUpdate).toHaveBeenCalledTimes(1);
  });

  it("refuses a quote that isn't there, listing case-only near misses", async () => {
    docIs(ONE_TAB);
    const err = await errorOf(() => add()(ACCOUNT, [FILE, "x", "--quote", "Brown Fox"]));
    expect(err.code).toBe("QUOTE_NOT_FOUND");
    expect(err.suggestions.join("\n")).toContain("brown fox jumps");
    nothingWritten();
  });

  it("refuses an ambiguous quote, listing every candidate by occurrence and tab", async () => {
    docIs(TWO_FOXES);
    const err = await errorOf(() => add()(ACCOUNT, [FILE, "x", "--quote", "fox"]));
    expect(err.code).toBe("QUOTE_AMBIGUOUS");
    const listing = err.suggestions[0];
    expect(listing).toContain("candidates[2]{occurrence,tab,context}");
    expect(listing).toContain("1,t.0,");
    expect(listing).toContain("2,t.1,");
    nothingWritten();
  });

  it("--occurrence picks a candidate; one past the count writes nothing", async () => {
    docIs(TWO_FOXES);
    batchUpdate.mockResolvedValue({
      data: {
        replies: [{ insertComment: { commentThread: { commentId: "c9", plainTextQuote: "fox" } } }],
      },
    });
    commentsGet.mockResolvedValue({ data: thread({ id: "c9", quote: "fox" }) });
    const out = await add()(ACCOUNT, [FILE, "x", "--quote", "fox", "--occurrence", "2"]);
    expect(batchUpdate.mock.calls[0][0].requestBody.requests[0].insertComment.range).toEqual({
      startIndex: 9,
      endIndex: 12,
      tabId: "t.1",
    });
    expect(out).toContain("occurrence: 2 of 2");

    batchUpdate.mockClear();
    const err = await errorOf(() =>
      add()(ACCOUNT, [FILE, "x", "--quote", "fox", "--occurrence", "3"]),
    );
    expect(err.code).toBe("QUOTE_NOT_FOUND");
    expect(batchUpdate).not.toHaveBeenCalled();
  });

  it("--tab limits the search to one tab; an unknown tab is TAB_NOT_FOUND", async () => {
    docIs(TWO_FOXES);
    batchUpdate.mockResolvedValue({
      data: {
        replies: [{ insertComment: { commentThread: { commentId: "c9", plainTextQuote: "fox" } } }],
      },
    });
    commentsGet.mockResolvedValue({ data: thread({ id: "c9", quote: "fox" }) });
    await add()(ACCOUNT, [FILE, "x", "--quote", "fox", "--tab", "t.1"]);
    expect(batchUpdate.mock.calls[0][0].requestBody.requests[0].insertComment.range.tabId).toBe(
      "t.1",
    );

    const err = await errorOf(() => add()(ACCOUNT, [FILE, "x", "--quote", "fox", "--tab", "t.9"]));
    expect(err.code).toBe("TAB_NOT_FOUND");
  });

  it("warns and exits 1 when the stored quote differs from the one asked for", async () => {
    docIs(ONE_TAB);
    batchUpdate.mockResolvedValue({
      data: {
        replies: [
          { insertComment: { commentThread: { commentId: "c9", plainTextQuote: "brown fo" } } },
        ],
      },
    });
    const out = await add()(ACCOUNT, [FILE, "x", "--quote", "brown fox"]);
    expect(out).toContain("warning:");
    expect(process.exitCode).toBe(1);
  });

  it("a stale revision is DOCUMENT_CHANGED", async () => {
    docIs(ONE_TAB);
    batchUpdate.mockRejectedValue(
      Object.assign(new Error("The required revision id rev-1 does not match the latest"), {
        response: { status: 400 },
      }),
    );
    const err = await errorOf(() => add()(ACCOUNT, [FILE, "x", "--quote", "brown fox"]));
    expect(err.code).toBe("DOCUMENT_CHANGED");
  });

  it("no answer from insertComment is COMMENT_UNCONFIRMED, never a plain failure", async () => {
    docIs(ONE_TAB);
    batchUpdate.mockRejectedValue(
      Object.assign(new Error("socket hang up"), { code: "ECONNRESET" }),
    );
    const err = await errorOf(() => add()(ACCOUNT, [FILE, "x", "--quote", "brown fox"]));
    expect(err.code).toBe("COMMENT_UNCONFIRMED");
    expect(err.suggestions[0]).toContain("docs comments 1BxAbc");
  });

  it("refuses anchored text over 2048 UTF-8 bytes before any call", async () => {
    const err = await errorOf(() => add()(ACCOUNT, [FILE, "é".repeat(1025), "--quote", "fox"]));
    expect(err.code).toBe("VALIDATION_ERROR");
    expect(filesGet).not.toHaveBeenCalled();
  });
});

describe("comment-add without --quote (Drive, file-level)", () => {
  beforeEach(() => {
    commentsCreate.mockResolvedValue({ data: { id: "c7" } });
    commentsGet.mockResolvedValue({ data: thread({ id: "c7", content: "Looks good" }) });
  });

  for (const [service, kind] of [
    ["docs", "document"],
    ["sheets", "spreadsheet"],
    ["slides", "presentation"],
  ] as const) {
    it(`${service}: creates a file-level comment and says it is not anchored`, async () => {
      fileIs(kind);
      const out = await add(service)(ACCOUNT, [FILE, "Looks good"]);
      expect(commentsCreate.mock.calls[0][0]).toEqual({
        fileId: FILE,
        fields: "id",
        requestBody: { content: "Looks good" },
      });
      expect(batchUpdate).not.toHaveBeenCalled();
      expect(out).toContain(`${kind}:`);
      expect(out).toContain('anchored: "no — file-level comment');
      expect(out).toContain(`gws-axi ${service} comment-reply ${FILE} c7`);
    });
  }

  it("is unchanged when the caller already has an open file-level comment with the text", async () => {
    fileIs("document");
    commentsList.mockResolvedValue({
      data: {
        comments: [
          { id: "old", content: "Looks good", author: { me: true }, resolved: true },
          {
            id: "q",
            content: "Looks good",
            author: { me: true },
            quotedFileContent: { value: "x" },
          },
          { id: "dup", content: "  Looks good\r\n", author: { me: true } },
        ],
      },
    });
    const out = await add()(ACCOUNT, [FILE, "Looks good"]);
    expect(out).toContain("action: unchanged");
    expect(out).toContain("comment: dup");
    nothingWritten();
  });

  it("reads every page of threads before deciding", async () => {
    fileIs("document");
    commentsList
      .mockResolvedValueOnce({ data: { comments: [], nextPageToken: "p2" } })
      .mockResolvedValueOnce({
        data: { comments: [{ id: "dup", content: "Looks good", author: { me: true } }] },
      });
    const out = await add()(ACCOUNT, [FILE, "Looks good"]);
    expect(commentsList).toHaveBeenCalledTimes(2);
    expect(commentsList.mock.calls[1][0].pageToken).toBe("p2");
    expect(out).toContain("action: unchanged");
  });

  it("names mentions Google recorded", async () => {
    fileIs("document");
    commentsGet.mockResolvedValue({ data: thread({ id: "c7", mentions: ["bob@example.com"] }) });
    const out = await add()(ACCOUNT, [FILE, "cc +bob@example.com"]);
    expect(out).toContain("mentioned: bob@example.com");
  });

  it("a 4xx from Drive is the translated error; no answer is COMMENT_UNCONFIRMED", async () => {
    fileIs("document");
    commentsCreate.mockRejectedValueOnce(
      Object.assign(new Error("bad"), {
        response: { status: 403, data: { error: { code: 403, message: "nope" } } },
      }),
    );
    expect((await errorOf(() => add()(ACCOUNT, [FILE, "x"]))).code).toBe("FORBIDDEN");
    commentsCreate.mockRejectedValueOnce(new Error("timeout"));
    expect((await errorOf(() => add()(ACCOUNT, [FILE, "x"]))).code).toBe("COMMENT_UNCONFIRMED");
  });
});

describe("comment-add refusals", () => {
  it("--quote on a spreadsheet or presentation is a usage error with the reason", async () => {
    for (const service of ["sheets", "slides"] as const) {
      const err = await errorOf(() => add(service)(ACCOUNT, [FILE, "x", "--quote", "y"]));
      expect(err.code).toBe("VALIDATION_ERROR");
      expect(err.suggestions[0]).toContain("cannot anchor a comment");
    }
    expect(filesGet).not.toHaveBeenCalled();
  });

  it("docs comment-add --quote on a spreadsheet id is refused after the type check", async () => {
    fileIs("spreadsheet");
    const err = await errorOf(() => add()(ACCOUNT, [FILE, "x", "--quote", "y"]));
    expect(err.code).toBe("VALIDATION_ERROR");
    expect(documentsGet).not.toHaveBeenCalled();
    nothingWritten();
  });

  it("a non-native file is FILE_TYPE_UNSUPPORTED", async () => {
    fileIs("pdf");
    expect((await errorOf(() => add()(ACCOUNT, [FILE, "x"]))).code).toBe("FILE_TYPE_UNSUPPORTED");
    nothingWritten();
  });

  it("an unknown file is the service's not-found code", async () => {
    filesGet.mockRejectedValue(
      Object.assign(new Error("File not found"), {
        response: { status: 404, data: { error: { code: 404, message: "File not found" } } },
      }),
    );
    expect((await errorOf(() => add("sheets")(ACCOUNT, [FILE, "x"]))).code).toBe(
      "SPREADSHEET_NOT_FOUND",
    );
    expect((await errorOf(() => add("slides")(ACCOUNT, [FILE, "x"]))).code).toBe(
      "PRESENTATION_NOT_FOUND",
    );
    expect((await errorOf(() => add()(ACCOUNT, [FILE, "x"]))).code).toBe("DOCUMENT_NOT_FOUND");
  });

  it("checks the text and flag combinations before any call", async () => {
    const cases: string[][] = [
      [FILE],
      [FILE, "a", "--content", "b"],
      [FILE, "a", "b"],
      [FILE, "   "],
      [FILE, "a", "--occurrence", "2"],
      [FILE, "a", "--tab", "t.0"],
      [FILE, "a", "--quote", "two\nlines"],
      [FILE, "a", "--quote", "x", "--occurrence", "0"],
    ];
    for (const args of cases) {
      const err = await errorOf(() => add()(ACCOUNT, args));
      expect(err.code, args.join(" ")).toBe("VALIDATION_ERROR");
    }
    expect(filesGet).not.toHaveBeenCalled();
  });

  it("reads `-` from stdin, dropping trailing newlines", async () => {
    fileIs("document");
    stdinText.mockResolvedValue("From a pipe\n\n");
    commentsCreate.mockResolvedValue({ data: { id: "c7" } });
    commentsGet.mockResolvedValue({ data: thread({ id: "c7" }) });
    await add()(ACCOUNT, [FILE, "-"]);
    expect(commentsCreate.mock.calls[0][0].requestBody).toEqual({ content: "From a pipe" });
  });
});

// ---------------------------------------------------------------------------

describe("comment-reply", () => {
  beforeEach(() => fileIs("document"));

  it("posts the reply through Drive and shows the thread read back", async () => {
    commentsGet.mockResolvedValueOnce({ data: thread() }).mockResolvedValueOnce({
      data: thread({ replies: [{ id: "r1", content: "Fixed", mentions: ["bob@example.com"] }] }),
    });
    repliesCreate.mockResolvedValue({ data: { id: "r1" } });
    const out = await reply()(ACCOUNT, [FILE, "c1", "Fixed"]);
    expect(repliesCreate.mock.calls[0][0]).toEqual({
      fileId: FILE,
      commentId: "c1",
      fields: "id",
      requestBody: { content: "Fixed" },
    });
    expect(out).toContain("action: replied");
    expect(out).toContain("replies[1]{comment,author,created,body}");
    expect(out).toContain("mentioned: bob@example.com");
    expect(process.exitCode).toBeUndefined();
  });

  it("is unchanged when the newest reply is already the caller's with this text", async () => {
    commentsGet.mockResolvedValue({
      data: thread({
        replies: [
          { id: "r0", content: "Other", me: false },
          { id: "r1", content: "Fixed\n" },
        ],
      }),
    });
    const out = await reply()(ACCOUNT, [FILE, "c1", "Fixed"]);
    expect(out).toContain("action: unchanged");
    expect(out).toContain("--allow-duplicate");
    nothingWritten();
  });

  it("posts when the same text is someone else's, or not the newest, or with --allow-duplicate", async () => {
    repliesCreate.mockResolvedValue({ data: { id: "r9" } });
    const posted = thread({ replies: [{ id: "r9", content: "Fixed" }] });
    for (const replies of [
      [{ id: "r1", content: "Fixed", me: false }],
      [
        { id: "r1", content: "Fixed" },
        { id: "r2", content: "Later" },
      ],
    ]) {
      commentsGet
        .mockResolvedValueOnce({ data: thread({ replies }) })
        .mockResolvedValueOnce({ data: posted });
      expect(await reply()(ACCOUNT, [FILE, "c1", "Fixed"])).toContain("action: replied");
    }
    commentsGet
      .mockResolvedValueOnce({ data: thread({ replies: [{ id: "r1", content: "Fixed" }] }) })
      .mockResolvedValueOnce({ data: posted });
    expect(await reply()(ACCOUNT, [FILE, "c1", "Fixed", "--allow-duplicate"])).toContain(
      "action: replied",
    );
    expect(repliesCreate).toHaveBeenCalledTimes(3);
  });

  it("refuses a resolved thread without --reopen, since the reply would reopen it", async () => {
    commentsGet.mockResolvedValue({ data: thread({ resolved: true }) });
    const err = await errorOf(() => reply()(ACCOUNT, [FILE, "c1", "Fixed"]));
    expect(err.code).toBe("THREAD_RESOLVED");
    expect(err.suggestions[0]).toContain("--reopen");
    nothingWritten();
  });

  it("--reopen replies and reopens explicitly", async () => {
    commentsGet.mockResolvedValueOnce({ data: thread({ resolved: true }) }).mockResolvedValueOnce({
      data: thread({ replies: [{ id: "r1", content: "Back", action: "reopen" }] }),
    });
    repliesCreate.mockResolvedValue({ data: { id: "r1" } });
    const out = await reply()(ACCOUNT, [FILE, "c1", "Back", "--reopen"]);
    expect(repliesCreate.mock.calls[0][0].requestBody).toEqual({
      content: "Back",
      action: "reopen",
    });
    expect(out).toContain("reopened: true");
    expect(out).toContain("(reopened) Back");
  });

  it("an unknown or deleted thread is COMMENT_NOT_FOUND", async () => {
    commentsGet.mockRejectedValueOnce(
      Object.assign(new Error("Comment not found"), {
        response: {
          status: 404,
          data: { error: { code: 404, message: "Comment not found: c1." } },
        },
      }),
    );
    expect((await errorOf(() => reply()(ACCOUNT, [FILE, "c1", "x"]))).code).toBe(
      "COMMENT_NOT_FOUND",
    );
    commentsGet.mockResolvedValueOnce({ data: { ...thread(), deleted: true } });
    expect((await errorOf(() => reply()(ACCOUNT, [FILE, "c1", "x"]))).code).toBe(
      "COMMENT_NOT_FOUND",
    );
    nothingWritten();
  });

  it("warns and exits 1 when the reply is not in the thread read back", async () => {
    commentsGet.mockResolvedValue({ data: thread() });
    repliesCreate.mockResolvedValue({ data: { id: "r1" } });
    const out = await reply()(ACCOUNT, [FILE, "c1", "Fixed"]);
    expect(out).toContain("warning:");
    expect(process.exitCode).toBe(1);
  });

  it("a read-back failure after an accepted reply is a warning, not an error", async () => {
    commentsGet.mockResolvedValueOnce({ data: thread() }).mockRejectedValueOnce(new Error("flaky"));
    repliesCreate.mockResolvedValue({ data: { id: "r1" } });
    const out = await reply()(ACCOUNT, [FILE, "c1", "Fixed"]);
    expect(out).toContain("action: replied");
    expect(out).toContain("warning:");
  });

  it("no answer from replies.create is COMMENT_UNCONFIRMED with a check line", async () => {
    commentsGet.mockResolvedValue({ data: thread() });
    repliesCreate.mockRejectedValue(new Error("socket hang up"));
    const err = await errorOf(() => reply()(ACCOUNT, [FILE, "c1", "Fixed"]));
    expect(err.code).toBe("COMMENT_UNCONFIRMED");
    expect(err.suggestions.join(" ")).toContain("--include-resolved");
  });

  it("works the same for a spreadsheet under sheets", async () => {
    fileIs("spreadsheet");
    commentsGet
      .mockResolvedValueOnce({ data: thread() })
      .mockResolvedValueOnce({ data: thread({ replies: [{ id: "r1", content: "Fixed" }] }) });
    repliesCreate.mockResolvedValue({ data: { id: "r1" } });
    const out = await reply("sheets")(ACCOUNT, [FILE, "c1", "Fixed"]);
    expect(out).toContain("spreadsheet:");
    expect(out).toContain("gws-axi sheets comment-resolve");
  });

  it("needs the file id, the comment id and one text", async () => {
    for (const args of [
      [FILE],
      [FILE, "c1"],
      [FILE, "c1", "a", "b"],
      [FILE, "c1", "a", "--content", "b"],
    ]) {
      expect((await errorOf(() => reply()(ACCOUNT, args))).code).toBe("VALIDATION_ERROR");
    }
    expect(filesGet).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------

describe("comment-resolve", () => {
  beforeEach(() => {
    fileIs("document");
    repliesCreate.mockResolvedValue({ data: { id: "r1" } });
  });

  it("resolves with an action reply; --message rides along", async () => {
    commentsGet.mockResolvedValueOnce({ data: thread() }).mockResolvedValueOnce({
      data: thread({ resolved: true, replies: [{ id: "r1", action: "resolve" }] }),
    });
    const out = await resolve()(ACCOUNT, [FILE, "c1"]);
    expect(repliesCreate.mock.calls[0][0].requestBody).toEqual({ action: "resolve" });
    expect(out).toContain("action: resolved");
    expect(out).toContain("(resolved)");
    expect(out).toContain("--reopen --account alice@example.com");

    commentsGet
      .mockResolvedValueOnce({ data: thread() })
      .mockResolvedValueOnce({ data: thread({ resolved: true }) });
    await resolve()(ACCOUNT, [FILE, "c1", "--message", "Done in v3"]);
    expect(repliesCreate.mock.calls[1][0].requestBody).toEqual({
      action: "resolve",
      content: "Done in v3",
    });
  });

  it("is unchanged on a resolved thread, and says a --message was not posted", async () => {
    commentsGet.mockResolvedValue({ data: thread({ resolved: true }) });
    const out = await resolve()(ACCOUNT, [FILE, "c1", "--message", "Done"]);
    expect(out).toContain("action: unchanged");
    expect(out).toContain("--message was not posted");
    nothingWritten();
  });

  it("--reopen reopens a resolved thread and is unchanged on an open one", async () => {
    commentsGet
      .mockResolvedValueOnce({ data: thread({ resolved: true }) })
      .mockResolvedValueOnce({ data: thread({ resolved: false }) });
    const out = await resolve()(ACCOUNT, [FILE, "c1", "--reopen"]);
    expect(repliesCreate.mock.calls[0][0].requestBody).toEqual({ action: "reopen" });
    expect(out).toContain("action: reopened");

    repliesCreate.mockClear();
    commentsGet.mockResolvedValue({ data: thread() });
    expect(await resolve()(ACCOUNT, [FILE, "c1", "--reopen"])).toContain("action: unchanged");
    expect(repliesCreate).not.toHaveBeenCalled();
  });

  it("warns and exits 1 when the thread does not read back resolved", async () => {
    commentsGet.mockResolvedValue({ data: thread() });
    const out = await resolve()(ACCOUNT, [FILE, "c1"]);
    expect(out).toContain("warning:");
    expect(process.exitCode).toBe(1);
  });

  it("works for a presentation under slides", async () => {
    fileIs("presentation");
    commentsGet
      .mockResolvedValueOnce({ data: thread() })
      .mockResolvedValueOnce({ data: thread({ resolved: true }) });
    const out = await resolve("slides")(ACCOUNT, [FILE, "c1"]);
    expect(out).toContain("presentation:");
    expect(out).toContain("gws-axi slides comment-resolve");
  });

  it("refuses an extra argument and an empty --message", async () => {
    for (const args of [[FILE, "c1", "Done"], [FILE, "c1", "--message", " "], [FILE]]) {
      expect((await errorOf(() => resolve()(ACCOUNT, args))).code).toBe("VALIDATION_ERROR");
    }
    expect(filesGet).not.toHaveBeenCalled();
  });
});

describe("replyBody (shared with docs comments)", () => {
  it("marks action replies", () => {
    expect(replyBody({ content: "", action: "resolve" })).toBe("(resolved)");
    expect(replyBody({ content: "Done", action: "resolve" })).toBe("(resolved) Done");
    expect(replyBody({ content: "", action: "reopen" })).toBe("(reopened)");
    expect(replyBody({ content: "Plain" })).toBe("Plain");
  });
});

describe("dispatcher entries", () => {
  it("are live mutations under docs, sheets and slides", async () => {
    const services = [
      (await import("../docs.js")).SUBCOMMANDS,
      (await import("../sheets.js")).SUBCOMMANDS,
      (await import("../slides.js")).SUBCOMMANDS,
    ];
    for (const subs of services) {
      for (const name of ["comment-add", "comment-reply", "comment-resolve"]) {
        const sub = subs.find((s) => s.name === name);
        expect(sub?.mutation, name).toBe(true);
        expect(sub?.handler, name).toBeDefined();
        expect(sub?.help).not.toContain("not yet implemented");
      }
    }
  });
});
