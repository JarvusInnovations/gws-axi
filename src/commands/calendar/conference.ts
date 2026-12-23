import { randomUUID } from "node:crypto";
import { AxiError } from "axi-sdk-js";
import type { calendar_v3 } from "googleapis";
import { translateGoogleError } from "../../google/client.js";

/**
 * Conferencing / join-URL resolution for calendar events.
 *
 * Google populates the structured `conferenceData` object ONLY when the
 * conference was created through a Google-Calendar-integrated path — native
 * Google Meet, or a third-party add-on installed *in Google Calendar* (e.g.
 * the Zoom-for-GSuite add-on). A Teams/Zoom/Webex meeting that is organized
 * externally and merely *synced onto* the calendar via invite arrives as a
 * plain event: `location` gets a human label ("Microsoft Teams Meeting"), the
 * join URL lands in the `description` body, and `conferenceData` stays null.
 *
 * So a genuinely provider-uniform join URL needs a resolution chain, not a
 * single field:
 *   1. conferenceData video entryPoint uri   (Meet + add-on Zoom/Teams/Webex)
 *   2. hangoutLink                            (legacy Meet, pre-conferenceData)
 *   3. provider-anchored URL scraped from description, then location
 *                                             (externally-organized meetings)
 *
 * The `source` field discloses which link won so a consumer can trust a
 * structured hit and treat a scraped one as best-effort
 * ([principles.md#surface-completeness-limits]).
 */

export type ConferenceSource = "conferenceData" | "hangoutLink" | "description" | "location";

export interface ConferenceEntryPoint {
  type: string; // video | phone | sip | more
  uri: string;
  label: string;
}

export interface ConferenceInfo {
  /** Provider label, e.g. "Google Meet" / "Zoom" / "Microsoft Teams" / "Webex". "" if unknown. */
  provider: string;
  /** Best single tappable join URL. "" when none could be resolved. */
  joinUrl: string;
  /** Which path in the resolution chain produced `joinUrl`. "" when joinUrl is "". */
  source: ConferenceSource | "";
  /** Structured entry points from conferenceData (video/phone/sip/more). Empty when absent. */
  entryPoints: ConferenceEntryPoint[];
  /** True when `joinUrl` came from a description/location text scrape (best-effort, unverified). */
  fromScrape: boolean;
}

/**
 * Provider-anchored URL patterns for scraping a join link out of free text.
 * Anchored to known conferencing hosts + join paths — NOT "any URL" — which
 * is what makes the scrape reliable rather than the fragile grab the naive
 * approach implies. Order is priority when several providers appear.
 */
interface ProviderPattern {
  provider: string;
  re: RegExp;
}

