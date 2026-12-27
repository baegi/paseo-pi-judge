/**
 * Shared, dependency-free text helpers for the server and client bundles.
 */

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

/** Clip to at most `max` UTF-16 code units without splitting a surrogate
 *  pair: a lone high surrogate serializes to invalid JSON, which would make
 *  a degraded row unparseable on the client, and renders as U+FFFD in a
 *  React Native `Text`. */
export function clipSurrogateSafe(text: string, max: number): string {
  if (text.length <= max) return text;
  const end = isHighSurrogate(text.charCodeAt(max - 1)) ? max - 1 : max;
  return text.slice(0, end);
}
