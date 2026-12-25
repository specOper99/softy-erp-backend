import { randomUUID } from 'node:crypto';
import { DataSource } from 'typeorm';
import { Tenant } from '../../modules/tenants/domain/entities/tenant.entity';
import { streamQueryRows } from './query-stream.util';

describe('streamQueryRows (real database)', () => {
  let dataSource: DataSource;
  const marker = randomUUID();

  beforeAll(async () => {
    dataSource = new DataSource({
      type: 'postgres',
      ...globalThis.__DB_CONFIG__!,
      entities: [__dirname + '/../../**/*.entity.ts'],
      synchronize: false,
      // One connection: a stream that keeps its connection makes the next query hang.
      extra: { max: 1, allowExitOnIdle: true },
    });
    await dataSource.initialize();
    await dataSource
      .getRepository(Tenant)
      .save(Array.from({ length: 7 }, (_, index) => ({ name: marker, slug: `${marker}-${index}` })));
  });

  afterAll(async () => dataSource?.destroy());

  const query = () =>
    dataSource
      .getRepository(Tenant)
      .createQueryBuilder('t')
      .select('t.slug', 'slug')
      .where('t.name = :marker', { marker })
      .orderBy('t.slug', 'ASC');

  it.each([2, 7, 100])('reads every row once, in order, in batches of %i', async (batchSize) => {
    const slugs: string[] = [];
    for await (const row of await streamQueryRows(query(), batchSize)) slugs.push((row as { slug: string }).slug);

    expect(slugs).toEqual(Array.from({ length: 7 }, (_, index) => `${marker}-${index}`));
    await expect(query().getCount()).resolves.toBe(7);
  });

  it('gives its connection back when the download is cancelled', async () => {
    const stream = await streamQueryRows(query(), 2);
    stream.destroy();
    await expect(query().getCount()).resolves.toBe(7);
  });

  it('rejects before any row when the query fails, and gives its connection back', async () => {
    await expect(streamQueryRows(query().andWhere('1 / 0 = 1'))).rejects.toThrow();
    await expect(query().getCount()).resolves.toBe(7);
  });
});
