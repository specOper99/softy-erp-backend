import { BadRequestException, NotFoundException } from '@nestjs/common';
import { Test, type TestingModule } from '@nestjs/testing';
import { TenantContextService } from '../../../common/services/tenant-context.service';
import { AuditService } from '../../audit/application/audit.service';
import type { Booking } from '../../bookings/domain/entities/booking.entity';
import { BookingStatus } from '../../bookings/domain/enums/booking-status.enum';
import { BookingRepository } from '../../bookings/infrastructure/booking.repository';
import { Role } from '../../users/domain/enums/role.enum';
import { Review, ReviewStatus } from '../domain/entities/review.entity';
import { ReviewRepository } from '../infrastructure/review.repository';
import { ReviewsService, type ReviewActor } from './reviews.service';

describe('ReviewsService', () => {
  let service: ReviewsService;
  let repository: jest.Mocked<ReviewRepository>;
  let bookingRepository: { findOne: jest.Mock; find: jest.Mock };
  const completedBooking = {
    id: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb',
    clientId: 'booking-client',
    packageId: 'booking-package',
    status: BookingStatus.COMPLETED,
  } as Booking;
  const tenantId = '11111111-1111-1111-1111-111111111111';
  const admin: ReviewActor = { id: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', role: Role.ADMIN };

  beforeEach(async () => {
    repository = {
      create: jest.fn((dto) => Object.assign(new Review(), dto, { id: 'rev-1', tenantId })),
      save: jest.fn(async (entity) => entity),
      find: jest.fn(),
      findOne: jest.fn(),
    } as unknown as jest.Mocked<ReviewRepository>;

    bookingRepository = { findOne: jest.fn().mockResolvedValue(completedBooking), find: jest.fn() };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ReviewsService,
        { provide: ReviewRepository, useValue: repository },
        { provide: BookingRepository, useValue: bookingRepository },
        { provide: AuditService, useValue: { log: jest.fn() } },
      ],
    }).compile();

    service = module.get(ReviewsService);
  });

  it('lists reviews ordered by createdAt', async () => {
    repository.find.mockResolvedValue([]);
    await TenantContextService.run(tenantId, () => service.list());
    expect(repository.find).toHaveBeenCalledWith({
      where: {},
      order: { createdAt: 'DESC' },
    });
  });

  it('names the client, the package and the event of each review with one booking query', async () => {
    const eventDate = new Date('2026-05-10T10:00:00.000Z');
    bookingRepository.find.mockResolvedValue([
      { ...completedBooking, eventDate, client: { name: 'Sara' }, servicePackage: { name: 'Wedding' } },
    ]);
    const review = (id: string, bookingId: string) => Object.assign(new Review(), { id, bookingId });

    const responses = await service.toResponses([
      review('rev-1', completedBooking.id),
      review('rev-2', completedBooking.id),
      review('rev-3', 'deleted-booking'),
    ]);

    expect(responses[1]).toMatchObject({ id: 'rev-2', clientName: 'Sara', packageName: 'Wedding', eventDate });
    expect(responses[2]).toMatchObject({ id: 'rev-3', clientName: null, packageName: null, eventDate: null });
    expect(bookingRepository.find).toHaveBeenCalledTimes(1);
    expect(await service.toResponses([])).toEqual([]);
    expect(bookingRepository.find).toHaveBeenCalledTimes(1);
  });

  it('creates pending review', async () => {
    repository.findOne.mockResolvedValue(null);
    const result = await TenantContextService.run(tenantId, () =>
      service.create(admin, {
        clientId: 'cccccccc-cccc-cccc-cccc-cccccccccccc',
        bookingId: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb',
        packageId: 'pppppppp-pppp-pppp-pppp-pppppppppppp',
        rating: 5,
        comment: 'Great',
      }),
    );
    expect(result.status).toBe(ReviewStatus.PENDING);
    expect(repository.save).toHaveBeenCalled();
    // The ids in the request belong to someone else: the booking decides.
    expect(result.clientId).toBe('booking-client');
    expect(result.packageId).toBe('booking-package');
  });

  it.each([
    ['is not in this tenant', null, 'bookings.not_found'],
    ['is not completed', { ...completedBooking, status: BookingStatus.CONFIRMED }, 'reviews.booking_not_completed'],
  ])('refuses a review when the booking %s', async (_case, booking, message) => {
    bookingRepository.findOne.mockResolvedValue(booking);
    await expect(
      TenantContextService.run(tenantId, () =>
        service.create(admin, {
          clientId: 'cccccccc-cccc-cccc-cccc-cccccccccccc',
          bookingId: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb',
          packageId: 'pppppppp-pppp-pppp-pppp-pppppppppppp',
          rating: 5,
          comment: 'Great',
        }),
      ),
    ).rejects.toThrow(message);
    expect(repository.save).not.toHaveBeenCalled();
  });

  it('blocks duplicate review for same client/booking', async () => {
    repository.findOne.mockResolvedValue(Object.assign(new Review(), { id: 'existing' }));
    await expect(
      TenantContextService.run(tenantId, () =>
        service.create(admin, {
          clientId: 'cccccccc-cccc-cccc-cccc-cccccccccccc',
          bookingId: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb',
          packageId: 'pppppppp-pppp-pppp-pppp-pppppppppppp',
          rating: 4,
          comment: 'dup',
        }),
      ),
    ).rejects.toThrow(BadRequestException);
  });

  it('updates moderation status', async () => {
    repository.findOne.mockResolvedValue(
      Object.assign(new Review(), {
        id: 'rev-1',
        status: ReviewStatus.PENDING,
        tenantId,
      }),
    );
    const result = await TenantContextService.run(tenantId, () =>
      service.updateStatus(admin, 'rev-1', { status: ReviewStatus.APPROVED }),
    );
    expect(result.status).toBe(ReviewStatus.APPROVED);
  });

  it('throws not found for missing review', async () => {
    repository.findOne.mockResolvedValue(null);
    await expect(TenantContextService.run(tenantId, () => service.getOne('missing'))).rejects.toThrow(
      NotFoundException,
    );
  });
});
