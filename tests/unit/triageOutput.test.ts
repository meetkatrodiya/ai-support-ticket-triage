import { describe, expect, it } from 'vitest';
import { parseReplyOutput, parseTriageOutput } from '../../src/llm/schema.ts';

const valid = {
  category: 'billing',
  priority: 'high',
  summary: 'Customer was charged twice for order 42 and wants a refund.',
};

function issuesOf(output: unknown): string[] {
  const result = parseTriageOutput(output);
  return result.ok ? [] : result.issues;
}

describe('parseTriageOutput', () => {
  it('accepts a valid result and trims the summary', () => {
    const result = parseTriageOutput({ ...valid, summary: `  ${valid.summary}  ` });
    expect(result).toEqual({ ok: true, value: valid });
  });

  it('rejects output that is not an object', () => {
    expect(parseTriageOutput('billing, high, refund').ok).toBe(false);
    expect(parseTriageOutput(null).ok).toBe(false);
  });

  it('rejects a missing field and names it', () => {
    const { priority: _priority, ...missing } = valid;
    expect(issuesOf(missing).join(' ')).toContain('priority');
  });

  it('rejects a category outside the allowed list', () => {
    expect(issuesOf({ ...valid, category: 'refund' }).join(' ')).toContain('category');
  });

  it('rejects a priority outside the allowed list', () => {
    expect(issuesOf({ ...valid, priority: 'critical' }).join(' ')).toContain('priority');
  });

  it('rejects unexpected extra fields', () => {
    expect(parseTriageOutput({ ...valid, confidence: 0.9 }).ok).toBe(false);
  });

  it('rejects an empty or overly long summary', () => {
    expect(parseTriageOutput({ ...valid, summary: '   ' }).ok).toBe(false);
    expect(parseTriageOutput({ ...valid, summary: `${'a'.repeat(300)}.` }).ok).toBe(false);
  });

  it('rejects a summary with more than one sentence', () => {
    const issues = issuesOf({ ...valid, summary: 'Charged twice. Wants a refund.' });
    expect(issues.join(' ')).toContain('one sentence');
  });

  it('accepts dots that do not end a sentence, like version numbers', () => {
    expect(
      parseTriageOutput({ ...valid, summary: 'App v2.1 crashes on login for this customer.' }).ok,
    ).toBe(true);
  });

  it('rejects a summary containing a NUL character (it could never be stored)', () => {
    expect(parseTriageOutput({ ...valid, summary: 'Charged\u0000 twice.' }).ok).toBe(false);
  });

  it('accepts a single sentence with no final punctuation', () => {
    expect(parseTriageOutput({ ...valid, summary: 'Customer wants a refund' }).ok).toBe(true);
  });
});

describe('parseReplyOutput', () => {
  it('accepts a non-empty reply and trims it', () => {
    expect(parseReplyOutput({ reply: '  Hi Jane, sorry about that.  ' })).toEqual({
      ok: true,
      value: 'Hi Jane, sorry about that.',
    });
  });

  it('rejects a reply containing a NUL character', () => {
    expect(parseReplyOutput({ reply: 'Hi\u0000 there' }).ok).toBe(false);
  });

  it('rejects an empty or missing reply', () => {
    expect(parseReplyOutput({ reply: '  ' }).ok).toBe(false);
    expect(parseReplyOutput({}).ok).toBe(false);
  });
});
