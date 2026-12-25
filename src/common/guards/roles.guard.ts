import { CanActivate, ExecutionContext, Injectable, Logger, Optional, UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Request } from 'express';
import { User } from '../../modules/users/domain/entities/user.entity';
import { Role } from '../../modules/users/domain/enums/role.enum';
import { AbilityFactory, httpMethodToAction } from '../authorization/ability.factory';
import { CHECK_ABILITY_KEY, type CheckAbilityMetadata } from '../authorization/check-ability.decorator';
import { CaslShadowMetric } from '../authorization/casl-shadow.metric';
import { ROLES_KEY } from '../decorators/roles.decorator';
import { FlagsService } from '../flags/flags.service';

interface RequestWithUser extends Request {
  user?: User & { clientId?: string };
}

const SAFE_HTTP_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * Feature flag for Phase 5b CASL enforce. When true AND @CheckAbility is present,
 * CASL denial wins. Default false = shadow-only (legacy @Roles remains authoritative).
 */
export const CASL_ENFORCE_FLAG = 'casl_enforce';

@Injectable()
export class RolesGuard implements CanActivate {
  private readonly logger = new Logger(RolesGuard.name);

  constructor(
    private readonly reflector: Reflector,
    @Optional() private readonly abilityFactory?: AbilityFactory,
    @Optional() private readonly caslShadowMetric?: CaslShadowMetric,
    @Optional() private readonly flagsService?: FlagsService,
  ) {}

  canActivate(context: ExecutionContext): boolean {
    const requiredRoles = this.reflector.getAllAndOverride<Role[]>(ROLES_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);

    const request = context.switchToHttp().getRequest<RequestWithUser>();
    const method = (request.method ?? '').toUpperCase();

    if (!requiredRoles) {
      if (method && !SAFE_HTTP_METHODS.has(method)) {
        return false;
      }
      return true;
    }

    const user = request.user;
    if (!user) {
      throw new UnauthorizedException();
    }

    const legacyAllowed = requiredRoles.includes(user.role);
    this.compareCaslShadow(context, request, user, legacyAllowed);

    const checkAbility = this.reflector.getAllAndOverride<CheckAbilityMetadata>(CHECK_ABILITY_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);

    const enforce =
      Boolean(checkAbility) &&
      Boolean(this.abilityFactory) &&
      (this.flagsService?.isEnabled(CASL_ENFORCE_FLAG, { userId: user.id, tenantId: user.tenantId }, false) ?? false);

    if (enforce && checkAbility && this.abilityFactory) {
      return this.abilityFactory.roleAllows(
        {
          id: user.id,
          role: user.role,
          tenantId: user.tenantId,
          clientId: user.clientId,
        },
        checkAbility.action,
        checkAbility.subject,
      );
    }

    return legacyAllowed;
  }

  private compareCaslShadow(
    context: ExecutionContext,
    request: RequestWithUser,
    user: User & { clientId?: string },
    legacyAllowed: boolean,
  ): void {
    if (!this.abilityFactory || !this.caslShadowMetric) {
      return;
    }

    const checkAbility = this.reflector.getAllAndOverride<CheckAbilityMetadata>(CHECK_ABILITY_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (!checkAbility) {
      return;
    }

    const caslAllowed = this.abilityFactory.roleAllows(
      {
        id: user.id,
        role: user.role,
        tenantId: user.tenantId,
        clientId: user.clientId,
      },
      checkAbility.action ?? httpMethodToAction(request.method ?? 'GET'),
      checkAbility.subject,
    );

    if (legacyAllowed === caslAllowed) {
      return;
    }

    const routePathCandidate =
      typeof request.route === 'object' && request.route && 'path' in request.route
        ? (request.route as { path?: unknown }).path
        : undefined;
    const routePath = typeof routePathCandidate === 'string' ? routePathCandidate : request.path;
    const route = `${request.method?.toUpperCase() ?? 'GET'} ${routePath}`;
    this.caslShadowMetric.recordRouteMismatch({
      route,
      role: user.role,
      decision_legacy: legacyAllowed ? 'allow' : 'deny',
      decision_casl: caslAllowed ? 'allow' : 'deny',
    });

    this.logger.warn({
      message: 'CASL/@Roles shadow mismatch',
      route,
      role: user.role,
      action: checkAbility.action,
      subject: checkAbility.subject,
      decision_legacy: legacyAllowed ? 'allow' : 'deny',
      decision_casl: caslAllowed ? 'allow' : 'deny',
    });
  }
}
