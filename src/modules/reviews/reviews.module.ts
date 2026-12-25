import { Module, forwardRef } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { AuditModule } from '../audit/audit.module';
import { BookingsModule } from '../bookings/bookings.module';
import { ReviewsController } from './api/reviews.controller';
import { ReviewsService } from './application/reviews.service';
import { Review } from './domain/entities/review.entity';
import { ReviewRepository } from './infrastructure/review.repository';

@Module({
  imports: [TypeOrmModule.forFeature([Review]), forwardRef(() => AuditModule), BookingsModule],
  controllers: [ReviewsController],
  providers: [ReviewsService, ReviewRepository],
  exports: [ReviewsService, TypeOrmModule],
})
export class ReviewsModule {}
