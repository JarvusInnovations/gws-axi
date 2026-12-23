import { AxiError } from "axi-sdk-js";
import type { calendar_v3 } from "googleapis";
import { calendarClient, translateGoogleError } from "../../google/client.js";
import { joinBlocks, renderObject } from "../../output/index.js";
import { formatEventTime, parseDateishFlag } from "./dateish.js";
import {
  TRANSPARENCY,
  availabilityOf,
  rejectUnknownFlag,
  setAvailability,
  type Availability,
} from "./availability.js";
import {
  optionalEmails,
  organizerDroppedWarning,
  rejectOverlap,
  sameEmail,
} from "./self-attendee.js";
import {
  decideUpdateMeet,
  meetPatch,
  meetReport,
  setMeetFlag,
  settleConference,
  type MeetFlag,
} from "./conference.js";

export const UPDATE_HELP = `usage: gws-axi calendar update <event-id> [flags]
args[1]:
  <event-id>             Event ID to update (from \`calendar events\` or \`calendar get\`)
flags[18]:
  --summary <text>       New event title
  --start <iso>          New start time (ISO datetime or YYYY-MM-DD for all-day)
  --end <iso>            New end time
  --duration <h|m>       Set end relative to (new or existing) start, e.g. "1h"
  --description <text>   Replace description (pass empty string to clear)
  --location <text>      Replace location
  --add-attendees <es>   Comma-separated emails to add (merges with existing)
  --add-optional-attendees <es> Comma-separated emails to add as optional guests (merges);
                         a guest already on the list as required is made optional
  --remove-attendees <es> Comma-separated emails to remove (required or optional)
  --replace-attendees <es> Comma-separated emails — REPLACES entire attendee list, all
                         required; add optional guests to it with --add-optional-attendees
  --free                 Show as free: the event stops blocking your availability
  --busy                 Show as busy
  --meet                 Attach a Google Meet (no-op if the event already has a conference)
  --no-meet              Remove the event's Google Meet (refused for an add-on conference)
  --timezone <tz>        IANA zone for new --start/--end values
  --send-updates <mode>  none | all | externalOnly (default: none)
  --calendar <id>        Calendar containing the event (default: primary)
  --account <email>      REQUIRED when 2+ accounts are authenticated (or set GWS_AXI_ACCOUNT)
examples:
  gws-axi calendar update abc_123 --summary "Team sync (rescheduled)"
  gws-axi calendar update abc_123 --start 2026-04-22T15:00 --duration 30m
  gws-axi calendar update abc_123 --add-attendees eve@x.com --send-updates all
  gws-axi calendar update abc_123 --add-optional-attendees bob@example.com
  gws-axi calendar update abc_123 --free
  gws-axi calendar update abc_123 --meet
notes:
  Uses events.patch — only specified fields change; everything else stays
  as-is. If --start is given without --end or --duration, --end stays put
  (might produce a negative-duration event — the API will reject).
  For attendee changes: --add/--remove merge with the existing list via a
  read-modify-write (two API calls); --replace-attendees overwrites in one.
  An address in both --add-attendees (or --replace-attendees) and
  --add-optional-attendees is a usage error. The output lists the optional
  guests (optional_attendees) and any guest switched from required to
  optional (made_optional).
  If --remove-attendees or --replace-attendees leaves guests on an event
  you organize but takes you off its guest list, the update still runs
  and the output adds a \`warning\` naming the command that adds you back.
  Google Meet: with neither --meet nor --no-meet, conferencing is left
  alone, except when the update gives an event with no guests its first
  guest other than you: then, as in the Calendar UI, a Meet is attached
  if your "Automatically add Google Meet video conferences" setting is
  on and the event has no conference yet. --meet and --no-meet each
  count as a change on their own; when either turns out to need no
  write, no patch is sent and the output says action: unchanged.
output:
  meet (when conferencing was in question): added (calendar auto-add
  setting) | added (--meet) | kept (already had <provider>) | removed
  (--no-meet) | none (--no-meet) | none (auto-add off) | none (setting
  unreadable) | none (Meet not allowed on this calendar) | none
  (calendar unreadable) | failed (...). When the event has a conference,
  a conference{} block (provider, join_url, source) follows, as in
  \`calendar get\`.
`;

const UPDATE_FLAGS = [
  "--add-attendees",
  "--add-optional-attendees",
  "--busy",
  "--calendar",
  "--description",
  "--duration",
  "--end",
  "--free",
  "--location",
  "--meet",
  "--no-meet",
  "--remove-attendees",
  "--replace-attendees",
  "--send-updates",
  "--start",
  "--summary",
  "--timezone",
];

