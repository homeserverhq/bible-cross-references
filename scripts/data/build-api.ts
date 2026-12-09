/**
 * Builds only the datasets the API needs: the cross-references and every bundled translation.
 *
 *   npm run data:build:api
 *
 * The original-language word data is deliberately skipped: it is the largest download and the
 * API does not serve it yet. This script also leaves `data/datasets.lock.json` alone, since that
 * file records a complete build, not a subset.
 */
import { DATASET_BUILDERS, type RawSourceReader } from './datasets.ts';
import { downloadPinnedSource } from './lib/download.ts';
import { formatBytes, readFileIfExists, writeFileAtomic } from './lib/files.ts';
import { publicFilePath, rawFilePath } from './lib/paths.ts';
import { findSource, pinnedDigest, readSources } from './lib/sources.ts';

function isApiDataset(outputPath: string): boolean {
  return (
    outputPath.startsWith('data/cross-references/') || outputPath.startsWith('data/translations/')
  );
}

const sources = await readSources();

const readSource: RawSourceReader = async (sourceId) => {
  const source = findSource(sources, sourceId);
  const content =
    (await readFileIfExists(rawFilePath(source.fileName))) ?? (await downloadPinnedSource(source));
  if (pinnedDigest(source, content) !== source.sha256) {
    throw new Error(
      `Raw file for "${sourceId}" does not match its pinned checksum. Run \`npm run data:fetch\`.`,
    );
  }
  return { source, content };
};

for (const builder of DATASET_BUILDERS) {
  if (!isApiDataset(builder.outputPath)) {
    continue;
  }
  const dataset = await builder.build(readSource);
  const json = JSON.stringify(dataset);
  await writeFileAtomic(publicFilePath(builder.outputPath), json);
  console.log(`✓ public/${builder.outputPath} (${formatBytes(Buffer.byteLength(json))})`);
  for (const notice of dataset.notices) {
    console.log(`  ${notice.level}: ${notice.message} [${String(notice.count)}]`);
  }
}
