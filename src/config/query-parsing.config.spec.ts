import { Controller, Get, Query, ValidationPipe } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { IsBoolean, IsOptional, IsString } from 'class-validator';
import type { Server } from 'node:http';
import request from 'supertest';
import { BookingFilterDto } from '../modules/bookings/api/dto/booking-filter.dto';
import { UserFilterDto } from '../modules/users/api/dto/user.dto';
import { configureQueryParsing } from './query-parsing.config';

class PlainFlagDto {
  @IsOptional()
  @IsBoolean()
  includeDeleted?: boolean;

  @IsOptional()
  @IsString()
  search?: string;
}

@Controller()
class EchoController {
  @Get('bookings')
  bookings(@Query() query: BookingFilterDto) {
    return { status: query.status };
  }

  @Get('users')
  users(@Query() query: UserFilterDto) {
    return { isActive: query.isActive };
  }

  @Get('plain')
  plain(@Query() query: PlainFlagDto) {
    return query;
  }
}

describe('query string parsing', () => {
  let app: NestExpressApplication;
  const get = async (path: string) => {
    const response = await request(app.getHttpServer() as Server).get(path);
    return { status: response.status, body: response.body as unknown };
  };

  beforeAll(async () => {
    const module = await Test.createTestingModule({ controllers: [EchoController] }).compile();
    app = module.createNestApplication<NestExpressApplication>();
    configureQueryParsing(app);
    // Same options as main.ts.
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        transform: true,
        forbidNonWhitelisted: true,
        transformOptions: { enableImplicitConversion: true },
      }),
    );
    await app.init();
  });

  afterAll(async () => app.close());

  it('accepts the status[] list the bookings page sends', async () => {
    await expect(get('/bookings?status[]=CONFIRMED&status[]=DRAFT')).resolves.toEqual({
      status: 200,
      body: { status: ['CONFIRMED', 'DRAFT'] },
    });
    await expect(get('/bookings?status[]=CONFIRMED')).resolves.toMatchObject({ body: { status: ['CONFIRMED'] } });
  });

  it.each([
    ['false', false],
    ['0', false],
    ['true', true],
    ['1', true],
  ])('reads a boolean filter of %s as %s', async (text, expected) => {
    await expect(get(`/plain?includeDeleted=${text}`)).resolves.toEqual({
      status: 200,
      body: { includeDeleted: expected },
    });
    await expect(get(`/users?isActive=${text}`)).resolves.toEqual({ status: 200, body: { isActive: expected } });
  });

  it('leaves text filters and missing flags alone', async () => {
    await expect(get('/plain?search=false')).resolves.toEqual({ status: 200, body: { search: 'false' } });
    await expect(get('/users')).resolves.toEqual({ status: 200, body: {} });
  });

  it('still refuses unknown parameters', async () => {
    await expect(get('/plain?unknown=1')).resolves.toMatchObject({ status: 400 });
  });
});
