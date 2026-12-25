import { inspect } from 'node:util';
import type { DataSource } from 'typeorm';
import dataSource from '../../src/database/data-source';

/**
 * Money Integrity Audit
 *
 * Lists existing records whose money figures disagree with each other. It only reads: every query is a
 * SELECT and they all run in one READ ONLY transaction, so Postgres itself refuses a write.
 *
 * Usage: npm run audit:money-integrity   (exits with 1 when something needs a look)
 */

export interface MoneyIntegrityCheck {
  name: string;
  meaning: string;
  sql: string;
}

export interface MoneyIntegrityResult extends MoneyIntegrityCheck {
  rows: Array<Record<string, unknown>>;
}

const ROWS_SHOWN_PER_CHECK = 50;

/** A voided row and the row that reverses it cancel each other out, so neither is live. */
export const MONEY_CHECKS: MoneyIntegrityCheck[] = [
  {
    name: 'Payroll posted more than once',
    meaning: 'The payout has several live PAYROLL rows, so the expense is counted more than once. Void the extra rows.',
    sql: `
      SELECT t.tenant_id, t.payout_id, COUNT(*)::int AS live_rows, SUM(t.amount) AS posted, p.amount AS payout_amount,
             p.status::text AS payout_status, ARRAY_AGG(t.id ORDER BY t.created_at) AS transaction_ids
        FROM transactions t
        INNER JOIN payouts p ON p.id = t.payout_id AND p.tenant_id = t.tenant_id
       WHERE t.type = 'PAYROLL' AND t.voided_at IS NULL AND t.reversal_of_id IS NULL
       GROUP BY t.tenant_id, t.payout_id, p.amount, p.status
      HAVING COUNT(*) > 1
       ORDER BY t.tenant_id, t.payout_id`,
  },
  {
    name: 'Payroll expense for a payout that was never paid',
    meaning: 'The payout failed or was cancelled but its PAYROLL row is still live. A payroll re-run reverses it.',
    sql: `
      SELECT t.tenant_id, t.payout_id, p.status::text AS payout_status, t.id AS transaction_id, t.amount,
             t.transaction_date
        FROM transactions t
        INNER JOIN payouts p ON p.id = t.payout_id AND p.tenant_id = t.tenant_id
       WHERE t.type = 'PAYROLL' AND t.voided_at IS NULL AND t.reversal_of_id IS NULL
         AND p.status::text IN ('FAILED', 'CANCELLED')
       ORDER BY t.tenant_id, t.transaction_date`,
  },
  {
    name: 'Booking amount paid differs from the ledger',
    meaning: 'bookings.amount_paid is not the live INCOME minus REFUND rows of that booking.',
    sql: `
      SELECT b.tenant_id, b.id AS booking_id, b.status::text AS status, b.amount_paid,
             COALESCE(l.net, 0) AS ledger_net, b.amount_paid - COALESCE(l.net, 0) AS difference
        FROM bookings b
        LEFT JOIN (
          SELECT t.tenant_id, t.booking_id,
                 SUM(CASE t.type::text WHEN 'INCOME' THEN t.amount ELSE -ABS(t.amount) END) AS net
            FROM transactions t
           WHERE t.booking_id IS NOT NULL AND t.type::text IN ('INCOME', 'REFUND')
             AND t.voided_at IS NULL AND t.reversal_of_id IS NULL
           GROUP BY t.tenant_id, t.booking_id
        ) l ON l.booking_id = b.id AND l.tenant_id = b.tenant_id
       WHERE ABS(b.amount_paid - COALESCE(l.net, 0)) > 0.005
       ORDER BY b.tenant_id, b.id`,
  },
  {
    name: 'Invoice differs from its booking',
    meaning: 'A live invoice shows another total or amount paid than its booking, or its booking is not confirmed.',
    sql: `
      SELECT i.tenant_id, i.id AS invoice_id, i.status::text AS invoice_status, i.booking_id,
             b.status::text AS booking_status, i.total_amount, b.total_price, i.amount_paid AS invoice_paid,
             b.amount_paid AS booking_paid
        FROM invoices i
        INNER JOIN bookings b ON b.id = i.booking_id AND b.tenant_id = i.tenant_id
       WHERE i.status::text NOT IN ('CANCELLED', 'VOID')
         AND (ABS(i.total_amount - b.total_price) > 0.005
           OR ABS(i.amount_paid - b.amount_paid) > 0.005
           OR b.status::text NOT IN ('CONFIRMED', 'COMPLETED'))
       ORDER BY i.tenant_id, i.id`,
  },
  {
    name: 'Pending commission without an open task',
    meaning: 'The wallet holds more pending commission than the open tasks of that employee account for.',
    sql: `
      SELECT w.tenant_id, w.user_id, w.pending_balance, COALESCE(h.amount, 0) AS open_task_commission,
             w.pending_balance - COALESCE(h.amount, 0) AS unexplained
        FROM employee_wallets w
        LEFT JOIN (
          SELECT held.tenant_id, held.user_id, SUM(held.amount) AS amount
            FROM (
              SELECT ta.tenant_id, ta.user_id, ta.commission_snapshot AS amount
                FROM task_assignees ta
                INNER JOIN tasks t ON t.id = ta.task_id AND t.tenant_id = ta.tenant_id
               WHERE t.deleted_at IS NULL AND t.status::text IN ('PENDING', 'IN_PROGRESS')
              UNION ALL
              SELECT t.tenant_id, t.assigned_user_id, t.commission_snapshot
                FROM tasks t
               WHERE t.assigned_user_id IS NOT NULL
                 AND t.deleted_at IS NULL AND t.status::text IN ('PENDING', 'IN_PROGRESS')
                 AND NOT EXISTS (
                   SELECT 1 FROM task_assignees ta
                    WHERE ta.task_id = t.id AND ta.tenant_id = t.tenant_id AND ta.user_id = t.assigned_user_id
                 )
            ) held
           GROUP BY held.tenant_id, held.user_id
        ) h ON h.user_id = w.user_id AND h.tenant_id = w.tenant_id
       WHERE w.pending_balance - COALESCE(h.amount, 0) > 0.005
       ORDER BY w.tenant_id, w.user_id`,
  },
  {
    name: 'Recurring rule stopped by the old date bug',
    meaning: 'The rule failed on its own date handling, not on the posting. Check it, then set it back to ACTIVE.',
    sql: `
      SELECT r.tenant_id, r.id AS recurring_id, r.name, r.amount, r.next_run_date::text AS next_run_date,
             r.run_count, r.last_error
        FROM recurring_transactions r
       WHERE r.status::text = 'FAILED'
         AND (r.last_error ILIKE '%rrule%' OR r.last_error ILIKE '%invalid date%'
           OR r.last_error ILIKE '%is not a function%')
       ORDER BY r.tenant_id, r.id`,
  },
  {
    name: 'Cancelled booking that still has income',
    meaning: 'The booking is cancelled but its live INCOME minus REFUND rows are above zero.',
    sql: `
      SELECT t.tenant_id, t.booking_id,
             SUM(CASE t.type::text WHEN 'INCOME' THEN t.amount ELSE -ABS(t.amount) END) AS residual_income
        FROM transactions t
        INNER JOIN bookings b ON b.id = t.booking_id AND b.tenant_id = t.tenant_id
       WHERE b.status::text = 'CANCELLED' AND t.type::text IN ('INCOME', 'REFUND')
         AND t.voided_at IS NULL AND t.reversal_of_id IS NULL
       GROUP BY t.tenant_id, t.booking_id
      HAVING SUM(CASE t.type::text WHEN 'INCOME' THEN t.amount ELSE -ABS(t.amount) END) > 0.005
       ORDER BY t.tenant_id, t.booking_id`,
  },
];

