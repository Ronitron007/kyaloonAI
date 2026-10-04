// Node 06: compare or copy the contract mirrors against one immutable release (spec 3.3, C4).
//
//   pnpm contracts:sync -- --source-ref <full sha> [--app <path>] [--realdose <path>] --check
//   pnpm contracts:sync -- --source-ref <full sha> [--app <path>] [--realdose <path>] --write
//
// --check compares only. A missing or unreadable release fails: a network failure is not a pass.
// --write copies the manifest files and the lock after it confirms that the target contract
// folder has no local changes. It never switches branches, stages or commits. It removes a file
// only when the previous lock of that mirror listed it.
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  APP_MIRROR_DIR,
  CANONICAL_DIR,
  LOCK_FILE,
  REALDOSE_MIRROR_DIR,
  compareCodeUnits,
  diffMirror,
  isFullSha,
  parseLock,
  planMirrorWrite,
  verifyRelease,
  type ContractsLock,
} from './contracts-release';

function fail(message: string): never {
  console.error(`contracts-sync: ${message}`);
  process.exit(1);
}

function git(repo: string, args: string[]): Buffer {
  return execFileSync('git', ['-C', repo, ...args], { maxBuffer: 64 * 1024 * 1024 });
}

function option(args: string[], name: string): string | undefined {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
}

/** The release files at one commit. Only regular blobs are allowed. */
function readRelease(repo: string, sha: string): Map<string, Uint8Array> {
  try {
    git(repo, ['cat-file', '-e', `${sha}^{commit}`]);
  } catch {
    fail(`the release ${sha} is not readable in ${repo}`);
  }
  const entries = git(repo, ['ls-tree', '-r', '-z', sha, '--', CANONICAL_DIR]).toString('utf8').split('\0').filter((line) => line !== '');
  const files = new Map<string, Uint8Array>();
  for (const entry of entries) {
    const tab = entry.indexOf('\t');
    const [mode, type] = entry.slice(0, tab).split(' ');
    const path = entry.slice(tab + 1);
    if (type !== 'blob' || (mode !== '100644' && mode !== '100755')) fail(`${path} in ${sha} is not a regular file (mode ${mode ?? '?'})`);
    files.set(path.slice(CANONICAL_DIR.length + 1), new Uint8Array(git(repo, ['cat-file', 'blob', `${sha}:${path}`])));
  }
  if (files.size === 0) fail(`the release ${sha} has no ${CANONICAL_DIR} folder`);
  return files;
}

function readMirror(dir: string, base = ''): Map<string, Uint8Array> {
  const files = new Map<string, Uint8Array>();
  if (!existsSync(dir)) return files;
  for (const name of readdirSync(dir).sort(compareCodeUnits)) {
    const path = base === '' ? name : `${base}/${name}`;
    const full = join(dir, name);
    const stat = lstatSync(full);
    if (stat.isSymbolicLink()) fail(`${full} is a symlink`);
    if (stat.isDirectory()) for (const [child, data] of readMirror(full, path)) files.set(child, data);
    else if (stat.isFile()) files.set(path, new Uint8Array(readFileSync(full)));
    else fail(`${full} is not a regular file`);
  }
  return files;
}

function describeDrift(label: string, diff: ReturnType<typeof diffMirror>): string {
  const parts = [
    diff.missing.length > 0 ? `missing ${diff.missing.join(', ')}` : '',
    diff.extra.length > 0 ? `extra ${diff.extra.join(', ')}` : '',
    diff.changed.length > 0 ? `changed ${diff.changed.join(', ')}` : '',
  ].filter((part) => part !== '');
  return `${label}: drift: ${parts.join('; ')}`;
}

function syncTarget(label: string, repo: string, mirrorDir: string, release: ReadonlyMap<string, Uint8Array>, mode: 'check' | 'write'): boolean {
  const dir = join(repo, mirrorDir);
  if (mode === 'write') {
    const status = git(repo, ['status', '--porcelain=v1', '--untracked-files=all', '--', mirrorDir]).toString('utf8').trim();
    if (status !== '') fail(`${label}: ${mirrorDir} has local changes. Commit or remove them first.`);
    const before = readMirror(dir);
    const lockBytes = before.get(LOCK_FILE);
    let previous: ContractsLock | null = null;
    if (lockBytes !== undefined) {
      try {
        previous = parseLock(new TextDecoder().decode(lockBytes));
      } catch {
        previous = null;
      }
    }
    const plan = planMirrorWrite(release, before, previous);
    for (const path of plan.write) {
      const target = join(dir, path);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, release.get(path) ?? new Uint8Array());
    }
    for (const path of plan.remove) rmSync(join(dir, path));
    console.log(`${label}: wrote ${plan.write.length} file(s), removed ${plan.remove.length}`);
  }
  const diff = diffMirror(release, readMirror(dir));
  if (diff.missing.length + diff.extra.length + diff.changed.length === 0) {
    console.log(`${label}: in sync`);
    return true;
  }
  console.error(describeDrift(label, diff));
  return false;
}

function main(): void {
  const args = process.argv.slice(2);
  const sha = option(args, '--source-ref') ?? '';
  if (!isFullSha(sha)) fail('--source-ref must be a full 40-character commit SHA, never a branch name');
  const mode = args.includes('--write') ? 'write' : args.includes('--check') ? 'check' : fail('pass --check or --write');
  const sourceRepo = resolve(option(args, '--source-repo') ?? resolve(dirname(fileURLToPath(import.meta.url)), '..'));
  const targets: Array<[string, string, string]> = [];
  const app = option(args, '--app');
  const realdose = option(args, '--realdose');
  if (app !== undefined) targets.push(['app', resolve(app), APP_MIRROR_DIR]);
  if (realdose !== undefined) targets.push(['realdose', resolve(realdose), REALDOSE_MIRROR_DIR]);
  if (targets.length === 0) fail('pass --app <path>, --realdose <path> or both');

  const release = readRelease(sourceRepo, sha);
  const verified = verifyRelease(release);
  if (verified.problems.length > 0 || verified.lock === null) fail(`the release ${sha} fails C1:\n  ${verified.problems.join('\n  ')}`);
  console.log(`release ${sha}: ${verified.lock.hash}`);

  let clean = true;
  for (const [label, repo, mirrorDir] of targets) clean = syncTarget(label, repo, mirrorDir, release, mode) && clean;
  if (!clean) process.exit(1);
}

main();
