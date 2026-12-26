import { AxiError } from "axi-sdk-js";
import { resolveAccount, withAccountSource } from "../google/account.js";
import type { FlagSpec } from "../util/flags.js";
import { meetParticipantsCommand, PARTICIPANTS_HELP } from "./meet/participants.js";
import { meetRecordingsCommand, RECORDINGS_HELP } from "./meet/recordings.js";
import { meetRecordsCommand, RECORDS_HELP } from "./meet/records.js";
import { meetSearchCommand, SEARCH_HELP } from "./meet/search.js";
import { meetTranscriptCommand, TRANSCRIPT_HELP } from "./meet/transcript.js";

interface MeetSubcommand {
  /** Flags this subcommand takes — "self" when its own parser validates them. */
  flags: FlagSpec | "self";
  name: string;
  mutation: boolean;
  help: string;
  handler: (account: string, args: string[]) => Promise<string>;
}

export const SUBCOMMANDS: MeetSubcommand[] = [
  {
    name: "records",
    mutation: false,
    flags: "self",
    help: RECORDS_HELP,
    handler: meetRecordsCommand,
  },
  {
    name: "transcript",
    mutation: false,
    flags: "self",
    help: TRANSCRIPT_HELP,
    handler: meetTranscriptCommand,
  },
  { name: "search", mutation: false, flags: "self", help: SEARCH_HELP, handler: meetSearchCommand },
  {
    name: "participants",
    mutation: false,
    flags: "self",
    help: PARTICIPANTS_HELP,
    handler: meetParticipantsCommand,
  },
  {
    name: "recordings",
    mutation: false,
    flags: "self",
    help: RECORDINGS_HELP,
    handler: meetRecordingsCommand,
  },
];

const SUB_BY_NAME: Record<string, MeetSubcommand> = Object.fromEntries(
  SUBCOMMANDS.map((s) => [s.name, s]),
);

function parseAccountFlag(args: string[]): { account: string | undefined; rest: string[] } {
  const rest: string[] = [];
  let account: string | undefined;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--account" && args[i + 1]) {
      account = args[i + 1];
      i++;
      continue;
    }
    rest.push(args[i]);
  }
  return { account, rest };
}

export const MEET_HELP = `usage: gws-axi meet <subcommand> [args] [--account <email>] [flags]
reads[${SUBCOMMANDS.length}]:
  ${SUBCOMMANDS.map((s) => s.name).join(", ")}
writes[0]:
  none — the meet service only reads
notes:
  A meeting is named by a conference record id (from \`meet records\`), a
  meeting code (abc-mnop-xyz) or Meet URL, or --event <calendar-event-id>.
  Meet lists ONLY conferences this account organized, and keeps records and
  transcript entries 30 days after a conference ends. A transcript exists
  only if someone turned on transcription; while it runs, reads are partial
  and say so.
  Accounts that signed in before gws-axi read Meet must re-consent once:
  \`gws-axi auth setup\`, then \`gws-axi auth login --account <email>\`.
subcommand help:
  gws-axi meet records --help        find conference records
  gws-axi meet transcript --help     read a transcript, speakers named
  gws-axi meet search --help         find where something was said
  gws-axi meet participants --help   who attended, and for how long
  gws-axi meet recordings --help     a conference's recordings in Drive
examples:
  gws-axi meet records --since -7d
  gws-axi meet transcript abc-mnop-xyz
  gws-axi meet transcript --event 4f9t2k1x --times
  gws-axi meet transcript abc-mnop-xyz --out ./transcript.md
  gws-axi meet search abc-mnop-xyz budget
  gws-axi meet participants abc-mnop-xyz --sessions
`;

export async function meetCommand(args: string[]): Promise<string> {
  if (args.length === 0 || (args.length === 1 && args[0] === "--help")) return MEET_HELP;
  const sub = args[0];
  const def = SUB_BY_NAME[sub];
  if (!def) {
    throw new AxiError(`Unknown meet subcommand: ${sub}`, "VALIDATION_ERROR", [
      "Run `gws-axi meet --help` to see available subcommands",
    ]);
  }
  const rest = args.slice(1);
  if (rest.includes("--help")) return def.help;
  const { account: accountFlag, rest: remaining } = parseAccountFlag(rest);
  const resolution = resolveAccount(accountFlag, {
    mutation: def.mutation,
    commandName: `meet ${sub}`,
  });
  return withAccountSource(resolution, await def.handler(resolution.account, remaining));
}
