import "server-only";

import Anthropic from "@anthropic-ai/sdk";

import { type AiStopReason, AiProviderError, type AiTextProvider, type AiTextRequest, type AiTextResult } from "./types";

/** Default model; override with ANTHROPIC_MODEL. */
export const DEFAULT_ANTHROPIC_MODEL = "claude-opus-5-6";

export interface AnthropicProviderOptions {
  apiKey: string;
  model?: string;
  baseURL?: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
}

/**
 * Anthropic implementation of AiTextProvider. Short drafts need little
 * reasoning, so effort is "low". Server-side fallback ("default") lets the API
 * re-run a request that a safety classifier declines on a fallback model.
 */
export class AnthropicTextProvider implements AiTextProvider {
  readonly name = "anthropic";
  private readonly client: Anthropic;
  private readonly model: string;

  constructor(opts: AnthropicProviderOptions) {
    this.model = opts.model ?? DEFAULT_ANTHROPIC_MODEL;
    this.client = new Anthropic({
      apiKey: opts.apiKey,
      ...(opts.baseURL ? { baseURL: opts.baseURL } : {}),
      ...(opts.fetch ? { fetch: opts.fetch } : {}),
      timeout: opts.timeoutMs ?? 60_000,
      maxRetries: 2,
    });
  }

  async complete(request: AiTextRequest): Promise<AiTextResult> {
    let response;
    try {
      response = await this.client.beta.messages.create({
        model: this.model,
        max_tokens: request.maxOutputTokens,
        system: request.system,
        messages: [{ role: "user", content: request.prompt }],
        output_config: { effort: "low" },
        betas: ["server-side-fallback-2026-07-01"],
        fallbacks: "default",
      });
    } catch (err) {
      throw toProviderError(err);
    }

    const text = response.content
      .map((block) => (block.type === "text" ? block.text : ""))
      .join("")
      .trim();
    return {
      text,
      stopReason: stopReasonOf(response.stop_reason),
      provider: this.name,
      model: response.model,
      usage: { inputTokens: response.usage.input_tokens, outputTokens: response.usage.output_tokens },
    };
  }
}

function stopReasonOf(reason: string | null): AiStopReason {
  if (reason === "end_turn" || reason === "stop_sequence") return "complete";
  if (reason === "max_tokens") return "length";
  if (reason === "refusal") return "refused";
  return "other";
}

/** Typed SDK errors to a neutral error. Provider messages are not passed on. */
function toProviderError(err: unknown): AiProviderError {
  if (err instanceof Anthropic.RateLimitError) return new AiProviderError("The AI service is busy. Please try again shortly.", "rate_limited");
  if (err instanceof Anthropic.AuthenticationError || err instanceof Anthropic.PermissionDeniedError) {
    return new AiProviderError("The AI service rejected Tracklibute's key.", "auth");
  }
  if (err instanceof Anthropic.BadRequestError) return new AiProviderError("The AI service could not process this request.", "bad_request");
  if (err instanceof Anthropic.APIError) return new AiProviderError("The AI service is unavailable. Please try again.", "unavailable");
  return new AiProviderError("The AI service is unavailable. Please try again.", "unavailable");
}
