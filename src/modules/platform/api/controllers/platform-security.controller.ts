import { TargetTenant } from '../../../../common/decorators/target-tenant.decorator';
import { SkipTenant } from '../../../tenants/infrastructure/decorators/skip-tenant.decorator';
import { PlatformAdmin } from '../../infrastructure/decorators/platform-admin.decorator';

import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Request,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiParam, ApiResponse, ApiTags } from '@nestjs/swagger';
import { RequireContext } from '../../../../common/decorators/context.decorator';
import { ContextType } from '../../../../common/enums/context-type.enum';
import { PlatformContextGuard } from '../../../../common/guards/platform-context.guard';
import { TenantContextService } from '../../../../common/services/tenant-context.service';
import { RequirePlatformPermissions } from '../../infrastructure/decorators/platform-permissions.decorator';
import { RequireReason } from '../../infrastructure/decorators/require-reason.decorator';
import {
  ForcePasswordResetDto,
  InitiateDataDeletionDto,
  InitiateDataExportDto,
  RevokeSessionsDto,
  UpdateIpAllowlistDto,
} from '../dto/security.dto';
import { PlatformPermission } from '../../domain/enums/platform-permission.enum';
import { PlatformJwtAuthGuard } from '../../infrastructure/guards/platform-jwt-auth.guard';
import { PlatformPermissionsGuard } from '../../infrastructure/guards/platform-permissions.guard';
import { RequireReasonGuard } from '../../infrastructure/guards/require-reason.guard';
import type { PlatformValidatedUser } from '../../infrastructure/strategies/platform-jwt.strategy';
import { PlatformSecurityService } from '../../application/platform-security.service';

interface PlatformSecurityRequest {
  ip?: string;
  connection?: { remoteAddress?: string };
  user: Pick<PlatformValidatedUser, 'id'>;
}

/**
 * Controller for platform security and compliance operations
 */
@ApiTags('Platform - Security')
@ApiBearerAuth('platform-auth')
@SkipTenant()
@Controller('platform/security')
@UseGuards(PlatformJwtAuthGuard, PlatformContextGuard, PlatformPermissionsGuard, RequireReasonGuard)
@RequireContext(ContextType.PLATFORM)
export class PlatformSecurityController {
  constructor(private readonly securityService: PlatformSecurityService) {}

