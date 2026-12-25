import { plainToInstance } from 'class-transformer';
import { PackageFilterDto } from './package-filter.dto';

describe('PackageFilterDto', () => {
  it('reads the text "false" in a query string as false', () => {
    // Same option as the global ValidationPipe.
    const parse = (query: object) => plainToInstance(PackageFilterDto, query, { enableImplicitConversion: true });

    expect(parse({ isActive: 'false' }).isActive).toBe(false);
    expect(parse({ isActive: 'true' }).isActive).toBe(true);
  });
});
