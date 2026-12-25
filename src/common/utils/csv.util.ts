import type { Options } from 'csv-stringify';
import { stringify } from 'csv-stringify/sync';

/** Text a spreadsheet would run as a formula. Plain numbers and phone numbers may start with a sign. */
const FORMULA_LIKE = /^(?:[=@\t\r]|[+-](?![\d\s().-]*$))/;

/** How every CSV file the app sends is written. */
export const CSV_OPTIONS = {
  bom: true, // Excel garbles Arabic and Kurdish text without it.
  cast: {
    date: (value: Date) => value.toISOString(),
    string: (value: string) => (FORMULA_LIKE.test(value) ? `'${value}` : value),
  },
} satisfies Options;

export const CSV_CONTENT_TYPE = 'text/csv; charset=utf-8';

/** A small file built in memory; stream large ones with `ExportService`. */
export function toCsv(rows: Array<Array<string | number>>): string {
  return stringify(rows, { ...CSV_OPTIONS, relax_column_count: true } as Options);
}
