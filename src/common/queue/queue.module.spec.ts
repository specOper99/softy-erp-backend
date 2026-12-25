import { parseRedisConnection } from './queue.module';

describe('parseRedisConnection', () => {
  it('uses TLS and the database number of a rediss:// url', () => {
    expect(parseRedisConnection('rediss://user:secret@redis.example.com:6380/2')).toEqual({
      host: 'redis.example.com',
      port: 6380,
      username: 'user',
      password: 'secret',
      db: 2,
      tls: {},
    });
  });

  it('defaults to port 6379, database 0 and no TLS', () => {
    expect(parseRedisConnection('redis://localhost')).toEqual({
      host: 'localhost',
      port: 6379,
      username: undefined,
      password: undefined,
      db: 0,
    });
  });
});
