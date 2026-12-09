import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { CANONICAL_VERSIFICATION } from '../src/core/bible/versification.ts';
import {
  parseCrossReferencesFile,
  parseTranslationTextFile,
  type CrossReferencesFile,
} from '../src/core/datasets/formats.ts';
import { TRANSLATION_IDS, type TranslationId } from '../src/core/datasets/ids.ts';
import { CrossReferenceIndex } from '../src/cross-references/cross-reference-index.ts';
import {
  computeCrossReferenceStats,
  type CrossReferenceStats,
} from '../src/features/debug/stats/cross-reference-stats.ts';
import { getTranslationManifest } from '../src/translations/registry.ts';
import { Translation } from '../src/translations/translation.ts';

export interface CrossReferenceDataset {
  readonly file: CrossReferencesFile;
  readonly index: CrossReferenceIndex;
}

export interface ApiDatasets {
  readonly crossReferences: CrossReferenceDataset;
  readonly translations: ReadonlyMap<TranslationId, Translation>;
  readonly stats: CrossReferenceStats;
}

async function readJson(path: string): Promise<unknown> {
  const text = await readFile(path, 'utf8');
  try {
    return JSON.parse(text) as unknown;
  } catch (error) {
    throw new Error(`Cannot parse JSON at ${path}.`, { cause: error });
  }
}

export async function loadDatasets(dataDir: string): Promise<ApiDatasets> {
  const crossReferenceFile = parseCrossReferencesFile(
    await readJson(resolve(dataDir, 'cross-references/openbible.json')),
    { id: 'openbible', versification: CANONICAL_VERSIFICATION.id },
  );
  const index = new CrossReferenceIndex(
    crossReferenceFile.links,
    CANONICAL_VERSIFICATION.verseCount,
  );

  const translations = new Map<TranslationId, Translation>();
  await Promise.all(
    TRANSLATION_IDS.map(async (id) => {
      const file = parseTranslationTextFile(
        await readJson(resolve(dataDir, `translations/${id}.json`)),
        { id, versification: CANONICAL_VERSIFICATION.id },
      );
      translations.set(
        id,
        new Translation(getTranslationManifest(id), CANONICAL_VERSIFICATION, file),
      );
    }),
  );

  return {
    crossReferences: { file: crossReferenceFile, index },
    translations,
    stats: computeCrossReferenceStats(index, CANONICAL_VERSIFICATION),
  };
}
