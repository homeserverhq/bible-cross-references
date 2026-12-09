import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { authenticate, keyFromHeaders, loadApiKeys, parseApiKeys } from './auth.ts';

describe('parseApiKeys', () => {
  it('reads named keys, bare keys and comments', () => {
    expect(parseApiKeys('# comment\nweb:secret\n\nsecond:other')).toEqual([
      { name: 'web', key: 'secret' },
      { name: 'second', key: 'other' },
    ]);
    expect(parseApiKeys('bare')).toEqual([{ name: 'key-1', key: 'bare' }]);
  });

  it('skips empty keys and supplies a name for a missing one', () => {
    expect(parseApiKeys(':missing\nname:\nname:key')).toEqual([
      { name: 'key-1', key: 'missing' },
      { name: 'name', key: 'key' },
    ]);
  });
});

describe('loadApiKeys', () => {
  it('uses the inline fallback when no file is given', async () => {
    expect(await loadApiKeys(null, 'web:one,second:two')).toEqual([
      { name: 'web', key: 'one' },
      { name: 'second', key: 'two' },
    ]);
    expect(await loadApiKeys(null, null)).toEqual([]);
  });

  it('treats a missing key file as no keys, and still reads the inline fallback', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'api-keys-'));
    try {
      const missing = join(directory, 'missing');
      expect(await loadApiKeys(missing, null)).toEqual([]);
      expect(await loadApiKeys(missing, 'web:one')).toEqual([{ name: 'web', key: 'one' }]);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});

describe('keyFromHeaders', () => {
  it('reads X-API-Key and Authorization: Bearer', () => {
    expect(keyFromHeaders({ 'x-api-key': 'secret' })).toBe('secret');
    expect(keyFromHeaders({ authorization: 'Bearer secret' })).toBe('secret');
    expect(keyFromHeaders({ authorization: 'Basic secret' })).toBeUndefined();
    expect(keyFromHeaders({ 'x-api-key': ['first', 'second'] })).toBe('first');
  });
});

describe('authenticate', () => {
  const keys = parseApiKeys('web:secret\nsecond:other');

  it('returns the matching key', () => {
    expect(authenticate(keys, 'secret')?.name).toBe('web');
    expect(authenticate(keys, 'other')?.name).toBe('second');
  });

  it('rejects an empty, wrong-length or wrong key', () => {
    expect(authenticate(keys, undefined)).toBeNull();
    expect(authenticate(keys, '')).toBeNull();
    expect(authenticate(keys, 'sec')).toBeNull();
    expect(authenticate(keys, 'wrong!')).toBeNull();
  });
});
