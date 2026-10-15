import { describe, expect, it } from 'vitest';
import {
  canonicalJson,
  normalizeUuid,
  parseContract,
  schemaNames,
  toPaise,
  utf8ByteLength,
  type SchemaName,
} from '../../src/agent-contracts';

function errorsOf(name: SchemaName, value: unknown) {
  const result = parseContract(name, value);
  return result.ok ? [] : result.errors;
}

const HASH = `sha256:${'a'.repeat(64)}`;

describe('JSON values', () => {
  it('a record refuses a __proto__ key instead of dropping it', () => {
    expect(errorsOf('JsonObject', JSON.parse('{"__proto__":{"x":1},"a":1}'))).toEqual([
      { code: 'unknown_key', path: '', rule: 'shape.JsonObject.$' },
    ]);
  });

  it('a nested record refuses constructor and prototype keys', () => {
    // No schema declares a field named "record key", so the error path stops before it.
    expect(errorsOf('JsonValue', { 'record key': [{ constructor: 1 }] })).toEqual([
      { code: 'unknown_key', path: '', rule: 'shape.JsonValue.$' },
    ]);
    expect(parseContract('JsonValue', { 'record key': [{ prototype: 1 }] }).ok).toBe(false);
  });

  it('JSON depth 9 fails and depth 8 passes', () => {
    const nest = (n: number): unknown => (n === 0 ? 1 : [nest(n - 1)]);
    expect(parseContract('JsonValue', nest(8)).ok).toBe(true);
    expect(errorsOf('JsonValue', nest(9))).toContainEqual({ code: 'out_of_bounds', path: '', rule: 'shape.JsonValue.$' });
  });

  it('an object with 101 keys fails and 100 keys pass', () => {
    const keys = (n: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`k${i}`, i]));
    expect(parseContract('JsonObject', keys(100)).ok).toBe(true);
    expect(errorsOf('JsonObject', keys(101))[0]?.code).toBe('out_of_bounds');
  });

  it('JSON numbers are finite and strings are well-formed', () => {
    expect(parseContract('JsonValue', [1, 'a', null, true, { b: 2.5 }]).ok).toBe(true);
    expect(parseContract('JsonValue', Number.POSITIVE_INFINITY).ok).toBe(false);
    expect(errorsOf('JsonValue', ['ok', 'bad \udc00'])[0]?.code).toBe('invalid_unicode');
  });
});

describe('errors', () => {
  it('an unknown key reports the object path, never the key', () => {
    expect(errorsOf('ContractId', { name: 'agent-contracts', major: 1, hash: HASH, secret_x: 1 })).toEqual([
      { code: 'unknown_key', path: '', rule: 'shape.ContractId.$' },
    ]);
  });

  it('a wrong field reports its pointer and its declared rule', () => {
    expect(errorsOf('ContractId', { name: 'agent-contracts', major: 2, hash: HASH })).toEqual([
      { code: 'invalid_format', path: '/major', rule: 'shape.ContractId.major' },
    ]);
    expect(errorsOf('ContractId', { name: 'agent-contracts', major: 1 })).toEqual([
      { code: 'invalid_type', path: '/hash', rule: 'shape.ContractId.hash' },
    ]);
  });

  it('an error never holds the rejected value', () => {
    const errors = errorsOf('StatusLine', 'x'.repeat(61));
    expect(errors).toEqual([{ code: 'out_of_bounds', path: '', rule: 'shape.StatusLine.$' }]);
    expect(JSON.stringify(errors)).not.toContain('xxx');
  });

  it('an unknown schema name is a programming error', () => {
    expect(() => parseContract('NoSuchSchema' as SchemaName, 1)).toThrow(/unknown contract schema/);
  });
});

