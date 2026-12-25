import * as fs from 'node:fs';
import * as path from 'node:path';

const EXCLUDED_DIRS = new Set(['node_modules', 'dist', 'coverage', '.git']);

interface CanonicalEvent {
  name: string;
  publishers: string[];
  consumers: string[];
}

interface EventContract {
  canonicalEvents: CanonicalEvent[];
  notPublishedEvents: string[];
}

interface Mismatch {
  eventName: string;
  kind:
    | 'missing-publisher-file'
    | 'missing-publish-site'
    | 'missing-consumer-file'
    | 'missing-handler'
    | 'unexpected-publisher';
  expected?: string;
  details?: string;
}

function toPosixPath(filePath: string): string {
  return filePath.split(path.sep).join('/');
}

function escapeRegex(value: string): string {
  // Character-class escape for regex metacharacters — String.raw unsafe inside [].
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); // NOSONAR S7780
}

function getSectionLines(content: string, sectionHeading: string): string[] {
  const lines = content.split('\n');
  const startIndex = lines.findIndex((line) => line.trim() === sectionHeading);
  if (startIndex === -1) {
    return [];
  }

  let endIndex = lines.length;
  for (let i = startIndex + 1; i < lines.length; i += 1) {
    if (lines[i]?.startsWith('## ')) {
      endIndex = i;
      break;
    }
  }

  return lines.slice(startIndex + 1, endIndex);
}