interface ParsedFlags {
  eventId: string;
  summary: string | undefined;
  start: string | undefined;
  end: string | undefined;
  duration: string | undefined;
  description: string | undefined;
  location: string | undefined;
  addAttendees: string[];
  addOptionalAttendees: string[];
  removeAttendees: string[];
  replaceAttendees: string[] | undefined;
  timezone: string | undefined;
  sendUpdates: "all" | "externalOnly" | "none";
  calendar: string;
  availability: Availability | undefined;
  meet: MeetFlag;
}

function parseDurationMs(value: string): number {
  const re = /^(?:(\d+)h)?(?:(\d+)(?:m|min)?)?$/i;
  const m = value.trim().match(re);
  if (!m || (!m[1] && !m[2])) {
    throw new AxiError(`Cannot parse duration: ${value}`, "VALIDATION_ERROR", [
      "Use forms like 1h, 30m, 90m, or 1h30m",
    ]);
  }
  return (parseInt(m[1] ?? "0", 10) * 60 + parseInt(m[2] ?? "0", 10)) * 60 * 1000;
}

export function parseFlags(args: string[]): ParsedFlags {
  let eventId: string | undefined;
  const flags: Partial<ParsedFlags> = {
    addAttendees: [],
    addOptionalAttendees: [],
    removeAttendees: [],
    replaceAttendees: undefined,
    sendUpdates: "none",
    calendar: "primary",
  };

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    const next = args[i + 1];
    switch (arg) {
      case "--summary":
        flags.summary = next;
        i++;
        break;
      case "--start":
        flags.start = next;
        i++;
        break;
      case "--end":
        flags.end = next;
        i++;
        break;
      case "--duration":
        flags.duration = next;
        i++;
        break;
      case "--description":
        flags.description = next;
        i++;
        break;
      case "--location":
        flags.location = next;
        i++;
        break;
      case "--add-attendees":
        flags.addAttendees = next
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean);
        i++;
        break;
      case "--add-optional-attendees":
        flags.addOptionalAttendees = next
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean);
        i++;
        break;
      case "--remove-attendees":
        flags.removeAttendees = next
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean);
        i++;
        break;
      case "--replace-attendees":
        flags.replaceAttendees = next
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean);
        i++;
        break;
      case "--timezone":
        flags.timezone = next;
        i++;
        break;
      case "--send-updates":
        if (next === "all" || next === "externalOnly" || next === "none") {
          flags.sendUpdates = next;
        } else {
          throw new AxiError(`Invalid --send-updates value: ${next}`, "VALIDATION_ERROR", [
            "Valid values: none, all, externalOnly",
          ]);
        }
        i++;
        break;
      case "--calendar":
        flags.calendar = next;
        i++;
        break;
      case "--free":
      case "--busy":
        flags.availability = setAvailability(flags.availability, arg);
        break;
      case "--meet":
      case "--no-meet":
        flags.meet = setMeetFlag(flags.meet, arg);
        break;
      default:
        if (arg.startsWith("--")) rejectUnknownFlag(arg, "update", UPDATE_FLAGS);
        else if (eventId === undefined) eventId = arg;
        else
          throw new AxiError(`Unexpected argument: ${arg}`, "VALIDATION_ERROR", [
            "Usage: gws-axi calendar update <event-id> [flags] — one event per call",
          ]);
    }
  }

  if (!eventId) {
    throw new AxiError("Missing event ID argument", "VALIDATION_ERROR", [
      "Usage: gws-axi calendar update <event-id> [flags]",
      "Get an ID from `gws-axi calendar events`",
    ]);
  }

  return { ...flags, eventId } as ParsedFlags;
}

