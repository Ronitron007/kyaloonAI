import { describe, expect, it } from 'vitest';
import {
  MAX_SCREENSHOT_BYTES,
  decideScreenshotReference,
  decideScreenshotUpload,
  decodeBase64,
  inspectJpeg,
  parseContract,
  validateNativeRequest,
  validateNativeRequestCase,
  validateScreenshotUploadCase,
  type NativeRequestFacts,
  type NativeTaskContext,
  type ScreenshotUploadFacts,
  type SchemaName,
  type Target,
} from '../../src/agent-contracts';
import invariantsFile from '../../src/contracts/invariants.json';
import { BLINKIT_SPEC, BLINKIT_TARGET, CONTRACTS, EXAMPLE_D, SETTINGS, SPEC, TASK_ID, UUID_A, UUID_B } from './samples';

function errorsOf(name: SchemaName, value: unknown) {
  const result = parseContract(name, value);
  return result.ok ? [] : result.errors;
}

const JPEG_393 = '/9j/4AAQSkZJRgABAQAAAQABAAD/wAARCAKTAYkDAREAAhEAAxEA/9k=';
const PNG_393 = 'iVBORw0KGgoAAAANSUhEUgAAAYkAAAKTCAIAAAA=';
const CONTEXT: NativeTaskContext = { task_id: TASK_ID, contracts: CONTRACTS, executor_id: UUID_B, spec: SPEC, settings: SETTINGS };
const SHA_1 = `sha256:${'1'.repeat(64)}`;
const SHA_2 = `sha256:${'2'.repeat(64)}`;

