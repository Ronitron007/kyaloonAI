import { describe, expect, it } from 'vitest';
import {
  ActionType,
  BROWSER_ACTION_CONTRACTS,
  SERVER_UNKNOWN_NOTE,
  STATUS_REASONS,
  getBrowserActionContract,
  getCapabilityContract,
  parseContract,
  validateBrowserStepForTask,
  validateResultOrder,
  validateServerToolResult,
  validateStepResultForCall,
  type ActionResult,
  type BrowserStep,
  type SchemaName,
} from '../../src/agent-contracts';
import { CALL_A, CALL_B, NOW, RESULT_A, RESULT_B, SPEC } from './samples';

function errorsOf(name: SchemaName, value: unknown) {
  const result = parseContract(name, value);
  return result.ok ? [] : result.errors;
}

const step = (...actions: unknown[]) => ({ status_line: 'Working on the cart', actions });

describe('actions (spec 7.2)', () => {
  it('accepts one example of each of the 12 action types', () => {
    const actions: unknown[] = [
      { type: 'click', ref: 3, expect: { kind: 'cart_count_delta', delta: 1 } },
      { type: 'input_text', ref: 4, text: '560001', expect: { kind: 'value_equals', ref: 4, value: '560001' } },
      { type: 'select_option', ref: 5, option_text: '2 lb' },
      { type: 'scroll', direction: 'down', screens: 1.5 },
      { type: 'scroll', ref: 9 },
      { type: 'scroll_to_text', text: 'Reviews' },
      { type: 'navigate', target_id: 't1' },
      { type: 'go_back' },
      { type: 'switch_tab', index: 2 },
      { type: 'wait_for', text_visible: 'Added', timeout_ms: 2000 },
      { type: 'wait_for', url_contains: '/cart', timeout_ms: 100 },
      { type: 'wait_for', ref_gone: 7, timeout_ms: 5000 },
      { type: 'extract', query: 'delivery date' },
      { type: 'screenshot' },
      { type: 'answer_dialog', accept: false },
      { type: 'answer_dialog', accept: true, text: 'yes' },
    ];
    for (const action of actions) expect(parseContract('Action', action)).toMatchObject({ ok: true });
  });

  it('scroll takes a direction or a ref, never both, and no screens with a ref', () => {
    expect(parseContract('Action', { type: 'scroll', direction: 'down', ref: 4 }).ok).toBe(false);
    expect(parseContract('Action', { type: 'scroll', ref: 4, screens: 1 }).ok).toBe(false);
    expect(parseContract('Action', { type: 'scroll', direction: 'down', screens: 0 }).ok).toBe(false);
    expect(parseContract('Action', { type: 'scroll', direction: 'down', screens: 6 }).ok).toBe(false);
  });

  it('wait_for takes exactly one condition and 100..5,000 ms', () => {
    expect(parseContract('Action', { type: 'wait_for', text_visible: 'a', url_contains: 'b', timeout_ms: 500 }).ok).toBe(false);
    expect(parseContract('Action', { type: 'wait_for', timeout_ms: 500 }).ok).toBe(false);
    expect(parseContract('Action', { type: 'wait_for', text_visible: 'a', timeout_ms: 99 }).ok).toBe(false);
    expect(parseContract('Action', { type: 'wait_for', text_visible: 'a', timeout_ms: 5001 }).ok).toBe(false);
  });

  it('answer_dialog text comes only with accept true', () => {
    expect(parseContract('Action', { type: 'answer_dialog', accept: false, text: 'x' }).ok).toBe(false);
  });

  it('an unknown action type reports invalid_type at the action', () => {
    expect(errorsOf('BrowserStep', step({ type: 'search', query: 'whey' }))).toEqual([
      { code: 'invalid_type', path: '/actions/0', rule: 'shape.BrowserStep.actions' },
    ]);
  });

  it('a bad field inside a known action reports that field', () => {
    expect(errorsOf('BrowserStep', step({ type: 'click', ref: 0 }))).toEqual([
      { code: 'out_of_bounds', path: '/actions/0/ref', rule: 'shape.BrowserStep.actions.ref' },
    ]);
  });

  it('bounds the action text fields', () => {
    expect(parseContract('Action', { type: 'input_text', ref: 1, text: 'x'.repeat(201) }).ok).toBe(false);
    expect(parseContract('Action', { type: 'extract', query: 'x'.repeat(301) }).ok).toBe(false);
    expect(parseContract('Action', { type: 'switch_tab', index: 3 }).ok).toBe(false);
    // Release 4 adds full_page, and only as the literal true.
    expect(parseContract('Action', { type: 'screenshot', full_page: false }).ok).toBe(false);
    expect(parseContract('Expect', { kind: 'cart_count_delta', delta: 0 }).ok).toBe(false);
    expect(parseContract('Expect', { kind: 'cart_count_delta', delta: -5 }).ok).toBe(true);
    expect(parseContract('Expect', { kind: 'cart_count_delta', delta: 6 }).ok).toBe(false);
  });
});

