import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PassportStrategy } from '@nestjs/passport';
import { ExtractJwt, Strategy } from 'passport-jwt';
import { getAllowedJwtAlgorithm } from '../../../../common/utils/jwt-algorithm.util';
import { AuthService } from '../../application/auth.service';
import { TokenPayload } from '../../application/token.service';

import type { RequestWithTokenClaims } from '../../../../common/types/token-claims';
import { TokenBlacklistService } from '../../application/token-blacklist.service';
import { RuntimeFailure } from '../../../../common/errors/runtime-failure';
import { getRequestContext } from '../../../../common/logger/request-context';

@Injectable()
export class JwtStrategy extends PassportStrategy(Strategy) {
  constructor(
    configService: ConfigService,
    private readonly authService: AuthService,
    private readonly tokenBlacklistService: TokenBlacklistService,
  ) {
    const algorithm = getAllowedJwtAlgorithm(configService);

    const secretOrKey = (() => {
      if (algorithm === 'RS256') {
        const publicKey = configService.get<string>('JWT_PUBLIC_KEY');
        if (!publicKey) {
          throw new RuntimeFailure('JWT_PUBLIC_KEY is required when JWT_ALLOWED_ALGORITHMS includes RS256');
        }
        return publicKey;
      }

      const hsSecret = configService.get<string>('auth.jwtSecret');
      if (!hsSecret) {
        throw new RuntimeFailure('JWT_SECRET is not defined');
      }
      return hsSecret;
    })();

    super({
      jwtFromRequest: ExtractJwt.fromAuthHeaderAsBearerToken(),
      ignoreExpiration: false,
      secretOrKey,
      algorithms: [algorithm],
      passReqToCallback: true,
    });
  }

  async validate(req: RequestWithTokenClaims, payload: TokenPayload) {
    const token = ExtractJwt.fromAuthHeaderAsBearerToken()(req);
    if (token) {
      const isBlacklisted = await this.tokenBlacklistService.isBlacklisted(token);
      if (isBlacklisted) {
        return null; // Reject request
      }
    }
    const user = await this.authService.validateUser(payload);
    const context = getRequestContext();
    if (context) context.impersonationSessionId = payload.impersonationSessionId;
    req.tokenClaims = { sessionId: payload.sid, impersonationSessionId: payload.impersonationSessionId };
    return user;
  }
}
