import * as argon2 from 'argon2';
import { config } from 'dotenv';
import { join } from 'node:path';
import { DataSource, In, type Repository } from 'typeorm';
import { ALL_ENTITIES } from './data-source';
import { getDatabaseConnectionConfig } from './db-config';
import { seedDemoData } from './seed-demo';

// Load environment variables
config();

function formatUnknownError(error: unknown): string {
  if (error instanceof Error) {
    return error.stack ?? error.message;
  }
  if (typeof error === 'string') {
    return error;
  }
  return JSON.stringify(error);
}

class SeedLogger {
  static log(message: string): void {
    process.stdout.write(`${message}\n`);
  }

  static error(message: string, error?: unknown): void {
    process.stderr.write(`${message}\n`);
    if (!error) {
      return;
    }
    if (error instanceof AggregateError) {
      for (const inner of error.errors) {
        process.stderr.write(`${formatUnknownError(inner)}\n`);
      }
      return;
    }
    process.stderr.write(`${formatUnknownError(error)}\n`);
  }
}

// Argon2id options matching PasswordHashService (OWASP 2025)
const ARGON2_OPTIONS: argon2.Options = {
  type: argon2.argon2id,
  memoryCost: 65536, // 64 MB
  timeCost: 3,
  parallelism: 4,
};
const requiredEnvVars = [
  'SEED_ADMIN_PASSWORD',
  'SEED_STAFF_PASSWORD',
  'SEED_OPS_PASSWORD',
  'SEED_PLATFORM_ADMIN_PASSWORD',
] as const;

// Validate required environment variables
const missingEnvVars = requiredEnvVars.filter((envVar) => !process.env[envVar]);
if (missingEnvVars.length > 0) {
  SeedLogger.error('Missing required environment variables:');
  missingEnvVars.forEach((envVar) => SeedLogger.error(`   - ${envVar}`));
  SeedLogger.error('\nPlease set these in your .env file before running the seeder.');
  process.exit(1);
}

// Import entities used by seed logic
import { ProcessingType } from '../modules/bookings/domain/entities/processing-type.entity';
import { ServicePackage } from '../modules/catalog/domain/entities/service-package.entity';
import { EmployeeWallet } from '../modules/finance/domain/entities/employee-wallet.entity';
import { TransactionCategory } from '../modules/finance/domain/entities/transaction-category.entity';
import { TransactionType } from '../modules/finance/domain/enums/transaction-type.enum';
import { ProcessingTypeEligibility } from '../modules/hr/domain/entities/processing-type-eligibility.entity';
import { Profile } from '../modules/hr/domain/entities/profile.entity';
import { PlatformUser } from '../modules/platform/domain/entities/platform-user.entity';
import { PlatformRole } from '../modules/platform/domain/enums/platform-role.enum';
import { Tenant } from '../modules/tenants/domain/entities/tenant.entity';
import { User } from '../modules/users/domain/entities/user.entity';
import { Role } from '../modules/users/domain/enums/role.enum';

// Create data source
const shouldDropSchema = (process.env.SEED_DROP_SCHEMA ?? 'false') === 'true';
const nodeEnv = process.env.NODE_ENV ?? 'development';

if (shouldDropSchema && nodeEnv === 'production') {
  SeedLogger.error(
    'Refusing to run seeder with SEED_DROP_SCHEMA enabled in production. ' +
      'Set SEED_DROP_SCHEMA=false or use a non-production environment.',
  );
  process.exit(1);
}

// Demo clients, bookings and money: never in a production database.
const shouldSeedDemo = (process.env.SEED_DEMO ?? 'false') === 'true';
if (shouldSeedDemo && nodeEnv === 'production') {
  SeedLogger.error('Refusing to run seeder with SEED_DEMO enabled in production.');
  process.exit(1);
}

const AppDataSource = new DataSource({
  type: 'postgres',
  ...getDatabaseConnectionConfig(),
  entities: ALL_ENTITIES,
  // Numbered migrations only: the folder also holds *.spec.ts files (same as data-source.ts).
  migrations: [join(__dirname, 'migrations', '[0-9]*.{ts,js}')],
  migrationsRun: false,
  synchronize: false, // Use migrations instead of synchronize during seeding
});

const REQUIRED_SEED_PASSWORDS = [
  'SEED_ADMIN_PASSWORD',
  'SEED_STAFF_PASSWORD',
  'SEED_OPS_PASSWORD',
  'SEED_PLATFORM_ADMIN_PASSWORD',
] as const;

function assertSeedPasswordsConfigured(): void {
  const missing = REQUIRED_SEED_PASSWORDS.filter((key) => !process.env[key]);
  if (missing.length > 0) {
    throw new Error(
      `Seeding aborted: required environment variables are not set: ${missing.join(', ')}. ` +
        'Set strong unique values before running the seed script.',
    );
  }
}

