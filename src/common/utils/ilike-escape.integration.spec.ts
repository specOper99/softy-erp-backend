import { randomUUID } from 'node:crypto';
import { DataSource } from 'typeorm';
import { Tenant } from '../../modules/tenants/domain/entities/tenant.entity';
import { applyIlikeSearch } from './ilike-escape.util';

describe('applyIlikeSearch (real database)', () => {
  let dataSource: DataSource;
  const marker = randomUUID();

  beforeAll(async () => {
    dataSource = new DataSource({
      type: 'postgres',
      ...globalThis.__DB_CONFIG__!,
      entities: [__dirname + '/../../**/*.entity.ts'],
      synchronize: false,
      extra: { allowExitOnIdle: true },
    });
    await dataSource.initialize();
    const names = ['Sara 100% Studio', 'Sara 1000 Studio', 'a_b', 'axb', String.raw`back\slash`];
    await dataSource
      .getRepository(Tenant)
      .save(names.map((name, index) => ({ name, slug: `${marker}-${index}`, description: marker })));
  });

  afterAll(async () => dataSource?.destroy());

  it.each([
    ['sara', ['Sara 100% Studio', 'Sara 1000 Studio']],
    ['100%', ['Sara 100% Studio']],
    ['a_b', ['a_b']],
    ['\\', [String.raw`back\slash`]],
  ])('finds %s as plain text', async (term, expected) => {
    const qb = dataSource.getRepository(Tenant).createQueryBuilder('t').where('t.description = :marker', { marker });
    applyIlikeSearch(qb, ['t.name'], term);

    const found = await qb.getMany();
    expect(found.map((tenant) => tenant.name).sort()).toEqual([...expected].sort());
  });

  it.each(['0770 123', '+964770123', '٠٧٧٠١٢٣'])('finds a phone stored in any digits by %s', async (term) => {
    const phones = ['٠٧٧٠١٢٣٤٥٦٧', '۰۷۷۰۱۲۳۴۵۶۸', '+964 770 123 4569', '0780 555 1234'];
    const phoneMarker = randomUUID();
    await dataSource.getRepository(Tenant).save(
      phones.map((phone, index) => ({
        name: 'Phones',
        slug: `${phoneMarker}-${index}`,
        description: phoneMarker,
        phone,
      })),
    );
    const qb = dataSource
      .getRepository(Tenant)
      .createQueryBuilder('t')
      .where('t.description = :phoneMarker', { phoneMarker })
      .orderBy('t.slug');
    applyIlikeSearch(qb, ['t.name'], term, { phoneColumns: ['t.phone'] });

    expect((await qb.getMany()).map((tenant) => tenant.phone)).toEqual(phones.slice(0, 3));
  });
});
