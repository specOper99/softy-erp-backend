import { randomUUID } from 'node:crypto';
import type { DataSource } from 'typeorm';
import { seedDemoData } from '../../../src/database/seed-demo';
import { ProcessingType } from '../../../src/modules/bookings/domain/entities/processing-type.entity';
import { ServicePackage } from '../../../src/modules/catalog/domain/entities/service-package.entity';
import { ProcessingTypeEligibility } from '../../../src/modules/hr/domain/entities/processing-type-eligibility.entity';
import { Profile } from '../../../src/modules/hr/domain/entities/profile.entity';
import { TenantPurgeService } from '../../../src/modules/platform/application/tenant-purge.service';
import { Tenant } from '../../../src/modules/tenants/domain/entities/tenant.entity';
import { User } from '../../../src/modules/users/domain/entities/user.entity';
import { Role } from '../../../src/modules/users/domain/enums/role.enum';
import { createTestDataSource } from '../../utils/create-test-datasource';

const PACKAGES = ['Wedding Premium', 'Corporate Event', 'Music Video', 'Photo Session'];

/** Each query lists rows that break a rule, so every result must be empty. */
const VIOLATIONS: Record<string, string> = {
  'amount_paid equals the ledger': `
    SELECT b.id FROM bookings b LEFT JOIN transactions t ON t.booking_id = b.id
    WHERE b.tenant_id = $1 GROUP BY b.id
    HAVING b.amount_paid <> COALESCE(SUM(CASE WHEN t.type = 'REFUND' THEN -t.amount ELSE t.amount END), 0)`,
  'refund_amount equals the refunds': `
    SELECT b.id FROM bookings b LEFT JOIN transactions t ON t.booking_id = b.id AND t.type = 'REFUND'
    WHERE b.tenant_id = $1 GROUP BY b.id HAVING b.refund_amount <> COALESCE(SUM(t.amount), 0)`,
  'price adds up': `
    SELECT id FROM bookings WHERE tenant_id = $1 AND (
      total_price <> sub_total - discount_amount + tax_amount
      OR tax_amount <> ROUND((sub_total - discount_amount) * tax_rate / 100, 2)
      OR deposit_amount <> ROUND(total_price * deposit_percentage / 100, 2))`,
  'payment_status follows the amounts': `
    SELECT id FROM bookings WHERE tenant_id = $1 AND payment_status::text <> CASE
      WHEN amount_paid >= total_price THEN 'FULLY_PAID'
      WHEN amount_paid >= deposit_amount THEN 'DEPOSIT_PAID'
      WHEN amount_paid > 0 THEN 'PARTIALLY_PAID' ELSE 'UNPAID' END`,
  'every booking past draft has a matching invoice': `
    SELECT b.id FROM bookings b LEFT JOIN invoices i ON i.booking_id = b.id
    WHERE b.tenant_id = $1 AND ((b.status = 'DRAFT') <> (i.id IS NULL)
      OR i.client_id <> b.client_id OR i.total_amount <> b.total_price OR i.amount_paid <> b.amount_paid
      OR (b.status = 'CANCELLED') <> (i.status = 'CANCELLED')
      OR (b.status <> 'CANCELLED' AND i.balance_due <> b.total_price - b.amount_paid)
      OR (i.status = 'PAID') <> (i.balance_due = 0 AND b.status <> 'CANCELLED'))`,
  'tasks match the booking status': `
    SELECT b.id FROM bookings b LEFT JOIN tasks t ON t.booking_id = b.id WHERE b.tenant_id = $1 GROUP BY b.id
    HAVING (b.status = 'DRAFT') <> (COUNT(t.id) = 0)
      OR (b.status = 'COMPLETED' AND COUNT(*) FILTER (WHERE t.status <> 'COMPLETED') > 0)
      OR (b.status = 'CANCELLED' AND COUNT(*) FILTER (WHERE t.status <> 'CANCELLED') > 0)
      OR b.completion_percentage <>
        COALESCE(ROUND(100.0 * COUNT(*) FILTER (WHERE t.status = 'COMPLETED') / NULLIF(COUNT(t.id), 0), 2), 0)`,
  'completed tasks have an assignee and a completion date': `
    SELECT t.id FROM tasks t LEFT JOIN task_assignees a ON a.task_id = t.id
    WHERE t.tenant_id = $1 AND (
      (t.status = 'COMPLETED' AND (t.completed_at IS NULL OR a.id IS NULL))
      OR a.user_id IS DISTINCT FROM t.assigned_user_id)`,
  'wallets equal the open and earned commissions': `
    SELECT w.user_id FROM employee_wallets w
    LEFT JOIN task_assignees a ON a.user_id = w.user_id LEFT JOIN tasks t ON t.id = a.task_id
    WHERE w.tenant_id = $1 GROUP BY w.id
    HAVING w.pending_balance <>
        COALESCE(SUM(a.commission_snapshot) FILTER (WHERE t.status IN ('PENDING', 'IN_PROGRESS')), 0)
      OR w.payable_balance <> COALESCE(SUM(a.commission_snapshot) FILTER (WHERE t.status = 'COMPLETED'), 0)`,
  'daily revenue equals the ledger': `
    SELECT 1 WHERE (SELECT SUM(total_revenue) FROM daily_metrics WHERE tenant_id = $1) <>
      (SELECT SUM(CASE WHEN type = 'REFUND' THEN -amount ELSE amount END) FROM transactions WHERE tenant_id = $1)`,
  'nothing already happened in the future': `
    SELECT id FROM bookings WHERE tenant_id = $1 AND (created_at > NOW() OR cancelled_at > NOW())
    UNION ALL SELECT id FROM transactions WHERE tenant_id = $1 AND transaction_date > NOW()
    UNION ALL SELECT id FROM tasks WHERE tenant_id = $1 AND completed_at > NOW()`,
};

