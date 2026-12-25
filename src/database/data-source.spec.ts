import { globSync } from 'node:fs';
import { join } from 'node:path';
import { getMetadataArgsStorage } from 'typeorm';
import { ALL_ENTITIES } from './data-source';

describe('ALL_ENTITIES', () => {
  it('lists every entity, so the migration and seed data sources know every table', async () => {
    const src = join(__dirname, '..');
    for (const file of globSync('**/*.entity.ts', { cwd: src })) {
      await import(join(src, file));
    }

    const missing = getMetadataArgsStorage()
      .tables.map((table) => table.target as { name: string })
      .filter((target) => typeof target === 'function' && !(ALL_ENTITIES as unknown[]).includes(target))
      .map((target) => target.name);

    expect(missing).toEqual([]);
  });
});
