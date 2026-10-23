import { describe, expect, it } from 'vitest';
import {
  CAPABILITY_CONTRACTS,
  DISABLED_TOOL_NAMES,
  RESERVED_TOOL_NAMES,
  getCapabilityContract,
  isEligibleTarget,
  isHostInScope,
  maxUnitPriceInrFor,
  parseContract,
  schemaNames,
  validateTargetForTask,
  validateToolInput,
  type SchemaName,
  type Target,
  type TaskSpec,
} from '../../src/agent-contracts';
import { ANSWER_CARD } from './samples';

function errorsOf(name: SchemaName, value: unknown) {
  const result = parseContract(name, value);
  return result.ok ? [] : result.errors;
}

const UUID_A = '0f8fad5b-d9cb-469f-a165-70867728950e';
const UUID_B = '7c9e6679-7425-40de-944b-e07fc1f90ae7';
const HASH = `sha256:${'c'.repeat(64)}`;
const TASK_ID = 'task_01J9ZQ3W4X5Y6Z7A8B9C0D1E2F';

const IDENTITY = {
  brand: 'Example',
  name: 'Example Whey 2 lb',
  form: 'powder',
  strengthPerServing: 24,
  strengthUnit: 'g',
  packQuantity: 907,
  packUnit: 'g',
  gtin: '8901234567890',
  asin: 'B0EXAMPLE1',
};

const TARGET: Target = {
  targetId: 't1',
  marketplace: 'amazon',
  domain: 'amazon.in',
  url: 'https://www.amazon.in/dp/B0EXAMPLE1',
  entry: 'pdp',
  expectedPriceInr: 2499,
  priceSource: 'live',
  observedAt: '2026-10-04T08:00:00Z',
  packMatch: 'same_pack',
  availability: 'in_stock',
  merchantName: 'Example Store',
  affiliateDecorated: false,
  policyMode: 'agent',
  scopeHosts: ['amazon.in'],
};

const CART_ADD: Target = {
  ...TARGET,
  targetId: 't2',
  entry: 'amazon_cart_add',
  url: 'https://www.amazon.in/gp/aws/cart/add.html?ASIN.1=B0EXAMPLE1&Quantity.1=1',
};

const SPEC: TaskSpec = {
  task_id: TASK_ID,
  created_at: '2026-10-04T08:05:00Z',
  identity: IDENTITY,
  targets: [TARGET],
  caps: { quantity: 1, max_unit_price_inr: 2873.85, max_total_inr: 5000, max_steps: 40, max_active_minutes: 15, max_cost_usd: 0.6 },
};

const STATE = {
  task_id: TASK_ID,
  revision: 3,
  contracts: { name: 'agent-contracts', major: 1, hash: HASH },
  status: 'running',
  spec: SPEC,
  settings: { max_total_inr: 3000, auto_pick_address: false, auto_apply_coupon: false },
  step_count: 2,
  active_run_id: UUID_A,
  executor: { executor_id: UUID_B, connection_id: UUID_A },
  pending: { tool_use_id: 'toolu_9', name: 'browser_step', phase: 'device', expires_at: 1_790_000_000_000 },
};

