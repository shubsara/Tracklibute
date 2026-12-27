import { createHash } from "node:crypto";

/**
 * The text of a draft never goes into the organization-readable proposed
 * action; only this hash does, so the audit trail can prove which text was
 * saved without keeping it.
 */
export function draftContentSha256(content: { subject: string; bodyText: string }): string {
  return createHash("sha256").update(`${content.subject}\u0000${content.bodyText}`, "utf8").digest("hex");
}
