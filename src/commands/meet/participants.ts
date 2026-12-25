import { meetClient } from "../../google/client.js";
import { field, joinBlocks, renderHelp, renderList, renderObject } from "../../output/index.js";
import { extraArgumentError, parseArgs } from "../../util/flags.js";
import {
  checkMeetScope,
  formatDuration,
  inPool,
  listParticipants,
  localTime,
  meetError,
  meetingContext,
  meetingHeader,
  resolveMeetingTarget,
  retryingMeet,
  SpeakerBook,
  type Meet,
  type MeetingContext,
  type MeetingTarget,
  type Participant,
} from "./shared.js";
import type { meet_v2 } from "googleapis";

export const PARTICIPANTS_HELP = `usage: gws-axi meet participants <meeting> [flags]
       gws-axi meet participants --event <id> [flags]
args[1]:
  <meeting>            A conference record id, meeting code, or Meet URL
flags[4]:
  --event <id>         A Calendar event with a Google Meet link, instead of
                       <meeting>
  --calendar <id>      Calendar holding --event (default: primary)
  --sessions           Also read each person's join/leave sessions (one call
                       per participant): adds total time present and a
                       sessions[N] block
  --account <email>    Account override when 2+ are configured
examples:
  gws-axi meet participants abc-mnop-xyz
  gws-axi meet participants r-6c21 --sessions
output:
  participants[N]{name,kind,joined,left}, earliest join first. kind is
  signed_in, anonymous or phone; left is "in meeting" for someone still there.
`;

const COMMAND = "meet participants";
const USAGE =
  "Usage: gws-axi meet participants <record-id | meeting-code | Meet URL> | --event <id>";

export interface ParticipantsFlags {
  target: MeetingTarget;
  sessions: boolean;
}

export function parseParticipantsFlags(args: string[]): ParticipantsFlags {
  const parsed = parseArgs(
    args,
    { value: ["--event", "--calendar"], boolean: ["--sessions"] },
    COMMAND,
  );
  if (parsed.positionals.length > 1) {
    throw extraArgumentError(parsed, parsed.positionals.slice(1), USAGE);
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
    sessions: parsed.booleans.has("--sessions"),
  };
}

type Session = meet_v2.Schema$ParticipantSession;

async function listSessions(api: Meet, account: string, participant: string): Promise<Session[]> {
  const out: Session[] = [];
  let pageToken: string | undefined;
  try {
    do {
      const res = await retryingMeet(() =>
        api.conferenceRecords.participants.participantSessions.list({
          parent: participant,
          pageSize: 250,
          pageToken,
        }),
      );
      out.push(...(res.data.participantSessions ?? []));
      pageToken = res.data.nextPageToken ?? undefined;
    } while (pageToken);
  } catch (err) {
    throw meetError(err, {
      account,
      operation: "meet.conferenceRecords.participants.participantSessions.list",
    });
  }
  return out;
}

/** Sum of session lengths; open sessions run to `now` and mark the total `+`. */
export function presence(sessions: Session[], now: Date = new Date()): string {
  let ms = 0;
  let open = false;
  for (const s of sessions) {
    const start = Date.parse(s.startTime ?? "");
    if (Number.isNaN(start)) continue;
    const end = s.endTime ? Date.parse(s.endTime) : now.getTime();
    if (!s.endTime) open = true;
    ms += Math.max(0, end - start);
  }
  return `${formatDuration(ms)}${open ? "+" : ""}`;
}

export interface ParticipantsData {
  ctx: MeetingContext;
  participants: Participant[];
  /** Per participant resource name, when --sessions. */
  sessions?: Map<string, Session[]>;
}

export async function meetParticipantsCommand(account: string, args: string[]): Promise<string> {
  const flags = parseParticipantsFlags(args);
  checkMeetScope(account);
  const api = await meetClient(account);
  const ctx = await meetingContext(api, account, flags.target);
  const participants = await listParticipants(api, account, ctx.recordName);
  let sessions: Map<string, Session[]> | undefined;
  if (flags.sessions) {
    const lists = await inPool(participants, (p) => listSessions(api, account, p.name ?? ""));
    sessions = new Map(participants.map((p, i) => [p.name ?? "", lists[i]]));
  }
  return renderParticipants(account, flags, {
    ctx,
    participants,
    ...(sessions ? { sessions } : {}),
  });
}

