import type { SelectQueryBuilder } from 'typeorm';
import { BUSINESS_CONSTANTS } from '../../../../common/constants/business.constants';
import { applyIlikeSearch } from '../../../../common/utils/ilike-escape.util';
import type { BookingFilterFieldsDto } from '../../api/dto/booking-filter-fields.dto';
import {
  endOfDateOnlyExclusive,
  isDateOnly,
  parseCanonicalBookingDateInput,
} from '../../domain/utils/booking-date-policy.util';
import type { Booking } from './booking.entity';

export type BookingFilterParams = Pick<
  BookingFilterFieldsDto,
  'search' | 'status' | 'startDate' | 'endDate' | 'packageId' | 'clientId' | 'hasBalance'
> & {
  minPrice?: number;
  maxPrice?: number;
};

/** Only bare dates depend on the tenant's timezone, so callers can skip loading it otherwise. */
export function hasDateOnlyRange(filters: Pick<BookingFilterParams, 'startDate' | 'endDate'>): boolean {
  return [filters.startDate, filters.endDate].some((value) => !!value && isDateOnly(value));
}

export function applyBookingFilters(
  qb: SelectQueryBuilder<Booking>,
  filters: BookingFilterParams,
  timeZone = 'UTC',
): void {
  if (filters.search) {
    const trimmed = filters.search.trim();
    applyIlikeSearch(qb, ['client.name', 'client.email', 'client.phone', 'client.phone2', 'booking.notes'], trimmed, {
      phoneColumns: ['client.phone', 'client.phone2'],
      minLength: BUSINESS_CONSTANTS.SEARCH.MIN_LENGTH,
      maxLength: BUSINESS_CONSTANTS.SEARCH.MAX_LENGTH,
    });
  }

  if ((filters.status?.length ?? 0) > 0) {
    const statuses = Array.isArray(filters.status) ? filters.status : [filters.status];
    qb.andWhere('booking.status IN (:...statuses)', { statuses });
  }

  if (filters.startDate) {
    qb.andWhere('booking.eventDate >= :startDate', {
      startDate: parseCanonicalBookingDateInput(filters.startDate, timeZone),
    });
  }

  if (filters.endDate && isDateOnly(filters.endDate)) {
    qb.andWhere('booking.eventDate < :endDate', { endDate: endOfDateOnlyExclusive(filters.endDate, timeZone) });
  } else if (filters.endDate) {
    qb.andWhere('booking.eventDate <= :endDate', { endDate: filters.endDate });
  }

  if (filters.packageId) {
    qb.andWhere('booking.packageId = :packageId', { packageId: filters.packageId });
  }

  if (filters.clientId) {
    qb.andWhere('booking.clientId = :clientId', { clientId: filters.clientId });
  }

  if (filters.hasBalance !== undefined) {
    qb.andWhere(
      filters.hasBalance ? 'booking.totalPrice > booking.amountPaid' : 'booking.totalPrice <= booking.amountPaid',
    );
  }

  if (filters.minPrice !== undefined) {
    qb.andWhere('booking.totalPrice >= :minPrice', { minPrice: filters.minPrice });
  }

  if (filters.maxPrice !== undefined) {
    qb.andWhere('booking.totalPrice <= :maxPrice', { maxPrice: filters.maxPrice });
  }
}
