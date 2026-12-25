/**
 * Booking window utilities for computing booking time ranges and detecting overlaps.
 * Supports the staff conflict engine (T7).
 */

import { addMinutes } from 'date-fns';
import { calendarDateInZone, startOfDayInZone } from '../../../finance/domain/helpers/calendar-date.util';

export interface BookingWindow {
  start: Date;
  end: Date;
}

/**
 * Parse start time string (HH:mm) into hours and minutes.
 */
function parseTimeString(time: string): { hours: number; minutes: number } {
  const parts = time.split(':');
  const hoursStr = parts[0];
  const minutesStr = parts[1];

  if (!hoursStr || !minutesStr) {
    throw new Error(`Invalid time format: ${time}. Expected HH:mm format.`);
  }

  const hours = Number.parseInt(hoursStr, 10);
  const minutes = Number.parseInt(minutesStr, 10);

  if (isNaN(hours) || isNaN(minutes) || hours < 0 || hours > 23 || minutes < 0 || minutes > 59) {
    throw new Error(`Invalid time format: ${time}. Expected HH:mm format.`);
  }

  return { hours, minutes };
}

/**
 * Parse eventDate and startTime into a combined Date object.
 * Uses the date part from eventDate and sets hours/minutes from startTime.
 *
 * @param eventDate - The date of the event (time component is ignored)
 * @param startTime - Start time in HH:mm format (e.g., "14:30")
 * @returns Combined Date with eventDate's date and startTime's hours/minutes
 */
export function parseStartDateTime(eventDate: Date, startTime: string): Date {
  const { hours, minutes } = parseTimeString(startTime);

  const result = new Date(eventDate);
  result.setHours(hours, minutes, 0, 0);

  return result;
}

/** The instant at which the clock in `timeZone` shows `startTime` on the calendar day `eventDate` falls on there. */
function startInZone(eventDate: Date, startTime: string, timeZone: string): Date {
  const { hours, minutes } = parseTimeString(startTime);
  const wantedMinutes = hours * 60 + minutes;
  const start = addMinutes(startOfDayInZone(calendarDateInZone(eventDate, timeZone), timeZone), wantedMinutes);

  // Off by the size of the shift when the clocks changed between midnight and startTime.
  const [shownHours = 0, shownMinutes = 0] = new Intl.DateTimeFormat('en-GB', {
    timeZone,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  })
    .format(start)
    .split(':')
    .map(Number);
  const drift = wantedMinutes - (shownHours * 60 + shownMinutes);
  return addMinutes(start, ((drift + 2160) % 1440) - 720);
}

/**
 * Compute the booking window (start and end Date objects) from booking data.
 *
 * @param eventDate - The date of the event
 * @param startTime - Start time in HH:mm format (e.g., "14:30")
 * @param durationMinutes - Duration of the booking in minutes
 * @param timeZone - The tenant's timezone. The event's day and start time are read in it; without it the
 *   server's own timezone is used.
 * @returns Object with start and end Date objects
 */
export function computeBookingWindow(
  eventDate: Date,
  startTime: string,
  durationMinutes: number,
  timeZone?: string,
): BookingWindow {
  const start = timeZone ? startInZone(eventDate, startTime, timeZone) : parseStartDateTime(eventDate, startTime);
  const end = addMinutes(start, durationMinutes);

  return { start, end };
}

/**
 * Check if two booking windows overlap using half-open intervals [start, end).
 * Boundary touching (a.end === b.start) is NOT considered overlap.
 *
 * @param a - First booking window
 * @param b - Second booking window
 * @returns true if windows overlap, false otherwise
 *
 * @example
 * ```typescript
 * // These do NOT overlap (boundary touch)
 * windowsOverlap({ start: new Date('2024-01-01T10:00'), end: new Date('2024-01-01T11:00') },
 *                { start: new Date('2024-01-01T11:00'), end: new Date('2024-01-01T12:00') });
 * // returns false
 *
 * // These DO overlap
 * windowsOverlap({ start: new Date('2024-01-01T10:00'), end: new Date('2024-01-01T11:30') },
 *                { start: new Date('2024-01-01T11:00'), end: new Date('2024-01-01T12:00') });
 * // returns true
 * ```
 */
export function windowsOverlap(a: BookingWindow, b: BookingWindow): boolean {
  // Half-open interval [start, end): overlap if a.start < b.end AND b.start < a.end
  return a.start.getTime() < b.end.getTime() && b.start.getTime() < a.end.getTime();
}
