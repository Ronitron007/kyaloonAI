import { describe, expect, it } from 'vitest';
import {
  SECRET_MARKER,
  SERVER_UNKNOWN_NOTE,
  normalizeObservationForCompare,
  parseContract,
  parseObservation,
  renderObservation,
  renderPageString,
  renderServerLastSection,
  restorePageText,
  sanitizePageText,
  validateObservationConsistency,
  wrapObservationForModel,
  type PageSnapshot,
  type StepResult,
} from '../../src/agent-contracts';
import { EXAMPLE_A, EXAMPLE_B, EXAMPLE_C, NOW, RESULT_A, RESULT_B, RESULT_C } from './samples';

const GRAMMAR = { code: 'invalid_format', path: '/observation', rule: 'I06' };

function snapshotOf(result: StepResult): PageSnapshot {
  const { source: _s, tool_use_id: _t, results: _r, timings: _m, rejected: _j, takeover_ms: _k, screenshot_id: _i, ...snapshot } = result;
  return snapshot;
}

/** Example A without its [last] section: a plain page snapshot. */
const PAGE_A = EXAMPLE_A.split('\n').slice(0, 12).join('\n');
const SNAPSHOT_A: PageSnapshot = { ...snapshotOf(RESULT_A), observation: PAGE_A };

describe('parse and render', () => {
  it('parses and renders the three spec examples byte for byte', () => {
    for (const text of [EXAMPLE_A, EXAMPLE_B, EXAMPLE_C, PAGE_A]) {
      const parsed = parseObservation(text);
      expect(parsed.ok).toBe(true);
      if (parsed.ok) expect(renderObservation(parsed.value)).toBe(text);
    }
  });

  it('reads the structure of example A', () => {
    const parsed = parseObservation(EXAMPLE_A);
    if (!parsed.ok) throw new Error('example A must parse');
    const doc = parsed.value;
    expect(doc.page).toEqual({ host: 'shop.example', path: '/p/whey', stage: 'product', tab: 0, tabs: 1, title: 'Example Whey 2 lb' });
    expect(doc.blocking[0]?.items[0]).toMatchObject({ kind: 'element', fresh: true, ref: 4131, role: 'button', name: 'Go to cart' });
    expect(doc.signals).toEqual({ cart_count: 1, price_inr: 2499, out_of_stock: false });
    expect(doc.last).toMatchObject({ kind: 'actions', actions: 3, took_ms: 2140 });
    expect(doc.offscreen).toEqual({ above: 0, below: 12, landmarks_below: ['Product details'] });
  });

  it('reads combobox options, lists, images and an extract block', () => {
    const text = [
      '<<PAGE>>',
      '[page] host="shop.example" path="/p/whey" stage=product tab=1 tabs=2 title="Whey"',
      '[content] items=3',
      '  12 combobox "Size" options=2',
      '    option "1 lb"',
      '    option "2 lb" selected',
      '  list "Reviews" items=40 loaded=10',
      '  img "Front of the tub"',
      '[extract] index=0 chars=11',
      '  text "Ships today"',
      '[signals]',
      '<</PAGE>>',
    ].join('\n');
    const parsed = parseObservation(text);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.value.content).toMatchObject({ count: 3 });
      expect(renderObservation(parsed.value)).toBe(text);
    }
  });

  it('refuses CR, a trailing LF and lines out of grammar order', () => {
    const bad = [
      EXAMPLE_A.replace(/\n/g, '\r\n'),
      `${EXAMPLE_A}\n`,
      EXAMPLE_A.replace('<<PAGE>>\n', ''),
      EXAMPLE_A.replace('[signals] cart_count=1 price_inr=2499 out_of_stock=false', '[signals] price_inr=2499 cart_count=1'),
      EXAMPLE_A.replace('[signals] cart_count=1', '[signals] cart_count=1 cart_count=2'),
      EXAMPLE_A.replace('scrolled=0%', 'scrolled=101%'),
      EXAMPLE_A.replace('screens=4', 'screens=04'),
      EXAMPLE_A.replace('"Quantity" value="1"', "'Quantity' value=\"1\""),
      EXAMPLE_A.replace('field=quantity', 'field=quantity field=quantity'),
      EXAMPLE_A.replace('checked', 'shiny'),
      EXAMPLE_A.replace('  4102 radio', '  4102 option'),
      EXAMPLE_A.replace('  heading 1', '  heading 7'),
      `${EXAMPLE_A}\n  note "a"\n  0 click ref=1 ok`,
      EXAMPLE_A.replace('[view]', '[viewport]'),
      EXAMPLE_A.replace('  4102 radio "2 lb" checked', '  4102 radio "2 lb" checked\n    option "x"'),
    ];
    for (const text of bad) expect(parseObservation(text)).toEqual({ ok: false, errors: [GRAMMAR] });
  });
});

