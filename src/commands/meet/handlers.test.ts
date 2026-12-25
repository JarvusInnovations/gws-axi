import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AxiError } from "axi-sdk-js";
import { decode } from "@toon-format/toon";
import type * as GoogleClient from "../../google/client.js";
import { apiError, at, fakeMeet, isolateConfig, world, type MeetWorld } from "./fixtures.js";

/**
 * Each meet command end to end, against a fake Meet client over recorded-shape
 * fixtures: the requests it builds and the output it renders. Nothing reaches
 * the network.
 */

const ACCOUNT = "alice@example.com";
const MEET_SCOPE = "https://www.googleapis.com/auth/meetings.space.readonly";

const state = vi.hoisted(() => ({
  scope: "",
  meet: undefined as unknown,
  event: undefined as unknown,
}));

vi.mock("../../google/tokens.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../google/tokens.js")>()),
  readTokens: () => ({ scope: state.scope }),
}));

vi.mock("../../google/client.js", async (importOriginal) => ({
  ...(await importOriginal<typeof GoogleClient>()),
  meetClient: async () => state.meet,
  calendarClient: async () => ({
    events: {
      get: async () => {
        if (!state.event) throw apiError(404, "Not Found");
        return { data: state.event };
      },
    },
  }),
}));

const { meetRecordsCommand } = await import("./records.js");
const { meetTranscriptCommand } = await import("./transcript.js");
const { meetSearchCommand } = await import("./search.js");
const { meetParticipantsCommand } = await import("./participants.js");
const { meetRecordingsCommand } = await import("./recordings.js");

let restore: () => void;
let fake: ReturnType<typeof fakeMeet>;

function use(w: MeetWorld = world(), failures: Record<string, Error> = {}): void {
  fake = fakeMeet(w, failures);
  state.meet = fake.client;
}

beforeEach(() => {
  restore = isolateConfig();
  state.scope = `openid email ${MEET_SCOPE}`;
  state.event = undefined;
  process.exitCode = undefined;
  use();
});

afterEach(() => {
  restore();
  process.exitCode = undefined;
});

/** The TOON body as data; the trailing help block is guidance, not data. */
// oxlint-disable-next-line typescript/no-explicit-any
function data(out: string): Record<string, any> {
  return decode(out.split("\nhelp[")[0]) as Record<string, unknown>;
}

async function codeOf(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (err) {
    return (err as AxiError).code;
  }
  return "none";
}

describe("scope pre-check", () => {
  it("refuses every meet read before any call when the grant lacks the scope", async () => {
    state.scope = "openid email";
    for (const run of [
      () => meetRecordsCommand(ACCOUNT, []),
      () => meetTranscriptCommand(ACCOUNT, ["rec-mid"]),
      () => meetSearchCommand(ACCOUNT, ["rec-mid", "budget"]),
      () => meetParticipantsCommand(ACCOUNT, ["rec-mid"]),
      () => meetRecordingsCommand(ACCOUNT, ["rec-mid"]),
    ]) {
      expect(await codeOf(run())).toBe("SCOPE_MISSING");
    }
    expect(fake.calls).toHaveLength(0);
  });
});

