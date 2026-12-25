import type { PrivacyRequestStatus } from '../entities/privacy-request.entity';

export class PrivacyInvalidTransitionError extends Error {
  readonly key = 'privacy.invalid_transition';

  constructor(
    public readonly from: PrivacyRequestStatus,
    public readonly to: PrivacyRequestStatus,
  ) {
    super(`Invalid privacy request transition: ${from} -> ${to}`);
    this.name = 'PrivacyInvalidTransitionError';
  }
}
