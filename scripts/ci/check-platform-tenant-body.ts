import * as fs from 'node:fs';
import * as path from 'node:path';

const EXCLUDED_DIRS = new Set(['node_modules', 'dist', 'coverage', '.git']);
const REPORT_FILE_NAME = 'platform-tenant-body-report.txt';

const CONTROLLER_ALLOWLIST = new Set<string>([]);

type RuleId =
  | 'BODY_DECORATOR_TENANT_ID'
  | 'BODY_PARAM_NAMED_TENANT_ID'
  | 'BODY_DTO_CONTAINS_TENANT_ID'
  | 'BODY_PARAM_READS_TENANT_ID'
  | 'CREATE_TENANT_INITIAL_ADMIN_OPTIONAL';

interface Violation {
  file: string;
  line: number;
  rule: RuleId;
  message: string;
  content: string;
}

interface BodyParam {
  name: string;
  typeName: string;
  line: number;
}

interface ImportBinding {
  importedName: string;
  sourceFile: string;
}

interface TypeScanCache {
  [key: string]: boolean;
}

function toPosixPath(filePath: string): string {
  return filePath.split(path.sep).join('/');
}

function escapeRegex(value: string): string {
  // Character-class escape for regex metacharacters — String.raw unsafe inside [].
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); // NOSONAR S7780
}

function getAllFiles(dirPath: string, files: string[] = []): string[] {
  for (const entry of fs.readdirSync(dirPath)) {
    const fullPath = path.join(dirPath, entry);
    const stat = fs.statSync(fullPath);
    if (stat.isDirectory()) {
      if (!EXCLUDED_DIRS.has(entry)) {
        getAllFiles(fullPath, files);
      }
      continue;
    }
    files.push(fullPath);
  }

  return files;
}

function shouldScanFile(relativePath: string): boolean {
  if (!relativePath.startsWith('src/modules/platform/')) {
    return false;
  }

  if (!/controller.*\.ts$/.test(relativePath)) {
    return false;
  }

  if (relativePath.endsWith('.spec.ts') || relativePath.endsWith('.d.ts')) {
    return false;
  }

  if (CONTROLLER_ALLOWLIST.has(relativePath)) {
    return false;
  }

  return true;
}

function getLineNumberForIndex(content: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index; i += 1) {
    if (content[i] === '\n') {
      line += 1;
    }
  }
  return line;
}

function bindImportSpecifier(bindings: Map<string, ImportBinding>, trimmed: string, sourceFile: string): void {
  const aliasMatch = /^([A-Za-z_$][A-Za-z0-9_$]*)\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*)$/.exec(trimmed);
  if (aliasMatch?.[1] && aliasMatch[2]) {
    bindings.set(aliasMatch[2], { importedName: aliasMatch[1], sourceFile });
    return;
  }

  if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(trimmed)) {
    bindings.set(trimmed, { importedName: trimmed, sourceFile });
  }
}

function parseNamedImports(content: string, absoluteFilePath: string): Map<string, ImportBinding> {
  const bindings = new Map<string, ImportBinding>();
  const importRegex = /import\s*\{([^}]+)\}\s*from\s*['"]([^'"]+)['"]/g;

  for (const match of content.matchAll(importRegex)) {
    const rawBindings = match[1];
    const source = match[2];

    if (!rawBindings || !source?.startsWith('.')) {
      continue;
    }

    const sourceFile = resolveImportPath(absoluteFilePath, source);
    if (!sourceFile) {
      continue;
    }

    for (const rawBinding of rawBindings.split(',')) {
      const trimmed = rawBinding.trim();
      if (trimmed) {
        bindImportSpecifier(bindings, trimmed, sourceFile);
      }
    }
  }

  return bindings;
}

function resolveImportPath(fromFile: string, importPath: string): string | null {
  const baseDir = path.dirname(fromFile);
  const candidatePaths = [path.resolve(baseDir, `${importPath}.ts`), path.resolve(baseDir, importPath, 'index.ts')];

  for (const candidate of candidatePaths) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      return candidate;
    }
  }

  return null;
}

