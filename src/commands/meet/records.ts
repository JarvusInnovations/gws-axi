import { AxiError } from "axi-sdk-js";
import { meetClient } from "../../google/client.js";
import { field, joinBlocks, renderHelp, renderList, renderObject } from "../../output/index.js";
import { resolveWindow } from "../calendar/dateish.js";
import { extraArgumentError, parseArgs, parseChoices, parseLimit } from "../../util/flags.js";
import { listRecordings } from "./recordings.js";
import {
  bareId,
  checkMeetScope,
  eventMeeting,
  inPool,
  listParticipants,
  listTranscripts,
  localTime,
  meetError,
  normalizeCode,
  rangeEcho,
  recordDuration,
  retryingMeet,
  spaceCode,
  VISIBILITY_NOTE,
  visibilityHelp,
  type ConferenceRecord,
  type Meet,
  type Transcript,
} from "./shared.js";

export const RECORDS_HELP = `usage: gws-axi meet records [flags]
flags[9]:
  --since <when>       Only conferences that started at/after this time. A
                       date-only value opens at that day's local midnight.
  --until <when>       Only conferences that started before this time. A
                       date-only value closes at the END of that day. Both
                       take tokens: now, today, yesterday, -Nd, -Nw, -Nh.
  --code <code>        Only this meeting code (abc-mnop-xyz) or Meet URL
  --event <id>         Only the meeting of this Calendar event (its Meet
                       link); a recurring meeting lists every occurrence
  --calendar <id>      Calendar holding --event (default: primary)
  --live               Only conferences still in progress
  --limit <n>          Max records (default: 10, max: 100)
  --fields <list>      Extra columns, comma-separated: end, recording,
                       participants, space (each costs a call per row)
  --account <email>    Account override when 2+ are configured
examples:
  gws-axi meet records
  gws-axi meet records --since -7d
  gws-axi meet records --code abc-mnop-xyz
  gws-axi meet records --event 4f9t2k1x
  gws-axi meet records --live
output:
  records[N]{id,code,start,duration,transcript}, newest first. transcript is
  the latest transcript's state: started (running — partial), ended (final,
  Docs file not yet generated), file_generated, or none.
notes:
  Meet lists ONLY conferences this account organized — not meetings you
  merely attended — and keeps them 30 days after they end.
  Read one with \`gws-axi meet transcript <id>\`.
`;

const COMMAND = "meet records";
const USAGE = "Usage: gws-axi meet records [--since <when>] [--code <code> | --event <id>]";
const FIELD_CHOICES = ["end", "recording", "participants", "space"] as const;
type OptionalField = (typeof FIELD_CHOICES)[number];

export interface RecordsFlags {
  since?: string;
  until?: string;
  code?: string;
  event?: string;
  calendar: string;
  live: boolean;
  limit: number;
  fields: OptionalField[];
}

export function parseRecordsFlags(args: string[], now: Date = new Date()): RecordsFlags {
  const parsed = parseArgs(
    args,
    {
      value: ["--since", "--until", "--code", "--event", "--calendar", "--limit", "--fields"],
      boolean: ["--live"],
      hints: {
        "--from": "Use --since / --until for the start-time window",
        "--to": "Use --since / --until for the start-time window",
      },
    },
    COMMAND,
  );
  if (parsed.positionals.length > 0) {
    const code = normalizeCode(parsed.positionals[0]);
    throw code
      ? new AxiError(`Pass the meeting code with --code: --code ${code}`, "VALIDATION_ERROR", [
          USAGE,
        ])
      : extraArgumentError(parsed, parsed.positionals, USAGE);
  }
  const rawCode = parsed.values["--code"];
  const event = parsed.values["--event"];
  if (rawCode !== undefined && event !== undefined) {
    throw new AxiError("Use --code or --event, not both", "VALIDATION_ERROR", [USAGE]);
  }
  if (parsed.values["--calendar"] !== undefined && event === undefined) {
    throw new AxiError("--calendar applies only with --event", "VALIDATION_ERROR", [USAGE]);
  }
  let code: string | undefined;
  if (rawCode !== undefined) {
    code = normalizeCode(rawCode);
    if (!code) {
      throw new AxiError(`Not a meeting code or Meet URL: ${rawCode}`, "VALIDATION_ERROR", [
        "A meeting code looks like abc-mnop-xyz",
      ]);
    }
  }
  const window = resolveWindow(
    { from: parsed.values["--since"], to: parsed.values["--until"] },
    { flagNames: { from: "--since", to: "--until" }, shortcuts: false, now },
  );
  return {
    ...(window.from ? { since: window.from } : {}),
    ...(window.to ? { until: window.to } : {}),
    ...(code ? { code } : {}),
    ...(event !== undefined ? { event } : {}),
    calendar: parsed.values["--calendar"] ?? "primary",
    live: parsed.booleans.has("--live"),
    limit: parseLimit(parsed.values["--limit"], { fallback: 10, max: 100 }, COMMAND),
    fields: parseChoices("--fields", parsed.values["--fields"], FIELD_CHOICES),
  };
}

