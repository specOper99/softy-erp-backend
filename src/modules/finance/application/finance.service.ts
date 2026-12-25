import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { EventBus } from '@nestjs/cqrs';
import Decimal from 'decimal.js';
import type { Response } from 'express';
import { DataSource, EntityManager, In, IsNull, QueryFailedError, SelectQueryBuilder } from 'typeorm';
import { ExportService } from '../../../common/services/export.service';
import { TenantContextService } from '../../../common/services/tenant-context.service';
import { streamQueryRows } from '../../../common/utils/query-stream.util';
import { CursorPaginationHelper } from '../../../common/utils/cursor-pagination.helper';
import { MathUtils } from '../../../common/utils/math.utils';

import {
  BOOKING_AMOUNT_PAID_SYNC_PORT,
  type BookingAmountPaidSyncPort,
} from '../../bookings/application/ports/booking-amount-paid-sync.port';
import { Booking } from '../../bookings/domain/entities/booking.entity';
import { BookingStatus } from '../../bookings/domain/enums/booking-status.enum';
import { TenantsService } from '../../tenants/application/tenants.service';
import { CreateTransactionDto, TransactionCursorQueryDto, TransactionFilterDto } from '../api/dto';
import { Transaction } from '../domain/entities/transaction.entity';
import { Currency } from '../domain/enums/currency.enum';
import { TransactionType } from '../domain/enums/transaction-type.enum';
import { TransactionCreatedEvent } from '../domain/events/transaction-created.event';
import { TransactionRepository } from '../infrastructure/transaction.repository';
import { resolveRangeEnd, resolveRangeStart, resolveTimeZone } from '../domain/helpers/calendar-date.util';
import { LEDGER_SUM_SQL, ledgerTotalsFromSums, type LedgerSumsRaw } from '../domain/helpers/ledger-totals.util';
import { allowsNegativeIncomeForRefundOrReversal } from '../domain/helpers/transaction-rule.util';
import { CurrencyService } from './currency.service';
import { FinancialReportService } from './financial-report.service';
import type { FinancePostingPort } from './ports/finance-posting.port';
import { WalletService } from './wallet.service';

@Injectable()
export class FinanceService implements FinancePostingPort {
  constructor(
    private readonly transactionRepository: TransactionRepository,
    private readonly currencyService: CurrencyService,
    private readonly tenantsService: TenantsService,
    private readonly exportService: ExportService,
    private readonly dataSource: DataSource,
    private readonly walletService: WalletService,
    private readonly financialReportService: FinancialReportService,
    private readonly eventBus: EventBus,
    @Optional()
    @Inject(BOOKING_AMOUNT_PAID_SYNC_PORT)
    private readonly bookingAmountPaidSync: BookingAmountPaidSyncPort | null,
  ) {}

  // Transaction Methods
  /** Manual ledger entry. */
  async createTransaction(dto: CreateTransactionDto): Promise<Transaction> {
    const tenantId = TenantContextService.getTenantIdOrThrow();

    // Only the booking's own payment and refund endpoints keep its amountPaid and invoice in step.
    if (dto.bookingId && (dto.type === TransactionType.INCOME || dto.type === TransactionType.REFUND)) {
      throw new BadRequestException('finance.booking_payment_requires_booking_endpoint');
    }

    const preparedData = await this.validateAndPrepareTransactionData(tenantId, {
      type: dto.type,
      amount: dto.amount,
      currency: dto.currency,
      category: dto.category,
      department: dto.department,
      bookingId: dto.bookingId,
      taskId: dto.taskId,
      payoutId: dto.payoutId,
      description: dto.description,
      paymentMethod: dto.paymentMethod,
      reference: dto.reference,
      transactionDate: new Date(dto.transactionDate),
    });

    // Persist inside a DB transaction so a mid-write failure cannot leave a
    // partial ledger row. CQRS publish + cache invalidation run only after commit.
    const savedTransaction = await this.dataSource.transaction(async (manager) => {
      const transaction = manager.create(Transaction, preparedData);
      return manager.save(transaction);
    });

    await this.notifyTransactionCreated(savedTransaction);

    return savedTransaction;
  }

