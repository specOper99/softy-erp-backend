import type { MigrationInterface, QueryRunner } from 'typeorm';

const PLAIN_TEXT_COLUMNS: Array<[table: string, columns: string[]]> = [
  ['clients', ['name', 'notes']],
  ['bookings', ['notes']],
  ['tasks', ['notes']],
  ['service_packages', ['description']],
  ['profiles', ['job_title']],
  ['vendors', ['name', 'phone', 'notes']],
  ['transactions', ['category', 'description', 'reference']],
  ['purchase_invoices', ['notes']],
];

const decoded = (column: string): string =>
  `replace(replace(replace("${column}", '&lt;', '<'), '&gt;', '>'), '&amp;', '&')`;

/**
 * Plain text used to be stored HTML-encoded ("Zainab &amp; Ali"). Saving no longer does that; this puts back
 * what people typed. Amounts, dates and ids are not touched. `purchase_invoices.invoice_number` is left out,
 * because it is part of a unique key.
 */
export class DecodeHtmlEntitiesInPlainText20261225000000 implements MigrationInterface {
  name = 'DecodeHtmlEntitiesInPlainText20261225000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    for (const [table, columns] of PLAIN_TEXT_COLUMNS) {
      for (const column of columns) {
        await queryRunner.query(
          `UPDATE "${table}" SET "${column}" = ${decoded(column)} WHERE "${column}" ~ '&(lt|gt|amp);'`,
        );
      }
    }
  }

  public async down(): Promise<void> {
    // Nothing to undo: the old code reads decoded text just as well.
  }
}
