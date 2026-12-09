import type { IncomingMessage, ServerResponse } from 'node:http';
import { BOOKS, getBook, isBookId, type Book } from '../src/core/bible/books.ts';
import { bookReferenceName, formatVerseRef } from '../src/core/bible/reference-format.ts';
import { parseReference, type ReferenceParseError } from '../src/core/bible/reference-parse.ts';
import { CANONICAL_VERSIFICATION } from '../src/core/bible/versification.ts';
import { toOsisId } from '../src/core/bible/verse-ref.ts';
import { TRANSLATION_IDS, type TranslationId } from '../src/core/datasets/ids.ts';
import { findShortestPath } from '../src/cross-references/path.ts';
import { traverse } from '../src/cross-references/traverse.ts';
import { enBooks } from '../src/i18n/books/en.ts';
import type { ApiKey } from './auth.ts';
import { authenticate, keyFromHeaders } from './auth.ts';
import { MAX_PATH_DEPTH, type ServerConfig } from './config.ts';
import type { ApiDatasets } from './datasets.ts';
import type { ApiError } from './errors.ts';
import {
  badRequest,
  methodNotAllowed,
  notFound,
  sendError,
  sendJson,
  serviceUnavailable,
  tooManyRequests,
  unauthorized,
} from './errors.ts';
import {
  parseBoolean,
  parseDirection,
  parseInteger,
  parseMinVotes,
  parsePathDirection,
  parsePattern,
  parseSeed,
  parseTranslation,
  parseVerseOsis,
} from './query.ts';
import type { RateLimiter } from './rate-limit.ts';
import type { StaticHandler } from './static.ts';
import type { Translation } from '../src/translations/translation.ts';
import {
  bookJson,
  bookRangeJson,
  datasetJson,
  linkJson,
  osisOf,
  translationJson,
  verseJson,
} from './serialize.ts';

export interface ApiContext {
  readonly config: ServerConfig;
  readonly datasets: ApiDatasets;
  readonly keys: readonly ApiKey[];
  readonly limiter: RateLimiter;
}

function pathSegments(pathname: string): string[] {
  return pathname
    .split('/')
    .filter((segment) => segment !== '')
    .map((segment) => {
      try {
        return decodeURIComponent(segment);
      } catch {
        throw badRequest('invalid_path', 'The request path could not be decoded.');
      }
    });
}

function applyCors(res: ServerResponse, config: ServerConfig): void {
  if (config.corsOrigin === null) {
    return;
  }
  res.setHeader('Access-Control-Allow-Origin', config.corsOrigin);
  res.setHeader('Vary', 'Origin');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-API-Key, Authorization');
  res.setHeader('Access-Control-Max-Age', '86400');
}

function applyCommonHeaders(res: ServerResponse): void {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Cache-Control', 'no-store');
}

function requireNoRest(rest: readonly string[]): void {
  if (rest.length > 0) {
    throw notFound('not_found', `No such API endpoint: ${rest.join('/')}.`);
  }
}

function translationOf(datasets: ApiDatasets, id: TranslationId): Translation {
  const translation = datasets.translations.get(id);
  if (translation === undefined) {
    throw notFound('translation_unavailable', `Translation "${id}" is not available.`);
  }
  return translation;
}

function referenceError(error: ReferenceParseError): ApiError {
  switch (error.kind) {
    case 'unreadable':
      return badRequest('unreadable_reference', 'The reference could not be read.');
    case 'unknown-book':
      return badRequest('unknown_book', `Unknown book "${error.query}".`, 'q');
    case 'ambiguous-book':
      return badRequest(
        'ambiguous_book',
        `"${error.query}" could name more than one book: ${error.candidates.join(', ')}.`,
        'q',
      );
    case 'no-such-chapter':
      return badRequest(
        'no_such_chapter',
        `${error.book} has ${String(error.chapters)} chapters.`,
        'q',
      );
    case 'no-such-verse':
      return badRequest(
        'no_such_verse',
        `${error.book} ${String(error.chapter)} has ${String(error.verses)} verses.`,
        'q',
      );
  }
}