  /**
   * Validates and prepares transaction data with comprehensive checks.
   * This method is used by all transaction creation paths to ensure consistency.
   * @private
   */
  private async validateAndPrepareTransactionData(
    tenantId: string,
    data: {
      type: TransactionType;
      amount: number;
      currency?: Currency;
      category?: string;
      department?: string;
      bookingId?: string;
      taskId?: string;
      payoutId?: string;
      description?: string;
      paymentMethod?: string;
      reference?: string;
      transactionDate: Date;
    },
  ): Promise<{
    type: TransactionType;
    amount: number;
    currency: Currency;
    exchangeRate: number;
    category?: string;
    department?: string;
    bookingId?: string;
    taskId?: string;
    payoutId?: string;
    description?: string;
    paymentMethod?: string;
    reference?: string;
    transactionDate: Date;
    tenantId: string;
  }> {
    // Validate transaction amount with comprehensive checks
    this.validateTransactionAmount(data);

    const tenant = await this.tenantsService.findOne(tenantId);
    if (!tenant) {
      throw new NotFoundException({
        code: 'platform.tenant_not_found',
        args: { tenantId },
      });
    }

    const currency = data.currency || tenant.baseCurrency;
    const exchangeRate = this.currencyService.getExchangeRate(currency, tenant.baseCurrency);

    // Round amount to 2 decimal places for precision using safe math
    const roundedAmount = MathUtils.round(data.amount, 2);

    return {
      type: data.type,
      amount: roundedAmount,
      currency,
      exchangeRate,
      category: data.category,
      department: data.department,
      bookingId: data.bookingId,
      taskId: data.taskId,
      payoutId: data.payoutId,
      description: data.description,
      paymentMethod: data.paymentMethod,
      reference: data.reference,
      transactionDate: data.transactionDate,
      tenantId,
    };
  }

  /**
   * Validates transaction amount with comprehensive checks for financial operations.
   * Prevents fraud, rounding errors, and data corruption.
   */
  private validateTransactionAmount(data: {
    type: TransactionType;
    amount: number;
    currency?: Currency;
    category?: string;
    bookingId?: string;
  }): void {
    const { amount, currency, type, category, bookingId } = data;

    // Must be a valid finite number
    if (!Number.isFinite(amount)) {
      throw new BadRequestException('finance.amount_must_be_valid_number');
    }

    if (amount === 0) {
      throw new BadRequestException('finance.amount_must_be_positive');
    }

    if (amount < 0) {
      if (!allowsNegativeIncomeForRefundOrReversal({ type, category, bookingId })) {
        throw new BadRequestException('finance.amount_must_be_positive');
      }
    }

    if (currency && !Object.values(Currency).includes(currency)) {
      throw new BadRequestException('finance.unsupported_currency');
    }

    // Currency-specific decimal precision (currently all supported currencies use 2 dp)
    const precision = 2;
    const decimalAmount = new Decimal(String(amount));
    if (!decimalAmount.toDecimalPlaces(precision).equals(decimalAmount)) {
      throw new BadRequestException(
        `finance.amount_precision_error: Maximum ${precision} decimal places allowed for ${currency || 'default currency'}`,
      );
    }

    // Maximum amount validation
    if (decimalAmount.abs().greaterThan('999999999.99')) {
      throw new BadRequestException('finance.amount_exceeds_maximum');
    }

    // Validate no NaN or Infinity after calculations
    if (Number.isNaN(amount) || !Number.isFinite(amount)) {
      throw new BadRequestException('finance.amount_invalid');
    }
  }

