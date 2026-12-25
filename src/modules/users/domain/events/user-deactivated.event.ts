export class UserDeactivatedEvent {
  constructor(
    public readonly userId: string,
    public readonly tenantId: string,
  ) {}
}
