import { authedRoute, json } from "@/server/http/route";
import { generateFollowUpDraft } from "@/server/drafts/follow-up-draft.service";

export const dynamic = "force-dynamic";
export const maxDuration = 90;

/**
 * POST /api/recommendations/:id/draft (MEMBER+). Writes a follow-up draft for
 * the rep to edit. Nothing is saved or sent; the text is returned only.
 */
export const POST = authedRoute<{ id: string }>(
  async ({ auth, params }) => json({ data: await generateFollowUpDraft(auth, params.id) }),
  { minRole: "MEMBER" },
);
