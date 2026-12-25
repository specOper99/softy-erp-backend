import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Expand payouts_status_enum for ManualBankTransfer gateway intents.
 * Postgres ADD VALUE is not transactional / not easily reversible — down is a no-op.
 */
export class AddAwaitingTransferPayoutStatus20260719000000 implements MigrationInterface {
  name = 'AddAwaitingTransferPayoutStatus20260719000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      DO $$
      BEGIN
        IF EXISTS (SELECT 1 FROM pg_type WHERE typname = 'payouts_status_enum') THEN
          ALTER TYPE "public"."payouts_status_enum"
            ADD VALUE IF NOT EXISTS 'AWAITING_TRANSFER';
        END IF;
      END $$;
    `);
  }

  public async down(_queryRunner: QueryRunner): Promise<void> {
    // PostgreSQL cannot remove enum values safely; leave label in place.
  }
}
