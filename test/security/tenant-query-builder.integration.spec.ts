import * as fs from 'node:fs';
import * as path from 'node:path';

const MODULES = path.join(__dirname, '..', '..', 'src', 'modules');

describe('Tenant query guardrails (integration config)', () => {
  it('has no .orWhere() in any module, because it can widen a query past its tenant filter', () => {
    const sources = fs
      .readdirSync(MODULES, { recursive: true, encoding: 'utf8' })
      .filter((file) => file.endsWith('.ts') && !file.endsWith('.spec.ts'));
    // The guard is worthless if the folder moves and nothing is read.
    expect(sources).toEqual(
      expect.arrayContaining([
        path.join('tasks', 'application', 'tasks.service.ts'),
        path.join('catalog', 'application', 'catalog.service.ts'),
        path.join('hr', 'application', 'hr.service.ts'),
      ]),
    );

    const offenders = sources.filter((file) => /\.orWhere\(/.test(fs.readFileSync(path.join(MODULES, file), 'utf8')));
    expect(offenders).toEqual([]);
  });

  it('has no dangling package event contract file', () => {
    expect(fs.existsSync(path.join(MODULES, 'catalog', 'events', 'package.events.ts'))).toBe(false);
  });
});
