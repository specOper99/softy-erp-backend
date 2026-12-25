/**
 * Lightweight OpenAPI ratchet (Phase 10): verify committed OpenAPI artifact
 * contains required path+method pairs and a stable sha256 sidecar when present.
 *
 * Does NOT boot Nest (full export stays `npm run openapi:export`).
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

const root = join(__dirname, '../..');
const candidates = [
  join(root, '../frontend/src/api/openapi.remote.json'),
  join(root, 'packages/contracts/openapi.json'),
  join(root, 'openapi.json'),
];

const REQUIRED: Array<{ path: string; method: string }> = [
  { path: '/api/v1/reviews', method: 'get' },
  { path: '/api/v1/reviews/{id}/status', method: 'patch' },
  { path: '/api/v1/incentives', method: 'get' },
  { path: '/api/v1/incentives', method: 'post' },
  { path: '/api/v1/incentives/{id}', method: 'patch' },
  { path: '/api/v1/incentives/{id}', method: 'delete' },
  { path: '/api/v1/portal/bookings/{id}', method: 'get' },
];

function sha256(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

function main(): void {
  const openapiPath = candidates.find((p) => existsSync(p));
  if (!openapiPath) {
    console.error('check:openapi-checksum: no OpenAPI artifact found (run openapi:export)');
    process.exit(1);
  }

  const raw = readFileSync(openapiPath);
  if (raw.length < 100) {
    console.error('check:openapi-checksum: OpenAPI artifact too small');
    process.exit(1);
  }

  const doc = JSON.parse(raw.toString('utf8')) as {
    paths?: Record<string, Record<string, unknown>>;
  };
  const paths = doc.paths ?? {};
  const missing: string[] = [];
  for (const req of REQUIRED) {
    const ops = paths[req.path];
    if (!ops || typeof ops[req.method] !== 'object') {
      missing.push(`${req.method.toUpperCase()} ${req.path}`);
    }
  }

  if (missing.length > 0) {
    console.error('check:openapi-checksum: missing required operations:');
    for (const m of missing) console.error(`  - ${m}`);
    console.error(`Artifact: ${openapiPath}`);
    console.error('Re-run: npm run openapi:export -w backend && npm run generate:capabilities -w frontend');
    process.exit(1);
  }

  const hash = sha256(raw);
  const tmpDir = join(root, '.tmp');
  mkdirSync(tmpDir, { recursive: true });
  writeFileSync(join(tmpDir, 'openapi.sha256'), `${hash}\n`, 'utf8');

  const sidecar = join(openapiPath + '.sha256');
  if (existsSync(sidecar)) {
    const expected = readFileSync(sidecar, 'utf8').trim();
    if (expected !== hash) {
      console.error(`check:openapi-checksum: sha256 mismatch vs ${sidecar}`);
      console.error(`  expected ${expected.slice(0, 12)}… got ${hash.slice(0, 12)}…`);
      process.exit(1);
    }
  }

  console.log(
    `check:openapi-checksum: OK ${REQUIRED.length} required ops present; hash=${hash.slice(0, 12)}… (${openapiPath})`,
  );
}

main();
