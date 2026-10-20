import { z } from 'zod/v4';
import {
  AbortTaskInput,
  Action,
  ActionType,
  BROWSER_ACTION_CONTRACTS,
  ConfirmListingInput,
  Expect,
  GetBuyTargetsInput,
  RequestHandoffInput,
  StartPurchaseTaskInput,
  StatusLine,
  StopAtPaymentInput,
  type BrowserActionContract,
} from '../agent-contracts';
import type { CapabilityDefinition, ToolSpec } from '../llm/tool_specs';
import { isRecord } from './record';

type InputSchema = ToolSpec['inputSchema'];
type JsonNode = Record<string, unknown>;

function hasRef(node: unknown): boolean {
  if (Array.isArray(node)) return node.some(hasRef);
  if (!isRecord(node)) return false;
  return '$ref' in node || Object.values(node).some(hasRef);
}

function jsonSchemaOf(schema: z.ZodType): JsonNode {
  const { $schema: _dialect, ...rest } = z.toJSONSchema(schema, { io: 'input', reused: 'inline' }) as JsonNode;
  return rest;
}

export function toModelSchema(schema: z.ZodType): InputSchema {
  const out = jsonSchemaOf(schema);
  if (hasRef(out)) throw new Error('a model tool schema cannot hold a $ref');
  if (out['type'] !== 'object') throw new Error('a model tool schema needs an object root');
  return out as InputSchema;
}