type SeedRepos = {
  tenant: Repository<Tenant>;
  user: Repository<User>;
  profile: Repository<Profile>;
  wallet: Repository<EmployeeWallet>;
  packages: Repository<ServicePackage>;
  category: Repository<TransactionCategory>;
  platformUser: Repository<PlatformUser>;
};

async function ensureTenant(repos: SeedRepos): Promise<string> {
  SeedLogger.log('Creating default tenant...');
  let mainTenant = await repos.tenant.findOne({ where: { slug: 'softy-hq' } });
  if (mainTenant) {
    SeedLogger.log('   Tenant already exists');
    return mainTenant.id;
  }
  mainTenant = await repos.tenant.save(repos.tenant.create({ name: 'softY HQ', slug: 'softy-hq' }));
  SeedLogger.log('   Tenant created: softY HQ');
  return mainTenant.id;
}

async function ensureAdminUser(repos: SeedRepos, tenantId: string): Promise<void> {
  SeedLogger.log('Creating admin user...');
  const existingAdmin = await repos.user.findOne({
    where: { email: 'admin@erp.soft-y.org' },
  });
  if (existingAdmin) {
    SeedLogger.log('   Admin user already exists');
    return;
  }
  const passwordHash = await argon2.hash(process.env.SEED_ADMIN_PASSWORD!, ARGON2_OPTIONS);
  await repos.user.save(
    repos.user.create({
      email: 'admin@erp.soft-y.org',
      passwordHash,
      role: Role.ADMIN,
      isActive: true,
      tenantId,
    }),
  );
  SeedLogger.log('   Admin user created: admin@erp.soft-y.org');
}

async function ensureServicePackages(repos: SeedRepos, tenantId: string): Promise<void> {
  SeedLogger.log('\nCreating service packages...');
  const packagesData = [
    {
      name: 'Wedding Premium',
      description: 'Complete wedding coverage with photography, videography, drone, and full editing',
      price: 2500,
    },
    { name: 'Corporate Event', description: 'Professional corporate event coverage', price: 1500 },
    { name: 'Music Video', description: 'Full music video production', price: 3000 },
    { name: 'Photo Session', description: 'Basic photography session', price: 500 },
  ];

  for (const pkgData of packagesData) {
    const existing = await repos.packages.findOne({ where: { name: pkgData.name, tenantId } });
    if (existing) {
      SeedLogger.log(`   Exists: ${pkgData.name}`);
      continue;
    }
    await repos.packages.save(repos.packages.create({ ...pkgData, tenantId }));
    SeedLogger.log(`   Created package: ${pkgData.name}`);
  }
}

async function ensureStaffProfileAndWallet(
  repos: SeedRepos,
  tenantId: string,
  userId: string,
  data: { firstName: string; lastName: string; jobTitle: string; baseSalary: number },
): Promise<void> {
  const existingProfile = await repos.profile.findOne({ where: { userId, tenantId } });
  if (!existingProfile) {
    await repos.profile.save(
      repos.profile.create({
        userId,
        firstName: data.firstName,
        lastName: data.lastName,
        jobTitle: data.jobTitle,
        baseSalary: data.baseSalary,
        hireDate: new Date(),
        tenantId,
      }),
    );
  }

  const existingWallet = await repos.wallet.findOne({ where: { userId, tenantId } });
  if (!existingWallet) {
    await repos.wallet.save(
      repos.wallet.create({
        userId,
        pendingBalance: 0,
        payableBalance: 0,
        tenantId,
      }),
    );
  }
}

async function ensureFieldStaff(repos: SeedRepos, tenantId: string): Promise<void> {
  SeedLogger.log('\nCreating field staff users...');
  const staffData = [
    {
      email: 'john.photographer@erp.soft-y.org',
      firstName: 'John',
      lastName: 'Smith',
      jobTitle: 'Senior Photographer',
      baseSalary: 2500,
    },
    {
      email: 'sarah.videographer@erp.soft-y.org',
      firstName: 'Sarah',
      lastName: 'Johnson',
      jobTitle: 'Lead Videographer',
      baseSalary: 2800,
    },
    {
      email: 'mike.editor@erp.soft-y.org',
      firstName: 'Mike',
      lastName: 'Williams',
      jobTitle: 'Video Editor',
      baseSalary: 2200,
    },
  ];

  for (const data of staffData) {
    let user = await repos.user.findOne({ where: { email: data.email } });
    if (user) {
      SeedLogger.log(`   Exists: ${data.email}`);
      await ensureStaffProfileAndWallet(repos, tenantId, user.id, data);
      continue;
    }

    const passwordHash = await argon2.hash(process.env.SEED_STAFF_PASSWORD!, ARGON2_OPTIONS);
    user = await repos.user.save(
      repos.user.create({
        email: data.email,
        passwordHash,
        role: Role.FIELD_STAFF,
        isActive: true,
        tenantId,
      }),
    );
    SeedLogger.log(`   Created user: ${data.email}`);
    await ensureStaffProfileAndWallet(repos, tenantId, user.id, data);
  }
}