describe('capability registry (spec 6.1)', () => {
  it('names are unique and every schema name resolves', () => {
    const names = CAPABILITY_CONTRACTS.map((c) => c.name);
    expect(new Set(names).size).toBe(names.length);
    const registered = new Set<string>(schemaNames());
    for (const contract of CAPABILITY_CONTRACTS) {
      expect(registered.has(contract.input)).toBe(true);
      if (contract.result !== null) expect(registered.has(contract.result)).toBe(true);
    }
  });

  it('keeps the chat v1 roles and waits', () => {
    expect(getCapabilityContract('search_products')).toMatchObject({ role: 'server', continuation: 'continue_loop', projection: 'activity', result: null });
    expect(getCapabilityContract('render_products')).toMatchObject({ role: 'display', continuation: 'ack_only', projection: 'card' });
    expect(getCapabilityContract('show_multiple_choice_questions')).toMatchObject({
      role: 'human',
      result: 'HumanAnswer',
      continuation: 'new_run',
      wait: { kind: 'fixed', ms: 600_000 },
    });
    expect(getCapabilityContract('get_buy_targets')).toMatchObject({ role: 'server', release: 'buying_v1', result: 'BuyTargets' });
  });

  it('record_order is reserved and get_prices is disabled, so neither is offered', () => {
    expect(RESERVED_TOOL_NAMES).toContain('record_order');
    expect(DISABLED_TOOL_NAMES).toContain('get_prices');
    expect(getCapabilityContract('record_order')).toBeUndefined();
    expect(getCapabilityContract('get_prices')).toBeUndefined();
  });

  it('validates a live tool input against the registry schema', () => {
    expect(validateToolInput('render_products', { products: [{ id: 'p1' }] }).ok).toBe(true);
    expect(validateToolInput('render_products', { products: [] }).ok).toBe(false);
    expect(validateToolInput('no_such_tool', {})).toEqual({
      ok: false,
      errors: [{ code: 'invalid_format', path: '/name', rule: 'shape.ToolUseBlock.name' }],
    });
  });

  it('render_answer_card is a chat v1 display row for the gated answer card', () => {
    expect(getCapabilityContract('render_answer_card')).toEqual({
      name: 'render_answer_card',
      role: 'display',
      release: 'chat_v1',
      input: 'RenderAnswerCardInput',
      result: null,
      continuation: 'ack_only',
      projection: 'card',
      wait: { kind: 'none' },
    });
    expect(validateToolInput('render_answer_card', ANSWER_CARD)).toEqual({ ok: true, value: ANSWER_CARD });
  });

  it('get_category_context, find_products and publish_answer are chat v1 server rows', () => {
    for (const name of ['get_category_context', 'find_products', 'publish_answer']) {
      expect(getCapabilityContract(name)).toEqual({
        name,
        role: 'server',
        release: 'chat_v1',
        input: 'ServerToolInput',
        result: null,
        continuation: 'continue_loop',
        projection: 'activity',
        wait: { kind: 'none' },
      });
    }
  });
});