  async createTransactionWithManager(
    manager: EntityManager,
    data: {
      type: TransactionType;
      amount: number;
      currency?: Currency;
      category?: string;
      department?: string;
      bookingId?: string;
      taskId?: string;
      payoutId?: string;
      description?: string;
      transactionDate: Date;
      revenueAccountCode?: string;
      paymentMethod?: string;
      reference?: string;
      idempotencyKey?: string;
    },
  ): Promise<Transaction> {
    const tenantId = TenantContextService.getTenantIdOrThrow();

    // SECURITY FIX: Enforce validation for all transaction creation paths
    // This prevents invalid transactions (negative amounts, invalid currencies, etc.)
    const preparedData = await this.validateAndPrepareTransactionData(tenantId, data);

    const transaction = manager.create(Transaction, {
      ...preparedData,
      revenueAccountCode: data.revenueAccountCode ?? null,
      paymentMethod: data.paymentMethod ?? null,
      reference: data.reference ?? null,
      idempotencyKey: data.idempotencyKey ?? null,
    });
    const savedTransaction = await manager.save(transaction);

    // NOTE: Side effects (event publishing and cache invalidation) are intentionally
    // omitted here. This method runs inside a caller-supplied transaction that may not
    // have committed yet. Callers are responsible for invoking
    // notifyTransactionCreated() after their transaction commits successfully.

    return savedTransaction;
  }

  /**
   * Publish the TransactionCreatedEvent and invalidate report caches.
   * MUST be called after the enclosing database transaction has committed.
   */
  async notifyTransactionCreated(savedTransaction: Transaction, reversalOfId?: string): Promise<void> {
    const tenantId = TenantContextService.getTenantIdOrThrow();
    this.publishTransactionCreatedEvent(tenantId, savedTransaction, reversalOfId);
    await this.financialReportService.invalidateReportCaches(tenantId);
  }

  private publishTransactionCreatedEvent(tenantId: string, transaction: Transaction, reversalOfId?: string): void {
    this.eventBus.publish(
      new TransactionCreatedEvent(
        transaction.id,
        tenantId,
        transaction.type,
        transaction.amount,
        transaction.currency,
        transaction.exchangeRate,
        transaction.category ?? undefined,
        transaction.bookingId ?? undefined,
        transaction.taskId ?? undefined,
        transaction.payoutId ?? undefined,
        transaction.description ?? undefined,
        transaction.transactionDate,
        transaction.createdAt,
        reversalOfId,
      ),
    );
  }

  /**
   * Transfers pending commission between users with deadlock prevention.
   * Uses a single batch wallet update (sorted lock order) instead of a serial loop.
   * WalletBalanceUpdatedEvent(s) are collected for publish-after-commit by the outer TX.
   */
  async transferPendingCommission(
    manager: EntityManager,
    oldUserId: string | null,
    newUserId: string | undefined,
    commissionAmount: number,
  ): Promise<void> {
    if (commissionAmount <= 0) return;

    const updates: Array<{ userId: string; action: 'subtract' | 'add'; amount: number }> = [];

    if (oldUserId && oldUserId !== newUserId) {
      updates.push({ userId: oldUserId, action: 'subtract', amount: commissionAmount });
    }

    if (newUserId) {
      updates.push({ userId: newUserId, action: 'add', amount: commissionAmount });
    }

    await this.walletService.batchPendingCommissionUpdates(manager, updates);
  }

  async findTransactionsByBookingId(bookingId: string, tenantId: string): Promise<Transaction[]> {
    return this.transactionRepository
      .createQueryBuilder('t')
      .where('t.bookingId = :bookingId', { bookingId })
      .andWhere('t.tenantId = :tenantId', { tenantId })
      .orderBy('t.transactionDate', 'DESC')
      .getMany();
  }

  /** Either end of the range may be left out. */
  private async applyDateRange(
    qb: SelectQueryBuilder<Transaction>,
    tenantId: string,
    { startDate, endDate }: { startDate?: string; endDate?: string },
  ): Promise<void> {
    if (!startDate && !endDate) return;

    const { timezone } = await this.tenantsService.findOne(tenantId);
    const timeZone = resolveTimeZone(timezone);
    if (startDate) {
      qb.andWhere('t.transactionDate >= :start', { start: resolveRangeStart(startDate, timeZone) });
    }
    if (endDate) {
      qb.andWhere('t.transactionDate < :end', { end: resolveRangeEnd(endDate, timeZone) });
    }
  }

