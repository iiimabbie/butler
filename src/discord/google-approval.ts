import { randomBytes } from 'node:crypto';
import { ActionRowBuilder, ButtonBuilder, ButtonStyle, MessageFlags, type ButtonInteraction, type Client, type Message } from 'discord.js';
import type { GoogleApprovalRequest } from '../tools/google-client.js';
import type { McpApprovalDecision } from '../tools/mcp-http.js';

const APPROVAL_PREFIX = 'gmcp:';
const APPROVAL_TIMEOUT_MS = 5 * 60_000;
const MAX_MESSAGE_CHARS = 1900;

type PendingApproval = {
  choices: GoogleApprovalRequest['choices'];
  baseContent: string;
  timer: ReturnType<typeof setTimeout>;
  message?: Message;
  cleanupAbort?: () => void;
  resolve: (decision: McpApprovalDecision) => void;
  reject: (error: Error) => void;
};

export class GoogleApprovalBridge {
  private readonly pending = new Map<string, PendingApproval>();

  constructor(
    private readonly client: Client,
    private readonly getOwnerId: () => string,
  ) {}

  async requestApproval(channelId: string, request: GoogleApprovalRequest): Promise<McpApprovalDecision> {
    if (request.signal?.aborted) throw new Error('Google 確認請求已中止');
    const channel = await this.client.channels.fetch(channelId);
    if (!channel?.isTextBased() || !('send' in channel) || typeof channel.send !== 'function') {
      throw new Error('無法在目前頻道送出 Google 確認按鈕');
    }
    const id = randomBytes(8).toString('hex');
    const baseContent = formatPrompt(request);
    const rows = buildButtonRows(id, request.choices);

    return await new Promise<McpApprovalDecision>((resolve, reject) => {
      const entry: PendingApproval = {
        choices: request.choices,
        baseContent,
        resolve,
        reject,
        timer: setTimeout(() => {
          this.finish(id, '已逾時取消', () => reject(new Error('Google 確認按鈕已逾時（5 分鐘未點選），操作未執行。')));
        }, APPROVAL_TIMEOUT_MS),
      };
      entry.timer.unref();
      if (request.signal) {
        const onAbort = () => {
          this.finish(id, '已中止', () => reject(new Error('Google 確認請求已中止')));
        };
        request.signal.addEventListener('abort', onAbort, { once: true });
        entry.cleanupAbort = () => request.signal?.removeEventListener('abort', onAbort);
      }
      this.pending.set(id, entry);
      void channel.send({
        content: baseContent,
        components: rows,
        flags: MessageFlags.SuppressEmbeds,
        allowedMentions: { parse: [] },
      }).then(
        sent => {
          if (this.pending.has(id)) entry.message = sent;
          else void sent.edit({ components: [] }).catch(() => undefined);
        },
        error => {
          this.clear(id);
          reject(error instanceof Error ? error : new Error('無法送出 Google 確認訊息'));
        },
      );
    });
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
    const updated = truncate(`${entry.baseContent}\n\n已選擇：${choice.label}`, MAX_MESSAGE_CHARS);
    try {
      await interaction.update({ content: updated, components: [] });
    } finally {
      entry.resolve({ action: 'accept', choice: choice.value });
    }
    return true;
  }

  close(): void {
    for (const id of [...this.pending.keys()]) {
      const entry = this.pending.get(id);
      if (entry) this.finish(id, '服務重啟已取消', () => entry.reject(new Error('Google 確認因服務重啟而取消')));
    }
  }

  private clear(id: string): PendingApproval | undefined {
    const entry = this.pending.get(id);
    if (!entry) return undefined;
    this.pending.delete(id);
    clearTimeout(entry.timer);
    entry.cleanupAbort?.();
    return entry;
  }

  private finish(id: string, status: string, settle: () => void): void {
    const entry = this.clear(id);
    if (!entry) return;
    if (entry.message) {
      const updated = truncate(`${entry.baseContent}\n\n（${status}）`, MAX_MESSAGE_CHARS);
      void entry.message.edit({ content: updated, components: [] }).catch(() => undefined);
    }
    settle();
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
  const parts = [header, request.message, request.title].filter(Boolean);
  return truncate(parts.join('\n\n'), MAX_MESSAGE_CHARS);
}

function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}