function chapterJson(book: Book, chapter: number, includeVerses: boolean): Record<string, unknown> {
  const verseCount = CANONICAL_VERSIFICATION.verseCountOf(book.id, chapter);
  const range = CANONICAL_VERSIFICATION.chapterRange(book.id, chapter);
  if (verseCount === undefined || range === undefined) {
    throw notFound('no_such_chapter', `${book.id} has no chapter ${String(chapter)}.`);
  }
  return {
    book: book.id,
    chapter,
    osis: `${book.id}.${String(chapter)}`,
    verseCount,
    range: {
      start: osisOf(CANONICAL_VERSIFICATION, range.start),
      end: osisOf(CANONICAL_VERSIFICATION, range.end),
    },
    ...(includeVerses
      ? {
          verses: Array.from({ length: verseCount }, (_, offset) => ({
            osis: `${book.id}.${String(chapter)}.${String(offset + 1)}`,
            verse: offset + 1,
          })),
        }
      : {}),
  };
}

function bookFromSegment(segment: string | undefined): Book {
  if (segment === undefined || !isBookId(segment)) {
    throw notFound('no_such_book', `No book with OSIS ID "${segment ?? ''}".`);
  }
  return getBook(segment);
}

function handleMeta(context: ApiContext, res: ServerResponse): void {
  const { config, datasets } = context;
  sendJson(res, 200, {
    apiVersion: 'v1',
    dataset: datasetJson(datasets.crossReferences.file),
    defaults: {
      translation: config.defaultTranslation,
      direction: 'outgoing',
      depth: 1,
      minVotes: config.defaultMinVotes,
      pattern: config.defaultPattern === 'vote_greedy' ? 'VOTE_GREEDY' : 'RANDOM',
      maxNodes: config.maxNodesDefault,
      includeText: true,
    },
    limits: {
      maxDepth: config.maxDepth,
      maxNodesDefault: config.maxNodesDefault,
      maxNodesHard: config.maxNodesHard,
      rateLimitPerMinute: config.rateLimitPerMinute,
      rateLimitBurst: config.rateLimitBurst,
    },
    translations: TRANSLATION_IDS.map((id) => {
      const translation = datasets.translations.get(id);
      return translation === undefined ? null : translationJson(translation.manifest);
    }).filter((entry) => entry !== null),
    endpoints: [
      'GET /healthz',
      'GET /api/v1/meta',
      'GET /api/v1/cross-references/path?from={osis}&to={osis}',
      'GET /api/v1/cross-references/{osis}',
      'GET /api/v1/verses/{osis}',
      'GET /api/v1/links/{id}',
      'GET /api/v1/reference/resolve?q={reference}',
      'GET /api/v1/search?q={text}',
      'GET /api/v1/books',
      'GET /api/v1/books/{book}',
      'GET /api/v1/books/{book}/chapters',
      'GET /api/v1/books/{book}/chapters/{chapter}',
      'GET /api/v1/stats',
    ],
  });
}

