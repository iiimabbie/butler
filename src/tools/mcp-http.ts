import { decodeHTML } from 'entities';
import { readJsonResponse, readResponseBytes, ResponseSizeLimitError } from '../response-body.js';
import { ApprovalCancelledError, ApprovalPendingError } from './tool-errors.js';
import { isRecord } from './tool-schema.js';

const MCP_PROTOCOL_VERSION = '2026-07-28';
const DEFAULT_CLIENT_INFO = { name: 'Butler', version: '0.1.0' };
const MAX_ELICITATION_ROUNDS = 2;

export type McpApprovalChoice = {
  value: string;
  label: string;
};

export type McpApprovalDecision =
  | { action: 'accept'; choice: string }
  | { action: 'decline' | 'cancel' };

export type McpApprovalRequest = {
  tool: string;
  message: string;
  title: string;
  choices: McpApprovalChoice[];
  resume: (decision: McpApprovalDecision) => Promise<unknown>;
};

export type McpApprovalHandler = (request: McpApprovalRequest) => Promise<string>;

export class McpHttpError extends Error {
  constructor(public readonly status: number, message: string) {
    super(message);
    this.name = 'McpHttpError';
  }
}

export type McpToolCallOptions = {
  url: string;
  headers: Record<string, string> | (() => Promise<Record<string, string>>);
  toolName: string;
  toolArgs: Record<string, unknown>;
  timeoutMs: number;
  maxBytes: number;
  label: string;
  signal?: AbortSignal;
  clientInfo?: { name: string; version: string };
  enableElicitation?: boolean;
  onApproval?: McpApprovalHandler;
};

export async function callMcpTool(options: McpToolCallOptions): Promise<unknown> {
  const meta = options.enableElicitation
    ? {
        'io.modelcontextprotocol/protocolVersion': MCP_PROTOCOL_VERSION,
        'io.modelcontextprotocol/clientInfo': options.clientInfo ?? DEFAULT_CLIENT_INFO,
        'io.modelcontextprotocol/clientCapabilities': { elicitation: { form: {} } },
      }
    : undefined;

  return sendElicitationRound(options, meta, 0, undefined, undefined, false, options.signal);
}

async function sendElicitationRound(
  options: McpToolCallOptions,
  meta: Record<string, unknown> | undefined,
  round: number,
  requestState: string | undefined,
  inputResponses: Record<string, unknown> | undefined,
  lastDecisionDenied: boolean,
  rpcSignal: AbortSignal | undefined,
): Promise<unknown> {
  const params: Record<string, unknown> = {
    name: options.toolName,
    arguments: options.toolArgs,
    ...(requestState !== undefined ? { requestState } : {}),
    ...(inputResponses !== undefined ? { inputResponses } : {}),
    ...(meta ? { _meta: meta } : {}),
  };
  const rpc = await sendRpc(options, round + 1, params, rpcSignal);
  const result = rpc.result;
  if (result.resultType !== 'input_required') {
    return unwrapToolResult(result, options.label, lastDecisionDenied);
  }
  if (round === MAX_ELICITATION_ROUNDS) {
    throw new Error(`${options.label}: approval loop did not complete`);
  }
  if (!options.onApproval) {
    throw new Error(`${options.label}: this action requires owner approval via Discord, which is unavailable in this context`);
  }

  const elicitation = parseApprovalRequest(result, options.toolName, options.label);
  const resume = (decision: McpApprovalDecision): Promise<unknown> => {
    const nextDenied = decision.action !== 'accept' || decision.choice === 'DENY_ONCE';
    const nextInputResponses = decision.action === 'accept'
      ? { approval_choice: { action: 'accept', content: { approval_choice: decision.choice } } }
      : { approval_choice: { action: decision.action } };
    // Subsequent RPCs run asynchronously after the original turn may have ended, so only per-RPC timeouts apply.
    return sendElicitationRound(options, meta, round + 1, elicitation.requestState, nextInputResponses, nextDenied, undefined);
  };

  const approvalId = await options.onApproval({
    tool: options.toolName,
    message: elicitation.message,
    title: elicitation.title,
    choices: elicitation.choices,
    resume,
  });
  throw new ApprovalPendingError(approvalId);
}

