import type { TestingModule } from '@nestjs/testing';
import { Test } from '@nestjs/testing';
import { EVENTS_HANDLER_METADATA } from '@nestjs/cqrs/dist/decorators/constants';
import { BookingCancelledEvent } from '../../bookings/domain/events/booking-cancelled.event';
import { BookingCompletedEvent } from '../../bookings/domain/events/booking-completed.event';
import { BookingConfirmedEvent } from '../../bookings/domain/events/booking-confirmed.event';
import { BookingUpdatedEvent } from '../../bookings/domain/events/booking-updated.event';
import { FinancialReportService } from '../application/financial-report.service';
import { BookingUpdatedHandler } from './booking-updated.handler';

describe('BookingUpdatedHandler', () => {
  let handler: BookingUpdatedHandler;
  let financialReportService: FinancialReportService;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        BookingUpdatedHandler,
        {
          provide: FinancialReportService,
          useValue: {
            invalidateReportCaches: jest.fn().mockResolvedValue(undefined),
          },
        },
      ],
    }).compile();

    handler = module.get<BookingUpdatedHandler>(BookingUpdatedHandler);
    financialReportService = module.get<FinancialReportService>(FinancialReportService);
  });

  it('should invalidate report caches on booking update', async () => {
    const event = new BookingUpdatedEvent('booking-123', 'tenant-456', { status: 'CONFIRMED' }, new Date());

    await handler.handle(event);

    expect(financialReportService.invalidateReportCaches).toHaveBeenCalledWith('tenant-456');
  });

  it('also listens to the events that change which bookings a report counts', () => {
    expect(Reflect.getMetadata(EVENTS_HANDLER_METADATA, BookingUpdatedHandler)).toEqual(
      expect.arrayContaining([BookingConfirmedEvent, BookingCompletedEvent, BookingCancelledEvent]),
    );
  });

  it('should log error if invalidation fails', async () => {
    const event = new BookingUpdatedEvent('booking-123', 'tenant-456', { status: 'CONFIRMED' }, new Date());

    jest.spyOn(financialReportService, 'invalidateReportCaches').mockRejectedValue(new Error('Cache error'));

    // Should not throw
    await expect(handler.handle(event)).resolves.not.toThrow();
  });
});
