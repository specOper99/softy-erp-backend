import {
  parseCanonicalBookingDateInput,
  toUtcDateKey,
} from '../modules/bookings/domain/utils/booking-date-policy.util';
import { addDays, format } from 'date-fns';
import { In, type DataSource, type EntityManager } from 'typeorm';
import { MathUtils } from '../common/utils/math.utils';
import { Booking } from '../modules/bookings/domain/entities/booking.entity';
import { ProcessingType } from '../modules/bookings/domain/entities/processing-type.entity';
import { BookingStatus } from '../modules/bookings/domain/enums/booking-status.enum';
import { BookingPriceCalculator } from '../modules/bookings/domain/utils/booking-price.calculator';
import { ServicePackage } from '../modules/catalog/domain/entities/service-package.entity';
import { Client } from '../modules/clients/domain/entities/client.entity';
import { EmployeeWallet } from '../modules/finance/domain/entities/employee-wallet.entity';
import { Invoice, InvoiceStatus } from '../modules/finance/domain/entities/invoice.entity';
import { Transaction } from '../modules/finance/domain/entities/transaction.entity';
import { TransactionType } from '../modules/finance/domain/enums/transaction-type.enum';
import { ProcessingTypeEligibility } from '../modules/hr/domain/entities/processing-type-eligibility.entity';
import { Profile } from '../modules/hr/domain/entities/profile.entity';
import { TaskAssignee } from '../modules/tasks/domain/entities/task-assignee.entity';
import { Task } from '../modules/tasks/domain/entities/task.entity';
import { TaskAssigneeRole } from '../modules/tasks/domain/enums/task-assignee-role.enum';
import { TaskStatus } from '../modules/tasks/domain/enums/task-status.enum';
import { Tenant } from '../modules/tenants/domain/entities/tenant.entity';

/** example.com is reserved, so no demo address can ever receive mail. */
const DEMO_CLIENTS: ReadonlyArray<{ name: string; email: string; tags: string[] }> = [
  { name: 'أحمد الجبوري', email: 'demo.ahmed@example.com', tags: ['VIP'] },
  { name: 'Emma Wilson', email: 'demo.emma@example.com', tags: ['wedding'] },
  { name: 'زينب حسن', email: 'demo.zainab@example.com', tags: ['wedding'] },
  { name: 'Daniel Carter', email: 'demo.daniel@example.com', tags: ['corporate'] },
  { name: 'مصطفى العبيدي', email: 'demo.mustafa@example.com', tags: ['corporate', 'VIP'] },
  { name: 'Olivia Brown', email: 'demo.olivia@example.com', tags: [] },
  { name: 'نور الهاشمي', email: 'demo.noor@example.com', tags: ['wedding'] },
  { name: 'James Miller', email: 'demo.james@example.com', tags: ['music'] },
  { name: 'سارة الكعبي', email: 'demo.sara@example.com', tags: [] },
  { name: 'Sophia Davis', email: 'demo.sophia@example.com', tags: ['corporate'] },
  { name: 'علي الساعدي', email: 'demo.ali@example.com', tags: ['music'] },
  { name: 'Lucas Martin', email: 'demo.lucas@example.com', tags: [] },
];

type Payment = 'none' | 'deposit' | 'full' | 'full-then-partial-refund';

type DemoBooking = {
  /** Event date, in days from today. */
  day: number;
  status: BookingStatus;
  packageName: string;
  payment: Payment;
  discount?: number;
  /** Leave the tasks without an assignee. */
  unassigned?: boolean;
};

const { DRAFT, CONFIRMED, COMPLETED, CANCELLED } = BookingStatus;

