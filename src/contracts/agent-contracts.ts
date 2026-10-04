// agent-contracts@1: the node-06 shared contracts.
// Spec: kyaloonAI docs/superpowers/specs/2026-10-04-node-06-shared-contracts-design.md
//
// This folder in kyaloonAI is the canonical source. kyaloon-app (src/agent/contracts/) and
// RealDose (packages/shared/src/agent-contracts/) keep byte-identical mirrors. Never edit a
// mirror. Change the canonical file, release it, then run scripts/sync-contracts.ts.
//
// Rules for this file (spec 3.1, 3.2):
// - The only import is zod/v4. No platform, network, filesystem, env or secret import.
// - Strict objects. No transforms, coercion, defaults or any.
// - Use ES2022 built-ins that workerd, Node 22 and Hermes all have.
import { z } from 'zod/v4';

// ============================================================================
// 1. Contract identity and limits (spec 3.3, 4)
// ============================================================================

export const CONTRACT_NAME = 'agent-contracts';
export const CONTRACT_MAJOR = 1;
export const ZOD_VERSION = '3.25.76';
export const SCHEMA_DRAFT = '2020-12';

/** Client socket envelope, UTF-8 bytes, including all metadata and JSON escaping. */
export const MAX_CLIENT_FRAME_BYTES = 65536;
/** Tool or model input, encoded JSON bytes. */
export const MAX_TOOL_INPUT_BYTES = 32768;
/** Buying TaskSpec delivery, encoded JSON bytes. */
export const MAX_TASK_SPEC_BYTES = 49152;
/** Device result, UTF-8 bytes, including the outer envelope. */
export const MAX_DEVICE_RESULT_BYTES = 65536;
export const OBSERVATION_TARGET_UNITS = 8000;
export const OBSERVATION_MAX_UNITS = 16000;
export const MAX_TIMING_MS = 86_400_000;
export const MAX_MODEL_WAIT_MS = 5000;
export const MAX_JSON_DEPTH = 8;
export const MAX_JSON_KEYS = 100;
/** A parse refuses deeper input before zod reads it, so deep input cannot exhaust the stack. */
export const MAX_INPUT_DEPTH = 64;

// ============================================================================
// 2. Errors and the error mapper (spec 3.1)
// ============================================================================

export type ContractErrorCode =
  | 'invalid_type'
  | 'unknown_key'
  | 'out_of_bounds'
  | 'invalid_format'
  | 'invalid_unicode'
  | 'context_mismatch';

/**
 * One failure. `path` is a JSON pointer. `rule` is `shape.<Schema>.<field path>` for a
 * structural rule, or an invariant ID (`I01` to `I16`) for a contextual rule.
 * An error never holds the rejected value.
 */
export interface ContractError {
  code: ContractErrorCode;
  path: string;
  rule: string;
}

export type ContractResult<T> = { ok: true; value: T } | { ok: false; errors: ContractError[] };

const ERROR_CODES: ReadonlySet<string> = new Set<ContractErrorCode>([
  'invalid_type',
  'unknown_key',
  'out_of_bounds',
  'invalid_format',
  'invalid_unicode',
  'context_mismatch',
]);

/** Field names of every strict object in this file. Error paths keep only these and array indices. */
const DECLARED_KEYS = new Set<string>();

type PathSegment = string | number;
type ZodIssue = z.core.$ZodIssue;

