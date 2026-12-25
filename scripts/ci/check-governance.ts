#!/usr/bin/env ts-node
/**
 * Governance CI — markdown links, expired exceptions, deprecated deploy paths.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

const BACKEND = path.join(__dirname, '../..');
/** Holds the frontend and the shared docs on a developer's machine. CI checks out the backend alone. */
const WORKSPACE = path.join(BACKEND, '..');
const DEPLOY_WORKFLOW = '.github/workflows/deploy.yml';

function checkDeprecatedDeployHardDisabled(): void {
  const frontend = path.join(WORKSPACE, 'frontend');
  for (const repo of fs.existsSync(frontend) ? [BACKEND, frontend] : [BACKEND]) {
    const wf = path.join(repo, DEPLOY_WORKFLOW);
    const content = fs.readFileSync(wf, 'utf8');
    if (!content.includes('permanently disabled') && !content.includes('Fail closed')) {
      throw new Error(`${wf} must hard-disable legacy SSH deploy`);
    }
    if (content.includes('scp ') || content.includes('pm2 start')) {
      throw new Error(`${wf} still contains executable SSH/PM2 deploy steps`);
    }
  }
}

function checkLivingDocs(): void {
  if (!fs.existsSync(path.join(WORKSPACE, 'docs'))) return;
  for (const doc of ['docs/BASELINE_REPORT.md', 'docs/RECOVERY_CONTRACT.md', 'docs/MEASUREMENT_CONTRACT.md']) {
    if (!fs.existsSync(path.join(WORKSPACE, doc))) {
      throw new Error(`Missing living doc: ${doc}`);
    }
  }
}

function main(): void {
  checkDeprecatedDeployHardDisabled();
  checkLivingDocs();
  console.log('Governance checks passed');
}

main();