describe("meet records", () => {
  it("lists newest first with code, duration and transcript state", async () => {
    const out = await meetRecordsCommand(ACCOUNT, []);
    expect(out).toContain("records[5]{id,code,start,duration,transcript}:");
    expect(out).toContain("rec-new,abc-mnop-xyz,");
    expect(out).toContain(",in progress,started");
    expect(out).toContain(",52m,ended (2)");
    expect(out).toContain("rec-oneoff,qrs-tuvw-xyz,");
    expect(out).toContain(",1h 04m,none");
    // The states are explained when one is running.
    expect(out).toContain("transcript `started` = transcription is running");
    // One code lookup per distinct space, not per row.
    expect(fake.calls.filter((c) => c.method === "spaces.get")).toHaveLength(3);
  });

  it("filters by code, moving the code into the header", async () => {
    const out = await meetRecordsCommand(ACCOUNT, [
      "--code",
      "https://meet.google.com/abc-mnop-xyz",
    ]);
    const list = fake.calls.find((c) => c.method === "conferenceRecords.list");
    expect(list?.params.filter).toBe('space.meeting_code = "abc-mnop-xyz"');
    expect(out).toContain("code: abc-mnop-xyz");
    expect(out).toContain("records[3]{id,start,duration,transcript}:");
    expect(fake.calls.some((c) => c.method === "spaces.get")).toBe(false);
  });

  it("sends a day window as start_time>= and <= the millisecond before the next midnight", async () => {
    await meetRecordsCommand(ACCOUNT, ["--since", "2026-12-04", "--until", "2026-12-04"]);
    const filter = String(
      fake.calls.find((c) => c.method === "conferenceRecords.list")?.params.filter,
    );
    expect(filter).toBe(
      `start_time>="${at(4, 0, 0)}" AND start_time<="${new Date(Date.parse(at(5, 0, 0)) - 1).toISOString()}"`,
    );
  });

  it("asks for live conferences with end_time IS NULL", async () => {
    const out = await meetRecordsCommand(ACCOUNT, ["--live"]);
    expect(fake.calls[0].params.filter).toBe("end_time IS NULL");
    expect(out).toContain("records[1]");
  });

  it("resolves --event to its Meet code", async () => {
    state.event = {
      id: "ev1",
      hangoutLink: "https://meet.google.com/abc-mnop-xyz",
      recurrence: ["RRULE:FREQ=WEEKLY"],
      start: { dateTime: at(4, 14, 0) },
      end: { dateTime: at(4, 15, 0) },
    };
    const out = await meetRecordsCommand(ACCOUNT, ["--event", "ev1"]);
    expect(out).toContain("event: ev1");
    expect(out).toContain("records[3]");
  });

  it("refuses an event whose link is not Google Meet", async () => {
    state.event = { id: "ev2", description: "Join https://example.zoom.us/j/123456" };
    expect(await codeOf(meetRecordsCommand(ACCOUNT, ["--event", "ev2"]))).toBe("NOT_A_MEET_EVENT");
  });

  it("adds opt-in columns, and pages back with the oldest start when more exist", async () => {
    const out = await meetRecordsCommand(ACCOUNT, [
      "--limit",
      "2",
      "--fields",
      "recording,participants",
    ]);
    expect(out).toContain("count: 2 (more exist)");
    expect(out).toContain("records[2]{id,code,start,duration,transcript,recording,participants}:");
    expect(data(out).records).toMatchObject([
      { id: "rec-new", recording: "started", participants: "2" },
      { id: "rec-mid", recording: "file_generated", participants: "4" },
    ]);
    expect(out).toMatch(/gws-axi meet records --until 2026-12-04T14:01:40[+-]\d{2}:\d{2}/);
  });

  it("renders a failed per-row lookup as unknown, never none", async () => {
    use(world(), { "transcripts.list": apiError(500, "backend error") });
    const out = await meetRecordsCommand(ACCOUNT, ["--limit", "1"]);
    expect(out).toContain("unknown (SERVER_ERROR)");
  });

  it("says why an empty list may be empty", async () => {
    const out = await meetRecordsCommand(ACCOUNT, ["--code", "zzz-zzzz-zzz"]);
    expect(out).toContain(
      `records: no conference records visible to ${ACCOUNT} for meeting zzz-zzzz-zzz`,
    );
    expect(out).toContain("organized");
    expect(out).toContain("30 days");
    expect(out).toContain("gws-axi drive search Transcript");
  });

  it("refuses a code passed as a positional, naming --code", async () => {
    const err = await meetRecordsCommand(ACCOUNT, ["abc-mnop-xyz"]).catch((e: AxiError) => e);
    expect((err as AxiError).message).toContain("--code abc-mnop-xyz");
  });
});

