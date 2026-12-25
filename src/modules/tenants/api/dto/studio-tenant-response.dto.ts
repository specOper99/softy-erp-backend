import { ApiProperty } from '@nestjs/swagger';
import { Currency } from '../../../finance/domain/enums/currency.enum';
import { SubscriptionPlan } from '../../domain/enums/subscription-plan.enum';
import { TenantStatus } from '../../domain/enums/tenant-status.enum';
import type { Tenant } from '../../domain/entities/tenant.entity';

/** The tenant as its own staff see it: no billing ids, revenue, risk or suspension details. */
export class StudioTenantResponseDto {
  @ApiProperty()
  id: string;

  @ApiProperty()
  name: string;

  @ApiProperty()
  slug: string;

  @ApiProperty({ enum: SubscriptionPlan })
  subscriptionPlan: SubscriptionPlan;

  @ApiProperty({ enum: TenantStatus })
  status: TenantStatus;

  @ApiProperty({ enum: Currency })
  baseCurrency: Currency;

  @ApiProperty()
  timezone: string;

  @ApiProperty()
  createdAt: Date;

  @ApiProperty()
  updatedAt: Date;

  static from(tenant: Tenant): StudioTenantResponseDto {
    return {
      id: tenant.id,
      name: tenant.name,
      slug: tenant.slug,
      subscriptionPlan: tenant.subscriptionPlan,
      status: tenant.status,
      baseCurrency: tenant.baseCurrency,
      timezone: tenant.timezone,
      createdAt: tenant.createdAt,
      updatedAt: tenant.updatedAt,
    };
  }
}