// Release 4 spec 5: 31 action types. One valid input for each, then the other forms of a branch
// that the table shows once, then the limits of each field.
type ActionInput = { type: ActionType } & Record<string, unknown>;

const RELEASE_4_ACTIONS = [
  { type: 'navigate', target_id: 't1' },
  { type: 'navigate', url: 'https://blinkit.com/prn/x/prid/1' },
  { type: 'go_back' },
  { type: 'go_forward' },
  { type: 'reload' },
  { type: 'get_text' },
  { type: 'get_text', selector: 'main', max_chars: 2000 },
  { type: 'get_readable' },
  { type: 'find_elements', selector: 'button', match: 'ADD', limit: 5 },
  { type: 'get_page_info' },
  { type: 'extract', query: 'price' },
  { type: 'screenshot' },
  { type: 'screenshot', full_page: true },
  { type: 'click', ref: 4 },
  { type: 'click', selector: 'div[role=button]', match: 'ADD' },
  { type: 'click', x: 120, y: 640, settle: 'skip' },
  { type: 'input_text', ref: 9, text: '560034' },
  { type: 'select_option', ref: 3, option_text: '2 lb' },
  { type: 'hover', selector: 'nav a' },
  { type: 'press_key', key: 'Enter' },
  { type: 'press_key', key: 'Tab', ref: 7 },
  { type: 'answer_dialog', accept: false },
  { type: 'scroll', direction: 'down', screens: 2 },
  { type: 'scroll', ref: 5 },
  { type: 'scroll_to_text', text: 'Reviews' },
  { type: 'scroll_and_collect', direction: 'down', max_scrolls: 5 },
  { type: 'wait_for', dom_stable: true, timeout_ms: 2000 },
  { type: 'new_tab', url: 'https://blinkit.com/' },
  { type: 'switch_tab', index: 1 },
  { type: 'close_tab', index: 1 },
  { type: 'list_tabs' },
  { type: 'get_cookies' },
  { type: 'set_cookies', cookies: [{ name: 'gr_1_lat', value: '28.45' }] },
  { type: 'set_user_agent', preset: 'desktop' },
  { type: 'set_viewport', width: 390, height: 844 },
  { type: 'execute_js', script: 'return document.title' },
  { type: 'execute_js', script: 'return 1', world: 'page' },
  { type: 'fetch', url: 'https://blinkit.com/v1/x' },
  { type: 'fetch', url: 'https://blinkit.com/v1/x', method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' },
  { type: 'get_location' },
] as const satisfies readonly ActionInput[];

// The branches that the table above does not reach.
const OTHER_FORMS = [
  { type: 'answer_dialog', accept: true, text: 'yes' },
  { type: 'wait_for', text_visible: 'Added', timeout_ms: 2000 },
  { type: 'wait_for', url_contains: '/cart', timeout_ms: 2000 },
  { type: 'wait_for', ref_gone: 7, timeout_ms: 2000 },
  { type: 'new_tab' },
  { type: 'new_tab', target_id: 't1' },
  { type: 'set_user_agent', user_agent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)' },
  { type: 'set_viewport', preset: 'mobile' },
] as const satisfies readonly ActionInput[];

const URL_OK = 'https://blinkit.com/v1/x';
const rep = (length: number, char = 'x') => char.repeat(length);

/** Each case is [accepted, action]. A failure names the action. */
function expectCases(cases: ReadonlyArray<readonly [boolean, unknown]>): void {
  for (const [accepted, action] of cases) {
    expect(parseContract('Action', action).ok, `${accepted ? 'accepts' : 'rejects'} ${JSON.stringify(action).slice(0, 120)}`).toBe(accepted);
  }
}

describe('release 4 actions (release 4 spec 5)', () => {
  it('accepts one valid input of every action type', () => {
    for (const action of RELEASE_4_ACTIONS) {
      expect(parseContract('Action', action), JSON.stringify(action)).toMatchObject({ ok: true });
    }
  });

  it('the table has an input for each of the 31 action types', () => {
    expect([...new Set(RELEASE_4_ACTIONS.map((action) => action.type))].sort()).toEqual([...ActionType.options].sort());
    expect(ActionType.options).toHaveLength(31);
  });

  it('accepts the other forms of the branches that the table shows once', () => {
    for (const action of OTHER_FORMS) {
      expect(parseContract('Action', action), JSON.stringify(action)).toMatchObject({ ok: true });
    }
  });

  it('takes each of the target forms on the element actions', () => {
    const forms = [{ ref: 4 }, { selector: 'a.add' }, { selector: 'a.add', match: 'ADD' }, { x: 0, y: 10000 }];
    const bases = [{ type: 'click' }, { type: 'input_text', text: '560034' }, { type: 'select_option', option_text: '2 lb' }, { type: 'hover' }, { type: 'scroll' }];
    expectCases(bases.flatMap((base) => forms.map((form) => [true, { ...base, ...form }] as const)));
    // get_text and press_key take the ref and the selector forms.
    expectCases([
      [true, { type: 'get_text', ref: 4 }],
      [true, { type: 'get_text', selector: 'main', match: 'Nutrition' }],
      [true, { type: 'press_key', key: 'Enter', ref: 4 }],
      [true, { type: 'press_key', key: 'Enter', selector: 'input.pin' }],
    ]);
  });

  it('bounds the selector, the match filter and the point', () => {
    expectCases([
      [true, { type: 'click', selector: 'a' }],
      [true, { type: 'click', selector: rep(300) }],
      [false, { type: 'click', selector: '' }],
      [false, { type: 'click', selector: rep(301) }],
      [true, { type: 'click', selector: 'a', match: rep(120) }],
      [false, { type: 'click', selector: 'a', match: '' }],
      [false, { type: 'click', selector: 'a', match: rep(121) }],
      [true, { type: 'click', x: 0, y: 0 }],
      [true, { type: 'click', x: 10000, y: 10000 }],
      [false, { type: 'click', x: -1, y: 0 }],
      [false, { type: 'click', x: 0, y: 10001 }],
      [false, { type: 'click', x: 10001, y: 0 }],
      [false, { type: 'click', x: 1.5, y: 2 }],
      [false, { type: 'click', ref: 0 }],
      [false, { type: 'click', ref: 4, text: 'x' }],
    ]);
  });

  it('bounds the read and scroll fields', () => {
    expectCases([
      [false, { type: 'get_text', max_chars: 99 }],
      [true, { type: 'get_text', max_chars: 100 }],
      [true, { type: 'get_text', max_chars: 6000 }],
      [false, { type: 'get_text', max_chars: 6001 }],
      [false, { type: 'find_elements' }],
      [false, { type: 'find_elements', selector: '' }],
      [false, { type: 'find_elements', selector: rep(301) }],
      [false, { type: 'find_elements', selector: 'a', match: rep(121) }],
      [true, { type: 'find_elements', selector: 'a', limit: 1 }],
      [true, { type: 'find_elements', selector: 'a', limit: 50 }],
      [false, { type: 'find_elements', selector: 'a', limit: 0 }],
      [false, { type: 'find_elements', selector: 'a', limit: 51 }],
      [false, { type: 'scroll_and_collect' }],
      [true, { type: 'scroll_and_collect', direction: 'up' }],
      [true, { type: 'scroll_and_collect', direction: 'down', max_scrolls: 1 }],
      [true, { type: 'scroll_and_collect', direction: 'down', max_scrolls: 20 }],
      [false, { type: 'scroll_and_collect', direction: 'down', max_scrolls: 0 }],
      [false, { type: 'scroll_and_collect', direction: 'down', max_scrolls: 21 }],
      [false, { type: 'scroll_and_collect', direction: 'left' }],
      [false, { type: 'screenshot', full_page: false }],
      [false, { type: 'get_readable', max_chars: 100 }],
    ]);
  });

  it('press_key takes the 14 key names and no other key', () => {
    const keys = ['Enter', 'Tab', 'Escape', 'Backspace', 'Delete', 'Space', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown'];
    expectCases(keys.map((key) => [true, { type: 'press_key', key }] as const));
    expectCases(['enter', 'F13', 'Return', 'a', ' ', ''].map((key) => [false, { type: 'press_key', key }] as const));
    expect(parseContract('Action', { type: 'press_key' }).ok).toBe(false);
    expect(errorsOf('Action', { type: 'press_key', key: 'F13' })).toEqual([{ code: 'invalid_format', path: '/key', rule: 'shape.Action.key' }]);
  });

  it('navigate and new_tab take a target_id of 1..64 units or an https URL', () => {
    expectCases([
      [true, { type: 'navigate', target_id: rep(64) }],
      [false, { type: 'navigate', target_id: '' }],
      [false, { type: 'navigate', target_id: rep(65) }],
      [false, { type: 'navigate' }],
      [false, { type: 'navigate', url: 'http://blinkit.com/' }],
      [false, { type: 'navigate', url: 'https://203.0.113.5/' }],
      [false, { type: 'navigate', url: 'https://blinkit.com/', target_id: 't1' }],
      [false, { type: 'new_tab', url: 'http://blinkit.com/' }],
      [false, { type: 'new_tab', target_id: '' }],
      [false, { type: 'new_tab', target_id: rep(65) }],
      [false, { type: 'switch_tab', index: 3 }],
      [false, { type: 'close_tab', index: 3 }],
      [false, { type: 'close_tab', index: -1 }],
      [false, { type: 'close_tab' }],
      [false, { type: 'list_tabs', index: 0 }],
    ]);
  });

  it('wait_for dom_stable is the literal true and the only condition', () => {
    expectCases([
      [false, { type: 'wait_for', dom_stable: false, timeout_ms: 500 }],
      [false, { type: 'wait_for', dom_stable: true, text_visible: 'a', timeout_ms: 500 }],
      [false, { type: 'wait_for', dom_stable: true }],
      [false, { type: 'wait_for', dom_stable: true, timeout_ms: 99 }],
      [false, { type: 'wait_for', dom_stable: true, timeout_ms: 5001 }],
    ]);
  });

  it('bounds execute_js and its world', () => {
    expectCases([
      [false, { type: 'execute_js' }],
      [false, { type: 'execute_js', script: '' }],
      [true, { type: 'execute_js', script: rep(8000) }],
      [false, { type: 'execute_js', script: rep(8001) }],
      [true, { type: 'execute_js', script: 'return 1', world: 'isolated' }],
      [false, { type: 'execute_js', script: 'return 1', world: 'main' }],
    ]);
  });

  it('bounds fetch: method, headers and body', () => {
    const headers = (count: number) => Object.fromEntries(Array.from({ length: count }, (_, i) => [`X-H${i}`, 'v']));
    expectCases([
      [false, { type: 'fetch' }],
      [false, { type: 'fetch', url: 'http://blinkit.com/v1/x' }],
      ...['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].map((method) => [true, { type: 'fetch', url: URL_OK, method }] as const),
      [false, { type: 'fetch', url: URL_OK, method: 'HEAD' }],
      [false, { type: 'fetch', url: URL_OK, method: 'post' }],
      [true, { type: 'fetch', url: URL_OK, method: 'POST', body: '' }],
      [true, { type: 'fetch', url: URL_OK, method: 'POST', body: rep(16000) }],
      [false, { type: 'fetch', url: URL_OK, method: 'POST', body: rep(16001) }],
      [true, { type: 'fetch', url: URL_OK, headers: {} }],
      [true, { type: 'fetch', url: URL_OK, headers: headers(20) }],
      [false, { type: 'fetch', url: URL_OK, headers: headers(21) }],
      [true, { type: 'fetch', url: URL_OK, headers: { [rep(64)]: 'v' } }],
      [false, { type: 'fetch', url: URL_OK, headers: { [rep(65)]: 'v' } }],
      [false, { type: 'fetch', url: URL_OK, headers: { '': 'v' } }],
      [false, { type: 'fetch', url: URL_OK, headers: { 'X_Key': 'v' } }],
      [false, { type: 'fetch', url: URL_OK, headers: { 'X Key': 'v' } }],
      [true, { type: 'fetch', url: URL_OK, headers: { 'X-Key': '' } }],
      [true, { type: 'fetch', url: URL_OK, headers: { 'X-Key': rep(500) } }],
      [false, { type: 'fetch', url: URL_OK, headers: { 'X-Key': rep(501) } }],
      [false, { type: 'fetch', url: URL_OK, headers: { 'X-Key': 1 } }],
      [false, { type: 'fetch', url: URL_OK, headers: { constructor: 'v' } }],
      [false, { type: 'fetch', url: URL_OK, credentials: 'include' }],
    ]);
  });

  it('bounds set_cookies and its cookies', () => {
    const cookie = (fields: Record<string, unknown>) => ({ type: 'set_cookies', cookies: [{ name: 'a', value: 'b', ...fields }] });
    const cookies = (count: number) => ({ type: 'set_cookies', cookies: Array.from({ length: count }, (_, i) => ({ name: `c${i}`, value: '' })) });
    expectCases([
      [false, { type: 'set_cookies' }],
      [false, cookies(0)],
      [true, cookies(1)],
      [true, cookies(20)],
      [false, cookies(21)],
      [true, cookie({ name: rep(128) })],
      [false, cookie({ name: '' })],
      [false, cookie({ name: rep(129) })],
      [false, cookie({ name: 'a=b' })],
      [false, cookie({ name: 'a;b' })],
      [false, cookie({ name: 'a\nb' })],
      [false, cookie({ name: 'a\u007fb' })],
      [true, cookie({ value: '' })],
      [true, cookie({ value: rep(4000) })],
      [false, cookie({ value: rep(4001) })],
      [true, cookie({ path: '/' })],
      [true, cookie({ path: `/${rep(199)}` })],
      [false, cookie({ path: `/${rep(200)}` })],
      [false, cookie({ path: '' })],
      [false, cookie({ path: 'cart' })],
      [true, cookie({ domain: 'blinkit.com', path: '/', secure: true, http_only: false, expires_at: 1_790_000_000_000 })],
      [false, cookie({ domain: 'Blinkit.com' })],
      [false, cookie({ domain: 'localhost' })],
      [false, cookie({ expires_at: -1 })],
      [false, cookie({ expires_at: 1.5 })],
      [false, cookie({ secure: 'yes' })],
      [false, cookie({ same_site: 'Lax' })],
      [false, { type: 'set_cookies', cookies: [{ value: 'b' }] }],
      [false, { type: 'set_cookies', cookies: [{ name: 'a' }] }],
    ]);
  });

  it('bounds set_user_agent and set_viewport, each with one form', () => {
    expectCases([
      [true, { type: 'set_user_agent', preset: 'mobile' }],
      [true, { type: 'set_user_agent', user_agent: rep(300) }],
      [false, { type: 'set_user_agent', user_agent: '' }],
      [false, { type: 'set_user_agent', user_agent: rep(301) }],
      [false, { type: 'set_user_agent', preset: 'tablet' }],
      [false, { type: 'set_user_agent', preset: 'desktop', user_agent: 'x' }],
      [false, { type: 'set_user_agent' }],
      [true, { type: 'set_viewport', width: 320, height: 480 }],
      [true, { type: 'set_viewport', width: 1920, height: 2400 }],
      [false, { type: 'set_viewport', width: 319, height: 480 }],
      [false, { type: 'set_viewport', width: 1921, height: 480 }],
      [false, { type: 'set_viewport', width: 320, height: 479 }],
      [false, { type: 'set_viewport', width: 320, height: 2401 }],
      [false, { type: 'set_viewport', width: 390.5, height: 844 }],
      [false, { type: 'set_viewport', preset: 'desktop', width: 390, height: 844 }],
      [false, { type: 'set_viewport', preset: 'tablet' }],
      [false, { type: 'set_viewport', width: 390 }],
      [false, { type: 'set_viewport' }],
    ]);
  });

  it('permits settle skip on every action whose registry row says auto, and no other value', () => {
    const forms = [...RELEASE_4_ACTIONS, ...OTHER_FORMS];
    const auto = forms.filter((action) => getBrowserActionContract(action.type).settle === 'auto');
    const autoTypes = BROWSER_ACTION_CONTRACTS.filter((row) => row.settle === 'auto').map((row) => row.type);
    expect([...new Set(auto.map((action) => action.type))].sort()).toEqual([...autoTypes].sort());
    for (const action of auto) {
      expect(parseContract('Action', { ...action, settle: 'skip' }).ok, JSON.stringify(action)).toBe(true);
      expect(parseContract('Action', { ...action, settle: 'wait' }).ok, JSON.stringify(action)).toBe(false);
    }
  });

  it('a branch that has no settle and no target field stays closed', () => {
    expectCases([
      [false, { type: 'screenshot', settle: 'skip' }],
      [false, { type: 'wait_for', dom_stable: true, timeout_ms: 500, settle: 'skip' }],
      [false, { type: 'fetch', url: URL_OK, settle: 'skip' }],
      [false, { type: 'get_cookies', settle: 'skip' }],
      [false, { type: 'list_tabs', ref: 1 }],
      [false, { type: 'extract', query: 'a', selector: 'main' }],
      [false, { type: 'scroll_to_text', text: 'a', ref: 1 }],
      [false, { type: 'go_forward', x: 1, y: 1 }],
    ]);
  });
});

describe('browser_step batches (I03)', () => {
  it('navigation sits last and answer_dialog sits first', () => {
    expect(errorsOf('BrowserStep', step({ type: 'go_back' }, { type: 'click', ref: 3 }))).toContainEqual(
      { code: 'invalid_format', path: '/actions/0', rule: 'I03' },
    );
    expect(errorsOf('BrowserStep', step({ type: 'click', ref: 3 }, { type: 'answer_dialog', accept: false }))).toContainEqual(
      { code: 'invalid_format', path: '/actions/1', rule: 'I03' },
    );
    expect(parseContract('BrowserStep', step({ type: 'answer_dialog', accept: false }, { type: 'click', ref: 3 }, { type: 'navigate', target_id: 't1' })).ok).toBe(true);
  });

  it('a batch has 1..4 actions with one screenshot and one extract at most', () => {
    expect(errorsOf('BrowserStep', step(...Array.from({ length: 5 }, () => ({ type: 'click', ref: 1 }))))).toContainEqual(
      { code: 'out_of_bounds', path: '/actions', rule: 'shape.BrowserStep.actions' },
    );
    expect(errorsOf('BrowserStep', step({ type: 'screenshot' }, { type: 'screenshot' }))).toContainEqual(
      { code: 'out_of_bounds', path: '/actions/1', rule: 'I03' },
    );
    expect(errorsOf('BrowserStep', step({ type: 'extract', query: 'a' }, { type: 'extract', query: 'b' }))).toContainEqual(
      { code: 'out_of_bounds', path: '/actions/1', rule: 'I03' },
    );
    expect(parseContract('BrowserStep', { status_line: 'x'.repeat(61), actions: [{ type: 'go_back' }] }).ok).toBe(false);
  });

  it('a navigate target must be in the pinned task spec (I08)', () => {
    const navigate: BrowserStep = { status_line: 'Opening the store', actions: [{ type: 'navigate', target_id: 't9' }] };
    expect(validateBrowserStepForTask(navigate, SPEC)).toEqual([{ code: 'context_mismatch', path: '/actions/0/target_id', rule: 'I08' }]);
    expect(validateBrowserStepForTask({ ...navigate, actions: [{ type: 'navigate', target_id: 't1' }] }, SPEC)).toEqual([]);
    // A navigate by URL names no target. A URL inside the scope of the task passes.
    expect(validateBrowserStepForTask({ ...navigate, actions: [{ type: 'navigate', url: 'https://shop.example/p/whey' }] }, SPEC)).toEqual([]);
  });
});

describe('action results (spec 7.3)', () => {
  const result = (fields: Partial<ActionResult>) => ({ index: 0, type: 'click', ref: 3, status: 'ok', ...fields });

  it('the reason map lists the spec pairs', () => {
    expect(STATUS_REASONS.ok).toEqual(['re_resolved']);
    expect(STATUS_REASONS.commit_blocked).toContain('order_dialog');
    expect(STATUS_REASONS.outcome_unknown).toContain('recovery_without_receipt');
    expect(STATUS_REASONS.not_run).not.toContain('recovery_without_receipt');
  });

  it('a reason must belong to its status, and only ok may omit it', () => {
    expect(parseContract('ActionResult', result({})).ok).toBe(true);
    expect(errorsOf('ActionResult', result({ status: 'not_run' }))).toContainEqual({ code: 'invalid_type', path: '/reason', rule: 'I04' });
    expect(errorsOf('ActionResult', result({ status: 'ok', reason: 'no_change' }))).toContainEqual({ code: 'invalid_format', path: '/reason', rule: 'I04' });
  });

  it('ref_hint comes with re_resolved, may come with covered, and nowhere else', () => {
    expect(errorsOf('ActionResult', result({ reason: 're_resolved' }))).toContainEqual({ code: 'invalid_type', path: '/ref_hint', rule: 'I04' });
    expect(parseContract('ActionResult', result({ reason: 're_resolved', ref_hint: 4 })).ok).toBe(true);
    expect(parseContract('ActionResult', result({ status: 'not_run', reason: 'covered', ref_hint: 9 })).ok).toBe(true);
    expect(errorsOf('ActionResult', result({ status: 'no_effect', reason: 'no_change', ref_hint: 9 }))).toContainEqual(
      { code: 'unknown_key', path: '/ref_hint', rule: 'I04' },
    );
  });

  it('a click cannot report timeout; a wait can', () => {
    expect(errorsOf('ActionResult', result({ status: 'timeout', reason: 'deadline' }))).toContainEqual({ code: 'invalid_format', path: '/status', rule: 'I04' });
    expect(parseContract('ActionResult', { index: 0, type: 'wait_for', status: 'timeout', reason: 'wait_expired' }).ok).toBe(true);
  });

  it('detail is one code-owned line of at most 200 units', () => {
    expect(parseContract('ActionResult', result({ detail: 'clicked after one retry' })).ok).toBe(true);
    expect(parseContract('ActionResult', result({ detail: 'x'.repeat(201) })).ok).toBe(false);
  });
});

describe('execution order (I05)', () => {
  const r = (status: ActionResult['status'], reason?: ActionResult['reason']): ActionResult => ({
    index: 0,
    type: 'click',
    ref: 1,
    status,
    ...(reason === undefined ? {} : { reason }),
  });

  it('an ok prefix, one stopping result and an after_* suffix pass', () => {
    expect(validateResultOrder([r('ok'), r('no_effect', 'expect_failed'), r('not_run', 'after_failure')])).toEqual([]);
    expect(validateResultOrder([r('ok'), r('aborted', 'user_stop'), r('aborted', 'user_stop')])).toEqual([]);
  });

  it('after_* cannot be index 0', () => {
    expect(validateResultOrder([r('not_run', 'after_failure')])).toEqual([{ code: 'invalid_format', path: '/results/0/reason', rule: 'I05' }]);
  });

  it('two stopping results fail', () => {
    expect(validateResultOrder([r('no_effect', 'no_change'), r('commit_blocked', 'cart_cta')])).toEqual([
      { code: 'invalid_format', path: '/results/1', rule: 'I05' },
    ]);
  });

  it('recovery may report several unknown outcomes after a durable ok prefix', () => {
    expect(validateResultOrder([r('ok'), r('outcome_unknown', 'app_restarted'), r('outcome_unknown', 'app_restarted')])).toEqual([]);
    expect(validateResultOrder([r('outcome_unknown', 'recovery_without_receipt'), r('outcome_unknown', 'recovery_without_receipt')])).toEqual([]);
  });

  it('an ok after a stop fails', () => {
    expect(validateResultOrder([r('not_run', 'covered'), r('ok')])).toEqual([{ code: 'invalid_format', path: '/results/1', rule: 'I05' }]);
  });
});

describe('step results (spec 7.3)', () => {
  it('the spec example A passes against its call', () => {
    expect(parseContract('StepResult', RESULT_A).ok).toBe(true);
    expect(validateStepResultForCall(CALL_A, RESULT_A)).toEqual([]);
    expect(validateStepResultForCall(CALL_B, RESULT_B)).toEqual([]);
  });

  it('results echo the call: count, type, ref and target_id (I04)', () => {
    expect(validateStepResultForCall({ ...CALL_A, actions: CALL_A.actions.slice(0, 2) }, RESULT_A)).toContainEqual(
      { code: 'context_mismatch', path: '/results', rule: 'I04' },
    );
    const otherRef: BrowserStep = { ...CALL_A, actions: [{ type: 'click', ref: 4102 }, { type: 'click', ref: 9999 }, { type: 'click', ref: 4125 }] };
    expect(validateStepResultForCall(otherRef, RESULT_A)).toContainEqual({ code: 'context_mismatch', path: '/results/1/ref', rule: 'I04' });
    const otherType: BrowserStep = { ...CALL_A, actions: [{ type: 'click', ref: 4102 }, { type: 'scroll', ref: 4120 }, { type: 'click', ref: 4125 }] };
    expect(validateStepResultForCall(otherType, RESULT_A)).toContainEqual({ code: 'context_mismatch', path: '/results/1/type', rule: 'I04' });
  });

  it('a result index must equal its position (I04)', () => {
    const swapped = { ...RESULT_A, results: [RESULT_A.results[1], RESULT_A.results[0], RESULT_A.results[2]] };
    expect(errorsOf('StepResult', swapped)).toContainEqual({ code: 'context_mismatch', path: '/results/0/index', rule: 'I04' });
  });

  it('rejected comes exactly with empty results (I04)', () => {
    expect(errorsOf('StepResult', { ...RESULT_A, results: [] })).toContainEqual({ code: 'context_mismatch', path: '/rejected', rule: 'I04' });
    expect(errorsOf('StepResult', { ...RESULT_A, rejected: { reason: 'invalid_call' } })).toContainEqual(
      { code: 'context_mismatch', path: '/rejected', rule: 'I04' },
    );
  });

  it('a step result from the phone cannot claim the server source', () => {
    expect(parseContract('StepResult', { ...RESULT_A, source: 'server' }).ok).toBe(false);
  });

  it('tab index stays below tab count', () => {
    const { source: _s, tool_use_id: _t, results: _r, timings: _m, ...snapshot } = RESULT_A;
    expect(parseContract('PageSnapshot', { ...snapshot, observation: '' , withheld: 'user_control', signals: {} }).ok).toBe(true);
    expect(errorsOf('PageSnapshot', { ...snapshot, observation: '', withheld: 'user_control', signals: {}, tab: { index: 1, count: 1 } }))
      .toContainEqual({ code: 'context_mismatch', path: '/tab/index', rule: 'I06' });
  });
});

describe('server outcomes (spec 7.4)', () => {
  const unknown = (reason: string) => CALL_A.actions.map((action, index) => ({
    index,
    type: action.type,
    ref: (action as { ref: number }).ref,
    status: 'outcome_unknown',
    reason,
  }));
  const server = (cause: string, extra: Record<string, unknown> = {}) => ({
    source: 'server',
    tool_use_id: 'toolu_a',
    cause,
    note: SERVER_UNKNOWN_NOTE,
    created_at: NOW,
    ...extra,
  });

  it('no_response gives one unknown outcome per action with the cause as reason', () => {
    const value = server('no_response', { results: unknown('no_response') });
    expect(parseContract('ServerToolResult', value).ok).toBe(true);
    expect(validateServerToolResult({ name: 'browser_step', input: CALL_A }, value as never)).toEqual([]);
  });

  it('missing actions or a wrong note fail', () => {
    expect(validateServerToolResult({ name: 'browser_step', input: CALL_A }, server('no_response', { results: unknown('no_response').slice(0, 1) }) as never))
      .toContainEqual({ code: 'context_mismatch', path: '/results', rule: 'I04' });
    expect(validateServerToolResult({ name: 'browser_step', input: CALL_A }, server('no_response', { results: unknown('no_response'), note: 'All good.' }) as never))
      .toContainEqual({ code: 'context_mismatch', path: '/note', rule: 'I04' });
  });

  it('the invalid-result note may carry the prefix', () => {
    const value = server('invalid_result', { results: unknown('invalid_result'), note: `The phone result was invalid. ${SERVER_UNKNOWN_NOTE}` });
    expect(validateServerToolResult({ name: 'browser_step', input: CALL_A }, value as never)).toEqual([]);
  });

  it('dropped_parallel marks every action not_run/not_sent', () => {
    const notSent = CALL_A.actions.map((action, index) => ({ index, type: action.type, ref: (action as { ref: number }).ref, status: 'not_run', reason: 'not_sent' }));
    expect(validateServerToolResult({ name: 'browser_step', input: CALL_A }, server('dropped_parallel', { results: notSent, note: 'Not sent.' }) as never)).toEqual([]);
  });

  it('invalid_input and no_targets have no results; no_targets only for Start', () => {
    expect(validateServerToolResult({ name: 'browser_step', input: CALL_A }, server('invalid_input', { note: 'The call input was invalid.' }) as never)).toEqual([]);
    expect(validateServerToolResult({ name: 'browser_step', input: CALL_A }, server('invalid_input', { results: unknown('no_response') }) as never))
      .toContainEqual({ code: 'context_mismatch', path: '/results', rule: 'I04' });
    expect(validateServerToolResult({ name: 'browser_step', input: CALL_A }, server('no_targets', { note: 'No targets.' }) as never))
      .toContainEqual({ code: 'context_mismatch', path: '/cause', rule: 'I04' });
  });

  it('executor_unavailable reports no_response for an issued call and not_sent for an unsent call', () => {
    const notSent = CALL_A.actions.map((action, index) => ({ index, type: action.type, ref: (action as { ref: number }).ref, status: 'not_run', reason: 'not_sent' }));
    const note = 'The phone was not available.';
    expect(validateServerToolResult({ name: 'browser_step', input: CALL_A }, server('executor_unavailable', { results: unknown('no_response'), note }) as never)).toEqual([]);
    expect(validateServerToolResult({ name: 'browser_step', input: CALL_A }, server('executor_unavailable', { results: notSent, note }) as never)).toEqual([]);
    expect(validateServerToolResult({ name: 'browser_step', input: CALL_A }, server('executor_unavailable', { results: unknown('deadline'), note }) as never))
      .toContainEqual({ code: 'context_mismatch', path: '/results/0/reason', rule: 'I04' });
    const mixed = [unknown('no_response')[0], ...notSent.slice(1)];
    expect(validateServerToolResult({ name: 'browser_step', input: CALL_A }, server('executor_unavailable', { results: mixed, note }) as never))
      .toContainEqual({ code: 'context_mismatch', path: '/results/1/status', rule: 'I04' });
  });

  it('the fixed unknown note binds device calls only', () => {
    const questions = { title: 'Pick one', questions: [{ question_text: 'Goal?', options: ['Sleep', 'Energy'] }] };
    const note = 'No answer arrived before the deadline.';
    expect(validateServerToolResult({ name: 'show_multiple_choice_questions', input: questions }, server('no_response', { note }) as never)).toEqual([]);
    expect(validateServerToolResult({ name: 'confirm_listing', input: {} }, server('no_response', { note }) as never))
      .toContainEqual({ code: 'context_mismatch', path: '/note', rule: 'I04' });
  });

  it('browser_step is a device capability in the registry', () => {
    expect(getCapabilityContract('browser_step')).toMatchObject({ role: 'device', input: 'BrowserStep', result: 'StepResult', continuation: 'same_run' });
  });
});
