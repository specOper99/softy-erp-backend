import type { Reflector } from '@nestjs/core';
import type { ExecutionContext } from '@nestjs/common';
import { AbilityFactory } from '../../src/common/authorization/ability.factory';
import { CHECK_ABILITY_KEY } from '../../src/common/authorization/check-ability.decorator';
import type { CaslShadowMetric } from '../../src/common/authorization/casl-shadow.metric';
import { ROLES_KEY } from '../../src/common/decorators/roles.decorator';
import { RolesGuard } from '../../src/common/guards/roles.guard';
import { Role } from '../../src/modules/users/domain/enums/role.enum';

describe('RolesGuard CASL shadow (security)', () => {
  function createContext(user: { id: string; role: Role; tenantId: string }, method = 'DELETE'): ExecutionContext {
    return {
      switchToHttp: () => ({
        getRequest: () => ({
          user,
          method,
          path: '/clients/:id',
          route: { path: '/clients/:id' },
        }),
      }),
      getHandler: () => ({}),
      getClass: () => ({}),
    } as unknown as ExecutionContext;
  }

  it('records authz_shadow_mismatch when @Roles allow but CASL denies', () => {
    const recordRouteMismatch = jest.fn();
    const reflector = {
      getAllAndOverride: jest.fn((key: string) => {
        if (key === ROLES_KEY) return [Role.ADMIN, Role.OPS_MANAGER];
        if (key === CHECK_ABILITY_KEY) return { action: 'delete', subject: 'Client' };
        return undefined;
      }),
    } as unknown as Reflector;

    const guard = new RolesGuard(reflector, new AbilityFactory(), {
      recordRouteMismatch,
      recordDisagreement: jest.fn(),
    } as unknown as CaslShadowMetric);

    // OPS_MANAGER is in @Roles for this hypothetical, but CASL OPS cannot delete Client
    // (manage Client allows delete actually for OPS - manage includes all actions)
    // Use FIELD_STAFF in roles incorrectly to force mismatch: Roles allow staff, CASL denies delete Client
    (reflector.getAllAndOverride as jest.Mock).mockImplementation((key: string) => {
      if (key === ROLES_KEY) return [Role.FIELD_STAFF, Role.ADMIN];
      if (key === CHECK_ABILITY_KEY) return { action: 'delete', subject: 'Client' };
      return undefined;
    });

    const allowed = guard.canActivate(createContext({ id: 's1', role: Role.FIELD_STAFF, tenantId: 't1' }));

    expect(allowed).toBe(true); // legacy @Roles still authoritative in shadow mode
    expect(recordRouteMismatch).toHaveBeenCalledWith(
      expect.objectContaining({
        role: Role.FIELD_STAFF,
        decision_legacy: 'allow',
        decision_casl: 'deny',
      }),
    );
  });

  it('does not change deny when CASL would allow but roles deny (shadow only)', () => {
    const recordRouteMismatch = jest.fn();
    const reflector = {
      getAllAndOverride: jest.fn((key: string) => {
        if (key === ROLES_KEY) return [Role.ADMIN];
        if (key === CHECK_ABILITY_KEY) return { action: 'read', subject: 'Client' };
        return undefined;
      }),
    } as unknown as Reflector;

    const guard = new RolesGuard(reflector, new AbilityFactory(), {
      recordRouteMismatch,
      recordDisagreement: jest.fn(),
    } as unknown as CaslShadowMetric);

    const allowed = guard.canActivate(createContext({ id: 'o1', role: Role.OPS_MANAGER, tenantId: 't1' }, 'GET'));

    expect(allowed).toBe(false);
    expect(recordRouteMismatch).toHaveBeenCalledWith(
      expect.objectContaining({
        role: Role.OPS_MANAGER,
        decision_legacy: 'deny',
        decision_casl: 'allow',
      }),
    );
  });
});
