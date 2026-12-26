import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { calendar_v3 } from "googleapis";
import type * as GoogleClient from "../../google/client.js";
import { MEET_POLL, setMeetFlag } from "./conference.js";
import { calendarCreateCommand } from "./create.js";
import { calendarUpdateCommand } from "./update.js";

const { insert, get, patch, settingsGet, calendarsGet } = vi.hoisted(() => ({
  insert: vi.fn(),
  get: vi.fn(),
  patch: vi.fn(),
  settingsGet: vi.fn(),
  calendarsGet: vi.fn(),
}));
vi.mock("../../google/client.js", async (importOriginal) => ({
  ...(await importOriginal<typeof GoogleClient>()),
  calendarClient: async () => ({
    events: { insert, get, patch },
    settings: { get: settingsGet },
    calendars: { get: calendarsGet },
  }),
}));

const self = "organizer@example.com";
const base = ["--summary", "Core team", "--start", "2026-04-22T14:00:00Z"];
const timed = {
  start: { dateTime: "2026-04-22T14:00:00Z" },
  end: { dateTime: "2026-04-22T15:00:00Z" },
};
const MEET_URL = "https://meet.google.com/abc-defg-hij";

/** conferenceData as Google returns it once a Meet create request succeeded. */
function meetData(status = "success"): calendar_v3.Schema$ConferenceData {
  if (status === "pending") {
    return {
      createRequest: {
        requestId: "r1",
        conferenceSolutionKey: { type: "hangoutsMeet" },
        status: { statusCode: "pending" },
      },
    };
  }
  if (status === "failure") {
    return {
      createRequest: {
        requestId: "r1",
        conferenceSolutionKey: { type: "hangoutsMeet" },
        status: { statusCode: "failure" },
      },
    };
  }
  return {
    createRequest: {
      requestId: "r1",
      conferenceSolutionKey: { type: "hangoutsMeet" },
      status: { statusCode: "success" },
    },
    entryPoints: [
      { entryPointType: "video", uri: MEET_URL, label: "meet.google.com/abc-defg-hij" },
    ],
    conferenceSolution: { key: { type: "hangoutsMeet" }, name: "Google Meet" },
    conferenceId: "abc-defg-hij",
  };
}

const zoomData: calendar_v3.Schema$ConferenceData = {
  entryPoints: [{ entryPointType: "video", uri: "https://example.zoom.us/j/123456789" }],
  conferenceSolution: { key: { type: "addOn" }, name: "Zoom Meeting" },
};

function setting(value: string) {
  settingsGet.mockResolvedValue({ data: { id: "autoAddHangouts", value } });
}
function allowed(types: string[]) {
  calendarsGet.mockResolvedValue({
    data: { id: "primary", conferenceProperties: { allowedConferenceSolutionTypes: types } },
  });
}

/** Insert echoes the request; a create request comes back as `status`. */
function insertReturns(status: string | null = "success") {
  insert.mockImplementation(async ({ requestBody }) => {
    const data: calendar_v3.Schema$Event = {
      id: "ev1",
      status: "confirmed",
      organizer: { email: self },
      ...requestBody,
    };
    if (requestBody.conferenceData?.createRequest && status) {
      data.conferenceData = meetData(status);
      if (status === "success") data.hangoutLink = MEET_URL;
    }
    return { data };
  });
}

function lastInsert(): { requestBody: calendar_v3.Schema$Event; conferenceDataVersion?: number } {
  return insert.mock.calls.at(-1)?.[0];
}
function lastPatch(): { requestBody: calendar_v3.Schema$Event; conferenceDataVersion?: number } {
  return patch.mock.calls.at(-1)?.[0];
}

async function errorOf(fn: () => Promise<unknown>): Promise<{ code: string; message: string }> {
  try {
    await fn();
  } catch (err) {
    return err as { code: string; message: string };
  }
  return { code: "none", message: "" };
}

beforeEach(() => {
  insert.mockReset();
  get.mockReset();
  patch.mockReset();
  settingsGet.mockReset();
  calendarsGet.mockReset();
  MEET_POLL.delayMs = 0;
  process.exitCode = undefined;
});
afterEach(() => {
  MEET_POLL.delayMs = 1000;
  process.exitCode = undefined;
});

