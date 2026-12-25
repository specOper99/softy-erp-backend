export class BookingUpdatedEvent {
  constructor(
    public readonly bookingId: string,
    public readonly tenantId: string,
    public readonly changes: Record<string, unknown>,
    public readonly updatedAt: Date,
  ) {}
}
