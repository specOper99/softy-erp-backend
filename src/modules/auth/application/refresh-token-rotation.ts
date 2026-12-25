import * as crypto from 'node:crypto';
import {
  type DeepPartial,
  type EntityManager,
  type EntityTarget,
  type FindOptionsWhere,
  In,
  type Repository,
} from 'typeorm';

/**
 * Refresh-token rotation shared by studio and platform sessions.
 *
 * The successor of a token is derived from it with a server-side key instead of being random.
 * A repeated refresh (two tabs, or a retry after a lost response) therefore gets the same new
 * token without storing it anywhere, and the chain of successors is the session family that is
 * revoked when an old token turns up again.
 */

/** How long a rotated token still answers with its successor. */
const REFRESH_REPLAY_GRACE_MS = 60_000;

const MAX_REPLAY_STEPS = 20;
const FAMILY_BATCH_SIZE = 1000;
const MAX_FAMILY_BATCHES = 20;

export interface StoredRefreshToken {
  id: string;
  tokenHash: string;
  userId: string;
  expiresAt: Date;
  isRevoked: boolean;
  /** Set when the token was exchanged for its successor; null when it was signed out. */
  lastUsedAt: Date | null;
}

export type RotationResult<T> =
  | { kind: 'ok'; refreshToken: string; session: T }
  | { kind: 'invalid' }
  | { kind: 'reused'; session: T };

export function hashRefreshToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

function deriveNextRefreshToken(token: string, key: string): string {
  return crypto.createHmac('sha512', key).update(`refresh-rotation:${token}`).digest('base64url');
}

/**
 * Needs the manager of an open transaction: its row locks are what makes parallel refreshes agree.
 * Not a repository: `manager.withRepository()` keeps the original connection under typeorm-transactional,
 * so the locks would run outside the transaction and every refresh would fail.
 */
export async function rotateRefreshToken<T extends StoredRefreshToken>(
  manager: EntityManager,
  entity: EntityTarget<T>,
  refreshToken: string,
  key: string,
  describeSuccessor: (previous: T) => DeepPartial<T>,
): Promise<RotationResult<T>> {
  // Global by design: these tables have no tenantId. The secret token is all a refresh request
  // carries, and the row it matches is what tells whose session, and so whose tenant, it is.
  const findLocked = (token: string): Promise<T | null> =>
    manager.findOne(entity, {
      where: { tokenHash: hashRefreshToken(token) } as FindOptionsWhere<T>,
      lock: { mode: 'pessimistic_write' },
    });
  const createSuccessor = async (previous: T, token: string): Promise<RotationResult<T>> => {
    const session = await manager.save(
      manager.create(entity, {
        ...describeSuccessor(previous),
        userId: previous.userId,
        tokenHash: hashRefreshToken(token),
      } as DeepPartial<T>),
    );
    return { kind: 'ok', refreshToken: token, session };
  };

  const presented = await findLocked(refreshToken);
  if (!presented || presented.expiresAt.getTime() <= Date.now()) return { kind: 'invalid' };

  if (!presented.isRevoked) {
    presented.isRevoked = true;
    presented.lastUsedAt = new Date();
    await manager.save(presented);
    return createSuccessor(presented, deriveNextRefreshToken(refreshToken, key));
  }

  // Revoked by signing out, not by rotation: a dead session, but no sign of theft.
  if (!presented.lastUsedAt) return { kind: 'invalid' };
  if (Date.now() - presented.lastUsedAt.getTime() > REFRESH_REPLAY_GRACE_MS) {
    return { kind: 'reused', session: presented };
  }

  // Follow the chain to the live token: the successor itself may have been rotated meanwhile.
  let previous = presented;
  let token = refreshToken;
  for (let step = 0; step < MAX_REPLAY_STEPS; step++) {
    token = deriveNextRefreshToken(token, key);
    const successor = await findLocked(token);
    // Only for tokens rotated by the previous release, whose successors were random.
    if (!successor) return createSuccessor(previous, token);
    if (!successor.isRevoked) return { kind: 'ok', refreshToken: token, session: successor };
    if (!successor.lastUsedAt) return { kind: 'invalid' };
    previous = successor;
  }
  return { kind: 'invalid' };
}

/**
 * Revokes every session descending from a reused token. Run it outside the refresh
 * transaction, which is rolled back by the 401 that follows.
 */
export async function revokeRefreshTokenFamily<T extends StoredRefreshToken>(
  tokens: Repository<T>,
  refreshToken: string,
  key: string,
  userId: string,
): Promise<number> {
  // Only the shared columns are used, which TypeORM cannot type for a generic entity.
  const repository = tokens as unknown as Repository<StoredRefreshToken>;
  let token = refreshToken;
  for (let batch = 0; batch < MAX_FAMILY_BATCHES; batch++) {
    const tokenHashes = Array.from({ length: FAMILY_BATCH_SIZE }, () => {
      token = deriveNextRefreshToken(token, key);
      return hashRefreshToken(token);
    });
    const known = await repository.count({ where: { tokenHash: In(tokenHashes) } });
    // The successor predates derived tokens, so the family cannot be told apart: revoke everything.
    if (batch === 0 && known === 0) {
      return (await repository.update({ userId, isRevoked: false }, { isRevoked: true })).affected ?? 0;
    }
    const { affected } = await repository.update({ tokenHash: In(tokenHashes), isRevoked: false }, { isRevoked: true });
    if (affected || known < FAMILY_BATCH_SIZE) return affected ?? 0;
  }
  return 0;
}
