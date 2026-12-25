export class BookingCompletedEvent {
  constructor(
    public readonly bookingId: string,
    public readonly tenantId: string,
    public readonly completedAt: Date,
  ) {}
}