const DEMO_BOOKINGS: readonly DemoBooking[] = [
  { day: -58, status: COMPLETED, packageName: 'Wedding Premium', payment: 'full' },
  { day: -54, status: COMPLETED, packageName: 'Photo Session', payment: 'full' },
  { day: -49, status: COMPLETED, packageName: 'Corporate Event', payment: 'full' },
  { day: -45, status: CANCELLED, packageName: 'Photo Session', payment: 'none' },
  { day: -40, status: COMPLETED, packageName: 'Music Video', payment: 'full', discount: 200 },
  { day: -35, status: COMPLETED, packageName: 'Photo Session', payment: 'full' },
  { day: -30, status: COMPLETED, packageName: 'Wedding Premium', payment: 'full-then-partial-refund' },
  { day: -24, status: CANCELLED, packageName: 'Corporate Event', payment: 'deposit' },
  { day: -20, status: COMPLETED, packageName: 'Corporate Event', payment: 'full' },
  { day: -15, status: COMPLETED, packageName: 'Photo Session', payment: 'full' },
  { day: -11, status: COMPLETED, packageName: 'Wedding Premium', payment: 'deposit' },
  { day: -7, status: COMPLETED, packageName: 'Music Video', payment: 'deposit' },
  { day: -3, status: CONFIRMED, packageName: 'Corporate Event', payment: 'deposit' },
  { day: 2, status: CONFIRMED, packageName: 'Photo Session', payment: 'full' },
  { day: 6, status: CONFIRMED, packageName: 'Wedding Premium', payment: 'deposit' },
  { day: 10, status: CONFIRMED, packageName: 'Corporate Event', payment: 'deposit' },
  { day: 14, status: CONFIRMED, packageName: 'Photo Session', payment: 'none' },
  { day: 19, status: DRAFT, packageName: 'Music Video', payment: 'none' },
  { day: 24, status: CONFIRMED, packageName: 'Wedding Premium', payment: 'full', discount: 250 },
  { day: 29, status: CANCELLED, packageName: 'Photo Session', payment: 'none' },
  { day: 34, status: CONFIRMED, packageName: 'Music Video', payment: 'deposit', unassigned: true },
  { day: 40, status: DRAFT, packageName: 'Wedding Premium', payment: 'none' },
  { day: 46, status: CONFIRMED, packageName: 'Corporate Event', payment: 'deposit' },
  { day: 52, status: DRAFT, packageName: 'Photo Session', payment: 'none' },
  { day: 58, status: CONFIRMED, packageName: 'Wedding Premium', payment: 'deposit', unassigned: true },
];

const DEPOSIT_PERCENTAGE = 30;
const START_TIMES = ['10:00', '13:00', '16:30'];

type DemoContext = {
  tenant: Tenant;
  now: Date;
  clients: Client[];
  packages: Map<string, ServicePackage>;
  typesByPackage: Map<string, ProcessingType[]>;
  staffByType: Map<string, string>;
};

type DailyTotals = { revenue: number; bookings: number; tasksCompleted: number; cancellations: number };

/** Collects what the event consumers would have written to daily_metrics and the wallets. */
class DemoTotals {
  readonly pending = new Map<string, number>();
  readonly payable = new Map<string, number>();
  readonly days = new Map<string, DailyTotals>();

  addCommission(target: Map<string, number>, userId: string, amount: number): void {
    target.set(userId, MathUtils.add(target.get(userId) ?? 0, amount));
  }

  addToDay(date: Date, field: keyof DailyTotals, amount: number): void {
    const key = format(date, 'yyyy-MM-dd');
    const day = this.days.get(key) ?? { revenue: 0, bookings: 0, tasksCompleted: 0, cancellations: 0 };
    day[field] = MathUtils.add(day[field], amount);
    this.days.set(key, day);
  }
}

/**
 * Adds a believable two months of past and future work to one tenant. Everything is written in one
 * transaction, so the dataset is there completely or not at all. Returns false when it already exists.
 */
export async function seedDemoData(dataSource: DataSource, tenantId: string, now = new Date()): Promise<boolean> {
  return dataSource.transaction(async (manager) => {
    const alreadySeeded = await manager.exists(Client, {
      where: { tenantId, email: In(DEMO_CLIENTS.map((client) => client.email)) },
      withDeleted: true,
    });
    if (alreadySeeded) return false;

    const context = await loadContext(manager, tenantId, now);
    const totals = new DemoTotals();

    await addBankAccounts(manager, tenantId, [...new Set(context.staffByType.values())]);
    for (const [index, demo] of DEMO_BOOKINGS.entries()) {
      await createBooking(manager, context, totals, demo, index);
    }
    await applyWallets(manager, tenantId, totals);
    await applyDailyMetrics(manager, tenantId, totals);
    return true;
  });
}