describe("meet transcript", () => {
  it("defaults to turns without times, all transcripts merged, speakers named", async () => {
    const out = await meetTranscriptCommand(ACCOUNT, ["rec-mid"]);
    expect(out).toContain("transcripts[2]{id,state,start,doc}:");
    expect(out).toContain("t-01,file_generated,");
    expect(out).toContain(",doc-123abc");
    expect(out).toContain("count: 6 of 6 turns (8 entries)");
    expect(out).toContain("last_entry: t-02/e-2");
    expect(out).toContain("turns[6]{speaker,text}:");
    expect(out).toContain(
      'Alex Rivera,"Okay, let\'s start with the feed outage. Sam, what happened?"',
    );
    expect(out).toContain("Sam Okafor (2),Which field?");
    expect(out).toContain("speakers[");
    expect(out).toContain("unresolved: 1");
    expect(out).toContain("gws-axi docs read doc-123abc");
    expect(out).not.toContain("status: live");
  });

  it("adds clock times with --times, stating day and offset once", async () => {
    const out = await meetTranscriptCommand(ACCOUNT, ["rec-mid", "--times"]);
    expect(out).toContain("turns[6]{time,speaker,text}:");
    expect(data(out).turns[0]).toEqual({
      time: "14:02:11",
      speaker: "Alex Rivera",
      text: "Okay, let's start with the feed outage. Sam, what happened?",
    });
    expect(data(out).times).toMatch(/^local, 2026-12-04, UTC[+-]\d{2}:\d{2}$/);
  });

  it("gives every entry to the millisecond with --raw", async () => {
    const out = await meetTranscriptCommand(ACCOUNT, ["rec-mid", "--raw"]);
    expect(out).toContain("entries[8]{entry,start,end,speaker,text}:");
    expect(data(out).entries[0].entry).toBe("t-01/e-1");
    expect(data(out).entries[0].start).toMatch(/^2026-12-04T14:02:11\.250[+-]\d{2}:\d{2}$/);
    expect(data(out).entries[0].end).toMatch(/^2026-12-04T14:02:14\.900/);
  });

  it("picks the latest record for a code, lists the others, and labels a live one partial", async () => {
    const out = await meetTranscriptCommand(ACCOUNT, ["abc-mnop-xyz"]);
    expect(out).toContain("chosen: latest of 3");
    expect(out).toContain("other_records[2]{id,start,duration}:");
    expect(out).toContain("status: live — transcription is still running");
    expect(out).toContain("last_entry: t-live/e-2");
    expect(out).toContain("gws-axi meet transcript rec-new --after t-live/e-2");
  });

  it("follows a live meeting with --after", async () => {
    const w = world();
    const first = await meetTranscriptCommand(ACCOUNT, ["rec-new", "--after", "t-live/e-1"]);
    expect(first).toContain("turns[1]{speaker,text}:");
    expect(first).toContain("Sam Okafor,I can hear you.");
    // More speech arrives; the same cursor now returns only what is new.
    w.entries["conferenceRecords/rec-new/transcripts/t-live"].push({
      name: "conferenceRecords/rec-new/transcripts/t-live/entries/e-3",
      participant: "conferenceRecords/rec-new/participants/p-1",
      text: "Next item.",
      startTime: at(7, 14, 2, 0),
      endTime: at(7, 14, 2, 2),
    });
    use(w);
    const next = await meetTranscriptCommand(ACCOUNT, ["rec-new", "--after", "t-live/e-2"]);
    expect(next).toContain("Alex Rivera,Next item.");
    expect(next).toContain("last_entry: t-live/e-3");
    const none = await meetTranscriptCommand(ACCOUNT, ["rec-new", "--after", "t-live/e-3"]);
    expect(none).toContain("turns: no new entries after t-live/e-3");
  });

  it("says 'no entries yet' for a running transcript the API has not served", async () => {
    const w = world();
    w.entries["conferenceRecords/rec-new/transcripts/t-live"] = [];
    use(w);
    const out = await meetTranscriptCommand(ACCOUNT, ["rec-new"]);
    expect(out).toContain("status: live");
    expect(out).toContain("turns: no entries yet");
    expect(out).toContain(
      "does not document whether entries are readable before transcription ends",
    );
  });

  it("reports a conference with no transcript as an observed absence", async () => {
    const out = await meetTranscriptCommand(ACCOUNT, ["qrs-tuvw-xyz"]);
    expect(out).toContain(
      "transcripts: none — transcription was not turned on for this conference",
    );
    expect(out).toContain("gws-axi meet recordings rec-oneoff");
  });

  it("caps rows and gives the --after command that continues", async () => {
    const out = await meetTranscriptCommand(ACCOUNT, ["lmn-opqr-stu"]);
    expect(out).toContain("count: 200 of 450 turns (450 entries)");
    expect(out).toContain("last_entry: t-long/e-200");
    expect(out).toContain("gws-axi meet transcript rec-long --after t-long/e-200");
    // 450 entries at upstream's 100-per-page maximum.
    expect(fake.calls.filter((c) => c.method === "entries.list")).toHaveLength(5);
    const next = await meetTranscriptCommand(ACCOUNT, [
      "rec-long",
      "--after",
      "t-long/e-200",
      "--limit",
      "5",
    ]);
    expect(next).toContain("Casey Park,Line number 201.");
    expect(next).toContain("last_entry: t-long/e-205");
  });

  it("windows by clock time on the meeting's day", async () => {
    const out = await meetTranscriptCommand(ACCOUNT, [
      "rec-mid",
      "--since",
      "14:02:20",
      "--until",
      "14:03",
    ]);
    expect(data(out).range).toMatch(/^2026-12-04T14:02:20[+-]\d{2}:\d{2} → 2026-12-04T14:03:00/);
    expect(out).toContain("count: 1 of 1 turns (2 entries)");
  });

  it("writes the whole transcript to a Markdown file and prints only a summary", async () => {
    const dir = mkdtempSync(join(tmpdir(), "meet-records-out-"));
    const out = await meetTranscriptCommand(ACCOUNT, ["rec-long", "--out", `${dir}/`]);
    const path = join(dir, "lmn-opqr-stu-rec-long.md");
    expect(data(out).saved).toContain(`${path} (450 turns, 450 entries,`);
    expect(out).not.toContain("turns[");
    const md = readFileSync(path, "utf-8");
    expect(md).toContain("# Meeting transcript: lmn-opqr-stu");
    expect(md).toContain("Line number 450.");
  });

  it("writes every entry as JSON beside the preview", async () => {
    const dir = mkdtempSync(join(tmpdir(), "meet-records-json-"));
    const path = join(dir, "t.json");
    const out = await meetTranscriptCommand(ACCOUNT, ["rec-mid", `--json-out=${path}`]);
    expect(data(out).wrote).toBe(`${path} (8 rows, 9 cols)`);
    expect(out).toContain("turns[6]");
    const file = JSON.parse(readFileSync(path, "utf-8"));
    expect(file.columns).toContain("participant");
    expect(file.rows[0]).toMatchObject({
      transcript: "t-01",
      entry: "e-1",
      start: at(4, 14, 2, 11, 250),
      speaker: "Alex Rivera",
      kind: "signed_in",
      language: "en-US",
    });
  });

  it("narrows to one transcript, and refuses one that is not there", async () => {
    const out = await meetTranscriptCommand(ACCOUNT, ["rec-mid", "--transcript", "t-02"]);
    expect(out).toContain("count: 2 of 2 turns (2 entries)");
    expect(await codeOf(meetTranscriptCommand(ACCOUNT, ["rec-mid", "--transcript", "t-77"]))).toBe(
      "TRANSCRIPT_NOT_FOUND",
    );
  });

  it("chooses the record nearest a one-off event's time", async () => {
    state.event = {
      id: "ev3",
      conferenceData: {
        entryPoints: [{ entryPointType: "video", uri: "https://meet.google.com/abc-mnop-xyz" }],
        conferenceSolution: { name: "Google Meet" },
      },
      start: { dateTime: at(4, 14, 0) },
      end: { dateTime: at(4, 15, 0) },
    };
    const out = await meetTranscriptCommand(ACCOUNT, ["--event", "ev3"]);
    expect(out).toContain("chosen: nearest the event");
    expect(data(out).record).toMatchObject({ id: "rec-mid", code: "abc-mnop-xyz" });
  });

  it("fails closed when a code has no visible record", async () => {
    const err = (await meetTranscriptCommand(ACCOUNT, ["zzz-zzzz-zzz"]).catch(
      (e) => e,
    )) as AxiError;
    expect(err.code).toBe("RECORD_NOT_FOUND");
    expect(err.message).toContain("organized");
  });

  it("maps an unknown record id to RECORD_NOT_FOUND", async () => {
    expect(await codeOf(meetTranscriptCommand(ACCOUNT, ["rec-gone"]))).toBe("RECORD_NOT_FOUND");
  });

  it("still returns the speech when speaker names can't be read", async () => {
    use(world(), { "participants.list": apiError(500, "backend error") });
    const out = await meetTranscriptCommand(ACCOUNT, ["rec-mid"]);
    expect(out).toContain("participants/p-1,");
    expect(out).toContain("Speaker names unavailable (SERVER_ERROR");
  });

  it("refuses contradictory flags", async () => {
    expect(await codeOf(meetTranscriptCommand(ACCOUNT, ["rec-mid", "--raw", "--times"]))).toBe(
      "VALIDATION_ERROR",
    );
    expect(
      await codeOf(meetTranscriptCommand(ACCOUNT, ["rec-mid", "--out", "x.md", "--json-out"])),
    ).toBe("VALIDATION_ERROR");
    expect(await codeOf(meetTranscriptCommand(ACCOUNT, ["rec-mid", "--format", "jsonl"]))).toBe(
      "VALIDATION_ERROR",
    );
  });
});

