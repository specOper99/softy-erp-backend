import type { ConfigService } from '@nestjs/config';
import type { Request, Response } from 'express';
import { TrustedBffClientMiddleware } from './trusted-bff-client.middleware';

const SECRET = 'bff-secret-used-only-in-this-test-file';

function run(configured: string | undefined, headers: Record<string, string>): Request {
  const middleware = new TrustedBffClientMiddleware({ get: () => configured } as unknown as ConfigService);
  const req = { ip: '10.0.0.5', headers } as unknown as Request;
  const next = jest.fn();
  middleware.use(req, {} as Response, next);
  expect(next).toHaveBeenCalledTimes(1);
  return req;
}

describe('TrustedBffClientMiddleware', () => {
  it('uses the visitor IP reported by the BFF', () => {
    const req = run(SECRET, { 'x-bff-secret': SECRET, 'x-bff-client-ip': '203.0.113.9', 'x-forwarded-for': '1.1.1.1' });
    expect(req.ip).toBe('203.0.113.9');
    expect(req.headers['x-forwarded-for']).toBe('203.0.113.9');
    expect(req.headers['x-bff-secret']).toBeUndefined();
  });

  it.each([
    ['a wrong secret', SECRET, { 'x-bff-secret': 'nope', 'x-bff-client-ip': '203.0.113.9' }],
    ['no secret header', SECRET, { 'x-bff-client-ip': '203.0.113.9' }],
    ['no configured secret', undefined, { 'x-bff-secret': '', 'x-bff-client-ip': '203.0.113.9' }],
    ['a malformed address', SECRET, { 'x-bff-secret': SECRET, 'x-bff-client-ip': 'not-an-ip' }],
  ])('ignores the reported IP with %s', (_name, configured, headers) => {
    const req = run(configured, headers);
    expect(req.ip).toBe('10.0.0.5');
    expect(req.headers['x-bff-client-ip']).toBeUndefined();
  });
});