function buildPatchBody(
  flags: ParsedFlags,
  existing: calendar_v3.Schema$Event,
): { body: calendar_v3.Schema$Event; madeOptional: string[] } {
  const body: calendar_v3.Schema$Event = {};

  if (flags.summary !== undefined) body.summary = flags.summary;
  if (flags.availability) body.transparency = TRANSPARENCY[flags.availability];
  if (flags.description !== undefined) body.description = flags.description;
  if (flags.location !== undefined) body.location = flags.location;

  // Time handling: we need to know if the EXISTING event is all-day or timed
  // to parse flags.start/end correctly.
  const existingIsAllDay = Boolean(existing.start?.date);
  if (flags.start !== undefined || flags.end !== undefined || flags.duration !== undefined) {
    if (existingIsAllDay) {
      if (flags.start !== undefined) {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(flags.start)) {
          throw new AxiError(
            "Existing event is all-day; --start must be YYYY-MM-DD",
            "VALIDATION_ERROR",
            [`Got: ${flags.start}`],
          );
        }
        body.start = { date: flags.start };
      }
      if (flags.end !== undefined) {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(flags.end)) {
          throw new AxiError(
            "Existing event is all-day; --end must be YYYY-MM-DD",
            "VALIDATION_ERROR",
            [`Got: ${flags.end}`],
          );
        }
        body.end = { date: flags.end };
      }
    } else {
      if (flags.start !== undefined) {
        const startIso = parseDateishFlag(flags.start);
        body.start = flags.timezone
          ? { dateTime: startIso, timeZone: flags.timezone }
          : { dateTime: startIso };
      }
      if (flags.end !== undefined) {
        const endIso = parseDateishFlag(flags.end);
        body.end = flags.timezone
          ? { dateTime: endIso, timeZone: flags.timezone }
          : { dateTime: endIso };
      } else if (flags.duration !== undefined) {
        const ms = parseDurationMs(flags.duration);
        const baseStartIso =
          (body.start?.dateTime as string | undefined) ??
          (existing.start?.dateTime as string | undefined);
        if (!baseStartIso) {
          throw new AxiError(
            "Cannot compute --duration — no known start time",
            "VALIDATION_ERROR",
            ["Pass --start or ensure the event has a dateTime start"],
          );
        }
        const endIso = new Date(new Date(baseStartIso).getTime() + ms).toISOString();
        body.end = flags.timezone
          ? { dateTime: endIso, timeZone: flags.timezone }
          : { dateTime: endIso };
      }
    }
  }

  // Attendees
  if (flags.replaceAttendees !== undefined) {
    body.attendees = flags.replaceAttendees.map((email) => ({ email }));
  } else if (
    flags.addAttendees.length > 0 ||
    flags.removeAttendees.length > 0 ||
    flags.addOptionalAttendees.length > 0
  ) {
    const existingAttendees = existing.attendees ?? [];
    const removeSet = new Set(flags.removeAttendees.map((e) => e.toLowerCase()));
    const keptExisting = existingAttendees.filter(
      (a) => !(a.email && removeSet.has(a.email.toLowerCase())),
    );
    const existingEmails = new Set(
      keptExisting
        .map((a) => a.email?.toLowerCase())
        .filter((e): e is string => typeof e === "string"),
    );
    const additions = flags.addAttendees
      .filter((e) => !existingEmails.has(e.toLowerCase()))
      .map((email) => ({ email }));
    body.attendees = [...keptExisting, ...additions];
  }

  // Optional guests merge onto whichever list the steps above produced. A
  // guest already listed as required is switched to optional, not duplicated.
  const madeOptional: string[] = [];
  if (body.attendees && flags.addOptionalAttendees.length > 0) {
    const list = body.attendees;
    for (const email of flags.addOptionalAttendees) {
      const at = list.findIndex((a) => sameEmail(a.email, email));
      if (at === -1) {
        list.push({ email, optional: true });
      } else if (!list[at].optional) {
        list[at] = { ...list[at], optional: true };
        madeOptional.push(list[at].email ?? email);
      }
    }
  }

  return { body, madeOptional };
}

