import { AxiError } from "axi-sdk-js";
import type { calendar_v3, meet_v2 } from "googleapis";
import { isJoinedInstall, listAccounts, readSetupState } from "../../config.js";
import { SERVICE_SCOPES } from "../../auth/scopes.js";
import { calendarClient, translateGoogleError } from "../../google/client.js";
import { readTokens } from "../../google/tokens.js";
import { extractConference } from "../calendar/conference.js";
import { parseRangeFlag, toLocalOffsetISO, type RangeEdge } from "../calendar/dateish.js";

/**
 * Pieces every meet read shares (specs/commands/meet-read.md): addressing a
 * meeting, the scope pre-check, classifying Meet's failures, choosing one
 * conference record among several, naming speakers, and the time formats.
 */

export type Meet = meet_v2.Meet;
export type ConferenceRecord = meet_v2.Schema$ConferenceRecord;
export type Participant = meet_v2.Schema$Participant;
export type Transcript = meet_v2.Schema$Transcript;
export type TranscriptEntry = meet_v2.Schema$TranscriptEntry;
export type Recording = meet_v2.Schema$Recording;

// ── Addressing ────────────────────────────────────────────────────────

/** A meeting code: three, four and three lowercase letters. */
export const CODE_RE = /^[a-z]{3}-[a-z]{4}-[a-z]{3}$/;

export type MeetingRef = { kind: "record"; id: string } | { kind: "code"; code: string };

export type MeetingTarget = MeetingRef | { kind: "event"; eventId: string; calendar: string };

/** The code in a Meet URL (`https://meet.google.com/abc-mnop-xyz?…`), if any. */
export function codeFromUrl(url: string): string | undefined {
  const m = /meet\.google\.com\/([a-z]{3}-[a-z]{4}-[a-z]{3})(?![a-z-])/i.exec(url);
  return m ? m[1].toLowerCase() : undefined;
}

/** Normalize a meeting code or Meet URL; undefined when it is neither. */
export function normalizeCode(raw: string): string | undefined {
  const v = raw.trim();
  if (CODE_RE.test(v.toLowerCase())) return v.toLowerCase();
  return codeFromUrl(v);
}

/** The bare id from a resource name: `conferenceRecords/abc` → `abc`. */
export function bareId(name: string | null | undefined): string {
  return (name ?? "").split("/").pop() ?? "";
}

/** Parse a positional `<meeting>`: a record id or name, a meeting code, or a Meet URL. */
export function parseMeetingRef(raw: string, usage: string): MeetingRef {
  const value = raw.trim();
  const code = normalizeCode(value);
  if (code) return { kind: "code", code };
  const id = value.startsWith("conferenceRecords/")
    ? value.slice("conferenceRecords/".length)
    : value;
  if (!id || id.includes("/") || /\s/.test(id) || id.includes("://")) {
    throw new AxiError(
      `Not a conference record id, meeting code or Meet URL: ${raw}`,
      "VALIDATION_ERROR",
      [
        usage,
        "A meeting code looks like abc-mnop-xyz; a record id comes from `gws-axi meet records`",
      ],
    );
  }
  return { kind: "record", id };
}

/** The meeting a command was pointed at: one positional, or `--event` (+ `--calendar`). */
export function resolveMeetingTarget(
  input: { positional?: string; event?: string; calendar?: string },
  usage: string,
): MeetingTarget {
  if (input.calendar !== undefined && input.event === undefined) {
    throw new AxiError("--calendar applies only with --event", "VALIDATION_ERROR", [usage]);
  }
  if (input.positional !== undefined && input.event !== undefined) {
    throw new AxiError(
      "Name the meeting once: a record id, code or URL, or --event — not both",
      "VALIDATION_ERROR",
      [usage],
    );
  }
  if (input.event !== undefined) {
    return { kind: "event", eventId: input.event, calendar: input.calendar ?? "primary" };
  }
  if (input.positional === undefined) {
    throw new AxiError(
      "Missing meeting: a record id, meeting code, Meet URL, or --event",
      "VALIDATION_ERROR",
      [usage, "Run `gws-axi meet records` to list conference records"],
    );
  }
  return parseMeetingRef(input.positional, usage);
}

// ── Scope and errors ──────────────────────────────────────────────────

export const MEET_SCOPE = SERVICE_SCOPES.meet;

function joined(): boolean {
  try {
    return isJoinedInstall(readSetupState());
  } catch {
    return false;
  }
}

