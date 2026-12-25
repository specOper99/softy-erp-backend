import { Module, forwardRef } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { AuditModule } from '../audit/audit.module';
import { UsersModule } from '../users/users.module';
import { PrivacyController } from './api/privacy.controller';
import { PrivacyService } from './application/privacy.service';
import { PrivacyRequest } from './domain/entities';
import { PrivacyRequestRepository } from './infrastructure/privacy-request.repository';

@Module({
  imports: [TypeOrmModule.forFeature([PrivacyRequest]), UsersModule, forwardRef(() => AuditModule)],
  controllers: [PrivacyController],
  providers: [PrivacyService, PrivacyRequestRepository],
  exports: [PrivacyService, TypeOrmModule],
})
export class PrivacyModule {}