function handleCrossReferences(
  context: ApiContext,
  rest: readonly string[],
  url: URL,
  res: ServerResponse,
): void {
  if (rest.length !== 1) {
    throw notFound('not_found', 'Expected /api/v1/cross-references/{osis}.');
  }
  const { config, datasets } = context;
  const verse = parseVerseOsis(rest[0] ?? '');
  const direction = parseDirection(url.searchParams.get('direction'), 'outgoing');
  const depth = parseInteger(url.searchParams.get('depth'), 1, 'depth', 0, config.maxDepth);
  const minVotes = parseMinVotes(url.searchParams.get('minVotes'), config.defaultMinVotes);
  const pattern = parsePattern(url.searchParams.get('pattern'), config.defaultPattern);
  const maxNodes = parseInteger(
    url.searchParams.get('maxNodes'),
    config.maxNodesDefault,
    'maxNodes',
    1,
    config.maxNodesHard,
  );
  const translationId = parseTranslation(
    url.searchParams.get('translation'),
    config.defaultTranslation,
    datasets.translations,
  );
  const includeText = parseBoolean(url.searchParams.get('includeText'), true, 'includeText');
  const seed = parseSeed(url.searchParams.get('seed'));
  const translation = translationOf(datasets, translationId);
  const started = Date.now();

  const result = traverse(datasets.crossReferences.index, verse, {
    direction,
    depth,
    minVotes,
    maxNodes,
    pattern,
    ...(seed === undefined ? {} : { seed }),
  });

  const levels = Array.from({ length: depth }, (_, offset) => {
    const level = offset + 1;
    return {
      depth: level,
      verses: result.verses
        .filter((entry) => entry.depth === level)
        .map((entry) => ({
          ...verseJson(CANONICAL_VERSIFICATION, entry.verse, translation, includeText),
          depth: entry.depth,
          direction: entry.direction,
          viaLinkIds: [...entry.viaLinkIds],
        })),
    };
  });

  const rootRef = CANONICAL_VERSIFICATION.refAt(verse);
  sendJson(res, 200, {
    apiVersion: 'v1',
    dataset: datasetJson(datasets.crossReferences.file),
    query: {
      osis: toOsisId(rootRef),
      reference: formatVerseRef(rootRef, enBooks),
      verseIndex: verse,
    },
    params: {
      direction,
      depth,
      minVotes: minVotes === -Infinity ? 'all' : minVotes,
      pattern: pattern === 'vote_greedy' ? 'VOTE_GREEDY' : 'RANDOM',
      maxNodes,
      translation: translationId,
      includeText,
    },
    translation: translationJson(translation.manifest),
    root: {
      ...verseJson(CANONICAL_VERSIFICATION, verse, translation, includeText),
      outgoingCount: datasets.crossReferences.index.outgoingCount(verse),
      incomingCount: datasets.crossReferences.index.incomingCount(verse),
    },
    levels,
    links: result.links.map((entry) => ({
      ...linkJson(CANONICAL_VERSIFICATION, entry.link),
      direction: entry.direction,
      discoveredAtDepth: entry.discoveredAtDepth,
    })),
    truncated: result.truncated,
    truncatedAtDepth: result.truncatedAtDepth,
    randomSeed: result.seed,
    stats: {
      returnedVerses: result.verses.length,
      returnedLinks: result.links.length,
      elapsedMs: Date.now() - started,
    },
  });
}

/**
 * The shortest chain of cross-references between two verses. `path` is matched before the
 * generic `{osis}` route, so `/cross-references/path` cannot be read as a verse ID.
 */
