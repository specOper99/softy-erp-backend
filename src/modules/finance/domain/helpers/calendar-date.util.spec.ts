import {
  addMonths,
  calendarDateInZone,
  resolveReportRange,
  resolveTimeZone,
  startOfDayInZone,
} from './calendar-date.util';

describe('calendar-date.util', () => {
  it.each([
    ['Asia/Baghdad', 'Asia/Baghdad'],
    ['', 'UTC'],
    [null, 'UTC'],
    ['Not/AZone', 'UTC'],
    ['+03:00', 'UTC'], // Postgres would read this as three hours behind
  ])('resolves the timezone %p to %s', (input, expected) => {
    expect(resolveTimeZone(input)).toBe(expected);
  });

  it.each([
    ['2026-01-31', 1, '2026-02-28'],
    ['2028-01-31', 1, '2028-02-29'],
    ['2026-01-31', 2, '2026-03-31'],
    ['2026-03-31', -1, '2026-02-28'],
    ['2026-01-15', -3, '2025-10-15'],
  ])('%s plus %i months is %s', (date, months, expected) => {
    expect(addMonths(date, months)).toBe(expected);
  });

  it.each([
    ['2026-01-01', 'Asia/Baghdad', '2025-12-31T21:00:00.000Z'],
    ['2026-01-01', 'UTC', '2026-01-01T00:00:00.000Z'],
    // Clocks change at 02:00 on these days, so midnight still has the previous offset.
    ['2026-03-08', 'America/New_York', '2026-03-08T05:00:00.000Z'],
    ['2026-03-09', 'America/New_York', '2026-03-09T04:00:00.000Z'],
    ['2026-11-01', 'America/New_York', '2026-11-01T04:00:00.000Z'],
    ['2026-11-02', 'America/New_York', '2026-11-02T05:00:00.000Z'],
  ])('%s in %s starts at %s', (date, timeZone, expected) => {
    expect(startOfDayInZone(date, timeZone).toISOString()).toBe(expected);
  });

  it('knows which day it is for the tenant', () => {
    expect(calendarDateInZone(new Date('2026-01-31T21:00:00Z'), 'Asia/Baghdad')).toBe('2026-02-01');
  });

  it('includes the whole end day for bare dates and keeps a given time as it is', () => {
    expect(resolveReportRange({ startDate: '2026-01-01', endDate: '2026-01-31' }, 'Asia/Baghdad')).toEqual({
      start: new Date('2025-12-31T21:00:00.000Z'),
      end: new Date('2026-01-31T21:00:00.000Z'),
    });
    const { end } = resolveReportRange({ startDate: '2026-01-01', endDate: '2026-01-31T12:00:00.000Z' }, 'UTC');
    expect(end).toEqual(new Date('2026-01-31T12:00:00.001Z')); // exclusive, so noon itself still counts
  });
});