function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function escapePointerSegment(segment: string): string {
  return segment.replace(/~/g, '~0').replace(/\//g, '~1');
}

/** Keeps array indices and declared field names. Stops at the first other key. */
function sanitizePath(path: readonly PropertyKey[]): PathSegment[] {
  const kept: PathSegment[] = [];
  for (const segment of path) {
    if (typeof segment === 'number') kept.push(segment);
    else if (typeof segment === 'string' && DECLARED_KEYS.has(segment)) kept.push(segment);
    else break;
  }
  return kept;
}

/** A JSON pointer from path segments. */
export function jsonPointer(segments: readonly PathSegment[]): string {
  return segments.map((segment) => `/${escapePointerSegment(String(segment))}`).join('');
}

function shapeRule(schemaName: string, segments: readonly PathSegment[]): string {
  const fields = segments.filter((segment): segment is string => typeof segment === 'string');
  return `shape.${schemaName}.${fields.length === 0 ? '$' : fields.join('.')}`;
}

function sortErrors(errors: readonly ContractError[]): ContractError[] {
  const seen = new Set<string>();
  const unique: ContractError[] = [];
  for (const error of errors) {
    const key = `${error.rule}\u0000${error.path}\u0000${error.code}`;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(error);
  }
  return unique.sort((a, b) => compareCodeUnits(a.rule, b.rule) || compareCodeUnits(a.path, b.path) || compareCodeUnits(a.code, b.code));
}

function paramsOf(raw: ZodIssue): { code?: ContractErrorCode; rule?: string } {
  if (raw.code !== 'custom') return {};
  const params: unknown = raw.params;
  if (params === null || typeof params !== 'object') return {};
  const code = (params as Record<string, unknown>)['code'];
  const rule = (params as Record<string, unknown>)['rule'];
  return {
    ...(typeof code === 'string' && ERROR_CODES.has(code) ? { code: code as ContractErrorCode } : {}),
    ...(typeof rule === 'string' ? { rule } : {}),
  };
}

function codeOf(raw: ZodIssue): ContractErrorCode {
  switch (raw.code) {
    case 'invalid_type':
      return 'invalid_type';
    case 'unrecognized_keys':
      return 'unknown_key';
    case 'too_big':
    case 'too_small':
      return 'out_of_bounds';
    case 'custom':
      return paramsOf(raw).code ?? 'invalid_format';
    default:
      return 'invalid_format';
  }
}

/** True when a union branch failed because the input is not of its kind. */
function isKindMismatch(raw: ZodIssue): boolean {
  if (raw.code === 'invalid_type' && raw.path.length === 0) return true;
  return raw.code === 'invalid_value' && raw.path.length === 1 && raw.path[0] === 'type';
}

function errorAt(schemaName: string, code: ContractErrorCode, path: readonly PropertyKey[], rule?: string): ContractError {
  const segments = sanitizePath(path);
  return { code, path: jsonPointer(segments), rule: rule ?? shapeRule(schemaName, segments) };
}

function mapIssues(schemaName: string, issues: readonly ZodIssue[], prefix: readonly PropertyKey[]): ContractError[] {
  const out: ContractError[] = [];
  for (const raw of issues) {
    const at = [...prefix, ...raw.path];
    if (raw.code === 'invalid_union') {
      const branches = raw.errors.filter((branch) => !branch.some(isKindMismatch));
      if (branches.length === 0) {
        out.push(errorAt(schemaName, 'invalid_type', at));
        continue;
      }
      const least = Math.min(...branches.map((branch) => branch.length));
      const best = branches.filter((branch) => branch.length === least);
      if (best.length === 1 && best[0] !== undefined) out.push(...mapIssues(schemaName, best[0], at));
      else out.push(errorAt(schemaName, 'invalid_type', at));
      continue;
    }
    if ((raw.code === 'invalid_key' || raw.code === 'invalid_element') && raw.issues.length > 0) {
      const inner = mapIssues(schemaName, raw.issues, []);
      const code = inner.find((error) => error.code !== 'invalid_format')?.code ?? 'invalid_format';
      out.push(errorAt(schemaName, code, at));
      continue;
    }
    out.push(errorAt(schemaName, codeOf(raw), at, paramsOf(raw).rule));
  }
  return out;
}

function toErrors(schemaName: string, issues: readonly ZodIssue[]): ContractError[] {
  return sortErrors(mapIssues(schemaName, issues, []));
}

/** Sorts by rule, then path, then code, and removes exact duplicates. */
export function sortContractErrors(errors: readonly ContractError[]): ContractError[] {
  return sortErrors(errors);
}

function exceedsDepth(value: unknown, limit: number): boolean {
  const stack: Array<[unknown, number]> = [[value, 0]];
  while (stack.length > 0) {
    const entry = stack.pop();
    if (entry === undefined) break;
    const [node, depth] = entry;
    if (node === null || typeof node !== 'object') continue;
    if (depth + 1 > limit) return true;
    const children: unknown[] = Array.isArray(node) ? node : Object.values(node);
    for (const child of children) stack.push([child, depth + 1]);
  }
  return false;
}

// ============================================================================
// 3. Primitives (spec 4)
// ============================================================================

export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };
export type JsonObject = { [key: string]: JsonValue };

/** Adds a custom issue that the error mapper turns into `{code, path, rule}`. */
function issue(ctx: z.RefinementCtx, code: ContractErrorCode, path: PathSegment[] = [], rule?: string): void {
  ctx.addIssue({ code: 'custom', message: code, path, params: rule === undefined ? { code } : { code, rule } });
}

function obj<S extends z.core.$ZodLooseShape>(shape: S) {
  for (const key of Object.keys(shape)) DECLARED_KEYS.add(key);
  return z.strictObject(shape);
}