function sameJson(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function mergeField(a: JsonNode, b: JsonNode): JsonNode {
  if (sameJson(a, b)) return a;
  return typeof a['type'] === 'string' && a['type'] === b['type'] ? { type: a['type'] } : {};
}

interface ActionWalk {
  types: ActionType[];
  fields: Map<string, JsonNode>;
  fieldsByType: Map<string, string[]>;
}

function walkActions(): ActionWalk {
  const seen = new Set<string>();
  const fields = new Map<string, JsonNode>();
  const fieldsByType = new Map<string, string[]>();
  for (const branch of Action.options) {
    const properties = jsonSchemaOf(branch)['properties'];
    if (!isRecord(properties) || !isRecord(properties['type'])) throw new Error('an action branch needs a type');
    const type = String(properties['type']['const']);
    seen.add(type);
    const own = fieldsByType.get(type) ?? [];
    for (const [key, value] of Object.entries(properties)) {
      if (key === 'type' || !isRecord(value)) continue;
      const merged = fields.get(key);
      fields.set(key, merged === undefined ? value : mergeField(merged, value));
      if (!own.includes(key)) own.push(key);
    }
    fieldsByType.set(type, own);
  }
  if (seen.size !== ActionType.options.length || !ActionType.options.every((type) => seen.has(type))) throw new Error('the Action union and ActionType disagree');
  return { types: [...ActionType.options], fields, fieldsByType };
}

const ACTIONS = walkActions();

export function flattenBrowserStepSchema(): InputSchema {
  const statusLine = jsonSchemaOf(StatusLine);
  return {
    type: 'object',
    properties: {
      status_line: statusLine,
      actions: {
        type: 'array',
        minItems: 1,
        maxItems: 4,
        items: {
          type: 'object',
          properties: { type: { type: 'string', enum: ACTIONS.types }, ...Object.fromEntries(ACTIONS.fields) },
          required: ['type'],
          additionalProperties: false,
        },
      },
    },
    required: ['status_line', 'actions'],
    additionalProperties: false,
  } as InputSchema;
}

function describeAction(row: BrowserActionContract): string {
  const fields = ACTIONS.fieldsByType.get(row.type) ?? [];
  const traits = [
    fields.length === 0 ? 'No fields' : `Fields ${fields.join(', ')}`,
    ...(row.side_effect ? ['Side effect'] : []),
    ...(row.navigation ? ['Navigation, last in a batch'] : []),
    `Safety class ${row.safety}`,
  ];
  return `- ${row.type}: ${traits.join('. ')}.`;
}

function maxLength(schema: z.ZodType, key: string): number {
  const properties = jsonSchemaOf(schema)['properties'];
  const limit = isRecord(properties) && isRecord(properties[key]) ? properties[key]['maxLength'] : undefined;
  if (typeof limit !== 'number') throw new Error(`no maxLength for ${key}`);
  return limit;
}

function expectKinds(): string {
  return Expect.options
    .map((branch) => {
      const properties = jsonSchemaOf(branch)['properties'];
      const fields = isRecord(properties) ? Object.keys(properties).filter((key) => key !== 'kind') : [];
      const kind = String(branch.shape.kind.value);
      return fields.length === 0 ? kind : `${kind} with ${fields.join(' and ')}`;
    })
    .join(', ');
}

const BATCH_RULES = [
  'Batch rules:',
  '- Send 1 to 4 actions in one step.',
  '- A navigation action comes last. answer_dialog comes first.',
  '- At most 2 actions that read the page. At most one screenshot, one execute_js and one fetch.',
  '- An action that does not end ok stops the step. The later actions do not run.',
  '- A navigate or new_tab names a target_id of the task, or a url inside the task scope.',
  '- Click, input and select take exactly one target: ref, selector, or x and y.',
  `- expect is optional. Its kind is one of: ${expectKinds()}. No other kind exists.`,
  '- settle is optional. Its only value is skip.',
];

export function describeBrowserStep(registry: readonly BrowserActionContract[]): string {
  return [...registry.map(describeAction), ...BATCH_RULES].join('\n');
}

const BROWSER_STEP_HEAD =
  'Run 1 to 4 browser actions on the phone of the user, then read the result. ' +
  'Write a short status_line that the user sees. Read the status of every action before the next step. ' +
  'Result: one status for each action, and the new page.\n\nActions:\n';

export const DEVICE_TOOL_SPECS: ToolSpec[] = [
  {
    name: 'browser_step',
    description: BROWSER_STEP_HEAD + describeBrowserStep(BROWSER_ACTION_CONTRACTS),
    inputSchema: flattenBrowserStepSchema(),
  },
  {
    name: 'confirm_listing',
    description: 'Compare the open listing with the task identity and give a verdict. Any verdict other than exact asks the user. Result: the decision.',
    inputSchema: toModelSchema(ConfirmListingInput),
  },
  {
    name: 'request_handoff',
    description:
      'Give control to the user for a login, an OTP, a CAPTCHA, a location, an address, an approval or a stuck page. Never type a secret. ' +
      `reason has at most ${maxLength(RequestHandoffInput, 'reason')} characters. ` +
      'Kind cart_cta, kind stuck and approval commit_method_selected need a target_ref. Give no target_ref with another kind. Result: the outcome and the page.',
    inputSchema: toModelSchema(RequestHandoffInput),
  },
  {
    name: 'stop_at_payment',
    description:
      'Stop before any order, pay or place button and show the user the cart. Never press that button. ' +
      `summary_line has at most ${maxLength(StopAtPaymentInput, 'summary_line')} characters. ` +
      `address_label has at most ${maxLength(StopAtPaymentInput, 'address_label')} characters, such as Home. ` +
      'Leave out coupon when no coupon applies. Result: the outcome that the user reports.',
    inputSchema: toModelSchema(StopAtPaymentInput),
  },
];

export const BUYING_DEFINITIONS: CapabilityDefinition[] = [
  {
    name: 'get_buy_targets',
    kind: 'data_query',
    executor: 'realdose_api',
    idempotency: 'read_only',
    parallelism: 'parallel_ok',
    description:
      'Find the store listings where the agent can buy one catalogue product. Call it only after the user asks to buy a named product. ' +
      'Result: the product identity, the targets sorted by price (lowest first), and maxUnitPriceInr.',
    inputSchema: toModelSchema(GetBuyTargetsInput),
  },
  {
    name: 'start_purchase_task',
    kind: 'human_input',
    executor: 'frontend',
    idempotency: 'non_idempotent',
    parallelism: 'serialize_by_run',
    description:
      'Ask the user to start a purchase on their phone from the newest get_buy_targets result. Takes no input. ' +
      'Call it only after a result with an eligible target. Pauses the turn until the user answers.',
    inputSchema: toModelSchema(StartPurchaseTaskInput),
  },
  {
    name: 'abort_task',
    kind: 'memory_write',
    executor: 'worker',
    idempotency: 'non_idempotent',
    parallelism: 'serialize_by_run',
    description:
      'End the running purchase task when it cannot go on. Give a code and a short reason. ' +
      'When the signals show out_of_stock=true, call it with code out_of_stock. Do not ask the user in text first. ' +
      'After the result, tell the user and offer other products. Result: the task status and the code.',
    inputSchema: toModelSchema(AbortTaskInput),
  },
];

function specsNamed(names: readonly string[]): ToolSpec[] {
  const all: ToolSpec[] = [...BUYING_DEFINITIONS, ...DEVICE_TOOL_SPECS];
  return names.map((name) => {
    const spec = all.find((s) => s.name === name);
    if (spec === undefined) throw new Error(`no buying spec ${name}`);
    return { name: spec.name, description: spec.description, inputSchema: spec.inputSchema };
  });
}

export const START_TOOLS: readonly ToolSpec[] = specsNamed(['get_buy_targets', 'start_purchase_task']);
export const TASK_TOOLS: readonly ToolSpec[] = specsNamed(['browser_step', 'confirm_listing', 'request_handoff', 'stop_at_payment', 'abort_task']);
