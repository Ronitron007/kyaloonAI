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
 * structural rule, or an invariant ID (`I01` to `I17`) for a contextual rule.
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

/**
 * True when a union branch failed because the input is not of its kind: the wrong base type,
 * the wrong `type` literal, or no match for the branch's own discriminator.
 */
function isKindMismatch(raw: ZodIssue): boolean {
  if (raw.code === 'invalid_type' && raw.path.length === 0) return true;
  const note = (raw as { note?: unknown }).note;
  if (raw.code === 'invalid_union' && note === 'No matching discriminator' && raw.path.length === 1) return true;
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

/**
 * Refuses input deeper than `limit` before zod recurses into it. Without this guard a deep
 * array makes a recursive schema throw RangeError from .safeParse.
 */
function depthGuarded<T extends z.ZodType>(limit: number, schema: T) {
  return z.preprocess((input, ctx) => {
    if (exceedsDepth(input, limit)) {
      ctx.addIssue({ code: 'custom', message: 'out_of_bounds', input, continue: false, params: { code: 'out_of_bounds' } });
    }
    return input;
  }, schema);
}

/** Bounded JSON: finite numbers, well-formed strings, depth 8, 100 keys per object, no prototype keys. */
export const JsonValue: z.ZodType<JsonValue> = depthGuarded(
  MAX_JSON_DEPTH,
  z.lazy(() =>
    z.union([z.null(), z.boolean(), z.number(), z.string().superRefine(unicodeCheck), z.array(JsonValue), guardedRecord(JsonValue, MAX_JSON_KEYS)]),
  ),
);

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

/**
 * A contract ID that a peer reports: any name and major. A peer on another version must
 * fail negotiation, not the socket frame, so ordinary chat keeps working (spec 14.2).
 */
export const ContractRef = obj({ name: z.string().regex(/^[a-z0-9-]{1,64}$/), major: int(1), hash: Sha256 });
export type ContractRef = z.infer<typeof ContractRef>;

/** Exact name, major and hash match. */
export function sameContract(a: ContractRef, b: ContractRef): boolean {
  return a.name === b.name && a.major === b.major && a.hash === b.hash;
}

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

/** Spec 4: a client socket envelope has at most 65,536 UTF-8 bytes. */
function clientFrameCap(frame: unknown, ctx: z.RefinementCtx): void {
  if (utf8ByteLength(JSON.stringify(frame)) > MAX_CLIENT_FRAME_BYTES) issue(ctx, 'out_of_bounds');
}

export const DirectChatClientFrame = z.discriminatedUnion('type', [DirectUserMsg, DirectResume, DirectToolResultFrame]).superRefine(clientFrameCap);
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
  'turn_busy',
  'stop_refused',
]);
export type ChatErrorCode = z.infer<typeof ChatErrorCode>;

/**
 * Spec 9.1: the server adds this to session_ready only when buying is enabled here. It takes
 * any protocol and contract version, so an older app still reads session_ready and keeps
 * ordinary chat (spec 14.2). decideAgentAgreement decides the version match.
 */
export const AgentAdvertisement = obj({ protocol: int(1), contracts: ContractRef });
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

/**
 * A stored tool_use read from history. It keeps old card data beyond the new display caps,
 * the 32 KiB input cap included. History is never executable: no reader may dispatch a
 * native call from it.
 */
export const HistoricalToolUse = obj({ type: z.literal('tool_use'), id: ToolUseId, name: ToolName, input: JsonObject });
export type HistoricalToolUse = z.infer<typeof HistoricalToolUse>;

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

/**
 * A public tool result in history: today, the stored MCQ answer row. Server results stay
 * private, and a device or server result object (it has a `source` key) is never public
 * history (spec 5.4).
 */
export const PublicToolResultBlock = obj({
  type: z.literal('tool_result'),
  tool_use_id: ToolUseId,
  content: z.array(z.discriminatedUnion('type', [TextBlock, JsonBlock])),
  is_error: z.boolean().optional(),
}).superRefine((block, ctx) => {
  block.content.forEach((part, i) => {
    const json = part.type === 'json' ? part.json : null;
    if (json !== null && typeof json === 'object' && !Array.isArray(json) && Object.prototype.hasOwnProperty.call(json, 'source')) {
      issue(ctx, 'invalid_format', ['content', i, 'json']);
    }
  });
});
export type PublicToolResultBlock = z.infer<typeof PublicToolResultBlock>;

/** Public content of live frames and of history. Its tool_use is the history form. */
export const ChatContent = z.discriminatedUnion('type', [TextBlock, ThinkingBlock, HistoricalToolUse, ActivityBlock, MentionsBlock, PublicToolResultBlock]);
export type ChatContent = z.infer<typeof ChatContent>;

export const TurnBeginFrame = obj({ type: z.literal('turn_begin'), turn_id: RunId, seq: Seq });
export type TurnBeginFrame = z.infer<typeof TurnBeginFrame>;

export const DeltaFrame = obj({ type: z.literal('delta'), seq: Seq, block: z.discriminatedUnion('type', [TextBlock, ThinkingBlock]) });
export type DeltaFrame = z.infer<typeof DeltaFrame>;

export const BlockEndFrame = obj({ type: z.literal('block_end'), seq: Seq, block: ChatContent });
export type BlockEndFrame = z.infer<typeof BlockEndFrame>;

/**
 * A v1 tool_use frame. The v1 frame cannot tell a live card from a replayed one, so its block
 * is the history form. Before it sends a live frame, the producer checks the input with
 * validateToolInput.
 */
export const ToolUseFrame = obj({ type: z.literal('tool_use'), seq: Seq, block: HistoricalToolUse });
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

/** The answer to abort, sent only to the socket that asked. */
export const AbortAckFrame = obj({
  type: z.literal('abort_ack'),
  turn_id: RunId,
  state: z.enum(['stopping', 'ended', 'unknown']),
});
export type AbortAckFrame = z.infer<typeof AbortAckFrame>;

/** A compatibility control. It renews no task and no auth. */
export const PongFrame = obj({ type: z.literal('pong') });
export type PongFrame = z.infer<typeof PongFrame>;

export const AckDisposition = z.enum(['accepted', 'duplicate', 'late_recorded', 'rejected']);
export type AckDisposition = z.infer<typeof AckDisposition>;

/**
 * Sent only after the durable commit. A successful WebSocket send is not an acknowledgement.
 * A direct v1 socket gets it for an MCQ answer. The phase-1 app drops frame types it does not know.
 */
export const ToolResultAck = obj({
  type: z.literal('tool_result_ack'),
  turn_id: Uuid,
  tool_use_id: ToolUseId,
  disposition: AckDisposition,
  result_seq: Seq.nullable(),
  code: z.literal('invalid_tool_result').optional(),
}).superRefine((ack, ctx) => {
  if (ack.disposition === 'rejected' && ack.code === undefined) issue(ctx, 'invalid_type', ['code']);
  if (ack.disposition !== 'rejected' && ack.code !== undefined) issue(ctx, 'unknown_key', ['code']);
});
export type ToolResultAck = z.infer<typeof ToolResultAck>;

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
  ToolResultAck,
  AbortAckFrame,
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

/** The live turn_end of the legacy relay: a turn_id and a seq, no resume_seq. */
export const LegacyTurnEndFrame = obj({ type: z.literal('turn_end'), turn_id: RunId, seq: Seq });
export type LegacyTurnEndFrame = z.infer<typeof LegacyTurnEndFrame>;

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

const LOWERCASE_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MAX_ANSWER_ITEMS = 5;
const MAX_ANSWER_CONDITIONS = 5;
const MAX_CONDITION_EVIDENCE = 2;
const MAX_EVIDENCE_TEXT = 300;

/** A UCUM code such as `g`, `ug`, `[IU]` or `%`, or `paise`. */
function unitCode() {
  return z.string().regex(/^[!-~]{1,16}$/);
}

function valueCode() {
  return z.string().regex(/^[a-z0-9][a-z0-9+._-]{0,63}$/);
}

/** An attribute, criterion or condition code, such as `protein_per_serving_g`. */
function answerCode() {
  return z.string().regex(/^[a-z][a-z0-9_]{0,63}$/);
}

function answerCondition() {
  return obj({
    id: answerCode(),
    label: line(1, MAX_DISPLAY_LABEL),
    need: z.enum(['must', 'prefer']),
    verdict: z.enum(['meets', 'fails', 'unknown']),
    evidence: z.array(obj({ criterion: answerCode().nullable(), text: line(1, MAX_EVIDENCE_TEXT) })).max(MAX_CONDITION_EVIDENCE),
  }).superRefine((condition, ctx) => {
    if (condition.verdict !== 'unknown' && condition.evidence.length === 0) issue(ctx, 'out_of_bounds', ['evidence']);
    const entries = new Set<string>();
    condition.evidence.forEach((entry, k) => {
      const key = JSON.stringify([entry.criterion, entry.text]);
      if (entries.has(key)) issue(ctx, 'invalid_format', ['evidence', k]);
      entries.add(key);
    });
  });
}

function answerClaim() {
  const keys = () => ({ attribute: answerCode(), label: line(1, MAX_DISPLAY_LABEL), unit: unitCode().optional() });
  const amount = () => obj({ shape: z.literal('amount'), num: z.number(), unit: unitCode() });
  const ratio = () => obj({ shape: z.literal('ratio'), a: z.number(), b: z.number().gt(0) });
  const span = () => obj({ shape: z.literal('span'), days: z.number().min(0) });
  return z.discriminatedUnion('comparator', [
    obj({
      ...keys(),
      comparator: z.literal('eq'),
      value: z.union([
        amount(),
        ratio(),
        span(),
        obj({ shape: z.literal('flag'), on: z.boolean() }),
        obj({ shape: z.literal('step'), scale: valueCode(), step: valueCode() }),
        obj({ shape: z.literal('choice'), code: valueCode(), of: valueCode() }),
        obj({ shape: z.literal('choice'), codes: z.array(valueCode()).min(1).max(20), of: valueCode() }),
      ]),
    }),
    obj({ ...keys(), comparator: z.enum(['gte', 'lte', 'gt', 'lt']), value: z.discriminatedUnion('shape', [amount(), ratio(), span()]) }),
    obj({
      ...keys(),
      comparator: z.literal('between'),
      value: obj({ shape: z.literal('range'), low: z.number().optional(), high: z.number().optional(), unit: unitCode() }).superRefine((range, ctx) => {
        const { low, high } = range;
        if ((low === undefined && high === undefined) || (low !== undefined && high !== undefined && low > high)) issue(ctx, 'invalid_format');
      }),
    }),
  ]);
}

/**
 * The gated answer card. The app gets name, brand and image by product_id, as for
 * render_products. It shows price, score, lane, health, claims and conditions from this card only,
 * because the gate checked these values.
 *
 * A producer keeps the whole card within MAX_TOOL_INPUT_BYTES, because the field limits permit a
 * larger card. A text limit counts UTF-16 code units. When a producer cuts a text, the text and its
 * "…" must fit the limit, and the cut must not split a surrogate pair.
 */
export const RenderAnswerCardInput = displayInput({
  find_id: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
  outcome: z.enum(['matches', 'no_fit', 'unknown', 'unresolved_identity', 'failure']),
  headline: line(1, MAX_DISPLAY_LABEL),
  items: z
    .array(
      obj({
        product_id: z.string().regex(LOWERCASE_UUID),
        rank: int(1, MAX_ANSWER_ITEMS),
        lane: z.enum(['match', 'unknown', 'weak']),
        price: obj({ paise: int(0, toPaise(1_000_000)), status: z.enum(['ok', 'stale', 'unresolved', 'delisted']), age_h: z.number().min(0).nullable() }).nullable(),
        health: z.array(obj({ population: z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/), result: z.enum(['caution', 'passes', 'not_assessed']) })),
        claims: z.array(answerClaim()).max(8),
        block: z.string().regex(LOWERCASE_UUID).nullable(),
        eval_final: z.number().min(0).max(10).nullable(),
        conditions: z.array(answerCondition()).max(MAX_ANSWER_CONDITIONS),
      }),
    )
    .max(MAX_ANSWER_ITEMS),
  left_out: z.array(obj({ reason: line(1, MAX_DISPLAY_LABEL), count: int(1) })),
  notes: z.array(line(1, MAX_DISPLAY_LABEL)).max(3),
}).superRefine((card, ctx) => {
  const products = new Set<string>();
  card.items.forEach((item, i) => {
    if (item.rank !== i + 1) issue(ctx, 'invalid_format', ['items', i, 'rank']);
    if (products.has(item.product_id)) issue(ctx, 'invalid_format', ['items', i, 'product_id']);
    products.add(item.product_id);
    const attributes = new Set<string>();
    item.claims.forEach((claim, j) => {
      if (attributes.has(claim.attribute)) issue(ctx, 'invalid_format', ['items', i, 'claims', j, 'attribute']);
      attributes.add(claim.attribute);
    });
    const conditions = new Set<string>();
    item.conditions.forEach((condition, j) => {
      if (conditions.has(condition.id)) issue(ctx, 'invalid_format', ['items', i, 'conditions', j, 'id']);
      conditions.add(condition.id);
    });
  });
});
export type RenderAnswerCardInput = z.infer<typeof RenderAnswerCardInput>;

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

function deviceTool(name: string, input: SchemaName, result: SchemaName): CapabilityContract {
  return { name, role: 'device', release: 'buying_v1', input, result, continuation: 'same_run', projection: 'device_activity', wait: { kind: 'heartbeat', ms: DEVICE_WAIT_MS } };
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
  'get_category_context',
  'find_products',
  'publish_answer',
];

