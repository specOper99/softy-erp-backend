import type { DataSource } from 'typeorm';
import { Tenant } from '../../src/modules/tenants/domain/entities/tenant.entity';

/**
 * Empties every table, so a spec does not depend on what an earlier one left in the shared database,
 * then creates the given tenants.
 */
export async function resetDatabase(dataSource: DataSource, tenantIds: string[] = []): Promise<void> {
  const tables = [...new Set(dataSource.entityMetadatas.map((entity) => `"${entity.tableName}"`))];
  await dataSource.query(`TRUNCATE TABLE ${tables.join(', ')} CASCADE`);
  await dataSource
    .getRepository(Tenant)
    .save(tenantIds.map((id) => ({ id, name: `Tenant ${id}`, slug: `tenant-${id}` })));
}
