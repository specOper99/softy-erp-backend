import { BadRequestException, Injectable, Logger, NotFoundException, UnauthorizedException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { randomBytes } from 'node:crypto';
import * as QRCode from 'qrcode';
import { Repository } from 'typeorm';
import { PasswordHashService } from '../../../common/services/password-hash.service';
import { consumeRecoveryCode } from '../../../common/utils/recovery-code.util';
import { buildTotp, createTotpSecret, verifyTotpToken } from '../../../common/utils/totp.util';
import { PlatformUser } from '../domain/entities/platform-user.entity';

export interface MFASetupResponse {
  secret: string;
  qrCode: string;
  backupCodes: string[];
}

export interface MFAVerifyInput {
  userId: string;
  code: string;
}

/**
 * Service for Multi-Factor Authentication (MFA) using TOTP
 */
@Injectable()
export class MFAService {
  private readonly logger = new Logger(MFAService.name);
  private readonly APP_NAME = 'Platform Admin';

  constructor(
    @InjectRepository(PlatformUser)
    private readonly userRepository: Repository<PlatformUser>,
    private readonly passwordHashService: PasswordHashService,
  ) {}

  /**
   * Generate MFA secret and QR code for user
   */
  async setupMFA(userId: string, userEmail: string): Promise<MFASetupResponse> {
    const secret = createTotpSecret();
    const totp = buildTotp(secret, { issuer: this.APP_NAME, label: userEmail });
    const otpauth = totp.toString();

    // Generate QR code
    const qrCode = await QRCode.toDataURL(otpauth);

    // Generate backup codes
    const backupCodes = this.generateBackupCodes(8);

    this.logger.log(`MFA setup initiated for user ${userId}`);

    return {
      secret: secret.base32,
      qrCode,
      backupCodes,
    };
  }

  /**
   * Verify MFA token
   */
  verifyToken(secret: string, token: string): boolean {
    return verifyTotpToken(secret, token, (message) => this.logger.error(message));
  }

  /**
   * Verify MFA code for user login
   */
  verifyMFACode(input: MFAVerifyInput, userSecret: string): boolean {
    const isValid = this.verifyToken(userSecret, input.code);

    if (!isValid) {
      this.logger.warn(`Invalid MFA code attempt for user ${input.userId}`);
      throw new UnauthorizedException('auth.invalid_mfa_code');
    }

    return true;
  }

  /**
   * Generate backup codes for MFA recovery
   */
  private generateBackupCodes(count: number): string[] {
    const codes: string[] = [];
    for (let i = 0; i < count; i++) {
      const code = randomBytes(5).toString('hex').toUpperCase();
      codes.push(code);
    }
    return codes;
  }

  /** Signs in with a backup code. Each code works once, also when two logins send it at the same moment. */
  async useBackupCode(userId: string, providedCode: string): Promise<boolean> {
    const code = providedCode.toUpperCase().trim();
    const { mfaRecoveryCodes } = await this.getUserWithFields(userId, ['mfaRecoveryCodes']);

    for (const hashedCode of mfaRecoveryCodes ?? []) {
      if (await this.passwordHashService.verify(hashedCode, code)) {
        const used = await consumeRecoveryCode(this.userRepository, PlatformUser, { id: userId }, hashedCode, 'json');
        if (used) this.logger.warn(`Platform user ${userId} used an MFA backup code`);
        return used;
      }
    }
    return false;
  }

  /** The password or a current code. Failures are 400, not 401: the session itself is fine. */
  async assertProof(userId: string, proof: { password?: string; code?: string }): Promise<void> {
    if (!proof.password && !proof.code) {
      throw new BadRequestException('auth.mfa_proof_required');
    }
    const user = await this.getUserWithFields(userId, ['passwordHash', 'mfaSecret']);
    if (proof.password) {
      if (await this.passwordHashService.verify(user.passwordHash, proof.password)) return;
      throw new BadRequestException('auth.incorrect_password');
    }
    if (user.mfaSecret && this.verifyToken(user.mfaSecret, proof.code!)) return;
    throw new BadRequestException('auth.invalid_mfa_code');
  }

  /**
   * Get platform user by ID
   */
  async getUserById(userId: string): Promise<PlatformUser> {
    const user = await this.userRepository.findOne({ where: { id: userId } });
    if (!user) {
      throw new NotFoundException('common.user_not_found');
    }
    return user;
  }

  /**
   * Get platform user with specific fields
   */
  async getUserWithFields(userId: string, fields: Array<keyof PlatformUser>): Promise<PlatformUser> {
    const selectFields = ['id', ...fields] as Array<keyof PlatformUser>;
    const user = await this.userRepository.findOne({
      where: { id: userId },
      select: selectFields,
    });
    if (!user) {
      throw new NotFoundException('common.user_not_found');
    }
    return user;
  }

  /**
   * Save MFA setup for user
   */
  async saveMfaSetup(userId: string, secret: string, backupCodes: string[]): Promise<void> {
    const user = await this.getUserById(userId);
    const hashedCodes = await Promise.all(
      backupCodes.map((code) => this.passwordHashService.hash(code.toUpperCase().trim())),
    );
    user.mfaSecret = secret;
    user.mfaRecoveryCodes = hashedCodes;
    await this.userRepository.save(user);
  }

  /**
   * Enable MFA for user
   */
  async enableMfa(userId: string): Promise<void> {
    const user = await this.getUserById(userId);
    user.mfaEnabled = true;
    await this.userRepository.save(user);
  }

  /**
   * Disable MFA for user with password verification
   */
  async disableMfa(userId: string, password: string): Promise<void> {
    const user = await this.getUserWithFields(userId, ['passwordHash', 'mfaEnabled']);

    const verification = await this.passwordHashService.verifyAndUpgrade(user.passwordHash, password);
    if (!verification.valid) {
      // Not a 401: the session is fine, and clients end it on 401.
      throw new BadRequestException('auth.incorrect_password_mfa_disable');
    }

    if (verification.upgraded && verification.newHash) {
      user.passwordHash = verification.newHash;
    }

    user.mfaEnabled = false;
    user.mfaSecret = null;
    user.mfaRecoveryCodes = [];
    await this.userRepository.save(user);
  }

  /**
   * Update backup codes for user
   */
  async updateBackupCodes(userId: string, backupCodes: string[]): Promise<void> {
    const user = await this.getUserById(userId);
    user.mfaRecoveryCodes = await Promise.all(
      backupCodes.map((code) => this.passwordHashService.hash(code.toUpperCase().trim())),
    );
    await this.userRepository.save(user);
  }
}
