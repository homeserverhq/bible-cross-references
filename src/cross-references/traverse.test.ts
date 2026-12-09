import { describe, expect, it } from 'vitest';
import { CANONICAL_VERSIFICATION } from '../core/bible/versification.ts';
import { createCrossReferenceColumns, verseIndex } from '../test-utils/fixtures.ts';
import { CrossReferenceIndex } from './cross-reference-index.ts';
import { normalizeSeed, traverse, type TraverseOptions } from './traverse.ts';

const ROOT = verseIndex('John', 3, 16);
const ROM_5_8 = verseIndex('Rom', 5, 8);
const ROM_8_32 = verseIndex('Rom', 8, 32);
const GEN_22_2 = verseIndex('Gen', 22, 2);
const GEN_1_1 = verseIndex('Gen', 1, 1);
const GEN_1_2 = verseIndex('Gen', 1, 2);
const GEN_1_3 = verseIndex('Gen', 1, 3);
const GEN_1_4 = verseIndex('Gen', 1, 4);
const EPH_2_8 = verseIndex('Eph', 2, 8);
const HEB_11_17 = verseIndex('Heb', 11, 17);
const REV_22_21 = verseIndex('Rev', 22, 21);

const index = new CrossReferenceIndex(
  createCrossReferenceColumns([
    { from: ROOT, to: ROM_5_8, votes: 100 },
    { from: ROOT, to: ROM_8_32, votes: 300 },
    { from: ROOT, to: GEN_22_2, votes: 50 },
    { from: ROOT, to: GEN_1_1, toEnd: GEN_1_3, votes: 200 },
    { from: ROM_5_8, to: EPH_2_8, votes: 80 },
    { from: ROM_8_32, to: EPH_2_8, votes: 200 },
    { from: GEN_22_2, to: HEB_11_17, votes: 40 },
    // A cycle, and a link that points back at the root.
    { from: EPH_2_8, to: ROOT, votes: 10 },
    // An incoming link into the root.
    { from: REV_22_21, to: ROOT, votes: 70 },
  ]),
  CANONICAL_VERSIFICATION.verseCount,
);

function options(overrides: Partial<TraverseOptions> = {}): TraverseOptions {
  return {
    direction: 'outgoing',
    depth: 1,
    minVotes: -Infinity,
    maxNodes: 100,
    pattern: 'vote_greedy',
    ...overrides,
  };
}

