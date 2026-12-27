import { describe, expect, it } from "vitest";

import { AnthropicTextProvider, DEFAULT_ANTHROPIC_MODEL } from "@/server/ai/anthropic.provider";
import { AiProviderError } from "@/server/ai/types";

function fakeFetch(status: number, body: unknown, seen: Array<{ url: string; init: RequestInit }>): typeof fetch {
  return (async (url: string | URL | Request, init?: RequestInit) => {
    seen.push({ url: String(url), init: init ?? {} });
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
}

const message = (stop_reason: string, text = "Hi Wendy") => ({
  id: "msg_1",
  type: "message",
  role: "assistant",
  model: DEFAULT_ANTHROPIC_MODEL,
  content: [{ type: "text", text }],
  stop_reason,
  stop_sequence: null,
  usage: { input_tokens: 120, output_tokens: 30 },
});

describe("Anthropic provider", () => {
  it("sends one request with low effort and server-side fallback, and returns neutral fields", async () => {
    const seen: Array<{ url: string; init: RequestInit }> = [];
    const provider = new AnthropicTextProvider({ apiKey: "test-key", baseURL: "http://ai.test", fetch: fakeFetch(200, message("end_turn"), seen) });
    const out = await provider.complete({ system: "sys", prompt: "write", maxOutputTokens: 500, purpose: "follow_up_draft" });
    expect(out).toMatchObject({ text: "Hi Wendy", stopReason: "complete", provider: "anthropic", usage: { inputTokens: 120, outputTokens: 30 } });

    expect(seen).toHaveLength(1);
    const body = JSON.parse(String(seen[0]!.init.body));
    expect(body).toMatchObject({ model: DEFAULT_ANTHROPIC_MODEL, max_tokens: 500, system: "sys", output_config: { effort: "low" }, fallbacks: "default" });
    expect(body.messages).toEqual([{ role: "user", content: "write" }]);
    expect(new Headers(seen[0]!.init.headers).get("anthropic-beta")).toContain("server-side-fallback-2026-07-01");
  });

  it("maps a refusal and an auth error without passing provider text on", async () => {
    const refused = new AnthropicTextProvider({ apiKey: "k", baseURL: "http://ai.test", fetch: fakeFetch(200, message("refusal", ""), []) });
    expect((await refused.complete({ system: "s", prompt: "p", maxOutputTokens: 10, purpose: "t" })).stopReason).toBe("refused");

    const bad = new AnthropicTextProvider({
      apiKey: "k",
      baseURL: "http://ai.test",
      fetch: fakeFetch(401, { type: "error", error: { type: "authentication_error", message: "secret detail" } }, []),
    });
    const err = await bad.complete({ system: "s", prompt: "p", maxOutputTokens: 10, purpose: "t" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AiProviderError);
    expect((err as AiProviderError).kind).toBe("auth");
    expect((err as Error).message).not.toContain("secret detail");
  });
});