async function loadContext(manager: EntityManager, tenantId: string, now: Date): Promise<DemoContext> {
  const tenant = await manager.findOneByOrFail(Tenant, { id: tenantId });
  const packages = await manager.find(ServicePackage, {
    where: { tenantId, name: In([...new Set(DEMO_BOOKINGS.map((booking) => booking.packageName))]) },
  });
  const types = await manager.find(ProcessingType, {
    where: { tenantId, packageId: In(packages.map((pkg) => pkg.id)), isActive: true },
    order: { sortOrder: 'ASC' },
  });
  const eligibilities = await manager.find(ProcessingTypeEligibility, {
    where: { tenantId, processingTypeId: In(types.map((type) => type.id)) },
    order: { createdAt: 'ASC' },
  });

  const typesByPackage = new Map<string, ProcessingType[]>();
  for (const type of types) {
    typesByPackage.set(type.packageId, [...(typesByPackage.get(type.packageId) ?? []), type]);
  }

  const clients = await manager.save(
    DEMO_CLIENTS.map((client, index) =>
      manager.create(Client, {
        ...client,
        tenantId,
        phone: `+964770000${String(index + 1).padStart(4, '0')}`,
        notes: 'Demo client',
      }),
    ),
  );

  return {
    tenant,
    now,
    clients,
    packages: new Map(packages.map((pkg) => [pkg.name, pkg])),
    typesByPackage,
    staffByType: new Map(eligibilities.map((item) => [item.processingTypeId, item.userId])),
  };
}

async function addBankAccounts(manager: EntityManager, tenantId: string, userIds: string[]): Promise<void> {
  const profiles = await manager.find(Profile, { where: { tenantId, userId: In(userIds) }, order: { userId: 'ASC' } });
  for (const [index, profile] of profiles.entries()) {
    if (profile.bankAccount) continue;
    profile.bankAccount = `DEMO-ACCOUNT-${String(index + 1).padStart(4, '0')}`;
    await manager.save(profile);
  }
}

async function createBooking(
  manager: EntityManager,
  context: DemoContext,
  totals: DemoTotals,
  demo: DemoBooking,
  index: number,
): Promise<void> {
  const { tenant, now } = context;
  const pkg = context.packages.get(demo.packageName);
  const types = pkg ? (context.typesByPackage.get(pkg.id) ?? []) : [];
  if (!pkg || types.length === 0) {
    throw new Error(`Demo seed needs the package "${demo.packageName}" with at least one active processing type.`);
  }

  const client = context.clients[index % context.clients.length]!;
  const startTime = START_TIMES[index % START_TIMES.length]!;
  // Like the booking form: the full moment of the event, not midnight.
  const eventDate = parseCanonicalBookingDateInput(
    toUtcDateKey(new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + demo.day))),
    tenant.timezone,
  );
  const [startHour = 0, startMinute = 0] = startTime.split(':').map(Number);
  eventDate.setTime(eventDate.getTime() + (startHour * 60 + startMinute) * 60_000);
  // Booked a month ahead, or during the last days for events that are still far away.
  const bookedAt = demo.day < 25 ? addDays(eventDate, -30) : addDays(now, -(1 + (index % 5)));
  const cancelledAt = demo.status === CANCELLED ? addDays(bookedAt, 1) : null;
  const typesTotal = types.reduce((sum, type) => MathUtils.add(sum, Number(type.price)), 0);

  const booking = manager.create(Booking, {
    ...BookingPriceCalculator.calculate({
      packagePrice: MathUtils.add(Number(pkg.price), typesTotal),
      taxRate: Number(tenant.defaultTaxRate),
      depositPercentage: DEPOSIT_PERCENTAGE,
      discountAmount: demo.discount,
    }),
    tenantId: tenant.id,
    clientId: client.id,
    packageId: pkg.id,
    processingTypes: types,
    eventDate,
    startTime,
    durationMinutes: pkg.durationMinutes,
    status: demo.status,
    completionPercentage: completionPercentage(demo, types.length),
    cancelledAt,
    cancellationReason: cancelledAt ? 'Client changed plans' : null,
    refundAmount: 0,
    amountPaid: 0,
    notes: 'Demo booking',
    createdAt: bookedAt,
  });

  const ledger = buildLedger(booking, demo, client.name, bookedAt, now);
  booking.amountPaid = ledger.reduce(
    (sum, row) =>
      row.type === TransactionType.REFUND ? MathUtils.subtract(sum, row.amount) : MathUtils.add(sum, row.amount),
    0,
  );
  booking.refundAmount = ledger
    .filter((row) => row.type === TransactionType.REFUND)
    .reduce((sum, row) => MathUtils.add(sum, row.amount), 0);
  booking.paymentStatus = booking.derivePaymentStatus();
  await manager.save(booking);

  for (const row of ledger) {
    await manager.save(
      manager.create(Transaction, {
        ...row,
        tenantId: tenant.id,
        bookingId: booking.id,
        currency: tenant.baseCurrency,
        exchangeRate: 1,
        revenueAccountCode: row.type === TransactionType.INCOME ? pkg.revenueAccountCode : null,
      }),
    );
    totals.addToDay(row.transactionDate, 'revenue', row.type === TransactionType.REFUND ? -row.amount : row.amount);
  }

  if (demo.status === DRAFT) return;

  totals.addToDay(bookedAt, 'bookings', 1);
  if (cancelledAt) totals.addToDay(cancelledAt, 'cancellations', 1);

  await createInvoice(manager, context, booking, pkg, ledger, index);
  await createTasks(manager, context, totals, booking, types, demo);
}

