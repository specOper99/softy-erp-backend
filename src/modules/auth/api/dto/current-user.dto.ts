import { ApiProperty } from '@nestjs/swagger';
import { Currency } from '../../../finance/domain/enums/currency.enum';

/** Shape returned by GET /auth/me. */
export class CurrentUserDto {
  @ApiProperty({ format: 'uuid' })
  id: string;

  @ApiProperty({ example: 'admin@erp.soft-y.org' })
  email: string;

  @ApiProperty({ example: 'ADMIN' })
  role: string;

  @ApiProperty()
  isActive: boolean;

  @ApiProperty()
  isMfaEnabled: boolean;

  @ApiProperty({ format: 'uuid' })
  tenantId: string;

  @ApiProperty()
  tenantSlug: string;

  @ApiProperty({ example: 'Softy Studio' })
  tenantName: string;

  @ApiProperty({ enum: Currency, description: "The studio's base currency" })
  tenantCurrency: Currency;

  @ApiProperty({ example: 'Asia/Baghdad' })
  tenantTimezone: string;
}
