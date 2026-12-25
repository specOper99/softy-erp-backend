import { Injectable, Logger, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { InjectRepository } from '@nestjs/typeorm';
import * as crypto from 'node:crypto';
import { Repository } from 'typeorm';
import { PasswordHashService } from '../../../common/services/password-hash.service';
import { PlatformUser } from '../domain/entities/platform-user.entity';
import {
  hashRefreshToken,
  revokeRefreshTokenFamily,
  rotateRefreshToken,
} from '../../auth/application/refresh-token-rotation';
import { MFAService } from './mfa.service';
import { PlatformAuthResponseDto, PlatformTokensDto } from '../api/dto';
import { PlatformRefreshToken } from '../domain/entities/platform-refresh-token.entity';

export interface PlatformRequestContext {
  userAgent?: string;
  ipAddress?: string;
}

@Injectable()
export class PlatformAuthService {
  private readonly logger = new Logger(PlatformAuthService.name);
  readonly accessTokenExpiresIn: number;
  readonly refreshTokenExpiresInDays: number;

  constructor(
    @InjectRepository(PlatformUser)
    private readonly platformUserRepository: Repository<PlatformUser>,
    @InjectRepository(PlatformRefreshToken)
    private readonly refreshTokenRepository: Repository<PlatformRefreshToken>,
    private readonly jwtService: JwtService,
    private readonly configService: ConfigService,
    private readonly passwordHashService: PasswordHashService,
    private readonly mfaService: MFAService,
  ) {
    this.accessTokenExpiresIn = this.configService.get<number>('JWT_ACCESS_EXPIRES_SECONDS', 900);
    this.refreshTokenExpiresInDays = this.configService.get<number>('JWT_REFRESH_EXPIRES_DAYS', 7);
  }

  async login(email: string, password: string, context?: PlatformRequestContext): Promise<PlatformAuthResponseDto> {
    const user = await this.platformUserRepository.findOne({
      where: { email: email.toLowerCase().trim() },
      select: [
        'id',
        'email',
        'fullName',
        'role',
        'status',
        'passwordHash',
        'mfaEnabled',
        'failedLoginAttempts',
        'lockedUntil',
      ],
    });

    if (!user) {
      throw new UnauthorizedException('auth.invalid_credentials');
    }

    if (user.status !== 'active') {
      throw new UnauthorizedException('auth.account_deactivated');
    }

    this.assertNotLockedOut(user);

    const isPasswordValid = await this.passwordHashService.verify(user.passwordHash, password);
    if (!isPasswordValid) {
      await this.recordFailedLoginAttempt(user.id);
      throw new UnauthorizedException('auth.invalid_credentials');
    }

    // MFA-enabled accounts must complete TOTP before any session tokens are issued.
    // Returning full tokens here skips the challenge and lands the admin on the dashboard.
    if (user.mfaEnabled) {
      return {
        mfaRequired: true,
        tempToken: this.issueMfaTempToken(user.id),
        accessToken: '',
      };
    }

    await this.clearFailedLoginAttempts(user.id);

    const tokens = await this.generateTokens(user, context);

    return {
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
      expiresIn: tokens.expiresIn,
      user: {
        id: user.id,
        email: user.email,
        fullName: user.fullName,
        role: user.role,
      },
    };
  }

  async refreshTokens(rawRefreshToken: string, context?: PlatformRequestContext): Promise<PlatformTokensDto> {
    const key = this.configService.getOrThrow<string>('PLATFORM_JWT_SECRET');
    const { manager } = this.refreshTokenRepository;

    const outcome = await manager.transaction(async (transaction) => {
      const rotation = await rotateRefreshToken(
        transaction,
        PlatformRefreshToken,
        rawRefreshToken,
        key,
        (previous) => ({
          expiresAt: this.getRefreshTokenExpiry(),
          userAgent: context?.userAgent?.substring(0, 200) || previous.userAgent,
          ipAddress: context?.ipAddress || previous.ipAddress,
        }),
      );
      if (rotation.kind !== 'ok') return rotation;

      const user = await transaction.findOne(PlatformUser, { where: { id: rotation.session.userId } });
      if (!user || user.status !== 'active') {
        throw new UnauthorizedException('auth.invalid_refresh_token');
      }
      return { kind: rotation.kind, user, refreshToken: rotation.refreshToken };
    });

    if (outcome.kind === 'ok') {
      return {
        accessToken: this.signAccessToken(outcome.user),
        refreshToken: outcome.refreshToken,
        expiresIn: this.accessTokenExpiresIn,
      };
    }

    if (outcome.kind === 'reused') {
      const { userId } = outcome.session;
      const revoked = await revokeRefreshTokenFamily(this.refreshTokenRepository, rawRefreshToken, key, userId);
      this.logger.warn({ message: 'Platform refresh token reuse detected; session family revoked', userId, revoked });
    }
    throw new UnauthorizedException('auth.invalid_refresh_token');
  }

  async getSession(userId: string): Promise<{
    id: string;
    email: string;
    fullName: string;
    role: string;
  } | null> {
    const user = await this.platformUserRepository.findOne({
      where: { id: userId },
      select: ['id', 'email', 'fullName', 'role', 'status'],
    });

    if (!user || user.status !== 'active') {
      return null;
    }

    return {
      id: user.id,
      email: user.email,
      fullName: user.fullName,
      role: user.role,
    };
  }

  async logout(refreshToken: string | undefined, userId: string): Promise<void> {
    if (refreshToken) {
      const tokenHash = this.hashToken(refreshToken);
      await this.refreshTokenRepository.update({ tokenHash, userId }, { isRevoked: true });
    }
  }

  async revokeAllSessions(userId: string): Promise<number> {
    const result = await this.refreshTokenRepository.update({ userId, isRevoked: false }, { isRevoked: true });
    return result.affected || 0;
  }

  async verifyMfaLogin(
    tempToken: string,
    code: string,
    context?: PlatformRequestContext,
  ): Promise<PlatformAuthResponseDto> {
    const platformSecret = this.configService.getOrThrow<string>('PLATFORM_JWT_SECRET');
    let userId: string;
    try {
      const payload = this.jwtService.verify<{ sub: string; purpose?: string }>(tempToken, {
        secret: platformSecret,
        audience: 'platform',
      });
      if (payload.purpose !== 'mfa' || !payload.sub) {
        throw new UnauthorizedException('auth.invalid_mfa_token');
      }
      userId = payload.sub;
    } catch (error) {
      if (error instanceof UnauthorizedException) throw error;
      throw new UnauthorizedException('auth.invalid_mfa_token');
    }

    const user = await this.platformUserRepository.findOne({
      where: { id: userId },
      select: [
        'id',
        'email',
        'fullName',
        'role',
        'status',
        'mfaEnabled',
        'mfaSecret',
        'failedLoginAttempts',
        'lockedUntil',
      ],
    });

    if (!user || user.status !== 'active') {
      throw new UnauthorizedException('auth.invalid_user');
    }

    this.assertNotLockedOut(user);

    if (!user.mfaEnabled || !user.mfaSecret) {
      throw new UnauthorizedException('auth.mfa_not_enabled');
    }

    const isTotp = /^\d{6}$/.test(code);
    const isValid = isTotp
      ? this.mfaService.verifyToken(user.mfaSecret, code)
      : await this.mfaService.useBackupCode(user.id, code);
    if (!isValid) {
      await this.recordFailedLoginAttempt(user.id);
      throw new UnauthorizedException(isTotp ? 'auth.invalid_mfa_code' : 'auth.invalid_recovery_code');
    }

    await this.clearFailedLoginAttempts(user.id);

    return this.generateTokensForUser(userId, context);
  }

  async generateTokensForUser(userId: string, context?: PlatformRequestContext): Promise<PlatformAuthResponseDto> {
    const user = await this.platformUserRepository.findOne({
      where: { id: userId },
    });

    if (!user || user.status !== 'active') {
      throw new UnauthorizedException('auth.invalid_user');
    }

    const tokens = await this.generateTokens(user, context);

    return {
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
      expiresIn: tokens.expiresIn,
      user: {
        id: user.id,
        email: user.email,
        fullName: user.fullName,
        role: user.role,
      },
    };
  }

  /** Short-lived JWT consumed by verifyMfaLogin — not a session access token. */
  private issueMfaTempToken(userId: string): string {
    const platformSecret = this.configService.getOrThrow<string>('PLATFORM_JWT_SECRET');
    return this.jwtService.sign(
      { sub: userId, purpose: 'mfa' },
      {
        secret: platformSecret,
        expiresIn: 5 * 60,
        audience: 'platform',
      },
    );
  }

  /** Throws if the account is currently locked out from repeated failed login/MFA attempts. */
  private assertNotLockedOut(user: Pick<PlatformUser, 'lockedUntil'>): void {
    if (user.lockedUntil && user.lockedUntil.getTime() > Date.now()) {
      const remainingSecs = Math.ceil((user.lockedUntil.getTime() - Date.now()) / 1000);
      throw new UnauthorizedException({
        code: 'auth.account_locked_seconds',
        args: { seconds: remainingSecs },
      });
    }
  }

  /**
   * Counts a failure in one statement, so parallel guesses cannot be undercounted. A lock that
   * has run out starts a fresh count instead of re-locking on the next typo.
   */
  private async recordFailedLoginAttempt(userId: string): Promise<void> {
    const maxAttempts = this.configService.get<number>('LOCKOUT_MAX_ATTEMPTS', 5);
    const lockoutDurationSeconds = this.configService.get<number>('LOCKOUT_DURATION_SECONDS', 1800);
    const now = new Date();
    const attempts = `CASE WHEN "locked_until" <= :now THEN 1 ELSE "failed_login_attempts" + 1 END`;

    await this.platformUserRepository
      .createQueryBuilder()
      .update(PlatformUser)
      .set({
        failedLoginAttempts: () => attempts,
        lockedUntil: () =>
          `CASE WHEN "locked_until" > :now THEN "locked_until" WHEN (${attempts}) >= :maxAttempts THEN :lockedUntil ELSE NULL END`,
      })
      .where('id = :userId', { userId })
      .setParameters({ now, maxAttempts, lockedUntil: new Date(now.getTime() + lockoutDurationSeconds * 1000) })
      .execute();
  }

  /** Clears the failed-attempt counter and any lockout after a successful authentication. */
  private async clearFailedLoginAttempts(userId: string): Promise<void> {
    await this.platformUserRepository.update({ id: userId }, { failedLoginAttempts: 0, lockedUntil: null });
  }

  private async generateTokens(user: PlatformUser, context?: PlatformRequestContext): Promise<PlatformTokensDto> {
    const accessToken = this.signAccessToken(user);
    const refreshToken = this.generateRefreshToken();
    await this.storeRefreshToken(user.id, refreshToken, context);

    return {
      accessToken,
      refreshToken,
      expiresIn: this.accessTokenExpiresIn,
    };
  }

  private signAccessToken(user: PlatformUser): string {
    return this.jwtService.sign(
      { sub: user.id, email: user.email, role: user.role },
      {
        secret: this.configService.getOrThrow<string>('PLATFORM_JWT_SECRET'),
        expiresIn: this.accessTokenExpiresIn,
        audience: 'platform',
      },
    );
  }

  private getRefreshTokenExpiry(): Date {
    const expiresAt = new Date();
    expiresAt.setDate(expiresAt.getDate() + this.refreshTokenExpiresInDays);
    return expiresAt;
  }

  private generateRefreshToken(): string {
    return crypto.randomBytes(64).toString('base64url');
  }

  private hashToken(token: string): string {
    return hashRefreshToken(token);
  }

  private async storeRefreshToken(
    userId: string,
    token: string,
    context?: PlatformRequestContext,
  ): Promise<PlatformRefreshToken> {
    const tokenHash = this.hashToken(token);
    const expiresAt = this.getRefreshTokenExpiry();

    const refreshToken = this.refreshTokenRepository.create({
      tokenHash,
      userId,
      expiresAt,
      userAgent: context?.userAgent?.substring(0, 200) || null,
      ipAddress: context?.ipAddress || null,
    });

    return this.refreshTokenRepository.save(refreshToken);
  }
}
