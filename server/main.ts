import { createServer } from 'node:http';
import { createApiHandler } from './api.ts';
import { loadApiKeys } from './auth.ts';
import { loadConfig } from './config.ts';
import { loadDatasets } from './datasets.ts';
import { RateLimiter } from './rate-limit.ts';
import { createStaticHandler } from './static.ts';

async function main(): Promise<void> {
  const config = loadConfig();
  const keys = await loadApiKeys(config.apiKeysFile, config.apiKeysText);

  const datasets = await loadDatasets(config.dataDir);
  const limiter = new RateLimiter(config.rateLimitPerMinute, config.rateLimitBurst);
  const web = createStaticHandler(config.webDir, config.siteOrigin);
  const handler = createApiHandler({ config, datasets, keys, limiter }, web);
  const server = createServer((request, response) => {
    handler(request, response);
  });

  server.requestTimeout = 30_000;
  server.headersTimeout = 10_000;
  server.keepAliveTimeout = 65_000;

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.port, config.host, () => {
      server.off('error', reject);
      resolve();
    });
  });

  process.stdout.write(
    `Bible cross-references listening on http://${config.host}:${String(config.port)} ` +
      `(${String(datasets.crossReferences.index.linkCount)} links, ` +
      `${String(datasets.translations.size)} translations, ` +
      `web ${web === null ? 'disabled (dist not found)' : 'enabled'}, ` +
      `API ${keys.length === 0 ? 'disabled (no keys)' : `enabled (${String(keys.length)} keys)`})\n`,
  );
  if (keys.length === 0) {
    process.stdout.write(
      'No API keys configured: the web UI is available, and /api/v1 answers 503.\n',
    );
  }

  const shutdown = (signal: string): void => {
    process.stdout.write(`Received ${signal}; shutting down.\n`);
    server.close(() => {
      process.exit(0);
    });
    setTimeout(() => {
      process.exit(1);
    }, 5_000).unref();
  };

  process.once('SIGINT', () => {
    shutdown('SIGINT');
  });
  process.once('SIGTERM', () => {
    shutdown('SIGTERM');
  });
}

await main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
