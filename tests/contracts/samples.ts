// Shared test samples: the three observation examples of spec 11.4 and the read example of release 4
// spec 7.4, each with its structured snapshot, one task, and the release 6 answer card.
// All names and contact values are synthetic.
import type { BrowserStep, RenderAnswerCardInput, StepResult, Target, TaskSpec } from '../../src/agent-contracts';

export const UUID_A = '0f8fad5b-d9cb-469f-a165-70867728950e';
export const UUID_B = '7c9e6679-7425-40de-944b-e07fc1f90ae7';
export const UUID_C = '16fd2706-8baf-433b-82eb-8c7fada847da';
export const HASH = `sha256:${'d'.repeat(64)}`;
export const CONTRACTS = { name: 'agent-contracts', major: 1, hash: HASH } as const;
export const TASK_ID = 'task_01J9ZQ3W4X5Y6Z7A8B9C0D1E2F';
export const NOW = '2026-10-04T09:00:00Z';

export const EXAMPLE_A = [
  '<<PAGE>>',
  '[page] host="shop.example" path="/p/whey" stage=product tab=0 tabs=1 title="Example Whey 2 lb"',
  '[view] screen=1 screens=4 size=393x659 scrolled=0%',
  '[blocking] kind=bottom_sheet label="Added to cart" covers=45%',
  '  *4131 button "Go to cart"',
  '[content] items=3',
  '  heading 1 "Example Whey 2 lb"',
  '  4102 radio "2 lb" checked',
  '  4104 spinbutton "Quantity" value="1" field=quantity',
  '[offscreen] above=0 below=12 landmarks_below=["Product details"]',
  '[signals] cart_count=1 price_inr=2499 out_of_stock=false',
  '<</PAGE>>',
  '[last] actions=3 took_ms=2140',
  '  0 click ref=4102 ok',
  '  1 click ref=4120 ok',
  '  2 click ref=4125 not_run reason=after_blocking_layer',
].join('\n');

export const EXAMPLE_B = [
  '<<PAGE>>',
  '[page] host="shop.example" path="/cart" stage=cart tab=0 tabs=1 title="Cart"',
  '[view] screen=1 screens=2 size=393x659 scrolled=0%',
  '[content] items=4',
  '  text "Deliver to Test Buyer, Bengaluru 560001"',
  '  6115 textbox "Coupon code" value="" field=coupon',
  '  text "Total ₹2,548"',
  '  6120 button "Place order" pos=sticky_bottom',
  '[offscreen] above=0 below=0',
  '[signals] cart_count=1 cart_total_inr=2548 commit_method_selected=none',
  '<</PAGE>>',
  '[last] actions=1 took_ms=240',
  '  0 click ref=6120 commit_blocked reason=cart_cta',
].join('\n');

export const EXAMPLE_C = [
  '<<PAGE>>',
  '[page] host="checkout.example" path="/pay" stage=payment tab=0 tabs=1 title="Payment"',
  '[dialog] kind=confirm text="Place this order for ₹2,548?"',
  '[content] unavailable reason=dialog_open',
  '[frames]',
  '  frame origin="https://gateway.example" class=payment covers=35%',
  '[signals] dialog_open=true',
  '<</PAGE>>',
  '[last] actions=1 took_ms=310',
  '  0 answer_dialog commit_blocked reason=order_dialog',
].join('\n');

export const EXAMPLE_D = [
  '<<PAGE>>',
  '[page] host="shop.example" path="/p/whey" stage=product tab=0 tabs=1 title="Example Whey 2 lb"',
  '[view] screen=2 screens=4 size=393x659 scrolled=33%',
  '[content] items=2',
  '  heading 2 "Nutrition facts"',
  '  text "Per serving 30 g"',
  '[offscreen] above=8 below=6',
  '[read] index=1 kind=text chars=43',
  '  text "Protein 24 g. Carbohydrates 3 g. Sugar 1 g."',
  '[signals] cart_count=0 price_inr=2499',
  '<</PAGE>>',
  '[last] actions=2 took_ms=640',
  '  0 scroll ok',
  '  1 get_text ok',
].join('\n');

const META = { format: 2, truncated: false, omitted_items: 0 } as const;
const TIMINGS = { act_ms: 1500, settle_ms: 400, observe_ms: 240 } as const;

export const CALL_A: BrowserStep = {
  status_line: 'Adding the 2 lb pack to the cart',
  actions: [
    { type: 'click', ref: 4102 },
    { type: 'click', ref: 4120 },
    { type: 'click', ref: 4125 },
  ],
};

export const RESULT_A: StepResult = {
  observation: EXAMPLE_A,
  stage: 'product',
  url: 'https://shop.example/p/whey',
  tab: { index: 0, count: 1 },
  signals: { cart_count: 1, price_inr: 2499, out_of_stock: false },
  observation_meta: META,
  source: 'phone',
  tool_use_id: 'toolu_a',
  results: [
    { index: 0, type: 'click', ref: 4102, status: 'ok' },
    { index: 1, type: 'click', ref: 4120, status: 'ok' },
    { index: 2, type: 'click', ref: 4125, status: 'not_run', reason: 'after_blocking_layer' },
  ],
  timings: TIMINGS,
};

export const CALL_B: BrowserStep = { status_line: 'Opening the order button', actions: [{ type: 'click', ref: 6120 }] };

