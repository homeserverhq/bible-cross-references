import { createHash } from 'node:crypto';
import { createReadStream, readFileSync, realpathSync, statSync, type Stats } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { extname, relative as relativePath, resolve, sep } from 'node:path';
import { Readable } from 'node:stream';
import { createGzip } from 'node:zlib';
import { SITE_ORIGIN_PLACEHOLDER } from '../src/core/site-origin.ts';
import { methodNotAllowed } from './errors.ts';

/** Serves the built site; `false` means "not a file here", so the API can answer instead. */
export type StaticHandler = (
  request: IncomingMessage,
  response: ServerResponse,
  url: URL,
) => boolean;

const MIME_TYPES = new Map<string, string>([
  ['.html', 'text/html; charset=utf-8'],
  ['.js', 'text/javascript; charset=utf-8'],
  ['.mjs', 'text/javascript; charset=utf-8'],
  ['.css', 'text/css; charset=utf-8'],
  ['.json', 'application/json; charset=utf-8'],
  ['.webmanifest', 'application/manifest+json; charset=utf-8'],
  ['.xml', 'application/xml; charset=utf-8'],
  ['.txt', 'text/plain; charset=utf-8'],
  ['.svg', 'image/svg+xml'],
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.ico', 'image/x-icon'],
  ['.woff', 'font/woff'],
  ['.woff2', 'font/woff2'],
  ['.map', 'application/json; charset=utf-8'],
  ['.wasm', 'application/wasm'],
]);

/** Types that compress well and are worth the CPU. Already-compressed images are not here. */
const COMPRESSIBLE_EXTENSIONS = new Set([
  '.html',
  '.js',
  '.mjs',
  '.css',
  '.json',
  '.webmanifest',
  '.xml',
  '.txt',
  '.svg',
]);

const GZIP_MIN_BYTES = 1_024;

interface FoundFile {
  readonly path: string;
  readonly stat: Stats;
}

function statOf(path: string): FoundFile | null {
  try {
    return { path, stat: statSync(path) };
  } catch {
    return null;
  }
}

/** The real path, but only when it is still inside the site root. Defeats symlink escapes. */
function insideRoot(root: string, path: string): string | null {
  let real: string;
  try {
    real = realpathSync(path);
  } catch {
    return null;
  }
  if (real !== root && !real.startsWith(`${root}${sep}`)) {
    return null;
  }
  return real;
}

function contentTypeOf(extension: string): string {
  return MIME_TYPES.get(extension) ?? 'application/octet-stream';
}

function cacheControlOf(relativeFile: string): string {
  if (relativeFile.startsWith('assets/')) {
    return 'public, max-age=31536000, immutable';
  }
  if (
    relativeFile === 'sw.js' ||
    relativeFile.endsWith('.html') ||
    relativeFile.endsWith('.webmanifest')
  ) {
    return 'no-cache';
  }
  return 'public, max-age=0, must-revalidate';
}

/**
 * Whether the server substitutes the runtime origin into this file.
 *
 * Only the documents that carry absolute URLs. Bundled assets are content-hashed and cached
 * forever, so rewriting them would break the hash they are named after; the app builds share
 * links from `window.location` instead, so they contain no origin to rewrite.
 */
function carriesOriginPlaceholder(relativeFile: string): boolean {
  return (
    relativeFile.endsWith('.html') ||
    relativeFile === 'sitemap.xml' ||
    relativeFile === 'robots.txt'
  );
}

function acceptsGzip(value: string | string[] | undefined): boolean {
  const header = Array.isArray(value) ? value.join(',') : value;
  if (header === undefined || !/\bgzip\b/iu.test(header)) {
    return false;
  }
  return !/\bgzip\s*;\s*q=0(?:\.0+)?/iu.test(header);
}

function matchesEtag(value: string | string[] | undefined, etag: string): boolean {
  if (value === undefined) {
    return false;
  }
  const headers = Array.isArray(value) ? value : [value];
  return headers.some((header) =>
    header.split(',').some((token) => {
      const trimmed = token.trim();
      return trimmed === '*' || trimmed === etag;
    }),
  );
}

function redirectToDirectory(url: URL, response: ServerResponse): void {
  response.statusCode = 301;
  response.setHeader('Location', `${url.pathname}/${url.search}`);
  response.end();
}