export async function calendarUpdateCommand(account: string, args: string[]): Promise<string> {
  const flags = parseFlags(args);

  // Sanity check: the user passed at least one mutating flag.
  const hasChanges =
    flags.summary !== undefined ||
    flags.description !== undefined ||
    flags.location !== undefined ||
    flags.start !== undefined ||
    flags.end !== undefined ||
    flags.duration !== undefined ||
    flags.addAttendees.length > 0 ||
    flags.removeAttendees.length > 0 ||
    flags.replaceAttendees !== undefined ||
    flags.addOptionalAttendees.length > 0 ||
    flags.availability !== undefined ||
    flags.meet !== undefined;
  if (!hasChanges) {
    throw new AxiError("No update flags provided — nothing to change", "VALIDATION_ERROR", [
      "Pass at least one of --summary, --start, --end, --duration,",
      "--description, --location, --add-attendees, --add-optional-attendees, --remove-attendees,",
      "--replace-attendees, --free, --busy, --meet, or --no-meet",
    ]);
  }

  rejectOverlap(
    flags.addAttendees,
    "--add-attendees",
    flags.addOptionalAttendees,
    "--add-optional-attendees",
  );
  if (flags.replaceAttendees !== undefined) {
    rejectOverlap(
      flags.replaceAttendees,
      "--replace-attendees",
      flags.addOptionalAttendees,
      "--add-optional-attendees",
    );
  }

  const api = await calendarClient(account);

  // Fetch existing event — needed to detect all-day vs timed, and to merge
  // attendee add/remove lists correctly.
  let existing: calendar_v3.Schema$Event;
  try {
    const res = await api.events.get({
      calendarId: flags.calendar,
      eventId: flags.eventId,
    });
    existing = res.data;
  } catch (err) {
    const translated = translateGoogleError(err, {
      account,
      operation: "calendar.events.get",
    });
    if (translated.code === "NOT_FOUND") {
      throw new AxiError(
        `Event '${flags.eventId}' not found in calendar '${flags.calendar}'`,
        "EVENT_NOT_FOUND",
        [`Verify the ID with \`gws-axi calendar events --calendar ${flags.calendar}\``],
      );
    }
    throw translated;
  }

  const { body, madeOptional } = buildPatchBody(flags, existing);

  const decision = await decideUpdateMeet({
    api,
    account,
    calendarId: flags.calendar,
    flag: flags.meet,
    before: existing,
    patchAttendees: body.attendees,
  });
  const conferenceData = meetPatch(decision);
  // null removes the conference: the type omits null, but the JSON body keeps it.
  if (conferenceData !== undefined) {
    body.conferenceData = conferenceData as calendar_v3.Schema$ConferenceData;
  }

  // A Meet flag that needed no write, and nothing else to change: no patch.
  const unchanged = Object.keys(body).length === 0;
  let updated: calendar_v3.Schema$Event;
  if (unchanged) {
    updated = existing;
  } else {
    try {
      const res = await api.events.patch({
        calendarId: flags.calendar,
        eventId: flags.eventId,
        requestBody: body,
        sendUpdates: flags.sendUpdates,
        ...(conferenceData !== undefined ? { conferenceDataVersion: 1 } : {}),
      });
      updated = conferenceData ? await settleConference(api, flags.calendar, res.data) : res.data;
    } catch (err) {
      throw translateGoogleError(err, {
        account,
        operation: "calendar.events.patch",
      });
    }
  }

  const report = meetReport({ decision, event: updated, calendarId: flags.calendar });
  if (report.failed) process.exitCode = 1;

  const blocks: string[] = [];
  const changedFields = Object.keys(body).map((k) => (k === "transparency" ? "availability" : k));
  const action: Record<string, unknown> = {
    action: unchanged ? "unchanged" : "updated",
    account,
    calendar: flags.calendar,
    fields_changed: changedFields,
    send_updates: flags.sendUpdates,
  };
  const warning = organizerDroppedWarning({
    self: account,
    calendar: flags.calendar,
    before: existing,
    after: updated,
    replaced: flags.replaceAttendees !== undefined,
    removed: flags.removeAttendees.length > 0,
  });
  if (madeOptional.length > 0) action.made_optional = madeOptional;
  const warnings = [warning, report.warning].filter(Boolean);
  if (warnings.length > 0) action.warning = warnings.join(". ");
  blocks.push(renderObject(action));

  const attendees = updated.attendees ?? [];
  const event: Record<string, unknown> = {
    id: updated.id ?? "",
    summary: updated.summary ?? "",
    start: formatEventTime(updated.start),
    end: formatEventTime(updated.end),
    status: updated.status ?? "",
    attendee_count: attendees.length,
  };
  if (report.meet) event.meet = report.meet;
  const optional = optionalEmails(updated);
  if (optional.length > 0) event.optional_attendees = optional;
  event.availability = availabilityOf(updated);
  event.html_link = updated.htmlLink ?? "";
  blocks.push(renderObject({ event }));
  if (report.conference) blocks.push(renderObject({ conference: report.conference }));

  const suggestions: string[] = [...report.help];
  suggestions.push(
    `Run \`gws-axi calendar get ${updated.id} --calendar ${flags.calendar}\` to view full updated event`,
  );
  if (!unchanged && flags.sendUpdates === "none" && attendees.length > 0) {
    suggestions.push(
      `Attendees were NOT notified of this change (--send-updates none). Run the same command with --send-updates all to resend invitations`,
    );
  }
  blocks.push(renderObject({ help: suggestions }));

  return joinBlocks(...blocks);
}
