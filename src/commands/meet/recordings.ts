import { meetClient } from "../../google/client.js";
import { field, joinBlocks, renderHelp, renderList, renderObject } from "../../output/index.js";
import { extraArgumentError, parseArgs } from "../../util/flags.js";
import {
  bareId,
  byStart,
  checkMeetScope,
  localTime,
  meetError,
  meetingContext,
  meetingHeader,
  resolveMeetingTarget,
  retryingMeet,
  type Meet,
  type MeetingContext,
  type MeetingTarget,
  type Recording,
} from "./shared.js";

export const RECORDINGS_HELP = `usage: gws-axi meet recordings <meeting> [flags]
       gws-axi meet recordings --event <id> [flags]
args[1]:
  <meeting>            A conference record id, meeting code, or Meet URL
flags[3]:
  --event <id>         A Calendar event with a Google Meet link, instead of
                       <meeting>
  --calendar <id>      Calendar holding --event (default: primary)
  --account <email>    Account override when 2+ are configured
examples:
  gws-axi meet recordings abc-mnop-xyz
output:
  recordings[N]{id,state,start,file}: file is the recording's Drive file id
  once Meet has generated it (state file_generated).
`;

const COMMAND = "meet recordings";
const USAGE = "Usage: gws-axi meet recordings <record-id | meeting-code | Meet URL> | --event <id>";

export function parseRecordingsFlags(args: string[]): { target: MeetingTarget } {
  const parsed = parseArgs(args, { value: ["--event", "--calendar"] }, COMMAND);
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
  };
}

export async function listRecordings(
  api: Meet,
  account: string,
  record: string,
): Promise<Recording[]> {
  const out: Recording[] = [];
  let pageToken: string | undefined;
  try {
    do {
      const res = await retryingMeet(() =>
        api.conferenceRecords.recordings.list({ parent: record, pageSize: 100, pageToken }),
      );
      out.push(...(res.data.recordings ?? []));
      pageToken = res.data.nextPageToken ?? undefined;
    } while (pageToken);
  } catch (err) {
    throw meetError(err, {
      account,
      operation: "meet.conferenceRecords.recordings.list",
      record: bareId(record),
    });
  }
  return out.sort(byStart);
}

export async function meetRecordingsCommand(account: string, args: string[]): Promise<string> {
  const flags = parseRecordingsFlags(args);
  checkMeetScope(account);
  const api = await meetClient(account);
  const ctx = await meetingContext(api, account, flags.target);
  const recordings = await listRecordings(api, account, ctx.recordName);
  return renderRecordings(account, ctx, recordings);
}

export function renderRecordings(
  account: string,
  ctx: MeetingContext,
  recordings: Recording[],
): string {
  const meeting = meetingHeader(ctx);
  const blocks: string[] = [renderObject({ account }), renderObject(meeting.header)];
  if (meeting.others) {
    blocks.push(
      renderList("other_records", meeting.others, [field("id"), field("start"), field("duration")]),
    );
  }
  const help: string[] = [];
  if (recordings.length === 0) {
    blocks.push(renderObject({ recordings: "none — the conference was not recorded" }));
  } else {
    const rows = recordings.map((r) => ({
      id: bareId(r.name),
      state: (r.state ?? "").toLowerCase() || "unknown",
      start: localTime(r.startTime),
      file: r.driveDestination?.file ?? "",
    }));
    blocks.push(
      renderList("recordings", rows, [field("id"), field("state"), field("start"), field("file")]),
    );
    for (const r of rows) {
      if (r.file) help.push(`Run \`gws-axi drive get ${r.file}\` for the recording's Drive file`);
    }
    if (rows.some((r) => !r.file)) {
      help.push(
        "A recording without a file is still being processed; Meet saves it to the organizer's Drive",
      );
    }
  }
  if (meeting.notes.length) blocks.push(renderObject({ note: meeting.notes.join(" ") }));
  help.push(`Run \`gws-axi meet transcript ${ctx.recordId}\` to read the transcript`);
  help.push(...meeting.help);
  blocks.push(renderHelp(help));
  return joinBlocks(...blocks);
}