/** The re-consent steps, in the order they must run. */
export function reconsentSuggestions(account: string): string[] {
  return [
    joined()
      ? "If Meet calls then fail with API_NOT_ENABLED, ask whoever distributed your gws-axi credentials to enable meet.googleapis.com on the shared project"
      : "Run `gws-axi auth setup` first — it enables the Google Meet API on your project if it is missing, and keeps your accounts signed in",
    `Run \`gws-axi auth login --account ${account} --no-wait\` to re-consent with the Meet scope, then \`gws-axi auth login --account ${account} --wait\` in a separate turn`,
  ];
}

/**
 * Fail closed, before any network call, when the stored grant can't read
 * Meet: accounts that signed in before the service existed lack the scope.
 * No stored tokens at all is left to the client, whose error says to sign in.
 */
export function checkMeetScope(
  account: string,
  read: (email: string) => { scope?: string } | null = readTokens,
): void {
  const tokens = read(account);
  if (!tokens) return;
  const granted = (tokens.scope ?? "").split(" ").filter(Boolean);
  if (granted.includes(MEET_SCOPE)) return;
  throw new AxiError(
    `${account} has not granted Google Meet access (meetings.space.readonly) — it signed in before gws-axi read Meet`,
    "SCOPE_MISSING",
    reconsentSuggestions(account),
  );
}

function errorShape(err: unknown): { status: number; message: string; reason: string } {
  const shape = err as {
    code?: number;
    message?: string;
    response?: {
      status?: number;
      data?: { error?: { code?: number; message?: string; errors?: Array<{ reason?: string }> } };
    };
  };
  const apiError = shape.response?.data?.error;
  return {
    status:
      apiError?.code ?? (typeof shape.code === "number" ? shape.code : shape.response?.status) ?? 0,
    message: apiError?.message ?? shape.message ?? "",
    reason: apiError?.errors?.[0]?.reason ?? "",
  };
}

/** Why a meeting may be invisible — the organizer rule and retention, stated once. */
export const VISIBILITY_NOTE =
  "Meet lists only conferences this account organized, and keeps conference records and transcript entries 30 days after a conference ends. A transcript exists only if someone turned on transcription.";

/** Next steps for a meeting this account can't see. */
export function visibilityHelp(account: string): string[] {
  const others = listAccounts().filter((a) => a !== account);
  const help: string[] = [];
  if (others.length > 0) {
    help.push(
      `If another of your accounts organized it, add \`--account <email>\` (also signed in: ${others.join(", ")})`,
    );
  } else {
    help.push(
      "If someone else organized it, only their account can list it; ask them for the transcript",
    );
  }
  help.push(
    "The organizer's Drive gets a Docs transcript once generated, often shared with attendees: run `gws-axi drive search Transcript`",
  );
  return help;
}

/**
 * Translate a Meet API failure. Meet's own conditions are classified first:
 * a 404, or a 403 that is neither scope nor API, on a record the caller named
 * is "not found or not visible" — the organizer rule is the common cause.
 */
export function meetError(
  err: unknown,
  context: { account: string; operation: string; record?: string },
): AxiError {
  if (err instanceof AxiError) return err;
  const { account, operation, record } = context;
  const { status, message, reason } = errorShape(err);
  const scopeOrApi =
    reason === "insufficientPermissions" ||
    reason === "ACCESS_TOKEN_SCOPE_INSUFFICIENT" ||
    reason === "accessNotConfigured" ||
    /insufficient[\w\s]*\bscopes?\b|has not been used|not enabled|API is disabled/i.test(message);
  if (record && (status === 404 || (status === 403 && !scopeOrApi))) {
    return new AxiError(
      `Conference record ${record} not found, expired, or not visible to ${account}. ${VISIBILITY_NOTE}`,
      "RECORD_NOT_FOUND",
      [
        "Run `gws-axi meet records` to list the conferences this account can see",
        ...visibilityHelp(account),
      ],
    );
  }
  const translated = translateGoogleError(err, { account, operation });
  if (translated.code === "SCOPE_MISSING") {
    return new AxiError(translated.message, "SCOPE_MISSING", reconsentSuggestions(account));
  }
  return translated;
}

/**
 * Retry a Meet call that was rate limited, and rethrow anything else as it
 * came, so `meetError` still sees the detail it classifies on.
 */
