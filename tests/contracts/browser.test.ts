import { describe, expect, it } from 'vitest';
import {
  Action,
  ActionStatus,
  ActionType,
  BROWSER_ACTION_CONTRACTS,
  BrowserStep,
  SERVER_UNKNOWN_NOTE,
  STATUS_REASONS,
  actionEcho,
  getBrowserActionContract,
  getCapabilityContract,
  parseContract,
  parseObservation,
  renderLastSection,
  renderObservation,
  toObservationResultLine,
  validateBrowserStepForTask,
  validateResultOrder,
  validateServerToolResult,
  validateStepResultForCall,
  type ActionResult,
  type ObservationDoc,
  type SchemaName,
  type ServerToolResult,
  type StepResult,
  type Target,
  type TaskSpec,
} from '../../src/agent-contracts';
import { BLINKIT_SPEC, BLINKIT_TARGET, CALL_A, CALL_B, EXAMPLE_B, NOW, RESULT_A, RESULT_B, SPEC } from './samples';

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

// Release 4 spec 4 (the six rules of I17) and spec 5 (field rules). The errors of a rule that spans
// the whole action sit at the root, the empty JSON pointer. A rule about one field sits at that field.
describe('I17 action_target_form', () => {
  const I17 = (path: string) => [{ code: 'context_mismatch', path, rule: 'I17' }];
  const FETCH = { type: 'fetch', url: URL_OK };

  // [what is wrong, the action, the path of its one I17 error]
  const REFUSED: ReadonlyArray<readonly [string, unknown, string]> = [
    ['a click with ref and selector', { type: 'click', ref: 1, selector: 'a' }, ''],
    ['a click with no target', { type: 'click' }, ''],
    ['a click with ref and match', { type: 'click', ref: 1, match: 'x' }, '/match'],
    ['get_text with a point', { type: 'get_text', x: 1, y: 1 }, ''],
    ['press_key with a point', { type: 'press_key', key: 'Enter', x: 1, y: 1 }, ''],
    ['settle on get_text', { type: 'get_text', settle: 'skip' }, '/settle'],
    ['new_tab with a target_id and a url', { type: 'new_tab', target_id: 't1', url: 'https://a.in/' }, ''],
    ['a fetch GET with a body', { ...FETCH, method: 'GET', body: 'x' }, '/body'],
    ['a fetch with no method and a body', { ...FETCH, body: 'x' }, '/body'],
    ['scroll with neither a direction nor a target (rule 3)', { type: 'scroll' }, ''],
    ['settle on a scroll to an element (rule 5)', { type: 'scroll', ref: 1, settle: 'skip' }, '/settle'],
  ];

  it.each(REFUSED)('refuses %s', (_what, action, path) => {
    expect(errorsOf('Action', action)).toEqual(I17(path));
  });

  it('a targetable action has exactly one complete form (rules 1 and 3)', () => {
    const bases = [{ type: 'click' }, { type: 'input_text', text: '560034' }, { type: 'select_option', option_text: '2 lb' }, { type: 'hover' }, { type: 'scroll' }];
    const wrong: Array<Record<string, unknown>> = [
      {},
      { ref: 1, selector: 'a' },
      { ref: 1, x: 1, y: 1 },
      { selector: 'a', x: 1, y: 1 },
      { ref: 1, selector: 'a', x: 1, y: 1 },
      { x: 1 },
      { y: 1 },
      { ref: 1, x: 1 },
    ];
    for (const base of bases) {
      for (const form of wrong) {
        const action = { ...base, ...form };
        expect(errorsOf('Action', action), JSON.stringify(action)).toEqual(I17(''));
      }
    }
  });

  it('get_text and press_key take at most one form, ref or selector only (rule 2)', () => {
    for (const base of [{ type: 'get_text' }, { type: 'press_key', key: 'Enter' }]) {
      for (const form of [{ ref: 1, selector: 'a' }, { x: 1, y: 1 }, { ref: 1, x: 1, y: 1 }, { x: 1 }, { y: 1 }, { selector: 'a', x: 1 }]) {
        const action = { ...base, ...form };
        expect(errorsOf('Action', action), JSON.stringify(action)).toEqual(I17(''));
      }
      for (const form of [{}, { ref: 1 }, { selector: 'a' }, { selector: 'a', match: 'b' }]) {
        expect(parseContract('Action', { ...base, ...form }).ok, JSON.stringify({ ...base, ...form })).toBe(true);
      }
    }
  });

  it('match occurs only with selector (rule 4)', () => {
    expect(errorsOf('Action', { type: 'get_text', match: 'x' })).toEqual(I17('/match'));
    expect(errorsOf('Action', { type: 'press_key', key: 'Enter', ref: 1, match: 'x' })).toEqual(I17('/match'));
    expect(errorsOf('Action', { type: 'scroll', x: 1, y: 1, match: 'x' })).toEqual(I17('/match'));
    // A click with no form and a match breaks rule 1 and rule 4 together.
    expect(errorsOf('Action', { type: 'click', match: 'x' })).toEqual([...I17(''), ...I17('/match')]);
    // find_elements has its own selector and match. They are not a target form.
    expect(parseContract('Action', { type: 'find_elements', selector: 'a', match: 'b' }).ok).toBe(true);
  });

  it('settle occurs only where the registry row says auto (rule 5)', () => {
    // The two branches that carry the field although their row says none.
    const none = BROWSER_ACTION_CONTRACTS.filter((row) => row.settle === 'none').map((row) => row.type);
    for (const type of ['get_text', 'scroll'] as const) expect(none).toContain(type);
    expect(errorsOf('Action', { type: 'scroll', selector: 'a', settle: 'skip' })).toEqual(I17('/settle'));
    expect(errorsOf('Action', { type: 'get_text', ref: 1, settle: 'skip' })).toEqual(I17('/settle'));
    expect(parseContract('Action', { type: 'hover', ref: 1, settle: 'skip' }).ok).toBe(true);
  });

  it('new_tab names a target_id or a url, never both', () => {
    expect(errorsOf('Action', { type: 'new_tab', target_id: 't1', url: 'https://a.in/', settle: 'skip' })).toEqual(I17(''));
    for (const action of [{ type: 'new_tab' }, { type: 'new_tab', target_id: 't1' }, { type: 'new_tab', url: 'https://a.in/' }]) {
      expect(parseContract('Action', action).ok, JSON.stringify(action)).toBe(true);
    }
  });

  it('a fetch body occurs only with POST, PUT or PATCH', () => {
    for (const method of ['POST', 'PUT', 'PATCH']) {
      expect(parseContract('Action', { ...FETCH, method, body: 'x' }).ok, method).toBe(true);
      expect(parseContract('Action', { ...FETCH, method, body: '' }).ok, method).toBe(true);
    }
    for (const method of ['GET', 'DELETE']) {
      expect(errorsOf('Action', { ...FETCH, method, body: '' }), method).toEqual(I17('/body'));
      expect(parseContract('Action', { ...FETCH, method }).ok, method).toBe(true);
    }
  });

  it('reports the rule at the action inside a batch', () => {
    expect(errorsOf('BrowserStep', step({ type: 'click', ref: 1, selector: 'a' }))).toEqual(I17('/actions/0'));
    expect(errorsOf('BrowserStep', step({ type: 'click', ref: 1 }, { type: 'get_text', settle: 'skip' }))).toEqual(I17('/actions/1/settle'));
  });
});

