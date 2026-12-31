/** A rejected tool request that the model can correct, before any mutation. */
export class ToolUsageError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'ToolUsageError';
  }
}

/** Tavily could not extract one URL, but the caller can try an alternate source. */
export class WebFetchExtractionError extends Error {
  readonly code = 'WEB_FETCH_EXTRACTION_FAILED';

  constructor(url: string, reason: string, message?: string) {
    super(message ?? `Tavily could not extract this URL: ${url}. Reason: ${reason}. You can use local_shell with curl -fsSL to download it directly to a local file, then use local_read to inspect it. This alternative is not executed automatically and is not guaranteed to succeed.`);
    this.name = 'WebFetchExtractionError';
  }
}
const SILENT_MENTION_MESSAGE = /\bHTTP\s+(?:408|429|502|503|504)\b|^429\b|\bLLM\s+HTTP\s+403\b|Compaction request failed with HTTP\s+403\b|\btimed?\s*out\b|\bdeadline\s+exceeded\b|\bETIMEDOUT\b|逾時|\bcode=(?:moderation_blocked|content_policy_violation)\b|\brejected by the safety system\b/i;
const SILENT_MENTION_CODE = /TIMEOUT|ETIMEDOUT|moderation_blocked|content_policy_violation/i;
const SILENT_MENTION_STATUS = new Set<unknown>([408, '408', 429, '429', 502, '502', 503, '503', 504, '504']);

/** Errors that still post to the error webhook but should not ping the configured mention user. */
export function isSilentMentionError(value: unknown, depth = 0): boolean {
  if (depth > 4) return false;
  if (typeof value === 'string') return SILENT_MENTION_MESSAGE.test(value);
  if (typeof value !== 'object' || value === null) return false;
  const record = value as { name?: unknown; code?: unknown; status?: unknown; statusCode?: unknown; message?: unknown; cause?: unknown };
  if (record.name === 'TimeoutError') return true;
  if (typeof record.code === 'string' && SILENT_MENTION_CODE.test(record.code)) return true;
  if (SILENT_MENTION_STATUS.has(record.status) || SILENT_MENTION_STATUS.has(record.statusCode)) return true;
  if (typeof record.message === 'string' && SILENT_MENTION_MESSAGE.test(record.message)) return true;
  return 'cause' in record && isSilentMentionError(record.cause, depth + 1);
}

/** Discord rejected the request because of its input or target (unknown emoji, deleted message); the caller sees it, the owner is not notified. */
export class DiscordQuietRejection extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DiscordQuietRejection';
  }
}

/** An interactive approval prompt timed out, was declined, or was cancelled; not an operational error. */
export class ApprovalCancelledError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ApprovalCancelledError';
  }
}

/** An interactive approval prompt was sent to Discord; the operation resumes asynchronously when the owner responds. */
export class ApprovalPendingError extends Error {
  constructor(readonly approvalId: string, message = `Approval pending (${approvalId})`) {
    super(message);
    this.name = 'ApprovalPendingError';
  }
}

/** Safe, classified pool failure; the caller owns the single aggregated notification. */
export class WebPoolError extends Error {
  constructor(reason: string, readonly notify: boolean) {
    super(`Web pool: ${reason}`); this.name = 'WebPoolError';
  }
}
export class WebProviderError extends Error {
  constructor(readonly kind: string) { super(`Web provider: ${kind}`); this.name = 'WebProviderError'; }
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
