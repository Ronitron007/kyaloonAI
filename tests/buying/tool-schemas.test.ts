import { describe, expect, it } from 'vitest';
import { z } from 'zod/v4';
import {
  AbortTaskCode,
  ActionType,
  ApprovalKind,
  BROWSER_ACTION_CONTRACTS,
  Expect,
  HandoffKind,
  getCapabilityContract,
  maxUnitPriceInrFor,
  utf8ByteLength,
  validateToolInput,
} from '../../src/agent-contracts';
import { BUYING_DEFINITIONS, DEVICE_TOOL_SPECS, describeBrowserStep, flattenBrowserStepSchema, toModelSchema } from '../../src/buying/tools';
import { schemaErrors } from '../../src/llm/input-schema';
import { DEFAULT_TOOL_ROUTES } from '../../src/llm/tool_routes';
import { dispatchInternalTool } from '../../src/llm/tool_loop';
import { CAPABILITY_DEFINITIONS, TOOL_SPECS, isInternalTool, isServerDataTool, type ToolSpec } from '../../src/llm/tool_specs';
import { checkCall } from '../../src/llm/validate-call';
import { CALL_A, CALL_B, CALL_C, CALL_D, IDENTITY, TARGET } from '../contracts/samples';

const BUYING_SPECS: ToolSpec[] = [...BUYING_DEFINITIONS, ...DEVICE_TOOL_SPECS];
const BUYING_NAMES = ['get_buy_targets', 'start_purchase_task', 'abort_task', 'browser_step', 'confirm_listing', 'request_handoff', 'stop_at_payment'];

const HANDOFF = { status_line: 'Asking you to sign in', kind: 'login', reason: 'The store needs your account.' };
const PAY_LINE = { title: 'Example Whey 2 lb', quantity: 1, unit_price_inr: 2499, line_total_inr: 2499 };

const SAMPLES: Readonly<Record<string, readonly unknown[]>> = {
  get_buy_targets: [{ product_id: 'prod_1', qty: 2 }, { product_id: 'prod_1', pack_id: 'pack_9', qty: 1 }],
  start_purchase_task: [{}],
  abort_task: [{ code: 'price_over_cap', reason: 'Every store is above the cap.' }],
  browser_step: [CALL_A, CALL_B, CALL_C, CALL_D],
  confirm_listing: [{ status_line: 'Checking the pack', verdict: 'exact', evidence: 'Title says 2 lb', observed: { pack: '2 lb' } }],
  request_handoff: [HANDOFF, { ...HANDOFF, kind: 'outside_host', host: 'pay.example' }, { ...HANDOFF, kind: 'stuck', target_ref: 12 }],
  stop_at_payment: [{ summary_line: 'Ready for you to pay', lines: [PAY_LINE], total_inr: 2548, fees_inr: 49 }],
};

function walk(node: unknown, visit: (node: Record<string, unknown>) => void): void {
  if (Array.isArray(node)) {
    for (const item of node) walk(item, visit);
    return;
  }
  if (node === null || typeof node !== 'object') return;
  visit(node as Record<string, unknown>);
  for (const value of Object.values(node)) walk(value, visit);
}

function specOf(name: string): ToolSpec {
  const spec = BUYING_SPECS.find((s) => s.name === name);
  if (spec === undefined) throw new Error(`no spec for ${name}`);
  return spec;
}

const BUY_TARGETS = { identity: IDENTITY, targets: [TARGET], maxUnitPriceInr: maxUnitPriceInrFor(TARGET.expectedPriceInr) };

function realdose(result: unknown) {
  const requests: string[] = [];
  return {
    requests,
    deps: {
      routes: DEFAULT_TOOL_ROUTES,
      openCatalogDb: () => { throw new Error('no catalog in this test'); },
      realdose: {
        baseUrl: 'https://api.kyaloon.test',
        secret: 'test-secret',
        now: () => 1_791_043_200_000,
        fetch: (async (url: string | URL | Request) => {
          requests.push(String(url));
          return new Response(JSON.stringify({ result }), { status: 200 });
        }) as typeof fetch,
      },
      shape: { affiliateTag: '', stripPrices: false },
    },
  };
}

