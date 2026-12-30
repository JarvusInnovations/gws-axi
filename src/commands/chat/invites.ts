import type { chat_v1, gmail_v1 } from "googleapis";
import { chatClient, gmailClient, translateGoogleError } from "../../google/client.js";
import { field, joinBlocks, renderHelp, renderList, renderObject } from "../../output/index.js";
import { resolveWindow, toLocalOffsetISO } from "../calendar/dateish.js";
import { parseArgs, parseLimit } from "../../util/flags.js";
import { AxiError } from "axi-sdk-js";
import { chatError, retryingChat } from "./shared.js";

/**
 * The account's pending Chat invitations. Chat has no call that lists them —
 * `spaces.list` and non-admin `spaces.search` return only spaces the caller has
 * joined — so the list is built from the invitation mail Google sends, then
 * each space is checked against Chat's own membership state.
 *
 * See specs/commands/chat-invites.md.
 */

export const INVITES_HELP = `usage: gws-axi chat invites [flags]
flags[3]:
  --since <when>       Only invitations mailed at/after this time (default: -30d).
                       Takes dates and tokens: 2026-12-01, -90d, today
  --limit <n>          Max invitations to show (default: 20, max: 100)
  --account <email>    Account override when 2+ are configured
examples:
  gws-axi chat invites
  gws-axi chat invites --since -365d --account bot@example.com
output:
  \`invites[N]{space,name,invited_by,invited,state,link}\`, newest first.
  state is \`unconfirmed\` for a pending invitation (Chat hides the space
  from an invitee), \`invited\` if Chat ever shows it pending.
accepting:
  Google's Chat API has no call that accepts an invitation (confirmed
  against a live invitation, 2026-12-30: a self-membership only re-issues
  the invitation). Open the row's link signed in as the account and press
  Join; an agent with a signed-in browser session for that account can do
  it there. Declining is likewise done in Chat. Google's reference:
  developers.google.com/workspace/chat/api/reference/rest/v1/spaces.members
notes:
  Google's Chat API has no call that lists your invitations either, so this
  reads the invitation mail Google sends (from chat-noreply@google.com) in
  the account's Gmail. An invitation whose mail was deleted, or that was
  sent while Chat email notifications were off, is missing.
  Spaces already joined are left out and counted. Direct-message and group
  chat message requests are not covered: the API does not expose them.
`;

const COMMAND = "chat invites";
const SENDER = "chat-noreply@google.com";
const DEFAULT_SINCE = "-30d";
const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;
/** Mail read per run. Invitations are rare; past this the response says so. */
const MAX_MAIL = 500;
const CONCURRENCY = 8;

interface Flags {
  since: string;
  sinceRaw: string;
  limit: number;
}

export function parseInvitesFlags(args: string[], now = new Date()): Flags {
  const parsed = parseArgs(args, { value: ["--since", "--limit"] }, COMMAND);
  if (parsed.positionals.length > 0) {
    throw new AxiError(
      `\`${COMMAND}\` takes no positional argument: ${parsed.positionals[0]}`,
      "VALIDATION_ERROR",
      ["Run `gws-axi chat invites --help` for usage"],
    );
  }
  const sinceRaw = parsed.values["--since"] ?? DEFAULT_SINCE;
  const window = resolveWindow(
    { from: sinceRaw },
    { flagNames: { from: "--since", to: "--until" }, shortcuts: false, now },
  );
  return {
    since: window.from as string,
    sinceRaw,
    limit: parseLimit(
      parsed.values["--limit"],
      { fallback: DEFAULT_LIMIT, max: MAX_LIMIT },
      COMMAND,
    ),
  };
}

/** The Gmail query for invitation mail received at/after `since`. */
export function invitationQuery(since: string): string {
  const seconds = Math.floor(new Date(since).getTime() / 1000);
  return `from:${SENDER} "invited you to join" after:${seconds}`;
}

export interface InvitationMail {
  /** Empty when the mail carries no space link. */
  spaceId: string;
  spaceName: string;
  inviterName: string;
  /** Empty when the mail names the inviter without an address. */
  inviterEmail: string;
}