  async findAllTransactions(filter?: TransactionFilterDto): Promise<Transaction[]> {
    const tenantId = TenantContextService.getTenantIdOrThrow();
    const queryBuilder = this.transactionRepository.createQueryBuilder('t');
    queryBuilder.where('t.tenantId = :tenantId', { tenantId });

    if (filter?.type) {
      queryBuilder.andWhere('t.type = :type', { type: filter.type });
    }

    await this.applyDateRange(queryBuilder, tenantId, filter ?? {});

    if (filter?.bookingId) {
      queryBuilder.andWhere('t.bookingId = :bookingId', { bookingId: filter.bookingId });
    }

    return queryBuilder.orderBy('t.transactionDate', 'DESC').skip(filter?.getSkip()).take(filter?.getTake()).getMany();
  }

  async findAllTransactionsCursor(
    query: TransactionCursorQueryDto,
  ): Promise<{ data: Transaction[]; nextCursor: string | null }> {
    const tenantId = TenantContextService.getTenantIdOrThrow();
    const qb = this.transactionRepository.createQueryBuilder('t');
    qb.where('t.tenantId = :tenantId', { tenantId });

    if (query.type) {
      qb.andWhere('t.type = :type', { type: query.type });
    }

    await this.applyDateRange(qb, tenantId, query);

    if (query.bookingId) {
      qb.andWhere('t.bookingId = :bookingId', { bookingId: query.bookingId });
    }

    return CursorPaginationHelper.paginateWithCustomDateField(
      qb,
      {
        cursor: query.cursor,
        limit: query.limit,
        alias: 't',
      },
      'transactionDate',
    );
  }

  async findTransactionById(id: string): Promise<Transaction> {
    const transaction = await this.transactionRepository.findOne({
      where: { id },
    });
    if (!transaction) {
      throw new NotFoundException({
        code: 'finance.transaction_not_found',
        args: { id },
      });
    }
    return transaction;
  }

  private assertVoidableOriginal(original: Transaction): void {
    if (original.voidedAt !== null) {
      throw new ConflictException('finance.transaction_already_voided');
    }
    if (original.reversalOfId !== null) {
      throw new ConflictException('finance.cannot_void_a_reversal');
    }
  }

  /**
   * Cancelling a booking already reversed what the client had paid. Voiding a payment or refund of it
   * afterwards would count that money twice, so a void may only bring the booking's live income closer
   * to zero (which repairs bookings that were left unbalanced earlier).
   */
  private async assertVoidKeepsCancelledBookingBalanced(
    manager: EntityManager,
    lockedBooking: Booking | null,
    original: Transaction,
  ): Promise<void> {
    const movesIncome = original.type === TransactionType.INCOME || original.type === TransactionType.REFUND;
    if (lockedBooking?.status !== BookingStatus.CANCELLED || !movesIncome) {
      return;
    }

    const liveRows = await manager.find(Transaction, {
      where: {
        tenantId: original.tenantId,
        bookingId: lockedBooking.id,
        type: In([TransactionType.INCOME, TransactionType.REFUND]),
        voidedAt: IsNull(),
        reversalOfId: IsNull(),
      },
    });
    const incomeOf = (row: Transaction) =>
      row.type === TransactionType.REFUND ? -Math.abs(Number(row.amount)) : Number(row.amount);
    const before = liveRows.reduce((sum, row) => MathUtils.add(sum, incomeOf(row)), 0);
    const after = MathUtils.subtract(before, incomeOf(original));
    if (Math.abs(after) >= Math.abs(before)) {
      throw new ConflictException('finance.void_on_cancelled_booking');
    }
  }

  private buildReversalDescription(id: string, reason?: string): string {
    return reason ? `Void: ${reason} — reversal of transaction ${id}` : `Reversal of transaction ${id}`;
  }

