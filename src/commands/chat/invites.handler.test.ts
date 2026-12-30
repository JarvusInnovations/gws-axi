import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AxiError } from "axi-sdk-js";
import { google } from "googleapis";
import { OAuth2Client } from "google-auth-library";

/**
 * `chat invites` and `chat join` against real googleapis Gmail and Chat
 * clients whose HTTP layer is a stub. Nothing reaches the network.
 */

const ACCOUNT = "bot@example.com";
const MEMBERSHIPS = "https://www.googleapis.com/auth/chat.memberships";

interface Recorded {
  method: string;
  path: string;
  query: URLSearchParams;
  body: string;
}

let requests: Recorded[];
let grantedScope: string;
/** Gmail: message id → raw message resource. Pages of ids, in order. */
let mail: Map<string, Record<string, unknown>>;
let pages: string[][];
/** Chat: space id → the account's membership state, or an HTTP status. */
let membership: Map<string, string | number>;
/** Chat: what members.create does — a state to become, or an HTTP status. */
let createOutcome: string | number;
let createCalls: number;

vi.mock("../../google/tokens.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../google/tokens.js")>()),
  readTokens: () => ({ scope: grantedScope }),
}));

function json(status: number, data: unknown): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function denied(status: number): Response {
  return json(status, {
    error: {
      code: status,
      message:
        status === 403
          ? "Permission denied to perform the requested action on the specified resource, or the resource doesn't exist."
          : "Not found",
      status: status === 403 ? "PERMISSION_DENIED" : "NOT_FOUND",
    },
  });
}

async function record(input: unknown, init: RequestInit = {}): Promise<Recorded> {
  const url = new URL(String(input instanceof Request ? input.url : input));
  const body = typeof init.body === "string" ? init.body : "";
  const rec = {
    method: (init.method ?? "GET").toUpperCase(),
    path: decodeURIComponent(url.pathname),
    query: url.searchParams,
    body,
  };
  requests.push(rec);
  return rec;
}

async function fakeGmail(input: unknown, init?: RequestInit): Promise<Response> {
  const req = await record(input, init);
  if (req.path === "/gmail/v1/users/me/messages") {
    const token = req.query.get("pageToken");
    const index = token ? Number(token) : 0;
    const ids = pages[index] ?? [];
    return json(200, {
      messages: ids.map((id) => ({ id })),
      ...(index + 1 < pages.length ? { nextPageToken: String(index + 1) } : {}),
      resultSizeEstimate: ids.length,
    });
  }
  const get = /^\/gmail\/v1\/users\/me\/messages\/([^/]+)$/.exec(req.path);
  if (get) {
    const found = mail.get(get[1]);
    return found ? json(200, found) : json(404, { error: { code: 404, message: "Not found" } });
  }
  return json(404, { error: { code: 404, message: `unrouted ${req.path}` } });
}

async function fakeChat(input: unknown, init?: RequestInit): Promise<Response> {
  const req = await record(input, init);
  const member = /^\/v1\/spaces\/([^/]+)\/members\/(.+)$/.exec(req.path);
  if (req.method === "GET" && member) {
    const state = membership.get(member[1]);
    if (state === undefined) return denied(403);
    if (typeof state === "number") return denied(state);
    return json(200, {
      name: `spaces/${member[1]}/members/123`,
      state,
      role: "ROLE_MEMBER",
      member: { name: "users/123", type: "HUMAN" },
    });
  }
  const create = /^\/v1\/spaces\/([^/]+)\/members$/.exec(req.path);
  if (req.method === "POST" && create) {
    createCalls++;
    if (typeof createOutcome === "number") {
      if (createOutcome === 409) {
        return json(409, { error: { code: 409, message: "Membership already exists" } });
      }
      return createOutcome >= 500
        ? json(createOutcome, { error: { code: createOutcome, message: "backend error" } })
        : denied(createOutcome);
    }
    membership.set(create[1], createOutcome);
    return json(200, {
      name: `spaces/${create[1]}/members/123`,
      state: createOutcome,
      role: "ROLE_MEMBER",
    });
  }
  const space = /^\/v1\/spaces\/([^/]+)$/.exec(req.path);
  if (req.method === "GET" && space) {
    if (membership.get(space[1]) === "JOINED" || membership.get(space[1]) === "INVITED") {
      return json(200, {
        name: `spaces/${space[1]}`,
        spaceType: "SPACE",
        displayName: "Release Notes (from Chat)",
      });
    }
    return denied(403);
  }
  return json(404, { error: { code: 404, message: `unrouted ${req.method} ${req.path}` } });
}

function authed(): OAuth2Client {
  const auth = new OAuth2Client();
  auth.setCredentials({ access_token: "test-token", expiry_date: Date.now() + 3_600_000 });
  return auth;
}