/**
 * The `conferenceRecords.list` filter. The documented comparison operators
 * are `>=` and `<=`, so the exclusive upper edge of a half-open window is
 * sent as "at or before the millisecond before it".
 */
export function buildRecordsFilter(opts: {
  code?: string;
  since?: string;
  until?: string;
  live?: boolean;
}): string | undefined {
  const clauses: string[] = [];
  if (opts.code) clauses.push(`space.meeting_code = "${opts.code}"`);
  if (opts.since) clauses.push(`start_time>="${new Date(opts.since).toISOString()}"`);
  if (opts.until) {
    clauses.push(`start_time<="${new Date(Date.parse(opts.until) - 1).toISOString()}"`);
  }
  if (opts.live) clauses.push("end_time IS NULL");
  return clauses.length > 0 ? clauses.join(" AND ") : undefined;
}

/** `none`, the latest transcript's state, or `ended (2)` when there are several. */
export function transcriptSummary(transcripts: Transcript[]): string {
  if (transcripts.length === 0) return "none";
  const latest = transcripts[transcripts.length - 1];
  const state = (latest.state ?? "").toLowerCase() || "unknown";
  return transcripts.length > 1 ? `${state} (${transcripts.length})` : state;
}

/** A per-row lookup that failed renders `unknown (<CODE>)`, never `none`. */
async function orUnknown(fn: () => Promise<string>): Promise<string> {
  try {
    return await fn();
  } catch (err) {
    return `unknown (${(err as AxiError).code ?? "ERROR"})`;
  }
}

export interface RecordRow {
  id: string;
  code: string;
  start: string;
  duration: string;
  transcript: string;
  end: string;
  recording: string;
  participants: string;
  space: string;
}

export async function enrichRecords(
  api: Meet,
  account: string,
  records: ConferenceRecord[],
  opts: { code?: string; fields: OptionalField[] },
): Promise<RecordRow[]> {
  const codes = new Map<string, Promise<string | undefined>>();
  const codeOf = (space: string): Promise<string | undefined> => {
    let p = codes.get(space);
    if (!p) {
      p = spaceCode(api, space);
      codes.set(space, p);
    }
    return p;
  };
  return inPool(records, async (r) => {
    const name = r.name ?? "";
    const [transcript, code, recording, participants] = await Promise.all([
      orUnknown(async () => transcriptSummary(await listTranscripts(api, account, name))),
      opts.code
        ? Promise.resolve(opts.code)
        : r.space
          ? codeOf(r.space).then((c) => c ?? "unknown")
          : Promise.resolve("unknown"),
      opts.fields.includes("recording")
        ? orUnknown(async () => {
            const list = await listRecordings(api, account, name);
            return list.length === 0
              ? "none"
              : (list[list.length - 1].state ?? "").toLowerCase() || "unknown";
          })
        : Promise.resolve(""),
      opts.fields.includes("participants")
        ? orUnknown(async () => String((await listParticipants(api, account, name)).length))
        : Promise.resolve(""),
    ]);
    return {
      id: bareId(name),
      code,
      start: localTime(r.startTime),
      duration: recordDuration(r),
      transcript,
      end: r.endTime ? localTime(r.endTime) : "in progress",
      recording,
      participants,
      space: bareId(r.space),
    };
  });
}

