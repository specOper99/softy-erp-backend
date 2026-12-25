import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { InjectRepository } from '@nestjs/typeorm';
import * as crypto from 'node:crypto';
import { EntityManager, LessThan, MoreThan, Not, Repository } from 'typeorm';
import { RuntimeFailure } from '../../../common/errors/runtime-failure';
import { User } from '../../users/domain/entities/user.entity';
import { TokensDto } from '../api/dto';
import { RefreshToken } from '../domain/entities/refresh-token.entity';
import {
  hashRefreshToken,
  revokeRefreshTokenFamily,
  rotateRefreshToken,
  type RotationResult,
} from './refresh-token-rotation';

const ONE_DAY_MS = 24 * 60 * 60 * 1000;
const REMEMBER_ME_DAYS = 30;
const REMEMBER_ME_TOKEN_LIFETIME_MARGIN_MS = 12 * 60 * 60 * 1000;

export interface TokenPayload {
  sub: string;
  email: string;
  role: string;
  tenantId: string;
  /** The refresh-token row behind this token, so the session list can mark the current one. */
  sid?: string;
  /** Set only on tokens a platform admin uses to act as this user. */
  impersonatedBy?: string;
  impersonationSessionId?: string;
}

export interface RequestContext {
  userAgent?: string;
  ipAddress?: string;
}

@Injectable()
export class TokenService {
  private readonly logger = new Logger(TokenService.name);
  readonly accessTokenExpiresIn: number;
  readonly refreshTokenExpiresIn: number;

  constructor(
    private readonly jwtService: JwtService,
    private readonly configService: ConfigService,
    @InjectRepository(RefreshToken)
    private readonly refreshTokenRepository: Repository<RefreshToken>,
  ) {
    this.accessTokenExpiresIn = this.configService.get<number>('auth.jwtAccessExpiresSeconds', 900);
    this.refreshTokenExpiresIn = this.configService.get<number>('auth.jwtRefreshExpiresDays', 7);
  }

  async generateTokens(
    user: User,
    context?: RequestContext,
    rememberMe?: boolean,
    onNewDevice?: (userId: string, userAgent: string, ipAddress?: string, userEmail?: string) => void,
  ): Promise<TokensDto> {
    const refreshToken = this.generateRefreshToken();
    const session = await this.storeRefreshToken(user.id, refreshToken, context, rememberMe, onNewDevice, user.email);
    const accessToken = this.signAccessToken(user, session.id);

    return {
      accessToken,
      refreshToken,
      expiresIn: this.accessTokenExpiresIn,
    };
  }

  signAccessToken(user: User, sessionId?: string): string {
    const payload: TokenPayload = {
      sub: user.id,
      email: user.email,
      role: user.role,
      tenantId: user.tenantId,
      sid: sessionId,
    };
    return this.jwtService.sign(payload, {
      expiresIn: this.accessTokenExpiresIn,
      audience: user.tenantId,
    });
  }

  /** Exchanges a refresh token for its successor. Call inside a transaction. */
  async rotateRefreshToken(
    manager: EntityManager,
    refreshToken: string,
    context?: RequestContext,
  ): Promise<RotationResult<RefreshToken>> {
    return rotateRefreshToken(manager, RefreshToken, refreshToken, this.getRotationKey(), (previous) => ({
      expiresAt: this.getRefreshTokenExpiry(this.isRememberMe(previous)),
      userAgent: context?.userAgent?.substring(0, 200) || previous.userAgent,
      ipAddress: context?.ipAddress || previous.ipAddress,
    }));
  }

  /** Durable on its own: must not share the transaction of the refused refresh. */
  async revokeTokenFamily(refreshToken: string, userId: string): Promise<number> {
    return revokeRefreshTokenFamily(this.refreshTokenRepository, refreshToken, this.getRotationKey(), userId);
  }

  private getRotationKey(): string {
    const key =
      this.configService.get<string>('auth.jwtPrivateKey') || this.configService.get<string>('auth.jwtSecret');
    if (!key) throw new RuntimeFailure('A JWT signing key is required to rotate refresh tokens');
    return key;
  }

