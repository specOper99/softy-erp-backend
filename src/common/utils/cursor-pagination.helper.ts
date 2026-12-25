import type { ObjectLiteral, SelectQueryBuilder } from 'typeorm';
import { clampPageLimit } from '../dto/pagination.helpers';
import { RuntimeFailure } from '../errors/runtime-failure';
import { decodeCursor, encodeCursor } from './cursor.utils';

export interface EntityWithTimestamps {
  createdAt: Date;
  id: string;
}

export interface CursorPaginationOptions<T extends ObjectLiteral> {
  cursor?: string;
  limit?: number;
  alias: string;
  filters?: (qb: SelectQueryBuilder<T>) => void;
}

export interface CursorPaginationResult<T> {
  data: T[];
  nextCursor: string | null;
}

export class CursorPaginationHelper {
  private static assertSafeIdentifier(value: string, name: 'alias' | 'dateField'): void {
    if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(value)) {
      throw new RuntimeFailure(`cursor-pagination: unsafe ${name} identifier`);
    }
  }

  private static exactDateSql<T extends ObjectLiteral>(qb: SelectQueryBuilder<T>, dateField: string): string {
    const metadata = qb.expressionMap.mainAlias?.metadata;
    const column = metadata?.findColumnWithPropertyName(dateField);
    if (!metadata || !column) {
      throw new RuntimeFailure('cursor-pagination: unknown date column');
    }
    const table = metadata.tablePath
      .split('.')
      .map((part) => `"${part}"`)
      .join('.');
    const field = `"cursor_row"."${column.databaseName}"`;

    return `COALESCE((
      SELECT ${field} FROM ${table} "cursor_row"
      WHERE "cursor_row"."id" = :id AND ${field} >= :date AND ${field} < CAST(:date AS timestamptz) + INTERVAL '1 millisecond'
    ), CAST(:date AS timestamptz) + INTERVAL '999 microseconds')`;
  }

  static async paginate<T extends EntityWithTimestamps>(
    qb: SelectQueryBuilder<T>,
    options: CursorPaginationOptions<T>,
  ): Promise<CursorPaginationResult<T>> {
    return this.executePagination(qb, options, 'createdAt');
  }

  static async paginateWithCustomDateField<T extends ObjectLiteral & { id: string }, K extends keyof T = keyof T>(
    qb: SelectQueryBuilder<T>,
    options: CursorPaginationOptions<T>,
    dateField: K,
  ): Promise<CursorPaginationResult<T>> {
    return this.executePagination(qb, options, String(dateField));
  }

  private static async executePagination<T extends ObjectLiteral & { id: string }>(
    qb: SelectQueryBuilder<T>,
    options: CursorPaginationOptions<T>,
    dateField: string,
  ): Promise<CursorPaginationResult<T>> {
    const { cursor, limit = 20, alias, filters } = options;

    const effectiveLimit = clampPageLimit(limit);

    CursorPaginationHelper.assertSafeIdentifier(alias, 'alias');
    CursorPaginationHelper.assertSafeIdentifier(dateField, 'dateField');

    if (filters) {
      filters(qb);
    }

    qb.orderBy(`${alias}.${dateField}`, 'DESC')
      .addOrderBy(`${alias}.id`, 'DESC')
      .take(effectiveLimit + 1);

    if (cursor) {
      const { date, id } = decodeCursor(cursor);

      // The cursor holds milliseconds but Postgres stores microseconds, so read the exact value back from the
      // cursor's row. If that row is gone or its date has moved, fall back to the end of the cursor's millisecond.
      const position = CursorPaginationHelper.exactDateSql(qb, dateField);
      qb.andWhere(
        `(${alias}.${dateField} < ${position} OR (${alias}.${dateField} = ${position} AND ${alias}.id < :id))`,
        { date, id },
      );
    }

    const items = await qb.getMany();

    let nextCursor: string | null = null;

    if (items.length > effectiveLimit) {
      items.pop();
      const lastItem = items[items.length - 1];
      if (lastItem) {
        const dateValue = (lastItem as Record<string, unknown>)[dateField];
        if (!(dateValue instanceof Date)) {
          throw new RuntimeFailure('cursor-pagination: invalid date field value');
        }
        nextCursor = encodeCursor(dateValue, lastItem.id);
      }
    }

    return {
      data: items,
      nextCursor,
    };
  }
}
