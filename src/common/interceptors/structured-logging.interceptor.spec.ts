import type { CallHandler, ExecutionContext } from '@nestjs/common';
import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { TestingModule } from '@nestjs/testing';
import { Test } from '@nestjs/testing';
import { firstValueFrom, of, throwError } from 'rxjs';
import { TenantContextService } from '../services/tenant-context.service';
import { StructuredLoggingInterceptor } from './structured-logging.interceptor';

describe('StructuredLoggingInterceptor', () => {
  let interceptor: StructuredLoggingInterceptor;

  const mockRequest = {
    method: 'GET',
    url: '/api/v1/test',
    headers: {
      'x-correlation-id': 'test-correlation-id',
      'user-agent': 'Jest Test Agent',
    },
    ip: '127.0.0.1',
    socket: { remoteAddress: '127.0.0.1' },
    user: { sub: 'user-123' },
  };

  const mockResponse = {
    statusCode: 200,
  };

  const mockExecutionContext = {
    switchToHttp: jest.fn().mockReturnValue({
      getRequest: () => mockRequest,
      getResponse: () => mockResponse,
    }),
  } as unknown as ExecutionContext;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        StructuredLoggingInterceptor,
        {
          provide: ConfigService,
          useValue: {
            get: jest.fn().mockReturnValue('false'),
          },
        },
      ],
    }).compile();

    interceptor = module.get<StructuredLoggingInterceptor>(StructuredLoggingInterceptor);

    jest.spyOn(TenantContextService, 'getTenantId').mockReturnValue('tenant-123');
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('should be defined', () => {
    expect(interceptor).toBeDefined();
  });

  describe('intercept', () => {
    function httpContext(request: object): ExecutionContext {
      return {
        switchToHttp: jest.fn().mockReturnValue({
          getRequest: () => request,
          getResponse: () => mockResponse,
        }),
      } as unknown as ExecutionContext;
    }

    it('should log successful request', async () => {
      const logSpy = jest.spyOn(Logger.prototype, 'log').mockImplementation();
      const mockCallHandler: CallHandler = {
        handle: () => of({ data: 'test' }),
      };

      await expect(firstValueFrom(interceptor.intercept(mockExecutionContext, mockCallHandler))).resolves.toEqual({
        data: 'test',
      });
      expect(logSpy).toHaveBeenCalled();
    });

    it('should log error request', async () => {
      const errorSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation();
      const error = new Error('Test error');
      const mockCallHandler: CallHandler = {
        handle: () => throwError(() => error),
      };

      await expect(firstValueFrom(interceptor.intercept(mockExecutionContext, mockCallHandler))).rejects.toThrow(
        'Test error',
      );
      expect(errorSpy).toHaveBeenCalled();
    });

    it('should handle array correlation id header', async () => {
      const logSpy = jest.spyOn(Logger.prototype, 'log').mockImplementation();
      const requestWithArrayHeader = {
        ...mockRequest,
        headers: {
          ...mockRequest.headers,
          'x-correlation-id': ['id1', 'id2'],
        },
      };
      const mockCallHandler: CallHandler = {
        handle: () => of({ data: 'test' }),
      };

      await expect(
        firstValueFrom(interceptor.intercept(httpContext(requestWithArrayHeader), mockCallHandler)),
      ).resolves.toEqual({ data: 'test' });
      expect(logSpy).toHaveBeenCalled();
      const payload = String(logSpy.mock.calls[0]?.[0] ?? '');
      expect(payload).toContain('id1');
    });

    it('should handle missing user', async () => {
      const logSpy = jest.spyOn(Logger.prototype, 'log').mockImplementation();
      const requestWithoutUser = {
        ...mockRequest,
        user: undefined,
      };
      const mockCallHandler: CallHandler = {
        handle: () => of({ data: 'test' }),
      };

      await expect(
        firstValueFrom(interceptor.intercept(httpContext(requestWithoutUser), mockCallHandler)),
      ).resolves.toEqual({ data: 'test' });
      expect(logSpy).toHaveBeenCalled();
      const payload = String(logSpy.mock.calls[0]?.[0] ?? '');
      expect(payload).not.toContain('"userId"');
    });

    it('should handle x-forwarded-for header', async () => {
      const logSpy = jest.spyOn(Logger.prototype, 'log').mockImplementation();
      const requestWithForwardedFor = {
        ...mockRequest,
        headers: {
          ...mockRequest.headers,
          'x-forwarded-for': '192.168.1.1, 10.0.0.1',
        },
      };
      const mockCallHandler: CallHandler = {
        handle: () => of({ data: 'test' }),
      };

      await expect(
        firstValueFrom(interceptor.intercept(httpContext(requestWithForwardedFor), mockCallHandler)),
      ).resolves.toEqual({ data: 'test' });
      expect(logSpy).toHaveBeenCalled();
    });

    it('should handle non-Error exceptions', async () => {
      const errorSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation();
      const mockCallHandler: CallHandler = {
        handle: () => throwError(() => 'String error'),
      };

      await expect(firstValueFrom(interceptor.intercept(mockExecutionContext, mockCallHandler))).rejects.toBe(
        'String error',
      );
      expect(errorSpy).toHaveBeenCalled();
      const payload = String(errorSpy.mock.calls[0]?.[0] ?? '');
      expect(payload).toContain('String error');
    });

    it('should handle error with status property', async () => {
      const errorSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation();
      const errorWithStatus = { status: 400, message: 'Bad request' };
      const mockCallHandler: CallHandler = {
        handle: () => throwError(() => errorWithStatus),
      };

      await expect(firstValueFrom(interceptor.intercept(mockExecutionContext, mockCallHandler))).rejects.toEqual(
        errorWithStatus,
      );
      expect(errorSpy).toHaveBeenCalled();
      const payload = String(errorSpy.mock.calls[0]?.[0] ?? '');
      expect(payload).toContain('"statusCode":400');
    });
  });
});
