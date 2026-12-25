import { applyTestEnvironment, installDatabaseGuard, installNetworkGuard } from './utils/test-environment';

applyTestEnvironment();
installNetworkGuard();
installDatabaseGuard();

// Without this, booting AppModule fills every setting that is still unset from backend/.env.
jest.mock('@nestjs/config', () => {
  const actual = jest.requireActual<typeof import('@nestjs/config')>('@nestjs/config');
  const forRoot = actual.ConfigModule.forRoot.bind(actual.ConfigModule);
  actual.ConfigModule.forRoot = (options) => forRoot({ ...options, ignoreEnvFile: true });
  return actual;
});
