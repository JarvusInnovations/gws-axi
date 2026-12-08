import { describe, expect, it } from "vitest";
import { AxiError } from "axi-sdk-js";
import { buildMessage, encodeWords, foldHeader, formatAddress } from "./compose.js";
import {
  attributionDate,
  decodeWords,
  plainToQuotedHtml,
  quotableHtml,
  quoteBlock,
  replyHeaders,
  replyRecipients,
  replySubject,
  type WholeMessage,
} from "./reply.js";
import { firstWords } from "./thread-drafts.js";

function original(headers: Record<string, string>, body: Partial<WholeMessage> = {}): WholeMessage {
  return {
    id: "m1",
    threadId: "t1",
    labelIds: ["INBOX"],
    internalDate: "1765120000000",
    headers: new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v])),
    attachments: [],
    ...body,
  };
}

function headerBlock(mime: string): string {
  return mime.slice(0, mime.indexOf("\r\n\r\n"));
}

/** Unfold a header block and read one header's value. */
function header(mime: string, name: string): string | undefined {
  const unfolded = headerBlock(mime).replace(/\r\n[ \t]/g, " ");
  const line = unfolded
    .split("\r\n")
    .find((l) => l.toLowerCase().startsWith(`${name.toLowerCase()}:`));
  return line?.slice(name.length + 1).trim();
}

describe("reply headers", () => {
  it("appends the original's Message-ID to its References", () => {
    const h = replyHeaders(
      original({ "Message-ID": "<c@example.com>", References: "<a@example.com> <b@example.com>" }),
      "retry",
    );
    expect(h.inReplyTo).toBe("<c@example.com>");
    expect(h.references).toEqual(["<a@example.com>", "<b@example.com>", "<c@example.com>"]);
  });

  it("starts References from the original's own id when it has none", () => {
    expect(replyHeaders(original({ "Message-ID": "<a@example.com>" }), "r").references).toEqual([
      "<a@example.com>",
    ]);
  });

  it("uses a single In-Reply-To as the parent chain when References is absent", () => {
    const h = replyHeaders(
      original({ "Message-ID": "<b@example.com>", "In-Reply-To": "<a@example.com>" }),
      "r",
    );
    expect(h.references).toEqual(["<a@example.com>", "<b@example.com>"]);
  });

  it("refuses an original without a Message-ID", () => {
    let code = "none";
    try {
      replyHeaders(original({ From: "a@example.com" }), "r");
    } catch (err) {
      code = (err as AxiError).code;
    }
    expect(code).toBe("MESSAGE_ID_MISSING");
  });
});

describe("reply subject", () => {
  it("adds Re: once and never doubles it", () => {
    expect(replySubject("Hello")).toBe("Re: Hello");
    expect(replySubject("Re: Hello")).toBe("Re: Hello");
    expect(replySubject("RE: Hello")).toBe("RE: Hello");
    expect(replySubject("re:Hello")).toBe("re:Hello");
    expect(replySubject("Re[2]: Hello")).toBe("Re[2]: Hello");
    expect(replySubject("Regarding the plan")).toBe("Re: Regarding the plan");
  });

  it("decodes an encoded-word subject before prefixing", () => {
    expect(replySubject("=?UTF-8?B?Q2Fmw6kgbWVldGluZw==?=")).toBe("Re: Café meeting");
    expect(replySubject("Café ☕")).toBe("Re: Café ☕");
  });
});