describe('Demo dataset', () => {
  let dataSource: DataSource;
  let tenantId: string;

  beforeAll(async () => {
    dataSource = createTestDataSource();
    await dataSource.initialize();

    const { manager } = dataSource;
    const slug = `demo-${randomUUID()}`;
    tenantId = (await manager.save(manager.create(Tenant, { name: slug, slug }))).id;
    const user = await manager.save(
      manager.create(User, {
        tenantId,
        email: `${slug}@example.com`,
        passwordHash: 'hash',
        role: Role.FIELD_STAFF,
        isActive: true,
      }),
    );
    await manager.save(manager.create(Profile, { tenantId, userId: user.id, firstName: 'Sam', baseSalary: 1000 }));
    for (const name of PACKAGES) {
      const pkg = await manager.save(manager.create(ServicePackage, { tenantId, name, price: 1999.99 }));
      for (const step of ['Shooting', 'Editing', 'Delivery']) {
        const type = await manager.save(
          manager.create(ProcessingType, {
            tenantId,
            packageId: pkg.id,
            name: step,
            price: 10.5,
            defaultCommissionAmount: 33.33,
          }),
        );
        await manager.save(
          manager.create(ProcessingTypeEligibility, { tenantId, userId: user.id, processingTypeId: type.id }),
        );
      }
    }

    await expect(seedDemoData(dataSource, tenantId)).resolves.toBe(true);
  });

  afterAll(async () => {
    await dataSource?.destroy();
  });

  it('covers every booking status, past and future', async () => {
    const rows: Array<{ status: string; past: boolean; count: string }> = await dataSource.query(
      `SELECT status, event_date < NOW() AS past, COUNT(*) FROM bookings WHERE tenant_id = $1 GROUP BY 1, 2`,
      [tenantId],
    );
    expect(new Set(rows.map((row) => row.status))).toEqual(new Set(['DRAFT', 'CONFIRMED', 'COMPLETED', 'CANCELLED']));
    expect(new Set(rows.map((row) => row.past))).toEqual(new Set([true, false]));
    expect(rows.reduce((sum, row) => sum + Number(row.count), 0)).toBe(25);
  });

  it.each(Object.entries(VIOLATIONS))('%s', async (_rule, sql) => {
    await expect(dataSource.query(sql, [tenantId])).resolves.toEqual([]);
  });

  it('gives the staff a bank account', async () => {
    const profile = await dataSource.manager.findOneByOrFail(Profile, { tenantId });
    expect(profile.bankAccount).toMatch(/^DEMO-/);
  });

  it('adds nothing the second time', async () => {
    const count = () =>
      dataSource.query(
        `SELECT (SELECT COUNT(*) FROM bookings WHERE tenant_id = $1) AS bookings,
                (SELECT COUNT(*) FROM transactions WHERE tenant_id = $1) AS transactions,
                (SELECT SUM(payable_balance) FROM employee_wallets WHERE tenant_id = $1) AS payable`,
        [tenantId],
      );
    const before: unknown = await count();

    await expect(seedDemoData(dataSource, tenantId)).resolves.toBe(false);

    await expect(count()).resolves.toEqual(before);
  });

  // Last: it removes the tenant.
  it('is removed completely by the tenant purge', async () => {
    const [transaction] = await dataSource.query(
      `SELECT id FROM transactions WHERE tenant_id = $1 AND amount > 0 LIMIT 1`,
      [tenantId],
    );
    const [vendor] = await dataSource.query(
      `INSERT INTO vendors (tenant_id, name) VALUES ($1, 'Vendor') RETURNING id`,
      [tenantId],
    );
    // A ledger row that reverses another one, and a purchase invoice linked both ways.
    await dataSource.query(
      `INSERT INTO transactions (tenant_id, type, amount, transaction_date, reversal_of_id)
       VALUES ($1, 'INCOME', -1, NOW(), $2)`,
      [tenantId, transaction.id],
    );
    const [expense] = await dataSource.query(
      `INSERT INTO transactions (tenant_id, type, amount, transaction_date) VALUES ($1, 'EXPENSE', 5, NOW()) RETURNING id`,
      [tenantId],
    );
    const [purchase] = await dataSource.query(
      `INSERT INTO purchase_invoices (tenant_id, vendor_id, invoice_number, invoice_date, total_amount, transaction_id)
       VALUES ($1, $2, 'P-1', NOW(), 5, $3) RETURNING id`,
      [tenantId, vendor.id, expense.id],
    );
    await dataSource.query(`UPDATE transactions SET purchase_invoice_id = $1 WHERE id = $2`, [purchase.id, expense.id]);
    await dataSource.query(
      `INSERT INTO outbox_events ("aggregateId", "type", "payload", "tenantId") VALUES ('b', 'BookingCreatedEvent', '{}', $1)`,
      [tenantId],
    );

    await dataSource.transaction((manager) => new TenantPurgeService().purgeTenantData(tenantId, manager));

    const columns: Array<{ table_name: string; column_name: string }> = await dataSource.query(
      `SELECT c.table_name, c.column_name FROM information_schema.columns c
       JOIN information_schema.tables t USING (table_schema, table_name)
       WHERE c.table_schema = 'public' AND t.table_type = 'BASE TABLE' AND c.column_name IN ('tenant_id', 'tenantId')`,
    );
    const left: string[] = [];
    for (const { table_name: table, column_name: column } of columns) {
      const [{ count }] = await dataSource.query(`SELECT COUNT(*) FROM "${table}" WHERE "${column}"::text = $1`, [
        tenantId,
      ]);
      if (count !== '0') left.push(table);
    }
    expect(columns.length).toBeGreaterThan(30);
    expect(left).toEqual([]);
  });
});
