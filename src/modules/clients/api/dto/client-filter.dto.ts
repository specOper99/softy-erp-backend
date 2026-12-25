import { ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsBoolean, IsOptional, IsString } from 'class-validator';
import { CombinedPaginationDto as ClientListPagination } from '../../../../common/dto/combined-pagination.dto';

/**
 * Filter DTO for client listing with text search.
 *
 * Extends offset pagination and adds a free-text search field
 * that matches against client name, email, and phone.
 */
export class ClientFilterDto extends ClientListPagination {
  @ApiPropertyOptional({
    description: 'Search in client name, email, or phone',
    example: 'Ahmed',
  })
  @IsOptional()
  @IsString()
  search?: string;

  /** Declared so that validation lets it through; the controller reads it as a list. */
  @ApiPropertyOptional({ description: 'Comma-separated tag filter', example: 'vip,wedding' })
  @IsOptional()
  @IsString()
  tags?: string;

  @ApiPropertyOptional({
    description: 'Admin only: include soft-deleted clients in the list',
    default: false,
  })
  @IsOptional()
  @Transform(({ value }) => value === true || value === 'true' || value === '1')
  @IsBoolean()
  includeDeleted?: boolean;
}