export function isWellFormedUnicode(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
      i++;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return false;
    }
  }
  return true;
}

/** UTF-8 byte count. A lone surrogate counts as 3 bytes, the size of U+FFFD. */
export function utf8ByteLength(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i++;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

const CONTROL_CHARACTER = /[\u0000-\u001f\u007f-\u009f]/;
const LINE_BREAK = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;

export function hasControlCharacter(text: string): boolean {
  return CONTROL_CHARACTER.test(text);
}

function unicodeCheck(value: string, ctx: z.RefinementCtx): void {
  if (!isWellFormedUnicode(value)) issue(ctx, 'invalid_unicode');
}

/** A well-formed string of min..max UTF-16 code units. */
function text(min: number, max: number) {
  return z.string().min(min).max(max).superRefine(unicodeCheck);
}

/** A non-blank single line of min..max units. */
function line(min: number, max: number) {
  return text(min, max).superRefine((value, ctx) => {
    if (LINE_BREAK.test(value)) issue(ctx, 'invalid_format');
    if (!/\S/.test(value)) issue(ctx, 'invalid_format');
  });
}

/** A safe integer in min..max. */
function int(min: number, max: number = Number.MAX_SAFE_INTEGER) {
  return z.number().int().min(min).max(max);
}

const MONEY = /^(0|[1-9]\d*)(\.\d{1,2})?$/;

/** INR with at most two decimal places, in 0..max. */
function inr(max: number) {
  return z.number().min(0).max(max).superRefine((value, ctx) => {
    if (!MONEY.test(String(value))) issue(ctx, 'invalid_format');
  });
}

/** Money compares in integer paise. */
export function toPaise(inrValue: number): number {
  return Math.round(inrValue * 100);
}

const FORBIDDEN_KEYS: ReadonlySet<string> = new Set(['__proto__', 'prototype', 'constructor']);

/**
 * A record that refuses prototype-related keys. Zod 3.25.76 drops a `__proto__` key from a
 * record without an issue, so this guard reads the raw input first.
 */
function guardedRecord<V extends z.ZodType>(value: V, maxKeys: number) {
  return z.preprocess(
    (input, ctx) => {
      if (input !== null && typeof input === 'object' && !Array.isArray(input)) {
        for (const key of Object.keys(input)) {
          if (FORBIDDEN_KEYS.has(key)) {
            // continue: false stops the pipe. Zod reads an own `constructor` key as "not a record".
            ctx.addIssue({ code: 'custom', message: 'unknown_key', input, continue: false, params: { code: 'unknown_key' } });
            break;
          }
        }
      }
      return input;
    },
    z.record(z.string().superRefine(unicodeCheck), value).superRefine((record, ctx) => {
      if (Object.keys(record).length > maxKeys) issue(ctx, 'out_of_bounds');
    }),
  );
}

function jsonDepth(value: unknown): number {
  if (value === null || typeof value !== 'object') return 0;
  let deepest = 0;
  const children: unknown[] = Array.isArray(value) ? value : Object.values(value);
  for (const child of children) deepest = Math.max(deepest, jsonDepth(child));
  return 1 + deepest;
}

function depthCheck(value: unknown, ctx: z.RefinementCtx): void {
  if (jsonDepth(value) > MAX_JSON_DEPTH) issue(ctx, 'out_of_bounds');
}

/** Bounded JSON: finite numbers, well-formed strings, depth 8, 100 keys per object, no prototype keys. */
export const JsonValue: z.ZodType<JsonValue> = z
  .lazy(() =>
    z.union([z.null(), z.boolean(), z.number(), z.string().superRefine(unicodeCheck), z.array(JsonValue), guardedRecord(JsonValue, MAX_JSON_KEYS)]),
  )
  .superRefine(depthCheck);

export const JsonObject: z.ZodType<JsonObject> = guardedRecord(JsonValue, MAX_JSON_KEYS).superRefine(depthCheck);

/** A JSON object of at most maxBytes encoded UTF-8 bytes. */
function boundedJsonObject(maxBytes: number) {
  return guardedRecord(JsonValue, MAX_JSON_KEYS).superRefine((value, ctx) => {
    depthCheck(value, ctx);
    if (utf8ByteLength(JSON.stringify(value)) > maxBytes) issue(ctx, 'out_of_bounds');
  });
}

/** RFC 8785 canonical JSON: sorted keys by UTF-16 code units, ECMAScript number text. */
export function canonicalJson(value: JsonValue): string {
  if (value === null || typeof value !== 'object') {
    if (typeof value === 'number' && !Number.isFinite(value)) throw new Error('canonicalJson needs finite numbers');
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  const keys = Object.keys(value).sort(compareCodeUnits);
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key] ?? null)}`).join(',')}}`;
}

