import { PrivacyRequestStatus } from './entities/privacy-request.entity';
import { PrivacyInvalidTransitionError } from './errors/privacy-invalid-transition.error';
import { assertTransition, canTransition, isTerminal } from './privacy-request.state-machine';

describe('privacy-request state machine', () => {
  it('allows pending → processing / cancelled', () => {
    expect(canTransition(PrivacyRequestStatus.PENDING, PrivacyRequestStatus.PROCESSING)).toBe(true);
    expect(canTransition(PrivacyRequestStatus.PENDING, PrivacyRequestStatus.CANCELLED)).toBe(true);
    expect(canTransition(PrivacyRequestStatus.PENDING, PrivacyRequestStatus.COMPLETED)).toBe(false);
  });

  it('allows processing → completed / failed / cancelled', () => {
    expect(canTransition(PrivacyRequestStatus.PROCESSING, PrivacyRequestStatus.COMPLETED)).toBe(true);
    expect(canTransition(PrivacyRequestStatus.PROCESSING, PrivacyRequestStatus.FAILED)).toBe(true);
    expect(canTransition(PrivacyRequestStatus.PROCESSING, PrivacyRequestStatus.CANCELLED)).toBe(true);
  });

  it('treats completed and cancelled as terminal', () => {
    expect(isTerminal(PrivacyRequestStatus.COMPLETED)).toBe(true);
    expect(isTerminal(PrivacyRequestStatus.CANCELLED)).toBe(true);
    expect(isTerminal(PrivacyRequestStatus.PENDING)).toBe(false);
  });

  it('assertTransition throws on illegal move', () => {
    expect(() => assertTransition(PrivacyRequestStatus.COMPLETED, PrivacyRequestStatus.PENDING)).toThrow(
      PrivacyInvalidTransitionError,
    );
  });
});
