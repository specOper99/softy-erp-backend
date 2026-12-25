import { RecurringFrequency } from '../entities/recurring-transaction.entity';
import { toRruleString } from './rrule-helper';

describe('rrule-helper', () => {
  describe('toRruleString', () => {
    it('maps DAILY 1 to FREQ=DAILY;INTERVAL=1', () => {
      const rule = toRruleString(RecurringFrequency.DAILY, 1, '2026-01-01');
      expect(rule).toContain('FREQ=DAILY');
      expect(rule).toContain('INTERVAL=1');
    });

    it('maps BIWEEKLY 1 to FREQ=WEEKLY;INTERVAL=2', () => {
      const rule = toRruleString(RecurringFrequency.BIWEEKLY, 1, '2026-01-01');
      expect(rule).toContain('FREQ=WEEKLY');
      expect(rule).toContain('INTERVAL=2');
    });

    it('maps QUARTERLY 1 to FREQ=MONTHLY;INTERVAL=3', () => {
      const rule = toRruleString(RecurringFrequency.QUARTERLY, 1, '2026-01-01');
      expect(rule).toContain('FREQ=MONTHLY');
      expect(rule).toContain('INTERVAL=3');
    });

    it('honours user-supplied interval multiplier', () => {
      const rule = toRruleString(RecurringFrequency.MONTHLY, 2, '2026-01-01');
      expect(rule).toContain('INTERVAL=2');
    });
  });
});
