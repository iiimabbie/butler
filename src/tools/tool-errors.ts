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
const LLM_VERIFY_ACCOUNT_403 = /\bLLM\s+HTTP\s+403\b[^\n]*Verify your account to continue/i;

function matchesSilentMentionMessage(text: string): boolean {
  return /\bHTTP\s+429\b/i.test(text) || /^429\b/.test(text) || LLM_VERIFY_ACCOUNT_403.test(text);
}

/** Errors that still post to the error webhook but should not ping the configured mention user. */
export function isSilentMentionError(value: unknown, depth = 0): boolean {
  if (depth > 4) return false;
  if (typeof value === 'string') return matchesSilentMentionMessage(value);
  if (typeof value !== 'object' || value === null) return false;
  const record = value as { status?: unknown; statusCode?: unknown; message?: unknown; cause?: unknown };
  if (record.status === 429 || record.status === '429' || record.statusCode === 429 || record.statusCode === '429') return true;
  if (typeof record.message === 'string' && matchesSilentMentionMessage(record.message)) return true;
  return 'cause' in record && isSilentMentionError(record.cause, depth + 1);
}

/** Discord rejected the request because of its input or target (unknown emoji, deleted message); the caller sees it, the owner is not notified. */
export class DiscordQuietRejection extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DiscordQuietRejection';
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
