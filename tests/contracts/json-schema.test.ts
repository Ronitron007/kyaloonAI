import { describe, expect, it } from 'vitest';
import { buildJsonSchemaDocument, schemaNames } from '../../src/agent-contracts';

type Node = Record<string, unknown>;

function walk(node: unknown, visit: (node: Node) => void): void {
  if (Array.isArray(node)) {
    for (const item of node) walk(item, visit);
    return;
  }
  if (node === null || typeof node !== 'object') return;
  visit(node as Node);
  for (const value of Object.values(node)) walk(value, visit);
}

describe('JSON Schema document (spec 3.2)', () => {
  const doc = buildJsonSchemaDocument();
  const defs = doc['$defs'] as Record<string, unknown>;

  it('is a Draft 2020-12 document with one $def per registered schema', () => {
    expect(doc['$schema']).toBe('https://json-schema.org/draft/2020-12/schema');
    expect(doc['$id']).toBe('urn:kyaloon:agent-contracts:1');
    expect(Object.keys(defs)).toEqual([...schemaNames()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)));
  });

  it('every $ref points at a $def', () => {
    const refs: string[] = [];
    walk(doc, (node) => {
      if (typeof node['$ref'] === 'string') refs.push(node['$ref']);
    });
    expect(refs.length).toBeGreaterThan(100);
    for (const ref of refs) {
      expect(ref.startsWith('#/$defs/')).toBe(true);
      expect(defs[ref.slice('#/$defs/'.length)]).toBeDefined();
    }
  });

  it('closes every object that declares properties', () => {
    const open: string[] = [];
    walk(defs, (node) => {
      const properties = node['properties'];
      if (node['type'] === 'object' && properties !== null && typeof properties === 'object' && Object.keys(properties).length > 0) {
        if (node['additionalProperties'] !== false) open.push(Object.keys(properties).join(','));
      }
    });
    expect(open).toEqual([]);
  });

  it('keeps nested $schema and $id keys out of the $defs', () => {
    for (const def of Object.values(defs)) {
      expect(def).not.toHaveProperty('$schema');
      expect(def).not.toHaveProperty('$id');
    }
  });

  it('is deterministic', () => {
    expect(JSON.stringify(buildJsonSchemaDocument())).toBe(JSON.stringify(doc));
  });

  it('describes the structure that zod checks: bounds, enums and patterns', () => {
    expect(defs['Ref']).toMatchObject({ type: 'integer', minimum: 1, maximum: 2147483647 });
    expect(defs['Stage']).toMatchObject({ enum: expect.arrayContaining(['product', 'payment']) });
    expect(defs['TaskId']).toMatchObject({ type: 'string', pattern: '^task_[0-7][0-9A-HJKMNP-TV-Z]{25}$' });
  });
});
