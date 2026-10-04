// Parses the model's tool-call arguments. Nothing about the text is logged (node 07 spec 13).

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function parseToolArguments(_name: string, rawArgs: string): object {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawArgs);
  } catch {
    return {};
  }
  return isPlainObject(parsed) ? parsed : {};
}
