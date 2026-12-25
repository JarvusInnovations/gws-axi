import { existsSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AxiError } from "axi-sdk-js";
import { meetClient } from "../../google/client.js";
import { field, joinBlocks, renderHelp, renderList, renderObject } from "../../output/index.js";
import { toLocalOffsetISO } from "../calendar/dateish.js";
import {
  expandPath,
  parseExportRequest,
  writeExport,
  type ExportRequest,
} from "../../util/export.js";
import { extraArgumentError, parseArgs, parseLimit } from "../../util/flags.js";
import {
  buildLines,
  cursorOf,
  findCursor,
  mergeTurns,
  renderMarkdown,
  speakerRows,
  windowLines,
  type Line,
} from "./lines.js";
import {
  bareId,
  checkMeetScope,
  formatDuration,
  inPool,
  listEntries,
  listParticipants,
  listTranscripts,
  localClock,
  localDay,
  localISOms,
  localTime,
  meetingContext,
  meetingHeader,
  parseMeetingRange,
  rangeEcho,
  resolveMeetingTarget,
  SpeakerBook,
  utcOffsetLabel,
  type Meet,
  type MeetingContext,
  type MeetingTarget,
  type Transcript,
} from "./shared.js";

export const TRANSCRIPT_HELP = `usage: gws-axi meet transcript <meeting> [flags]
       gws-axi meet transcript --event <id> [flags]
args[1]:
  <meeting>            A conference record id (from \`meet records\`), a meeting
                       code (abc-mnop-xyz), or a Meet URL. A code names every
                       time that meeting was held; the latest is read.
flags[13]:
  --event <id>         A Calendar event with a Google Meet link, instead of
                       <meeting>. A one-off event (or one instance of a
                       series) reads the record nearest its time.
  --calendar <id>      Calendar holding --event (default: primary)
  --transcript <id>    Only this transcript (default: every transcript of the
                       conference, merged in time order)
  --since <when>       Only entries starting at/after this time. Takes a clock
                       time on the meeting's day (14:05), a datetime, or a
                       token (now, -1h).
  --until <when>       Only entries starting before this time (same forms)
  --after <entry>      Only entries after this one: the last_entry value a
                       previous call printed. Pages a long transcript, and
                       follows a meeting in progress.
  --times              Add each turn's local start time (HH:MM:SS)
  --raw                One row per entry, unmerged, with start and end to the
                       millisecond
  --limit <n>          Max rows (default: 200)
  --full               No row cap
  --out <path>         Write the whole transcript as Markdown (with times) to
                       a file or directory, and print only a summary
  --json-out[=<path>]  Also write every entry as JSON (upstream timestamps
                       verbatim); bare = a file in the temp dir
  --account <email>    Account override when 2+ are configured
examples:
  gws-axi meet transcript abc-mnop-xyz
  gws-axi meet transcript --event 4f9t2k1x --times
  gws-axi meet transcript r-6c21 --since 14:05 --until 14:20 --times
  gws-axi meet transcript abc-mnop-xyz --after t-01/e-117
  gws-axi meet transcript r-6c21 --out ./notes/
output:
  A record header (id, code, start, end, expires), a
  transcripts[N]{id,state,start,doc} legend, then turns[N]{speaker,text} (consecutive entries by one speaker
  merged), a speakers[N]{participant,name,kind,words} legend, and last_entry.
notes:
  Only conferences this account organized are visible, for 30 days after
  they end. A transcript exists only if someone turned on transcription.
  While transcription is running the result is partial and says so; call
  again with --after <last_entry> for what was said since.
  Guests who are not signed in appear under the name they typed; phone
  participants as a redacted number.
`;

const COMMAND = "meet transcript";
const USAGE = "Usage: gws-axi meet transcript <record-id | meeting-code | Meet URL> | --event <id>";
const DEFAULT_LIMIT = 200;

export interface TranscriptFlags {
  target: MeetingTarget;
  transcript?: string;
  since?: string;
  until?: string;
  after?: string;
  times: boolean;
  raw: boolean;
  limit: number;
  full: boolean;
  out?: string;
  exportReq?: ExportRequest;
}