function handleCrossReferencePath(context: ApiContext, url: URL, res: ServerResponse): void {
  const { config, datasets } = context;
  const from = parseVerseOsis(url.searchParams.get('from'), 'from');
  const to = parseVerseOsis(url.searchParams.get('to'), 'to');
  const direction = parsePathDirection(url.searchParams.get('direction'), 'both');
  const minVotes = parseMinVotes(url.searchParams.get('minVotes'), config.defaultMinVotes);
  const maxDepth = parseInteger(url.searchParams.get('maxDepth'), 6, 'maxDepth', 0, MAX_PATH_DEPTH);
  const translationId = parseTranslation(
    url.searchParams.get('translation'),
    config.defaultTranslation,
    datasets.translations,
  );
  const includeText = parseBoolean(url.searchParams.get('includeText'), true, 'includeText');
  const translation = translationOf(datasets, translationId);
  const started = Date.now();

  const result = findShortestPath(datasets.crossReferences.index, from, to, {
    direction,
    minVotes,
    maxDepth,
  });

  const fromRef = CANONICAL_VERSIFICATION.refAt(from);
  const toRef = CANONICAL_VERSIFICATION.refAt(to);
  const fromReference = formatVerseRef(fromRef, enBooks);
  const toReference = formatVerseRef(toRef, enBooks);
  const links = result.steps.length;

  sendJson(res, 200, {
    apiVersion: 'v1',
    dataset: datasetJson(datasets.crossReferences.file),
    query: {
      from: { osis: toOsisId(fromRef), reference: fromReference, verseIndex: from },
      to: { osis: toOsisId(toRef), reference: toReference, verseIndex: to },
    },
    params: {
      direction,
      minVotes: minVotes === -Infinity ? 'all' : minVotes,
      maxDepth,
      translation: translationId,
      includeText,
    },
    translation: translationJson(translation.manifest),
    found: result.found,
    hops: result.found ? links : null,
    ...(result.found
      ? {}
      : {
          message:
            `No path within ${String(maxDepth)} ${maxDepth === 1 ? 'link' : 'links'} ` +
            `between ${fromReference} and ${toReference}.`,
        }),
    verses: result.verses.map((verse) =>
      verseJson(CANONICAL_VERSIFICATION, verse, translation, includeText),
    ),
    links: result.steps.map((step, stepIndex) => ({
      ...linkJson(CANONICAL_VERSIFICATION, step.link),
      direction: step.direction,
      step: stepIndex,
    })),
    stats: {
      visitedVerses: result.visitedVerses,
      elapsedMs: Date.now() - started,
    },
  });
}

function handleVerse(
  context: ApiContext,
  rest: readonly string[],
  url: URL,
  res: ServerResponse,
): void {
  if (rest.length !== 1) {
    throw notFound('not_found', 'Expected /api/v1/verses/{osis}.');
  }
  const { config, datasets } = context;
  const verse = parseVerseOsis(rest[0] ?? '');
  const translationId = parseTranslation(
    url.searchParams.get('translation'),
    config.defaultTranslation,
    datasets.translations,
  );
  const includeText = parseBoolean(url.searchParams.get('includeText'), true, 'includeText');
  const translation = translationOf(datasets, translationId);
  const ref = CANONICAL_VERSIFICATION.refAt(verse);
  sendJson(res, 200, {
    apiVersion: 'v1',
    translation: translationJson(translation.manifest),
    verse: {
      ...verseJson(CANONICAL_VERSIFICATION, verse, translation, includeText),
      reference: formatVerseRef(ref, enBooks),
      outgoingCount: datasets.crossReferences.index.outgoingCount(verse),
      incomingCount: datasets.crossReferences.index.incomingCount(verse),
    },
  });
}

function handleLink(context: ApiContext, rest: readonly string[], res: ServerResponse): void {
  if (rest.length !== 1) {
    throw notFound('not_found', 'Expected /api/v1/links/{id}.');
  }
  const raw = rest[0] ?? '';
  const id = Number(raw);
  if (!Number.isInteger(id) || id < 0 || id >= context.datasets.crossReferences.index.linkCount) {
    throw notFound('no_such_link', `No cross-reference link with ID "${raw}".`);
  }
  sendJson(res, 200, {
    apiVersion: 'v1',
    link: linkJson(CANONICAL_VERSIFICATION, context.datasets.crossReferences.index.link(id)),
  });
}

