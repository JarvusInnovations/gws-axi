import { parseFieldList } from "../../util/flags.js";
import { availabilityOf } from "./availability.js";
import { AxiError } from "axi-sdk-js";
import type { calendar_v3 } from "googleapis";
import { calendarClient, translateGoogleError } from "../../google/client.js";
import {
  computed,
  field,
  mapEnum,
  pluck,
  renderListResponse,
  truncated,
  type FieldDef,
} from "../../output/index.js";
import { extractConference, resolveJoinUrl } from "./conference.js";
import { localEventTime, localZone, resolveWindow, toLocalOffsetISO } from "./dateish.js";
import { resolveWeekStart } from "./week-start.js";

const FIELD_CHOICES = [
  "availability",
  "status",
  "eventType",
  "organizer",
  "location",
  "attendees",
  "description",
  "htmlLink",
  "hangoutLink",
  "join_url",
  "conference",
  "conference_source",
];

export const EVENTS_HELP = `usage: gws-axi calendar events [flags]
flags[10]:
  --calendar <id>      Calendar to query (default: "primary")
  --today              Just today (local calendar day)
  --this-week          The current week (starts on your Google Calendar's
                       configured first day of the week)
  --from <when>        Earliest event start (default: now)
  --to <when>          Latest event start (default: 7 days from now)
  --limit <n>          Max events to return (default: 100, max: 2500)
  --query <text>       Full-text search across summary/description/location/attendees
  --single-events      Expand recurring events into individual instances (default: true)
  --fields <list>      Extra columns: availability, status, eventType, organizer, location, attendees, description, htmlLink, hangoutLink, join_url, conference, conference_source
  --account <email>    Account override when 2+ are configured
examples:
  gws-axi calendar events --today
  gws-axi calendar events --this-week
  gws-axi calendar events --from 2026-04-20 --to 2026-04-20      (all of Apr 20)
  gws-axi calendar events --from 2026-04-20T00:00 --to 2026-04-21T00:00
  gws-axi calendar events --calendar team@jarv.us --limit 50
  gws-axi calendar events --query standup
  gws-axi calendar events --fields status,attendees,location
  gws-axi calendar events --fields status,eventType
  gws-axi calendar events --fields join_url,conference
time formats / ranges:
  Ranges are half-open: [--from, --to).
  Date-only:     2026-04-20 denotes the DAY — --from opens at its
                 midnight, --to closes at the END of it. So
                 --from 2026-04-20 --to 2026-04-20 is all of Apr 20.
                 (--to 2026-04-20 and --to 2026-04-20T00:00 therefore
                 differ by 24h — day granularity in, day boundary out.)
  Local time:    2026-04-20T14:00 (interpreted as local tz)
  With offset:   2026-04-20T14:00:00-04:00 (preserved as written)
  Tokens:        now, today, tomorrow, yesterday, +Nd/-Nd, +Nw/-Nw
                 (day precision), +Nh/-Nh (instant). Compose them:
                 --from now --to today       (rest of today)
                 --from today --to +6d       (next seven days)
output note:
  The start/end columns use datetime (with offset) for timed events
  and date-only strings for all-day events. Agents parsing these
  columns must handle both formats.
default columns:
  id, summary, start, end, my_response (your responseStatus if you're
  an attendee; blank for self-organized events with no attendee list),
  attachments (compact count; "(N Docs)" suffix when meeting notes /
  Gemini Notes Docs are attached — chase any with \`calendar get <id>\`
  to see file_ids and hand off to \`docs read\`).
  status column suppressed by default (most events are "confirmed" —
  add --fields status to see cancelled/tentative).
event types:
  --fields eventType shows Google's exact event type (e.g. outOfOffice),
  blank if absent.
conferencing:
  --fields join_url         provider-uniform join link — resolves from
                            structured conferenceData (Meet + Calendar add-on
                            Zoom/Teams/Webex), then hangoutLink, then a
                            provider-anchored URL scraped from the description
                            or location (externally-organized Teams/Zoom/Webex
                            meetings carry no conferenceData).
  --fields conference       provider label (Google Meet / Zoom / Microsoft
                            Teams / Webex).
  --fields conference_source  where join_url came from: conferenceData |
                            hangoutLink | description | location. A
                            description/location value means a best-effort
                            scrape — verify before use.
`;

interface ParsedFlags {
  calendar: string;
  /** Raw flag values — resolved by `resolveWindow` so it can quote what was typed. */
  from: string | undefined;
  to: string | undefined;
  today: boolean;
  thisWeek: boolean;
  limit: number;
  query: string | undefined;
  singleEvents: boolean;
  extraFields: string[];
}

