import { AbilityFactory } from '../../src/common/authorization/ability.factory';
import { Role } from '../../src/modules/users/domain/enums/role.enum';

/**
 * Role-flow harness: CASL AbilityFactory decisions must match intended @Roles matrix
 * for clients / bookings / tasks / HR profiles / finance subjects.
 */
describe('CASL role-flow harness (security)', () => {
  const factory = new AbilityFactory();
  const tenantId = 'tenant-1';

  const admin = factory.build({ id: 'a1', role: Role.ADMIN, tenantId });
  const ops = factory.build({ id: 'o1', role: Role.OPS_MANAGER, tenantId });
  const staff = factory.build({ id: 's1', role: Role.FIELD_STAFF, tenantId });
  const client = factory.build({ id: 'c1', role: Role.CLIENT, tenantId, clientId: 'client-1' });

  it('ADMIN manages clients, bookings, tasks, profiles, finance', () => {
    expect(admin.can('delete', 'Client')).toBe(true);
    expect(admin.can('delete', 'Booking')).toBe(true);
    expect(admin.can('manage', 'Task')).toBe(true);
    expect(admin.can('manage', 'Profile')).toBe(true);
    expect(admin.can('manage', 'Invoice')).toBe(true);
    expect(admin.can('manage', 'Payroll')).toBe(true);
  });

  it('OPS_MANAGER manages clients/bookings/tasks but not delete Invoice/Payroll', () => {
    expect(ops.can('create', 'Client')).toBe(true);
    expect(ops.can('manage', 'Booking')).toBe(true);
    expect(ops.can('manage', 'Task')).toBe(true);
    expect(ops.can('read', 'Profile')).toBe(true);
    expect(ops.can('delete', 'Profile')).toBe(false);
    expect(ops.can('read', 'Invoice')).toBe(true);
    expect(ops.can('delete', 'Invoice')).toBe(false);
    expect(ops.can('read', 'Payroll')).toBe(true);
    expect(ops.can('manage', 'Payroll')).toBe(false);
  });

  it('FIELD_STAFF limited to assigned tasks and booking read', () => {
    expect(staff.can('read', 'Booking')).toBe(true);
    expect(staff.can('delete', 'Booking')).toBe(false);
    expect(staff.can('delete', 'Client')).toBe(false);
    expect(staff.can('update', 'Task')).toBe(false); // needs instance conditions
  });

  it('CLIENT reads own booking/invoice subjects only', () => {
    expect(client.can('read', 'Booking')).toBe(true);
    expect(client.can('read', 'Invoice')).toBe(true);
    expect(client.can('delete', 'Client')).toBe(false);
    expect(client.can('manage', 'Webhook')).toBe(false);
  });

  it('maps Profile entity for shadow resource ownership', () => {
    expect(factory.mapResourceType('Profile')).toBe('Profile');
    expect(factory.mapResourceType('Unknown')).toBeNull();
  });
});
