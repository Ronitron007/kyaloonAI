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
function guardedRecord<V extends z.ZodType>(value: V, maxKeys: number, key: z.ZodType<string, string> = z.string()) {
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
    z.record(key.superRefine(unicodeCheck), value).superRefine((record, ctx) => {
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
// 4. Chat v1 (spec 5)
// ============================================================================

const MAX_USER_TEXT_UNITS = 8000;
const MAX_USER_TEXT_BLOCKS = 16;
const MAX_DISPLAY_LABEL = 200;
const MAX_DISPLAY_TEXT = 2000;

/** Well-formed text with no length cap. The enclosing frame or input sets the byte cap. */
function anyText() {
  return z.string().superRefine(unicodeCheck);
}

export const TextBlock = obj({ type: z.literal('text'), text: anyText() });
export type TextBlock = z.infer<typeof TextBlock>;

export const ThinkingBlock = obj({ type: z.literal('thinking'), thinking: anyText() });
export type ThinkingBlock = z.infer<typeof ThinkingBlock>;

export const MentionItem = obj({ id: text(1, 256), type: z.enum(['product', 'category']), label: text(1, 300) });
export type MentionItem = z.infer<typeof MentionItem>;

export const MentionsBlock = obj({ type: z.literal('mentions'), v: z.literal(1), items: z.array(MentionItem).max(10) });
export type MentionsBlock = z.infer<typeof MentionsBlock>;

export const UserBlock = z.discriminatedUnion('type', [TextBlock, MentionsBlock]);
export type UserBlock = z.infer<typeof UserBlock>;

/** The MCQ result. I02 checks it against the pending question card. */
export const HumanAnswer = obj({
  answers: z.array(obj({ question_text: text(1, 500), selected: z.array(text(1, 300)).max(10) })).min(1).max(4),
});
export type HumanAnswer = z.infer<typeof HumanAnswer>;

export const DirectUserMsg = obj({
  type: z.literal('user_msg'),
  turn_id: Uuid,
  content: z.array(UserBlock).min(1).max(MAX_USER_TEXT_BLOCKS + 1),
}).superRefine((frame, ctx) => {
  let textBlocks = 0;
  let units = 0;
  let mentionBlocks = 0;
  let hasWords = false;
  for (const block of frame.content) {
    if (block.type === 'text') {
      textBlocks += 1;
      units += block.text.length;
      if (/\S/.test(block.text)) hasWords = true;
    } else {
      mentionBlocks += 1;
    }
  }
  if (textBlocks > MAX_USER_TEXT_BLOCKS || mentionBlocks > 1 || units > MAX_USER_TEXT_UNITS) issue(ctx, 'out_of_bounds', ['content']);
  if (!hasWords) issue(ctx, 'invalid_format', ['content']);
});
export type DirectUserMsg = z.infer<typeof DirectUserMsg>;

/** Spec 5.1: duplicate mentions of the same type and id keep the first item. */
export function normalizeDirectUserMsg(frame: DirectUserMsg): DirectUserMsg {
  return {
    ...frame,
    content: frame.content.map((block): UserBlock => {
      if (block.type !== 'mentions') return block;
      const seen = new Set<string>();
      const items: MentionItem[] = [];
      for (const item of block.items) {
        const key = `${item.type}:${item.id}`;
        if (seen.has(key)) continue;
        seen.add(key);
        items.push(item);
      }
      return { ...block, items };
    }),
  };
}

export const DirectResume = obj({ type: z.literal('resume'), last_seq: Seq, turn_id: Uuid.optional() });
export type DirectResume = z.infer<typeof DirectResume>;

/** I01, structural part: the outer and the nested tool ids agree. */
function nestedToolIdAgrees(frame: { tool_use_id: string; content: readonly [{ tool_use_id: string }] }, ctx: z.RefinementCtx): void {
  if (frame.content[0].tool_use_id !== frame.tool_use_id) issue(ctx, 'context_mismatch', ['content', 0, 'tool_use_id'], 'I01');
}

export const DirectToolResultFrame = obj({
  type: z.literal('tool_result'),
  turn_id: Uuid,
  tool_use_id: ToolUseId,
  content: z.tuple([
    obj({ type: z.literal('tool_result'), tool_use_id: ToolUseId, content: z.tuple([obj({ type: z.literal('json'), json: HumanAnswer })]) }),
  ]),
}).superRefine(nestedToolIdAgrees);
export type DirectToolResultFrame = z.infer<typeof DirectToolResultFrame>;

export const DirectChatClientFrame = z.discriminatedUnion('type', [DirectUserMsg, DirectResume, DirectToolResultFrame]);
export type DirectChatClientFrame = z.infer<typeof DirectChatClientFrame>;

export const TurnStatus = z.enum(['not_found', 'pending', 'running', 'waiting_input', 'completed', 'failed']);
export type TurnStatus = z.infer<typeof TurnStatus>;

export const ChatErrorCode = z.enum([
  'invalid_frame',
  'invalid_cursor',
  'turn_conflict',
  'resume_pending',
  'rate_limited',
  'unknown_chat',
  'not_owner',
  'internal_error',
  'tool_pending',
  'iteration_cap_reached',
  'llm_unavailable',
  'llm_timeout',
]);
export type ChatErrorCode = z.infer<typeof ChatErrorCode>;

/** Spec 9.1: the server adds this to session_ready only when buying is enabled here. */
export const AgentAdvertisement = obj({ protocol: z.literal(1), contracts: ContractId });
export type AgentAdvertisement = z.infer<typeof AgentAdvertisement>;

/** `expires_at` is Unix seconds. `agent` is optional, so old and new clients read one schema. */
export const SessionReady = obj({
  type: z.literal('session_ready'),
  protocol: z.literal(1),
  connection_id: Uuid,
  expires_at: int(1),
  agent: AgentAdvertisement.optional(),
});
export type SessionReady = z.infer<typeof SessionReady>;

export const ResumeBegin = obj({ type: z.literal('resume_begin'), after_seq: Seq });
export type ResumeBegin = z.infer<typeof ResumeBegin>;

export const ResumeComplete = obj({
  type: z.literal('resume_complete'),
  replayed_through: Seq,
  resume_seq: Seq,
  turn: obj({ turn_id: Uuid, status: TurnStatus }).nullable(),
});
export type ResumeComplete = z.infer<typeof ResumeComplete>;

export const DirectControl = z.discriminatedUnion('type', [SessionReady, ResumeBegin, ResumeComplete]);
export type DirectControl = z.infer<typeof DirectControl>;

export const ToolUseBlock = obj({ type: z.literal('tool_use'), id: ToolUseId, name: ToolName, input: boundedJsonObject(MAX_TOOL_INPUT_BYTES) });
export type ToolUseBlock = z.infer<typeof ToolUseBlock>;

export const ActivityStatus = z.enum(['running', 'complete', 'error']);
export type ActivityStatus = z.infer<typeof ActivityStatus>;

/** Non-actionable progress. An activity never starts a native call (AC06). */
export const ActivityBlock = obj({
  type: z.literal('agent_activity'),
  tool_use_id: ToolUseId,
  name: ToolName,
  label: text(1, MAX_DISPLAY_LABEL),
  status: ActivityStatus,
});
export type ActivityBlock = z.infer<typeof ActivityBlock>;

export const JsonBlock = obj({ type: z.literal('json'), json: JsonValue });
export type JsonBlock = z.infer<typeof JsonBlock>;

/** A public tool result in history: today, the stored MCQ answer row. Server results stay private. */
export const PublicToolResultBlock = obj({
  type: z.literal('tool_result'),
  tool_use_id: ToolUseId,
  content: z.array(z.discriminatedUnion('type', [TextBlock, JsonBlock])),
  is_error: z.boolean().optional(),
});
export type PublicToolResultBlock = z.infer<typeof PublicToolResultBlock>;

export const ChatContent = z.discriminatedUnion('type', [TextBlock, ThinkingBlock, ToolUseBlock, ActivityBlock, MentionsBlock, PublicToolResultBlock]);
export type ChatContent = z.infer<typeof ChatContent>;

export const TurnBeginFrame = obj({ type: z.literal('turn_begin'), turn_id: RunId, seq: Seq });
export type TurnBeginFrame = z.infer<typeof TurnBeginFrame>;

export const DeltaFrame = obj({ type: z.literal('delta'), seq: Seq, block: z.discriminatedUnion('type', [TextBlock, ThinkingBlock]) });
export type DeltaFrame = z.infer<typeof DeltaFrame>;

export const BlockEndFrame = obj({ type: z.literal('block_end'), seq: Seq, block: ChatContent });
export type BlockEndFrame = z.infer<typeof BlockEndFrame>;

export const ToolUseFrame = obj({ type: z.literal('tool_use'), seq: Seq, block: ToolUseBlock });
export type ToolUseFrame = z.infer<typeof ToolUseFrame>;

export const ToolUseStartFrame = obj({ type: z.literal('tool_use_start'), seq: Seq, tool_use_id: ToolUseId, name: ToolName });
export type ToolUseStartFrame = z.infer<typeof ToolUseStartFrame>;

export const ActivityFrame = obj({ type: z.literal('agent_activity'), seq: Seq, block: ActivityBlock });
export type ActivityFrame = z.infer<typeof ActivityFrame>;

export const ChatMetaFrame = obj({
  type: z.literal('chat_meta'),
  chat_id: Id,
  version: Seq.optional(),
  title: text(0, MAX_DISPLAY_LABEL).nullable().optional(),
});
export type ChatMetaFrame = z.infer<typeof ChatMetaFrame>;

/** The direct terminal turn_end. It carries the stable cursor. */
export const TurnEndFrame = obj({ type: z.literal('turn_end'), turn_id: RunId, seq: Seq, resume_seq: Seq });
export type TurnEndFrame = z.infer<typeof TurnEndFrame>;

/** Public error copy is fixed text of at most 300 units, never a raw model or HTTP error. */
export const ChatErrorFrame = obj({ type: z.literal('error'), code: ChatErrorCode, message: text(1, 300), turn_id: RunId.optional() });
export type ChatErrorFrame = z.infer<typeof ChatErrorFrame>;

/** A compatibility control. It renews no task and no auth. */
export const PongFrame = obj({ type: z.literal('pong') });
export type PongFrame = z.infer<typeof PongFrame>;

export const ChatServerFrame = z.discriminatedUnion('type', [
  TurnBeginFrame,
  DeltaFrame,
  BlockEndFrame,
  ToolUseFrame,
  ToolUseStartFrame,
  ActivityFrame,
  ChatMetaFrame,
  TurnEndFrame,
  ChatErrorFrame,
  PongFrame,
]);
export type ChatServerFrame = z.infer<typeof ChatServerFrame>;

/** Legacy relay input. It never authorizes a buying result (spec 5.2). */
export const LegacyClientFrame = z.discriminatedUnion('type', [
  obj({ type: z.literal('user_msg'), turn_id: Id, content: z.array(JsonObject).max(64) }),
  obj({ type: z.literal('tool_result'), turn_id: Id, tool_use_id: ToolUseId, content: z.array(JsonObject).max(64) }),
  obj({ type: z.literal('render_ack'), tool_use_id: ToolUseId }),
  obj({ type: z.literal('resume'), last_seq: Seq }),
]);
export type LegacyClientFrame = z.infer<typeof LegacyClientFrame>;

/** The unsequenced flat activity event of the legacy relay. */
export const LegacyActivityEvent = obj({
  type: z.literal('agent_activity'),
  tool_use_id: ToolUseId,
  name: ToolName,
  label: text(1, MAX_DISPLAY_LABEL),
  status: ActivityStatus,
});
export type LegacyActivityEvent = z.infer<typeof LegacyActivityEvent>;

/** The legacy replay terminator: a turn_end without turn_id. The direct route never sends it. */
export const LegacyTurnEndSentinel = obj({ type: z.literal('turn_end'), seq: Seq });
export type LegacyTurnEndSentinel = z.infer<typeof LegacyTurnEndSentinel>;

/** Old stored and UI data only. The cleaned proxy no longer emits it. */
export const LegacyToolProgressEvent = obj({
  type: z.literal('tool_progress'),
  lane: z.literal('tool_rpc').optional(),
  tool_use_id: ToolUseId,
  name: ToolName,
  status: z.enum(['queued', 'running', 'executing', 'complete', 'error']),
  message: text(0, MAX_DISPLAY_TEXT).optional(),
  result_summary: obj({ count: int(0).optional(), top_ids: z.array(Id).max(50).optional() }).optional(),
  error_message: text(0, MAX_DISPLAY_TEXT).optional(),
});
export type LegacyToolProgressEvent = z.infer<typeof LegacyToolProgressEvent>;

/**
 * A stored tool_use read from history. It keeps old card data beyond the new display caps.
 * History is never executable: no reader may dispatch a native call from it.
 */
export const HistoricalToolUse = obj({ type: z.literal('tool_use'), id: ToolUseId, name: ToolName, input: JsonObject });
export type HistoricalToolUse = z.infer<typeof HistoricalToolUse>;

/** A new display input: its own shape plus the 32 KiB aggregate cap. */
function displayInput<S extends z.core.$ZodLooseShape>(shape: S) {
  return obj(shape).superRefine((value, ctx) => {
    if (utf8ByteLength(JSON.stringify(value)) > MAX_TOOL_INPUT_BYTES) issue(ctx, 'out_of_bounds');
  });
}

/** The ID of a product in new display data: 1..128 units. */
function productId() {
  return text(1, 128);
}

export const Highlight = obj({
  label: text(1, MAX_DISPLAY_LABEL),
  note: text(0, MAX_DISPLAY_TEXT),
  score: z.number().optional(),
  max: z.number().optional(),
  value: text(0, MAX_DISPLAY_TEXT).optional(),
});
export type Highlight = z.infer<typeof Highlight>;

export const RenderProductsInput = displayInput({
  heading: text(0, MAX_DISPLAY_LABEL).optional(),
  products: z
    .array(obj({ id: productId(), verdict: text(0, MAX_DISPLAY_TEXT).optional(), highlights: z.array(Highlight).min(1).max(4).optional() }))
    .min(1)
    .max(5),
  layout: z.enum(['auto', 'stack', 'detail', 'compare']).optional(),
  note: text(0, MAX_DISPLAY_TEXT).optional(),
});
export type RenderProductsInput = z.infer<typeof RenderProductsInput>;

export const ShowProductRecommendationsInput = displayInput({
  heading: text(0, MAX_DISPLAY_LABEL),
  reasoning: text(0, MAX_DISPLAY_TEXT),
  products: z.array(obj({ id: productId(), verdict: text(0, MAX_DISPLAY_TEXT) })).min(1).max(3),
});
export type ShowProductRecommendationsInput = z.infer<typeof ShowProductRecommendationsInput>;

export const ShowProductDetailInput = displayInput({
  id: productId(),
  highlights: z.array(Highlight).min(1).max(4),
  answer_context: text(0, MAX_DISPLAY_TEXT).optional(),
});
export type ShowProductDetailInput = z.infer<typeof ShowProductDetailInput>;

/** A comparison product stays bounded JSON (spec 5.3). A new one needs rubric_version. */
const ComparisonProduct = guardedRecord(JsonValue, MAX_JSON_KEYS).superRefine((product, ctx) => {
  depthCheck(product, ctx);
  const version = product['rubric_version'];
  if (typeof version !== 'string' || version.length === 0) issue(ctx, 'invalid_type');
});

export const ShowProductComparisonInput = displayInput({
  products: z.array(ComparisonProduct).max(10),
  verdict: text(0, MAX_DISPLAY_TEXT),
});
export type ShowProductComparisonInput = z.infer<typeof ShowProductComparisonInput>;

export const ShowSupplementSuggestionsInput = displayInput({
  supplements: guardedRecord(text(0, MAX_DISPLAY_TEXT), 30, text(1, MAX_DISPLAY_LABEL)),
});
export type ShowSupplementSuggestionsInput = z.infer<typeof ShowSupplementSuggestionsInput>;

export const McqQuestion = obj({
  question_text: text(1, 500),
  options: z.array(text(1, 300)).min(1).max(10),
  multi_select: z.boolean().optional(),
}).superRefine((question, ctx) => {
  if (new Set(question.options).size !== question.options.length) issue(ctx, 'invalid_format', ['options']);
});
export type McqQuestion = z.infer<typeof McqQuestion>;

export const MultipleChoiceQuestionsInput = displayInput({
  title: text(1, MAX_DISPLAY_LABEL),
  questions: z.array(McqQuestion).min(1).max(4),
});
export type MultipleChoiceQuestionsInput = z.infer<typeof MultipleChoiceQuestionsInput>;

/** Model input of a server tool: internal data, bounded JSON of 32 KiB at most. */
export const ServerToolInput = boundedJsonObject(MAX_TOOL_INPUT_BYTES);
export type ServerToolInput = z.infer<typeof ServerToolInput>;

function contextError(rule: string, segments: PathSegment[]): ContractError {
  return { code: 'context_mismatch', path: jsonPointer(segments), rule };
}

/**
 * I02 `human_answer_matches`: one answer per question in the same order, the exact
 * question_text, choices from that question's options, no duplicate, at most one choice
 * for single-select. An empty `selected` is a skipped answer.
 */
export function validateHumanAnswer(call: MultipleChoiceQuestionsInput, answer: HumanAnswer): ContractError[] {
  if (answer.answers.length !== call.questions.length) return [contextError('I02', ['answers'])];
  const errors: ContractError[] = [];
  call.questions.forEach((question, i) => {
    const given = answer.answers[i];
    if (given === undefined) return;
    if (given.question_text !== question.question_text) {
      errors.push(contextError('I02', ['answers', i, 'question_text']));
      return;
    }
    const seen = new Set<string>();
    given.selected.forEach((choice, j) => {
      if (!question.options.includes(choice) || seen.has(choice)) errors.push(contextError('I02', ['answers', i, 'selected', j]));
      seen.add(choice);
    });
    if (question.multi_select !== true && given.selected.length > 1) errors.push(contextError('I02', ['answers', i, 'selected']));
  });
  return sortErrors(errors);
}

// ============================================================================
// 5. Capability registry (spec 6.1)
// ============================================================================

export const HUMAN_WAIT_MS = 600_000;
export const DEVICE_WAIT_MS = 1_800_000;

export type CapabilityRole = 'server' | 'display' | 'human' | 'device';
export type CapabilityRelease = 'chat_v1' | 'buying_v1';
export type CapabilityContinuation = 'continue_loop' | 'ack_only' | 'new_run' | 'same_run';
export type CapabilityProjection = 'activity' | 'card' | 'device_activity';
export type CapabilityWait = { kind: 'none' } | { kind: 'fixed'; ms: number } | { kind: 'heartbeat'; ms: number };

/**
 * One row per offered tool. Execution location is runtime metadata, not client authority.
 * `tool_routes` still picks the server executor per run. It does not grant a phone anything.
 */
export interface CapabilityContract {
  readonly name: string;
  readonly role: CapabilityRole;
  readonly release: CapabilityRelease;
  readonly input: SchemaName;
  readonly result: SchemaName | null;
  readonly continuation: CapabilityContinuation;
  readonly projection: CapabilityProjection;
  readonly wait: CapabilityWait;
}

function serverTool(name: string, release: CapabilityRelease = 'chat_v1', input: SchemaName = 'ServerToolInput', result: SchemaName | null = null): CapabilityContract {
  return { name, role: 'server', release, input, result, continuation: 'continue_loop', projection: 'activity', wait: { kind: 'none' } };
}

function displayTool(name: string, input: SchemaName): CapabilityContract {
  return { name, role: 'display', release: 'chat_v1', input, result: null, continuation: 'ack_only', projection: 'card', wait: { kind: 'none' } };
}

/** A fixed 10-minute wait. An accepted answer starts a new run. */
function humanTool(name: string, release: CapabilityRelease, input: SchemaName, result: SchemaName): CapabilityContract {
  return { name, role: 'human', release, input, result, continuation: 'new_run', projection: 'card', wait: { kind: 'fixed', ms: HUMAN_WAIT_MS } };
}

const SERVER_TOOL_NAMES = [
  'get_chat_state',
  'update_chat_state',
  'get_user_profile',
  'update_user_profile',
  'lookup_supplement_facts',
  'lookup_safety',
  'search_products',
  'get_product_detail',
  'compare_products',
  'recommend_stack',
  'qc_deliverable_products',
];

export const CAPABILITY_CONTRACTS: readonly CapabilityContract[] = Object.freeze([
  ...SERVER_TOOL_NAMES.map((name) => serverTool(name)),
  displayTool('render_products', 'RenderProductsInput'),
  displayTool('show_product_recommendations', 'ShowProductRecommendationsInput'),
  displayTool('show_product_detail', 'ShowProductDetailInput'),
  displayTool('show_product_comparison', 'ShowProductComparisonInput'),
  displayTool('show_supplement_suggestions', 'ShowSupplementSuggestionsInput'),
  humanTool('show_multiple_choice_questions', 'chat_v1', 'MultipleChoiceQuestionsInput', 'HumanAnswer'),
  serverTool('get_buy_targets', 'buying_v1', 'GetBuyTargetsInput', 'BuyTargets'),
].map((contract) => Object.freeze(contract)));

/** Reserved for node 15. Not offered until it has its own contract and receiver idempotency. */
export const RESERVED_TOOL_NAMES: readonly string[] = Object.freeze(['record_order']);
/** Disabled and deferred. A route entry cannot turn it on. */
export const DISABLED_TOOL_NAMES: readonly string[] = Object.freeze(['get_prices']);

const CAPABILITY_BY_NAME: ReadonlyMap<string, CapabilityContract> = new Map(CAPABILITY_CONTRACTS.map((contract) => [contract.name, contract]));

export function getCapabilityContract(name: string): CapabilityContract | undefined {
  return CAPABILITY_BY_NAME.get(name);
}

/** Parses a tool input with the input schema of its registry row. An unknown tool fails. */
export function validateToolInput(name: string, input: unknown): ContractResult<unknown> {
  const contract = getCapabilityContract(name);
  if (contract === undefined) return { ok: false, errors: [{ code: 'invalid_format', path: '/name', rule: 'shape.ToolUseBlock.name' }] };
  return parseContract(contract.input, input);
}

// ============================================================================
// 6. Buying data (spec 6.2, 6.3)
// ============================================================================

/** Reports one failure. Checks run inside a schema refinement or a validator. */
type Report = (code: ContractErrorCode, segments: PathSegment[], rule?: string) => void;

function refineWith<T>(check: (value: T, report: Report) => void) {
  return (value: T, ctx: z.RefinementCtx): void => check(value, (code, segments, rule) => issue(ctx, code, segments, rule));
}

function collect<T>(schemaName: string, check: (value: T, report: Report) => void, value: T): ContractError[] {
  const errors: ContractError[] = [];
  check(value, (code, segments, rule) => errors.push({ code, path: jsonPointer(segments), rule: rule ?? shapeRule(schemaName, segments) }));
  return sortErrors(errors);
}

function noControlCheck(value: string, ctx: z.RefinementCtx): void {
  if (hasControlCharacter(value)) issue(ctx, 'invalid_format');
}

/** A product, pack or target ID: 1..64 units, no control character. */
function shortId() {
  return text(1, 64).superRefine(noControlCheck);
}

export const GetBuyTargetsInput = obj({ product_id: shortId(), pack_id: shortId().optional(), qty: int(1, 5) });
export type GetBuyTargetsInput = z.infer<typeof GetBuyTargetsInput>;

/** Never put coordinates in a URL or a log field. */
export const DeliveryPin = obj({ lat: z.number().min(-90).max(90), lon: z.number().min(-180).max(180) });
export type DeliveryPin = z.infer<typeof DeliveryPin>;

/** Injected from verified server state, never from model or client input. */
export const BuyTargetsContext = obj({ user_id: Id, chat_id: Id, turn_id: RunId, tool_use_id: ToolUseId, delivery_pin: DeliveryPin.optional() });
export type BuyTargetsContext = z.infer<typeof BuyTargetsContext>;

function hasValidGtinCheckDigit(code: string): boolean {
  const digits = code.split('').map(Number);
  const check = digits.pop();
  let sum = 0;
  digits.reverse().forEach((digit, i) => {
    sum += digit * (i % 2 === 0 ? 3 : 1);
  });
  return (10 - (sum % 10)) % 10 === check;
}

/** Catalogue identity. Missing facts fail construction. Never invent a dose or a pack. */
export const Identity = obj({
  brand: text(1, 80),
  name: text(1, 200),
  form: text(1, 40),
  strengthPerServing: z.number().gt(0),
  strengthUnit: text(1, 16),
  packQuantity: z.number().gt(0).optional(),
  packUnit: text(1, 16).optional(),
  gtin: z.string().regex(/^(\d{8}|\d{12}|\d{13}|\d{14})$/).optional(),
  asin: z.string().regex(/^[A-Z0-9]{10}$/).optional(),
}).superRefine((identity, ctx) => {
  if ((identity.packQuantity === undefined) !== (identity.packUnit === undefined)) {
    issue(ctx, 'invalid_type', [identity.packQuantity === undefined ? 'packQuantity' : 'packUnit']);
  }
  if (identity.gtin !== undefined && !hasValidGtinCheckDigit(identity.gtin)) issue(ctx, 'invalid_format', ['gtin']);
});
export type Identity = z.infer<typeof Identity>;

/** Label-aware scope match. A scope entry allows itself and its subdomains, never a lookalike. */
export function isHostInScope(host: string, scopeHosts: readonly string[]): boolean {
  return scopeHosts.some((scope) => host === scope || host.endsWith(`.${scope}`));
}

const CART_ADD_URL = /^https:\/\/(?:www\.)?amazon\.in\/gp\/aws\/cart\/add\.html\?ASIN\.1=([A-Z0-9]{10})&Quantity\.1=([1-5])$/;
const AFFILIATE_PARAM = /[?&](?:tag|ascsubtag)=/i;

function checkTarget(target: TargetShape, report: Report): void {
  const host = hostOfUrl(target.url);
  if (new Set(target.scopeHosts).size !== target.scopeHosts.length) report('invalid_format', ['scopeHosts']);
  if (host === null || !isHostInScope(host, target.scopeHosts)) report('context_mismatch', ['url'], 'I08');
  if (!isHostInScope(target.domain, target.scopeHosts)) report('context_mismatch', ['domain'], 'I08');
  const cartAdd = CART_ADD_URL.exec(target.url);
  if (target.entry === 'amazon_cart_add') {
    if (cartAdd === null) report('invalid_format', ['url'], 'I08');
    if (target.packMatch !== 'same_pack') report('context_mismatch', ['packMatch'], 'I08');
  } else if (cartAdd !== null) {
    report('invalid_format', ['url'], 'I08');
  }
  if (host !== null && isHostInScope(host, ['amazon.in'])) {
    if (AFFILIATE_PARAM.test(target.url)) report('invalid_format', ['url'], 'I08');
    if (target.affiliateDecorated) report('context_mismatch', ['affiliateDecorated'], 'I08');
  }
}

const TargetShape = obj({
  targetId: shortId(),
  marketplace: z.string().regex(/^[a-z0-9_]{2,32}$/),
  domain: Hostname,
  url: HttpsUrl,
  entry: z.enum(['pdp', 'amazon_cart_add']),
  expectedPriceInr: InrAmount,
  priceSource: z.enum(['live', 'seed']),
  observedAt: IsoTime,
  packMatch: z.enum(['same_pack', 'other_pack', 'unknown']),
  availability: z.enum(['in_stock', 'out_of_stock', 'unknown']),
  merchantName: text(1, 80).optional(),
  affiliateDecorated: z.boolean(),
  policyMode: z.enum(['agent', 'off']),
  scopeHosts: z.array(Hostname).min(1).max(50),
});
type TargetShape = z.infer<typeof TargetShape>;

/** One listing for one pack, with its real price and link. Never a product-level price. */
export const Target = TargetShape.superRefine(refineWith(checkTarget));
export type Target = z.infer<typeof Target>;

/** Only an agent-mode target that is in stock or of unknown stock can enter a TaskSpec. */
export function isEligibleTarget(target: Pick<Target, 'policyMode' | 'availability'>): boolean {
  return target.policyMode === 'agent' && (target.availability === 'in_stock' || target.availability === 'unknown');
}

/** max(price x 1.15, price + 150), rounded up to the next paise. A fixed task cap. */
export function maxUnitPriceInrFor(expectedPriceInr: number): number {
  const paise = toPaise(expectedPriceInr);
  const percent = Math.floor((paise * 115 + 99) / 100);
  return Math.max(percent, paise + 15_000) / 100;
}

export const BuyTargets = obj({
  identity: Identity,
  targets: z.array(Target).max(20),
  maxUnitPriceInr: InrAmount,
}).superRefine(refineWith(checkBuyTargets));
export type BuyTargets = z.infer<typeof BuyTargets>;

function checkBuyTargets(value: { identity: Identity; targets: readonly Target[]; maxUnitPriceInr: number }, report: Report): void {
  const ids = new Set<string>();
  value.targets.forEach((target, i) => {
    if (ids.has(target.targetId)) report('invalid_format', ['targets', i, 'targetId']);
    ids.add(target.targetId);
    const cartAdd = CART_ADD_URL.exec(target.url);
    if (target.entry === 'amazon_cart_add' && cartAdd !== null && cartAdd[1] !== value.identity.asin) report('context_mismatch', ['targets', i, 'url'], 'I08');
  });
  const first = value.targets.find(isEligibleTarget);
  const expected = first === undefined ? 0 : maxUnitPriceInrFor(first.expectedPriceInr);
  if (toPaise(value.maxUnitPriceInr) !== toPaise(expected)) report('context_mismatch', ['maxUnitPriceInr'], 'I08');
}

/** Runs the BuyTargets refinement on a typed value. */
export function validateBuyTargets(value: BuyTargets): ContractError[] {
  return collect('BuyTargets', checkBuyTargets, value);
}

export const DEFAULT_TASK_SETTINGS = Object.freeze({ max_total_inr: 5000, auto_pick_address: false, auto_apply_coupon: false });
export const DEFAULT_TASK_LIMITS = Object.freeze({ max_steps: 40, max_active_minutes: 15, max_cost_usd: 0.6 });

/** The only client-selectable settings. They never raise a server cap. */
export const TaskSettings = obj({ max_total_inr: inr(100_000), auto_pick_address: z.boolean(), auto_apply_coupon: z.boolean() });
export type TaskSettings = z.infer<typeof TaskSettings>;

/** Server caps. `max_steps` counts task model steps, not clicks. */
export const TaskCaps = obj({
  quantity: int(1, 5),
  max_unit_price_inr: InrAmount,
  max_total_inr: inr(100_000),
  max_steps: int(1, 200),
  max_active_minutes: int(1, 120),
  max_cost_usd: z.number().gt(0).max(10),
});
export type TaskCaps = z.infer<typeof TaskCaps>;

function checkTaskSpec(spec: { identity: Identity; targets: readonly Target[]; caps: TaskCaps }, report: Report): void {
  const ids = new Set<string>();
  spec.targets.forEach((target, i) => {
    if (ids.has(target.targetId)) report('invalid_format', ['targets', i, 'targetId']);
    ids.add(target.targetId);
    if (target.policyMode !== 'agent') report('context_mismatch', ['targets', i, 'policyMode'], 'I08');
    if (target.availability === 'out_of_stock') report('context_mismatch', ['targets', i, 'availability'], 'I08');
    const cartAdd = CART_ADD_URL.exec(target.url);
    if (target.entry === 'amazon_cart_add' && cartAdd !== null) {
      if (cartAdd[1] !== spec.identity.asin || Number(cartAdd[2]) !== spec.caps.quantity) report('context_mismatch', ['targets', i, 'url'], 'I08');
    }
  });
  const first = spec.targets[0];
  if (first !== undefined && toPaise(spec.caps.max_unit_price_inr) !== toPaise(maxUnitPriceInrFor(first.expectedPriceInr))) {
    report('context_mismatch', ['caps', 'max_unit_price_inr'], 'I09');
  }
  if (utf8ByteLength(JSON.stringify(spec)) > MAX_TASK_SPEC_BYTES) report('out_of_bounds', []);
}

/** Built by ChatDO from a validated get_buy_targets outcome. The app never authors it. */
export const TaskSpec = obj({
  task_id: TaskId,
  created_at: IsoTime,
  identity: Identity,
  targets: z.array(Target).min(1).max(20),
  caps: TaskCaps,
}).superRefine(refineWith(checkTaskSpec));
export type TaskSpec = z.infer<typeof TaskSpec>;

/** Runs the TaskSpec refinement on a typed value. */
export function validateTaskSpec(spec: TaskSpec): ContractError[] {
  return collect('TaskSpec', checkTaskSpec, spec);
}

export const TaskStatus = z.enum([
  'created',
  'running',
  'needs_user',
  'at_payment',
  'user_paying',
  'awaiting_confirmation',
  'ordered',
  'abandoned',
  'aborted',
  'expired',
  'failed',
]);
export type TaskStatus = z.infer<typeof TaskStatus>;

export const FINAL_TASK_STATUSES: readonly TaskStatus[] = Object.freeze(['ordered', 'abandoned', 'aborted', 'expired', 'failed'] as const);
const STARTED_TASK_STATUSES: readonly TaskStatus[] = ['running', 'needs_user', 'at_payment', 'user_paying', 'awaiting_confirmation', 'ordered'];

export const TaskFailureCode = z.enum([
  'no_target_left',
  'out_of_stock',
  'price_over_cap',
  'merchant_off',
  'site_blocked',
  'user_declined',
  'cannot_proceed',
  'limit',
  'contract_mismatch',
  'executor_unavailable',
  'internal_error',
]);
export type TaskFailureCode = z.infer<typeof TaskFailureCode>;

/** Present exactly while status is `created` and a grant is committed. */
export const StartGrantSnapshot = obj({ request_id: Uuid, target_id: shortId(), expires_at: EpochMs });
export type StartGrantSnapshot = z.infer<typeof StartGrantSnapshot>;

export const BuyingClientToolName = z.enum(['start_purchase_task', 'browser_step', 'confirm_listing', 'request_handoff', 'stop_at_payment']);
export type BuyingClientToolName = z.infer<typeof BuyingClientToolName>;

const TaskStateShape = obj({
  task_id: TaskId,
  revision: Seq,
  contracts: ContractId,
  status: TaskStatus,
  spec: TaskSpec,
  settings: TaskSettings.nullable(),
  step_count: int(0, 200),
  active_run_id: RunId.nullable(),
  executor: obj({ executor_id: Uuid, connection_id: Uuid.nullable() }).nullable(),
  pending: obj({ tool_use_id: ToolUseId, name: BuyingClientToolName, phase: z.enum(['start', 'device']), expires_at: EpochMs }).nullable(),
  failure_code: TaskFailureCode.optional(),
  start_grant: StartGrantSnapshot.optional(),
});
type TaskStateShape = z.infer<typeof TaskStateShape>;

/** I09 `task_caps_consistent` on a task snapshot. Node 14 owns the transitions and the lock. */
function checkTaskState(state: TaskStateShape, report: Report): void {
  const mismatch = (segments: PathSegment[]) => report('context_mismatch', segments, 'I09');
  if (state.task_id !== state.spec.task_id) mismatch(['task_id']);
  if (state.settings !== null && toPaise(state.settings.max_total_inr) > toPaise(state.spec.caps.max_total_inr)) mismatch(['settings', 'max_total_inr']);
  if (state.step_count > state.spec.caps.max_steps) mismatch(['step_count']);
  if (FINAL_TASK_STATUSES.includes(state.status) && state.pending !== null) mismatch(['pending']);
  if ((state.status === 'failed') !== (state.failure_code !== undefined)) mismatch(['failure_code']);
  if (STARTED_TASK_STATUSES.includes(state.status) && state.settings === null) mismatch(['settings']);
  if (state.pending !== null && (state.pending.phase === 'start') !== (state.pending.name === 'start_purchase_task')) mismatch(['pending', 'phase']);
  const grant = state.start_grant;
  if (grant !== undefined) {
    if (state.status !== 'created' || state.settings === null) mismatch(['start_grant']);
    if (!state.spec.targets.some((target) => target.targetId === grant.target_id)) mismatch(['start_grant', 'target_id']);
  }
}

/** The latest authorized task snapshot. `revision` rises on every task mutation. */
export const TaskState = TaskStateShape.superRefine(refineWith(checkTaskState));
export type TaskState = z.infer<typeof TaskState>;

/** Runs the TaskState refinement (I09) on a typed value. */
export function validateTaskState(state: TaskState): ContractError[] {
  return collect('TaskState', checkTaskState, state);
}

/** Facts for the target-grade predicate of node 09b. Node 15 keeps the provenance. */
export interface TargetGradeFacts {
  now_ms: number;
  last_success_ms: number;
  provider_date_ms: number;
  status_acceptable: boolean;
  listing_verified: boolean;
  pack_conflict: boolean;
}

export interface TargetFacts {
  spec?: TaskSpec;
  quantity?: number;
  grade?: TargetGradeFacts;
}

const HOUR_MS = 3_600_000;

/** I08 `target_eligible` against the task: eligibility, pinned membership, quantity and grade. */
export function validateTargetForTask(target: Target, facts: TargetFacts): ContractError[] {
  const errors: ContractError[] = [];
  const mismatch = (segments: PathSegment[]) => errors.push(contextError('I08', segments));
  if (target.policyMode !== 'agent') mismatch(['policyMode']);
  if (target.availability === 'out_of_stock') mismatch(['availability']);
  if (facts.spec !== undefined) {
    const pinned = facts.spec.targets.find((candidate) => candidate.targetId === target.targetId);
    if (pinned === undefined || canonicalJson(pinned as unknown as JsonValue) !== canonicalJson(target as unknown as JsonValue)) mismatch(['targetId']);
  }
  const cartAdd = CART_ADD_URL.exec(target.url);
  const quantity = facts.quantity ?? facts.spec?.caps.quantity;
  if (target.entry === 'amazon_cart_add' && cartAdd !== null) {
    if (quantity !== undefined && Number(cartAdd[2]) !== quantity) mismatch(['url']);
    if (facts.spec !== undefined && cartAdd[1] !== facts.spec.identity.asin) mismatch(['url']);
  }
  const grade = facts.grade;
  if (grade !== undefined) {
    const age = grade.now_ms - grade.last_success_ms;
    if (age < 0 || age > 48 * HOUR_MS) mismatch(['observedAt']);
    if (Math.abs(grade.now_ms - grade.provider_date_ms) > 48 * HOUR_MS) mismatch(['observedAt']);
    if (!grade.status_acceptable) mismatch(['availability']);
    if (!grade.listing_verified) mismatch(['url']);
    if (grade.pack_conflict) mismatch(['packMatch']);
  }
  return sortErrors(errors);
}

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
  // Chat v1 (spec 5)
  TextBlock,
  ThinkingBlock,
  MentionItem,
  MentionsBlock,
  UserBlock,
  HumanAnswer,
  DirectUserMsg,
  DirectResume,
  DirectToolResultFrame,
  DirectChatClientFrame,
  TurnStatus,
  ChatErrorCode,
  AgentAdvertisement,
  SessionReady,
  ResumeBegin,
  ResumeComplete,
  DirectControl,
  ToolUseBlock,
  ActivityStatus,
  ActivityBlock,
  JsonBlock,
  PublicToolResultBlock,
  ChatContent,
  TurnBeginFrame,
  DeltaFrame,
  BlockEndFrame,
  ToolUseFrame,
  ToolUseStartFrame,
  ActivityFrame,
  ChatMetaFrame,
  TurnEndFrame,
  ChatErrorFrame,
  PongFrame,
  ChatServerFrame,
  LegacyClientFrame,
  LegacyActivityEvent,
  LegacyTurnEndSentinel,
  LegacyToolProgressEvent,
  HistoricalToolUse,
  Highlight,
  RenderProductsInput,
  ShowProductRecommendationsInput,
  ShowProductDetailInput,
  ShowProductComparisonInput,
  ShowSupplementSuggestionsInput,
  McqQuestion,
  MultipleChoiceQuestionsInput,
  ServerToolInput,
  // Buying data (spec 6)
  GetBuyTargetsInput,
  DeliveryPin,
  BuyTargetsContext,
  Identity,
  Target,
  BuyTargets,
  TaskSettings,
  TaskCaps,
  TaskSpec,
  TaskStatus,
  TaskFailureCode,
  StartGrantSnapshot,
  BuyingClientToolName,
  TaskState,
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
