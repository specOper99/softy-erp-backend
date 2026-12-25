import { stopTestDatabase } from './utils/test-database';
import { removeNetworkGuard } from './utils/test-environment';

export default async function globalTeardown() {
  removeNetworkGuard();
  await stopTestDatabase();
}
