/**
 * Pure OOXML (.docx) revision helpers shared between Convex backend extraction
 * (`convex/lib/docxMetadata.ts`) and browser previews
 * (`src/lib/components/import/originalPreview.ts`).
 *
 * Kept dependency-free so `shared/` never pulls in JSZip and browser bundles
 * continue to load JSZip lazily on demand.
 */

/**
 * Open tags for Word tracked changes in `word/document.xml`, covering both
 * content revisions (`ins`, `del`, `moveTo`, `moveFrom`) and formatting /
 * property-only revisions (`rPrChange`, `pPrChange`, `tblPrChange`,
 * `trPrChange`, `tcPrChange`, `sectPrChange`, `tblGridChange`,
 * `numberingChange`).
 */
export const DOCX_TRACK_CHANGE_OPEN_TAG =
  /<w:(?:ins|del|moveTo|moveFrom|rPrChange|pPrChange|tblPrChange|trPrChange|tcPrChange|sectPrChange|tblGridChange|numberingChange)\b[^>]*>/g;

/** Open tags for Word comments in `word/comments.xml`. */
export const DOCX_COMMENT_OPEN_TAG = /<w:comment\b[^>]*>/g;

/** Counts tracked-change elements in raw `word/document.xml`. */
export function countDocxTrackChangesXml(documentXml: string): number {
  return (documentXml.match(DOCX_TRACK_CHANGE_OPEN_TAG) ?? []).length;
}

/** Counts `<w:comment>` elements in raw `word/comments.xml`. */
export function countDocxCommentsXml(commentsXml: string): number {
  return (commentsXml.match(DOCX_COMMENT_OPEN_TAG) ?? []).length;
}

/**
 * Unwraps `<w:moveTo>` (keeping moved-in text) and removes `<w:moveFrom>`
 * (dropping moved-out text) in raw `word/document.xml` so `mammoth` v1.12.0
 * matches Word's accepted-changes view instead of silently dropping
 * tracked-moved paragraphs.
 *
 * Self-closing `<w:moveFrom .../>` tags are stripped before the paired
 * `<w:moveFrom>...</w:moveFrom>` pass so an empty self-closing tag can never
 * swallow content up to a later closing tag.
 */
export function unwrapTrackedMovesXml(documentXml: string): string {
  if (!documentXml.includes("<w:moveTo") && !documentXml.includes("<w:moveFrom")) {
    return documentXml;
  }
  return documentXml
    .replace(/<w:moveFrom\b[^>]*\/>/g, "")
    .replace(/<w:moveFrom\b[^>]*>[\s\S]*?<\/w:moveFrom>/g, "")
    .replace(/<w:moveFromRangeStart\b[^>]*\/>/g, "")
    .replace(/<w:moveFromRangeEnd\b[^>]*\/>/g, "")
    .replace(/<w:moveToRangeStart\b[^>]*\/>/g, "")
    .replace(/<w:moveToRangeEnd\b[^>]*\/>/g, "")
    .replace(/<w:moveTo\b[^>]*\/>/g, "")
    .replace(/<w:moveTo\b[^>]*>/g, "")
    .replace(/<\/w:moveTo>/g, "");
}