  @Post('tenants/:tenantId/admin-password-reset')
  @PlatformAdmin()
  @RequirePlatformPermissions(PlatformPermission.SECURITY_FORCE_PASSWORD_RESET)
  @RequireReason()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Force password reset for tenant admin',
    description: `Force the primary tenant admin to reset their password on next login.

**Required Permission:** \`platform:security:force-password-reset\`
**Allowed Roles:** SUPER_ADMIN, SECURITY_ADMIN

Resolves the oldest active ADMIN user for the tenant and triggers the same flow as user-specific force reset.

**⚠️ Security Operation:** Requires reason for audit trail`,
  })
  @ApiParam({ name: 'tenantId', description: 'Tenant UUID', format: 'uuid' })
  @ApiResponse({
    status: 200,
    description: 'Password reset initiated for tenant admin',
    schema: {
      type: 'object',
      properties: {
        userId: { type: 'string', format: 'uuid' },
        email: { type: 'string', format: 'email' },
      },
    },
  })
  @ApiResponse({ status: 404, description: 'Tenant or admin user not found' })
  async forceTenantAdminPasswordReset(
    @TargetTenant() tenantId: string,
    @Body() dto: ForcePasswordResetDto,
    @Request() req: PlatformSecurityRequest,
  ) {
    const ipAddress: string = req.ip ?? req.connection?.remoteAddress ?? 'unknown';
    return TenantContextService.run(tenantId, async () =>
      this.securityService.forceTenantAdminPasswordReset(
        { tenantId, reason: dto.reason, notifyUser: dto.notifyUser },
        req.user.id,
        ipAddress,
      ),
    );
  }

  @Post('tenants/:tenantId/users/:userId/force-password-reset')
  @PlatformAdmin()
  @RequirePlatformPermissions(PlatformPermission.SECURITY_FORCE_PASSWORD_RESET)
  @RequireReason()
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({
    summary: 'Force password reset for a user',
    description: `Force a specific user within a tenant to reset their password on next login.

**Required Permission:** \`platform:security:force-password-reset\`
**Allowed Roles:** SUPER_ADMIN, SECURITY_ADMIN

**⚠️ Security Operation:** Requires reason for audit trail`,
  })
  @ApiParam({ name: 'tenantId', description: 'Tenant UUID', format: 'uuid' })
  @ApiParam({ name: 'userId', description: 'User UUID within the tenant', format: 'uuid' })
  @ApiResponse({ status: 204, description: 'Password reset initiated' })
  @ApiResponse({ status: 404, description: 'User or tenant not found' })
  async forcePasswordReset(
    @TargetTenant() tenantId: string,
    @Param('userId', ParseUUIDPipe) userId: string,
    @Body() dto: ForcePasswordResetDto,
    @Request() req: PlatformSecurityRequest,
  ) {
    const ipAddress: string = req.ip ?? req.connection?.remoteAddress ?? 'unknown';
    await TenantContextService.run(tenantId, async () =>
      this.securityService.forcePasswordReset(
        { tenantId, userId, reason: dto.reason, notifyUser: dto.notifyUser },
        req.user.id,
        ipAddress,
      ),
    );
  }

  @Post('tenants/:tenantId/revoke-sessions')
  @PlatformAdmin()
  @RequirePlatformPermissions(PlatformPermission.SECURITY_REVOKE_SESSIONS)
  @RequireReason()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Revoke all sessions for a tenant',
    description: `Immediately invalidate all active sessions for users within a tenant. Users will be forced to re-authenticate.

**Required Permission:** \`platform:security:revoke-sessions\`
**Allowed Roles:** SUPER_ADMIN, SECURITY_ADMIN

**⚠️ Impact:** All users in the tenant will be logged out immediately`,
  })
  @ApiParam({ name: 'tenantId', description: 'Tenant UUID', format: 'uuid' })
  @ApiResponse({
    status: 200,
    description: 'Sessions revoked',
    schema: {
      type: 'object',
      properties: {
        revokedSessions: { type: 'number', description: 'Count of revoked sessions' },
      },
    },
  })
  async revokeSessions(
    @TargetTenant() tenantId: string,
    @Body() dto: RevokeSessionsDto,
    @Request() req: PlatformSecurityRequest,
  ) {
    const ipAddress: string = req.ip ?? req.connection?.remoteAddress ?? 'unknown';
    const count = await TenantContextService.run(tenantId, async () =>
      this.securityService.revokeAllSessions({ tenantId, reason: dto.reason }, req.user.id, ipAddress),
    );
    return { revokedSessions: count };
  }

  @Post('tenants/:tenantId/ip-allowlist')
  @PlatformAdmin()
  @RequirePlatformPermissions(PlatformPermission.SECURITY_UPDATE_IP_ALLOWLIST)
  @RequireReason()
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({
    summary: 'Update IP allowlist for a tenant',
    description: `Configure allowed IP addresses/ranges for a tenant. Only requests from these IPs will be permitted.

**Required Permission:** \`platform:security:update-ip-allowlist\`
**Allowed Roles:** SUPER_ADMIN, SECURITY_ADMIN

**⚠️ Caution:** Incorrect configuration may lock out users`,
  })
  @ApiParam({ name: 'tenantId', description: 'Tenant UUID', format: 'uuid' })
  @ApiResponse({ status: 204, description: 'IP allowlist updated' })
  async updateIpAllowlist(
    @TargetTenant() tenantId: string,
    @Body() dto: UpdateIpAllowlistDto,
    @Request() req: PlatformSecurityRequest,
  ) {
    const ipAddress: string = req.ip ?? req.connection?.remoteAddress ?? 'unknown';
    await TenantContextService.run(tenantId, async () =>
      this.securityService.updateIpAllowlist(
        { tenantId, allowedIps: dto.ipAddresses, reason: dto.reason },
        req.user.id,
        ipAddress,
      ),
    );
  }

  @Post('tenants/:tenantId/data-export')
  @PlatformAdmin()
  @RequirePlatformPermissions(PlatformPermission.DATA_EXPORT)
  @RequireReason()
  @HttpCode(HttpStatus.ACCEPTED)
  @ApiOperation({
    summary: 'Initiate GDPR data export',
    description: `Start an asynchronous data export job for GDPR compliance. Returns a job ID to track progress.

**Required Permission:** \`platform:data:export\`
**Allowed Roles:** SUPER_ADMIN, COMPLIANCE_ADMIN

**Note:** Large exports may take several hours to complete`,
  })
  @ApiParam({ name: 'tenantId', description: 'Tenant UUID', format: 'uuid' })
  @ApiResponse({
    status: 202,
    description: 'Export job started',
    schema: {
      type: 'object',
      properties: {
        jobId: { type: 'string', format: 'uuid' },
        status: { type: 'string', example: 'PENDING' },
        estimatedCompletion: { type: 'string', format: 'date-time' },
      },
    },
  })
  async initiateDataExport(
    @TargetTenant() tenantId: string,
    @Body() dto: InitiateDataExportDto,
    @Request() req: PlatformSecurityRequest,
  ) {
    const ipAddress: string = req.ip ?? req.connection?.remoteAddress ?? 'unknown';
    return TenantContextService.run(tenantId, async () =>
      this.securityService.initiateDataExport(
        {
          tenantId,
          exportType: 'gdpr',
          reason: dto.reason,
          dataCategories: dto.dataCategories,
        },
        req.user.id,
        ipAddress,
      ),
    );
  }

  @Post('tenants/:tenantId/data-deletion')
  @PlatformAdmin()
  @RequirePlatformPermissions(PlatformPermission.DATA_DELETE)
  @RequireReason()
  @HttpCode(HttpStatus.ACCEPTED)
  @ApiOperation({
    summary: 'Initiate GDPR data deletion',
    description: `Schedule tenant data for permanent deletion (GDPR Right to Erasure). Deletion is scheduled for 30 days to allow for cancellation.

**Required Permission:** \`platform:data:delete\`
**Allowed Roles:** SUPER_ADMIN

**⚠️ DESTRUCTIVE OPERATION:** This action cannot be undone after the 30-day grace period`,
  })
  @ApiParam({ name: 'tenantId', description: 'Tenant UUID', format: 'uuid' })
  @ApiResponse({
    status: 202,
    description: 'Deletion scheduled',
    schema: {
      type: 'object',
      properties: {
        scheduledDate: { type: 'string', format: 'date-time' },
        cancellationDeadline: { type: 'string', format: 'date-time' },
      },
    },
  })
  async initiateDataDeletion(
    @TargetTenant() tenantId: string,
    @Body() dto: InitiateDataDeletionDto,
    @Request() req: PlatformSecurityRequest,
  ) {
    const ipAddress: string = req.ip ?? req.connection?.remoteAddress ?? 'unknown';
    const scheduleDate = dto.hardDelete ? new Date() : new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
    return TenantContextService.run(tenantId, async () =>
      this.securityService.initiateDataDeletion(
        { tenantId, scheduleDate, reason: dto.reason, hardDelete: dto.hardDelete },
        req.user.id,
        ipAddress,
      ),
    );
  }

  @Get('tenants/:tenantId/risk-score')
  @PlatformAdmin()
  @RequirePlatformPermissions(PlatformPermission.SECURITY_VIEW_RISK_SCORES)
  @ApiOperation({
    summary: 'Get tenant security risk score',
    description: `Retrieve the calculated security risk score for a tenant based on various factors.

**Required Permission:** \`platform:security:view-risk-scores\`
**Allowed Roles:** SUPER_ADMIN, SECURITY_ADMIN, SUPPORT_ADMIN

Risk factors include: login patterns, failed attempts, IP anomalies, configuration weaknesses`,
  })
  @ApiParam({ name: 'tenantId', description: 'Tenant UUID', format: 'uuid' })
  @ApiResponse({
    status: 200,
    description: 'Risk score retrieved',
    schema: {
      type: 'object',
      properties: {
        tenantId: { type: 'string', format: 'uuid' },
        riskScore: {
          type: 'object',
          properties: {
            overall: { type: 'number', minimum: 0, maximum: 100 },
            factors: { type: 'array', items: { type: 'object' } },
          },
        },
      },
    },
  })
  async getTenantRiskScore(@TargetTenant() tenantId: string) {
    const riskScore = await TenantContextService.run(tenantId, async () =>
      this.securityService.getTenantRiskScore(tenantId),
    );
    return {
      tenantId,
      riskScore: {
        overall: riskScore,
        factors: [],
      },
    };
  }
}
