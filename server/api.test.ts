import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, request as httpRequest, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { CrossReferencesFile } from '../src/core/datasets/formats.ts';
import { CANONICAL_VERSIFICATION } from '../src/core/bible/versification.ts';
import { CrossReferenceIndex } from '../src/cross-references/cross-reference-index.ts';
import { computeCrossReferenceStats } from '../src/features/debug/stats/cross-reference-stats.ts';
import { getTranslationManifest } from '../src/translations/registry.ts';
import { Translation } from '../src/translations/translation.ts';
import {
  createCrossReferenceColumns,
  createTranslationFile,
  PROVENANCE,
  verseIndex,
} from '../src/test-utils/fixtures.ts';
import { createApiHandler } from './api.ts';
import { parseApiKeys } from './auth.ts';
import { loadConfig } from './config.ts';
import type { ApiDatasets } from './datasets.ts';
import { RateLimiter } from './rate-limit.ts';
import { createStaticHandler } from './static.ts';

const ROOT = verseIndex('John', 3, 16);
const ROM_5_8 = verseIndex('Rom', 5, 8);
const GEN_1_1 = verseIndex('Gen', 1, 1);
const GEN_1_2 = verseIndex('Gen', 1, 2);
const GEN_1_3 = verseIndex('Gen', 1, 3);
const EPH_2_8 = verseIndex('Eph', 2, 8);
const REV_22_21 = verseIndex('Rev', 22, 21);

const links = createCrossReferenceColumns([
  { from: ROOT, to: ROM_5_8, votes: 100 },
  { from: ROOT, to: GEN_1_1, toEnd: GEN_1_3, votes: 200 },
  { from: ROM_5_8, to: EPH_2_8, votes: 80 },
  { from: EPH_2_8, to: ROOT, votes: 10 },
  { from: REV_22_21, to: ROOT, votes: 70 },
]);

const crossReferencesFile: CrossReferencesFile = {
  format: 'cross-references',
  schemaVersion: 1,
  versification: 'kjv',
  provenance: PROVENANCE,
  notices: [],
  sourceId: 'openbible',
  sourceRowCount: 5,
  license: { name: 'CC BY 4.0', url: 'https://creativecommons.org/licenses/by/4.0/' },
  attribution: 'Cross-reference data: OpenBible.info (CC BY 4.0).',
  links,
};

const index = new CrossReferenceIndex(links, CANONICAL_VERSIFICATION.verseCount);
const kjv = new Translation(
  getTranslationManifest('kjv'),
  CANONICAL_VERSIFICATION,
  createTranslationFile(),
);

const datasets: ApiDatasets = {
  crossReferences: { file: crossReferencesFile, index },
  translations: new Map([['kjv', kjv]]),
  stats: computeCrossReferenceStats(index, CANONICAL_VERSIFICATION),
};

const config = loadConfig({
  DEFAULT_TRANSLATION: 'kjv',
  MAX_DEPTH: '2',
  MAX_NODES: '100',
  MAX_NODES_HARD: '10000',
  DEFAULT_PATTERN: 'vote_greedy',
  DEFAULT_MIN_VOTES: '4',
  RATE_LIMIT_PER_MINUTE: '600',
  RATE_LIMIT_BURST: '100',
});

const keys = parseApiKeys('test:secret\nsecond:other');

let server: Server;
let basePort = 0;

function request(
  path: string,
  headers: Record<string, string> = {},
): Promise<{
  status: number;
  body: unknown;
  headers: Record<string, string | string[] | undefined>;
}> {
  return new Promise((resolve, reject) => {
    const request = httpRequest(
      {
        host: '127.0.0.1',
        port: basePort,
        path,
        method: 'GET',
        headers,
      },
      (response) => {
        let text = '';
        response.setEncoding('utf8');
        response.on('data', (chunk: string) => {
          text += chunk;
        });
        response.on('end', () => {
          resolve({
            status: response.statusCode ?? 0,
            body: text === '' ? null : (JSON.parse(text) as unknown),
            headers: response.headers,
          });
        });
      },
    );
    request.on('error', reject);
    request.end();
  });
}

function get(path: string, headers: Record<string, string> = {}): ReturnType<typeof request> {
  return request(path, { 'x-api-key': 'secret', ...headers });
}

/** A plain text response from a particular port, for the second server this suite starts. */
function textFrom(port: number, path: string): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const outgoing = httpRequest({ host: '127.0.0.1', port, path, method: 'GET' }, (response) => {
      let text = '';
      response.setEncoding('utf8');
      response.on('data', (chunk: string) => {
        text += chunk;
      });
      response.on('end', () => {
        resolve({ status: response.statusCode ?? 0, text });
      });
    });
    outgoing.on('error', reject);
    outgoing.end();
  });
}

