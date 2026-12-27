"use client";

import { useEffect, useEffectEvent, useState } from "react";

interface Draft {
  to: string[];
  subject: string;
  bodyText: string;
  threadId: string | null;
  basedOnEmails: number;
  canSave: boolean;
}

type ApiError = { error?: { code?: string; message?: string } };

/**
 * "Draft follow-up" in the Today detail panel. The rep gets an AI draft, edits
 * it here, then saves it to their own Gmail drafts. Tracklibute never sends.
 * The first save asks Google for draft permission (once).
 */
export function DraftPanel({
  recommendationId,
  returnTo,
  draftSavedAt,
  permissionOutcome,
}: {
  recommendationId: string;
  /** Today URL for this item, used to come back after Google's consent screen. */
  returnTo: string;
  draftSavedAt: string | null;
  /** `drafts=` outcome from the Gmail consent redirect, if any. */
  permissionOutcome: string | null;
}) {
  const [draft, setDraft] = useState<Draft | null>(null);
  const [busy, setBusy] = useState<"write" | "save" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [needsPermission, setNeedsPermission] = useState(false);
  const [savedAt, setSavedAt] = useState<string | null>(draftSavedAt);
  const [savedInThread, setSavedInThread] = useState<boolean | null>(null);

  const allowUrl = `/api/integrations/gmail/connect?drafts=1&returnTo=${encodeURIComponent(returnTo)}`;
  const storageKey = `tl-draft-${recommendationId}`;

  async function write() {
    setBusy("write");
    setError(null);
    try {
      const res = await fetch(`/api/recommendations/${recommendationId}/draft`, { method: "POST" });
      const body = (await res.json().catch(() => ({}))) as ApiError & { data?: Draft };
      if (!res.ok || !body.data) {
        setError(body.error?.message ?? "Couldn't write a draft. Please try again.");
        return;
      }
      setDraft(body.data);
      setNeedsPermission(!body.data.canSave);
    } finally {
      setBusy(null);
    }
  }

  async function save() {
    if (draft) await saveDraft(draft);
  }

  /** Saves `d` to Gmail drafts. On any failure the draft stays on screen to retry. */
  async function saveDraft(d: Draft) {
    setDraft(d);
    setNeedsPermission(false);
    setBusy("save");
    setError(null);
    try {
      const res = await fetch(`/api/recommendations/${recommendationId}/draft/save`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ to: d.to, subject: d.subject, bodyText: d.bodyText, threadId: d.threadId }),
      });
      const body = (await res.json().catch(() => ({}))) as ApiError & { data?: { savedAt: string; inThread: boolean } };
      if (body.error?.code === "draft_permission_required") {
        setNeedsPermission(true);
        return;
      }
      if (!res.ok || !body.data) {
        setError(body.error?.message ?? "Gmail didn't save the draft. Please try again.");
        return;
      }
      setSavedAt(body.data.savedAt);
      setSavedInThread(body.data.inThread);
      setDraft(null);
    } finally {
      setBusy(null);
    }
  }

  const saveAfterConsent = useEffectEvent((d: Draft) => {
    void saveDraft(d);
  });

  // Keep the edited draft across Google's consent screen (this tab only). Back
  // from Google with permission, save it straight away: the rep already asked
  // to save it, and allowing drafts was the only step missing.
  useEffect(() => {
    if (permissionOutcome !== "enabled") return;
    // Drop `drafts=` from the address so a reload doesn't show the outcome again.
    const url = new URL(window.location.href);
    if (url.searchParams.has("drafts")) {
      url.searchParams.delete("drafts");
      window.history.replaceState(null, "", url.pathname + url.search + url.hash);
    }
    const kept = window.sessionStorage.getItem(storageKey);
    window.sessionStorage.removeItem(storageKey);
    if (!kept) return;
    let restored: Draft;
    try {
      restored = { ...(JSON.parse(kept) as Draft), canSave: true };
    } catch {
      return; // A damaged copy: the rep can write the draft again.
    }
    saveAfterConsent(restored);
  }, [permissionOutcome, storageKey]);

  const button = "rounded-lg border border-line bg-white px-4 py-2 text-sm font-medium text-ink hover:bg-page disabled:opacity-60";
  const primary = "rounded-lg bg-accent px-4 py-2 text-sm font-semibold text-white hover:bg-accent-hover disabled:opacity-60";

  return (
    <div className="space-y-3">
      {permissionOutcome === "enabled" && busy === "save" && <p className="text-sm text-muted">Gmail drafts are allowed. Saving your draft…</p>}
      {permissionOutcome && permissionOutcome !== "enabled" && (
        <p className="text-sm text-risk-fg">Google didn&apos;t allow saving drafts, so nothing was saved.</p>
      )}
      {savedAt && !draft && (
        <p className="text-sm text-good-fg">
          Draft saved in your Gmail{savedInThread === false ? " as a new email" : ""}. Open Gmail to review and send it.
        </p>
      )}

      {!draft ? (
        <button type="button" className={button} disabled={busy !== null} onClick={write}>
          {busy === "write" ? "Writing draft…" : savedAt ? "Draft another follow-up" : "Draft follow-up"}
        </button>
      ) : (
        <div className="space-y-2 rounded-lg border border-line p-3">
          <p className="text-xs text-muted">
            To {draft.to.join(", ")} ·{" "}
            {draft.basedOnEmails > 0 ? `based on the last ${draft.basedOnEmails} email${draft.basedOnEmails === 1 ? "" : "s"}` : "no earlier emails found"}
          </p>
          <label className="block text-xs font-medium text-muted-strong">
            Subject
            <input
              className="mt-1 block w-full rounded border border-line px-2 py-1 text-sm text-ink"
              value={draft.subject}
              maxLength={300}
              onChange={(e) => setDraft({ ...draft, subject: e.target.value })}
            />
          </label>
          <label className="block text-xs font-medium text-muted-strong">
            Email
            <textarea
              className="mt-1 block min-h-40 w-full rounded border border-line px-2 py-1 text-sm text-ink"
              value={draft.bodyText}
              maxLength={20_000}
              onChange={(e) => setDraft({ ...draft, bodyText: e.target.value })}
            />
          </label>
          <p className="text-xs text-muted">Check it before you use it: AI can get facts wrong. Saving puts it in your Gmail drafts; nothing is sent.</p>
          {needsPermission ? (
            <div className="space-y-2">
              <p className="text-sm text-ink">To save drafts, allow Tracklibute to create drafts in your Gmail. You&apos;ll do this once.</p>
              <a
                className={primary + " inline-block"}
                href={allowUrl}
                onClick={() => window.sessionStorage.setItem(storageKey, JSON.stringify(draft))}
              >
                Allow Gmail drafts
              </a>
            </div>
          ) : (
            <div className="flex flex-wrap gap-2">
              <button type="button" className={primary} disabled={busy !== null || !draft.bodyText.trim() || !draft.subject.trim()} onClick={save}>
                {busy === "save" ? "Saving…" : "Save to Gmail drafts"}
              </button>
              <button type="button" className={button} disabled={busy !== null} onClick={() => setDraft(null)}>
                Discard
              </button>
            </div>
          )}
        </div>
      )}
      {error && <p className="text-sm text-risk-fg">{error}</p>}
    </div>
  );
}