export async function meetRecordsCommand(account: string, args: string[]): Promise<string> {
  const flags = parseRecordsFlags(args);
  checkMeetScope(account);
  const api = await meetClient(account);
  let code = flags.code;
  if (flags.event !== undefined) {
    code = (await eventMeeting(account, flags.event, flags.calendar)).code;
  }
  const filter = buildRecordsFilter({
    code,
    since: flags.since,
    until: flags.until,
    live: flags.live,
  });
  const records: ConferenceRecord[] = [];
  let pageToken: string | undefined;
  try {
    do {
      const res = await retryingMeet(() =>
        api.conferenceRecords.list({
          ...(filter ? { filter } : {}),
          pageSize: Math.min(100, flags.limit),
          pageToken,
        }),
      );
      records.push(...(res.data.conferenceRecords ?? []));
      pageToken = res.data.nextPageToken ?? undefined;
    } while (pageToken && records.length < flags.limit);
  } catch (err) {
    throw meetError(err, { account, operation: "meet.conferenceRecords.list" });
  }
  const more = Boolean(pageToken) || records.length > flags.limit;
  const shown = records.slice(0, flags.limit);
  const rows = await enrichRecords(api, account, shown, { code, fields: flags.fields });
  return renderRecords(account, { ...flags, ...(code ? { code } : {}) }, rows, more);
}

export function renderRecords(
  account: string,
  flags: RecordsFlags,
  rows: RecordRow[],
  more: boolean,
): string {
  const header: Record<string, unknown> = { account };
  if (flags.code) header.code = flags.code;
  if (flags.event) header.event = flags.event;
  const blocks: string[] = [renderObject(header)];
  const summary: Record<string, unknown> = {};
  if (rows.length > 0) summary.count = more ? `${rows.length} (more exist)` : `${rows.length}`;
  if (flags.since || flags.until) summary.range = rangeEcho(flags.since, flags.until);
  if (flags.live) summary.filter = "in progress only";
  if (Object.keys(summary).length > 0) blocks.push(renderObject(summary));

  if (rows.length === 0) {
    const scope = [
      flags.code ? `for meeting ${flags.code}` : "",
      flags.live ? "in progress" : "",
      flags.since || flags.until ? "in the given range" : "",
    ]
      .filter(Boolean)
      .join(", ");
    blocks.push(
      renderObject({
        records: `no conference records visible to ${account}${scope ? ` ${scope}` : ""}`,
      }),
    );
    blocks.push(renderObject({ note: VISIBILITY_NOTE }));
    const help = [...visibilityHelp(account)];
    if (flags.since || flags.until || flags.live || flags.code) {
      help.unshift(
        "Run `gws-axi meet records` with no filters to see every record this account can list",
      );
    }
    blocks.push(renderHelp(help));
    return joinBlocks(...blocks);
  }

  const schema = [field("id")];
  if (!flags.code) schema.push(field("code"));
  schema.push(field("start"), field("duration"), field("transcript"));
  for (const f of flags.fields) schema.push(field(f));
  blocks.push(renderList("records", rows as unknown as Array<Record<string, unknown>>, schema));

  const help: string[] = [];
  const first = rows[0];
  help.push(`Run \`gws-axi meet transcript ${first.id}\` to read the newest one's transcript`);
  if (rows.some((r) => r.transcript.startsWith("started"))) {
    help.push(
      "transcript `started` = transcription is running and what exists is partial; `ended` = final, Docs file not generated yet",
    );
  }
  help.push(`Run \`gws-axi meet participants ${first.id}\` to see who attended`);
  if (more) {
    const oldest = rows[rows.length - 1].start;
    const keep = [
      flags.event ? `--event ${flags.event}` : flags.code ? `--code ${flags.code}` : "",
      flags.event && flags.calendar !== "primary" ? `--calendar ${flags.calendar}` : "",
      flags.since ? `--since ${localTime(flags.since)}` : "",
      flags.live ? "--live" : "",
    ].filter(Boolean);
    help.push(
      `Run \`gws-axi meet records ${[...keep, `--until ${oldest}`].join(" ")}\` for older records (or raise --limit)`,
    );
  }
  help.push("Only conferences this account organized are listed, for 30 days after they end");
  blocks.push(renderHelp(help));
  return joinBlocks(...blocks);
}
