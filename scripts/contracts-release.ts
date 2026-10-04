// Node 06 release logic: the content hash, the lock and the mirror diff (spec 3.3).
// Pure functions plus node:crypto. The CLIs generate-contracts.ts and sync-contracts.ts
// do the file and git work.
import { createHash } from 'node:crypto';
import { CONTRACT_MAJOR, CONTRACT_NAME, SCHEMA_DRAFT, ZOD_VERSION, canonicalJson } from '../src/agent-contracts';

export const LOCK_FILE = 'contracts.lock.json';
export const SCHEMA_FILE = 'agent-contracts.schema.json';
/** Files that generation writes. Every other file in the folder is an authored input. */
export const GENERATED_FILES: readonly string[] = [SCHEMA_FILE, LOCK_FILE];

export const CANONICAL_DIR = 'src/contracts';
export const APP_MIRROR_DIR = 'src/agent/contracts';
export const REALDOSE_MIRROR_DIR = 'packages/shared/src/agent-contracts';

export interface ContractsLock {
  name: string;
  major: number;
  hash: string;
  files: Record<string, string>;
  zod: string;
  schema_draft: string;
  source_commit: string;
}

const LOCK_KEYS = ['name', 'major', 'hash', 'files', 'zod', 'schema_draft', 'source_commit'];
const FULL_SHA = /^[0-9a-f]{40}$/;
const HASH = /^sha256:[0-9a-f]{64}$/;
const HEX = /^[0-9a-f]{64}$/;

export function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function sha256Hex(data: Uint8Array | string): string {
  return createHash('sha256').update(data).digest('hex');
}

export function isFullSha(value: string): boolean {
  return FULL_SHA.test(value);
}

/** The manifest of spec 3.3: every file except the lock, sorted by UTF-16 code units, LF only. */
export function manifestHash(files: ReadonlyMap<string, Uint8Array>): { hash: string; files: Record<string, string> } {
  const paths = [...files.keys()].filter((path) => path !== LOCK_FILE).sort(compareCodeUnits);
  const map: Record<string, string> = {};
  for (const path of paths) {
    const data = files.get(path);
    if (data === undefined) continue;
    if (data.includes(0x0d)) throw new Error(`${path} has a CR byte. Contract files use LF only.`);
    map[path] = sha256Hex(data);
  }
  const manifest = canonicalJson({ name: CONTRACT_NAME, major: CONTRACT_MAJOR, files: map });
  return { hash: `sha256:${sha256Hex(new TextEncoder().encode(manifest))}`, files: map };
}

/** 2-space JSON with a final LF. Generated files use it so that regeneration is byte-identical. */
export function serializeJson(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

export function buildLock(input: { files: ReadonlyMap<string, Uint8Array>; sourceCommit: string }): ContractsLock {
  const { hash, files } = manifestHash(input.files);
  return { name: CONTRACT_NAME, major: CONTRACT_MAJOR, hash, files, zod: ZOD_VERSION, schema_draft: SCHEMA_DRAFT, source_commit: input.sourceCommit };
}

/** Reads a lock and checks its shape. It throws on any problem. */
export function parseLock(text: string): ContractsLock {
  const value: unknown = JSON.parse(text);
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error('the lock is not a JSON object');
  const lock = value as Record<string, unknown>;
  const keys = Object.keys(lock);
  if (keys.length !== LOCK_KEYS.length || keys.some((key, i) => key !== LOCK_KEYS[i])) {
    throw new Error(`the lock key order must be ${LOCK_KEYS.join(', ')}`);
  }
  const files = lock['files'];
  if (files === null || typeof files !== 'object' || Array.isArray(files)) throw new Error('the lock files field is not an object');
  for (const [path, hex] of Object.entries(files)) {
    if (typeof hex !== 'string' || !HEX.test(hex)) throw new Error(`the lock hash of ${path} is not 64 lowercase hex digits`);
  }
  if (typeof lock['hash'] !== 'string' || !HASH.test(lock['hash'])) throw new Error('the lock hash is not sha256 plus 64 hex digits');
  if (typeof lock['source_commit'] !== 'string' || !isFullSha(lock['source_commit'])) throw new Error('the lock source_commit is not a full commit SHA');
  if (typeof lock['name'] !== 'string' || typeof lock['major'] !== 'number' || typeof lock['zod'] !== 'string' || typeof lock['schema_draft'] !== 'string') {
    throw new Error('the lock name, major, zod or schema_draft field has the wrong type');
  }
  return lock as unknown as ContractsLock;
}

/** C1 for one file set: the lock exists, names this contract and matches the recomputed manifest. */
export function verifyRelease(files: ReadonlyMap<string, Uint8Array>): { lock: ContractsLock | null; problems: string[] } {
  const lockBytes = files.get(LOCK_FILE);
  if (lockBytes === undefined) return { lock: null, problems: [`${LOCK_FILE} is missing`] };
  let lock: ContractsLock;
  try {
    lock = parseLock(new TextDecoder().decode(lockBytes));
  } catch (error) {
    return { lock: null, problems: [`the lock is not valid: ${(error as Error).message}`] };
  }
  const problems: string[] = [];
  if (lock.name !== CONTRACT_NAME || lock.major !== CONTRACT_MAJOR) problems.push(`the lock names ${lock.name}@${lock.major}`);
  let computed: { hash: string; files: Record<string, string> };
  try {
    computed = manifestHash(files);
  } catch (error) {
    return { lock, problems: [...problems, (error as Error).message] };
  }
  for (const path of Object.keys(computed.files)) {
    if (!(path in lock.files)) problems.push(`${path} is not in the lock`);
    else if (lock.files[path] !== computed.files[path]) problems.push(`${path} does not match its lock hash`);
  }
  for (const path of Object.keys(lock.files)) if (!(path in computed.files)) problems.push(`${path} is in the lock but missing`);
  if (computed.hash !== lock.hash) problems.push(`the content hash ${computed.hash} does not match the lock hash ${lock.hash}`);
  return { lock, problems };
}

export interface MirrorDiff {
  missing: string[];
  extra: string[];
  changed: string[];
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/** C4: a mirror must hold exactly the release files, byte for byte, lock included. */
export function diffMirror(release: ReadonlyMap<string, Uint8Array>, target: ReadonlyMap<string, Uint8Array>): MirrorDiff {
  const missing: string[] = [];
  const changed: string[] = [];
  for (const [path, data] of release) {
    const other = target.get(path);
    if (other === undefined) missing.push(path);
    else if (!sameBytes(data, other)) changed.push(path);
  }
  const extra = [...target.keys()].filter((path) => !release.has(path));
  return { missing: missing.sort(compareCodeUnits), extra: extra.sort(compareCodeUnits), changed: changed.sort(compareCodeUnits) };
}

/** The files to write, and the obsolete files of the previous lock to remove. Nothing else is touched. */
export function planMirrorWrite(
  release: ReadonlyMap<string, Uint8Array>,
  target: ReadonlyMap<string, Uint8Array>,
  previousLock: ContractsLock | null,
): { write: string[]; remove: string[] } {
  const diff = diffMirror(release, target);
  const write = [...diff.missing, ...diff.changed].sort(compareCodeUnits);
  const previous = new Set(previousLock === null ? [] : [...Object.keys(previousLock.files), LOCK_FILE]);
  const remove = diff.extra.filter((path) => previous.has(path));
  return { write, remove };
}
