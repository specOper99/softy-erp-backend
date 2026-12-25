import * as fs from 'node:fs';
import * as path from 'node:path';

describe('database seed configuration', () => {
  const seedContents = fs.readFileSync(path.join(__dirname, 'seed.ts'), 'utf8');

  it('uses numbered migrations and does not drop schema by default', () => {
    expect(seedContents).toMatch(/SEED_DROP_SCHEMA\s*\?\?\s*'false'/);
    expect(seedContents).toMatch(/migrationsRun:\s*false/);
    expect(seedContents).toMatch(/migrations:\s*\[\s*join\(__dirname,\s*'migrations',\s*'\[0-9\]\*\.\{ts,js\}'\)\s*\]/);
  });

  it('runs the migrations after dropping the schema', () => {
    const drop = seedContents.indexOf('AppDataSource.dropDatabase()');
    const migrate = seedContents.indexOf('AppDataSource.runMigrations(');
    expect(drop).toBeGreaterThan(-1);
    expect(migrate).toBeGreaterThan(drop);
  });

  it.each(['SEED_DEMO', 'SEED_DROP_SCHEMA'])('refuses %s in production', async (option) => {
    const originalEnv = process.env;
    process.env = {
      ...originalEnv,
      NODE_ENV: 'production',
      SEED_ADMIN_PASSWORD: 'test-only',
      SEED_STAFF_PASSWORD: 'test-only',
      SEED_OPS_PASSWORD: 'test-only',
      SEED_PLATFORM_ADMIN_PASSWORD: 'test-only',
      SEED_DEMO: 'false',
      SEED_DROP_SCHEMA: 'false',
      [option]: 'true',
    };
    const exit = jest.spyOn(process, 'exit').mockImplementation((code) => {
      throw new Error(`exit ${code}`);
    });
    const stderr = jest.spyOn(process.stderr, 'write').mockReturnValue(true);

    try {
      await expect(jest.isolateModulesAsync(() => import('./seed'))).rejects.toThrow('exit 1');
      expect(stderr).toHaveBeenCalledWith(expect.stringContaining(option));
    } finally {
      process.env = originalEnv;
      exit.mockRestore();
      stderr.mockRestore();
    }
  });
});