describe('fetch headers', () => {
  const fetchWith = (headers: Record<string, string>) => ({ type: 'fetch', url: URL_OK, headers });
  const refused = [{ code: 'invalid_format', path: '/headers', rule: 'shape.Action.headers' }];

  it('refuses a Cookie header, and a header name that repeats after lower-casing', () => {
    expect(errorsOf('Action', fetchWith({ Cookie: 'a=b' }))).toEqual(refused);
    expect(errorsOf('Action', fetchWith({ 'Content-Type': 'a', 'content-type': 'b' }))).toEqual(refused);
    expect(errorsOf('Action', fetchWith({ 'X-A': '1', 'x-a': '2', 'X-b': '3' }))).toEqual(refused);
  });

  it('refuses cookie, cookie2, host and content-length in any letter case', () => {
    for (const name of ['cookie', 'COOKIE', 'cOoKiE', 'Cookie2', 'COOKIE2', 'host', 'Host', 'HOST', 'content-length', 'Content-Length', 'CONTENT-LENGTH']) {
      expect(errorsOf('Action', fetchWith({ [name]: '1' })), name).toEqual(refused);
    }
  });

  it('accepts other names, including names that only look like the refused ones', () => {
    for (const name of ['Accept', 'Content-Type', 'X-Cookie', 'Cookies', 'Cookie-2', 'Hostname', 'X-Host', 'Content-Lengths', 'Content-Length-X']) {
      expect(parseContract('Action', fetchWith({ [name]: '1' })).ok, name).toBe(true);
    }
    expect(parseContract('Action', fetchWith({ Accept: '1', 'X-Other': '2', 'Content-Type': 'a' })).ok).toBe(true);
  });

  it('21 headers fail out_of_bounds, 20 pass', () => {
    const headers = (count: number) => Object.fromEntries(Array.from({ length: count }, (_, i) => [`X-H${i}`, 'v']));
    expect(errorsOf('Action', fetchWith(headers(21)))).toEqual([{ code: 'out_of_bounds', path: '/headers', rule: 'shape.Action.headers' }]);
    expect(parseContract('Action', fetchWith(headers(20))).ok).toBe(true);
  });

  it('reports the field inside a batch', () => {
    expect(errorsOf('BrowserStep', step(fetchWith({ Cookie: 'a=b' })))).toEqual([{ code: 'invalid_format', path: '/actions/0/headers', rule: 'shape.BrowserStep.actions.headers' }]);
  });
});