/** A non-empty ID of at most 128 units with no control character. Case-sensitive, never trimmed. */
function idSchema() {
  return text(1, 128).superRefine((value, ctx) => {
    if (hasControlCharacter(value)) issue(ctx, 'invalid_format');
  });
}

export const Id = idSchema();
export type Id = z.infer<typeof Id>;

export const ToolName = z.string().regex(/^[a-z][a-z0-9_]{0,63}$/);
export type ToolName = z.infer<typeof ToolName>;

const UUID_PATTERN = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}$/;
/** RFC 9562 UUID, versions 1 to 8, either case. Normalize before you store or compare it. */
export const Uuid = z.string().regex(UUID_PATTERN);
export type Uuid = z.infer<typeof Uuid>;
export type ClientTurnId = Uuid;
export type ExecutorId = Uuid;
export type RequestId = Uuid;
export type ConnectionId = Uuid;

export function normalizeUuid(value: string): string {
  return value.toLowerCase();
}

/** Server minted for new calls (node 07). Old stored IDs stay opaque. */
export const ToolUseId = idSchema();
export type ToolUseId = Id;
/** A client UUID or an internal `expiry:...` or `late:...` ID. */
export const RunId = idSchema();
export type RunId = Id;

export const TaskId = z.string().regex(/^task_[0-7][0-9A-HJKMNP-TV-Z]{25}$/);
export type TaskId = z.infer<typeof TaskId>;

export const Seq = int(0);
export type Seq = z.infer<typeof Seq>;
export type Revision = Seq;

export const Ref = int(1, 2_147_483_647);
export type Ref = z.infer<typeof Ref>;

const ISO_TIME = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(\.\d{1,3})?Z$/;

function isCalendarTime(value: string): boolean {
  const match = ISO_TIME.exec(value);
  if (match === null) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || Number(match[4]) > 23 || Number(match[5]) > 59 || Number(match[6]) > 59) return false;
  const lastDay = new Date(0);
  lastDay.setUTCFullYear(year, month, 0);
  return day >= 1 && day <= lastDay.getUTCDate();
}

/** UTC calendar time with Z, seconds, and 0 to 3 fraction digits. */
export const IsoTime = z
  .string()
  .regex(ISO_TIME)
  .superRefine((value, ctx) => {
    if (ISO_TIME.test(value) && !isCalendarTime(value)) issue(ctx, 'invalid_format');
  });
export type IsoTime = z.infer<typeof IsoTime>;

export const EpochMs = int(0);
export type EpochMs = z.infer<typeof EpochMs>;

/** A reported timing: whole milliseconds, at most one day. */
export const DurationMs = int(0, MAX_TIMING_MS);
export type DurationMs = z.infer<typeof DurationMs>;

const HOST_LABEL = '[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?';
const HOSTNAME_PATTERN = new RegExp(`^(?:${HOST_LABEL}\\.)+${HOST_LABEL}$`);

function isHostname(value: string): boolean {
  if (value.length < 1 || value.length > 253 || !HOSTNAME_PATTERN.test(value)) return false;
  const top = value.slice(value.lastIndexOf('.') + 1);
  return !/^\d+$/.test(top);
}

/** Lowercase ASCII or punycode DNS name with two or more labels. No scheme, port or wildcard. */
export const Hostname = z
  .string()
  .min(1)
  .max(253)
  .regex(HOSTNAME_PATTERN)
  .superRefine((value, ctx) => {
    if (HOSTNAME_PATTERN.test(value) && !isHostname(value)) issue(ctx, 'invalid_format');
  });
export type Hostname = z.infer<typeof Hostname>;

/** A one-line status of 1..60 units with a visible character. */
export const StatusLine = line(1, 60);
export type StatusLine = z.infer<typeof StatusLine>;

const URL_PATH_CHAR = "[A-Za-z0-9\\-._~!$&'()*+,;=:@/%]";
const URL_QUERY_CHAR = "[A-Za-z0-9\\-._~!$&'()*+,;=:@/?%]";
const HTTPS_URL = new RegExp(`^https://([a-z0-9.-]+)(?::443)?(/${URL_PATH_CHAR}*)?(\\?${URL_QUERY_CHAR}*)?(#${URL_QUERY_CHAR}*)?$`);
const SNAPSHOT_URL = new RegExp(`^https://([a-z0-9.-]+)(/${URL_PATH_CHAR}*)$`);
const BAD_PERCENT = /%(?![0-9A-Fa-f]{2})/;

