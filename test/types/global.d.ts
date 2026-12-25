import type { StartedPostgreSqlContainer } from '@testcontainers/postgresql';

declare global {
  var __POSTGRES_CONTAINER__: StartedPostgreSqlContainer | undefined;
  var __DB_CONFIG__:
    | {
        host: string;
        port: number;
        username: string;
        password: string;
        database: string;
      }
    | undefined;
  var testTenantId: string | undefined;
}

export {};