vi.mock("../../google/client.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../google/client.js")>();
  return {
    ...actual,
    chatClient: async () =>
      google.chat({
        version: "v1",
        auth: authed(),
        fetchImplementation: fakeChat,
      } as Parameters<typeof google.chat>[0]),
    gmailClient: async () =>
      google.gmail({
        version: "v1",
        auth: authed(),
        fetchImplementation: fakeGmail,
      } as Parameters<typeof google.gmail>[0]),
  };
});

const { chatInvitesCommand } = await import("./invites.js");
const { chatJoinCommand } = await import("./join.js");
const { chatCommand } = await import("../chat.js");

const b64 = (s: string): string => Buffer.from(s, "utf8").toString("base64url");

/** An invitation mail in Google's current form. */
function invitation(
  id: string,
  space: string,
  name: string,
  inviter: { name: string; email: string },
  received: string,
): void {
  const text = `Google Chat Chat\r\n\r\n${inviter.name} (${inviter.email}) invited you to join the following space on  \r\nGoogle Chat:\r\n\r\n\r\n\r\n${name[0]}\r\n\r\n\r\n${name}\r\n\r\n\r\n\r\nOpen in Chat\r\n`;
  const html = `<html><body><a href="https://chat.google.com/preview/room/${space}?cls=12&amp;cet=1">Open in Chat</a></body></html>`;
  mail.set(id, {
    id,
    internalDate: String(new Date(received).getTime()),
    payload: {
      mimeType: "multipart/alternative",
      headers: [
        { name: "From", value: `"${inviter.name} (via Google Chat)" <chat-noreply@google.com>` },
        { name: "Subject", value: `${inviter.name} invited you to join a space on Google Chat` },
      ],
      parts: [
        { mimeType: "text/plain", body: { data: b64(text) } },
        { mimeType: "text/html", body: { data: b64(html) } },
      ],
    },
  });
}

async function errorOf(fn: () => Promise<unknown>): Promise<AxiError> {
  try {
    await fn();
  } catch (err) {
    expect(err).toBeInstanceOf(AxiError);
    return err as AxiError;
  }
  throw new Error("expected a throw");
}

const ALEX = { name: "Alex Doe", email: "alex@example.com" };
const SAM = { name: "Sam Roe", email: "sam@example.com" };

beforeEach(() => {
  requests = [];
  grantedScope = `openid https://www.googleapis.com/auth/chat.memberships.readonly ${MEMBERSHIPS}`;
  mail = new Map();
  pages = [];
  membership = new Map();
  createOutcome = "JOINED";
  createCalls = 0;
});

