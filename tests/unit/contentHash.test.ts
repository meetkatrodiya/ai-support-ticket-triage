import { describe, expect, it } from 'vitest';
import { contentHash } from '../../src/domain/contentHash.ts';

describe('contentHash', () => {
  it('is a sha256 hex digest', () => {
    expect(contentHash('Refund', 'I was charged twice')).toMatch(/^[0-9a-f]{64}$/);
  });

  it('ignores differences in surrounding and repeated whitespace', () => {
    const a = contentHash('Refund please', 'I was charged twice.\nOrder 42');
    const b = contentHash('  Refund   please ', 'I was  charged\ttwice.\n\n Order 42  ');
    expect(b).toBe(a);
  });

  it('keeps case significant, so differently-cased text is not merged', () => {
    expect(contentHash('URGENT', 'site down')).not.toBe(contentHash('urgent', 'site down'));
  });

  it('keeps the subject/body boundary, so moving words across it changes the hash', () => {
    expect(contentHash('a b', 'c')).not.toBe(contentHash('a', 'b c'));
  });
});
