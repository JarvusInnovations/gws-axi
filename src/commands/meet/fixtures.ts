import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { meet_v2 } from "googleapis";

/**
 * Recorded-shape fixtures for the Meet REST API v2, written to the response
 * shapes in Google's reference (read 2026-12-25) and googleapis' meet_v2
 * types. Every name, code and id here is invented.
 *
 * Instants are built from LOCAL wall-clock parts so expected `HH:MM:SS`
 * values hold in whatever zone the suite runs.
 */

/** A local wall-clock instant in December 2026 (or another month), as upstream's UTC string. */
export function at(day: number, h: number, m: number, s = 0, ms = 0, month = 11): string {
  return new Date(2026, month, day, h, m, s, ms).toISOString();
}

type Record_ = meet_v2.Schema$ConferenceRecord;
type Transcript = meet_v2.Schema$Transcript;
type Entry = meet_v2.Schema$TranscriptEntry;
type Participant = meet_v2.Schema$Participant;
type Session = meet_v2.Schema$ParticipantSession;
type Recording = meet_v2.Schema$Recording;
type Space = meet_v2.Schema$Space;

export interface MeetWorld {
  spaces: Space[];
  records: Record_[];
  transcripts: Record<string, Transcript[]>;
  entries: Record<string, Entry[]>;
  participants: Record<string, Participant[]>;
  sessions: Record<string, Session[]>;
  recordings: Record<string, Recording[]>;
}

const P = (rec: string, id: string): string => `conferenceRecords/${rec}/participants/${id}`;
const T = (rec: string, id: string): string => `conferenceRecords/${rec}/transcripts/${id}`;

function entry(
  rec: string,
  transcript: string,
  id: string,
  participant: string,
  start: string,
  end: string,
  text: string,
): Entry {
  return {
    name: `${T(rec, transcript)}/entries/${id}`,
    participant: P(rec, participant),
    text,
    languageCode: "en-US",
    startTime: start,
    endTime: end,
  };
}

/** A long alternating two-speaker transcript, for caps and paging. */
function longEntries(count: number): Entry[] {
  const out: Entry[] = [];
  for (let i = 0; i < count; i++) {
    const start = new Date(2026, 11, 3, 9, 0, 0).getTime() + i * 10_000;
    out.push(
      entry(
        "rec-long",
        "t-long",
        `e-${i + 1}`,
        i % 2 === 0 ? "p-a" : "p-b",
        new Date(start).toISOString(),
        new Date(start + 8_000).toISOString(),
        `Line number ${i + 1}.`,
      ),
    );
  }
  return out;
}