describe("--meet / --no-meet parsing", () => {
  it("refuses both flags", async () => {
    expect(() => setMeetFlag(setMeetFlag(undefined, "--meet"), "--no-meet")).toThrow(
      /mutually exclusive/,
    );
    const err = await errorOf(() => calendarCreateCommand(self, [...base, "--meet", "--no-meet"]));
    expect(err.code).toBe("VALIDATION_ERROR");
    const upd = await errorOf(() => calendarUpdateCommand(self, ["ev1", "--no-meet", "--meet"]));
    expect(upd.code).toBe("VALIDATION_ERROR");
    expect(insert).not.toHaveBeenCalled();
    expect(get).not.toHaveBeenCalled();
  });

  it("accepts the same flag twice", () => {
    expect(setMeetFlag(setMeetFlag(undefined, "--meet"), "--meet")).toBe("meet");
  });
});

describe("calendar create: default follows the auto-add setting", () => {
  beforeEach(() => insertReturns());

  it("attaches a Meet when the setting is on and there is a guest", async () => {
    setting("true");
    allowed(["hangoutsMeet"]);
    const out = await calendarCreateCommand(self, [...base, "--attendees", "alice@example.com"]);
    const sent = lastInsert();
    expect(sent.conferenceDataVersion).toBe(1);
    expect(sent.requestBody.conferenceData?.createRequest?.conferenceSolutionKey).toEqual({
      type: "hangoutsMeet",
    });
    expect(sent.requestBody.conferenceData?.createRequest?.requestId).toMatch(/^[0-9a-f-]{36}$/);
    expect(calendarsGet).toHaveBeenCalledWith({ calendarId: "primary" });
    expect(out).toContain("meet: added (calendar auto-add setting)");
    expect(out).toContain("conference:");
    expect(out).toContain("provider: Google Meet");
    expect(out).toContain(`join_url: "${MEET_URL}"`);
    expect(out).toContain("source: conferenceData");
    expect(out).toContain(`Join Google Meet: ${MEET_URL}`);
  });

  it("sends a fresh requestId each time", async () => {
    setting("true");
    allowed(["hangoutsMeet"]);
    await calendarCreateCommand(self, [...base, "--attendees", "alice@example.com"]);
    const first = lastInsert().requestBody.conferenceData?.createRequest?.requestId;
    await calendarCreateCommand(self, [...base, "--attendees", "alice@example.com"]);
    const second = lastInsert().requestBody.conferenceData?.createRequest?.requestId;
    expect(first).not.toBe(second);
  });

  it("attaches nothing when the setting is off", async () => {
    setting("false");
    const out = await calendarCreateCommand(self, [...base, "--attendees", "alice@example.com"]);
    expect(lastInsert().requestBody).not.toHaveProperty("conferenceData");
    expect(lastInsert()).not.toHaveProperty("conferenceDataVersion");
    expect(calendarsGet).not.toHaveBeenCalled();
    expect(out).toContain("meet: none (auto-add off)");
    expect(out).not.toContain("conference:");
    expect(out).toContain("calendar update ev1 --meet --calendar primary");
  });

  it("attaches nothing and says so when the setting can't be read", async () => {
    settingsGet.mockRejectedValue(Object.assign(new Error("forbidden"), { code: 403 }));
    const out = await calendarCreateCommand(self, [...base, "--attendees", "alice@example.com"]);
    expect(insert).toHaveBeenCalledTimes(1);
    expect(lastInsert().requestBody).not.toHaveProperty("conferenceData");
    expect(out).toContain("action: created");
    expect(out).toContain("meet: none (setting unreadable)");
    expect(out).toContain("Could not read your Calendar auto-add setting");
  });

  it("treats an unexpected setting value as unreadable", async () => {
    setting("");
    const out = await calendarCreateCommand(self, [...base, "--attendees", "alice@example.com"]);
    expect(out).toContain("meet: none (setting unreadable)");
  });

  it("reads nothing and attaches nothing without guests", async () => {
    const out = await calendarCreateCommand(self, base);
    expect(settingsGet).not.toHaveBeenCalled();
    expect(calendarsGet).not.toHaveBeenCalled();
    expect(out).toContain("meet: none (no guests)");
  });

  it("does not count self as a guest", async () => {
    setting("true");
    const out = await calendarCreateCommand(self, [...base, "--attendees", self]);
    expect(settingsGet).not.toHaveBeenCalled();
    expect(out).toContain("meet: none (no guests)");
  });

  it("counts an optional guest", async () => {
    setting("true");
    allowed(["hangoutsMeet"]);
    const out = await calendarCreateCommand(self, [
      ...base,
      "--optional-attendees",
      "bob@example.com",
    ]);
    expect(out).toContain("meet: added (calendar auto-add setting)");
  });

  it("discloses a calendar that does not allow Meet and still creates the event", async () => {
    setting("true");
    allowed(["eventHangout"]);
    const out = await calendarCreateCommand(self, [...base, "--attendees", "alice@example.com"]);
    expect(lastInsert().requestBody).not.toHaveProperty("conferenceData");
    expect(out).toContain("meet: none (Meet not allowed on this calendar)");
    expect(out).toContain("allowed conference types: eventHangout");
  });

  it("discloses an unreadable calendar and still creates the event", async () => {
    setting("true");
    calendarsGet.mockRejectedValue(Object.assign(new Error("boom"), { code: 500 }));
    const out = await calendarCreateCommand(self, [...base, "--attendees", "alice@example.com"]);
    expect(insert).toHaveBeenCalledTimes(1);
    expect(out).toContain("meet: none (calendar unreadable)");
  });

  it("reads the --calendar calendar's properties", async () => {
    setting("true");
    allowed(["hangoutsMeet"]);
    const out = await calendarCreateCommand(self, [
      ...base,
      "--attendees",
      "alice@example.com",
      "--calendar",
      "team@example.com",
    ]);
    expect(calendarsGet).toHaveBeenCalledWith({ calendarId: "team@example.com" });
    expect(lastInsert()).toMatchObject({ calendarId: "team@example.com" });
    expect(out).toContain("meet: added (calendar auto-add setting)");
  });
});

