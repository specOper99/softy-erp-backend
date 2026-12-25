import { plainToInstance } from 'class-transformer';
import { ValidationPipe } from '@nestjs/common';
import { BookingExportFilterDto } from './booking-export-filter.dto';
import { BookingFilterDto } from './booking-filter.dto';

describe('BookingFilterDto', () => {
  it('reads the text "false" in a query string as false', () => {
    // Same option as the global ValidationPipe.
    const parse = (query: object) => plainToInstance(BookingFilterDto, query, { enableImplicitConversion: true });

    expect(parse({ includeDeleted: 'false' }).includeDeleted).toBe(false);
    expect(parse({ includeDeleted: 'true' }).includeDeleted).toBe(true);
  });
});

describe('BookingExportFilterDto', () => {
  it('is accepted by the global validation options, with and without filters', async () => {
    const pipe = new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true });
    const metadata = { type: 'query', metatype: BookingExportFilterDto } as const;

    await expect(pipe.transform({}, metadata)).resolves.toBeInstanceOf(BookingExportFilterDto);
    await expect(pipe.transform({ search: 'sara' }, metadata)).resolves.toMatchObject({ search: 'sara' });
  });
});