const PHOTOGRAPHER = 'john.photographer@erp.soft-y.org';
const VIDEOGRAPHER = 'sarah.videographer@erp.soft-y.org';
const EDITOR = 'mike.editor@erp.soft-y.org';

/** The steps of each package. Without them a confirmed booking gets no tasks and cannot be completed. */
const PACKAGE_PROCESSING_TYPES: Record<string, ReadonlyArray<{ name: string; commission: number; staff: string }>> = {
  'Wedding Premium': [
    { name: 'Photography', commission: 150, staff: PHOTOGRAPHER },
    { name: 'Videography', commission: 200, staff: VIDEOGRAPHER },
    { name: 'Editing', commission: 120, staff: EDITOR },
  ],
  'Corporate Event': [
    { name: 'Photography', commission: 80, staff: PHOTOGRAPHER },
    { name: 'Videography', commission: 100, staff: VIDEOGRAPHER },
    { name: 'Editing', commission: 60, staff: EDITOR },
  ],
  'Music Video': [
    { name: 'Filming', commission: 250, staff: VIDEOGRAPHER },
    { name: 'Editing', commission: 200, staff: EDITOR },
  ],
  'Photo Session': [
    { name: 'Photography', commission: 40, staff: PHOTOGRAPHER },
    { name: 'Retouching', commission: 25, staff: EDITOR },
  ],
};

/** Also marks the seeded staff as eligible: confirming a booking requires an eligible employee. */
async function ensureProcessingTypes(tenantId: string): Promise<void> {
  SeedLogger.log('\nCreating processing types...');
  await AppDataSource.transaction(async (manager) => {
    const packages = await manager.find(ServicePackage, {
      where: { tenantId, name: In(Object.keys(PACKAGE_PROCESSING_TYPES)) },
    });
    const staff = await manager.find(User, {
      where: { tenantId, email: In([PHOTOGRAPHER, VIDEOGRAPHER, EDITOR]) },
    });
    const staffIds = new Map(staff.map((user) => [user.email, user.id]));

    for (const pkg of packages) {
      // A package that already has steps was set up by someone: leave it alone.
      if (await manager.existsBy(ProcessingType, { tenantId, packageId: pkg.id })) {
        SeedLogger.log(`   Exists: ${pkg.name}`);
        continue;
      }
      for (const [sortOrder, step] of PACKAGE_PROCESSING_TYPES[pkg.name]!.entries()) {
        const type = await manager.save(
          manager.create(ProcessingType, {
            tenantId,
            packageId: pkg.id,
            name: step.name,
            sortOrder,
            price: 0, // included in the package price
            defaultCommissionAmount: step.commission,
          }),
        );
        const userId = staffIds.get(step.staff);
        if (userId) {
          await manager.save(
            manager.create(ProcessingTypeEligibility, { tenantId, userId, processingTypeId: type.id }),
          );
        }
      }
      SeedLogger.log(`   Created steps for: ${pkg.name}`);
    }
  });
}

async function ensureOpsManager(repos: SeedRepos, tenantId: string): Promise<void> {
  SeedLogger.log('\nCreating operations manager...');
  const existingOps = await repos.user.findOne({ where: { email: 'ops@erp.soft-y.org' } });
  if (existingOps) {
    SeedLogger.log('   Exists: ops@erp.soft-y.org');
    return;
  }
  const passwordHash = await argon2.hash(process.env.SEED_OPS_PASSWORD!, ARGON2_OPTIONS);
  await repos.user.save(
    repos.user.create({
      email: 'ops@erp.soft-y.org',
      passwordHash,
      role: Role.OPS_MANAGER,
      isActive: true,
      tenantId,
    }),
  );
  SeedLogger.log('   Created: ops@erp.soft-y.org');
}

