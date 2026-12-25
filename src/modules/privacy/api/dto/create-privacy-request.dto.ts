import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsEnum, IsNotEmpty, IsOptional, IsString, IsUUID, MaxLength } from 'class-validator';
import { PrivacyRequestType } from '../../domain/entities/privacy-request.entity';

export class CreatePrivacyRequestDto {
  @ApiProperty({
    enum: PrivacyRequestType,
    description: 'Type of privacy request (data export or deletion)',
  })
  @IsEnum(PrivacyRequestType)
  type: PrivacyRequestType;

  @ApiPropertyOptional({ description: 'Optional reason for the request', maxLength: 1000 })
  @IsOptional()
  @IsString()
  @MaxLength(1000)
  reason?: string;

  @ApiPropertyOptional({
    description: 'Target user ID (admins only; defaults to current user)',
    format: 'uuid',
  })
  @IsOptional()
  @IsUUID()
  userId?: string;
}

export class RejectPrivacyRequestDto {
  @ApiPropertyOptional({ description: 'Reason for rejection', maxLength: 1000 })
  @IsOptional()
  @IsString()
  @MaxLength(1000)
  reason?: string;
}

export class CompletePrivacyRequestDto {
  @ApiProperty({
    description: 'What was done, by whom and when (kept as the record of completion)',
    maxLength: 1000,
  })
  @Transform(({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @IsNotEmpty()
  @MaxLength(1000)
  note: string;
}