export function world(): MeetWorld {
  return {
    spaces: [
      {
        name: "spaces/sp-weekly",
        meetingCode: "abc-mnop-xyz",
        meetingUri: "https://meet.google.com/abc-mnop-xyz",
      },
      {
        name: "spaces/sp-oneoff",
        meetingCode: "qrs-tuvw-xyz",
        meetingUri: "https://meet.google.com/qrs-tuvw-xyz",
      },
      {
        name: "spaces/sp-long",
        meetingCode: "lmn-opqr-stu",
        meetingUri: "https://meet.google.com/lmn-opqr-stu",
      },
    ],
    // Newest first, as conferenceRecords.list orders them.
    records: [
      {
        name: "conferenceRecords/rec-new",
        startTime: at(7, 14, 0, 12),
        expireTime: at(6, 14, 0, 12, 0, 12),
        space: "spaces/sp-weekly",
      },
      {
        name: "conferenceRecords/rec-mid",
        startTime: at(4, 14, 1, 40),
        endTime: at(4, 14, 53, 55),
        expireTime: at(3, 14, 53, 55, 0, 12),
        space: "spaces/sp-weekly",
      },
      {
        name: "conferenceRecords/rec-long",
        startTime: at(3, 8, 59, 0),
        endTime: at(3, 10, 30, 0),
        expireTime: at(2, 10, 30, 0, 0, 12),
        space: "spaces/sp-long",
      },
      {
        name: "conferenceRecords/rec-oneoff",
        startTime: at(2, 10, 30, 3),
        endTime: at(2, 11, 34, 10),
        expireTime: at(1, 11, 34, 10, 0, 12),
        space: "spaces/sp-oneoff",
      },
      {
        name: "conferenceRecords/rec-old",
        startTime: at(27, 14, 0, 30, 0, 10),
        endTime: at(27, 14, 40, 0, 0, 10),
        expireTime: at(27, 14, 40, 0, 0, 11),
        space: "spaces/sp-weekly",
      },
    ],
    transcripts: {
      "conferenceRecords/rec-mid": [
        {
          name: T("rec-mid", "t-01"),
          state: "FILE_GENERATED",
          startTime: at(4, 14, 2, 5),
          endTime: at(4, 14, 30, 0),
          docsDestination: {
            document: "doc-123abc",
            exportUri: "https://docs.google.com/document/d/doc-123abc/export?format=txt",
          },
        },
        {
          name: T("rec-mid", "t-02"),
          state: "ENDED",
          startTime: at(4, 14, 40, 0),
          endTime: at(4, 14, 53, 0),
        },
      ],
      "conferenceRecords/rec-new": [
        { name: T("rec-new", "t-live"), state: "STARTED", startTime: at(7, 14, 1, 0) },
      ],
      "conferenceRecords/rec-long": [
        {
          name: T("rec-long", "t-long"),
          state: "ENDED",
          startTime: at(3, 9, 0, 0),
          endTime: at(3, 10, 30, 0),
        },
      ],
      "conferenceRecords/rec-oneoff": [],
      "conferenceRecords/rec-old": [],
    },
    entries: {
      [T("rec-mid", "t-01")]: [
        entry(
          "rec-mid",
          "t-01",
          "e-1",
          "p-1",
          at(4, 14, 2, 11, 250),
          at(4, 14, 2, 14, 900),
          "Okay, let's start with the feed outage.",
        ),
        entry(
          "rec-mid",
          "t-01",
          "e-2",
          "p-1",
          at(4, 14, 2, 15),
          at(4, 14, 2, 18),
          "Sam, what happened?",
        ),
        entry(
          "rec-mid",
          "t-01",
          "e-3",
          "p-2",
          at(4, 14, 2, 20),
          at(4, 14, 2, 26),
          "It came back around noon.",
        ),
        entry(
          "rec-mid",
          "t-01",
          "e-4",
          "p-2",
          at(4, 14, 2, 27),
          at(4, 14, 2, 31),
          "The parser choked on a new field, budget too.",
        ),
        entry("rec-mid", "t-01", "e-5", "p-3", at(4, 14, 3, 0), at(4, 14, 3, 4), "Which field?"),
        entry(
          "rec-mid",
          "t-01",
          "e-6",
          "p-1",
          at(4, 14, 3, 10),
          at(4, 14, 3, 15),
          "Let's look at the budget after.",
        ),
      ],
      [T("rec-mid", "t-02")]: [
        entry(
          "rec-mid",
          "t-02",
          "e-1",
          "p-4",
          at(4, 14, 41, 0),
          at(4, 14, 41, 5),
          "Sorry, joining by phone.",
        ),
        entry("rec-mid", "t-02", "e-2", "p-9", at(4, 14, 42, 0), at(4, 14, 42, 3), "Welcome."),
      ],
      [T("rec-new", "t-live")]: [
        entry(
          "rec-new",
          "t-live",
          "e-1",
          "p-1",
          at(7, 14, 1, 5),
          at(7, 14, 1, 9),
          "We're live now.",
        ),
        entry(
          "rec-new",
          "t-live",
          "e-2",
          "p-2",
          at(7, 14, 1, 12),
          at(7, 14, 1, 15),
          "I can hear you.",
        ),
      ],
      [T("rec-long", "t-long")]: longEntries(450),
    },
    participants: {
      // Newest join first, as participants.list orders them.
      "conferenceRecords/rec-mid": [
        {
          name: P("rec-mid", "p-4"),
          earliestStartTime: at(4, 14, 40, 50),
          latestEndTime: at(4, 14, 53, 0),
          phoneUser: { displayName: "+1 ***-***-0199" },
        },
        {
          name: P("rec-mid", "p-3"),
          earliestStartTime: at(4, 14, 2, 50),
          latestEndTime: at(4, 14, 53, 50),
          anonymousUser: { displayName: "Sam Okafor" },
        },
        {
          name: P("rec-mid", "p-2"),
          earliestStartTime: at(4, 14, 1, 55),
          latestEndTime: at(4, 14, 53, 55),
          signedinUser: { user: "users/202", displayName: "Sam Okafor" },
        },
        {
          name: P("rec-mid", "p-1"),
          earliestStartTime: at(4, 14, 1, 40),
          latestEndTime: at(4, 14, 53, 55),
          signedinUser: { user: "users/101", displayName: "Alex Rivera" },
        },
      ],
      "conferenceRecords/rec-new": [
        {
          name: P("rec-new", "p-2"),
          earliestStartTime: at(7, 14, 0, 40),
          signedinUser: { user: "users/202", displayName: "Sam Okafor" },
        },
        {
          name: P("rec-new", "p-1"),
          earliestStartTime: at(7, 14, 0, 12),
          signedinUser: { user: "users/101", displayName: "Alex Rivera" },
        },
      ],
      "conferenceRecords/rec-long": [
        {
          name: P("rec-long", "p-b"),
          earliestStartTime: at(3, 8, 59, 30),
          latestEndTime: at(3, 10, 30, 0),
          signedinUser: { user: "users/302", displayName: "Jordan Lee" },
        },
        {
          name: P("rec-long", "p-a"),
          earliestStartTime: at(3, 8, 59, 0),
          latestEndTime: at(3, 10, 30, 0),
          signedinUser: { user: "users/301", displayName: "Casey Park" },
        },
      ],
      "conferenceRecords/rec-oneoff": [],
      "conferenceRecords/rec-old": [],
    },
    sessions: {
      [P("rec-mid", "p-1")]: [
        {
          name: `${P("rec-mid", "p-1")}/participantSessions/s-1`,
          startTime: at(4, 14, 1, 40),
          endTime: at(4, 14, 20, 0),
        },
        {
          name: `${P("rec-mid", "p-1")}/participantSessions/s-2`,
          startTime: at(4, 14, 25, 0),
          endTime: at(4, 14, 53, 55),
        },
      ],
      [P("rec-mid", "p-2")]: [
        {
          name: `${P("rec-mid", "p-2")}/participantSessions/s-1`,
          startTime: at(4, 14, 1, 55),
          endTime: at(4, 14, 53, 55),
        },
      ],
      [P("rec-mid", "p-3")]: [],
      [P("rec-mid", "p-4")]: [
        {
          name: `${P("rec-mid", "p-4")}/participantSessions/s-1`,
          startTime: at(4, 14, 40, 50),
          endTime: at(4, 14, 53, 0),
        },
      ],
      [P("rec-new", "p-1")]: [
        { name: `${P("rec-new", "p-1")}/participantSessions/s-1`, startTime: at(7, 14, 0, 12) },
      ],
      [P("rec-new", "p-2")]: [
        { name: `${P("rec-new", "p-2")}/participantSessions/s-1`, startTime: at(7, 14, 0, 40) },
      ],
    },
    recordings: {
      "conferenceRecords/rec-mid": [
        {
          name: "conferenceRecords/rec-mid/recordings/rc-1",
          state: "FILE_GENERATED",
          startTime: at(4, 14, 2, 0),
          endTime: at(4, 14, 53, 0),
          driveDestination: {
            file: "drive-file-789",
            exportUri: "https://drive.google.com/file/d/drive-file-789/view",
          },
        },
      ],
      "conferenceRecords/rec-new": [
        {
          name: "conferenceRecords/rec-new/recordings/rc-2",
          state: "STARTED",
          startTime: at(7, 14, 1, 0),
        },
      ],
    },
  };
}

