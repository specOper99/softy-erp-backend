import { RecurringFrequency, type RecurringTransaction } from '../entities/recurring-transaction.entity';
import { addDays, addMonths } from './calendar-date.util';

const DAY_MS = 24 * 60 * 60 * 1000;

const STEP: Record<RecurringFrequency, { days: number } | { months: number }> = {
  [RecurringFrequency.DAILY]: { days: 1 },
  [RecurringFrequency.WEEKLY]: { days: 7 },
  [RecurringFrequency.BIWEEKLY]: { days: 14 },
  [RecurringFrequency.MONTHLY]: { months: 1 },
  [RecurringFrequency.QUARTERLY]: { months: 3 },
  [RecurringFrequency.YEARLY]: { months: 12 },
};

type Schedule = Pick<RecurringTransaction, 'startDate' | 'frequency' | 'interval'>;
type Limits = Pick<RecurringTransaction, 'endDate' | 'maxOccurrences' | 'runCount'>;

/**
 * The first due date after `after`. Counted from `startDate` every time rather than from the last
 * run, so a rule that starts on Jan 31 runs on Feb 28 and is back on Mar 31.
 */
export function nextOccurrence({ startDate, frequency, interval }: Schedule, after: string): string {
  if (after < startDate) return startDate;

  const step = STEP[frequency];
  if ('days' in step) {
    const stepDays = step.days * interval;
    const elapsedDays = Math.round((Date.parse(after) - Date.parse(startDate)) / DAY_MS);
    return addDays(startDate, (Math.floor(elapsedDays / stepDays) + 1) * stepDays);
  }

  const stepMonths = step.months * interval;
  let count = Math.floor(monthsBetween(startDate, after) / stepMonths);
  while (addMonths(startDate, count * stepMonths) <= after) count += 1;
  return addMonths(startDate, count * stepMonths);
}

/** Whether nothing may be posted on `dueDate`: it is past the (inclusive) end date, or all runs are used up. */
export function isScheduleFinished({ endDate, maxOccurrences, runCount }: Limits, dueDate: string): boolean {
  if (endDate && dueDate > endDate) return true;
  return maxOccurrences !== null && maxOccurrences !== undefined && runCount >= maxOccurrences;
}

function monthsBetween(from: string, to: string): number {
  const start = new Date(from);
  const end = new Date(to);
  return (end.getUTCFullYear() - start.getUTCFullYear()) * 12 + (end.getUTCMonth() - start.getUTCMonth());
}