export async function retryingMeet<T>(fn: () => Promise<T>): Promise<T> {
  const delays = [1000, 2000, 4000];
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (err) {
      if (errorShape(err).status !== 429 || attempt >= delays.length) throw err;
      await new Promise((resolve) => setTimeout(resolve, delays[attempt]));
    }
  }
}

/** Run up to `limit` workers at once over `items`, keeping order. */
export async function inPool<T, R>(
  items: T[],
  worker: (item: T) => Promise<R>,
  limit = 8,
): Promise<R[]> {
  const results: R[] = Array.from({ length: items.length });
  let next = 0;
  const run = async (): Promise<void> => {
    while (next < items.length) {
      const index = next++;
      results[index] = await worker(items[index]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, run));
  return results;
}

// ── Fetching ──────────────────────────────────────────────────────────

/** Every transcript of a record, oldest first. */
export async function listTranscripts(
  api: Meet,
  account: string,
  record: string,
): Promise<Transcript[]> {
  const out: Transcript[] = [];
  let pageToken: string | undefined;
  try {
    do {
      const res = await retryingMeet(() =>
        api.conferenceRecords.transcripts.list({ parent: record, pageSize: 100, pageToken }),
      );
      out.push(...(res.data.transcripts ?? []));
      pageToken = res.data.nextPageToken ?? undefined;
    } while (pageToken);
  } catch (err) {
    throw meetError(err, {
      account,
      operation: "meet.conferenceRecords.transcripts.list",
      record: bareId(record),
    });
  }
  return out.sort(byStart);
}

/** Every entry of one transcript, in upstream order (start time ascending). */
export async function listEntries(
  api: Meet,
  account: string,
  transcript: string,
): Promise<TranscriptEntry[]> {
  const out: TranscriptEntry[] = [];
  let pageToken: string | undefined;
  try {
    do {
      const res = await retryingMeet(() =>
        api.conferenceRecords.transcripts.entries.list({
          parent: transcript,
          pageSize: 100,
          pageToken,
        }),
      );
      out.push(...(res.data.transcriptEntries ?? []));
      pageToken = res.data.nextPageToken ?? undefined;
    } while (pageToken);
  } catch (err) {
    throw meetError(err, {
      account,
      operation: "meet.conferenceRecords.transcripts.entries.list",
    });
  }
  return out;
}

/** Every participant of a record. */
export async function listParticipants(
  api: Meet,
  account: string,
  record: string,
): Promise<Participant[]> {
  const out: Participant[] = [];
  let pageToken: string | undefined;
  try {
    do {
      const res = await retryingMeet(() =>
        api.conferenceRecords.participants.list({ parent: record, pageSize: 250, pageToken }),
      );
      out.push(...(res.data.participants ?? []));
      pageToken = res.data.nextPageToken ?? undefined;
    } while (pageToken);
  } catch (err) {
    throw meetError(err, {
      account,
      operation: "meet.conferenceRecords.participants.list",
      record: bareId(record),
    });
  }
  return out;
}

export function byStart(
  a: { startTime?: string | null },
  b: { startTime?: string | null },
): number {
  return Date.parse(a.startTime ?? "") - Date.parse(b.startTime ?? "");
}

// ── Choosing a record ─────────────────────────────────────────────────

export interface EventWindow {
  start: string;
  end: string;
}

export interface RecordChoice {
  record: ConferenceRecord;
  /** Newest first, excluding `record`. */
  others: ConferenceRecord[];
  chosen: string;
  note?: string;
}

const HOUR = 3_600_000;

/**
 * One record among a code's (or event's) several. A single-occurrence event
 * prefers the latest record that started within an hour of its window; else
 * the latest. Records come newest first.
 */
export function chooseRecord(records: ConferenceRecord[], window?: EventWindow): RecordChoice {
  const sorted = [...records].sort((a, b) => byStart(b, a));
  let pick = sorted[0];
  let chosen = sorted.length === 1 ? "only record" : `latest of ${sorted.length}`;
  let note: string | undefined;
  if (window) {
    const lo = Date.parse(window.start) - HOUR;
    const hi = Date.parse(window.end) + HOUR;
    const near = sorted.find((r) => {
      const t = Date.parse(r.startTime ?? "");
      return t >= lo && t < hi;
    });
    if (near) {
      pick = near;
      chosen = sorted.length === 1 ? "only record" : "nearest the event";
    } else {
      note = `No conference record started within an hour of the event (${toLocalOffsetISO(window.start)}); showing the latest record of this meeting code instead.`;
    }
  }
  return {
    record: pick,
    others: sorted.filter((r) => r !== pick),
    chosen,
    ...(note ? { note } : {}),
  };
}

export interface EventMeeting {
  code: string;
  /** Set when the event is a single occurrence with timed start and end. */
  window?: EventWindow;
}

/** Resolve a Calendar event to its Meet code, through `calendar get`'s join-link chain. */
export async function eventMeeting(
  account: string,
  eventId: string,
  calendar: string,
): Promise<EventMeeting> {
  const api = await calendarClient(account);
  let event: calendar_v3.Schema$Event;
  try {
    event = (await api.events.get({ calendarId: calendar, eventId })).data;
  } catch (err) {
    const translated = translateGoogleError(err, { account, operation: "calendar.events.get" });
    if (translated.code === "NOT_FOUND") {
      throw new AxiError(
        `Event '${eventId}' not found in calendar '${calendar}'`,
        "EVENT_NOT_FOUND",
        [
          `Verify the event ID with \`gws-axi calendar events --calendar ${calendar}\``,
          calendar === "primary"
            ? "The event may be on a different calendar — add --calendar <id>"
            : "Or try --calendar primary",
        ],
      );
    }
    throw translated;
  }
  const conference = extractConference(event);
  const code = conference?.joinUrl ? codeFromUrl(conference.joinUrl) : undefined;
  if (!code) {
    throw new AxiError(
      conference?.provider && conference.provider !== "Google Meet"
        ? `Event '${eventId}' is a ${conference.provider} meeting, not Google Meet`
        : `Event '${eventId}' has no Google Meet link`,
      "NOT_A_MEET_EVENT",
      [`Run \`gws-axi calendar get ${eventId} --calendar ${calendar}\` to see its conferencing`],
    );
  }
  const start = event.start?.dateTime;
  const end = event.end?.dateTime;
  const single = !(event.recurrence && event.recurrence.length > 0);
  return { code, ...(single && start && end ? { window: { start, end } } : {}) };
}

/** Every conference record of a meeting code, newest first (upstream order). */
export async function recordsForCode(
  api: Meet,
  account: string,
  code: string,
  limit = 100,
): Promise<ConferenceRecord[]> {
  const out: ConferenceRecord[] = [];
  let pageToken: string | undefined;
  try {
    do {
      const res = await retryingMeet(() =>
        api.conferenceRecords.list({
          filter: `space.meeting_code = "${code}"`,
          pageSize: Math.min(100, limit),
          pageToken,
        }),
      );
      out.push(...(res.data.conferenceRecords ?? []));
      pageToken = res.data.nextPageToken ?? undefined;
    } while (pageToken && out.length < limit);
  } catch (err) {
    throw meetError(err, { account, operation: "meet.conferenceRecords.list" });
  }
  return out;
}

export interface ResolvedMeeting extends RecordChoice {
  code?: string;
  eventId?: string;
}

/** The one conference record a `<meeting>` names, with the others and why this one. */
export async function resolveMeeting(
  api: Meet,
  account: string,
  target: MeetingTarget,
): Promise<ResolvedMeeting> {
  if (target.kind === "record") {
    const name = `conferenceRecords/${target.id}`;
    try {
      const res = await retryingMeet(() => api.conferenceRecords.get({ name }));
      return { record: res.data, others: [], chosen: "named" };
    } catch (err) {
      throw meetError(err, { account, operation: "meet.conferenceRecords.get", record: target.id });
    }
  }
  let code: string;
  let window: EventWindow | undefined;
  let eventId: string | undefined;
  if (target.kind === "event") {
    const meeting = await eventMeeting(account, target.eventId, target.calendar);
    code = meeting.code;
    window = meeting.window;
    eventId = target.eventId;
  } else {
    code = target.code;
  }
  const records = await recordsForCode(api, account, code);
  if (records.length === 0) {
    throw new AxiError(
      `No conference record for meeting ${code}${eventId ? ` (event ${eventId})` : ""} is visible to ${account}. ${VISIBILITY_NOTE}`,
      "RECORD_NOT_FOUND",
      [
        "Run `gws-axi meet records` to list the conferences this account can see",
        ...visibilityHelp(account),
      ],
    );
  }
  return { ...chooseRecord(records, window), code, ...(eventId ? { eventId } : {}) };
}

/** The meeting code of a space, best-effort: a code is decoration. */
export async function spaceCode(api: Meet, space: string): Promise<string | undefined> {
  try {
    const res = await retryingMeet(() => api.spaces.get({ name: space }));
    return res.data.meetingCode ?? undefined;
  } catch {
    return undefined;
  }
}

// ── People ────────────────────────────────────────────────────────────

export type ParticipantKind = "signed_in" | "anonymous" | "phone" | "unknown";

export function participantKind(p: Participant): ParticipantKind {
  if (p.signedinUser) return "signed_in";
  if (p.anonymousUser) return "anonymous";
  if (p.phoneUser) return "phone";
  return "unknown";
}

function displayName(p: Participant): string {
  return (
    p.signedinUser?.displayName ??
    p.anonymousUser?.displayName ??
    p.phoneUser?.displayName ??
    ""
  ).trim();
}

export interface Speaker {
  /** Bare participant id. */
  id: string;
  /** The label rows carry: the display name, numbered when two share it. */
  label: string;
  kind: ParticipantKind;
  /** The signed-in user's `users/{id}`, when there is one. */
  user?: string;
  joined?: string;
}

/**
 * Names for a record's participants. Same-named participants are numbered in
 * order of first join, so a row's label is never ambiguous; anyone missing
 * from the list renders as `participants/<id>` and is counted unresolved.
 */
export class SpeakerBook {
  private readonly byName = new Map<string, Speaker>();
  private readonly missing = new Set<string>();

  constructor(participants: Participant[]) {
    const sorted = [...participants].sort(
      (a, b) => Date.parse(a.earliestStartTime ?? "") - Date.parse(b.earliestStartTime ?? ""),
    );
    const counts = new Map<string, number>();
    for (const p of sorted) {
      const n = displayName(p);
      if (n) counts.set(n, (counts.get(n) ?? 0) + 1);
    }
    const seen = new Map<string, number>();
    for (const p of sorted) {
      const id = bareId(p.name);
      const n = displayName(p);
      let label = n || `participants/${id}`;
      if (n && (counts.get(n) ?? 0) > 1) {
        const k = (seen.get(n) ?? 0) + 1;
        seen.set(n, k);
        label = `${n} (${k})`;
      }
      this.byName.set(p.name ?? "", {
        id,
        label,
        kind: participantKind(p),
        ...(p.signedinUser?.user ? { user: p.signedinUser.user } : {}),
        ...(p.earliestStartTime ? { joined: p.earliestStartTime } : {}),
      });
    }
  }

  /** The speaker behind a participant resource name. */
  speaker(name: string | null | undefined): Speaker {
    const key = name ?? "";
    const known = this.byName.get(key);
    if (known) return known;
    const id = bareId(key);
    this.missing.add(key);
    return { id, label: `participants/${id}`, kind: "unknown" };
  }

  /** Every known speaker, in order of first join. */
  all(): Speaker[] {
    return [...this.byName.values()];
  }

  unresolved(): number {
    return this.missing.size;
  }
}

// ── Time ──────────────────────────────────────────────────────────────

/** `1h 04m`, `52m`, `<1m`. */
export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 60_000) return "<1m";
  const minutes = Math.floor(ms / 60_000);
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return h > 0 ? `${h}h ${String(m).padStart(2, "0")}m` : `${m}m`;
}

