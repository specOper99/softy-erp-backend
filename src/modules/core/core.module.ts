import { Module } from '@nestjs/common';
import { AnalyticsModule } from '../analytics/analytics.module';
import { AuditModule } from '../audit/audit.module';
import { AuthModule } from '../auth/auth.module';
import { BookingsModule } from '../bookings/bookings.module';
import { CatalogModule } from '../catalog/catalog.module';
import { ClientsModule } from '../clients/clients.module';
import { DashboardModule } from '../dashboard/dashboard.module';
import { FinanceModule } from '../finance/finance.module';
import { HealthModule } from '../health/health.module';
import { HrModule } from '../hr/hr.module';
import { MailModule } from '../mail/mail.module';
import { MetricsModule } from '../metrics/metrics.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { IncentivesModule } from '../incentives/incentives.module';
import { PortalModule } from '../portal/portal.module';
import { PrivacyModule } from '../privacy/privacy.module';
import { ReviewsModule } from '../reviews/reviews.module';
import { TasksModule } from '../tasks/tasks.module';
import { TenantsModule } from '../tenants/tenants.module';
import { UsersModule } from '../users/users.module';
import { WebhooksModule } from '../webhooks/webhooks.module';

@Module({
  imports: [
    AuthModule,
    UsersModule,
    CatalogModule,
    ClientsModule,
    BookingsModule,
    TasksModule,
    FinanceModule,
    HrModule,
    MailModule,
    NotificationsModule,
    DashboardModule,
    AuditModule,
    HealthModule,
    AnalyticsModule,
    TenantsModule,
    MetricsModule,
    WebhooksModule,
    PrivacyModule,
    ReviewsModule,
    IncentivesModule,
    PortalModule,
  ],
  exports: [
    AuthModule,
    UsersModule,
    CatalogModule,
    ClientsModule,
    BookingsModule,
    TasksModule,
    FinanceModule,
    HrModule,
    MailModule,
    NotificationsModule,
    DashboardModule,
    AuditModule,
    HealthModule,
    AnalyticsModule,
    TenantsModule,
    MetricsModule,
    WebhooksModule,
    PrivacyModule,
    ReviewsModule,
    IncentivesModule,
    PortalModule,
  ],
})
export class CoreModule {}