export function parseTranscriptFlags(args: string[]): TranscriptFlags {
  const parsed = parseArgs(
    args,
    {
      value: [
        "--event",
        "--calendar",
        "--transcript",
        "--since",
        "--until",
        "--after",
        "--limit",
        "--out",
      ],
      boolean: ["--times", "--raw", "--full"],
      optional: ["--json-out"],
      hints: {
        "--format":
          "Name the file instead: --out <path> for Markdown, --json-out[=<path>] for JSON",
        "--speaker":
          "Filter by speaker with `gws-axi meet search <meeting> <text> --speaker <name>`",
      },
    },
    COMMAND,
  );
  if (parsed.positionals.length > 1) {
    throw extraArgumentError(parsed, parsed.positionals.slice(1), USAGE);
  }
  const exportReq = parseExportRequest(parsed);
  const out = parsed.values["--out"];
  if (out !== undefined && exportReq) {
    throw new AxiError("Use --out or --json-out, not both", "VALIDATION_ERROR", [
      "Run the command once per file",
    ]);
  }
  const raw = parsed.booleans.has("--raw");
  const times = parsed.booleans.has("--times");
  if (raw && times) {
    throw new AxiError(
      "--raw already shows each entry's start and end; drop --times",
      "VALIDATION_ERROR",
      [USAGE],
    );
  }
  return {
    target: resolveMeetingTarget(
      {
        positional: parsed.positionals[0],
        event: parsed.values["--event"],
        calendar: parsed.values["--calendar"],
      },
      USAGE,
    ),
    transcript: parsed.values["--transcript"] ? bareId(parsed.values["--transcript"]) : undefined,
    since: parsed.values["--since"],
    until: parsed.values["--until"],
    after: parsed.values["--after"],
    times,
    raw,
    limit: parseLimit(
      parsed.values["--limit"],
      { fallback: DEFAULT_LIMIT, max: 1_000_000 },
      COMMAND,
    ),
    full: parsed.booleans.has("--full"),
    ...(out !== undefined ? { out } : {}),
    ...(exportReq ? { exportReq } : {}),
  };
}

/** Resolve `--since`/`--until` inside one conference, refusing an empty window. */
export function meetingWindow(
  since: string | undefined,
  until: string | undefined,
  conferenceStart: string,
  now: Date = new Date(),
): { since?: string; until?: string } {
  const lo =
    since !== undefined ? parseMeetingRange(since, "from", conferenceStart, now) : undefined;
  const hi = until !== undefined ? parseMeetingRange(until, "to", conferenceStart, now) : undefined;
  if (lo !== undefined && hi !== undefined && Date.parse(lo) >= Date.parse(hi)) {
    throw new AxiError(
      `Empty time range: --since ${toLocalOffsetISO(lo)} is not before --until ${toLocalOffsetISO(hi)}`,
      "VALIDATION_ERROR",
      ["Clock times resolve on the day the conference started; pass a later --until"],
    );
  }
  return { ...(lo ? { since: lo } : {}), ...(hi ? { until: hi } : {}) };
}

export interface LoadedTranscript {
  ctx: MeetingContext;
  /** Every transcript of the record, oldest first. */
  transcripts: Transcript[];
  /** The transcripts read (all, or the one --transcript named). */
  selected: Transcript[];
  lines: Line[];
  book: SpeakerBook;
  /** Transcription still running, or the conference not ended. */
  live: boolean;
  /** Set when speaker names could not be read. */
  namesNote?: string;
}

