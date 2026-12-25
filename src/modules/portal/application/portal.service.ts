import { Injectable, NotFoundException } from '@nestjs/common';
import { BookingRepository } from '../../bookings/infrastructure/booking.repository';

export interface PortalBookingStatusDto {
  id: string;
  status: string;
  eventDate: Date | null;
  clientId: string;
}

/**
 * Client-portal read surface (kickoff). Auth model documented in docs/adr/0004.
 * Studio JWT accepted for preview; dedicated portal tokens land later.
 */
@Injectable()
export class PortalService {
  constructor(private readonly bookingRepository: BookingRepository) {}

  async getBookingStatus(id: string): Promise<PortalBookingStatusDto> {
    const booking = await this.bookingRepository.findOne({ where: { id } });
    if (!booking) {
      throw new NotFoundException('portal.booking_not_found');
    }
    return {
      id: booking.id,
      status: String(booking.status),
      eventDate: booking.eventDate ?? null,
      clientId: booking.clientId,
    };
  }

  getProfilePrefsStub(userId: string) {
    return {
      userId,
      locale: null as string | null,
      notifyEmail: true,
      notifySms: false,
      stub: true,
    };
  }
}