function parseEventsFlags(args: string[]): ParsedFlags {
  const flags: ParsedFlags = {
    calendar: "primary",
    from: undefined,
    to: undefined,
    today: false,
    thisWeek: false,
    limit: 100,
    query: undefined,
    singleEvents: true,
    extraFields: [],
  };

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    const next = args[i + 1];
    switch (arg) {
      case "--calendar":
        flags.calendar = next;
        i++;
        break;
      case "--from":
        flags.from = next;
        i++;
        break;
      case "--to":
        flags.to = next;
        i++;
        break;
      case "--today":
        flags.today = true;
        break;
      case "--this-week":
        flags.thisWeek = true;
        break;
      case "--limit":
        flags.limit = Math.min(2500, Math.max(1, parseInt(next, 10) || 100));
        i++;
        break;
      case "--query":
        flags.query = next;
        i++;
        break;
      case "--single-events":
        flags.singleEvents = next === "false" ? false : true;
        if (next === "false" || next === "true") i++;
        break;
      case "--fields":
        flags.extraFields = parseFieldList("--fields", next ?? "", FIELD_CHOICES);
        i++;
        break;
    }
  }
  return flags;
}

function baseSchema(): FieldDef[] {
  return [
    field("id"),
    truncated("summary", 80),
    // start.dateTime for timed events, start.date for all-day — pluck either
    {
      name: "start",
      extract: (item) => {
        return localEventTime(item.start as { dateTime?: string; date?: string } | undefined);
      },
    },
    {
      name: "end",
      extract: (item) => {
        return localEventTime(item.end as { dateTime?: string; date?: string } | undefined);
      },
    },
    // my_response: responseStatus of the attendee flagged `self: true`.
    // Blank when the user is the sole organizer or not in the attendee
    // list. Most common use: agents filtering for "am I actually going?"
    {
      name: "my_response",
      extract: (item) => {
        const attendees = item.attendees as
          | Array<{ self?: boolean; responseStatus?: string }>
          | undefined;
        if (!attendees?.length) return "";
        const me = attendees.find((a) => a.self);
        return me?.responseStatus ?? "";
      },
    },
    // attachments: compact count, with "(N Docs)" suffix when at least
    // one is a Google Doc — meeting-notes / Gemini Notes show up here,
    // and surfacing them by default lets agents notice "this event has
    // a transcript" without having to expand into `calendar get`.
    {
      name: "attachments",
      extract: (item) => {
        const a = item.attachments as Array<{ mimeType?: string }> | undefined;
        if (!a?.length) return "";
        const docs = a.filter((x) => x.mimeType === "application/vnd.google-apps.document").length;
        return docs > 0 && docs < a.length
          ? `${a.length} (${docs} Doc${docs === 1 ? "" : "s"})`
          : `${a.length}`;
      },
    },
  ];
}

function schemaWithExtras(extras: string[]): FieldDef[] {
  const base = baseSchema();
  for (const extra of extras) {
    switch (extra) {
      case "status":
        base.push(
          mapEnum(
            "status",
            { confirmed: "ok", tentative: "tentative", cancelled: "cancelled" },
            "unknown",
          ),
        );
        break;
      case "organizer":
        base.push(pluck("organizer", "email", "organizer"));
        break;
      case "availability":
        base.push({
          name: "availability",
          extract: (item) => availabilityOf(item as calendar_v3.Schema$Event),
        });
        break;
      case "location":
        base.push(truncated("location", 40));
        break;
      case "attendees":
        base.push({
          name: "attendees",
          extract: (item) => {
            const a = item.attendees as
              | Array<{ email?: string; responseStatus?: string }>
              | undefined;
            if (!a?.length) return "";
            const counts = a.reduce(
              (acc, x) => {
                const key = x.responseStatus ?? "other";
                acc[key] = (acc[key] ?? 0) + 1;
                return acc;
              },
              {} as Record<string, number>,
            );
            return `${a.length} (${Object.entries(counts)
              .map(([k, v]) => `${v} ${k}`)
              .join(", ")})`;
          },
        });
        break;
      case "eventType":
        base.push(field("eventType"));
        break;
      case "htmlLink":
        base.push(field("htmlLink"));
        break;
      case "description":
        base.push(truncated("description", 100));
        break;
      case "hangoutLink":
        base.push(field("hangoutLink"));
        break;
      case "join_url":
        // Provider-uniform tappable join link. Resolution chain (structured →
        // hangoutLink → description/location scrape) lives in conference.ts;
        // resolves Teams/Zoom/Webex meetings that carry no conferenceData.
        base.push(
          computed("join_url", (item) =>
            resolveJoinUrl(item as unknown as calendar_v3.Schema$Event),
          ),
        );
        break;
      case "conference":
        // Provider label (Google Meet / Zoom / Microsoft Teams / Webex).
        base.push(
          computed(
            "conference",
            (item) =>
              extractConference(item as unknown as calendar_v3.Schema$Event)?.provider ?? "",
          ),
        );
        break;
      case "conference_source":
        // Which path resolved join_url: conferenceData | hangoutLink |
        // description | location. Lets a consumer trust a structured hit and
        // treat a description/location scrape as best-effort.
        base.push(
          computed(
            "conference_source",
            (item) => extractConference(item as unknown as calendar_v3.Schema$Event)?.source ?? "",
          ),
        );
        break;
      default:
        // Unreachable: parseFieldList refuses unknown names up front.
        break;
    }
  }
  return base;
}

