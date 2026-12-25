import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Expand-only: composite indexes for hot transaction filters by booking/task
 * within a tenant. No data rewrite; safe to roll back via DROP INDEX.
 */
export class AddTransactionBookingTaskIndexes20260719170000 implements MigrationInterface {
  name = 'AddTransactionBookingTaskIndexes20260719170000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `CREATE INDEX IF NOT EXISTS "IDX_transactions_tenant_id_booking_id" ON "transactions" ("tenant_id", "booking_id")`,
    );
    await queryRunner.query(
      `CREATE INDEX IF NOT EXISTS "IDX_transactions_tenant_id_task_id" ON "transactions" ("tenant_id", "task_id")`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX IF EXISTS "public"."IDX_transactions_tenant_id_task_id"`);
    await queryRunner.query(`DROP INDEX IF EXISTS "public"."IDX_transactions_tenant_id_booking_id"`);
  }
}
