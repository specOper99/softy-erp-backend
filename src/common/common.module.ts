import { Module, forwardRef } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { AuthorizationModule } from './authorization/authorization.module';
import { FlagsModule } from './flags/flags.module';
import { OutboxModule } from './outbox/outbox.module';
import { CursorAuthService } from './services/cursor-auth.service';
import { DistributedLockService } from './services/distributed-lock.service';
import { EncryptionService } from './services/encryption.service';
import { PasswordHashService } from './services/password-hash.service';
import { SoftDeleteRetentionService } from './services/soft-delete-retention.service';
import { ResourceOwnershipGuard } from './guards/resource-ownership.guard';
import { Booking } from '../modules/bookings/domain/entities/booking.entity';
import { Client } from '../modules/clients/domain/entities/client.entity';
import { Invoice } from '../modules/finance/domain/entities/invoice.entity';
import { Transaction } from '../modules/finance/domain/entities/transaction.entity';
import { Profile } from '../modules/hr/domain/entities/profile.entity';
import { Task } from '../modules/tasks/domain/entities/task.entity';

@Module({
  imports: [
    forwardRef(() => OutboxModule),
    FlagsModule,
    AuthorizationModule,
    TypeOrmModule.forFeature([Client, Profile, Booking, Transaction, Invoice, Task]),
  ],
  providers: [
    PasswordHashService,
    CursorAuthService,
    DistributedLockService,
    EncryptionService,
    SoftDeleteRetentionService,
    ResourceOwnershipGuard,
  ],
  exports: [
    OutboxModule,
    FlagsModule,
    PasswordHashService,
    CursorAuthService,
    DistributedLockService,
    EncryptionService,
    SoftDeleteRetentionService,
    AuthorizationModule,
    ResourceOwnershipGuard,
  ],
})
export class CommonModule {}