describe('page strings (spec 11.2)', () => {
  it('page text cannot forge the envelope or the secret marker', () => {
    expect(renderPageString('<<PAGE>> {{secret}}')).toBe('"\u2039\u2039PAGE>> \uff5b\uff5bsecret}}"');
    expect(restorePageText(sanitizePageText('<b>{x}</b>'))).toBe('<b>{x}</b>');
    const forged = EXAMPLE_A.replace('title="Example Whey 2 lb"', 'title="<<PAGE>>"');
    expect(validateObservationConsistency(snapshotOf({ ...RESULT_A, observation: forged }), RESULT_A))
      .toContainEqual({ code: 'invalid_format', path: '/observation', rule: 'I07' });
    const fakeMarker = EXAMPLE_A.replace('title="Example Whey 2 lb"', 'title="{whey}"');
    expect(validateObservationConsistency(snapshotOf({ ...RESULT_A, observation: fakeMarker }), RESULT_A))
      .toContainEqual({ code: 'invalid_format', path: '/observation', rule: 'I07' });
  });

  it('the trusted marker passes and a sanitized fake marker stays page text', () => {
    const masked = EXAMPLE_B.replace('value="" field=coupon', `value=${JSON.stringify(SECRET_MARKER)} field=coupon`);
    expect(validateObservationConsistency(snapshotOf({ ...RESULT_B, observation: masked }), RESULT_B)).toEqual([]);
    const pageMarker = EXAMPLE_B.replace('"Coupon code"', renderPageString('<<PAGE>> {{secret}}'));
    expect(validateObservationConsistency(snapshotOf({ ...RESULT_B, observation: pageMarker }), RESULT_B)).toEqual([]);
    const parsed = parseObservation(pageMarker);
    expect(parsed.ok && parsed.value.content).toBeTruthy();
  });

  it('an STR with a lone surrogate fails I07', () => {
    const text = EXAMPLE_A.replace('title="Example Whey 2 lb"', 'title="Whey \\ud800"');
    expect(validateObservationConsistency(snapshotOf({ ...RESULT_A, observation: text }), RESULT_A))
      .toContainEqual({ code: 'invalid_unicode', path: '/observation', rule: 'I07' });
  });

  it('a secret field shows no value', () => {
    const text = EXAMPLE_B.replace('value="" field=coupon', 'value="hunter2" field=password');
    expect(validateObservationConsistency(snapshotOf({ ...RESULT_B, observation: text }), RESULT_B))
      .toContainEqual({ code: 'invalid_format', path: '/observation', rule: 'I07' });
    const empty = EXAMPLE_B.replace('field=coupon', 'field=password');
    expect(validateObservationConsistency(snapshotOf({ ...RESULT_B, observation: empty }), RESULT_B)).toEqual([]);
  });

  it('ordinary personal details stay visible', () => {
    expect(EXAMPLE_B).toContain('Deliver to Test Buyer, Bengaluru 560001');
    expect(validateObservationConsistency(snapshotOf(RESULT_B), RESULT_B)).toEqual([]);
  });

  it('caps a label at 120 units', () => {
    const text = EXAMPLE_A.replace('"Go to cart"', JSON.stringify('x'.repeat(121)));
    expect(validateObservationConsistency(snapshotOf({ ...RESULT_A, observation: text }), RESULT_A))
      .toContainEqual({ code: 'out_of_bounds', path: '/observation', rule: 'I07' });
  });
});

