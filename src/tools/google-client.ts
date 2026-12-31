import { GoogleAuthError, type GoogleAuth } from './google-auth.js';
import { callMcpTool, McpHttpError, type McpApprovalRequest } from './mcp-http.js';
import { ToolUsageError } from './tool-errors.js';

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
  description?: string;
};

export type GoogleApprovalHandler = (request: GoogleApprovalRequest) => Promise<string>;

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

  async call(
    service: GoogleMcpService,
    toolName: string,
    toolArgs: Record<string, unknown>,
    options: {
      account?: string;
      onApproval?: GoogleApprovalHandler;
      signal?: AbortSignal;
      description?: string;
    } = {},
  ): Promise<any> {
    if (!await this.available()) throw new Error('Google tools are unavailable until Google is connected');
    const account = await this.account(options.account);
    const headers = async (): Promise<Record<string, string>> => {
      let token: string;
      try { token = await this.auth.accessToken(account); }
      catch (error) { if (error instanceof GoogleAuthError) throw new ToolUsageError(error.message); throw error; }
      return {
        authorization: `Bearer ${token}`,
        'accept-language': 'zh-TW, zh;q=0.9, en;q=0.8',
      };
    };
    const handleMcpError = async (error: unknown): Promise<never> => {
      if (error instanceof McpHttpError && error.status === 401) {
        await this.auth.markReauthorizationRequired(account);
        throw new Error('Google token rejected; reconnect Google. The request was not retried.');
      }
      throw error;
    };
    try {
      return await callMcpTool({
        url: SERVICE_URLS[service],
        headers,
        toolName,
        toolArgs,
        timeoutMs: MCP_TIMEOUT_MS,
        maxBytes: GOOGLE_FILE_LIMIT,
        label: `Google ${service} MCP`,
        signal: options.signal,
        enableElicitation: true,
        onApproval: options.onApproval
          ? request => options.onApproval!({
              ...request,
              service,
              account,
              ...(options.description ? { description: options.description } : {}),
              resume: decision => request.resume(decision).catch(handleMcpError),
            })
          : undefined,
      });
    } catch (error) {
      return await handleMcpError(error);
    }
  }
}