function sliceBalancedBraceBody(content: string, openBraceIndex: number): string | null {
  let depth = 0;
  for (let i = openBraceIndex; i < content.length; i += 1) {
    const char = content[i];
    if (char === '{') {
      depth += 1;
      continue;
    }
    if (char === '}') {
      depth -= 1;
      if (depth === 0) {
        return content.slice(openBraceIndex + 1, i);
      }
    }
  }
  return null;
}

function findClassBody(content: string, className: string): string | null {
  const classStartRegex = new RegExp(String.raw`(?:export\s+)?class\s+` + escapeRegex(className) + String.raw`\b`);
  const classStartMatch = classStartRegex.exec(content);
  if (classStartMatch?.index === undefined) {
    return null;
  }

  const openBraceIndex = content.indexOf('{', classStartMatch.index);
  if (openBraceIndex === -1) {
    return null;
  }

  return sliceBalancedBraceBody(content, openBraceIndex);
}

function classBodyContainsTenantId(classBody: string): boolean {
  // Linear scan — avoid `\s*[!?]?\s*` which Sonar S8786 flags for backtracking.
  return /\btenantId[!?]?\s*:/.test(classBody);
}

function bodyTypeContainsTenantId(
  typeName: string,
  controllerFilePath: string,
  controllerContent: string,
  importBindings: Map<string, ImportBinding>,
  cache: TypeScanCache,
): boolean {
  const cacheKey = `${controllerFilePath}::${typeName}`;
  const cached = cache[cacheKey];
  if (cached !== undefined) {
    return cached;
  }

  const localClassBody = findClassBody(controllerContent, typeName);
  if (localClassBody) {
    const result = classBodyContainsTenantId(localClassBody);
    cache[cacheKey] = result;
    return result;
  }

  const importBinding = importBindings.get(typeName);
  if (!importBinding) {
    cache[cacheKey] = false;
    return false;
  }

  const importedContent = fs.readFileSync(importBinding.sourceFile, 'utf-8');
  const importedClassBody = findClassBody(importedContent, importBinding.importedName);
  if (!importedClassBody) {
    cache[cacheKey] = false;
    return false;
  }

  const result = classBodyContainsTenantId(importedClassBody);
  cache[cacheKey] = result;
  return result;
}

function isCommentLine(line: string): boolean {
  const trimmed = line.trim();
  return trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*') || trimmed.startsWith('*/');
}

interface BodyDeclScanContext {
  relativePath: string;
  line: number;
  lineContent: string;
  decoratorArg: string;
  paramName: string;
  typeName: string;
  filePath: string;
  content: string;
  importBindings: Map<string, ImportBinding>;
  cache: TypeScanCache;
}

function pushBodyDeclViolations(violations: Violation[], ctx: BodyDeclScanContext): void {
  if (/['"`]tenantId['"`]/.test(ctx.decoratorArg)) {
    violations.push({
      file: ctx.relativePath,
      line: ctx.line,
      rule: 'BODY_DECORATOR_TENANT_ID',
      message: 'Platform controller reads tenantId directly from @Body(...).',
      content: ctx.lineContent,
    });
  }

  if (ctx.paramName === 'tenantId') {
    violations.push({
      file: ctx.relativePath,
      line: ctx.line,
      rule: 'BODY_PARAM_NAMED_TENANT_ID',
      message: 'Platform controller accepts tenantId as a @Body() parameter.',
      content: ctx.lineContent,
    });
  }

  if (bodyTypeContainsTenantId(ctx.typeName, ctx.filePath, ctx.content, ctx.importBindings, ctx.cache)) {
    violations.push({
      file: ctx.relativePath,
      line: ctx.line,
      rule: 'BODY_DTO_CONTAINS_TENANT_ID',
      message: `@Body() DTO type ${ctx.typeName} contains tenantId.`,
      content: ctx.lineContent,
    });
  }
}

function collectBodyParamDeclViolations(
  content: string,
  lines: string[],
  relativePath: string,
  filePath: string,
  importBindings: Map<string, ImportBinding>,
  cache: TypeScanCache,
  bodyParams: BodyParam[],
): Violation[] {
  const violations: Violation[] = [];
  const bodyParamRegex =
    /@Body\s*\(([^)]*)\)\s*(?:public|private|protected|readonly\s+)?([A-Za-z_$][A-Za-z0-9_$]*)\s*:\s*([A-Za-z_$][A-Za-z0-9_$]*)/g;

  for (const match of content.matchAll(bodyParamRegex)) {
    const decoratorArg = (match[1] ?? '').trim();
    const paramName = match[2];
    const typeName = match[3];
    const index = match.index;

    if (!paramName || !typeName || index === undefined) {
      continue;
    }

    const line = getLineNumberForIndex(content, index);
    const lineContent = lines[line - 1]?.trim() ?? `${paramName}: ${typeName}`;

    bodyParams.push({ name: paramName, typeName, line });
    pushBodyDeclViolations(violations, {
      relativePath,
      line,
      lineContent,
      decoratorArg,
      paramName,
      typeName,
      filePath,
      content,
      importBindings,
      cache,
    });
  }

  return violations;
}