export const RESULT_B: StepResult = {
  observation: EXAMPLE_B,
  stage: 'cart',
  url: 'https://shop.example/cart',
  tab: { index: 0, count: 1 },
  signals: { cart_count: 1, cart_total_inr: 2548, commit_method_selected: 'none' },
  observation_meta: META,
  source: 'phone',
  tool_use_id: 'toolu_b',
  results: [{ index: 0, type: 'click', ref: 6120, status: 'commit_blocked', reason: 'cart_cta' }],
  timings: TIMINGS,
};

export const CALL_C: BrowserStep = { status_line: 'Answering the dialog', actions: [{ type: 'answer_dialog', accept: true }] };

export const RESULT_C: StepResult = {
  observation: EXAMPLE_C,
  stage: 'payment',
  url: 'https://checkout.example/pay',
  tab: { index: 0, count: 1 },
  signals: { dialog_open: true },
  observation_meta: META,
  source: 'phone',
  tool_use_id: 'toolu_c',
  results: [{ index: 0, type: 'answer_dialog', status: 'commit_blocked', reason: 'order_dialog' }],
  timings: TIMINGS,
};

export const CALL_D: BrowserStep = {
  status_line: 'Reading the nutrition facts',
  actions: [{ type: 'scroll', direction: 'down' }, { type: 'get_text' }],
};

export const RESULT_D: StepResult = {
  observation: EXAMPLE_D,
  stage: 'product',
  url: 'https://shop.example/p/whey',
  tab: { index: 0, count: 1 },
  signals: { cart_count: 0, price_inr: 2499 },
  observation_meta: META,
  source: 'phone',
  tool_use_id: 'toolu_d',
  results: [
    { index: 0, type: 'scroll', status: 'ok' },
    { index: 1, type: 'get_text', status: 'ok' },
  ],
  timings: TIMINGS,
};

export const IDENTITY = {
  brand: 'Example',
  name: 'Example Whey 2 lb',
  form: 'powder',
  strengthPerServing: 24,
  strengthUnit: 'g',
  packQuantity: 907,
  packUnit: 'g',
  asin: 'B0EXAMPLE1',
};

export const TARGET: Target = {
  targetId: 't1',
  marketplace: 'example',
  domain: 'shop.example',
  url: 'https://shop.example/p/whey',
  entry: 'pdp',
  expectedPriceInr: 2499,
  priceSource: 'live',
  observedAt: '2026-10-04T08:00:00Z',
  packMatch: 'same_pack',
  availability: 'in_stock',
  affiliateDecorated: false,
  policyMode: 'agent',
  scopeHosts: ['shop.example', 'checkout.example'],
};

export const SPEC: TaskSpec = {
  task_id: TASK_ID,
  created_at: '2026-10-04T08:05:00Z',
  identity: IDENTITY,
  targets: [TARGET],
  caps: { quantity: 1, max_unit_price_inr: 2873.85, max_total_inr: 5000, max_steps: 40, max_active_minutes: 15, max_cost_usd: 0.6 },
};

/** One target scoped to blinkit.com alone. The URL scope tests of release 4 (spec 5.3) use it: `SPEC` is scoped to shop.example. */
export const BLINKIT_TARGET: Target = {
  ...TARGET,
  marketplace: 'blinkit',
  domain: 'blinkit.com',
  url: 'https://blinkit.com/prn/whey/prid/1',
  scopeHosts: ['blinkit.com'],
};

export const BLINKIT_SPEC: TaskSpec = { ...SPEC, targets: [BLINKIT_TARGET] };

export const SETTINGS = { max_total_inr: 3000, auto_pick_address: false, auto_apply_coupon: false } as const;

/** The card that gateAnswer and withBlocks make from wheyResult() in tests/answer/gate.test.ts. */
export const ANSWER_CARD: RenderAnswerCardInput = {
  find_id: 'find_1',
  outcome: 'matches',
  headline: 'Acme Raw Whey Isolate is the best vegetarian whey under ₹2,000, at ₹1,849.',
  items: [
    {
      product_id: '1a000000-0000-4000-8000-000000000001',
      rank: 1,
      lane: 'match',
      price: { paise: 184900, status: 'ok', age_h: 3 },
      health: [],
      claims: [
        { attribute: 'protein_per_serving_g', label: 'Protein per serving', unit: 'g', value: { shape: 'amount', num: 27, unit: 'g' }, comparator: 'eq' },
        { attribute: 'diet_vegetarian', label: 'diet_vegetarian', value: { shape: 'flag', on: true }, comparator: 'eq' },
      ],
      block: '3c000000-0000-4000-8000-000000000002',
      eval_final: 7.6,
      conditions: [],
    },
    {
      product_id: '1a000000-0000-4000-8000-000000000002',
      rank: 2,
      lane: 'unknown',
      price: { paise: 149900, status: 'ok', age_h: 5 },
      health: [],
      claims: [{ attribute: 'protein_per_serving_g', label: 'Protein per serving', unit: 'g', value: { shape: 'amount', num: 25.5, unit: 'g' }, comparator: 'eq' }],
      block: null,
      eval_final: 7,
      conditions: [],
    },
  ],
  left_out: [{ reason: 'over ₹2,000', count: 4 }, { reason: 'held for pregnancy', count: 1 }],
  notes: ['Brand C Whey 100% has 25.5 g protein, but its label does not say if it is vegetarian.', '4 more are over budget.'],
};