describe("calendar create --meet / --no-meet", () => {
  beforeEach(() => insertReturns());

  it("--meet attaches without guests and without reading the setting", async () => {
    allowed(["hangoutsMeet"]);
    const out = await calendarCreateCommand(self, [...base, "--meet"]);
    expect(settingsGet).not.toHaveBeenCalled();
    expect(lastInsert().conferenceDataVersion).toBe(1);
    expect(out).toContain("meet: added (--meet)");
    expect(out).toContain(`Join Google Meet: ${MEET_URL}`);
  });

  it("--meet attaches even when the setting would be off", async () => {
    setting("false");
    allowed(["hangoutsMeet"]);
    const out = await calendarCreateCommand(self, [
      ...base,
      "--attendees",
      "alice@example.com",
      "--meet",
    ]);
    expect(settingsGet).not.toHaveBeenCalled();
    expect(out).toContain("meet: added (--meet)");
  });

  it("--meet on a calendar without Meet fails before any write", async () => {
    allowed(["eventHangout", "eventNamedHangout"]);
    const err = await errorOf(() => calendarCreateCommand(self, [...base, "--meet"]));
    expect(err.code).toBe("MEET_NOT_ALLOWED");
    expect(err.message).toContain("eventHangout, eventNamedHangout");
    expect(insert).not.toHaveBeenCalled();
  });

  it("--meet with no allowed types names none", async () => {
    calendarsGet.mockResolvedValue({ data: { id: "primary" } });
    const err = await errorOf(() => calendarCreateCommand(self, [...base, "--meet"]));
    expect(err.code).toBe("MEET_NOT_ALLOWED");
    expect(err.message).toContain("allowed conference types: none");
  });

  it("--meet fails closed when the calendar can't be read", async () => {
    calendarsGet.mockRejectedValue(Object.assign(new Error("not found"), { code: 404 }));
    const err = await errorOf(() => calendarCreateCommand(self, [...base, "--meet"]));
    expect(err.code).not.toBe("none");
    expect(insert).not.toHaveBeenCalled();
  });

  it("--no-meet attaches nothing and reads nothing", async () => {
    setting("true");
    const out = await calendarCreateCommand(self, [
      ...base,
      "--attendees",
      "alice@example.com",
      "--no-meet",
    ]);
    expect(settingsGet).not.toHaveBeenCalled();
    expect(calendarsGet).not.toHaveBeenCalled();
    expect(lastInsert().requestBody).not.toHaveProperty("conferenceData");
    expect(out).toContain("meet: none (--no-meet)");
  });
});

