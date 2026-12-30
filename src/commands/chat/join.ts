import { AxiError } from "axi-sdk-js";
import type { chat_v1 } from "googleapis";
import { chatClient } from "../../google/client.js";
import { readTokens } from "../../google/tokens.js";
import { joinBlocks, renderHelp, renderObject } from "../../output/index.js";
import { parseSpaceId, spaceResourceName } from "./address.js";
import { parseArgs } from "../../util/flags.js";
import { chatError, kindOf, retryingChat, selfUserRef } from "./shared.js";

/**
 * Join a Chat space, which accepts the account's pending invitation to it.
 * Google documents no "accept" call; the request is a membership the account
 * creates for itself, and the state read back afterwards is what is reported.
 *
 * See specs/commands/chat-invites.md § chat join.
 */

export const JOIN_HELP = `usage: gws-axi chat join <space> [flags]
args[1]:
  <space>              A space id (AAAA… or spaces/AAAA…) or a Chat URL, such as
                       the invitation mail's chat.google.com/preview/room/… link
flags[1]:
  --account <email>    REQUIRED when 2+ accounts are authenticated
                       (or set GWS_AXI_ACCOUNT)
examples:
  gws-axi chat join AAAAxyz --account bot@example.com
  gws-axi chat join https://chat.google.com/preview/room/AAAAxyz --account bot@example.com
output:
  \`action\` (joined | already_joined), the space, the membership read back
  afterwards, and \`was\` — the state before.
notes:
  Accepts a pending invitation, or joins a space open to the account. The
  space's members see the account arrive. Joining twice is a no-op.
  Needs the chat.memberships scope: accounts signed in before it must run
  \`gws-axi auth login --account <email>\` once.
  There is no decline or leave command; do either in Chat.
`;

const COMMAND = "chat join";
const USAGE = "Usage: gws-axi chat join <space> --account <email>";
export const MEMBERSHIPS_SCOPE = "https://www.googleapis.com/auth/chat.memberships";
const NOTHING_CHANGED = "Nothing was changed";

export function parseJoinFlags(args: string[]): { spaceId: string } {
  const parsed = parseArgs(args, {}, COMMAND);
  if (parsed.positionals.length !== 1) {
    throw new AxiError(
      parsed.positionals.length === 0
        ? "Missing space: pass the id of the space to join"
        : `\`${COMMAND}\` joins one space, got ${parsed.positionals.length}`,
      "VALIDATION_ERROR",
      [USAGE, "Run `gws-axi chat invites` to list the spaces this account is invited to"],
    );
  }
  return { spaceId: parseSpaceId(parsed.positionals[0]) };
}

/** Refuse before any call when the stored grant can't create a membership. */
export function checkJoinScope(
  account: string,
  read: (email: string) => { scope?: string } | null = readTokens,
): void {
  const granted = (read(account)?.scope ?? "").split(" ").filter(Boolean);
  if (granted.includes(MEMBERSHIPS_SCOPE)) return;
  throw new AxiError(
    `${account} has not granted the chat.memberships scope that joining a space needs`,
    "SCOPE_MISSING",
    [
      `Run \`gws-axi auth login --account ${account} --no-wait\` to re-consent, then \`gws-axi auth login --account ${account} --wait\` in a separate turn`,
      NOTHING_CHANGED,
    ],
  );
}

type Before = "joined" | "invited" | "not_a_member" | "not visible";

function statusOf(err: unknown): number | undefined {
  const shape = err as { code?: number; response?: { status?: number } };
  return shape.response?.status ?? (typeof shape.code === "number" ? shape.code : undefined);
}

const STATE: Record<string, Before> = {
  JOINED: "joined",
  INVITED: "invited",
  NOT_A_MEMBER: "not_a_member",
};

const ROLE: Record<string, string> = {
  ROLE_MEMBER: "member",
  ROLE_MANAGER: "manager",
  ROLE_ASSISTANT_MANAGER: "assistant_manager",
};

async function ownMembership(
  api: chat_v1.Chat,
  account: string,
  spaceName: string,
): Promise<chat_v1.Schema$Membership | undefined> {
  try {
    const res = await retryingChat(() =>
      api.spaces.members.get({ name: `${spaceName}/members/${account}` }),
    );
    return res.data;
  } catch (err) {
    const status = statusOf(err);
    if (status === 403 || status === 404) {
      const translated = chatError(err, { account, operation: "chat.spaces.members.get" });
      if (translated.code === "SCOPE_MISSING" || translated.code === "API_NOT_ENABLED") {
        throw translated;
      }
      return undefined;
    }
    throw err;
  }
}

