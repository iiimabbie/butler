import { randomUUID } from 'node:crypto';
import type { AgentConfig } from '../agent/agent.js';
import type { Store } from '../store.js';
import { logInfo } from '../log.js';
import { ToolUsageError } from '../tools/tool-errors.js';
import { LocalToolRuntime } from '../tools/local-tools.js';
import type { WebToolRuntime } from '../tools/web-tools.js';
import { isRecord } from '../tools/tool-schema.js';

export type SubagentRunConfig = {
  baseUrl: string; apiKey?: string; store: Store; parentSession: string; signal?: AbortSignal;
  model: string; timeoutMs: number;
  maxContextTokens?: number; modelContextTokens?: Record<string, number>;
  webTools?: WebToolRuntime;
  runAsk: (store: Store, session: string, config: AgentConfig) => Promise<string>;
  loadMessages: () => Array<{ id: string; message: string }>;
  consumeMessages: (ids: string[]) => void;
  onActivity: (patch: { turns?: number; currentTool?: string; currentCallId?: string; activity?: string }) => void;
};

const subagentSystem = `You are a worker for Butler, an AI agent. Report only to Butler; never address the end user. You have no personality and no memory beyond this session. Work only within the assigned task and scope.
If an AGENTS.md file exists in the working directory, read and follow it before editing code.
If essential information or a decision is missing, stop and end your reply with a concrete question that explains what you checked and exactly what answer you need. Butler continues this same session with the answer. Never guess an unanswered issue.
Never deploy, restart, stop, or enable services, and never run git commit, push, branch changes, or resets unless the task explicitly says to. Butler verifies your report and decides architecture.
For investigation tasks, inspect and report evidence (file paths, line numbers, excerpts, observed behavior, uncertainties) without editing. For implementation tasks, follow the given specification.
Final reply: what you did, files changed, verification run and its result, anything unverified or unfinished, and any background processes still running.

<!-- CODEGRAPH_START -->
## CodeGraph

In repositories indexed by CodeGraph (a \`.codegraph/\` directory exists at the repo root), reach for it BEFORE grep/find or reading files when you need to understand or locate code:

- **Shell**: \`codegraph explore "<symbol names or question>"\` returns the relevant symbols' verbatim source plus call paths between them, including dynamic-dispatch hops grep can't follow.
<!-- CODEGRAPH_END -->`;

const string = { type: 'string', minLength: 1 };
const page = { offset: { type: 'integer', minimum: 0 }, limit: { type: 'integer', minimum: 1, maximum: 100 } };
export const subagentDefinitions = [
  { type: 'function', name: 'subagent_run', description: 'Start a background task on a native Butler worker and return its subagent_id immediately; the result arrives automatically as an internal event, so do not poll. The worker runs with full host access via local file/shell and web tools in cwd (an absolute directory), has no chat background, cannot use Butler tools (Discord, memory, Google, ledger, deploy) and cannot start its own sub-agents. Each call starts an independent task; use subagent_send to continue one. model may be any ID the configured LLM endpoint lists, from any provider (Gemini, Grok, GLM, Kimi, DeepSeek, GPT and others); an unknown or rejected ID returns the available list. Choose the model yourself: pick the cheapest listed model you judge capable of the task, using what you know about each model family (mini, flash, lite and nano variants are cheap). Escalate to a stronger model only after a cheaper model falls short. When an unknown ID returns the list, apply the same rule to that list instead of picking the strongest entry. Handle single lookups and small edits directly instead.', parameters: { type: 'object', properties: { task: string, context: string, constraints: string, expected_output: string, model: string, cwd: string }, required: ['task', 'context', 'constraints', 'expected_output', 'model', 'cwd'], additionalProperties: false } },
  { type: 'function', name: 'subagent_list', description: 'List tasks in this parent session with status and recent activity.', parameters: { type: 'object', properties: page, required: [], additionalProperties: false } },
  { type: 'function', name: 'subagent_status', description: "Read a task's status, current activity and paginated result in this parent session. offset is a character offset; limit is the number of 1000-character blocks.", parameters: { type: 'object', properties: { subagent_id: string, ...page }, required: ['subagent_id'], additionalProperties: false } },
  { type: 'function', name: 'subagent_stop', description: 'Stop a running task in this parent session by terminating its active request and child processes. Work may be partially applied; use subagent_send on the same ID to resume it and ask for a status report.', parameters: { type: 'object', properties: { subagent_id: string, reason: string }, required: ['subagent_id', 'reason'], additionalProperties: false } },
  { type: 'function', name: 'subagent_send', description: 'Send a message to a task in this parent session. A running task receives it after its current run ends; a finished, stopped or interrupted task resumes its session immediately. model optionally switches the model for this and later runs. Returns immediately; the result arrives automatically.', parameters: { type: 'object', properties: { subagent_id: string, message: string, model: string }, required: ['subagent_id', 'message'], additionalProperties: false } },
];