describe("calendar create: asynchronous Meet creation", () => {
  beforeEach(() => allowed(["hangoutsMeet"]));

  it("re-reads a pending Meet until it resolves", async () => {
    insertReturns("pending");
    get
      .mockResolvedValueOnce({ data: { id: "ev1", ...timed, conferenceData: meetData("pending") } })
      .mockResolvedValueOnce({
        data: { id: "ev1", ...timed, conferenceData: meetData(), hangoutLink: MEET_URL },
      });
    const out = await calendarCreateCommand(self, [...base, "--meet"]);
    expect(get).toHaveBeenCalledTimes(2);
    expect(out).toContain("meet: added (--meet)");
    expect(out).toContain(`join_url: "${MEET_URL}"`);
    expect(out).not.toContain("status: pending");
  });

  it("reports pending after the bounded re-reads, with the get command", async () => {
    insertReturns("pending");
    get.mockResolvedValue({ data: { id: "ev1", ...timed, conferenceData: meetData("pending") } });
    const out = await calendarCreateCommand(self, [...base, "--meet"]);
    expect(get).toHaveBeenCalledTimes(MEET_POLL.attempts);
    expect(out).toContain("meet: added (--meet)");
    expect(out).toContain("status: pending");
    expect(out).toContain("provider: Google Meet");
    expect(out).toContain(
      "Run `gws-axi calendar get ev1 --calendar primary` to read the join link",
    );
    expect(process.exitCode).toBeUndefined();
  });

  it("does not re-read when the Meet came back at once", async () => {
    insertReturns("success");
    await calendarCreateCommand(self, [...base, "--meet"]);
    expect(get).not.toHaveBeenCalled();
  });

  it("reports a failed --meet create request and exits 1", async () => {
    insertReturns("failure");
    const out = await calendarCreateCommand(self, [...base, "--meet"]);
    expect(out).toContain("action: created");
    expect(out).toContain("meet: failed (--meet)");
    expect(out).toContain("warning:");
    expect(process.exitCode).toBe(1);
  });

  it("a failed default attach warns but exits 0", async () => {
    setting("true");
    insertReturns("failure");
    const out = await calendarCreateCommand(self, [...base, "--attendees", "alice@example.com"]);
    expect(out).toContain("meet: failed (calendar auto-add setting)");
    expect(process.exitCode).toBeUndefined();
  });
});

describe("calendar update: default follows the setting on the first guest", () => {
  beforeEach(() => {
    patch.mockImplementation(async ({ requestBody }) => {
      const data: calendar_v3.Schema$Event = { id: "ev1", ...timed, ...requestBody };
      if (requestBody.conferenceData?.createRequest) {
        data.conferenceData = meetData();
        data.hangoutLink = MEET_URL;
      }
      return { data };
    });
  });

  it("attaches a Meet when the update adds the first guest and the setting is on", async () => {
    get.mockResolvedValue({ data: { id: "ev1", ...timed } });
    setting("true");
    allowed(["hangoutsMeet"]);
    const out = await calendarUpdateCommand(self, ["ev1", "--add-attendees", "alice@example.com"]);
    expect(lastPatch().conferenceDataVersion).toBe(1);
    expect(lastPatch().requestBody.conferenceData?.createRequest?.conferenceSolutionKey?.type).toBe(
      "hangoutsMeet",
    );
    expect(out).toContain("meet: added (calendar auto-add setting)");
    expect(out).toContain(`join_url: "${MEET_URL}"`);
  });

  it("counts the event as guest-less when only self was listed", async () => {
    get.mockResolvedValue({
      data: { id: "ev1", ...timed, attendees: [{ email: self, responseStatus: "accepted" }] },
    });
    setting("true");
    allowed(["hangoutsMeet"]);
    const out = await calendarUpdateCommand(self, ["ev1", "--add-attendees", "alice@example.com"]);
    expect(out).toContain("meet: added (calendar auto-add setting)");
  });

  it("leaves conferencing alone when the event already had guests", async () => {
    get.mockResolvedValue({
      data: { id: "ev1", ...timed, attendees: [{ email: "a@example.com" }] },
    });
    const out = await calendarUpdateCommand(self, ["ev1", "--add-attendees", "bob@example.com"]);
    expect(settingsGet).not.toHaveBeenCalled();
    expect(lastPatch()).not.toHaveProperty("conferenceDataVersion");
    expect(lastPatch().requestBody).not.toHaveProperty("conferenceData");
    expect(out).not.toContain("meet:");
  });

  it("leaves conferencing alone on a non-attendee update", async () => {
    get.mockResolvedValue({ data: { id: "ev1", ...timed } });
    const out = await calendarUpdateCommand(self, ["ev1", "--summary", "Renamed"]);
    expect(settingsGet).not.toHaveBeenCalled();
    expect(calendarsGet).not.toHaveBeenCalled();
    expect(out).not.toContain("meet:");
  });

  it("keeps an existing conference on the first guest", async () => {
    get.mockResolvedValue({ data: { id: "ev1", ...timed, conferenceData: zoomData } });
    const out = await calendarUpdateCommand(self, ["ev1", "--add-attendees", "alice@example.com"]);
    expect(settingsGet).not.toHaveBeenCalled();
    expect(lastPatch().requestBody).not.toHaveProperty("conferenceData");
    expect(out).toContain("meet: kept (already had Zoom Meeting)");
  });

  it("attaches nothing when the setting is off", async () => {
    get.mockResolvedValue({ data: { id: "ev1", ...timed } });
    setting("false");
    const out = await calendarUpdateCommand(self, ["ev1", "--add-attendees", "alice@example.com"]);
    expect(lastPatch().requestBody).not.toHaveProperty("conferenceData");
    expect(out).toContain("meet: none (auto-add off)");
  });

  it("attaches nothing when the setting can't be read, and still updates", async () => {
    get.mockResolvedValue({ data: { id: "ev1", ...timed } });
    settingsGet.mockRejectedValue(new Error("network"));
    const out = await calendarUpdateCommand(self, ["ev1", "--add-attendees", "alice@example.com"]);
    expect(patch).toHaveBeenCalledTimes(1);
    expect(out).toContain("action: updated");
    expect(out).toContain("meet: none (setting unreadable)");
  });
});