type LedgerRow = {
  type: TransactionType;
  amount: number;
  category: string;
  description: string;
  paymentMethod: string | null;
  transactionDate: Date;
};

/** Same rows as the deposit, payment, refund and cancel flows write. */
function buildLedger(booking: Booking, demo: DemoBooking, client: string, bookedAt: Date, now: Date): LedgerRow[] {
  if (demo.payment === 'none') return [];

  const rows: LedgerRow[] = [
    {
      type: TransactionType.INCOME,
      amount: booking.depositAmount,
      category: 'Booking Deposit',
      description: `Deposit for booking by ${client}`,
      paymentMethod: 'Cash',
      transactionDate: bookedAt,
    },
  ];

  if (booking.cancelledAt) {
    rows.push({
      type: TransactionType.INCOME,
      amount: -booking.depositAmount,
      category: 'Booking Reversal',
      description: `Booking cancellation reversal: ${client}`,
      paymentMethod: null,
      transactionDate: booking.cancelledAt,
    });
  }

  if (demo.payment !== 'deposit') {
    const afterEvent = addDays(booking.eventDate, 1);
    const paidAt = afterEvent < now ? afterEvent : addDays(bookedAt, 1);
    rows.push({
      type: TransactionType.INCOME,
      amount: MathUtils.subtract(booking.totalPrice, booking.depositAmount),
      category: 'Booking Payment',
      description: `Payment for booking ${client} - Bank transfer`,
      paymentMethod: 'Bank transfer',
      transactionDate: paidAt < now ? paidAt : now,
    });
  }

  if (demo.payment === 'full-then-partial-refund') {
    rows.push({
      type: TransactionType.REFUND,
      amount: 100,
      category: 'Booking Refund',
      description: 'Goodwill refund for late delivery',
      paymentMethod: 'Bank transfer',
      transactionDate: addDays(booking.eventDate, 5),
    });
  }

  return rows;
}

async function createInvoice(
  manager: EntityManager,
  context: DemoContext,
  booking: Booking,
  pkg: ServicePackage,
  ledger: LedgerRow[],
  index: number,
): Promise<void> {
  const balanceDue = MathUtils.subtract(booking.totalPrice, booking.amountPaid);
  const invoice = manager.create(Invoice, {
    tenantId: context.tenant.id,
    bookingId: booking.id,
    clientId: booking.clientId,
    invoiceNumber: `INV-DEMO-${String(index + 1).padStart(4, '0')}`,
    status:
      balanceDue === 0
        ? InvoiceStatus.PAID
        : booking.amountPaid > 0
          ? InvoiceStatus.PARTIALLY_PAID
          : InvoiceStatus.DRAFT,
    issueDate: booking.createdAt,
    dueDate: booking.eventDate,
    paidDate: balanceDue === 0 ? (ledger.at(-1)?.transactionDate ?? null) : null,
    items: [{ description: pkg.name, quantity: 1, unitPrice: booking.subTotal, amount: booking.subTotal }],
    subTotal: booking.subTotal,
    taxRate: booking.taxRate,
    taxTotal: booking.taxAmount,
    totalAmount: booking.totalPrice,
    amountPaid: booking.amountPaid,
    balanceDue,
    currency: context.tenant.baseCurrency,
  });
  if (booking.status === CANCELLED) invoice.cancel();
  await manager.save(invoice);
}

