import { Logger } from '@nestjs/common';
import { EventsHandler, IEventHandler } from '@nestjs/cqrs';
import { BookingCancelledEvent } from '../../bookings/domain/events/booking-cancelled.event';
import { BookingCompletedEvent } from '../../bookings/domain/events/booking-completed.event';
import { BookingConfirmedEvent } from '../../bookings/domain/events/booking-confirmed.event';
import { BookingCreatedEvent } from '../../bookings/domain/events/booking-created.event';
import { BookingRescheduledEvent } from '../../bookings/domain/events/booking-rescheduled.event';
import { BookingUpdatedEvent } from '../../bookings/domain/events/booking-updated.event';
import { FinancialReportService } from '../application/financial-report.service';

type BookingChangedEvent =
  | BookingCreatedEvent
  | BookingUpdatedEvent
  | BookingConfirmedEvent
  | BookingRescheduledEvent
  | BookingCompletedEvent
  | BookingCancelledEvent;

/** Cached reports and dashboard figures count bookings by status and date, so any of these makes them stale. */
@EventsHandler(
  BookingCreatedEvent,
  BookingUpdatedEvent,
  BookingConfirmedEvent,
  BookingRescheduledEvent,
  BookingCompletedEvent,
  BookingCancelledEvent,
)
export class BookingUpdatedHandler implements IEventHandler<BookingChangedEvent> {
  private readonly logger = new Logger(BookingUpdatedHandler.name);

  constructor(private readonly financialReportService: FinancialReportService) {}

  async handle(event: BookingChangedEvent) {
    this.logger.log(
      `Handling booking update for ${event.bookingId} in tenant ${event.tenantId} to invalidate financial reports.`,
    );
    try {
      await this.financialReportService.invalidateReportCaches(event.tenantId);
      this.logger.log(`Successfully invalidated financial report caches for tenant ${event.tenantId}`);
    } catch (error: unknown) {
      const err = error as Error;
      this.logger.error(
        `Failed to handle booking update event for tenant ${event.tenantId}: ${err.message}`,
        err.stack,
      );
    }
  }
}
