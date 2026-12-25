/**
 * Builds the RFC 2822 message for a Gmail draft. Pure; no I/O.
 *
 * Header values are stripped of control characters so a subject or address
 * can never add a header (no CR/LF injection). Non-ASCII subjects use RFC 2047
 * encoded words; the body is UTF-8, base64-encoded.
 */

export interface DraftMimeInput {
  to: readonly string[];
  subject: string;
  bodyText: string;
  /** Message-ID of the email being answered, e.g. "<abc@mail.example>". */
  inReplyTo?: string | null;
  /** That email's References chain; In-Reply-To is appended. */
  references?: readonly string[];
}

const MESSAGE_ID = /^<[^<>\s]{1,995}>$/;
const MAX_REFERENCES = 20;

/** Removes CR, LF and every other control character from a header value. */
export function sanitizeHeaderValue(value: string): string {
  return value.replace(/[\u0000-\u001f\u007f]+/g, " ").trim();
}

function encodeSubject(subject: string): string {
  const clean = sanitizeHeaderValue(subject);
  // Printable ASCII goes as-is; anything else becomes one encoded word per chunk.
  if (/^[\x20-\x7e]*$/.test(clean)) return clean;
  const words: string[] = [];
  let chunk = "";
  for (const ch of clean) {
    // Keep each encoded word under the 75-character limit (45 bytes -> 60 base64 chars).
    if (Buffer.byteLength(chunk + ch, "utf8") > 45) {
      words.push(chunk);
      chunk = "";
    }
    chunk += ch;
  }
  if (chunk) words.push(chunk);
  return words.map((w) => `=?UTF-8?B?${Buffer.from(w, "utf8").toString("base64")}?=`).join("\r\n ");
}

/** Valid Message-IDs only, oldest first, de-duplicated, capped. */
export function referencesChain(references: readonly string[] | undefined, inReplyTo: string | null | undefined): string[] {
  const out: string[] = [];
  for (const id of [...(references ?? []), ...(inReplyTo ? [inReplyTo] : [])]) {
    const v = id.trim();
    if (MESSAGE_ID.test(v) && !out.includes(v)) out.push(v);
  }
  return out.slice(-MAX_REFERENCES);
}

/** "Re: Pricing" for a reply; never "Re: Re: ...". */
export function replySubject(subject: string | null | undefined, fallback: string): string {
  const base = sanitizeHeaderValue(subject ?? "") || sanitizeHeaderValue(fallback);
  return /^re:/i.test(base) ? base : `Re: ${base}`;
}

function base64Lines(text: string): string {
  const b64 = Buffer.from(text.replace(/\r?\n/g, "\r\n"), "utf8").toString("base64");
  return b64.match(/.{1,76}/g)?.join("\r\n") ?? "";
}

export function buildDraftMime(input: DraftMimeInput): string {
  const to = input.to.map(sanitizeHeaderValue).filter(Boolean);
  if (to.length === 0) throw new Error("A draft needs at least one recipient");
  const inReplyTo = input.inReplyTo && MESSAGE_ID.test(input.inReplyTo.trim()) ? input.inReplyTo.trim() : null;
  const refs = referencesChain(input.references, inReplyTo);
  const headers = [
    `To: ${to.join(", ")}`,
    `Subject: ${encodeSubject(input.subject)}`,
    ...(inReplyTo ? [`In-Reply-To: ${inReplyTo}`] : []),
    ...(refs.length ? [`References: ${refs.join(" ")}`] : []),
    "MIME-Version: 1.0",
    'Content-Type: text/plain; charset="UTF-8"',
    "Content-Transfer-Encoding: base64",
  ];
  return `${headers.join("\r\n")}\r\n\r\n${base64Lines(input.bodyText)}\r\n`;
}

/** Gmail's `raw` field: base64url without padding. */
export function toGmailRaw(mime: string): string {
  return Buffer.from(mime, "utf8").toString("base64url");
}