/** A record's duration, or `in progress` while it has no end. */
export function recordDuration(record: ConferenceRecord): string {
  if (!record.endTime) return "in progress";
  return formatDuration(Date.parse(record.endTime) - Date.parse(record.startTime ?? ""));
}

export function localTime(iso: string | null | undefined): string {
  return iso ? toLocalOffsetISO(iso) : "";
}

const pad = (n: number, w = 2): string => String(n).padStart(w, "0");

function localDate(d: Date): string {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** Local offset of an instant as `UTC-05:00`. */
export function utcOffsetLabel(iso: string): string {
  const d = new Date(iso);
  const off = -d.getTimezoneOffset();
  const sign = off >= 0 ? "+" : "-";
  const abs = Math.abs(off);
  return `UTC${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}

/** Local calendar date of an instant, `YYYY-MM-DD`. */
export function localDay(iso: string): string {
  return localDate(new Date(iso));
}

/**
 * Local wall-clock `HH:MM:SS`; prefixed with the date when it falls on a
 * later local day than `dayOf` (a meeting that runs past midnight).
 */
export function localClock(iso: string | null | undefined, dayOf?: string): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const clock = `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  if (dayOf && localDate(d) !== localDay(dayOf)) return `${localDate(d)} ${clock}`;
  return clock;
}

/** Local-offset ISO with milliseconds — the highest resolution a JS Date holds. */
export function localISOms(iso: string | null | undefined): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const base = toLocalOffsetISO(iso);
  // Insert .mmm before the offset (base ends in ±HH:MM).
  return `${base.slice(0, 19)}.${pad(d.getMilliseconds(), 3)}${base.slice(19)}`;
}

