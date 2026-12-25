import { ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import { IsBoolean, IsEnum, IsOptional } from 'class-validator';
import { CombinedPaginationDto as BookingListPagination } from '../../../../common/dto/combined-pagination.dto';
import { WithBookingFilterFields } from './booking-filter-fields.dto';

export enum BookingSortBy {
  CreatedAt = 'createdAt',
  EventDate = 'eventDate',
  TotalPrice = 'totalPrice',
}

export enum SortOrder {
  Asc = 'ASC',
  Desc = 'DESC',
}

export class BookingFilterDto extends WithBookingFilterFields(BookingListPagination) {
  @ApiPropertyOptional({ description: 'Minimum Total Price' })
  @IsOptional()
  @Type(() => Number)
  minPrice?: number;

  @ApiPropertyOptional({ description: 'Maximum Total Price' })
  @IsOptional()
  @Type(() => Number)
  maxPrice?: number;

  @ApiPropertyOptional({
    description: 'Sort field (createdAt, eventDate, totalPrice)',
    enum: BookingSortBy,
  })
  @IsOptional()
  @IsEnum(BookingSortBy)
  sortBy?: BookingSortBy;

  @ApiPropertyOptional({
    description: 'Sort order (ASC, DESC)',
    enum: SortOrder,
  })
  @IsOptional()
  @IsEnum(SortOrder)
  sortOrder?: SortOrder;

  @ApiPropertyOptional({
    description: 'Admin only: include soft-deleted bookings',
    default: false,
  })
  @IsOptional()
  // Read from the raw query: implicit conversion has already turned the text "false" into true in `value`.
  @Transform(
    ({ obj, key }: { obj: Record<string, unknown>; key: string }) =>
      obj[key] === true || obj[key] === 'true' || obj[key] === '1',
  )
  @IsBoolean()
  includeDeleted?: boolean;
}
