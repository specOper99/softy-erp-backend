import { CacheModule } from '@nestjs/cache-manager';
import { ConflictException } from '@nestjs/common';
import type { CallHandler, ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { TestingModule } from '@nestjs/testing';
import { Test } from '@nestjs/testing';
import { delay, lastValueFrom, of, throwError } from 'rxjs';
import { MemoryCacheStore } from '../cache/cache-store';
import { CacheUtilsService } from '../cache/cache-utils.service';
import { TenantContextService } from '../services/tenant-context.service';
import { IDEMPOTENCY_HEADER, IdempotencyInterceptor } from './idempotency.interceptor';

describe('IdempotencyInterceptor', () => {
  let interceptor: IdempotencyInterceptor;
  let reflector: { get: jest.Mock };
  let cacheUtils: { get: jest.Mock; set: jest.Mock; del: jest.Mock; increment: jest.Mock };

  const idempotencyKey = 'a-valid-key-123456';

  const mockRequest = {
    headers: { [IDEMPOTENCY_HEADER]: idempotencyKey },
  };

  const mockExecutionContext = {
    getHandler: jest.fn(),
    switchToHttp: jest.fn().mockReturnValue({
      getRequest: () => mockRequest,
    }),
  } as unknown as ExecutionContext;

  beforeEach(async () => {
    reflector = { get: jest.fn() };
    cacheUtils = {
      get: jest.fn().mockResolvedValue(null),
      set: jest.fn().mockResolvedValue(undefined),
      del: jest.fn().mockResolvedValue(undefined),
      increment: jest.fn().mockResolvedValue(1),
    };

    jest.spyOn(TenantContextService, 'getTenantIdOrThrow').mockReturnValue('tenant-1');

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        IdempotencyInterceptor,
        { provide: Reflector, useValue: reflector },
        { provide: CacheUtilsService, useValue: cacheUtils },
      ],
    }).compile();

    interceptor = module.get(IdempotencyInterceptor);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('passes through when route is not idempotent', async () => {
    reflector.get.mockReturnValue(undefined);
    const handler: CallHandler = { handle: () => of({ ok: true }) };

    const result = await interceptor.intercept(mockExecutionContext, handler);
    await expect(lastValueFrom(result)).resolves.toEqual({ ok: true });
    expect(cacheUtils.get).not.toHaveBeenCalled();
  });

  it('returns cached body for duplicate idempotency key', async () => {
    reflector.get.mockReturnValue({ ttl: 60_000 });
    cacheUtils.get.mockResolvedValueOnce({
      status: 200,
      body: { id: 'cached-1' },
      cachedAt: Date.now(),
    });
    const handler: CallHandler = { handle: () => of({ id: 'fresh' }) };

    const result = await interceptor.intercept(mockExecutionContext, handler);
    await expect(lastValueFrom(result)).resolves.toEqual({ id: 'cached-1' });
    expect(handler.handle).toBeDefined();
  });

  it('caches successful response for new idempotency key', async () => {
    reflector.get.mockReturnValue({ ttl: 60_000 });
    const handler: CallHandler = { handle: () => of({ id: 'new-1' }) };

    const result = await interceptor.intercept(mockExecutionContext, handler);
    await expect(lastValueFrom(result)).resolves.toEqual({ id: 'new-1' });
    expect(cacheUtils.set).toHaveBeenCalledWith(
      `idempotency:tenant-1:${idempotencyKey}`,
      expect.objectContaining({ body: { id: 'new-1' } }),
      60_000,
    );
  });

  it('throws when required idempotency key is missing', async () => {
    reflector.get.mockReturnValue({ required: true });
    const requestWithoutKey = { headers: {} };
    const context = {
      getHandler: jest.fn(),
      switchToHttp: jest.fn().mockReturnValue({
        getRequest: () => requestWithoutKey,
      }),
    } as unknown as ExecutionContext;
    const handler: CallHandler = { handle: () => of({ ok: true }) };

    await expect(interceptor.intercept(context, handler)).rejects.toBeInstanceOf(ConflictException);
  });

  it('clears the claim when handler fails', async () => {
    reflector.get.mockReturnValue({ ttl: 60_000 });
    const handler: CallHandler = {
      handle: () => throwError(() => new Error('boom')),
    };

    const result = await interceptor.intercept(mockExecutionContext, handler);
    await expect(lastValueFrom(result)).rejects.toThrow('boom');
    expect(cacheUtils.del).toHaveBeenCalledWith(`idempotency:tenant-1:${idempotencyKey}:claim`);
  });

  describe('with a real store', () => {
    const run = async (handle: CallHandler['handle']) =>
      lastValueFrom(await interceptor.intercept(mockExecutionContext, { handle }));

    beforeEach(async () => {
      const module = await Test.createTestingModule({
        imports: [CacheModule.register({ stores: [new MemoryCacheStore()] })],
        providers: [CacheUtilsService],
      }).compile();
      interceptor = new IdempotencyInterceptor(reflector as unknown as Reflector, module.get(CacheUtilsService));
      reflector.get.mockReturnValue({ ttl: 60_000 });
    });

    it('lets one of several simultaneous requests through and answers the others 409', async () => {
      const handle = jest.fn(() => of({ id: 'tx-1' }).pipe(delay(20)));

      const results = await Promise.allSettled([run(handle), run(handle), run(handle)]);

      expect(handle).toHaveBeenCalledTimes(1);
      expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
      for (const result of results.filter((entry) => entry.status === 'rejected')) {
        expect(result.reason).toMatchObject({ status: 409, message: 'operations.request_processing' });
      }
      await expect(run(handle)).resolves.toEqual({ id: 'tx-1' });
      expect(handle).toHaveBeenCalledTimes(1);
    });

    it('frees the key after a failure', async () => {
      await expect(run(() => throwError(() => new Error('boom')))).rejects.toThrow('boom');
      await expect(run(() => of({ id: 'tx-2' }))).resolves.toEqual({ id: 'tx-2' });
    });
  });
});
