/** One-off: list non-key throw strings in src (excl. spec) */
import * as fs from 'node:fs';
import * as path from 'node:path';

const SRC = path.join(__dirname, '../../src');
const KEY_LIKE = /^[a-z][a-z0-9_.]*$/;
const EXCEPTION_CALL = /(?:throw\s+)?new\s+\w+Exception\s*\(\s*(['"`])([^'"`]*)\1/g;

function walk(dir: string, out: string[]): void {
  for (const e of fs.readdirSync(dir)) {
    const f = path.join(dir, e);
    if (fs.statSync(f).isDirectory()) {
      if (!['node_modules', 'dist'].includes(e)) walk(f, out);
      continue;
    }
    if (e.endsWith('.ts') && !e.endsWith('.d.ts')) out.push(f);
  }
}

function stripLineComment(line: string): string {
  const hash = line.indexOf('//');
  return hash >= 0 ? line.slice(0, hash) : line;
}

function isEnglishThrowBody(body: string): boolean {
  if (!body || body.includes('${')) return false;
  if (body.includes('.') && KEY_LIKE.test(body)) return false;
  return body.length > 3 && /[a-zA-Z]{3,}/.test(body) && !body.includes('_');
}

function collectBodiesFromLine(line: string): string[] {
  if (!/Exception\s*\(/.test(line)) return [];
  const simplified = stripLineComment(line);
  const bodies: string[] = [];
  const matcher = new RegExp(EXCEPTION_CALL.source, 'g');
  let match: RegExpExecArray | null;
  while ((match = matcher.exec(simplified)) !== null) {
    const body = match[2];
    if (body && isEnglishThrowBody(body)) {
      bodies.push(body);
    }
  }
  return bodies;
}

function recordBody(byText: Map<string, { count: number; files: Set<string> }>, body: string, file: string): void {
  const rec = byText.get(body) ?? { count: 0, files: new Set<string>() };
  rec.count += 1;
  rec.files.add(file);
  byText.set(body, rec);
}

function scanFile(file: string, byText: Map<string, { count: number; files: Set<string> }>): void {
  if (file.endsWith('.spec.ts')) return;
  const lines = fs.readFileSync(file, 'utf-8').split('\n');
  for (const line of lines) {
    for (const body of collectBodiesFromLine(line)) {
      recordBody(byText, body, file);
    }
  }
}

function main(): void {
  const files: string[] = [];
  walk(SRC, files);
  const byText = new Map<string, { count: number; files: Set<string> }>();

  for (const file of files) {
    scanFile(file, byText);
  }

  const sorted = [...byText.entries()].sort((a, b) => b[1].count - a[1].count);
  for (const [text, { count }] of sorted) {
    console.log(`${count}\t${text}`);
  }
}

main();
