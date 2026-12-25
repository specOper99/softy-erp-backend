import { NotFoundException } from '@nestjs/common';
import { Test, type TestingModule } from '@nestjs/testing';
import { TenantContextService } from '../../../common/services/tenant-context.service';
import { BookingRepository } from '../../bookings/infrastructure/booking.repository';
import { PortalService } from './portal.service';

describe('PortalService', () => {
  let service: PortalService;
  let bookingRepository: jest.Mocked<BookingRepository>;
  const tenantId = '11111111-1111-1111-1111-111111111111';

  beforeEach(async () => {
    bookingRepository = {
      findOne: jest.fn(),
    } as unknown as jest.Mocked<BookingRepository>;

    const module: TestingModule = await Test.createTestingModule({
      providers: [PortalService, { provide: BookingRepository, useValue: bookingRepository }],
    }).compile();

    service = module.get(PortalService);
  });

  it('returns booking status for portal read path', async () => {
    bookingRepository.findOne.mockResolvedValue({
      id: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb',
      status: 'CONFIRMED',
      eventDate: new Date('2026-08-01T10:00:00.000Z'),
      clientId: 'cccccccc-cccc-cccc-cccc-cccccccccccc',
    } as never);

    const result = await TenantContextService.run(tenantId, () =>
      service.getBookingStatus('bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb'),
    );
    expect(result.status).toBe('CONFIRMED');
    expect(result.clientId).toBe('cccccccc-cccc-cccc-cccc-cccccccccccc');
  });

  it('throws when booking missing', async () => {
    bookingRepository.findOne.mockResolvedValue(null);
    await expect(TenantContextService.run(tenantId, () => service.getBookingStatus('missing'))).rejects.toThrow(
      NotFoundException,
    );
  });

  it('returns profile prefs stub', () => {
    const prefs = service.getProfilePrefsStub('uuuuuuuu-uuuu-uuuu-uuuu-uuuuuuuuuuuu');
    expect(prefs.stub).toBe(true);
    expect(prefs.notifyEmail).toBe(true);
  });
});
