import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Incentive program settings + points ledger.
 * Expand-only: no wallet / finance table changes (money stays Phase 1 paths).
 *
 * Every statement is repeatable: development databases may already hold these tables from the
 * unreleased 1772000000000 version of this migration.
 */
export class CreateIncentivesTables20260719180000 implements MigrationInterface {
  name = 'CreateIncentivesTables20260719180000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "incentives" (
        "id" uuid NOT NULL DEFAULT uuid_generate_v4() PRIMARY KEY,
        "tenant_id" uuid NOT NULL,
        "name" varchar(200) NOT NULL,
        "description" text,
        "points_per_booking" integer NOT NULL DEFAULT 0,
        "active" boolean NOT NULL DEFAULT true,
        "created_at" timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
        "updated_at" timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP
      )
    `);
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "incentive_ledger_entries" (
        "id" uuid NOT NULL DEFAULT uuid_generate_v4() PRIMARY KEY,
        "tenant_id" uuid NOT NULL,
        "incentive_id" uuid NOT NULL,
        "client_id" uuid NOT NULL,
        "booking_id" uuid,
        "points" integer NOT NULL,
        "reason" varchar(500),
        "created_at" timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
        "updated_at" timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP
      )
    `);

    await this.addForeignKey(queryRunner, 'incentives', 'fk_incentives_tenant', 'tenant_id', 'tenants');
    await this.addForeignKey(
      queryRunner,
      'incentive_ledger_entries',
      'fk_incentive_ledger_tenant',
      'tenant_id',
      'tenants',
    );
    await this.addForeignKey(
      queryRunner,
      'incentive_ledger_entries',
      'fk_incentive_ledger_incentive',
      'incentive_id',
      'incentives',
    );

    await queryRunner.query(
      `CREATE INDEX IF NOT EXISTS "idx_incentives_tenant_active" ON "incentives" ("tenant_id", "active")`,
    );
    await queryRunner.query(
      `CREATE INDEX IF NOT EXISTS "idx_incentive_ledger_tenant_incentive"
       ON "incentive_ledger_entries" ("tenant_id", "incentive_id")`,
    );
    await queryRunner.query(
      `CREATE INDEX IF NOT EXISTS "idx_incentive_ledger_tenant_client"
       ON "incentive_ledger_entries" ("tenant_id", "client_id")`,
    );
    // One award per program and booking, whatever the number of deliveries.
    await queryRunner.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS "uq_incentive_ledger_tenant_incentive_booking"
       ON "incentive_ledger_entries" ("tenant_id", "incentive_id", "booking_id")`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS "incentive_ledger_entries"`);
    await queryRunner.query(`DROP TABLE IF EXISTS "incentives"`);
  }

  private async addForeignKey(
    queryRunner: QueryRunner,
    table: string,
    constraint: string,
    column: string,
    referencedTable: string,
  ): Promise<void> {
    await queryRunner.query(`
      DO $$ BEGIN
        ALTER TABLE "${table}" ADD CONSTRAINT "${constraint}"
          FOREIGN KEY ("${column}") REFERENCES "${referencedTable}" ("id") ON DELETE CASCADE;
      EXCEPTION WHEN duplicate_object THEN NULL;
      END $$
    `);
  }
}