function pushRegexReadViolations(
  violations: Violation[],
  content: string,
  lines: string[],
  relativePath: string,
  regex: RegExp,
  message: string,
): void {
  for (const match of content.matchAll(regex)) {
    const index = match.index;
    if (index === undefined) {
      continue;
    }
    const line = getLineNumberForIndex(content, index);
    const lineContent = lines[line - 1]?.trim() ?? '';
    if (isCommentLine(lineContent)) {
      continue;
    }
    violations.push({
      file: relativePath,
      line,
      rule: 'BODY_PARAM_READS_TENANT_ID',
      message,
      content: lineContent,
    });
  }
}

function collectBodyParamReadViolations(
  content: string,
  lines: string[],
  relativePath: string,
  bodyParams: BodyParam[],
): Violation[] {
  const violations: Violation[] = [];

  for (const bodyParam of bodyParams) {
    const escapedName = escapeRegex(bodyParam.name);
    const dotAccessRegex = new RegExp(String.raw`\b` + escapedName + String.raw`\s*\??\.\s*tenantId\b`, 'g');
    const destructureRegex = new RegExp(
      String.raw`\{[^}]*\btenantId\b[^}]*\}\s*=\s*` + escapedName + String.raw`\b`,
      'g',
    );

    pushRegexReadViolations(
      violations,
      content,
      lines,
      relativePath,
      dotAccessRegex,
      `Platform controller reads tenantId from @Body() parameter ${bodyParam.name}.`,
    );
    pushRegexReadViolations(
      violations,
      content,
      lines,
      relativePath,
      destructureRegex,
      `Platform controller destructures tenantId from @Body() parameter ${bodyParam.name}.`,
    );
  }

  return violations;
}

function scanControllerFile(filePath: string, relativePath: string, cache: TypeScanCache): Violation[] {
  const content = fs.readFileSync(filePath, 'utf-8');
  const lines = content.split('\n');
  const importBindings = parseNamedImports(content, filePath);
  const bodyParams: BodyParam[] = [];

  return [
    ...collectBodyParamDeclViolations(content, lines, relativePath, filePath, importBindings, cache, bodyParams),
    ...collectBodyParamReadViolations(content, lines, relativePath, bodyParams),
  ];
}

