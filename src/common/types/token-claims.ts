import type { Request } from 'express';

/** What the access token says beyond who the user is; set by JwtStrategy once the token is verified. */
export interface RequestWithTokenClaims extends Request {
  tokenClaims?: {
    /** The refresh-token row this access token was issued with; absent on tokens signed before it existed. */
    sessionId?: string;
    /** Set when a platform admin acts as the user. */
    impersonationSessionId?: string;
  };
}
