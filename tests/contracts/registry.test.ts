import { describe, expect, it } from 'vitest';
import { z } from 'zod/v4';
import * as contracts from '../../src/agent-contracts';
import { ActionType, BROWSER_ACTION_CONTRACTS, SIDE_EFFECT_ACTIONS, getBrowserActionContract, type BrowserActionContract } from '../../src/agent-contracts';

describe('schema registry', () => {
  it('every exported zod schema is registered under its export name', () => {
    const exported = Object.entries(contracts)
      .filter(([, value]) => value instanceof z.ZodType)
      .map(([name]) => name)
      .sort();
    expect(exported).toEqual([...contracts.schemaNames()].sort());
  });

  it('getSchema returns the exported schema object', () => {
    for (const name of contracts.schemaNames()) {
      expect(contracts.getSchema(name)).toBe((contracts as Record<string, unknown>)[name]);
    }
  });
});

/** The rows of the registry table in release 4 spec 5.1, read from the spec file itself. */
async function specRegistryRows(): Promise<BrowserActionContract[]> {
  const spec = (await import('../../docs/superpowers/specs/2026-10-10-contract-release-4-design.md?raw')).default;
  const lines = spec.split('\n');
  const header = lines.findIndex((line) => line.startsWith('| type | group | read_kind |'));
  expect(header).toBeGreaterThan(-1);
  const rows: BrowserActionContract[] = [];
  for (const line of lines.slice(header + 2)) {
    if (!line.startsWith('|')) break;
    const cells = line.split('|').slice(1, -1).map((cell) => cell.trim());
    const [type, group, readKind, sideEffect, navigation, settle, deadline, safety] = cells;
    rows.push({
      type: type as BrowserActionContract['type'],
      group: group as BrowserActionContract['group'],
      read_kind: readKind === '–' ? null : (readKind as BrowserActionContract['read_kind']),
      side_effect: sideEffect === 'yes',
      navigation: navigation === 'yes',
      settle: settle as BrowserActionContract['settle'],
      default_deadline_ms: Number(deadline),
      safety: safety as BrowserActionContract['safety'],
    });
  }
  return rows;
}

describe('browser action registry (release 4 spec 5.1)', () => {
  it('has one registry row per action type', () => {
    expect(BROWSER_ACTION_CONTRACTS.map((row) => row.type).sort()).toEqual([...ActionType.options].sort());
    expect(BROWSER_ACTION_CONTRACTS).toHaveLength(31);
  });

  it('lists the rows in the order of ActionType, which is the order of the spec table', () => {
    expect(BROWSER_ACTION_CONTRACTS.map((row) => row.type)).toEqual(ActionType.options);
  });

  it('matches the spec 5.1 table', () => {
    expect(getBrowserActionContract('execute_js')).toEqual({
      type: 'execute_js',
      group: 'power',
      read_kind: 'script',
      side_effect: true,
      navigation: false,
      settle: 'auto',
      default_deadline_ms: 45000,
      safety: 'power',
    });
    expect(getBrowserActionContract('screenshot')).toMatchObject({ group: 'read', read_kind: null, safety: 'mask' });
    expect(getBrowserActionContract('fetch')).toMatchObject({ settle: 'none', default_deadline_ms: 30000 });
    expect(getBrowserActionContract('set_viewport')).toMatchObject({ navigation: true });
  });

  it('copies every row of the spec 5.1 table', async () => {
    const rows = await specRegistryRows();
    expect(rows).toHaveLength(31);
    expect(BROWSER_ACTION_CONTRACTS).toEqual(rows);
  });

  it('has a read kind on exactly the 11 read actions, one kind each', () => {
    const reads = BROWSER_ACTION_CONTRACTS.filter((row) => row.read_kind !== null);
    expect(reads.map((row) => row.type)).toEqual([
      'get_text',
      'get_readable',
      'find_elements',
      'get_page_info',
      'extract',
      'scroll_and_collect',
      'list_tabs',
      'get_cookies',
      'execute_js',
      'fetch',
      'get_location',
    ]);
    expect(reads.map((row) => row.read_kind).sort()).toEqual(
      ['extract', 'text', 'readable', 'elements', 'page_info', 'collect', 'script', 'fetch', 'cookies', 'tabs', 'location'].sort(),
    );
  });

  it('getBrowserActionContract returns the row of the type', () => {
    for (const row of BROWSER_ACTION_CONTRACTS) expect(getBrowserActionContract(row.type)).toBe(row);
  });

  it('is frozen, with frozen rows', () => {
    expect(Object.isFrozen(BROWSER_ACTION_CONTRACTS)).toBe(true);
    for (const row of BROWSER_ACTION_CONTRACTS) expect(Object.isFrozen(row)).toBe(true);
  });

  it('derives SIDE_EFFECT_ACTIONS from the registry', () => {
    expect([...SIDE_EFFECT_ACTIONS]).toEqual(BROWSER_ACTION_CONTRACTS.filter((row) => row.side_effect).map((row) => row.type));
    expect(Object.isFrozen(SIDE_EFFECT_ACTIONS)).toBe(true);
    expect(SIDE_EFFECT_ACTIONS).toContain('execute_js');
    expect(SIDE_EFFECT_ACTIONS).not.toContain('hover');
  });
});
