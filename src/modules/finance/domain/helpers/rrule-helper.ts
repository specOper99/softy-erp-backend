import { RRule, type Frequency } from 'rrule';
import { RecurringFrequency } from '../entities/recurring-transaction.entity';

const FREQUENCY_MAP: Record<RecurringFrequency, { freq: Frequency; intervalMultiplier: number }> = {
  [RecurringFrequency.DAILY]: { freq: RRule.DAILY, intervalMultiplier: 1 },
  [RecurringFrequency.WEEKLY]: { freq: RRule.WEEKLY, intervalMultiplier: 1 },
  [RecurringFrequency.BIWEEKLY]: { freq: RRule.WEEKLY, intervalMultiplier: 2 },
  [RecurringFrequency.MONTHLY]: { freq: RRule.MONTHLY, intervalMultiplier: 1 },
  [RecurringFrequency.QUARTERLY]: { freq: RRule.MONTHLY, intervalMultiplier: 3 },
  [RecurringFrequency.YEARLY]: { freq: RRule.YEARLY, intervalMultiplier: 1 },
};

/**
 * RFC 5545 mirror of a rule's frequency and interval, stored for interchange only. Due dates come from
 * `nextOccurrence`: rrule skips months without the start day, while rules here clamp to the month end.
 */
export function toRruleString(frequency: RecurringFrequency, interval: number, startDate: string): string {
  const mapping = FREQUENCY_MAP[frequency];
  return new RRule({
    freq: mapping.freq,
    interval: interval * mapping.intervalMultiplier,
    dtstart: new Date(`${startDate}T00:00:00Z`),
  }).toString();
}
