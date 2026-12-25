import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsDateString, IsOptional, IsString, IsUUID } from 'class-validator';
import { CursorPaginationDto } from '../../../../common/dto/cursor-pagination.dto';

export class AuditLogFilterDto extends CursorPaginationDto {
  @ApiPropertyOptional({ description: 'Filter by entity name' })
  @IsOptional()
  @IsString()
  entityName?: string;

  @ApiPropertyOptional({ description: 'Filter by action type' })
  @IsOptional()
  @IsString()
  action?: string;

  @ApiPropertyOptional({ description: 'Filter by user ID' })
  @IsOptional()
  @IsUUID()
  userId?: string;

  @ApiPropertyOptional({
    description: 'From this date or time on (ISO 8601). A bare date starts that day in the studio timezone',
  })
  @IsOptional()
  @IsDateString({ strict: true })
  startDate?: string;

  @ApiPropertyOptional({
    description: 'Up to this date or time (ISO 8601). A bare date includes that whole day in the studio timezone',
  })
  @IsOptional()
  @IsDateString({ strict: true })
  endDate?: string;
}
