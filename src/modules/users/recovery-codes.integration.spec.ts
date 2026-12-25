import { randomUUID } from 'node:crypto';
import type { DataSource } from 'typeorm';
import { Tenant } from '../tenants/domain/entities/tenant.entity';
import { User } from './domain/entities/user.entity';
import { Role } from './domain/enums/role.enum';
import { createTestDataSource } from '../../../test/utils/create-test-datasource';

describe('MFA recovery codes (real database)', () => {
  let dataSource: DataSource;

  beforeAll(async () => {
    dataSource = await createTestDataSource().initialize();
  });

  afterAll(async () => dataSource?.destroy());

  const createUser = async (): Promise<string> => {
    const suffix = randomUUID();
    const tenant = await dataSource.getRepository(Tenant).save({ name: `Studio ${suffix}`, slug: `studio-${suffix}` });
    const user = await dataSource.getRepository(User).save({
      email: `${suffix}@studio.test`,
      passwordHash: 'x',
      role: Role.ADMIN,
      tenantId: tenant.id,
      isActive: true,
    });
    return user.id;
  };
  const readCodes = async (id: string) =>
    (
      await dataSource
        .getRepository(User)
        .findOneOrFail({ where: { id }, select: { id: true, mfaRecoveryCodes: true } })
    ).mfaRecoveryCodes;

  it('are read back as the list that was stored', async () => {
    const id = await createUser();
    await dataSource.getRepository(User).update({ id }, { mfaRecoveryCodes: ['hash-1', 'hash-2'] });
    expect(await readCodes(id)).toEqual(['hash-1', 'hash-2']);
  });

  it('issued before the column mapping was corrected are readable too', async () => {
    const id = await createUser();
    expect(await readCodes(id)).toBeNull();
    await dataSource.query('UPDATE users SET mfa_recovery_codes = $1 WHERE id = $2', ['["hash-1","hash-2"]', id]);
    expect(await readCodes(id)).toEqual(['hash-1', 'hash-2']);
  });
});
