// The subset of JSON Schema that the tool specs use: type, required, properties,
// additionalProperties, enum and items. A path holds declared names and indices only.
// An undeclared key shows as `*`, so a caller key name never reaches an error or a log.

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function matchesType(type: string, value: unknown): boolean {
  switch (type) {
    case 'string': return typeof value === 'string';
    case 'number': return typeof value === 'number' && Number.isFinite(value);
    case 'integer': return typeof value === 'number' && Number.isInteger(value);
    case 'boolean': return typeof value === 'boolean';
    case 'array': return Array.isArray(value);
    case 'object': return isRecord(value);
    case 'null': return value === null;
    default: return true;
  }
}

export function schemaErrors(schema: unknown, value: unknown, path = ''): string[] {
  if (!isRecord(schema)) return [];
  const here = path === '' ? '/' : path;
  const type = schema['type'];
  const types = typeof type === 'string' ? [type] : Array.isArray(type) ? type.filter((t): t is string => typeof t === 'string') : null;
  if (types !== null && types.length > 0 && !types.some((t) => matchesType(t, value))) return [here];
  const options = schema['enum'];
  if (Array.isArray(options) && !options.some((option) => option === value)) return [here];
  const errors: string[] = [];
  if (isRecord(value)) {
    const properties = isRecord(schema['properties']) ? schema['properties'] : {};
    const required = Array.isArray(schema['required']) ? schema['required'] : [];
    for (const key of required) {
      if (typeof key === 'string' && !Object.hasOwn(value, key)) errors.push(`${path}/${key}`);
    }
    const extra = schema['additionalProperties'];
    for (const [key, child] of Object.entries(value)) {
      if (Object.hasOwn(properties, key)) errors.push(...schemaErrors(properties[key], child, `${path}/${key}`));
      else if (extra === false) errors.push(`${path}/*`);
      else if (isRecord(extra)) errors.push(...schemaErrors(extra, child, `${path}/*`));
    }
  }
  if (Array.isArray(value) && isRecord(schema['items'])) {
    value.forEach((item, index) => errors.push(...schemaErrors(schema['items'], item, `${path}/${index}`)));
  }
  return errors;
}
