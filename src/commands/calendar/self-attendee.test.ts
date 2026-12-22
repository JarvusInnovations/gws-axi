import { beforeEach, describe, expect, it, vi } from "vitest";
import type { calendar_v3 } from "googleapis";
import type * as GoogleClient from "../../google/client.js";
import { calendarCreateCommand, parseFlags } from "./create.js";
import { calendarUpdateCommand } from "./update.js";

const { insert, get, patch } = vi.hoisted(() => ({
  insert: vi.fn(),
  get: vi.fn(),
  patch: vi.fn(),
}));
vi.mock("../../google/client.js", async (importOriginal) => ({
  ...(await importOriginal<typeof GoogleClient>()),
  calendarClient: async () => ({ events: { insert, get, patch } }),
}));

const self = "organizer@example.com";
const timed = {
  start: { dateTime: "2026-04-22T14:00:00Z" },
  end: { dateTime: "2026-04-22T15:00:00Z" },
};
const base = ["--summary", "Sync", "--start", "2026-04-22T14:00:00Z"];

/** The attendee list sent to events.insert on the last call. */
function sentAttendees(): calendar_v3.Schema$EventAttendee[] | undefined {
  const [params] = insert.mock.calls.at(-1) as [{ requestBody: calendar_v3.Schema$Event }];
  return params.requestBody.attendees;
}

describe("calendar create: the organizer on the guest list", () => {
  beforeEach(() => {
    // Echo the request back, as Google does, with the organizer filled in.
    insert.mockReset().mockImplementation(async ({ requestBody }) => ({
      data: { id: "ev1", status: "confirmed", organizer: { email: self }, ...requestBody },
    }));
  });

  it("adds self as an accepted guest by default", async () => {
    const out = await calendarCreateCommand(self, [
      ...base,
      "--attendees",
      "alice@example.com,bob@example.com",
    ]);
    expect(sentAttendees()).toEqual([
      { email: "alice@example.com" },
      { email: "bob@example.com" },
      { email: self, responseStatus: "accepted" },
    ]);
    expect(out).toContain("attendee_count: 3");
    expect(out).toContain("self_attendee: added");
  });

  it("does not duplicate self when already listed in another case", async () => {
    const out = await calendarCreateCommand(self, [
      ...base,
      "--attendees",
      "alice@example.com,Organizer@Example.com",
    ]);
    expect(sentAttendees()).toEqual([
      { email: "alice@example.com" },
      { email: "Organizer@Example.com" },
    ]);
    expect(out).toContain("attendee_count: 2");
    expect(out).toContain("self_attendee: already listed");
  });

  it("leaves self off with --no-self", async () => {
    const out = await calendarCreateCommand(self, [
      ...base,
      "--attendees",
      "alice@example.com",
      "--no-self",
    ]);
    expect(sentAttendees()).toEqual([{ email: "alice@example.com" }]);
    expect(out).toContain("attendee_count: 1");
    expect(out).toContain("self_attendee: omitted (--no-self)");
  });

  it("sends no attendee list without --attendees", async () => {
    const out = await calendarCreateCommand(self, base);
    expect(sentAttendees()).toBeUndefined();
    expect(insert.mock.calls[0][0].requestBody).not.toHaveProperty("attendees");
    expect(out).toContain("attendee_count: 0");
    expect(out).toContain("self_attendee: n/a (no guests)");
  });

  it("uses the account, not a secondary calendar's id, as self", async () => {
    await calendarCreateCommand(self, [
      ...base,
      "--attendees",
      "alice@example.com",
      "--calendar",
      "team@group.calendar.example.com",
    ]);
    expect(insert.mock.calls[0][0].calendarId).toBe("team@group.calendar.example.com");
    expect(sentAttendees()).toContainEqual({ email: self, responseStatus: "accepted" });
  });

  it("parses --no-self as a boolean flag", () => {
    expect(parseFlags([...base, "--no-self"]).noSelf).toBe(true);
    expect(parseFlags(base).noSelf).toBe(false);
  });
});

describe("calendar update: warning when the organizer is dropped", () => {
  function existing(attendees: string[], organizer = self): calendar_v3.Schema$Event {
    return {
      id: "ev1",
      status: "confirmed",
      ...timed,
      organizer: { email: organizer },
      attendees: attendees.map((email) => ({ email })),
    };
  }

  function given(event: calendar_v3.Schema$Event) {
    get.mockReset().mockResolvedValue({ data: event });
    patch.mockReset().mockImplementation(async ({ requestBody }) => ({
      data: { ...event, ...requestBody },
    }));
  }

  const putBack = `gws-axi calendar update ev1 --add-attendees ${self} --account ${self}`;

  it("fires when --remove-attendees drops the organizer", async () => {
    given(existing(["alice@example.com", self]));
    const out = await calendarUpdateCommand(self, ["ev1", "--remove-attendees", self]);
    expect(patch).toHaveBeenCalledTimes(1);
    expect(out).toContain("warning:");
    expect(out).toContain(putBack);
  });

  it("fires when --replace-attendees leaves the organizer out", async () => {
    given(existing(["alice@example.com", self]));
    const out = await calendarUpdateCommand(self, [
      "ev1",
      "--replace-attendees",
      "bob@example.com",
    ]);
    expect(out).toContain(putBack);
  });

  it("names a non-primary calendar in the command", async () => {
    given(existing(["alice@example.com", self]));
    const out = await calendarUpdateCommand(self, [
      "ev1",
      "--remove-attendees",
      self.toUpperCase(),
      "--calendar",
      "team@group.calendar.example.com",
    ]);
    expect(out).toContain(
      `gws-axi calendar update ev1 --add-attendees ${self} --calendar team@group.calendar.example.com --account ${self}`,
    );
  });

  it("does not fire when the organizer stays on the list", async () => {
    given(existing(["alice@example.com", "bob@example.com", self]));
    const out = await calendarUpdateCommand(self, ["ev1", "--remove-attendees", "bob@example.com"]);
    expect(out).not.toContain("warning");
  });

  it("does not fire when no guests are left", async () => {
    given(existing([self]));
    const out = await calendarUpdateCommand(self, ["ev1", "--remove-attendees", self]);
    expect(out).not.toContain("warning");
  });

  it("does not fire when someone else organizes the event", async () => {
    given(existing(["alice@example.com", self], "alice@example.com"));
    const out = await calendarUpdateCommand(self, ["ev1", "--remove-attendees", self]);
    expect(out).not.toContain("warning");
  });

  it("does not fire on a remove when the organizer was never listed", async () => {
    given(existing(["alice@example.com", "bob@example.com"]));
    const out = await calendarUpdateCommand(self, ["ev1", "--remove-attendees", "bob@example.com"]);
    expect(out).not.toContain("warning");
  });

  it("does not fire for --add-attendees or non-attendee changes", async () => {
    given(existing(["alice@example.com"]));
    expect(
      await calendarUpdateCommand(self, ["ev1", "--add-attendees", "bob@example.com"]),
    ).not.toContain("warning");
    expect(await calendarUpdateCommand(self, ["ev1", "--summary", "Renamed"])).not.toContain(
      "warning",
    );
  });
});
