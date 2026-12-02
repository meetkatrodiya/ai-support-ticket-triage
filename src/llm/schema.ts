import { z } from 'zod';
import { CATEGORIES, LIMITS, PRIORITIES } from '../domain/enums.ts';
import { hasNoNul } from '../domain/text.ts';
import type { TriageOutput } from './types.ts';

/**
 * A sentence boundary is end punctuation followed by whitespace and more text. Dots inside tokens
 * ("v2.1", "example.com") don't count. Abbreviations like "Dr. Smith" are rejected, which errs on the
 * safe side: the cost is one retry, never a bad summary stored.
 */
function isSingleSentence(text: string): boolean {
  return !/[.!?]\s+\S/.test(text);
}

const TriageOutputSchema = z.strictObject({
  category: z.enum(CATEGORIES),
  priority: z.enum(PRIORITIES),
  summary: z
    .string()
    .trim()
    .min(1)
    .max(LIMITS.summaryMax)
    .refine(isSingleSentence, { error: 'summary must be one sentence' })
    .refine(hasNoNul, { error: 'summary must not contain NUL characters' }),
});

const ReplyOutputSchema = z.strictObject({
  reply: z
    .string()
    .trim()
    .min(1)
    .max(LIMITS.replyMax)
    .refine(hasNoNul, { error: 'reply must not contain NUL characters' }),
});

export type ParseResult<T> =
  { readonly ok: true; readonly value: T } | { readonly ok: false; readonly issues: string[] };

function toIssues(error: z.ZodError): string[] {
  return error.issues.map((i) => `${i.path.length ? i.path.join('.') : '(root)'}: ${i.message}`);
}

/**
 * The gate between the model and the database. Nothing reaches triage_results or triage_cache
 * without passing this; the DB enums and CHECK constraints are a second line behind it.
 */
export function parseTriageOutput(output: unknown): ParseResult<TriageOutput> {
  const result = TriageOutputSchema.safeParse(output);
  return result.success
    ? { ok: true, value: result.data }
    : { ok: false, issues: toIssues(result.error) };
}

export function parseReplyOutput(output: unknown): ParseResult<string> {
  const result = ReplyOutputSchema.safeParse(output);
  return result.success
    ? { ok: true, value: result.data.reply }
    : { ok: false, issues: toIssues(result.error) };
}