beforeAll(async () => {
  vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  const handler = createApiHandler({
    config,
    datasets,
    keys,
    limiter: new RateLimiter(config.rateLimitPerMinute, config.rateLimitBurst),
  });
  server = createServer((incoming, outgoing) => {
    handler(incoming, outgoing);
  });
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (address === null || typeof address === 'string') {
    throw new Error('The test server has no TCP address.');
  }
  basePort = address.port;
});

afterAll(async () => {
  await new Promise<void>((resolve) => {
    server.close(() => {
      resolve();
    });
  });
  vi.restoreAllMocks();
});

describe('authentication and routing', () => {
  it('serves health without a key', async () => {
    const response = await request('/healthz');
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ status: 'ok' });
  });

  it('rejects a missing or wrong key', async () => {
    expect((await request('/api/v1/meta')).status).toBe(401);
    expect((await request('/api/v1/meta', { 'x-api-key': 'wrong' })).status).toBe(401);
    expect((await request('/api/v1/meta', { authorization: 'Bearer secret' })).status).toBe(200);
  });

  it('rejects unknown routes and non-GET methods', async () => {
    expect((await get('/api/v1/nope')).status).toBe(404);
    const post = await new Promise<number>((resolve, reject) => {
      const outgoing = httpRequest(
        {
          host: '127.0.0.1',
          port: basePort,
          path: '/api/v1/meta',
          method: 'POST',
          headers: { 'x-api-key': 'secret' },
        },
        (response) => {
          response.resume();
          resolve(response.statusCode ?? 0);
        },
      );
      outgoing.on('error', reject);
      outgoing.end();
    });
    expect(post).toBe(405);
  });

  it('does not add CORS headers unless an origin is configured', async () => {
    const response = await request('/api/v1/meta', { origin: 'https://example.org' });
    expect(response.status).toBe(401);
    // The default test config has no CORS origin, so no header is expected.
    expect(response.headers['access-control-allow-origin']).toBeUndefined();
  });
});

describe('web UI without API keys', () => {
  it('serves the site and disables the API', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'web-ui-'));
    await writeFile(join(directory, 'index.html'), '<html>ui</html>');
    const handler = createApiHandler(
      {
        config,
        datasets,
        keys: [],
        limiter: new RateLimiter(config.rateLimitPerMinute, config.rateLimitBurst),
      },
      createStaticHandler(directory, config.siteOrigin),
    );
    const local = createServer((incoming, outgoing) => {
      handler(incoming, outgoing);
    });
    await new Promise<void>((resolve) => {
      local.listen(0, '127.0.0.1', resolve);
    });
    const address = local.address();
    if (address === null || typeof address === 'string') {
      throw new Error('The test server has no TCP address.');
    }
    try {
      const ui = await textFrom(address.port, '/');
      expect(ui.status).toBe(200);
      expect(ui.text).toBe('<html>ui</html>');

      const api = await textFrom(address.port, '/api/v1/meta');
      expect(api.status).toBe(503);
      expect(JSON.parse(api.text) as unknown).toMatchObject({
        error: { code: 'api_disabled' },
      });

      const health = await textFrom(address.port, '/healthz');
      expect(JSON.parse(health.text) as unknown).toMatchObject({
        web: 'enabled',
        api: 'disabled',
      });
    } finally {
      await new Promise<void>((resolve) => {
        local.close(() => {
          resolve();
        });
      });
      await rm(directory, { recursive: true, force: true });
    }
  });
});

