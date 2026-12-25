import type { SelectQueryBuilder } from 'typeorm';

const BACKSLASH = String.fromCodePoint(92);

/**
 * Escape special ILIKE pattern characters in a user-supplied search string.
 *
 * PostgreSQL ILIKE treats `%` (any sequence of characters) and `_` (any single
 * character) as wildcards, and `\` as the escape character. Without escaping,
 * user input like "100%" or "a_b" will match unintended rows, and an input
 * consisting only of wildcards could cause the DB to scan every row.
 *
 * Usage:
 *   qb.andWhere('entity.name ILIKE :search ESCAPE \'\\\'', { search: `%${escapeLike(input)}%` });
 *
 * The `ESCAPE '\'` clause tells PostgreSQL that `\` is the escape character.
 */
export function escapeLike(value: string): string {
  // Escape backslash first (it is the escape character), then % and _
  return value
    .replaceAll(BACKSLASH, BACKSLASH.repeat(2))
    .replaceAll('%', `${BACKSLASH}%`)
    .replaceAll('_', `${BACKSLASH}_`);
}

const EASTERN_DIGITS = /[\u0660-\u0669\u06F0-\u06F9]/g;
const EASTERN_DIGIT_LIST = '٠١٢٣٤٥٦٧٨٩۰۱۲۳۴۵۶۷۸۹';
const LATIN_DIGIT_LIST = '01234567890123456789';
const MIN_PHONE_DIGITS = 3;

/**
 * The digits of a typed phone number without the Iraqi country or trunk prefix, so `0770 123`,
 * `+964770123` and `00964770123` all give `770123`. Returns null when the text is not a phone number.
 */
export function phoneSearchDigits(term: string): string | null {
  const latin = term.replaceAll(EASTERN_DIGITS, (digit) => String((digit.codePointAt(0) ?? 0) & 0xf));
  if (!/^\+?[\d\s().-]+$/.test(latin.trim())) return null;
  const digits = latin.replaceAll(/\D/g, '');
  const local = digits.replace(/^(?:00)?964/, '').replace(/^0+/, '');
  const key = local.length >= MIN_PHONE_DIGITS ? local : digits;
  return key.length >= MIN_PHONE_DIGITS ? key : null;
}

export interface IlikeSearchOptions {
  minLength?: number;
  maxLength?: number;
  /** Columns also compared digit by digit, whatever way the number was typed or stored. */
  phoneColumns?: string[];
  /**
   * SQL conditions on related rows (use EXISTS, so rows are never duplicated). Each one gets a function that
   * turns SQL expressions into the match against the same search term.
   */
  related?: Array<(match: (expressions: string[]) => string) => string>;
}

/**
 * Safely apply an ILIKE search condition across multiple columns.
 *
 * - Trims and caps the search term to `maxLength` characters (default 100).
 * - Requires at least `minLength` characters after trimming (default 1).
 * - Escapes all ILIKE special characters via `escapeLike`.
 * - Uses a unique parameter key per call to avoid conflicts when the helper
 *   is called multiple times on the same QueryBuilder.
 *
 * @param qb      The TypeORM SelectQueryBuilder to add the WHERE clause to.
 * @param columns Fully-qualified column expressions, e.g. `['client.name', 'client.email']`.
 * @param term    The raw user-supplied search string.
 * @param options Length constraints, phone columns and conditions on related rows.
 * @returns `true` if the condition was applied, `false` if the term was too short.
 *
 * @example
 *   applyIlikeSearch(qb, ['client.name', 'client.email', 'booking.notes'], filters.search);
 */
let _ilikeCallCounter = 0;
export function applyIlikeSearch(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  qb: SelectQueryBuilder<any>,
  columns: string[],
  term: string,
  options: IlikeSearchOptions = {},
): boolean {
  const { minLength = 1, maxLength = 100, phoneColumns = [], related = [] } = options;
  const safe = term.trim().slice(0, maxLength);
  if (safe.length < minLength) return false;

  // Use a unique param name per call to support multiple applyIlikeSearch
  // invocations on the same QueryBuilder without parameter name collisions.
  const paramKey = `_ilikeSearch${++_ilikeCallCounter}`;
  const escaped = escapeLike(safe);
  // Exactly one backslash: Postgres rejects a longer escape string and the whole search fails.
  const escapeClause = ` ESCAPE '${BACKSLASH}'`;
  const match = (expressions: string[]) =>
    '(' + expressions.map((expression) => expression + ' ILIKE :' + paramKey + escapeClause).join(' OR ') + ')';
  const conditions = [...(columns.length > 0 ? [match(columns)] : []), ...related.map((condition) => condition(match))];
  const parameters: Record<string, string> = { [paramKey]: `%${escaped}%` };

  const phoneDigits = phoneColumns.length > 0 ? phoneSearchDigits(safe) : null;
  if (phoneDigits) {
    const phoneKey = `${paramKey}Phone`;
    parameters[phoneKey] = `%${phoneDigits}%`;
    conditions.push(
      ...phoneColumns.map(
        (column) =>
          `REGEXP_REPLACE(TRANSLATE(${column}, '${EASTERN_DIGIT_LIST}', '${LATIN_DIGIT_LIST}'), '[^0-9]', '', 'g') LIKE :${phoneKey}`,
      ),
    );
  }

  // Only SQL written in code is joined here; the search text itself is always a parameter.
  const condition = '(' + conditions.join(' OR ') + ')';
  qb.andWhere(condition, parameters);
  return true;
}