  private getRefreshTokenExpiry(rememberMe?: boolean): Date {
    const expiresAt = new Date();
    expiresAt.setDate(expiresAt.getDate() + (rememberMe ? REMEMBER_ME_DAYS : this.refreshTokenExpiresIn));
    return expiresAt;
  }

  private isRememberMe(token: RefreshToken): boolean {
    const lifetimeMs = token.expiresAt.getTime() - token.createdAt.getTime();
    return lifetimeMs > this.refreshTokenExpiresIn * ONE_DAY_MS + REMEMBER_ME_TOKEN_LIFETIME_MARGIN_MS;
  }

  generateRefreshToken(): string {
    return crypto.randomBytes(64).toString('base64url');
  }

  hashToken(token: string): string {
    return hashRefreshToken(token);
  }

  async storeRefreshToken(
    userId: string,
    token: string,
    context?: RequestContext,
    rememberMe?: boolean,
    onNewDevice?: (userId: string, userAgent: string, ipAddress?: string, userEmail?: string) => void,
    userEmail?: string,
  ): Promise<RefreshToken> {
    const tokenHash = this.hashToken(token);
    const expiresAt = this.getRefreshTokenExpiry(rememberMe);

    if (context?.userAgent && onNewDevice) {
      onNewDevice(userId, context.userAgent, context.ipAddress, userEmail);
    }

    const refreshToken = this.refreshTokenRepository.create({
      tokenHash,
      userId,
      expiresAt,
      userAgent: context?.userAgent?.substring(0, 200) || null,
      ipAddress: context?.ipAddress || null,
    });

    return this.refreshTokenRepository.save(refreshToken);
  }

  async findByTokenHash(tokenHash: string): Promise<RefreshToken | null> {
    return this.refreshTokenRepository.findOne({
      where: { tokenHash },
      relations: ['user'],
    });
  }

  async revokeToken(tokenHash: string, userId: string): Promise<void> {
    await this.refreshTokenRepository.update({ tokenHash, userId }, { isRevoked: true });
  }

  async revokeAllUserTokens(userId: string): Promise<number> {
    const result = await this.refreshTokenRepository.update({ userId, isRevoked: false }, { isRevoked: true });
    return result.affected || 0;
  }

  async revokeOtherSessions(userId: string, currentTokenHash: string): Promise<number> {
    const result = await this.refreshTokenRepository.update(
      {
        userId,
        isRevoked: false,
        tokenHash: Not(currentTokenHash),
      },
      { isRevoked: true },
    );
    return result.affected || 0;
  }

  async cleanupExpiredTokens(): Promise<number> {
    const result = await this.refreshTokenRepository.delete({
      expiresAt: LessThan(new Date()),
    });
    const deleted = result.affected || 0;
    if (deleted > 0) {
      this.logger.log(`Cleaned up ${deleted} expired refresh tokens`);
    }
    return deleted;
  }

  async getActiveSessions(userId: string): Promise<RefreshToken[]> {
    return this.refreshTokenRepository.find({
      where: {
        userId,
        isRevoked: false,
        expiresAt: MoreThan(new Date()),
      },
      // Explicitly exclude tokenHash — it is a secret credential and must never
      // leave the backend, even in its hashed form. userId is also omitted: it's
      // already known to the caller (it's the where clause).
      select: ['id', 'ipAddress', 'userAgent', 'createdAt', 'expiresAt', 'lastUsedAt'],
      order: { createdAt: 'DESC' },
      take: 100,
    });
  }

  async revokeSession(userId: string, sessionId: string): Promise<number> {
    const result = await this.refreshTokenRepository.update(
      { id: sessionId, userId, isRevoked: false },
      { isRevoked: true },
    );
    return result.affected || 0;
  }

  async getRecentSessions(userId: string, since: Date): Promise<RefreshToken[]> {
    return this.refreshTokenRepository.find({
      where: {
        userId,
        lastUsedAt: MoreThan(since),
        isRevoked: false,
      },
      select: ['ipAddress', 'lastUsedAt'],
    });
  }

  async findPreviousLoginByUserAgent(userId: string, userAgent: string): Promise<RefreshToken | null> {
    return this.refreshTokenRepository.findOne({
      where: { userId, userAgent },
      select: ['id'],
    });
  }

  getRepository(): Repository<RefreshToken> {
    return this.refreshTokenRepository;
  }
}
