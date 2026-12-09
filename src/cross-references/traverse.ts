import type { VerseIndex } from '../core/bible/verse-ref.ts';
import type { CrossReferenceIndex, CrossReferenceLink } from './cross-reference-index.ts';

/** Which way a single hop follows a cross-reference. */
export type LinkDirection = 'outgoing' | 'incoming';

/** Which ways a traversal may move at every hop. */
export type TraversalDirection = LinkDirection | 'both';

/** How the next level's candidates are ordered before the node budget is spent. */
export type TraversalPattern = 'vote_greedy' | 'random';

export interface TraverseOptions {
  readonly direction: TraversalDirection;
  /** Maximum number of hops from the root. `0` returns no verses. */
  readonly depth: number;
  /** Links below this vote count are ignored. `-Infinity` keeps every link. */
  readonly minVotes: number;
  /**
   * Maximum number of returned verses at depth >= 1. The root does not count. Traversal stops
   * as soon as the budget is spent, even in the middle of a level.
   */
  readonly maxNodes: number;
  readonly pattern: TraversalPattern;
  /** Seed for `random`; ignored by `vote_greedy`. A seed is generated when absent. */
  readonly seed?: number;
}

/** One verse reached by a traversal, and the links that discovered it. */
export interface TraversedVerse {
  readonly verse: VerseIndex;
  readonly depth: number;
  readonly direction: LinkDirection | 'both';
  readonly viaLinkIds: readonly number[];
}

/** One original link used by a traversal. A link to a range is stored once. */
export interface TraversedLink {
  readonly link: CrossReferenceLink;
  readonly direction: LinkDirection | 'both';
  /** The shallowest depth at which this link discovered a returned verse. */
  readonly discoveredAtDepth: number;
}

export interface TraversalResult {
  readonly verses: readonly TraversedVerse[];
  readonly links: readonly TraversedLink[];
  readonly truncated: boolean;
  readonly truncatedAtDepth: number | null;
  /** The seed used by `random`, or `null` for `vote_greedy`. */
  readonly seed: number | null;
}

interface Candidate {
  votes: number;
  direction: LinkDirection | 'both';
  /** Link ID to the direction in which it discovered this candidate. */
  readonly linkDirections: Map<number, LinkDirection | 'both'>;
}

const UINT32_RANGE = 0x1_0000_0000;

/** Turns any supplied seed into the unsigned 32-bit integer the PRNG expects. */
export function normalizeSeed(seed: number | undefined): number {
  if (seed === undefined || !Number.isFinite(seed)) {
    return Math.floor(Math.random() * UINT32_RANGE) >>> 0;
  }
  return Math.trunc(seed) >>> 0;
}

function addCandidate(
  candidates: Map<VerseIndex, Candidate>,
  verse: VerseIndex,
  link: CrossReferenceLink,
  direction: LinkDirection,
  visited: ReadonlySet<VerseIndex>,
): void {
  if (visited.has(verse)) {
    return;
  }
  const existing = candidates.get(verse);
  if (!existing) {
    candidates.set(verse, {
      votes: link.votes,
      direction,
      linkDirections: new Map([[link.id, direction]]),
    });
    return;
  }
  existing.votes = Math.max(existing.votes, link.votes);
  if (existing.direction !== direction) {
    existing.direction = 'both';
  }
  const previous = existing.linkDirections.get(link.id);
  existing.linkDirections.set(
    link.id,
    previous === undefined || previous === direction ? direction : 'both',
  );
}

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / UINT32_RANGE;
  };
}

type OrderedCandidate = readonly [VerseIndex, Candidate];

function shuffle(items: OrderedCandidate[], random: () => number): void {
  for (let index = items.length - 1; index > 0; index -= 1) {
    const swapWith = Math.floor(random() * (index + 1));
    const left = items[index];
    const right = items[swapWith];
    if (left === undefined || right === undefined) {
      continue;
    }
    items[index] = right;
    items[swapWith] = left;
  }
}

