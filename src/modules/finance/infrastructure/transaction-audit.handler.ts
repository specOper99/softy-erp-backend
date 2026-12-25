import { EventsHandler, IEventHandler } from '@nestjs/cqrs';
import { TenantContextService } from '../../../common/services/tenant-context.service';
import { AuditPublisher } from '../../audit/application/audit.publisher';
import { TransactionCreatedEvent } from '../domain/events/transaction-created.event';

/** Every posting (payment, refund, expense, void, payroll) goes to the activity log, with who made it. */
@EventsHandler(TransactionCreatedEvent)
export class TransactionAuditHandler implements IEventHandler<TransactionCreatedEvent> {
  constructor(private readonly auditPublisher: AuditPublisher) {}

  async handle(event: TransactionCreatedEvent): Promise<void> {
    await TenantContextService.run(event.tenantId, () =>
      this.auditPublisher.log({
        action: event.reversalOfId ? 'VOID' : 'CREATE',
        entityName: 'Transaction',
        entityId: event.reversalOfId ?? event.transactionId,
        newValues: {
          type: event.type,
          amount: Number(event.amount),
          currency: event.currency,
          category: event.category,
          bookingId: event.bookingId,
        },
      }),
    );
  }
}