describe('buy targets (spec 6.2)', () => {
  it('scope matching is label-aware', () => {
    expect(isHostInScope('www.amazon.in', ['amazon.in'])).toBe(true);
    expect(isHostInScope('amazon.in', ['amazon.in'])).toBe(true);
    expect(isHostInScope('evilamazon.in', ['amazon.in'])).toBe(false);
    expect(isHostInScope('amazon.in.evil.com', ['amazon.in'])).toBe(false);
  });

  it('the task cap is max(price x 1.15, price + 150), rounded up to the paise', () => {
    expect(maxUnitPriceInrFor(2499)).toBe(2873.85);
    expect(maxUnitPriceInrFor(499)).toBe(649);
    expect(maxUnitPriceInrFor(1000.01)).toBe(1150.02);
  });

  it('identity needs pack quantity and unit together, a GTIN check digit and an uppercase ASIN', () => {
    expect(parseContract('Identity', IDENTITY).ok).toBe(true);
    const { packUnit: _unit, ...noUnit } = IDENTITY;
    expect(errorsOf('Identity', noUnit)).toContainEqual({ code: 'invalid_type', path: '/packUnit', rule: 'shape.Identity.packUnit' });
    expect(errorsOf('Identity', { ...IDENTITY, gtin: '8901234567891' })).toContainEqual({ code: 'invalid_format', path: '/gtin', rule: 'shape.Identity.gtin' });
    expect(parseContract('Identity', { ...IDENTITY, asin: 'b0example1' }).ok).toBe(false);
    expect(parseContract('Identity', { ...IDENTITY, strengthPerServing: 0 }).ok).toBe(false);
  });

  it('a target URL must sit inside its scope', () => {
    expect(parseContract('Target', TARGET).ok).toBe(true);
    expect(errorsOf('Target', { ...TARGET, url: 'https://amazon.in.evil.com/dp/B0EXAMPLE1' })).toContainEqual(
      { code: 'context_mismatch', path: '/url', rule: 'I08' },
    );
    expect(errorsOf('Target', { ...TARGET, scopeHosts: ['amazon.in', 'amazon.in'] })).toContainEqual(
      { code: 'invalid_format', path: '/scopeHosts', rule: 'shape.Target.scopeHosts' },
    );
  });

  it('an amazon_cart_add target needs the cart path, same_pack and no affiliate tag', () => {
    expect(parseContract('Target', CART_ADD).ok).toBe(true);
    expect(errorsOf('Target', { ...CART_ADD, packMatch: 'unknown' })).toContainEqual({ code: 'context_mismatch', path: '/packMatch', rule: 'I08' });
    expect(errorsOf('Target', { ...CART_ADD, url: 'https://www.amazon.in/dp/B0EXAMPLE1' })).toContainEqual({ code: 'invalid_format', path: '/url', rule: 'I08' });
    expect(errorsOf('Target', { ...TARGET, url: 'https://www.amazon.in/dp/B0EXAMPLE1?tag=kyaloon-21' })).toContainEqual(
      { code: 'invalid_format', path: '/url', rule: 'I08' },
    );
    expect(errorsOf('Target', { ...TARGET, affiliateDecorated: true })).toContainEqual({ code: 'context_mismatch', path: '/affiliateDecorated', rule: 'I08' });
  });

  it('an out_of_stock or policy-off target may appear in a result but is not eligible', () => {
    const out = { ...TARGET, targetId: 't3', availability: 'out_of_stock' as const };
    expect(isEligibleTarget(out)).toBe(false);
    expect(isEligibleTarget({ ...TARGET, policyMode: 'off' })).toBe(false);
    expect(parseContract('BuyTargets', { identity: IDENTITY, targets: [out, TARGET], maxUnitPriceInr: 2873.85 }).ok).toBe(true);
  });

  it('maxUnitPriceInr comes from the first eligible target', () => {
    expect(errorsOf('BuyTargets', { identity: IDENTITY, targets: [TARGET], maxUnitPriceInr: 3000 })).toContainEqual(
      { code: 'context_mismatch', path: '/maxUnitPriceInr', rule: 'I08' },
    );
    expect(parseContract('BuyTargets', { identity: IDENTITY, targets: [], maxUnitPriceInr: 0 }).ok).toBe(true);
  });

  it('target ids are unique and a cart-add ASIN matches the identity', () => {
    expect(parseContract('BuyTargets', { identity: IDENTITY, targets: [TARGET, TARGET], maxUnitPriceInr: 2873.85 }).ok).toBe(false);
    const other = { ...CART_ADD, url: 'https://www.amazon.in/gp/aws/cart/add.html?ASIN.1=B0OTHER000&Quantity.1=1' };
    expect(errorsOf('BuyTargets', { identity: IDENTITY, targets: [other], maxUnitPriceInr: 2873.85 })).toContainEqual(
      { code: 'context_mismatch', path: '/targets/0/url', rule: 'I08' },
    );
  });

  it('the get_buy_targets input and the delivery pin follow spec 6.2', () => {
    expect(parseContract('GetBuyTargetsInput', { product_id: 'prod_1', qty: 2 }).ok).toBe(true);
    expect(parseContract('GetBuyTargetsInput', { product_id: 'prod_1', qty: 6 }).ok).toBe(false);
    expect(parseContract('DeliveryPin', { lat: 12.97, lon: 77.59 }).ok).toBe(true);
    expect(parseContract('DeliveryPin', { lat: 91, lon: 0 }).ok).toBe(false);
  });
});