describe("header encoding and folding", () => {
  const long = "Réunion trimestrielle — résultats, prévisions et questions ouvertes ☕ "
    .repeat(3)
    .trim();
  const mime = buildMessage({
    from: "me@example.com",
    to: [{ name: "Zoë Example", address: "zoe@example.com" }, "plain@example.com"],
    cc: ['"Doe, Jane" <jane@example.com>'],
    subject: long,
    body: "hi",
    inReplyTo: "<c@example.com>",
    references: Array.from({ length: 8 }, (_, i) => `<id-${i}-0123456789@mail.example.com>`),
  });
  const head = headerBlock(mime);

  it("uses CRLF only and keeps every header line within 78 characters", () => {
    expect(head.replace(/\r\n/g, "")).not.toMatch(/[\r\n]/);
    for (const line of head.split("\r\n")) expect(line.length).toBeLessThanOrEqual(78);
  });

  it("splits a long non-ASCII subject into encoded-words that decode back whole", () => {
    const words = header(mime, "Subject")?.split(" ") ?? [];
    expect(words.length).toBeGreaterThan(1);
    for (const w of words) {
      expect(w).toMatch(/^=\?UTF-8\?B\?[A-Za-z0-9+/=]+\?=$/);
      expect(w.length).toBeLessThanOrEqual(75);
    }
    expect(decodeWords(header(mime, "Subject") ?? "")).toBe(long);
  });

  it("encodes a non-ASCII display name and quotes one with a comma", () => {
    expect(header(mime, "To")).toBe(
      `${encodeWords("Zoë Example")} <zoe@example.com>, plain@example.com`,
    );
    expect(header(mime, "Cc")).toBe('"Doe, Jane" <jane@example.com>');
    expect(formatAddress({ name: "Alice Example", address: "a@example.com" })).toBe(
      "Alice Example <a@example.com>",
    );
  });

  it("writes In-Reply-To and a folded References", () => {
    expect(header(mime, "In-Reply-To")).toBe("<c@example.com>");
    expect(header(mime, "References")?.split(" ")).toHaveLength(8);
    expect(head).toMatch(/References: [^\r]+\r\n <id-/);
  });

  it("never splits a token longer than a line", () => {
    const token = `<${"x".repeat(90)}@example.com>`;
    expect(foldHeader("References", `<a@example.com> ${token}`)).toBe(
      `References: <a@example.com>\r\n ${token}`,
    );
  });

  it("decodes Q encoded-words too", () => {
    expect(decodeWords("=?ISO-8859-1?Q?Caf=E9_au_lait?=")).toBe("Café au lait");
  });
});

describe("reply recipients", () => {
  const self = new Set(["me@example.com", "alias@example.com"]);

  it("replies to From by default", () => {
    const r = replyRecipients(
      original({ From: "Alice <alice@example.com>", To: "me@example.com" }),
      self,
      false,
    );
    expect(r.to.map((a) => a.address)).toEqual(["alice@example.com"]);
    expect(r.cc).toEqual([]);
  });

  it("prefers Reply-To over From", () => {
    const r = replyRecipients(
      original({ From: "alice@example.com", "Reply-To": "list@example.com", To: "me@example.com" }),
      self,
      false,
    );
    expect(r.to.map((a) => a.address)).toEqual(["list@example.com"]);
  });

  it("answers the original's recipients when this account sent it", () => {
    const r = replyRecipients(
      original({ From: "Me <alias@example.com>", To: "bob@example.com" }),
      self,
      false,
    );
    expect(r.to.map((a) => a.address)).toEqual(["bob@example.com"]);
  });

  it("reply-all adds To and Cc minus the account, its aliases and duplicates", () => {
    const r = replyRecipients(
      original({
        From: "alice@example.com",
        To: "me@example.com, bob@example.com, Alice <ALICE@example.com>",
        Cc: "alias@example.com, carol@example.com, bob@example.com",
      }),
      self,
      true,
    );
    expect(r.to.map((a) => a.address)).toEqual(["alice@example.com", "bob@example.com"]);
    expect(r.cc.map((a) => a.address)).toEqual(["carol@example.com"]);
  });
});