describe("calendar update --meet", () => {
  beforeEach(() => {
    patch.mockImplementation(async ({ requestBody }) => {
      const data: calendar_v3.Schema$Event = { id: "ev1", ...timed, ...requestBody };
      if (requestBody.conferenceData?.createRequest) {
        data.conferenceData = meetData();
        data.hangoutLink = MEET_URL;
      }
      return { data };
    });
  });

  it("attaches a Meet to an event without one, without reading the setting", async () => {
    get.mockResolvedValue({ data: { id: "ev1", ...timed } });
    allowed(["hangoutsMeet"]);
    const out = await calendarUpdateCommand(self, ["ev1", "--meet"]);
    expect(settingsGet).not.toHaveBeenCalled();
    expect(lastPatch().conferenceDataVersion).toBe(1);
    expect(out).toContain("action: updated");
    expect(out).toContain("meet: added (--meet)");
    expect(out).toContain("conferenceData");
  });

  it("is a no-op on an event that already has a Meet: no patch, no second conference", async () => {
    get.mockResolvedValue({
      data: { id: "ev1", ...timed, conferenceData: meetData(), hangoutLink: MEET_URL },
    });
    const out = await calendarUpdateCommand(self, ["ev1", "--meet"]);
    expect(patch).not.toHaveBeenCalled();
    expect(calendarsGet).not.toHaveBeenCalled();
    expect(out).toContain("action: unchanged");
    expect(out).toContain("meet: kept (already had Google Meet)");
    expect(out).toContain(`Join Google Meet: ${MEET_URL}`);
  });

  it("keeps a third-party conference and applies the other changes without touching it", async () => {
    get.mockResolvedValue({ data: { id: "ev1", ...timed, conferenceData: zoomData } });
    const out = await calendarUpdateCommand(self, ["ev1", "--meet", "--summary", "New"]);
    expect(lastPatch()).not.toHaveProperty("conferenceDataVersion");
    expect(lastPatch().requestBody).toEqual({ summary: "New" });
    expect(out).toContain("meet: kept (already had Zoom Meeting)");
  });

  it("a scraped join link is not a conference: --meet attaches", async () => {
    get.mockResolvedValue({
      data: { id: "ev1", ...timed, description: "Join: https://example.zoom.us/j/987654321" },
    });
    allowed(["hangoutsMeet"]);
    const out = await calendarUpdateCommand(self, ["ev1", "--meet"]);
    expect(lastPatch().requestBody.conferenceData?.createRequest).toBeDefined();
    expect(out).toContain("meet: added (--meet)");
  });

  it("refuses before patching when the calendar does not allow Meet", async () => {
    get.mockResolvedValue({ data: { id: "ev1", ...timed } });
    allowed([]);
    const err = await errorOf(() => calendarUpdateCommand(self, ["ev1", "--meet"]));
    expect(err.code).toBe("MEET_NOT_ALLOWED");
    expect(patch).not.toHaveBeenCalled();
  });

  it("re-reads a pending Meet after the patch", async () => {
    get.mockResolvedValueOnce({ data: { id: "ev1", ...timed } }).mockResolvedValueOnce({
      data: { id: "ev1", ...timed, conferenceData: meetData(), hangoutLink: MEET_URL },
    });
    patch.mockResolvedValue({
      data: { id: "ev1", ...timed, conferenceData: meetData("pending") },
    });
    allowed(["hangoutsMeet"]);
    const out = await calendarUpdateCommand(self, ["ev1", "--meet"]);
    expect(get).toHaveBeenCalledTimes(2);
    expect(out).toContain(`join_url: "${MEET_URL}"`);
  });
});