const CLOCK_RE = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/;

/**
 * A range-flag value inside one conference: a bare clock time resolves on the
 * local day the conference started; anything else is an ordinary range flag
 * (specs/api/conventions.md § Time ranges).
 */
export function parseMeetingRange(
  value: string,
  edge: RangeEdge,
  conferenceStart: string,
  now: Date = new Date(),
): string {
  const m = CLOCK_RE.exec(value.trim());
  if (m) {
    const [h, min, s] = [Number(m[1]), Number(m[2]), Number(m[3] ?? "0")];
    if (h > 23 || min > 59 || s > 59) {
      throw new AxiError(`Not a clock time: ${value}`, "VALIDATION_ERROR", [
        "Use HH:MM or HH:MM:SS, 24-hour (e.g. 14:05)",
      ]);
    }
    const day = new Date(conferenceStart);
    return new Date(day.getFullYear(), day.getMonth(), day.getDate(), h, min, s, 0).toISOString();
  }
  return parseRangeFlag(value, edge, now);
}

/** The `range:` echo. */
export function rangeEcho(since: string | undefined, until: string | undefined): string {
  return `${since ? toLocalOffsetISO(since) : "(any)"} → ${until ? toLocalOffsetISO(until) : "(any)"}`;
}

/** The header object for one record: id, code, start, end (or `in progress`). */
export function recordHeader(
  record: ConferenceRecord,
  code: string | undefined,
  extra: Record<string, string> = {},
): Record<string, string> {
  return {
    id: bareId(record.name),
    code: code ?? "",
    start: localTime(record.startTime),
    end: record.endTime ? localTime(record.endTime) : "in progress",
    ...extra,
  };
}