export async function calendarEventsCommand(account: string, args: string[]): Promise<string> {
  const flags = parseEventsFlags(args);

  // Only a week shortcut needs the account's weekStart preference — keep every
  // other invocation to a single round trip.
  const weekStart = flags.thisWeek ? await resolveWeekStart(account) : undefined;
  const now = new Date();
  const window = resolveWindow(flags, {
    defaults: {
      from: now.toISOString(),
      to: new Date(now.getTime() + 7 * 24 * 3600 * 1000).toISOString(),
    },
    weekStartDay: weekStart?.day,
    now,
  });
  const from = window.from as string;
  const to = window.to as string;

  const api = await calendarClient(account);
  const requestParams: calendar_v3.Params$Resource$Events$List = {
    calendarId: flags.calendar,
    timeMin: from,
    timeMax: to,
    maxResults: flags.limit,
    singleEvents: flags.singleEvents,
    orderBy: flags.singleEvents ? "startTime" : undefined,
    q: flags.query,
  };

  let data: calendar_v3.Schema$Events;
  try {
    const res = await api.events.list(requestParams);
    data = res.data;
  } catch (err) {
    const translated = translateGoogleError(err, {
      account,
      operation: "calendar.events.list",
    });
    // Enrich NOT_FOUND with calendar-specific recovery hints; the generic
    // translator doesn't know the request was scoped to a calendarId.
    if (translated.code === "NOT_FOUND") {
      throw new AxiError(
        `Calendar '${flags.calendar}' not found${flags.calendar === "primary" ? "" : ` (or ${account} doesn't have access)`}`,
        "CALENDAR_NOT_FOUND",
        [
          `Run \`gws-axi calendar calendars --account ${account}\` to list accessible calendars`,
          `Use --calendar primary to query ${account}'s default calendar`,
        ],
      );
    }
    throw translated;
  }

  const items = (data.items ?? []) as Array<Record<string, unknown>>;
  const schema = schemaWithExtras(flags.extraFields);

  const header: Record<string, unknown> = { account };
  if (flags.calendar !== "primary") {
    header.calendar = flags.calendar;
  }

  const summary: Record<string, unknown> = {
    count: items.length,
    range: `${toLocalOffsetISO(from)} → ${toLocalOffsetISO(to)}`,
  };
  if (weekStart) {
    summary.week_start = `${weekStart.label} (${weekStart.source})`;
  }
  if (flags.query) {
    summary.query = flags.query;
  }
  if (data.nextPageToken) {
    summary.more_available = true;
  }

  // The calendar's own zone, when it isn't ours: times are shown in local
  // offset either way, but a mismatched calendar setting is worth knowing.
  if (data.timeZone && data.timeZone !== localZone()) {
    summary.times = `shown in local time (${localZone()}); this calendar's zone is ${data.timeZone}`;
  }

  const suggestions: string[] = [];
  if (items.length > 0) {
    suggestions.push(
      `Run \`gws-axi calendar get <id>\` for full event details (id is the first column)`,
    );
    if (data.nextPageToken) {
      suggestions.push(
        `Increase --limit or narrow --from/--to to see more events (currently capped at ${flags.limit})`,
      );
    }
    if (flags.extraFields.length === 0) {
      suggestions.push(`Add \`--fields attendees,location,status\` to show more columns`);
    }
    if (flags.calendar === "primary") {
      suggestions.push(
        `Query a different calendar with \`--calendar <id>\` (list them with \`gws-axi calendar calendars\`)`,
      );
    }
    // Disclose when any join_url was scraped from description/location text
    // rather than read from structured conferenceData — the scrape is
    // provider-anchored but best-effort, so a consumer should verify.
    const conferenceRequested = flags.extraFields.some((f) =>
      ["join_url", "conference", "conference_source"].includes(f),
    );
    if (conferenceRequested) {
      const scraped = items.filter(
        (it) => extractConference(it as unknown as calendar_v3.Schema$Event)?.fromScrape,
      ).length;
      if (scraped > 0) {
        suggestions.push(
          `${scraped} join_url${scraped === 1 ? "" : "s"} scraped from event description/location text (no structured conferenceData) — verify before use`,
        );
      }
    }
  } else {
    // Empty-result-specific hints — don't recycle the general ones above.
    if (flags.query) {
      suggestions.push(
        `Remove --query to show all events in the range, or try a broader search term`,
      );
    }
    suggestions.push(
      `Broaden the time range with --from / --to (current: ${toLocalOffsetISO(from)} → ${toLocalOffsetISO(to)})`,
    );
    if (!flags.thisWeek) {
      suggestions.push(`Try \`--this-week\` for the current week, or \`--today\` for just today`);
    }
    if (flags.calendar === "primary") {
      suggestions.push(
        `Try a different calendar with \`--calendar <id>\` (list them with \`gws-axi calendar calendars\`)`,
      );
    }
  }

  return renderListResponse({
    header,
    summary,
    name: "events",
    items,
    schema,
    suggestions,
    emptyMessage: flags.query
      ? `no events matched "${flags.query}" in the given time range`
      : "no events found in the given time range",
  });
}