// The intro line, in the current form and the older "room" form:
//   Name (alex@example.com) invited you to join the following space on Google Chat:
//   Name <alex@example.com> has invited you to join the following Google Chat room:
//   Name has invited you to join the following Google Chat room:
const INTRO =
  /(?:[(<]([^\s()<>]+@[^\s()<>]+)[)>]\s+)?(?:has\s+)?invited you to join the\s+following\s+(?:space\s+on\s+Google\s+Chat|Google\s+Chat\s+room):/i;
const SPACE_LINK =
  /(?:chat\.google\.com\/(?:preview\/)?(?:room|space)|#chat\/space)\/([A-Za-z0-9_-]+)/;
const NOT_A_NAME = /^(this sender is|open in|google chat|you received this)/i;

/** The inviter's name from `"Alex Doe (via Google Chat)" <chat-noreply@google.com>`. */
export function inviterFromHeader(from: string): string {
  const quoted = /^\s*"?([^"<]*?)"?\s*</.exec(from)?.[1] ?? "";
  return quoted.replace(/\s*\(via Google Chat\)\s*$/i, "").trim();
}

/**
 * Read one invitation mail. Pure: takes the decoded text and HTML parts and
 * the From header. Undefined when the mail is not an invitation at all.
 */
export function parseInvitationMail(
  text: string,
  html: string,
  from: string,
): InvitationMail | undefined {
  const plain = text.replace(/\r/g, "");
  const intro = INTRO.exec(plain);
  if (!intro) return undefined;

  // After the intro: an optional one-letter avatar line, then the space name.
  const lines = plain
    .slice(intro.index + intro[0].length)
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length > 1 && [...lines[0]].length === 1) lines.shift();
  const candidate = lines[0] ?? "";
  const spaceName = NOT_A_NAME.test(candidate) ? "" : candidate;

  const link = SPACE_LINK.exec(html) ?? SPACE_LINK.exec(plain);
  return {
    spaceId: link?.[1] ?? "",
    spaceName,
    inviterName: inviterFromHeader(from),
    inviterEmail: (intro[1] ?? "").toLowerCase(),
  };
}

function decodePart(part: gmail_v1.Schema$MessagePart | undefined): { text: string; html: string } {
  const out = { text: "", html: "" };
  const walk = (p: gmail_v1.Schema$MessagePart | undefined): void => {
    if (!p) return;
    const data = p.body?.data;
    if (data && p.mimeType === "text/plain" && !out.text) {
      out.text = Buffer.from(data, "base64url").toString("utf8");
    } else if (data && p.mimeType === "text/html" && !out.html) {
      out.html = Buffer.from(data, "base64url").toString("utf8");
    }
    for (const child of p.parts ?? []) walk(child);
  };
  walk(part);
  return out;
}

async function inPool<T, R>(items: T[], worker: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = Array.from({ length: items.length });
  let next = 0;
  const run = async (): Promise<void> => {
    while (next < items.length) {
      const index = next++;
      results[index] = await worker(items[index]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, items.length) }, run));
  return results;
}

interface Found extends InvitationMail {
  received: string;
}

/** Every invitation mail in the window, newest first, at most MAX_MAIL. */
async function readInvitationMail(
  account: string,
  since: string,
): Promise<{ found: Found[]; unreadable: number; truncated: boolean }> {
  const gmail = await gmailClient(account);
  const ids: string[] = [];
  let pageToken: string | undefined;
  try {
    do {
      const res = await gmail.users.messages.list({
        userId: "me",
        q: invitationQuery(since),
        maxResults: 100,
        pageToken,
      });
      for (const m of res.data.messages ?? []) if (m.id) ids.push(m.id);
      pageToken = res.data.nextPageToken ?? undefined;
    } while (pageToken && ids.length < MAX_MAIL);
  } catch (err) {
    throw translateGoogleError(err, { account, operation: "gmail.users.messages.list" });
  }
  const truncated = Boolean(pageToken) || ids.length > MAX_MAIL;

  let messages: gmail_v1.Schema$Message[];
  try {
    messages = await inPool(ids.slice(0, MAX_MAIL), async (id) => {
      const res = await gmail.users.messages.get({ userId: "me", id, format: "full" });
      return res.data;
    });
  } catch (err) {
    throw translateGoogleError(err, { account, operation: "gmail.users.messages.get" });
  }

  const found: Found[] = [];
  let unreadable = 0;
  for (const message of messages) {
    const from =
      (message.payload?.headers ?? []).find((h) => h.name?.toLowerCase() === "from")?.value ?? "";
    const { text, html } = decodePart(message.payload);
    const parsed = parseInvitationMail(text, html, from);
    if (!parsed || !parsed.spaceId) {
      unreadable++;
      continue;
    }
    const received = message.internalDate
      ? new Date(Number(message.internalDate)).toISOString()
      : "";
    found.push({ ...parsed, received });
  }
  found.sort((a, b) => b.received.localeCompare(a.received));
  return { found, unreadable, truncated };
}

