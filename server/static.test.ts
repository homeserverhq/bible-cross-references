import { gunzipSync } from 'node:zlib';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer, request as httpRequest, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SITE_ORIGIN_PLACEHOLDER } from '../src/core/site-origin.ts';
import { sendError, sendJson } from './errors.ts';
import { createStaticHandler, type StaticHandler } from './static.ts';

const ORIGIN = 'https://bible.example.org';
const BODY = `<!doctype html><html><head><link rel="canonical" href="${SITE_ORIGIN_PLACEHOLDER}/threads/"></head><body>${'x'.repeat(2_000)}</body></html>`;
const SCRIPT = `console.log(${JSON.stringify('y'.repeat(2_000))});\n`;

let directory = '';
let outside = '';
let server: Server;
let basePort = 0;
let serve: StaticHandler;

function request(
  path: string,
  options: {
    readonly method?: string;
    readonly headers?: Record<string, string>;
  } = {},
): Promise<{
  status: number;
  body: Buffer;
  headers: Record<string, string | string[] | undefined>;
}> {
  return new Promise((resolve, reject) => {
    const outgoing = httpRequest(
      {
        host: '127.0.0.1',
        port: basePort,
        path,
        method: options.method ?? 'GET',
        headers: options.headers ?? {},
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on('data', (chunk: Buffer) => {
          chunks.push(chunk);
        });
        response.on('end', () => {
          resolve({
            status: response.statusCode ?? 0,
            body: Buffer.concat(chunks),
            headers: response.headers,
          });
        });
      },
    );
    outgoing.on('error', reject);
    outgoing.end();
  });
}

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), 'web-root-'));
  outside = await mkdtemp(join(tmpdir(), 'web-outside-'));
  await mkdir(join(directory, 'threads'), { recursive: true });
  await mkdir(join(directory, 'assets'), { recursive: true });
  await writeFile(join(directory, 'index.html'), BODY);
  await writeFile(join(directory, 'threads/index.html'), BODY);
  await writeFile(join(directory, 'assets/app.js'), SCRIPT);
  await writeFile(
    join(directory, 'sitemap.xml'),
    `<url><loc>${SITE_ORIGIN_PLACEHOLDER}/</loc></url>`,
  );
  await writeFile(join(directory, 'robots.txt'), `Sitemap: ${SITE_ORIGIN_PLACEHOLDER}/sitemap.xml`);
  await writeFile(join(directory, '.env'), 'SECRET=1');
  await writeFile(join(outside, 'secret.txt'), 'not yours');
  await symlink(join(outside, 'secret.txt'), join(directory, 'escape.txt'));

  const handler = createStaticHandler(directory, ORIGIN);
  if (handler === null) {
    throw new Error('The test site root was not created.');
  }
  serve = handler;
  server = createServer((incoming, outgoing) => {
    const url = new URL(incoming.url ?? '/', 'http://localhost');
    try {
      if (!serve(incoming, outgoing, url)) {
        sendJson(outgoing, 404, { error: { code: 'not_found' } });
      }
    } catch (error) {
      sendError(outgoing, error);
    }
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
  await rm(directory, { recursive: true, force: true });
  await rm(outside, { recursive: true, force: true });
});

describe('static files', () => {
  it('serves the index and substitutes the runtime origin', async () => {
    const response = await request('/');
    expect(response.status).toBe(200);
    expect(response.headers['content-type']).toBe('text/html; charset=utf-8');
    expect(response.headers['cache-control']).toBe('no-cache');
    expect(response.body.toString('utf8')).toContain(`${ORIGIN}/threads/`);
    expect(response.body.toString('utf8')).not.toContain(SITE_ORIGIN_PLACEHOLDER);
  });

  it('redirects a directory to its trailing-slash form', async () => {
    const redirect = await request('/threads');
    expect(redirect.status).toBe(301);
    expect(redirect.headers['location']).toBe('/threads/');

    const page = await request('/threads/');
    expect(page.status).toBe(200);
    expect(page.body.toString('utf8')).toContain(ORIGIN);
  });

  it('serves hashed assets with an immutable cache policy', async () => {
    const response = await request('/assets/app.js');
    expect(response.status).toBe(200);
    expect(response.headers['content-type']).toBe('text/javascript; charset=utf-8');
    expect(response.headers['cache-control']).toBe('public, max-age=31536000, immutable');
    expect(response.body.toString('utf8')).toBe(SCRIPT);
  });

  it('answers a matching If-None-Match with 304', async () => {
    const first = await request('/');
    const etag = first.headers['etag'];
    expect(etag).toBeTruthy();
    const second = await request('/', { headers: { 'if-none-match': String(etag) } });
    expect(second.status).toBe(304);
    expect(second.body).toHaveLength(0);
  });

  it('supports HEAD', async () => {
    const response = await request('/assets/app.js', { method: 'HEAD' });
    expect(response.status).toBe(200);
    expect(response.body).toHaveLength(0);
    expect(response.headers['content-length']).toBe(String(SCRIPT.length));
  });

  it('compresses text when the client accepts gzip', async () => {
    const response = await request('/assets/app.js', {
      headers: { 'accept-encoding': 'gzip' },
    });
    expect(response.status).toBe(200);
    expect(response.headers['content-encoding']).toBe('gzip');
    expect(response.headers['vary']).toContain('Accept-Encoding');
    expect(gunzipSync(response.body).toString('utf8')).toBe(SCRIPT);
  });

  it('rewrites sitemap.xml and robots.txt', async () => {
    const sitemap = await request('/sitemap.xml');
    expect(sitemap.body.toString('utf8')).toContain(`${ORIGIN}/`);
    expect(sitemap.body.toString('utf8')).not.toContain(SITE_ORIGIN_PLACEHOLDER);

    const robots = await request('/robots.txt');
    expect(robots.body.toString('utf8')).toContain(`${ORIGIN}/sitemap.xml`);
    expect(robots.body.toString('utf8')).not.toContain(SITE_ORIGIN_PLACEHOLDER);
  });
});

describe('static file safety', () => {
  it('refuses traversal, dotfiles and symlink escapes', async () => {
    for (const path of [
      '/../secret.txt',
      '/%2e%2e/secret.txt',
      '/%2e%2e%2fsecret.txt',
      '/..%2fsecret.txt',
      '/.env',
      '/escape.txt',
    ]) {
      expect((await request(path)).status, path).toBe(404);
    }
  });

  it('rejects methods other than GET and HEAD', async () => {
    expect((await request('/', { method: 'POST' })).status).toBe(405);
  });

  it('returns 404 for a file that is not there', async () => {
    expect((await request('/missing.txt')).status).toBe(404);
  });
});