async function createTasks(
  manager: EntityManager,
  context: DemoContext,
  totals: DemoTotals,
  booking: Booking,
  types: ProcessingType[],
  demo: DemoBooking,
): Promise<void> {
  const tenantId = context.tenant.id;

  for (const [position, type] of types.entries()) {
    const status = taskStatus(demo, position);
    const userId = demo.unassigned ? null : (context.staffByType.get(type.id) ?? null);
    if (status === TaskStatus.COMPLETED && !userId) {
      throw new Error(`Demo seed needs an eligible employee for "${type.name}".`);
    }
    const commission = Number(type.defaultCommissionAmount);
    const completedAt = status === TaskStatus.COMPLETED ? addDays(booking.eventDate, 1 + position) : null;

    const task = await manager.save(
      manager.create(Task, {
        tenantId,
        bookingId: booking.id,
        processingTypeId: type.id,
        assignedUserId: userId,
        status,
        commissionSnapshot: commission,
        dueDate: booking.eventDate,
        completedAt,
      }),
    );
    if (completedAt) totals.addToDay(completedAt, 'tasksCompleted', 1);
    if (!userId) continue;

    await manager.save(
      manager.create(TaskAssignee, {
        tenantId,
        taskId: task.id,
        userId,
        role: TaskAssigneeRole.LEAD,
        commissionSnapshot: commission,
      }),
    );
    // Cancelling a booking takes the commission back, so those tasks leave no wallet balance.
    if (status === TaskStatus.COMPLETED) totals.addCommission(totals.payable, userId, commission);
    else if (status !== TaskStatus.CANCELLED) totals.addCommission(totals.pending, userId, commission);
  }
}

function completionPercentage(demo: DemoBooking, taskCount: number): number {
  const statuses = Array.from({ length: taskCount }, (_, position) => taskStatus(demo, position));
  const completed = statuses.filter((status) => status === TaskStatus.COMPLETED).length;
  return MathUtils.round((completed / taskCount) * 100);
}

function taskStatus(demo: DemoBooking, position: number): TaskStatus {
  if (demo.status === COMPLETED) return TaskStatus.COMPLETED;
  if (demo.status === CANCELLED) return TaskStatus.CANCELLED;
  // Confirmed and already past: the work is under way.
  if (demo.day < 0) return position === 0 ? TaskStatus.COMPLETED : TaskStatus.IN_PROGRESS;
  return TaskStatus.PENDING;
}

async function applyWallets(manager: EntityManager, tenantId: string, totals: DemoTotals): Promise<void> {
  for (const userId of new Set([...totals.pending.keys(), ...totals.payable.keys()])) {
    const wallet =
      (await manager.findOneBy(EmployeeWallet, { tenantId, userId })) ??
      manager.create(EmployeeWallet, { tenantId, userId, pendingBalance: 0, payableBalance: 0 });
    wallet.pendingBalance = MathUtils.add(Number(wallet.pendingBalance), totals.pending.get(userId) ?? 0);
    wallet.payableBalance = MathUtils.add(Number(wallet.payableBalance), totals.payable.get(userId) ?? 0);
    await manager.save(wallet);
  }
}

async function applyDailyMetrics(manager: EntityManager, tenantId: string, totals: DemoTotals): Promise<void> {
  for (const [date, day] of totals.days) {
    await manager.query(
      `INSERT INTO "daily_metrics" AS m
         ("tenant_id", "date", "total_revenue", "bookings_count", "tasks_completed_count", "cancellations_count")
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT ("tenant_id", "date") DO UPDATE SET
         "total_revenue" = m."total_revenue" + EXCLUDED."total_revenue",
         "bookings_count" = m."bookings_count" + EXCLUDED."bookings_count",
         "tasks_completed_count" = m."tasks_completed_count" + EXCLUDED."tasks_completed_count",
         "cancellations_count" = m."cancellations_count" + EXCLUDED."cancellations_count"`,
      [tenantId, date, day.revenue, day.bookings, day.tasksCompleted, day.cancellations],
    );
  }
}