describe('task spec and task state (spec 6.3, I09)', () => {
  it('a task spec holds 1..20 eligible targets', () => {
    expect(parseContract('TaskSpec', SPEC).ok).toBe(true);
    expect(errorsOf('TaskSpec', { ...SPEC, targets: [{ ...TARGET, availability: 'out_of_stock' }] })).toContainEqual(
      { code: 'context_mismatch', path: '/targets/0/availability', rule: 'I08' },
    );
    expect(parseContract('TaskSpec', { ...SPEC, targets: [] }).ok).toBe(false);
  });

  it('the unit price cap comes from the first target', () => {
    expect(errorsOf('TaskSpec', { ...SPEC, caps: { ...SPEC.caps, max_unit_price_inr: 9999 } })).toContainEqual(
      { code: 'context_mismatch', path: '/caps/max_unit_price_inr', rule: 'I09' },
    );
  });

  it('a cart-add target needs the task quantity', () => {
    const spec = { ...SPEC, targets: [CART_ADD], caps: { ...SPEC.caps, quantity: 2 } };
    expect(errorsOf('TaskSpec', spec)).toContainEqual({ code: 'context_mismatch', path: '/targets/0/url', rule: 'I08' });
  });

  it('a running state with pinned settings passes', () => {
    expect(parseContract('TaskState', STATE).ok).toBe(true);
  });

  it('settings cannot raise the server total cap', () => {
    expect(errorsOf('TaskState', { ...STATE, settings: { ...STATE.settings, max_total_inr: 6000 } })).toContainEqual(
      { code: 'context_mismatch', path: '/settings/max_total_inr', rule: 'I09' },
    );
  });

  it('a final task has no pending call, and failed needs failure_code', () => {
    expect(errorsOf('TaskState', { ...STATE, status: 'ordered' })).toContainEqual({ code: 'context_mismatch', path: '/pending', rule: 'I09' });
    expect(errorsOf('TaskState', { ...STATE, status: 'failed', pending: null })).toContainEqual(
      { code: 'context_mismatch', path: '/failure_code', rule: 'I09' },
    );
    expect(parseContract('TaskState', { ...STATE, status: 'failed', pending: null, failure_code: 'site_blocked' }).ok).toBe(true);
    expect(errorsOf('TaskState', { ...STATE, failure_code: 'site_blocked' })).toContainEqual(
      { code: 'context_mismatch', path: '/failure_code', rule: 'I09' },
    );
  });

  it('a start grant exists only while the task is created', () => {
    const grant = { request_id: UUID_A, target_id: 't1', expires_at: 1_790_000_600_000 };
    const created = { ...STATE, status: 'created', active_run_id: null, step_count: 0, start_grant: grant,
      pending: { tool_use_id: 'toolu_1', name: 'start_purchase_task', phase: 'start', expires_at: 1_790_000_600_000 } };
    expect(parseContract('TaskState', created).ok).toBe(true);
    expect(errorsOf('TaskState', { ...STATE, start_grant: grant })).toContainEqual({ code: 'context_mismatch', path: '/start_grant', rule: 'I09' });
    expect(errorsOf('TaskState', { ...created, start_grant: { ...grant, target_id: 'nope' } })).toContainEqual(
      { code: 'context_mismatch', path: '/start_grant/target_id', rule: 'I09' },
    );
  });

  it('the pending phase matches the tool name', () => {
    expect(errorsOf('TaskState', { ...STATE, pending: { ...STATE.pending, phase: 'start' } })).toContainEqual(
      { code: 'context_mismatch', path: '/pending/phase', rule: 'I09' },
    );
  });
});

describe('validateTargetForTask (I08)', () => {
  const now = Date.parse('2026-10-04T09:00:00Z');
  const grade = { now_ms: now, last_success_ms: now - 3_600_000, provider_date_ms: now - 86_400_000, status_acceptable: true, listing_verified: true, pack_conflict: false };

  it('a pinned, eligible, fresh target passes', () => {
    expect(validateTargetForTask(TARGET, { spec: SPEC, grade })).toEqual([]);
  });

  it('a target outside the pinned spec fails', () => {
    expect(validateTargetForTask({ ...TARGET, targetId: 't9' }, { spec: SPEC })).toContainEqual({ code: 'context_mismatch', path: '/targetId', rule: 'I08' });
    expect(validateTargetForTask({ ...TARGET, expectedPriceInr: 1999 }, { spec: SPEC })).toContainEqual(
      { code: 'context_mismatch', path: '/targetId', rule: 'I08' },
    );
  });

  it('a stale reading, a pack conflict or an unverified listing fails', () => {
    expect(validateTargetForTask(TARGET, { grade: { ...grade, last_success_ms: now - 49 * 3_600_000 } })).toContainEqual(
      { code: 'context_mismatch', path: '/observedAt', rule: 'I08' },
    );
    expect(validateTargetForTask(TARGET, { grade: { ...grade, pack_conflict: true } })).toContainEqual(
      { code: 'context_mismatch', path: '/packMatch', rule: 'I08' },
    );
    expect(validateTargetForTask(TARGET, { grade: { ...grade, listing_verified: false } })).toContainEqual(
      { code: 'context_mismatch', path: '/url', rule: 'I08' },
    );
  });

  it('an ineligible target fails', () => {
    expect(validateTargetForTask({ ...TARGET, policyMode: 'off' }, {})).toContainEqual({ code: 'context_mismatch', path: '/policyMode', rule: 'I08' });
  });

  it('a cart-add quantity must equal the task quantity', () => {
    expect(validateTargetForTask(CART_ADD, { quantity: 2 })).toContainEqual({ code: 'context_mismatch', path: '/url', rule: 'I08' });
    expect(validateTargetForTask(CART_ADD, { quantity: 1 })).toEqual([]);
  });
});
