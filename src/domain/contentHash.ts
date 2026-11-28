import { createHash } from 'node:crypto';

/**
 * Trims and collapses runs of whitespace. Case is deliberately kept: lowercasing could merge tickets
 * that mean different things ("URGENT" vs "urgent"), and a cache miss only costs one model call.
 */
function normalize(text: string): string {
  return text.trim().replace(/\s+/g, ' ');
}

/**
 * Identity of a ticket's text, used as the triage cache key (together with model and prompt version).
 * The NUL separator keeps the subject/body boundary, so ("a b", "c") and ("a", "b c") differ.
 */
export function contentHash(subject: string, body: string): string {
  return createHash('sha256')
    .update(`${normalize(subject)}\u0000${normalize(body)}`)
    .digest('hex');
}
