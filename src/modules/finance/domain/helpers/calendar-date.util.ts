/**
 * Calendar dates are 'YYYY-MM-DD' strings, the form Postgres `date` columns come back in.
 * They have no time and no zone, so they are only turned into an instant through a tenant's timezone.
 */
const DAY_MS = 24 * 60 * 60 * 1000;
const CALENDAR_DATE = /^\d{4}-\d{2}-\d{2}$/;
const DEFAULT_TIME_ZONE = 'UTC';

/** `tenants.timezone` is free text: anything both Intl and Postgres do not read the same way becomes UTC. */
export function resolveTimeZone(timeZone: string | null | undefined): string {
  // Offsets such as "+03:00" are refused: Postgres reads their sign the other way round.
  if (!timeZone || !/^[A-Za-z]/.test(timeZone)) return DEFAULT_TIME_ZONE;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone });
    return timeZone;
  } catch {
    return DEFAULT_TIME_ZONE;
  }
}

/** The date part of an ISO string, with or without a time. */
export function toCalendarDate(value: string): string {
  return value.slice(0, 10);
}

/** The calendar date it is in `timeZone` at `instant`. */
export function calendarDateInZone(instant: Date, timeZone: string): string {
  return wallClockAsUtc(instant, timeZone).toISOString().slice(0, 10);
}

export function addDays(date: string, days: number): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);
}

/** Month-end clamps: Jan 31 + 1 month is Feb 28, and Jan 31 + 2 months is Mar 31. */
export function addMonths(date: string, months: number): string {
  const from = new Date(`${date}T00:00:00Z`);
  const year = from.getUTCFullYear();
  const month = from.getUTCMonth() + months;
  const lastDay = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  return new Date(Date.UTC(year, month, Math.min(from.getUTCDate(), lastDay))).toISOString().slice(0, 10);
}

/** The instant at which `date` begins in `timeZone`. */
export function startOfDayInZone(date: string, timeZone: string): Date {
  const midnightAsUtc = Date.parse(`${date}T00:00:00Z`);
  // The offset is looked up twice because it can differ on either side of a daylight-saving change.
  const firstGuess = midnightAsUtc - zoneOffsetMs(new Date(midnightAsUtc), timeZone);
  return new Date(midnightAsUtc - zoneOffsetMs(new Date(firstGuess), timeZone));
}

/** Midday on `date` in `timeZone`: shows as the same day to a reader in almost any other timezone. */
export function middayInZone(date: string, timeZone: string): Date {
  return new Date(startOfDayInZone(date, timeZone).getTime() + DAY_MS / 2);
}

/**
 * Turn a report's start/end input into the half-open range [start, end).
 * A bare end date covers that whole day in the tenant's timezone; a value with a time is used as given.
 */
export function resolveReportRange(
  range: { startDate: string; endDate: string },
  timeZone: string,
): { start: Date; end: Date } {
  return {
    start: resolveRangeStart(range.startDate, timeZone),
    end: resolveRangeEnd(range.endDate, timeZone),
  };
}

/** The instant a filter's start date begins at (inclusive). */
export function resolveRangeStart(startDate: string, timeZone: string): Date {
  return CALENDAR_DATE.test(startDate) ? startOfDayInZone(startDate, timeZone) : new Date(startDate);
}

/** The instant a filter's end date stops at (exclusive): the end of that day, or just after the time given. */
export function resolveRangeEnd(endDate: string, timeZone: string): Date {
  return CALENDAR_DATE.test(endDate)
    ? startOfDayInZone(addDays(endDate, 1), timeZone)
    : new Date(Date.parse(endDate) + 1);
}

/** The tenant calendar date a report input falls on, whether or not it carries a time. */
export function reportCalendarDate(value: string, timeZone: string): string {
  return CALENDAR_DATE.test(value) ? value : calendarDateInZone(new Date(value), timeZone);
}

function zoneOffsetMs(instant: Date, timeZone: string): number {
  return wallClockAsUtc(instant, timeZone).getTime() - Math.floor(instant.getTime() / 1000) * 1000;
}

/** A Date whose UTC fields read as the wall clock in `timeZone` at `instant`. */
function wallClockAsUtc(instant: Date, timeZone: string): Date {
  // The Swedish locale formats as "2026-01-31 14:05:00", which is ISO once the space is replaced.
  const wallClock = new Intl.DateTimeFormat('sv-SE', { timeZone, dateStyle: 'short', timeStyle: 'medium' });
  return new Date(`${wallClock.format(instant).replace(' ', 'T')}Z`);
}
