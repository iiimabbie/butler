import { GoogleAuthError, type GoogleAuth } from './google-auth.js';
import { callMcpTool, McpHttpError, type McpApprovalDecision, type McpApprovalRequest } from './mcp-http.js';
import { ToolUsageError } from './tool-errors.js';
import { isRecord } from './tool-schema.js';

export const GOOGLE_FILE_LIMIT = 10 * 1024 * 1024;
const MCP_TIMEOUT_MS = 30_000;

export type GoogleMcpService = 'gmail' | 'calendar' | 'drive' | 'tasks' | 'docs' | 'sheets';

const SERVICE_URLS: Record<GoogleMcpService, string> = {
  gmail: 'https://gmailmcp.googleapis.com/mcp/v1',
  calendar: 'https://calendarmcp.googleapis.com/mcp/v1',
  drive: 'https://drivemcp.googleapis.com/mcp/v1',
  tasks: 'https://tasksmcp.googleapis.com/mcp/v1',
  docs: 'https://docsmcp.googleapis.com/mcp/v1',
  sheets: 'https://sheetsmcp.googleapis.com/mcp/v1',
};

export type GoogleApprovalRequest = McpApprovalRequest & {
  service: GoogleMcpService;
  account: string;
};

export type GoogleApprovalHandler = (request: GoogleApprovalRequest) => Promise<McpApprovalDecision>;

export class GoogleClient {
  constructor(private readonly auth: GoogleAuth) {}
  async available(): Promise<boolean> { return await this.auth.status() === 'connected'; }

  async accounts() { return this.auth.accounts(); }
  async account(value?: string) {
    try { return await this.auth.resolveAccount(value); }
    catch (error) { if (error instanceof GoogleAuthError) throw new ToolUsageError(error.message); throw error; }
  }
  async requireModify(account: string) { return this.auth.requireModify(account); }
  async requireSettingsBasic(account: string) { return this.auth.requireSettingsBasic(account); }

  private async resolveAuth(accountOption?: string): Promise<{ account: string; token: string }> {
    if (!await this.available()) throw new Error('Google tools are unavailable until Google is connected');
    const account = await this.account(accountOption);
    try { return { account, token: await this.auth.accessToken(account) }; }
    catch (error) { if (error instanceof GoogleAuthError) throw new ToolUsageError(error.message); throw error; }
  }

  async gmailRest(
    method: 'POST' | 'DELETE',
    path: string,
    options: { account?: string; body?: Record<string, unknown>; signal?: AbortSignal } = {},
  ): Promise<void> {
    const { account, token } = await this.resolveAuth(options.account);
    const timeout = AbortSignal.timeout(MCP_TIMEOUT_MS);
    const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
    const response = await fetch(`https://gmail.googleapis.com/gmail/v1/users/me/${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(options.body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
      redirect: 'error',
      signal,
    });
    if (response.status === 401) {
      await this.auth.markReauthorizationRequired(account);
      throw new Error('Google token rejected; reconnect Google. The request was not retried.');
    }
    if (!response.ok) {
      const payload: unknown = await response.json().catch(() => null);
      const detail = isRecord(payload) && isRecord(payload.error) && typeof payload.error.message === 'string'
        ? payload.error.message
        : '';
      throw new Error(detail ? `Gmail API error (HTTP ${response.status}): ${detail}` : `Gmail API error (HTTP ${response.status})`);
    }
  }

  async call(
    service: GoogleMcpService,
    toolName: string,
    toolArgs: Record<string, unknown>,
    options: {
      account?: string;
      onApproval?: GoogleApprovalHandler;
      signal?: AbortSignal;
    } = {},
  ): Promise<any> {
    const { account, token } = await this.resolveAuth(options.account);
    try {
      return await callMcpTool({
        url: SERVICE_URLS[service],
        headers: {
          authorization: `Bearer ${token}`,
          'accept-language': 'zh-TW, zh;q=0.9, en;q=0.8',
        },
        toolName,
        toolArgs,
        timeoutMs: MCP_TIMEOUT_MS,
        maxBytes: GOOGLE_FILE_LIMIT,
        label: `Google ${service} MCP`,
        signal: options.signal,
        enableElicitation: true,
        onApproval: options.onApproval
          ? request => options.onApproval!({ ...request, service, account })
          : undefined,
      });
    } catch (error) {
      if (error instanceof McpHttpError && error.status === 401) {
        await this.auth.markReauthorizationRequired(account);
        throw new Error('Google token rejected; reconnect Google. The request was not retried.');
      }
      throw error;
    }
  }
}