function dispatch(name: string, input: object, result: unknown) {
  const fake = realdose(result);
  const ctx = { env: {} as Env, storage: {} as DurableObjectStorage, user_id: 'u1', chat_id: 'c1', turn_id: 't1', iteration: 1, isCurrent: () => true, serverTools: fake.deps };
  return { fake, out: dispatchInternalTool({ type: 'tool_use', id: 'tu_1_0', name, input }, ctx) };
}

describe('the static tool list (node 14 Q7)', () => {
  it('TOOL_SPECS holds no buying_v1 tool', () => {
    const names = TOOL_SPECS.map((spec) => spec.name);
    expect(names.filter((name) => getCapabilityContract(name)?.release === 'buying_v1')).toEqual([]);
    expect(names).toHaveLength(15);
    expect(CAPABILITY_DEFINITIONS.map((d) => d.name)).toEqual(expect.arrayContaining(['get_buy_targets', 'abort_task', 'start_purchase_task']));
  });

  it('get_buy_targets and abort_task dispatch as internal tools', async () => {
    expect(isInternalTool('get_buy_targets')).toBe(true);
    expect(isInternalTool('abort_task')).toBe(true);
    expect(isServerDataTool('get_buy_targets')).toBe(true);
    expect(isServerDataTool('abort_task')).toBe(false);
    const offered = new Map(BUYING_SPECS.map((spec) => [spec.name, spec]));
    for (const name of ['get_buy_targets', 'abort_task']) {
      const input = SAMPLES[name]![0];
      expect(checkCall({ tool_use_id: 'tu_1_0', tool_index: 0, name, arguments: JSON.stringify(input) }, offered)).toMatchObject({ valid: true, role: 'server' });
    }
    const { fake, out } = dispatch('get_buy_targets', { product_id: 'prod_1', qty: 1 }, BUY_TARGETS);
    expect(await out).toEqual({ ok: true, tool_use_id: 'tu_1_0', result: BUY_TARGETS });
    expect(fake.requests).toEqual(['https://api.kyaloon.test/internal/chat-tools/get_buy_targets']);
  });

  it('an invalid BuyTargets result reaches the model as tool error text', async () => {
    const wrongCap = { ...BUY_TARGETS, maxUnitPriceInr: 1 };
    const outsideScope = { ...BUY_TARGETS, targets: [{ ...TARGET, url: 'https://evil.example/p' }] };
    for (const result of [wrongCap, outsideScope, { targets: 'none' }, 'plain text']) {
      const out = await dispatch('get_buy_targets', { product_id: 'prod_1', qty: 1 }, result).out;
      expect(out.ok).toBe(false);
      if (out.ok) continue;
      expect(out.error).toMatch(/purchase/i);
      expect(out.error).not.toContain('evil.example');
    }
  });
});

