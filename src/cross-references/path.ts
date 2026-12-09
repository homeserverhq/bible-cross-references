import type { VerseIndex } from '../core/bible/verse-ref.ts';
import type { CrossReferenceIndex, CrossReferenceLink } from './cross-reference-index.ts';
import type { LinkDirection } from './traverse.ts';

/** Which way a path may follow a cross-reference. */
export type PathDirection = 'both' | 'outgoing';

export interface PathOptions {
  readonly direction: PathDirection;
  /** Links below this vote count are ignored. `-Infinity` keeps every link. */
  readonly minVotes: number;
  /** Maximum number of links between the two verses. */
  readonly maxDepth: number;
}

/** One hop of a path: the link used and how it was followed. */
export interface PathStep {
  readonly link: CrossReferenceLink;
  /**
   * `outgoing` when the step went from the link's source to a verse in its target range,
   * `incoming` when it went from a target verse back to the source. Range links step to one
   * verse of the range; the link itself keeps its original bounds.
   */
  readonly direction: LinkDirection;
  readonly to: VerseIndex;
}

export interface PathResult {
  readonly found: boolean;
  /** The verses in order, from the first to the second. Empty when no path was found. */
  readonly verses: readonly VerseIndex[];
  /** `steps.length + 1 === verses.length`. Empty when no path was found. */
  readonly steps: readonly PathStep[];
  /** How many verses the search dequeued before it stopped. */
  readonly visitedVerses: number;
}

interface Choice {
  readonly parent: VerseIndex;
  readonly link: CrossReferenceLink;
  readonly direction: LinkDirection;
  readonly votes: number;
}

function assertVerse(index: CrossReferenceIndex, verse: VerseIndex, name: string): void {
  if (!Number.isInteger(verse) || verse < 0 || verse >= index.verseCount) {
    throw new RangeError(`${name} ${String(verse)} is outside the versification.`);
  }
}

function offer(
  candidates: Map<VerseIndex, Choice>,
  verse: VerseIndex,
  choice: Choice,
  seen: ReadonlySet<VerseIndex>,
): void {
  if (seen.has(verse)) {
    return;
  }
  const existing = candidates.get(verse);
  // The first offer wins ties, so dataset order keeps the result deterministic.
  if (existing === undefined || choice.votes > existing.votes) {
    candidates.set(verse, choice);
  }
}

/**
 * The shortest chain of cross-references between two verses, by breadth-first search.
 *
 * `direction: 'both'` treats a link as an edge either way, which is how two verses are usually
 * "connected"; `outgoing` follows each link from source to target only. Among paths of the same
 * length, the search prefers the highest-voted link at each discovery, so the answer leans on
 * well-supported links without ever costing an extra hop.
 *
 * A range link is one hop to any verse in its range, the same expansion a traversal uses. When no
 * path exists within `maxDepth`, the result is `found: false` rather than an error: most pairs
 * are simply not connected within the cap.
 */
export function findShortestPath(
  index: CrossReferenceIndex,
  from: VerseIndex,
  to: VerseIndex,
  options: PathOptions,
): PathResult {
  assertVerse(index, from, 'from');
  assertVerse(index, to, 'to');
  if (!Number.isInteger(options.maxDepth) || options.maxDepth < 0) {
    throw new RangeError('maxDepth must be a non-negative integer.');
  }

  if (from === to) {
    return { found: true, verses: [from], steps: [], visitedVerses: 1 };
  }

  const parents = new Map<VerseIndex, { parent: VerseIndex; step: PathStep }>();
  const seen = new Set<VerseIndex>([from]);
  let frontier: VerseIndex[] = [from];
  let visitedVerses = 1;

  for (let depth = 1; depth <= options.maxDepth && frontier.length > 0; depth += 1) {
    const candidates = new Map<VerseIndex, Choice>();

    for (const verse of frontier) {
      if (options.direction === 'both') {
        for (const link of index.incoming(verse)) {
          if (link.votes < options.minVotes) {
            continue;
          }
          offer(
            candidates,
            link.from,
            { parent: verse, link, direction: 'incoming', votes: link.votes },
            seen,
          );
        }
      }
      for (const link of index.outgoing(verse)) {
        if (link.votes < options.minVotes) {
          continue;
        }
        for (let target = link.targetStart; target <= link.targetEnd; target += 1) {
          offer(
            candidates,
            target,
            { parent: verse, link, direction: 'outgoing', votes: link.votes },
            seen,
          );
        }
      }
    }

    if (candidates.size === 0) {
      break;
    }

    const ordered = [...candidates.entries()].sort(
      ([leftVerse, left], [rightVerse, right]) =>
        right.votes - left.votes || leftVerse - rightVerse,
    );
    const nextFrontier: VerseIndex[] = [];

    for (const [verse, choice] of ordered) {
      if (seen.has(verse)) {
        continue;
      }
      seen.add(verse);
      visitedVerses += 1;
      parents.set(verse, {
        parent: choice.parent,
        step: { link: choice.link, direction: choice.direction, to: verse },
      });
      if (verse === to) {
        return reconstruct(from, to, parents, visitedVerses);
      }
      nextFrontier.push(verse);
    }

    frontier = nextFrontier;
  }

  return { found: false, verses: [], steps: [], visitedVerses };
}

function reconstruct(
  from: VerseIndex,
  to: VerseIndex,
  parents: ReadonlyMap<VerseIndex, { parent: VerseIndex; step: PathStep }>,
  visitedVerses: number,
): PathResult {
  const verses: VerseIndex[] = [to];
  const steps: PathStep[] = [];
  let verse = to;
  while (verse !== from) {
    const entry = parents.get(verse);
    if (entry === undefined) {
      // Unreachable while the search only records parents along the way to `to`.
      throw new Error('Broken cross-reference path.');
    }
    steps.push(entry.step);
    verse = entry.parent;
    verses.push(verse);
  }
  return { found: true, verses: verses.reverse(), steps: steps.reverse(), visitedVerses };
}