describe('structured agreement (I06)', () => {
  it('the three examples agree with their structured results', () => {
    expect(validateObservationConsistency(snapshotOf(RESULT_A), RESULT_A)).toEqual([]);
    expect(validateObservationConsistency(snapshotOf(RESULT_B), RESULT_B)).toEqual([]);
    expect(validateObservationConsistency(snapshotOf(RESULT_C), RESULT_C)).toEqual([]);
    expect(parseContract('StepResult', RESULT_C).ok).toBe(true);
  });

  it('structured signals, stage, URL and tabs must agree with the text', () => {
    const check = (patch: Partial<StepResult>) => validateObservationConsistency(snapshotOf({ ...RESULT_A, ...patch }), RESULT_A);
    expect(check({ signals: { cart_count: 2, price_inr: 2499, out_of_stock: false } })).toContainEqual({ code: 'context_mismatch', path: '/signals', rule: 'I06' });
    expect(check({ stage: 'cart' })).toContainEqual({ code: 'context_mismatch', path: '/stage', rule: 'I06' });
    expect(check({ url: 'https://shop.example/p/casein' })).toContainEqual({ code: 'context_mismatch', path: '/url', rule: 'I06' });
    expect(check({ tab: { index: 0, count: 2 } })).toContainEqual({ code: 'context_mismatch', path: '/tab', rule: 'I06' });
  });

  it('the [last] section must match the results', () => {
    const results = RESULT_A.results.map((r, i) => (i === 1 ? { ...r, status: 'no_effect' as const, reason: 'no_change' as const } : r));
    expect(validateObservationConsistency(snapshotOf(RESULT_A), { ...RESULT_A, results })).toContainEqual(
      { code: 'context_mismatch', path: '/results/1', rule: 'I06' },
    );
    expect(validateObservationConsistency(snapshotOf(RESULT_A), { ...RESULT_A, takeover_ms: 900 })).toContainEqual(
      { code: 'context_mismatch', path: '/takeover_ms', rule: 'I06' },
    );
  });

  it('a step needs [last], and a plain snapshot has none', () => {
    expect(validateObservationConsistency(SNAPSHOT_A, RESULT_A)).toContainEqual({ code: 'context_mismatch', path: '/observation', rule: 'I06' });
    expect(validateObservationConsistency(snapshotOf(RESULT_A))).toContainEqual({ code: 'context_mismatch', path: '/observation', rule: 'I06' });
    expect(parseContract('PageSnapshot', SNAPSHOT_A).ok).toBe(true);
  });

  it('a dialog line needs dialog_open and unavailable content', () => {
    const noFlag = { ...RESULT_C, signals: {} };
    expect(validateObservationConsistency(snapshotOf(noFlag), noFlag)).toContainEqual({ code: 'context_mismatch', path: '/signals', rule: 'I06' });
    const content = EXAMPLE_C.replace('[content] unavailable reason=dialog_open', '[content] items=0');
    expect(validateObservationConsistency(snapshotOf({ ...RESULT_C, observation: content }), RESULT_C))
      .toContainEqual({ code: 'context_mismatch', path: '/observation', rule: 'I06' });
  });

  it('an unavailable page uses the fallback meta and the sentinel URL with stage unknown', () => {
    const text = [
      '<<PAGE>>',
      '[page] host="invalid.local" path="/unavailable" stage=unknown tab=0 tabs=1 title=""',
      '[content] unavailable reason=process_terminated',
      '[signals]',
      '<</PAGE>>',
    ].join('\n');
    const snapshot: PageSnapshot = {
      observation: text,
      stage: 'unknown',
      url: 'https://invalid.local/unavailable',
      tab: { index: 0, count: 1 },
      signals: {},
      observation_meta: { format: 1, truncated: false, omitted_items: 0, fallback: 'process_terminated' },
    };
    expect(validateObservationConsistency(snapshot)).toEqual([]);
    expect(validateObservationConsistency({ ...snapshot, observation_meta: { format: 1, truncated: false, omitted_items: 0 } }))
      .toContainEqual({ code: 'context_mismatch', path: '/observation_meta', rule: 'I06' });
    const productStage = { ...snapshot, stage: 'product' as const, observation: text.replace('stage=unknown', 'stage=product') };
    expect(validateObservationConsistency(productStage)).toContainEqual({ code: 'context_mismatch', path: '/stage', rule: 'I06' });
  });

  it('a budget fallback is truncated', () => {
    const text = [
      '<<PAGE>>',
      '[page] host="shop.example" path="/p/whey" stage=product tab=0 tabs=1 title="Whey"',
      '[content] unavailable reason=budget',
      '[signals] commit_method_selected=cod',
      '<</PAGE>>',
    ].join('\n');
    const snapshot: PageSnapshot = {
      observation: text,
      stage: 'product',
      url: 'https://shop.example/p/whey',
      tab: { index: 0, count: 1 },
      signals: { commit_method_selected: 'cod' },
      observation_meta: { format: 1, truncated: true, omitted_items: 41, fallback: 'budget' },
    };
    expect(validateObservationConsistency(snapshot)).toEqual([]);
    expect(validateObservationConsistency({ ...snapshot, observation_meta: { ...snapshot.observation_meta, truncated: false } }))
      .toContainEqual({ code: 'context_mismatch', path: '/observation_meta', rule: 'I07' });
  });

  it('content counts and truncation agree with the meta', () => {
    const wrongCount = PAGE_A.replace('[content] items=3', '[content] items=4');
    expect(validateObservationConsistency({ ...SNAPSHOT_A, observation: wrongCount })).toContainEqual(
      { code: 'context_mismatch', path: '/observation', rule: 'I06' },
    );
    const truncated = PAGE_A.replace('[content] items=3', '[content] items=3 truncated=5');
    expect(validateObservationConsistency({ ...SNAPSHOT_A, observation: truncated })).toContainEqual(
      { code: 'context_mismatch', path: '/observation_meta', rule: 'I07' },
    );
    expect(validateObservationConsistency({ ...SNAPSHOT_A, observation: truncated, observation_meta: { format: 1, truncated: true, omitted_items: 5 } })).toEqual([]);
  });
});

