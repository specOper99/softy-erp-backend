#!/usr/bin/env ts-node

/**
 * Interactive platform superadmin creator.
 * Prefer the packaged entry: `npm run platform:create-admin` (database/create-admin).
 * This script mirrors that path for local/ts-node use.
 */

import 'reflect-metadata';
import { initializeTransactionalContext } from 'typeorm-transactional';

initializeTransactionalContext();

import { NestFactory } from '@nestjs/core';
import { getRepositoryToken } from '@nestjs/typeorm';
import * as readline from 'node:readline';
import type { Repository } from 'typeorm';
import { AppModule } from '../../src/app.module';
import { PasswordHashService } from '../../src/common/services/password-hash.service';
import { toErrorMessage } from '../../src/common/utils/error.util';
import { PlatformUser } from '../../src/modules/platform/domain/entities/platform-user.entity';
import { PlatformRole } from '../../src/modules/platform/domain/enums/platform-role.enum';

const rl = readline.createInterface({
  input: process.stdin,
  output: process.stdout,
});

function question(query: string): Promise<string> {
  return new Promise((resolve) => {
    rl.question(query, resolve);
  });
}

function isValidEmail(email: string): boolean {
  const at = email.indexOf('@');
  if (at <= 0 || at !== email.lastIndexOf('@')) return false;
  const domain = email.slice(at + 1);
  const dot = domain.lastIndexOf('.');
  return dot > 0 && dot < domain.length - 1 && !/\s/.test(email);
}

async function bootstrap() {
  console.info('\n🚀 Platform Superadmin Creation Script\n');

  const app = await NestFactory.createApplicationContext(AppModule);

  try {
    const userRepository = app.get<Repository<PlatformUser>>(getRepositoryToken(PlatformUser));
    const passwordHashService = app.get(PasswordHashService);

    const email = await question('Email address: ');
    const fullName = await question('Full name: ');
    const password = await question('Password (min 12 chars): ');
    const confirmPassword = await question('Confirm password: ');

    if (!email || !fullName || !password) {
      throw new Error('All fields are required');
    }
    if (!isValidEmail(email)) {
      throw new Error('Invalid email format');
    }
    if (password.length < 12) {
      throw new Error('Password must be at least 12 characters');
    }
    if (password !== confirmPassword) {
      throw new Error('Passwords do not match');
    }

    const existing = await userRepository.findOne({
      where: { email: email.toLowerCase() },
    });
    if (existing) {
      throw new Error('User with this email already exists');
    }

    console.info('\n⏳ Hashing password with Argon2id...');
    const passwordHash = await passwordHashService.hash(password);

    const admin = userRepository.create({
      email: email.toLowerCase(),
      fullName,
      passwordHash,
      role: PlatformRole.SUPER_ADMIN,
      status: 'active',
      mfaEnabled: false,
    });
    await userRepository.save(admin);

    console.info('\n✅ Platform Superadmin created successfully!');
    console.info(`  ID:    ${admin.id}`);
    console.info(`  Email: ${admin.email}`);
    console.info('\n⚠️  Enable MFA immediately after first login.');
  } catch (error: unknown) {
    console.error('\n❌ Error:', toErrorMessage(error), '\n');
    process.exit(1);
  } finally {
    rl.close();
    await app.close();
  }
}

void bootstrap();
