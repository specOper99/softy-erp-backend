import { subject as tagged } from '@casl/ability';
import { Role } from '../../modules/users/domain/enums/role.enum';
import { AbilityFactory } from './ability.factory';

/** A plain record tagged with its CASL subject, as the ownership guard passes it. */
const subject = (type: string, attributes: Record<string, unknown>): Record<string, unknown> =>
  tagged(type, attributes);

describe('AbilityFactory', () => {
  const factory = new AbilityFactory();
  const baseUser = { id: 'u1', tenantId: 't1' };

  it('grants ADMIN manage on every subject', () => {
    const ability = factory.build({ ...baseUser, role: Role.ADMIN });
    expect(ability.can('delete', 'Webhook')).toBe(true);
    expect(ability.can('manage', 'User')).toBe(true);
  });

  it('grants OPS_MANAGER read on Invoice but not delete', () => {
    const ability = factory.build({ ...baseUser, role: Role.OPS_MANAGER });
    expect(ability.can('read', 'Invoice')).toBe(true);
    expect(ability.can('delete', 'Invoice')).toBe(false);
  });

  it('restricts FIELD_STAFF to read/update Task and read Booking', () => {
    const ability = factory.build({ ...baseUser, role: Role.FIELD_STAFF });
    expect(ability.can('read', subject('Task', { assignedUserId: 'u1', tenantId: 't1' }))).toBe(true);
    expect(ability.can('update', subject('Task', { assignedUserId: 'u1', tenantId: 't1' }))).toBe(true);
    expect(ability.can('delete', 'Task')).toBe(false);
    expect(ability.can('read', subject('Booking', { tenantId: 't1' }))).toBe(true);
    expect(ability.can('update', 'Booking')).toBe(false);
  });

  it('restricts CLIENT to read on Booking and Invoice only', () => {
    const ability = factory.build({ ...baseUser, role: Role.CLIENT });
    expect(ability.can('read', subject('Booking', { tenantId: 't1' }))).toBe(true);
    expect(ability.can('read', subject('Invoice', { tenantId: 't1' }))).toBe(true);
    expect(ability.can('update', 'Booking')).toBe(false);
    expect(ability.can('manage', 'Webhook')).toBe(false);
  });

  it('scopes FIELD_STAFF task updates to assigned user', () => {
    const ability = factory.build({ ...baseUser, role: Role.FIELD_STAFF });
    expect(ability.can('update', subject('Task', { assignedUserId: 'u1', tenantId: 't1' }))).toBe(true);
    expect(ability.can('update', subject('Task', { assignedUserId: 'other', tenantId: 't1' }))).toBe(false);
  });

  it('maps entity names to CASL subjects for shadow comparisons', () => {
    expect(factory.mapResourceType('Invoice')).toBe('Invoice');
    expect(factory.mapResourceType('Profile')).toBe('Profile');
    expect(factory.mapResourceType('UnknownEntity')).toBeNull();
  });

  it('grants OPS_MANAGER read Profile and FIELD_STAFF own profile read', () => {
    const ops = factory.build({ ...baseUser, role: Role.OPS_MANAGER });
    expect(ops.can('read', 'Profile')).toBe(true);
    expect(ops.can('delete', 'Profile')).toBe(false);

    const staff = factory.build({ ...baseUser, role: Role.FIELD_STAFF });
    expect(staff.can('read', subject('Profile', { userId: 'u1', tenantId: 't1' }))).toBe(true);
    expect(staff.can('read', subject('Profile', { userId: 'other', tenantId: 't1' }))).toBe(false);
  });
});
