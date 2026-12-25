export class TaskAssignedEvent {
  constructor(
    public readonly taskId: string,
    public readonly tenantId: string,
    public readonly employeeName: string,
    public readonly employeeEmail: string,
    public readonly processingTypeName: string,
    public readonly clientName: string,
    public readonly eventDate: Date,
    public readonly commission: number,
  ) {}
}
