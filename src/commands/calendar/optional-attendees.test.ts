import { beforeEach, describe, expect, it, vi } from "vitest";
import type { calendar_v3 } from "googleapis";
import type * as GoogleClient from "../../google/client.js";
import { calendarCreateCommand } from "./create.js";
import { calendarGetCommand } from "./get.js";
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
const base = ["--summary", "Review", "--start", "2026-04-22T14:00:00Z"];
const timed = {
  start: { dateTime: "2026-04-22T14:00:00Z" },
  end: { dateTime: "2026-04-22T15:00:00Z" },
};

function sent(mock: typeof insert): calendar_v3.Schema$EventAttendee[] | undefined {
  const [params] = mock.mock.calls.at(-1) as [{ requestBody: calendar_v3.Schema$Event }];
  return params.requestBody.attendees;
}

async function codeOf(fn: () => Promise<unknown>): Promise<string> {
  try {
    await fn();
  } catch (err) {
    return (err as { code: string }).code;
  }
  return "none";
}

describe("calendar create --optional-attendees", () => {
  beforeEach(() => {
    insert.mockReset().mockImplementation(async ({ requestBody }) => ({
      data: { id: "ev1", status: "confirmed", organizer: { email: self }, ...requestBody },
    }));
  });

  it("writes optional guests with optional: true, self required", async () => {
    const out = await calendarCreateCommand(self, [
      ...base,
      "--attendees",
      "alice@example.com",
      "--optional-attendees",
      "bob@example.com,carol@example.com",
    ]);
    expect(sent(insert)).toEqual([
      { email: "alice@example.com" },
      { email: "bob@example.com", optional: true },
      { email: "carol@example.com", optional: true },
      { email: self, responseStatus: "accepted" },
    ]);
    expect(out).toContain("attendee_count: 4");
    expect(out).toContain("self_attendee: added");
    expect(out).toContain("optional_attendees[2]: bob@example.com,carol@example.com");
  });

  it("works without --attendees and still adds self", async () => {
    const out = await calendarCreateCommand(self, [
      ...base,
      "--optional-attendees",
      "bob@example.com",
    ]);
    expect(sent(insert)).toEqual([
      { email: "bob@example.com", optional: true },
      { email: self, responseStatus: "accepted" },
    ]);
    expect(out).toContain("self_attendee: added");
  });

  it("honors --no-self with only optional guests", async () => {
    const out = await calendarCreateCommand(self, [
      ...base,
      "--optional-attendees",
      "bob@example.com",
      "--no-self",
    ]);
    expect(sent(insert)).toEqual([{ email: "bob@example.com", optional: true }]);
    expect(out).toContain("self_attendee: omitted (--no-self)");
  });

  it("refuses an address in both lists, case-insensitively, before any request", async () => {
    const code = await codeOf(() =>
      calendarCreateCommand(self, [
        ...base,
        "--attendees",
        "alice@example.com",
        "--optional-attendees",
        "Alice@Example.com",
      ]),
    );
    expect(code).toBe("VALIDATION_ERROR");
    expect(insert).not.toHaveBeenCalled();
  });

  it("refuses self as an optional guest", async () => {
    const code = await codeOf(() =>
      calendarCreateCommand(self, [...base, "--optional-attendees", self]),
    );
    expect(code).toBe("VALIDATION_ERROR");
    expect(insert).not.toHaveBeenCalled();
  });

  it("omits optional_attendees when there are none", async () => {
    const out = await calendarCreateCommand(self, [...base, "--attendees", "alice@example.com"]);
    expect(out).not.toContain("optional_attendees");
  });
});

describe("calendar update --add-optional-attendees", () => {
  function given(attendees: calendar_v3.Schema$EventAttendee[]) {
    const event = {
      id: "ev1",
      status: "confirmed",
      ...timed,
      organizer: { email: self },
      attendees,
    };
    get.mockReset().mockResolvedValue({ data: event });
    patch.mockReset().mockImplementation(async ({ requestBody }) => ({
      data: { ...event, ...requestBody },
    }));
  }

  it("adds new optional guests to the existing list", async () => {
    given([{ email: self }, { email: "alice@example.com" }]);
    const out = await calendarUpdateCommand(self, [
      "ev1",
      "--add-optional-attendees",
      "bob@example.com",
    ]);
    expect(sent(patch)).toEqual([
      { email: self },
      { email: "alice@example.com" },
      { email: "bob@example.com", optional: true },
    ]);
    expect(out).toContain("fields_changed[1]: attendees");
    expect(out).toContain("optional_attendees[1]: bob@example.com");
    expect(out).not.toContain("made_optional");
  });

  it("switches a required guest to optional and says so", async () => {
    given([{ email: self }, { email: "alice@example.com", responseStatus: "accepted" }]);
    const out = await calendarUpdateCommand(self, [
      "ev1",
      "--add-optional-attendees",
      "ALICE@example.com",
    ]);
    expect(sent(patch)).toEqual([
      { email: self },
      { email: "alice@example.com", responseStatus: "accepted", optional: true },
    ]);
    expect(out).toContain("made_optional[1]: alice@example.com");
  });

  it("leaves an already-optional guest alone", async () => {
    given([{ email: self }, { email: "bob@example.com", optional: true }]);
    const out = await calendarUpdateCommand(self, [
      "ev1",
      "--add-optional-attendees",
      "bob@example.com",
    ]);
    expect(sent(patch)).toHaveLength(2);
    expect(out).not.toContain("made_optional");
  });

  it("adds optional guests on top of --replace-attendees", async () => {
    given([{ email: self }, { email: "alice@example.com" }]);
    await calendarUpdateCommand(self, [
      "ev1",
      "--replace-attendees",
      `${self},carol@example.com`,
      "--add-optional-attendees",
      "bob@example.com",
    ]);
    expect(sent(patch)).toEqual([
      { email: self },
      { email: "carol@example.com" },
      { email: "bob@example.com", optional: true },
    ]);
  });

  it("refuses an address in both --add-attendees and --add-optional-attendees", async () => {
    given([{ email: self }]);
    const code = await codeOf(() =>
      calendarUpdateCommand(self, [
        "ev1",
        "--add-attendees",
        "bob@example.com",
        "--add-optional-attendees",
        "bob@example.com",
      ]),
    );
    expect(code).toBe("VALIDATION_ERROR");
    expect(get).not.toHaveBeenCalled();
    expect(patch).not.toHaveBeenCalled();
  });

  it("refuses an address in both --replace-attendees and --add-optional-attendees", async () => {
    given([{ email: self }]);
    const code = await codeOf(() =>
      calendarUpdateCommand(self, [
        "ev1",
        "--replace-attendees",
        "bob@example.com",
        "--add-optional-attendees",
        "Bob@example.com",
      ]),
    );
    expect(code).toBe("VALIDATION_ERROR");
    expect(patch).not.toHaveBeenCalled();
  });
});

describe("calendar get shows optional guests", () => {
  it("marks optional guests in the attendees optional column", async () => {
    get.mockReset().mockResolvedValue({
      data: {
        id: "ev1",
        summary: "Review",
        status: "confirmed",
        ...timed,
        organizer: { email: self },
        attendees: [
          { email: self, self: true, organizer: true, responseStatus: "accepted" },
          { email: "bob@example.com", optional: true, responseStatus: "needsAction" },
        ],
      },
    });
    const out = await calendarGetCommand(self, ["ev1"]);
    expect(out).toContain("attendees[2]{email,response,self,organizer,optional}:");
    expect(out).toContain(`${self},accepted,✓,✓,""`);
    expect(out).toContain('bob@example.com,needsAction,"","",✓');
  });
});
