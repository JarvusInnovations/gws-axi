import { AxiError } from "axi-sdk-js";
import {
  bareId,
  localClock,
  localTime,
  type Speaker,
  type SpeakerBook,
  type Transcript,
  type TranscriptEntry,
  utcOffsetLabel,
} from "./shared.js";

/**
 * Transcript entries as lines and turns — the pure half of `meet transcript`
 * and `meet search` (specs/commands/meet-read.md), testable without a client.
 */

export interface Line {
  /** Bare transcript id. */
  transcript: string;
  /** Bare entry id. */
  entry: string;
  /** The entry's full resource name. */
  name: string;
  start: string;
  end: string;
  /** The participant resource name, as upstream sent it. */
  participant: string;
  speaker: Speaker;
  text: string;
  language: string;
}

export interface Turn {
  speaker: Speaker;
  start: string;
  end: string;
  text: string;
  lines: Line[];
}

/** `<transcript>/<entry>` — the cursor `last_entry` prints and `--after` takes. */
export function cursorOf(line: Line): string {
  return `${line.transcript}/${line.entry}`;
}

/**
 * Every entry of the given transcripts as one timeline, ordered by start time
 * (ties keep transcript, then upstream, order).
 */
export function buildLines(
  sources: Array<{ transcript: Transcript; entries: TranscriptEntry[] }>,
  book: SpeakerBook,
): Line[] {
  const lines: Array<Line & { seq: number }> = [];
  let seq = 0;
  for (const { transcript, entries } of sources) {
    for (const e of entries) {
      lines.push({
        transcript: bareId(transcript.name),
        entry: bareId(e.name),
        name: e.name ?? "",
        start: e.startTime ?? "",
        end: e.endTime ?? "",
        participant: e.participant ?? "",
        speaker: book.speaker(e.participant),
        text: (e.text ?? "").trim(),
        language: e.languageCode ?? "",
        seq: seq++,
      });
    }
  }
  lines.sort((a, b) => Date.parse(a.start) - Date.parse(b.start) || a.seq - b.seq);
  return lines.map(({ seq: _seq, ...line }) => line);
}

/**
 * Index of the entry `--after` names: `<transcript>/<entry>`, a full entry
 * resource name, or a bare entry id.
 */
export function findCursor(lines: Line[], after: string): number {
  const value = after.trim();
  let transcript: string | undefined;
  let entry: string;
  const full = /transcripts\/([^/]+)\/entries\/([^/]+)$/.exec(value);
  if (full) {
    transcript = full[1];
    entry = full[2];
  } else if (value.includes("/")) {
    const parts = value.split("/");
    if (parts.length !== 2 || !parts[0] || !parts[1]) {
      throw new AxiError(`Not an entry cursor: ${after}`, "VALIDATION_ERROR", [
        "Pass the last_entry value a previous call printed (<transcript>/<entry>)",
      ]);
    }
    [transcript, entry] = parts;
  } else {
    entry = value;
  }
  const index = lines.findIndex(
    (l) => l.entry === entry && (transcript === undefined || l.transcript === transcript),
  );
  if (index < 0) {
    throw new AxiError(`No entry ${after} in this conference's transcript`, "ENTRY_NOT_FOUND", [
      "Re-run without --after to read from the start, and take last_entry from that output",
    ]);
  }
  return index;
}

/** Lines whose start falls in `[since, until)`. */
export function windowLines(lines: Line[], since?: string, until?: string): Line[] {
  const lo = since ? Date.parse(since) : -Infinity;
  const hi = until ? Date.parse(until) : Infinity;
  return lines.filter((l) => {
    const t = Date.parse(l.start);
    return t >= lo && t < hi;
  });
}