// Release 4 spec 5, field rules. These values reach the native header and cookie builders.
describe('control characters in header values, user agents, cookie values and cookie paths', () => {
  // The refused range is U+0000 to U+001F and U+007F to U+009F. U+0080, U+0085 and U+009F pin the C1 part
  // (the first, a middle one and the last). U+00A0, the no-break space, is the first character above it.
  const CONTROL = ['\n', '\r', '\t', '\u0000', '\u001f', '\u007f', '\u0080', '\u0085', '\u009f', 'a\r\nX: y'];
  const FINE = ['', 'a b', 'text/html; charset=utf-8', 'caf\u00e9', '~!@#$%^&*()_+{}|:"<>?', 'a=b', '\u00a0'];

  /** JSON.stringify prints U+007F to U+00A0 as raw characters, which a failure message cannot show. */
  const show = (value: string) => JSON.stringify(value).replace(/[\u007f-\u00a0]/g, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`);

  it('a header value refuses a control character', () => {
    for (const value of CONTROL) {
      expect(errorsOf('Action', { type: 'fetch', url: URL_OK, headers: { 'X-Test': value } }), show(value)).toEqual([
        { code: 'invalid_format', path: '/headers', rule: 'shape.Action.headers' },
      ]);
    }
    for (const value of FINE) expect(parseContract('Action', { type: 'fetch', url: URL_OK, headers: { 'X-Test': value } }).ok, show(value)).toBe(true);
  });

  it('a user agent refuses a control character', () => {
    for (const value of CONTROL) {
      expect(errorsOf('Action', { type: 'set_user_agent', user_agent: value }), show(value)).toEqual([
        { code: 'invalid_format', path: '/user_agent', rule: 'shape.Action.user_agent' },
      ]);
    }
    for (const value of FINE.filter((candidate) => candidate !== '')) expect(parseContract('Action', { type: 'set_user_agent', user_agent: value }).ok, show(value)).toBe(true);
  });

  it('a cookie value refuses a semicolon and a control character, and keeps = and spaces', () => {
    const cookie = (value: string) => ({ type: 'set_cookies', cookies: [{ name: 'a', value }] });
    for (const value of [';', 'a;b', ...CONTROL]) {
      expect(errorsOf('Action', cookie(value)), show(value)).toEqual([{ code: 'invalid_format', path: '/cookies/0/value', rule: 'shape.Action.cookies.value' }]);
    }
    for (const value of ['', 'a b', 'a=b', 'a,b', '"q"', '28.45', 'caf\u00e9', '\u00a0']) expect(parseContract('Action', cookie(value)).ok, show(value)).toBe(true);
  });

  it('a cookie path refuses a semicolon and a control character, and keeps = and spaces', () => {
    const cookie = (path: string) => ({ type: 'set_cookies', cookies: [{ name: 'a', value: 'b', path }] });
    for (const value of ['/;', '/a;b', '/a;Domain=evil.example', ...CONTROL.map((control) => `/${control}`)]) {
      expect(errorsOf('Action', cookie(value)), show(value)).toEqual([{ code: 'invalid_format', path: '/cookies/0/path', rule: 'shape.Action.cookies.path' }]);
    }
    for (const value of ['/', '/cart', '/a b', '/a=b', '/a,b', '/caf\u00e9', '/\u00a0']) expect(parseContract('Action', cookie(value)).ok, show(value)).toBe(true);
  });

  it('only the bad cookie is reported', () => {
    const value = { type: 'set_cookies', cookies: [{ name: 'a', value: 'b' }, { name: 'c', value: 'x;y' }] };
    expect(errorsOf('Action', value)).toEqual([{ code: 'invalid_format', path: '/cookies/1/value', rule: 'shape.Action.cookies.value' }]);
    const path = { type: 'set_cookies', cookies: [{ name: 'a', value: 'b', path: '/ok' }, { name: 'c', value: 'd', path: '/x;y' }] };
    expect(errorsOf('Action', path)).toEqual([{ code: 'invalid_format', path: '/cookies/1/path', rule: 'shape.Action.cookies.path' }]);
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

  it('a batch has 1..4 actions with one screenshot and two reads at most', () => {
    expect(errorsOf('BrowserStep', step(...Array.from({ length: 5 }, () => ({ type: 'click', ref: 1 }))))).toContainEqual(
      { code: 'out_of_bounds', path: '/actions', rule: 'shape.BrowserStep.actions' },
    );
    expect(errorsOf('BrowserStep', step({ type: 'screenshot' }, { type: 'screenshot' }))).toContainEqual(
      { code: 'out_of_bounds', path: '/actions/1', rule: 'I03' },
    );
    // Release 3 allowed one extract. Release 4 counts every read, so two extracts pass and a third fails.
    expect(parseContract('BrowserStep', step({ type: 'extract', query: 'a' }, { type: 'extract', query: 'b' })).ok).toBe(true);
    expect(errorsOf('BrowserStep', step({ type: 'extract', query: 'a' }, { type: 'extract', query: 'b' }, { type: 'extract', query: 'c' }))).toContainEqual(
      { code: 'out_of_bounds', path: '/actions/2', rule: 'I03' },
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

describe('I08 scope of navigate and new_tab (release 4 spec 5.3)', () => {
  const i08 = (path: string) => [{ code: 'context_mismatch', path, rule: 'I08' }];
  const open = (...actions: BrowserStep['actions']): BrowserStep => ({ status_line: 'Opening a page', actions });
  /** A step with one `navigate` or `new_tab` by URL. TypeScript checks each branch with its own literal `type`; it cannot check a union of the two against `Action`. */
  const opening = (type: 'navigate' | 'new_tab', url: string): BrowserStep => open(type === 'navigate' ? { type, url } : { type, url });
  /** Each row is [URL, inside the scope blinkit.com]. A subdomain passes. A lookalike host and another store fail. */
  const URLS = [
    ['https://blinkit.com/cart', true],
    ['https://www.blinkit.com/', true],
    ['https://blinkit.com.evil.in/', false],
    ['https://zepto.com/', false],
  ] as const;

  it('the test task is a real task spec that is scoped to blinkit.com alone', () => {
    expect(parseContract('TaskSpec', BLINKIT_SPEC).ok).toBe(true);
    expect(BLINKIT_SPEC.targets.map((target) => target.scopeHosts)).toEqual([['blinkit.com']]);
  });

  it.each(['navigate', 'new_tab'] as const)("%s by URL passes inside the scope hosts of the task's targets and fails outside them", (type) => {
    for (const [url, inScope] of URLS) {
      const call = opening(type, url);
      expect(errorsOf('BrowserStep', call), `${url} is a valid URL`).toEqual([]);
      expect(validateBrowserStepForTask(call, BLINKIT_SPEC), `${type} ${url}`).toEqual(inScope ? [] : i08('/actions/0/url'));
    }
  });

  it('the error names the action that is outside the scope', () => {
    const call = open({ type: 'click', ref: 3 }, { type: 'new_tab', url: 'https://zepto.com/' });
    expect(validateBrowserStepForTask(call, BLINKIT_SPEC)).toEqual(i08('/actions/1/url'));
  });

  it('the scope is the union of the scope hosts of every target of the task', () => {
    const zepto: Target = { ...BLINKIT_TARGET, targetId: 't2', marketplace: 'zepto', domain: 'zepto.com', url: 'https://zepto.com/p/whey', scopeHosts: ['zepto.com'] };
    const spec: TaskSpec = { ...BLINKIT_SPEC, targets: [BLINKIT_TARGET, zepto] };
    for (const type of ['navigate', 'new_tab'] as const) {
      expect(validateBrowserStepForTask(opening(type, 'https://zepto.com/'), spec), `${type} second target`).toEqual([]);
      expect(validateBrowserStepForTask(opening(type, 'https://www.zepto.com/'), spec), `${type} subdomain of the second target`).toEqual([]);
      expect(validateBrowserStepForTask(opening(type, 'https://swiggy.com/'), spec), `${type} other store`).toEqual(i08('/actions/0/url'));
    }
  });

  it('new_tab by target_id needs a target of the pinned task, as navigate does', () => {
    const tab = (target_id: string) => open({ type: 'new_tab', target_id });
    expect(validateBrowserStepForTask(tab('t9'), BLINKIT_SPEC)).toEqual(i08('/actions/0/target_id'));
    expect(validateBrowserStepForTask(tab('t1'), BLINKIT_SPEC)).toEqual([]);
  });

  it('a new_tab with no target and no URL has nothing to check', () => {
    expect(validateBrowserStepForTask(open({ type: 'new_tab' }), BLINKIT_SPEC)).toEqual([]);
  });

  it('a fetch URL is not checked here: same-site is a native rule (spec 5.3)', () => {
    expect(validateBrowserStepForTask(open({ type: 'fetch', url: 'https://zepto.com/v1/x' }), BLINKIT_SPEC)).toEqual([]);
  });
});

describe('I03 batch', () => {
  const batch = (...actions: unknown[]) => errorsOf('BrowserStep', step(...actions));
  const i03 = (code: 'invalid_format' | 'out_of_bounds', index: number) => ({ code, path: `/actions/${index}`, rule: 'I03' });
  const CLICK = { type: 'click', ref: 1 };
  /** The first valid input of an action type, from the two tables above. */
  const sample = (type: ActionType): unknown => {
    const found = [...RELEASE_4_ACTIONS, ...OTHER_FORMS].find((action) => action.type === type);
    if (found === undefined) throw new Error(`no sample for ${type}`);
    return found;
  };

  it('a navigation action before another action fails at the navigation', () => {
    expect(batch({ type: 'reload' }, CLICK)).toEqual([i03('invalid_format', 0)]);
    expect(parseContract('BrowserStep', step(CLICK, { type: 'reload' })).ok).toBe(true);
  });

  it('every navigation row of the registry sits last', () => {
    const navigation = BROWSER_ACTION_CONTRACTS.filter((row) => row.navigation).map((row) => row.type);
    expect(navigation).toHaveLength(9);
    for (const type of navigation) {
      expect(batch(sample(type), CLICK), type).toEqual([i03('invalid_format', 0)]);
      expect(parseContract('BrowserStep', step(CLICK, sample(type))).ok, type).toBe(true);
    }
  });

  it('answer_dialog sits first', () => {
    expect(batch(CLICK, { type: 'answer_dialog', accept: false })).toEqual([i03('invalid_format', 1)]);
    expect(parseContract('BrowserStep', step({ type: 'answer_dialog', accept: false }, CLICK)).ok).toBe(true);
  });

  it('three reads fail at the third', () => {
    expect(batch({ type: 'get_text' }, { type: 'list_tabs' }, { type: 'get_cookies' })).toEqual([i03('out_of_bounds', 2)]);
    expect(parseContract('BrowserStep', step({ type: 'get_text' }, { type: 'list_tabs' })).ok).toBe(true);
  });

  it('every registry row with a read kind counts as a read', () => {
    for (const row of BROWSER_ACTION_CONTRACTS) {
      const errors = batch({ type: 'get_text' }, { type: 'get_readable' }, sample(row.type));
      if (row.read_kind !== null) expect(errors, row.type).toEqual([i03('out_of_bounds', 2)]);
      // answer_dialog has no read kind and breaks the first-place rule here, so the loop skips it.
      else if (row.type !== 'answer_dialog') expect(errors, row.type).toEqual([]);
    }
  });

  it('a screenshot is not a read: it has no read kind', () => {
    expect(parseContract('BrowserStep', step({ type: 'get_text' }, { type: 'screenshot' }, CLICK)).ok).toBe(true);
    expect(parseContract('BrowserStep', step({ type: 'get_text' }, { type: 'get_page_info' }, { type: 'screenshot' })).ok).toBe(true);
    expect(batch({ type: 'screenshot' }, { type: 'get_text' }, { type: 'screenshot' })).toEqual([i03('out_of_bounds', 2)]);
  });

  it('two execute_js fail at the second, and so do two fetch', () => {
    expect(batch({ type: 'execute_js', script: 'return 1' }, { type: 'execute_js', script: 'return 2' })).toEqual([i03('out_of_bounds', 1)]);
    expect(batch({ type: 'fetch', url: URL_OK }, { type: 'fetch', url: URL_OK })).toEqual([i03('out_of_bounds', 1)]);
    // One of each is two reads, which passes.
    expect(parseContract('BrowserStep', step({ type: 'execute_js', script: 'return 1' }, { type: 'fetch', url: URL_OK })).ok).toBe(true);
  });

  it('the order rules and the count rules report together', () => {
    expect(batch({ type: 'go_back' }, { type: 'screenshot' }, { type: 'screenshot' })).toEqual([i03('invalid_format', 0), i03('out_of_bounds', 2)]);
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

  // Release 4 spec 6.1. Each row is [the action that produces it, the status, the new reason].
  const NEW_REASONS = [
    ['click', 'not_run', 'selector_none'],
    ['click', 'not_run', 'selector_many'],
    ['click', 'not_run', 'point_outside'],
    ['press_key', 'not_run', 'key_unsupported'],
    ['new_tab', 'not_run', 'tab_limit'],
    ['set_cookies', 'not_run', 'cookie_scope'],
    ['set_user_agent', 'not_run', 'session_lock'],
    ['fetch', 'not_run', 'fetch_cross_site'],
    ['get_location', 'not_run', 'location_denied'],
    ['execute_js', 'outcome_unknown', 'script_error'],
  ] as const;

  it('release 4 adds nine not_run reasons and the outcome_unknown reason script_error', () => {
    expect(NEW_REASONS.filter(([, status]) => status === 'not_run')).toHaveLength(9);
    for (const [type, status, reason] of NEW_REASONS) {
      expect(parseContract('ActionResult', { index: 0, type, status, reason }), `${status} ${reason}`).toMatchObject({ ok: true });
      expect(STATUS_REASONS[status], `${status} ${reason}`).toContain(reason);
    }
  });

  it('a new reason belongs to its own status and to no other', () => {
    for (const [type, owner, reason] of NEW_REASONS) {
      for (const status of ActionStatus.options.filter((candidate) => candidate !== owner)) {
        expect(errorsOf('ActionResult', { index: 0, type, status, reason }), `${status} ${reason}`).toContainEqual({ code: 'invalid_format', path: '/reason', rule: 'I04' });
      }
    }
  });

  it('the release 3 reasons stay', () => {
    expect(STATUS_REASONS.not_run).toEqual(expect.arrayContaining(['after_failure', 'ref_stale', 'covered', 'option_missing', 'tab_missing', 'capture_failed', 'not_sent']));
    expect(STATUS_REASONS.outcome_unknown).toEqual(expect.arrayContaining(['deadline', 'no_response', 'recovery_without_receipt']));
    expect(parseContract('ActionResult', { index: 0, type: 'click', ref: 3, status: 'not_run', reason: 'ref_stale' }).ok).toBe(true);
    expect(parseContract('ActionResult', { index: 0, type: 'click', ref: 3, status: 'outcome_unknown', reason: 'deadline' }).ok).toBe(true);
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

const PAGE_BLOCK = EXAMPLE_B.slice(0, EXAMPLE_B.indexOf('<</PAGE>>') + '<</PAGE>>'.length);

const PAGE_DOC = ((): ObservationDoc => {
  const parsed = parseObservation(PAGE_BLOCK);
  if (!parsed.ok) throw new Error('the page of example B must parse');
  return parsed.value;
})();

/** The [read] blocks that I06 asks for: one for each ok result of an action with a read kind (release 4 spec 7.3). */
const readsOf = (results: ActionResult[]): ObservationDoc['reads'] =>
  results.flatMap((result) => {
    const kind = getBrowserActionContract(result.type).read_kind;
    return result.status === 'ok' && kind !== null ? [{ index: result.index, kind, chars: 2, texts: ['ok'] }] : [];
  });

/** A phone result for `results`, with the [read] blocks and the [last] section that agree with them. I06 then passes, and only the comparison with the call is left. */
const phoneResult = (results: ActionResult[]): StepResult => ({
  ...RESULT_B,
  observation: `${renderObservation({ ...PAGE_DOC, reads: readsOf(results) })}\n${renderLastSection({ kind: 'actions', actions: results.length, took_ms: 240, results: results.map((result) => toObservationResultLine(result)) })}`,
  results,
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

  it('results with a release 4 reason pass for their call, with the matching [last] lines (I05, I06)', () => {
    const unresolved = BrowserStep.parse(step({ type: 'click', selector: 'a.add' }, { type: 'get_text' }));
    expect(validateStepResultForCall(unresolved, phoneResult([
      { index: 0, type: 'click', status: 'not_run', reason: 'selector_none' },
      { index: 1, type: 'get_text', status: 'not_run', reason: 'after_failure' },
    ]))).toEqual([]);
    const thrown = BrowserStep.parse(step({ type: 'click', ref: 3 }, { type: 'execute_js', script: 'throw new Error()' }));
    expect(validateStepResultForCall(thrown, phoneResult([
      { index: 0, type: 'click', ref: 3, status: 'ok' },
      { index: 1, type: 'execute_js', status: 'outcome_unknown', reason: 'script_error' },
    ]))).toEqual([]);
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

// Release 4 spec 6.2 and R13: a result echoes `ref` when its action used the ref form, and `target_id` when
// `navigate` or `new_tab` named a target ID. A selector, a point or a URL form echoes neither field.
type Echo = { ref?: number; target_id?: string };

// [what, the action, what its result echoes]. A ref inside another field (Expect, ref_gone) is not the ref form.
const ECHOES: ReadonlyArray<readonly [string, ActionInput, Echo]> = [
  ['click by ref', { type: 'click', ref: 4 }, { ref: 4 }],
  ['click by selector', { type: 'click', selector: 'a' }, {}],
  ['click by selector and match', { type: 'click', selector: 'a', match: 'ADD' }, {}],
  ['click by point', { type: 'click', x: 120, y: 640 }, {}],
  ['click by selector with an expect that names a ref', { type: 'click', selector: 'a', expect: { kind: 'gone', ref: 8 } }, {}],
  ['input_text by ref', { type: 'input_text', ref: 9, text: '560034' }, { ref: 9 }],
  ['input_text by selector', { type: 'input_text', selector: 'input.pin', text: '560034' }, {}],
  ['select_option by ref', { type: 'select_option', ref: 3, option_text: '2 lb' }, { ref: 3 }],
  ['select_option by point', { type: 'select_option', x: 1, y: 2, option_text: '2 lb' }, {}],
  ['hover by ref', { type: 'hover', ref: 6 }, { ref: 6 }],
  ['hover by selector', { type: 'hover', selector: 'nav a' }, {}],
  ['press_key at a ref', { type: 'press_key', key: 'Enter', ref: 7 }, { ref: 7 }],
  ['press_key at a selector', { type: 'press_key', key: 'Enter', selector: 'input.pin' }, {}],
  ['press_key at no target', { type: 'press_key', key: 'Tab' }, {}],
  ['get_text of a ref', { type: 'get_text', ref: 5 }, { ref: 5 }],
  ['get_text of a selector', { type: 'get_text', selector: 'main' }, {}],
  ['get_text of the page', { type: 'get_text' }, {}],
  ['scroll to a ref', { type: 'scroll', ref: 5 }, { ref: 5 }],
  ['scroll to a selector', { type: 'scroll', selector: 'footer' }, {}],
  ['scroll to a point', { type: 'scroll', x: 0, y: 900 }, {}],
  ['scroll by direction', { type: 'scroll', direction: 'down' }, {}],
  ['wait_for a ref to go', { type: 'wait_for', ref_gone: 7, timeout_ms: 500 }, {}],
  ['navigate by target_id', { type: 'navigate', target_id: 't1' }, { target_id: 't1' }],
  ['navigate by url', { type: 'navigate', url: URL_OK }, {}],
  ['new_tab by target_id', { type: 'new_tab', target_id: 't1' }, { target_id: 't1' }],
  ['new_tab by url', { type: 'new_tab', url: URL_OK }, {}],
  ['new_tab with no target', { type: 'new_tab' }, {}],
  ['go_back', { type: 'go_back' }, {}],
];

describe('echo rule (I04, release 4 spec 6.2)', () => {
  const at = (index: number, field: 'ref' | 'target_id') => [{ code: 'context_mismatch', path: `/results/${index}/${field}`, rule: 'I04' }];
  /**
   * The echoes that differ from the right one, each with the field that the error names: a field that the
   * action never carried (or another value of it), and the right field left out.
   */
  const wrongEchoes = (echo: Echo): Array<readonly [Echo, 'ref' | 'target_id']> => {
    const { ref: _ref, ...withoutRef } = echo;
    const { target_id: _targetId, ...withoutTargetId } = echo;
    const wrong: Array<readonly [Echo, 'ref' | 'target_id']> = [
      [{ ...echo, ref: (echo.ref ?? 0) + 1 }, 'ref'],
      [{ ...echo, target_id: `${echo.target_id ?? ''}x` }, 'target_id'],
    ];
    if (echo.ref !== undefined) wrong.push([withoutRef, 'ref']);
    if (echo.target_id !== undefined) wrong.push([withoutTargetId, 'target_id']);
    return wrong;
  };

  it.each(ECHOES)('actionEcho: %s', (_what, input, echo) => {
    // toStrictEqual: a field that is not echoed is absent, not undefined.
    expect(actionEcho(Action.parse(input))).toStrictEqual(echo);
  });

  // The rows 'click by selector' and 'new_tab by target_id' hold the two basic failures: a ref in the result of a
  // selector call (ref 1 is the first wrong echo), and no target_id in the result of a new_tab by target_id.
  it.each(ECHOES)('validateStepResultForCall: %s', (_what, input, echo) => {
    const call = BrowserStep.parse(step(input));
    const result = (fields: Echo) => phoneResult([{ index: 0, type: input.type, ...fields, status: 'ok' }]);
    expect(validateStepResultForCall(call, result(echo))).toEqual([]);
    for (const [wrong, field] of wrongEchoes(echo)) {
      expect(validateStepResultForCall(call, result(wrong)), JSON.stringify(wrong)).toEqual(at(0, field));
    }
  });

  it.each(ECHOES)('validateServerToolResult: %s', (_what, input, echo) => {
    const call = { name: 'browser_step', input: step(input) };
    const server = (fields: Echo): ServerToolResult => ({
      source: 'server',
      tool_use_id: 'toolu_a',
      cause: 'no_response',
      results: [{ index: 0, type: input.type, ...fields, status: 'outcome_unknown', reason: 'no_response' }],
      note: SERVER_UNKNOWN_NOTE,
      created_at: NOW,
    });
    expect(validateServerToolResult(call, server(echo))).toEqual([]);
    for (const [wrong, field] of wrongEchoes(echo)) {
      expect(validateServerToolResult(call, server(wrong)), JSON.stringify(wrong)).toEqual(at(0, field));
    }
  });

  it('reports each mismatch at the index of its action', () => {
    const call = BrowserStep.parse(step({ type: 'click', ref: 3 }, { type: 'click', selector: 'a' }, { type: 'new_tab', target_id: 't1' }));
    const results: ActionResult[] = [
      { index: 0, type: 'click', ref: 3, status: 'ok' },
      { index: 1, type: 'click', ref: 3, status: 'ok' },
      { index: 2, type: 'new_tab', status: 'ok' },
    ];
    expect(validateStepResultForCall(call, phoneResult(results))).toEqual([...at(1, 'ref'), ...at(2, 'target_id')]);
  });

  it('a golden fixture follows the same rule', () => {
    const golden = (results: unknown[]) => ({
      fixture_id: 'golden-echo',
      contract: 'agent-contracts@1',
      kind: 'step',
      page: { html_path: 'pages/cart.html', source: 'authored', url: 'https://shop.example/cart', viewport: { width: 393, height: 659 }, ref_seed: 6100 },
      observation: PAGE_BLOCK,
      expected_actions: [{ type: 'click', selector: 'a.cart' }, { type: 'navigate', url: 'https://shop.example/cart' }],
      expected_results: results,
    });
    const clicked = { index: 0, type: 'click', status: 'ok' };
    const navigated = { index: 1, type: 'navigate', status: 'ok' };
    expect(parseContract('GoldenFixture', golden([clicked, navigated])).ok).toBe(true);
    expect(errorsOf('GoldenFixture', golden([{ ...clicked, ref: 1 }, navigated]))).toEqual([{ code: 'context_mismatch', path: '/expected_results/0', rule: 'I04' }]);
    expect(errorsOf('GoldenFixture', golden([clicked, { ...navigated, target_id: 't1' }]))).toEqual([{ code: 'context_mismatch', path: '/expected_results/1', rule: 'I04' }]);
  });

  it('a golden action follows I17 and the fetch field rules, as a model action does', () => {
    const golden = (action: unknown) => ({
      fixture_id: 'golden-form',
      contract: 'agent-contracts@1',
      kind: 'step',
      page: { html_path: 'pages/cart.html', source: 'authored', url: 'https://shop.example/cart', viewport: { width: 393, height: 659 }, ref_seed: 6100 },
      observation: PAGE_BLOCK,
      expected_actions: [action],
      expected_results: [{ index: 0, type: (action as { type: string }).type, status: 'ok' }],
    });
    expect(errorsOf('GoldenFixture', golden({ type: 'click', selector: 'a.cart' }))).toEqual([]);
    expect(errorsOf('GoldenFixture', golden({ type: 'click' }))).toEqual([{ code: 'context_mismatch', path: '/expected_actions/0', rule: 'I17' }]);
    expect(errorsOf('GoldenFixture', golden({ type: 'click', x: 5 }))).toEqual([{ code: 'context_mismatch', path: '/expected_actions/0', rule: 'I17' }]);
    expect(errorsOf('GoldenFixture', golden({ type: 'get_text', settle: 'skip' }))).toEqual([{ code: 'context_mismatch', path: '/expected_actions/0/settle', rule: 'I17' }]);
    expect(errorsOf('GoldenFixture', golden({ type: 'fetch', url: 'https://shop.example/v1/cart', body: 'x' }))).toEqual([
      { code: 'context_mismatch', path: '/expected_actions/0/body', rule: 'I17' },
    ]);
    expect(errorsOf('GoldenFixture', golden({ type: 'fetch', url: 'https://shop.example/v1/cart', headers: { Cookie: 'a=b' } }))).toEqual([
      { code: 'invalid_format', path: '/expected_actions/0/headers', rule: 'shape.GoldenFixture.expected_actions.headers' },
    ]);
    // An I17 failure hides no other check: the result still has to echo the ref of its action (I04).
    expect(errorsOf('GoldenFixture', golden({ type: 'click', ref: 1, selector: 'a' }))).toEqual([
      { code: 'context_mismatch', path: '/expected_results/0', rule: 'I04' },
      { code: 'context_mismatch', path: '/expected_actions/0', rule: 'I17' },
    ]);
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