describe('cross-references', () => {
  it('returns vote-greedy references and KJV text by default', async () => {
    const response = await get('/api/v1/cross-references/John.3.16');
    expect(response.status).toBe(200);
    const body = response.body as {
      root: { osis: string; text: string };
      params: { pattern: string; translation: string; maxNodes: number };
      levels: { depth: number; verses: { verseIndex: number }[] }[];
      truncated: boolean;
    };
    expect(body.root.osis).toBe('John.3.16');
    expect(body.root.text).toBe(`Verse number ${String(ROOT)}.`);
    expect(body.params).toMatchObject({
      pattern: 'VOTE_GREEDY',
      translation: 'kjv',
      maxNodes: 100,
    });
    expect(body.levels[0]?.verses.map((verse) => verse.verseIndex)).toEqual([
      GEN_1_1,
      GEN_1_2,
      GEN_1_3,
      ROM_5_8,
    ]);
    expect(body.truncated).toBe(false);
  });

  it('stops at maxNodes even in the middle of level 1', async () => {
    const response = await get('/api/v1/cross-references/John.3.16?maxNodes=2');
    expect(response.status).toBe(200);
    const body = response.body as {
      levels: { verses: { verseIndex: number }[] }[];
      truncated: boolean;
      truncatedAtDepth: number | null;
      stats: { returnedVerses: number };
    };
    expect(body.levels[0]?.verses.map((verse) => verse.verseIndex)).toEqual([GEN_1_1, GEN_1_2]);
    expect(body.truncated).toBe(true);
    expect(body.truncatedAtDepth).toBe(1);
    expect(body.stats.returnedVerses).toBe(2);
  });

  it('walks two levels when the budget allows it', async () => {
    const response = await get(
      '/api/v1/cross-references/John.3.16?depth=2&maxNodes=100&minVotes=4',
    );
    const body = response.body as {
      levels: { depth: number; verses: { verseIndex: number }[] }[];
    };
    expect(body.levels[1]?.verses.some((verse) => verse.verseIndex === EPH_2_8)).toBe(true);
  });

  it('makes random traversal reproducible with a seed', async () => {
    const first = await get(
      '/api/v1/cross-references/John.3.16?pattern=random&seed=42&maxNodes=100',
    );
    const second = await get(
      '/api/v1/cross-references/John.3.16?pattern=random&seed=42&maxNodes=100',
    );
    const firstBody = first.body as {
      levels: unknown;
      links: unknown;
      randomSeed: number;
      stats: { elapsedMs: number };
    };
    const secondBody = second.body as {
      levels: unknown;
      links: unknown;
      randomSeed: number;
      stats: { elapsedMs: number };
    };
    expect(firstBody.levels).toEqual(secondBody.levels);
    expect(firstBody.links).toEqual(secondBody.links);
    expect(firstBody.randomSeed).toBe(42);
  });

  it('accepts minVotes=all and includeText=false', async () => {
    const response = await get('/api/v1/cross-references/John.3.16?minVotes=all&includeText=false');
    const body = response.body as {
      root: { text?: string };
      levels: { verses: { text?: string }[] }[];
    };
    expect(body.root.text).toBeUndefined();
    expect(body.levels[0]?.verses[0]?.text).toBeUndefined();
  });

  it('rejects an unsupported depth, pattern or translation', async () => {
    expect((await get('/api/v1/cross-references/John.3.16?depth=3')).status).toBe(400);
    expect((await get('/api/v1/cross-references/John.3.16?pattern=sideways')).status).toBe(400);
    expect((await get('/api/v1/cross-references/John.3.16?translation=bsb')).status).toBe(400);
  });
});

describe('lookup endpoints', () => {
  it('returns verse metadata and text', async () => {
    const response = await get('/api/v1/verses/John.3.16');
    const body = response.body as {
      verse: { osis: string; outgoingCount: number; incomingCount: number; text: string };
    };
    expect(body.verse.osis).toBe('John.3.16');
    expect(body.verse.outgoingCount).toBe(2);
    expect(body.verse.incomingCount).toBe(2);
    expect(body.verse.text).toBe(`Verse number ${String(ROOT)}.`);
  });

  it('returns one link by ID', async () => {
    const response = await get('/api/v1/links/0');
    expect(response.status).toBe(200);
    expect((response.body as { link: { from: string } }).link.from).toBe('John.3.16');
    expect((await get('/api/v1/links/9999')).status).toBe(404);
  });

  it('resolves a human reference', async () => {
    const response = await get('/api/v1/reference/resolve?q=John+3%3A16');
    expect(response.body).toMatchObject({
      result: { kind: 'verse', osis: 'John.3.16', verseIndex: ROOT },
    });
    const chapter = await get('/api/v1/reference/resolve?q=John+3');
    expect(chapter.body).toMatchObject({ result: { kind: 'chapter', osis: 'John.3' } });
  });

  it('searches text with a limit', async () => {
    const response = await get('/api/v1/search?q=Verse&limit=2');
    const body = response.body as { totalCount: number; returned: number; verses: unknown[] };
    expect(body.totalCount).toBe(CANONICAL_VERSIFICATION.verseCount);
    expect(body.returned).toBe(2);
    expect(body.verses).toHaveLength(2);
  });

  it('lists books and chapters', async () => {
    const books = await get('/api/v1/books');
    expect((books.body as { books: unknown[] }).books).toHaveLength(66);

    const john = await get('/api/v1/books/John');
    expect((john.body as { book: { id: string; chapters: unknown[] } }).book.id).toBe('John');

    const chapter = await get('/api/v1/books/John/chapters/3');
    expect((chapter.body as { chapter: { verseCount: number } }).chapter.verseCount).toBe(36);

    expect((await get('/api/v1/books/Nope')).status).toBe(404);
    expect((await get('/api/v1/books/John/chapters/999')).status).toBe(404);
  });

  it('serves the precomputed statistics', async () => {
    const response = await get('/api/v1/stats');
    expect(response.body).toMatchObject({ stats: { linkCount: 5 } });
  });
});