function unconfirmed(account: string, spaceId: string, why: string): AxiError {
  return new AxiError(
    `Can't tell whether ${account} joined ${spaceId}: ${why}`,
    "JOIN_UNCONFIRMED",
    [
      `Run \`gws-axi chat members ${spaceId} --account ${account}\` to see whether ${account} is in it`,
      `Run \`gws-axi chat join ${spaceId} --account ${account}\` again — joining is idempotent, so a retry is safe`,
    ],
  );
}

export async function chatJoinCommand(account: string, args: string[]): Promise<string> {
  const { spaceId } = parseJoinFlags(args);
  checkJoinScope(account);
  const api = await chatClient(account);
  const spaceName = spaceResourceName(spaceId);
  const operation = "chat.spaces.members.create";

  let before: chat_v1.Schema$Membership | undefined;
  try {
    before = await ownMembership(api, account, spaceName);
  } catch (err) {
    throw chatError(err, { account, operation: "chat.spaces.members.get" });
  }
  const was: Before = before ? (STATE[before.state ?? ""] ?? "not visible") : "not visible";

  let action: "joined" | "already_joined";
  if (was === "joined") {
    action = "already_joined";
  } else {
    const self = selfUserRef(account) ?? `users/${account}`;
    try {
      await api.spaces.members.create({
        parent: spaceName,
        requestBody: { member: { name: self, type: "HUMAN" } },
      });
      action = "joined";
    } catch (err) {
      const status = statusOf(err);
      if (status === 409) {
        action = "already_joined";
      } else if (status === 403 || status === 404) {
        const translated = chatError(err, { account, operation });
        if (translated.code === "SCOPE_MISSING" || translated.code === "API_NOT_ENABLED") {
          throw translated;
        }
        throw new AxiError(
          `Chat refused to add ${account} to ${spaceId}: it has no invitation it can accept there and the space is not open to it, or the space doesn't exist`,
          "NOT_INVITED",
          [
            `Run \`gws-axi chat invites --account ${account}\` to list the invitations this account has been sent`,
            "Ask a manager of the space to invite the account again",
            NOTHING_CHANGED,
          ],
        );
      } else if (status === undefined || status >= 500) {
        throw unconfirmed(account, spaceId, "Chat gave no answer to the request");
      } else {
        throw chatError(err, { account, operation, space: spaceId });
      }
    }
  }

  let after: chat_v1.Schema$Membership | undefined;
  if (action === "already_joined" && before?.state === "JOINED") {
    after = before;
  } else {
    try {
      after = await ownMembership(api, account, spaceName);
    } catch {
      after = undefined;
    }
    if (!after) {
      return Promise.reject(
        unconfirmed(account, spaceId, "the membership could not be read back after the request"),
      );
    }
  }

  if (after.state === "INVITED") {
    throw new AxiError(
      `Chat took the request, but ${account}'s membership in ${spaceId} is still an invitation`,
      "JOIN_INCOMPLETE",
      [
        "Accept the invitation in Chat (chat.google.com) instead",
        "This means Chat does not treat a self-membership as accepting; please report it to gws-axi",
      ],
    );
  }
  if (after.state !== "JOINED") {
    throw unconfirmed(
      account,
      spaceId,
      `the membership read back as ${after.state ?? "no state"}, not joined`,
    );
  }

  let space: chat_v1.Schema$Space = { name: spaceName };
  try {
    space = (await api.spaces.get({ name: spaceName })).data;
  } catch {
    // Decoration only: the membership is what was confirmed.
  }
  const type = kindOf(space);

  return joinBlocks(
    renderObject({ account }),
    renderObject({ action }),
    renderObject({
      space: { id: spaceId, type, name: space.displayName?.trim() ?? "" },
    }),
    renderObject({
      membership: {
        state: "joined",
        role: ROLE[after.role ?? ""] ?? (after.role ?? "").toLowerCase(),
      },
    }),
    renderObject({ was }),
    renderHelp([
      `Run \`gws-axi chat messages ${spaceId}\` to read it`,
      "gws-axi has no leave command: leave the space in Chat to undo this",
    ]),
  );
}