/** Consecutive lines by one participant become one turn. */
export function mergeTurns(lines: Line[]): Turn[] {
  const turns: Turn[] = [];
  for (const line of lines) {
    const last = turns[turns.length - 1];
    if (last && last.speaker.id === line.speaker.id && last.speaker.label === line.speaker.label) {
      last.lines.push(line);
      last.end = line.end;
      last.text = last.text ? `${last.text} ${line.text}` : line.text;
      continue;
    }
    turns.push({
      speaker: line.speaker,
      start: line.start,
      end: line.end,
      text: line.text,
      lines: [line],
    });
  }
  return turns;
}

export function wordCount(text: string): number {
  const t = text.trim();
  return t ? t.split(/\s+/).length : 0;
}

/** The speakers legend: everyone in `lines`, in order of first appearance. */
export function speakerRows(lines: Line[]): Array<Record<string, unknown>> {
  const rows = new Map<
    string,
    { participant: string; name: string; kind: string; words: number }
  >();
  for (const l of lines) {
    const key = `${l.speaker.id}\u0000${l.speaker.label}`;
    const row = rows.get(key) ?? {
      participant: l.speaker.id,
      name: l.speaker.label,
      kind: l.speaker.kind,
      words: 0,
    };
    row.words += wordCount(l.text);
    rows.set(key, row);
  }
  return [...rows.values()];
}

export interface MarkdownMeta {
  code: string;
  record: string;
  start: string;
  end: string;
  transcripts: Array<{ id: string; state: string; doc: string }>;
  live: boolean;
  range?: string;
  after?: string;
}

/**
 * The `--out` file: a header, then one paragraph per turn with its speaker
 * and local wall-clock start. Times are always included in the file.
 */
export function renderMarkdown(meta: MarkdownMeta, turns: Turn[], lines: Line[]): string {
  const out: string[] = [];
  out.push(`# Meeting transcript${meta.code ? `: ${meta.code}` : ""}`, "");
  out.push(`- Conference record: \`${meta.record}\``);
  out.push(`- Started: ${localTime(meta.start)}`);
  out.push(`- Ended: ${meta.end ? localTime(meta.end) : "in progress"}`);
  for (const t of meta.transcripts) {
    out.push(
      `- Transcript \`${t.id}\`: ${t.state}${t.doc ? ` (Docs transcript \`${t.doc}\`)` : ""}`,
    );
  }
  if (meta.range) out.push(`- Range: ${meta.range}`);
  if (meta.after) out.push(`- After entry: \`${meta.after}\``);
  const speakers = speakerRows(lines);
  if (speakers.length > 0) {
    out.push(`- Speakers: ${speakers.map((s) => `${s.name} (${s.kind})`).join(", ")}`);
  }
  out.push(`- Times are local wall-clock, ${utcOffsetLabel(meta.start)}`);
  if (lines.length > 0) out.push(`- Last entry: \`${cursorOf(lines[lines.length - 1])}\``);
  if (meta.live) {
    out.push("", "> **Partial:** transcription was still running when this was read.");
  }
  out.push("");
  for (const turn of turns) {
    out.push(`**${turn.speaker.label}** (${localClock(turn.start, meta.start)})`);
    out.push(turn.text, "");
  }
  return `${out.join("\n").trimEnd()}\n`;
}

/** Words of a search query, lowercased. */
export function queryWords(text: string): string[] {
  return text
    .toLowerCase()
    .split(/\s+/)
    .map((w) => w.trim())
    .filter(Boolean);
}

export interface Passage {
  /** Indexes into the searched lines, contiguous. */
  from: number;
  to: number;
  hits: Set<number>;
}

/**
 * Passages around each hit: `context` lines either side, merged where they
 * touch or overlap. `hits` are indexes into `lines`, ascending.
 */
export function passages(lineCount: number, hits: number[], context: number): Passage[] {
  const out: Passage[] = [];
  for (const h of hits) {
    const from = Math.max(0, h - context);
    const to = Math.min(lineCount - 1, h + context);
    const last = out[out.length - 1];
    if (last && from <= last.to + 1) {
      last.to = Math.max(last.to, to);
      last.hits.add(h);
    } else {
      out.push({ from, to, hits: new Set([h]) });
    }
  }
  return out;
}
