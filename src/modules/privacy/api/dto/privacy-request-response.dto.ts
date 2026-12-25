import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { PrivacyRequestStatus, PrivacyRequestType } from '../../domain/entities/privacy-request.entity';

export class PrivacyRequestResponseDto {
  @ApiProperty({ format: 'uuid' })
  id: string;

  @ApiProperty({ format: 'uuid' })
  tenantId: string;

  @ApiProperty({ format: 'uuid' })
  userId: string;

  @ApiProperty({ enum: PrivacyRequestType })
  type: PrivacyRequestType;

  @ApiProperty({ enum: PrivacyRequestStatus })
  status: PrivacyRequestStatus;

  @ApiProperty()
  requestedAt: Date;

  @ApiPropertyOptional({ nullable: true })
  processedAt: Date | null;

  @ApiPropertyOptional({ nullable: true })
  completedAt: Date | null;

  @ApiPropertyOptional({ nullable: true })
  expiresAt: Date | null;

  @ApiPropertyOptional({ nullable: true })
  downloadUrl: string | null;

  @ApiPropertyOptional({ nullable: true })
  errorMessage: string | null;

  @ApiPropertyOptional({ nullable: true, format: 'uuid' })
  processedBy: string | null;

  @ApiPropertyOptional({ nullable: true, type: 'object', additionalProperties: true })
  metadata: Record<string, unknown> | null;
}
