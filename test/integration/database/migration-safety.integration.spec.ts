import { randomUUID } from 'node:crypto';
import type { DataSource, QueryRunner } from 'typeorm';
import { CreateIncentivesTables20260719180000 } from '../../../src/database/migrations/20260719180000-CreateIncentivesTables';
import { SoftDeleteClientsBookingsProfiles20260719120000 } from '../../../src/database/migrations/20260719120000-SoftDeleteClientsBookingsProfiles';
import { createTestDataSource } from '../../utils/create-test-datasource';

describe('Migration safety', () => {
  let dataSource: DataSource;
  let queryRunner: QueryRunner;

  beforeAll(async () => {
    dataSource = createTestDataSource();
    await dataSource.initialize();
  });

  afterAll(async () => {
    await dataSource?.destroy();
  });

  // Schema changes are rolled back, so the other specs keep a migrated database.
  beforeEach(async () => {
    queryRunner = dataSource.createQueryRunner();
    await queryRunner.startTransaction();
  });

  afterEach(async () => {
    await queryRunner.rollbackTransaction();
    await queryRunner.release();
  });

  it('rolls back soft delete when a user has a deleted and an active profile', async () => {
    const slug = `down-${randomUUID()}`;
    const [tenant] = await queryRunner.query(`INSERT INTO tenants (name, slug) VALUES ($1, $1) RETURNING id`, [slug]);
    const [user] = await queryRunner.query(
      `INSERT INTO users (tenant_id, email, password_hash) VALUES ($1, $2, 'hash') RETURNING id`,
      [tenant.id, `${slug}@example.com`],
    );
    await queryRunner.query(
      `INSERT INTO profiles (tenant_id, user_id, deleted_at) VALUES ($1, $2, NOW()), ($1, $2, NULL)`,
      [tenant.id, user.id],
    );

    await expect(new SoftDeleteClientsBookingsProfiles20260719120000().down(queryRunner)).resolves.toBeUndefined();

    const [{ count }] = await queryRunner.query(`SELECT COUNT(*) FROM profiles WHERE user_id = $1`, [user.id]);
    expect(count).toBe('2');
  });

  it('creates the incentive tables again over the ones of the unreleased migration', async () => {
    const index = 'uq_incentive_ledger_tenant_incentive_booking';
    await queryRunner.query(`DROP INDEX "${index}"`);

    await expect(new CreateIncentivesTables20260719180000().up(queryRunner)).resolves.toBeUndefined();

    await expect(
      queryRunner.query(`SELECT indexname FROM pg_indexes WHERE indexname = $1`, [index]),
    ).resolves.toHaveLength(1);
  });
});
