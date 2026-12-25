import { PrivacyRequestStatus } from './entities/privacy-request.entity';
import { PrivacyInvalidTransitionError } from './errors/privacy-invalid-transition.error';

const ALLOWED_TRANSITIONS: Record<PrivacyRequestStatus, readonly PrivacyRequestStatus[]> = {
  [PrivacyRequestStatus.PENDING]: [PrivacyRequestStatus.PROCESSING, PrivacyRequestStatus.CANCELLED],
  [PrivacyRequestStatus.PROCESSING]: [
    PrivacyRequestStatus.COMPLETED,
    PrivacyRequestStatus.FAILED,
    PrivacyRequestStatus.CANCELLED,
  ],
  [PrivacyRequestStatus.COMPLETED]: [],
  [PrivacyRequestStatus.FAILED]: [PrivacyRequestStatus.PENDING],
  [PrivacyRequestStatus.CANCELLED]: [],
};

export function canTransition(from: PrivacyRequestStatus, to: PrivacyRequestStatus): boolean {
  return ALLOWED_TRANSITIONS[from].includes(to);
}

export function assertTransition(from: PrivacyRequestStatus, to: PrivacyRequestStatus): void {
  if (!canTransition(from, to)) {
    throw new PrivacyInvalidTransitionError(from, to);
  }
}

export function isTerminal(status: PrivacyRequestStatus): boolean {
  return status === PrivacyRequestStatus.COMPLETED || status === PrivacyRequestStatus.CANCELLED;
}
