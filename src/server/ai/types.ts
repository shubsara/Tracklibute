/**
 * Provider-neutral AI text generation. Callers depend on this interface only,
 * so a second provider (OpenAI is planned) can be added without touching the
 * draft feature. Nothing here is Anthropic-specific.
 */
export interface AiTextRequest {
  /** Instructions written by Tracklibute. Never contains user or email content. */
  system: string;
  /** The task, including untrusted email text wrapped as data. */
  prompt: string;
  /** Upper bound on the reply length. */
  maxOutputTokens: number;
  /** Short label for logs and usage tracking, e.g. "follow_up_draft". */
  purpose: string;
}

export type AiStopReason = "complete" | "length" | "refused" | "other";

export interface AiTextResult {
  text: string;
  stopReason: AiStopReason;
  provider: string;
  model: string;
  usage: { inputTokens: number; outputTokens: number };
}

export interface AiTextProvider {
  readonly name: string;
  complete(request: AiTextRequest): Promise<AiTextResult>;
}

/** The provider failed or is unreachable. Safe to show; never carries provider error text. */
export class AiProviderError extends Error {
  constructor(
    message: string,
    readonly kind: "unavailable" | "rate_limited" | "auth" | "bad_request",
  ) {
    super(message);
    this.name = "AiProviderError";
  }
}
