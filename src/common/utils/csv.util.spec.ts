import { toCsv } from './csv.util';

describe('toCsv', () => {
  it('quotes names that hold commas and allows sections of different width', () => {
    expect(toCsv([['STAFF'], ['Name', 'Tasks'], ['Ali, Omar', 3], ['=1+1', -2]])).toBe(
      `\uFEFFSTAFF\nName,Tasks\n"Ali, Omar",3\n'=1+1,-2\n`,
    );
  });
});