describe("calendar update --no-meet", () => {
  beforeEach(() => {
    patch.mockImplementation(async ({ requestBody }) => ({
      data: {
        id: "ev1",
        ...timed,
        ...requestBody,
        conferenceData: requestBody.conferenceData ?? undefined,
      },
    }));
  });

  it("removes a Google Meet with conferenceData null and version 1", async () => {
    get.mockResolvedValue({
      data: { id: "ev1", ...timed, conferenceData: meetData(), hangoutLink: MEET_URL },
    });
    const out = await calendarUpdateCommand(self, ["ev1", "--no-meet"]);
    expect(lastPatch().conferenceDataVersion).toBe(1);
    expect(lastPatch().requestBody.conferenceData).toBeNull();
    expect(settingsGet).not.toHaveBeenCalled();
    expect(calendarsGet).not.toHaveBeenCalled();
    expect(out).toContain("action: updated");
    expect(out).toContain("meet: removed (--no-meet)");
    expect(out).not.toContain("conference:");
  });

  it("removes a legacy hangoutLink-only Meet", async () => {
    get.mockResolvedValue({ data: { id: "ev1", ...timed, hangoutLink: MEET_URL } });
    const out = await calendarUpdateCommand(self, ["ev1", "--no-meet"]);
    expect(lastPatch().requestBody.conferenceData).toBeNull();
    expect(out).toContain("meet: removed (--no-meet)");
  });

  it("refuses to remove a third-party conference, and writes nothing", async () => {
    get.mockResolvedValue({ data: { id: "ev1", ...timed, conferenceData: zoomData } });
    const err = await errorOf(() =>
      calendarUpdateCommand(self, ["ev1", "--no-meet", "--summary", "New"]),
    );
    expect(err.code).toBe("CONFERENCE_NOT_MEET");
    expect(err.message).toContain("Zoom Meeting");
    expect(patch).not.toHaveBeenCalled();
  });

  it("is a no-op without a conference", async () => {
    get.mockResolvedValue({ data: { id: "ev1", ...timed } });
    const out = await calendarUpdateCommand(self, ["ev1", "--no-meet"]);
    expect(patch).not.toHaveBeenCalled();
    expect(out).toContain("action: unchanged");
    expect(out).toContain("meet: none (--no-meet)");
  });

  it("says a scraped link stays", async () => {
    get.mockResolvedValue({
      data: { id: "ev1", ...timed, description: "Join: https://example.zoom.us/j/987654321" },
    });
    const out = await calendarUpdateCommand(self, ["ev1", "--no-meet"]);
    expect(patch).not.toHaveBeenCalled();
    expect(out).toContain("is text, not an attached conference");
  });

  it("applies other changes without touching conferencing when there is none", async () => {
    get.mockResolvedValue({ data: { id: "ev1", ...timed } });
    const out = await calendarUpdateCommand(self, ["ev1", "--no-meet", "--summary", "New"]);
    expect(lastPatch()).not.toHaveProperty("conferenceDataVersion");
    expect(lastPatch().requestBody).toEqual({ summary: "New" });
    expect(out).toContain("action: updated");
  });

  it("stops the first-guest default from attaching", async () => {
    get.mockResolvedValue({ data: { id: "ev1", ...timed } });
    setting("true");
    const out = await calendarUpdateCommand(self, [
      "ev1",
      "--add-attendees",
      "alice@example.com",
      "--no-meet",
    ]);
    expect(settingsGet).not.toHaveBeenCalled();
    expect(lastPatch().requestBody).not.toHaveProperty("conferenceData");
    expect(out).toContain("meet: none (--no-meet)");
  });
});