describe('native requests (spec 12.1, I15)', () => {
  const step = (actions: unknown[], extra: Record<string, unknown> = {}) => ({ op: 'step', task_id: TASK_ID, tool_use_id: 'toolu_a', actions, deadline_ms: 10_000, ...extra });
  const facts = (request: unknown, extra: Partial<NativeRequestFacts> = {}): NativeRequestFacts =>
    ({ context: CONTEXT, mode: 'agent', page_stage: 'product', request, ...extra }) as NativeRequestFacts;
  /** Each case is [accepted, action]. The action goes alone into a plain and a tagged step request. A failure names the action. */
  const expectStepCases = (cases: ReadonlyArray<readonly [boolean, unknown]>): void => {
    const tagged = step([{ type: 'click', ref: 4 }]);
    const { op: _op, ...plain } = tagged;
    for (const [accepted, action] of cases) {
      const label = `${accepted ? 'accepts' : 'rejects'} ${JSON.stringify(action)}`;
      expect(parseContract('StepRequest', { ...plain, actions: [action] }).ok, `StepRequest ${label}`).toBe(accepted);
      expect(parseContract('NativeRequest', { ...tagged, actions: [action] }).ok, `NativeRequest ${label}`).toBe(accepted);
    }
  };

  it('a native navigate carries the resolved URL', () => {
    expect(parseContract('NativeAction', { type: 'navigate', target_id: 't1', url: 'https://shop.example/p/whey' }).ok).toBe(true);
    expect(parseContract('NativeAction', { type: 'navigate', target_id: 't1' }).ok).toBe(false);
    expect(parseContract('NativeAction', { type: 'click', ref: 4 }).ok).toBe(true);
  });

  it('a native navigate may carry a URL alone, as the model navigate may', () => {
    expect(parseContract('NativeAction', { type: 'navigate', url: 'https://blinkit.com/' }).ok).toBe(true);
    expect(parseContract('NativeAction', { type: 'navigate', url: 'http://blinkit.com/' }).ok).toBe(false);
    expect(parseContract('NativeAction', { type: 'navigate', target_id: 't1', url: 'https://shop.example/p/whey', settle: 'skip' }).ok).toBe(true);
    expect(parseContract('NativeAction', { type: 'navigate' }).ok).toBe(false);
    // A URL inside the scope of the pinned target passes I15. It has no target_id to compare.
    expect(validateNativeRequest(facts(step([{ type: 'navigate', url: 'https://shop.example/p/whey' }])))).toEqual([]);
  });

  it('a step request takes the release 4 actions, and a navigate by target ID needs its URL', () => {
    expectStepCases([
      [true, { type: 'press_key', key: 'Enter' }],
      [true, { type: 'execute_js', script: 'return 1', world: 'page' }],
      [true, { type: 'navigate', url: 'https://blinkit.com/' }],
      [false, { type: 'navigate', target_id: 't1' }],
    ]);
  });

  it('a native new_tab is empty, or takes a URL, or takes a target_id with its URL', () => {
    const url = 'https://blinkit.com/';
    expectStepCases([
      [true, { type: 'new_tab' }],
      [true, { type: 'new_tab', url }],
      [true, { type: 'new_tab', target_id: 't1', url }],
      [true, { type: 'new_tab', settle: 'skip' }],
      [true, { type: 'new_tab', target_id: 't1', url, settle: 'skip' }],
      // A target ID alone is the model form. The app executor resolves the ID to its URL from NativeTaskContext.spec (node 06 spec 12.1).
      [false, { type: 'new_tab', target_id: 't1' }],
      [false, { type: 'new_tab', target_id: 't1', settle: 'skip' }],
      [false, { type: 'new_tab', url: 'http://blinkit.com/' }],
      [false, { type: 'new_tab', target_id: 't1', url: 'http://blinkit.com/' }],
      [false, { type: 'new_tab', target_id: '', url }],
      [false, { type: 'new_tab', url, settle: 'wait' }],
      [false, { type: 'new_tab', ref: 1 }],
    ]);
  });

  it('a target ID travels with its URL in the native navigate and new_tab, and alone in the model ones', () => {
    const url = 'https://blinkit.com/';
    // Each row is [action, accepted by Action, accepted by NativeAction].
    const rows: ReadonlyArray<readonly [unknown, boolean, boolean]> = [
      [{ type: 'navigate', url }, true, true],
      [{ type: 'navigate', target_id: 't1' }, true, false],
      [{ type: 'navigate', target_id: 't1', url }, false, true],
      [{ type: 'new_tab' }, true, true],
      [{ type: 'new_tab', url }, true, true],
      [{ type: 'new_tab', target_id: 't1' }, true, false],
      [{ type: 'new_tab', target_id: 't1', url }, false, true],
    ];
    for (const [action, model, native] of rows) {
      expect(parseContract('Action', action).ok, `Action ${JSON.stringify(action)}`).toBe(model);
      expect(parseContract('NativeAction', action).ok, `NativeAction ${JSON.stringify(action)}`).toBe(native);
    }
    // The "at most one of target_id and url" rule is the model's (I17). The native form carries both.
    const both = { type: 'new_tab', target_id: 't1', url };
    expect(errorsOf('Action', both)).toEqual([{ code: 'context_mismatch', path: '', rule: 'I17' }]);
    expect(errorsOf('NativeAction', both)).toEqual([]);
  });

  it('the I17 text says that a model new_tab takes at most one of target_id and url', () => {
    const i17 = invariantsFile.invariants.find((entry) => entry.id === 'I17');
    expect(i17?.description).toContain('A model new_tab takes at most one of target_id and url.');
  });

  it('a step request has 1..4 actions, the I03 order and a 1,000..30,000 ms deadline', () => {
    const { op: _op, ...request } = step([{ type: 'click', ref: 4 }]);
    expect(parseContract('StepRequest', request).ok).toBe(true);
    expect(parseContract('StepRequest', { ...request, deadline_ms: 999 }).ok).toBe(false);
    expect(errorsOf('StepRequest', { ...request, actions: [{ type: 'go_back' }, { type: 'click', ref: 1 }] })).toContainEqual(
      { code: 'invalid_format', path: '/actions/0', rule: 'I03' },
    );
  });

  it('a native action refuses the same bad forms as a model action (I17 and the fetch rules)', () => {
    const fetchUrl = 'https://shop.example/v1/x';
    expect(errorsOf('NativeAction', { type: 'click', ref: 1, selector: 'a' })).toEqual([{ code: 'context_mismatch', path: '', rule: 'I17' }]);
    expect(errorsOf('NativeAction', { type: 'click' })).toEqual([{ code: 'context_mismatch', path: '', rule: 'I17' }]);
    expect(errorsOf('NativeAction', { type: 'get_text', settle: 'skip' })).toEqual([{ code: 'context_mismatch', path: '/settle', rule: 'I17' }]);
    expect(errorsOf('NativeAction', { type: 'fetch', url: fetchUrl, body: 'x' })).toEqual([{ code: 'context_mismatch', path: '/body', rule: 'I17' }]);
    expect(errorsOf('NativeAction', { type: 'fetch', url: fetchUrl, headers: { Cookie: 'a=b' } })).toEqual([
      { code: 'invalid_format', path: '/headers', rule: 'shape.NativeAction.headers' },
    ]);
    expect(errorsOf('NativeAction', { type: 'fetch', url: fetchUrl, headers: { 'X-Test': 'a\r\nX: y' } })).toEqual([
      { code: 'invalid_format', path: '/headers', rule: 'shape.NativeAction.headers' },
    ]);
    expect(errorsOf('NativeAction', { type: 'set_user_agent', user_agent: 'a\nb' })).toEqual([{ code: 'invalid_format', path: '/user_agent', rule: 'shape.NativeAction.user_agent' }]);
    expect(errorsOf('NativeAction', { type: 'set_cookies', cookies: [{ name: 'a', value: 'a;b' }] })).toEqual([
      { code: 'invalid_format', path: '/cookies/0/value', rule: 'shape.NativeAction.cookies.value' },
    ]);
    expect(errorsOf('NativeAction', { type: 'set_cookies', cookies: [{ name: 'a', value: 'b', path: '/a;b' }] })).toEqual([
      { code: 'invalid_format', path: '/cookies/0/path', rule: 'shape.NativeAction.cookies.path' },
    ]);
    // The native navigate that carries a target_id with its URL is not a second target form.
    expect(parseContract('NativeAction', { type: 'navigate', target_id: 't1', url: 'https://shop.example/p/whey' }).ok).toBe(true);
  });

  it('a native step reports I17 at the action, and follows the release 4 batch rules (I03)', () => {
    const { op: _op, ...request } = step([{ type: 'click', ref: 4 }]);
    const withActions = (...actions: unknown[]) => ({ ...request, actions });
    expect(errorsOf('StepRequest', withActions({ type: 'click', ref: 1, selector: 'a' }))).toEqual([{ code: 'context_mismatch', path: '/actions/0', rule: 'I17' }]);
    expect(errorsOf('StepRequest', withActions({ type: 'reload' }, { type: 'click', ref: 1 }))).toEqual([{ code: 'invalid_format', path: '/actions/0', rule: 'I03' }]);
    expect(errorsOf('StepRequest', withActions({ type: 'get_text' }, { type: 'list_tabs' }, { type: 'get_cookies' }))).toEqual([
      { code: 'out_of_bounds', path: '/actions/2', rule: 'I03' },
    ]);
    // The tagged request has the same rules.
    expect(errorsOf('NativeRequest', step([{ type: 'click', ref: 1, selector: 'a' }]))).toEqual([{ code: 'context_mismatch', path: '/actions/0', rule: 'I17' }]);
    expect(errorsOf('NativeRequest', step([{ type: 'reload' }, { type: 'click', ref: 1 }]))).toEqual([{ code: 'invalid_format', path: '/actions/0', rule: 'I03' }]);
    expect(errorsOf('NativeRequest', step([{ type: 'execute_js', script: 'return 1' }, { type: 'execute_js', script: 'return 2' }]))).toEqual([
      { code: 'out_of_bounds', path: '/actions/1', rule: 'I03' },
    ]);
  });

  it('navigate in a native step must name a pinned target and its exact URL', () => {
    expect(validateNativeRequest(facts(step([{ type: 'navigate', target_id: 't1', url: 'https://shop.example/p/whey' }])))).toEqual([]);
    expect(validateNativeRequest(facts(step([{ type: 'navigate', target_id: 't9', url: 'https://shop.example/p/whey' }])))).toEqual([
      { code: 'context_mismatch', path: '/request/actions/0/target_id', rule: 'I15' },
    ]);
    expect(validateNativeRequest(facts(step([{ type: 'navigate', target_id: 't1', url: 'https://shop.example/p/other' }])))).toEqual([
      { code: 'context_mismatch', path: '/request/actions/0/url', rule: 'I15' },
    ]);
  });

  it('new_tab in a native step must name a pinned target and its exact URL, as navigate does', () => {
    const tab = (target_id: string, url: string) => facts(step([{ type: 'new_tab', target_id, url }]));
    expect(validateNativeRequest(tab('t1', 'https://shop.example/p/whey'))).toEqual([]);
    expect(validateNativeRequest(tab('t9', 'https://shop.example/p/whey'))).toEqual([
      { code: 'context_mismatch', path: '/request/actions/0/target_id', rule: 'I15' },
    ]);
    // A pinned target with another URL fails, whether or not that URL is inside the scope.
    expect(validateNativeRequest(tab('t1', 'https://shop.example/p/other'))).toEqual([
      { code: 'context_mismatch', path: '/request/actions/0/url', rule: 'I15' },
    ]);
    expect(validateNativeRequest(tab('t1', 'https://zepto.com/'))).toEqual([
      { code: 'context_mismatch', path: '/request/actions/0/url', rule: 'I15' },
    ]);
  });

  describe("a navigate or new_tab by URL stays inside the scope hosts of the task's targets (release 4 spec 5.3, 8)", () => {
    const blinkit = { context: { ...CONTEXT, spec: BLINKIT_SPEC } };
    const i15 = (path: string) => [{ code: 'context_mismatch', path, rule: 'I15' }];
    /** Each row is [URL, inside the scope blinkit.com]. A subdomain passes. A lookalike host and another store fail. */
    const URLS = [
      ['https://blinkit.com/cart', true],
      ['https://www.blinkit.com/', true],
      ['https://blinkit.com.evil.in/', false],
      ['https://zepto.com/', false],
    ] as const;

    it.each(['navigate', 'new_tab'] as const)("%s by URL passes inside the scope hosts of the task's targets and fails outside them", (type) => {
      for (const [url, inScope] of URLS) {
        const request = step([{ type, url }]);
        expect(parseContract('NativeRequest', request).ok, `${url} is a valid URL`).toBe(true);
        expect(validateNativeRequest(facts(request, blinkit)), `${type} ${url}`).toEqual(inScope ? [] : i15('/request/actions/0/url'));
      }
    });

    it('the error names the action that is outside the scope', () => {
      const request = step([{ type: 'click', ref: 3 }, { type: 'new_tab', url: 'https://zepto.com/' }]);
      expect(validateNativeRequest(facts(request, blinkit))).toEqual(i15('/request/actions/1/url'));
    });

    it('the scope is the union of the scope hosts of every target of the task', () => {
      const zepto: Target = { ...BLINKIT_TARGET, targetId: 't2', marketplace: 'zepto', domain: 'zepto.com', url: 'https://zepto.com/p/whey', scopeHosts: ['zepto.com'] };
      const both = { context: { ...CONTEXT, spec: { ...BLINKIT_SPEC, targets: [BLINKIT_TARGET, zepto] } } };
      for (const type of ['navigate', 'new_tab'] as const) {
        expect(validateNativeRequest(facts(step([{ type, url: 'https://zepto.com/' }]), both)), `${type} second target`).toEqual([]);
        expect(validateNativeRequest(facts(step([{ type, url: 'https://www.zepto.com/' }]), both)), `${type} subdomain of the second target`).toEqual([]);
        expect(validateNativeRequest(facts(step([{ type, url: 'https://swiggy.com/' }]), both)), `${type} other store`).toEqual(i15('/request/actions/0/url'));
      }
    });

    it('a new_tab with no URL has nothing to check', () => {
      expect(validateNativeRequest(facts(step([{ type: 'new_tab' }]), blinkit))).toEqual([]);
    });
  });

  it('a native step runs only in agent mode, for the configured task', () => {
    expect(validateNativeRequest(facts(step([{ type: 'click', ref: 4 }]), { mode: 'user' }))).toEqual([{ code: 'context_mismatch', path: '/mode', rule: 'I15' }]);
    expect(validateNativeRequest(facts(step([{ type: 'click', ref: 4 }]), { context: null }))).toEqual([{ code: 'context_mismatch', path: '/context', rule: 'I15' }]);
    expect(validateNativeRequest(facts(step([{ type: 'click', ref: 4 }], { task_id: 'task_01J9ZQ3W4X5Y6Z7A8B9C0D1E2G' })))).toEqual([
      { code: 'context_mismatch', path: '/request/task_id', rule: 'I15' },
    ]);
  });

  it('load_url takes only a pinned target URL', () => {
    const load = { op: 'load_url', task_id: TASK_ID, request_id: UUID_A, url: 'https://shop.example/p/whey', deadline_ms: 15_000 };
    expect(validateNativeRequest(facts(load))).toEqual([]);
    expect(validateNativeRequest(facts({ ...load, url: 'https://shop.example/search?q=whey' }))).toEqual([{ code: 'context_mismatch', path: '/request/url', rule: 'I15' }]);
  });

  it('a snapshot is refused on login and payment pages and in user mode', () => {
    const snap = { op: 'snapshot', task_id: TASK_ID, tool_use_id: 'toolu_a', width_px: 393, purpose: 'step' };
    expect(validateNativeRequest(facts(snap))).toEqual([]);
    expect(validateNativeRequest(facts(snap, { page_stage: 'payment' }))).toEqual([{ code: 'context_mismatch', path: '/page_stage', rule: 'I15' }]);
    expect(validateNativeRequest(facts(snap, { page_stage: 'login' }))).toEqual([{ code: 'context_mismatch', path: '/page_stage', rule: 'I15' }]);
    expect(validateNativeRequest(facts(snap, { mode: 'user' }))).toEqual([{ code: 'context_mismatch', path: '/mode', rule: 'I15' }]);
  });

  it('a request case with the wrong decision fails I15', () => {
    const value = { ...facts(step([{ type: 'click', ref: 4 }]), { mode: 'user' }), decision: 'allow' };
    expect(errorsOf('NativeRequestCase', value)).toEqual([{ code: 'context_mismatch', path: '/decision', rule: 'I15' }]);
    expect(validateNativeRequestCase({ ...value, decision: 'refuse' } as never)).toEqual([]);
  });

  it('the I15 text limits the pinned pair to a call with a target_id, and names the scope in one phrase', () => {
    const i15 = invariantsFile.invariants.find((entry) => entry.id === 'I15')?.description ?? '';
    expect(i15).not.toContain('a pinned target and URL pair');
    expect(i15).toContain('A native navigate or new_tab with a target_id needs a pinned target and its exact URL.');
    expect(i15).toContain("a host inside the scope hosts of the task's targets");
  });

  it('the replies follow spec 12.1', () => {
    expect(parseContract('CancelReply', { state: 'stopping_after_current' }).ok).toBe(true);
    expect(parseContract('SnapshotReply', { ok: false, error: 'stage_not_allowed' }).ok).toBe(true);
    expect(parseContract('SnapshotReply', { ok: true, screenshot_id: 'scr_abcdefgh' }).ok).toBe(true);
    expect(parseContract('ConfigureTaskReply', { ok: false, error: 'contract_mismatch' }).ok).toBe(true);
    expect(parseContract('ClearTaskReply', { ok: true }).ok).toBe(true);
    expect(parseContract('ObserveRequest', { task_id: TASK_ID, max_chars: 999, deadline_ms: 500 }).ok).toBe(false);
  });
});

