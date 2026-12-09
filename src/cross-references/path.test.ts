import { describe, expect, it } from 'vitest';
import { CANONICAL_VERSIFICATION } from '../core/bible/versification.ts';
import { createCrossReferenceColumns, verseIndex } from '../test-utils/fixtures.ts';
import { CrossReferenceIndex } from './cross-reference-index.ts';
import { findShortestPath, type PathOptions } from './path.ts';

const ROOT = verseIndex('John', 3, 16);
const ROM_5_8 = verseIndex('Rom', 5, 8);
const ROM_8_32 = verseIndex('Rom', 8, 32);
const GEN_1_1 = verseIndex('Gen', 1, 1);
const GEN_1_2 = verseIndex('Gen', 1, 2);
const GEN_1_3 = verseIndex('Gen', 1, 3);
const GEN_22_2 = verseIndex('Gen', 22, 2);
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
    { from: EPH_2_8, to: ROOT, votes: 10 },
    { from: REV_22_21, to: ROOT, votes: 70 },
  ]),
  CANONICAL_VERSIFICATION.verseCount,
);

// Two equally short routes between A and D; the better-voted first hop should win.
const A = verseIndex('Gen', 1, 1);
const B = verseIndex('Gen', 1, 2);
const C = verseIndex('Gen', 1, 3);
const D = verseIndex('Gen', 1, 4);
const preferenceIndex = new CrossReferenceIndex(
  createCrossReferenceColumns([
    { from: A, to: B, votes: 10 },
    { from: A, to: C, votes: 300 },
    { from: B, to: D, votes: 10 },
    { from: C, to: D, votes: 10 },
  ]),
  CANONICAL_VERSIFICATION.verseCount,
);

function options(overrides: Partial<PathOptions> = {}): PathOptions {
  return { direction: 'both', minVotes: -Infinity, maxDepth: 6, ...overrides };
}

describe('findShortestPath', () => {
  it('returns the two verses and the link between them for a direct reference', () => {
    const result = findShortestPath(index, ROOT, ROM_5_8, options());
    expect(result.found).toBe(true);
    expect(result.verses).toEqual([ROOT, ROM_5_8]);
    expect(result.steps.map((step) => [step.link.from, step.link.targetStart])).toEqual([
      [ROOT, ROM_5_8],
    ]);
    expect(result.steps[0]?.direction).toBe('outgoing');
    expect(result.steps[0]?.to).toBe(ROM_5_8);
    expect(result.visitedVerses).toBeGreaterThan(1);
  });

  it('prefers the best-voted first hop among equally short paths', () => {
    const result = findShortestPath(preferenceIndex, A, D, options());
    expect(result.verses).toEqual([A, C, D]);
    expect(result.steps.map((step) => step.link.votes)).toEqual([300, 10]);
    for (const [offset, step] of result.steps.entries()) {
      expect(step.to).toBe(result.verses[offset + 1]);
    }
  });

  it('steps to one verse of a range link without splitting the link', () => {
    const result = findShortestPath(index, ROOT, GEN_1_2, options());
    expect(result.verses).toEqual([ROOT, GEN_1_2]);
    expect(result.steps).toHaveLength(1);
    expect(result.steps[0]?.link.targetStart).toBe(GEN_1_1);
    expect(result.steps[0]?.link.targetEnd).toBe(GEN_1_3);
    expect(result.steps[0]?.direction).toBe('outgoing');
  });

  it('walks a link backwards when the directions are both ways', () => {
    const result = findShortestPath(index, ROOT, REV_22_21, options());
    expect(result.verses).toEqual([ROOT, REV_22_21]);
    expect(result.steps[0]?.direction).toBe('incoming');
    expect(result.steps[0]?.link.id).toBe(
      index.incoming(ROOT).find((link) => link.votes === 70)?.id,
    );
  });

  it('cannot walk a link backwards when the path is directed', () => {
    const result = findShortestPath(
      index,
      ROOT,
      REV_22_21,
      options({ direction: 'outgoing', maxDepth: 3 }),
    );
    expect(result.found).toBe(false);
    expect(result.verses).toEqual([]);
    expect(result.steps).toEqual([]);
    expect(result.visitedVerses).toBeGreaterThan(0);
  });

  it('returns a zero-hop path for the same verse', () => {
    const result = findShortestPath(index, ROOT, ROOT, options());
    expect(result.found).toBe(true);
    expect(result.verses).toEqual([ROOT]);
    expect(result.steps).toEqual([]);
  });

  it('stops at maxDepth instead of reporting a longer path', () => {
    expect(findShortestPath(index, ROOT, HEB_11_17, options({ maxDepth: 1 })).found).toBe(false);
    const result = findShortestPath(index, ROOT, HEB_11_17, options({ maxDepth: 2 }));
    expect(result.found).toBe(true);
    expect(result.verses).toEqual([ROOT, GEN_22_2, HEB_11_17]);
  });

  it('ignores links below the vote threshold', () => {
    expect(findShortestPath(index, ROOT, GEN_1_2, options({ minVotes: 250 })).found).toBe(false);
    expect(findShortestPath(index, ROOT, GEN_1_2, options({ minVotes: 200 })).found).toBe(true);
  });

  it('rejects verses outside the versification and a negative depth', () => {
    expect(() => findShortestPath(index, -1, ROOT, options())).toThrow(RangeError);
    expect(() => findShortestPath(index, ROOT, index.verseCount, options())).toThrow(RangeError);
    expect(() => findShortestPath(index, ROOT, ROM_5_8, options({ maxDepth: -1 }))).toThrow(
      RangeError,
    );
  });
});