/** Fetch a conference's transcripts, entries and participants. */
export async function loadTranscript(
  api: Meet,
  account: string,
  target: MeetingTarget,
  transcriptId?: string,
): Promise<LoadedTranscript> {
  const ctx = await meetingContext(api, account, target);
  const transcripts = await listTranscripts(api, account, ctx.recordName);
  let selected = transcripts;
  if (transcriptId) {
    selected = transcripts.filter((t) => bareId(t.name) === transcriptId);
    if (selected.length === 0) {
      throw new AxiError(
        `No transcript ${transcriptId} in conference record ${ctx.recordId}`,
        "TRANSCRIPT_NOT_FOUND",
        [
          transcripts.length > 0
            ? `Transcripts of this record: ${transcripts.map((t) => bareId(t.name)).join(", ")}`
            : "This conference has no transcript",
          `Run \`gws-axi meet transcript ${ctx.recordId}\` to read every transcript merged`,
        ],
      );
    }
  }
  let book = new SpeakerBook([]);
  let namesNote: string | undefined;
  const [entries] = await Promise.all([
    inPool(selected, (t) => listEntries(api, account, t.name ?? ""), 4),
    selected.length > 0
      ? listParticipants(api, account, ctx.recordName).then(
          (ps) => {
            book = new SpeakerBook(ps);
          },
          (err: unknown) => {
            const e = err as AxiError;
            namesNote = `Speaker names unavailable (${e.code ?? "ERROR"}: ${String(e.message ?? err).slice(0, 160)}); speakers show as participant ids.`;
          },
        )
      : Promise.resolve(),
  ]);
  const lines = buildLines(
    selected.map((transcript, i) => ({ transcript, entries: entries[i] })),
    book,
  );
  const live =
    selected.some((t) => t.state === "STARTED") || (selected.length > 0 && !ctx.record.endTime);
  return { ctx, transcripts, selected, lines, book, live, ...(namesNote ? { namesNote } : {}) };
}

export function transcriptState(t: Transcript): string {
  return (t.state ?? "").toLowerCase() || "unknown";
}

export function transcriptRows(transcripts: Transcript[]): Array<Record<string, string>> {
  return transcripts.map((t) => ({
    id: bareId(t.name),
    state: transcriptState(t),
    start: localTime(t.startTime),
    doc: t.docsDestination?.document ?? "",
  }));
}

export const LIVE_STATUS = "live — transcription is still running; this is what exists so far";

/** `--out <path>`: a directory gets `<code>-<record>.md`. */
export function resolveOutPath(out: string, code: string, recordId: string): string {
  const path = expandPath(out);
  if (out.endsWith("/") || (existsSync(path) && statSync(path).isDirectory())) {
    return join(path, `${code || "meet"}-${recordId}.md`);
  }
  return path;
}

const JSON_COLUMNS = [
  "transcript",
  "entry",
  "start",
  "end",
  "participant",
  "speaker",
  "kind",
  "language",
  "text",
] as const;

export function jsonRows(lines: Line[]): Array<Record<string, string>> {
  return lines.map((l) => ({
    transcript: l.transcript,
    entry: l.entry,
    start: l.start,
    end: l.end,
    participant: l.participant,
    speaker: l.speaker.label,
    kind: l.speaker.kind,
    language: l.language,
    text: l.text,
  }));
}

function span(lines: Line[], dayOf: string): string {
  if (lines.length === 0) return "no entries";
  const first = lines[0].start;
  const last = lines[lines.length - 1].end || lines[lines.length - 1].start;
  return `${localClock(first, dayOf)} → ${localClock(last, dayOf)}, ${formatDuration(Date.parse(last) - Date.parse(first))}`;
}

export async function meetTranscriptCommand(account: string, args: string[]): Promise<string> {
  const flags = parseTranscriptFlags(args);
  checkMeetScope(account);
  const api = await meetClient(account);
  const loaded = await loadTranscript(api, account, flags.target, flags.transcript);
  return renderTranscript(account, flags, loaded);
}

