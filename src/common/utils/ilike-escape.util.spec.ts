import { phoneSearchDigits } from './ilike-escape.util';

describe('phoneSearchDigits', () => {
  it.each([
    ['0770 123 4567', '7701234567'],
    ['+964 770-123-4567', '7701234567'],
    ['00964770', '770'],
    ['\u0660\u0667\u0667\u0660', '770'],
    ['\u06F0\u06F7\u06F7\u06F0', '770'],
    ['964', '964'],
    ['12', null],
    ['Sara 0770', null],
    ['2032-03-10', '20320310'],
  ])('%s -> %s', (term, expected) => {
    expect(phoneSearchDigits(term)).toBe(expected);
  });
});
