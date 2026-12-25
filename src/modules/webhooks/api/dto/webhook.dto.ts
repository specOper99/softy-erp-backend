import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { ArrayMinSize, IsArray, IsBoolean, IsOptional, IsString, IsUrl, MinLength } from 'class-validator';

export class CreateWebhookDto {
  @ApiProperty({ example: 'https://hooks.example.com/softy' })
  @IsUrl({ require_protocol: true, protocols: ['https'] })
  url: string;

  @ApiProperty({ type: [String], example: ['booking.created', 'booking.completed'] })
  @IsArray()
  @ArrayMinSize(1)
  @IsString({ each: true })
  events: string[];

  @ApiPropertyOptional({
    description: 'Optional signing secret (min 32 chars). Auto-generated when omitted.',
    minLength: 32,
  })
  @IsOptional()
  @IsString()
  @MinLength(32)
  secret?: string;
}

export class UpdateWebhookDto {
  @ApiPropertyOptional({ example: 'https://hooks.example.com/softy' })
  @IsOptional()
  @IsUrl({ require_protocol: true, protocols: ['https'] })
  url?: string;

  @ApiPropertyOptional({ type: [String] })
  @IsOptional()
  @IsArray()
  @ArrayMinSize(1)
  @IsString({ each: true })
  events?: string[];

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  isActive?: boolean;
}

export class WebhookResponseDto {
  @ApiProperty({ format: 'uuid' })
  id: string;

  @ApiProperty({ format: 'uuid' })
  tenantId: string;

  @ApiProperty()
  url: string;

  @ApiProperty({ type: [String] })
  events: string[];

  @ApiProperty()
  isActive: boolean;

  @ApiProperty()
  createdAt: Date;

  @ApiProperty({ description: 'Whether a signing secret is configured' })
  hasSecret: boolean;
}

export class CreateWebhookResponseDto extends WebhookResponseDto {
  @ApiProperty({
    description: 'Plaintext signing secret — shown once on create/rotate',
  })
  secret: string;
}

export class WebhookDeliveryResponseDto {
  @ApiProperty({ format: 'uuid' })
  id: string;

  @ApiProperty({ format: 'uuid' })
  webhookId: string;

  @ApiProperty()
  eventType: string;

  @ApiProperty()
  status: string;

  @ApiPropertyOptional({ nullable: true })
  responseStatus?: number | null;

  @ApiPropertyOptional({ nullable: true })
  errorMessage?: string | null;

  @ApiPropertyOptional({ nullable: true })
  deliveredAt?: Date | null;

  @ApiProperty()
  attemptNumber: number;

  @ApiProperty()
  createdAt: Date;
}
