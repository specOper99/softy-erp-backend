import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsNotEmpty, IsOptional, IsString, MaxLength } from 'class-validator';

/**
 * What a studio admin may change about their own tenant. Plan, slug, parent and quotas belong
 * to the platform side and must stay out of this DTO.
 */
export class UpdateStudioTenantDto {
  @ApiPropertyOptional({ description: 'Studio display name' })
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  name?: string;
}