describe("chat invites", () => {
  it("lists pending invitations newest first, one row per space, with the join command", async () => {
    invitation("m1", "AAAAxyz", "Project Team", ALEX, "2026-12-29T14:07:21Z");
    invitation("m2", "AAAAxyz", "Project Team", SAM, "2026-12-20T10:00:00Z");
    invitation("m3", "AAAAabc", "Release Notes", SAM, "2026-12-21T21:40:02Z");
    invitation("m4", "AAAAold", "Joined Already", ALEX, "2026-12-22T09:00:00Z");
    pages = [["m1", "m2", "m3", "m4"]];
    membership.set("AAAAabc", "INVITED");
    membership.set("AAAAold", "JOINED");
    // AAAAxyz is hidden from the account: 403.

    const out = await chatInvitesCommand(ACCOUNT, []);
    expect(out).toContain("count: 2 of 2");
    expect(out).toContain("invites[2]{space,name,invited_by,invited,state}:");
    const rows = out.split("\n").filter((l) => l.startsWith("  AAAA"));
    expect(rows[0]).toMatch(
      /^ {2}AAAAxyz,Project Team,Alex Doe <alex@example.com>,.*,unconfirmed$/,
    );
    // Chat's own name wins where Chat serves the space.
    expect(rows[1]).toMatch(
      /^ {2}AAAAabc,Release Notes \(from Chat\),Sam Roe <sam@example.com>,.*,invited$/,
    );
    expect(out).toContain("already_joined: 1");
    expect(out).toContain(
      `Run \`gws-axi chat join AAAAxyz --account ${ACCOUNT}\` to accept the invitation to Project Team`,
    );
    expect(out).toContain("unconfirmed = Chat will not show this account the space");
    // The Gmail query names the sender, the phrase and the window.
    const list = requests.find((r) => r.path === "/gmail/v1/users/me/messages");
    expect(list?.query.get("q")).toMatch(
      /^from:chat-noreply@google\.com "invited you to join" after:\d+$/,
    );
  });

  it("follows every page of mail", async () => {
    invitation("p1", "AAAAone", "One", ALEX, "2026-12-29T10:00:00Z");
    invitation("p2", "AAAAtwo", "Two", ALEX, "2026-12-28T10:00:00Z");
    invitation("p3", "AAAAthree", "Three", ALEX, "2026-12-27T10:00:00Z");
    pages = [["p1"], ["p2"], ["p3"]];
    for (const id of ["AAAAone", "AAAAtwo", "AAAAthree"]) membership.set(id, "INVITED");

    const out = await chatInvitesCommand(ACCOUNT, []);
    expect(out).toContain("count: 3 of 3");
    expect(requests.filter((r) => r.path === "/gmail/v1/users/me/messages")).toHaveLength(3);
  });

  it("caps the rows with --limit and says how many more there are", async () => {
    invitation("p1", "AAAAone", "One", ALEX, "2026-12-29T10:00:00Z");
    invitation("p2", "AAAAtwo", "Two", ALEX, "2026-12-28T10:00:00Z");
    pages = [["p1", "p2"]];
    const out = await chatInvitesCommand(ACCOUNT, ["--limit", "1"]);
    expect(out).toContain("count: 1 of 2");
    expect(out).toContain("--limit 100");
  });

  it("says definitively when there is no invitation mail", async () => {
    pages = [[]];
    const out = await chatInvitesCommand(ACCOUNT, ["--since", "-7d"]);
    expect(out).toMatch(/invites: "?no chat invitation mail since /);
    expect(out).toContain("--since -365d");
    expect(out).not.toContain("invites[");
  });

  it("says none are pending when every invitation was joined or withdrawn", async () => {
    invitation("m1", "AAAAold", "Old", ALEX, "2026-12-22T09:00:00Z");
    invitation("m2", "AAAAgone", "Gone", ALEX, "2026-12-21T09:00:00Z");
    pages = [["m1", "m2"]];
    membership.set("AAAAold", "JOINED");
    membership.set("AAAAgone", "NOT_A_MEMBER");
    const out = await chatInvitesCommand(ACCOUNT, []);
    expect(out).toMatch(/invites: "?none pending \(1 already joined, 1 withdrawn\)/);
  });

  it("counts a mail it cannot read rather than dropping it", async () => {
    invitation("m1", "AAAAxyz", "Project Team", ALEX, "2026-12-29T14:07:21Z");
    mail.set("m2", {
      id: "m2",
      internalDate: String(Date.now()),
      payload: { mimeType: "text/plain", headers: [], body: { data: b64("Something else") } },
    });
    pages = [["m1", "m2"]];
    membership.set("AAAAxyz", "INVITED");
    const out = await chatInvitesCommand(ACCOUNT, []);
    expect(out).toContain("unreadable: 1");
    expect(out).toContain("1 invitation mail named no space");
  });

  it("fails the read, not the row, when the memberships scope is missing", async () => {
    const { selfMembershipState } = await import("./invites.js");
    const scopeRefusal = Object.assign(
      new Error("Request had insufficient authentication scopes."),
      {
        code: 403,
        response: {
          status: 403,
          data: {
            error: {
              code: 403,
              message: "Request had insufficient authentication scopes.",
              status: "PERMISSION_DENIED",
              errors: [{ reason: "insufficientPermissions" }],
            },
          },
        },
      },
    );
    const api = { spaces: { members: { get: () => Promise.reject(scopeRefusal) } } };
    const err = await errorOf(() => selfMembershipState(api as never, ACCOUNT, "AAAAxyz"));
    expect(err.code).toBe("SCOPE_MISSING");
  });

  it("refuses a positional", async () => {
    const err = await errorOf(() => chatInvitesCommand(ACCOUNT, ["AAAAxyz"]));
    expect(err.code).toBe("VALIDATION_ERROR");
    expect(err.suggestions[0]).toContain("chat join");
  });
});

describe("chat join", () => {
  it("joins a space it is invited to and reports the state read back", async () => {
    membership.set("AAAAxyz", "INVITED");
    const out = await chatJoinCommand(ACCOUNT, ["AAAAxyz"]);
    expect(out).toContain("action: joined");
    expect(out).toContain("was: invited");
    expect(out).toMatch(/membership:\n {2}state: joined\n {2}role: member/);
    const create = requests.find((r) => r.method === "POST");
    expect(create?.path).toBe("/v1/spaces/AAAAxyz/members");
    expect(JSON.parse(create?.body ?? "{}")).toEqual({
      member: { name: `users/${ACCOUNT}`, type: "HUMAN" },
    });
  });

  it("takes the invitation mail's link", async () => {
    membership.set("AAAAxyz", "INVITED");
    const out = await chatJoinCommand(ACCOUNT, [
      "https://chat.google.com/preview/room/AAAAxyz?cls=12",
    ]);
    expect(out).toContain("action: joined");
  });

  it("joins a space Chat hid from the account before, when Chat accepts it", async () => {
    const out = await chatJoinCommand(ACCOUNT, ["AAAAxyz"]);
    expect(out).toContain("action: joined");
    expect(out).toContain("was: not visible");
  });

  it("is a no-op on a space already joined", async () => {
    membership.set("AAAAxyz", "JOINED");
    const out = await chatJoinCommand(ACCOUNT, ["AAAAxyz"]);
    expect(out).toContain("action: already_joined");
    expect(createCalls).toBe(0);
  });

  it("treats a 409 as already joined once the read-back says so", async () => {
    membership.set("AAAAxyz", 403);
    createOutcome = 409;
    // After the 409 the account turns out to be in the space.
    const realGet = membership.get.bind(membership);
    let reads = 0;
    vi.spyOn(membership, "get").mockImplementation((k: string) =>
      k === "AAAAxyz" && reads++ > 0 ? "JOINED" : realGet(k),
    );
    const out = await chatJoinCommand(ACCOUNT, ["AAAAxyz"]);
    expect(out).toContain("action: already_joined");
  });

  it("refuses with NOT_INVITED when Chat refuses the membership", async () => {
    createOutcome = 403;
    const err = await errorOf(() => chatJoinCommand(ACCOUNT, ["AAAAxyz"]));
    expect(err.code).toBe("NOT_INVITED");
    expect(err.suggestions[0]).toContain("chat invites");
    expect(err.suggestions).toContain("Nothing was changed");
  });

  it("reports JOIN_INCOMPLETE when the membership is still an invitation afterwards", async () => {
    membership.set("AAAAxyz", "INVITED");
    createOutcome = "INVITED";
    const err = await errorOf(() => chatJoinCommand(ACCOUNT, ["AAAAxyz"]));
    expect(err.code).toBe("JOIN_INCOMPLETE");
  });

  it("reports JOIN_UNCONFIRMED on a server error, with a safe retry", async () => {
    membership.set("AAAAxyz", "INVITED");
    createOutcome = 503;
    const err = await errorOf(() => chatJoinCommand(ACCOUNT, ["AAAAxyz"]));
    expect(err.code).toBe("JOIN_UNCONFIRMED");
    expect(err.suggestions[1]).toContain(`chat join AAAAxyz --account ${ACCOUNT}`);
  }, 15_000);

  it("refuses before any call without the chat.memberships scope", async () => {
    grantedScope = "openid https://www.googleapis.com/auth/chat.memberships.readonly";
    const err = await errorOf(() => chatJoinCommand(ACCOUNT, ["AAAAxyz"]));
    expect(err.code).toBe("SCOPE_MISSING");
    expect(err.suggestions[0]).toContain(`auth login --account ${ACCOUNT} --no-wait`);
    expect(requests).toHaveLength(0);
  });

  it("refuses a missing or extra space before any call", async () => {
    expect((await errorOf(() => chatJoinCommand(ACCOUNT, []))).code).toBe("VALIDATION_ERROR");
    expect((await errorOf(() => chatJoinCommand(ACCOUNT, ["AAAA", "BBBB"]))).code).toBe(
      "VALIDATION_ERROR",
    );
    expect((await errorOf(() => chatJoinCommand(ACCOUNT, ["AAAA", "--with", "x"]))).code).toBe(
      "VALIDATION_ERROR",
    );
    expect(requests).toHaveLength(0);
  });

  it("needs --account when two accounts are signed in", async () => {
    const home = join(mkdtempSync(join(tmpdir(), "gws-chat-join-")), "config");
    for (const email of [ACCOUNT, "other@example.com"]) {
      const dir = join(home, "gws-axi", "accounts", email);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "tokens.json"), JSON.stringify({ refresh_token: "x" }));
    }
    writeFileSync(
      join(home, "gws-axi", "config.json"),
      JSON.stringify({ default_account: ACCOUNT }),
    );
    const prev = process.env.XDG_CONFIG_HOME;
    const prevLock = process.env.GWS_AXI_ACCOUNT;
    process.env.XDG_CONFIG_HOME = home;
    delete process.env.GWS_AXI_ACCOUNT;
    try {
      const err = await errorOf(() => chatCommand(["join", "AAAAxyz"]));
      expect(err.code).toBe("ACCOUNT_REQUIRED");
      expect(createCalls).toBe(0);
      // A read falls back to the default account; the write does not.
      pages = [[]];
      await expect(chatCommand(["invites"])).resolves.toContain("invites:");
    } finally {
      if (prev === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = prev;
      if (prevLock !== undefined) process.env.GWS_AXI_ACCOUNT = prevLock;
    }
  });
});
