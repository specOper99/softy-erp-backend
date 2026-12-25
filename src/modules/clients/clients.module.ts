import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ExportService } from '../../common/services/export.service';
import { AuditModule } from '../audit/audit.module';
import { Booking } from '../bookings/domain/entities/booking.entity';
import { BookingRepository } from '../bookings/infrastructure/booking.repository';
import { ClientsController } from './api/clients.controller';
import { ClientsService } from './application/clients.service';
import { Client } from './domain/entities';
import { ClientRepository } from './infrastructure/client.repository';

/**
 * Registers BookingRepository locally (no BookingsModule import) to break
 * BookingsModule ↔ ClientsModule circular dependency (Phase 10).
 */
@Module({
  imports: [TypeOrmModule.forFeature([Client, Booking]), AuditModule],
  controllers: [ClientsController],
  providers: [ClientsService, ClientRepository, BookingRepository, ExportService],
  exports: [ClientsService, ClientRepository, TypeOrmModule],
})
export class ClientsModule {}
