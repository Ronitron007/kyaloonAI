// Parses the model's tool-call arguments. A tool input is always a plain
// object: anything else becomes {}. Location never reaches the parse-error log,
// neither in args_raw nor in the JSON error text, which quotes the input.

import { isLocationTool } from './location';

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function logParseError(name: string, rawArgs: string, error: string): void {
  const hidden = isLocationTool(name);
  console.log(JSON.stringify({
    event: 'tool_args_parse_error',
    tool: name,
    args_raw: hidden ? '[redacted]' : rawArgs,
    error: hidden ? '[redacted]' : error,
  }));
}

export function parseToolArguments(name: string, rawArgs: string): object {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawArgs);
  } catch (err) {
    logParseError(name, rawArgs, err instanceof Error ? err.message : String(err));
    return {};
  }
  if (isPlainObject(parsed)) return parsed;
  logParseError(name, rawArgs, 'arguments are not a JSON object');
  return {};
}