const PROVIDER_PATTERNS: ProviderPattern[] = [
  { provider: "Google Meet", re: /https:\/\/meet\.google\.com\/[a-z0-9-]+/i },
  { provider: "Zoom", re: /https:\/\/[\w.-]*zoom\.us\/(?:j|w|my)\/[^\s<>"]+/i },
  {
    provider: "Microsoft Teams",
    re: /https:\/\/teams\.(?:microsoft|live)\.com\/(?:meet|l\/meetup-join)\/[^\s<>"]+/i,
  },
  {
    provider: "Webex",
    re: /https:\/\/[\w.-]*webex\.com\/(?:meet\/[^\s<>"]+|[^\s<>"/]+\/j\.php\?[^\s<>"]+)/i,
  },
];

/** Identify the conferencing provider from a join URL's host. "" if unrecognized. */
export function detectProvider(url: string): string {
  if (/meet\.google\.com/i.test(url)) return "Google Meet";
  if (/zoom\.us/i.test(url)) return "Zoom";
  if (/teams\.(?:microsoft|live)\.com/i.test(url)) return "Microsoft Teams";
  if (/webex\.com/i.test(url)) return "Webex";
  return "";
}

/**
 * Find the first provider-anchored join URL in a block of free text.
 * Returns the leftmost match across all provider patterns (so the "Join: <url>"
 * line near the top of a Teams/Zoom boilerplate block wins over deeper links),
 * or null when nothing matches.
 */
export function scrapeJoinUrl(text: string): { provider: string; url: string } | null {
  if (!text) return null;
  let best: { provider: string; url: string; index: number } | null = null;
  for (const { provider, re } of PROVIDER_PATTERNS) {
    const m = re.exec(text);
    if (m && (best === null || m.index < best.index)) {
      best = { provider, url: m[0], index: m.index };
    }
  }
  return best ? { provider: best.provider, url: best.url } : null;
}

/**
 * Normalize an event's conferencing into a provider-uniform shape by walking
 * the resolution chain (structured → hangoutLink → description/location scrape).
 * Returns null when the event carries no conferencing signal at all.
 */
export function extractConference(event: calendar_v3.Schema$Event): ConferenceInfo | null {
  const cd = event.conferenceData;
  const entryPoints: ConferenceEntryPoint[] = (cd?.entryPoints ?? []).map((ep) => ({
    type: ep.entryPointType ?? "",
    uri: ep.uri ?? "",
    label: ep.label ?? "",
  }));

  // 1. Structured conferenceData video entry point — the correct source when present.
  const videoEp = entryPoints.find((ep) => ep.type === "video" && ep.uri);
  if (videoEp) {
    return {
      provider: cd?.conferenceSolution?.name ?? detectProvider(videoEp.uri),
      joinUrl: videoEp.uri,
      source: "conferenceData",
      entryPoints,
      fromScrape: false,
    };
  }

  // 2. Legacy Meet hangoutLink (predates conferenceData; Meet-only).
  const hangoutLink = event.hangoutLink ?? "";
  if (hangoutLink) {
    return {
      provider: cd?.conferenceSolution?.name ?? "Google Meet",
      joinUrl: hangoutLink,
      source: "hangoutLink",
      entryPoints,
      fromScrape: false,
    };
  }

  // 3. Scrape the description, then the location — externally-organized
  //    Teams/Zoom/Webex meetings put the URL here with no conferenceData.
  const scrapeTargets: Array<[ConferenceSource, string | null | undefined]> = [
    ["description", event.description],
    ["location", event.location],
  ];
  for (const [src, text] of scrapeTargets) {
    const hit = scrapeJoinUrl(text ?? "");
    if (hit) {
      return {
        provider: hit.provider,
        joinUrl: hit.url,
        source: src,
        entryPoints,
        fromScrape: true,
      };
    }
  }

  // conferenceData present but no usable video link (e.g. phone-only) and no
  // scrape hit — surface the provider, but there's no join URL to give.
  if (cd || entryPoints.length) {
    return {
      provider: cd?.conferenceSolution?.name ?? "",
      joinUrl: "",
      source: "",
      entryPoints,
      fromScrape: false,
    };
  }

  return null;
}

/** Best single tappable join URL for an event, or "" when none resolves. */
export function resolveJoinUrl(event: calendar_v3.Schema$Event): string {
  return extractConference(event)?.joinUrl ?? "";
}

/**
 * The `conference{}` object `get`, `create` and `update` print: provider,
 * join_url and source, each omitted when empty, plus `status` when a create
 * request has not (yet) succeeded.
 */
export function conferenceObject(info: ConferenceInfo, status?: string): Record<string, unknown> {
  const obj: Record<string, unknown> = {};
  if (info.provider) obj.provider = info.provider;
  if (info.joinUrl) obj.join_url = info.joinUrl;
  if (info.source) obj.source = info.source;
  if (status && status !== "success") obj.status = status;
  return obj;
}

/** The `Join <provider>: <url>` help line, flagged when the URL was scraped. */
export function joinHelpLine(info: ConferenceInfo | null): string | undefined {
  if (!info?.joinUrl) return undefined;
  const via = info.fromScrape ? ` (scraped from ${info.source} — verify before use)` : "";
  return `Join ${info.provider || "meeting"}: ${info.joinUrl}${via}`;
}

// ---------------------------------------------------------------------------
// Writes: Google Meet on create and update
// (specs/commands/calendar-conferencing.md § Writes)
// ---------------------------------------------------------------------------

/** `--meet` → "meet", `--no-meet` → "no-meet", neither → undefined (follow the setting). */
export type MeetFlag = "meet" | "no-meet" | undefined;

export function setMeetFlag(current: MeetFlag, arg: string): MeetFlag {
  const next: MeetFlag = arg === "--meet" ? "meet" : "no-meet";
  if (current && current !== next) {
    throw new AxiError("--meet and --no-meet are mutually exclusive", "VALIDATION_ERROR", [
      "Pass one: --meet attaches a Google Meet, --no-meet keeps or takes it off",
      "Pass neither to follow your Calendar auto-add setting",
    ]);
  }
  return next;
}

/** Attendees other than the account itself (case-insensitive). */
export function guestCount(
  attendees: calendar_v3.Schema$EventAttendee[] | null | undefined,
  self: string,
): number {
  const me = self.toLowerCase();
  return (attendees ?? []).filter((a) => a.email && a.email.toLowerCase() !== me && !a.self).length;
}

/** True when the event carries a structured conference (any provider). */
export function hasStructuredConference(event: calendar_v3.Schema$Event): boolean {
  return Boolean(event.conferenceData || event.hangoutLink);
}

const GOOGLE_CONFERENCE_TYPES = new Set(["hangoutsMeet", "eventHangout", "eventNamedHangout"]);

/** True when the event's structured conference is Google's own (Meet or legacy Hangouts). */
export function isGoogleConference(event: calendar_v3.Schema$Event): boolean {
  const cd = event.conferenceData;
  if (!cd) return Boolean(event.hangoutLink);
  const type = cd.conferenceSolution?.key?.type ?? cd.createRequest?.conferenceSolutionKey?.type;
  if (type) return GOOGLE_CONFERENCE_TYPES.has(type);
  // No type at all: a hangoutLink still marks it as Google's.
  return Boolean(event.hangoutLink);
}

/** The body fragment that asks Google to create a Meet. */
export function meetCreateRequest(
  newId: () => string = randomUUID,
): calendar_v3.Schema$ConferenceData {
  return {
    createRequest: {
      requestId: newId(),
      conferenceSolutionKey: { type: "hangoutsMeet" },
    },
  };
}

export type MeetWhy = "--meet" | "calendar auto-add setting";

/**
 * What the write will do about conferencing, decided before the write.
 * - attach: send a create request
 * - remove: send `conferenceData: null`
 * - none: send nothing; `label` is the final `meet:` value, `hint` asks for
 *   the `update --meet` help line, `note` is an extra help line
 * - skip: update only — conferencing was not in question; no `meet:` line
 */
export type MeetDecision =
  | { kind: "attach"; why: MeetWhy }
  | { kind: "remove" }
  | { kind: "none"; label: string; hint?: boolean; note?: string }
  | { kind: "skip" };

type CalendarApi = Pick<calendar_v3.Calendar, "settings" | "calendars" | "events">;

/** The account's `autoAddHangouts` setting, or null when it can't be read. */
async function readAutoAdd(api: CalendarApi): Promise<boolean | null> {
  try {
    const res = await api.settings.get({ setting: "autoAddHangouts" });
    const raw = res.data.value;
    if (raw === "true") return true;
    if (raw === "false") return false;
    return null;
  } catch {
    return null;
  }
}

/** The calendar's allowed conference solution types. Throws the Google error. */
async function allowedTypes(api: CalendarApi, calendarId: string): Promise<string[]> {
  const res = await api.calendars.get({ calendarId });
  return res.data.conferenceProperties?.allowedConferenceSolutionTypes ?? [];
}

/**
 * Check the calendar allows Meet. Under `--meet` a refusal or failed read is
 * an error before any write; by default it is a `none` decision.
 */
async function attachIfAllowed(
  api: CalendarApi,
  account: string,
  calendarId: string,
  why: MeetWhy,
): Promise<MeetDecision> {
  let types: string[];
  try {
    types = await allowedTypes(api, calendarId);
  } catch (err) {
    if (why === "--meet") {
      throw translateGoogleError(err, { account, operation: "calendar.calendars.get" });
    }
    return {
      kind: "none",
      label: "none (calendar unreadable)",
      hint: true,
      note: `Could not read calendar '${calendarId}' to check it allows Google Meet, so none was attached`,
    };
  }
  if (types.includes("hangoutsMeet")) return { kind: "attach", why };
  const listed = types.length > 0 ? types.join(", ") : "none";
  if (why === "--meet") {
    throw new AxiError(
      `Calendar '${calendarId}' does not allow Google Meet (allowed conference types: ${listed}). Nothing was written`,
      "MEET_NOT_ALLOWED",
      [
        "Run the same command without --meet to write the event with no conference",
        "Or write to a calendar that allows Meet with --calendar <id>",
      ],
    );
  }
  return {
    kind: "none",
    label: "none (Meet not allowed on this calendar)",
    note: `Calendar '${calendarId}' does not allow Google Meet (allowed conference types: ${listed}), so none was attached`,
  };
}

/** The setting-driven attach shared by create and update's first-guest case. */
async function followSetting(
  api: CalendarApi,
  account: string,
  calendarId: string,
): Promise<MeetDecision> {
  const autoAdd = await readAutoAdd(api);
  if (autoAdd === null) {
    return {
      kind: "none",
      label: "none (setting unreadable)",
      hint: true,
      note: "Could not read your Calendar auto-add setting (autoAddHangouts), so no Meet was attached",
    };
  }
  if (!autoAdd) return { kind: "none", label: "none (auto-add off)", hint: true };
  return attachIfAllowed(api, account, calendarId, "calendar auto-add setting");
}

/** Decide conferencing for `calendar create`. Reads only what the decision needs. */
export async function decideCreateMeet(opts: {
  api: CalendarApi;
  account: string;
  calendarId: string;
  flag: MeetFlag;
  attendees: calendar_v3.Schema$EventAttendee[] | undefined;
}): Promise<MeetDecision> {
  const { api, account, calendarId, flag, attendees } = opts;
  if (flag === "no-meet") return { kind: "none", label: "none (--no-meet)" };
  if (flag === "meet") return attachIfAllowed(api, account, calendarId, "--meet");
  if (guestCount(attendees, account) === 0) {
    return { kind: "none", label: "none (no guests)", hint: true };
  }
  return followSetting(api, account, calendarId);
}

/** Decide conferencing for `calendar update`, given the event before and the patch's attendees. */
export async function decideUpdateMeet(opts: {
  api: CalendarApi;
  account: string;
  calendarId: string;
  flag: MeetFlag;
  before: calendar_v3.Schema$Event;
  /** The attendee list the patch sends, or undefined when attendees don't change. */
  patchAttendees: calendar_v3.Schema$EventAttendee[] | undefined;
}): Promise<MeetDecision> {
  const { api, account, calendarId, flag, before, patchAttendees } = opts;
  const existing = extractConference(before);
  const provider = existing?.provider || "a conference";

  if (flag === "no-meet") {
    if (!hasStructuredConference(before)) {
      const note =
        existing?.fromScrape && existing.joinUrl
          ? `The ${existing.provider} link in the event's ${existing.source} is text, not an attached conference; --no-meet leaves it`
          : undefined;
      return { kind: "none", label: "none (--no-meet)", note };
    }
    if (!isGoogleConference(before)) {
      throw new AxiError(
        `Event '${before.id ?? ""}' has a ${provider} conference from a Calendar add-on, not a Google Meet. Nothing was written`,
        "CONFERENCE_NOT_MEET",
        [
          "Remove it with that provider's add-on in Google Calendar",
          "Or run the same command without --no-meet to make the other changes",
        ],
      );
    }
    return { kind: "remove" };
  }

  if (flag === "meet") {
    if (hasStructuredConference(before)) {
      return { kind: "none", label: `kept (already had ${provider})` };
    }
    return attachIfAllowed(api, account, calendarId, "--meet");
  }

  // Default: only the first-guest transition is in question.
  if (patchAttendees === undefined) return { kind: "skip" };
  if (guestCount(before.attendees, account) > 0) return { kind: "skip" };
  if (guestCount(patchAttendees, account) === 0) return { kind: "skip" };
  if (hasStructuredConference(before)) {
    return { kind: "none", label: `kept (already had ${provider})` };
  }
  return followSetting(api, account, calendarId);
}

/** The body change a decision makes, or undefined when it makes none. */
export function meetPatch(
  decision: MeetDecision,
  newId?: () => string,
): calendar_v3.Schema$ConferenceData | null | undefined {
  if (decision.kind === "attach") return meetCreateRequest(newId);
  if (decision.kind === "remove") return null;
  return undefined;
}

/** Bounded re-reads while Google finishes a Meet (spec: 3 reads, 1 s apart). */
export const MEET_POLL = { attempts: 3, delayMs: 1000 };

/** The create request's status on a written event, or "" when it carries none. */
export function createStatus(event: calendar_v3.Schema$Event): string {
  return event.conferenceData?.createRequest?.status?.statusCode ?? "";
}

/**
 * Re-read the event while its create request is `pending`. Returns the latest
 * copy; a failed re-read keeps the copy in hand (the write already happened).
 */
export async function settleConference(
  api: CalendarApi,
  calendarId: string,
  event: calendar_v3.Schema$Event,
): Promise<calendar_v3.Schema$Event> {
  let current = event;
  for (let i = 0; i < MEET_POLL.attempts && createStatus(current) === "pending"; i++) {
    await new Promise((resolve) => setTimeout(resolve, MEET_POLL.delayMs));
    try {
      const res = await api.events.get({ calendarId, eventId: event.id ?? "" });
      current = res.data;
    } catch {
      return current;
    }
  }
  return current;
}

export interface MeetReport {
  /** The `meet:` value, or undefined when no line is shown. */
  meet: string | undefined;
  /** The `conference{}` object when the written event has a conference. */
  conference: Record<string, unknown> | undefined;
  help: string[];
  /** A `warning:` for the action block. */
  warning?: string;
  /** True when what `--meet` asked for did not happen (exit 1). */
  failed: boolean;
}

/** Turn a decision and the written (and settled) event into the output parts. */
export function meetReport(opts: {
  decision: MeetDecision;
  event: calendar_v3.Schema$Event;
  calendarId: string;
}): MeetReport {
  const { decision, event, calendarId } = opts;
  const id = event.id ?? "";
  const calFlag = ` --calendar ${calendarId}`;
  const help: string[] = [];
  let meet: string | undefined;
  let warning: string | undefined;
  let failed = false;
  const status = createStatus(event);

  switch (decision.kind) {
    case "attach":
      if (status === "failure") {
        meet = `failed (${decision.why})`;
        warning = `Google could not create the Meet for event '${id}'; the event was written without one`;
        help.push(
          `Run \`gws-axi calendar update ${id} --meet${calFlag}\` to try again with a new request`,
        );
        failed = decision.why === "--meet";
      } else {
        meet = `added (${decision.why})`;
        if (status === "pending") {
          help.push(
            `Google is still creating the Meet. Run \`gws-axi calendar get ${id}${calFlag}\` to read the join link`,
          );
        }
      }
      break;
    case "remove":
      meet = "removed (--no-meet)";
      break;
    case "none":
      meet = decision.label;
      if (decision.note) help.push(decision.note);
      if (decision.hint) {
        help.push(`Run \`gws-axi calendar update ${id} --meet${calFlag}\` to attach a Google Meet`);
      }
      break;
    case "skip":
      break;
  }

  let conference: Record<string, unknown> | undefined;
  const info = extractConference(event);
  if (info && (hasStructuredConference(event) || info.joinUrl)) {
    const shown =
      decision.kind === "attach" && !info.provider ? { ...info, provider: "Google Meet" } : info;
    conference = conferenceObject(shown, status);
    const join = joinHelpLine(shown);
    if (join) help.unshift(join);
  }
  return { meet, conference, help, warning, failed };
}