/** Run every check on one consistent, read-only view of the data. */
export async function runMoneyIntegrityChecks(db: DataSource): Promise<MoneyIntegrityResult[]> {
  return db.transaction('REPEATABLE READ', async (manager) => {
    await manager.query('SET TRANSACTION READ ONLY');
    const results: MoneyIntegrityResult[] = [];
    for (const check of MONEY_CHECKS) {
      results.push({ ...check, rows: await manager.query(check.sql) });
    }
    return results;
  });
}

function printResult({ name, meaning, rows }: MoneyIntegrityResult): void {
  if (rows.length === 0) {
    console.log(`✅ ${name}: none`);
    return;
  }

  console.error(`❌ ${name}: ${rows.length}`);
  console.error(`   ${meaning}`);
  for (const row of rows.slice(0, ROWS_SHOWN_PER_CHECK)) {
    console.error(`   ${JSON.stringify(row)}`);
  }
  if (rows.length > ROWS_SHOWN_PER_CHECK) {
    console.error(`   ... and ${rows.length - ROWS_SHOWN_PER_CHECK} more`);
  }
}

async function main(): Promise<void> {
  try {
    await dataSource.initialize();

    const results = await runMoneyIntegrityChecks(dataSource);
    results.forEach(printResult);

    if (results.some((result) => result.rows.length > 0)) {
      process.exitCode = 1;
    }
  } catch (error) {
    const message = error instanceof Error ? error.message.trim() : '';
    const detail = message.length > 0 ? message : inspect(error, { depth: 3 });
    console.error('❌ Money integrity audit failed to run');
    console.error(`   ${detail}`);
    console.error('   Ensure database connectivity/env is configured before running this audit.');
    process.exitCode = 1;
  } finally {
    if (dataSource.isInitialized) {
      await dataSource.destroy();
    }
  }
}

if (require.main === module) {
  void main();
}
