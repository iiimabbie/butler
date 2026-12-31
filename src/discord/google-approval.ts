import { randomBytes } from 'node:crypto';
import { ActionRowBuilder, ButtonBuilder, ButtonStyle, MessageFlags, type ButtonInteraction, type Client, type Message } from 'discord.js';
import type { GoogleApprovalRequest } from '../tools/google-client.js';
import type { McpApprovalChoice } from '../tools/mcp-http.js';
import { ApprovalCancelledError, ApprovalPendingError, errorMessage } from '../tools/tool-errors.js';

const APPROVAL_PREFIX = 'gmcp:';
const APPROVAL_TIMEOUT_MS = 5 * 60_000;
const MAX_MESSAGE_CHARS = 1900;

export type GoogleApprovalOrigin = {
  channelId: string;
  outputChannelId: string;
  sessionId: string;
  requesterId?: string;
  entryKind: 'normal' | 'scheduled' | 'notification';
  model?: string;
};

export type GoogleApprovalResultEvent = GoogleApprovalOrigin & {
  approvalId: string;
  service: GoogleApprovalRequest['service'];
  account: string;
  tool: string;
  description?: string;
  status: 'completed' | 'declined' | 'failed' | 'timed_out';
  choiceLabel?: string;
  choiceValue?: string;
  result?: unknown;
  error?: string;
};

type PendingApproval = {
  origin: GoogleApprovalOrigin;
  service: GoogleApprovalRequest['service'];
  account: string;
  tool: string;
  description?: string;
  choices: GoogleApprovalRequest['choices'];
  resume: GoogleApprovalRequest['resume'];
  timer: ReturnType<typeof setTimeout>;
  message?: Message;
};

export class GoogleApprovalBridge {
  private readonly pending = new Map<string, PendingApproval>();

  constructor(
    private readonly client: Client,
    private readonly getOwnerId: () => string,
    private readonly onResolved?: (event: GoogleApprovalResultEvent) => void,
  ) {}

  async requestApproval(origin: GoogleApprovalOrigin, request: GoogleApprovalRequest): Promise<string> {
    const channel = await this.client.channels.fetch(origin.outputChannelId);
    if (!channel?.isTextBased() || !('send' in channel) || typeof channel.send !== 'function') {
      throw new Error('無法在目前頻道送出 Google 確認按鈕');
    }
    const id = randomBytes(8).toString('hex');
    const content = formatPrompt(request);
    const rows = buildButtonRows(id, request.choices);

    const entry: PendingApproval = {
      origin,
      service: request.service,
      account: request.account,
      tool: request.tool,
      description: request.description,
      choices: request.choices,
      resume: request.resume,
      timer: setTimeout(() => {
        const expired = this.clear(id);
        if (!expired) return;
        if (expired.message) void expired.message.delete().catch(() => undefined);
        this.emitResolved(id, expired, { status: 'timed_out' });
      }, APPROVAL_TIMEOUT_MS),
    };
    entry.timer.unref();
    this.pending.set(id, entry);

    try {
      const sent = await channel.send({
        content,
        components: rows,
        flags: MessageFlags.SuppressEmbeds,
        allowedMentions: { parse: [] },
      });
      if (this.pending.has(id)) entry.message = sent;
      else void sent.delete().catch(() => undefined);
    } catch (error) {
      this.clear(id);
      throw error instanceof Error ? error : new Error('無法送出 Google 確認訊息');
    }

    return id;
  }

  async handleButton(interaction: ButtonInteraction): Promise<boolean> {
    if (!interaction.customId.startsWith(APPROVAL_PREFIX)) return false;
    const parts = interaction.customId.slice(APPROVAL_PREFIX.length).split(':');
    const [id, rawIndex] = parts;
    const index = Number(rawIndex);
    if (interaction.user.id !== this.getOwnerId()) {
      await interaction.reply({ content: '只有主人可以操作這個確認按鈕。', flags: MessageFlags.Ephemeral });
      return true;
    }
    const entry = id ? this.pending.get(id) : undefined;
    const choice = entry && Number.isInteger(index) ? entry.choices[index] : undefined;
    if (!entry || !choice) {
      await interaction.reply({ content: '這個確認請求已過期或已處理。', flags: MessageFlags.Ephemeral });
      return true;
    }
    this.clear(id!);
    try {
      await interaction.deferUpdate().catch(() => undefined);
      await interaction.message.delete().catch(() => undefined);
    } finally {
      void this.resumeApproval(id!, entry, choice);
    }
    return true;
  }

  close(): void {
    for (const id of [...this.pending.keys()]) {
      const entry = this.clear(id);
      if (entry?.message) void entry.message.delete().catch(() => undefined);
    }
  }

  private async resumeApproval(id: string, entry: PendingApproval, choice: McpApprovalChoice): Promise<void> {
    try {
      const result = await entry.resume({ action: 'accept', choice: choice.value });
      this.emitResolved(id, entry, {
        status: 'completed',
        choiceLabel: choice.label,
        choiceValue: choice.value,
        result,
      });
    } catch (error) {
      if (error instanceof ApprovalPendingError) return;
      if (error instanceof ApprovalCancelledError) {
        this.emitResolved(id, entry, {
          status: 'declined',
          choiceLabel: choice.label,
          choiceValue: choice.value,
          error: error.message,
        });
        return;
      }
      this.emitResolved(id, entry, {
        status: 'failed',
        choiceLabel: choice.label,
        choiceValue: choice.value,
        error: errorMessage(error),
      });
    }
  }

  private emitResolved(
    approvalId: string,
    entry: PendingApproval,
    outcome: Pick<GoogleApprovalResultEvent, 'status' | 'choiceLabel' | 'choiceValue' | 'result' | 'error'>,
  ): void {
    this.onResolved?.({
      ...entry.origin,
      approvalId,
      service: entry.service,
      account: entry.account,
      tool: entry.tool,
      ...(entry.description ? { description: entry.description } : {}),
      ...outcome,
    });
  }

  private clear(id: string): PendingApproval | undefined {
    const entry = this.pending.get(id);
    if (!entry) return undefined;
    this.pending.delete(id);
    clearTimeout(entry.timer);
    return entry;
  }
}

function buildButtonRows(id: string, choices: GoogleApprovalRequest['choices']): ActionRowBuilder<ButtonBuilder>[] {
  const rows: ActionRowBuilder<ButtonBuilder>[] = [];
  for (let i = 0; i < choices.length; i += 5) {
    const row = new ActionRowBuilder<ButtonBuilder>();
    for (const [offset, choice] of choices.slice(i, i + 5).entries()) {
      const style = choice.value === 'DENY_ONCE'
        ? ButtonStyle.Danger
        : choice.value === 'ALLOW_ONCE'
          ? ButtonStyle.Success
          : ButtonStyle.Primary;
      row.addComponents(
        new ButtonBuilder()
          .setCustomId(`${APPROVAL_PREFIX}${id}:${i + offset}`)
          .setLabel(truncate(choice.label, 80))
          .setStyle(style),
      );
    }
    rows.push(row);
  }
  return rows;
}

function formatPrompt(request: GoogleApprovalRequest): string {
  const header = `**Google ${request.service} 確認（${request.account}）**`;
  const action = request.description ? `操作：${request.description}` : '';
  const parts = [header, action, request.message, request.title].filter(Boolean);
  return truncate(parts.join('\n\n'), MAX_MESSAGE_CHARS);
}

function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}