export function renderParticipants(
  account: string,
  flags: ParticipantsFlags,
  data: ParticipantsData,
  now: Date = new Date(),
): string {
  const { ctx, participants } = data;
  const meeting = meetingHeader(ctx);
  const blocks: string[] = [renderObject({ account }), renderObject(meeting.header)];
  if (meeting.others) {
    blocks.push(
      renderList("other_records", meeting.others, [field("id"), field("start"), field("duration")]),
    );
  }
  const rec = ctx.recordId;
  const help: string[] = [];
  if (participants.length === 0) {
    blocks.push(renderObject({ participants: "no participants recorded" }));
    if (meeting.notes.length) blocks.push(renderObject({ note: meeting.notes.join(" ") }));
    blocks.push(renderHelp(meeting.help));
    return joinBlocks(...blocks);
  }

  const book = new SpeakerBook(participants);
  const sorted = [...participants].sort(
    (a, b) => Date.parse(a.earliestStartTime ?? "") - Date.parse(b.earliestStartTime ?? ""),
  );
  const kinds = new Map<string, number>();
  const rows = sorted.map((p) => {
    const s = book.speaker(p.name);
    kinds.set(s.kind, (kinds.get(s.kind) ?? 0) + 1);
    return {
      name: s.label,
      kind: s.kind,
      joined: localTime(p.earliestStartTime),
      left: p.latestEndTime ? localTime(p.latestEndTime) : "in meeting",
      present: data.sessions ? presence(data.sessions.get(p.name ?? "") ?? [], now) : "",
    };
  });
  blocks.push(
    renderObject({
      count: `${rows.length} (${[...kinds.entries()].map(([k, n]) => `${k} ${n}`).join(", ")})`,
    }),
  );
  const schema = [field("name"), field("kind"), field("joined"), field("left")];
  if (data.sessions) schema.push(field("present"));
  blocks.push(renderList("participants", rows, schema));

  if (data.sessions) {
    const sessionRows: Array<Record<string, string>> = [];
    for (const p of sorted) {
      const label = book.speaker(p.name).label;
      const list = [...(data.sessions.get(p.name ?? "") ?? [])].sort(
        (a, b) => Date.parse(a.startTime ?? "") - Date.parse(b.startTime ?? ""),
      );
      for (const s of list) {
        sessionRows.push({
          name: label,
          joined: localTime(s.startTime),
          left: s.endTime ? localTime(s.endTime) : "in meeting",
          duration: s.endTime
            ? formatDuration(Date.parse(s.endTime) - Date.parse(s.startTime ?? ""))
            : `${formatDuration(now.getTime() - Date.parse(s.startTime ?? ""))}+`,
        });
      }
    }
    blocks.push(
      sessionRows.length > 0
        ? renderList("sessions", sessionRows, [
            field("name"),
            field("joined"),
            field("left"),
            field("duration"),
          ])
        : renderObject({ sessions: "no sessions recorded" }),
    );
  }

  const notes = [...meeting.notes];
  if ((kinds.get("anonymous") ?? 0) > 0 || (kinds.get("phone") ?? 0) > 0) {
    notes.push(
      "Anonymous participants appear under the name they typed; phone participants as a partially redacted number.",
    );
  }
  if (notes.length) blocks.push(renderObject({ note: notes.join(" ") }));
  if (!data.sessions) {
    help.push(
      `Run \`gws-axi meet participants ${rec} --sessions\` for time present and each join/leave`,
    );
  }
  help.push(`Run \`gws-axi meet transcript ${rec}\` to read what was said`);
  help.push(...meeting.help);
  blocks.push(renderHelp(help));
  return joinBlocks(...blocks);
}
