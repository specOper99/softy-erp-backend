import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsEnum, IsNotEmpty, IsOptional, IsString } from 'class-validator';
import { IsIanaTimeZone } from '../../../../common/decorators/is-iana-time-zone.decorator';
import { SubscriptionPlan } from '../../domain/enums';

export class CreateTenantDto {
  @ApiProperty({ description: 'Tenant display name' })
  @IsString()
  @IsNotEmpty()
  name: string;

  @ApiProperty({ description: 'Unique URL-safe slug identifier' })
  @IsString()
  @IsNotEmpty()
  slug: string;

  @ApiPropertyOptional({ enum: SubscriptionPlan })
  @IsEnum(SubscriptionPlan)
  @IsOptional()
  subscriptionPlan?: SubscriptionPlan;

  @ApiPropertyOptional({ example: 'Asia/Baghdad', description: 'IANA timezone of the studio (default: UTC)' })
  @IsOptional()
  @IsIanaTimeZone()
  timezone?: string;
}
