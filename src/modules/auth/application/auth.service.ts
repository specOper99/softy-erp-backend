import { CurrentUserDto } from '../api/dto/current-user.dto';
import {
  BadRequestException,
  ConflictException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  UnauthorizedException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import * as Sentry from '@sentry/nestjs';
import * as bcrypt from 'bcrypt';
import * as crypto from 'node:crypto';
import { Counter } from 'prom-client';
import { DataSource, Repository } from 'typeorm';
import { CacheUtilsService } from '../../../common/cache/cache-utils.service';
import { TenantContextService } from '../../../common/services/tenant-context.service';
import { isPostgresUniqueViolation, toErrorMessage } from '../../../common/utils/error.util';
import { MailService } from '../../mail/application/mail.service';
import { TenantsService } from '../../tenants/application/tenants.service';
import { User } from '../../users/domain/entities/user.entity';
import { Role } from '../../users/domain/enums/role.enum';
import { UsersService } from '../../users/application/users.service';
import { createStudioSlug } from '../../tenants/domain/studio-slug';
import { AuthResponseDto, LoginDto, MfaProofDto, MfaResponseDto, RegisterDto, TokensDto } from '../api/dto';
import { EmailVerificationToken } from '../domain/entities/email-verification-token.entity';
import type { RefreshToken } from '../domain/entities/refresh-token.entity';
import { AccountLockoutService } from './account-lockout.service';
import { MfaTokenService } from './mfa-token.service';
import { MfaService } from './mfa.service';
import { PasswordService } from './password.service';
import { SessionService } from './session.service';
import { TokenBlacklistService } from './token-blacklist.service';
import { RequestContext, TokenPayload, TokenService } from './token.service';

/**
 * Prometheus counter for background job failures in the auth service.
 * Incremented whenever a fire-and-forget security check rejects.
 * Alert on this in Grafana: `auth_background_failure_total > 0`.
 */
const authBackgroundFailureCounter = new Counter({
  name: 'auth_background_failure_total',
  help: 'Number of failures in fire-and-forget auth background jobs',
  labelNames: ['kind'] as const,
});

@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);
  private readonly EMAIL_ACTION_HOURLY_LIMIT = 3;
  private readonly EMAIL_ACTION_DAILY_LIMIT = 10;
  private readonly HOUR_MS = 60 * 60 * 1000;
  private readonly DAY_MS = 24 * 60 * 60 * 1000;

  /**
   * Timing attack mitigation:
   * Generate a unique dummy hash at service instantiation using random bytes.
   * This prevents attackers from pre-computing timing patterns and ensures
   * consistent response times regardless of user existence.
   */
  private readonly dummyPasswordHashPromise: Promise<string>;

  constructor(
    private readonly usersService: UsersService,
    private readonly tenantsService: TenantsService,
    private readonly tokenService: TokenService,
    private readonly mfaService: MfaService,
    private readonly sessionService: SessionService,
    private readonly passwordService: PasswordService,
    private readonly mfaTokenService: MfaTokenService,
    @InjectRepository(EmailVerificationToken)
    private readonly emailVerificationRepository: Repository<EmailVerificationToken>,
    private readonly dataSource: DataSource,
    private readonly lockoutService: AccountLockoutService,
    private readonly mailService: MailService,
    private readonly tokenBlacklistService: TokenBlacklistService,
    private readonly cacheUtils: CacheUtilsService,
  ) {
    // Generate a unique dummy hash at startup using cryptographically secure random bytes
    // This is never stored or exposed - it's solely for timing attack mitigation
    const randomPassword = crypto.randomBytes(32).toString('hex');
    // Use asynchronous hash generation at startup (one-time cost)
    this.dummyPasswordHashPromise = bcrypt.hash(randomPassword, 10);
  }

  async register(registerDto: RegisterDto, context?: RequestContext): Promise<AuthResponseDto> {
    const slug = createStudioSlug(registerDto.companyName);

    // Check for existing user before starting transaction (better performance)
    const existingUser = await this.usersService.findByEmailGlobal(registerDto.email);
    if (existingUser) {
      throw new ConflictException('auth.email_already_registered');
    }

    let committedUser: User;
    try {
      committedUser = await this.dataSource.transaction(async (manager) => {
        let tenant;
        try {
          tenant = await this.tenantsService.createWithManager(manager, {
            name: registerDto.companyName,
            slug,
            timezone: registerDto.timezone ?? undefined,
          });
        } catch (error: unknown) {
          if (isPostgresUniqueViolation(error)) {
            throw new ConflictException('tenants.tenant_exists_name_slug');
          }
          throw error;
        }

        return this.usersService.createWithManager(manager, {
          email: registerDto.email,
          password: registerDto.password,
          role: Role.ADMIN,
          tenantId: tenant.id,
        });
      });
    } catch (error: unknown) {
      if (isPostgresUniqueViolation(error)) {
        throw new BadRequestException('auth.email_already_registered');
      }
      throw error;
    }

    // The account exists now: a mail failure must not be reported as a failed registration.
    // The user can ask for another verification email.
    this.safeBackground('verification_email', () => this.sendVerificationEmail(committedUser));

    return this.generateAuthResponse(committedUser, context);
  }

  async login(loginDto: LoginDto, context?: RequestContext): Promise<AuthResponseDto> {
    // CRITICAL SECURITY: equalize auth response timing to reduce user enumeration via latency.
    // This applies to both success and failure paths.
    // 500 ms floor: Argon2id on modern hardware can complete in ~50–150 ms, so 100 ms provided
    // negligible headroom. 500 ms ensures a meaningful, consistent minimum regardless of whether
    // the user exists, the password is correct, or the hash algorithm is fast.
    const startedAtMs = Date.now();
    const minResponseMs = 500;

    try {
      const lockoutStatus = await this.lockoutService.isLockedOut(loginDto.email);
      if (lockoutStatus.locked) {
        const remainingSecs = Math.ceil((lockoutStatus.remainingMs || 0) / 1000);
        throw new UnauthorizedException({
          code: 'auth.account_locked_seconds',
          args: { seconds: remainingSecs },
        });
      }

      const user = await this.usersService.findByEmailWithMfaSecretGlobal(loginDto.email);
      // Find user globally by email to determine tenant
      if (!user) {
        await this.lockoutService.recordFailedAttempt(loginDto.email);
        // Timing Attack Mitigation:
        // Perform a dummy bcrypt comparison so the response time roughly matches valid users.
        // This prevents attackers from easily enumerating valid email addresses by measuring response latency.
        // The dummy password hash is generated uniquely at service startup from random bytes.
        await bcrypt.compare(loginDto.password, await this.dummyPasswordHashPromise);
        throw new UnauthorizedException('auth.invalid_credentials');
      }

      const tenantId = user.tenantId;
      if (!user.isActive) {
        throw new UnauthorizedException('auth.account_deactivated');
      }

      const isPasswordValid = await this.usersService.validatePassword(user, loginDto.password);
      if (!isPasswordValid) {
        await this.lockoutService.recordFailedAttempt(loginDto.email);
        throw new UnauthorizedException('auth.invalid_credentials');
      }

      if (user.isMfaEnabled) {
        const tempToken = await this.mfaTokenService.createTempToken({
          userId: user.id,
          tenantId,
          rememberMe: !!loginDto.rememberMe,
        });

        return { requiresMfa: true, tempToken };
      }

      await this.lockoutService.clearAttempts(loginDto.email);

      if (context?.ipAddress) {
        // Sign-in is a public route: without the user's tenant the alert email cannot be queued.
        this.safeBackground('suspicious_activity_check', () =>
          TenantContextService.run(user.tenantId, () =>
            this.sessionService.checkSuspiciousActivity(user.id, context.ipAddress!, user.email),
          ),
        );
      }

      return this.generateAuthResponse(user, context, loginDto.rememberMe);
    } finally {
      const elapsedMs = Date.now() - startedAtMs;
      const remainingMs = minResponseMs - elapsedMs;
      if (remainingMs > 0) {
        await new Promise<void>((resolve) => setTimeout(resolve, remainingMs));
      }
    }
  }

  async generateMfaSecret(user: User, proof?: MfaProofDto): Promise<MfaResponseDto> {
    return this.mfaService.generateMfaSecret(user, proof);
  }

  async verifyMfaTotp(tempToken: string, code: string, context?: RequestContext): Promise<AuthResponseDto> {
    return this.verifyMfaCommon(
      tempToken,
      code,
      context,
      async (userId) => {
        const user = await this.usersService.findByIdWithMfaSecret(userId);
        if (!user || !user.mfaSecret) return null;
        return user;
      },
      (user, c) => this.mfaService.verifyTotp(user.mfaSecret, c),
      'auth.invalid_mfa_code',
    );
  }

  async verifyMfaRecovery(tempToken: string, code: string, context?: RequestContext): Promise<AuthResponseDto> {
    return this.verifyMfaCommon(
      tempToken,
      code,
      context,
      (userId) => this.usersService.findByIdWithRecoveryCodesGlobal(userId),
      (user, c) => this.mfaService.verifyRecoveryCode(user, c),
      'auth.invalid_recovery_code',
    );
  }

  async enableMfa(user: User, code: string): Promise<string[]> {
    return this.mfaService.enableMfa(user, code);
  }

  async disableMfa(user: User, proof?: MfaProofDto): Promise<void> {
    return this.mfaService.disableMfa(user, proof);
  }

  async regenerateRecoveryCodes(user: User, proof?: MfaProofDto): Promise<string[]> {
    return this.mfaService.regenerateRecoveryCodes(user, proof);
  }

  async verifyRecoveryCode(user: User, code: string): Promise<boolean> {
    return this.mfaService.verifyRecoveryCode(user, code);
  }

  async getRemainingRecoveryCodes(user: User): Promise<number> {
    return this.mfaService.getRemainingRecoveryCodes(user);
  }

  async refreshTokens(refreshToken: string, context?: RequestContext): Promise<TokensDto> {
    const outcome = await this.dataSource.transaction(async (manager) => {
      const rotation = await this.tokenService.rotateRefreshToken(manager, refreshToken, context);
      if (rotation.kind !== 'ok') return rotation;

      const user = await manager.findOne(User, { where: { id: rotation.session.userId } });
      if (!user?.isActive) {
        throw new UnauthorizedException('auth.user_not_found_or_inactive');
      }
      return { kind: rotation.kind, user, refreshToken: rotation.refreshToken, sessionId: rotation.session.id };
    });

    if (outcome.kind === 'ok') {
      return {
        accessToken: this.tokenService.signAccessToken(outcome.user, outcome.sessionId),
        refreshToken: outcome.refreshToken,
        expiresIn: this.tokenService.accessTokenExpiresIn,
      };
    }

    if (outcome.kind === 'reused') {
      const revoked = await this.tokenService.revokeTokenFamily(refreshToken, outcome.session.userId);
      this.logger.warn({
        message: 'Refresh token reuse detected; session family revoked',
        userId: outcome.session.userId,
        tokenId: outcome.session.id,
        revoked,
        ipAddress: context?.ipAddress,
        userAgent: context?.userAgent,
      });
    }
    throw new UnauthorizedException('auth.refresh_token_expired_or_revoked');
  }

  async logout(userId: string, refreshToken?: string, accessToken?: string): Promise<void> {
    if (accessToken) {
      // Blacklist access token
      await this.tokenBlacklistService.blacklist(accessToken, this.tokenService.accessTokenExpiresIn);
    }

    if (refreshToken) {
      const tokenHash = this.tokenService.hashToken(refreshToken);
      await this.tokenService.revokeToken(tokenHash, userId);
    } else {
      await this.tokenService.revokeAllUserTokens(userId);
    }
  }

  async logoutAllSessions(userId: string): Promise<number> {
    return this.tokenService.revokeAllUserTokens(userId);
  }

  async validateUser(payload: TokenPayload): Promise<User> {
    const user = await this.usersService.findOne(payload.sub);
    if (!user?.isActive) {
      throw new UnauthorizedException('auth.user_not_found_or_inactive');
    }

    if (!payload.tenantId || user.tenantId !== payload.tenantId) {
      throw new UnauthorizedException('auth.invalid_token_tenant');
    }

    if (payload.impersonatedBy !== undefined || payload.impersonationSessionId !== undefined) {
      await this.assertImpersonationActive(payload);
    }
    return user;
  }

  /** Ending an impersonation session must end its access at once, not when the 4-hour token runs out. */
  private async assertImpersonationActive(payload: TokenPayload): Promise<void> {
    const sessions: unknown[] = await this.dataSource.query(
      `SELECT 1 FROM impersonation_sessions
        WHERE id = $1 AND platform_user_id = $2 AND tenant_id = $3 AND target_user_id = $4 AND is_active = true`,
      [payload.impersonationSessionId, payload.impersonatedBy, payload.tenantId, payload.sub],
    );
    if (sessions.length === 0) {
      throw new UnauthorizedException('platform.impersonation_session_ended');
    }
  }

  async getActiveSessions(userId: string): Promise<RefreshToken[]> {
    return this.sessionService.getActiveSessions(userId);
  }

  async revokeSession(userId: string, sessionId: string): Promise<void> {
    return this.sessionService.revokeSession(userId, sessionId);
  }

  async revokeOtherSessions(userId: string, currentRefreshToken: string): Promise<number> {
    return this.sessionService.revokeOtherSessions(userId, currentRefreshToken);
  }

  async cleanupExpiredTokens(): Promise<number> {
    return this.tokenService.cleanupExpiredTokens();
  }

  async forgotPassword(email: string): Promise<void> {
    await this.checkEmailActionRateLimit(email);
    return this.passwordService.forgotPassword(email);
  }

  async resetPassword(token: string, newPassword: string): Promise<void> {
    return this.passwordService.resetPassword(token, newPassword, async (user) => {
      await this.logoutAllSessions(user.id);
      // Otherwise the new password looks wrong until the old lockout runs out.
      await this.lockoutService.clearAttempts(user.email);
    });
  }

  async verifyEmail(token: string): Promise<boolean> {
    const tokenHash = crypto.createHash('sha256').update(token).digest('hex');

    const verificationToken = await this.emailVerificationRepository.findOne({
      where: { tokenHash, used: false },
    });

    if (!verificationToken) {
      throw new UnauthorizedException('auth.invalid_verification_token');
    }

    if (verificationToken.isExpired()) {
      throw new UnauthorizedException('auth.verification_token_expired');
    }

    const user = await this.usersService.findByEmailGlobal(verificationToken.email);
    if (!user) {
      throw new UnauthorizedException('common.user_not_found');
    }

    // Public route: the tenant comes from the user the token was issued to.
    await TenantContextService.run(user.tenantId, () => this.usersService.update(user.id, { emailVerified: true }));

    verificationToken.used = true;
    await this.emailVerificationRepository.save(verificationToken);

    return true;
  }

  async resendVerificationEmail(email: string): Promise<void> {
    await this.checkEmailActionRateLimit(email);
    const user = await this.usersService.findByEmailGlobal(email);

    // Always return without differentiating — prevent user enumeration and verification-status leakage.
    // Internal state is logged for ops visibility only.
    if (!user) {
      this.logger.debug('resendVerification: email not found (not disclosed to caller)');
      return;
    }

    if (user.emailVerified) {
      this.logger.debug('resendVerification: email already verified (not disclosed to caller)');
      return;
    }

    await this.sendVerificationEmail(user);
  }

  private async generateSessionTokens(user: User, context?: RequestContext, rememberMe?: boolean): Promise<TokensDto> {
    return this.tokenService.generateTokens(user, context, rememberMe, (userId, userAgent, ipAddress, userEmail) => {
      this.safeBackground('new_device_check', () =>
        TenantContextService.run(user.tenantId, () =>
          this.sessionService.checkNewDevice(userId, userAgent, ipAddress, userEmail),
        ),
      );
    });
  }

  async getCurrentUserProfile(user: User): Promise<CurrentUserDto> {
    const tenant = await this.tenantsService.findOne(user.tenantId);

    return {
      id: user.id,
      email: user.email,
      role: user.role,
      isActive: user.isActive,
      isMfaEnabled: user.isMfaEnabled,
      tenantId: user.tenantId,
      tenantSlug: tenant.slug,
      tenantName: tenant.name,
      tenantCurrency: tenant.baseCurrency,
      tenantTimezone: tenant.timezone,
    };
  }

  private async generateAuthResponse(
    user: User,
    context?: RequestContext,
    rememberMe?: boolean,
  ): Promise<AuthResponseDto> {
    const tokens = await this.generateSessionTokens(user, context, rememberMe);
    const profile = await this.getCurrentUserProfile(user);

    return {
      ...tokens,
      user: {
        id: profile.id,
        email: profile.email,
        role: profile.role,
        tenantId: profile.tenantId,
        tenantSlug: profile.tenantSlug,
      },
    };
  }

  private async sendVerificationEmail(user: User): Promise<void> {
    const token = crypto.randomBytes(32).toString('hex');
    const tokenHash = crypto.createHash('sha256').update(token).digest('hex');

    const expiresAt = new Date();
    expiresAt.setHours(expiresAt.getHours() + 24);

    await this.emailVerificationRepository.save({
      email: user.email,
      tokenHash,
      expiresAt,
    });

    await this.mailService.queueEmailVerification({
      email: user.email,
      name: user.email,
      token,
    });
  }

  private async verifyMfaCommon(
    tempToken: string,
    code: string,
    context: RequestContext | undefined,
    fetchUser: (userId: string) => Promise<User | null>,
    verifyFn: (user: User, code: string) => Promise<boolean> | boolean,
    invalidCodeKey: string,
  ): Promise<AuthResponseDto> {
    const tempPayload = await this.mfaTokenService.getTempToken(tempToken);
    if (!tempPayload) {
      throw new UnauthorizedException('auth.mfa_session_expired');
    }

    return TenantContextService.run(tempPayload.tenantId, async () => {
      const user = await fetchUser(tempPayload.userId);
      if (!user || user.tenantId !== tempPayload.tenantId) {
        throw new UnauthorizedException('common.user_not_found');
      }

      const isValid = await verifyFn(user, code);
      if (!isValid) {
        // Track failed attempts on the temp token itself. This targets the specific
        // attack where an attacker possesses a stolen temp token and enumerates TOTP
        // codes. IP-based throttling alone is insufficient for IP-rotating attackers.
        const attempts = await this.mfaTokenService.recordFailedAttempt(tempToken);
        if (attempts >= MfaTokenService.MAX_TOTP_ATTEMPTS) {
          // Invalidate the temp token to force the attacker back to the login step.
          await this.mfaTokenService.consumeTempToken(tempToken);
          this.logger.warn({
            message: 'MFA temp token invalidated after repeated failed attempts',
            userId: user.id,
            tenantId: user.tenantId,
            attempts,
          });
        }
        await this.lockoutService.recordFailedAttempt(user.email);
        throw new UnauthorizedException(invalidCodeKey);
      }

      if (context?.ipAddress) {
        this.safeBackground('suspicious_activity_check', () =>
          this.sessionService.checkSuspiciousActivity(user.id, context.ipAddress!, user.email),
        );
      }

      await this.mfaTokenService.consumeTempToken(tempToken);
      await this.lockoutService.clearAttempts(user.email);

      return this.generateAuthResponse(user, context, tempPayload.rememberMe);
    });
  }

  /**
   * Fire-and-forget wrapper: runs `fn` in the background, catches any rejection,
   * logs it, increments the auth_background_failure counter, and captures to Sentry.
   */
  private safeBackground(kind: string, fn: () => Promise<unknown>): void {
    fn().catch((error: unknown) => {
      this.logger.error(`Background job '${kind}' failed: ${toErrorMessage(error)}`);
      authBackgroundFailureCounter.inc({ kind });
      Sentry.captureException(error, { tags: { kind } });
    });
  }

  private async checkEmailActionRateLimit(email: string): Promise<void> {
    const normalized = email.toLowerCase();
    const hourKey = `email_action_hour:${normalized}`;
    const dayKey = `email_action_day:${normalized}`;

    const [hourCount, dayCount] = await Promise.all([
      this.cacheUtils.get<number>(hourKey),
      this.cacheUtils.get<number>(dayKey),
    ]);

    if ((hourCount ?? 0) >= this.EMAIL_ACTION_HOURLY_LIMIT) {
      throw new HttpException('auth.email_action_rate_limited', HttpStatus.TOO_MANY_REQUESTS);
    }
    if ((dayCount ?? 0) >= this.EMAIL_ACTION_DAILY_LIMIT) {
      throw new HttpException('auth.email_action_rate_limited', HttpStatus.TOO_MANY_REQUESTS);
    }

    await Promise.all([
      this.cacheUtils.set(hourKey, (hourCount ?? 0) + 1, this.HOUR_MS),
      this.cacheUtils.set(dayKey, (dayCount ?? 0) + 1, this.DAY_MS),
    ]);
  }
}
