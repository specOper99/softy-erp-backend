import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, SelectQueryBuilder, UpdateResult } from 'typeorm';
import { TenantAwareRepository } from '../../../common/repositories/tenant-aware.repository';
import { consumeRecoveryCode } from '../../../common/utils/recovery-code.util';
import { User } from '../domain/entities/user.entity';
import { normalizeEmail } from '../domain/normalize-email';

/**
 * UserRepository — tenant-scoped by default via TenantAwareRepository.
 *
 * Auth bootstrap (login / MFA / password reset) must resolve users before
 * request tenant context exists. Those paths use the explicit *Global helpers
 * below, which intentionally call the underlying TypeORM repository without
 * applying tenant scope. Do not expose those helpers to controllers.
 */
@Injectable()
export class UserRepository extends TenantAwareRepository<User> {
  constructor(
    @InjectRepository(User)
    repository: Repository<User>,
  ) {
    super(repository);
  }

  /** Cross-tenant email lookup for auth bootstrap (pre-tenant-context). */
  async findByEmailGlobal(email: string): Promise<User | null> {
    return this.pickByEmail(this.repository.createQueryBuilder('user'), email);
  }

  /** Cross-tenant email lookup including MFA secret column. */
  async findByEmailWithMfaSecretGlobal(email: string): Promise<User | null> {
    return this.pickByEmail(this.repository.createQueryBuilder('user').addSelect('user.mfaSecret'), email);
  }

  /** Email lookup within the current tenant. */
  async findByEmailInTenant(email: string, tenantId: string): Promise<User | null> {
    const qb = this.createQueryBuilder('user').andWhere('user.tenantId = :lookupTenantId', {
      lookupTenantId: tenantId,
    });
    return this.pickByEmail(qb, email);
  }

  /**
   * Emails are written in lower case, but older rows may hold any case, and two of them may
   * even differ only by case. The exact spelling wins, so each such account stays reachable.
   */
  private async pickByEmail(qb: SelectQueryBuilder<User>, email: string): Promise<User | null> {
    const typed = email.trim();
    const matches = await qb
      .andWhere('LOWER(user.email) = :normalizedEmail', { normalizedEmail: normalizeEmail(email) })
      .orderBy('user.createdAt', 'ASC')
      .getMany();
    return matches.find((user) => user.email === typed) ?? matches[0] ?? null;
  }

  /** Cross-tenant id lookup including MFA recovery codes. */
  async findByIdWithRecoveryCodesGlobal(userId: string): Promise<User | null> {
    return this.repository
      .createQueryBuilder('user')
      .addSelect('user.mfaRecoveryCodes')
      .andWhere('user.id = :userId', { userId })
      .getOne();
  }

  /** True for the one caller that used the code up. The tenant is passed in: login has no tenant context yet. */
  async consumeRecoveryCode(owner: { id: string; tenantId: string }, hashedCode: string): Promise<boolean> {
    return consumeRecoveryCode(this.repository, User, owner, hashedCode, 'text');
  }

  /**
   * Password-hash upgrade during login may run before tenant context is set.
   * Prefer wrapping callers in TenantContextService.run(user.tenantId, ...) and
   * using scoped `update` when context is available; this helper is the fallback
   * for pre-context auth flows.
   */
  async updatePasswordHashGlobal(userId: string, passwordHash: string): Promise<UpdateResult> {
    return this.repository.update({ id: userId }, { passwordHash });
  }
}