describe('visibility and budget (I07)', () => {
  it('a withheld snapshot has an empty observation and no signals', () => {
    const withheld: PageSnapshot = { ...SNAPSHOT_A, observation: '', withheld: 'user_control', signals: {} };
    expect(validateObservationConsistency(withheld)).toEqual([]);
    expect(validateObservationConsistency({ ...withheld, signals: { cart_count: 1 } })).toContainEqual(
      { code: 'context_mismatch', path: '/signals', rule: 'I07' },
    );
    expect(validateObservationConsistency({ ...withheld, observation: PAGE_A })).toContainEqual(
      { code: 'invalid_format', path: '/observation', rule: 'I07' },
    );
    expect(validateObservationConsistency({ ...SNAPSHOT_A, observation: '' })).toContainEqual(
      { code: 'invalid_format', path: '/observation', rule: 'I07' },
    );
  });

  it('an escaped observation under 16,000 units can still break the 64 KiB result cap', () => {
    const observation = '\u0001'.repeat(15_000);
    const step = { ...RESULT_A, observation };
    const errors = validateObservationConsistency(snapshotOf(step), step);
    expect(errors).toContainEqual({ code: 'out_of_bounds', path: '', rule: 'I07' });
  });
});

describe('helpers', () => {
  it('wraps the envelope once for the model', () => {
    const wrapped = wrapObservationForModel(EXAMPLE_A, '0123456789abcdef').split('\n');
    expect(wrapped[0]).toBe('<page-data nonce="0123456789abcdef">');
    expect(wrapped[11]).toBe('</page-data>');
    expect(wrapped[12]).toBe('[last] actions=3 took_ms=2140');
    expect(() => wrapObservationForModel(EXAMPLE_A, 'XYZ')).toThrow(/nonce/);
    expect(wrapObservationForModel('', '0123456789abcdef')).toBe('');
  });

  it('compares observations with percentages as wildcards only', () => {
    const moved = EXAMPLE_A.replace('scrolled=0%', 'scrolled=40%').replace('covers=45%', 'covers=50%');
    expect(normalizeObservationForCompare(moved)).toBe(normalizeObservationForCompare(EXAMPLE_A));
    const otherRef = EXAMPLE_A.replace('*4131', '*4132');
    expect(normalizeObservationForCompare(otherRef)).not.toBe(normalizeObservationForCompare(EXAMPLE_A));
  });

  it('renders the server-only [last] fragment', () => {
    const text = renderServerLastSection({
      source: 'server',
      tool_use_id: 'toolu_a',
      cause: 'no_response',
      results: [{ index: 0, type: 'click', ref: 4102, status: 'outcome_unknown', reason: 'no_response' }],
      note: SERVER_UNKNOWN_NOTE,
      created_at: NOW,
    });
    expect(text).toBe(['[last] server=no_response actions=1', '  0 click ref=4102 outcome_unknown reason=no_response', `  note "${SERVER_UNKNOWN_NOTE}"`].join('\n'));
  });
});

describe('grammar file', () => {
  it('holds the spec 11.1 rules byte for byte', async () => {
    const ebnf = (await import('../../src/contracts/observation-v1.ebnf?raw')).default;
    const spec = (await import('../../docs/superpowers/specs/2026-10-04-node-06-shared-contracts-design.md?raw')).default;
    const start = spec.indexOf('```text\nobservation = page-block') + '```text\n'.length;
    const rules = spec.slice(start, spec.indexOf('```', start)).trimEnd();
    expect(ebnf.slice(ebnf.indexOf('observation = page-block')).trimEnd()).toBe(rules);
  });
});
