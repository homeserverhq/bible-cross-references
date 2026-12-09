import type { Book, BookId } from '../src/core/bible/books.ts';
import { getBookGenre } from '../src/core/bible/genres.ts';
import { formatVerseIndexRange, formatVerseRef } from '../src/core/bible/reference-format.ts';
import { toOsisId, type VerseIndex } from '../src/core/bible/verse-ref.ts';
import type { Versification } from '../src/core/bible/versification.ts';
import type { CrossReferenceLink } from '../src/cross-references/cross-reference-index.ts';
import type { CrossReferencesFile } from '../src/core/datasets/formats.ts';
import { enBooks } from '../src/i18n/books/en.ts';
import type { TranslationManifest } from '../src/translations/translation-manifest.ts';
import type { Translation } from '../src/translations/translation.ts';

export function osisOf(versification: Versification, verse: VerseIndex): string {
  return toOsisId(versification.refAt(verse));
}

export function verseJson(
  versification: Versification,
  verse: VerseIndex,
  translation: Translation,
  includeText: boolean,
): Record<string, unknown> {
  const ref = versification.refAt(verse);
  const book = versification.bookAt(verse);
  const text = translation.verseText(verse);
  return {
    osis: toOsisId(ref),
    reference: formatVerseRef(ref, enBooks),
    verseIndex: verse,
    book: ref.book,
    chapter: ref.chapter,
    verse: ref.verse,
    testament: book.testament,
    genre: getBookGenre(ref.book).id,
    ...(includeText ? { text, omitted: text === '' } : {}),
  };
}

export function linkJson(
  versification: Versification,
  link: CrossReferenceLink,
): Record<string, unknown> {
  const from = osisOf(versification, link.from);
  const targetStart = osisOf(versification, link.targetStart);
  const targetEnd = osisOf(versification, link.targetEnd);
  return {
    id: link.id,
    from,
    fromReference: formatVerseRef(versification.refAt(link.from), enBooks),
    targetStart,
    targetEnd,
    target: targetStart === targetEnd ? targetStart : `${targetStart}-${targetEnd}`,
    targetReference: formatVerseIndexRange(
      versification,
      enBooks,
      link.targetStart,
      link.targetEnd,
    ),
    votes: link.votes,
  };
}

export function datasetJson(file: CrossReferencesFile): Record<string, unknown> {
  return {
    source: file.sourceId,
    format: file.format,
    schemaVersion: file.schemaVersion,
    versification: file.versification,
    sourceRowCount: file.sourceRowCount,
    linkCount: file.links.targetStart.length,
    license: file.license ?? null,
    attribution: file.attribution ?? null,
    provenance: file.provenance,
    notices: file.notices,
  };
}

export function translationJson(manifest: TranslationManifest): Record<string, unknown> {
  return {
    id: manifest.id,
    name: manifest.name,
    abbreviation: manifest.abbreviation,
    language: manifest.language,
    direction: manifest.direction,
    versification: manifest.versification,
    license: manifest.license,
    attribution: manifest.attribution,
    homepage: manifest.homepage,
  };
}

export function bookJson(book: Book): Record<string, unknown> {
  return {
    id: book.id,
    name: book.name,
    testament: book.testament,
    genre: getBookGenre(book.id).id,
    ordinal: book.ordinal,
  };
}

export function bookRangeJson(versification: Versification, book: BookId): Record<string, unknown> {
  const range = versification.bookRange(book);
  return {
    first: osisOf(versification, range.start),
    last: osisOf(versification, range.end),
    verseCount: range.end - range.start + 1,
  };
}
