// Node 06: generate or check agent-contracts.schema.json and contracts.lock.json (spec 3.3).
//
//   pnpm contracts:generate [-- --source-commit <full sha>]   write the schema and the lock
//   pnpm contracts:check                                       C1 and C3, writes nothing
//
// Release sequence: commit the authored inputs, run contracts:generate, commit the outputs.
// The lock names the authored-input commit as source_commit. The consumers pin the output commit.
import { execFileSync } from 'node:child_process';
import { lstatSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ZOD_VERSION, buildJsonSchemaDocument } from '../src/agent-contracts';
import {
  CANONICAL_DIR,
  GENERATED_FILES,
  LOCK_FILE,
  SCHEMA_FILE,
  buildLock,
  compareCodeUnits,
  isFullSha,
  parseLock,
  serializeJson,
  verifyRelease,
} from './contracts-release';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DIR = join(ROOT, CANONICAL_DIR);

function fail(message: string): never {
  console.error(`contracts: ${message}`);
  process.exit(1);
}

function git(args: string[]): Buffer {
  return execFileSync('git', ['-C', ROOT, ...args], { maxBuffer: 64 * 1024 * 1024 });
}

/** Every regular file under a folder. A symlink, a hidden file or another file type fails. */
function readTree(dir: string, base = ''): Map<string, Uint8Array> {
  const files = new Map<string, Uint8Array>();
  for (const name of readdirSync(dir).sort(compareCodeUnits)) {
    const path = base === '' ? name : `${base}/${name}`;
    const full = join(dir, name);
    const stat = lstatSync(full);
    if (name.startsWith('.')) fail(`${path} is a hidden file. The contract folder takes no hidden files.`);
    if (stat.isSymbolicLink()) fail(`${path} is a symlink. The contract folder takes no symlinks.`);
    if (stat.isDirectory()) for (const [child, data] of readTree(full, path)) files.set(child, data);
    else if (stat.isFile()) files.set(path, new Uint8Array(readFileSync(full)));
    else fail(`${path} is not a regular file`);
  }
  return files;
}

function installedZodVersion(): string {
  const manifest = JSON.parse(readFileSync(join(ROOT, 'node_modules/zod/package.json'), 'utf8')) as { version?: unknown };
  return typeof manifest.version === 'string' ? manifest.version : '';
}

function hasCommit(sha: string): boolean {
  try {
    git(['cat-file', '-e', `${sha}^{commit}`]);
    return true;
  } catch {
    return false;
  }
}

function authoredFiles(files: ReadonlyMap<string, Uint8Array>): Map<string, Uint8Array> {
  return new Map([...files].filter(([path]) => !GENERATED_FILES.includes(path)));
}

/** Proves that the authored inputs equal the ones in the source commit (spec 3.3). */
function checkAuthoredAgainst(sha: string, authored: ReadonlyMap<string, Uint8Array>): string[] {
  if (!hasCommit(sha)) {
    try {
      git(['fetch', '--no-tags', '--quiet', 'origin', sha]);
    } catch {
      return [`the source commit ${sha} is not available, and a fetch failed`];
    }
    if (!hasCommit(sha)) return [`the source commit ${sha} is not available`];
  }
  const listed = git(['ls-tree', '-r', '-z', '--name-only', sha, '--', CANONICAL_DIR])
    .toString('utf8')
    .split('\0')
    .filter((line) => line !== '')
    .map((path) => path.slice(CANONICAL_DIR.length + 1))
    .filter((path) => !GENERATED_FILES.includes(path));
  const problems: string[] = [];
  for (const path of listed) if (!authored.has(path)) problems.push(`${path} is in ${sha} but not in the working tree`);
  for (const [path, data] of authored) {
    if (!listed.includes(path)) {
      problems.push(`${path} is not in ${sha}`);
      continue;
    }
    const committed = new Uint8Array(git(['cat-file', 'blob', `${sha}:${CANONICAL_DIR}/${path}`]));
    if (Buffer.compare(Buffer.from(committed), Buffer.from(data)) !== 0) problems.push(`${path} differs from ${sha}`);
  }
  return problems;
}

function generated(authored: ReadonlyMap<string, Uint8Array>, sourceCommit: string): { schema: string; lock: string } {
  const schema = serializeJson(buildJsonSchemaDocument());
  const files = new Map(authored);
  files.set(SCHEMA_FILE, new TextEncoder().encode(schema));
  return { schema, lock: serializeJson(buildLock({ files, sourceCommit })) };
}

function write(args: string[]): void {
  const index = args.indexOf('--source-commit');
  const sourceCommit = index >= 0 ? (args[index + 1] ?? '') : git(['rev-parse', 'HEAD']).toString('utf8').trim();
  if (!isFullSha(sourceCommit)) fail('the source commit must be a full 40-character SHA');
  const authored = authoredFiles(readTree(DIR));
  const problems = checkAuthoredAgainst(sourceCommit, authored);
  if (problems.length > 0) fail(`commit the authored inputs first:\n  ${problems.join('\n  ')}`);
  const output = generated(authored, sourceCommit);
  writeFileSync(join(DIR, SCHEMA_FILE), output.schema);
  writeFileSync(join(DIR, LOCK_FILE), output.lock);
  console.log(`contracts: wrote ${SCHEMA_FILE} and ${LOCK_FILE}`);
  console.log(`contracts: hash ${parseLock(output.lock).hash}, source_commit ${sourceCommit}`);
}

function check(): void {
  const files = readTree(DIR);
  const c1 = verifyRelease(files);
  if (c1.problems.length > 0 || c1.lock === null) fail(`C1 failed:\n  ${c1.problems.join('\n  ')}`);
  console.log(`contracts: C1 ok (${c1.lock.hash})`);
  const authored = authoredFiles(files);
  const problems = checkAuthoredAgainst(c1.lock.source_commit, authored);
  if (problems.length > 0) fail(`C3 failed. Regenerate from a commit that holds the authored inputs:\n  ${problems.join('\n  ')}`);
  const output = generated(authored, c1.lock.source_commit);
  const decoder = new TextDecoder();
  if (decoder.decode(files.get(SCHEMA_FILE)) !== output.schema) fail(`C3 failed: ${SCHEMA_FILE} differs from a fresh generation`);
  if (decoder.decode(files.get(LOCK_FILE)) !== output.lock) fail(`C3 failed: ${LOCK_FILE} differs from a fresh generation`);
  console.log('contracts: C3 ok (byte-identical regeneration)');
}

function main(): void {
  const args = process.argv.slice(2);
  if (installedZodVersion() !== ZOD_VERSION) fail(`zod must be ${ZOD_VERSION}. Run pnpm install.`);
  if (args.includes('--write')) write(args);
  else if (args.includes('--check')) check();
  else fail('pass --write or --check');
}

main();