let modelCache: { baseUrl: string; at: number; ids: string[] } | undefined;
async function subagentModels(baseUrl: string, apiKey?: string): Promise<string[]> {
  if (modelCache?.baseUrl === baseUrl && Date.now() - modelCache.at < 10 * 60 * 1000) return modelCache.ids;
  const response = await fetch(`${baseUrl.replace(/\/+$/, '')}/models`, {
    headers: apiKey ? { authorization: `Bearer ${apiKey}` } : {}, signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) throw new Error(`Subagent model list request failed with HTTP ${response.status}`);
  const body: unknown = await response.json();
  const ids = isRecord(body) && Array.isArray(body.data) ? body.data.filter(isRecord).map(item => item.id).filter((id): id is string => typeof id === 'string' && !/image|tts|video|voice/i.test(id)) : [];
  modelCache = { baseUrl, at: Date.now(), ids };
  return ids;
}

function isBlockedModel(id: string, blockedModels: readonly string[]): boolean {
  return blockedModels.some(entry => new RegExp(`(?:^|[-_.:/])${entry.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:$|[-_.:/])`, 'i').test(id));
}

export async function validateSubagentModel(model: string, baseUrl: string, apiKey: string | undefined, blockedModels: readonly string[]): Promise<string> {
  const ids = (await subagentModels(baseUrl, apiKey)).filter(id => !isBlockedModel(id, blockedModels));
  if (!ids.includes(model)) throw new ToolUsageError(`Unknown subagent model ${model}; available: ${ids.join(', ')}`);
  return model;
}

function workerActivity(toolName: string, args?: Record<string, unknown>): string {
  const detail = toolName === 'local_shell' ? args?.command
    : toolName === 'web_search' ? args?.query
      : toolName === 'web_fetch' ? args?.url
        : args?.path;
  return typeof detail === 'string' && detail.trim() ? `${toolName}: ${detail.trim()}`.slice(0, 200) : toolName;
}

export async function runSubagent(options: SubagentRunConfig, id: string): Promise<string> {
  try {
    const window = options.store.getSubagentWindow(id, options.parentSession);
    if (!window) throw new Error('Unknown subagent window for this parent session; use subagent_list to find the actual ID.');
    options.signal?.throwIfAborted();
    options.store.setSubagentModel(id, options.model);

    const messages = options.loadMessages();
    const resumingSession = Boolean(window.thread_id && options.store.hasSession(window.thread_id));
    let workerSession = window.thread_id;
    if (!resumingSession) {
      workerSession = options.store.newSession();
      options.store.setSubagentThread(id, workerSession);
    }

    let prompt: string;
    if (!resumingSession) {
      const task = JSON.parse(window.brief_json) as { task: string; context: string; constraints: string; expected_output: string };
      const brief = `Task: ${task.task}\n\nContext and source material: ${task.context}\n\nConstraints: ${task.constraints}\n\nExpected output and acceptance criteria: ${task.expected_output}`;
      prompt = `${brief}${messages.length ? `\n\nAdditional messages:\n${messages.map(row => row.message).join('\n\n')}` : ''}`;
    } else {
      prompt = messages.map(row => row.message).join('\n\n') || 'Continue the task. The previous run was interrupted; check the current state before repeating any action.';
    }

    const { message: storedInput } = options.store.addReadyMessage(workerSession!, 'user', prompt, { sourceKind: 'subagent_input' }, [], false);
    options.consumeMessages(messages.map(row => row.id));

    const localTools = new LocalToolRuntime({ root: window.cwd, allowDeploy: false });
    let closing: Promise<void> | undefined;
    const closeLocal = () => (closing ??= localTools.close());
    const onAbort = () => { void closeLocal().catch(() => undefined); };
    options.signal?.addEventListener('abort', onAbort, { once: true });

    const systemPrompt = `${subagentSystem}\n\nWorking directory (cwd): ${window.cwd}\nIn this worker, relative paths for local_* tools and the default local_shell cwd resolve from ${window.cwd}.`;
    let turns = 0;
    try {
      const reply = await options.runAsk(options.store, workerSession!, {
        baseUrl: options.baseUrl,
        apiKey: options.apiKey,
        model: options.model,
        maxContextTokens: options.maxContextTokens,
        modelContextTokens: options.modelContextTokens,
        timeoutMs: options.timeoutMs,
        askId: randomUUID(),
        storedInput,
        systemPrompt,
        signal: options.signal,
        localTools,
        webTools: options.webTools,
        onTurn: turn => {
          turns = turn;
          options.onActivity({ turns: turn });
        },
        onProgress: event => {
          if (event.type === 'tool_start') {
            options.onActivity({ currentTool: event.toolName, currentCallId: event.callId, activity: workerActivity(event.toolName, event.args) });
          } else if (event.type === 'tool_end') {
            options.onActivity({ currentTool: undefined, currentCallId: undefined });
          }
        },
      });
      options.signal?.throwIfAborted();
      options.store.addReadyMessage(workerSession!, 'assistant', reply, { sourceKind: 'subagent_reply' }, [], false);
      logInfo('subagent_run_complete', { subagentId: id, workerSession, model: options.model, turns });
      return reply;
    } finally {
      options.signal?.removeEventListener('abort', onAbort);
      await closeLocal();
    }
  } catch (error) { throw Object.assign(error instanceof Error ? error : new Error(String(error)), { subagent_id: id }); }
}