function handleResolve(url: URL, res: ServerResponse): void {
  const query = url.searchParams.get('q')?.trim() ?? '';
  if (query === '') {
    throw badRequest('missing_query', 'The "q" parameter is required.', 'q');
  }
  const parsed = parseReference(query, CANONICAL_VERSIFICATION, enBooks);
  if (!parsed.ok) {
    throw referenceError(parsed.error);
  }
  const { book, chapter, verse } = parsed.reference;
  if (verse !== undefined) {
    const index = CANONICAL_VERSIFICATION.indexOf({ book, chapter, verse });
    if (index === undefined) {
      throw notFound('no_such_verse', `${query} is not a verse in the KJV versification.`);
    }
    sendJson(res, 200, {
      apiVersion: 'v1',
      query,
      result: {
        kind: 'verse',
        osis: toOsisId({ book, chapter, verse }),
        reference: formatVerseRef({ book, chapter, verse }, enBooks),
        verseIndex: index,
      },
    });
    return;
  }
  const range = CANONICAL_VERSIFICATION.chapterRange(book, chapter);
  if (range === undefined) {
    throw notFound('no_such_chapter', `${query} is not a chapter in the KJV versification.`);
  }
  sendJson(res, 200, {
    apiVersion: 'v1',
    query,
    result: {
      kind: 'chapter',
      osis: `${book}.${String(chapter)}`,
      reference: `${bookReferenceName(book, enBooks)} ${String(chapter)}`,
      verseCount: range.end - range.start + 1,
      chapterRange: {
        start: osisOf(CANONICAL_VERSIFICATION, range.start),
        end: osisOf(CANONICAL_VERSIFICATION, range.end),
      },
    },
  });
}

function handleSearch(context: ApiContext, url: URL, res: ServerResponse): void {
  const query = url.searchParams.get('q')?.trim() ?? '';
  if (query === '') {
    throw badRequest('missing_query', 'The "q" parameter is required.', 'q');
  }
  const { config, datasets } = context;
  const translationId = parseTranslation(
    url.searchParams.get('translation'),
    config.defaultTranslation,
    datasets.translations,
  );
  const includeText = parseBoolean(url.searchParams.get('includeText'), true, 'includeText');
  const limit = parseInteger(url.searchParams.get('limit'), 20, 'limit', 1, 100);
  const translation = translationOf(datasets, translationId);
  const found = translation.search(query, limit);
  sendJson(res, 200, {
    apiVersion: 'v1',
    query,
    translation: translationJson(translation.manifest),
    totalCount: found.totalCount,
    returned: found.verses.length,
    verses: found.verses.map((verse) =>
      verseJson(CANONICAL_VERSIFICATION, verse, translation, includeText),
    ),
  });
}

function handleBooks(rest: readonly string[], res: ServerResponse): void {
  if (rest.length === 0) {
    sendJson(res, 200, {
      apiVersion: 'v1',
      books: BOOKS.map((book) => ({
        ...bookJson(book),
        chapters: CANONICAL_VERSIFICATION.chapterCountOf(book.id),
        ...bookRangeJson(CANONICAL_VERSIFICATION, book.id),
      })),
    });
    return;
  }

  const book = bookFromSegment(rest[0]);
  if (rest.length === 1) {
    const chapters = Array.from(
      { length: CANONICAL_VERSIFICATION.chapterCountOf(book.id) },
      (_, offset) => chapterJson(book, offset + 1, false),
    );
    sendJson(res, 200, {
      apiVersion: 'v1',
      book: {
        ...bookJson(book),
        ...bookRangeJson(CANONICAL_VERSIFICATION, book.id),
        chapters,
      },
    });
    return;
  }

  if (rest[1] !== 'chapters') {
    throw notFound('not_found', `No such book endpoint: ${rest.join('/')}.`);
  }
  if (rest.length === 2) {
    sendJson(res, 200, {
      apiVersion: 'v1',
      book: book.id,
      chapters: Array.from(
        { length: CANONICAL_VERSIFICATION.chapterCountOf(book.id) },
        (_, offset) => chapterJson(book, offset + 1, false),
      ),
    });
    return;
  }
  if (rest.length !== 3) {
    throw notFound('not_found', 'Expected /api/v1/books/{book}/chapters/{chapter}.');
  }
  const chapter = parseInteger(rest[2] ?? '', 0, 'chapter', 1, 1_000);
  sendJson(res, 200, {
    apiVersion: 'v1',
    chapter: chapterJson(book, chapter, true),
  });
}

function handleStats(context: ApiContext, rest: readonly string[], res: ServerResponse): void {
  requireNoRest(rest);
  sendJson(res, 200, {
    apiVersion: 'v1',
    dataset: datasetJson(context.datasets.crossReferences.file),
    stats: context.datasets.stats,
  });
}

