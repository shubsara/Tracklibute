/**
 * A same-site path to send the browser back to after a form post. Anything
 * that a browser could read as another site ("//host", "/\host", a full URL,
 * control characters) falls back to `fallback`.
 */
export function safeReturnTo(value: unknown, fallback: string): string {
  if (typeof value !== "string" || value.length === 0 || value.length > 2000) return fallback;
  if (!value.startsWith("/") || value.startsWith("//")) return fallback;
  if (value.includes("\\") || /[\u0000-\u001f\u007f]/.test(value)) return fallback;
  return value;
}
