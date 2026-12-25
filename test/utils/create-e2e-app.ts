import { ClassSerializerInterceptor, ValidationPipe, VersioningType } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import type { TestingModuleBuilder } from '@nestjs/testing';
import { Test } from '@nestjs/testing';
import { ThrottlerGuard } from '@nestjs/throttler';
import type { ValidationError } from 'class-validator';
import express from 'express';
import { AppModule } from '../../src/app.module';
import { ApiErrors } from '../../src/common/errors/api-errors';
import { configureQueryParsing } from '../../src/config/query-parsing.config';
import { MailService } from '../../src/modules/mail/application/mail.service';

/** Every MailService method as a mock, so no test sends mail and new methods need no change here. */
function createMailMock(): Record<string, jest.Mock> {
  const methods = Object.getOwnPropertyNames(MailService.prototype).filter((name) => name !== 'constructor');
  return Object.fromEntries(methods.map((name) => [name, jest.fn().mockResolvedValue(undefined)]));
}

/** Same shape as main.ts. Its codes per rule are not repeated here, so do not assert on `code`. */
function validationException(errors: ValidationError[]) {
  return ApiErrors.validation(errors.map(({ property }) => ({ property, code: 'validation.invalid' })));
}

/**
 * The application as src/main.ts configures it, on the test database. Keep the two in step.
 * Interceptors and filters that AppModule registers (APP_INTERCEPTOR, APP_FILTER) must not be
 * added again: a second TransformInterceptor wraps every response twice.
 */
export async function createE2eApp(
  customize: (builder: TestingModuleBuilder) => TestingModuleBuilder = (builder) => builder,
): Promise<NestExpressApplication> {
  const builder = Test.createTestingModule({ imports: [AppModule] })
    .overrideGuard(ThrottlerGuard)
    .useValue({ canActivate: () => true })
    .overrideProvider(MailService)
    .useValue(createMailMock());
  const moduleFixture = await customize(builder).compile();

  const app = moduleFixture.createNestApplication<NestExpressApplication>({ rawBody: true });
  app.use(express.json({ limit: '1mb' }));
  app.use(express.urlencoded({ extended: true, limit: '1mb' }));
  app.setGlobalPrefix('api');
  app.enableVersioning({ type: VersioningType.URI, defaultVersion: '1' });
  configureQueryParsing(app);
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      transform: true,
      forbidNonWhitelisted: true,
      transformOptions: { enableImplicitConversion: true },
      exceptionFactory: validationException,
    }),
  );
  app.useGlobalInterceptors(new ClassSerializerInterceptor(app.get(Reflector)));
  return app.init();
}
