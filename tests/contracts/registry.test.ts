import { describe, expect, it } from 'vitest';
import { z } from 'zod/v4';
import * as contracts from '../../src/agent-contracts';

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
