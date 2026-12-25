export enum NotificationType {
  BOOKING_CREATED = 'BOOKING_CREATED',
  BOOKING_UPDATED = 'BOOKING_UPDATED',
  BOOKING_CANCELLED = 'BOOKING_CANCELLED',
  BOOKING_COMPLETED = 'BOOKING_COMPLETED',
  TASK_ASSIGNED = 'TASK_ASSIGNED',
  TASK_COMPLETED = 'TASK_COMPLETED',
  PAYMENT_RECEIVED = 'PAYMENT_RECEIVED',
  SYSTEM_ALERT = 'SYSTEM_ALERT',
}

export enum NotificationFrequency {
  IMMEDIATE = 'IMMEDIATE',
  /** No digest job exists: stored rows may still hold it, but mail goes out at once. Not offered to clients. */
  DAILY_DIGEST = 'DAILY_DIGEST',
  NONE = 'NONE',
}

export const OFFERED_FREQUENCIES = [NotificationFrequency.IMMEDIATE, NotificationFrequency.NONE];
