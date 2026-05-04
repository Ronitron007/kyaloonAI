// TS port of stages/supplement_recomendation/{recomendation_system.py, supplement_chat.py}.
// Plan 3 implements ailment classification + matrix ranking; RAG scoring/justification stubs land here too.

import { AILMENTS, SUPPLEMENTS, UTILITY_ARRAY } from './recommend_data';

export interface RecommendCtx {
  env: Env;
  ai_metadata: Record<string, unknown>;
}

type ChatCompletionLike = {
  response?: string;
  result?: {
    choices?: Array<{ message?: { content?: string | null } }>;
  };
  choices?: Array<{ message?: { content?: string | null } }>;
};

function ailmentIndexes(sublist: readonly string[], mainlist: readonly string[]): number[] {
  const subset = new Set(sublist.map((item) => item.toLowerCase().trim()));
  const out: number[] = [];

  for (let i = 0; i < mainlist.length; i++) {
    if (subset.has(mainlist[i]!)) out.push(i);
  }

  return out;
}

function rootSumScore(rows: number[][]): number {
  if (rows.length === 0) return 0;

  const numCols = rows[0]!.length;
  let total = 0;

  for (let col = 0; col < numCols; col++) {
    let colSum = 0;
    for (const row of rows) {
      colSum += row[col]!;
    }
    total += Math.sqrt(Math.max(colSum, 0));
  }

  return total;
}

function* combinations(pool: readonly number[], k: number): Generator<number[]> {
  if (k === 0) {
    yield [];
    return;
  }

  for (let i = 0; i <= pool.length - k; i++) {
    for (const tail of combinations(pool.slice(i + 1), k - 1)) {
      yield [pool[i]!, ...tail];
    }
  }
}

function bruteForceBestRows(matrix: number[][], n: number): [number[], number] {
  const rowCount = matrix.length;
  if (rowCount < n) {
    return [Array.from({ length: rowCount }, (_unused, i) => i), rootSumScore(matrix)];
  }

  const idxs = Array.from({ length: rowCount }, (_unused, i) => i);
  let bestScore = 0;
  let bestIdx = idxs.slice(0, n);

  for (const combo of combinations(idxs, n)) {
    const subMatrix = combo.map((idx) => matrix[idx]!);
    const score = rootSumScore(subMatrix);
    if (score > bestScore) {
      bestScore = score;
      bestIdx = combo;
    }
  }

  return [bestIdx, bestScore];
}

function numberOrZero(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

export function finalRecs(
  ailmentsSublist: readonly string[],
  supplementScoreOffsets: Record<string, number>,
): [string[], number] {
  const offsets = SUPPLEMENTS.map((supplement) => numberOrZero(supplementScoreOffsets[supplement]));
  const ailmentIdxs = ailmentIndexes(ailmentsSublist, AILMENTS);
  const subMatrix = UTILITY_ARRAY.map((row) => ailmentIdxs.map((idx) => row[idx]!));
  const adjustedMatrix = subMatrix.map((row, i) => [...row, offsets[i]!]);
  const [bestIdxs, score] = bruteForceBestRows(adjustedMatrix, 3);

  return [bestIdxs.map((idx) => SUPPLEMENTS[idx]!), score];
}

const AILMENT_CLASSIFIER_PROMPT = `You are an Ailment classifier.

Given a conversation, extract relevant ailments, issues or problems strictly from this list:
{ALL_AILMENTS}

Return ONLY a JSON array of strings.

About User:
{CONVERSATION}

Return response in the format -

[
  "<ailment_1>",
  "<ailment_2>",
  ...
]`;

function extractCompletionText(resp: ChatCompletionLike): string {
  if (typeof resp.response === 'string') return resp.response;

  const inner = resp.result ?? resp;
  return String(inner.choices?.[0]?.message?.content ?? '');
}

export async function classifyAilments(
  conversation: string,
  ctx: RecommendCtx,
): Promise<string[]> {
  const prompt = AILMENT_CLASSIFIER_PROMPT
    .replace('{ALL_AILMENTS}', JSON.stringify(AILMENTS, null, 2))
    .replace('{CONVERSATION}', conversation);

  const options: AiOptions & { gateway: { id: string; metadata: Record<string, unknown> } } = {
    gateway: {
      id: ctx.env.AI_GATEWAY_ID,
      metadata: { ...ctx.ai_metadata, nested_call: 'classify_ailments' },
    },
  };

  const resp = await ctx.env.AI.run(
    '@cf/moonshotai/kimi-k2.6',
    {
      messages: [{ role: 'user', content: prompt }],
      stream: false,
    },
    options,
  ) as ChatCompletionLike;

  console.log(JSON.stringify({
    event: 'llm_call',
    model: '@cf/moonshotai/kimi-k2.6',
    nested_call: 'classify_ailments',
    ai_gateway_log_id: ctx.env.AI.aiGatewayLogId,
    ...ctx.ai_metadata,
  }));

  const text = extractCompletionText(resp);
  const lastOpen = text.lastIndexOf('[');
  const lastClose = text.lastIndexOf(']');
  if (lastOpen === -1 || lastClose === -1 || lastClose < lastOpen) return [];

  try {
    const parsed = JSON.parse(text.slice(lastOpen, lastClose + 1)) as unknown;
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === 'string')
      : [];
  } catch {
    return [];
  }
}

export async function scoreSupplementsWithRag(
  _conversation: string,
  _ailments: readonly string[],
  _ctx: RecommendCtx,
): Promise<Record<string, number>> {
  return {};
}

export async function buildSupplementJustifications(
  _conversation: string,
  supplements: readonly string[],
  _ctx: RecommendCtx,
): Promise<Record<string, string>> {
  return Object.fromEntries(supplements.map((supplement) => [supplement, '']));
}

export async function recommendCategoriesFromGoals(
  input: { goals_paragraph: string },
  ctx: RecommendCtx,
): Promise<Record<string, string>> {
  const ailments = await classifyAilments(input.goals_paragraph, ctx);
  const offsets = await scoreSupplementsWithRag(input.goals_paragraph, ailments, ctx);
  const [supplements] = finalRecs(ailments, offsets);

  return buildSupplementJustifications(input.goals_paragraph, supplements, ctx);
}
