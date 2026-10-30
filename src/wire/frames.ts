// WS protocol — single source of truth. Per spec
// `2026-05-02-data-layer-design.md` §6 and master spec §6.3.
// Both ChatDO and Plan 3's tool loop import from here.

export type NoteBlock = { type: 'note'; kind: 'late_tool_result'; tool_use_id: string; text: string };

export type ContentBlock =
    | { type: 'text'; text: string }
    | { type: 'tool_use'; id: string; name: string; input: object }
    | { type: 'tool_result'; tool_use_id: string; content: ContentBlock[]; is_error?: boolean }
    | { type: 'thinking'; thinking: string }
    | { type: 'json'; json: unknown }
    | NoteBlock
    | AgentActivityBlock;

export type AgentActivityBlock = {
    type: 'agent_activity';
    tool_use_id: string;
    name: string;
    label: string;
    status: 'running' | 'complete' | 'error';
};

export type ToolUseBlock = Extract<ContentBlock, { type: 'tool_use' }>;

// Client → server.
export type ClientFrame =
    | { type: 'user_msg'; turn_id: string; content: ContentBlock[] }
    | { type: 'tool_result'; turn_id: string; tool_use_id: string; content: ContentBlock[] }
    | { type: 'render_ack'; tool_use_id: string }
    | { type: 'resume'; last_seq: number }
    | { type: 'abort'; turn_id: string };

// Server → client.
export type ServerFrame =
    | { type: 'turn_begin'; turn_id: string; seq: number }
    | { type: 'delta'; seq: number; block: Partial<ContentBlock> }
    | { type: 'block_end'; seq: number; block: ContentBlock }
    | { type: 'tool_use'; seq: number; block: ToolUseBlock }
    | { type: 'tool_use_start'; seq: number; tool_use_id: string; name: string }
    | { type: 'agent_activity'; seq: number; block: AgentActivityBlock }
    | { type: 'chat_meta'; chat_id: string; version?: number; title?: string | null }
    | { type: 'turn_end'; turn_id?: string; seq: number } // turn_id optional: omitted on resume-replay terminator
    | { type: 'error'; code: ErrorCode; message: string; turn_id?: string }
    | { type: 'abort_ack'; turn_id: string; state: 'stopping' | 'ended' | 'unknown' }
    | { type: 'pong' };

export type ErrorCode =
    | 'invalid_frame'
    | 'rate_limited'
    | 'unknown_chat'
    | 'not_owner'
    | 'internal_error'
    | 'tool_pending'
    | 'turn_busy'
    | 'stop_refused'
    | 'iteration_cap_reached'
    | 'llm_unavailable'
    | 'llm_timeout';

export type ParseResult<T> =
    | { ok: true; frame: T }
    | { ok: false; code: 'invalid_frame'; message: string };

function isString(v: unknown): v is string {
    return typeof v === 'string';
}
function isInt(v: unknown): v is number {
    return typeof v === 'number' && Number.isInteger(v);
}
function isArr(v: unknown): v is unknown[] {
    return Array.isArray(v);
}
function isObj(v: unknown): v is Record<string, unknown> {
    return v !== null && typeof v === 'object' && !Array.isArray(v);
}

export function parseClientFrame(raw: string | ArrayBuffer): ParseResult<ClientFrame> {
    let text: string;
    if (typeof raw === 'string') {
        text = raw;
    } else {
        text = new TextDecoder().decode(raw);
    }

    let parsed: unknown;
    try {
        parsed = JSON.parse(text);
    } catch {
        return { ok: false, code: 'invalid_frame', message: 'not valid JSON' };
    }

    if (!isObj(parsed) || !isString(parsed['type'])) {
        return { ok: false, code: 'invalid_frame', message: 'missing or non-string type' };
    }

    const type = parsed['type'];
    switch (type) {
        case 'user_msg': {
            if (!isString(parsed['turn_id']))
                return {
                    ok: false,
                    code: 'invalid_frame',
                    message: 'user_msg.turn_id must be string',
                };
            if (!isArr(parsed['content']))
                return {
                    ok: false,
                    code: 'invalid_frame',
                    message: 'user_msg.content must be array',
                };
            return {
                ok: true,
                frame: {
                    type: 'user_msg',
                    turn_id: parsed['turn_id'],
                    content: parsed['content'] as ContentBlock[],
                },
            };
        }
        case 'tool_result': {
            if (!isString(parsed['turn_id']))
                return {
                    ok: false,
                    code: 'invalid_frame',
                    message: 'tool_result.turn_id must be string',
                };
            if (!isString(parsed['tool_use_id']))
                return {
                    ok: false,
                    code: 'invalid_frame',
                    message: 'tool_result.tool_use_id must be string',
                };
            if (!isArr(parsed['content']))
                return {
                    ok: false,
                    code: 'invalid_frame',
                    message: 'tool_result.content must be array',
                };
            return {
                ok: true,
                frame: {
                    type: 'tool_result',
                    turn_id: parsed['turn_id'],
                    tool_use_id: parsed['tool_use_id'],
                    content: parsed['content'] as ContentBlock[],
                },
            };
        }
        case 'render_ack': {
            if (!isString(parsed['tool_use_id']))
                return {
                    ok: false,
                    code: 'invalid_frame',
                    message: 'render_ack.tool_use_id must be string',
                };
            return { ok: true, frame: { type: 'render_ack', tool_use_id: parsed['tool_use_id'] } };
        }
        case 'resume': {
            if (!isInt(parsed['last_seq']) || parsed['last_seq'] < 0)
                return {
                    ok: false,
                    code: 'invalid_frame',
                    message: 'resume.last_seq must be non-negative integer',
                };
            return { ok: true, frame: { type: 'resume', last_seq: parsed['last_seq'] } };
        }
        case 'abort': {
            if (!isString(parsed['turn_id']))
                return {
                    ok: false,
                    code: 'invalid_frame',
                    message: 'abort.turn_id must be string',
                };
            return { ok: true, frame: { type: 'abort', turn_id: parsed['turn_id'] } };
        }
        default:
            return { ok: false, code: 'invalid_frame', message: `unknown type "${type}"` };
    }
}

export function buildServerFrame(f: ServerFrame): string {
    return JSON.stringify(f);
}
