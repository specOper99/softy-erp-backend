import type { EntityTarget, ObjectLiteral, Repository } from 'typeorm';

/**
 * Takes one hashed recovery code off a user's stored list. Finding and removing it is a single statement,
 * so of two logins with the same code only one gets `true`, and codes used at the same moment by another
 * login are not put back. Pass `tenantId` for studio users; platform users have none.
 */
export async function consumeRecoveryCode<T extends ObjectLiteral & { id: string; mfaRecoveryCodes: string[] | null }>(
  repository: Repository<T>,
  target: EntityTarget<T>,
  owner: { id: string; tenantId?: string },
  hashedCode: string,
  columnType: 'text' | 'json',
): Promise<boolean> {
  const remaining =
    "SELECT COALESCE(jsonb_agg(code), '[]') " +
    'FROM jsonb_array_elements_text(CAST("mfa_recovery_codes" AS jsonb)) AS code WHERE code <> :hashedCode';
  const changes: Record<string, unknown> = { mfaRecoveryCodes: () => `CAST((${remaining}) AS ${columnType})` };

  const query = repository
    .createQueryBuilder()
    .update(target)
    .set(changes as Parameters<ReturnType<ReturnType<Repository<T>['createQueryBuilder']>['update']>['set']>[0])
    .where('id = :userId', { userId: owner.id })
    .andWhere('CAST("mfa_recovery_codes" AS jsonb) @> to_jsonb(CAST(:hashedCode AS text))', { hashedCode });
  if (owner.tenantId) {
    query.andWhere('tenant_id = :tenantId', { tenantId: owner.tenantId });
  }

  const result = await query.execute();
  return result.affected === 1;
}