async function ensureTransactionCategories(repos: SeedRepos, tenantId: string): Promise<void> {
  SeedLogger.log('\nCreating default transaction categories...');
  const defaultCategories = [
    { name: 'Operational', description: 'Operational expenses', applicableType: TransactionType.EXPENSE },
    { name: 'Admin', description: 'Administrative expenses', applicableType: TransactionType.EXPENSE },
    { name: 'Marketing', description: 'Marketing and advertising expenses', applicableType: TransactionType.EXPENSE },
  ];

  for (const catData of defaultCategories) {
    const existing = await repos.category.findOne({ where: { name: catData.name, tenantId } });
    if (existing) {
      SeedLogger.log(`   Exists: ${catData.name}`);
      continue;
    }
    await repos.category.save(
      repos.category.create({
        name: catData.name,
        description: catData.description,
        applicableType: catData.applicableType,
        tenantId,
      }),
    );
    SeedLogger.log(`   Created category: ${catData.name}`);
  }
}

async function ensurePlatformAdmin(repos: SeedRepos): Promise<void> {
  SeedLogger.log('\nCreating platform admin...');
  const platformAdminEmail = 'admin@erp.soft-y.org';
  const existingPlatformAdmin = await repos.platformUser.findOne({
    where: { email: platformAdminEmail },
  });
  if (existingPlatformAdmin) {
    SeedLogger.log(`   Platform admin already exists: ${platformAdminEmail}`);
    return;
  }
  const platformPasswordHash = await argon2.hash(process.env.SEED_PLATFORM_ADMIN_PASSWORD!, ARGON2_OPTIONS);
  await repos.platformUser.save(
    repos.platformUser.create({
      email: platformAdminEmail,
      fullName: 'Platform Admin',
      passwordHash: platformPasswordHash,
      role: PlatformRole.SUPER_ADMIN,
      status: 'active',
      mfaEnabled: false,
    }),
  );
  SeedLogger.log(`   Platform admin created: ${platformAdminEmail}`);
}

function logSeedSummary(): void {
  SeedLogger.log('\n========================================');
  SeedLogger.log('Seed completed successfully!');
  SeedLogger.log('========================================\n');
  SeedLogger.log('Tenant: softY HQ (softy-hq)');
  SeedLogger.log('Login credentials:');
  SeedLogger.log('  Admin:    admin@erp.soft-y.org / [SEED_ADMIN_PASSWORD]');
  SeedLogger.log('  Ops Mgr:  ops@erp.soft-y.org / [SEED_OPS_PASSWORD]');
  SeedLogger.log('  Staff:    john.photographer@erp.soft-y.org / [SEED_STAFF_PASSWORD]');
  SeedLogger.log('            sarah.videographer@erp.soft-y.org / [SEED_STAFF_PASSWORD]');
  SeedLogger.log('            mike.editor@erp.soft-y.org / [SEED_STAFF_PASSWORD]');
  SeedLogger.log('  Platform: admin@erp.soft-y.org / [SEED_PLATFORM_ADMIN_PASSWORD] (/platform/login)\n');
}

async function seed() {
  SeedLogger.log('Starting database seed...\n');
  SeedLogger.log(
    `DB: ${process.env.DB_HOST ?? '<missing>'}:${process.env.DB_PORT ?? '<missing>'} / ${process.env.DB_DATABASE ?? '<missing>'}`,
  );

  assertSeedPasswordsConfigured();

  try {
    await AppDataSource.initialize();
    SeedLogger.log('Database connected\n');

    if (shouldDropSchema) {
      // TypeORM cannot drop the views this extension owns; its migration installs it again.
      await AppDataSource.query('DROP EXTENSION IF EXISTS "pg_stat_statements"');
      await AppDataSource.dropDatabase();
      SeedLogger.log('Schema dropped, running migrations...');
      await AppDataSource.runMigrations({ transaction: 'each' });
    }

    const repos: SeedRepos = {
      tenant: AppDataSource.getRepository(Tenant),
      user: AppDataSource.getRepository(User),
      profile: AppDataSource.getRepository(Profile),
      wallet: AppDataSource.getRepository(EmployeeWallet),
      packages: AppDataSource.getRepository(ServicePackage),
      category: AppDataSource.getRepository(TransactionCategory),
      platformUser: AppDataSource.getRepository(PlatformUser),
    };

    const tenantId = await ensureTenant(repos);
    await ensureAdminUser(repos, tenantId);
    await ensureServicePackages(repos, tenantId);
    await ensureFieldStaff(repos, tenantId);
    await ensureProcessingTypes(tenantId);
    await ensureOpsManager(repos, tenantId);
    await ensureTransactionCategories(repos, tenantId);
    await ensurePlatformAdmin(repos);
    if (shouldSeedDemo) {
      const created = await seedDemoData(AppDataSource, tenantId);
      SeedLogger.log(created ? '\nDemo data created' : '\nDemo data already exists');
    }
    logSeedSummary();
  } catch (error) {
    SeedLogger.error('Seed failed:', error);
    process.exit(1);
  } finally {
    await AppDataSource.destroy();
  }
}

void seed();
