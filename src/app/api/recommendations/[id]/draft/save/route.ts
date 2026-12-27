import { authedRoute, json, readJson } from "@/server/http/route";
import { saveFollowUpDraft } from "@/server/drafts/follow-up-draft.service";

export const dynamic = "force-dynamic";

/**
 * POST /api/recommendations/:id/draft/save (MEMBER+). Saves the rep's edited
 * text as a draft in their own Gmail, in the same thread. Never sends.
 * Body: { to: string[], subject, bodyText, threadId? }.
 */
export const POST = authedRoute<{ id: string }>(
  async ({ auth, params, request }) => json({ data: await saveFollowUpDraft(auth, params.id, await readJson(request)) }, 201),
  { minRole: "MEMBER" },
);
