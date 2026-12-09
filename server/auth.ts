import { timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { IncomingHttpHeaders } from 'node:http';

export interface ApiKey {
  readonly name: string;
  readonly key: string;
}

/** Parses `name:key` lines, one per key. A bare key gets a generated name. */
export function parseApiKeys(text: string): ApiKey[] {
  const keys: ApiKey[] = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === '' || line.startsWith('#')) {
      continue;
    }
    const separator = line.indexOf(':');
    const name = separator === -1 ? `key-${String(keys.length + 1)}` : line.slice(0, separator);
    const key = separator === -1 ? line : line.slice(separator + 1);
    if (key.trim() === '') {
      continue;
    }
    keys.push({ name: name.trim() || `key-${String(keys.length + 1)}`, key: key.trim() });
  }
  return keys;
}

/** Whether a failed read means the file simply is not there. */
function isMissing(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { readonly code?: unknown }).code === 'ENOENT'
  );
}

/**
 * The configured keys, or none.
 *
 * A missing key file is not a startup failure: the web UI needs no key, and the API refuses
 * requests until one is configured. A file that exists but cannot be read for another reason
 * still fails, so a permissions problem is not mistaken for "no keys".
 */
export async function loadApiKeys(file: string | null, inline: string | null): Promise<ApiKey[]> {
  if (file !== null) {
    try {
      return parseApiKeys(await readFile(file, 'utf8'));
    } catch (error) {
      if (!isMissing(error)) {
        throw error;
      }
    }
  }
  if (inline !== null) {
    return parseApiKeys(inline.split(',').join('\n'));
  }
  return [];
}

function headerValue(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

/** Reads a key from `X-API-Key` or `Authorization: Bearer`. */
export function keyFromHeaders(headers: IncomingHttpHeaders): string | undefined {
  const direct = headerValue(headers['x-api-key'])?.trim();
  if (direct !== undefined && direct !== '') {
    return direct;
  }
  const authorization = headerValue(headers.authorization)?.trim();
  if (authorization === undefined) {
    return undefined;
  }
  const match = /^Bearer\s+(.+)$/iu.exec(authorization);
  return match?.[1]?.trim();
}

/** Compares a presented key against every configured key in constant time. */
export function authenticate(
  keys: readonly ApiKey[],
  presented: string | undefined,
): ApiKey | null {
  if (presented === undefined || presented === '') {
    return null;
  }
  const candidate = Buffer.from(presented, 'utf8');
  for (const apiKey of keys) {
    const expected = Buffer.from(apiKey.key, 'utf8');
    if (candidate.length === expected.length && timingSafeEqual(candidate, expected)) {
      return apiKey;
    }
  }
  return null;
}