function orderCandidates(
  candidates: ReadonlyMap<VerseIndex, Candidate>,
  pattern: TraversalPattern,
  random: (() => number) | null,
): OrderedCandidate[] {
  const ordered = [...candidates.entries()];
  if (pattern === 'vote_greedy') {
    return ordered.sort(
      ([leftVerse, left], [rightVerse, right]) =>
        right.votes - left.votes || leftVerse - rightVerse,
    );
  }
  if (random === null) {
    throw new Error('A random traversal needs a PRNG.');
  }
  shuffle(ordered, random);
  return ordered;
}

/**
 * Breadth-first traversal of the cross-reference graph.
 *
 * Depth is the minimum number of links on a path from `root`. A link to a range contributes every
 * verse in that range at the next depth, but the link itself is reported once.
 */
export function traverse(
  index: CrossReferenceIndex,
  root: VerseIndex,
  options: TraverseOptions,
): TraversalResult {
  if (!Number.isInteger(root) || root < 0 || root >= index.verseCount) {
    throw new RangeError(`Root verse ${String(root)} is outside the versification.`);
  }
  if (!Number.isInteger(options.depth) || options.depth < 0) {
    throw new RangeError('depth must be a non-negative integer.');
  }
  if (!Number.isInteger(options.maxNodes) || options.maxNodes < 0) {
    throw new RangeError('maxNodes must be a non-negative integer.');
  }

  const includeOutgoing = options.direction !== 'incoming';
  const includeIncoming = options.direction !== 'outgoing';
  const seed = options.pattern === 'random' ? normalizeSeed(options.seed) : null;
  const random = seed === null ? null : mulberry32(seed);
  const visited = new Set<VerseIndex>([root]);
  const verses: TraversedVerse[] = [];
  const links = new Map<number, TraversedLink>();
  let frontier: VerseIndex[] = [root];
  let truncated = false;
  let truncatedAtDepth: number | null = null;

  for (let depth = 1; depth <= options.depth && frontier.length > 0; depth += 1) {
    const candidates = new Map<VerseIndex, Candidate>();

    for (const verse of frontier) {
      if (includeOutgoing) {
        for (const link of index.outgoing(verse)) {
          if (link.votes < options.minVotes) {
            continue;
          }
          for (let target = link.targetStart; target <= link.targetEnd; target += 1) {
            addCandidate(candidates, target, link, 'outgoing', visited);
          }
        }
      }
      if (includeIncoming) {
        for (const link of index.incoming(verse)) {
          if (link.votes < options.minVotes) {
            continue;
          }
          addCandidate(candidates, link.from, link, 'incoming', visited);
        }
      }
    }

    if (candidates.size === 0) {
      break;
    }

    const nextFrontier: VerseIndex[] = [];
    for (const [verse, candidate] of orderCandidates(candidates, options.pattern, random)) {
      if (verses.length >= options.maxNodes) {
        truncated = true;
        truncatedAtDepth = depth;
        break;
      }
      visited.add(verse);
      verses.push({
        verse,
        depth,
        direction: candidate.direction,
        viaLinkIds: [...candidate.linkDirections.keys()].sort((left, right) => left - right),
      });
      nextFrontier.push(verse);
      for (const [linkId, direction] of candidate.linkDirections) {
        if (!links.has(linkId)) {
          links.set(linkId, {
            link: index.link(linkId),
            direction,
            discoveredAtDepth: depth,
          });
        }
      }
    }

    if (truncated) {
      break;
    }
    // The budget can be reached exactly on the last candidate of a level. If a deeper level was
    // requested, the traversal is incomplete even though no candidate was skipped.
    if (verses.length >= options.maxNodes && depth < options.depth) {
      truncated = true;
      truncatedAtDepth = depth;
      break;
    }

    frontier = nextFrontier;
  }

  return {
    verses,
    links: [...links.values()].sort(
      (left, right) =>
        left.discoveredAtDepth - right.discoveredAtDepth || left.link.id - right.link.id,
    ),
    truncated,
    truncatedAtDepth,
    seed,
  };
}
