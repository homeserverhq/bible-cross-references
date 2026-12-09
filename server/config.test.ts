import { describe, expect, it } from 'vitest';
import { loadConfig, MAX_DEPTH } from './config.ts';

describe('loadConfig', () => {
  it('uses the documented defaults', () => {
    const config = loadConfig({});
    expect(config.port).toBe(3000);
    expect(config.host).toBe('0.0.0.0');
    expect(config.defaultTranslation).toBe('kjv');
    expect(config.maxDepth).toBe(MAX_DEPTH);
    expect(config.maxDepth).toBe(2);
    expect(config.maxNodesDefault).toBe(100);
    expect(config.maxNodesHard).toBe(10_000);
    expect(config.defaultPattern).toBe('vote_greedy');
    expect(config.defaultMinVotes).toBe(4);
    expect(config.rateLimitPerMinute).toBe(600);
    expect(config.rateLimitBurst).toBe(100);
    expect(config.siteOrigin).toBe('http://localhost:3000');
    expect(config.webDir.endsWith('/dist')).toBe(true);
  });

  it('follows PORT when SITE_ORIGIN is not set', () => {
    expect(loadConfig({ PORT: '4000' }).siteOrigin).toBe('http://localhost:4000');
  });

  it('normalizes the runtime origin and rejects a path', () => {
    expect(loadConfig({ SITE_ORIGIN: 'https://example.org/' }).siteOrigin).toBe(
      'https://example.org',
    );
    expect(() => loadConfig({ SITE_ORIGIN: 'https://example.org/base' })).toThrow('SITE_ORIGIN');
    expect(() => loadConfig({ SITE_ORIGIN: 'example.org' })).toThrow('SITE_ORIGIN');
    expect(() => loadConfig({ SITE_ORIGIN: 'ftp://example.org' })).toThrow('SITE_ORIGIN');
  });

  it('takes a web directory from WEB_DIR', () => {
    expect(loadConfig({ WEB_DIR: '/srv/site' }).webDir).toBe('/srv/site');
  });

  it('normalizes translation and pattern names', () => {
    const config = loadConfig({ DEFAULT_TRANSLATION: 'KJV', DEFAULT_PATTERN: 'VOTE_GREEDY' });
    expect(config.defaultTranslation).toBe('kjv');
    expect(config.defaultPattern).toBe('vote_greedy');
  });

  it('rejects unknown translations and patterns', () => {
    expect(() => loadConfig({ DEFAULT_TRANSLATION: 'nope' })).toThrow('DEFAULT_TRANSLATION');
    expect(() => loadConfig({ DEFAULT_PATTERN: 'sideways' })).toThrow('DEFAULT_PATTERN');
  });

  it('keeps the default budget at or below the hard ceiling', () => {
    expect(() => loadConfig({ MAX_NODES: '200', MAX_NODES_HARD: '100' })).toThrow('MAX_NODES');
    expect(loadConfig({ MAX_NODES: '20000', MAX_NODES_HARD: '30000' }).maxNodesDefault).toBe(
      20_000,
    );
  });

  it('rejects out-of-range integers', () => {
    expect(() => loadConfig({ PORT: '0' })).toThrow('PORT');
    expect(() => loadConfig({ RATE_LIMIT_BURST: '0' })).toThrow('RATE_LIMIT_BURST');
  });
});