describe("meet search", () => {
  it("returns hits with context, marking the matches", async () => {
    const out = await meetSearchCommand(ACCOUNT, ["rec-mid", "budget", "--context", "1"]);
    expect(out).toContain("hits: 2 in 1 passage");
    expect(out).toContain("lines[5]{time,speaker,text,hit}:");
    expect(data(out).lines).toContainEqual({
      time: "14:02:27",
      speaker: "Sam Okafor (1)",
      text: "The parser choked on a new field, budget too.",
      hit: "✓",
    });
    expect(data(out).lines).toContainEqual({
      time: "14:03:00",
      speaker: "Sam Okafor (2)",
      text: "Which field?",
      hit: "",
    });
    expect(out).toContain(
      "gws-axi meet transcript rec-mid --since 14:00:27 --until 14:05:27 --times",
    );
  });

  it("requires every word, and filters by speaker", async () => {
    const both = await meetSearchCommand(ACCOUNT, ["rec-mid", "parser", "budget"]);
    expect(both).toContain("hits: 1 in 1 passage");
    const bySpeaker = await meetSearchCommand(ACCOUNT, ["rec-mid", "budget", "--speaker", "alex"]);
    expect(bySpeaker).toContain("hits: 1 in 1 passage");
  });

  it("takes --event with the text as the only positional", async () => {
    state.event = {
      id: "ev1",
      hangoutLink: "https://meet.google.com/abc-mnop-xyz",
      recurrence: ["RRULE:FREQ=WEEKLY"],
    };
    const out = await meetSearchCommand(ACCOUNT, ["--event", "ev1", "hear"]);
    expect(out).toContain("status: live");
    expect(out).toContain("I can hear you.");
  });

  it("says what was searched when nothing matched", async () => {
    const out = await meetSearchCommand(ACCOUNT, ["rec-mid", "giraffe"]);
    expect(data(out).lines).toBe('no entries matched "giraffe" (8 entries searched)');
  });

  it("refuses a search with no text", async () => {
    expect(await codeOf(meetSearchCommand(ACCOUNT, ["rec-mid"]))).toBe("VALIDATION_ERROR");
  });
});

