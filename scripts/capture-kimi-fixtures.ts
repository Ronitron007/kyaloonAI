// Captures real Kimi K2.6 wire fixtures via the Workers AI REST API.
// Requires wrangler-cached OAuth: ~/Library/Preferences/.wrangler/config/default.toml
// Run: pnpm capture-fixtures <accountId>

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { resolve } from 'node:path';

const TOKEN_PATH = resolve(homedir(), 'Library/Preferences/.wrangler/config/default.toml');
const FIXTURES_DIR = resolve(process.cwd(), 'tests/fixtures/kimi');

function readToken(): string {
  const text = readFileSync(TOKEN_PATH, 'utf8');
  const match = text.match(/oauth_token = "([^"]+)"/);
  if (!match) throw new Error('oauth_token not found in wrangler config');
  return match[1]!;
}

const TOOLS = [{
  type: 'function',
  function: {
    name: 'search_products',
    description: 'Search products by category and price.',
    parameters: {
      type: 'object',
      properties: {
        category: { type: 'string', enum: ['creatine', 'magnesium', 'collagen'] },
        max_price: { type: 'number', minimum: 0 },
        limit: { type: 'integer', minimum: 1, maximum: 20 },
      },
      required: ['category'],
    },
  },
}];

type CaptureBody = {
  messages: Array<{ role: 'system' | 'user'; content: string }>;
  tools?: typeof TOOLS;
};

async function captureNonStreaming(
  accountId: string,
  token: string,
  body: CaptureBody,
  outFile: string,
): Promise<void> {
  const url = `https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/run/@cf/moonshotai/kimi-k2.6`;
  const resp = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ ...body, stream: false }),
  });
  const text = await resp.text();
  if (!resp.ok) {
    throw new Error(`Cloudflare API returned ${resp.status} for ${outFile}: ${text}`);
  }
  const json = JSON.parse(text) as unknown;
  writeFileSync(resolve(FIXTURES_DIR, outFile), JSON.stringify(json, null, 2));
  console.log(`captured ${outFile} (${resp.status})`);
}

async function captureStreaming(
  accountId: string,
  token: string,
  body: CaptureBody,
  outFile: string,
): Promise<void> {
  const url = `https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/run/@cf/moonshotai/kimi-k2.6`;
  const resp = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ ...body, stream: true }),
  });
  const text = await resp.text();
  if (!resp.ok) {
    throw new Error(`Cloudflare API returned ${resp.status} for ${outFile}: ${text}`);
  }
  writeFileSync(resolve(FIXTURES_DIR, outFile), text);
  console.log(`captured ${outFile} (${resp.status})`);
}

async function main(): Promise<void> {
  const accountId = process.argv[2];
  if (!accountId) throw new Error('Usage: pnpm capture-fixtures <accountId>');

  mkdirSync(FIXTURES_DIR, { recursive: true });
  const token = readToken();

  const textBody: CaptureBody = {
    messages: [
      { role: 'system', content: 'You are concise.' },
      { role: 'user', content: 'Say hello world exactly.' },
    ],
  };

  await captureNonStreaming(accountId, token, textBody, 'text_only.json');
  await captureStreaming(accountId, token, {
    messages: [
      { role: 'system', content: 'You are concise.' },
      { role: 'user', content: 'Count from 1 to 5.' },
    ],
  }, 'text_streamed.jsonl');

  const toolBody: CaptureBody = {
    messages: [
      {
        role: 'system',
        content: 'You are a product assistant. When the user asks for products, call search_products. Do not respond with text - just call the tool.',
      },
      { role: 'user', content: 'Find me creatine products under $30, limit 5.' },
    ],
    tools: TOOLS,
  };

  await captureNonStreaming(accountId, token, toolBody, 'tool_call.json');
  await captureStreaming(accountId, token, toolBody, 'tool_call_streamed.jsonl');

  console.log('all fixtures captured to', FIXTURES_DIR);
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
