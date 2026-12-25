import { SkipTenant } from '../../../tenants/infrastructure/decorators/skip-tenant.decorator';

import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Inject,
  Post,
  Request,
  UseGuards,
  BadRequestException,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiProperty, ApiPropertyOptional, ApiResponse, ApiTags } from '@nestjs/swagger';
import { IsNotEmpty, IsOptional, IsString, Length, MaxLength } from 'class-validator';
import { minutes, SkipThrottle, Throttle } from '@nestjs/throttler';
import { PII } from '../../../../common/decorators';
import { AuthThrottlerGuard } from '../../../../common/guards/auth-throttler.guard';
import { RequireContext } from '../../../../common/decorators/context.decorator';
import { ContextType } from '../../../../common/enums/context-type.enum';
import { PlatformContextGuard } from '../../../../common/guards/platform-context.guard';
import type { Language } from '../../../../common/i18n';
import { I18nLang, I18nService } from '../../../../common/i18n';
import { PlatformJwtAuthGuard } from '../../infrastructure/guards/platform-jwt-auth.guard';
import type { PlatformValidatedUser } from '../../infrastructure/strategies/platform-jwt.strategy';
import { MFAService } from '../../application/mfa.service';

interface AuthenticatedRequest {
  user: Pick<PlatformValidatedUser, 'id'>;
}

export class VerifyMFADto {
  @ApiProperty({ example: '123456' })
  @IsString()
  @Length(6, 6)
  code: string;
}

export class DisableMFADto {
  @ApiProperty()
  @IsString()
  @IsNotEmpty()
  password: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(500)
  reason?: string;
}

export class RegenerateBackupCodesDto {
  @ApiPropertyOptional({ description: 'Current account password' })
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @PII()
  password?: string;

  @ApiPropertyOptional({ example: '123456', description: 'Current TOTP code, as an alternative to the password' })
  @IsOptional()
  @IsString()
  @Length(6, 6)
  code?: string;
}

/**
 * Controller for MFA operations
 */
@ApiTags('Platform - MFA')
@ApiBearerAuth('platform-auth')
@SkipTenant()
@UseGuards(PlatformJwtAuthGuard, PlatformContextGuard)
@RequireContext(ContextType.PLATFORM)
@Controller('platform/mfa')
export class MFAController {
  constructor(
    private readonly mfaService: MFAService,
    @Inject(I18nService)
    private readonly i18nService: I18nService,
  ) {}

