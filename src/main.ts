// IMPORTANT: Import instrument.ts FIRST for Sentry to work correctly
import 'reflect-metadata';
import './instrument';

import { ClassSerializerInterceptor, Logger, ValidationPipe, VersioningType } from '@nestjs/common';
import { NestFactory, Reflector } from '@nestjs/core';
import { initializeTransactionalContext } from 'typeorm-transactional';
import { AppModule } from './app.module';
import { ApiErrors } from './common/errors/api-errors';
import { initTracing } from './common/telemetry/tracing';
import { corsOriginDelegate, getCorsOriginAllowlist } from './common/utils/cors-origins.util';
import { configureSwagger } from './config/swagger.config';
import { configureQueryParsing } from './config/query-parsing.config';
import { patchTypeOrmMigrationOrdering } from './database/patch-typeorm-migration-order';
import { assertRuntimeSchemaCompatibility } from './database/runtime-schema-validation';

patchTypeOrmMigrationOrdering();

// Initialize OpenTelemetry tracing
initTracing();

// Initialize transactional CLS scope before any DataSource is created.
// Repositories continue to behave as before until services opt in by adding
// `@Transactional()` decorators — this just installs the proxy plumbing.
initializeTransactionalContext();

import type { NestExpressApplication } from '@nestjs/platform-express';
import compression from 'compression';
import express from 'express';
import { DataSource } from 'typeorm';
import { toErrorMessage } from './common/utils/error.util';
import type { ValidationError } from 'class-validator';

const VALIDATION_I18N_KEY_MAP: Record<string, string> = {
  isNotEmpty: 'validation.required',
  isDefined: 'validation.required',
  isNotEmptyObject: 'validation.required',
  isString: 'validation.must_be_string',
  isNumber: 'validation.must_be_number',
  isInt: 'validation.must_be_integer',
  isPositive: 'validation.must_be_positive',
  isNegative: 'validation.must_be_negative',
  min: 'validation.min_value',
  max: 'validation.max_value',
  isBoolean: 'validation.must_be_boolean',
  isDate: 'validation.must_be_date',
  isDateString: 'validation.must_be_date',
  isEmail: 'validation.invalid_email',
  isUrl: 'validation.invalid_url',
  isUUID: 'validation.invalid_uuid',
  isPhoneNumber: 'validation.invalid_phone',
  matches: 'validation.invalid_format',
  minLength: 'validation.min_length',
  maxLength: 'validation.max_length',
  length: 'validation.invalid_length',
  isEnum: 'validation.invalid_choice',
  isArray: 'validation.must_be_array',
  arrayMinSize: 'validation.array_min_size',
  arrayMaxSize: 'validation.array_max_size',
  arrayNotEmpty: 'validation.required',
  isObject: 'validation.must_be_object',
  nestedValidation: 'validation.invalid',
  whitelistValidation: 'validation.invalid',
  isOptional: 'validation.invalid',
};

function mapConstraintToI18nKey(constraint: string): string {
  return VALIDATION_I18N_KEY_MAP[constraint] ?? 'validation.invalid';
}

function validationItemsFromErrors(errors: ValidationError[]): Array<{ property: string; code: string }> {
  return errors.flatMap((error) => {
    if (!error.constraints) return [];
    return Object.keys(error.constraints).map((constraint) => ({
      property: error.property,
      code: mapConstraintToI18nKey(constraint),
    }));
  });
}

function createValidationException(errors: ValidationError[]): never {
  const items = validationItemsFromErrors(errors);
  if (items.length > 0) {
    throw ApiErrors.validation(items);
  }
  throw ApiErrors.badRequest('validation.failed');
}

