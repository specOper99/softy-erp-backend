import net from 'node:net';
import { Client } from 'pg';
import { readTestDbConfig } from '../utils/test-environment';

/** Tests truncate tables: they must never reach a developer's database, Redis or the internet. */
describe('Test environment guards', () => {
  it.each([5432, 5434])('refuses Postgres on port %i', (port) => {
    // In CI the database of this run lives on 5432, so connecting there is allowed.
    if (readTestDbConfig().port === port) return;
    const client = new Client({ host: 'localhost', port, user: 'nobody', database: 'nothing' });
    expect(() => client.connect()).toThrow('Refusing Postgres');
  });

  it.each([5432, 5434, 6379, 9379])('refuses a socket to local port %i', (port) => {
    // A CI service database may live on one of these ports; then it is the database of this run.
    if (readTestDbConfig().port === port) return;
    expect(() => net.connect(port, '127.0.0.1')).toThrow('may hold real data');
  });

  it('refuses to leave this machine', () => {
    expect(() => net.connect(443, '93.184.216.34')).toThrow('Test tried to leave this machine');
    expect(() => net.connect({ host: 'example.com', port: 443 })).toThrow('Test tried to leave this machine');
  });

  it('points every database setting at the database of this run', () => {
    const { host, port } = readTestDbConfig();
    expect(process.env).toMatchObject({ DB_HOST: host, DB_PORT: String(port), NODE_ENV: 'test' });
    expect(process.env.DATABASE_URL).toBeUndefined();
  });
});
