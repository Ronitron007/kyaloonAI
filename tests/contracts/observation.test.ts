import { describe, expect, it } from 'vitest';
import {
  BROWSER_ACTION_CONTRACTS,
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
  toObservationResultLine,
  validateObservationConsistency,
  validateStepResultForCall,
  wrapObservationForModel,
  type ActionResult,
  type ObservationDoc,
  type ObservationLast,
  type PageSnapshot,
  type StepResult,
} from '../../src/agent-contracts';
import invariantsFile from '../../src/contracts/invariants.json';
import { CALL_D, EXAMPLE_A, EXAMPLE_B, EXAMPLE_C, EXAMPLE_D, NOW, RESULT_A, RESULT_B, RESULT_C, RESULT_D } from './samples';

const GRAMMAR = { code: 'invalid_format', path: '/observation', rule: 'I06' };

function snapshotOf(result: StepResult): PageSnapshot {
  const { source: _s, tool_use_id: _t, results: _r, timings: _m, rejected: _j, takeover_ms: _k, screenshot_id: _i, ...snapshot } = result;
  return snapshot;
}

function docOf(text: string): ObservationDoc {
  const parsed = parseObservation(text);
  if (!parsed.ok) throw new Error('the observation must parse');
  return parsed.value;
}

/** Example A without its [last] section: a plain page snapshot. */
const PAGE_A = EXAMPLE_A.split('\n').slice(0, 12).join('\n');
const SNAPSHOT_A: PageSnapshot = { ...snapshotOf(RESULT_A), observation: PAGE_A };

// Read blocks (release 4 spec 7): the block and the line of example D, the errors that the tests expect, and a step builder.
const READ_HEADER = '[read] index=1 kind=text chars=43';
const READ_LINE = '  text "Protein 24 g. Carbohydrates 3 g. Sugar 1 g."';

const MISMATCH = { code: 'context_mismatch', path: '/observation', rule: 'I06' };
const OVER_BUDGET = { code: 'out_of_bounds', path: '/observation', rule: 'I07' };
const BAD_STRING = { code: 'invalid_format', path: '/observation', rule: 'I07' };

type ObservationRead = ObservationDoc['reads'][number];
const READ_D: ObservationRead = { index: 1, kind: 'text', chars: 43, texts: ['Protein 24 g. Carbohydrates 3 g. Sugar 1 g.'] };
const SCROLL_OK: ActionResult = { index: 0, type: 'scroll', status: 'ok' };
const TEXT_OK: ActionResult = { index: 1, type: 'get_text', status: 'ok' };

/** A block whose chars equal the units of its lines. */
const block = (index: number, kind: ObservationRead['kind'], texts: string[]): ObservationRead => ({
  index,
  kind,
  chars: texts.reduce((sum, value) => sum + value.length, 0),
  texts,
});

/** A text line of a cookies block in the form of spec 7.2. */
const COOKIE_LINE = 'session_id domain=blinkit.com bytes=36 http_only=true secure=true';

/** Example D with other results and read blocks. Its [last] section follows the results. */
function stepOf(results: ActionResult[], reads: ObservationRead[]): StepResult {
  const last: ObservationLast = { kind: 'actions', actions: results.length, took_ms: 640, results: results.map((result) => toObservationResultLine(result)) };
  return { ...RESULT_D, results, observation: renderObservation({ ...docOf(EXAMPLE_D), reads, last }) };
}