describe("meet participants", () => {
  it("lists earliest join first, with kinds and who is still in", async () => {
    const out = await meetParticipantsCommand(ACCOUNT, ["rec-mid"]);
    expect(data(out).count).toBe("4 (signed_in 2, anonymous 1, phone 1)");
    expect(out).toContain("participants[4]{name,kind,joined,left}:");
    const rows = out.split("\n").filter((l) => /^ {2}(Alex|Sam|\+1)/.test(l));
    expect(rows.map((r) => r.trim().split(",")[0])).toEqual([
      "Alex Rivera",
      "Sam Okafor (1)",
      "Sam Okafor (2)",
      "+1 ***-***-0199",
    ]);
    expect(out).toContain("phone participants as a partially redacted number");
    const live = await meetParticipantsCommand(ACCOUNT, ["rec-new"]);
    expect(live).toContain(",in meeting");
  });

  it("adds time present and sessions with --sessions", async () => {
    const out = await meetParticipantsCommand(ACCOUNT, ["rec-mid", "--sessions"]);
    expect(out).toContain("participants[4]{name,kind,joined,left,present}:");
    // 18m20s + 28m55s = 47m.
    expect(data(out).participants[0]).toMatchObject({ name: "Alex Rivera", present: "47m" });
    expect(out).toContain("sessions[4]{name,joined,left,duration}:");
    expect(fake.calls.filter((c) => c.method === "participantSessions.list")).toHaveLength(4);
  });
});

describe("meet recordings", () => {
  it("lists each recording with its Drive file", async () => {
    const out = await meetRecordingsCommand(ACCOUNT, ["rec-mid"]);
    expect(out).toContain("recordings[1]{id,state,start,file}:");
    expect(out).toContain("rc-1,file_generated,");
    expect(out).toContain("gws-axi drive get drive-file-789");
  });

  it("says plainly when there is none", async () => {
    const out = await meetRecordingsCommand(ACCOUNT, ["rec-oneoff"]);
    expect(out).toContain("recordings: none — the conference was not recorded");
  });
});