describe('derived tool schemas (node 14 Q7)', () => {
  it('schemaErrors never refuses a value that zod accepts', () => {
    for (const [name, inputs] of Object.entries(SAMPLES)) {
      for (const input of inputs) {
        expect(validateToolInput(name, input).ok, name).toBe(true);
        expect(schemaErrors(specOf(name).inputSchema, input), name).toEqual([]);
      }
    }
  });

  it('the derived schemas have no $ref and an object root', () => {
    expect(BUYING_SPECS.map((spec) => spec.name).sort()).toEqual([...BUYING_NAMES].sort());
    for (const spec of BUYING_SPECS) {
      expect(spec.inputSchema.type, spec.name).toBe('object');
      expect(spec.inputSchema, spec.name).not.toHaveProperty('$schema');
      walk(spec.inputSchema, (node) => expect(node, spec.name).not.toHaveProperty('$ref'));
    }
    expect(() => toModelSchema(z.string())).toThrow(/object/);
    const Tree: z.ZodType = z.object({ name: z.string(), get children() { return z.array(Tree); } });
    expect(() => toModelSchema(Tree)).toThrow(/\$ref/);
  });

  it('the flat browser_step schema lists all 31 action types', () => {
    const schema = flattenBrowserStepSchema();
    const actions = (schema.properties?.['actions'] ?? {}) as { minItems?: number; maxItems?: number; items?: { properties?: Record<string, { enum?: string[] }>; required?: string[] } };
    const types = actions.items?.properties?.['type']?.enum ?? [];
    expect(types).toHaveLength(31);
    expect([...types].sort()).toEqual([...ActionType.options].sort());
    expect(actions).toMatchObject({ minItems: 1, maxItems: 4, items: { required: ['type'] } });
    expect(schema.required).toEqual(['status_line', 'actions']);
    expect(Object.keys(actions.items?.properties ?? {})).toEqual(expect.arrayContaining(['url', 'target_id', 'ref', 'selector', 'text', 'expect', 'cookies', 'script', 'timeout_ms']));
  });

  it('a field that two action branches define differently keeps only its shared JSON type', () => {
    const actions = flattenBrowserStepSchema().properties?.['actions'] as { items?: { properties?: Record<string, unknown> } };
    expect(actions.items?.properties?.['text']).toEqual({ type: 'string' });
    expect(actions.items?.properties?.['accept']).toEqual({ type: 'boolean' });
  });

  it('describeBrowserStep gives the same bytes twice and one line per type', () => {
    const first = describeBrowserStep(BROWSER_ACTION_CONTRACTS);
    expect(describeBrowserStep(BROWSER_ACTION_CONTRACTS)).toBe(first);
    const lines = first.split('\n');
    for (const type of ActionType.options) expect(lines.filter((line) => line.startsWith(`- ${type}:`)), type).toHaveLength(1);
    expect(first).toMatch(/1 to 4 actions/);
    expect(specOf('browser_step').description).toContain(first);
  });

  it('the batch rules say that an action that does not end ok stops the step (result order I05)', () => {
    expect(describeBrowserStep(BROWSER_ACTION_CONTRACTS).split('\n')).toContain('- An action that does not end ok stops the step. The later actions do not run.');
  });

  it('the descriptions state the length limits that the schemas enforce', () => {
    const limit = (tool: string, key: string) => {
      const field = (specOf(tool).inputSchema.properties as Record<string, { maxLength?: number }>)[key];
      return field?.maxLength;
    };
    expect(specOf('stop_at_payment').description).toContain(`summary_line has at most ${limit('stop_at_payment', 'summary_line')} characters.`);
    expect(specOf('stop_at_payment').description).toContain(`address_label has at most ${limit('stop_at_payment', 'address_label')} characters`);
    expect(specOf('request_handoff').description).toContain(`reason has at most ${limit('request_handoff', 'reason')} characters.`);
  });

  it('the browser_step description names every expect kind of the contract', () => {
    const named = /expect is optional\. Its kind is one of: (.*)\. No other kind exists\./.exec(specOf('browser_step').description)?.[1] ?? '';
    const kinds = named.split(', ').map((item) => item.split(' ')[0]);
    expect(kinds).toEqual(Expect.options.map((branch) => branch.shape.kind.value));
  });

  it('the request_handoff description names exactly the cases that take target_ref', () => {
    const cases = [...HandoffKind.options.filter((kind) => kind !== 'approval').map((kind) => ({ kind })), ...ApprovalKind.options.map((approval) => ({ kind: 'approval', approval }))];
    const takesRef = cases.filter((c) => {
      const input = { ...HANDOFF, ...c, target_ref: 12, ...(c.kind === 'outside_host' ? { host: 'pay.example' } : {}) };
      return validateToolInput('request_handoff', input).ok;
    });
    expect(takesRef).toEqual([{ kind: 'cart_cta' }, { kind: 'stuck' }, { kind: 'approval', approval: 'commit_method_selected' }]);
    expect(specOf('request_handoff').description).toContain('Kind cart_cta, kind stuck and approval commit_method_selected need a target_ref. Give no target_ref with another kind.');
  });

  it('the abort_task description sends an out-of-stock page to a code of the contract', () => {
    expect(AbortTaskCode.options).toContain('out_of_stock');
    expect(specOf('abort_task').description).toContain('When the signals show out_of_stock=true, call it with code out_of_stock. Do not ask the user in text first.');
  });

  it('the buying tool specs stay under 24 KB', () => {
    expect(utf8ByteLength(JSON.stringify(BUYING_SPECS))).toBeLessThan(24 * 1024);
  });
});