describe('traverse', () => {
  it('ranks immediate verses by their highest vote count', () => {
    const result = traverse(index, ROOT, options());
    expect(result.verses.map((verse) => [verse.verse, verse.depth])).toEqual([
      [ROM_8_32, 1],
      [GEN_1_1, 1],
      [GEN_1_2, 1],
      [GEN_1_3, 1],
      [ROM_5_8, 1],
      [GEN_22_2, 1],
    ]);
    expect(result.truncated).toBe(false);
    expect(result.truncatedAtDepth).toBeNull();
    expect(result.seed).toBeNull();
  });

  it('reports a range link once while returning every verse in it', () => {
    const result = traverse(index, ROOT, options());
    const rangeLink = result.links.find(
      (entry) => entry.link.targetStart === GEN_1_1 && entry.link.targetEnd === GEN_1_3,
    );
    expect(rangeLink?.link.targetStart).toBe(GEN_1_1);
    expect(rangeLink?.link.targetEnd).toBe(GEN_1_3);
    expect(result.links).toHaveLength(4);
  });

  it('stops as soon as maxNodes is reached, even on level 1', () => {
    const result = traverse(index, ROOT, options({ depth: 2, maxNodes: 3 }));
    expect(result.verses.map((verse) => verse.verse)).toEqual([ROM_8_32, GEN_1_1, GEN_1_2]);
    expect(result.truncated).toBe(true);
    expect(result.truncatedAtDepth).toBe(1);
    expect(result.links).toHaveLength(2);
  });

  it('does not mark a complete level as truncated when it used exactly the budget', () => {
    const result = traverse(index, ROOT, options({ depth: 1, maxNodes: 6 }));
    expect(result.verses).toHaveLength(6);
    expect(result.truncated).toBe(false);
  });

  it('marks a deeper traversal truncated when level 1 used exactly the budget', () => {
    const result = traverse(index, ROOT, options({ depth: 2, maxNodes: 6 }));
    expect(result.verses).toHaveLength(6);
    expect(result.truncated).toBe(true);
    expect(result.truncatedAtDepth).toBe(1);
  });

  it('follows inbound links and stops at the root', () => {
    const result = traverse(index, ROOT, options({ direction: 'incoming' }));
    expect(result.verses.map((verse) => verse.verse)).toEqual([REV_22_21, EPH_2_8]);
    expect(result.verses.every((verse) => verse.direction === 'incoming')).toBe(true);
  });

  it('follows both directions and marks a verse discovered both ways', () => {
    const result = traverse(index, ROOT, options({ direction: 'both' }));
    const eph = result.verses.find((verse) => verse.verse === EPH_2_8);
    expect(eph?.direction).toBe('incoming');
    expect(result.verses.some((verse) => verse.verse === ROM_5_8)).toBe(true);
  });

  it('walks to the second level and deduplicates a verse reached by two links', () => {
    const result = traverse(index, ROOT, options({ depth: 2 }));
    const eph = result.verses.find((verse) => verse.verse === EPH_2_8);
    expect(eph?.depth).toBe(2);
    expect(eph?.viaLinkIds).toHaveLength(2);
    expect(result.verses.filter((verse) => verse.verse === EPH_2_8)).toHaveLength(1);
    expect(result.verses.some((verse) => verse.verse === HEB_11_17)).toBe(true);
  });

  it('does not revisit the root through a cycle', () => {
    const result = traverse(index, ROOT, options({ depth: 4, maxNodes: 100 }));
    expect(result.verses.some((verse) => verse.verse === ROOT)).toBe(false);
  });

  it('filters links below minVotes before ordering', () => {
    const result = traverse(index, ROOT, options({ minVotes: 100 }));
    expect(result.verses.map((verse) => verse.verse)).toEqual([
      ROM_8_32,
      GEN_1_1,
      GEN_1_2,
      GEN_1_3,
      ROM_5_8,
    ]);
  });

  it('honours maxNodes zero', () => {
    const result = traverse(index, ROOT, options({ maxNodes: 0 }));
    expect(result.verses).toEqual([]);
    expect(result.truncated).toBe(true);
    expect(result.truncatedAtDepth).toBe(1);
  });

  it('returns the same random sample for the same seed', () => {
    const first = traverse(index, ROOT, options({ pattern: 'random', seed: 42 }));
    const second = traverse(index, ROOT, options({ pattern: 'random', seed: 42 }));
    expect(first.seed).toBe(42);
    expect(first.verses).toEqual(second.verses);
  });

  it('generates a seed when random is requested without one', () => {
    const result = traverse(index, ROOT, options({ pattern: 'random' }));
    expect(result.seed).toBeTypeOf('number');
    expect(result.seed).toBeGreaterThanOrEqual(0);
  });

  it('returns an empty result when the root has no links', () => {
    const result = traverse(index, GEN_1_4, options({ direction: 'outgoing' }));
    expect(result.verses).toEqual([]);
    expect(result.links).toEqual([]);
    expect(result.truncated).toBe(false);
  });

  it('returns no verses for depth zero', () => {
    const result = traverse(index, ROOT, options({ depth: 0 }));
    expect(result.verses).toEqual([]);
    expect(result.truncated).toBe(false);
  });

  it('rejects an out-of-range root, a negative depth and a negative maxNodes', () => {
    expect(() => traverse(index, -1, options())).toThrow('outside the versification');
    expect(() => traverse(index, CANONICAL_VERSIFICATION.verseCount, options())).toThrow(
      'outside the versification',
    );
    expect(() => traverse(index, ROOT, options({ depth: -1 }))).toThrow('depth');
    expect(() => traverse(index, ROOT, options({ maxNodes: -1 }))).toThrow('maxNodes');
  });
});

describe('normalizeSeed', () => {
  it('keeps supplied values as unsigned 32-bit integers', () => {
    expect(normalizeSeed(42)).toBe(42);
    expect(normalizeSeed(-1)).toBe(0xffff_ffff);
    expect(normalizeSeed(2 ** 32 + 7)).toBe(7);
  });

  it('generates a value when absent or not finite', () => {
    for (const seed of [undefined, Number.NaN, Number.POSITIVE_INFINITY]) {
      const value = normalizeSeed(seed);
      expect(Number.isInteger(value)).toBe(true);
      expect(value).toBeGreaterThanOrEqual(0);
      expect(value).toBeLessThan(2 ** 32);
    }
  });
});