const check = (step: StepResult) => validateObservationConsistency(snapshotOf(step), step);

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

  it('reads combobox options, lists, images and a read block', () => {
    const text = [
      '<<PAGE>>',
      '[page] host="shop.example" path="/p/whey" stage=product tab=1 tabs=2 title="Whey"',
      '[content] items=3',
      '  12 combobox "Size" options=2',
      '    option "1 lb"',
      '    option "2 lb" selected',
      '  list "Reviews" items=40 loaded=10',
      '  img "Front of the tub"',
      '[read] index=0 kind=extract chars=11',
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

describe('read blocks: parse and render (release 4 spec 7.1)', () => {
  it('round-trips the spec 7.4 example', () => {
    const parsed = parseObservation(EXAMPLE_D);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect(renderObservation(parsed.value)).toBe(EXAMPLE_D);
  });

  it('example D is the text of the spec 7.4 example, byte for byte', async () => {
    const spec = (await import('../../docs/superpowers/specs/2026-10-10-contract-release-4-design.md?raw')).default;
    const start = spec.indexOf('```text\n', spec.indexOf('### 7.4')) + '```text\n'.length;
    expect(spec.slice(start, spec.indexOf('```', start)).trimEnd()).toBe(EXAMPLE_D);
  });

  it('reads the block of the spec 7.4 example, and no block as an empty list', () => {
    expect(docOf(EXAMPLE_D).reads).toStrictEqual([{ index: 1, kind: 'text', chars: 43, texts: ['Protein 24 g. Carbohydrates 3 g. Sugar 1 g.'] }]);
    expect(docOf(EXAMPLE_A).reads).toStrictEqual([]);
  });

  it('round-trips four blocks in index order, with escaped quotes, a cut count and an empty block', () => {
    const text = [
      '<<PAGE>>',
      '[page] host="shop.example" path="/p/whey" stage=product tab=0 tabs=1 title="Whey"',
      '[content] items=0',
      '[read] index=0 kind=elements chars=18',
      '  text "button \\"Add\\" ref=3"',
      '[read] index=1 kind=script chars=0',
      '[read] index=2 kind=fetch chars=34 truncated=1200',
      '  text "status=200 type=text/html bytes=64"',
      '[read] index=3 kind=location chars=35',
      '  text "lat=12.972 lon=77.594 accuracy_m=65"',
      '[signals]',
      '<</PAGE>>',
    ].join('\n');
    const doc = docOf(text);
    expect(doc.reads).toStrictEqual([
      { index: 0, kind: 'elements', chars: 18, texts: ['button "Add" ref=3'] },
      { index: 1, kind: 'script', chars: 0, texts: [] },
      { index: 2, kind: 'fetch', chars: 34, truncated: 1200, texts: ['status=200 type=text/html bytes=64'] },
      { index: 3, kind: 'location', chars: 35, texts: ['lat=12.972 lon=77.594 accuracy_m=65'] },
    ]);
    expect(renderObservation(doc)).toBe(text);
  });

  it('reads every kind of spec 7.2', () => {
    const kinds = ['extract', 'text', 'readable', 'elements', 'page_info', 'collect', 'script', 'fetch', 'cookies', 'tabs', 'location'];
    for (const kind of kinds) {
      expect(docOf(EXAMPLE_D.replace(READ_HEADER, `[read] index=1 kind=${kind} chars=43`)).reads[0]?.kind).toBe(kind);
    }
  });

  it('keeps the indexes of the blocks, so a block may skip an index', () => {
    const doc = docOf(EXAMPLE_D.replace(READ_LINE, `${READ_LINE}\n[read] index=3 kind=readable chars=0`));
    expect(doc.reads.map((read) => read.index)).toEqual([1, 3]);
  });

  it('refuses a read block out of grammar', () => {
    const signals = '[signals] cart_count=0 price_inr=2499';
    const bad = [
      EXAMPLE_D.replace(READ_HEADER, '[read] index=1 kind=text'),
      EXAMPLE_D.replace(READ_HEADER, '[read] index=1 chars=43 kind=text'),
      EXAMPLE_D.replace(READ_HEADER, '[read] index=1 kind=html chars=43'),
      EXAMPLE_D.replace(READ_HEADER, '[read] index=4 kind=text chars=43'),
      EXAMPLE_D.replace(READ_HEADER, '[read] index=01 kind=text chars=43'),
      EXAMPLE_D.replace(READ_HEADER, '[read]  index=1 kind=text chars=43'),
      // No cut is written as no truncated field, as in [content].
      EXAMPLE_D.replace(READ_HEADER, `${READ_HEADER} truncated=0`),
      EXAMPLE_D.replace(READ_HEADER, `${READ_HEADER} truncated`),
      EXAMPLE_D.replace(READ_LINE, '    text "x"'),
      EXAMPLE_D.replace(READ_LINE, '  line "x"'),
      EXAMPLE_D.replace(READ_LINE, '  text Protein'),
      EXAMPLE_D.replace(READ_LINE, `${READ_LINE} x`),
      // The indexes must rise strictly.
      EXAMPLE_D.replace(READ_LINE, `${READ_LINE}\n[read] index=1 kind=readable chars=0`),
      EXAMPLE_D.replace(READ_HEADER, `[read] index=2 kind=readable chars=0\n${READ_HEADER}`),
      // The blocks sit between [frames] and [signals].
      EXAMPLE_D.replace(`${READ_HEADER}\n${READ_LINE}\n${signals}`, `${signals}\n${READ_HEADER}\n${READ_LINE}`),
      EXAMPLE_D.replace(`[offscreen] above=8 below=6\n${READ_HEADER}\n${READ_LINE}`, `${READ_HEADER}\n${READ_LINE}\n[offscreen] above=8 below=6`),
    ];
    for (const text of bad) {
      expect(text).not.toBe(EXAMPLE_D);
      expect(parseObservation(text), text).toEqual({ ok: false, errors: [GRAMMAR] });
    }
  });

  it('rejects the old [extract] block', () => {
    const old = EXAMPLE_D.replace(READ_HEADER, '[extract] index=0 chars=3').replace(READ_LINE, '  text "abc"');
    expect(parseObservation(old)).toEqual({ ok: false, errors: [GRAMMAR] });
    expect(validateObservationConsistency(snapshotOf({ ...RESULT_D, observation: old }), RESULT_D)).toEqual([GRAMMAR]);
  });
});

describe('read blocks against the step (I06)', () => {
  it('example D agrees with its call, its results and its block', () => {
    expect(check(RESULT_D)).toEqual([]);
    expect(parseContract('StepResult', RESULT_D).ok).toBe(true);
    expect(validateStepResultForCall(CALL_D, RESULT_D)).toEqual([]);
  });

  it('an ok read needs its block', () => {
    expect(check(stepOf([SCROLL_OK, TEXT_OK], []))).toEqual([MISMATCH]);
  });

  it('the block has the index of the read, not the index of another action', () => {
    expect(check(stepOf([SCROLL_OK, TEXT_OK], [{ ...READ_D, index: 0 }]))).toEqual([MISMATCH]);
  });

  it('the block has the read kind of its action', () => {
    expect(check(stepOf([SCROLL_OK, TEXT_OK], [{ ...READ_D, kind: 'readable' }]))).toEqual([MISMATCH]);
  });

  it('an action that makes no block gets none', () => {
    const forScroll: ObservationRead = { index: 0, kind: 'text', chars: 0, texts: [] };
    expect(check(stepOf([SCROLL_OK, TEXT_OK], [forScroll, READ_D]))).toEqual([MISMATCH]);
  });

  it.each([
    ['timeout', { index: 1, type: 'get_text', status: 'timeout', reason: 'deadline' }],
    ['not_run', { index: 1, type: 'get_text', status: 'not_run', reason: 'selector_none' }],
  ] as const)('a read with status %s has no block, and any block fails', (_status, unfinished) => {
    const results: ActionResult[] = [SCROLL_OK, unfinished];
    expect(check(stepOf(results, []))).toEqual([]);
    expect(check(stepOf(results, [READ_D]))).toEqual([MISMATCH]);
    expect(check(stepOf(results, [{ ...READ_D, index: 0 }]))).toEqual([MISMATCH]);
  });

  it('every action of the registry gets a block of its read kind, and screenshot and the other actions get none', () => {
    for (const { type, read_kind } of BROWSER_ACTION_CONTRACTS) {
      const results: ActionResult[] = [{ index: 0, type, status: 'ok' }];
      // A cookies block holds cookie lines only (R8). Any other kind holds free text.
      const blockOf = (kind: ObservationRead['kind']): ObservationRead => block(0, kind, [kind === 'cookies' ? COOKIE_LINE : 'ok']);
      if (read_kind === null) {
        expect(check(stepOf(results, [])), type).toEqual([]);
        expect(check(stepOf(results, [blockOf('text')])), type).toEqual([MISMATCH]);
      } else {
        expect(check(stepOf(results, [blockOf(read_kind)])), type).toEqual([]);
        expect(check(stepOf(results, [])), type).toEqual([MISMATCH]);
        expect(check(stepOf(results, [blockOf(read_kind === 'text' ? 'readable' : 'text')])), type).toEqual([MISMATCH]);
      }
    }
  });

  it('a rejected step has no block', () => {
    const rejected = (reads: ObservationRead[]): StepResult => ({
      ...RESULT_D,
      results: [],
      rejected: { reason: 'invalid_call' },
      observation: renderObservation({ ...docOf(EXAMPLE_D), reads, last: { kind: 'rejected', reason: 'invalid_call', results: [] } }),
    });
    expect(check(rejected([]))).toEqual([]);
    expect(check(rejected([READ_D]))).toEqual([MISMATCH]);
  });

  it('a withheld step result needs no block for an ok read: user control withholds all page data', () => {
    // The phone ran the scroll and the get_text, then the user took control. The page and the read text are both withheld.
    const withheld: StepResult = { ...RESULT_D, observation: '', withheld: 'user_control', signals: {} };
    expect(withheld.results.map((result) => [result.type, result.status])).toEqual([['scroll', 'ok'], ['get_text', 'ok']]);
    expect(check(withheld)).toEqual([]);
    expect(parseContract('StepResult', withheld).ok).toBe(true);
    expect(validateStepResultForCall(CALL_D, withheld)).toEqual([]);
    // The withheld flag is what excuses the missing block: the same empty observation without it is not a page.
    const { withheld: _withheld, ...unflagged } = withheld;
    expect(check(unflagged)).toEqual([BAD_STRING]);
  });

  it('a plain snapshot has no block (a native step reply has its own rule, native.test.ts)', () => {
    const page = EXAMPLE_D.split('\n').slice(0, 11).join('\n');
    const withBlock: PageSnapshot = { ...snapshotOf(RESULT_D), observation: page };
    expect(validateObservationConsistency(withBlock)).toEqual([MISMATCH]);
    expect(parseContract('PageSnapshot', withBlock).ok).toBe(false);
    const withoutBlock: PageSnapshot = { ...withBlock, observation: page.replace(`${READ_HEADER}\n${READ_LINE}\n`, '') };
    expect(withoutBlock.observation).not.toBe(page);
    expect(validateObservationConsistency(withoutBlock)).toEqual([]);
    expect(parseContract('PageSnapshot', withoutBlock).ok).toBe(true);
  });

  it('the I06 text states the step reply rule, the plain snapshot rule and the floor of truncated (R-S, R-U)', () => {
    const i06 = invariantsFile.invariants.find((entry) => entry.id === 'I06')?.description ?? '';
    expect(i06).not.toContain('A snapshot that is not a step result has no [read] block.');
    expect(i06).toContain('The page of a native StepReply follows the same [read] rule against the results of the reply, and has no [last] section.');
    expect(i06).toContain('A plain snapshot (observe, load_url and every other PageSnapshot) has no [read] block and no [last] section.');
    expect(i06).toContain('A truncated field, when present, is at least 1.');
  });
});

describe('read budgets and strings (I07, release 4 spec 7.3)', () => {
  const TEXT_AND_READABLE: ActionResult[] = [
    { index: 0, type: 'get_text', status: 'ok' },
    { index: 1, type: 'get_readable', status: 'ok' },
  ];

  /** The lines of one block: `units` units of text, in lines of at most 300 units. */
  const lines = (units: number): string[] => Array.from({ length: Math.ceil(units / 300) }, (_, i) => 'x'.repeat(Math.min(300, units - i * 300)));
  /** The get_text of example D, holding `texts`. */
  const oneRead = (texts: string[]) => check(stepOf([SCROLL_OK, TEXT_OK], [block(1, 'text', texts)]));
  /** A get_text and a get_readable, holding `first` and `second` units. */
  const twoReads = (first: number, second: number) => check(stepOf(TEXT_AND_READABLE, [block(0, 'text', lines(first)), block(1, 'readable', lines(second))]));

  it('a text line holds at most 300 units', () => {
    expect(oneRead(['x'.repeat(300)])).toEqual([]);
    expect(oneRead(['x'.repeat(301)])).toEqual([OVER_BUDGET]);
  });

  it('a block holds at most 6,000 units', () => {
    expect(oneRead(lines(6000))).toEqual([]);
    expect(oneRead(lines(6001))).toEqual([OVER_BUDGET]);
  });

  it('all blocks hold at most 8,000 units', () => {
    expect(twoReads(4000, 4000)).toEqual([]);
    expect(twoReads(4000, 4001)).toEqual([OVER_BUDGET]);
  });

  it('the budgets count the lines, not the chars field', () => {
    // A block that writes a low chars still breaks I07. I06 reports its chars as well.
    const liar = (index: number, kind: ObservationRead['kind'], units: number): ObservationRead => ({ ...block(index, kind, lines(units)), chars: 10 });
    expect(check(stepOf([SCROLL_OK, TEXT_OK], [liar(1, 'text', 6001)]))).toEqual([MISMATCH, OVER_BUDGET]);
    expect(check(stepOf(TEXT_AND_READABLE, [liar(0, 'text', 4000), liar(1, 'readable', 4001)]))).toEqual([MISMATCH, OVER_BUDGET]);
  });

  it('a unit is a UTF-16 code unit of the decoded text, not a character of the escaped line', () => {
    expect(oneRead(['\u{1F600}'.repeat(150)])).toEqual([]);
    expect(oneRead(['\u{1F600}'.repeat(151)])).toEqual([OVER_BUDGET]);
    expect(oneRead(['"'.repeat(300)])).toEqual([]);
  });

  it('chars is the sum of the units of the text lines (I06)', () => {
    const read = block(1, 'text', ['Protein 24 g.', 'Sugar 1 g.']);
    expect(read.chars).toBe(23);
    const withChars = (chars: number) => check(stepOf([SCROLL_OK, TEXT_OK], [{ ...read, chars }]));
    expect(withChars(23)).toEqual([]);
    expect(withChars(22)).toEqual([MISMATCH]);
    expect(withChars(24)).toEqual([MISMATCH]);
    expect(check(stepOf([SCROLL_OK, TEXT_OK], [block(1, 'text', [])]))).toEqual([]);
    expect(check(stepOf([SCROLL_OK, TEXT_OK], [block(1, 'text', [''])]))).toEqual([]);
    expect(check(stepOf([SCROLL_OK, TEXT_OK], [{ index: 1, kind: 'text', chars: 1, texts: [] }]))).toEqual([MISMATCH]);
  });

  it('a cut count does not change chars', () => {
    const cut: ObservationRead = { ...block(1, 'text', ['Protein 24 g.']), truncated: 500 };
    expect(check(stepOf([SCROLL_OK, TEXT_OK], [cut]))).toEqual([]);
  });

  it('read text follows the string rules of spec 11.2', () => {
    const textOf = (value: string) => check(stepOf([SCROLL_OK, TEXT_OK], [block(1, 'text', [value])]));
    expect(textOf(`Card ${SECRET_MARKER}`)).toEqual([]);
    expect(textOf('<b>bold</b>')).toEqual([BAD_STRING]);
    expect(textOf('{secret}')).toEqual([BAD_STRING]);
    expect(textOf('Whey \ud800')).toEqual([{ code: 'invalid_unicode', path: '/observation', rule: 'I07' }]);
  });
});

// Release 4 spec 7.2, 7.3 and R8: a cookie value never reaches the model. A cookies line has one fixed form, and
// the form has no field for a value.
describe('cookies read blocks (I06, R8)', () => {
  const GET_COOKIES: ActionResult = { index: 0, type: 'get_cookies', status: 'ok' };
  /** A get_cookies step whose block holds `texts`. chars follows the lines, so only the line form can fail. */
  const cookies = (...texts: string[]) => check(stepOf([GET_COOKIES], [block(0, 'cookies', texts)]));
  const LAT = 'gr_1_lat domain=www.blinkit.com bytes=6 http_only=false secure=false';

  it('lines in the form of spec 7.2 pass, and so does a block with no cookie', () => {
    expect(cookies(COOKIE_LINE)).toEqual([]);
    expect(cookies(COOKIE_LINE, LAT)).toEqual([]);
    expect(cookies()).toEqual([]);
    expect(parseContract('StepResult', stepOf([GET_COOKIES], [block(0, 'cookies', [COOKIE_LINE, LAT])])).ok).toBe(true);
  });

  it('a line with a value fails', () => {
    expect(cookies(`${COOKIE_LINE} value=abc`)).toEqual([MISMATCH]);
    expect(cookies('session_id domain=blinkit.com bytes=36 value=abc http_only=true secure=true')).toEqual([MISMATCH]);
    expect(cookies('session_id=abc domain=blinkit.com bytes=36 http_only=true secure=true')).toEqual([MISMATCH]);
    expect(cookies('session_id value=abc domain=blinkit.com bytes=36 http_only=true secure=true')).toEqual([MISMATCH]);
    expect(cookies('abc')).toEqual([MISMATCH]);
  });

  it('a line with an extra field, a missing field or fields in another order fails', () => {
    expect(cookies(`${COOKIE_LINE} path=/`)).toEqual([MISMATCH]);
    expect(cookies(`${COOKIE_LINE} extra`)).toEqual([MISMATCH]);
    expect(cookies('session_id domain=blinkit.com bytes=36 http_only=true')).toEqual([MISMATCH]);
    expect(cookies('session_id bytes=36 http_only=true secure=true')).toEqual([MISMATCH]);
    expect(cookies('session_id domain=blinkit.com bytes=36 secure=true http_only=true')).toEqual([MISMATCH]);
    expect(cookies('session_id bytes=36 domain=blinkit.com http_only=true secure=true')).toEqual([MISMATCH]);
    expect(cookies('domain=blinkit.com bytes=36 http_only=true secure=true')).toEqual([MISMATCH]);
    expect(cookies(`${COOKIE_LINE} `)).toEqual([MISMATCH]);
    expect(cookies('')).toEqual([MISMATCH]);
  });

  it('one bad line among good lines fails the block', () => {
    expect(cookies(COOKIE_LINE, `${LAT} value=28.45`)).toEqual([MISMATCH]);
    expect(cookies(`${COOKIE_LINE} value=abc`, LAT)).toEqual([MISMATCH]);
  });

  it('bytes is an integer without leading zeros, and each flag is true or false', () => {
    const line = (bytes: string, httpOnly = 'true', secure = 'true') => `session_id domain=blinkit.com bytes=${bytes} http_only=${httpOnly} secure=${secure}`;
    for (const bytes of ['0', '1', '4096']) expect(cookies(line(bytes)), bytes).toEqual([]);
    for (const bytes of ['', '-1', '01', '3.5', 'abc', '1e3', '0x10', ' 3']) expect(cookies(line(bytes)), bytes).toEqual([MISMATCH]);
    for (const flag of ['', 'yes', '1', 'True', 'TRUE', 'null']) {
      expect(cookies(line('3', flag)), flag).toEqual([MISMATCH]);
      expect(cookies(line('3', 'true', flag)), flag).toEqual([MISMATCH]);
    }
  });

  it('the host is a Hostname', () => {
    const line = (host: string) => `session_id domain=${host} bytes=36 http_only=true secure=true`;
    for (const host of ['blinkit.com', 'www.blinkit.com', 'xn--80ak6aa92e.com']) expect(cookies(line(host)), host).toEqual([]);
    for (const host of ['', 'Blinkit.com', 'blinkit', 'localhost', '203.0.113.5', 'blinkit.com:443', 'https://blinkit.com', 'blinkit.com/', '*.blinkit.com', 'blinkit.com;']) {
      expect(cookies(line(host)), host).toEqual([MISMATCH]);
    }
  });

  // Ruling R-Q: WebKit writes a domain cookie with a leading dot, and the dot means "a domain cookie, not a host-only cookie".
  it('the host may start with one dot, which marks a domain cookie (R-Q)', () => {
    const line = (host: string) => `session_id domain=${host} bytes=12 http_only=true secure=true`;
    for (const host of ['.blinkit.com', '.www.blinkit.com', '.xn--80ak6aa92e.com']) expect(cookies(line(host)), host).toEqual([]);
    // A domain cookie and a host-only cookie sit in one block.
    expect(cookies(line('.blinkit.com'), COOKIE_LINE)).toEqual([]);
    // A second dot, a dot alone and a dot before something that is not a Hostname still fail.
    for (const host of ['..blinkit.com', '.', '..', '.com', '.localhost', '.Blinkit.com', '.203.0.113.5', '.blinkit.com.', '.blinkit.com:443', '. blinkit.com', '*.blinkit.com']) {
      expect(cookies(line(host)), host).toEqual([MISMATCH]);
    }
  });

  it('the name follows the cookie name rule of set_cookies: 1..128 units, no control character, no = and no ;', () => {
    const line = (name: string) => `${name} domain=blinkit.com bytes=36 http_only=true secure=true`;
    for (const name of ['a', 'x'.repeat(128), 'gr_1_lat', 'café', 'a b', 'domain']) expect(cookies(line(name)), name).toEqual([]);
    for (const name of ['', 'x'.repeat(129), 'a=b', 'a;b', 'a\nb', 'a\rb', 'a\tb', 'a\u0000b', 'a\u007fb', 'a\u0085b', 'a\u009fb']) {
      expect(cookies(line(name)), JSON.stringify(name)).toEqual([MISMATCH]);
    }
    // The name of the set_cookies action and the name of a cookies line follow one rule.
    for (const name of ['a', 'x'.repeat(128), 'a b', 'a=b', 'a;b', 'a\nb', 'a\u0085b', '', 'x'.repeat(129)]) {
      const accepted = parseContract('Action', { type: 'set_cookies', cookies: [{ name, value: 'v' }] }).ok;
      expect(cookies(line(name)).length === 0, JSON.stringify(name)).toBe(accepted);
    }
  });

  it('only a cookies block has this form: another kind keeps free text', () => {
    const results: ActionResult[] = [{ index: 0, type: 'extract', status: 'ok' }];
    expect(check(stepOf(results, [block(0, 'extract', [`${COOKIE_LINE} value=abc`])]))).toEqual([]);
    expect(check(stepOf(results, [block(0, 'extract', ['abc'])]))).toEqual([]);
  });
});

describe('observation_meta format (release 4 spec 7, R15)', () => {
  it('is the literal 2', () => {
    expect(parseContract('ObservationMeta', { format: 2, truncated: false, omitted_items: 0 }).ok).toBe(true);
    expect(parseContract('ObservationMeta', { format: 1, truncated: false, omitted_items: 0 })).toEqual({
      ok: false,
      errors: [{ code: 'invalid_format', path: '/format', rule: 'shape.ObservationMeta.format' }],
    });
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
      observation_meta: { format: 2, truncated: false, omitted_items: 0, fallback: 'process_terminated' },
    };
    expect(validateObservationConsistency(snapshot)).toEqual([]);
    expect(validateObservationConsistency({ ...snapshot, observation_meta: { format: 2, truncated: false, omitted_items: 0 } }))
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
      observation_meta: { format: 2, truncated: true, omitted_items: 41, fallback: 'budget' },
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
    expect(validateObservationConsistency({ ...SNAPSHOT_A, observation: truncated, observation_meta: { format: 2, truncated: true, omitted_items: 5 } })).toEqual([]);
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
  /** The rules of the code block that starts with `first`. */
  const rulesOf = (spec: string, first: string): string => {
    const start = spec.indexOf(`\`\`\`text\n${first}`) + '```text\n'.length;
    return spec.slice(start, spec.indexOf('```', start)).trimEnd();
  };
  /** One rule, from its name to its end mark. */
  const ruleOf = (rules: string, name: string): string => {
    const rule = new RegExp(`^${name} = [^;]*;`, 'm').exec(rules)?.[0];
    if (rule === undefined) throw new Error(`no rule ${name}`);
    return rule;
  };

  it('holds the spec 11.1 rules with the three rules of release 4 spec 7.1, byte for byte', async () => {
    const ebnf = (await import('../../src/contracts/observation-v2.ebnf?raw')).default;
    const node06 = rulesOf((await import('../../docs/superpowers/specs/2026-10-04-node-06-shared-contracts-design.md?raw')).default, 'observation = page-block');
    const release4 = rulesOf((await import('../../docs/superpowers/specs/2026-10-10-contract-release-4-design.md?raw')).default, 'page-block = ');
    // Format 2 changes page-block, and the extract-block gives way to the read-block and the READKIND that it names.
    const expected = node06
      .replace(ruleOf(node06, 'page-block'), () => ruleOf(release4, 'page-block'))
      .replace(ruleOf(node06, 'extract-block'), () => `${ruleOf(release4, 'read-block')}\n${ruleOf(release4, 'READKIND')}`);
    expect(ebnf.slice(ebnf.indexOf('observation = page-block')).trimEnd()).toBe(expected);
  });

  it('lists the read kinds of the registry in READKIND', async () => {
    const ebnf = (await import('../../src/contracts/observation-v2.ebnf?raw')).default;
    const listed = [...ruleOf(ebnf, 'READKIND').matchAll(/"([a-z_]+)"/g)].map((match) => match[1]);
    const registry = BROWSER_ACTION_CONTRACTS.flatMap((contract) => (contract.read_kind === null ? [] : [contract.read_kind]));
    expect(listed.sort()).toEqual([...registry].sort());
  });
});
