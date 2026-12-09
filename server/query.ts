import { createHash } from 'node:crypto';
import { parseOsisId, type VerseIndex } from '../src/core/bible/verse-ref.ts';
import { CANONICAL_VERSIFICATION } from '../src/core/bible/versification.ts';
import { isTranslationId, type TranslationId } from '../src/core/datasets/ids.ts';
import type { TraversalDirection, TraversalPattern } from '../src/cross-references/traverse.ts';
import type { PathDirection } from '../src/cross-references/path.ts';
import { badRequest, notFound } from './errors.ts';

export function parseVerseOsis(value: string | null, param = 'osis'): VerseIndex {
  const osis = value?.trim() ?? '';
  const ref = parseOsisId(osis);
  if (ref === undefined) {
    throw badRequest(
      'invalid_reference',
      `"${osis}" is not an OSIS verse ID such as John.3.16.`,
      param,
    );
  }
  const index = CANONICAL_VERSIFICATION.indexOf(ref);
  if (index === undefined) {
    throw notFound('no_such_verse', `"${osis}" is not a verse in the KJV versification.`);
  }
  return index;
}

function normalized(value: string): string {
  return value.trim().toLowerCase().replace(/-/gu, '_');
}

export function parseDirection(
  value: string | null,
  fallback: TraversalDirection,
): TraversalDirection {
  if (value === null || value.trim() === '') {
    return fallback;
  }
  const direction = normalized(value);
  if (direction === 'outgoing' || direction === 'incoming' || direction === 'both') {
    return direction;
  }
  throw badRequest(
    'invalid_direction',
    'direction must be "outgoing", "incoming" or "both".',
    'direction',
  );
}

export function parsePathDirection(value: string | null, fallback: PathDirection): PathDirection {
  if (value === null || value.trim() === '') {
    return fallback;
  }
  const direction = normalized(value);
  if (direction === 'both' || direction === 'outgoing') {
    return direction;
  }
  throw badRequest(
    'invalid_direction',
    'direction must be "both" or "outgoing" for a path.',
    'direction',
  );
}

export function parsePattern(value: string | null, fallback: TraversalPattern): TraversalPattern {
  if (value === null || value.trim() === '') {
    return fallback;
  }
  const pattern = normalized(value);
  if (pattern === 'random') {
    return 'random';
  }
  if (pattern === 'vote_greedy' || pattern === 'votes' || pattern === 'greedy') {
    return 'vote_greedy';
  }
  throw badRequest('invalid_pattern', 'pattern must be "VOTE_GREEDY" or "RANDOM".', 'pattern');
}

export function parseInteger(
  value: string | null,
  fallback: number,
  name: string,
  minimum: number,
  maximum: number,
): number {
  if (value === null || value.trim() === '') {
    return fallback;
  }
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < minimum || parsed > maximum) {
    throw badRequest(
      'invalid_parameter',
      `${name} must be an integer between ${String(minimum)} and ${String(maximum)}.`,
      name,
    );
  }
  return parsed;
}

export function parseMinVotes(value: string | null, fallback: number): number {
  if (value === null || value.trim() === '') {
    return fallback;
  }
  if (normalized(value) === 'all') {
    return -Infinity;
  }
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < -1_000_000 || parsed > 1_000_000) {
    throw badRequest(
      'invalid_min_votes',
      'minVotes must be an integer, or "all" for every link.',
      'minVotes',
    );
  }
  return parsed;
}

export function parseBoolean(value: string | null, fallback: boolean, name: string): boolean {
  if (value === null || value.trim() === '') {
    return fallback;
  }
  const flag = normalized(value);
  if (flag === 'true' || flag === '1') {
    return true;
  }
  if (flag === 'false' || flag === '0') {
    return false;
  }
  throw badRequest('invalid_parameter', `${name} must be "true" or "false".`, name);
}

export function parseTranslation(
  value: string | null,
  fallback: TranslationId,
  available: ReadonlySet<TranslationId> | ReadonlyMap<TranslationId, unknown>,
): TranslationId {
  const id = value?.trim().toLowerCase() ?? '';
  if (id === '') {
    return fallback;
  }
  if (!isTranslationId(id) || !available.has(id)) {
    throw badRequest(
      'unknown_translation',
      `Unknown translation "${id}". Use one of: ${[...available.keys()].join(', ')}.`,
      'translation',
    );
  }
  return id;
}

export function parseSeed(value: string | null): number | undefined {
  if (value === null || value.trim() === '') {
    return undefined;
  }
  const text = value.trim();
  if (/^[+-]?\d+$/u.test(text)) {
    const parsed = Number(text);
    if (Number.isSafeInteger(parsed)) {
      return parsed;
    }
  }
  // A string seed is convenient for clients; hashing makes it stable across runs.
  return createHash('sha256').update(text).digest().readUInt32BE(0);
}
