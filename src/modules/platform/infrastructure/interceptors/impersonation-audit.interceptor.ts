import { CallHandler, ExecutionContext, Injectable, NestInterceptor } from '@nestjs/common';
import type { Observable } from 'rxjs';
import type { RequestWithTokenClaims } from '../../../../common/types/token-claims';
import { ImpersonationService } from '../../application/impersonation.service';

const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * Records every change a platform admin attempts while acting as a tenant user. Global, so no endpoint
 * can be forgotten. It is written before the handler runs: a change that cannot be recorded is not made.
 */
@Injectable()
export class ImpersonationAuditInterceptor implements NestInterceptor {
  constructor(private readonly impersonationService: ImpersonationService) {}

  async intercept(context: ExecutionContext, next: CallHandler): Promise<Observable<unknown>> {
    if (context.getType() === 'http') {
      const request = context.switchToHttp().getRequest<RequestWithTokenClaims>();
      const sessionId = request.tokenClaims?.impersonationSessionId;
      if (sessionId && !READ_METHODS.has(request.method)) {
        const action = `${context.getClass().name}.${context.getHandler().name}`;
        // The path only: a query string may carry personal data.
        const [endpoint = ''] = request.originalUrl.split('?');
        await this.impersonationService.logAction(sessionId, action, endpoint, request.method);
      }
    }
    return next.handle();
  }
}
