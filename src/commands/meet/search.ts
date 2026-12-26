import { AxiError } from "axi-sdk-js";
import { meetClient } from "../../google/client.js";
import { field, joinBlocks, renderHelp, renderList, renderObject } from "../../output/index.js";
import { parseArgs, parseLimit } from "../../util/flags.js";
import { passages, queryWords, windowLines } from "./lines.js";
import {
  checkMeetScope,
  localClock,
  localDay,
  meetingHeader,
  parseMeetingRef,
  rangeEcho,
  resolveMeetingTarget,
  utcOffsetLabel,
  type MeetingTarget,
} from "./shared.js";
import { LIVE_STATUS, loadTranscript, meetingWindow, type LoadedTranscript } from "./transcript.js";

export const SEARCH_HELP = `usage: gws-axi meet search <meeting> <text…> [flags]
       gws-axi meet search --event <id> <text…> [flags]
args[2]:
  <meeting>            A conference record id, meeting code, or Meet URL
  <text…>              Words that must all appear in one transcript entry
                       (case-insensitive, any order)
flags[8]:
  --event <id>         A Calendar event with a Google Meet link, instead of
                       <meeting>
  --calendar <id>      Calendar holding --event (default: primary)
  --speaker <name>     Only hits spoken by someone whose name contains this
  --context <n>        Entries shown before and after each hit (default: 2,
                       max: 20)
  --since <when>       Only entries starting at/after this time (a clock time
                       on the meeting's day, a datetime, or a token)
  --until <when>       Only entries starting before this time
  --limit <n>          Max hits (default: 20, max: 200)
  --account <email>    Account override when 2+ are configured
examples:
  gws-axi meet search abc-mnop-xyz budget
  gws-axi meet search r-6c21 parser field --context 4
  gws-axi meet search --event 4f9t2k1x deadline --speaker sam
output:
  lines[N]{time,speaker,text,hit}: each hit (hit = ✓) with its surrounding
  entries, in transcript order. Overlapping passages merge.
notes:
  Searches the structured transcript entries of one conference: every
  transcript of it, merged. Read more around a hit with
  \`gws-axi meet transcript <record> --since <time> --until <time> --times\`.
`;

const COMMAND = "meet search";
const USAGE =
  "Usage: gws-axi meet search <record-id | meeting-code | Meet URL> <text…> | --event <id> <text…>";

export interface SearchFlags {
  target: MeetingTarget;
  words: string[];
  query: string;
  speaker?: string;
  context: number;
  since?: string;
  until?: string;
  limit: number;
}

export function parseSearchFlags(args: string[]): SearchFlags {
  const parsed = parseArgs(
    args,
    {
      value: ["--event", "--calendar", "--speaker", "--context", "--since", "--until", "--limit"],
    },
    COMMAND,
  );
  const event = parsed.values["--event"];
  const positionals = [...parsed.positionals];
  const meeting = event === undefined ? positionals.shift() : undefined;
  if (event === undefined && meeting !== undefined) {
    // Validate the address early so a missing meeting reads as one.
    parseMeetingRef(meeting, USAGE);
  }
  const query = positionals.join(" ").trim();
  const words = queryWords(query);
  if (words.length === 0) {
    throw new AxiError("Missing search text", "VALIDATION_ERROR", [
      USAGE,
      "To read the whole transcript, run `gws-axi meet transcript <meeting>`",
    ]);
  }
  const contextRaw = parsed.values["--context"];
  let context = 2;
  if (contextRaw !== undefined) {
    const n = Number(contextRaw);
    if (!Number.isInteger(n) || n < 0) {
      throw new AxiError(
        `--context expects a whole number, got: ${contextRaw}`,
        "VALIDATION_ERROR",
        [USAGE],
      );
    }
    context = Math.min(n, 20);
  }
  return {
    target: resolveMeetingTarget(
      { positional: meeting, event, calendar: parsed.values["--calendar"] },
      USAGE,
    ),
    words,
    query,
    ...(parsed.values["--speaker"] ? { speaker: parsed.values["--speaker"] } : {}),
    context,
    since: parsed.values["--since"],
    until: parsed.values["--until"],
    limit: parseLimit(parsed.values["--limit"], { fallback: 20, max: 200 }, COMMAND),
  };
}