/** Everything after the fetch — separated so it is testable from fixtures. */
export function renderTranscript(
  account: string,
  flags: TranscriptFlags,
  loaded: LoadedTranscript,
  now: Date = new Date(),
): string {
  const { ctx, transcripts, selected, live } = loaded;
  const recordStart = ctx.record.startTime ?? "";
  const meeting = meetingHeader(
    ctx,
    ctx.record.expireTime ? { expires: localTime(ctx.record.expireTime) } : {},
  );
  const blocks: string[] = [renderObject({ account }), renderObject(meeting.header)];
  if (meeting.others) {
    blocks.push(
      renderList("other_records", meeting.others, [field("id"), field("start"), field("duration")]),
    );
  }
  const notes = [...meeting.notes];
  const help: string[] = [];
  const rec = ctx.recordId;

  if (transcripts.length === 0) {
    blocks.push(
      renderObject({ transcripts: "none — transcription was not turned on for this conference" }),
    );
    if (notes.length) blocks.push(renderObject({ note: notes.join(" ") }));
    help.push(
      `Run \`gws-axi meet recordings ${rec}\` to check for a recording`,
      `Run \`gws-axi meet participants ${rec}\` to see who attended`,
      ...meeting.help,
    );
    blocks.push(renderHelp(help));
    return joinBlocks(...blocks);
  }

  blocks.push(
    renderList("transcripts", transcriptRows(transcripts), [
      field("id"),
      field("state"),
      field("start"),
      field("doc"),
    ]),
  );

  const window = meetingWindow(flags.since, flags.until, recordStart, now);
  let lines = windowLines(loaded.lines, window.since, window.until);
  if (flags.after) {
    const index = findCursor(loaded.lines, flags.after);
    const afterStart = new Set(loaded.lines.slice(index + 1).map((l) => l.name));
    lines = lines.filter((l) => afterStart.has(l.name));
  }

  const turns = mergeTurns(lines);
  const unitRows = flags.raw ? lines.length : turns.length;
  const cap = flags.full || flags.out ? Infinity : flags.limit;
  const capped = unitRows > cap;
  const shownTurns = flags.raw ? [] : turns.slice(0, cap);
  const shownLines = flags.raw ? lines.slice(0, cap) : shownTurns.flatMap((t) => t.lines);
  const listName = flags.raw ? "entries" : "turns";
  const unit = flags.raw ? "entries" : "turns";

  const summary: Record<string, unknown> = {};
  if (live) summary.status = LIVE_STATUS;
  if (window.since || window.until) summary.range = rangeEcho(window.since, window.until);
  if (flags.after) summary.after = flags.after;
  const rendered = flags.out ? lines : shownLines;
  if (rendered.length > 0) {
    summary.count = flags.raw
      ? `${shownLines.length} of ${lines.length} entries`
      : `${flags.out ? turns.length : shownTurns.length} of ${turns.length} turns (${lines.length} entries)`;
  }
  if (loaded.book.unresolved() > 0) summary.unresolved = loaded.book.unresolved();
  if (flags.times && rendered.length > 0) {
    summary.times = `local, ${localDay(recordStart)}, ${utcOffsetLabel(recordStart)}`;
  }
  const last = rendered[rendered.length - 1];
  if (last) summary.last_entry = cursorOf(last);
  if (Object.keys(summary).length > 0) blocks.push(renderObject(summary));

  // Empty selections: say which kind of nothing this is.
  if (lines.length === 0) {
    let message: string;
    if (flags.after) message = `no new entries after ${flags.after}`;
    else if (loaded.lines.length === 0 && live) message = "no entries yet";
    else if (window.since || window.until) message = "no entries in the given range";
    else message = "no transcript entries";
    blocks.push(renderObject({ [listName]: message }));
    if (loaded.lines.length === 0 && live) {
      notes.push(
        "Transcription is running but the API has served no entries yet. Google does not document whether entries are readable before transcription ends; call again shortly.",
      );
    }
    if (loaded.namesNote) notes.push(loaded.namesNote);
    if (notes.length) blocks.push(renderObject({ note: notes.join(" ") }));
    if (flags.after || live) {
      help.push(
        `Run \`gws-axi meet transcript ${rec}${flags.after ? ` --after ${flags.after}` : ""}\` again for entries that arrive later`,
      );
    }
    for (const t of selected) {
      if (t.docsDestination?.document) {
        help.push(
          `Run \`gws-axi docs read ${t.docsDestination.document}\` for the Docs transcript`,
        );
      }
    }
    help.push(...meeting.help);
    blocks.push(renderHelp(help));
    return joinBlocks(...blocks);
  }

  // The rows, or the file.
  if (flags.out) {
    const path = resolveOutPath(flags.out, ctx.code, rec);
    const md = renderMarkdown(
      {
        code: ctx.code,
        record: rec,
        start: recordStart,
        end: ctx.record.endTime ?? "",
        transcripts: transcriptRows(selected).map((t) => ({
          id: t.id,
          state: t.state,
          doc: t.doc,
        })),
        live,
        ...(window.since || window.until ? { range: rangeEcho(window.since, window.until) } : {}),
        ...(flags.after ? { after: flags.after } : {}),
      },
      turns,
      lines,
    );
    try {
      writeFileSync(path, md);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      throw new AxiError(
        `Could not write ${path}: ${code === "ENOENT" ? "its directory does not exist" : (code ?? String(err))}`,
        "EXPORT_WRITE_FAILED",
        ["Create the directory first, or pass a path you can write"],
      );
    }
    blocks.push(
      renderObject({
        saved: `${path} (${turns.length} turns, ${lines.length} entries, ${span(lines, recordStart)})`,
      }),
    );
  } else if (flags.raw) {
    blocks.push(
      renderList(
        "entries",
        shownLines.map((l) => ({
          entry: cursorOf(l),
          start: localISOms(l.start),
          end: localISOms(l.end),
          speaker: l.speaker.label,
          text: l.text,
        })),
        [field("entry"), field("start"), field("end"), field("speaker"), field("text")],
      ),
    );
  } else {
    const schema = flags.times
      ? [field("time"), field("speaker"), field("text")]
      : [field("speaker"), field("text")];
    blocks.push(
      renderList(
        "turns",
        shownTurns.map((t) => ({
          time: localClock(t.start, recordStart),
          speaker: t.speaker.label,
          text: t.text,
        })),
        schema,
      ),
    );
  }

  blocks.push(
    renderList("speakers", speakerRows(rendered), [
      field("participant"),
      field("name"),
      field("kind"),
      field("words"),
    ]),
  );

  if (flags.exportReq) {
    const rows = jsonRows(lines);
    const outcome = writeExport(
      flags.exportReq,
      "meet-transcript",
      `${JSON.stringify({ record: rec, code: ctx.code, columns: JSON_COLUMNS, rows })}\n`,
      { rows: rows.length, cols: JSON_COLUMNS.length },
    );
    if (outcome.ok) {
      blocks.push(
        renderObject({
          wrote: outcome.wrote,
          columns: JSON_COLUMNS.map((c) => `${c}:string`).join(", "),
        }),
      );
    } else {
      process.exitCode = 1;
      blocks.push(renderObject({ export_error: outcome.error }));
    }
    help.push(outcome.helpLine);
  }

  if (loaded.namesNote) notes.push(loaded.namesNote);
  if (loaded.book.unresolved() > 0) {
    notes.push("Some speakers were not in the participant list and show as participants/<id>.");
  }
  if (notes.length) blocks.push(renderObject({ note: notes.join(" ") }));

  const cursor = last ? cursorOf(last) : "";
  if (capped) {
    help.push(
      `Run \`gws-axi meet transcript ${rec} --after ${cursor}${flags.raw ? " --raw" : flags.times ? " --times" : ""}\` for the next ${flags.limit} ${unit} (or --full, or --out <path> for all of it in a file)`,
    );
  } else if (live) {
    help.push(
      `Run \`gws-axi meet transcript ${rec} --after ${cursor}${flags.times ? " --times" : ""}\` for what was said since`,
    );
  }
  for (const t of selected) {
    if (t.docsDestination?.document) {
      help.push(`Run \`gws-axi docs read ${t.docsDestination.document}\` for the Docs transcript`);
    }
  }
  if (!flags.times && !flags.raw && !flags.out) {
    help.push(
      `Add \`--times\` for each turn's start time, or \`--raw\` for every entry to the millisecond`,
    );
  }
  help.push(`Run \`gws-axi meet search ${rec} <words>\` to find where something was said`);
  help.push(...meeting.help);
  blocks.push(renderHelp(help));
  return joinBlocks(...blocks);
}