describe('shortest path', () => {
  it('returns the verses and the link between them', async () => {
    const response = await get('/api/v1/cross-references/path?from=John.3.16&to=Rom.5.8');
    expect(response.status).toBe(200);
    const body = response.body as {
      found: boolean;
      hops: number;
      query: { from: { osis: string }; to: { osis: string } };
      verses: { osis: string; text?: string }[];
      links: { id: number; from: string; target: string; votes: number; step: number }[];
      params: { direction: string; maxDepth: number };
      stats: { visitedVerses: number; elapsedMs: number };
    };
    expect(body.found).toBe(true);
    expect(body.hops).toBe(1);
    expect(body.query).toMatchObject({
      from: { osis: 'John.3.16' },
      to: { osis: 'Rom.5.8' },
    });
    expect(body.verses.map((verse) => verse.osis)).toEqual(['John.3.16', 'Rom.5.8']);
    expect(body.verses[1]?.text).toBe(`Verse number ${String(ROM_5_8)}.`);
    expect(body.links).toHaveLength(1);
    expect(body.links[0]).toMatchObject({
      from: 'John.3.16',
      target: 'Rom.5.8',
      votes: 100,
      step: 0,
    });
    expect(body.params).toMatchObject({ direction: 'both', maxDepth: 6 });
    expect(body.stats.visitedVerses).toBeGreaterThan(1);
  });

  it('follows a link backwards when the directions are both ways', async () => {
    const response = await get('/api/v1/cross-references/path?from=John.3.16&to=Rev.22.21');
    const body = response.body as { hops: number; links: { direction: string }[] };
    expect(body.hops).toBe(1);
    expect(body.links[0]?.direction).toBe('incoming');
  });

  it('cannot follow a link backwards in a directed path', async () => {
    const response = await get(
      '/api/v1/cross-references/path?from=John.3.16&to=Rev.22.21&direction=outgoing&maxDepth=1',
    );
    expect(response.status).toBe(200);
    const body = response.body as {
      found: boolean;
      hops: number | null;
      verses: unknown[];
      links: unknown[];
      message: string;
    };
    expect(body.found).toBe(false);
    expect(body.hops).toBeNull();
    expect(body.verses).toEqual([]);
    expect(body.links).toEqual([]);
    expect(body.message).toBe('No path within 1 link between John 3:16 and Revelation 22:21.');
  });

  it('returns a zero-hop path for the same verse', async () => {
    const response = await get('/api/v1/cross-references/path?from=John.3.16&to=John.3.16');
    expect(response.body).toMatchObject({
      found: true,
      hops: 0,
      links: [],
      verses: [{ osis: 'John.3.16' }],
    });
  });

  it('honours maxDepth', async () => {
    const response = await get(
      '/api/v1/cross-references/path?from=John.3.16&to=Eph.2.8&maxDepth=0',
    );
    expect(response.body).toMatchObject({ found: false, hops: null });
  });

  it('drops verse text when asked to', async () => {
    const response = await get(
      '/api/v1/cross-references/path?from=John.3.16&to=Rom.5.8&includeText=false',
    );
    const body = response.body as { verses: { text?: string }[] };
    expect(body.verses).toHaveLength(2);
    expect(body.verses[0]?.text).toBeUndefined();
  });

  it('rejects a direction a path cannot take', async () => {
    const response = await get(
      '/api/v1/cross-references/path?from=John.3.16&to=Rom.5.8&direction=incoming',
    );
    expect(response.status).toBe(400);
    expect(response.body).toMatchObject({ error: { code: 'invalid_direction' } });
  });

  it('rejects a depth beyond the hard ceiling', async () => {
    const response = await get(
      '/api/v1/cross-references/path?from=John.3.16&to=Rom.5.8&maxDepth=13',
    );
    expect(response.status).toBe(400);
    expect(response.body).toMatchObject({
      error: { code: 'invalid_parameter', param: 'maxDepth' },
    });
  });

  it('names the faulty endpoint parameter', async () => {
    const response = await get('/api/v1/cross-references/path?from=Nope&to=Rom.5.8');
    expect(response.status).toBe(400);
    expect(response.body).toMatchObject({ error: { code: 'invalid_reference', param: 'from' } });

    const unknown = await get('/api/v1/cross-references/path?from=John.99.1&to=Rom.5.8');
    expect(unknown.status).toBe(404);
    expect(unknown.body).toMatchObject({ error: { code: 'no_such_verse' } });
  });

  it('lists the path endpoint in the metadata', async () => {
    const response = await get('/api/v1/meta');
    const body = response.body as { endpoints: string[] };
    expect(body.endpoints).toContain('GET /api/v1/cross-references/path?from={osis}&to={osis}');
  });
});