describe('strings', () => {
  it('a lone surrogate fails with invalid_unicode', () => {
    expect(errorsOf('StatusLine', 'Adding \ud800 to cart')).toEqual([
      { code: 'invalid_unicode', path: '', rule: 'shape.StatusLine.$' },
    ]);
  });

  it('a status line is one line with a visible character', () => {
    expect(parseContract('StatusLine', 'Adding the 2 lb pack to the cart').ok).toBe(true);
    for (const bad of ['', '   ', 'two\nlines', 'tab\there', 'x'.repeat(61), 'sep\u2028line']) {
      expect(parseContract('StatusLine', bad).ok).toBe(false);
    }
  });

  it('an Id has 1..128 units and no control character', () => {
    expect(parseContract('Id', 'toolu_01ABC').ok).toBe(true);
    for (const bad of ['', 'a'.repeat(129), 'a\u0000b', 'a\u0085b']) expect(parseContract('Id', bad).ok).toBe(false);
  });

  it('tool names are snake case from a letter', () => {
    expect(parseContract('ToolName', 'browser_step').ok).toBe(true);
    for (const bad of ['BrowserStep', '1tool', '_x', `a${'b'.repeat(64)}`]) expect(parseContract('ToolName', bad).ok).toBe(false);
  });
});

describe('numbers', () => {
  it('money takes at most two decimals', () => {
    for (const ok of [0, 19.99, 2548.55, 999999.99, 1000000]) expect(parseContract('InrAmount', ok).ok).toBe(true);
    for (const bad of [0.1 + 0.2, 1.005, 1e-7, -1, 1000000.01, Number.NaN]) {
      expect(parseContract('InrAmount', bad).ok).toBe(false);
    }
    expect(toPaise(2548.55)).toBe(254855);
    expect(toPaise(0.29)).toBe(29);
  });

  it('seq is a safe whole number and a ref is 1..2,147,483,647', () => {
    expect(parseContract('Seq', 0).ok).toBe(true);
    for (const bad of [-1, 1.5, 2 ** 60]) expect(parseContract('Seq', bad).ok).toBe(false);
    expect(parseContract('Ref', 2_147_483_647).ok).toBe(true);
    for (const bad of [0, 2_147_483_648]) expect(parseContract('Ref', bad).ok).toBe(false);
  });

  it('a duration is a whole number of milliseconds of at most one day', () => {
    expect(parseContract('DurationMs', 86_400_000).ok).toBe(true);
    expect(parseContract('DurationMs', 86_400_001).ok).toBe(false);
  });
});

describe('identifiers', () => {
  it('UUIDs accept either case and normalize to lower case', () => {
    expect(parseContract('Uuid', '0F8FAD5B-D9CB-469F-A165-70867728950E').ok).toBe(true);
    expect(parseContract('Uuid', '0f8fad5b-d9cb-469f-a165-70867728950e').ok).toBe(true);
    expect(parseContract('Uuid', '0f8fad5bd9cb469fa16570867728950e').ok).toBe(false);
    expect(normalizeUuid('0F8FAD5B-D9CB-469F-A165-70867728950E')).toBe('0f8fad5b-d9cb-469f-a165-70867728950e');
  });

  it('TaskId takes canonical ULIDs', () => {
    expect(parseContract('TaskId', 'task_01J9ZQ3W4X5Y6Z7A8B9C0D1E2F').ok).toBe(true);
    for (const bad of ['task_81J9ZQ3W4X5Y6Z7A8B9C0D1E2F', 'task_01j9zq3w4x5y6z7a8b9c0d1e2f', 'task_01J9ZQ3W4X5Y6Z7A8B9C0D1E2', 'task_01J9ZQ3W4X5Y6Z7A8B9C0D1EIL']) {
      expect(parseContract('TaskId', bad).ok).toBe(false);
    }
  });

  it('a contract hash is sha256 plus 64 lowercase hex digits', () => {
    expect(parseContract('Sha256', HASH).ok).toBe(true);
    expect(parseContract('Sha256', HASH.toUpperCase()).ok).toBe(false);
  });

  it('a screenshot id is scr_ plus 8..64 URL-safe characters', () => {
    expect(parseContract('ScreenshotId', 'scr_ABCdef12').ok).toBe(true);
    expect(parseContract('ScreenshotId', 'scr_short').ok).toBe(false);
  });
});

