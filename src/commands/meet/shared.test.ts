import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AxiError } from "axi-sdk-js";
import { apiError, at, isolateConfig, world } from "./fixtures.js";
import {
  checkMeetScope,
  chooseRecord,
  codeFromUrl,
  formatDuration,
  localClock,
  localISOms,
  meetError,
  parseMeetingRange,
  parseMeetingRef,
  recordDuration,
  resolveMeetingTarget,
  SpeakerBook,
} from "./shared.js";

const USAGE = "usage line";

let restore: () => void;
beforeEach(() => {
  restore = isolateConfig();
});
afterEach(() => restore());

function errorFrom(fn: () => unknown): AxiError {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(AxiError);
    return err as AxiError;
  }
  throw new Error("expected a throw");
}

describe("addressing a meeting", () => {
  it("reads a three-four-three code, case-insensitively", () => {
    expect(parseMeetingRef("abc-mnop-xyz", USAGE)).toEqual({ kind: "code", code: "abc-mnop-xyz" });
    expect(parseMeetingRef("ABC-MNOP-XYZ", USAGE)).toEqual({ kind: "code", code: "abc-mnop-xyz" });
  });

  it("reduces a Meet URL to its code", () => {
    expect(parseMeetingRef("https://meet.google.com/abc-mnop-xyz?authuser=1", USAGE)).toEqual({
      kind: "code",
      code: "abc-mnop-xyz",
    });
    expect(codeFromUrl("join at https://meet.google.com/qrs-tuvw-xyz now")).toBe("qrs-tuvw-xyz");
    expect(codeFromUrl("https://meet.google.com/abc-mnop-xyzz")).toBeUndefined();
  });

  it("takes a record id bare or as a resource name", () => {
    expect(parseMeetingRef("rec-mid", USAGE)).toEqual({ kind: "record", id: "rec-mid" });
    expect(parseMeetingRef("conferenceRecords/rec-mid", USAGE)).toEqual({
      kind: "record",
      id: "rec-mid",
    });
  });

  it("refuses something that is none of them", () => {
    expect(errorFrom(() => parseMeetingRef("https://example.com/x", USAGE)).code).toBe(
      "VALIDATION_ERROR",
    );
    expect(errorFrom(() => parseMeetingRef("a/b", USAGE)).code).toBe("VALIDATION_ERROR");
  });

  it("refuses a positional and --event together, --calendar alone, and nothing", () => {
    expect(
      errorFrom(() => resolveMeetingTarget({ positional: "rec-mid", event: "ev1" }, USAGE)).code,
    ).toBe("VALIDATION_ERROR");
    expect(
      errorFrom(() => resolveMeetingTarget({ positional: "rec-mid", calendar: "c" }, USAGE))
        .message,
    ).toContain("--event");
    expect(errorFrom(() => resolveMeetingTarget({}, USAGE)).code).toBe("VALIDATION_ERROR");
  });

  it("defaults --event to the primary calendar", () => {
    expect(resolveMeetingTarget({ event: "ev1" }, USAGE)).toEqual({
      kind: "event",
      eventId: "ev1",
      calendar: "primary",
    });
  });
});

describe("choosing one record", () => {
  const records = world().records.filter((r) => r.space === "spaces/sp-weekly");

  it("takes the latest, and says how many there were", () => {
    const choice = chooseRecord(records);
    expect(choice.record.name).toBe("conferenceRecords/rec-new");
    expect(choice.chosen).toBe("latest of 3");
    expect(choice.others.map((r) => r.name)).toEqual([
      "conferenceRecords/rec-mid",
      "conferenceRecords/rec-old",
    ]);
  });

  it("prefers the record that started near a single event's window", () => {
    const choice = chooseRecord(records, { start: at(4, 14, 0), end: at(4, 15, 0) });
    expect(choice.record.name).toBe("conferenceRecords/rec-mid");
    expect(choice.chosen).toBe("nearest the event");
    expect(choice.note).toBeUndefined();
  });

  it("falls back to the latest, with a note, when none is near the event", () => {
    const choice = chooseRecord(records, { start: at(20, 9, 0), end: at(20, 10, 0) });
    expect(choice.record.name).toBe("conferenceRecords/rec-new");
    expect(choice.note).toContain("No conference record started within an hour");
  });
});