  @Post('setup')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Initialize MFA setup',
    description: `Start the MFA enrollment process for the authenticated platform user. Returns a QR code and backup codes.

**Note:** MFA is not active until verified with a valid code.

**Flow:**
1. Call this endpoint to get QR code and secret
2. Scan QR code with authenticator app
3. Call POST /platform/mfa/verify with code from app
4. Store backup codes securely`,
  })
  @ApiResponse({
    status: 200,
    description: 'MFA setup initialized',
    schema: {
      type: 'object',
      properties: {
        qrCode: { type: 'string', description: 'Data URI for QR code image' },
        secret: { type: 'string', description: 'Manual entry secret (base32)' },
        backupCodes: {
          type: 'array',
          items: { type: 'string' },
          description: '10 one-time backup codes',
        },
      },
    },
  })
  @ApiResponse({ status: 400, description: 'MFA already enabled' })
  async setupMFA(@Request() req: AuthenticatedRequest) {
    const userId: string = req.user.id;
    const user = await this.mfaService.getUserById(userId);
    if (user.mfaEnabled) {
      // Setup stores a new secret, which would replace the one in use without any proof.
      throw new BadRequestException('auth.mfa_already_enabled');
    }

    const mfaSetup = await this.mfaService.setupMFA(userId, user.email);

    // Store secret temporarily - user must verify before enabling
    await this.mfaService.saveMfaSetup(userId, mfaSetup.secret, mfaSetup.backupCodes);

    return {
      qrCode: mfaSetup.qrCode,
      secret: mfaSetup.secret,
      backupCodes: mfaSetup.backupCodes,
    };
  }

  @Post('verify')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Verify and enable MFA',
    description: `Complete MFA enrollment by verifying a TOTP code from the authenticator app. After successful verification, MFA will be required for all future logins.

**⚠️ Important:** Ensure backup codes are saved before enabling MFA`,
  })
  @ApiResponse({
    status: 200,
    description: 'MFA enabled successfully',
    schema: {
      type: 'object',
      properties: {
        success: { type: 'boolean' },
        message: { type: 'string' },
      },
    },
  })
  @ApiResponse({ status: 400, description: 'Invalid MFA code or MFA not set up' })
  async verifyAndEnableMFA(
    @Body() dto: VerifyMFADto,
    @Request() req: AuthenticatedRequest,
    @I18nLang() lang: Language,
  ) {
    const userId: string = req.user.id;
    // mfaSecret is excluded from ordinary reads.
    const user = await this.mfaService.getUserWithFields(userId, ['mfaSecret']);

    if (!user.mfaSecret) {
      throw new BadRequestException('auth.mfa_setup_not_started');
    }

    const isValid = this.mfaService.verifyToken(user.mfaSecret, dto.code);

    if (!isValid) {
      throw new BadRequestException('auth.invalid_mfa_code');
    }

    // Enable MFA
    await this.mfaService.enableMfa(userId);

    return {
      success: true,
      message: this.i18nService.translate('security.mfa_enabled', { lang }),
    };
  }

  @Post('disable')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Disable MFA',
    description: `Disable MFA for the authenticated platform user. Requires password confirmation.

**⚠️ Security Warning:** Disabling MFA reduces account security. A reason is required for audit purposes.`,
  })
  @ApiResponse({
    status: 200,
    description: 'MFA disabled',
    schema: {
      type: 'object',
      properties: {
        success: { type: 'boolean' },
        message: { type: 'string' },
      },
    },
  })
  @ApiResponse({ status: 400, description: 'Invalid password' })
  async disableMFA(@Body() dto: DisableMFADto, @Request() req: AuthenticatedRequest, @I18nLang() lang: Language) {
    const userId: string = req.user.id;
    await this.mfaService.disableMfa(userId, dto.password);

    return {
      success: true,
      message: this.i18nService.translate('security.mfa_disabled', { lang }),
    };
  }

  // NOTE: Login MFA verification is implemented in PlatformMfaLoginController.

  @Get('backup-codes')
  @ApiOperation({
    summary: 'Get remaining backup codes',
    description: `Retrieve the list of unused backup codes for the authenticated user.

**Security Note:** Backup codes are shown only once during setup. This endpoint shows remaining count but codes are masked.`,
  })
  @ApiResponse({
    status: 200,
    description: 'Backup codes retrieved',
    schema: {
      type: 'object',
      properties: {
        enabled: { type: 'boolean', description: 'false while a started setup is not confirmed yet' },
        remaining: { type: 'number' },
      },
    },
  })
  async getBackupCodes(@Request() req: AuthenticatedRequest) {
    const userId: string = req.user.id;
    const user = await this.mfaService.getUserWithFields(userId, ['mfaEnabled', 'mfaRecoveryCodes']);

    return {
      enabled: user.mfaEnabled,
      remaining: (user.mfaRecoveryCodes ?? []).length,
    };
  }

  @Post('regenerate-backup-codes')
  @UseGuards(AuthThrottlerGuard)
  @SkipThrottle({ short: true, medium: true, long: true })
  @Throttle({ default: { limit: 5, ttl: minutes(5) } })
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Regenerate backup codes',
    description: `Generate a new set of backup codes, invalidating all previous codes. Requires the password or a current code.

**⚠️ Important:** Store the new codes securely. Previous codes will no longer work.`,
  })
  @ApiResponse({
    status: 200,
    description: 'New backup codes generated',
    schema: {
      type: 'object',
      properties: {
        backupCodes: {
          type: 'array',
          items: { type: 'string' },
          description: '10 new one-time backup codes',
        },
        message: { type: 'string' },
      },
    },
  })
  @ApiResponse({ status: 400, description: 'MFA not enabled, or password or code missing or wrong' })
  async regenerateBackupCodes(@Body() proof: RegenerateBackupCodesDto, @Request() req: AuthenticatedRequest) {
    const userId: string = req.user.id;
    const user = await this.mfaService.getUserById(userId);
    if (!user.mfaEnabled) {
      throw new BadRequestException('auth.mfa_not_enabled');
    }
    await this.mfaService.assertProof(userId, proof);

    const mfaSetup = await this.mfaService.setupMFA(userId, user.email);
    await this.mfaService.updateBackupCodes(userId, mfaSetup.backupCodes);

    return {
      backupCodes: mfaSetup.backupCodes,
      message: 'Backup codes regenerated',
    };
  }
}