export async function meetSearchCommand(account: string, args: string[]): Promise<string> {
  const flags = parseSearchFlags(args);
  checkMeetScope(account);
  const api = await meetClient(account);
  const loaded = await loadTranscript(api, account, flags.target);
  return renderSearch(account, flags, loaded);
}

export function renderSearch(
  account: string,
  flags: SearchFlags,
  loaded: LoadedTranscript,
  now: Date = new Date(),
): string {
  const { ctx, transcripts, live } = loaded;
  const recordStart = ctx.record.startTime ?? "";
  const meeting = meetingHeader(ctx);
  const blocks: string[] = [renderObject({ account }), renderObject(meeting.header)];
  if (meeting.others) {
    blocks.push(
      renderList("other_records", meeting.others, [field("id"), field("start"), field("duration")]),
    );
  }
  const help: string[] = [];
  const notes = [...meeting.notes];
  const rec = ctx.recordId;

  if (transcripts.length === 0) {
    blocks.push(
      renderObject({ transcripts: "none — transcription was not turned on for this conference" }),
    );
    if (notes.length) blocks.push(renderObject({ note: notes.join(" ") }));
    blocks.push(
      renderHelp([`Run \`gws-axi meet participants ${rec}\` to see who attended`, ...meeting.help]),
    );
    return joinBlocks(...blocks);
  }

  const window = meetingWindow(flags.since, flags.until, recordStart, now);
  const lines = windowLines(loaded.lines, window.since, window.until);
  const speaker = flags.speaker?.toLowerCase();
  const allHits: number[] = [];
  lines.forEach((l, i) => {
    const text = l.text.toLowerCase();
    if (!flags.words.every((w) => text.includes(w))) return;
    if (speaker && !l.speaker.label.toLowerCase().includes(speaker)) return;
    allHits.push(i);
  });
  const hits = allHits.slice(0, flags.limit);
  const groups = passages(lines.length, hits, flags.context);

  const summary: Record<string, unknown> = {};
  if (live) summary.status = LIVE_STATUS;
  if (window.since || window.until) summary.range = rangeEcho(window.since, window.until);
  summary.hits =
    allHits.length > hits.length
      ? `${hits.length} of ${allHits.length} (more matched; raise --limit)`
      : `${hits.length} in ${groups.length} passage${groups.length === 1 ? "" : "s"}`;
  if (hits.length > 0)
    summary.times = `local, ${localDay(recordStart)}, ${utcOffsetLabel(recordStart)}`;
  blocks.push(renderObject(summary));

  if (hits.length === 0) {
    blocks.push(
      renderObject({
        lines: `no entries matched "${flags.query}"${speaker ? ` from a speaker matching "${flags.speaker}"` : ""} (${lines.length} entries searched)`,
      }),
    );
  } else {
    const rows: Array<Record<string, string>> = [];
    for (const g of groups) {
      for (let i = g.from; i <= g.to; i++) {
        const l = lines[i];
        rows.push({
          time: localClock(l.start, recordStart),
          speaker: l.speaker.label,
          text: l.text,
          hit: g.hits.has(i) ? "✓" : "",
        });
      }
    }
    blocks.push(
      renderList("lines", rows, [field("time"), field("speaker"), field("text"), field("hit")]),
    );
    const first = lines[hits[0]];
    const t = Date.parse(first.start);
    const lo = localClock(new Date(t - 2 * 60_000).toISOString(), recordStart);
    const hi = localClock(new Date(t + 3 * 60_000).toISOString(), recordStart);
    const clockOnly = (v: string): boolean => !v.includes(" ");
    if (clockOnly(lo) && clockOnly(hi)) {
      help.push(
        `Run \`gws-axi meet transcript ${rec} --since ${lo} --until ${hi} --times\` to read around the first hit`,
      );
    }
  }
  if (loaded.namesNote) notes.push(loaded.namesNote);
  if (notes.length) blocks.push(renderObject({ note: notes.join(" ") }));
  help.push(`Run \`gws-axi meet transcript ${rec}\` to read the whole transcript`);
  help.push(...meeting.help);
  blocks.push(renderHelp(help));
  return joinBlocks(...blocks);
}