  private async syncBookingAmountPaidOnVoid(
    manager: EntityManager,
    lockedBooking: Booking | null,
    original: Transaction,
  ): Promise<void> {
    if (!lockedBooking || !original.bookingId) {
      return;
    }
    // Expenses can be linked to a booking too, but they were never part of what the client paid.
    if (original.type !== TransactionType.INCOME && original.type !== TransactionType.REFUND) {
      return;
    }

    if (this.bookingAmountPaidSync) {
      // Booking lock already held by caller for lock-order safety; adapter re-reads in-TX.
      await this.bookingAmountPaidSync.syncOnTransactionVoid(manager, {
        bookingId: original.bookingId,
        tenantId: lockedBooking.tenantId,
        transactionType: original.type,
        transactionAmount: Number(original.amount) || 0,
      });
      return;
    }

    // Fallback for unit tests that omit the port provider (same math as adapter).
    const paid = Number(lockedBooking.amountPaid || 0);
    const originalAmount = Number(original.amount) || 0;
    const adjustment = original.type === TransactionType.REFUND ? Math.abs(originalAmount) : -Math.abs(originalAmount);
    const newPaid = Math.max(0, MathUtils.add(paid, adjustment));
    lockedBooking.amountPaid = newPaid;
    lockedBooking.paymentStatus = lockedBooking.derivePaymentStatus();
    await manager.update(
      Booking,
      { id: lockedBooking.id, tenantId: lockedBooking.tenantId },
      {
        amountPaid: newPaid,
        paymentStatus: lockedBooking.paymentStatus,
        updatedAt: new Date(),
      },
    );
  }

  private async createVoidReversalInTx(
    manager: EntityManager,
    params: {
      id: string;
      tenantId: string;
      resolvedUserId: string | null;
      reason?: string;
    },
  ): Promise<Transaction> {
    const { id, tenantId, resolvedUserId, reason } = params;

    // Peek without lock to learn bookingId for lock order: Booking then Transaction.
    const peek = await manager.findOne(Transaction, {
      where: { id, tenantId },
    });

    if (!peek) {
      throw new NotFoundException({
        code: 'finance.transaction_not_found',
        args: { id },
      });
    }

    let lockedBooking: Booking | null = null;
    if (peek.bookingId) {
      lockedBooking = await manager.findOne(Booking, {
        where: { id: peek.bookingId, tenantId },
        lock: { mode: 'pessimistic_write' },
      });
    }

    const original = await manager.findOne(Transaction, {
      where: { id, tenantId },
      lock: { mode: 'pessimistic_write' },
    });

    if (!original) {
      throw new NotFoundException({
        code: 'finance.transaction_not_found',
        args: { id },
      });
    }

    this.assertVoidableOriginal(original);
    await this.assertVoidKeepsCancelledBookingBalanced(manager, lockedBooking, original);

    const reversal = manager.create(Transaction, {
      tenantId,
      type: original.type,
      amount: -original.amount,
      currency: original.currency,
      exchangeRate: original.exchangeRate,
      category: 'REVERSAL',
      categoryId: original.categoryId,
      bookingId: original.bookingId,
      taskId: original.taskId,
      payoutId: original.payoutId,
      paymentMethod: original.paymentMethod,
      reference: original.reference,
      department: original.department,
      revenueAccountCode: original.revenueAccountCode,
      description: this.buildReversalDescription(id, reason),
      transactionDate: new Date(),
      reversalOfId: original.id,
    });

    const saved = await manager.save(reversal);

    await manager.update(
      Transaction,
      { id: original.id, tenantId },
      {
        voidedAt: new Date(),
        voidedBy: resolvedUserId,
      },
    );

    await this.syncBookingAmountPaidOnVoid(manager, lockedBooking, original);
    return saved;
  }

  /**
   * Void inside a caller-owned transaction. Like `createTransactionWithManager`, the caller must
   * call `notifyTransactionCreated(reversal, id)` after its commit.
   */
  async voidTransactionWithManager(manager: EntityManager, id: string, reason: string): Promise<Transaction> {
    return this.createVoidReversalInTx(manager, {
      id,
      tenantId: TenantContextService.getTenantIdOrThrow(),
      resolvedUserId: TenantContextService.getCurrentUserIdOrNull() ?? null,
      reason,
    });
  }