function extractBacktickedValues(line: string): string[] {
  const values: string[] = [];
  const matches = line.matchAll(/`([^`]+)`/g);
  for (const match of matches) {
    const value = match[1];
    if (value) {
      values.push(value.trim());
    }
  }
  return values;
}

function isSrcTsPath(value: string): boolean {
  return /^src\/.*\.ts$/.test(value);
}

function resolveListMode(trimmed: string): 'publishers' | 'consumers' | null {
  if (trimmed.startsWith('- Published by:')) {
    return 'publishers';
  }
  if (trimmed.startsWith('- Consumed by:')) {
    return 'consumers';
  }
  return null;
}

function appendEventPaths(current: CanonicalEvent, mode: 'publishers' | 'consumers', trimmed: string): void {
  for (const value of extractBacktickedValues(trimmed)) {
    if (!isSrcTsPath(value)) {
      continue;
    }
    if (mode === 'publishers') {
      current.publishers.push(value);
    } else {
      current.consumers.push(value);
    }
  }
}

function beginCanonicalEvent(
  events: CanonicalEvent[],
  current: CanonicalEvent | null,
  eventName: string,
): CanonicalEvent {
  if (current) {
    events.push(current);
  }
  return { name: eventName, publishers: [], consumers: [] };
}

function parseCanonicalEvents(lines: string[]): CanonicalEvent[] {
  const events: CanonicalEvent[] = [];
  let current: CanonicalEvent | null = null;
  let mode: 'publishers' | 'consumers' | null = null;

  for (const line of lines) {
    const trimmed = line.trim();
    const eventName = /^`(\w+Event)`$/.exec(trimmed)?.[1];
    if (eventName) {
      current = beginCanonicalEvent(events, current, eventName);
      mode = null;
      continue;
    }

    if (!current) {
      continue;
    }

    const nextMode = resolveListMode(trimmed);
    if (nextMode) {
      mode = nextMode;
      continue;
    }

    if (trimmed.startsWith('- ') && mode !== null) {
      appendEventPaths(current, mode, trimmed);
    }
  }

  if (current) {
    events.push(current);
  }

  return events;
}

function parseNotPublishedEvents(lines: string[]): string[] {
  const eventNames = new Set<string>();

  for (const line of lines) {
    const values = extractBacktickedValues(line);
    for (const value of values) {
      if (/^\w+Event$/.test(value) && !value.includes('/')) {
        eventNames.add(value);
      }
    }
  }

  return Array.from(eventNames).sort((a, b) => a.localeCompare(b));
}

function parseEventContract(docContent: string): EventContract {
  const canonicalLines = getSectionLines(docContent, '## Canonical Domain Events (Present + Published)');
  const notPublishedLines = getSectionLines(
    docContent,
    '## Events Present But Not Published (No In-Repo Producer Found)',
  );

  const canonicalEvents = parseCanonicalEvents(canonicalLines);
  const notPublishedEvents = parseNotPublishedEvents(notPublishedLines);

  return { canonicalEvents, notPublishedEvents };
}

function getAllTsFiles(dirPath: string, files: string[] = []): string[] {
  for (const entry of fs.readdirSync(dirPath)) {
    const fullPath = path.join(dirPath, entry);
    const stat = fs.statSync(fullPath);

    if (stat.isDirectory()) {
      if (!EXCLUDED_DIRS.has(entry)) {
        getAllTsFiles(fullPath, files);
      }
      continue;
    }

    if (entry.endsWith('.ts') && !entry.endsWith('.spec.ts') && !entry.endsWith('.d.ts')) {
      files.push(fullPath);
    }
  }

  return files;
}

function hasDirectPublish(content: string, escaped: string): boolean {
  return new RegExp(String.raw`publish\(\s*new\s+` + escaped + String.raw`\b`, 'm').test(content);
}

function hasCollectorPublish(content: string, escaped: string): boolean {
  // Publish-after-commit: collect during TX, drain+publish after commit.
  return new RegExp(String.raw`DomainEventsCollector\.collect\([\s\S]*?new\s+` + escaped + String.raw`\b`, 'm').test(
    content,
  );
}

function hasOutboxTypePublish(content: string, escaped: string): boolean {
  return new RegExp(String.raw`type\s*:\s*['"]` + escaped + `['"]`, 'm').test(content);
}

function collectAssignedEventVariables(content: string, escaped: string): Set<string> {
  const assignmentPattern = new RegExp(String.raw`([A-Za-z_$]\w*)\s*=\s*new\s+` + escaped + String.raw`\b`, 'g');
  const variableNames = new Set<string>();
  for (const match of content.matchAll(assignmentPattern)) {
    if (match[1]) {
      variableNames.add(match[1]);
    }
  }
  return variableNames;
}

function hasVariablePublish(content: string, escaped: string): boolean {
  for (const variableName of collectAssignedEventVariables(content, escaped)) {
    const publishVariablePattern = new RegExp(
      String.raw`publish\(\s*` + escapeRegex(variableName) + String.raw`\s*\)`,
      'm',
    );
    if (publishVariablePattern.test(content)) {
      return true;
    }
  }
  return false;
}

function hasPublishSite(content: string, eventName: string): boolean {
  const escaped = escapeRegex(eventName);
  return (
    hasDirectPublish(content, escaped) ||
    hasCollectorPublish(content, escaped) ||
    hasOutboxTypePublish(content, escaped) ||
    hasVariablePublish(content, escaped)
  );
}

function hasHandlerSite(content: string, eventName: string): boolean {
  const pattern = new RegExp(
    String.raw`EventsHandler\(\s*[^)]*\b` + escapeRegex(eventName) + String.raw`\b[^)]*\)`,
    'm',
  );
  return pattern.test(content);
}

function checkPublisherPath(eventName: string, publisherPath: string): Mismatch | null {
  const absolutePath = path.join(process.cwd(), publisherPath);
  if (!fs.existsSync(absolutePath)) {
    return {
      eventName,
      kind: 'missing-publisher-file',
      expected: publisherPath,
      details: 'Publisher file from docs does not exist',
    };
  }

  const content = fs.readFileSync(absolutePath, 'utf-8');
  if (hasPublishSite(content, eventName)) {
    return null;
  }

  return {
    eventName,
    kind: 'missing-publish-site',
    expected: publisherPath,
    details:
      'Expected eventBus.publish(new EventName), DomainEventsCollector.collect(..., new EventName), or outbox type: EventName pattern not found',
  };
}

function checkConsumerPath(eventName: string, consumerPath: string): Mismatch | null {
  const absolutePath = path.join(process.cwd(), consumerPath);
  if (!fs.existsSync(absolutePath)) {
    return {
      eventName,
      kind: 'missing-consumer-file',
      expected: consumerPath,
      details: 'Consumer file from docs does not exist',
    };
  }

  const content = fs.readFileSync(absolutePath, 'utf-8');
  if (hasHandlerSite(content, eventName)) {
    return null;
  }

  return {
    eventName,
    kind: 'missing-handler',
    expected: consumerPath,
    details: 'Expected @EventsHandler(EventName) pattern not found',
  };
}

function checkCanonicalEvents(contract: EventContract): {
  mismatches: Mismatch[];
  publishersChecked: number;
  consumersChecked: number;
} {
  const mismatches: Mismatch[] = [];
  let publishersChecked = 0;
  let consumersChecked = 0;

  for (const event of contract.canonicalEvents) {
    for (const publisherPath of event.publishers) {
      publishersChecked += 1;
      const mismatch = checkPublisherPath(event.name, publisherPath);
      if (mismatch) {
        mismatches.push(mismatch);
      }
    }

    for (const consumerPath of event.consumers) {
      consumersChecked += 1;
      const mismatch = checkConsumerPath(event.name, consumerPath);
      if (mismatch) {
        mismatches.push(mismatch);
      }
    }
  }

  return { mismatches, publishersChecked, consumersChecked };
}

function checkNotPublishedEvents(contract: EventContract, srcFiles: string[]): Mismatch[] {
  const mismatches: Mismatch[] = [];
  const fileContents = srcFiles.map((file) => ({
    relativePath: toPosixPath(path.relative(process.cwd(), file)),
    content: fs.readFileSync(file, 'utf-8'),
  }));

  for (const eventName of contract.notPublishedEvents) {
    for (const file of fileContents) {
      if (hasPublishSite(file.content, eventName)) {
        mismatches.push({
          eventName,
          kind: 'unexpected-publisher',
          expected: file.relativePath,
          details: 'Event is documented as not published but a publish/outbox site exists',
        });
      }
    }
  }

  return mismatches;
}

function printMismatches(mismatches: Mismatch[]): void {
  for (const mismatch of mismatches) {
    const target = mismatch.expected ? ` (${mismatch.expected})` : '';
    const details = mismatch.details ?? '';
    console.error(`- ${mismatch.eventName} :: ${mismatch.kind}${target}`);
    if (details) {
      console.error(`  ${details}`);
    }
  }
}

function main(): void {
  const docPath = path.join(process.cwd(), 'docs', 'EVENT_CONTRACT.md');
  const srcPath = path.join(process.cwd(), 'src');

  if (!fs.existsSync(docPath)) {
    console.error('ERROR: docs/EVENT_CONTRACT.md not found. Run from project root.');
    process.exit(1);
  }

  if (!fs.existsSync(srcPath)) {
    console.error('ERROR: src directory not found. Run from project root.');
    process.exit(1);
  }

  const docContent = fs.readFileSync(docPath, 'utf-8');
  const contract = parseEventContract(docContent);

  if (contract.canonicalEvents.length === 0) {
    console.error('ERROR: No canonical events parsed from docs/EVENT_CONTRACT.md');
    process.exit(1);
  }

  const srcFiles = getAllTsFiles(srcPath);
  const canonicalCheck = checkCanonicalEvents(contract);
  const notPublishedMismatches = checkNotPublishedEvents(contract, srcFiles);
  const mismatches = [...canonicalCheck.mismatches, ...notPublishedMismatches];

  if (mismatches.length > 0) {
    console.error(`❌ Event contract drift detected (${mismatches.length} mismatch(es)):`);
    printMismatches(mismatches);
    process.exit(1);
  }

  console.log('✅ Event contract checks passed');
  console.log(`   Canonical events checked: ${contract.canonicalEvents.length}`);
  console.log(`   Publisher references checked: ${canonicalCheck.publishersChecked}`);
  console.log(`   Consumer references checked: ${canonicalCheck.consumersChecked}`);
  console.log(`   Not-published events checked: ${contract.notPublishedEvents.length}`);
}

main();
