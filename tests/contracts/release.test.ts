import { describe, expect, it } from 'vitest';
import { canonicalJson } from '../../src/agent-contracts';
import {
  LOCK_FILE,
  buildLock,
  diffMirror,
  manifestHash,
  parseLock,
  planMirrorWrite,
  serializeJson,
  sha256Hex,
  verifyRelease,
} from '../../scripts/contracts-release';

const bytes = (text: string) => new TextEncoder().encode(text);
const COMMIT = 'a'.repeat(40);

function releaseOf(entries: Record<string, string>): Map<string, Uint8Array> {
  const files = new Map(Object.entries(entries).map(([path, text]) => [path, bytes(text)]));
  files.set(LOCK_FILE, bytes(serializeJson(buildLock({ files, sourceCommit: COMMIT }))));
  return files;
}

describe('content hash (spec 3.3)', () => {
  it('hashes the RFC 8785 manifest of sorted file hashes', () => {
    const files = new Map([
      ['b.json', bytes('{}\n')],
      ['a.ts', bytes('x\n')],
    ]);
    const { hash, files: map } = manifestHash(files);
    expect(Object.keys(map)).toEqual(['a.ts', 'b.json']);
    expect(map['a.ts']).toBe(sha256Hex(bytes('x\n')));
    const manifest = canonicalJson({ name: 'agent-contracts', major: 1, files: map });
    expect(hash).toBe(`sha256:${sha256Hex(bytes(manifest))}`);
  });

  it('leaves the lock out of the manifest', () => {
    const files = new Map([
      ['a.ts', bytes('x\n')],
      [LOCK_FILE, bytes('{}\n')],
    ]);
    expect(Object.keys(manifestHash(files).files)).toEqual(['a.ts']);
  });

  it('sorts paths by UTF-16 code units', () => {
    const files = new Map([
      ['examples/b.json', bytes('1\n')],
      ['Z.ts', bytes('1\n')],
      ['a.ts', bytes('1\n')],
    ]);
    expect(Object.keys(manifestHash(files).files)).toEqual(['Z.ts', 'a.ts', 'examples/b.json']);
  });

  it('refuses a CR byte', () => {
    expect(() => manifestHash(new Map([['a.ts', bytes('x\r\n')]]))).toThrow(/CR/);
  });
});

describe('lock', () => {
  it('writes the spec key order and a final LF', () => {
    const lock = buildLock({ files: new Map([['a.ts', bytes('x\n')]]), sourceCommit: COMMIT });
    expect(Object.keys(lock)).toEqual(['name', 'major', 'hash', 'files', 'zod', 'schema_draft', 'source_commit']);
    expect(lock).toMatchObject({ name: 'agent-contracts', major: 1, zod: '3.25.76', schema_draft: '2020-12', source_commit: COMMIT });
    expect(serializeJson(lock).endsWith('"\n}\n')).toBe(true);
    expect(parseLock(serializeJson(lock))).toEqual(lock);
  });

  it('refuses a lock with a short source commit or an unknown key', () => {
    const lock = buildLock({ files: new Map([['a.ts', bytes('x\n')]]), sourceCommit: COMMIT });
    expect(() => parseLock(serializeJson({ ...lock, source_commit: 'abc123' }))).toThrow(/source_commit/);
    expect(() => parseLock(serializeJson({ ...lock, extra: 1 }))).toThrow(/key/);
  });
});

describe('release verification (C1)', () => {
  it('a consistent release passes', () => {
    expect(verifyRelease(releaseOf({ 'a.ts': 'x\n', 'examples/b.json': '[]\n' })).problems).toEqual([]);
  });

  it('one changed byte fails (AC01)', () => {
    const release = releaseOf({ 'a.ts': 'x\n' });
    release.set('a.ts', bytes('y\n'));
    expect(verifyRelease(release).problems.join(' ')).toMatch(/hash/);
  });

  it('an extra or a missing file fails', () => {
    const extra = releaseOf({ 'a.ts': 'x\n' });
    extra.set('b.ts', bytes('y\n'));
    expect(verifyRelease(extra).problems.join(' ')).toMatch(/b\.ts/);
    const missing = releaseOf({ 'a.ts': 'x\n', 'b.ts': 'y\n' });
    missing.delete('b.ts');
    expect(verifyRelease(missing).problems.join(' ')).toMatch(/b\.ts/);
  });

  it('a release without a lock fails', () => {
    expect(verifyRelease(new Map([['a.ts', bytes('x\n')]])).problems.join(' ')).toMatch(/lock/);
  });
});

describe('mirrors (C4)', () => {
  const release = releaseOf({ 'a.ts': 'x\n', 'b.json': '{}\n' });

  it('an identical mirror has no drift', () => {
    expect(diffMirror(release, new Map(release))).toEqual({ missing: [], extra: [], changed: [] });
  });

  it('reports missing, extra and changed files', () => {
    const target = new Map(release);
    target.delete('b.json');
    target.set('a.ts', bytes('edited\n'));
    target.set('local.ts', bytes('z\n'));
    expect(diffMirror(release, target)).toEqual({ missing: ['b.json'], extra: ['local.ts'], changed: ['a.ts'] });
  });

  it('a write removes only files of the previous lock', () => {
    const previous = releaseOf({ 'a.ts': 'old\n', 'old.ts': 'gone\n' });
    const target = new Map(previous);
    target.set('notes.md', bytes('kept\n'));
    const previousLock = parseLock(new TextDecoder().decode(previous.get(LOCK_FILE)));
    const plan = planMirrorWrite(release, target, previousLock);
    expect(plan.remove).toEqual(['old.ts']);
    expect(plan.write).toEqual(['a.ts', 'b.json', LOCK_FILE].sort());
  });
});
