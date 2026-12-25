import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Booking } from '../bookings/domain/entities/booking.entity';
import { BookingRepository } from '../bookings/infrastructure/booking.repository';
import { PortalController } from './api/portal.controller';
import { PortalService } from './application/portal.service';

/**
 * Additive portal kickoff module — does not import BookingsModule (avoids cycle hub).
 */
@Module({
  imports: [TypeOrmModule.forFeature([Booking])],
  controllers: [PortalController],
  providers: [PortalService, BookingRepository],
  exports: [PortalService],
})
export class PortalModule {}
