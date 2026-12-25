import { BadRequestException, Injectable, NotFoundException, Optional } from '@nestjs/common';
import { In } from 'typeorm';
import { AuditService } from '../../audit/application/audit.service';
import { BookingStatus } from '../../bookings/domain/enums/booking-status.enum';
import type { Booking } from '../../bookings/domain/entities/booking.entity';
import { BookingRepository } from '../../bookings/infrastructure/booking.repository';
import { Role } from '../../users/domain/enums/role.enum';
import { CreateReviewDto } from '../api/dto/create-review.dto';
import { ReviewResponseDto } from '../api/dto/review-response.dto';
import { UpdateReviewStatusDto } from '../api/dto/update-review-status.dto';
import { Review, ReviewStatus } from '../domain/entities/review.entity';
import { ReviewRepository } from '../infrastructure/review.repository';

export interface ReviewActor {
  id: string;
  role: Role;
}

@Injectable()
export class ReviewsService {
  constructor(
    private readonly reviewRepository: ReviewRepository,
    private readonly bookingRepository: BookingRepository,
    @Optional() private readonly auditService?: AuditService,
  ) {}

  async list(status?: ReviewStatus): Promise<Review[]> {
    return this.reviewRepository.find({
      where: status ? { status } : {},
      order: { createdAt: 'DESC' },
    });
  }

  async getOne(id: string): Promise<Review> {
    const review = await this.reviewRepository.findOne({ where: { id } });
    if (!review) {
      throw new NotFoundException('reviews.not_found');
    }
    return review;
  }

  async create(actor: ReviewActor, dto: CreateReviewDto): Promise<Review> {
    // The booking decides client and package; ids in the request are not trusted.
    const booking = await this.bookingRepository.findOne({ where: { id: dto.bookingId } });
    if (!booking) {
      throw new NotFoundException('bookings.not_found');
    }
    if (booking.status !== BookingStatus.COMPLETED) {
      throw new BadRequestException('reviews.booking_not_completed');
    }

    const existing = await this.reviewRepository.findOne({
      where: { clientId: booking.clientId, bookingId: booking.id },
    });
    if (existing) {
      throw new BadRequestException('reviews.duplicate_for_booking');
    }

    const review = this.reviewRepository.create({
      clientId: booking.clientId,
      bookingId: booking.id,
      packageId: booking.packageId,
      rating: dto.rating,
      comment: dto.comment,
      status: ReviewStatus.PENDING,
    });
    const saved = await this.reviewRepository.save(review);
    await this.auditSafe({
      userId: actor.id,
      action: 'REVIEW_CREATED',
      entityName: 'Review',
      entityId: saved.id,
      newValues: { bookingId: saved.bookingId, rating: saved.rating },
    });
    return saved;
  }

  async updateStatus(actor: ReviewActor, id: string, dto: UpdateReviewStatusDto): Promise<Review> {
    const review = await this.getOne(id);
    if (review.status === dto.status) {
      return review;
    }
    if (dto.status === ReviewStatus.PENDING && review.status !== ReviewStatus.PENDING) {
      throw new BadRequestException('reviews.cannot_reopen');
    }

    const previous = review.status;
    review.status = dto.status;
    const saved = await this.reviewRepository.save(review);
    await this.auditSafe({
      userId: actor.id,
      action: 'REVIEW_STATUS_UPDATED',
      entityName: 'Review',
      entityId: saved.id,
      oldValues: { status: previous },
      newValues: { status: saved.status, note: dto.note ?? null },
    });
    return saved;
  }

  /** Reviews with the names a person recognises them by, which live on the booking. */
  async toResponses(reviews: Review[], moderationNote?: string | null): Promise<ReviewResponseDto[]> {
    const bookingIds = [...new Set(reviews.map((review) => review.bookingId))];
    const bookings = bookingIds.length
      ? await this.bookingRepository.find({
          where: { id: In(bookingIds) },
          relations: ['client', 'servicePackage'],
        })
      : [];
    const bookingById = new Map(bookings.map((booking) => [booking.id, booking]));
    return reviews.map((review) => this.toResponse(review, bookingById.get(review.bookingId), moderationNote));
  }

  private toResponse(review: Review, booking?: Booking, moderationNote?: string | null): ReviewResponseDto {
    return {
      id: review.id,
      tenantId: review.tenantId,
      clientId: review.clientId,
      bookingId: review.bookingId,
      packageId: review.packageId,
      rating: review.rating,
      comment: review.comment,
      status: review.status,
      createdAt: review.createdAt,
      updatedAt: review.updatedAt,
      clientName: booking?.client?.name ?? null,
      packageName: booking?.servicePackage?.name ?? null,
      eventDate: booking?.eventDate ?? null,
      moderationNote: moderationNote ?? null,
    };
  }

  toActor(user: { id: string; role: Role }): ReviewActor {
    return { id: user.id, role: user.role };
  }

  private async auditSafe(entry: {
    userId: string;
    action: string;
    entityName: string;
    entityId: string;
    oldValues?: Record<string, unknown>;
    newValues?: Record<string, unknown>;
  }): Promise<void> {
    if (!this.auditService) return;
    try {
      await this.auditService.log(entry);
    } catch {
      // audit must not fail moderation path
    }
  }
}
