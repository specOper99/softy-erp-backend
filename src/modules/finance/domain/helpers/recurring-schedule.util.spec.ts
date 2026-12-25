import { RecurringFrequency } from '../entities/recurring-transaction.entity';
import { isScheduleFinished, nextOccurrence } from './recurring-schedule.util';

describe('recurring-schedule.util', () => {
  it.each([
    [RecurringFrequency.DAILY, 1, '2026-01-31', '2026-02-01'],
    [RecurringFrequency.DAILY, 3, '2026-01-31', '2026-02-03'],
    [RecurringFrequency.WEEKLY, 1, '2026-01-31', '2026-02-07'],
    [RecurringFrequency.BIWEEKLY, 1, '2026-01-31', '2026-02-14'],
    [RecurringFrequency.MONTHLY, 1, '2026-01-31', '2026-02-28'],
    [RecurringFrequency.MONTHLY, 1, '2026-02-28', '2026-03-31'],
    [RecurringFrequency.MONTHLY, 2, '2026-01-31', '2026-03-31'],
    [RecurringFrequency.QUARTERLY, 1, '2026-01-31', '2026-04-30'],
    [RecurringFrequency.YEARLY, 1, '2026-01-31', '2027-01-31'],
    // A rule the old code moved to Mar 3 returns to its own day.
    [RecurringFrequency.MONTHLY, 1, '2026-03-03', '2026-03-31'],
  ])('%s every %i after %s is %s', (frequency, interval, after, expected) => {
    expect(nextOccurrence({ startDate: '2026-01-31', frequency, interval }, after)).toBe(expected);
  });

  it('starts on the start date', () => {
    const rule = { startDate: '2026-01-31', frequency: RecurringFrequency.MONTHLY, interval: 1 };
    expect(nextOccurrence(rule, '2026-01-01')).toBe('2026-01-31');
  });

  it.each([
    [{ endDate: '2026-03-15', maxOccurrences: null, runCount: 9 }, '2026-03-15', false],
    [{ endDate: '2026-03-15', maxOccurrences: null, runCount: 0 }, '2026-03-16', true],
    [{ endDate: null, maxOccurrences: 2, runCount: 1 }, '2026-03-15', false],
    [{ endDate: null, maxOccurrences: 2, runCount: 2 }, '2026-03-15', true],
  ])('%j on %s: finished = %s', (limits, dueDate, expected) => {
    expect(isScheduleFinished(limits, dueDate)).toBe(expected);
  });
});
