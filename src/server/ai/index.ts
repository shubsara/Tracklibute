import "server-only";

import { getEnv } from "@/lib/env";

import { AnthropicTextProvider } from "./anthropic.provider";
import type { AiTextProvider } from "./types";

export * from "./types";

let override: AiTextProvider | null | undefined;

/** Test hook: replace the provider (null = not configured). Pass undefined to reset. */
export function setAiProviderForTests(provider: AiTextProvider | null | undefined): void {
  override = provider;
}

/**
 * The configured AI provider, or null when AI drafting is not set up.
 * Anthropic only for now (decided Dec 2026); a second provider plugs in here.
 */
export function getAiProvider(): AiTextProvider | null {
  if (override !== undefined) return override;
  const env = getEnv();
  if (!env.ANTHROPIC_API_KEY) return null;
  return new AnthropicTextProvider({
    apiKey: env.ANTHROPIC_API_KEY,
    model: env.ANTHROPIC_MODEL,
    baseURL: env.NODE_ENV === "test" ? env.ANTHROPIC_TEST_BASE_URL : undefined,
  });
}
