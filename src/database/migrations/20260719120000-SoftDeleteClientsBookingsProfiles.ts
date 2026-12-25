import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Phase 5 soft-delete: deletedAt/deletedBy for clients (+ deletedBy for bookings/profiles),
 * partial unique index on profiles.user_id for active rows, list/sweeper indexes.
 * Expand-only except profiles unique constraint swap (replace UNIQUE with partial unique).
 */
export class SoftDeleteClientsBookingsProfiles20260719120000 implements MigrationInterface {
  name = 'SoftDeleteClientsBookingsProfiles20260719120000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "clients" ADD COLUMN IF NOT EXISTS "deleted_at" TIMESTAMP WITH TIME ZONE`);
    await queryRunner.query(`ALTER TABLE "clients" ADD COLUMN IF NOT EXISTS "deleted_by" uuid`);
    await queryRunner.query(`ALTER TABLE "bookings" ADD COLUMN IF NOT EXISTS "deleted_by" uuid`);
    await queryRunner.query(`ALTER TABLE "profiles" ADD COLUMN IF NOT EXISTS "deleted_by" uuid`);

    // Replace hard unique on profiles.user_id with partial unique for active rows only.
    await queryRunner.query(`ALTER TABLE "profiles" DROP CONSTRAINT IF EXISTS "UQ_profiles_user"`);
    await queryRunner.query(`DROP INDEX IF EXISTS "UQ_profiles_user"`);
    await queryRunner.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS "IDX_profiles_user_id_active"
       ON "profiles" ("user_id") WHERE "deleted_at" IS NULL`,
    );

    await queryRunner.query(
      `CREATE INDEX IF NOT EXISTS "IDX_clients_tenant_active"
       ON "clients" ("tenant_id") WHERE "deleted_at" IS NULL`,
    );
    await queryRunner.query(
      `CREATE INDEX IF NOT EXISTS "IDX_bookings_tenant_active"
       ON "bookings" ("tenant_id") WHERE "deleted_at" IS NULL`,
    );
    await queryRunner.query(
      `CREATE INDEX IF NOT EXISTS "IDX_profiles_tenant_active"
       ON "profiles" ("tenant_id") WHERE "deleted_at" IS NULL`,
    );
    await queryRunner.query(
      `CREATE INDEX IF NOT EXISTS "IDX_clients_deleted_at" ON "clients" ("deleted_at")
       WHERE "deleted_at" IS NOT NULL`,
    );
    await queryRunner.query(
      `CREATE INDEX IF NOT EXISTS "IDX_bookings_deleted_at" ON "bookings" ("deleted_at")
       WHERE "deleted_at" IS NOT NULL`,
    );
    await queryRunner.query(
      `CREATE INDEX IF NOT EXISTS "IDX_profiles_deleted_at" ON "profiles" ("deleted_at")
       WHERE "deleted_at" IS NOT NULL`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX IF EXISTS "IDX_profiles_deleted_at"`);
    await queryRunner.query(`DROP INDEX IF EXISTS "IDX_bookings_deleted_at"`);
    await queryRunner.query(`DROP INDEX IF EXISTS "IDX_clients_deleted_at"`);
    await queryRunner.query(`DROP INDEX IF EXISTS "IDX_profiles_tenant_active"`);
    await queryRunner.query(`DROP INDEX IF EXISTS "IDX_bookings_tenant_active"`);
    await queryRunner.query(`DROP INDEX IF EXISTS "IDX_clients_tenant_active"`);
    await queryRunner.query(`DROP INDEX IF EXISTS "IDX_profiles_user_id_active"`);
    // Active rows only: a user may hold a soft-deleted profile next to an active one by now, and a full
    // unique index would make the rollback fail or force it to delete HR history.
    await queryRunner.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS "UQ_profiles_user" ON "profiles" ("user_id") WHERE "deleted_at" IS NULL`,
    );

    await queryRunner.query(`ALTER TABLE "profiles" DROP COLUMN IF EXISTS "deleted_by"`);
    await queryRunner.query(`ALTER TABLE "bookings" DROP COLUMN IF EXISTS "deleted_by"`);
    await queryRunner.query(`ALTER TABLE "clients" DROP COLUMN IF EXISTS "deleted_by"`);
    await queryRunner.query(`ALTER TABLE "clients" DROP COLUMN IF EXISTS "deleted_at"`);
  }
}