export const CAPABILITY_CONTRACTS: readonly CapabilityContract[] = Object.freeze([
  ...SERVER_TOOL_NAMES.map((name) => serverTool(name)),
  displayTool('render_products', 'RenderProductsInput'),
  displayTool('render_answer_card', 'RenderAnswerCardInput'),
  displayTool('show_product_recommendations', 'ShowProductRecommendationsInput'),
  displayTool('show_product_detail', 'ShowProductDetailInput'),
  displayTool('show_product_comparison', 'ShowProductComparisonInput'),
  displayTool('show_supplement_suggestions', 'ShowSupplementSuggestionsInput'),
  humanTool('show_multiple_choice_questions', 'chat_v1', 'MultipleChoiceQuestionsInput', 'HumanAnswer'),
  humanTool('start_purchase_task', 'buying_v1', 'StartPurchaseTaskInput', 'StartPurchaseTaskResult'),
  deviceTool('browser_step', 'BrowserStep', 'StepResult'),
  deviceTool('confirm_listing', 'ConfirmListingInput', 'ConfirmListingResult'),
  deviceTool('request_handoff', 'RequestHandoffInput', 'RequestHandoffResult'),
  deviceTool('stop_at_payment', 'StopAtPaymentInput', 'StopAtPaymentResult'),
  serverTool('get_buy_targets', 'buying_v1', 'GetBuyTargetsInput', 'BuyTargets'),
  serverTool('abort_task', 'buying_v1', 'AbortTaskInput', 'AbortTaskResult'),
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
  checkPriceOrder(value.targets, report);
  const first = value.targets.find(isEligibleTarget);
  const expected = first === undefined ? 0 : maxUnitPriceInrFor(first.expectedPriceInr);
  if (toPaise(value.maxUnitPriceInr) !== toPaise(expected)) report('context_mismatch', ['maxUnitPriceInr'], 'I08');
}

/** Spec 6.2: eligible targets are sorted by price, lowest first. The fixed cap comes from the first. */
function checkPriceOrder(targets: readonly Target[], report: Report): void {
  let previous: number | null = null;
  targets.forEach((target, i) => {
    if (!isEligibleTarget(target)) return;
    const paise = toPaise(target.expectedPriceInr);
    if (previous !== null && paise < previous) report('context_mismatch', ['targets', i, 'expectedPriceInr'], 'I08');
    previous = paise;
  });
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
  checkPriceOrder(spec.targets, report);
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
// 7. Browser actions and results (spec 7)
// ============================================================================

/** A page class that the runtime saw. `search` permits no site-search action. */
export const Stage = z.enum(['search', 'listing', 'product', 'cart', 'login', 'address', 'slot', 'payment', 'confirmation', 'challenge', 'account', 'unknown']);
export type Stage = z.infer<typeof Stage>;

/** `option` occurs only below a combobox. */
export const Role = z.enum(['button', 'link', 'textbox', 'checkbox', 'radio', 'combobox', 'switch', 'tab', 'menuitem', 'spinbutton', 'slider', 'img', 'generic', 'option']);
export type Role = z.infer<typeof Role>;

export const FieldClass = z.enum([
  'quantity',
  'pincode',
  'coupon',
  'name',
  'phone',
  'email',
  'address_line1',
  'address_line2',
  'city',
  'state',
  'search',
  'password',
  'otp',
  'card',
  'cvv',
  'upi_pin',
  'pan',
  'aadhaar',
  'other',
]);
export type FieldClass = z.infer<typeof FieldClass>;

/** The agent never types into these fields, and their values never reach it (#73). */
export const SECRET_FIELD_CLASSES: readonly FieldClass[] = Object.freeze(['password', 'otp', 'card', 'cvv', 'upi_pin', 'pan', 'aadhaar'] as const);

export const ActionStatus = z.enum(['ok', 'no_effect', 'refused_user_control', 'not_run', 'commit_blocked', 'scope_blocked', 'timeout', 'outcome_unknown', 'aborted']);
export type ActionStatus = z.infer<typeof ActionStatus>;

/** The permitted reasons of each status (spec 7.3). The release 4 reasons (release 4 spec 6.1) come last in their lists. */
export const STATUS_REASONS = Object.freeze({
  ok: ['re_resolved'],
  no_effect: ['expect_failed', 'no_change'],
  timeout: ['wait_expired', 'deadline'],
  outcome_unknown: [
    'deadline',
    'process_terminated',
    'app_backgrounded',
    'app_restarted',
    'no_response',
    'cancel_timeout',
    'orphan_recovered',
    'invalid_result',
    'recovery_without_receipt',
    // Release 4: a script threw after it started, so part of it may have run.
    'script_error',
  ],
  not_run: [
    'after_failure',
    'after_navigation',
    'after_stage_change',
    'after_blocking_layer',
    'after_dialog',
    'after_new_tab',
    'ref_unknown',
    'ref_stale',
    'ref_ambiguous',
    'covered',
    'hidden',
    'disabled',
    'unstable',
    'not_editable',
    'not_select',
    'option_missing',
    'text_not_found',
    'target_unknown',
    'tab_missing',
    'no_history',
    'no_dialog',
    'dialog_open',
    'field_not_allowed',
    'stage_not_allowed',
    'capture_failed',
    'invalid_action',
    'not_sent',
    // Release 4: a selector, point or key that did not resolve, and the session, tab and device refusals.
    'selector_none',
    'selector_many',
    'point_outside',
    'key_unsupported',
    'tab_limit',
    'cookie_scope',
    'session_lock',
    'fetch_cross_site',
    'location_denied',
  ],
  commit_blocked: ['payment_stage', 'commit_method_selected', 'commit_label', 'cart_cta', 'submit_control', 'risky_toggle', 'account_stage', 'order_dialog'],
  scope_blocked: ['host_outside_scope', 'external_scheme'],
  refused_user_control: ['user_control'],
  aborted: ['user_stop'],
} as const);

type ReasonOf<S extends keyof typeof STATUS_REASONS> = (typeof STATUS_REASONS)[S][number];
const ALL_REASONS = [...new Set(Object.values(STATUS_REASONS).flat())] as [ReasonOf<keyof typeof STATUS_REASONS>, ...ReasonOf<keyof typeof STATUS_REASONS>[]];

export const ActionReason = z.enum(ALL_REASONS);
export type ActionReason = z.infer<typeof ActionReason>;

const AFTER_REASONS: ReadonlySet<string> = new Set(['after_failure', 'after_navigation', 'after_stage_change', 'after_blocking_layer', 'after_dialog', 'after_new_tab']);

export const HandoffKind = z.enum(['login', 'otp', 'captcha', 'location', 'address', 'approval', 'identity_check', 'outside_host', 'cart_cta', 'stuck']);
export type HandoffKind = z.infer<typeof HandoffKind>;

export const ApprovalKind = z.enum(['unit_price_over_cap', 'total_over_cap', 'unexpected_cart_line', 'substitute', 'coupon_side_effect', 'commit_method_selected']);
export type ApprovalKind = z.infer<typeof ApprovalKind>;

/** A model-supplied wait. No Expect can authorize an order action. */
export const Expect = z.discriminatedUnion('kind', [
  obj({ kind: z.literal('url_changes') }),
  obj({ kind: z.literal('url_contains'), value: text(1, 200) }),
  obj({ kind: z.literal('value_equals'), ref: Ref, value: text(0, 200) }),
  obj({ kind: z.literal('gone'), ref: Ref }),
  obj({ kind: z.literal('appears'), text: text(1, 120) }),
  obj({
    kind: z.literal('cart_count_delta'),
    delta: int(-5, 5).superRefine((value, ctx) => {
      if (value === 0) issue(ctx, 'out_of_bounds');
    }),
  }),
]);
export type Expect = z.infer<typeof Expect>;

const waitTimeout = () => int(100, MAX_MODEL_WAIT_MS);

/**
 * The keys that `press_key` may press (release 4 spec 4). `Space` is a `KeyboardEvent.code` name: the executor maps it
 * to key `" "` (code `Space`). The other names are `KeyboardEvent.key` values.
 */
export const KeyName = z.enum(['Enter', 'Tab', 'Escape', 'Backspace', 'Delete', 'Space', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown']);
export type KeyName = z.infer<typeof KeyName>;

/** What a read action puts into a `[read]` block of the observation (release 4 spec 4, 7.2). */
export const ReadKind = z.enum(['extract', 'text', 'readable', 'elements', 'page_info', 'collect', 'script', 'fetch', 'cookies', 'tabs', 'location']);
export type ReadKind = z.infer<typeof ReadKind>;

/** A cookie value or path reaches the native cookie builder. It refuses control characters and `;`, which would end the cookie attribute. */
function noControlOrSemicolonCheck(value: string, ctx: z.RefinementCtx): void {
  if (hasControlCharacter(value) || value.includes(';')) issue(ctx, 'invalid_format');
}

const COOKIE_NAME_UNITS = 128;

/** The characters of a cookie name (release 4 spec 5): no control character, no `=` and no `;`. The length is separate. */
function isCookieNameText(value: string): boolean {
  return !hasControlCharacter(value) && !/[=;]/.test(value);
}

/** One cookie of `set_cookies` (release 4 spec 5). Native code checks `domain` against the scope. */
export const CookieInput = obj({
  name: text(1, COOKIE_NAME_UNITS).superRefine((value, ctx) => {
    if (!isCookieNameText(value)) issue(ctx, 'invalid_format');
  }),
  value: text(0, 4000).superRefine(noControlOrSemicolonCheck),
  domain: Hostname.optional(),
  path: text(1, 200)
    .superRefine((value, ctx) => {
      if (!value.startsWith('/')) issue(ctx, 'invalid_format');
    })
    .superRefine(noControlOrSemicolonCheck)
    .optional(),
  secure: z.boolean().optional(),
  http_only: z.boolean().optional(),
  expires_at: EpochMs.optional(),
});
export type CookieInput = z.infer<typeof CookieInput>;

/** The only `settle` value. It skips the executor's settle after the action. Absent means the default (R11). */
const Settle = z.literal('skip');
/** An action whose registry row says `settle: 'auto'` permits this field (release 4 spec 5.1). */
const SETTLE_FIELD = { settle: Settle.optional() };

/**
 * The element target of release 4 spec 4: `ref`, or `selector` with an optional `match`, or `x` and `y`
 * in CSS pixels. The fields are optional and flat on the action object. I17 requires exactly one form.
 */
const TARGET_FIELDS = {
  ref: Ref.optional(),
  selector: text(1, 300).optional(),
  match: text(1, 120).optional(),
  x: int(0, 10_000).optional(),
  y: int(0, 10_000).optional(),
};

const SCROLL_DIRECTION = z.enum(['up', 'down']);
const SESSION_PRESET = z.enum(['mobile', 'desktop']);
const FETCH_HEADER_NAME = /^[A-Za-z0-9-]{1,64}$/;

/**
 * Every action branch that the model union and the native union share (release 4 spec 5, 8). The `navigate`
 * form that names a `target_id` and the `new_tab` forms differ, so each union adds its own: a model form names
 * a `target_id` alone, and a native form carries it with its `url`. Native code reuses these branches
 * (node 06 spec 12.1).
 * The target fields and `settle` also sit on `get_text`, `press_key` and the element form of `scroll`,
 * although spec 4 refuses some combinations on them (a point on `get_text` or `press_key`, `settle`
 * where the registry says none). I17 reports those combinations with its own rule.
 */
const BASE_ACTION_BRANCHES = [
  // Navigate (only last in a batch)
  obj({ type: z.literal('navigate'), url: HttpsUrl, ...SETTLE_FIELD }),
  obj({ type: z.literal('go_back'), ...SETTLE_FIELD }),
  obj({ type: z.literal('go_forward'), ...SETTLE_FIELD }),
  obj({ type: z.literal('reload'), ...SETTLE_FIELD }),
  // Read (at most two per batch)
  obj({ type: z.literal('get_text'), ...TARGET_FIELDS, max_chars: int(100, 6000).optional(), ...SETTLE_FIELD }),
  obj({ type: z.literal('get_readable') }),
  obj({ type: z.literal('find_elements'), selector: text(1, 300), match: text(1, 120).optional(), limit: int(1, 50).optional() }),
  obj({ type: z.literal('get_page_info') }),
  obj({ type: z.literal('extract'), query: text(1, 300) }),
  obj({ type: z.literal('screenshot'), full_page: z.literal(true).optional() }),
  // Act
  obj({ type: z.literal('click'), ...TARGET_FIELDS, expect: Expect.optional(), ...SETTLE_FIELD }),
  obj({ type: z.literal('input_text'), ...TARGET_FIELDS, text: text(1, 200), expect: Expect.optional(), ...SETTLE_FIELD }),
  obj({ type: z.literal('select_option'), ...TARGET_FIELDS, option_text: text(1, 120), expect: Expect.optional(), ...SETTLE_FIELD }),
  obj({ type: z.literal('hover'), ...TARGET_FIELDS, ...SETTLE_FIELD }),
  obj({ type: z.literal('press_key'), key: KeyName, ...TARGET_FIELDS, expect: Expect.optional(), ...SETTLE_FIELD }),
  obj({ type: z.literal('answer_dialog'), accept: z.literal(false) }),
  obj({ type: z.literal('answer_dialog'), accept: z.literal(true), text: text(1, 200).optional() }),
  // Scroll
  obj({ type: z.literal('scroll'), direction: SCROLL_DIRECTION, screens: z.number().gt(0).max(5).optional() }),
  obj({ type: z.literal('scroll'), ...TARGET_FIELDS, ...SETTLE_FIELD }),
  obj({ type: z.literal('scroll_to_text'), text: text(1, 120) }),
  obj({ type: z.literal('scroll_and_collect'), direction: SCROLL_DIRECTION, max_scrolls: int(1, 20).optional() }),
  // Wait (exactly one condition)
  obj({ type: z.literal('wait_for'), text_visible: text(1, 120), timeout_ms: waitTimeout() }),
  obj({ type: z.literal('wait_for'), url_contains: text(1, 200), timeout_ms: waitTimeout() }),
  obj({ type: z.literal('wait_for'), ref_gone: Ref, timeout_ms: waitTimeout() }),
  obj({ type: z.literal('wait_for'), dom_stable: z.literal(true), timeout_ms: waitTimeout() }),
  // Tabs (the model `new_tab` is added with the model union)
  obj({ type: z.literal('switch_tab'), index: int(0, 2) }),
  obj({ type: z.literal('close_tab'), index: int(0, 2) }),
  obj({ type: z.literal('list_tabs') }),
  // Session (set_user_agent and set_viewport only last)
  obj({ type: z.literal('get_cookies') }),
  obj({ type: z.literal('set_cookies'), cookies: z.array(CookieInput).min(1).max(20) }),
  obj({ type: z.literal('set_user_agent'), preset: SESSION_PRESET, ...SETTLE_FIELD }),
  obj({ type: z.literal('set_user_agent'), user_agent: text(1, 300).superRefine(noControlCheck), ...SETTLE_FIELD }),
  obj({ type: z.literal('set_viewport'), preset: SESSION_PRESET, ...SETTLE_FIELD }),
  obj({ type: z.literal('set_viewport'), width: int(320, 1920), height: int(480, 2400), ...SETTLE_FIELD }),
  // Power (at most one each per batch)
  obj({ type: z.literal('execute_js'), script: text(1, 8000), world: z.enum(['isolated', 'page']).optional(), ...SETTLE_FIELD }),
  obj({
    type: z.literal('fetch'),
    url: HttpsUrl,
    method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']).optional(),
    headers: guardedRecord(text(0, 500).superRefine(noControlCheck), 20, z.string().regex(FETCH_HEADER_NAME)).optional(),
    body: text(0, 16_000).optional(),
  }),
  // Device
  obj({ type: z.literal('get_location') }),
] as const;

/**
 * The model action union of release 4 spec 5: 39 branches. Zod 3.25.76 cannot nest a plain union in a
 * discriminated one. The refinement holds the rules that structure cannot say: I17 and the `fetch`
 * field rules (`checkModelActionFields`).
 */
export const Action = z
  .union([
    ...BASE_ACTION_BRANCHES,
    obj({ type: z.literal('navigate'), target_id: shortId(), ...SETTLE_FIELD }),
    obj({ type: z.literal('new_tab'), target_id: shortId().optional(), url: HttpsUrl.optional(), ...SETTLE_FIELD }),
  ])
  .superRefine(refineWith(checkModelActionFields));
export type Action = z.infer<typeof Action>;

/** The 31 action types, in the order of the release 4 spec 5.1 table. */
export const ActionType = z.enum([
  'navigate',
  'go_back',
  'go_forward',
  'reload',
  'get_text',
  'get_readable',
  'find_elements',
  'get_page_info',
  'extract',
  'screenshot',
  'click',
  'input_text',
  'select_option',
  'hover',
  'press_key',
  'answer_dialog',
  'scroll',
  'scroll_to_text',
  'scroll_and_collect',
  'wait_for',
  'new_tab',
  'switch_tab',
  'close_tab',
  'list_tabs',
  'get_cookies',
  'set_cookies',
  'set_user_agent',
  'set_viewport',
  'execute_js',
  'fetch',
  'get_location',
]);
export type ActionType = z.infer<typeof ActionType>;

export type ActionGroup = 'navigate' | 'read' | 'act' | 'scroll' | 'wait' | 'tabs' | 'session' | 'power' | 'device';
export type SafetyClass = 'scope' | 'order' | 'secret' | 'redact' | 'mask' | 'session_lock' | 'power' | 'consent' | 'none';

/**
 * One row per action type (release 4 spec 5.1): structural metadata that the prompt builder and the
 * executors read. `safety` is a label for later guardrails. Nothing enforces it in the alpha.
 */
export interface BrowserActionContract {
  readonly type: ActionType;
  readonly group: ActionGroup;
  /** Non-null for the 11 read actions that produce a `[read]` block. `screenshot` makes a screenshot_id instead. */
  readonly read_kind: ReadKind | null;
  /** A timeout after it is an unknown outcome. */
  readonly side_effect: boolean;
  /** Only last in a batch. */
  readonly navigation: boolean;
  /** `auto` permits the `settle` field. */
  readonly settle: 'auto' | 'none';
  /** The executor's default, capped by the step. */
  readonly default_deadline_ms: number;
  readonly safety: SafetyClass;
}

/** The table of release 4 spec 5.1, row by row. */
export const BROWSER_ACTION_CONTRACTS: readonly BrowserActionContract[] = Object.freeze(
  (
    [
      { type: 'navigate', group: 'navigate', read_kind: null, side_effect: true, navigation: true, settle: 'auto', default_deadline_ms: 30000, safety: 'scope' },
      { type: 'go_back', group: 'navigate', read_kind: null, side_effect: true, navigation: true, settle: 'auto', default_deadline_ms: 15000, safety: 'scope' },
      { type: 'go_forward', group: 'navigate', read_kind: null, side_effect: true, navigation: true, settle: 'auto', default_deadline_ms: 15000, safety: 'scope' },
      { type: 'reload', group: 'navigate', read_kind: null, side_effect: true, navigation: true, settle: 'auto', default_deadline_ms: 15000, safety: 'scope' },
      { type: 'get_text', group: 'read', read_kind: 'text', side_effect: false, navigation: false, settle: 'none', default_deadline_ms: 10000, safety: 'redact' },
      { type: 'get_readable', group: 'read', read_kind: 'readable', side_effect: false, navigation: false, settle: 'none', default_deadline_ms: 10000, safety: 'redact' },
      { type: 'find_elements', group: 'read', read_kind: 'elements', side_effect: false, navigation: false, settle: 'none', default_deadline_ms: 10000, safety: 'redact' },
      { type: 'get_page_info', group: 'read', read_kind: 'page_info', side_effect: false, navigation: false, settle: 'none', default_deadline_ms: 10000, safety: 'none' },
      { type: 'extract', group: 'read', read_kind: 'extract', side_effect: false, navigation: false, settle: 'none', default_deadline_ms: 10000, safety: 'redact' },
      { type: 'screenshot', group: 'read', read_kind: null, side_effect: false, navigation: false, settle: 'none', default_deadline_ms: 5000, safety: 'mask' },
      { type: 'click', group: 'act', read_kind: null, side_effect: true, navigation: false, settle: 'auto', default_deadline_ms: 10000, safety: 'order' },
      { type: 'input_text', group: 'act', read_kind: null, side_effect: true, navigation: false, settle: 'auto', default_deadline_ms: 10000, safety: 'secret' },
      { type: 'select_option', group: 'act', read_kind: null, side_effect: true, navigation: false, settle: 'auto', default_deadline_ms: 10000, safety: 'order' },
      { type: 'hover', group: 'act', read_kind: null, side_effect: false, navigation: false, settle: 'auto', default_deadline_ms: 10000, safety: 'none' },
      { type: 'press_key', group: 'act', read_kind: null, side_effect: true, navigation: false, settle: 'auto', default_deadline_ms: 10000, safety: 'order' },
      { type: 'answer_dialog', group: 'act', read_kind: null, side_effect: true, navigation: false, settle: 'none', default_deadline_ms: 5000, safety: 'order' },
      { type: 'scroll', group: 'scroll', read_kind: null, side_effect: false, navigation: false, settle: 'none', default_deadline_ms: 5000, safety: 'none' },
      { type: 'scroll_to_text', group: 'scroll', read_kind: null, side_effect: false, navigation: false, settle: 'none', default_deadline_ms: 5000, safety: 'none' },
      { type: 'scroll_and_collect', group: 'scroll', read_kind: 'collect', side_effect: false, navigation: false, settle: 'none', default_deadline_ms: 30000, safety: 'redact' },
      { type: 'wait_for', group: 'wait', read_kind: null, side_effect: false, navigation: false, settle: 'none', default_deadline_ms: 10000, safety: 'none' },
      { type: 'new_tab', group: 'tabs', read_kind: null, side_effect: true, navigation: true, settle: 'auto', default_deadline_ms: 30000, safety: 'scope' },
      { type: 'switch_tab', group: 'tabs', read_kind: null, side_effect: true, navigation: true, settle: 'none', default_deadline_ms: 5000, safety: 'scope' },
      { type: 'close_tab', group: 'tabs', read_kind: null, side_effect: true, navigation: true, settle: 'none', default_deadline_ms: 5000, safety: 'scope' },
      { type: 'list_tabs', group: 'tabs', read_kind: 'tabs', side_effect: false, navigation: false, settle: 'none', default_deadline_ms: 5000, safety: 'none' },
      { type: 'get_cookies', group: 'session', read_kind: 'cookies', side_effect: false, navigation: false, settle: 'none', default_deadline_ms: 5000, safety: 'secret' },
      { type: 'set_cookies', group: 'session', read_kind: null, side_effect: true, navigation: false, settle: 'none', default_deadline_ms: 5000, safety: 'secret' },
      { type: 'set_user_agent', group: 'session', read_kind: null, side_effect: true, navigation: true, settle: 'auto', default_deadline_ms: 30000, safety: 'session_lock' },
      { type: 'set_viewport', group: 'session', read_kind: null, side_effect: true, navigation: true, settle: 'auto', default_deadline_ms: 30000, safety: 'session_lock' },
      { type: 'execute_js', group: 'power', read_kind: 'script', side_effect: true, navigation: false, settle: 'auto', default_deadline_ms: 45000, safety: 'power' },
      { type: 'fetch', group: 'power', read_kind: 'fetch', side_effect: true, navigation: false, settle: 'none', default_deadline_ms: 30000, safety: 'power' },
      { type: 'get_location', group: 'device', read_kind: 'location', side_effect: false, navigation: false, settle: 'none', default_deadline_ms: 10000, safety: 'consent' },
    ] satisfies BrowserActionContract[]
  ).map((contract) => Object.freeze(contract)),
);

const BROWSER_ACTION_BY_TYPE: ReadonlyMap<ActionType, BrowserActionContract> = new Map(BROWSER_ACTION_CONTRACTS.map((contract) => [contract.type, contract]));

/** The registry row of an action type. */
export function getBrowserActionContract(type: ActionType): BrowserActionContract {
  const contract = BROWSER_ACTION_BY_TYPE.get(type);
  if (contract === undefined) throw new Error(`no browser action contract for ${type}`);
  return contract;
}

/** Actions that can change merchant state. A timeout after one of them is an unknown outcome. */
export const SIDE_EFFECT_ACTIONS: readonly ActionType[] = Object.freeze(BROWSER_ACTION_CONTRACTS.filter((contract) => contract.side_effect).map((contract) => contract.type));

/**
 * The fields of an action that the field rules read. Every branch of the model union and of the native
 * union fits this shape, so one check serves both unions.
 */
interface ActionFields {
  type: ActionType;
  ref?: number | undefined;
  selector?: string | undefined;
  match?: string | undefined;
  x?: number | undefined;
  y?: number | undefined;
  settle?: 'skip' | undefined;
  direction?: 'up' | 'down' | undefined;
  target_id?: string | undefined;
  url?: string | undefined;
  method?: string | undefined;
  body?: string | undefined;
  headers?: Readonly<Record<string, string>> | undefined;
}

/** I17 rule 1: these actions take exactly one target form. */
const TARGET_REQUIRED_ACTIONS: ReadonlySet<ActionType> = new Set<ActionType>(['click', 'input_text', 'select_option', 'hover']);
/** I17 rule 2: these actions take at most one target form, and only `ref` or `selector`. */
const TARGET_OPTIONAL_ACTIONS: ReadonlySet<ActionType> = new Set<ActionType>(['get_text', 'press_key']);
/** The methods that permit a `fetch` body. An absent method is GET. */
const FETCH_BODY_METHODS: ReadonlySet<string> = new Set(['POST', 'PUT', 'PATCH']);
/** Lower-cased `fetch` header names that the model may not set. The browser owns them. */
const REFUSED_FETCH_HEADERS: ReadonlySet<string> = new Set(['cookie', 'cookie2', 'host', 'content-length']);

/**
 * I17 `action_target_form` and the `fetch` field rules (release 4 spec 4, 5). The target fields are optional
 * on every branch that takes them, so structure accepts forms that these rules refuse. An I17 failure is
 * `context_mismatch`: at the action when it concerns the whole target, at the field when it concerns one field.
 * A header failure is `invalid_format` with the structural rule ID, as spec 9 says.
 * Rule 6 of I17 (no other action has a target field or `settle`) needs no check: the branches are strict.
 */
function checkActionFields(action: ActionFields, report: Report): void {
  const { type } = action;
  const hasPoint = action.x !== undefined || action.y !== undefined;
  const forms = [action.ref !== undefined, action.selector !== undefined, hasPoint].filter(Boolean).length;
  if (TARGET_REQUIRED_ACTIONS.has(type) || (type === 'scroll' && action.direction === undefined)) {
    // Rules 1 and 3. A lone x or y is not a point.
    if (forms !== 1 || (action.x === undefined) !== (action.y === undefined)) report('context_mismatch', [], 'I17');
  } else if (TARGET_OPTIONAL_ACTIONS.has(type)) {
    // Rule 2.
    if (forms > 1 || hasPoint) report('context_mismatch', [], 'I17');
  }
  // Rule 4. `find_elements` has its own selector, so its match always has one.
  if (action.match !== undefined && action.selector === undefined) report('context_mismatch', ['match'], 'I17');
  // Rule 5.
  if (action.settle !== undefined && getBrowserActionContract(type).settle !== 'auto') report('context_mismatch', ['settle'], 'I17');
  if (type !== 'fetch') return;
  if (action.body !== undefined && !FETCH_BODY_METHODS.has(action.method ?? 'GET')) report('context_mismatch', ['body'], 'I17');
  const names = new Set<string>();
  for (const name of Object.keys(action.headers ?? {})) {
    const lower = name.toLowerCase();
    if (REFUSED_FETCH_HEADERS.has(lower) || names.has(lower)) report('invalid_format', ['headers']);
    names.add(lower);
  }
}

/**
 * The refinement of the model `Action`: the shared field rules, and the model-only rule of I17 that a
 * `new_tab` names a `target_id` or a `url`, not both. A native `new_tab` carries both (release 4 spec 8),
 * so `NativeAction` uses `checkActionFields` alone.
 */
function checkModelActionFields(action: ActionFields, report: Report): void {
  checkActionFields(action, report);
  if (action.type === 'new_tab' && action.target_id !== undefined && action.url !== undefined) report('context_mismatch', [], 'I17');
}

/** The most actions with a read kind in one step (release 4 spec 5.2). */
const MAX_READS_PER_STEP = 2;
/** At most one of each in a step (release 4 spec 5.2). */
const ONE_PER_STEP: ReadonlySet<ActionType> = new Set<ActionType>(['screenshot', 'execute_js', 'fetch']);

/**
 * I03 `action_batch_order` (release 4 spec 5.2). The registry says which actions are navigation actions
 * and which have a read kind. A `screenshot` has no read kind: it counts against its own limit.
 */
function checkActionBatch(step: { actions: readonly { type: ActionType }[] }, report: Report): void {
  const seen = new Set<ActionType>();
  let reads = 0;
  step.actions.forEach((action, i) => {
    const contract = getBrowserActionContract(action.type);
    if (contract.navigation && i !== step.actions.length - 1) report('invalid_format', ['actions', i], 'I03');
    if (action.type === 'answer_dialog' && i !== 0) report('invalid_format', ['actions', i], 'I03');
    if (ONE_PER_STEP.has(action.type)) {
      if (seen.has(action.type)) report('out_of_bounds', ['actions', i], 'I03');
      seen.add(action.type);
    }
    if (contract.read_kind !== null && ++reads > MAX_READS_PER_STEP) report('out_of_bounds', ['actions', i], 'I03');
  });
}

export const BrowserStep = obj({ status_line: StatusLine, actions: z.array(Action).min(1).max(4) }).superRefine(refineWith(checkActionBatch));
export type BrowserStep = z.infer<typeof BrowserStep>;

/**
 * The scope rule of release 4 spec 5.3: the host of the URL is inside the scope hosts of the task's targets, the union of
 * their `scopeHosts` (`isHostInScope`). A URL with no readable host is outside it.
 */
function isUrlInTaskScope(url: string, spec: TaskSpec): boolean {
  const host = hostOfUrl(url);
  return host !== null && isHostInScope(host, spec.targets.flatMap((target) => target.scopeHosts));
}

/**
 * I08 for a browser step (release 4 spec 5.3). A `target_id` of `navigate` or `new_tab` must be a target of the
 * pinned TaskSpec, and the host of a `navigate.url` or `new_tab.url` must be inside the scope hosts of the task's
 * targets. Native code checks `navigate.url` and `new_tab.url` again (I15). This check does not read `fetch.url`:
 * same-site is a native rule that needs the current page.
 */
export function validateBrowserStepForTask(step: BrowserStep, spec: TaskSpec): ContractError[] {
  const ids = new Set(spec.targets.map((target) => target.targetId));
  const errors: ContractError[] = [];
  step.actions.forEach((action, i) => {
    if (action.type !== 'navigate' && action.type !== 'new_tab') return;
    if ('target_id' in action && action.target_id !== undefined && !ids.has(action.target_id)) errors.push(contextError('I08', ['actions', i, 'target_id']));
    if ('url' in action && action.url !== undefined && !isUrlInTaskScope(action.url, spec)) errors.push(contextError('I08', ['actions', i, 'url']));
  });
  return sortErrors(errors);
}

/** I04, the part that one result can check alone: status and reason pairs, ref_hint, timeouts. */
function checkActionResult(result: ActionResultShape, report: Report): void {
  const allowed: readonly string[] = STATUS_REASONS[result.status];
  if (result.reason === undefined) {
    if (result.status !== 'ok') report('invalid_type', ['reason'], 'I04');
  } else if (!allowed.includes(result.reason)) {
    report('invalid_format', ['reason'], 'I04');
  }
  const hintRequired = result.status === 'ok' && result.reason === 're_resolved';
  const hintAllowed = hintRequired || (result.status === 'not_run' && result.reason === 'covered');
  if (hintRequired && result.ref_hint === undefined) report('invalid_type', ['ref_hint'], 'I04');
  if (!hintAllowed && result.ref_hint !== undefined) report('unknown_key', ['ref_hint'], 'I04');
  if (result.status === 'timeout' && SIDE_EFFECT_ACTIONS.includes(result.type)) report('invalid_format', ['status'], 'I04');
}

const ActionResultShape = obj({
  index: int(0, 3),
  type: ActionType,
  ref: Ref.optional(),
  target_id: shortId().optional(),
  status: ActionStatus,
  reason: ActionReason.optional(),
  ref_hint: Ref.optional(),
  detail: line(1, 200).optional(),
  ms: DurationMs.optional(),
});
type ActionResultShape = z.infer<typeof ActionResultShape>;

/** `detail` is code-generated text, never page text. */
export const ActionResult = ActionResultShape.superRefine(refineWith(checkActionResult));
export type ActionResult = z.infer<typeof ActionResult>;

export const SIGNAL_KEYS = Object.freeze([
  'cart_count',
  'price_inr',
  'cart_total_inr',
  'commit_method_selected',
  'out_of_stock',
  'challenge',
  'agent_block',
  'identity_check',
  'login_wall',
  'otp_prompt',
  'location_prompt',
  'app_wall',
  'dialog_open',
] as const);

export const CommitMethod = z.enum(['none', 'cod', 'wallet', 'saved_card', 'upi_reserve', 'unknown']);
export type CommitMethod = z.infer<typeof CommitMethod>;

export const Signals = obj({
  cart_count: int(0, 999).optional(),
  price_inr: InrAmount.optional(),
  cart_total_inr: InrAmount.optional(),
  commit_method_selected: CommitMethod.optional(),
  out_of_stock: z.boolean().optional(),
  challenge: z.boolean().optional(),
  agent_block: z.boolean().optional(),
  identity_check: z.boolean().optional(),
  login_wall: z.boolean().optional(),
  otp_prompt: z.boolean().optional(),
  location_prompt: z.boolean().optional(),
  app_wall: z.boolean().optional(),
  dialog_open: z.boolean().optional(),
});
export type Signals = z.infer<typeof Signals>;

export const ObservationMeta = obj({
  format: z.literal(2),
  truncated: z.boolean(),
  omitted_items: int(0),
  fallback: z.enum(['budget', 'loading', 'process_terminated']).optional(),
});
export type ObservationMeta = z.infer<typeof ObservationMeta>;

const PAGE_SNAPSHOT_FIELDS = {
  observation: text(0, OBSERVATION_MAX_UNITS),
  stage: Stage,
  url: SnapshotUrl,
  tab: obj({ index: int(0, 2), count: int(1, 3) }),
  signals: Signals,
  observation_meta: ObservationMeta,
  withheld: z.literal('user_control').optional(),
};

/** The structured part of a snapshot that does not need the observation grammar. */
function checkSnapshotFields(snapshot: { tab: { index: number; count: number } }, report: Report): void {
  if (snapshot.tab.index >= snapshot.tab.count) report('context_mismatch', ['tab', 'index'], 'I06');
}

/** The unrefined page snapshot. A native step reply uses it with its own I06 rule (release 4 spec 7.3, 8). */
const PageSnapshotShape = obj(PAGE_SNAPSHOT_FIELDS);
type PageSnapshotShape = z.infer<typeof PageSnapshotShape>;

/**
 * A plain page observation and its structured fields: the page of `observe`, `load_url` and every other use.
 * I06 and I07 tie the text to the fields. A plain snapshot has no `[read]` block and no `[last]` section.
 */
export const PageSnapshot = PageSnapshotShape.superRefine(
  refineWith((snapshot: PageSnapshotShape, report) => {
    checkSnapshotFields(snapshot, report);
    checkObservation(snapshot, { kind: 'snapshot' }, report);
  }),
);
export type PageSnapshot = z.infer<typeof PageSnapshot>;

export const StepRejectReason = z.enum(['invalid_call', 'contract_mismatch', 'no_running_task']);
export type StepRejectReason = z.infer<typeof StepRejectReason>;

export const StepTimings = obj({ act_ms: DurationMs, settle_ms: DurationMs, observe_ms: DurationMs, bridge_ms: DurationMs.optional() });
export type StepTimings = z.infer<typeof StepTimings>;

/** I05 `result_execution_order`. Server outcomes do not use it. */
export function validateResultOrder(results: readonly Pick<ActionResult, 'status' | 'reason'>[]): ContractError[] {
  const errors: ContractError[] = [];
  const isSuffix = (result: Pick<ActionResult, 'status' | 'reason'>) =>
    (result.status === 'not_run' && result.reason !== undefined && AFTER_REASONS.has(result.reason)) ||
    result.status === 'refused_user_control' ||
    result.status === 'aborted';
  let i = 0;
  while (i < results.length && results[i]?.status === 'ok') i += 1;
  if (results[i]?.status === 'outcome_unknown') {
    while (results[i]?.status === 'outcome_unknown') i += 1;
  } else if (i < results.length && !isSuffix(results[i] ?? { status: 'ok' })) {
    i += 1;
  }
  for (; i < results.length; i += 1) {
    const result = results[i];
    if (result !== undefined && !isSuffix(result)) errors.push({ code: 'invalid_format', path: jsonPointer(['results', i]), rule: 'I05' });
  }
  const first = results[0];
  if (first?.reason !== undefined && AFTER_REASONS.has(first.reason)) {
    errors.push({ code: 'invalid_format', path: jsonPointer(['results', 0, 'reason']), rule: 'I05' });
  }
  return sortErrors(errors);
}

type StepResultShape = z.infer<typeof StepResultShape>;

/** The checks of a phone step result that need no call: I04 (index, rejected), I05, I06, I07. */
function checkStepResult(result: StepResultShape, report: Report): void {
  checkSnapshotFields(result, report);
  if ((result.rejected !== undefined) !== (result.results.length === 0)) report('context_mismatch', ['rejected'], 'I04');
  result.results.forEach((actionResult, i) => {
    if (actionResult.index !== i) report('context_mismatch', ['results', i, 'index'], 'I04');
  });
  if (result.rejected === undefined) {
    for (const error of validateResultOrder(result.results)) report(error.code, pointerSegments(error.path), error.rule);
  }
  checkObservation(result, { kind: 'step_result', step: result }, report);
}

const StepResultShape = obj({
  ...PAGE_SNAPSHOT_FIELDS,
  source: z.literal('phone'),
  tool_use_id: ToolUseId,
  results: z.array(ActionResult).max(4),
  rejected: obj({ reason: StepRejectReason }).optional(),
  timings: StepTimings,
  takeover_ms: DurationMs.optional(),
  screenshot_id: ScreenshotId.optional(),
});

/** The device result of browser_step: a page snapshot plus one result per action. */
export const StepResult = StepResultShape.superRefine(refineWith(checkStepResult));
export type StepResult = z.infer<typeof StepResult>;

/** Splits a JSON pointer back into segments. Numeric segments become numbers. */
function pointerSegments(pointer: string): PathSegment[] {
  if (pointer === '') return [];
  return pointer
    .slice(1)
    .split('/')
    .map((segment) => segment.replace(/~1/g, '/').replace(/~0/g, '~'))
    .map((segment) => (/^\d+$/.test(segment) ? Number(segment) : segment));
}

/**
 * The echo rule of I04 (release 4 spec 6.2, R13). A result of an action has `ref` when the action used the
 * `ref` form, and `target_id` when `navigate` or `new_tab` named a target ID. A selector, a point or a URL is
 * never echoed: a result for those forms has neither field. A field that is not echoed is absent, not `undefined`.
 */
export function actionEcho(action: Action): { ref?: number; target_id?: string } {
  const echo: { ref?: number; target_id?: string } = {};
  if ('ref' in action && action.ref !== undefined) echo.ref = action.ref;
  if ((action.type === 'navigate' || action.type === 'new_tab') && 'target_id' in action && action.target_id !== undefined) echo.target_id = action.target_id;
  return echo;
}

/**
 * I04 `result_matches_call` against the call, plus the call-free checks of the result. Echoes follow `actionEcho`.
 * The persisted call input is the authority, never a client-supplied tool name.
 */
export function validateStepResultForCall(call: BrowserStep, result: StepResult): ContractError[] {
  const errors = collect('StepResult', checkStepResult, result);
  if (result.rejected === undefined) {
    if (result.results.length !== call.actions.length) errors.push(contextError('I04', ['results']));
    result.results.forEach((actionResult, i) => {
      const action = call.actions[i];
      if (action === undefined) return;
      if (actionResult.type !== action.type) errors.push(contextError('I04', ['results', i, 'type']));
      const echo = actionEcho(action);
      if (actionResult.ref !== echo.ref) errors.push(contextError('I04', ['results', i, 'ref']));
      if (actionResult.target_id !== echo.target_id) errors.push(contextError('I04', ['results', i, 'target_id']));
    });
  }
  if (utf8ByteLength(JSON.stringify(result)) > MAX_DEVICE_RESULT_BYTES) errors.push({ code: 'out_of_bounds', path: '', rule: 'I07' });
  return sortErrors(errors);
}

export const ServerCause = z.enum([
  'no_response',
  'cancel_timeout',
  'orphan_recovered',
  'invalid_result',
  'invalid_input',
  'dropped_parallel',
  'no_running_task',
  'no_targets',
  'executor_unavailable',
]);
export type ServerCause = z.infer<typeof ServerCause>;

export const SERVER_UNKNOWN_NOTE = 'Outcome unknown. Observe before any action.';
export const INVALID_RESULT_NOTE_PREFIX = 'The phone result was invalid.';

/** Only the server creates this type. A phone result with source `server` fails its schema. */
export const ServerToolResult = obj({
  source: z.literal('server'),
  tool_use_id: ToolUseId,
  cause: ServerCause,
  results: z.array(ActionResult).max(4).optional(),
  note: line(1, 500),
  created_at: IsoTime,
});
export type ServerToolResult = z.infer<typeof ServerToolResult>;

const UNKNOWN_CAUSES: ReadonlySet<string> = new Set(['no_response', 'cancel_timeout', 'orphan_recovered', 'invalid_result']);

/**
 * The rules of spec 7.4 for a server outcome of a known call. Under `executor_unavailable`, an
 * issued call reports `outcome_unknown`/`no_response` for every action, and an unsent call
 * reports `not_run`/`not_sent` for every action (node 07 section 8.1). The fixed unknown note
 * binds device calls only: a human wait that expires gets its own code-owned note.
 */
export function validateServerToolResult(call: { name: string; input: unknown }, result: ServerToolResult): ContractError[] {
  const errors: ContractError[] = [];
  const mismatch = (segments: PathSegment[]) => errors.push(contextError('I04', segments));
  if (result.cause === 'no_targets' && call.name !== 'start_purchase_task') mismatch(['cause']);
  const step = call.name === 'browser_step' ? BrowserStep.safeParse(call.input) : null;
  const actions = step?.success === true ? step.data.actions : null;
  const results = result.results;
  const expectsResults = actions !== null && result.cause !== 'invalid_input' && result.cause !== 'no_targets';
  if (!expectsResults) {
    if (results !== undefined) mismatch(['results']);
  } else if (results === undefined || results.length !== actions.length) {
    mismatch(['results']);
  } else {
    const issued = results[0]?.status === 'outcome_unknown';
    results.forEach((actionResult, i) => {
      const action = actions[i];
      if (action === undefined) return;
      if (actionResult.index !== i || actionResult.type !== action.type) mismatch(['results', i]);
      const echo = actionEcho(action);
      if (actionResult.ref !== echo.ref) mismatch(['results', i, 'ref']);
      if (actionResult.target_id !== echo.target_id) mismatch(['results', i, 'target_id']);
      const unknown = actionResult.status === 'outcome_unknown';
      const notSent = actionResult.status === 'not_run' && actionResult.reason === 'not_sent';
      if (UNKNOWN_CAUSES.has(result.cause) && !(unknown && actionResult.reason === result.cause)) mismatch(['results', i, 'reason']);
      if ((result.cause === 'dropped_parallel' || result.cause === 'no_running_task') && !notSent) mismatch(['results', i, 'reason']);
      if (result.cause === 'executor_unavailable') {
        if (issued && !unknown) mismatch(['results', i, 'status']);
        else if (issued && actionResult.reason !== 'no_response') mismatch(['results', i, 'reason']);
        else if (!issued && !notSent) mismatch(['results', i, 'status']);
      }
    });
  }
  if (UNKNOWN_CAUSES.has(result.cause) && getCapabilityContract(call.name)?.role === 'device') {
    const prefixed = `${INVALID_RESULT_NOTE_PREFIX} ${SERVER_UNKNOWN_NOTE}`;
    const ok = result.note === SERVER_UNKNOWN_NOTE || (result.cause === 'invalid_result' && result.note === prefixed);
    if (!ok) mismatch(['note']);
  }
  return sortErrors(errors);
}

// ============================================================================
// 8. Observation format 2 (spec 11, release 4 spec 7)
// ============================================================================

export const OBSERVATION_OPEN = '<<PAGE>>';
export const OBSERVATION_CLOSE = '<</PAGE>>';
/** The only generated redaction marker. Trusted code inserts it after page-character substitution. */
export const SECRET_MARKER = '{{secret}}';

const PAGE_LESS_THAN = '\u2039';
const PAGE_LEFT_BRACE = '\uff5b';

/** Replaces page-originated `<` and `{`. This is not an injection-proofing guarantee. */
export function sanitizePageText(raw: string): string {
  return raw.replace(/</g, PAGE_LESS_THAN).replace(/\{/g, PAGE_LEFT_BRACE);
}

/** Reverses the two substitutions. Use it only to match a model-selected string against the DOM. */
export function restorePageText(value: string): string {
  return value.replace(/\u2039/g, '<').replace(/\uff5b/g, '{');
}

/** A page-derived string as one JSON string literal, after the substitutions. */
export function renderPageString(raw: string): string {
  return quote(sanitizePageText(raw));
}

const DIALOG_KINDS = ['alert', 'confirm', 'prompt', 'beforeunload'] as const;
const LAYER_KINDS = ['bottom_sheet', 'modal', 'banner', 'app_wall', 'overlay'] as const;
const FRAME_CLASSES = ['payment', 'login', 'challenge', 'other'] as const;
const UNAVAILABLE_REASONS = ['dialog_open', 'loading', 'process_terminated', 'budget'] as const;
const POSITIONS = ['sticky_top', 'sticky_bottom', 'fixed'] as const;
const FLAG_ATTRIBUTES = ['checked', 'selected', 'disabled', 'required', 'expanded', 'collapsed'] as const;
const ATTRIBUTE_NAMES = [...FLAG_ATTRIBUTES, 'value', 'field', 'pos', 'options'] as const;
const ELEMENT_ROLES = Role.options.filter((role): role is Exclude<Role, 'option'> => role !== 'option');

export type DialogKind = (typeof DIALOG_KINDS)[number];
export type LayerKind = (typeof LAYER_KINDS)[number];
export type FrameClass = (typeof FRAME_CLASSES)[number];
export type UnavailableReason = (typeof UNAVAILABLE_REASONS)[number];
export type ElementPosition = (typeof POSITIONS)[number];

export interface ObservationAttributes {
  checked?: true;
  selected?: true;
  disabled?: true;
  required?: true;
  expanded?: true;
  collapsed?: true;
  value?: string;
  field?: FieldClass;
  pos?: ElementPosition;
  options?: number;
}

export interface ObservationOption {
  text: string;
  selected: boolean;
}

export type ObservationItem =
  | { kind: 'element'; fresh: boolean; ref: number; role: Exclude<Role, 'option'>; name: string; attrs: ObservationAttributes; options: ObservationOption[] }
  | { kind: 'heading'; level: number; text: string }
  | { kind: 'text'; text: string }
  | { kind: 'img'; text: string }
  | { kind: 'list'; text: string; items: number; loaded: number };

export interface ObservationResultLine {
  index: number;
  type: ActionType;
  ref?: number;
  target?: string;
  status: ActionStatus;
  reason?: ActionReason;
  ref_hint?: number;
}

export type ObservationLast =
  | { kind: 'actions'; actions: number; took_ms: number; takeover_ms?: number; results: ObservationResultLine[]; note?: string }
  | { kind: 'rejected'; reason: StepRejectReason; results: ObservationResultLine[]; note?: string }
  | { kind: 'server'; cause: ServerCause; actions: number; results: ObservationResultLine[]; note?: string };

/** The parsed form of a format 2 observation. Strings are decoded JSON string values. */
export interface ObservationDoc {
  page: { host: string; path: string; stage: Stage; tab: number; tabs: number; title: string };
  view?: { screen: number; screens: number; width: number; height: number; scrolled: number };
  dialog?: { kind: DialogKind; text: string; default?: string };
  blocking: Array<{ kind: LayerKind; label: string; covers: number; items: ObservationItem[] }>;
  content: { count: number; truncated?: number; items: ObservationItem[] } | { unavailable: UnavailableReason };
  offscreen?: { above: number; below: number; landmarks_below?: string[] };
  frames?: Array<{ origin: string; class: FrameClass; covers: number }>;
  /** The `[read]` blocks, in strictly rising index order. Empty when there is none. */
  reads: Array<{ index: number; kind: ReadKind; chars: number; truncated?: number; texts: string[] }>;
  signals: Signals;
  last?: ObservationLast;
}

class ObservationGrammarError extends Error {}

function grammarFail(): never {
  throw new ObservationGrammarError('observation grammar');
}

const UNESCAPED_SEPARATOR = /[\u007f-\u009f\u2028\u2029]/;
const UNESCAPED_SEPARATOR_GLOBAL = /[\u007f-\u009f\u2028\u2029]/g;
const INT_PREFIX = /^(?:0|[1-9][0-9]*)/;
const NUM_PREFIX = /^(?:0|[1-9][0-9]*)(?:\.[0-9]{1,2})?/;
const WORD_PREFIX = /^[a-z0-9_]+/;

/** Reads one observation line from left to right. Any mismatch is a grammar failure. */
class LineCursor {
  private pos = 0;

  constructor(private readonly line: string) {}

  peek(literal: string): boolean {
    return this.line.startsWith(literal, this.pos);
  }

  lit(literal: string): void {
    if (!this.peek(literal)) grammarFail();
    this.pos += literal.length;
  }

  atEnd(): boolean {
    return this.pos === this.line.length;
  }

  end(): void {
    if (!this.atEnd()) grammarFail();
  }

  private match(pattern: RegExp): string {
    const found = pattern.exec(this.line.slice(this.pos));
    if (found === null) grammarFail();
    this.pos += found[0].length;
    return found[0];
  }

  int(min = 0, max = Number.MAX_SAFE_INTEGER): number {
    const value = Number(this.match(INT_PREFIX));
    if (!Number.isSafeInteger(value) || value < min || value > max) grammarFail();
    return value;
  }

  num(): number {
    return Number(this.match(NUM_PREFIX));
  }

  pct(): number {
    const value = this.int(0, 100);
    this.lit('%');
    return value;
  }

  word<T extends string>(allowed: readonly T[]): T {
    const value = this.match(WORD_PREFIX);
    if (!(allowed as readonly string[]).includes(value)) grammarFail();
    return value as T;
  }

  str(): string {
    if (this.line[this.pos] !== '"') grammarFail();
    let i = this.pos + 1;
    for (;;) {
      const char = this.line[i];
      if (char === undefined) grammarFail();
      if (char === '\\') {
        i += 2;
        continue;
      }
      if (char === '"') break;
      i += 1;
    }
    const literal = this.line.slice(this.pos, i + 1);
    if (UNESCAPED_SEPARATOR.test(literal)) grammarFail();
    let value: unknown;
    try {
      value = JSON.parse(literal);
    } catch {
      grammarFail();
    }
    if (typeof value !== 'string') grammarFail();
    this.pos = i + 1;
    return value;
  }

  strArray(): string[] {
    this.lit('[');
    const values: string[] = [];
    if (this.peek(']')) {
      this.lit(']');
      return values;
    }
    for (;;) {
      values.push(this.str());
      if (this.peek(',')) {
        this.lit(',');
        continue;
      }
      this.lit(']');
      return values;
    }
  }
}

function readItem(line: string): ObservationItem {
  const cursor = new LineCursor(line);
  cursor.lit('  ');
  if (cursor.peek('*') || /^ {2}[1-9]/.test(line)) {
    const fresh = cursor.peek('*');
    if (fresh) cursor.lit('*');
    const ref = cursor.int(1, 2_147_483_647);
    cursor.lit(' ');
    const role = cursor.word(ELEMENT_ROLES);
    cursor.lit(' ');
    const name = cursor.str();
    const attrs: ObservationAttributes = {};
    const seen = new Set<string>();
    while (!cursor.atEnd()) {
      cursor.lit(' ');
      const attribute = cursor.word(ATTRIBUTE_NAMES);
      if (seen.has(attribute)) grammarFail();
      seen.add(attribute);
      if (attribute === 'value') {
        cursor.lit('=');
        attrs.value = cursor.str();
      } else if (attribute === 'field') {
        cursor.lit('=');
        attrs.field = cursor.word(FieldClass.options);
      } else if (attribute === 'pos') {
        cursor.lit('=');
        attrs.pos = cursor.word(POSITIONS);
      } else if (attribute === 'options') {
        cursor.lit('=');
        attrs.options = cursor.int();
      } else {
        attrs[attribute] = true;
      }
    }
    return { kind: 'element', fresh, ref, role, name, attrs, options: [] };
  }
  if (cursor.peek('heading ')) {
    cursor.lit('heading ');
    const level = cursor.int(1, 6);
    cursor.lit(' ');
    const value = cursor.str();
    cursor.end();
    return { kind: 'heading', level, text: value };
  }
  if (cursor.peek('list ')) {
    cursor.lit('list ');
    const value = cursor.str();
    cursor.lit(' items=');
    const items = cursor.int();
    cursor.lit(' loaded=');
    const loaded = cursor.int();
    cursor.end();
    return { kind: 'list', text: value, items, loaded };
  }
  const kind = cursor.peek('text ') ? 'text' : cursor.peek('img ') ? 'img' : grammarFail();
  cursor.lit(`${kind} `);
  const value = cursor.str();
  cursor.end();
  return { kind, text: value };
}

function readOption(line: string): ObservationOption {
  const cursor = new LineCursor(line);
  cursor.lit('    option ');
  const value = cursor.str();
  const selected = cursor.peek(' selected');
  if (selected) cursor.lit(' selected');
  cursor.end();
  return { text: value, selected };
}

function readResultLine(line: string): ObservationResultLine {
  const cursor = new LineCursor(line);
  cursor.lit('  ');
  const result: ObservationResultLine = { index: cursor.int(0, 3), type: 'click', status: 'ok' };
  cursor.lit(' ');
  result.type = cursor.word(ActionType.options);
  if (cursor.peek(' ref=')) {
    cursor.lit(' ref=');
    result.ref = cursor.int(1, 2_147_483_647);
  } else if (cursor.peek(' target=')) {
    cursor.lit(' target=');
    result.target = cursor.str();
  }
  cursor.lit(' ');
  result.status = cursor.word(ActionStatus.options);
  if (cursor.peek(' reason=')) {
    cursor.lit(' reason=');
    result.reason = cursor.word(ActionReason.options);
  }
  if (cursor.peek(' ref_hint=')) {
    cursor.lit(' ref_hint=');
    result.ref_hint = cursor.int(1, 2_147_483_647);
  }
  cursor.end();
  return result;
}

function readSignals(line: string): Signals {
  const cursor = new LineCursor(line);
  cursor.lit('[signals]');
  const signals: Record<string, unknown> = {};
  let lastIndex = -1;
  while (!cursor.atEnd()) {
    cursor.lit(' ');
    const key = cursor.word(SIGNAL_KEYS);
    const index = SIGNAL_KEYS.indexOf(key);
    if (index <= lastIndex) grammarFail();
    lastIndex = index;
    cursor.lit('=');
    if (key === 'cart_count') signals[key] = cursor.int(0, 999);
    else if (key === 'price_inr' || key === 'cart_total_inr') signals[key] = cursor.num();
    else if (key === 'commit_method_selected') signals[key] = cursor.word(CommitMethod.options);
    else signals[key] = cursor.word(['true', 'false'] as const) === 'true';
  }
  return signals as Signals;
}

function readObservation(text: string): ObservationDoc {
  if (text.includes('\r') || text.endsWith('\n')) grammarFail();
  const lines = text.split('\n');
  let at = 0;
  const peekLine = (): string | undefined => lines[at];
  const nextLine = (): string => {
    const line = lines[at];
    if (line === undefined) grammarFail();
    at += 1;
    return line;
  };
  const readItems = (): ObservationItem[] => {
    const items: ObservationItem[] = [];
    for (let line = peekLine(); line !== undefined && line.startsWith('  '); line = peekLine()) {
      if (line.startsWith('    ')) grammarFail();
      const item = readItem(nextLine());
      if (item.kind === 'element' && item.role === 'combobox') {
        while (peekLine()?.startsWith('    option ') === true) item.options.push(readOption(nextLine()));
      }
      items.push(item);
    }
    return items;
  };

  if (nextLine() !== OBSERVATION_OPEN) grammarFail();

  const pageCursor = new LineCursor(nextLine());
  pageCursor.lit('[page] host=');
  const host = pageCursor.str();
  pageCursor.lit(' path=');
  const path = pageCursor.str();
  pageCursor.lit(' stage=');
  const stage = pageCursor.word(Stage.options);
  pageCursor.lit(' tab=');
  const tab = pageCursor.int(0, 2);
  pageCursor.lit(' tabs=');
  const tabs = pageCursor.int(1, 3);
  pageCursor.lit(' title=');
  const title = pageCursor.str();
  pageCursor.end();
  const doc: ObservationDoc = { page: { host, path, stage, tab, tabs, title }, blocking: [], content: { unavailable: 'loading' }, reads: [], signals: {} };

  if (peekLine()?.startsWith('[view] ') === true) {
    const cursor = new LineCursor(nextLine());
    cursor.lit('[view] screen=');
    const screen = cursor.int(1);
    cursor.lit(' screens=');
    const screens = cursor.int(1);
    cursor.lit(' size=');
    const width = cursor.int(1);
    cursor.lit('x');
    const height = cursor.int(1);
    cursor.lit(' scrolled=');
    const scrolled = cursor.pct();
    cursor.end();
    doc.view = { screen, screens, width, height, scrolled };
  }

  if (peekLine()?.startsWith('[dialog] ') === true) {
    const cursor = new LineCursor(nextLine());
    cursor.lit('[dialog] kind=');
    const kind = cursor.word(DIALOG_KINDS);
    cursor.lit(' text=');
    const dialogText = cursor.str();
    let defaultText: string | undefined;
    if (cursor.peek(' default=')) {
      cursor.lit(' default=');
      defaultText = cursor.str();
    }
    cursor.end();
    doc.dialog = defaultText === undefined ? { kind, text: dialogText } : { kind, text: dialogText, default: defaultText };
  }

  while (peekLine()?.startsWith('[blocking] ') === true) {
    const cursor = new LineCursor(nextLine());
    cursor.lit('[blocking] kind=');
    const kind = cursor.word(LAYER_KINDS);
    cursor.lit(' label=');
    const label = cursor.str();
    cursor.lit(' covers=');
    const covers = cursor.pct();
    cursor.end();
    doc.blocking.push({ kind, label, covers, items: readItems() });
  }

  const contentCursor = new LineCursor(nextLine());
  contentCursor.lit('[content] ');
  if (contentCursor.peek('unavailable reason=')) {
    contentCursor.lit('unavailable reason=');
    doc.content = { unavailable: contentCursor.word(UNAVAILABLE_REASONS) };
    contentCursor.end();
  } else {
    contentCursor.lit('items=');
    const count = contentCursor.int();
    let truncated: number | undefined;
    if (contentCursor.peek(' truncated=')) {
      contentCursor.lit(' truncated=');
      truncated = contentCursor.int(1);
    }
    contentCursor.end();
    const items = readItems();
    doc.content = truncated === undefined ? { count, items } : { count, truncated, items };
  }

  if (peekLine()?.startsWith('[offscreen] ') === true) {
    const cursor = new LineCursor(nextLine());
    cursor.lit('[offscreen] above=');
    const above = cursor.int();
    cursor.lit(' below=');
    const below = cursor.int();
    if (cursor.peek(' landmarks_below=')) {
      cursor.lit(' landmarks_below=');
      doc.offscreen = { above, below, landmarks_below: cursor.strArray() };
    } else {
      doc.offscreen = { above, below };
    }
    cursor.end();
  }

  if (peekLine() === '[frames]') {
    nextLine();
    const frames: NonNullable<ObservationDoc['frames']> = [];
    while (peekLine()?.startsWith('  ') === true) {
      const cursor = new LineCursor(nextLine());
      cursor.lit('  frame origin=');
      const origin = cursor.str();
      cursor.lit(' class=');
      const frameClass = cursor.word(FRAME_CLASSES);
      cursor.lit(' covers=');
      const covers = cursor.pct();
      cursor.end();
      frames.push({ origin, class: frameClass, covers });
    }
    doc.frames = frames;
  }

  // Zero to four read blocks. The indexes rise strictly (release 4 spec 7.1).
  let lastReadIndex = -1;
  while (peekLine()?.startsWith('[read] ') === true) {
    const cursor = new LineCursor(nextLine());
    cursor.lit('[read] index=');
    const index = cursor.int(0, 3);
    if (index <= lastReadIndex) grammarFail();
    lastReadIndex = index;
    cursor.lit(' kind=');
    const kind = cursor.word(ReadKind.options);
    cursor.lit(' chars=');
    const chars = cursor.int();
    // Like `[content] truncated`, a field that counts a cut is written only when something was cut.
    let truncated: number | undefined;
    if (cursor.peek(' truncated=')) {
      cursor.lit(' truncated=');
      truncated = cursor.int(1);
    }
    cursor.end();
    const texts: string[] = [];
    while (peekLine()?.startsWith('  ') === true) {
      const lineCursor = new LineCursor(nextLine());
      lineCursor.lit('  text ');
      texts.push(lineCursor.str());
      lineCursor.end();
    }
    doc.reads.push(truncated === undefined ? { index, kind, chars, texts } : { index, kind, chars, truncated, texts });
  }

  doc.signals = readSignals(nextLine());
  if (nextLine() !== OBSERVATION_CLOSE) grammarFail();

  if (at < lines.length) {
    const cursor = new LineCursor(nextLine());
    cursor.lit('[last] ');
    let last: ObservationLast;
    if (cursor.peek('actions=')) {
      cursor.lit('actions=');
      const actions = cursor.int(0, 4);
      cursor.lit(' took_ms=');
      const tookMs = cursor.int();
      let takeoverMs: number | undefined;
      if (cursor.peek(' takeover_ms=')) {
        cursor.lit(' takeover_ms=');
        takeoverMs = cursor.int();
      }
      last = takeoverMs === undefined
        ? { kind: 'actions', actions, took_ms: tookMs, results: [] }
        : { kind: 'actions', actions, took_ms: tookMs, takeover_ms: takeoverMs, results: [] };
    } else if (cursor.peek('rejected=')) {
      cursor.lit('rejected=');
      last = { kind: 'rejected', reason: cursor.word(StepRejectReason.options), results: [] };
    } else {
      cursor.lit('server=');
      const cause = cursor.word(ServerCause.options);
      cursor.lit(' actions=');
      last = { kind: 'server', cause, actions: cursor.int(0, 4), results: [] };
    }
    cursor.end();
    while (peekLine()?.startsWith('  ') === true && peekLine()?.startsWith('  note ') !== true) last.results.push(readResultLine(nextLine()));
    if (peekLine()?.startsWith('  note ') === true) {
      const noteCursor = new LineCursor(nextLine());
      noteCursor.lit('  note ');
      last.note = noteCursor.str();
      noteCursor.end();
    }
    doc.last = last;
  }
  if (at !== lines.length) grammarFail();
  return doc;
}

const GRAMMAR_ERROR: ContractError = { code: 'invalid_format', path: '/observation', rule: 'I06' };

/** Parses a format 2 observation (release 4 spec 7.1). A grammar failure is `{invalid_format, /observation, I06}`. */
export function parseObservation(text: string): ContractResult<ObservationDoc> {
  try {
    return { ok: true, value: readObservation(text) };
  } catch (error) {
    if (error instanceof ObservationGrammarError) return { ok: false, errors: [GRAMMAR_ERROR] };
    throw error;
  }
}

/**
 * One JSON string literal. JSON.stringify leaves U+007F to U+009F, U+2028 and U+2029 raw, so
 * they get a \uXXXX escape too (spec 11.2). A raw line separator could fake a line.
 */
function quote(value: string): string {
  return JSON.stringify(value).replace(UNESCAPED_SEPARATOR_GLOBAL, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

function renderItems(lines: string[], items: readonly ObservationItem[]): void {
  for (const item of items) {
    if (item.kind === 'element') {
      const parts = [`  ${item.fresh ? '*' : ''}${item.ref} ${item.role} ${quote(item.name)}`];
      for (const flag of FLAG_ATTRIBUTES) if (item.attrs[flag] === true) parts.push(flag);
      if (item.attrs.value !== undefined) parts.push(`value=${quote(item.attrs.value)}`);
      if (item.attrs.field !== undefined) parts.push(`field=${item.attrs.field}`);
      if (item.attrs.pos !== undefined) parts.push(`pos=${item.attrs.pos}`);
      if (item.attrs.options !== undefined) parts.push(`options=${item.attrs.options}`);
      lines.push(parts.join(' '));
      for (const option of item.options) lines.push(`    option ${quote(option.text)}${option.selected ? ' selected' : ''}`);
    } else if (item.kind === 'heading') {
      lines.push(`  heading ${item.level} ${quote(item.text)}`);
    } else if (item.kind === 'list') {
      lines.push(`  list ${quote(item.text)} items=${item.items} loaded=${item.loaded}`);
    } else {
      lines.push(`  ${item.kind} ${quote(item.text)}`);
    }
  }
}

function renderResultLine(result: ObservationResultLine): string {
  let line = `  ${result.index} ${result.type}`;
  if (result.ref !== undefined) line += ` ref=${result.ref}`;
  else if (result.target !== undefined) line += ` target=${quote(result.target)}`;
  line += ` ${result.status}`;
  if (result.reason !== undefined) line += ` reason=${result.reason}`;
  if (result.ref_hint !== undefined) line += ` ref_hint=${result.ref_hint}`;
  return line;
}

/** Renders a `[last]` section. The executor appends it to the page text of a step (spec 11.1). */
export function renderLastSection(last: ObservationLast): string {
  return renderLast(last).join('\n');
}

function renderLast(last: ObservationLast): string[] {
  let header: string;
  if (last.kind === 'actions') header = `[last] actions=${last.actions} took_ms=${last.took_ms}${last.takeover_ms === undefined ? '' : ` takeover_ms=${last.takeover_ms}`}`;
  else if (last.kind === 'rejected') header = `[last] rejected=${last.reason}`;
  else header = `[last] server=${last.cause} actions=${last.actions}`;
  const lines = [header, ...last.results.map(renderResultLine)];
  if (last.note !== undefined) lines.push(`  note ${quote(last.note)}`);
  return lines;
}

/** Renders the canonical text of a parsed observation. Strings must already be sanitized. */
export function renderObservation(doc: ObservationDoc): string {
  const lines = [OBSERVATION_OPEN];
  const page = doc.page;
  lines.push(`[page] host=${quote(page.host)} path=${quote(page.path)} stage=${page.stage} tab=${page.tab} tabs=${page.tabs} title=${quote(page.title)}`);
  if (doc.view !== undefined) {
    const view = doc.view;
    lines.push(`[view] screen=${view.screen} screens=${view.screens} size=${view.width}x${view.height} scrolled=${view.scrolled}%`);
  }
  if (doc.dialog !== undefined) {
    const dialog = doc.dialog;
    lines.push(`[dialog] kind=${dialog.kind} text=${quote(dialog.text)}${dialog.default === undefined ? '' : ` default=${quote(dialog.default)}`}`);
  }
  for (const layer of doc.blocking) {
    lines.push(`[blocking] kind=${layer.kind} label=${quote(layer.label)} covers=${layer.covers}%`);
    renderItems(lines, layer.items);
  }
  if ('unavailable' in doc.content) {
    lines.push(`[content] unavailable reason=${doc.content.unavailable}`);
  } else {
    lines.push(`[content] items=${doc.content.count}${doc.content.truncated === undefined ? '' : ` truncated=${doc.content.truncated}`}`);
    renderItems(lines, doc.content.items);
  }
  if (doc.offscreen !== undefined) {
    const offscreen = doc.offscreen;
    const landmarks = offscreen.landmarks_below === undefined ? '' : ` landmarks_below=[${offscreen.landmarks_below.map(quote).join(',')}]`;
    lines.push(`[offscreen] above=${offscreen.above} below=${offscreen.below}${landmarks}`);
  }
  if (doc.frames !== undefined) {
    lines.push('[frames]');
    for (const frame of doc.frames) lines.push(`  frame origin=${quote(frame.origin)} class=${frame.class} covers=${frame.covers}%`);
  }
  for (const read of doc.reads) {
    lines.push(`[read] index=${read.index} kind=${read.kind} chars=${read.chars}${read.truncated === undefined ? '' : ` truncated=${read.truncated}`}`);
    for (const value of read.texts) lines.push(`  text ${quote(value)}`);
  }
  const signalParts = ['[signals]'];
  for (const key of SIGNAL_KEYS) {
    const value = doc.signals[key];
    if (value !== undefined) signalParts.push(`${key}=${String(value)}`);
  }
  lines.push(signalParts.join(' '));
  lines.push(OBSERVATION_CLOSE);
  if (doc.last !== undefined) lines.push(...renderLast(doc.last));
  return lines.join('\n');
}

/** The `[last]` line of one action result. */
export function toObservationResultLine(result: Pick<ActionResult, 'index' | 'type' | 'ref' | 'target_id' | 'status' | 'reason' | 'ref_hint'>): ObservationResultLine {
  const line: ObservationResultLine = { index: result.index, type: result.type, status: result.status };
  if (result.ref !== undefined) line.ref = result.ref;
  else if (result.target_id !== undefined) line.target = result.target_id;
  if (result.reason !== undefined) line.reason = result.reason;
  if (result.ref_hint !== undefined) line.ref_hint = result.ref_hint;
  return line;
}

/** The model text of a server-only outcome: a `[last]` section with no page. */
export function renderServerLastSection(result: ServerToolResult): string {
  const results = (result.results ?? []).map(toObservationResultLine);
  return renderLast({ kind: 'server', cause: result.cause, actions: results.length, results, note: result.note }).join('\n');
}

const NONCE = /^[0-9a-f]{16}$/;

/** Replaces the two envelope lines once, for model context (spec 11.3). Keep the wire text for dedup. */
export function wrapObservationForModel(observation: string, nonce: string): string {
  if (!NONCE.test(nonce)) throw new Error('the nonce must be 16 lowercase hex characters');
  if (observation === '') return observation;
  const lines = observation.split('\n');
  const close = lines.indexOf(OBSERVATION_CLOSE);
  if (lines[0] !== OBSERVATION_OPEN || close < 0) throw new Error('the observation has no page envelope');
  lines[0] = `<page-data nonce="${nonce}">`;
  lines[close] = '</page-data>';
  return lines.join('\n');
}

/** Golden comparison: only the scrolled and covers percentages become wildcards (spec 13.1). */
export function normalizeObservationForCompare(observation: string): string {
  return observation.replace(/( (?:scrolled|covers)=)[0-9]+%$/gm, '$1*%');
}

const LABEL_UNITS = 120;
const STATIC_TEXT_UNITS = 300;
const DIALOG_TEXT_UNITS = 500;
const LANDMARK_UNITS = 40;
/** One `[read]` block holds at most this many units (release 4 spec 7.3, R4). A unit is a UTF-16 code unit of the decoded text. */
export const READ_BLOCK_UNITS = 6000;
/** All `[read]` blocks of one observation hold at most this many units. */
export const READ_TOTAL_UNITS = 8000;
/** One text line of a `[read]` block holds at most this many units. */
export const READ_LINE_UNITS = 300;

/**
 * A text line of a `cookies` read (release 4 spec 7.2): `<name> domain=<host> bytes=<int> http_only=<bool> secure=<bool>`.
 * The form has no field for a cookie value (R8). The name stops at the first `=`, which is the one of ` domain=`,
 * because a cookie name holds none. The host may start with one dot, which WebKit writes for a domain cookie (R-Q).
 */
const COOKIE_READ_LINE = /^([^=]+) domain=\.?(\S+) bytes=(?:0|[1-9][0-9]*) http_only=(?:true|false) secure=(?:true|false)$/;

/** The name follows the cookie name rule of `set_cookies`, and the host after its optional first dot is a `Hostname`. */
function isCookieReadLine(line: string): boolean {
  const [, name, host] = COOKIE_READ_LINE.exec(line) ?? [];
  return name !== undefined && host !== undefined && name.length <= COOKIE_NAME_UNITS && isCookieNameText(name) && isHostname(host);
}

/** Every decoded page string with its cap. */
function pageStrings(doc: ObservationDoc): Array<[string, number]> {
  const strings: Array<[string, number]> = [[doc.page.title, LABEL_UNITS]];
  if (doc.dialog !== undefined) {
    strings.push([doc.dialog.text, DIALOG_TEXT_UNITS]);
    if (doc.dialog.default !== undefined) strings.push([doc.dialog.default, DIALOG_TEXT_UNITS]);
  }
  const addItems = (items: readonly ObservationItem[]) => {
    for (const item of items) {
      if (item.kind === 'element') {
        strings.push([item.name, LABEL_UNITS]);
        if (item.attrs.value !== undefined) strings.push([item.attrs.value, STATIC_TEXT_UNITS]);
        for (const option of item.options) strings.push([option.text, LABEL_UNITS]);
      } else {
        strings.push([item.text, STATIC_TEXT_UNITS]);
      }
    }
  };
  for (const layer of doc.blocking) {
    strings.push([layer.label, LABEL_UNITS]);
    addItems(layer.items);
  }
  if ('items' in doc.content) addItems(doc.content.items);
  for (const landmark of doc.offscreen?.landmarks_below ?? []) strings.push([landmark, LANDMARK_UNITS]);
  for (const frame of doc.frames ?? []) strings.push([frame.origin, LABEL_UNITS]);
  for (const read of doc.reads) for (const value of read.texts) strings.push([value, READ_LINE_UNITS]);
  if (doc.last?.note !== undefined) strings.push([doc.last.note, DIALOG_TEXT_UNITS]);
  return strings;
}

function allItems(doc: ObservationDoc): ObservationItem[] {
  return [...doc.blocking.flatMap((layer) => layer.items), ...('items' in doc.content ? doc.content.items : [])];
}

function sameResultLine(line: ObservationResultLine | undefined, result: ActionResult): boolean {
  return line !== undefined && canonicalJson(line as unknown as JsonValue) === canonicalJson(toObservationResultLine(result) as unknown as JsonValue);
}

/**
 * What an observation belongs to (I06, release 4 spec 7.3, ruling R-S). A plain snapshot has no `[read]` block and
 * no `[last]` section. The page of a native step reply has one `[read]` block for each ok read of its results, and no
 * `[last]` section: the app executor (node 21) appends that section when it builds the step result. A step result has
 * both, and only a step result is a device result under the 64 KiB cap.
 */
type ObservationOwner =
  | { kind: 'snapshot' }
  | { kind: 'step_reply'; results: readonly ActionResult[] }
  | { kind: 'step_result'; step: StepCheckFacts };

/** I06 and I07 for one observation. `owner` says what the snapshot belongs to. */
function checkObservation(snapshot: PageSnapshotShape, owner: ObservationOwner, report: Report): void {
  const meta = snapshot.observation_meta;
  if (owner.kind === 'step_result' && utf8ByteLength(JSON.stringify(owner.step)) > MAX_DEVICE_RESULT_BYTES) report('out_of_bounds', [], 'I07');
  if (snapshot.withheld === 'user_control' || snapshot.observation === '') {
    if (snapshot.withheld !== 'user_control' || snapshot.observation !== '') report('invalid_format', ['observation'], 'I07');
    if (Object.keys(snapshot.signals).length > 0) report('context_mismatch', ['signals'], 'I07');
    if (meta.truncated || meta.omitted_items !== 0 || meta.fallback !== undefined) report('context_mismatch', ['observation_meta'], 'I07');
    return;
  }
  const parsed = parseObservation(snapshot.observation);
  if (!parsed.ok) {
    report('invalid_format', ['observation'], 'I06');
    return;
  }
  const doc = parsed.value;
  const mismatch = (segments: PathSegment[]) => report('context_mismatch', segments, 'I06');

  // I07: strings, secrets, counts and truncation.
  for (const [value, cap] of pageStrings(doc)) {
    if (!isWellFormedUnicode(value)) report('invalid_unicode', ['observation'], 'I07');
    if (value.includes('<') || value.split(SECRET_MARKER).join('').includes('{')) report('invalid_format', ['observation'], 'I07');
    if (value.length > cap) report('out_of_bounds', ['observation'], 'I07');
  }
  for (const item of allItems(doc)) {
    if (item.kind !== 'element') continue;
    const field = item.attrs.field;
    const value = item.attrs.value;
    if (field !== undefined && SECRET_FIELD_CLASSES.includes(field) && value !== undefined && value !== '' && value !== SECRET_MARKER) {
      report('invalid_format', ['observation'], 'I07');
    }
    if (item.options.length > 20) report('out_of_bounds', ['observation'], 'I07');
  }
  if (doc.blocking.length > 8 || doc.blocking.some((layer) => layer.items.length > 30)) report('out_of_bounds', ['observation'], 'I07');
  if ((doc.frames?.length ?? 0) > 10 || (doc.offscreen?.landmarks_below?.length ?? 0) > 5) report('out_of_bounds', ['observation'], 'I07');
  // I07: the read budgets. I06: chars is the sum of the units of the block's text lines, and a cookies line has the fixed form.
  let readUnits = 0;
  for (const read of doc.reads) {
    const units = read.texts.reduce((sum, value) => sum + value.length, 0);
    readUnits += units;
    if (units > READ_BLOCK_UNITS) report('out_of_bounds', ['observation'], 'I07');
    if (units !== read.chars) mismatch(['observation']);
    if (read.kind === 'cookies' && !read.texts.every(isCookieReadLine)) mismatch(['observation']);
  }
  if (readUnits > READ_TOTAL_UNITS) report('out_of_bounds', ['observation'], 'I07');
  const truncated = 'items' in doc.content ? (doc.content.truncated ?? 0) : 0;
  if (truncated > 0 && (!meta.truncated || meta.omitted_items < truncated)) report('context_mismatch', ['observation_meta'], 'I07');
  if (!meta.truncated && meta.omitted_items !== 0) report('context_mismatch', ['observation_meta'], 'I07');
  if (meta.fallback === 'budget' && !meta.truncated) report('context_mismatch', ['observation_meta'], 'I07');

  // I06: the page line, the signals, the dialog and the fallback.
  if (`https://${doc.page.host}${doc.page.path}` !== snapshot.url) mismatch(['url']);
  if (doc.page.stage !== snapshot.stage) mismatch(['stage']);
  if (doc.page.tab !== snapshot.tab.index || doc.page.tabs !== snapshot.tab.count) mismatch(['tab']);
  if (snapshot.url === UNAVAILABLE_URL && snapshot.stage !== 'unknown') mismatch(['stage']);
  if (doc.view !== undefined && doc.view.screen > doc.view.screens) mismatch(['observation']);
  if (canonicalJson(doc.signals as JsonValue) !== canonicalJson(snapshot.signals as JsonValue)) mismatch(['signals']);
  if ((doc.dialog !== undefined) !== (snapshot.signals.dialog_open === true)) mismatch(['signals']);
  const unavailable = 'unavailable' in doc.content ? doc.content.unavailable : undefined;
  if ((doc.dialog !== undefined) !== (unavailable === 'dialog_open')) mismatch(['observation']);
  const fallback = unavailable === 'dialog_open' ? undefined : unavailable;
  if (fallback !== meta.fallback) mismatch(['observation_meta']);
  if ('items' in doc.content && doc.content.count !== doc.content.items.length) mismatch(['observation']);

  // I06: the read blocks. Each ok result of an action with a read kind has one block, with its index and its kind,
  // and there is no other block (release 4 spec 7.3). A plain snapshot has no results, so it has no block.
  const results = owner.kind === 'snapshot' ? [] : owner.kind === 'step_reply' ? owner.results : owner.step.results;
  const expectedReads = results.flatMap((result) => {
    const kind = getBrowserActionContract(result.type).read_kind;
    return result.status === 'ok' && kind !== null ? [{ index: result.index, kind }] : [];
  });
  const sameReads = doc.reads.length === expectedReads.length && doc.reads.every((read, i) => read.index === expectedReads[i]?.index && read.kind === expectedReads[i]?.kind);
  if (!sameReads) mismatch(['observation']);

  // I06: the [last] section. Only a step result has one, and it matches the results.
  if (owner.kind !== 'step_result') {
    if (doc.last !== undefined) mismatch(['observation']);
    return;
  }
  const { step } = owner;
  const last = doc.last;
  if (last === undefined || last.kind === 'server') {
    mismatch(['observation']);
    return;
  }
  // A phone [last] section has no structured field that backs a note (spec 11.2).
  if (last.note !== undefined) mismatch(['observation']);
  if (last.kind === 'rejected') {
    if (step.rejected?.reason !== last.reason || last.results.length > 0) mismatch(['rejected']);
  } else {
    if (step.rejected !== undefined || last.actions !== step.results.length || last.results.length !== step.results.length) mismatch(['results']);
    step.results.forEach((result, i) => {
      if (!sameResultLine(last.results[i], result)) mismatch(['results', i]);
    });
    if (last.takeover_ms !== step.takeover_ms) mismatch(['takeover_ms']);
  }
}

/** The fields of a step result that the observation check reads. */
interface StepCheckFacts {
  results: readonly ActionResult[];
  rejected?: { reason: StepRejectReason } | undefined;
  takeover_ms?: number | undefined;
}

/**
 * I06 `snapshot_agrees` and I07 `snapshot_visibility_budget`. Pass the step result as `step`
 * when the snapshot belongs to one: then its `[last]` section and its `[read]` blocks must match
 * the results. Without `step`, the snapshot is a plain snapshot.
 */
export function validateObservationConsistency(snapshot: PageSnapshot, step?: StepCheckFacts): ContractError[] {
  const errors: ContractError[] = [];
  const owner: ObservationOwner = step === undefined ? { kind: 'snapshot' } : { kind: 'step_result', step };
  checkObservation(snapshot, owner, (code, segments, rule) => errors.push({ code, path: jsonPointer(segments), rule: rule ?? 'I06' }));
  return sortErrors(errors);
}

// ============================================================================
// 9. Buying control tools and result admission (spec 8, 10.1)
// ============================================================================

/** ChatDO fills `{task_id, contracts, spec}` from the latest eligible target result. */
export const StartPurchaseTaskInput = obj({});
export type StartPurchaseTaskInput = z.infer<typeof StartPurchaseTaskInput>;

const PHONE = { source: z.literal('phone'), tool_use_id: ToolUseId };

export const StartPurchaseTaskResult = z.discriminatedUnion('status', [
  obj({ ...PHONE, status: z.literal('started'), contracts: ContractId, settings: TaskSettings, target_id: shortId(), page: PageSnapshot }),
  obj({ ...PHONE, status: z.literal('cancelled'), contracts: ContractId }),
  obj({ ...PHONE, status: z.literal('contract_mismatch'), contracts: ContractRef }),
]);
export type StartPurchaseTaskResult = z.infer<typeof StartPurchaseTaskResult>;

export const ConfirmListingInput = obj({
  status_line: StatusLine,
  verdict: z.enum(['exact', 'different_pack', 'different_product', 'unsure']),
  evidence: text(1, 300),
  observed: obj({ title: text(1, 200).optional(), pack: text(1, 60).optional(), strength: text(1, 60).optional(), seller: text(1, 80).optional() }).optional(),
});
export type ConfirmListingInput = z.infer<typeof ConfirmListingInput>;

/** Code enforces that the confirmation happened. It never infers a match from fuzzy strings. */
export const ConfirmListingResult = obj({ ...PHONE, decision: z.enum(['auto_accepted', 'user_accepted', 'user_rejected', 'cancelled']) });
export type ConfirmListingResult = z.infer<typeof ConfirmListingResult>;

function checkHandoffInput(input: { kind: HandoffKind; approval?: ApprovalKind | undefined; host?: string | undefined; target_ref?: number | undefined }, report: Report): void {
  const isApproval = input.kind === 'approval';
  if (isApproval && input.approval === undefined) report('invalid_type', ['approval']);
  if (!isApproval && input.approval !== undefined) report('unknown_key', ['approval']);
  const isOutsideHost = input.kind === 'outside_host';
  if (isOutsideHost && input.host === undefined) report('invalid_type', ['host']);
  if (!isOutsideHost && input.host !== undefined) report('unknown_key', ['host']);
  const needsRef = input.kind === 'cart_cta' || input.kind === 'stuck' || (isApproval && input.approval === 'commit_method_selected');
  if (needsRef && input.target_ref === undefined) report('invalid_type', ['target_ref']);
  if (!needsRef && input.target_ref !== undefined) report('unknown_key', ['target_ref']);
}

/** `reason` is secondary copy. Native cards use fixed copy and verified facts. */
export const RequestHandoffInput = obj({
  status_line: StatusLine,
  kind: HandoffKind,
  reason: text(1, 200),
  approval: ApprovalKind.optional(),
  target_ref: Ref.optional(),
  host: Hostname.optional(),
}).superRefine(refineWith(checkHandoffInput));
export type RequestHandoffInput = z.infer<typeof RequestHandoffInput>;

export const RequestHandoffResult = obj({
  ...PHONE,
  outcome: z.enum(['resolved', 'approved', 'declined', 'cancelled']),
  user_ms: DurationMs,
  host_approved: Hostname.optional(),
  page: PageSnapshot.optional(),
});
export type RequestHandoffResult = z.infer<typeof RequestHandoffResult>;

export const PaymentLine = obj({
  title: text(1, 120),
  pack: text(1, 60).optional(),
  seller: text(1, 80).optional(),
  quantity: int(1, 5),
  unit_price_inr: InrAmount,
  line_total_inr: InrAmount,
});
export type PaymentLine = z.infer<typeof PaymentLine>;

/** Totals need not add up from the model's lines. The app flags a gap against cart_total_inr. */
export const StopAtPaymentInput = obj({
  summary_line: StatusLine,
  lines: z.array(PaymentLine).min(1).max(10),
  fees_inr: InrAmount.optional(),
  discount_inr: InrAmount.optional(),
  total_inr: InrAmount,
  address_label: text(1, 40).optional(),
  delivery_slot: text(1, 60).optional(),
  coupon: text(1, 40).optional(),
});
export type StopAtPaymentInput = z.infer<typeof StopAtPaymentInput>;

export const StopAtPaymentResult = obj({
  ...PHONE,
  outcome: z.enum(['confirmation_seen', 'user_says_ordered', 'user_says_not_ordered', 'abandoned', 'cancelled']),
  confirmation: PageSnapshot.optional(),
});
export type StopAtPaymentResult = z.infer<typeof StopAtPaymentResult>;

export const AbortTaskCode = z.enum(['no_target_left', 'out_of_stock', 'price_over_cap', 'merchant_off', 'site_blocked', 'user_declined', 'cannot_proceed']);
export type AbortTaskCode = z.infer<typeof AbortTaskCode>;

/** Runs in the Worker and exposes task state. It is not a client tool command. */
export const AbortTaskInput = obj({ code: AbortTaskCode, reason: text(1, 200) });
export type AbortTaskInput = z.infer<typeof AbortTaskInput>;

export const AbortTaskResult = obj({ task_status: z.literal('failed'), code: AbortTaskCode });
export type AbortTaskResult = z.infer<typeof AbortTaskResult>;

/** Select the schema by the persisted call name. This union alone cannot tell every shape apart. */
export const BuyingPhoneResult = z.union([StartPurchaseTaskResult, StepResult, ConfirmListingResult, RequestHandoffResult, StopAtPaymentResult]);
export type BuyingPhoneResult = z.infer<typeof BuyingPhoneResult>;

const PAYLOAD_POINTER = '/content/0/content/0/json';

/** Buying Start and device results carry `agent`. An MCQ answer keeps the v1 envelope. */
export const BuyingToolResultFrame = obj({
  type: z.literal('tool_result'),
  turn_id: Uuid,
  tool_use_id: ToolUseId,
  agent: obj({ task_id: TaskId, executor_id: Uuid }),
  content: z.tuple([
    obj({ type: z.literal('tool_result'), tool_use_id: ToolUseId, content: z.tuple([obj({ type: z.literal('json'), json: BuyingPhoneResult })]) }),
  ]),
}).superRefine((frame, ctx) => {
  nestedToolIdAgrees(frame, ctx);
  if (frame.content[0].content[0].json.tool_use_id !== frame.tool_use_id) issue(ctx, 'context_mismatch', ['content', 0, 'content', 0, 'json', 'tool_use_id'], 'I01');
  if (utf8ByteLength(JSON.stringify(frame)) > MAX_DEVICE_RESULT_BYTES) issue(ctx, 'out_of_bounds');
});
export type BuyingToolResultFrame = z.infer<typeof BuyingToolResultFrame>;

/** The grant that a started Start result must match (spec 9.2). */
export interface StartGrantFacts {
  request_id: string;
  executor_id: string;
  target_id: string;
  settings: TaskSettings;
  contracts: ContractId;
}

export interface ControlFacts {
  grant?: StartGrantFacts;
  spec?: TaskSpec;
  /** The task-pinned contract. */
  contracts?: ContractId;
}

/** The persisted call that a client result answers. The runtime loads it from durable state. */
export interface PersistedCall extends ControlFacts {
  tool_use_id: string;
  name: string;
  input: unknown;
  task_id?: string;
  /** The bound executor of a pending call, or the original executor of a closed call. */
  executor_id?: string;
}

const RESOLVE_HANDOFF_KINDS: ReadonlySet<string> = new Set(['login', 'otp', 'captcha', 'location', 'identity_check', 'cart_cta', 'stuck']);

/** I10 `control_result_matches`: a control result against its call and its grant. */
export function validateControlResult(name: string, input: unknown, result: unknown, facts: ControlFacts = {}): ContractError[] {
  const contract = getCapabilityContract(name);
  if (contract === undefined || contract.result === null) return [{ code: 'context_mismatch', path: '/tool_use_id', rule: 'I01' }];
  const parsedInput = parseContract(contract.input, input);
  const parsedResult = parseContract(contract.result, result);
  if (!parsedResult.ok) return parsedResult.errors;
  if (!parsedInput.ok) return [{ code: 'context_mismatch', path: '/tool_use_id', rule: 'I01' }];
  const errors: ContractError[] = [];
  const mismatch = (segments: PathSegment[]) => errors.push(contextError('I10', segments));
  const call = parsedInput.value as Record<string, unknown>;
  const value = parsedResult.value as Record<string, unknown>;
  switch (name) {
    case 'browser_step':
      return validateStepResultForCall(parsedInput.value as BrowserStep, parsedResult.value as StepResult);
    case 'confirm_listing':
      if (value['decision'] === 'auto_accepted' && call['verdict'] !== 'exact') mismatch(['decision']);
      break;
    case 'request_handoff': {
      const handoff = parsedInput.value as RequestHandoffInput;
      const outcome = (parsedResult.value as RequestHandoffResult).outcome;
      const allowed = RESOLVE_HANDOFF_KINDS.has(handoff.kind) ? ['resolved', 'declined', 'cancelled'] : ['approved', 'declined', 'cancelled'];
      if (!allowed.includes(outcome)) mismatch(['outcome']);
      const hostApproved = (parsedResult.value as RequestHandoffResult).host_approved;
      const approvedOutside = handoff.kind === 'outside_host' && outcome === 'approved';
      if (approvedOutside !== (hostApproved !== undefined) || (hostApproved !== undefined && hostApproved !== handoff.host)) mismatch(['host_approved']);
      if (outcome === 'resolved' && value['page'] === undefined) mismatch(['page']);
      break;
    }
    case 'stop_at_payment': {
      const payment = parsedResult.value as StopAtPaymentResult;
      if ((payment.outcome === 'confirmation_seen') !== (payment.confirmation !== undefined)) mismatch(['confirmation']);
      else if (payment.confirmation !== undefined && payment.confirmation.stage !== 'confirmation') mismatch(['confirmation', 'stage']);
      break;
    }
    case 'start_purchase_task': {
      const start = parsedResult.value as StartPurchaseTaskResult;
      if (start.status === 'started') {
        const grant = facts.grant;
        if (grant === undefined) {
          mismatch(['status']);
        } else {
          if (start.target_id !== grant.target_id) mismatch(['target_id']);
          if (canonicalJson(start.settings as JsonValue) !== canonicalJson(grant.settings as JsonValue)) mismatch(['settings']);
          if (start.contracts.hash !== grant.contracts.hash) mismatch(['contracts']);
          const target = facts.spec?.targets.find((candidate) => candidate.targetId === grant.target_id);
          const host = hostOfUrl(start.page.url);
          if (target !== undefined && start.page.url !== UNAVAILABLE_URL && (host === null || !isHostInScope(host, target.scopeHosts))) mismatch(['page', 'url']);
        }
      }
      if (start.status !== 'contract_mismatch' && facts.contracts !== undefined && start.contracts.hash !== facts.contracts.hash) mismatch(['contracts']);
      break;
    }
    case 'abort_task':
      if (value['code'] !== call['code']) mismatch(['code']);
      break;
    default:
      break;
  }
  return sortErrors(errors);
}

function prefixErrors(prefix: string, errors: readonly ContractError[]): ContractError[] {
  return errors.map((error) => ({ ...error, path: `${prefix}${error.path}` }));
}

function encodedBytes(value: unknown): number {
  try {
    return utf8ByteLength(JSON.stringify(value) ?? '');
  } catch {
    return 0;
  }
}

/** The stage that refused a client tool_result (spec 10.1). */
export type AdmissionStage = 'envelope' | 'identity' | 'payload';

/**
 * The outcome of an admission check. `envelope` (step 1) and `identity` (step 2) change nothing.
 * `payload` (step 3) is an invalid result for a known, authorized call: close it once with
 * `invalid_result`.
 */
export type AdmissionResult =
  | { ok: true; value: DirectToolResultFrame | BuyingToolResultFrame }
  | { ok: false; stage: AdmissionStage; errors: ContractError[] };

/** The payload stays opaque in the envelope. The persisted call name picks its schema. */
const OpaquePayload = obj({ type: z.literal('json'), json: z.unknown() }).superRefine((block, ctx) => {
  if (block.json === undefined) issue(ctx, 'invalid_type', ['json']);
});

const OPAQUE_CONTENT = z.tuple([obj({ type: z.literal('tool_result'), tool_use_id: ToolUseId, content: z.tuple([OpaquePayload]) })]);

const AnswerEnvelope = obj({ type: z.literal('tool_result'), turn_id: Uuid, tool_use_id: ToolUseId, content: OPAQUE_CONTENT }).superRefine(nestedToolIdAgrees);

const BuyingEnvelope = obj({
  type: z.literal('tool_result'),
  turn_id: Uuid,
  tool_use_id: ToolUseId,
  agent: obj({ task_id: TaskId, executor_id: Uuid }),
  content: OPAQUE_CONTENT,
}).superRefine(nestedToolIdAgrees);

/**
 * Admission check of a client tool_result (spec 10.1 steps 1 to 3, the pure part):
 * 1. envelope: the byte cap and the strict envelope, with the payload still opaque;
 * 2. identity: the capability of the persisted call, the I01 tool and task IDs, and the I12
 *    executor binding (required for a device call and for a granted Start);
 * 3. payload: the result schema of the persisted name, then I02, I04 to I07 or I10.
 * The runtime still checks the socket, the owner and the ledger before any mutation.
 */
export function validateToolResultForCall(frame: unknown, call: PersistedCall): AdmissionResult {
  const identityError = (errors: ContractError[]): AdmissionResult => ({ ok: false, stage: 'identity', errors: sortErrors(errors) });
  const notThisCall = identityError([{ code: 'context_mismatch', path: '/tool_use_id', rule: 'I01' }]);
  const contract = getCapabilityContract(call.name);
  if (contract === undefined || contract.result === null || (contract.role !== 'human' && contract.role !== 'device')) return notThisCall;
  const isAnswer = call.name === 'show_multiple_choice_questions';
  const envelopeName = isAnswer ? 'DirectToolResultFrame' : 'BuyingToolResultFrame';

  if (exceedsDepth(frame, MAX_INPUT_DEPTH) || encodedBytes(frame) > MAX_DEVICE_RESULT_BYTES) {
    return { ok: false, stage: 'envelope', errors: [{ code: 'out_of_bounds', path: '', rule: `shape.${envelopeName}.$` }] };
  }
  const envelope = (isAnswer ? AnswerEnvelope : BuyingEnvelope).safeParse(frame);
  if (!envelope.success) return { ok: false, stage: 'envelope', errors: toErrors(envelopeName, envelope.error.issues) };
  const value = envelope.data;

  if (value.tool_use_id !== call.tool_use_id) return notThisCall;
  const json: unknown = value.content[0].content[0].json;
  const errors: ContractError[] = [];
  if (json !== null && typeof json === 'object' && 'tool_use_id' in json && (json as Record<string, unknown>)['tool_use_id'] !== call.tool_use_id) {
    errors.push(contextError('I01', ['content', 0, 'content', 0, 'json', 'tool_use_id']));
  }
  const agent = 'agent' in value ? (value as { agent: { task_id: string; executor_id: string } }).agent : undefined;
  if (agent !== undefined) {
    const needsBinding = contract.role === 'device' || call.grant !== undefined;
    if (call.task_id === undefined) {
      if (needsBinding) errors.push(contextError('I01', ['agent', 'task_id']));
    } else if (agent.task_id !== call.task_id) {
      errors.push(contextError('I01', ['agent', 'task_id']));
    }
    const bound = call.grant?.executor_id ?? call.executor_id;
    if (bound === undefined) {
      if (needsBinding) errors.push(contextError('I12', ['agent', 'executor_id']));
    } else if (!sameId(agent.executor_id, bound)) {
      errors.push(contextError('I12', ['agent', 'executor_id']));
    }
  }
  if (errors.length > 0) return identityError(errors);

  const input = parseContract(contract.input, call.input);
  if (!input.ok) return notThisCall;
  const payload = parseContract(contract.result, json);
  if (!payload.ok) return { ok: false, stage: 'payload', errors: prefixErrors(PAYLOAD_POINTER, payload.errors) };
  const contextErrors = isAnswer
    ? validateHumanAnswer(input.value as MultipleChoiceQuestionsInput, payload.value as HumanAnswer)
    : validateControlResult(call.name, input.value, payload.value, call);
  if (contextErrors.length > 0) return { ok: false, stage: 'payload', errors: prefixErrors(PAYLOAD_POINTER, contextErrors) };
  return { ok: true, value: value as unknown as DirectToolResultFrame | BuyingToolResultFrame };
}

// ============================================================================
// 10. Negotiation, task ownership, delivery and ACK (spec 9, 10)
// ============================================================================

/** Stop waits at most this long for the executor before the unknown cancellation outcome. */
export const STOP_CANCEL_TIMEOUT_MS = 5000;
/** The app sends a heartbeat at this interval while it is in the foreground with a task. */
export const HEARTBEAT_INTERVAL_MS = 60_000;
/** A device wait renews at most once in this period. */
export const HEARTBEAT_MIN_GAP_MS = 20_000;
/** Acknowledged final task records stay on the phone at least this long. */
export const LOCAL_RECORD_RETENTION_MS = 7 * 24 * HOUR_MS;

/** An ExecutorId is per installation and signed-in account. It is an identifier, not a secret. */
export const AgentHello = obj({ protocol: int(1), contracts: ContractRef, executor_id: Uuid, task_id: TaskId.optional() });
export type AgentHello = z.infer<typeof AgentHello>;

/** The resume of a buying-ready app. Send `agent` only after the session_ready advertisement. */
export const AgentResume = obj({ type: z.literal('resume'), last_seq: Seq, turn_id: Uuid.optional(), agent: AgentHello });
export type AgentResume = z.infer<typeof AgentResume>;

/** A mismatch may name a newer server contract, so an older app still reads it. */
export const AgentAgreement = z.discriminatedUnion('status', [
  obj({ status: z.literal('ready'), contracts: ContractId }),
  obj({ status: z.literal('contract_mismatch'), contracts: ContractRef }),
]);
export type AgentAgreement = z.infer<typeof AgentAgreement>;

export const AgentResumeComplete = obj({
  type: z.literal('resume_complete'),
  replayed_through: Seq,
  resume_seq: Seq,
  turn: obj({ turn_id: Uuid, status: TurnStatus }).nullable(),
  agent: AgentAgreement,
  task: TaskState.nullable(),
}).superRefine((done, ctx) => {
  // A mismatched app cannot read a task pinned to another contract.
  if (done.agent.status === 'contract_mismatch' && done.task !== null) issue(ctx, 'context_mismatch', ['task'], 'I11');
});
export type AgentResumeComplete = z.infer<typeof AgentResumeComplete>;

/** Sent when the user presses Start. No navigation happens before the grant. */
export const TaskStartRequest = obj({
  type: z.literal('task_start'),
  request_id: Uuid,
  task_id: TaskId,
  tool_use_id: ToolUseId,
  executor_id: Uuid,
  contracts: ContractId,
  target_id: shortId(),
  settings: TaskSettings,
});
export type TaskStartRequest = z.infer<typeof TaskStartRequest>;

/** `expires_at` is the fixed Start deadline: 10 minutes from the first Start call, never from a retry. */
export const TaskStartGranted = obj({
  type: z.literal('task_start_granted'),
  request_id: Uuid,
  task_id: TaskId,
  tool_use_id: ToolUseId,
  executor_id: Uuid,
  connection_id: Uuid,
  contracts: ContractId,
  target_id: shortId(),
  settings: TaskSettings,
  expires_at: EpochMs,
  replayed: z.boolean(),
});
export type TaskStartGranted = z.infer<typeof TaskStartGranted>;

function isDeviceTool(name: string): boolean {
  return getCapabilityContract(name)?.role === 'device';
}

function checkDeliveredCall(block: ToolUseBlock, report: Report): void {
  const contract = getCapabilityContract(block.name);
  if (contract?.role !== 'device') {
    report('context_mismatch', ['block', 'name'], 'I14');
    return;
  }
  const input = parseContract(contract.input, block.input);
  if (!input.ok) for (const error of input.errors) report(error.code, ['block', 'input', ...pointerSegments(error.path)], error.rule);
}

/**
 * An executable device call. The Worker sends it only to the designated live connection,
 * after the durable writes. A live redispatch has `pending: true`. Replay never holds one.
 */
export const DeviceDelivery = obj({
  type: z.literal('tool_use'),
  seq: Seq,
  block: ToolUseBlock,
  agent: obj({ task_id: TaskId, executor_id: Uuid, connection_id: Uuid, contracts: ContractId }),
  pending: z.literal(true).optional(),
}).superRefine(refineWith((delivery: { block: ToolUseBlock }, report) => checkDeliveredCall(delivery.block, report)));
export type DeviceDelivery = z.infer<typeof DeviceDelivery>;

function checkAgentToolUse(frame: { block: HistoricalToolUse; replay?: true | undefined }, report: Report): void {
  const name = frame.block.name;
  if (isDeviceTool(name)) {
    report('context_mismatch', ['block', 'name'], 'I14');
    return;
  }
  // A replayed card is history: it keeps old data beyond the new caps.
  if (frame.replay === true) return;
  const role = getCapabilityContract(name)?.role;
  if (role !== 'display' && role !== 'human') {
    report('invalid_format', ['block', 'name']);
    return;
  }
  if (utf8ByteLength(JSON.stringify(frame.block.input)) > MAX_TOOL_INPUT_BYTES) report('out_of_bounds', ['block', 'input']);
  const input = validateToolInput(name, frame.block.input);
  if (!input.ok) for (const error of input.errors) report(error.code, ['block', 'input', ...pointerSegments(error.path)], error.rule);
}

/**
 * A display or human tool_use on a negotiated socket. It never carries a device call (I14).
 * A live frame names an offered display or human tool and passes its registry input schema.
 * A replayed frame (`replay: true`) is history.
 */
export const AgentToolUseFrame = obj({ type: z.literal('tool_use'), seq: Seq, block: HistoricalToolUse, replay: z.literal(true).optional() }).superRefine(
  refineWith(checkAgentToolUse),
);
export type AgentToolUseFrame = z.infer<typeof AgentToolUseFrame>;

/** History shows device calls as activity summaries, never as executable blocks (I14). */
export const AgentBlockEndFrame = obj({ type: z.literal('block_end'), seq: Seq, block: ChatContent, replay: z.literal(true).optional() }).superRefine(
  refineWith((frame: { block: ChatContent }, report) => {
    if (frame.block.type === 'tool_use' && isDeviceTool(frame.block.name)) report('context_mismatch', ['block', 'name'], 'I14');
  }),
);
export type AgentBlockEndFrame = z.infer<typeof AgentBlockEndFrame>;

export const AgentActivityFrame = obj({ type: z.literal('agent_activity'), seq: Seq, block: ActivityBlock, replay: z.literal(true).optional() });
export type AgentActivityFrame = z.infer<typeof AgentActivityFrame>;

/** A safe snapshot for owner sockets. Use `revision` to drop older ones. It never commands execution. */
export const TaskStateFrame = obj({ type: z.literal('task_state'), task: TaskState });
export type TaskStateFrame = z.infer<typeof TaskStateFrame>;

export const AgentTurnEndFrame = obj({
  type: z.literal('turn_end'),
  turn_id: RunId,
  seq: Seq,
  resume_seq: Seq,
  reason: z.enum(['completed', 'waiting_tool', 'aborted', 'error', 'limit']),
});
export type AgentTurnEndFrame = z.infer<typeof AgentTurnEndFrame>;

/** App to Worker, every 60 s in the foreground. Only the bound executor renews its device wait. */
export const HeartbeatFrame = obj({ type: z.literal('heartbeat'), task_id: TaskId });
export type HeartbeatFrame = z.infer<typeof HeartbeatFrame>;

/** App to Worker. Any authenticated owner socket may stop the active run. */
export const AbortFrame = obj({ type: z.literal('abort'), turn_id: RunId });
export type AbortFrame = z.infer<typeof AbortFrame>;

/** Worker to app, to the bound executor only. */
export const CancelStepFrame = obj({ type: z.literal('cancel_step'), task_id: TaskId, tool_use_id: ToolUseId });
export type CancelStepFrame = z.infer<typeof CancelStepFrame>;

/** Worker to app. */
export const QueuedFrame = obj({ type: z.literal('queued'), turn_id: Uuid, position: int(1) });
export type QueuedFrame = z.infer<typeof QueuedFrame>;


export const BuyingErrorCode = z.enum([
  ...ChatErrorCode.options,
  'invalid_tool_result',
  'result_conflict',
  'task_busy',
  'task_not_running',
  'executor_mismatch',
  'contract_mismatch',
  'request_conflict',
]);
export type BuyingErrorCode = z.infer<typeof BuyingErrorCode>;

/** Only negotiated sockets get it. Echo only validated identifiers that the owner owns. */
export const BuyingErrorFrame = obj({
  type: z.literal('error'),
  code: BuyingErrorCode,
  message: text(1, 300),
  turn_id: RunId.optional(),
  request_id: Uuid.optional(),
  task_id: TaskId.optional(),
  tool_use_id: ToolUseId.optional(),
});
export type BuyingErrorFrame = z.infer<typeof BuyingErrorFrame>;

/** App to Worker on a buying-negotiated socket. A frame in the other direction fails. */
export const AgentClientFrame = z.union([
  DirectUserMsg,
  DirectResume,
  AgentResume,
  DirectToolResultFrame,
  BuyingToolResultFrame,
  TaskStartRequest,
  HeartbeatFrame,
  AbortFrame,
]).superRefine(clientFrameCap);
export type AgentClientFrame = z.infer<typeof AgentClientFrame>;

/** Worker to app on a buying-negotiated socket. */
export const AgentServerFrame = z.union([
  SessionReady,
  ResumeBegin,
  ResumeComplete,
  AgentResumeComplete,
  TurnBeginFrame,
  DeltaFrame,
  AgentBlockEndFrame,
  AgentToolUseFrame,
  DeviceDelivery,
  ToolUseStartFrame,
  AgentActivityFrame,
  ChatMetaFrame,
  TurnEndFrame,
  AgentTurnEndFrame,
  AbortAckFrame,
  BuyingErrorFrame,
  PongFrame,
  TaskStartGranted,
  TaskStateFrame,
  CancelStepFrame,
  QueuedFrame,
  ToolResultAck,
]);
export type AgentServerFrame = z.infer<typeof AgentServerFrame>;

/** Spec 5.4: a device call in history is an activity with the call ID, the name and its line. */
export function deriveDeviceActivity(toolUse: { type?: 'tool_use'; id: string; name: string; input: unknown }, status: ActivityStatus): ActivityBlock {
  const input = toolUse.input;
  const fields = input !== null && typeof input === 'object' ? (input as Record<string, unknown>) : {};
  const candidate = fields['status_line'] ?? fields['summary_line'];
  const label = typeof candidate === 'string' && StatusLine.safeParse(candidate).success ? candidate : 'Working in the store';
  return { type: 'agent_activity', tool_use_id: toolUse.id, name: toolUse.name, label, status };
}

/** The frame fields that the submission digest reads. */
interface SubmittedFrame {
  tool_use_id: string;
  agent?: { task_id: string; executor_id: string };
  content: readonly [{ readonly content: readonly [{ readonly json: unknown }] }];
}

/**
 * The text that the runtime hashes for the submission digest (spec 10.1): RFC 8785 JSON of the
 * logical result. It leaves out the submission ID, connection IDs and server times.
 */
export function submissionDigestInput(frame: SubmittedFrame): string {
  const result = frame.content[0].content[0].json as JsonValue;
  if (frame.agent === undefined) return canonicalJson({ result, tool_use_id: frame.tool_use_id });
  return canonicalJson({
    executor_id: normalizeUuid(frame.agent.executor_id),
    result,
    task_id: frame.agent.task_id,
    tool_use_id: frame.tool_use_id,
  });
}

function sameId(a: string | null | undefined, b: string | null | undefined): boolean {
  return a !== null && a !== undefined && b !== null && b !== undefined && normalizeUuid(a) === normalizeUuid(b);
}

function compareDecision<T extends Record<string, unknown>>(rule: string, expected: T, actual: T, report: Report): void {
  for (const key of Object.keys(expected)) {
    if (canonicalJson((expected[key] ?? null) as JsonValue) !== canonicalJson((actual[key] ?? null) as JsonValue)) {
      report('context_mismatch', ['decision', key], rule);
    }
  }
}

export const NegotiationDecision = obj({ advertised: z.boolean(), agreement: AgentAgreement.nullable(), device_calls: z.boolean() });
export type NegotiationDecision = z.infer<typeof NegotiationDecision>;

export interface NegotiationFacts {
  server: { buying_enabled: boolean; contracts: ContractId };
  hello?: AgentHello | undefined;
  /** The contract that an active task pinned. */
  pinned?: ContractRef | undefined;
  /** The contract of the native module, on the app side. */
  native?: ContractRef | undefined;
}

/** I11 `agent_negotiated`: advertise, agree, and allow device calls. */
export function decideAgentAgreement(facts: NegotiationFacts): NegotiationDecision {
  const advertised = facts.server.buying_enabled;
  if (!advertised || facts.hello === undefined) return { advertised, agreement: null, device_calls: false };
  const ready = facts.hello.protocol === 1 && sameContract(facts.hello.contracts, facts.server.contracts);
  const agreement: AgentAgreement = { status: ready ? 'ready' : 'contract_mismatch', contracts: facts.server.contracts };
  const pinnedOk = facts.pinned === undefined || sameContract(facts.pinned, facts.server.contracts);
  const nativeOk = facts.native === undefined || sameContract(facts.native, facts.hello.contracts);
  return { advertised, agreement, device_calls: ready && pinnedOk && nativeOk };
}

const NegotiationCaseShape = obj({
  server: obj({ buying_enabled: z.boolean(), contracts: ContractId }),
  hello: AgentHello.optional(),
  pinned: ContractRef.optional(),
  native: ContractRef.optional(),
  decision: NegotiationDecision,
});

function checkNegotiationCase(value: z.infer<typeof NegotiationCaseShape>, report: Report): void {
  compareDecision('I11', decideAgentAgreement(value), value.decision, report);
}

/** Facts plus the decision that a runtime made. The decision must equal decideAgentAgreement. */
export const NegotiationCase = NegotiationCaseShape.superRefine(refineWith(checkNegotiationCase));
export type NegotiationCase = z.infer<typeof NegotiationCase>;

export function validateNegotiationCase(value: NegotiationCase): ContractError[] {
  return collect('NegotiationCase', checkNegotiationCase, value);
}

const ExecutorAuthorizationCaseShape = obj({
  action: z.enum(['submit_result', 'cancel_start']),
  submitter: obj({ owner: z.boolean(), buying_ready: z.boolean(), executor_id: Uuid.nullable(), connection_id: Uuid }),
  call: obj({ phase: z.enum(['start', 'device']), state: z.enum(['pending', 'closed']), granted: z.boolean() }),
  binding: obj({ executor_id: Uuid, connection_id: Uuid.nullable() }).nullable(),
  original_executor_id: Uuid.nullable(),
  decision: z.enum(['allow', 'deny']),
});
export type ExecutorAuthorizationFacts = Omit<z.infer<typeof ExecutorAuthorizationCaseShape>, 'decision'>;

/** I12 `executor_authorized` (spec 10.1). */
export function decideExecutorAuthorization(facts: ExecutorAuthorizationFacts): 'allow' | 'deny' {
  const { submitter, call, binding } = facts;
  if (!submitter.owner) return 'deny';
  if (facts.action === 'cancel_start' && call.phase === 'start' && call.state === 'pending' && !call.granted) {
    return submitter.buying_ready ? 'allow' : 'deny';
  }
  if (call.state === 'closed') return sameId(submitter.executor_id, facts.original_executor_id) ? 'allow' : 'deny';
  if (call.phase === 'start' && !call.granted) return 'deny';
  if (binding === null) return 'deny';
  return sameId(submitter.executor_id, binding.executor_id) && sameId(submitter.connection_id, binding.connection_id) ? 'allow' : 'deny';
}

function checkExecutorAuthorizationCase(value: z.infer<typeof ExecutorAuthorizationCaseShape>, report: Report): void {
  if (decideExecutorAuthorization(value) !== value.decision) report('context_mismatch', ['decision'], 'I12');
}

export const ExecutorAuthorizationCase = ExecutorAuthorizationCaseShape.superRefine(refineWith(checkExecutorAuthorizationCase));
export type ExecutorAuthorizationCase = z.infer<typeof ExecutorAuthorizationCase>;

export function validateExecutorAuthorizationCase(value: ExecutorAuthorizationCase): ContractError[] {
  return collect('ExecutorAuthorizationCase', checkExecutorAuthorizationCase, value);
}

export const SubmissionDecision = obj({
  ack: AckDisposition.nullable(),
  error: z.enum(['turn_conflict', 'result_conflict', 'invalid_tool_result']).nullable(),
  /** A new outcome row or late-note row. */
  new_row: z.boolean(),
  /** A new receipt row for this submission ID. */
  receipt: z.boolean(),
});
export type SubmissionDecision = z.infer<typeof SubmissionDecision>;

const SubmissionCaseShape = obj({
  submission: obj({ turn_id: Uuid, digest: Sha256 }),
  stored: obj({ digest: Sha256, ack: AckDisposition }).nullable(),
  /** The submission ID already names another message, such as a user message. */
  turn_id_taken: z.boolean(),
  call: obj({ state: z.enum(['pending', 'accepted', 'closed_by_server']), accepted_digest: Sha256.nullable(), late_digest: Sha256.nullable() }),
  payload_valid: z.boolean(),
  decision: SubmissionDecision,
});
export type SubmissionFacts = Omit<z.infer<typeof SubmissionCaseShape>, 'decision'>;

/**
 * I13 `submission_idempotent`: spec 10.1 steps 3 to 7, with the node 07 receipt rules. A new
 * submission ID that repeats an accepted result or the stored late note writes a receipt only.
 * A different later late report is a conflict and never replaces the first note.
 */
export function decideSubmission(facts: SubmissionFacts): SubmissionDecision {
  const none = { new_row: false, receipt: false };
  const stored = facts.stored;
  if (stored !== null) {
    if (stored.digest !== facts.submission.digest) return { ack: null, error: 'turn_conflict', ...none };
    const ack = stored.ack === 'accepted' ? 'duplicate' : stored.ack;
    return { ack, error: ack === 'rejected' ? 'invalid_tool_result' : null, ...none };
  }
  if (facts.turn_id_taken) return { ack: null, error: 'turn_conflict', ...none };
  const call = facts.call;
  switch (call.state) {
    case 'pending':
      return facts.payload_valid
        ? { ack: 'accepted', error: null, new_row: true, receipt: true }
        : { ack: 'rejected', error: 'invalid_tool_result', new_row: true, receipt: true };
    case 'accepted':
      return call.accepted_digest === facts.submission.digest
        ? { ack: 'duplicate', error: null, new_row: false, receipt: true }
        : { ack: null, error: 'result_conflict', ...none };
    case 'closed_by_server':
      if (!facts.payload_valid) return { ack: 'rejected', error: 'invalid_tool_result', ...none };
      if (call.late_digest === null) return { ack: 'late_recorded', error: null, new_row: true, receipt: true };
      return call.late_digest === facts.submission.digest
        ? { ack: 'late_recorded', error: null, new_row: false, receipt: true }
        : { ack: null, error: 'result_conflict', ...none };
  }
}

function checkSubmissionCase(value: z.infer<typeof SubmissionCaseShape>, report: Report): void {
  compareDecision('I13', decideSubmission(value), value.decision, report);
}

export const SubmissionCase = SubmissionCaseShape.superRefine(refineWith(checkSubmissionCase));
export type SubmissionCase = z.infer<typeof SubmissionCase>;

export function validateSubmissionCase(value: SubmissionCase): ContractError[] {
  return collect('SubmissionCase', checkSubmissionCase, value);
}

export const DeliveryDecision = obj({
  handling: z.enum(['display_only', 'execute', 'attach', 'resend_cached', 'observe_unknown', 'conflict']),
  reason: z.literal('recovery_without_receipt').nullable(),
});
export type DeliveryDecision = z.infer<typeof DeliveryDecision>;

const DeliveryCaseShape = obj({
  source: z.enum(['history', 'live']),
  pending: z.boolean(),
  ledger: obj({ receipt: z.boolean(), result: z.boolean(), same_process: z.boolean(), input_matches: z.boolean() }).nullable(),
  decision: DeliveryDecision,
});
export type DeliveryFacts = Omit<z.infer<typeof DeliveryCaseShape>, 'decision'>;

/** I14 `replay_non_executable`: the phone rows of the recovery matrix (spec 10.3). */
export function decideDeliveryHandling(facts: DeliveryFacts): DeliveryDecision {
  if (facts.source === 'history') return { handling: 'display_only', reason: null };
  const ledger = facts.ledger;
  if (ledger === null || !ledger.receipt) {
    return facts.pending ? { handling: 'observe_unknown', reason: 'recovery_without_receipt' } : { handling: 'execute', reason: null };
  }
  if (!ledger.input_matches) return { handling: 'conflict', reason: null };
  if (ledger.result) return { handling: 'resend_cached', reason: null };
  return ledger.same_process ? { handling: 'attach', reason: null } : { handling: 'observe_unknown', reason: null };
}

function checkDeliveryCase(value: z.infer<typeof DeliveryCaseShape>, report: Report): void {
  compareDecision('I14', decideDeliveryHandling(value), value.decision, report);
}

export const DeliveryCase = DeliveryCaseShape.superRefine(refineWith(checkDeliveryCase));
export type DeliveryCase = z.infer<typeof DeliveryCase>;

export function validateDeliveryCase(value: DeliveryCase): ContractError[] {
  return collect('DeliveryCase', checkDeliveryCase, value);
}

// ============================================================================
// 11. Native boundary and screenshots (spec 12)
// ============================================================================

/**
 * The Worker delivers the model's `BrowserStep` unchanged (I01, I13). The app executor resolves `navigate.target_id`
 * and `new_tab.target_id` against the pinned TaskSpec in `NativeTaskContext.spec`, and sends `{target_id, url}`
 * (node 06 spec 12.1, release 4 spec 8). So a native target ID always comes with its URL, and a lone one is not a
 * native form. A `navigate` may also carry a URL alone, and a `new_tab` a URL or nothing, as the model forms may.
 * The refinement is the shared field rules of the model `Action`, without its model-only `new_tab` rule.
 */
export const NativeAction = z
  .union([
    ...BASE_ACTION_BRANCHES,
    obj({ type: z.literal('navigate'), target_id: shortId(), url: HttpsUrl, ...SETTLE_FIELD }),
    obj({ type: z.literal('new_tab'), url: HttpsUrl.optional(), ...SETTLE_FIELD }),
    obj({ type: z.literal('new_tab'), target_id: shortId(), url: HttpsUrl, ...SETTLE_FIELD }),
  ])
  .superRefine(refineWith(checkActionFields));
export type NativeAction = z.infer<typeof NativeAction>;

/** Installed only from a validated server grant. It does not navigate. */
export const NativeTaskContext = obj({ task_id: TaskId, contracts: ContractId, executor_id: Uuid, spec: TaskSpec, settings: TaskSettings });
export type NativeTaskContext = z.infer<typeof NativeTaskContext>;

export const NativeFailure = z.enum(['scope_blocked', 'load_failed', 'timeout', 'user_control', 'contract_mismatch', 'no_running_task', 'process_terminated']);
export type NativeFailure = z.infer<typeof NativeFailure>;

export const NativeMode = z.enum(['agent', 'user']);
export type NativeMode = z.infer<typeof NativeMode>;

export const ConfigureTaskReply = z.discriminatedUnion('ok', [obj({ ok: z.literal(true) }), obj({ ok: z.literal(false), error: NativeFailure })]);
export type ConfigureTaskReply = z.infer<typeof ConfigureTaskReply>;

const LOAD_URL_FIELDS = { task_id: TaskId, request_id: Uuid, url: HttpsUrl, deadline_ms: int(1000, 30_000) };
const OBSERVE_FIELDS = { task_id: TaskId, max_chars: int(1000, OBSERVATION_MAX_UNITS), deadline_ms: int(500, 10_000) };
const STEP_FIELDS = { task_id: TaskId, tool_use_id: ToolUseId, actions: z.array(NativeAction).min(1).max(4), deadline_ms: int(1000, 30_000) };
const SNAPSHOT_FIELDS = { task_id: TaskId, tool_use_id: ToolUseId, width_px: int(320, 430), purpose: z.enum(['step', 'order_confirmation']) };

/** Code-only: the granted initial URL or an authorized recovery. Never a retry of an uncertain cart-add. */
export const LoadUrlRequest = obj(LOAD_URL_FIELDS);
export type LoadUrlRequest = z.infer<typeof LoadUrlRequest>;

export const LoadUrlReply = z.discriminatedUnion('ok', [
  obj({ ok: z.literal(true), page: PageSnapshot }),
  obj({ ok: z.literal(false), error: NativeFailure, page: PageSnapshot }),
]);
export type LoadUrlReply = z.infer<typeof LoadUrlReply>;

export const ObserveRequest = obj(OBSERVE_FIELDS);
export type ObserveRequest = z.infer<typeof ObserveRequest>;

/** Deadlines are durations at receipt, not wall-clock times. */
export const StepRequest = obj(STEP_FIELDS).superRefine(refineWith(checkActionBatch));
export type StepRequest = z.infer<typeof StepRequest>;

/** I06 and I07 for the page of a step reply (ruling R-S). The errors sit under `page`. */
function checkStepReply(reply: { results: readonly ActionResult[]; page: PageSnapshotShape }, report: Report): void {
  const pageReport: Report = (code, segments, rule) => report(code, ['page', ...segments], rule);
  checkSnapshotFields(reply.page, pageReport);
  checkObservation(reply.page, { kind: 'step_reply', results: reply.results }, pageReport);
}

/**
 * The reply of `step` (spec 12.1). Its page is not a plain `PageSnapshot`: the observation carries one `[read]` block
 * for each ok result with a read kind, as a step result does, and has no `[last]` section (release 4 spec 7.3, 8).
 */
export const StepReply = obj({
  results: z.array(ActionResult).max(4),
  page: PageSnapshotShape,
  timings: StepTimings,
  takeover_ms: DurationMs.optional(),
  screenshot_id: ScreenshotId.optional(),
}).superRefine(refineWith(checkStepReply));
export type StepReply = z.infer<typeof StepReply>;

export const CancelRequest = obj({ task_id: TaskId, tool_use_id: ToolUseId });
export type CancelRequest = z.infer<typeof CancelRequest>;

export const CancelReply = obj({ state: z.enum(['not_running', 'cancelled_before_start', 'stopping_after_current']) });
export type CancelReply = z.infer<typeof CancelReply>;

export const ScreenshotPurpose = SNAPSHOT_FIELDS.purpose;
export type ScreenshotPurpose = z.infer<typeof ScreenshotPurpose>;

export const SnapshotRequest = obj(SNAPSHOT_FIELDS);
export type SnapshotRequest = z.infer<typeof SnapshotRequest>;

/** Swift captures, masks and uploads. Only the opaque ID crosses into JS. */
export const SnapshotReply = z.discriminatedUnion('ok', [
  obj({ ok: z.literal(true), screenshot_id: ScreenshotId }),
  obj({ ok: z.literal(false), error: z.enum(['stage_not_allowed', 'user_control', 'failed']) }),
]);
export type SnapshotReply = z.infer<typeof SnapshotReply>;

export const ClearTaskRequest = obj({ task_id: TaskId });
export type ClearTaskRequest = z.infer<typeof ClearTaskRequest>;

export const ClearTaskReply = obj({ ok: z.literal(true) });
export type ClearTaskReply = z.infer<typeof ClearTaskReply>;

/**
 * The framework-free native boundary. A plain Swift core plus a thin Expo adapter implements it.
 * Raw cookies, session storage, payment credentials and screenshot bytes never cross into JS.
 * Native code enforces the scope, order and secret gates itself.
 */
export interface NativePageController {
  configureTask(req: NativeTaskContext): Promise<ConfigureTaskReply>;
  loadUrl(req: LoadUrlRequest): Promise<LoadUrlReply>;
  observe(req: ObserveRequest): Promise<PageSnapshot>;
  step(req: StepRequest): Promise<StepReply>;
  cancel(req: CancelRequest): Promise<CancelReply>;
  snapshot(req: SnapshotRequest): Promise<SnapshotReply>;
  clearTask(req: ClearTaskRequest): Promise<ClearTaskReply>;
  getMode(): Promise<NativeMode>;
  onModeChange(listener: (mode: NativeMode) => void): () => void;
}

/** One native call, tagged by operation, for the I15 check. */
export const NativeRequest = z.discriminatedUnion('op', [
  obj({ op: z.literal('load_url'), ...LOAD_URL_FIELDS }),
  obj({ op: z.literal('observe'), ...OBSERVE_FIELDS }),
  obj({ op: z.literal('step'), ...STEP_FIELDS }).superRefine(refineWith(checkActionBatch)),
  obj({ op: z.literal('snapshot'), ...SNAPSHOT_FIELDS }),
]);
export type NativeRequest = z.infer<typeof NativeRequest>;

export interface NativeRequestFacts {
  /** The configured task context, or null before configureTask. */
  context: NativeTaskContext | null;
  mode: NativeMode;
  /** The stage of the current page. */
  page_stage: Stage;
  request: NativeRequest;
}

/**
 * I15 `native_request_scoped`: context, task, mode, the capture stage, and the pages that a step opens. A
 * `navigate` or `new_tab` with a target ID needs a pinned target and its exact URL. One with a URL alone needs
 * a host inside the scope hosts of the task's targets (release 4 spec 5.3, 8). `fetch.url` is not checked:
 * same-site needs the URL of the current page, and these facts hold only its stage.
 */
export function validateNativeRequest(facts: NativeRequestFacts): ContractError[] {
  const errors: ContractError[] = [];
  const mismatch = (segments: PathSegment[]) => errors.push(contextError('I15', segments));
  const { context, request } = facts;
  if (context === null) return [contextError('I15', ['context'])];
  if (request.task_id !== context.task_id) mismatch(['request', 'task_id']);
  if (request.op !== 'observe' && facts.mode === 'user') mismatch(['mode']);
  if (request.op === 'load_url' && !context.spec.targets.some((target) => target.url === request.url)) mismatch(['request', 'url']);
  if (request.op === 'step') {
    request.actions.forEach((action, i) => {
      if (action.type !== 'navigate' && action.type !== 'new_tab') return;
      if ('target_id' in action) {
        const target = context.spec.targets.find((candidate) => candidate.targetId === action.target_id);
        if (target === undefined) mismatch(['request', 'actions', i, 'target_id']);
        else if (target.url !== action.url) mismatch(['request', 'actions', i, 'url']);
      } else if (action.url !== undefined && !isUrlInTaskScope(action.url, context.spec)) {
        mismatch(['request', 'actions', i, 'url']);
      }
    });
  }
  if (request.op === 'snapshot' && (facts.page_stage === 'login' || facts.page_stage === 'payment')) mismatch(['page_stage']);
  return sortErrors(errors);
}

const NativeRequestCaseShape = obj({
  context: NativeTaskContext.nullable(),
  mode: NativeMode,
  page_stage: Stage,
  request: NativeRequest,
  decision: z.enum(['allow', 'refuse']),
});

function checkNativeRequestCase(value: z.infer<typeof NativeRequestCaseShape>, report: Report): void {
  const allowed = validateNativeRequest(value).length === 0;
  if ((value.decision === 'allow') !== allowed) report('context_mismatch', ['decision'], 'I15');
}

export const NativeRequestCase = NativeRequestCaseShape.superRefine(refineWith(checkNativeRequestCase));
export type NativeRequestCase = z.infer<typeof NativeRequestCase>;

export function validateNativeRequestCase(value: NativeRequestCase): ContractError[] {
  return collect('NativeRequestCase', checkNativeRequestCase, value);
}

const BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

/** Standard padded base64. Null for any other text. No platform API. */
export function decodeBase64(value: string): Uint8Array | null {
  if (value.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(value)) return null;
  const padding = value.endsWith('==') ? 2 : value.endsWith('=') ? 1 : 0;
  const out = new Uint8Array((value.length / 4) * 3 - padding);
  let o = 0;
  const digit = (char: string | undefined) => (char === undefined || char === '=' ? 0 : BASE64_ALPHABET.indexOf(char));
  for (let i = 0; i < value.length; i += 4) {
    const n = (digit(value[i]) << 18) | (digit(value[i + 1]) << 12) | (digit(value[i + 2]) << 6) | digit(value[i + 3]);
    if (o < out.length) out[o++] = (n >> 16) & 255;
    if (o < out.length) out[o++] = (n >> 8) & 255;
    if (o < out.length) out[o++] = n & 255;
  }
  return out;
}

/** Checks the JPEG signature and reads the frame size from the first SOF segment. */
export function inspectJpeg(bytes: Uint8Array): { ok: true; width: number; height: number } | { ok: false } {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return { ok: false };
  let i = 2;
  while (i + 4 <= bytes.length) {
    if (bytes[i] !== 0xff) return { ok: false };
    let marker = bytes[i + 1] ?? 0;
    while (marker === 0xff && i + 2 < bytes.length) {
      i += 1;
      marker = bytes[i + 1] ?? 0;
    }
    i += 2;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (marker === 0xd8 || marker === 0xd9 || marker === 0xda) return { ok: false };
    const length = ((bytes[i] ?? 0) << 8) | (bytes[i + 1] ?? 0);
    if (length < 2 || i + length > bytes.length) return { ok: false };
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      if (length < 7) return { ok: false };
      const height = ((bytes[i + 3] ?? 0) << 8) | (bytes[i + 4] ?? 0);
      const width = ((bytes[i + 5] ?? 0) << 8) | (bytes[i + 6] ?? 0);
      return width > 0 && height > 0 ? { ok: true, width, height } : { ok: false };
    }
    i += length;
  }
  return { ok: false };
}

export const MAX_SCREENSHOT_BYTES = 307_200;
/** Delete image bytes no later than this after upload, abandoned uploads included. */
export const SCREENSHOT_LIFETIME_MS = 24 * HOUR_MS;

/** Request headers of `POST /v1/agent/screenshots`, names in lower case. No user_id, no proxy credential. */
export const ScreenshotUploadHeaders = obj({
  'content-type': z.literal('image/jpeg'),
  'x-chat-id': Id,
  'x-task-id': TaskId,
  'x-tool-use-id': ToolUseId,
  'x-executor-id': Uuid,
  'x-agent-contracts': Sha256,
  'x-capture-purpose': ScreenshotPurpose,
});
export type ScreenshotUploadHeaders = z.infer<typeof ScreenshotUploadHeaders>;

/** 201 for a new upload, 200 for an identical repeat. */
export const ScreenshotUploadResponse = obj({ screenshot_id: ScreenshotId, expires_at: IsoTime });
export type ScreenshotUploadResponse = z.infer<typeof ScreenshotUploadResponse>;

export const ScreenshotErrorCode = z.enum(['invalid_request', 'unauthorized', 'not_found', 'screenshot_conflict', 'too_large', 'rate_limited', 'unavailable']);
export type ScreenshotErrorCode = z.infer<typeof ScreenshotErrorCode>;

/** Fixed, sanitized copy only. A 404 does not tell whether the task or the call exists. */
export const ScreenshotErrorBody = obj({ error: ScreenshotErrorCode, message: text(1, 300) });
export type ScreenshotErrorBody = z.infer<typeof ScreenshotErrorBody>;

export type ScreenshotStatus = 200 | 201 | 400 | 401 | 404 | 409 | 413 | 429 | 503;

const ScreenshotUploadCaseShape = obj({
  /** The raw request headers, names in lower case. */
  headers: guardedRecord(text(0, 512), 32),
  body_base64: z.string().max(409_600),
  /** The byte count that the runtime read before it stopped. */
  body_bytes: int(0),
  /** The SHA-256 of the body. The runtime computes it. */
  body_sha256: Sha256,
  authenticated: z.boolean(),
  /** The user owns the chat and the task. */
  owner: z.boolean(),
  rate_limited: z.boolean(),
  storage_available: z.boolean(),
  pending_call: obj({
    chat_id: Id,
    task_id: TaskId,
    tool_use_id: ToolUseId,
    name: ToolName,
    input: JsonObject,
    executor_id: Uuid,
    contracts_hash: Sha256,
  }).nullable(),
  /** Node 23 authorized the order-confirmation capture after the user acted. */
  order_capture_authorized: z.boolean(),
  /** The earlier successful upload for this call and purpose. */
  existing: obj({ body_sha256: Sha256, screenshot_id: ScreenshotId, expires_at: IsoTime }).nullable(),
  decision: z.union([
    z.literal(200),
    z.literal(201),
    z.literal(400),
    z.literal(401),
    z.literal(404),
    z.literal(409),
    z.literal(413),
    z.literal(429),
    z.literal(503),
  ]),
});
export type ScreenshotUploadFacts = Omit<z.infer<typeof ScreenshotUploadCaseShape>, 'decision'>;

/** I16 `screenshot_owned`: the status of one upload (spec 12.2). */
export function decideScreenshotUpload(facts: ScreenshotUploadFacts): ScreenshotStatus {
  if (!facts.authenticated) return 401;
  if (facts.body_bytes > MAX_SCREENSHOT_BYTES) return 413;
  if (facts.rate_limited) return 429;
  const parsed = ScreenshotUploadHeaders.safeParse(facts.headers);
  if (!parsed.success) return 400;
  const headers = parsed.data;
  const call = facts.pending_call;
  if (!facts.owner || call === null) return 404;
  const sameCall =
    call.chat_id === headers['x-chat-id'] &&
    call.task_id === headers['x-task-id'] &&
    call.tool_use_id === headers['x-tool-use-id'] &&
    sameId(call.executor_id, headers['x-executor-id']) &&
    call.contracts_hash === headers['x-agent-contracts'];
  if (!sameCall) return 404;
  if (headers['x-capture-purpose'] === 'step') {
    const step = BrowserStep.safeParse(call.input);
    if (call.name !== 'browser_step' || !step.success || !step.data.actions.some((action) => action.type === 'screenshot')) return 404;
  } else if (call.name !== 'stop_at_payment' || !facts.order_capture_authorized) {
    return 404;
  }
  const bytes = decodeBase64(facts.body_base64);
  if (bytes === null || bytes.length !== facts.body_bytes) return 400;
  const image = inspectJpeg(bytes);
  if (!image.ok || image.width < 320 || image.width > 430 || image.height > 2048) return 400;
  if (facts.existing !== null) return facts.existing.body_sha256 === facts.body_sha256 ? 200 : 409;
  if (!facts.storage_available) return 503;
  return 201;
}

function checkScreenshotUploadCase(value: z.infer<typeof ScreenshotUploadCaseShape>, report: Report): void {
  if (decideScreenshotUpload(value) !== value.decision) report('context_mismatch', ['decision'], 'I16');
}

export const ScreenshotUploadCase = ScreenshotUploadCaseShape.superRefine(refineWith(checkScreenshotUploadCase));
export type ScreenshotUploadCase = z.infer<typeof ScreenshotUploadCase>;

export function validateScreenshotUploadCase(value: ScreenshotUploadCase): ContractError[] {
  return collect('ScreenshotUploadCase', checkScreenshotUploadCase, value);
}

const ScreenshotReferenceCaseShape = obj({
  screenshot_id: ScreenshotId,
  chat_id: Id,
  tool_use_id: ToolUseId,
  /** The uploads that the user owns. */
  owned: z.array(obj({ screenshot_id: ScreenshotId, chat_id: Id, tool_use_id: ToolUseId })).max(50),
  decision: z.enum(['accept', 'reject']),
});
export type ScreenshotReferenceFacts = Omit<z.infer<typeof ScreenshotReferenceCaseShape>, 'decision'>;

/** I16: a screenshot_id in a result must be an upload of the same user, chat and call. */
export function decideScreenshotReference(facts: ScreenshotReferenceFacts): 'accept' | 'reject' {
  const owned = facts.owned.some(
    (upload) => upload.screenshot_id === facts.screenshot_id && upload.chat_id === facts.chat_id && upload.tool_use_id === facts.tool_use_id,
  );
  return owned ? 'accept' : 'reject';
}

function checkScreenshotReferenceCase(value: z.infer<typeof ScreenshotReferenceCaseShape>, report: Report): void {
  if (decideScreenshotReference(value) !== value.decision) report('context_mismatch', ['decision'], 'I16');
}

export const ScreenshotReferenceCase = ScreenshotReferenceCaseShape.superRefine(refineWith(checkScreenshotReferenceCase));
export type ScreenshotReferenceCase = z.infer<typeof ScreenshotReferenceCase>;

// ============================================================================
// 12. Invariants and the context table (spec 13.3)
// ============================================================================

/** The stable contextual invariant IDs. invariants.json describes each one. */
export const INVARIANTS = Object.freeze({
  I01: 'tool_ids_agree',
  I02: 'human_answer_matches',
  I03: 'action_batch_order',
  I04: 'result_matches_call',
  I05: 'result_execution_order',
  I06: 'snapshot_agrees',
  I07: 'snapshot_visibility_budget',
  I08: 'target_eligible',
  I09: 'task_caps_consistent',
  I10: 'control_result_matches',
  I11: 'agent_negotiated',
  I12: 'executor_authorized',
  I13: 'submission_idempotent',
  I14: 'replay_non_executable',
  I15: 'native_request_scoped',
  I16: 'screenshot_owned',
  I17: 'action_target_form',
} as const);
export type InvariantId = keyof typeof INVARIANTS;

/** The context of a contract fixture (spec 13.1). */
export interface FixtureContext {
  tool_name?: string | undefined;
  /** The persisted call input. */
  call_input?: unknown;
  task?: TaskSpec | undefined;
  executor_id?: string | undefined;
}

const PERSISTED_CALL_ERROR: ContractError = { code: 'context_mismatch', path: '/tool_use_id', rule: 'I01' };

function resultErrors(result: ContractResult<unknown>): ContractError[] {
  return result.ok ? [] : result.errors;
}

function admissionErrors(frame: { tool_use_id: string }, context: FixtureContext): ContractError[] {
  if (context.tool_name === undefined) return [];
  const call: PersistedCall = { tool_use_id: frame.tool_use_id, name: context.tool_name, input: context.call_input ?? {} };
  if (context.executor_id !== undefined) call.executor_id = context.executor_id;
  if (context.task !== undefined) {
    call.task_id = context.task.task_id;
    call.spec = context.task;
  }
  return resultErrors(validateToolResultForCall(frame, call));
}

function controlErrors(name: string) {
  return (value: unknown, context: FixtureContext): ContractError[] =>
    context.call_input === undefined ? [] : validateControlResult(name, context.call_input, value, context.task === undefined ? {} : { spec: context.task });
}

/** The context checks of a fixture schema. They run after the structural parse. */
const CONTEXT_CHECKS: Partial<Record<string, (value: never, context: FixtureContext) => ContractError[]>> = {
  DirectToolResultFrame: (frame: DirectToolResultFrame, context) => admissionErrors(frame, context),
  BuyingToolResultFrame: (frame: BuyingToolResultFrame, context) => admissionErrors(frame, context),
  HumanAnswer: (answer: HumanAnswer, context) => {
    if (context.call_input === undefined) return [];
    const call = MultipleChoiceQuestionsInput.safeParse(context.call_input);
    return call.success ? validateHumanAnswer(call.data, answer) : [PERSISTED_CALL_ERROR];
  },
  StepResult: (result: StepResult, context) => {
    if (context.call_input === undefined) return [];
    const call = BrowserStep.safeParse(context.call_input);
    return call.success ? validateStepResultForCall(call.data, result) : [PERSISTED_CALL_ERROR];
  },
  ServerToolResult: (result: ServerToolResult, context) =>
    context.tool_name === undefined ? [] : validateServerToolResult({ name: context.tool_name, input: context.call_input }, result),
  Target: (target: Target, context) => (context.task === undefined ? [] : validateTargetForTask(target, { spec: context.task })),
  BrowserStep: (step: BrowserStep, context) => (context.task === undefined ? [] : validateBrowserStepForTask(step, context.task)),
  ToolUseBlock: (block: ToolUseBlock) => {
    const role = getCapabilityContract(block.name)?.role;
    return role === 'display' || role === 'human' ? resultErrors(validateToolInput(block.name, block.input)) : [];
  },
  StartPurchaseTaskResult: controlErrors('start_purchase_task'),
  ConfirmListingResult: controlErrors('confirm_listing'),
  RequestHandoffResult: controlErrors('request_handoff'),
  StopAtPaymentResult: controlErrors('stop_at_payment'),
  AbortTaskResult: controlErrors('abort_task'),
};

/** The structural parse, then the context check of the schema when a context is given. */
export function checkContract<N extends SchemaName>(name: N, value: unknown, context?: FixtureContext): ContractResult<ContractType<N>> {
  const parsed = parseContract(name, value);
  if (!parsed.ok || context === undefined) return parsed;
  const check = CONTEXT_CHECKS[name] as ((value: unknown, context: FixtureContext) => ContractError[]) | undefined;
  if (check === undefined) return parsed;
  const errors = check(parsed.value, context);
  return errors.length === 0 ? parsed : { ok: false, errors: sortErrors(errors) };
}

// ============================================================================
// 13. Fixtures and the runner (spec 13.1)
// ============================================================================

export type FixtureJson = null | boolean | number | string | FixtureJson[] | { [key: string]: FixtureJson };

/**
 * Open test data. It has no depth, key or prototype guard, so a fixture can hold the bad input
 * it tests. It is never accepted as a device result. The runner reads the raw fixture input.
 */
/** Fixture data may be deeper than a contract input, so a fixture can test the depth cap. */
const MAX_FIXTURE_DEPTH = 2 * MAX_INPUT_DEPTH;

export const FixtureJsonValue: z.ZodType<FixtureJson> = depthGuarded(
  MAX_FIXTURE_DEPTH,
  z.lazy(() =>
    // An object with a catchall, not a record: zod reads an own `constructor` key as "not a record".
    z.union([z.null(), z.boolean(), z.number(), z.string(), z.array(FixtureJsonValue), z.object({}).catchall(FixtureJsonValue)]),
  ),
);

const RULE_PATTERN = /^(?:I(?:0[1-9]|1[0-7])|shape\.[A-Za-z][A-Za-z0-9]*\.(?:\$|[A-Za-z0-9_.-]+))$/;

export const ContractFixture = obj({
  fixture_id: z.string().regex(/^[a-z0-9-]{3,64}$/),
  schema: z.string().regex(/^[A-Za-z][A-Za-z0-9]{0,63}$/),
  valid: z.boolean(),
  input: FixtureJsonValue,
  context: obj({ tool_name: ToolName.optional(), call_input: JsonObject.optional(), task: TaskSpec.optional(), executor_id: Uuid.optional() }).optional(),
  expected: FixtureJsonValue.optional(),
  error: obj({ path: z.string().max(512), rule: z.string().regex(RULE_PATTERN) }).optional(),
}).superRefine((fixture, ctx) => {
  if (!SCHEMA_BY_NAME.has(fixture.schema)) issue(ctx, 'invalid_format', ['schema']);
  if (fixture.valid && fixture.error !== undefined) issue(ctx, 'unknown_key', ['error']);
  if (!fixture.valid && fixture.error === undefined) issue(ctx, 'invalid_type', ['error']);
  if (!fixture.valid && fixture.expected !== undefined) issue(ctx, 'unknown_key', ['expected']);
});
export type ContractFixture = z.infer<typeof ContractFixture>;

/** A one-page golden fixture has no TaskSpec, so it takes the shared branches with no `target_id` form. `checkGoldenFixture` runs I17. */
const GoldenAction = z.union([...BASE_ACTION_BRANCHES]);

function checkGoldenFixture(fixture: GoldenFixtureShape, report: Report): void {
  const segments = fixture.page.html_path.split('/');
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) report('invalid_format', ['page', 'html_path']);
  const isStep = fixture.kind === 'step';
  if (isStep !== (fixture.expected_actions !== undefined)) report(isStep ? 'invalid_type' : 'unknown_key', ['expected_actions']);
  if (isStep !== (fixture.expected_results !== undefined)) report(isStep ? 'invalid_type' : 'unknown_key', ['expected_results']);
  if (!parseObservation(fixture.observation).ok) report('invalid_format', ['observation'], 'I06');
  if (fixture.expected_observation_after !== undefined && !parseObservation(fixture.expected_observation_after).ok) {
    report('invalid_format', ['expected_observation_after'], 'I06');
  }
  const actions = fixture.expected_actions;
  const results = fixture.expected_results;
  // I17 and the fetch field rules, as in `Action`. They run here and not on GoldenAction: zod drops an optional field
  // whose value has an issue, so a refinement on the action would hide `expected_actions` from the checks below.
  actions?.forEach((action, i) => checkActionFields(action, (code, segments, rule) => report(code, ['expected_actions', i, ...segments], rule)));
  if (actions !== undefined && results !== undefined) {
    if (actions.length !== results.length) report('context_mismatch', ['expected_results'], 'I04');
    results.forEach((result, i) => {
      const action = actions[i];
      if (action === undefined) return;
      const echo = actionEcho(action);
      if (result.index !== i || result.type !== action.type || result.ref !== echo.ref || result.target_id !== echo.target_id) {
        report('context_mismatch', ['expected_results', i], 'I04');
      }
    });
    for (const error of validateResultOrder(results)) report(error.code, ['expected_results', ...pointerSegments(error.path).slice(1)], error.rule);
  }
}

const GoldenFixtureShape = obj({
  fixture_id: z.string().regex(/^[a-z0-9-]{3,64}$/),
  contract: z.literal('agent-contracts@1'),
  kind: z.enum(['observe', 'step']),
  page: obj({
    html_path: z.string().regex(/^[A-Za-z0-9_][A-Za-z0-9._/-]*\.html$/),
    source: z.enum(['authored', 'captured']),
    url: HttpsUrl,
    viewport: obj({ width: int(1, 4096), height: int(1, 4096) }),
    ref_seed: Ref,
  }),
  setup: obj({
    scroll_y: int(0).optional(),
    user_mode: z.boolean().optional(),
    open_dialog: obj({ kind: z.enum(['alert', 'confirm', 'prompt']), text: text(1, 500) }).optional(),
  }).optional(),
  observation: text(1, OBSERVATION_MAX_UNITS),
  expected_actions: z.array(GoldenAction).min(1).max(4).optional(),
  expected_results: z.array(ActionResult).max(4).optional(),
  expected_observation_after: text(1, OBSERVATION_MAX_UNITS).optional(),
});
type GoldenFixtureShape = z.infer<typeof GoldenFixtureShape>;

/** A page fixture for the browser runtime (spec 13.1). One-page fixtures do not navigate. */
export const GoldenFixture = GoldenFixtureShape.superRefine(refineWith(checkGoldenFixture));
export type GoldenFixture = z.infer<typeof GoldenFixture>;

/** Result comparison for golden runs: everything except `ms` and `detail` must match. */
export function compareActionResults(expected: readonly ActionResult[], actual: readonly ActionResult[]): boolean {
  if (expected.length !== actual.length) return false;
  const strip = (result: ActionResult) => {
    const { ms: _ms, detail: _detail, ...rest } = result;
    return canonicalJson(rest as JsonValue);
  };
  return expected.every((result, i) => {
    const other = actual[i];
    return other !== undefined && strip(result) === strip(other);
  });
}

/** The explicit normalization of a schema's parsed value, for fixture `expected` checks. */
const NORMALIZERS: Partial<Record<string, (value: never) => unknown>> = {
  DirectUserMsg: (value: DirectUserMsg) => normalizeDirectUserMsg(value),
};

export interface FixtureOutcome {
  fixture_id: string;
  ok: boolean;
  /** Rule and path text only. Never a fixture value. */
  problems: string[];
}

/** Runs one contract fixture (spec 13.1). Consumers run the same corpus with their mirror. */
export function runContractFixture(raw: unknown): FixtureOutcome {
  const record = raw !== null && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const id = typeof record['fixture_id'] === 'string' ? record['fixture_id'] : '(no fixture_id)';
  if (exceedsDepth(raw, MAX_FIXTURE_DEPTH + 4)) return { fixture_id: id, ok: false, problems: ['the fixture is too deep'] };
  const meta = ContractFixture.safeParse(raw);
  if (!meta.success) return { fixture_id: id, ok: false, problems: [`the fixture does not match ContractFixture: ${JSON.stringify(toErrors('ContractFixture', meta.error.issues))}`] };
  const fixture = meta.data;
  const input = record['input'];
  const result = checkContract(fixture.schema as SchemaName, input, fixture.context);
  const problems: string[] = [];
  if (fixture.valid) {
    if (!result.ok) {
      problems.push(`expected valid, got ${JSON.stringify(result.errors)}`);
    } else {
      const normalize = NORMALIZERS[fixture.schema] as ((value: unknown) => unknown) | undefined;
      const actual = normalize === undefined ? result.value : normalize(result.value);
      const expected = 'expected' in record ? record['expected'] : input;
      if (canonicalJson(actual as JsonValue) !== canonicalJson(expected as JsonValue)) problems.push('the parsed value differs from the expected value');
    }
  } else if (result.ok) {
    problems.push(`expected ${fixture.error?.rule ?? '?'} at "${fixture.error?.path ?? '?'}", got valid`);
  } else if (!result.errors.some((error) => error.path === fixture.error?.path && error.rule === fixture.error.rule)) {
    problems.push(`expected ${fixture.error?.rule ?? '?'} at "${fixture.error?.path ?? '?'}", got ${JSON.stringify(result.errors)}`);
  }
  return { fixture_id: fixture.fixture_id, ok: problems.length === 0, problems };
}

// ============================================================================
// 14. JSON Schema document (spec 3.2)
// ============================================================================

export const JSON_SCHEMA_ID = 'urn:kyaloon:agent-contracts:1';

/**
 * The Draft 2020-12 registry of every exported schema, from z.toJSONSchema. An unrepresentable
 * type throws. Refinements are not in it: runtime validation is the authority (spec decision 11).
 */
export function buildJsonSchemaDocument(): JsonObject {
  const generated = z.toJSONSchema(REGISTRY, {
    target: 'draft-2020-12',
    unrepresentable: 'throw',
    uri: (id) => `#/$defs/${id}`,
  }) as { schemas: Record<string, Record<string, unknown>> };
  const defs: Record<string, JsonValue> = {};
  for (const name of Object.keys(generated.schemas).sort(compareCodeUnits)) {
    if (!SCHEMA_BY_NAME.has(name)) throw new Error(`the JSON Schema has an unnamed shared schema: ${name}`);
    const { $schema: _schema, $id: _id, ...schema } = generated.schemas[name] ?? {};
    defs[name] = schema as JsonValue;
  }
  return {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    $id: JSON_SCHEMA_ID,
    title: `${CONTRACT_NAME}@${CONTRACT_MAJOR}`,
    $defs: defs,
  };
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
  ContractRef,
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
  LegacyTurnEndFrame,
  LegacyToolProgressEvent,
  HistoricalToolUse,
  Highlight,
  RenderProductsInput,
  RenderAnswerCardInput,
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
  // Browser actions and results (spec 7)
  Stage,
  Role,
  FieldClass,
  ActionStatus,
  ActionReason,
  HandoffKind,
  ApprovalKind,
  Expect,
  KeyName,
  ReadKind,
  CookieInput,
  Action,
  ActionType,
  BrowserStep,
  ActionResult,
  CommitMethod,
  Signals,
  ObservationMeta,
  PageSnapshot,
  StepRejectReason,
  StepTimings,
  StepResult,
  ServerCause,
  ServerToolResult,
  // Buying control tools (spec 8, 10.1)
  StartPurchaseTaskInput,
  StartPurchaseTaskResult,
  ConfirmListingInput,
  ConfirmListingResult,
  RequestHandoffInput,
  RequestHandoffResult,
  PaymentLine,
  StopAtPaymentInput,
  StopAtPaymentResult,
  AbortTaskCode,
  AbortTaskInput,
  AbortTaskResult,
  BuyingPhoneResult,
  BuyingToolResultFrame,
  // Negotiation, ownership, delivery and ACK (spec 9, 10)
  AgentHello,
  AgentResume,
  AgentAgreement,
  AgentResumeComplete,
  TaskStartRequest,
  TaskStartGranted,
  DeviceDelivery,
  AgentToolUseFrame,
  AgentBlockEndFrame,
  AgentActivityFrame,
  TaskStateFrame,
  AgentTurnEndFrame,
  HeartbeatFrame,
  AbortFrame,
  AbortAckFrame,
  CancelStepFrame,
  QueuedFrame,
  AckDisposition,
  ToolResultAck,
  BuyingErrorCode,
  BuyingErrorFrame,
  AgentClientFrame,
  AgentServerFrame,
  NegotiationDecision,
  NegotiationCase,
  ExecutorAuthorizationCase,
  SubmissionDecision,
  SubmissionCase,
  DeliveryDecision,
  DeliveryCase,
  // Native boundary and screenshots (spec 12)
  NativeAction,
  NativeTaskContext,
  NativeFailure,
  NativeMode,
  ConfigureTaskReply,
  LoadUrlRequest,
  LoadUrlReply,
  ObserveRequest,
  StepRequest,
  StepReply,
  CancelRequest,
  CancelReply,
  ScreenshotPurpose,
  SnapshotRequest,
  SnapshotReply,
  ClearTaskRequest,
  ClearTaskReply,
  NativeRequest,
  NativeRequestCase,
  ScreenshotUploadHeaders,
  ScreenshotUploadResponse,
  ScreenshotErrorCode,
  ScreenshotErrorBody,
  ScreenshotUploadCase,
  ScreenshotReferenceCase,
  // Fixtures (spec 13.1)
  FixtureJsonValue,
  ContractFixture,
  GoldenFixture,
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
