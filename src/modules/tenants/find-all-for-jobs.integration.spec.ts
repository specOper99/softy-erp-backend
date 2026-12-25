import type { DataSource } from 'typeorm';
import type { FlagsService } from '../../common/flags/flags.service';
import type { MetricsFactory } from '../../common/services/metrics.factory';
import { TenantsService } from './application/tenants.service';
import { Tenant } from './domain/entities/tenant.entity';
import { createTestDataSource } from '../../../test/utils/create-test-datasource';

describe('TenantsService.findAllForJobs (real database)', () => {
  let dataSource: DataSource;
  let service: TenantsService;

  beforeAll(async () => {
    dataSource = await createTestDataSource().initialize();
    service = new TenantsService(
      dataSource.getRepository(Tenant),
      {} as FlagsService,
      { getOrCreateCounter: () => ({ inc: () => undefined }) } as unknown as MetricsFactory,
    );
  });

  afterAll(async () => {
    await dataSource?.query(`DELETE FROM tenants WHERE slug LIKE 'job-paging-%'`);
    await dataSource?.destroy();
  });

  it('returns every operating tenant exactly once across several pages, and no blocked one', async () => {
    await dataSource.query(
      `INSERT INTO tenants (name, slug, status)
       SELECT 'Job paging ' || n, 'job-paging-' || n,
              (CASE WHEN n % 100 = 0 THEN 'SUSPENDED' WHEN n % 100 = 1 THEN 'GRACE_PERIOD' ELSE 'ACTIVE' END)::text::tenants_status_enum
       FROM generate_series(1, 1200) AS n`,
    );
    const expected: { id: string }[] = await dataSource.query(
      `SELECT id FROM tenants WHERE status IN ('ACTIVE', 'GRACE_PERIOD') ORDER BY id`,
    );

    const found = (await service.findAllForJobs()).map((tenant) => tenant.id);

    expect(found.length).toBeGreaterThan(1000);
    expect(found).toEqual(expected.map((tenant) => tenant.id));
  });
});
