import { Readable } from 'node:stream';
import type { ObjectLiteral, SelectQueryBuilder } from 'typeorm';

const CURSOR_NAME = 'export_cursor';
const BATCH_SIZE = 500;

/**
 * Streams the raw rows of a query through a Postgres cursor, in batches, so an export of any size uses little
 * memory and sees one consistent snapshot. TypeORM's own `stream()` needs the optional `pg-query-stream` package.
 *
 * The first batch is read before this resolves, so a failing query still becomes a normal error response.
 */
export async function streamQueryRows<T extends ObjectLiteral>(
  qb: SelectQueryBuilder<T>,
  batchSize = BATCH_SIZE,
): Promise<Readable> {
  const [sql, parameters] = qb.getQueryAndParameters();
  const runner = qb.connection.createQueryRunner('slave');
  let closed = false;

  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    try {
      if (runner.isTransactionActive) await runner.rollbackTransaction();
    } finally {
      await runner.release();
    }
  };
  const fetchBatch = async (): Promise<unknown[]> =>
    (await runner.query(`FETCH ${Math.trunc(batchSize)} FROM ${CURSOR_NAME}`)) as unknown[];

  let firstBatch: unknown[];
  try {
    await runner.connect();
    await runner.startTransaction('REPEATABLE READ');
    await runner.query(`DECLARE ${CURSOR_NAME} NO SCROLL CURSOR FOR ${sql}`, parameters);
    firstBatch = await fetchBatch();
  } catch (error: unknown) {
    await close();
    throw error;
  }

  async function* rows(): AsyncGenerator<unknown> {
    let batch = firstBatch;
    while (batch.length > 0) {
      yield* batch;
      batch = batch.length < batchSize ? [] : await fetchBatch();
    }
  }

  const stream = Readable.from(rows(), { objectMode: true });
  // Also covers a download cancelled halfway, before the generator was ever started.
  stream.once('close', () => void close().catch(() => undefined));
  return stream;
}
