import { resolve } from 'node:path';
import { isTranslationId, type TranslationId } from '../src/core/datasets/ids.ts';
import type { TraversalPattern } from '../src/cross-references/traverse.ts';

/**
 * The hard depth ceiling. Raising it to 3 is a one-line change; the traversal itself is generic.
 * Depth 3 can reach roughly 20,000 nodes with the default vote filter, so raise `maxNodesHard`
 * at the same time.
 */
export const MAX_DEPTH = 2;

/**
 * The hard ceiling on a shortest path. A search from any verse reaches the whole connected graph
 * in about ten hops, so this bound is generous rather than restrictive; it exists to keep a
 * request finite.
 */
export const MAX_PATH_DEPTH = 12;

export interface ServerConfig {
  readonly port: number;
  readonly host: string;
  readonly dataDir: string;
  /** The directory the built site is served from. */
  readonly webDir: string;
  /** The public origin written into canonical URLs and share previews. */
  readonly siteOrigin: string;
  readonly apiKeysFile: string | null;
  readonly apiKeysText: string | null;
  readonly defaultTranslation: TranslationId;
  readonly maxDepth: number;
  readonly maxNodesDefault: number;
  readonly maxNodesHard: number;
  readonly defaultPattern: TraversalPattern;
  readonly defaultMinVotes: number;
  readonly rateLimitPerMinute: number;
  readonly rateLimitBurst: number;
  readonly corsOrigin: string | null;
}

function integer(
  value: string | undefined,
  fallback: number,
  name: string,
  minimum: number,
  maximum: number,
): number {
  if (value === undefined || value.trim() === '') {
    return fallback;
  }
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < minimum || parsed > maximum) {
    throw new Error(`${name} must be an integer between ${minimum} and ${maximum}.`);
  }
  return parsed;
}

/**
 * An absolute http(s) origin, with no path, query or fragment.
 *
 * Canonical URLs are written by prefixing paths to this value, so a path here would produce
 * `https://example.org/base/books/…` from a `/books/…` path and silently point at a route the
 * server does not have.
 */
function origin(value: string | undefined, fallback: string, name: string): string {
  const raw = value?.trim();
  if (raw === undefined || raw === '') {
    return fallback;
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`${name} must be an absolute http(s) origin, e.g. https://example.org.`);
  }
  if (
    (url.protocol !== 'http:' && url.protocol !== 'https:') ||
    url.pathname !== '/' ||
    url.search !== '' ||
    url.hash !== ''
  ) {
    throw new Error(`${name} must be an absolute http(s) origin without a path or query.`);
  }
  return url.origin;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  const translation = (env['DEFAULT_TRANSLATION'] ?? 'kjv').trim().toLowerCase();
  if (!isTranslationId(translation)) {
    throw new Error(`DEFAULT_TRANSLATION is not a known translation: ${translation}`);
  }

  const pattern = (env['DEFAULT_PATTERN'] ?? 'vote_greedy').trim().toLowerCase();
  if (pattern !== 'vote_greedy' && pattern !== 'random') {
    throw new Error(`DEFAULT_PATTERN must be "vote_greedy" or "random", got "${pattern}".`);
  }

  const apiKeysText = env['API_KEYS']?.trim();
  const apiKeysFile = env['API_KEYS_FILE']?.trim();
  const corsOrigin = env['CORS_ORIGIN']?.trim();
  const host = env['HOST']?.trim();
  const dataDir = env['DATA_DIR']?.trim();
  const webDir = env['WEB_DIR']?.trim();
  const maxNodesHard = integer(env['MAX_NODES_HARD'], 10_000, 'MAX_NODES_HARD', 1, 100_000);
  const maxNodesDefault = integer(env['MAX_NODES'], 100, 'MAX_NODES', 1, maxNodesHard);
  const port = integer(env['PORT'], 3000, 'PORT', 1, 65_535);

  return {
    port,
    host: host === undefined || host === '' ? '0.0.0.0' : host,
    dataDir:
      dataDir === undefined || dataDir === ''
        ? resolve(import.meta.dirname, '../public/data')
        : dataDir,
    webDir:
      webDir === undefined || webDir === '' ? resolve(import.meta.dirname, '../dist') : webDir,
    siteOrigin: origin(env['SITE_ORIGIN'], `http://localhost:${String(port)}`, 'SITE_ORIGIN'),
    apiKeysFile: apiKeysFile === undefined || apiKeysFile === '' ? null : apiKeysFile,
    apiKeysText: apiKeysText === undefined || apiKeysText === '' ? null : apiKeysText,
    defaultTranslation: translation,
    maxDepth: MAX_DEPTH,
    maxNodesDefault,
    maxNodesHard,
    defaultPattern: pattern,
    defaultMinVotes: integer(
      env['DEFAULT_MIN_VOTES'],
      4,
      'DEFAULT_MIN_VOTES',
      -1_000_000,
      1_000_000,
    ),
    rateLimitPerMinute: integer(
      env['RATE_LIMIT_PER_MINUTE'],
      600,
      'RATE_LIMIT_PER_MINUTE',
      1,
      1_000_000,
    ),
    rateLimitBurst: integer(env['RATE_LIMIT_BURST'], 100, 'RATE_LIMIT_BURST', 1, 1_000_000),
    corsOrigin: corsOrigin === undefined || corsOrigin === '' ? null : corsOrigin,
  };
}
