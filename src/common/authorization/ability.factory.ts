import { AbilityBuilder, createMongoAbility, subject, type MongoAbility } from '@casl/ability';
import { Injectable } from '@nestjs/common';
import type { AppAction, AppSubject } from '@softy/authz-core';
import { httpMethodToAction } from '@softy/authz-core';
import { Role } from '../../modules/users/domain/enums/role.enum';

export type { AppAction, AppSubject };
export { httpMethodToAction };

export type AppAbility = MongoAbility<[AppAction, AppSubject | Record<string, unknown>]>;

export interface AbilitySubject {
  id: string;
  role: Role;
  tenantId: string;
  clientId?: string;
}

const ENTITY_TO_SUBJECT: Record<string, AppSubject> = {
  Booking: 'Booking',
  Client: 'Client',
  Invoice: 'Invoice',
  Payroll: 'Payroll',
  Profile: 'Profile',
  Task: 'Task',
  User: 'User',
  Webhook: 'Webhook',
};

@Injectable()
export class AbilityFactory {
  /** Maps TypeORM entity names used by ResourceOwnershipGuard to CASL subjects. */
  mapResourceType(resourceType: string): AppSubject | null {
    return ENTITY_TO_SUBJECT[resourceType] ?? null;
  }

  build(user: AbilitySubject): AppAbility {
    const { can, build } = new AbilityBuilder<AppAbility>(createMongoAbility);
    const { tenantId } = user;

    switch (user.role) {
      case Role.ADMIN:
        can('manage', 'all');
        break;
      case Role.OPS_MANAGER:
        can('manage', 'Booking', { tenantId });
        can('manage', 'Client', { tenantId });
        can('manage', 'Task', { tenantId });
        can('read', 'Profile', { tenantId });
        can('read', 'Invoice', { tenantId });
        can('read', 'Payroll', { tenantId });
        can('read', 'User', { tenantId });
        break;
      case Role.FIELD_STAFF:
        can('read', 'Task', { assignedUserId: user.id, tenantId });
        can('update', 'Task', { assignedUserId: user.id, tenantId });
        can('read', 'Booking', { tenantId });
        can('read', 'Profile', { userId: user.id, tenantId });
        break;
      case Role.CLIENT: {
        const clientConditions = user.clientId ? { clientId: user.clientId, tenantId } : { tenantId };
        can('read', 'Booking', clientConditions);
        can('read', 'Invoice', clientConditions);
        break;
      }
    }

    return build();
  }

  canReadResource(ability: AppAbility, resourceType: AppSubject, instance: Record<string, unknown>): boolean {
    return ability.can('read', subject(resourceType, instance));
  }

  /**
   * Role-level shadow check: whether CASL would allow the action/subject for this user.
   * Used by RolesGuard shadow mode — does not change allow/deny.
   */
  roleAllows(user: AbilitySubject, action: AppAction, appSubject: AppSubject): boolean {
    const ability = this.build(user);
    return ability.can(action, appSubject);
  }
}
