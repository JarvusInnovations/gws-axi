import { describe, expect, it } from "vitest";
import { AxiError } from "axi-sdk-js";
import {
  invitationQuery,
  inviterFromHeader,
  inviterLabel,
  earliestPerSpace,
  inviteLink,
  parseInvitationMail,
  parseInvitesFlags,
} from "./invites.js";

const LINK = `<a href="https://chat.google.com/preview/room/AAAAxyz?cls=12&amp;cet=1">Open in Chat</a>`;

describe("parseInvitationMail", () => {
  it("reads Google's current invitation mail", () => {
    const text =
      "Google Chat Chat\r\n\r\nAlex Doe (alex@example.com) invited you to join the following space on  \r\nGoogle Chat:\r\n\r\n\r\n\r\nP\r\n\r\n\r\nProject Team\r\n\r\n\r\n\r\nThis sender is outside your organization.\r\n\r\nOpen in Chat\r\n";
    expect(
      parseInvitationMail(text, LINK, '"Alex Doe (via Google Chat)" <chat-noreply@google.com>'),
    ).toEqual({
      spaceId: "AAAAxyz",
      spaceName: "Project Team",
      inviterName: "Alex Doe",
      inviterEmail: "alex@example.com",
    });
  });

  it("reads the older room form, with and without the inviter's address", () => {
    const withEmail =
      "Sam Roe <Sam@Example.com> has invited you to join the  \r\nfollowing Google Chat room:\r\n\r\n\r\nRelease Notes\r\n\r\n\r\nOpen in Google Chat\r\n";
    expect(parseInvitationMail(withEmail, LINK, "Sam Roe <chat-noreply@google.com>")).toMatchObject(
      {
        spaceName: "Release Notes",
        inviterEmail: "sam@example.com",
      },
    );
    const nameOnly =
      "Sam has invited you to join the following Google Chat room:\r\n\r\n\r\nRelease Notes\r\n";
    expect(parseInvitationMail(nameOnly, LINK, '"Sam (via Google Chat)" <x@y>')).toMatchObject({
      spaceId: "AAAAxyz",
      spaceName: "Release Notes",
      inviterName: "Sam",
      inviterEmail: "",
    });
  });

  it("keeps a one-letter space name when nothing follows it", () => {
    const text = "Sam has invited you to join the following Google Chat room:\n\nQ\n";
    expect(parseInvitationMail(text, LINK, "")?.spaceName).toBe("Q");
  });

  it("leaves the id empty when the mail links no space", () => {
    const text =
      "Alex Doe (alex@example.com) invited you to join the following space on Google Chat:\n\nP\n\nProject Team\n";
    expect(parseInvitationMail(text, "<html></html>", "")?.spaceId).toBe("");
  });

  it("is undefined for mail that is not an invitation", () => {
    expect(
      parseInvitationMail("Alex Doe (alex@example.com) sent you a message on Google Chat", "", ""),
    ).toBeUndefined();
  });
});

describe("helpers", () => {
  it("takes the inviter's name from the From header", () => {
    expect(inviterFromHeader('"Alex Doe (via Google Chat)" <chat-noreply@google.com>')).toBe(
      "Alex Doe",
    );
    expect(inviterFromHeader("<chat-noreply@google.com>")).toBe("");
  });

  it("labels an inviter by what the mail gives", () => {
    expect(inviterLabel({ inviterName: "Alex Doe", inviterEmail: "alex@example.com" })).toBe(
      "Alex Doe <alex@example.com>",
    );
    expect(inviterLabel({ inviterName: "Alex", inviterEmail: "" })).toBe("Alex");
    expect(inviterLabel({ inviterName: "", inviterEmail: "alex@example.com" })).toBe(
      "alex@example.com",
    );
  });

  it("keeps the earliest mail per space not sent by the account itself, newest first", () => {
    const rows = earliestPerSpace(
      [
        {
          spaceId: "A",
          received: "2026-12-01T00:00:00.000Z",
          inviterEmail: "alex@example.com",
          n: 1,
        },
        {
          spaceId: "B",
          received: "2026-12-03T00:00:00.000Z",
          inviterEmail: "sam@example.com",
          n: 2,
        },
        {
          spaceId: "A",
          received: "2026-12-05T00:00:00.000Z",
          inviterEmail: "sam@example.com",
          n: 3,
        },
        {
          spaceId: "A",
          received: "2026-11-30T00:00:00.000Z",
          inviterEmail: "bot@example.com",
          n: 4,
        },
        {
          spaceId: "C",
          received: "2026-12-06T00:00:00.000Z",
          inviterEmail: "bot@example.com",
          n: 5,
        },
      ],
      "Bot@Example.com",
    );
    expect(rows.map((r) => r.n)).toEqual([2, 1]);
  });

  it("links the space the way the invitation mail does", () => {
    expect(inviteLink("AAAAxyz")).toBe("https://chat.google.com/preview/room/AAAAxyz");
  });

  it("asks Gmail for invitation mail after the window start, in seconds", () => {
    expect(invitationQuery("2026-12-01T05:00:00.000Z")).toBe(
      'from:chat-noreply@google.com "invited you to join" after:1796101200',
    );
  });
});

describe("flags", () => {
  const NOW = new Date("2026-12-30T12:00:00-05:00");

  it("defaults to the last 30 days and 20 rows", () => {
    const flags = parseInvitesFlags([], NOW);
    expect(flags.limit).toBe(20);
    expect(new Date(flags.since) < NOW).toBe(true);
    expect((NOW.getTime() - new Date(flags.since).getTime()) / 86_400_000).toBeGreaterThan(29);
  });

  it("refuses a bad --since, --limit or an unknown flag", () => {
    for (const args of [["--since", "whenever"], ["--limit", "0"], ["--json"]]) {
      let code = "none";
      try {
        parseInvitesFlags(args, NOW);
      } catch (err) {
        code = (err as AxiError).code;
      }
      expect(code).toBe("VALIDATION_ERROR");
    }
  });
});