function serveFile(
  request: IncomingMessage,
  response: ServerResponse,
  root: string,
  siteOrigin: string,
  originTag: string,
  url: URL,
): boolean {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    throw methodNotAllowed();
  }

  let pathname: string;
  try {
    pathname = decodeURIComponent(url.pathname);
  } catch {
    return false;
  }
  // Backslashes are path separators on Windows and ordinary characters on the Linux image. A
  // null byte stops a path at the syscall boundary. Neither is a file this build writes.
  if (pathname.includes('\0') || pathname.includes('\\')) {
    return false;
  }

  const requested = pathname.replace(/^\/+/, '');
  const segments = requested === '' ? [] : requested.split('/');
  if (segments.some((segment) => segment.startsWith('.'))) {
    return false;
  }

  const candidate = resolve(root, requested);
  if (candidate !== root && !candidate.startsWith(`${root}${sep}`)) {
    return false;
  }
  let realFile = insideRoot(root, candidate);
  if (realFile === null) {
    return false;
  }
  let found = statOf(realFile);
  if (found === null) {
    return false;
  }

  if (found.stat.isDirectory()) {
    if (!pathname.endsWith('/')) {
      redirectToDirectory(url, response);
      return true;
    }
    realFile = insideRoot(root, resolve(realFile, 'index.html'));
    if (realFile === null) {
      return false;
    }
    found = statOf(realFile);
    if (!found?.stat.isFile()) {
      return false;
    }
  }
  if (!found.stat.isFile()) {
    return false;
  }

  const relativeFile = relativePath(root, realFile).split(sep).join('/');
  const extension = extname(relativeFile).toLowerCase();
  const rewrite = carriesOriginPlaceholder(relativeFile);
  const compressed =
    acceptsGzip(request.headers['accept-encoding']) &&
    COMPRESSIBLE_EXTENSIONS.has(extension) &&
    found.stat.size >= GZIP_MIN_BYTES;

  const stamp = `${found.stat.size.toString(16)}-${Math.floor(found.stat.mtimeMs).toString(16)}`;
  const etag = rewrite ? `W/"${stamp}-${originTag}"` : `W/"${stamp}"`;

  response.setHeader('X-Content-Type-Options', 'nosniff');
  response.setHeader('ETag', etag);
  response.setHeader('Last-Modified', found.stat.mtime.toUTCString());
  response.setHeader('Cache-Control', cacheControlOf(relativeFile));
  if (compressed) {
    response.appendHeader('Vary', 'Accept-Encoding');
  }

  if (matchesEtag(request.headers['if-none-match'], etag)) {
    response.statusCode = 304;
    response.end();
    return true;
  }

  let body: Buffer | null = null;
  if (rewrite) {
    body = Buffer.from(
      readFileSync(realFile, 'utf8').replaceAll(SITE_ORIGIN_PLACEHOLDER, siteOrigin),
      'utf8',
    );
  }
  const length = body?.byteLength ?? found.stat.size;

  response.statusCode = 200;
  response.setHeader('Content-Type', contentTypeOf(extension));
  if (compressed) {
    response.setHeader('Content-Encoding', 'gzip');
  } else {
    response.setHeader('Content-Length', String(length));
  }

  if (request.method === 'HEAD') {
    response.end();
    return true;
  }

  const source = body === null ? createReadStream(realFile) : Readable.from([body]);
  source.on('error', (error: Error) => {
    response.destroy(error);
  });
  if (compressed) {
    const gzip = createGzip();
    gzip.on('error', (error: Error) => {
      response.destroy(error);
    });
    source.pipe(gzip).pipe(response);
  } else {
    source.pipe(response);
  }
  return true;
}

/**
 * The built site, or `null` when this image has none.
 *
 * The root is resolved once, so every request is checked against the real directory rather than
 * a path that a symlink could change under it.
 */
export function createStaticHandler(root: string, siteOrigin: string): StaticHandler | null {
  let realRoot: string;
  try {
    realRoot = realpathSync(root);
    if (!statSync(realRoot).isDirectory()) {
      return null;
    }
  } catch {
    return null;
  }
  const originTag = createHash('sha256').update(siteOrigin).digest('base64url').slice(0, 12);
  return (request, response, url) =>
    serveFile(request, response, realRoot, siteOrigin, originTag, url);
}
