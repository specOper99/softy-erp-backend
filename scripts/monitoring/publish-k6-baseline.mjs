#!/usr/bin/env node
/**
 * WP-7.3 — Map a k6 --summary-export JSON into docs/performance/baselines/api-p95.json samples.
 *
 * Usage:
 *   k6 run --summary-export=/tmp/k6-summary.json scripts/load-testing/scenarios/booking-flow.js
 *   node scripts/monitoring/publish-k6-baseline.mjs \
 *     --summary=/tmp/k6-summary.json \
 *     --route='GET /api/v1/bookings' \
 *     --metric=http_req_duration \
 *     --env=staging \
 *     --out=../docs/performance/baselines/api-p95.json
 *
 * Without --write, prints the sample JSON to stdout (safe dry-run).
 */

import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BACKEND_ROOT = path.resolve(__dirname, '../..');
const DEFAULT_OUT = path.resolve(BACKEND_ROOT, '../docs/performance/baselines/api-p95.json');

function parseArgs(argv) {
  const out = {
    summary: null,
    route: 'GET /api/v1/unknown',
    metric: 'http_req_duration',
    env: 'staging',
    out: DEFAULT_OUT,
    write: false,
  };
  for (const arg of argv) {
    if (arg.startsWith('--summary=')) out.summary = path.resolve(arg.slice('--summary='.length));
    else if (arg.startsWith('--route=')) out.route = arg.slice('--route='.length);
    else if (arg.startsWith('--metric=')) out.metric = arg.slice('--metric='.length);
    else if (arg.startsWith('--env=')) out.env = arg.slice('--env='.length);
    else if (arg.startsWith('--out=')) out.out = path.resolve(arg.slice('--out='.length));
    else if (arg === '--write') out.write = true;
  }
  return out;
}

function percentileMs(metricBlock, p) {
  if (!metricBlock || typeof metricBlock !== 'object') return null;
  // k6 summary-export shapes vary: values['p(95)'] or percentiles
  const values = metricBlock.values ?? metricBlock;
  const key = `p(${p})`;
  const raw = values[key] ?? values[`p${p}`] ?? values[`P${p}`];
  if (typeof raw !== 'number') return null;
  // k6 http_req_duration is milliseconds in summary export
  return Math.round(raw);
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.summary) {
    console.error('Missing --summary=/path/to/k6-summary.json');
    process.exit(2);
  }

  const summary = JSON.parse(readFileSync(args.summary, 'utf8'));
  const metrics = summary.metrics ?? summary;
  const block = metrics[args.metric];
  const p95 = percentileMs(block, 95);
  const p99 = percentileMs(block, 99);
  if (p95 == null || p99 == null) {
    console.error(
      `Could not read p95/p99 from metric "${args.metric}". Keys: ${block ? Object.keys(block.values ?? block).join(', ') : 'missing'}`,
    );
    process.exit(1);
  }

  const sample = {
    route: args.route,
    p95,
    p99,
    capturedAt: new Date().toISOString(),
    env: args.env,
    source: path.basename(args.summary),
  };

  if (!args.write) {
    console.log(JSON.stringify(sample, null, 2));
    console.log('\n# Dry-run. Re-run with --write to merge into api-p95.json');
    return;
  }

  let doc = {
    version: 1,
    contract: 'docs/MEASUREMENT_CONTRACT.md',
    samples: [],
  };
  try {
    doc = JSON.parse(readFileSync(args.out, 'utf8'));
  } catch {
    // create new
  }
  if (!Array.isArray(doc.samples)) doc.samples = [];
  doc.samples = doc.samples.filter((s) => !(s.route === sample.route && s.env === sample.env));
  doc.samples.push(sample);
  writeFileSync(args.out, JSON.stringify(doc, null, 2) + '\n');
  console.log(`Wrote sample for ${sample.route} → ${args.out}`);
}

main();
