import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import * as crypto from 'node:crypto';
import { toDataURL } from 'qrcode';
import { CacheUtilsService } from '../../../common/cache/cache-utils.service';
import { PasswordHashService } from '../../../common/services/password-hash.service';
import { buildTotp, createTotpSecret, verifyTotpToken } from '../../../common/utils/totp.util';
import { User } from '../../users/domain/entities/user.entity';
import { UsersService } from '../../users/application/users.service';
import { MfaProofDto, MfaResponseDto } from '../api/dto';

const PENDING_SECRET_TTL_MS = 15 * 60 * 1000;

@Injectable()
export class MfaService {
  private readonly logger = new Logger(MfaService.name);

  constructor(
    private readonly usersService: UsersService,
    private readonly passwordHashService: PasswordHashService,
    private readonly cacheUtils: CacheUtilsService,
  ) {}

  /**
   * Starts enrolment. The new secret stays pending until enableMfa() confirms it, so an
   * abandoned or hijacked setup never touches the second factor already in use.
   */
  async generateMfaSecret(user: User, proof?: MfaProofDto): Promise<MfaResponseDto> {
    if (user.isMfaEnabled) await this.assertProof(user, proof);

    const secret = createTotpSecret();
    const totp = buildTotp(secret, { issuer: 'softY ERP', label: user.email });
    const otpauthUrl = totp.toString();
    const qrCodeUrl = await toDataURL(otpauthUrl);

    await this.cacheUtils.set(this.getPendingKey(user.id), secret.base32, PENDING_SECRET_TTL_MS);

    return {
      secret: secret.base32,
      qrCodeUrl,
    };
  }

  async enableMfa(user: User, code: string): Promise<string[]> {
    const secret =
      (await this.cacheUtils.get<string>(this.getPendingKey(user.id))) ?? (await this.getLegacyPending(user));
    if (!secret) {
      throw new BadRequestException('auth.mfa_setup_not_started');
    }

    const isValid = verifyTotpToken(secret, code, (message) =>
      this.logger.warn(`TOTP validation error during MFA enable for user ${user.id}: ${message}`),
    );

    if (!isValid) {
      throw new BadRequestException('auth.invalid_mfa_code');
    }

    await this.usersService.updateMfaSecret(user.id, secret, true);
    await this.cacheUtils.del(this.getPendingKey(user.id));

    return this.generateRecoveryCodes(user);
  }

  async disableMfa(user: User, proof?: MfaProofDto): Promise<void> {
    if (user.isMfaEnabled) await this.assertProof(user, proof);

    await this.usersService.updateMfaSecret(user.id, null, false);
    await this.usersService.updateMfaRecoveryCodes(user.id, []);
    await this.cacheUtils.del(this.getPendingKey(user.id));
  }

  /**
   * A signed-in session alone must not be able to remove the second factor. Failures are 400,
   * not 401: the session itself is fine, and a 401 would make clients sign the user out.
   */
  private async assertProof(user: User, proof?: MfaProofDto): Promise<void> {
    if (!proof?.password && !proof?.code) {
      throw new BadRequestException('auth.mfa_proof_required');
    }

    const stored = await this.usersService.findByIdWithMfaSecret(user.id);
    if (proof.password) {
      if (stored && (await this.usersService.validatePassword(stored, proof.password))) return;
      throw new BadRequestException('auth.incorrect_password');
    }
    if (stored?.mfaSecret && this.verifyTotp(stored.mfaSecret, proof.code!)) return;
    throw new BadRequestException('auth.invalid_mfa_code');
  }

  private getPendingKey(userId: string): string {
    return `mfa:pending:${userId}`;
  }

  /** Enrolments started before pending secrets were cached had stored theirs on the user, disabled. */
  private async getLegacyPending(user: User): Promise<string | undefined> {
    if (user.isMfaEnabled) return undefined;
    return (await this.usersService.findByIdWithMfaSecret(user.id))?.mfaSecret ?? undefined;
  }

  /** Replaces the codes. Each one signs in without the authenticator, so a session alone must not get new ones. */
  async regenerateRecoveryCodes(user: User, proof?: MfaProofDto): Promise<string[]> {
    if (user.isMfaEnabled) await this.assertProof(user, proof);
    return this.generateRecoveryCodes(user);
  }

  async generateRecoveryCodes(user: User): Promise<string[]> {
    const codes: string[] = [];

    for (let i = 0; i < 10; i++) {
      codes.push(crypto.randomBytes(4).toString('hex').toUpperCase());
    }

    // Use Argon2id for recovery code hashing (more efficient than bcrypt for bulk operations)
    const hashedCodes = await Promise.all(codes.map((code) => this.passwordHashService.hash(code)));

    await this.usersService.updateMfaRecoveryCodes(user.id, hashedCodes);

    this.logger.log({
      message: 'MFA recovery codes generated',
      userId: user.id,
      tenantId: user.tenantId,
    });

    return codes;
  }

  async verifyRecoveryCode(user: User, code: string): Promise<boolean> {
    const userWithCodes = await this.usersService.findByIdWithRecoveryCodes(user.id);

    if (!userWithCodes || !userWithCodes.mfaRecoveryCodes || userWithCodes.mfaRecoveryCodes.length === 0) {
      return false;
    }

    for (const hashedCode of userWithCodes.mfaRecoveryCodes) {
      const isValid = await this.passwordHashService.verify(hashedCode, code);
      if (isValid) {
        if (!(await this.usersService.consumeRecoveryCode(user, hashedCode))) {
          return false; // Another login used this code first.
        }

        this.logger.log({
          message: 'MFA recovery code used',
          userId: user.id,
          tenantId: user.tenantId,
        });

        return true;
      }
    }

    return false;
  }

  async getRemainingRecoveryCodes(user: User): Promise<number> {
    const userWithCodes = await this.usersService.findByIdWithRecoveryCodes(user.id);
    return userWithCodes?.mfaRecoveryCodes?.length || 0;
  }

  verifyTotp(secret: string, token: string): boolean {
    return verifyTotpToken(secret, token, (message) => this.logger.debug(message));
  }
}