describe('hosts, URLs and times', () => {
  it('hosts follow the spec 4 rules', () => {
    for (const ok of ['www.amazon.in', 'xn--80ak6aa92e.com', 'invalid.local']) expect(parseContract('Hostname', ok).ok).toBe(true);
    for (const bad of ['Amazon.in', 'amazon', '192.168.1.1', '*.amazon.in', 'amazon.in:443', '-a.in', 'a..in', `${'a'.repeat(64)}.in`]) {
      expect(parseContract('Hostname', bad).ok).toBe(false);
    }
  });

  it('URLs are absolute HTTPS without credentials, IP literals or other ports', () => {
    for (const ok of ['https://www.amazon.in/dp/B000000001?th=1', 'https://shop.example', 'https://shop.example:443/p/whey#reviews']) {
      expect(parseContract('HttpsUrl', ok).ok).toBe(true);
    }
    for (const bad of ['http://a.in/', 'https://u:p@a.in/', 'https://a.in:8443/', 'https://1.2.3.4/', 'https://a.in/%zz', 'https://a.in/a b', `https://a.in/${'p'.repeat(2048)}`]) {
      expect(parseContract('HttpsUrl', bad).ok).toBe(false);
    }
  });

  it('a snapshot URL has a path and no query or fragment, or is the sentinel', () => {
    expect(parseContract('SnapshotUrl', 'https://shop.example/p/whey').ok).toBe(true);
    expect(parseContract('SnapshotUrl', 'https://invalid.local/unavailable').ok).toBe(true);
    for (const bad of ['https://shop.example', 'https://shop.example/p?x=1', 'https://shop.example/p#a']) {
      expect(parseContract('SnapshotUrl', bad).ok).toBe(false);
    }
  });

  it('IsoTime checks the calendar and needs Z', () => {
    expect(parseContract('IsoTime', '2026-02-28T10:00:00.123Z').ok).toBe(true);
    expect(parseContract('IsoTime', '2028-02-29T23:59:59Z').ok).toBe(true);
    for (const bad of ['2026-02-29T10:00:00Z', '2026-02-30T10:00:00Z', '2026-02-28T10:00:00+05:30', '2026-02-28T24:00:00Z', '2026-02-28T10:00Z', '2026-02-28T10:00:00.1234Z']) {
      expect(parseContract('IsoTime', bad).ok).toBe(false);
    }
  });
});

describe('canonical JSON and bytes', () => {
  it('canonicalJson sorts keys by code unit and keeps ECMAScript numbers', () => {
    expect(canonicalJson({ b: 1, a: [true, null, 1.5e-7, 'é'] })).toBe('{"a":[true,null,1.5e-7,"é"],"b":1}');
    expect(canonicalJson({ 'é': 1, z: 2, Z: 3 })).toBe('{"Z":3,"z":2,"é":1}');
  });

  it('utf8ByteLength counts multi-byte text', () => {
    expect(utf8ByteLength('₹2,548')).toBe(8);
    expect(utf8ByteLength('😀')).toBe(4);
    expect(utf8ByteLength('\ud800')).toBe(3);
  });
});

describe('registry', () => {
  it('registers the primitive schemas by stable names', () => {
    expect(schemaNames()).toEqual(expect.arrayContaining([
      'JsonValue', 'JsonObject', 'Id', 'ToolName', 'Uuid', 'ToolUseId', 'RunId', 'TaskId', 'Seq', 'Ref', 'IsoTime',
      'EpochMs', 'DurationMs', 'Hostname', 'StatusLine', 'HttpsUrl', 'SnapshotUrl', 'InrAmount', 'Sha256', 'ContractId', 'ScreenshotId',
    ]));
  });
});