describe("speakers", () => {
  const book = new SpeakerBook(world().participants["conferenceRecords/rec-mid"]);

  it("numbers two participants who share a name, in order of first join", () => {
    expect(book.speaker("conferenceRecords/rec-mid/participants/p-2").label).toBe("Sam Okafor (1)");
    expect(book.speaker("conferenceRecords/rec-mid/participants/p-3").label).toBe("Sam Okafor (2)");
    expect(book.speaker("conferenceRecords/rec-mid/participants/p-1").label).toBe("Alex Rivera");
  });

  it("knows each kind", () => {
    expect(book.speaker("conferenceRecords/rec-mid/participants/p-1").kind).toBe("signed_in");
    expect(book.speaker("conferenceRecords/rec-mid/participants/p-3").kind).toBe("anonymous");
    expect(book.speaker("conferenceRecords/rec-mid/participants/p-4").kind).toBe("phone");
  });

  it("renders someone missing from the list by id and counts them", () => {
    const s = book.speaker("conferenceRecords/rec-mid/participants/p-9");
    expect(s.label).toBe("participants/p-9");
    expect(book.unresolved()).toBe(1);
  });
});

describe("time", () => {
  it("formats durations", () => {
    expect(formatDuration(30_000)).toBe("<1m");
    expect(formatDuration(52 * 60_000 + 10_000)).toBe("52m");
    expect(formatDuration(64 * 60_000)).toBe("1h 04m");
    expect(recordDuration(world().records[0])).toBe("in progress");
    expect(recordDuration(world().records[1])).toBe("52m");
  });

  it("renders wall-clock time, with the date once a meeting passes midnight", () => {
    expect(localClock(at(4, 14, 2, 11), at(4, 14, 0))).toBe("14:02:11");
    expect(localClock(at(5, 0, 1, 5), at(4, 23, 30))).toBe("2026-12-05 00:01:05");
  });

  it("keeps milliseconds in the raw form, in local-offset ISO", () => {
    const v = localISOms(at(4, 14, 2, 11, 250));
    expect(v).toMatch(/^2026-12-04T14:02:11\.250[+-]\d{2}:\d{2}$/);
  });

  it("resolves a bare clock time on the conference's own day", () => {
    const start = at(4, 14, 1, 40);
    expect(parseMeetingRange("14:05", "from", start)).toBe(at(4, 14, 5, 0));
    expect(parseMeetingRange("9:07:30", "to", start)).toBe(at(4, 9, 7, 30));
    expect(errorFrom(() => parseMeetingRange("25:00", "from", start)).code).toBe(
      "VALIDATION_ERROR",
    );
  });

  it("passes anything else to the ordinary range parser", () => {
    const start = at(4, 14, 1, 40);
    expect(parseMeetingRange("2026-12-04T14:10", "from", start)).toBe(at(4, 14, 10));
  });
});

describe("scope pre-check", () => {
  it("passes a grant that carries the Meet scope", () => {
    expect(() =>
      checkMeetScope("alice@example.com", () => ({
        scope: "openid https://www.googleapis.com/auth/meetings.space.readonly",
      })),
    ).not.toThrow();
  });

  it("fails closed with setup then re-consent when it is missing", () => {
    const err = errorFrom(() =>
      checkMeetScope("alice@example.com", () => ({ scope: "openid email" })),
    );
    expect(err.code).toBe("SCOPE_MISSING");
    expect(err.suggestions?.[0]).toContain("gws-axi auth setup");
    expect(err.suggestions?.[1]).toContain(
      "gws-axi auth login --account alice@example.com --no-wait",
    );
  });

  it("leaves a missing token file to the client's own error", () => {
    expect(() => checkMeetScope("alice@example.com", () => null)).not.toThrow();
  });
});

describe("meetError", () => {
  const ctx = { account: "alice@example.com", operation: "meet.conferenceRecords.get" };

  it("files a 404 on a named record as RECORD_NOT_FOUND, with the organizer rule", () => {
    const err = meetError(apiError(404, "not found"), { ...ctx, record: "rec-x" });
    expect(err.code).toBe("RECORD_NOT_FOUND");
    expect(err.message).toContain("organized");
    expect(err.message).toContain("30 days");
  });

  it("files a plain 403 on a named record the same way", () => {
    expect(
      meetError(apiError(403, "The caller does not have permission"), { ...ctx, record: "r" }).code,
    ).toBe("RECORD_NOT_FOUND");
  });

  it("keeps a scope 403 as SCOPE_MISSING, with the re-consent steps", () => {
    const err = meetError(
      apiError(
        403,
        "Request had insufficient authentication scopes.",
        "ACCESS_TOKEN_SCOPE_INSUFFICIENT",
      ),
      { ...ctx, record: "r" },
    );
    expect(err.code).toBe("SCOPE_MISSING");
    expect(err.suggestions?.join(" ")).toContain("--no-wait");
  });

  it("keeps a disabled API as API_NOT_ENABLED", () => {
    const err = meetError(
      apiError(
        403,
        "Google Meet REST API has not been used in project 123 before or it is disabled.",
        "accessNotConfigured",
      ),
      { ...ctx, record: "r" },
    );
    expect(err.code).toBe("API_NOT_ENABLED");
  });
});
