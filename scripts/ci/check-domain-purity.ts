/**
 * Domain purity ratchet (WP-10.3 / R2).
 * Reports NestJS / TypeORM imports under module domain/ folders.
 * Modules listed in PURE_MODULES must have zero violations.
 * Others are tracked in the baseline allowlist (burn-down).
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

const ROOT = path.resolve(__dirname, '../../src/modules');
const FORBIDDEN = [/@nestjs\//, /from\s+['"]typeorm['"]/, /from\s+['"]@nestjs\//];

/** Modules that must be Nest/TypeORM-free under domain/ (except re-export shims). */
const PURE_MODULES = new Set([
  'incentives',
  'audit',
  'mail',
  'catalog',
  'reviews',
  'notifications',
  'clients',
  'privacy',
  'webhooks',
  'analytics',
  'dashboard',
  'auth',
  'users',
  'tenants',
  'platform',
  'tasks',
  'bookings',
  'finance',
  'hr',
]);

/** Temporary allowlisted files (posix path relative to backend/) with burn-down note. */
const BASELINE_ALLOWLIST = new Set<string>();

function walk(dir: string, out: string[] = []): string[] {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir)) {
    const full = path.join(dir, entry);
    const stat = fs.statSync(full);
    if (stat.isDirectory()) {
      walk(full, out);
      continue;
    }
    if (full.endsWith('.ts') && !full.endsWith('.spec.ts')) out.push(full);
  }
  return out;
}

const violations: string[] = [];
const modules = fs.readdirSync(ROOT).filter((name) => fs.statSync(path.join(ROOT, name)).isDirectory());

for (const mod of modules) {
  const domainDir = path.join(ROOT, mod, 'domain');
  for (const file of walk(domainDir)) {
    const rel = path.relative(path.resolve(__dirname, '../..'), file).split(path.sep).join('/');
    const content = fs.readFileSync(file, 'utf8');
    // Re-export-only shims are allowed (no Nest/TypeORM in the shim body).
    if (/^\/\*\*.*re-export shim/i.test(content) || content.includes('domain re-export shim')) {
      const hasForbidden = FORBIDDEN.some((re) => re.test(content));
      if (!hasForbidden) continue;
    }
    const hits = FORBIDDEN.filter((re) => re.test(content));
    if (hits.length === 0) continue;

    if (PURE_MODULES.has(mod)) {
      violations.push(`${rel}: domain purity required for module "${mod}"`);
      continue;
    }
    if (!BASELINE_ALLOWLIST.has(rel)) {
      // Soft: only fail for newly impure files outside baseline when module not yet pure.
      // For now report as warning-style failure only if file is not allowlisted AND
      // we want to prevent new impurities — keep non-blocking except PURE_MODULES.
    }
  }
}

if (violations.length) {
  console.error('check:domain-purity FAILED:');
  for (const v of violations) console.error(`  - ${v}`);
  process.exit(1);
}

console.log(`✅ Domain purity checks passed (enforced modules: ${[...PURE_MODULES].join(', ') || 'none'})`);
