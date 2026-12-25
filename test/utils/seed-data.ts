import * as bcrypt from 'bcrypt';
import type { DataSource } from 'typeorm';
import { PasswordHashService } from '../../src/common/services/password-hash.service';
import { toErrorMessage } from '../../src/common/utils/error.util';
import { Client } from '../../src/modules/clients/domain/entities/client.entity';
import { ProcessingType } from '../../src/modules/bookings/domain/entities/processing-type.entity';
import { ServicePackage } from '../../src/modules/catalog/domain/entities/service-package.entity';
import { EmployeeWallet } from '../../src/modules/finance/domain/entities/employee-wallet.entity';
import { ProcessingTypeEligibility } from '../../src/modules/hr/domain/entities/processing-type-eligibility.entity';
import { Profile } from '../../src/modules/hr/domain/entities/profile.entity';
import { PlatformUser } from '../../src/modules/platform/domain/entities/platform-user.entity';
import { PlatformRole } from '../../src/modules/platform/domain/enums/platform-role.enum';
import { Tenant } from '../../src/modules/tenants/domain/entities/tenant.entity';
import { User } from '../../src/modules/users/domain/entities/user.entity';
import { Role } from '../../src/modules/users/domain/enums/role.enum';

import { SubscriptionPlan } from '../../src/modules/tenants/domain/enums/subscription-plan.enum';
import { TEST_SECRETS } from '../secrets';