// Ruling R-S: the page of a native step reply carries the [read] blocks of its results (release 4 spec 7.3, 8).
describe('a native step reply carries the read blocks of its results (I06)', () => {
  /** Example D without its [last] section. The app executor (node 21) adds that section when it builds the step result. */
  const PAGE_D = EXAMPLE_D.split('\n').slice(0, 11).join('\n');
  const BLOCK = '[read] index=1 kind=text chars=43\n  text "Protein 24 g. Carbohydrates 3 g. Sugar 1 g."\n';
  const NO_BLOCK = PAGE_D.replace(BLOCK, '');
  const SCROLL_OK = { index: 0, type: 'scroll', status: 'ok' };
  const TEXT_OK = { index: 1, type: 'get_text', status: 'ok' };
  const TEXT_TIMEOUT = { index: 1, type: 'get_text', status: 'timeout', reason: 'deadline' };
  /** A step reply for the scroll and the get_text of example D. `page` replaces fields of the page snapshot. */
  const reply = (results: unknown[], observation: string, page: Record<string, unknown> = {}) => ({
    results,
    page: {
      observation,
      stage: 'product',
      url: 'https://shop.example/p/whey',
      tab: { index: 0, count: 1 },
      signals: { cart_count: 0, price_inr: 2499 },
      observation_meta: { format: 2, truncated: false, omitted_items: 0 },
      ...page,
    },
    timings: { act_ms: 1500, settle_ms: 400, observe_ms: 240 },
  });
  const PAGE_MISMATCH = [{ code: 'context_mismatch', path: '/page/observation', rule: 'I06' }];

  it('the page holds the block of example D and no [last] section', () => {
    expect(PAGE_D).toContain(BLOCK);
    expect(PAGE_D.endsWith('<</PAGE>>')).toBe(true);
    expect(NO_BLOCK).not.toBe(PAGE_D);
  });

  it('an ok get_text with its block passes', () => {
    expect(errorsOf('StepReply', reply([SCROLL_OK, TEXT_OK], PAGE_D))).toEqual([]);
  });

  it('an ok get_text without its block fails I06 at /page/observation', () => {
    expect(errorsOf('StepReply', reply([SCROLL_OK, TEXT_OK], NO_BLOCK))).toEqual(PAGE_MISMATCH);
  });

  it('a read whose status is timeout has no block, and a block for it fails', () => {
    expect(errorsOf('StepReply', reply([SCROLL_OK, TEXT_TIMEOUT], NO_BLOCK))).toEqual([]);
    expect(errorsOf('StepReply', reply([SCROLL_OK, TEXT_TIMEOUT], PAGE_D))).toEqual(PAGE_MISMATCH);
  });

  it('a block with another index or kind, or a block for an action with no read kind, fails', () => {
    expect(errorsOf('StepReply', reply([SCROLL_OK, TEXT_OK], PAGE_D.replace('[read] index=1 kind=text', '[read] index=0 kind=text')))).toEqual(PAGE_MISMATCH);
    expect(errorsOf('StepReply', reply([SCROLL_OK, TEXT_OK], PAGE_D.replace('kind=text', 'kind=readable')))).toEqual(PAGE_MISMATCH);
    const twoScrolls = [SCROLL_OK, { index: 1, type: 'scroll', status: 'ok' }];
    expect(errorsOf('StepReply', reply(twoScrolls, PAGE_D))).toEqual(PAGE_MISMATCH);
    expect(errorsOf('StepReply', reply(twoScrolls, NO_BLOCK))).toEqual([]);
  });

  it('the page of a step reply has no [last] section', () => {
    expect(errorsOf('StepReply', reply([SCROLL_OK, TEXT_OK], EXAMPLE_D))).toEqual(PAGE_MISMATCH);
  });

  it('a withheld page has no block, even for an ok read', () => {
    expect(errorsOf('StepReply', reply([SCROLL_OK, TEXT_OK], '', { withheld: 'user_control', signals: {} }))).toEqual([]);
    expect(errorsOf('StepReply', reply([SCROLL_OK, TEXT_OK], PAGE_D, { withheld: 'user_control' }))).toContainEqual(
      { code: 'invalid_format', path: '/page/observation', rule: 'I07' },
    );
  });

  it('the snapshot field checks and the read budgets still apply to the page', () => {
    expect(errorsOf('StepReply', reply([SCROLL_OK, TEXT_OK], PAGE_D, { tab: { index: 1, count: 1 } }))).toContainEqual(
      { code: 'context_mismatch', path: '/page/tab/index', rule: 'I06' },
    );
    const raw = PAGE_D.replace('chars=43', 'chars=19').replace('"Protein 24 g. Carbohydrates 3 g. Sugar 1 g."', '"<b>Protein</b> 24 g"');
    expect(errorsOf('StepReply', reply([SCROLL_OK, TEXT_OK], raw))).toEqual([{ code: 'invalid_format', path: '/page/observation', rule: 'I07' }]);
  });

  it('a plain snapshot keeps the rule: an observe or load_url page has no block', () => {
    const { page } = reply([], PAGE_D);
    expect(errorsOf('PageSnapshot', page)).toEqual([{ code: 'context_mismatch', path: '/observation', rule: 'I06' }]);
    expect(errorsOf('PageSnapshot', { ...page, observation: NO_BLOCK })).toEqual([]);
    expect(errorsOf('LoadUrlReply', { ok: true, page })).toEqual(PAGE_MISMATCH);
    expect(errorsOf('LoadUrlReply', { ok: true, page: { ...page, observation: NO_BLOCK } })).toEqual([]);
  });
});