function dedupeViolations(violations: Violation[]): Violation[] {
  const seen = new Set<string>();
  const deduped: Violation[] = [];

  for (const violation of violations) {
    const key = `${violation.file}:${violation.line}:${violation.rule}:${violation.content}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    deduped.push(violation);
  }

  return deduped;
}

function sortViolations(violations: Violation[]): Violation[] {
  return [...violations].sort((a, b) => {
    if (a.file !== b.file) {
      return a.file.localeCompare(b.file);
    }
    if (a.line !== b.line) {
      return a.line - b.line;
    }
    return a.rule.localeCompare(b.rule);
  });
}

function buildReport(violations: Violation[], scannedControllerCount: number): string {
  const lines: string[] = [];
  lines.push(
    'Platform Tenant Body Contract Report',
    '====================================',
    `Scanned platform controller files: ${scannedControllerCount}`,
    `Violations: ${violations.length}`,
    '',
  );

  for (const violation of violations) {
    lines.push(
      `- ${violation.file}:${violation.line} [${violation.rule}]`,
      `  ${violation.message}`,
      `  ${violation.content}`,
    );
  }

  return `${lines.join('\n')}\n`;
}

function initialAdminOptionalViolation(
  relativePath: string,
  line: number,
  message: string,
  content: string,
): Violation {
  return {
    file: relativePath,
    line,
    rule: 'CREATE_TENANT_INITIAL_ADMIN_OPTIONAL',
    message,
    content,
  };
}

function scanCreateTenantDtoInitialAdmin(): Violation[] {
  const relativePath = 'src/modules/platform/dto/tenant-management.dto.ts';
  const absolutePath = path.join(process.cwd(), relativePath);
  if (!fs.existsSync(absolutePath)) {
    return [];
  }

  const content = fs.readFileSync(absolutePath, 'utf-8');
  const classBody = findClassBody(content, 'CreateTenantDto');
  if (!classBody) {
    return [
      initialAdminOptionalViolation(
        relativePath,
        1,
        'CreateTenantDto class not found.',
        'export class CreateTenantDto',
      ),
    ];
  }

  const initialAdminPattern =
    /((?:@[A-Za-z]+\([^)]*\)\s*)*)@ValidateNested\(\)\s*@Type\(\(\)\s*=>\s*InitialAdminDto\)\s*initialAdmin:\s*InitialAdminDto;/;
  const initialAdminMatch = initialAdminPattern.exec(classBody);
  if (!initialAdminMatch) {
    return [
      initialAdminOptionalViolation(
        relativePath,
        getLineNumberForIndex(content, content.indexOf('export class CreateTenantDto')),
        'CreateTenantDto.initialAdmin field definition not found.',
        'initialAdmin: InitialAdminDto',
      ),
    ];
  }

  const decoratorBlock = initialAdminMatch[1] ?? '';
  if (!/@IsOptional\s*\(\s*\)/.test(decoratorBlock)) {
    return [];
  }

  return [
    initialAdminOptionalViolation(
      relativePath,
      getLineNumberForIndex(content, content.indexOf('initialAdmin: InitialAdminDto')),
      'CreateTenantDto.initialAdmin must be required (remove @IsOptional).',
      'initialAdmin: InitialAdminDto',
    ),
  ];
}

function main(): void {
  const platformDir = path.join(process.cwd(), 'src', 'modules', 'platform');
  if (!fs.existsSync(platformDir)) {
    console.log('INFO: src/modules/platform directory not found. No platform controllers to check.');
    process.exit(0);
  }

  const allFiles = getAllFiles(platformDir);
  const controllerFiles = allFiles
    .map((filePath) => toPosixPath(path.relative(process.cwd(), filePath)))
    .filter((relativePath) => shouldScanFile(relativePath));

  const cache: TypeScanCache = {};
  let violations: Violation[] = [];

  for (const relativePath of controllerFiles) {
    const absolutePath = path.join(process.cwd(), relativePath);
    violations = violations.concat(scanControllerFile(absolutePath, relativePath, cache));
  }

  violations = violations.concat(scanCreateTenantDtoInitialAdmin());

  const dedupedViolations = sortViolations(dedupeViolations(violations));
  const reportPath = path.join(process.cwd(), REPORT_FILE_NAME);

  if (dedupedViolations.length === 0) {
    if (fs.existsSync(reportPath)) {
      fs.rmSync(reportPath);
    }
    console.log('✅ Platform tenant body contract checks passed');
    console.log(`   Scanned ${controllerFiles.length} platform controller files.`);
    return;
  }

  fs.writeFileSync(reportPath, buildReport(dedupedViolations, controllerFiles.length), 'utf-8');
  console.error(`❌ Found ${dedupedViolations.length} platform tenant body contract violation(s):\n`);
  for (const violation of dedupedViolations) {
    console.error(`${violation.file}:${violation.line} [${violation.rule}]`);
    console.error(`  ${violation.content}`);
  }
  console.error(`\n📄 Report written to ${reportPath}`);
  process.exit(1);
}

main();