/** A googleapis-shaped error, as gaxios throws it. */
export function apiError(code: number, message: string, reason?: string): Error {
  const err = new Error(message) as Error & {
    code: number;
    response: { status: number; data: { error: Record<string, unknown> } };
  };
  err.code = code;
  err.response = {
    status: code,
    data: { error: { code, message, ...(reason ? { errors: [{ reason }] } : {}) } },
  };
  return err;
}

export interface Call {
  method: string;
  params: Record<string, unknown>;
}

function page<T>(items: T[], pageSize: unknown, pageToken: unknown, max: number, dflt: number) {
  const size = Math.min(typeof pageSize === "number" ? pageSize : dflt, max);
  const offset = typeof pageToken === "string" ? Number(pageToken) : 0;
  const slice = items.slice(offset, offset + size);
  const next = offset + size < items.length ? String(offset + size) : undefined;
  return { slice, next };
}

/**
 * A stand-in for the googleapis Meet client over a fixture world: the methods
 * the commands call, paging with upstream's documented maximums, and a call
 * log so tests can assert the requests built.
 */
export function fakeMeet(w: MeetWorld, failures: Record<string, Error> = {}) {
  const calls: Call[] = [];
  const call = (method: string, params: Record<string, unknown>): void => {
    calls.push({ method, params });
    const failure = failures[method];
    if (failure) throw failure;
  };
  const notFound = (what: string): Error =>
    apiError(404, `Requested entity was not found: ${what}`);

  const codeOfSpace = (space: string | null | undefined): string | undefined =>
    w.spaces.find((s) => s.name === space)?.meetingCode ?? undefined;

  const client = {
    conferenceRecords: {
      async list(params: { filter?: string; pageSize?: number; pageToken?: string }) {
        call("conferenceRecords.list", params);
        let items = w.records;
        const code = /space\.meeting_code = "([^"]+)"/.exec(params.filter ?? "")?.[1];
        if (code) items = items.filter((r) => codeOfSpace(r.space) === code);
        const ge = /start_time>="([^"]+)"/.exec(params.filter ?? "")?.[1];
        if (ge) items = items.filter((r) => Date.parse(r.startTime ?? "") >= Date.parse(ge));
        const le = /start_time<="([^"]+)"/.exec(params.filter ?? "")?.[1];
        if (le) items = items.filter((r) => Date.parse(r.startTime ?? "") <= Date.parse(le));
        if ((params.filter ?? "").includes("end_time IS NULL"))
          items = items.filter((r) => !r.endTime);
        const { slice, next } = page(items, params.pageSize, params.pageToken, 100, 25);
        return { data: { conferenceRecords: slice, ...(next ? { nextPageToken: next } : {}) } };
      },
      async get(params: { name: string }) {
        call("conferenceRecords.get", params);
        const r = w.records.find((x) => x.name === params.name);
        if (!r) throw notFound(params.name);
        return { data: r };
      },
      transcripts: {
        async list(params: { parent: string; pageSize?: number; pageToken?: string }) {
          call("transcripts.list", params);
          const items = w.transcripts[params.parent];
          if (!items) throw notFound(params.parent);
          const { slice, next } = page(items, params.pageSize, params.pageToken, 100, 10);
          return { data: { transcripts: slice, ...(next ? { nextPageToken: next } : {}) } };
        },
        entries: {
          async list(params: { parent: string; pageSize?: number; pageToken?: string }) {
            call("entries.list", params);
            const items = w.entries[params.parent] ?? [];
            const { slice, next } = page(items, params.pageSize, params.pageToken, 100, 10);
            return { data: { transcriptEntries: slice, ...(next ? { nextPageToken: next } : {}) } };
          },
        },
      },
      participants: {
        async list(params: { parent: string; pageSize?: number; pageToken?: string }) {
          call("participants.list", params);
          const items = w.participants[params.parent] ?? [];
          const { slice, next } = page(items, params.pageSize, params.pageToken, 250, 100);
          return { data: { participants: slice, ...(next ? { nextPageToken: next } : {}) } };
        },
        participantSessions: {
          async list(params: { parent: string; pageSize?: number; pageToken?: string }) {
            call("participantSessions.list", params);
            const items = w.sessions[params.parent] ?? [];
            const { slice, next } = page(items, params.pageSize, params.pageToken, 250, 100);
            return {
              data: { participantSessions: slice, ...(next ? { nextPageToken: next } : {}) },
            };
          },
        },
      },
      recordings: {
        async list(params: { parent: string; pageSize?: number; pageToken?: string }) {
          call("recordings.list", params);
          const items = w.recordings[params.parent] ?? [];
          const { slice, next } = page(items, params.pageSize, params.pageToken, 100, 10);
          return { data: { recordings: slice, ...(next ? { nextPageToken: next } : {}) } };
        },
      },
    },
    spaces: {
      async get(params: { name: string }) {
        call("spaces.get", params);
        const s = w.spaces.find((x) => x.name === params.name);
        if (!s) throw notFound(params.name);
        return { data: s };
      },
    },
  };
  return { client, calls };
}

/**
 * Point XDG_CONFIG_HOME at an empty temp dir for the duration of a test, so
 * nothing reads (or lists the accounts of) the machine's real config.
 * Returns the restore function.
 */
export function isolateConfig(): () => void {
  const prev = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = mkdtempSync(join(tmpdir(), "gws-axi-meet-"));
  return () => {
    if (prev === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = prev;
  };
}
