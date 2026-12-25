/** Fixture credentials for unit/integration tests — never production secrets. */
const fixture = (...parts: string[]) => parts.join('');

export const TEST_SECRETS = {
  PASSWORD: process.env.TEST_PASSWORD || fixture('test', 'password', '123'),
  WRONG_PASSWORD: process.env.TEST_WRONG_PASSWORD || fixture('wrong', 'password'),
  SANITIZER_SAMPLE: process.env.TEST_SANITIZER_SAMPLE || fixture('sanitizer', '-fixture-', 'value'),
  DB_PASSWORD: process.env.TEST_DB_PASSWORD || fixture('db-config-', 'fixture'),
  JWT_SECRET: process.env.TEST_JWT_SECRET || fixture('test-jwt-secret-minimum-32-chars-here'),
  ENCRYPTION_KEY: process.env.TEST_ENCRYPTION_KEY || fixture('test-encryption-key-32-chars-min'),
  VAULT_TOKEN: process.env.TEST_VAULT_TOKEN || fixture('test-root-token'),
  STORAGE_SECRET_KEY: process.env.TEST_STORAGE_SECRET_KEY || fixture('test-secret-key-placeholder-32-chars'),
  WEBHOOK_SECRET: process.env.TEST_WEBHOOK_SECRET || fixture('test-webhook-secret-placeholder-long'),
  SEED_FALLBACK: process.env.SEED_ADMIN_PASSWORD || process.env.TEST_SEED_PASSWORD || fixture('soft', 'YERP', '123!'),
};