/** The `other_records` legend rows (up to five) and the help line pointing at them. */
export function otherRecordsBlock(others: ConferenceRecord[]): {
  rows: Array<Record<string, string>>;
  more: number;
} {
  const rows = others.slice(0, 5).map((r) => ({
    id: bareId(r.name),
    start: localTime(r.startTime),
    duration: recordDuration(r),
  }));
  return { rows, more: Math.max(0, others.length - rows.length) };
}

// ── The header every single-meeting read shares ───────────────────────

export interface MeetingContext extends ResolvedMeeting {
  /** The meeting code, from the address or looked up from the space ("" when unknown). */
  code: string;
  recordName: string;
  recordId: string;
}

/** Resolve a `<meeting>` and fill in its code. */
export async function meetingContext(
  api: Meet,
  account: string,
  target: MeetingTarget,
): Promise<MeetingContext> {
  const resolved = await resolveMeeting(api, account, target);
  const code =
    resolved.code ??
    (resolved.record.space ? await spaceCode(api, resolved.record.space) : undefined);
  return {
    ...resolved,
    code: code ?? "",
    recordName: resolved.record.name ?? "",
    recordId: bareId(resolved.record.name),
  };
}

/**
 * The record header, `chosen`, `event`, and `other_records` blocks, plus the
 * help line naming another record — rendered by the caller.
 */
export function meetingHeader(
  ctx: MeetingContext,
  extra: Record<string, string> = {},
): {
  header: Record<string, unknown>;
  others?: Array<Record<string, string>>;
  help: string[];
  notes: string[];
} {
  const header: Record<string, unknown> = { record: recordHeader(ctx.record, ctx.code, extra) };
  if (ctx.eventId) header.event = ctx.eventId;
  if (ctx.chosen !== "named" && ctx.chosen !== "only record") header.chosen = ctx.chosen;
  const help: string[] = [];
  const notes = ctx.note ? [ctx.note] : [];
  if (ctx.others.length === 0) return { header, help, notes };
  const { rows, more } = otherRecordsBlock(ctx.others);
  help.push(
    `This meeting code has ${ctx.others.length + 1} conference records; pass a record id from other_records to read another${more > 0 ? ` (${more} older not listed: \`gws-axi meet records --code ${ctx.code}\`)` : ""}`,
  );
  return { header, others: rows, help, notes };
}