/**
 * One mail per space: the earliest, which names who first invited the
 * account and when. Mail the account sent itself is ignored — Google mails an
 * invitee "from" itself when it re-issues its own invitation.
 */
export function earliestPerSpace<
  T extends { spaceId: string; received: string; inviterEmail: string },
>(found: T[], account: string): T[] {
  const self = account.toLowerCase();
  const bySpace = new Map<string, T>();
  for (const item of found) {
    if (item.inviterEmail === self) continue;
    const seen = bySpace.get(item.spaceId);
    if (!seen || item.received < seen.received) bySpace.set(item.spaceId, item);
  }
  return [...bySpace.values()].sort((a, b) => b.received.localeCompare(a.received));
}

export type InviteState =
  | { kind: "joined" }
  | { kind: "withdrawn" }
  | { kind: "invited" }
  | { kind: "unconfirmed" }
  | { kind: "unknown"; code: string };

function statusOf(err: unknown): number | undefined {
  const shape = err as { code?: number; response?: { status?: number } };
  return shape.response?.status ?? (typeof shape.code === "number" ? shape.code : undefined);
}

/** The account's own membership in a space, as Chat reports it. */
export async function selfMembershipState(
  api: chat_v1.Chat,
  account: string,
  spaceId: string,
): Promise<InviteState> {
  try {
    const res = await retryingChat(() =>
      api.spaces.members.get({ name: `spaces/${spaceId}/members/${account}` }),
    );
    switch (res.data.state) {
      case "JOINED":
        return { kind: "joined" };
      case "INVITED":
        return { kind: "invited" };
      case "NOT_A_MEMBER":
        return { kind: "withdrawn" };
      default:
        return { kind: "unknown", code: res.data.state || "NO_STATE" };
    }
  } catch (err) {
    const translated = chatError(err, { account, operation: "chat.spaces.members.get" });
    // A grant or project problem is not a hidden space: fail the whole read.
    if (FATAL.has(translated.code)) throw translated;
    const status = statusOf(err);
    if (status === 403 || status === 404) return { kind: "unconfirmed" };
    return { kind: "unknown", code: translated.code };
  }
}

const FATAL = new Set(["SCOPE_MISSING", "API_NOT_ENABLED", "TOKEN_INVALID"]);

/** The link Google's invitation mail carries, without its tracking parameters. */
export function inviteLink(spaceId: string): string {
  return `https://chat.google.com/preview/room/${spaceId}`;
}

export function inviterLabel(mail: { inviterName: string; inviterEmail: string }): string {
  if (mail.inviterName && mail.inviterEmail) return `${mail.inviterName} <${mail.inviterEmail}>`;
  return mail.inviterName || mail.inviterEmail;
}

function stateLabel(state: InviteState): string {
  return state.kind === "unknown" ? `unknown (${state.code})` : state.kind;
}