async function sendRpc(
  options: McpToolCallOptions,
  id: number,
  params: Record<string, unknown>,
  rpcSignal: AbortSignal | undefined,
): Promise<{ result: Record<string, unknown> }> {
  const resolvedHeaders = typeof options.headers === 'function' ? await options.headers() : options.headers;
  const timeout = AbortSignal.timeout(options.timeoutMs);
  const signal = rpcSignal ? AbortSignal.any([rpcSignal, timeout]) : timeout;
  let response: Response;
  try {
    response = await fetch(options.url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        ...(options.enableElicitation
          ? {
              'mcp-protocol-version': MCP_PROTOCOL_VERSION,
              'mcp-method': 'tools/call',
              'mcp-name': options.toolName,
            }
          : {}),
        ...resolvedHeaders,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params }),
      redirect: 'error',
      signal,
    });
  } catch {
    if (rpcSignal?.aborted) throw new Error(`${options.label}: request aborted`);
    throw new Error(`${options.label}: ${timeout.aborted ? 'request timed out' : 'connection failed; outcome is unknown and was not retried'}`);
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new McpHttpError(response.status, `${options.label}: HTTP ${response.status}; request was not retried`);
  }

  let body: unknown;
  const contentType = (response.headers.get('content-type') ?? '').toLowerCase();
  try {
    body = contentType.includes('text/event-stream')
      ? parseSseJsonRpc(await readResponseBytes(response, options.maxBytes, signal), id)
      : await readJsonResponse(response, options.maxBytes, signal);
  } catch (error) {
    if (rpcSignal?.aborted) throw new Error(`${options.label}: request aborted`);
    const reason = timeout.aborted
      ? 'request timed out'
      : error instanceof ResponseSizeLimitError
        ? 'response exceeds size limit'
        : 'invalid or unreadable response';
    throw new Error(`${options.label}: ${reason}`);
  }

  if (!isRecord(body)) throw new Error(`${options.label}: invalid JSON-RPC response`);
  if (isRecord(body.error)) {
    const message = typeof body.error.message === 'string' && body.error.message.trim()
      ? body.error.message.trim()
      : 'RPC error';
    throw new Error(`${options.label}: ${message}`);
  }
  if (!isRecord(body.result)) throw new Error(`${options.label}: missing RPC result`);
  return { result: body.result };
}

function parseSseJsonRpc(bytes: Buffer, expectedId: number): unknown {
  const text = bytes.toString('utf8');
  const events = text.split(/\r?\n\r?\n/);
  let lastValid: unknown;
  for (const event of events) {
    const dataLines = event
      .split(/\r?\n/)
      .filter(line => line.startsWith('data:'))
      .map(line => line.slice(5).trimStart());
    if (!dataLines.length) continue;
    const payload = dataLines.join('\n').trim();
    if (!payload || payload === '[DONE]') continue;
    try {
      const parsed: unknown = JSON.parse(payload);
      if (isRecord(parsed) && (parsed.id === expectedId || 'result' in parsed || 'error' in parsed)) {
        lastValid = parsed;
      }
    } catch {
      // Ignore non-JSON SSE keepalive/comment payloads.
    }
  }
  return lastValid;
}

function parseApprovalRequest(
  result: Record<string, unknown>,
  toolName: string,
  label: string,
): { requestState: string; message: string; title: string; choices: McpApprovalChoice[] } {
  const requestState = typeof result.requestState === 'string' && result.requestState ? result.requestState : '';
  const inputRequests = isRecord(result.inputRequests) ? result.inputRequests : undefined;
  const approval = inputRequests && isRecord(inputRequests.approval_choice) ? inputRequests.approval_choice : undefined;
  const params = approval && isRecord(approval.params) ? approval.params : undefined;
  const schema = params && isRecord(params.requestedSchema) ? params.requestedSchema : undefined;
  const props = schema && isRecord(schema.properties) ? schema.properties : undefined;
  const field = props && isRecord(props.approval_choice) ? props.approval_choice : undefined;
  const values = Array.isArray(field?.enum) ? field.enum.filter((v): v is string => typeof v === 'string' && v.length > 0) : [];
  const names = Array.isArray(field?.enumNames) ? field.enumNames : [];
  if (!requestState || !values.length) {
    throw new Error(`${label}: server requested approval for ${toolName} with an unrecognized form`);
  }
  const message = typeof params?.message === 'string' ? decodeHTML(params.message).trim() : '';
  const rawTitle = typeof field?.title === 'string' ? decodeHTML(field.title).trim() : '';
  const title = rawTitle || `Allow Butler to run ${toolName}?`;
  const choices: McpApprovalChoice[] = values.map((value, index) => {
    const rawLabel = typeof names[index] === 'string' ? decodeHTML(names[index] as string).trim() : '';
    return { value, label: rawLabel || value };
  });
  return { requestState, message, title, choices };
}

function unwrapToolResult(result: Record<string, unknown>, label: string, userDeclined = false): unknown {
  const text = extractContentText(result.content);
  if (result.isError === true) {
    const message = `${label}: ${text || 'tool call failed'}`;
    throw userDeclined ? new ApprovalCancelledError(message) : new Error(message);
  }
  if (result.structuredContent !== undefined) return result.structuredContent;
  if (!text) return result;
  try { return JSON.parse(text); }
  catch { return { text }; }
}

function extractContentText(content: unknown): string {
  if (!Array.isArray(content)) return '';
  return content
    .filter((item): item is Record<string, unknown> => isRecord(item) && item.type === 'text' && typeof item.text === 'string')
    .map(item => item.text as string)
    .join('\n')
    .trim();
}