export async function seedTestDatabase(dataSource: DataSource) {
  const tenantRepo = dataSource.getRepository(Tenant);
  const userRepo = dataSource.getRepository(User);
  const profileRepo = dataSource.getRepository(Profile);
  const walletRepo = dataSource.getRepository(EmployeeWallet);
  const processingTypeRepo = dataSource.getRepository(ProcessingType);
  const packageRepo = dataSource.getRepository(ServicePackage);
  const clientRepo = dataSource.getRepository(Client);
  const platformUserRepo = dataSource.getRepository(PlatformUser);
  const eligibilityRepo = dataSource.getRepository(ProcessingTypeEligibility);

  // Initialize password hash service
  const passwordHashService = new PasswordHashService();

  // 0. Create Platform Users
  const platformAdminEmail = 'admin@erp.soft-y.org';
  const platformAdminPassword = 'SecurePassword123!';
  const platformAdminPasswordHash = await passwordHashService.hash(platformAdminPassword);

  const platformAdmin = await platformUserRepo.findOne({
    where: { email: platformAdminEmail },
  });
  if (!platformAdmin) {
    await platformUserRepo.save(
      platformUserRepo.create({
        email: platformAdminEmail,
        fullName: 'Platform Admin',
        passwordHash: platformAdminPasswordHash,
        role: PlatformRole.SUPER_ADMIN,
        status: 'active',
        mfaEnabled: false,
      }),
    );
  } else {
    // Ensure deterministic credentials for repeatable E2E runs.
    platformAdmin.passwordHash = platformAdminPasswordHash;
    platformAdmin.status = 'active';
    platformAdmin.role = PlatformRole.SUPER_ADMIN;
    platformAdmin.mfaEnabled = false;
    await platformUserRepo.save(platformAdmin);
  }

  // Create MFA platform user
  const mfaUserEmail = 'mfa-user@platform.com';
  const mfaUserPassword = 'SecurePassword123!';
  const mfaUserPasswordHash = await passwordHashService.hash(mfaUserPassword);

  const mfaUser = await platformUserRepo.findOne({
    where: { email: mfaUserEmail },
  });
  if (!mfaUser) {
    await platformUserRepo.save(
      platformUserRepo.create({
        email: mfaUserEmail,
        fullName: 'MFA Test User',
        passwordHash: mfaUserPasswordHash,
        role: PlatformRole.SUPPORT_ADMIN,
        status: 'active',
        mfaEnabled: true,
      }),
    );
  } else {
    // Ensure deterministic credentials + MFA flag for repeatable E2E runs.
    mfaUser.passwordHash = mfaUserPasswordHash;
    mfaUser.status = 'active';
    mfaUser.role = PlatformRole.SUPPORT_ADMIN;
    mfaUser.mfaEnabled = true;
    await platformUserRepo.save(mfaUser);
  }

  // Generate random suffix for isolation
  const suffix = Date.now().toString().slice(-6);
  const tenantSlug = `softy-${suffix}`;

  // 1. Create Tenant
  let tenant = await tenantRepo.findOne({
    where: { slug: tenantSlug },
  });
  if (!tenant) {
    tenant = tenantRepo.create({
      name: `softY ${suffix}`,
      slug: tenantSlug,
      subscriptionPlan: SubscriptionPlan.PRO,
    });
    tenant = await tenantRepo.save(tenant);
  }

  const tenantId = tenant.id;

  // 2. Create/Update Admin
  const adminEmail = `admin-${suffix}@erp.soft-y.org`;
  const adminPassword = process.env.SEED_ADMIN_PASSWORD || TEST_SECRETS.SEED_FALLBACK;
  const adminPasswordHash = await bcrypt.hash(adminPassword, 10);

  let admin = await userRepo.findOne({ where: { email: adminEmail } });
  if (!admin) {
    admin = userRepo.create({
      email: adminEmail,
      passwordHash: adminPasswordHash,
      role: Role.ADMIN,
      isActive: true,
      tenantId,
    });
    admin = await userRepo.save(admin);
  }

  // Sync admin profile/wallet if they exist
  const existingAdminProfile = await profileRepo.findOne({
    where: { userId: admin.id },
  });
  if (!existingAdminProfile) {
    await profileRepo.save(
      profileRepo.create({
        userId: admin.id,
        firstName: 'Admin',
        lastName: 'User',
        baseSalary: 0,
        tenantId,
      }),
    );
  }

  const adminWallet = await walletRepo.findOne({ where: { userId: admin.id } });
  if (!adminWallet) {
    await walletRepo.save(
      walletRepo.create({
        userId: admin.id,
        pendingBalance: 0,
        payableBalance: 0,
        tenantId,
      }),
    );
  }

  // 3. Create/Update Staff
  const staffEmail = `staff-${suffix}@erp.soft-y.org`;
  const staffPassword = process.env.SEED_STAFF_PASSWORD || TEST_SECRETS.SEED_FALLBACK;
  const staffPasswordHash = await bcrypt.hash(staffPassword, 10);

  let staff = await userRepo.findOne({ where: { email: staffEmail } });
  if (!staff) {
    staff = userRepo.create({
      email: staffEmail,
      passwordHash: staffPasswordHash,
      role: Role.FIELD_STAFF,
      isActive: true,
      tenantId,
    });
    staff = await userRepo.save(staff);
  }

  if (!staff) {
    throw new Error('Failed to seed staff user');
  }

  // Sync staff profile/wallet
  const staffProfile = await profileRepo.findOne({
    where: { userId: staff.id },
  });
  if (!staffProfile) {
    try {
      await profileRepo.save(
        profileRepo.create({
          userId: staff.id,
          firstName: 'John',
          lastName: 'Doe',
          jobTitle: 'Photographer',
          baseSalary: 2000,
          tenantId,
        }),
      );
    } catch {
      // Profile already exists
    }
  } else {
    await profileRepo.update({ id: staffProfile.id }, { tenantId });
  }

  const staffWallet = await walletRepo.findOne({
    where: { userId: staff.id },
  });
  if (!staffWallet) {
    try {
      await walletRepo.save(
        walletRepo.create({
          userId: staff.id,
          pendingBalance: 0,
          payableBalance: 0,
          tenantId,
        }),
      );
    } catch {
      // Wallet already exists
    }
  } else {
    await walletRepo.update({ id: staffWallet.id }, { tenantId });
  }

  // 4. Create Package
  const packageName = 'Wedding Premium';
  let pkg = await packageRepo.findOne({
    where: { name: packageName, tenantId },
  });
  if (!pkg) {
    try {
      pkg = await packageRepo.save(
        packageRepo.create({
          name: packageName,
          description: 'Full Package',
          price: 2000,
          tenantId,
        }),
      );
    } catch {
      pkg = await packageRepo.findOne({
        where: { name: packageName, tenantId },
      });
    }
  }

  if (!pkg) {
    throw new Error('Failed to seed/find package');
  }

  // 5. Create Processing Types
  const processingTypeName = 'Photography';
  let processingType = await processingTypeRepo.findOne({
    where: { name: processingTypeName, tenantId, packageId: pkg.id },
  });
  if (!processingType) {
    try {
      processingType = await processingTypeRepo.save(
        processingTypeRepo.create({
          packageId: pkg.id,
          name: processingTypeName,
          description: 'Photos',
          defaultCommissionAmount: 100,
          price: 0,
          sortOrder: 0,
          isActive: true,
          tenantId,
        }),
      );
    } catch {
      processingType = await processingTypeRepo.findOne({
        where: { name: processingTypeName, tenantId, packageId: pkg.id },
      });
    }
  }

  if (!processingType) {
    throw new Error('Failed to seed/find processing type');
  }

  // Create processing eligibility for staff user to allow conflict checks
  try {
    const existingEligibility = await eligibilityRepo.findOne({
      where: { tenantId, userId: staff.id, processingTypeId: processingType.id },
    });
    if (!existingEligibility) {
      await eligibilityRepo.save(
        eligibilityRepo.create({
          tenantId,
          userId: staff.id,
          processingTypeId: processingType.id,
        }),
      );
    }
  } catch {
    // Eligibility may already exist, continue
  }

  // 6. Create Client
  const clientEmail = 'test.client@example.com';
  try {
    let client = await clientRepo.findOne({
      where: { email: clientEmail, tenantId },
    });
    if (!client) {
      try {
        client = await clientRepo.save(
          clientRepo.create({
            name: 'Test Client',
            email: clientEmail,
            phone: '+1234567890',
            tenantId,
          }),
        );
      } catch {
        client = (await clientRepo.findOne({
          where: { email: clientEmail, tenantId },
        })) as Client;
      }
    }

    return { tenantId, tenantSlug, admin, staff, pkg, processingType, client };
  } catch (outerError: unknown) {
    console.error('Seeder error:', toErrorMessage(outerError));
    throw outerError;
  }
}