  async voidTransaction(id: string, reason?: string, currentUserId?: string | null): Promise<Transaction> {
    const tenantId = TenantContextService.getTenantIdOrThrow();
    const resolvedUserId = currentUserId ?? TenantContextService.getCurrentUserIdOrNull() ?? null;

    let savedReversal: Transaction;
    try {
      savedReversal = await this.dataSource.transaction(async (manager) =>
        this.createVoidReversalInTx(manager, { id, tenantId, resolvedUserId, reason }),
      );
    } catch (error) {
      // Unique partial index violation — concurrent void attempt won the race.
      if (error instanceof QueryFailedError && (error as QueryFailedError & { code?: string }).code === '23505') {
        throw new ConflictException('finance.transaction_already_voided');
      }
      throw error;
    }

    // Side effects run after the transaction has committed, so downstream
    // listeners and caches never observe data that may still roll back.
    this.publishTransactionCreatedEvent(tenantId, savedReversal, id);
    await this.financialReportService.invalidateReportCaches(tenantId);

    return savedReversal;
  }

  private mapTransactionExportRow(row: unknown): Record<string, string | number> {
    const typedRow = row as {
      t_id?: string;
      t_type?: string;
      t_amount?: string;
      t_currency?: string;
      t_exchange_rate?: string;
      t_category?: string;
      t_department?: string;
      t_booking_id?: string;
      t_task_id?: string;
      t_payout_id?: string;
      t_description?: string;
      t_transaction_date?: string;
      t_created_at?: string;
    };

    return {
      id: typedRow.t_id ?? 'unknown',
      type: typedRow.t_type ?? 'UNKNOWN',
      amount: Number(typedRow.t_amount ?? 0),
      currency: typedRow.t_currency ?? '',
      exchangeRate: Number(typedRow.t_exchange_rate ?? 1),
      category: typedRow.t_category ?? '',
      department: typedRow.t_department ?? '',
      bookingId: typedRow.t_booking_id ?? '',
      taskId: typedRow.t_task_id ?? '',
      payoutId: typedRow.t_payout_id ?? '',
      description: typedRow.t_description ?? '',
      transactionDate: typedRow.t_transaction_date ? new Date(typedRow.t_transaction_date).toISOString() : '',
      createdAt: typedRow.t_created_at ? new Date(typedRow.t_created_at).toISOString() : '',
    };
  }

  async exportTransactionsToCSV(res: Response): Promise<void> {
    // SECURITY FIX: Use tenant-scoped stream query builder to prevent cross-tenant data leakage
    const queryStream = await streamQueryRows(
      this.transactionRepository.createStreamQueryBuilder('t').orderBy('t.transactionDate', 'DESC'),
    );

    const fields = [
      'id',
      'type',
      'amount',
      'currency',
      'exchangeRate',
      'category',
      'department',
      'bookingId',
      'taskId',
      'payoutId',
      'description',
      'transactionDate',
      'createdAt',
    ];

    await this.exportService.streamFromStream(
      res,
      queryStream,
      `transactions-export-${new Date().toISOString().split('T')[0]}.csv`,
      fields,
      (row) => this.mapTransactionExportRow(row),
    );
  }

  async getTransactionSummary(): Promise<{
    totalIncome: number;
    totalRefunds: number;
    totalExpenses: number;
    totalPayroll: number;
    netBalance: number;
    currency: Currency;
  }> {
    const tenantId = TenantContextService.getTenantIdOrThrow();
    const tenant = await this.tenantsService.findOne(tenantId);
    const sums = await this.transactionRepository
      .createQueryBuilder('t')
      .select(LEDGER_SUM_SQL.income, 'income')
      .addSelect(LEDGER_SUM_SQL.refunds, 'refunds')
      .addSelect(LEDGER_SUM_SQL.expenses, 'expenses')
      .addSelect(LEDGER_SUM_SQL.payroll, 'payroll')
      .where('t.tenantId = :tenantId', { tenantId })
      .getRawOne<LedgerSumsRaw>();

    const { income, refunds, expenses, payroll, net } = ledgerTotalsFromSums(sums);
    return {
      totalIncome: income,
      totalRefunds: refunds,
      totalExpenses: expenses,
      totalPayroll: payroll,
      netBalance: net,
      currency: tenant.baseCurrency,
    };
  }
}
