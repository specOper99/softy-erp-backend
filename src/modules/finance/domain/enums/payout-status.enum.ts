export enum PayoutStatus {
  PENDING = 'PENDING',
  PROCESSING = 'PROCESSING',
  /** Manual bank intent accepted; waiting for ops to confirm transfer + bank ref. */
  AWAITING_TRANSFER = 'AWAITING_TRANSFER',
  COMPLETED = 'COMPLETED',
  FAILED = 'FAILED',
  CANCELLED = 'CANCELLED',
}