export async function chatInvitesCommand(account: string, args: string[]): Promise<string> {
  const flags = parseInvitesFlags(args);
  const { found, unreadable, truncated } = await readInvitationMail(account, flags.since);
  const spaces = earliestPerSpace(found, account);

  const api = await chatClient(account);
  const checked = await inPool(spaces, async (mail) => {
    const state = await selfMembershipState(api, account, mail.spaceId);
    let name = mail.spaceName;
    if (state.kind === "invited" || state.kind === "joined") {
      try {
        const res = await api.spaces.get({ name: `spaces/${mail.spaceId}` });
        name = res.data.displayName?.trim() || name;
      } catch {
        // The mail's name stands.
      }
    }
    return { mail, state, name };
  });

  const joined = checked.filter((c) => c.state.kind === "joined").length;
  const withdrawn = checked.filter((c) => c.state.kind === "withdrawn").length;
  const pending = checked.filter((c) => c.state.kind !== "joined" && c.state.kind !== "withdrawn");
  const shown = pending.slice(0, flags.limit);

  const blocks: string[] = [
    renderObject({ account }),
    renderObject({
      window: `since ${toLocalOffsetISO(flags.since)} (invitation mail in Gmail)`,
    }),
  ];

  const tallies = {
    ...(joined > 0 ? { already_joined: joined } : {}),
    ...(withdrawn > 0 ? { withdrawn } : {}),
    ...(unreadable > 0 ? { unreadable } : {}),
  };
  const notes: string[] = [
    "Built from invitation mail, since Chat lists no invitations. An invitation whose mail was deleted, or sent with Chat email notifications off, is missing.",
  ];
  if (unreadable > 0) {
    notes.push(
      `${unreadable} invitation mail${unreadable === 1 ? "" : "s"} named no space gws-axi could read; open ${unreadable === 1 ? "it" : "them"} in Gmail for the Chat link.`,
    );
  }
  if (truncated) {
    notes.push(
      `Read the newest ${MAX_MAIL} invitation mails only; narrow --since to see older ones.`,
    );
  }

  if (shown.length === 0) {
    const empty =
      spaces.length === 0
        ? `no chat invitation mail since ${toLocalOffsetISO(flags.since)}`
        : `none pending (${[
            joined > 0 ? `${joined} already joined` : "",
            withdrawn > 0 ? `${withdrawn} withdrawn` : "",
          ]
            .filter(Boolean)
            .join(", ")})`;
    blocks.push(renderObject({ invites: empty }));
    if (Object.keys(tallies).length > 0) blocks.push(renderObject(tallies));
    blocks.push(renderObject({ note: notes.join(" ") }));
    const help: string[] = [];
    if (Date.now() - new Date(flags.since).getTime() < 360 * 86_400_000) {
      help.push(
        `Run \`gws-axi chat invites --since -365d --account ${account}\` to look further back`,
      );
    }
    blocks.push(
      renderHelp([
        ...help,
        "Google's Chat API cannot accept an invitation: open it in Google Chat signed in as the account",
      ]),
    );
    return joinBlocks(...blocks);
  }

  const hasUnconfirmed = shown.some((c) => c.state.kind === "unconfirmed");
  if (hasUnconfirmed) {
    notes.push(
      "unconfirmed = Chat will not show this account the space, which is how a pending invitation looks to its invitee (it may also have been withdrawn).",
    );
  }

  blocks.push(
    renderObject({
      count:
        pending.length > shown.length
          ? `${shown.length} of ${pending.length}`
          : `${shown.length} of ${shown.length}`,
    }),
  );
  blocks.push(
    renderList(
      "invites",
      shown.map((c) => ({
        space: c.mail.spaceId,
        name: c.name,
        invited_by: inviterLabel(c.mail),
        invited: c.mail.received ? toLocalOffsetISO(c.mail.received) : "",
        state: stateLabel(c.state),
        link: inviteLink(c.mail.spaceId),
      })),
      [
        field("space"),
        field("name"),
        field("invited_by"),
        field("invited"),
        field("state"),
        field("link"),
      ],
    ),
  );
  if (Object.keys(tallies).length > 0) blocks.push(renderObject(tallies));
  blocks.push(renderObject({ note: notes.join(" ") }));

  const help = [
    `Open a row's link signed in as ${account} and press Join to accept — Google's Chat API has no accept call; an agent with a signed-in browser session for ${account} can do it there`,
  ];
  if (pending.length > shown.length) {
    help.push(`Run \`gws-axi chat invites --limit ${MAX_LIMIT}\` to see more`);
  }
  blocks.push(renderHelp(help));
  return joinBlocks(...blocks);
}
