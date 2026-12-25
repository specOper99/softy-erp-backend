import { Injectable, NestMiddleware } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { NextFunction, Request, Response } from 'express';
import { createHash, timingSafeEqual } from 'node:crypto';
import { isIP } from 'node:net';

const BFF_SECRET_HEADER = 'x-bff-secret';
const BFF_CLIENT_IP_HEADER = 'x-bff-client-ip';

function digest(value: string): Buffer {
  return createHash('sha256').update(value).digest();
}

/**
 * The web app calls this API from its own server, so the socket address is always the web
 * server's. When that server proves itself with BFF_SHARED_SECRET, the visitor's address it
 * reports becomes `req.ip`. From anyone else the headers are dropped unread.
 */
@Injectable()
export class TrustedBffClientMiddleware implements NestMiddleware {
  private readonly expectedSecret: Buffer | null;

  constructor(configService: ConfigService) {
    const secret = configService.get<string>('BFF_SHARED_SECRET');
    this.expectedSecret = secret ? digest(secret) : null;
  }

  use(req: Request, _res: Response, next: NextFunction): void {
    const secret = req.headers[BFF_SECRET_HEADER];
    const clientIp = req.headers[BFF_CLIENT_IP_HEADER];
    delete req.headers[BFF_SECRET_HEADER];
    delete req.headers[BFF_CLIENT_IP_HEADER];

    if (
      this.expectedSecret &&
      typeof secret === 'string' &&
      typeof clientIp === 'string' &&
      isIP(clientIp) !== 0 &&
      timingSafeEqual(digest(secret), this.expectedSecret)
    ) {
      Object.defineProperty(req, 'ip', { value: clientIp, configurable: true, enumerable: true });
      // getClientIp() prefers this header when TRUST_PROXY is on.
      req.headers['x-forwarded-for'] = clientIp;
      delete req.headers['x-real-ip'];
    }
    next();
  }
}