async function bootstrap() {
  const app = await NestFactory.create<NestExpressApplication>(AppModule, { rawBody: true });

  // Gzip/brotli compress all responses. Place before body parsers so that
  // compression headers are set correctly for all content types.
  app.use(compression());

  // Enforce explicit payload size limits. Express defaults to 100KB but the rawBody
  // option is used for Stripe webhook verification; without an explicit cap, any
  // endpoint can receive arbitrarily large payloads.
  // NOTE: rawBody (used for Stripe signature verification) also inherits the 1 MB
  // cap because NestFactory passes `rawBody: true` which still goes through Express's
  // json parser with the limit set below.
  app.use(express.json({ limit: '1mb' }));
  app.use(express.urlencoded({ extended: true, limit: '1mb' }));

  const isProd = process.env.NODE_ENV === 'production';
  const requiresStrictSchemaValidation = process.env.NODE_ENV === 'production' || process.env.NODE_ENV === 'staging';
  const swaggerEnabled = process.env.ENABLE_SWAGGER === 'true';

  // When behind a reverse proxy (e.g., Kubernetes ingress), enable proxy trust so req.ip is correct.
  // Keep this opt-in to avoid trusting spoofed X-Forwarded-* headers by default.
  if (process.env.TRUST_PROXY === 'true') {
    app.set('trust proxy', 1);
  }

  configureSwagger(app, { isProd, swaggerEnabled });

  // Enable graceful shutdown hooks (SIGTERM, SIGINT)
  app.enableShutdownHooks();

  // Global prefix
  app.setGlobalPrefix('api');

  // API Versioning
  app.enableVersioning({
    type: VersioningType.URI,
    defaultVersion: '1',
  });

  configureQueryParsing(app);

  // Validation pipe with i18n error mapping
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      transform: true,
      forbidNonWhitelisted: true,
      transformOptions: {
        enableImplicitConversion: true,
      },
      // Map every validation error to an i18n translation key and return ALL
      // errors at once so the client can highlight every invalid field in one shot.
      exceptionFactory: createValidationException,
    }),
  );

  // Global exception filters are now registered via APP_FILTER in app.module.ts
  // (allows DI injection for I18nService translation)

  // Global interceptors (sanitize inputs, transform outputs)
  app.useGlobalInterceptors(new ClassSerializerInterceptor(app.get(Reflector)));

  const nodeEnv = process.env.NODE_ENV ?? 'development';
  const requiresOrigins = nodeEnv !== 'development' && nodeEnv !== 'test';

  // getCorsOriginAllowlist throws for any non-dev/non-test environment when CORS_ORIGINS
  // is not configured — this covers staging, preview, and production alike.
  const allowlist = getCorsOriginAllowlist({
    raw: process.env.CORS_ORIGINS,
    requiresOrigins,
    devFallback: ['http://localhost:3000', 'http://localhost:4200', 'http://localhost:5173'],
  });

  app.enableCors({
    origin: corsOriginDelegate(allowlist),
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'X-Correlation-ID', 'x-client-token', 'Accept-Language'],
    exposedHeaders: ['Retry-After', 'X-Correlation-ID'],
  });

  const logger = new Logger('Bootstrap');

  // Check for pending database migrations at startup.
  // Booting against a stale schema produces confusing DB errors at runtime instead
  // of a clear startup failure. In production and staging we throw; in other environments we warn.
  try {
    const dataSource = app.get(DataSource);
    const pending = await dataSource.showMigrations();
    if (pending) {
      const message =
        'PENDING DATABASE MIGRATIONS DETECTED. Run migrations before serving traffic to avoid schema mismatch errors.';
      if (requiresStrictSchemaValidation) {
        throw new Error(message);
      } else {
        logger.warn(message);
      }
    }

    await assertRuntimeSchemaCompatibility(dataSource);
  } catch (error) {
    if (requiresStrictSchemaValidation) {
      logger.error(
        `Schema validation failed in ${nodeEnv}: ${toErrorMessage(error)}. Run migrations and verify enum labels before serving traffic.`,
      );
      throw error;
    }
    logger.warn(`Migration check failed (non-fatal in non-prod): ${toErrorMessage(error)}`);
  }

  const port = process.env.PORT || 3000;
  await app.listen(port);

  logger.log(`Server running on http://localhost:${port}`);
  logger.log(`API Base: http://localhost:${port}/api/v1`);
  if (swaggerEnabled) {
    logger.log(`Swagger: http://localhost:${port}/api/docs`);
  }
}
void bootstrap();