function handleRequest(
  context: ApiContext,
  segments: readonly string[],
  url: URL,
  res: ServerResponse,
): void {
  const [resource, ...rest] = segments;
  switch (resource) {
    case undefined:
      throw notFound('not_found', 'No API resource was named.');
    case 'meta':
      requireNoRest(rest);
      handleMeta(context, res);
      return;
    case 'cross-references':
      if (rest[0] === 'path') {
        if (rest.length !== 1) {
          throw notFound(
            'not_found',
            'Expected /api/v1/cross-references/path?from={osis}&to={osis}.',
          );
        }
        handleCrossReferencePath(context, url, res);
        return;
      }
      handleCrossReferences(context, rest, url, res);
      return;
    case 'verses':
      handleVerse(context, rest, url, res);
      return;
    case 'links':
      handleLink(context, rest, res);
      return;
    case 'reference':
      if (rest[0] !== 'resolve' || rest.length !== 1) {
        throw notFound('not_found', 'Expected /api/v1/reference/resolve?q={reference}.');
      }
      handleResolve(url, res);
      return;
    case 'search':
      requireNoRest(rest);
      handleSearch(context, url, res);
      return;
    case 'books':
      handleBooks(rest, res);
      return;
    case 'stats':
      handleStats(context, rest, res);
      return;
    default:
      throw notFound('not_found', `No such API endpoint: ${segments.join('/')}.`);
  }
}

export function createApiHandler(context: ApiContext, web: StaticHandler | null = null) {
  return (req: IncomingMessage, res: ServerResponse): void => {
    const started = Date.now();
    let keyName: string | null = null;
    try {
      applyCommonHeaders(res);
      applyCors(res, context.config);

      if (req.method === 'OPTIONS') {
        res.statusCode = 204;
        res.end();
        return;
      }

      const url = new URL(req.url ?? '/', 'http://localhost');
      if (url.pathname === '/healthz' || url.pathname === '/healthz/') {
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          throw methodNotAllowed();
        }
        sendJson(res, 200, {
          status: 'ok',
          verses: CANONICAL_VERSIFICATION.verseCount,
          links: context.datasets.crossReferences.index.linkCount,
          web: web === null ? 'disabled' : 'enabled',
          api: context.keys.length === 0 ? 'disabled' : 'enabled',
        });
        return;
      }

      const segments = pathSegments(url.pathname);
      if (segments[0] !== 'api') {
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          throw methodNotAllowed();
        }
        if (web?.(req, res, url)) {
          return;
        }
        throw notFound('not_found', 'Not found.');
      }

      if (req.method !== 'GET') {
        throw methodNotAllowed();
      }
      if (segments[1] !== 'v1') {
        throw notFound('not_found', 'The API lives under /api/v1.');
      }
      if (context.keys.length === 0) {
        throw serviceUnavailable(
          'api_disabled',
          'The API is disabled because no API keys are configured.',
        );
      }

      const presented = keyFromHeaders(req.headers);
      const apiKey = authenticate(context.keys, presented);
      if (apiKey === null) {
        throw unauthorized();
      }
      keyName = apiKey.name;

      const limit = context.limiter.take(apiKey.name);
      res.setHeader('X-RateLimit-Limit', String(context.config.rateLimitPerMinute));
      res.setHeader('X-RateLimit-Remaining', String(limit.remaining));
      if (!limit.allowed) {
        throw tooManyRequests(limit.retryAfterSeconds);
      }

      handleRequest(context, segments.slice(2), url, res);
    } catch (error) {
      sendError(res, error);
    } finally {
      process.stdout.write(
        `${JSON.stringify({
          method: req.method,
          path: (req.url ?? '').split('?')[0],
          status: res.statusCode,
          ms: Date.now() - started,
          key: keyName,
        })}\n`,
      );
    }
  };
}
