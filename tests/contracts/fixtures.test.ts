import { describe, expect, it } from 'vitest';
import {
  CAPABILITY_CONTRACTS,
  INVARIANTS,
  checkContract,
  compareActionResults,
  parseContract,
  runContractFixture,
  schemaNames,
} from '../../src/agent-contracts';
import invariantsFile from '../../src/contracts/invariants.json';
import { CALL_A, RESULT_A } from './samples';

interface FixtureRecord {
  fixture_id: string;
  schema: string;
  valid: boolean;
  error?: { path: string; rule: string };
}

// Raw text plus JSON.parse: a JSON module import would turn a "__proto__" key into a prototype.
const files = import.meta.glob<string>('../../src/contracts/examples/*.json', { eager: true, import: 'default', query: '?raw' });
const fixtures = Object.values(files).flatMap((text) => JSON.parse(text) as FixtureRecord[]);

describe('contract fixtures (C2)', () => {
  it('loads the example files', () => {
    expect(Object.keys(files).length).toBeGreaterThanOrEqual(10);
  });

  it.each(fixtures.map((fixture) => [fixture.fixture_id, fixture] as const))('%s', (_id, fixture) => {
    expect(runContractFixture(fixture).problems).toEqual([]);
  });

  it('fixture ids are unique', () => {
    const ids = fixtures.map((fixture) => fixture.fixture_id);
    expect(ids.filter((id, i) => ids.indexOf(id) !== i)).toEqual([]);
  });

  it('every registered schema has an accepted and a rejected fixture (AC03)', () => {
    const missing = schemaNames().filter(
      (name) => !fixtures.some((f) => f.schema === name && f.valid) || !fixtures.some((f) => f.schema === name && !f.valid),
    );
    expect(missing).toEqual([]);
  });

  it('every invariant has a failing fixture (AC03)', () => {
    const missing = Object.keys(INVARIANTS).filter((rule) => !fixtures.some((f) => !f.valid && f.error?.rule === rule));
    expect(missing).toEqual([]);
  });

  it('invariants.json lists the same ids and names as the package', () => {
    expect(invariantsFile.invariants.map((entry) => [entry.id, entry.name])).toEqual(Object.entries(INVARIANTS));
  });
});

describe('fixture runner', () => {
  it('reports a valid fixture that the schema rejects, without values', () => {
    const outcome = runContractFixture({ fixture_id: 'runner-bad', schema: 'Ref', valid: true, input: 0 });
    expect(outcome.ok).toBe(false);
    expect(outcome.problems.join(' ')).toContain('shape.Ref.$');
  });

  it('reports a rejected fixture whose error does not match', () => {
    const outcome = runContractFixture({ fixture_id: 'runner-miss', schema: 'Ref', valid: false, input: 0, error: { path: '/x', rule: 'I01' } });
    expect(outcome.ok).toBe(false);
  });

  it('refuses a fixture that names an unknown schema', () => {
    expect(runContractFixture({ fixture_id: 'runner-unknown', schema: 'NoSuchSchema', valid: true, input: 1 }).ok).toBe(false);
    expect(parseContract('ContractFixture', { fixture_id: 'x', schema: 'Ref', valid: true, input: 1 }).ok).toBe(false);
  });

  it('runs the context check of a schema when the fixture has context', () => {
    expect(checkContract('StepResult', RESULT_A, { call_input: CALL_A }).ok).toBe(true);
    const shorter = { ...CALL_A, actions: CALL_A.actions.slice(0, 2) };
    expect(checkContract('StepResult', RESULT_A, { call_input: shorter })).toMatchObject({ ok: false });
  });

  it('compares action results without ms and detail', () => {
    const expected = RESULT_A.results;
    const actual = expected.map((result) => ({ ...result, ms: 12, detail: 'ran once' }));
    expect(compareActionResults(expected, actual)).toBe(true);
    expect(compareActionResults(expected, actual.slice(0, 2))).toBe(false);
  });

  it('a union reports its own path when every branch is the wrong kind', () => {
    const forged = { source: 'server', tool_use_id: 'toolu_a', cause: 'no_response', note: 'x', created_at: '2026-10-04T09:00:00Z' };
    expect(parseContract('BuyingPhoneResult', forged)).toEqual({ ok: false, errors: [{ code: 'invalid_type', path: '', rule: 'shape.BuyingPhoneResult.$' }] });
  });

  it('fixture data may hold keys that contract JSON refuses', () => {
    expect(parseContract('FixtureJsonValue', { constructor: 1, nested: [{ deep: [[1]] }] }).ok).toBe(true);
    expect(parseContract('JsonValue', { constructor: 1 }).ok).toBe(false);
  });

  it('every registry schema name resolves', () => {
    const names = new Set<string>(schemaNames());
    for (const contract of CAPABILITY_CONTRACTS) {
      expect(names.has(contract.input)).toBe(true);
      if (contract.result !== null) expect(names.has(contract.result)).toBe(true);
    }
  });
});
