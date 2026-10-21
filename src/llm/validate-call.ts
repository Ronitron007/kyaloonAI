// Node 07 spec 5.1: check the name against the offered tools and the input against node 06
// before anything runs. A failure keeps declared paths only, never a supplied value.
import {
  MAX_TOOL_INPUT_BYTES,
  canonicalJson,
  getCapabilityContract,
  utf8ByteLength,
  validateToolInput,
  type CapabilityRole,
  type JsonValue,
} from '../agent-contracts';
import type { CallContinuation, CapabilityKind } from '../database/call-ledger';
import { sha256Tagged } from './hashing';
import { schemaErrors } from './input-schema';
import type { StreamedCall } from './model-step';
import { parseToolArguments } from './tool_args';
import { parsesOwnInput, type ToolSpec } from './tool_specs';

export type InvalidReason = 'invalid_json' | 'not_object' | 'too_large' | 'unknown_tool' | 'unoffered_tool' | 'invalid_input';

interface CallBase {
  tool_use_id: string;
  tool_index: number;
  name: string;
  capability_kind: CapabilityKind;
  continuation: CallContinuation;
}

export interface ValidCall extends CallBase {
  valid: true;
  role: CapabilityRole;
  input: Record<string, unknown>;
}

export interface InvalidCall extends CallBase {
  valid: false;
  reason: InvalidReason;
  paths: string[];
  /** The parsed input, or null when no object was parsed or the input was too large. */
  input: Record<string, unknown> | null;
}

export type CheckedCall = ValidCall | InvalidCall;

/** The most paths of one refused call. The answer tools give at most this many errors too. */
export const MAX_PATHS = 20;

export function checkCall(call: StreamedCall, offered: ReadonlyMap<string, ToolSpec>): CheckedCall {
  // A provider can stream a call with no name. It is still a call, and the provider history needs a name.
  const name = call.name === '' ? 'unnamed_tool' : call.name;
  const contract = getCapabilityContract(name);
  const base: CallBase = {
    tool_use_id: call.tool_use_id,
    tool_index: call.tool_index,
    name,
    capability_kind: contract?.role ?? 'unknown',
    continuation: contract?.continuation ?? 'none',
  };
  const parsed = parseToolArguments(call.arguments);
  if (!parsed.ok) return { ...base, valid: false, reason: parsed.reason, paths: [], input: null };
  const input = parsed.input;
  if (utf8ByteLength(JSON.stringify(input)) > MAX_TOOL_INPUT_BYTES) return { ...base, valid: false, reason: 'too_large', paths: [], input: null };
  if (contract === undefined) return { ...base, valid: false, reason: 'unknown_tool', paths: [], input };
  const spec = offered.get(name);
  if (spec === undefined) return { ...base, valid: false, reason: 'unoffered_tool', paths: [], input };
  const checked = validateToolInput(name, input);
  const paths = checked.ok ? [] : checked.errors.map((error) => (error.path === '' ? '/' : error.path));
  // A tool that parses its own input gets each malformed call, so its refusal reaches the model with the zod message.
  if (contract.role === 'server' && !parsesOwnInput(name)) paths.push(...schemaErrors(spec.inputSchema, input));
  if (paths.length > 0) return { ...base, valid: false, reason: 'invalid_input', paths: [...new Set(paths)].slice(0, MAX_PATHS), input };
  return { ...base, valid: true, role: contract.role, input };
}

/** Spec 4.1: the digest of the normalized input. RFC 8785 JSON, so key order does not matter. */
export function inputDigest(call: CheckedCall): Promise<string> {
  return sha256Tagged(canonicalJson({ name: call.name, input: (call.input ?? null) as JsonValue }));
}
