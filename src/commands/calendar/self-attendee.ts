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

/** The create request's attendee list, with self added unless listed or `--no-self`. */
export function withSelf(
  emails: string[],
  self: string,
  noSelf: boolean,
): { attendees: calendar_v3.Schema$EventAttendee[] | undefined; selfAttendee: SelfAttendee } {
  if (emails.length === 0) return { attendees: undefined, selfAttendee: "n/a (no guests)" };
  const attendees: calendar_v3.Schema$EventAttendee[] = emails.map((email) => ({ email }));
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