describe('JPEG inspection', () => {
  it('a PNG that claims to be a JPEG fails, and a JPEG gives its size', () => {
    const jpeg = decodeBase64(JPEG_393);
    const png = decodeBase64(PNG_393);
    if (jpeg === null || png === null) throw new Error('samples must decode');
    expect(inspectJpeg(jpeg)).toEqual({ ok: true, width: 393, height: 659 });
    expect(inspectJpeg(png)).toEqual({ ok: false });
    expect(inspectJpeg(jpeg.slice(0, 10))).toEqual({ ok: false });
  });

  it('decodeBase64 refuses malformed text', () => {
    expect(decodeBase64('abc')).toBeNull();
    expect(decodeBase64('ab$=')).toBeNull();
    expect(Array.from(decodeBase64('AQID') ?? [])).toEqual([1, 2, 3]);
  });
});

describe('screenshot upload (spec 12.2, I16)', () => {
  const headers = {
    'content-type': 'image/jpeg',
    'x-chat-id': UUID_A,
    'x-task-id': TASK_ID,
    'x-tool-use-id': 'toolu_a',
    'x-executor-id': UUID_B,
    'x-agent-contracts': CONTRACTS.hash,
    'x-capture-purpose': 'step',
  };
  const base: ScreenshotUploadFacts = {
    headers,
    body_base64: JPEG_393,
    body_bytes: 41,
    body_sha256: SHA_1,
    authenticated: true,
    owner: true,
    rate_limited: false,
    storage_available: true,
    pending_call: {
      chat_id: UUID_A,
      task_id: TASK_ID,
      tool_use_id: 'toolu_a',
      name: 'browser_step',
      input: { status_line: 'Taking a picture', actions: [{ type: 'screenshot' }] },
      executor_id: UUID_B,
      contracts_hash: CONTRACTS.hash,
    },
    order_capture_authorized: false,
    existing: null,
  };

  it('a pending browser_step with a screenshot action gets 201', () => {
    expect(decideScreenshotUpload(base)).toBe(201);
  });

  it('auth, size, rate and storage gates give their statuses', () => {
    expect(decideScreenshotUpload({ ...base, authenticated: false })).toBe(401);
    expect(decideScreenshotUpload({ ...base, body_bytes: MAX_SCREENSHOT_BYTES + 1 })).toBe(413);
    expect(decideScreenshotUpload({ ...base, rate_limited: true })).toBe(429);
    expect(decideScreenshotUpload({ ...base, storage_available: false })).toBe(503);
  });

  it('a call the user cannot use gives a non-disclosing 404', () => {
    expect(decideScreenshotUpload({ ...base, pending_call: null })).toBe(404);
    expect(decideScreenshotUpload({ ...base, owner: false })).toBe(404);
    const noShot = { ...base.pending_call!, input: { status_line: 'Clicking', actions: [{ type: 'click', ref: 3 }] } };
    expect(decideScreenshotUpload({ ...base, pending_call: noShot })).toBe(404);
    expect(decideScreenshotUpload({ ...base, headers: { ...headers, 'x-executor-id': UUID_A } })).toBe(404);
    const confirm = { ...headers, 'x-capture-purpose': 'order_confirmation' };
    const payment = { ...base.pending_call!, name: 'stop_at_payment', input: {} };
    expect(decideScreenshotUpload({ ...base, headers: confirm, pending_call: payment })).toBe(404);
    expect(decideScreenshotUpload({ ...base, headers: confirm, pending_call: payment, order_capture_authorized: true })).toBe(201);
  });

  it('a PNG body, bad headers or a narrow image give 400', () => {
    expect(decideScreenshotUpload({ ...base, body_base64: PNG_393, body_bytes: 29 })).toBe(400);
    expect(decideScreenshotUpload({ ...base, headers: { ...headers, 'content-type': 'image/png' } })).toBe(400);
    expect(decideScreenshotUpload({ ...base, body_bytes: 44 })).toBe(400);
    const narrow = decodeBase64(JPEG_393)!;
    // Bytes 27 and 28 hold the SOF0 width: 0x012c is 300 px, below the 320 px floor.
    narrow[28] = 0x2c;
    const text = btoaBytes(narrow);
    expect(decideScreenshotUpload({ ...base, body_base64: text })).toBe(400);
  });

  it('identical bytes give the original id, other bytes give 409', () => {
    const existing = { body_sha256: SHA_1, screenshot_id: 'scr_abcdefgh', expires_at: '2026-10-05T09:00:00Z' };
    expect(decideScreenshotUpload({ ...base, existing })).toBe(200);
    expect(decideScreenshotUpload({ ...base, existing: { ...existing, body_sha256: SHA_2 } })).toBe(409);
  });

  it('an upload case with the wrong status fails I16', () => {
    expect(validateScreenshotUploadCase({ ...base, decision: 201, pending_call: null } as never)).toEqual([
      { code: 'context_mismatch', path: '/decision', rule: 'I16' },
    ]);
    expect(parseContract('ScreenshotUploadCase', { ...base, decision: 201 }).ok).toBe(true);
  });

  it('a screenshot id must belong to the same chat and call', () => {
    const owned = [{ screenshot_id: 'scr_abcdefgh', chat_id: UUID_A, tool_use_id: 'toolu_a' }];
    expect(decideScreenshotReference({ screenshot_id: 'scr_abcdefgh', chat_id: UUID_A, tool_use_id: 'toolu_a', owned })).toBe('accept');
    expect(decideScreenshotReference({ screenshot_id: 'scr_abcdefgh', chat_id: UUID_B, tool_use_id: 'toolu_a', owned })).toBe('reject');
    expect(errorsOf('ScreenshotReferenceCase', { screenshot_id: 'scr_abcdefgh', chat_id: UUID_B, tool_use_id: 'toolu_a', owned, decision: 'accept' })).toEqual([
      { code: 'context_mismatch', path: '/decision', rule: 'I16' },
    ]);
  });
});

function btoaBytes(bytes: Uint8Array): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const n = ((bytes[i] ?? 0) << 16) | ((bytes[i + 1] ?? 0) << 8) | (bytes[i + 2] ?? 0);
    out += alphabet[(n >> 18) & 63]! + alphabet[(n >> 12) & 63]!;
    out += i + 1 < bytes.length ? alphabet[(n >> 6) & 63]! : '=';
    out += i + 2 < bytes.length ? alphabet[n & 63]! : '=';
  }
  return out;
}