export const UNAVAILABLE_URL = 'https://invalid.local/unavailable';

function isHttpsUrl(value: string, pattern: RegExp): boolean {
  if (value.length > 2048 || BAD_PERCENT.test(value)) return false;
  const match = pattern.exec(value);
  return match !== null && isHostname(match[1] ?? '');
}

/** Absolute HTTPS URL: no credentials, no IP literal, port 443 or none, at most 2048 units. */
export const HttpsUrl = z
  .string()
  .max(2048)
  .superRefine((value, ctx) => {
    if (!isHttpsUrl(value, HTTPS_URL)) issue(ctx, 'invalid_format');
  });
export type HttpsUrl = z.infer<typeof HttpsUrl>;

/** The sanitized URL of a page snapshot: host and path only, or the unavailable sentinel. */
export const SnapshotUrl = z
  .string()
  .max(2048)
  .superRefine((value, ctx) => {
    if (!isHttpsUrl(value, SNAPSHOT_URL)) issue(ctx, 'invalid_format');
  });
export type SnapshotUrl = z.infer<typeof SnapshotUrl>;

/** The host part of a valid HTTPS URL. */
export function hostOfUrl(value: string): string | null {
  const match = HTTPS_URL.exec(value);
  return match === null ? null : (match[1] ?? null);
}

/** INR, at most two decimal places, 0..1,000,000. */
export const InrAmount = inr(1_000_000);
export type InrAmount = z.infer<typeof InrAmount>;

export const Sha256 = z.string().regex(/^sha256:[0-9a-f]{64}$/);
export type Sha256 = z.infer<typeof Sha256>;

export const ContractId = obj({ name: z.literal(CONTRACT_NAME), major: z.literal(CONTRACT_MAJOR), hash: Sha256 });
export type ContractId = z.infer<typeof ContractId>;

export const ScreenshotId = z.string().regex(/^scr_[A-Za-z0-9_-]{8,64}$/);
export type ScreenshotId = z.infer<typeof ScreenshotId>;

// ============================================================================
// Registry: every exported schema, by a stable name (spec 3.2)
// ============================================================================

const SCHEMA_TABLE = {
  JsonValue,
  JsonObject,
  Id,
  ToolName,
  Uuid,
  ToolUseId,
  RunId,
  TaskId,
  Seq,
  Ref,
  IsoTime,
  EpochMs,
  DurationMs,
  Hostname,
  StatusLine,
  HttpsUrl,
  SnapshotUrl,
  InrAmount,
  Sha256,
  ContractId,
  ScreenshotId,
};

export type SchemaName = keyof typeof SCHEMA_TABLE;
export type ContractType<N extends SchemaName> = z.output<(typeof SCHEMA_TABLE)[N]>;

const REGISTRY = z.registry<{ id: string }>();
const SCHEMA_BY_NAME = new Map<string, z.ZodType>();
for (const [name, schema] of Object.entries(SCHEMA_TABLE) as Array<[string, z.ZodType]>) {
  if (REGISTRY.has(schema)) throw new Error(`schema ${name} is registered twice`);
  REGISTRY.add(schema, { id: name });
  SCHEMA_BY_NAME.set(name, schema);
}

export function schemaNames(): SchemaName[] {
  return Object.keys(SCHEMA_TABLE) as SchemaName[];
}

export function getSchema<N extends SchemaName>(name: N): (typeof SCHEMA_TABLE)[N] {
  const schema = SCHEMA_BY_NAME.get(name);
  if (schema === undefined) throw new Error(`unknown contract schema: ${String(name)}`);
  return schema as (typeof SCHEMA_TABLE)[N];
}

/** Structural parse. It returns sorted `{code, path, rule}` errors and never the rejected value. */
export function parseContract<N extends SchemaName>(name: N, value: unknown): ContractResult<ContractType<N>> {
  const schema: z.ZodType = getSchema(name);
  const tooDeep: ContractResult<ContractType<N>> = { ok: false, errors: [{ code: 'out_of_bounds', path: '', rule: `shape.${name}.$` }] };
  if (exceedsDepth(value, MAX_INPUT_DEPTH)) return tooDeep;
  let result: ReturnType<typeof schema.safeParse>;
  try {
    result = schema.safeParse(value);
  } catch {
    return tooDeep;
  }
  if (result.success) return { ok: true, value: result.data as ContractType<N> };
  return { ok: false, errors: toErrors(name, result.error.issues) };
}
