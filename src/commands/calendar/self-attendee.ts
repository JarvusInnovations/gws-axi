import { AxiError } from "axi-sdk-js";
import type { calendar_v3 } from "googleapis";

/**
 * The organizer on the guest list. The Calendar API lists exactly the
 * attendees it is given and never adds the organizer; the web UI does. See
 * specs/commands/calendar-attendees.md.
 */

export type SelfAttendee = "added" | "already listed" | "omitted (--no-self)" | "n/a (no guests)";

export function sameEmail(a: string | null | undefined, b: string | null | undefined): boolean {
  return Boolean(a && b && a.toLowerCase() === b.toLowerCase());
}

function lists(attendees: calendar_v3.Schema$EventAttendee[], self: string): boolean {
  return attendees.some((a) => sameEmail(a.email, self));
}

/** Refuse an address given in two attendee lists that contradict each other. */
export function rejectOverlap(a: string[], aFlag: string, b: string[], bFlag: string): void {
  const clash = a.filter((x) => b.some((y) => sameEmail(x, y)));
  if (clash.length > 0) {
    throw new AxiError(
      `${clash.join(", ")} given in both ${aFlag} and ${bFlag}`,
      "VALIDATION_ERROR",
      [`List each guest once: ${aFlag} for required, ${bFlag} for optional`],
    );
  }
}

/** Addresses of the optional guests on an event, as Google returned them. */
export function optionalEmails(event: calendar_v3.Schema$Event): string[] {
  return (event.attendees ?? []).filter((a) => a.optional && a.email).map((a) => a.email as string);
}

/**
 * The create request's attendee list: required guests, then optional ones
 * (`optional: true`), then self as an accepted required guest unless already
 * listed or `--no-self`. Self is never optional.
 */
export function withSelf(
  emails: string[],
  self: string,
  noSelf: boolean,
  optional: string[] = [],
): { attendees: calendar_v3.Schema$EventAttendee[] | undefined; selfAttendee: SelfAttendee } {
  rejectOverlap(emails, "--attendees", optional, "--optional-attendees");
  if (optional.some((e) => sameEmail(e, self))) {
    throw new AxiError(
      `${self} is the account creating the event and cannot be an optional guest`,
      "VALIDATION_ERROR",
      [
        "Drop it from --optional-attendees: you are added as a required guest",
        "Or pass --no-self to organize without being on the guest list",
      ],
    );
  }
  if (emails.length === 0 && optional.length === 0) {
    return { attendees: undefined, selfAttendee: "n/a (no guests)" };
  }
  const attendees: calendar_v3.Schema$EventAttendee[] = [
    ...emails.map((email) => ({ email })),
    ...optional.map((email) => ({ email, optional: true })),
  ];
  if (lists(attendees, self)) return { attendees, selfAttendee: "already listed" };
  if (noSelf) return { attendees, selfAttendee: "omitted (--no-self)" };
  attendees.push({ email: self, responseStatus: "accepted" });
  return { attendees, selfAttendee: "added" };
}

/**
 * The warning `update` prints when an attendee change leaves an event with
 * guests whose organizer — the signed-in account — is no longer one of them.
 * Fires only for --remove-attendees / --replace-attendees, and for a remove
 * only when self was on the list before.
 */
export function organizerDroppedWarning(opts: {
  self: string;
  calendar: string;
  before: calendar_v3.Schema$Event;
  after: calendar_v3.Schema$Event;
  replaced: boolean;
  removed: boolean;
}): string | undefined {
  const { self, calendar, before, after, replaced, removed } = opts;
  if (!replaced && !removed) return undefined;
  const guests = after.attendees ?? [];
  if (guests.length === 0 || lists(guests, self)) return undefined;
  if (!sameEmail(after.organizer?.email ?? before.organizer?.email, self)) return undefined;
  if (!replaced && !lists(before.attendees ?? [], self)) return undefined;
  const calendarFlag = calendar === "primary" ? "" : ` --calendar ${calendar}`;
  return (
    `${self} organizes this event but is no longer on its guest list. ` +
    `Run \`gws-axi calendar update ${after.id ?? before.id} --add-attendees ${self}${calendarFlag} --account ${self}\` to add them back`
  );
}