describe("the quote", () => {
  it("formats the attribution date as Gmail does", () => {
    expect(attributionDate(new Date("2026-12-07T15:04:00Z"), "UTC")).toBe(
      "Mon, Dec 7, 2026 at 3:04 PM",
    );
  });

  it("quotes an HTML original's body inside a gmail_quote blockquote", () => {
    const block = quoteBlock(
      original(
        { From: "Alice Example <alice@example.com>", Date: "Mon, 07 Dec 2026 15:04:00 +0000" },
        {
          html: "<!DOCTYPE html><html><head><style>p{color:red}</style></head><body><p>original <b>text</b></p><script>x()</script></body></html>",
          plain: "original text",
        },
      ),
      "UTC",
    );
    expect(block).toBe(
      '<br><div class="gmail_quote"><div dir="ltr" class="gmail_attr">On Mon, Dec 7, 2026 at 3:04 PM Alice Example &lt;<a href="mailto:alice@example.com">alice@example.com</a>&gt; wrote:<br></div>' +
        '<blockquote class="gmail_quote" style="margin:0px 0px 0px 0.8ex;border-left:1px solid rgb(204,204,204);padding-left:1ex"><p>original <b>text</b></p></blockquote></div>',
    );
  });

  it("quotes an HTML-only original from its HTML", () => {
    const block = quoteBlock(original({ From: "a@example.com" }, { html: "<div>only html</div>" }));
    expect(block).toContain("<div>only html</div></blockquote>");
  });

  it("keeps an HTML original's own quote levels nested", () => {
    const html =
      '<div>top</div><blockquote class="gmail_quote"><div>level 1</div><blockquote class="gmail_quote"><div>level 2</div></blockquote></blockquote>';
    const block = quoteBlock(original({ From: "a@example.com" }, { html }));
    expect(block.match(/<blockquote/g)).toHaveLength(3);
    expect(block).toContain(
      `<blockquote class="gmail_quote"><div>level 2</div></blockquote></blockquote></blockquote></div>`,
    );
  });

  it("escapes a plain-only original and nests its > levels", () => {
    const html = plainToQuotedHtml(
      "Hi <you> & co\n  indented\n> earlier\n>> earliest\n> earlier again\nlast",
    );
    expect(html).toBe(
      '<div dir="ltr">Hi &lt;you&gt; &amp; co<br>&nbsp;&nbsp;indented' +
        '<blockquote class="gmail_quote" style="margin:0px 0px 0px 0.8ex;border-left:1px solid rgb(204,204,204);padding-left:1ex">earlier' +
        '<blockquote class="gmail_quote" style="margin:0px 0px 0px 0.8ex;border-left:1px solid rgb(204,204,204);padding-left:1ex">earliest</blockquote>' +
        "earlier again</blockquote>last</div>",
    );
  });

  it("replaces cid: images with their alt text and keeps remote images", () => {
    const out = quotableHtml(
      '<p>Logo: <img src="cid:logo@x" alt="Example Co"> and <img alt=\'chart\' src=\'cid:c1\'> and <img src="cid:noalt"> <img src="https://example.com/a.png" alt="remote"></p>',
    );
    expect(out).toBe(
      '<p>Logo: Example Co and chart and  <img src="https://example.com/a.png" alt="remote"></p>',
    );
  });

  it("falls back to the sender alone when the date cannot be read", () => {
    const block = quoteBlock(
      original({ From: "a@example.com", Date: "not a date" }, { plain: "x", internalDate: "" }),
    );
    expect(block).toContain(
      'class="gmail_attr">&lt;<a href="mailto:a@example.com">a@example.com</a>&gt; wrote:',
    );
  });
});

describe("first words of a draft", () => {
  it("stops at the quote in HTML", () => {
    expect(
      firstWords(
        '<html><body><p>New <b>text</b> here</p><br><div class="gmail_quote">On … wrote: old</div></body></html>',
        undefined,
      ),
    ).toBe("New text here");
  });

  it("stops at the attribution or > lines in plain text, and caps at 60", () => {
    expect(firstWords(undefined, "Short reply\n\nOn Mon, Dec 7 Alice wrote:\n> old")).toBe(
      "Short reply",
    );
    const words = firstWords("<p>" + "word ".repeat(40) + "</p>", undefined);
    expect(words.length).toBeLessThanOrEqual(60);
    expect(words.endsWith("…")).toBe(true);
  });
});
